import React from "react";
import { act, configure, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ChatOutlineActivity, ChatSidebar, outlineDividerLabel } from "./chat-sidebar";
import { ChatIdentity } from "./chat-eligibility";
import { ChatView } from "./chat-contract";
import { getChatLogSink, unregisterChatLogSink } from "./chat-log-forwarder";
import { AssistantMatch, kLookupFailed, matchAssistant } from "./assistant-lookup";
import { FirestoreTransport, FirestoreTransportOptions } from "./transport-firestore";
import { ChatConversationState, ChatTurn } from "./transport";
import { Activity } from "../../types";
import { installFakeLocks, removeFakeLocks } from "../../test-utils/fake-lock-manager";
import { getVisiblePages } from "../../utilities/page-walk";
import _activity from "../../data/version-2/sample-new-sections-activity-1.json";
import {
  addHostedInteractive, basisOf, guidanceManager, resetInteractiveHostForTests, setHostedSupport
} from "../interactive-host/interactive-host";
import { IPresentedReply } from "./directive-presenter";
import { Logger } from "../../lib/logger";
import { MockInteractivePhone } from "../../test-utils/mock-interactive-phone";
import { kFakeHelpReply } from "./transport-fake";

configure({ testIdAttribute: "data-cy" });

jest.mock("./assistant-lookup", () => ({
  ...jest.requireActual("./assistant-lookup"),
  matchAssistant: jest.fn(),
}));

// A stand-in for the live transport that records how it was built and drives the log sink as the
// real one does, with no Firestore.
const constructed: FirestoreTransportOptions[] = [];
const forwardingCalls: boolean[] = [];
// The page visit of each forwarding gap the panel noted.
const forwardingGaps: string[] = [];
const saveBeforeTurnCalls: boolean[] = [];
// The save-before-turn settings already made when each interactive turn reached the transport.
const savesAtTurnStart: boolean[][] = [];
const answerForwardingCalls: boolean[] = [];
let presentationChanges = 0;
// The transport's unsubscribe, in order with what a test records alongside it.
const transportEvents: string[] = [];
// The listener the panel's directive presenter subscribed with, standing in for a reply shown as a new arrival.
let presentReply: ((reply: IPresentedReply) => void) | undefined;
// The latest subscriber's callbacks, standing in for the transport's snapshots.
let emitTurns: (turns: ChatTurn[]) => void = () => undefined;
let emitState: (state: ChatConversationState) => void = () => undefined;
jest.mock("./transport-firestore", () => {
  const forwarder = jest.requireActual("./chat-log-forwarder");
  return {
    FirestoreTransport: jest.fn().mockImplementation((opts: FirestoreTransportOptions) => {
      constructed.push(opts);
      const transport: any = {
        subscribe: (onTurns: (t: ChatTurn[]) => void, onState: (s: ChatConversationState) => void) => {
          emitTurns = onTurns; emitState = onState;
          onTurns([]); onState({ status: "idle", recoveryOffered: false });
          return () => {
            transportEvents.push("unsubscribe");
            forwarder.unregisterChatLogSink(transport);
          };
        },
        sendUserMessage: async () => undefined,
        forwardLog: () => undefined,
        presentationChanged: () => { presentationChanges++; },
        noteForwardingGap: () => { forwardingGaps.push(opts.getLive().pageVisitId); },
        startInteractiveTurn: async () => {
          savesAtTurnStart.push([...saveBeforeTurnCalls]);
          return { turnId: `turn-${constructed.length}` };
        },
        reserve: async () => true,
        report: () => undefined,
        dismiss: () => undefined,
        writeChangeEvent: () => undefined,
        currentPageVisitId: () => opts.getLive().pageVisitId,
        onReplyPresented: (listener: (reply: IPresentedReply) => void) => {
          presentReply = listener;
          return () => { if (presentReply === listener) presentReply = undefined; };
        },
        setSaveBeforeTurn: (on: boolean) => { saveBeforeTurnCalls.push(on); },
        setAnswerForwarding: (on: boolean) => { answerForwardingCalls.push(on); },
        setLogForwarding: (enabled: boolean) => {
          forwardingCalls.push(enabled);
          if (enabled) forwarder.registerChatLogSink(transport); else forwarder.unregisterChatLogSink(transport);
        },
      };
      return transport;
    }),
  };
});

const mockMatch = matchAssistant as jest.Mock;

const activity = _activity as unknown as Activity;
const page = getVisiblePages(activity)[1];
// No activityUrl → the sidebar uses the no-backend DebugTransport (no Firebase in these tests).
const identity: ChatIdentity = { source: "s", runKey: "run-key-123456", ownerFields: { run_key: "run-key-123456" } };

const outline: ChatOutlineActivity[] = [{ id: activity.id, name: activity.name, pages: getVisiblePages(activity) }];

const renderSidebar = (fullWidth: boolean) =>
  render(
    <ChatSidebar
      fullWidth={fullWidth}
      activity={activity}
      page={page}
      hints={{ activityTitle: activity.name, pageNumber: 2, pageCount: 5 }}
      identity={identity}
      outline={outline}
    />
  );

const openChat = () => act(() => { fireEvent.click(screen.getByTestId("chat-launcher")); });

describe("ChatSidebar", () => {
  afterEach(() => {
    resetInteractiveHostForTests();
    document.body.classList.remove("ap-chat-open", "ap-chat-push-open");
  });

  it("starts closed with an accessible launcher", () => {
    renderSidebar(true);
    const launcher = screen.getByTestId("chat-launcher");
    expect(launcher).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByTestId("chat-sidebar")).toBeNull();
  });

  it("opens the panel and shows the tutor header", () => {
    renderSidebar(true);
    openChat();
    expect(screen.getByTestId("chat-sidebar")).toBeInTheDocument();
    expect(screen.getByTestId("chat-header")).toHaveTextContent("Ask the Tutor");
  });

  // A responsive (fullWidth) activity gets PUSH: the activity reflows to make room, driven by the
  // ap-chat-push-open body class. This path was unreachable while kForceOverlay was set, so it had no
  // coverage at all.
  it("uses push mode for a responsive activity and reflows the activity", () => {
    renderSidebar(true);
    expect(screen.getByTestId("chat-launcher")).toHaveClass("push");
    openChat();
    expect(screen.getByTestId("chat-sidebar")).toHaveClass("push");
    expect(document.body.classList.contains("ap-chat-open")).toBe(true);
    expect(document.body.classList.contains("ap-chat-push-open")).toBe(true);
  });

  // A fixed-width activity gets OVERLAY: the drawer floats over the page and the activity is never
  // narrowed (that would break its fixed-width interactives).
  it("uses overlay mode for a fixed-width activity and never reflows the activity", () => {
    renderSidebar(false);
    expect(screen.getByTestId("chat-launcher")).toHaveClass("overlay");
    openChat();
    expect(screen.getByTestId("chat-sidebar")).toHaveClass("overlay");
    // still offsets AP's fixed right-edge UI...
    expect(document.body.classList.contains("ap-chat-open")).toBe(true);
    // ...but does not reflow the activity itself
    expect(document.body.classList.contains("ap-chat-push-open")).toBe(false);
  });

  it("drops the reflow body classes when the chat closes", () => {
    renderSidebar(true);
    openChat();
    expect(document.body.classList.contains("ap-chat-open")).toBe(true);
    act(() => { fireEvent.click(screen.getByTestId("chat-close")); });
    expect(document.body.classList.contains("ap-chat-open")).toBe(false);
    expect(document.body.classList.contains("ap-chat-push-open")).toBe(false);
  });

  it("closes the drawer on Escape", () => {
    renderSidebar(false);
    openChat();
    expect(screen.getByTestId("chat-sidebar")).toBeInTheDocument();
    act(() => { fireEvent.keyDown(screen.getByTestId("chat-input"), { key: "Escape" }); });
    expect(screen.queryByTestId("chat-sidebar")).toBeNull();
    expect(screen.getByTestId("chat-launcher")).toBeInTheDocument();
  });

  it("leaves the page's interactive turns unavailable on the dry run", async () => {
    renderSidebar(false);
    expect(await answerToInteractiveTurn()).toEqual({ requestId: 1, error: "unavailable" });
  });

  it("registers the log sink only while the panel is open", () => {
    renderSidebar(false);
    expect(getChatLogSink()).toBeNull();

    openChat();
    expect(getChatLogSink()).not.toBeNull();

    act(() => { fireEvent.click(screen.getByTestId("chat-close")); });
    expect(getChatLogSink()).toBeNull();
  });
});

const liveActivity = { ...activity, id: 9, name: "Wildfire" } as Activity;
const [page1, page2, page3] = getVisiblePages(liveActivity);
const kActivityUrl = "https://authoring.concord.org/activities/9";
const learnerIdentity: ChatIdentity = {
  source: "s", activityUrl: kActivityUrl, learner: { uid: "uid-1", offeringId: "77" },
  ownerFields: { platform_id: "p", platform_user_id: "555", context_id: "c", resource_link_id: "77" },
};
const anonymousIdentity: ChatIdentity = {
  source: "s", runKey: "run-key-123456", activityUrl: kActivityUrl, ownerFields: { run_key: "run-key-123456" },
};
const liveOutline: ChatOutlineActivity[] = [{ id: 9, name: "Wildfire", pages: [page1, page2, page3] }];
const match = (overrides: Partial<AssistantMatch> = {}): AssistantMatch => ({
  provider: "foreverlearning", view: "page", studentCanChooseView: false, forwardLogsWhileClosed: false,
  uploadInteractiveState: false, ...overrides,
});

interface ILiveProps {
  p?: typeof page;
  identity?: ChatIdentity;
  hints?: object;
  fullWidth?: boolean;
  outline?: ChatOutlineActivity[];
  activity?: Activity;
}
const liveSidebar = ({ p = page1, identity: id = learnerIdentity, hints = { activityTitle: "Wildfire" },
    fullWidth = false, outline: o = liveOutline, activity: a = liveActivity }: ILiveProps = {}) =>
  <ChatSidebar fullWidth={fullWidth} activity={a} page={p} hints={hints} identity={id} outline={o} />;

const settle = () => act(async () => { await Promise.resolve(); });

// Starts a turn from an interactive and returns its phone, where the page's answer lands whenever it comes.
const startTurnFromInteractive = async () => {
  const phone = new MockInteractivePhone();
  addHostedInteractive("sim", phone);
  await act(async () => {
    phone.fakeMessage("startAiTurn", { requestId: 1, targetId: "help", replyTo: "chat" });
    for (let i = 0; i < 10; i++) await Promise.resolve();
  });
  return phone;
};
// What the page answers a turn an interactive starts.
const answerToInteractiveTurn = async () => {
  const phone = await startTurnFromInteractive();
  const answers = phone.postsOf("aiTurnStarted");
  expect(answers).toHaveLength(1);
  return answers[0].content;
};

describe("ChatSidebar on the live path", () => {
  beforeEach(() => {
    constructed.length = 0;
    forwardingCalls.length = 0;
    forwardingGaps.length = 0;
    saveBeforeTurnCalls.length = 0;
    savesAtTurnStart.length = 0;
    answerForwardingCalls.length = 0;
    presentationChanges = 0;
    transportEvents.length = 0;
    mockMatch.mockReset();
    (FirestoreTransport as unknown as jest.Mock).mockClear();
  });
  afterEach(() => {
    resetInteractiveHostForTests();
    const sink = getChatLogSink();
    if (sink) unregisterChatLogSink(sink);
    document.body.classList.remove("ap-chat-open", "ap-chat-push-open");
  });

  it("hands the page's interactive turns to the live transport while the panel is mounted", async () => {
    mockMatch.mockResolvedValue(match());
    const { unmount } = render(liveSidebar());
    await settle();
    expect(constructed).toHaveLength(1);
    expect(await answerToInteractiveTurn()).toEqual({ requestId: 1, turnId: "turn-1" });
    unmount();
    const phone = await startTurnFromInteractive();
    expect(phone.postsOf("aiTurnStarted")).toEqual([]);
  });

  it("delivers a turn held before the lookup answers after the panel's effects have run", async () => {
    let answer: (m: AssistantMatch | null) => void = () => undefined;
    mockMatch.mockReturnValue(new Promise(resolve => { answer = resolve; }));
    render(liveSidebar());
    const phone = await startTurnFromInteractive();
    expect(phone.postsOf("aiTurnStarted")).toEqual([]);
    await act(async () => { answer(match({ uploadInteractiveState: true })); });
    await settle();
    expect(phone.postsOf("aiTurnStarted").map(p => p.content)).toEqual([{ requestId: 1, turnId: "turn-1" }]);
    expect(savesAtTurnStart).toEqual([[true]]);
  });

  it("renders nothing for a learner until the lookup answers", async () => {
    let answer: (m: AssistantMatch | null) => void = () => undefined;
    mockMatch.mockReturnValue(new Promise(resolve => { answer = resolve; }));
    render(liveSidebar());
    expect(screen.queryByTestId("chat-launcher")).toBeNull();
    await act(async () => { answer(match()); });
    expect(screen.getByTestId("chat-launcher")).toBeInTheDocument();
  });

  it("hides the launcher and declines interactive turns when the lookup fails", async () => {
    mockMatch.mockResolvedValue(kLookupFailed);
    render(liveSidebar());
    await settle();
    expect(screen.queryByTestId("chat-launcher")).toBeNull();
    expect(await answerToInteractiveTurn()).toEqual({ requestId: 1, error: "unavailable" });
  });

  it("answers interactive turns at once on a page outside the assistant's pages", async () => {
    mockMatch.mockResolvedValue(match({ pageIds: [page2.id] }));
    const { rerender } = render(liveSidebar({ p: page1 }));
    await settle();
    expect(await answerToInteractiveTurn()).toEqual({ requestId: 1, error: "unavailable" });
    rerender(liveSidebar({ p: page2 }));
    await settle();
    expect(await answerToInteractiveTurn()).toEqual({ requestId: 1, turnId: "turn-1" });
  });

  it("asks once for a learner and never for an anonymous run", async () => {
    mockMatch.mockResolvedValue(null);
    const { rerender } = render(liveSidebar());
    await settle();
    rerender(liveSidebar({ p: page2 }));
    await settle();
    expect(mockMatch).toHaveBeenCalledTimes(1);
    expect(mockMatch).toHaveBeenCalledWith(kActivityUrl);
    mockMatch.mockClear();
    render(liveSidebar({ identity: anonymousIdentity }));
    await settle();
    expect(mockMatch).not.toHaveBeenCalled();
  });

  it("shows the chat only on the assistant's pages", async () => {
    mockMatch.mockResolvedValue(match({ pageIds: [page2.id], forwardLogsWhileClosed: true }));
    const { rerender } = render(liveSidebar({ p: page1 }));
    await settle();
    expect(screen.queryByTestId("chat-launcher")).toBeNull();
    rerender(liveSidebar({ p: page2 }));
    expect(screen.getByTestId("chat-launcher")).toBeInTheDocument();
    expect(getChatLogSink()).not.toBeNull();
    rerender(liveSidebar({ p: page1 }));
    expect(screen.queryByTestId("chat-launcher")).toBeNull();
    expect(getChatLogSink()).toBeNull();
  });

  it.each(["page", "activity"] as const)(
    "keeps one transport across a learner's pages in the %s view, on the offering path", async view => {
      mockMatch.mockResolvedValue(match({ view }));
      const { rerender } = render(liveSidebar({ p: page1 }));
      await settle();
      rerender(liveSidebar({ p: page2 }));
      expect(constructed).toHaveLength(1);
      expect(constructed[0].path).toEqual({ kind: "learner", source: "s", uid: "uid-1", offeringId: "77" });
      expect(constructed[0].activityId).toBe(9);
      expect(constructed[0].getLive().pageId).toBe(page2.id);
    });

  it("builds a new transport per page for an anonymous run", async () => {
    const { rerender } = render(liveSidebar({ identity: anonymousIdentity, p: page1 }));
    await settle();
    rerender(liveSidebar({ identity: anonymousIdentity, p: page2 }));
    expect(constructed.map(c => c.path)).toEqual([
      { kind: "anonymous", source: "s", key: "run-key-123456", activityId: 9, pageId: page1.id },
      { kind: "anonymous", source: "s", key: "run-key-123456", activityId: 9, pageId: page2.id },
    ]);
  });

  it("builds the next activity's transport on the same offering path", async () => {
    mockMatch.mockResolvedValue(match());
    const { unmount } = render(liveSidebar());
    await settle();
    unmount();
    const next = { ...liveActivity, id: 10 } as Activity;
    render(liveSidebar({ activity: next, outline: [...liveOutline, { id: 10, name: "Next", pages: [page1] }] }));
    await settle();
    expect(constructed).toHaveLength(2);
    expect(constructed[1].path).toEqual(constructed[0].path);
    expect(constructed[1].activityId).toBe(10);
  });

  it("reads new hints at write time without rebuilding the transport", async () => {
    mockMatch.mockResolvedValue(match());
    const { rerender } = render(liveSidebar({ hints: { activityTitle: "Wildfire" } }));
    await settle();
    rerender(liveSidebar({ hints: { activityTitle: "Wildfire", sequenceTitle: "Fire" } }));
    expect(constructed).toHaveLength(1);
    expect(constructed[0].getLive().hints).toEqual({ activityTitle: "Wildfire", sequenceTitle: "Fire" });
  });

  it("reports a new page visit after a page change and after returning to a page", async () => {
    mockMatch.mockResolvedValue(match({ view: "activity" }));
    const { rerender } = render(liveSidebar({ p: page1 }));
    await settle();
    const first = constructed[0].getLive().pageVisitId;
    rerender(liveSidebar({ p: page2 }));
    const second = constructed[0].getLive().pageVisitId;
    rerender(liveSidebar({ p: page1 }));
    const third = constructed[0].getLive().pageVisitId;
    expect(new Set([first, second, third]).size).toBe(3);
  });

  it("holds the current page visit's lock and lets go of it on a page change and on unmount", async () => {
    const locks = installFakeLocks();
    try {
      mockMatch.mockResolvedValue(match({ view: "activity" }));
      const { rerender, unmount } = render(liveSidebar({ p: page1 }));
      await settle();
      const first = `ap-chat-visit-${constructed[0].getLive().pageVisitId}`;
      expect(locks.isHeld(first)).toBe(true);
      rerender(liveSidebar({ p: page2 }));
      await settle();
      const second = `ap-chat-visit-${constructed[0].getLive().pageVisitId}`;
      expect(locks.isHeld(first)).toBe(false);
      expect(locks.isHeld(second)).toBe(true);
      unmount();
      await settle();
      expect(locks.isHeld(second)).toBe(false);
    } finally {
      removeFakeLocks();
    }
  });

  it("tells the transport when the panel opens or closes and when the page changes", async () => {
    mockMatch.mockResolvedValue(match({ view: "activity" }));
    const { rerender } = render(liveSidebar({ p: page1 }));
    await settle();
    const before = presentationChanges;
    expect(constructed[0].getLive().panelOpen).toBe(false);
    openChat();
    expect(presentationChanges).toBe(before + 1);
    expect(constructed[0].getLive().panelOpen).toBe(true);
    rerender(liveSidebar({ p: page2 }));
    expect(presentationChanges).toBe(before + 2);
    act(() => { fireEvent.click(screen.getByTestId("chat-close")); });
    expect(presentationChanges).toBe(before + 3);
    expect(constructed[0].getLive().panelOpen).toBe(false);
  });

  it("leaves a shown highlight up while the panel opens and closes, and takes it down on a page change", async () => {
    mockMatch.mockResolvedValue(match({ view: "activity" }));
    const { rerender } = render(liveSidebar({ p: page1 }));
    await settle();
    const phone = new MockInteractivePhone();
    addHostedInteractive("wild", phone);
    setHostedSupport("wild", { guidance: true });
    phone.fakeMessage("guidanceTargets", { targets: [{ id: "start", label: "Start", visible: true }] });
    expect(presentReply).toBeDefined();
    await act(async () => {
      presentReply?.({
        replyId: "a1", needsReservation: false,
        visit: { pageVisitId: constructed[0].getLive().pageVisitId, activityId: 1, pageId: page1.id },
        directives: [{ kind: "highlight", highlight: {
          label: "Press Start", interactiveId: "wild", targetId: "start", directiveId: "d1",
          basis: basisOf("wild")!, order: 0,
        } }],
      });
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
    const shown = phone.postsOf("showGuidanceStep");
    expect(shown).toHaveLength(1);
    const log = jest.spyOn(Logger, "log").mockImplementation(() => undefined);
    phone.fakeMessage("guidanceStepStatus", { stepId: shown[0].content.stepId, status: "shown" });
    expect(log.mock.calls.map(([params]) => params)).toEqual([{
      event: "TutorGuidanceStep", interactive_id: "wild",
      parameters: { stepId: shown[0].content.stepId, status: "shown", targetId: "start", directiveId: "d1" },
    }]);
    log.mockRestore();
    openChat();
    act(() => { fireEvent.click(screen.getByTestId("chat-close")); });
    await settle();
    expect(phone.postsOf("endGuidanceStep")).toHaveLength(0);
    rerender(liveSidebar({ p: page2 }));
    await settle();
    expect(phone.postsOf("endGuidanceStep").map(p => p.content)).toEqual([{ stepId: shown[0].content.stepId }]);
  });

  it("logs a tour step's status with the tour's details through the presenter's listener", async () => {
    mockMatch.mockResolvedValue(match());
    render(liveSidebar());
    await settle();
    const phone = new MockInteractivePhone();
    addHostedInteractive("wild", phone);
    setHostedSupport("wild", { guidance: true });
    phone.fakeMessage("guidanceTargets", { targets: [{ id: "start", label: "Start", visible: true }] });
    await act(async () => {
      presentReply?.({
        replyId: "a1", needsReservation: false,
        visit: { pageVisitId: constructed[0].getLive().pageVisitId, activityId: 1, pageId: page1.id },
        directives: [{ kind: "tour", tour: {
          tourId: "t1", basis: basisOf("wild")!, order: 0,
          steps: [{ interactiveId: "wild", targetId: "start", text: "Press Start", advance: "button", receiptStepId: "s0" }],
        } }],
      });
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
    const shown = phone.postsOf("showGuidanceStep");
    expect(shown).toHaveLength(1);
    const log = jest.spyOn(Logger, "log").mockImplementation(() => undefined);
    phone.fakeMessage("guidanceStepStatus", { stepId: shown[0].content.stepId, status: "shown" });
    expect(log.mock.calls.map(([params]) => params)).toEqual([{
      event: "TutorGuidanceStep", interactive_id: "wild",
      parameters: {
        stepId: shown[0].content.stepId, status: "shown", targetId: "start", tourId: "t1", index: 0, count: 1,
        directiveId: "t1", directiveStepId: "s0",
      },
    }]);
    log.mockRestore();
  });

  it("takes down a shown highlight on unmount and logs no step status after", async () => {
    mockMatch.mockResolvedValue(match());
    const { unmount } = render(liveSidebar());
    await settle();
    const phone = new MockInteractivePhone();
    addHostedInteractive("wild", phone);
    setHostedSupport("wild", { guidance: true });
    phone.fakeMessage("guidanceTargets", { targets: [{ id: "start", label: "Start", visible: true }] });
    await act(async () => {
      presentReply?.({
        replyId: "a1", needsReservation: false,
        visit: { pageVisitId: constructed[0].getLive().pageVisitId, activityId: 1, pageId: page1.id },
        directives: [{ kind: "highlight", highlight: {
          label: "Press Start", interactiveId: "wild", targetId: "start", directiveId: "d1",
          basis: basisOf("wild")!, order: 0,
        } }],
      });
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
    const shown = phone.postsOf("showGuidanceStep");
    expect(shown).toHaveLength(1);
    const stepId = shown[0].content.stepId;
    const log = jest.spyOn(Logger, "log").mockImplementation(() => undefined);
    unmount();
    await settle();
    expect(phone.postsOf("endGuidanceStep").map(p => p.content)).toEqual([{ stepId }]);
    log.mockClear();
    phone.fakeMessage("guidanceStepStatus", { stepId, status: "shown" });
    const later = guidanceManager.showStep("wild", { targetId: "start", text: "Later", advance: "button" });
    phone.fakeMessage("guidanceStepStatus", { stepId: later.stepId, status: "shown" });
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
  });

  it("reports stale for a highlight still waiting for its grant before the panel lets go of the transport", async () => {
    mockMatch.mockResolvedValue(match({ pageIds: [page1.id] }));
    const { rerender } = render(liveSidebar({ p: page1 }));
    await settle();
    const transport = (FirestoreTransport as unknown as jest.Mock).mock.results[0].value;
    transport.reserve = () => new Promise<boolean>(() => undefined);
    transport.report = (target: { component: string }, status: string) => {
      transportEvents.push(`report ${target.component} ${status}`);
    };
    const phone = new MockInteractivePhone();
    addHostedInteractive("wild", phone);
    setHostedSupport("wild", { guidance: true });
    phone.fakeMessage("guidanceTargets", { targets: [{ id: "start", label: "Start", visible: true }] });
    await act(async () => {
      presentReply?.({
        replyId: "a1", needsReservation: true,
        visit: { pageVisitId: constructed[0].getLive().pageVisitId, activityId: 1, pageId: page1.id },
        directives: [{ kind: "highlight", highlight: {
          label: "Press Start", interactiveId: "wild", targetId: "start", directiveId: "d1",
          basis: basisOf("wild")!, order: 0,
        } }],
      });
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
    rerender(liveSidebar({ p: page2 }));
    expect(screen.queryByTestId("chat-launcher")).toBeNull();
    expect(transportEvents).toEqual(["report d1 stale", "unsubscribe"]);
  });

  it("stops presenting replies once unmounted", async () => {
    mockMatch.mockResolvedValue(match());
    const { unmount } = render(liveSidebar());
    await settle();
    expect(presentReply).toBeDefined();
    unmount();
    expect(presentReply).toBeUndefined();
  });

  describe("open state", () => {
    const openOn = async (props: ILiveProps) => {
      const result = render(liveSidebar(props));
      await settle();
      openChat();
      return result;
    };

    it.each([["a page-view match", match()], ["no match", null]])("closes on a page change for %s", async (_, m) => {
      mockMatch.mockResolvedValue(m);
      const { rerender } = await openOn({ p: page1 });
      rerender(liveSidebar({ p: page2 }));
      expect(screen.queryByTestId("chat-sidebar")).toBeNull();
    });

    it("stays open in the activity view across a page change, a layout change and a view switch", async () => {
      mockMatch.mockResolvedValue(match({ view: "activity", studentCanChooseView: true }));
      const { rerender } = await openOn({ p: page1 });
      rerender(liveSidebar({ p: page2 }));
      expect(screen.getByTestId("chat-sidebar")).toBeInTheDocument();
      rerender(liveSidebar({ p: page2, fullWidth: true }));
      expect(screen.getByTestId("chat-sidebar")).toBeInTheDocument();
      act(() => { fireEvent.click(screen.getByRole("button", { name: "This page" })); });
      expect(screen.getByTestId("chat-sidebar")).toBeInTheDocument();
    });

    it("closes on a page change for an anonymous run", async () => {
      const { rerender } = await openOn({ identity: anonymousIdentity, p: page1 });
      rerender(liveSidebar({ identity: anonymousIdentity, p: page2 }));
      expect(screen.queryByTestId("chat-sidebar")).toBeNull();
    });
  });

  describe("view", () => {
    const pressed = () => screen.getByTestId("chat-view-control").querySelector("[aria-pressed=true]")?.textContent;
    const choices = () => screen.getByTestId("chat-view-control").querySelectorAll("button").length;
    const sequenceOutline = [...liveOutline, { id: 10, name: "Next", pages: [page1] }];

    it("opens in the match's view", async () => {
      mockMatch.mockResolvedValue(match({ view: "activity", studentCanChooseView: true }));
      render(liveSidebar());
      await settle();
      openChat();
      expect(pressed()).toBe("This activity");
      expect(choices()).toBe(2);
    });

    it("opens in the page view with no control for a null match", async () => {
      mockMatch.mockResolvedValue(null);
      render(liveSidebar());
      await settle();
      openChat();
      expect(screen.queryByTestId("chat-view-control")).toBeNull();
      expect(screen.getByTestId("chat-empty")).toHaveTextContent("this page");
    });

    it("shows the sequence view as the activity view in a one-activity offering", async () => {
      mockMatch.mockResolvedValue(match({ view: "sequence" }));
      render(liveSidebar());
      await settle();
      openChat();
      expect(screen.queryByTestId("chat-view-control")).toBeNull();
      expect(screen.getByTestId("chat-empty")).toHaveTextContent("this activity");
    });

    it("offers three views in a multi-activity offering", async () => {
      mockMatch.mockResolvedValue(match({ view: "sequence", studentCanChooseView: true }));
      render(liveSidebar({ outline: sequenceOutline }));
      await settle();
      openChat();
      expect(pressed()).toBe("Whole sequence");
      expect(choices()).toBe(3);
    });

    const copyWith = async (m: AssistantMatch, props: ILiveProps) => {
      const writeText = jest.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
      mockMatch.mockResolvedValue(m);
      (FirestoreTransport as unknown as jest.Mock).mockImplementationOnce((opts: FirestoreTransportOptions) => {
        constructed.push(opts);
        return {
          subscribe: (onTurns: (t: ChatTurn[]) => void, onState: (s: ChatConversationState) => void) => {
            onTurns([{ id: "u1", sender: "user", text: "hi", activityId: 9, pageId: page1.id }]);
            onState({ status: "idle", recoveryOffered: false });
            return () => undefined;
          },
          sendUserMessage: async () => undefined,
          setLogForwarding: () => undefined,
        };
      });
      const { unmount } = render(liveSidebar(props));
      await settle();
      openChat();
      await act(async () => { fireEvent.click(screen.getByTestId("chat-copy")); });
      unmount();
      return writeText.mock.calls[0][0] as string;
    };
    const titled = { hints: { activityTitle: "Wildfire", sequenceTitle: "Fire", pageNumber: 1 } };

    it("titles the copied transcript for the view", async () => {
      expect(await copyWith(match(), titled)).toMatch(/^### Tutor chat — Wildfire, Page 1\n/);
      expect(await copyWith(match({ view: "activity" }), titled)).toMatch(/^### Tutor chat — Wildfire\n\n#### Page 1/);
      expect(await copyWith(match({ view: "sequence" }), { ...titled, outline: sequenceOutline }))
        .toMatch(/^### Tutor chat — Fire\n/);
    });
  });

  describe("log forwarding", () => {
    it("registers the sink only while open for an assistant that does not forward while closed", async () => {
      mockMatch.mockResolvedValue(match({ forwardLogsWhileClosed: false }));
      render(liveSidebar());
      await settle();
      expect(getChatLogSink()).toBeNull();
      openChat();
      expect(getChatLogSink()).not.toBeNull();
      act(() => { fireEvent.click(screen.getByTestId("chat-close")); });
      expect(getChatLogSink()).toBeNull();
    });

    it("keeps the sink registered while closed, across opening and closing, when the assistant asks", async () => {
      mockMatch.mockResolvedValue(match({ provider: "openai", forwardLogsWhileClosed: true }));
      render(liveSidebar());
      await settle();
      expect(getChatLogSink()).not.toBeNull();
      openChat();
      act(() => { fireEvent.click(screen.getByTestId("chat-close")); });
      expect(getChatLogSink()).not.toBeNull();
      expect(forwardingCalls).toEqual([true]);
    });

    it("notes a gap for each visit that starts without forwarding and each time forwarding stops", async () => {
      mockMatch.mockResolvedValue(match({ view: "activity", forwardLogsWhileClosed: false }));
      const { rerender } = render(liveSidebar({ p: page1 }));
      await settle();
      const visit = () => constructed[0].getLive().pageVisitId;
      const first = visit();
      expect(forwardingGaps).toEqual([first]);
      openChat();
      rerender(liveSidebar({ p: page2 }));
      const second = visit();
      expect(second).not.toBe(first);
      expect(forwardingGaps).toEqual([first]);
      act(() => { fireEvent.click(screen.getByTestId("chat-close")); });
      expect(forwardingGaps).toEqual([first, second]);
      rerender(liveSidebar({ p: page3 }));
      expect(forwardingGaps).toEqual([first, second, visit()]);
      expect(new Set(forwardingGaps).size).toBe(3);
    });

    it("notes no gap for an assistant that forwards while closed", async () => {
      mockMatch.mockResolvedValue(match({ view: "activity", forwardLogsWhileClosed: true }));
      const { rerender } = render(liveSidebar({ p: page1 }));
      await settle();
      openChat();
      act(() => { fireEvent.click(screen.getByTestId("chat-close")); });
      rerender(liveSidebar({ p: page2 }));
      expect(constructed).toHaveLength(1);
      expect(forwardingGaps).toEqual([]);
    });
  });

  it("tells the transport whether to save the page before a turn, from the assistant's setting", async () => {
    mockMatch.mockResolvedValue(match({ uploadInteractiveState: true }));
    const { unmount } = render(liveSidebar());
    await settle();
    expect(saveBeforeTurnCalls).toEqual([true]);
    unmount();
    saveBeforeTurnCalls.length = 0;
    mockMatch.mockResolvedValue(match({ uploadInteractiveState: false }));
    render(liveSidebar());
    await settle();
    expect(saveBeforeTurnCalls).toEqual([false]);
  });

  it("forwards saved answers for the transport's life when the assistant uploads them, whether the panel is open or not", async () => {
    mockMatch.mockResolvedValue(match({ uploadInteractiveState: true }));
    const { unmount } = render(liveSidebar());
    await settle();
    openChat();
    act(() => { fireEvent.click(screen.getByTestId("chat-close")); });
    expect(answerForwardingCalls).toEqual([true]);
    unmount();
    expect(answerForwardingCalls).toEqual([true, false]);
    answerForwardingCalls.length = 0;
    mockMatch.mockResolvedValue(match({ uploadInteractiveState: false }));
    render(liveSidebar());
    await settle();
    expect(answerForwardingCalls).toEqual([]);
  });

  it("tells the transport the student is typing only while the open composer holds unsent text", async () => {
    mockMatch.mockResolvedValue(match());
    render(liveSidebar());
    await settle();
    const typing = () => constructed[0].getLive().typing;
    expect(typing()).toBe(false);
    openChat();
    const input = screen.getByTestId("chat-input") as HTMLInputElement;
    act(() => { input.focus(); });
    fireEvent.change(input, { target: { value: "why" } });
    expect(typing()).toBe(true);
    act(() => { input.blur(); });
    expect(typing()).toBe(false);
    act(() => { input.focus(); });
    expect(typing()).toBe(true);
    act(() => { fireEvent.click(screen.getByTestId("chat-close")); });
    expect(typing()).toBe(false);
  });

  describe("unread indicator", () => {
    const kOpenName = "Open activity tutor chat";
    const kUnreadName = "Open activity tutor chat, new reply";
    const kAnnouncement = "New reply from the tutor";
    const here = { activityId: 9, pageId: page1.id };
    const question: ChatTurn = { id: "u1", sender: "user", text: "Why?", ...here };
    const answer: ChatTurn = { id: "a1", sender: "assistant", text: "Because.", ...here };
    const send = (turns: ChatTurn[]) => act(() => { emitTurns(turns); });
    const waiting = (replyWaiting: boolean) =>
      act(() => { emitState({ status: "idle", recoveryOffered: false, replyWaiting }); });
    const launcher = () => screen.getByTestId("chat-launcher");
    const dot = () => screen.queryByTestId("chat-launcher-reply");
    const status = () => screen.getByTestId("chat-launcher-status");
    const expectRead = () => {
      expect(dot()).toBeNull();
      expect(status()).toHaveTextContent(/^$/);
      expect(launcher()).toHaveAttribute("aria-label", kOpenName);
    };
    const expectUnread = () => {
      expect(dot()).toBeInTheDocument();
      expect(status()).toHaveTextContent(kAnnouncement);
      expect(launcher()).toHaveAttribute("aria-label", kUnreadName);
    };
    const close = () => act(() => { fireEvent.click(screen.getByTestId("chat-close")); });
    const mount = async (props: ILiveProps = {}, view: ChatView = "activity") => {
      mockMatch.mockResolvedValue(match({ view }));
      const result = render(liveSidebar(props));
      await settle();
      return result;
    };

    it("sets the dot, the announcement and the launcher's name for a reply that arrives while closed, and opening clears them", async () => {
      await mount();
      send([question]);
      expectRead();
      send([question, answer]);
      expectUnread();
      expect(status()).toHaveAttribute("role", "status");
      expect(launcher()).not.toContainElement(status());
      expect(document.activeElement).toBe(document.body);
      openChat();
      expect(dot()).toBeNull();
      close();
      expectRead();
    });

    it("sets nothing for a reply in the history, a quiet reply, a debug turn or one that arrived while open", async () => {
      await mount();
      send([{ ...answer, id: "h1", fromHistory: true }]);
      expectRead();
      send([{ ...answer, id: "h1", fromHistory: true }, question, { ...answer, quiet: true }]);
      expectRead();
      send([question, { ...answer, id: "d1", variant: "debug" }]);
      expectRead();
      openChat();
      send([question, answer]);
      close();
      expectRead();
      send([question, answer, { ...question, id: "u2" }]);
      expectRead();
    });

    it("sets the dot for a system line that arrives as a reply does, and not for other system lines", async () => {
      const line: ChatTurn = { id: "a1-help-line", sender: "system", text: "Nothing new to add yet.", ...here };
      await mount();
      send([question, line, { ...line, id: "n1", arrival: true, quiet: true }]);
      expectRead();
      send([question, line, { ...line, id: "n1", arrival: true, quiet: true }, { ...line, id: "n2", arrival: true }]);
      expectUnread();
    });

    it("sets no dot for a reply the panel's page view hides, and none for a page change that shows it", async () => {
      const { rerender } = await mount({}, "page");
      const there = { ...answer, id: "a2", pageId: page2.id };
      send([question, there]);
      expectRead();
      rerender(liveSidebar({ p: page2 }));
      await settle();
      expectRead();
      send([question, there, { ...answer, id: "a3", pageId: page2.id }]);
      expectUnread();
    });

    it("hides the dot on a page whose view hides the unread reply, and shows it again back on its page", async () => {
      const { rerender } = await mount({}, "page");
      send([question, answer]);
      expectUnread();
      rerender(liveSidebar({ p: page2 }));
      await settle();
      expectRead();
      rerender(liveSidebar({ p: page1 }));
      await settle();
      expectUnread();
    });

    it("sets the dot for a reply waiting for the panel, and clears it when the reply stops waiting first", async () => {
      await mount();
      waiting(true);
      expectUnread();
      waiting(false);
      expectRead();
      waiting(true);
      openChat();
      expect(dot()).toBeNull();
    });

    it("keeps the dot for an arrived reply when a waiting reply turns quiet", async () => {
      await mount();
      send([question, answer]);
      waiting(true);
      waiting(false);
      expectUnread();
    });

    it("clears the dot when a page change brings an anonymous run's next conversation", async () => {
      const { rerender } = await mount({ identity: anonymousIdentity, p: page1 });
      send([question, answer]);
      expectUnread();
      rerender(liveSidebar({ identity: anonymousIdentity, p: page2 }));
      await settle();
      expect(constructed).toHaveLength(2);
      expectRead();
    });

    it("draws the reply dot apart from the typing dot, each with its own name", async () => {
      await mount();
      send([question, answer]);
      act(() => { emitState({ status: "generating", recoveryOffered: false }); });
      const typing = screen.getByTestId("chat-launcher-unread");
      expect(typing).toHaveAttribute("aria-label", "Tutor is typing");
      expect(dot()).not.toBe(typing);
      expect(dot()).toHaveAttribute("aria-hidden", "true");
      expect(dot()).toHaveClass("chat-launcher-reply");
      expect(typing).not.toHaveClass("chat-launcher-reply");
      expect(launcher()).toHaveAttribute("aria-label", kUnreadName);
    });
  });
});

describe("ChatSidebar with the fake assistant", () => {
  beforeEach(() => {
    constructed.length = 0;
    mockMatch.mockReset();
    window.history.replaceState(null, "", "/?chatDebug=fake");
  });
  afterEach(() => {
    resetInteractiveHostForTests();
    window.history.replaceState(null, "", "/");
    document.body.classList.remove("ap-chat-open", "ap-chat-push-open");
  });

  it("answers from the fake for a learner, with no lookup and no live transport", async () => {
    render(liveSidebar({ p: page1 }));
    await settle();
    openChat();
    fireEvent.change(screen.getByTestId("chat-input"), { target: { value: "hi" } });
    fireEvent.submit(screen.getByTestId("chat-composer"));
    expect(await screen.findByText('You said: "hi". What do you notice?')).toBeInTheDocument();
    expect(mockMatch).not.toHaveBeenCalled();
    expect(constructed).toHaveLength(0);
  });

  it("answers the page's interactive turns", async () => {
    render(liveSidebar({ p: page1 }));
    await settle();
    expect(await answerToInteractiveTurn()).toEqual({ requestId: 1, turnId: expect.any(String) });
    openChat();
    expect(await screen.findByText(kFakeHelpReply)).toBeInTheDocument();
  });

  it("shows its highlights inside an interactive that declares targets, with each receipt as a debug row", async () => {
    render(liveSidebar({ p: page1 }));
    await settle();
    const phone = new MockInteractivePhone();
    addHostedInteractive("wild", phone);
    setHostedSupport("wild", { guidance: true });
    phone.fakeMessage("guidanceTargets", { targets: [{ id: "start", label: "Start", visible: true }] });
    openChat();
    fireEvent.change(screen.getByTestId("chat-input"), { target: { value: "/highlight" } });
    fireEvent.submit(screen.getByTestId("chat-composer"));
    await waitFor(() => expect(phone.postsOf("showGuidanceStep")).toHaveLength(1));
    expect(phone.postsOf("showGuidanceStep")[0].content).toMatchObject({ targetId: "start", text: "Start" });
    expect(screen.getAllByTestId("chat-row-debug")).toHaveLength(1);
    const { stepId } = phone.postsOf("showGuidanceStep")[0].content;
    act(() => phone.fakeMessage("guidanceStepStatus", { stepId, status: "shown" }));
    await waitFor(() => expect(screen.getAllByTestId("chat-row-debug")).toHaveLength(2));
  });
});

describe("outlineDividerLabel", () => {
  const named = { ...page, id: 2, name: "Fire spread" } as typeof page;
  const unnamed = { ...page, id: 3, name: undefined } as unknown as typeof page;
  const first = { ...page, id: 1, name: "Intro" } as typeof page;
  const label = outlineDividerLabel([
    { id: 1, name: "Basics", pages: [first] },
    { id: 9, name: "Fire behavior", pages: [first, named, unnamed] },
  ]);

  it("names the page by its number and name", () => {
    expect(label({ activityId: 9, pageId: 2 }, false)).toBe("Page 2: Fire spread");
    expect(label({ activityId: 9, pageId: 3 }, false)).toBe("Page 3");
  });

  it("names the activity too when asked", () => {
    expect(label({ activityId: 9, pageId: 1 }, true)).toBe("Activity 2: Fire behavior, page 1: Intro");
  });

  it("labels a page or activity not in the outline as an earlier page", () => {
    expect(label({ activityId: 9, pageId: 99 }, false)).toBe("Earlier page");
    expect(label({ activityId: 5, pageId: 1 }, true)).toBe("Earlier page");
  });
});
