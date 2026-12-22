// Presentational chat component.
//
// Lifts steps-copilot's Chat.tsx compose/optimistic/auto-scroll/refocus flow, but DROPS the
// NormalBubble-vs-CollapsedTurn log classification (forwarded logs render as nothing here). Adds an
// accessibility minimum bar: labeled composer + accessible send button, per-turn sender attribution
// in the DOM, a single aria-live region announced on assistant-message completion, an AT-exposed
// typing indicator, and a surfaced error row (never an infinite spinner).
import React, { FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { v4 as uuidv4 } from "uuid";
import { UseChatResult } from "./use-chat";
import { ChatTurn } from "./transport";
import {
  ChatView, DeliveryState, deliveryMessage, showsDeliveryCode, kMaxMessageLength, recoveryAction, recoveryButtonLabel,
} from "./chat-contract";

import "./chat.scss";

interface IProps {
  chat: UseChatResult;
  // Optional close/collapse affordance rendered in the header (wired by the wrapper).
  onClose?: () => void;
  closeLabel?: string;
  // Heading prepended to the copied transcript, naming what the visible conversation covers.
  transcriptTitle?: string;
  // Assistant-provided text shown at the top of the conversation.
  intro?: string;
  // Which turns show: "page" the current page's, "activity" the current activity's, "sequence" all.
  // Without a view and the current location every turn shows.
  view?: ChatView;
  // The views the student may switch among; the control shows only with more than one.
  views?: ChatView[];
  onViewChange?: (view: ChatView) => void;
  current?: ChatLocation;
  dividerLabel?: ChatDividerLabel;
  // Whether the composer has focus and holds unsent text; false once the chat unmounts.
  onDraftChange?: (typing: boolean) => void;
}

export interface ChatLocation {
  activityId?: number;
  pageId: number;
}

export type ChatDividerLabel = (at: ChatLocation, withActivity: boolean) => string;

export const kUnlistedPageLabel = "Earlier page";

const kEmptyText: Record<ChatView, string> = {
  page: "Ask the tutor about this page.",
  activity: "Ask the tutor about this activity.",
  sequence: "Ask the tutor about this sequence.",
};

const kViewLabels: Record<ChatView, string> = {
  page: "This page",
  activity: "This activity",
  sequence: "Whole sequence",
};

export const visibleChatTurns = (turns: ChatTurn[], view?: ChatView, current?: ChatLocation): ChatTurn[] => {
  if (!view || !current || view === "sequence") return turns;
  return turns.filter(t => t.activityId === current.activityId && (view === "activity" || t.pageId === current.pageId));
};

// The divider label before each turn, or undefined where none goes: in the activity and sequence
// views, wherever a turn's page or activity differs from the previous turn's.
export const chatTurnDividers = (
  turns: ChatTurn[], view?: ChatView, dividerLabel?: ChatDividerLabel
): (string | undefined)[] => {
  if (!dividerLabel || (view !== "activity" && view !== "sequence")) return turns.map(() => undefined);
  return turns.map((turn, i) => {
    const previous = i > 0 ? turns[i - 1] : undefined;
    if (turn.pageId == null) return undefined;
    if (previous && previous.activityId === turn.activityId && previous.pageId === turn.pageId) return undefined;
    const withActivity = view === "sequence" && (!previous || turn.activityId !== previous.activityId);
    return dividerLabel({ activityId: turn.activityId, pageId: turn.pageId }, withActivity);
  });
};

export interface TextSegment {
  text: string;
  bold: boolean;
}

// Splits reply text on paired `**` markers; an unpaired marker, or a pair around nothing, stays as typed.
export const textBoldSegments = (text: string): TextSegment[] => {
  const parts = text.split("**");
  const segments: TextSegment[] = [];
  const push = (segment: TextSegment) => {
    if (!segment.text) return;
    const last = segments[segments.length - 1];
    if (last && last.bold === segment.bold) {
      last.text += segment.text;
    } else {
      segments.push(segment);
    }
  };
  parts.forEach((part, i) => {
    const odd = i % 2 === 1;
    // An odd part is bold only when a closing marker follows it.
    if (odd && i === parts.length - 1) {
      push({ text: `**${part}`, bold: false });
    } else if (odd && !part) {
      push({ text: "****", bold: false });
    } else {
      push({ text: part, bold: odd });
    }
  });
  return segments;
};

const kSenderLabels: Record<ChatTurn["sender"], string> = {
  user: "You",
  assistant: "Tutor",
  system: "Tutor notice",
};

export const kAskedForHelp = "Asked for help";

const kFromInteractiveLabel = "You (from the interactive)";
const kFromInteractiveAttribution = "You, from the interactive:";
const transcriptLabel = (turn: ChatTurn) => (turn.fromInteractive ? kFromInteractiveLabel : kSenderLabels[turn.sender]);

// A turn an interactive started with no text still shows, so the reply after it never reads as unprompted.
const shownText = (turn: ChatTurn) => (turn.fromInteractive && !turn.text.trim() ? kAskedForHelp : turn.text);

// Build a plain-markdown transcript of the visible conversation for copy-to-clipboard: an optional
// scope heading (which page/activity this conversation is about) followed by each real turn labeled
// by speaker, with a `####` heading at each page or activity divider in the activity and sequence
// views. Debug dry-run turns and empty turns are excluded; message bodies are copied verbatim so
// any formatting the tutor emits is preserved and the text still reads cleanly where markdown isn't
// rendered.
export const buildChatTranscript = (
  turns: ChatTurn[], title?: string, dividerLabel?: ChatDividerLabel,
  view?: ChatView
): string => {
  const lines: string[] = [];
  if (title) lines.push(`### Tutor chat — ${title}`, "");
  const copied = turns.filter(turn => turn.variant !== "debug" && shownText(turn).trim());
  const dividers = chatTurnDividers(copied, view, dividerLabel);
  copied.forEach((turn, i) => {
    if (dividers[i]) lines.push(`#### ${dividers[i]}`, "");
    lines.push(`**${transcriptLabel(turn)}:** ${shownText(turn).trim()}`, "");
  });
  return lines.join("\n").trimEnd();
};

// A DebugTransport dry-run turn (would-be system prompt / forwarded log): rendered as a distinct
// diagnostic panel whose (often long) body is collapsed by default behind a toggle, so it doesn't
// swamp the demo. The title bar also carries a copy-to-clipboard control (copies the full body even
// while collapsed). Labeled for AT rather than given "Tutor said:" attribution.
const DebugTurn: React.FC<{ turn: ChatTurn }> = ({ turn }) => {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const bodyId = useMemo(() => `chat-debug-body-${uuidv4()}`, []);

  // Briefly confirm a successful copy, then revert to the icon.
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(turn.text);
      setCopied(true);
    } catch {
      // clipboard API unavailable (older browser / insecure context) — no-op
    }
  };

  return (
    <div className="chat-debug" role="note" aria-label="Debug output" data-cy="chat-row-debug">
      <div className="chat-debug-header">
        <button
          type="button"
          className="chat-debug-toggle"
          aria-expanded={open}
          aria-controls={bodyId}
          onClick={() => setOpen(o => !o)}
          data-cy="chat-debug-toggle"
        >
          <span className="chat-debug-caret" aria-hidden="true">{open ? "▾" : "▸"}</span>
          <span>debug · no backend called</span>
        </button>
        <button
          type="button"
          className="chat-debug-copy"
          onClick={handleCopy}
          aria-label={copied ? "Copied" : "Copy debug content"}
          data-cy="chat-debug-copy"
        >
          {copied
            ? <span className="chat-debug-copied" aria-hidden="true">✓</span>
            : <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor"
                   strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <rect x="9" y="9" width="13" height="13" rx="2" />
                <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
              </svg>}
        </button>
      </div>
      {open &&
        <div id={bodyId} className="chat-debug-body" data-cy="chat-debug-body">
          {(turn.debugSegments ?? [{ kind: "note" as const, text: turn.text }]).map((seg, i) => (
            // `payload` = the verbatim content that would be sent to the server (monospace);
            // `note` = explanatory wrapper prose (the panel's sans font).
            <div key={i} className={`chat-debug-seg ${seg.kind}`}>{seg.text}</div>
          ))}
        </div>}
    </div>
  );
};

const kPointsTo = "Tutor points to:";

// A reply as the live region reads it, with the labels it points to.
const announcement = (turn: ChatTurn) => {
  if (turn.sender === "system") return `${kSenderLabels.system}: ${turn.text}`;
  const text = textBoldSegments(turn.text).map(seg => seg.text).join("");
  return turn.highlights
    ? `Tutor said: ${text} ${kPointsTo} ${turn.highlights.map(h => h.label).join(", ")}`
    : `Tutor said: ${text}`;
};

const ChatTurnRow: React.FC<{ turn: ChatTurn }> = ({ turn }) => {
  const attribution = turn.fromInteractive ? kFromInteractiveAttribution
    : turn.sender === "system" ? `${kSenderLabels.system}:` : `${kSenderLabels[turn.sender]} said:`;
  return (
    <>
      <div className={`chat-row ${turn.sender}`} data-cy={`chat-row-${turn.sender}`}>
        <span className="visually-hidden">{attribution}</span>
        <div className={`chat-bubble ${turn.pending ? "pending" : ""}`}>
          {turn.sender === "assistant"
            ? textBoldSegments(turn.text).map((seg, i) => seg.bold ? <strong key={i}>{seg.text}</strong> : seg.text)
            : shownText(turn)}
        </div>
      </div>
      {turn.sender === "assistant" && turn.highlights &&
        <>
          <span className="visually-hidden">{kPointsTo}</span>
          <ul className="chat-highlights" data-cy="chat-highlights">
            {turn.highlights.map((h, i) => <li key={i}>{h.label}</li>)}
          </ul>
        </>}
    </>
  );
};

interface IRecoveryRowProps {
  state: DeliveryState;
  code: string;
  // Where the affected message is, when the current view hides it.
  place?: string;
  recovering: boolean;
  onRecover?: () => void;
}

// Never moves focus when it appears, so a student typing in the composer keeps their place.
const RecoveryRow: React.FC<IRecoveryRowProps> = ({ state, code, place, recovering, onRecover }) => {
  return (
    <div className="chat-recovery" data-cy="chat-recovery">
      <p>
        {deliveryMessage(state, code)}
        {showsDeliveryCode(code) && <> <span className="chat-recovery-code">(Code: {code})</span></>}
      </p>
      {place && <p className="chat-recovery-place" data-cy="chat-recovery-place">Your message is on {place}.</p>}
      {onRecover &&
        <button type="button" disabled={recovering} onClick={onRecover} data-cy="chat-recovery-action">
          {recoveryButtonLabel(state)}
        </button>}
    </div>
  );
};

export const Chat: React.FC<IProps> = (props) => {
  const {
    chat, onClose, closeLabel, transcriptTitle, intro, view, views, onViewChange, current, dividerLabel, onDraftChange
  } = props;
  const { turns: allTurns, error, errorCode, pending, sendMessage, header, state, recover } = chat;
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [recovering, setRecovering] = useState(false);
  const [copied, setCopied] = useState(false);
  const [inputFocused, setInputFocused] = useState(false);
  const typing = inputFocused && input.trim() !== "";
  const turns = useMemo(() => visibleChatTurns(allTurns, view, current), [allTurns, view, current]);
  const dividers = useMemo(() => chatTurnDividers(turns, view, dividerLabel), [turns, view, dividerLabel]);
  const recoveryOffered = state.recoveryOffered && !!state.delivery;
  // The delivery state covers the whole conversation, so name the page of a message this view hides.
  const recoveryPlace = useMemo(() => {
    const messageId = state.delivery?.messageId;
    if (!dividerLabel || !messageId || turns.some(t => t.id === messageId)) return undefined;
    const source = allTurns.find(t => t.id === messageId);
    if (source?.pageId == null) return undefined;
    const withActivity = source.activityId !== current?.activityId;
    const place = dividerLabel({ activityId: source.activityId, pageId: source.pageId }, withActivity);
    return place === kUnlistedPageLabel ? "an earlier page" : place;
  }, [state.delivery?.messageId, dividerLabel, turns, allTurns, current?.activityId]);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  // Unique id so a <label htmlFor> stays valid even if two chat instances ever coexist.
  const inputId = useMemo(() => `chat-input-${uuidv4()}`, []);

  useEffect(() => {
    onDraftChange?.(typing);
    return () => onDraftChange?.(false);
  }, [typing, onDraftChange]);

  // Copy-to-clipboard: only offer it when there's real conversation to copy (skip debug/empty turns).
  const hasCopyableTurns = useMemo(
    () => turns.some(t => t.variant !== "debug" && shownText(t).trim()), [turns]);

  // Briefly confirm a successful copy, then revert to the icon.
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);

  const handleCopy = async () => {
    const transcript = buildChatTranscript(turns, transcriptTitle, dividerLabel, view);
    if (!transcript) return;
    try {
      await navigator.clipboard.writeText(transcript);
      setCopied(true);
    } catch {
      // clipboard API unavailable (older browser / insecure context) — no-op
    }
  };

  // Auto-scroll to the newest content, and on a view switch. A quiet turn is a past message, so it
  // never scrolls the list.
  const lastArrivalId = useMemo(() => {
    for (let i = turns.length - 1; i >= 0; i--) {
      if (!turns[i].quiet) return turns[i].id;
    }
    return undefined;
  }, [turns]);
  const scrollToEnd = () => {
    if (listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight;
  };
  useEffect(scrollToEnd, [lastArrivalId, view]);
  // The typing row appearing scrolls too; its clearing does not, since what clears it may be quiet.
  useEffect(() => { if (pending) scrollToEnd(); }, [pending]);

  // Autofocus the composer when the chat opens (this component mounts only on a user-initiated open)
  // so a keyboard/SR user lands in the input ready to type, inside the labeled complementary region.
  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  // Also refocus the composer when a send *finishes* (sending true → false) so focus returns to the
  // input after the send button briefly takes it.
  const prevSending = useRef(sending);
  useEffect(() => {
    if (prevSending.current && !sending) inputRef.current?.focus();
    prevSending.current = sending;
  }, [sending]);

  // Return focus to the composer when the recovery row clears after an action taken here and took
  // focus with it. A row the backend clears on its own, or after the student moved on, leaves it be.
  const recoveredHere = useRef(false);
  const prevRecoveryOffered = useRef(recoveryOffered);
  useEffect(() => {
    const focusLost = !document.activeElement || document.activeElement === document.body;
    if (prevRecoveryOffered.current && !recoveryOffered && recoveredHere.current && focusLost) {
      inputRef.current?.focus();
    }
    if (!recoveryOffered) recoveredHere.current = false;
    prevRecoveryOffered.current = recoveryOffered;
  }, [recoveryOffered]);

  const runRecovery = async () => {
    const action = state.delivery && recoveryAction(state.delivery.state);
    if (!action || !recover) return;
    recoveredHere.current = true;
    setRecovering(true);
    try {
      if (!await recover(action)) recoveredHere.current = false;
    } finally {
      setRecovering(false);
    }
  };

  // Latest completed assistant reply, or system line that arrives as one, for the polite live-region
  // announcement. Debug dry-run turns are diagnostics, not tutor speech, so they're excluded.
  // Read from every turn, not the visible ones, so switching the view never re-announces a reply.
  // Only a reply after the student's last message that answers it is announced, so one that ends a
  // wait quietly never brings back another reply.
  // Keyed by turn, so a reply with the same text as the one before it is a new node and announced again.
  const lastAnnounced = useMemo(() => {
    for (let i = allTurns.length - 1; i >= 0; i--) {
      const turn = allTurns[i];
      if (turn.sender === "user") return undefined;
      if ((turn.sender === "assistant" || turn.arrival) && turn.variant !== "debug" && !turn.quiet
          && !turn.answersEarlier) {
        return { id: turn.id, text: announcement(turn) };
      }
    }
    return undefined;
  }, [allTurns]);

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const text = input.trim();
    if (!text || sending || recoveryOffered) return;
    setSending(true);
    setInput("");
    try {
      await sendMessage(text);
    } catch {
      setInput(text); // restore so the student can retry (error surfaced by the hook)
    } finally {
      setSending(false);
    }
  };

  return (
    <section className="chat" data-cy="chat" aria-label="Activity tutor chat">
      <header className="chat-header" data-cy="chat-header">
        <h2 className="chat-header-title">
          <span className="chat-header-icon" aria-hidden="true">💬</span>
          {header}
        </h2>
        <div className="chat-header-actions">
          {view && views && views.length > 1 && onViewChange &&
            <div className="chat-view-control" role="group" aria-label="Show messages from" data-cy="chat-view-control">
              {views.map(v => (
                <button key={v} type="button" aria-pressed={v === view} onClick={() => onViewChange(v)}
                  data-cy={`chat-view-${v}`}>
                  {kViewLabels[v]}
                </button>
              ))}
            </div>}
          {hasCopyableTurns &&
            <button
              type="button"
              className="chat-copy"
              onClick={handleCopy}
              aria-label={copied ? "Copied" : "Copy conversation"}
              title={copied ? "Copied" : "Copy conversation"}
              data-cy="chat-copy"
            >
              {copied
                ? <span className="chat-copied" aria-hidden="true">✓</span>
                : <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor"
                       strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <rect x="9" y="9" width="13" height="13" rx="2" />
                    <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                  </svg>}
            </button>}
          {onClose &&
            <button
              type="button"
              className="chat-close"
              onClick={onClose}
              aria-label={closeLabel || "Close chat"}
              data-cy="chat-close"
            >
              ×
            </button>}
        </div>
      </header>

      <div className="chat-messages" ref={listRef} data-cy="chat-messages">
        {intro && <div className="chat-intro" data-cy="chat-intro">{intro}</div>}
        {turns.length === 0 && !intro &&
          <div className="chat-empty" data-cy="chat-empty">{kEmptyText[view ?? "page"]}</div>}
        {turns.map((turn, i) => (
          <React.Fragment key={turn.id}>
            {dividers[i] && <h3 className="chat-page-divider" data-cy="chat-page-divider">{dividers[i]}</h3>}
            {turn.variant === "debug"
              ? <DebugTurn turn={turn} />
              : <ChatTurnRow turn={turn} />}
          </React.Fragment>
        ))}
        {(pending || sending) &&
          <div className="chat-row assistant" data-cy="chat-row-typing">
            <div className="chat-bubble typing" role="status" aria-label="Tutor is typing" data-cy="chat-typing">
              <span className="chat-typing-dots" aria-hidden="true">
                <span className="chat-typing-dot" />
                <span className="chat-typing-dot" />
                <span className="chat-typing-dot" />
              </span>
            </div>
          </div>}
      </div>

      {/* single polite live region announcing the completed assistant reply */}
      <div className="visually-hidden" aria-live="polite" data-cy="chat-live">
        {!pending && lastAnnounced && <span key={lastAnnounced.id}>{lastAnnounced.text}</span>}
      </div>

      {error &&
        <div className="chat-error" role="alert" data-cy="chat-error">
          {error}{errorCode && <> <span className="chat-error-code">(Code: {errorCode})</span></>}
        </div>}

      {/* always mounted, so a row appearing inside it is announced */}
      <div role="status" data-cy="chat-recovery-status">
        {recoveryOffered && state.delivery &&
          <RecoveryRow state={state.delivery.state} code={state.delivery.code} place={recoveryPlace}
            recovering={recovering} onRecover={recover ? runRecovery : undefined} />}
      </div>

      <form className="chat-composer" onSubmit={onSubmit} data-cy="chat-composer">
        <label htmlFor={inputId} className="visually-hidden">Message the tutor</label>
        <input
          id={inputId}
          ref={inputRef}
          className="chat-input"
          value={input}
          onChange={e => setInput(e.target.value)}
          onFocus={() => setInputFocused(true)}
          onBlur={() => setInputFocused(false)}
          maxLength={kMaxMessageLength}
          placeholder="Message the tutor…"
          disabled={sending}
          aria-disabled={recoveryOffered || undefined}
          autoComplete="off"
          data-cy="chat-input"
        />
        <button
          type="submit"
          className="chat-send"
          disabled={sending || !input.trim()}
          aria-disabled={recoveryOffered || undefined}
          data-cy="chat-send"
        >
          Send
        </button>
      </form>
    </section>
  );
};
