// Dual-mode push/overlay wrapper + flag wiring.
//
// A shared <Chat> in one of two wrappers chosen by layout type (`fullWidth`):
//   - responsive (fullWidth) → PUSH: a 25% column; the responsive activity reflows to 75% (via a
//     body class — see chat-sidebar.scss). Closed → activity returns to full width.
//   - fixed-width → OVERLAY: a position:fixed right-edge drawer (activity untouched), states
//     closed / open. (A thin rail is a possible future enhancement, not built here.)
//
// BOTH modes set the `ap-chat-open` body class, which offsets AP's viewport-fixed right-edge UI (the
// "Did you know?" page-sidebar and the expandable container) out from under the panel. Only push adds
// `ap-chat-push-open`, which additionally reflows the activity itself.
//
// The mount gate (concrete content page + learner/anon identity) lives in app.tsx; this component
// assumes it is mounted only when appropriate, so `page.id` and identity are defined. ChatSidebar
// asks which assistant matches the activity first, since that decides the pages the chat shows on,
// its initial view and log forwarding; ChatPanel builds one transport per conversation: a learner's
// offering conversation spans the activity's pages, while anonymous runs, the dry run and the fake
// are per page.
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Activity, Page } from "../../types";
import { OrientationHints } from "../../utilities/chat-context";
import { ChatDebugMode, resolveChatDebugMode } from "../../utilities/chat-flag";
import { Chat, ChatDividerLabel, kUnlistedPageLabel, visibleChatTurns } from "./chat";
import { useChat } from "./use-chat";
import { ChatTransport, ChatTurn, DebugTransport } from "./transport";
import { FakeAssistantTransport } from "./transport-fake";
import { holdVisitLock } from "./visit-locks";
import { FirestoreTransport } from "./transport-firestore";
import { ChatIdentity } from "./chat-eligibility";
import { ChatPath, ChatView, kChatDefaultView, newPageVisitId } from "./chat-contract";
import { AssistantLookup, AssistantMatch, kLookupFailed, matchAssistant } from "./assistant-lookup";
import { addStepStatusListener, declineTurns, setTurnHandler } from "../interactive-host/interactive-host";
import { DirectivePresenter, directiveChannelOf } from "./directive-presenter";
import { NoTutor } from "./no-tutor";

import "./chat-sidebar.scss";

// One activity of the offering, with the pages a student can visit, for divider labels.
export interface ChatOutlineActivity {
  id?: number | null;
  name: string;
  pages: Page[];
}

interface IProps {
  fullWidth: boolean;       // true → responsive activity → push; false → fixed-width → overlay
  activity: Activity;
  page: Page;
  hints: OrientationHints;  // carries the authoritative 1-based pageNumber / pageCount (see app.tsx)
  identity: ChatIdentity;
  // The offering's activities in order: the sequence's, or just this activity.
  outline: ChatOutlineActivity[];
}

interface IPanelProps extends IProps {
  debugMode: ChatDebugMode;
  match: AssistantMatch | null;
}

export const chatViews = (multiActivity: boolean): ChatView[] =>
  multiActivity ? ["page", "activity", "sequence"] : ["page", "activity"];

// The sequence view means the activity view in an offering of one activity.
export const shownView = (view: ChatView, multiActivity: boolean): ChatView =>
  view === "sequence" && !multiActivity ? "activity" : view;

export const outlineDividerLabel = (outline: ChatOutlineActivity[]): ChatDividerLabel => (at, withActivity) => {
  const activityIndex = outline.findIndex(a => a.id != null && a.id === at.activityId);
  const activity = activityIndex >= 0 ? outline[activityIndex] : undefined;
  const pageIndex = activity ? activity.pages.findIndex(p => p.id === at.pageId) : -1;
  if (!activity || pageIndex < 0) return kUnlistedPageLabel;
  const pageName = activity.pages[pageIndex].name?.trim();
  const pageLabel = `${pageIndex + 1}${pageName ? `: ${pageName}` : ""}`;
  return withActivity ? `Activity ${activityIndex + 1}: ${activity.name}, page ${pageLabel}` : `Page ${pageLabel}`;
};

// A turn the launcher's dot counts as a reply until the panel is opened.
const isUnreadable = (turn: ChatTurn) =>
  (turn.sender === "assistant" || !!turn.arrival) && turn.variant !== "debug" && !turn.quiet && !turn.fromHistory;

export const ChatSidebar: React.FC<IProps> = (props) => {
  const debugMode = resolveChatDebugMode();
  const { activityUrl, learner } = props.identity;
  const lookupUrl = debugMode === "off" && learner ? activityUrl : undefined;
  const [match, setMatch] = useState<AssistantLookup | undefined>(lookupUrl ? undefined : null);
  useEffect(() => {
    if (!lookupUrl) return;
    let current = true;
    matchAssistant(lookupUrl).then(result => { if (current) setMatch(result); });
    return () => { current = false; };
  }, [lookupUrl]);
  // The match decides which pages the panel shows on and which view it opens in, so a learner's
  // panel waits for it. A failed lookup hides the chat, and neither it nor a page outside the
  // assistant's pages will get a tutor, so their interactives' turns are answered at once.
  if (match === undefined) return null;
  if (match === kLookupFailed) return <NoTutor />;
  if (match?.pageIds && !match.pageIds.includes(props.page.id)) return <NoTutor />;
  return <ChatPanel {...props} debugMode={debugMode} match={match} />;
};

const ChatPanel: React.FC<IPanelProps> = (props) => {
  const { fullWidth, activity, page, hints, identity, outline, debugMode, match } = props;
  const { source, runKey, activityUrl, learner } = identity;
  const { run_key, platform_user_id, platform_id, context_id, resource_link_id } = identity.ownerFields;
  const uid = learner?.uid;
  const offeringId = learner?.offeringId;
  const activityId = activity.id;
  const push = fullWidth;
  const [open, setOpen] = useState(false);
  const launcherRef = useRef<HTMLButtonElement>(null);

  const visit = useRef<{ pageId: number; id: string }>();
  if (visit.current?.pageId !== page.id) visit.current = { pageId: page.id, id: newPageVisitId() };
  // The latest page, visit, hints, open state and draft, read by the transport when it writes.
  const live = useRef({ page, hints, pageVisitId: visit.current.id, open, typing: false });
  live.current = { ...live.current, page, hints, pageVisitId: visit.current.id, open };
  const onDraftChange = useCallback((typing: boolean) => { live.current.typing = typing; }, []);

  // Chat requires an activity URL and a numeric activity id; an activity without one, such as most
  // bundled samples, takes the dry run.
  const isLive = debugMode === "off" && !!activityUrl && typeof activityId === "number";
  // A learner has one conversation for the offering; anonymous runs, the dry run and the fake are
  // per page.
  const offeringConversation = isLive && !!learner;
  const pageScopedId = offeringConversation ? undefined : page.id;

  const transport: ChatTransport = useMemo(() => {
    const getLive = () => ({
      pageId: live.current.page.id, pageVisitId: live.current.pageVisitId, hints: live.current.hints,
      panelOpen: live.current.open, typing: live.current.typing,
    });
    if (debugMode === "fake") return new FakeAssistantTransport({ getLive, activityId });
    const path: ChatPath | undefined = !isLive || typeof activityId !== "number" ? undefined
      : uid && offeringId ? { kind: "learner", source, uid, offeringId }
      : runKey ? { kind: "anonymous", source, key: runKey, activityId, pageId: pageScopedId as number }
      : undefined;
    if (!path || typeof activityId !== "number") {
      return new DebugTransport({ activity, page: live.current.page, hints: live.current.hints });
    }
    const ownerFields = { run_key, platform_user_id, platform_id, context_id, resource_link_id };
    // `activityUrl` is consumed host-only server-side: the backend rebuilds the activity URL from the
    // host and the doc's activityId rather than fetching what a learner-writable doc says. Do not
    // "normalize" it into something the server's allowed authoring hosts would reject.
    return new FirestoreTransport({ path, activityId, ownerFields, activityUrl, getLive });
  }, [debugMode, isLive, activity, source, runKey, uid, offeringId, activityId, pageScopedId, activityUrl,
      run_key, platform_user_id, platform_id, context_id, resource_link_id]);

  const pageVisitId = visit.current.id;
  // Tells other tabs on this conversation that this visit is still open (see visit-locks).
  useEffect(() => holdVisitLock(pageVisitId), [pageVisitId]);
  // The transport reads the open state and the page visit to decide when a held reply may show.
  useEffect(() => {
    transport.presentationChanged?.();
  }, [transport, open, pageVisitId]);

  // Turns the page's interactives start go to this panel's conversation while it is mounted. A transport that
  // cannot write them declines them, so they are answered `unavailable` without waiting for a handler.
  useEffect(() => {
    const { startInteractiveTurn } = transport;
    if (!startInteractiveTurn) return declineTurns();
    return setTurnHandler((id, request) => startInteractiveTurn.call(transport, id, request));
  }, [transport]);

  // Shows the highlights and tours of replies shown here inside the page's interactives, and logs their steps.
  const presenter = useMemo(() => {
    const channel = directiveChannelOf(transport);
    return channel && transport.onReplyPresented ? new DirectivePresenter(channel) : undefined;
  }, [transport]);
  useEffect(() => {
    if (!presenter || !transport.onReplyPresented) return;
    const unlog = addStepStatusListener(presenter.onStepStatus);
    const unsubscribe = transport.onReplyPresented(reply => presenter.present(reply));
    return () => {
      unsubscribe();
      unlog();
      presenter.dispose();
    };
  }, [transport, presenter]);
  // Only leaving the page visit takes guidance down; opening or closing the panel leaves it up.
  useEffect(() => {
    presenter?.pageVisitEnded();
  }, [presenter, pageVisitId]);

  const header = "Ask the Tutor";
  const chat = useChat({ transport, header });

  const multiActivity = outline.length > 1;
  const initialView = shownView(match?.view ?? kChatDefaultView, multiActivity);
  const [view, setView] = useState<ChatView>(initialView);
  const views = match?.studentCanChooseView ? chatViews(multiActivity) : [initialView];
  const dividerLabel = useMemo(() => outlineDividerLabel(outline), [outline]);
  const current = useMemo(
    () => (typeof activityId === "number" ? { activityId, pageId: page.id } : undefined), [activityId, page.id]);

  // A reply that arrives while the panel is closed stays unread until the panel opens, when the panel's
  // view shows it. A held reply is unread only while it waits, so one that turns quiet first clears the dot.
  const shownTurns = useMemo(
    () => visibleChatTurns(chat.turns, offeringConversation ? view : undefined, current),
    [chat.turns, offeringConversation, view, current]);
  const seenReplies = useRef<Set<string>>();
  if (!seenReplies.current) seenReplies.current = new Set(chat.turns.filter(isUnreadable).map(t => t.id));
  const [unreadIds, setUnreadIds] = useState<string[]>([]);
  useEffect(() => { setUnreadIds([]); }, [transport]);
  useEffect(() => {
    const seen = seenReplies.current ?? new Set<string>();
    const arrived = shownTurns.filter(t => isUnreadable(t) && !seen.has(t.id)).map(t => t.id);
    chat.turns.forEach(t => { if (isUnreadable(t)) seen.add(t.id); });
    if (open) setUnreadIds(ids => (ids.length ? [] : ids));
    else if (arrived.length) setUnreadIds(ids => [...ids, ...arrived]);
  }, [chat.turns, shownTurns, open]);
  // Only while one of them is in the panel's current view.
  const replyUnread = useMemo(
    () => unreadIds.some(id => shownTurns.some(t => t.id === id)), [unreadIds, shownTurns]);
  const unread = !open && (replyUnread || !!chat.state.replyWaiting);

  // Interactive logs are forwarded while the panel is open, and for the life of the transport when
  // the assistant asks for them while closed. Keyed on `forwarding` rather than `open`, so toggling
  // the panel of such an assistant never unregisters the sink and discards queued logs.
  const forwardLogsWhileClosed = !!match?.forwardLogsWhileClosed;
  const forwarding = open || forwardLogsWhileClosed;
  useEffect(() => {
    if (!forwarding) return;
    transport.setLogForwarding(true);
    return () => transport.setLogForwarding(false);
  }, [transport, forwarding]);
  // A visit that starts, or carries on, without forwarding has logs that never reached the conversation.
  useEffect(() => {
    if (!forwarding) transport.noteForwardingGap?.();
  }, [transport, forwarding, pageVisitId]);

  const uploadInteractiveState = !!match?.uploadInteractiveState;
  useEffect(() => {
    transport.setSaveBeforeTurn?.(uploadInteractiveState);
    if (!uploadInteractiveState) return;
    transport.setAnswerForwarding?.(true);
    return () => transport.setAnswerForwarding?.(false);
  }, [transport, uploadInteractiveState]);

  const viewProps = offeringConversation
    ? { view, views, onViewChange: setView, current, dividerLabel }
    : {};

  // Scope line prepended to the copied transcript so a pasted conversation is self-describing.
  // (Only used for copy output; the visible header stays "Ask the Tutor".) The page number comes from
  // the same `hints` the page context is built from, so the transcript and the tutor's own
  // "Page N of M" can never disagree.
  const pageTitle = page.name?.trim();
  const pageLabel = hints.pageNumber != null ? `, Page ${hints.pageNumber}` : "";
  const pageTranscriptTitle = pageTitle
    ? `${activity.name}${pageLabel}: ${pageTitle}`
    : `${activity.name}${pageLabel}`;
  const shown = offeringConversation ? view : "page";
  const transcriptTitle = shown === "page" ? pageTranscriptTitle
    : shown === "activity" ? activity.name
    : hints.sequenceTitle ?? activity.name;

  // A page change closes the panel for a per-page conversation, and in the page view, since what it
  // shows changes with the page; the wider views keep it open across the activity's pages. Marked
  // as nav-driven so focus is NOT yanked to the launcher (see the focus effect). The view is read
  // through a ref so switching views never closes the panel.
  const closedByNav = useRef(false);
  const closesOnPageChange = useRef(false);
  closesOnPageChange.current = !offeringConversation || view === "page";
  useEffect(() => {
    if (!closesOnPageChange.current) return;
    closedByNav.current = true;
    setOpen(false);
  }, [page.id]);

  // Focus management: on a user-initiated open, focus lands on the composer input (autofocused by
  // <Chat> on mount), which sits inside this labeled panel. On a user-initiated close, restore focus
  // to the launcher. Skip the restore on initial mount and on nav-driven auto-close so a keyboard/SR
  // user reading page content isn't yanked to the launcher when they change pages.
  const prevOpen = useRef(open);
  useEffect(() => {
    if (!open && prevOpen.current && !closedByNav.current) {
      launcherRef.current?.focus();
    }
    closedByNav.current = false;
    prevOpen.current = open;
  }, [open]);

  // Body classes: `ap-chat-open` in BOTH modes offsets AP's viewport-fixed right-edge UI out from
  // under the panel; `ap-chat-push-open` additionally reflows the responsive activity to make room
  // (see chat-sidebar.scss). Overlay mode never reflows the activity.
  useEffect(() => {
    if (!open) return undefined;
    const classes = push ? ["ap-chat-open", "ap-chat-push-open"] : ["ap-chat-open"];
    document.body.classList.add(...classes);
    return () => document.body.classList.remove(...classes);
  }, [push, open]);

  if (!open) {
    return (
      <>
        <button
          ref={launcherRef}
          type="button"
          className={`chat-launcher ${push ? "push" : "overlay"}`}
          aria-expanded={false}
          aria-label={unread ? "Open activity tutor chat, new reply" : "Open activity tutor chat"}
          onClick={() => setOpen(true)}
          data-cy="chat-launcher"
        >
          <span aria-hidden="true">💬</span>
          <span className="chat-launcher-label">Tutor</span>
          {chat.pending &&
            <span className="chat-launcher-unread" role="status" aria-label="Tutor is typing" data-cy="chat-launcher-unread" />}
          {unread && <span className="chat-launcher-reply" aria-hidden="true" data-cy="chat-launcher-reply" />}
        </button>
        {/* Outside the button, whose aria-label would hide it. The text stays while the reply is unread:
            emptying a live region at once can cut its announcement off. */}
        <span className="chat-launcher-status" role="status" data-cy="chat-launcher-status">
          {unread ? "New reply from the tutor" : ""}
        </span>
      </>
    );
  }

  return (
    <div
      className={`chat-sidebar ${push ? "push" : "overlay"}`}
      role="complementary"
      aria-label="Activity tutor chat"
      // Escape closes the drawer, matching what users expect of one. Scoped to the panel (the event
      // bubbles up from the focused composer) rather than the document, so Escape elsewhere on the
      // page is untouched. Not a conformance requirement — this is a non-modal complementary region
      // with a labeled close button — but it is what a drawer should do.
      onKeyDown={e => { if (e.key === "Escape") setOpen(false); }}
      data-cy="chat-sidebar"
    >
      <Chat chat={chat} onClose={() => setOpen(false)} closeLabel="Close chat" transcriptTitle={transcriptTitle}
        intro={match?.intro} onDraftChange={onDraftChange} {...viewProps} />
    </div>
  );
};
