import { defaultAiActionTimeout } from "@concord-consortium/interactive-api-host";
import { FakeAssistantTransport, kFakeHelpReply } from "./transport-fake";
import { ChatConversationState, ChatTurn } from "./transport";
import { noticeText } from "./chat-contract";
import { kReplyTimeoutMs } from "./receipts";
import { DirectivePresenter, IPresentedReply } from "./directive-presenter";
import {
  addHostedInteractive, addStepStatusListener, aiManager, basisOf, kTurnPrepareMs, removeHostedInteractive,
  resetInteractiveHostForTests, setHostedSupport, setTurnHandler
} from "../interactive-host/interactive-host";
import { MockInteractivePhone } from "../../test-utils/mock-interactive-phone";

jest.mock("../../lib/logger", () => ({ Logger: { log: jest.fn() } }));

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

describe("FakeAssistantTransport", () => {
  let transport: FakeAssistantTransport;
  let turns: ChatTurn[];
  let state: ChatConversationState;
  let pageVisitId: string;
  let presented: IPresentedReply[];
  let unsubscribe: () => void;

  beforeEach(() => {
    jest.useFakeTimers();
    pageVisitId = "visit-1";
    presented = [];
    transport = new FakeAssistantTransport({ getLive: () => ({ pageId: 2000, pageVisitId }), activityId: 9 });
    unsubscribe = transport.subscribe(t => { turns = t; }, s => { state = s; });
    transport.onReplyPresented(reply => presented.push(reply));
  });

  afterEach(() => {
    resetInteractiveHostForTests();
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  const send = async (text: string) => {
    const sent = transport.sendUserMessage(text);
    jest.runAllTimers();
    await sent;
  };
  const recover = async (action: "retry" | "continue" | "new_session") => {
    const recovered = transport.recover(action);
    jest.runAllTimers();
    await recovered;
  };
  const texts = () => turns.map(t => `${t.sender}: ${t.text}`);

  it("never reuses a turn id from another fake conversation", async () => {
    await send("hello");
    let other: ChatTurn[] = [];
    const next = new FakeAssistantTransport({ getLive: () => ({ pageId: 2001, pageVisitId: "visit-2" }), activityId: 9 });
    const unsubscribeNext = next.subscribe(t => { other = t; }, () => undefined);
    const sent = next.sendUserMessage("hello");
    jest.runAllTimers();
    await sent;
    expect(turns).toHaveLength(2);
    expect(other).toHaveLength(2);
    expect(other.map(t => t.id).filter(id => turns.some(t => t.id === id))).toEqual([]);
    unsubscribeNext();
  });

  it("starts idle with no turns", () => {
    expect(turns).toEqual([]);
    expect(state).toEqual({ status: "idle", recoveryOffered: false });
  });

  it("resolves the send before the reply, which arrives in a later task", async () => {
    await transport.sendUserMessage("hello");
    expect(texts()).toEqual(["user: hello"]);
    expect(state.status).toBe("generating");
    jest.runAllTimers();
    expect(texts()).toEqual(["user: hello", 'assistant: You said: "hello". What do you notice?']);
    expect(state).toEqual({ status: "idle", recoveryOffered: false });
  });

  it("sends highlights for /highlight", async () => {
    await send("/highlight");
    expect(texts()).toEqual(["user: /highlight", "assistant: Look at the wind controls and the terrain map."]);
    expect(state).toEqual({ status: "idle", recoveryOffered: false });
    expect(turns[1].highlights).toEqual([{ label: "Wind speed" }, { label: "Terrain map" }]);
    expect(presented).toEqual([]);
  });

  it("gives no reply to a typed /noreply", async () => {
    await send("/noreply");
    expect(texts()).toEqual(["user: /noreply"]);
    expect(state).toEqual({ status: "idle", recoveryOffered: false });
  });

  it("answers /tour in plain text when no interactive declares targets", async () => {
    await send("/tour");
    expect(texts()).toEqual(["user: /tour", "assistant: There is nothing on this page to take a tour of."]);
    expect(presented).toEqual([]);
  });

  it("reports an error code for /error with no recovery", async () => {
    await send("/error");
    expect(state).toEqual({ status: "error", errorCode: "FAKE_ERROR", recoveryOffered: false });
    expect(turns).toHaveLength(1);
  });

  it.each([
    ["retryable", "HTTP_429", "error"],
    ["unknown", "DELIVERY_UNCONFIRMED", "error"],
    ["failed", "FAKE_TURN_FAILED", "error"],
    ["blocked", "FAKE_IDEMPOTENCY_CONFLICT", "error"],
    ["closed", "FAKE_SESSION_ENDED", "idle"],
  ] as const)("offers recovery for /%s", async (deliveryState, code, status) => {
    await send(`/${deliveryState}`);
    expect(turns[1]).toMatchObject({ sender: "system", text: noticeText(deliveryState, undefined) });
    expect(state).toMatchObject({ status, recoveryOffered: true, delivery: { state: deliveryState, code, messageId: turns[0].id } });
  });

  it.each([
    ["/policy", "failed", "DEVELOPER_POLICY_BLOCKED", "continue"],
    ["/paused", "retryable", "DEVELOPER_MISUSE_COOLDOWN", "retry"],
  ] as const)("offers %s with ForeverLearning's code and its state's action", async (command, deliveryState, code, action) => {
    await send(command);
    expect(turns[1]).toMatchObject({ sender: "system", text: noticeText(deliveryState, undefined) });
    expect(state).toMatchObject({ status: "error", recoveryOffered: true, delivery: { state: deliveryState, code } });
    await recover(action);
    expect(state.recoveryOffered).toBe(false);
  });

  it("refuses a send while recovery is offered", async () => {
    await send("/failed");
    await expect(transport.sendUserMessage("again")).rejects.toThrow();
    expect(turns).toHaveLength(2);
  });

  it("retries a saved message with a recovered notice and a reply, in a later task", async () => {
    await send("/retryable");
    await transport.recover("retry");
    expect(turns).toHaveLength(2);
    jest.runAllTimers();
    expect(texts().slice(2)).toEqual([
      `system: ${noticeText("retryable", "recovered")}`,
      "assistant: Here is the reply to your saved message.",
    ]);
    expect(state).toEqual({ status: "idle", recoveryOffered: false });
  });

  it("continues past a failed message", async () => {
    await send("/failed");
    await recover("continue");
    expect(texts().slice(2)).toEqual([`system: ${noticeText("failed", "continued")}`]);
    expect(state.recoveryOffered).toBe(false);
  });

  it("starts a new session after a closed one", async () => {
    await send("/closed");
    await recover("new_session");
    expect(texts().slice(2)).toEqual([`system: ${noticeText("new_session", undefined)}`]);
    expect(state.recoveryOffered).toBe(false);
  });

  it("refuses a recovery action that does not match the delivery", async () => {
    await send("/failed");
    await expect(transport.recover("retry")).rejects.toThrow();
    expect(state.recoveryOffered).toBe(true);
  });

  it("refuses a recovery action once recovery is done", async () => {
    await send("/failed");
    await recover("continue");
    await expect(transport.recover("continue")).rejects.toThrow();
  });

  it("continues past a blocked message, and refuses to retry it", async () => {
    await send("/blocked");
    await expect(transport.recover("retry")).rejects.toThrow();
    await recover("continue");
    expect(texts().slice(2)).toEqual([`system: ${noticeText("blocked", "continued")}`]);
    expect(state.recoveryOffered).toBe(false);
  });

  const debugRows = () => turns.filter(t => t.variant === "debug").map(t => t.text);
  // Runs the zero-delay tasks, each after the microtasks before it as a browser would; longer timers stay put.
  const settle = async () => {
    for (let i = 0; i < 5; i++) {
      await flush();
      jest.advanceTimersByTime(1);
    }
    await flush();
  };
  const sendAndSettle = async (text: string) => {
    await transport.sendUserMessage(text);
    await settle();
  };

  it("shows the event as a debug row", () => {
    transport.writeChangeEvent({
      name: "setting_change", directive_id: "d-1", authorization_ref: "k-1", command_id: "c-1", outcome: "rejected",
      details: { target_id: "wind-speed", requested: 10, from: 0, to: 0 },
    });
    expect(debugRows()).toEqual([
      'Event: setting_change rejected {"target_id":"wind-speed","requested":10,"from":0,"to":0} '
        + "(directive d-1, confirmation k-1, command c-1)",
    ]);
  });

  describe("interactive turns", () => {
    let phone: MockInteractivePhone;
    let sendReply: jest.SpyInstance;

    beforeEach(() => {
      phone = new MockInteractivePhone();
      addHostedInteractive("sim", phone);
      sendReply = jest.spyOn(aiManager, "sendReply").mockReturnValue(true);
    });

    const start = (text: string | undefined, replyTo: "interactive" | "chat" = "interactive") =>
      transport.startInteractiveTurn("sim", { targetId: "help", replyTo, ...(text !== undefined ? { text } : {}) });

    it("answers with the turn's id before any reply, and replies in a later task", async () => {
      const decision = await start("why?");
      expect(decision).toEqual({ turnId: turns[0].id });
      expect(turns).toHaveLength(1);
      expect(turns[0]).toMatchObject({ sender: "user", text: "why?", fromInteractive: true });
      expect(sendReply).not.toHaveBeenCalled();
      await settle();
      expect(sendReply.mock.calls).toEqual([[turns[0].id, { text: 'You said: "why?". What do you notice?' }]]);
      expect(turns[1]).toMatchObject({ sender: "assistant", quiet: true });
      expect(debugRows()).toEqual(["Receipt: message none reserved"]);
    });

    it("sends a canned Help reply to a turn with no text", async () => {
      await start(undefined);
      await settle();
      expect(sendReply.mock.calls).toEqual([[turns[0].id, { text: kFakeHelpReply }]]);
      expect(turns[0]).toMatchObject({ text: "", fromInteractive: true });
    });

    it("sends a silent reply to /noreply, never reserved", async () => {
      await start("/noreply");
      await settle();
      expect(sendReply.mock.calls).toEqual([[turns[0].id, { noReply: true }]]);
      expect(turns).toHaveLength(1);
      expect(debugRows()).toEqual([]);
    });

    it("reports a reply stale and fails it when the page visit changed before the grant", async () => {
      await start("why?");
      jest.runOnlyPendingTimers();
      pageVisitId = "visit-2";
      await settle();
      expect(sendReply.mock.calls).toEqual([[turns[0].id, { error: "failed" }]]);
      expect(debugRows()).toEqual(["Receipt: message none reserved", "Receipt: message none stale"]);
    });

    it("reports a reply stale and fails it when the interactive reloaded before the grant", async () => {
      await start("why?");
      jest.advanceTimersByTime(1);
      addHostedInteractive("sim", new MockInteractivePhone());
      await settle();
      expect(pageVisitId).toBe("visit-1");
      expect(sendReply.mock.calls).toEqual([[turns[0].id, { error: "failed" }]]);
      expect(debugRows()).toEqual(["Receipt: message none reserved", "Receipt: message none stale"]);
    });

    it("reports a reply unavailable when the AI manager cannot send it", async () => {
      sendReply.mockReturnValue(false);
      await start("why?");
      await settle();
      expect(sendReply).toHaveBeenCalledTimes(1);
      expect(debugRows()).toEqual(["Receipt: message none reserved", "Receipt: message none unavailable"]);
    });

    it("refuses a turn while recovery is offered", async () => {
      await send("/retryable");
      expect(state.recoveryOffered).toBe(true);
      expect(await start("why?")).toEqual({ error: "refused" });
      expect(turns).toHaveLength(2);
    });

    it("adds an ordinary reply in the panel for a turn that asked for the chat", async () => {
      await start("why?", "chat");
      await settle();
      expect(sendReply).not.toHaveBeenCalled();
      expect(turns[1]).toEqual({ id: expect.any(String), sender: "assistant", text: 'You said: "why?". What do you notice?' });
      expect(debugRows()).toEqual([]);
    });
  });

  describe("with the real AI manager", () => {
    let phone: MockInteractivePhone;

    beforeEach(() => {
      phone = new MockInteractivePhone();
      addHostedInteractive("sim", phone);
      setHostedSupport("sim", { aiConversation: true, guidance: true });
      setTurnHandler((id, request) => transport.startInteractiveTurn(id, request));
    });

    it.each([
      ["why?", { text: 'You said: "why?". What do you notice?' }],
      ["/noreply", { noReply: true }],
    ])("posts the reply to %s as aiReply after aiTurnStarted", async (text, content) => {
      phone.fakeMessage("startAiTurn", { requestId: 1, targetId: "help", replyTo: "interactive", text });
      await settle();
      const posted = phone.posts.filter(p => p.message === "aiTurnStarted" || p.message === "aiReply");
      expect(posted.map(p => p.message)).toEqual(["aiTurnStarted", "aiReply"]);
      expect(posted[1].content).toEqual({ turnId: posted[0].content.turnId, ...content });
    });

    const startTurn = async (text: string) => {
      phone.fakeMessage("startAiTurn", { requestId: 1, targetId: "help", replyTo: "interactive", text });
      await settle();
      const replies = phone.postsOf("aiReply");
      expect(replies).toHaveLength(1);
      return replies[0].content.turnId as string;
    };
    const kReplyRows = ["Receipt: message none reserved"];

    it("reports a reply unknown when the interactive does not report it in time, and ignores a later report", async () => {
      const turnId = await startTurn("why?");
      jest.advanceTimersByTime(kReplyTimeoutMs - 10);
      expect(debugRows()).toEqual(kReplyRows);
      jest.advanceTimersByTime(10);
      expect(debugRows()).toEqual([...kReplyRows, "Receipt: message none unknown"]);
      phone.fakeMessage("aiReplyStatus", { turnId, shown: true });
      expect(debugRows()).toEqual([...kReplyRows, "Receipt: message none unknown"]);
    });

    it("reports a reply unknown when the interactive reloads before reporting it", async () => {
      await startTurn("why?");
      addHostedInteractive("sim", new MockInteractivePhone());
      expect(debugRows()).toEqual([...kReplyRows, "Receipt: message none unknown"]);
      jest.advanceTimersByTime(kReplyTimeoutMs);
      expect(debugRows()).toHaveLength(2);
    });

    it("reports a waiting reply unknown when the transport is unsubscribed", async () => {
      await startTurn("why?");
      unsubscribe();
      expect(debugRows()).toEqual([...kReplyRows, "Receipt: message none unknown"]);
    });

    it("reports a waiting reply unknown when the interactive is removed", async () => {
      await startTurn("why?");
      removeHostedInteractive("sim");
      expect(debugRows()).toEqual([...kReplyRows, "Receipt: message none unknown"]);
    });

    it("reports a waiting reply unknown when the page visit has ended", async () => {
      await startTurn("why?");
      pageVisitId = "visit-2";
      expect(debugRows()).toEqual(kReplyRows);
      phone.fakeMessage("guidanceTargets", { targets: [] });
      expect(debugRows()).toEqual([...kReplyRows, "Receipt: message none unknown"]);
    });

    it.each([
      ["before its reply is composed", 0, []],
      ["while its reservation is pending", 1, [...kReplyRows, "Receipt: message none unknown"]],
    ])("fails a turn when the transport is unsubscribed %s", async (_when, ticks, rows) => {
      phone.fakeMessage("startAiTurn", { requestId: 1, targetId: "help", replyTo: "interactive", text: "why?" });
      await flush();
      expect(phone.postsOf("aiTurnStarted")).toHaveLength(1);
      if (ticks) jest.advanceTimersByTime(1);
      unsubscribe();
      await settle();
      jest.advanceTimersByTime(kReplyTimeoutMs);
      const replies = phone.postsOf("aiReply");
      expect(replies).toHaveLength(1);
      expect(replies[0].content).toEqual({ turnId: expect.any(String), error: "failed" });
      // Subscribing again shows every row written meanwhile.
      transport.subscribe(t => { turns = t; }, () => undefined);
      expect(debugRows()).toEqual(rows);
    });

    it("presents an interactive turn's highlights only once the interactive shows the reply", async () => {
      phone.fakeMessage("guidanceTargets", { targets: [{ id: "start", label: "Start", visible: true }] });
      const turnId = await startTurn("/highlight");
      expect(presented).toEqual([]);
      phone.fakeMessage("aiReplyStatus", { turnId, shown: true });
      expect(presented).toHaveLength(1);
      expect(presented[0].turnId).toBe(turnId);
      expect(presented[0].directives).toEqual([{ kind: "highlight", highlight: expect.objectContaining({
        interactiveId: "sim", targetId: "start", basis: basisOf("sim") }) }]);
      expect(debugRows()).toEqual([...kReplyRows, "Receipt: message none rendered"]);
    });

    it("presents nothing for a reply the interactive could not show", async () => {
      phone.fakeMessage("guidanceTargets", { targets: [{ id: "start", label: "Start", visible: true }] });
      const turnId = await startTurn("/highlight");
      phone.fakeMessage("aiReplyStatus", { turnId, shown: false });
      expect(presented).toEqual([]);
      expect(debugRows()).toEqual([...kReplyRows, "Receipt: message none unavailable"]);
    });

    it("reports a reply rendered when the interactive shows it", async () => {
      phone.fakeMessage("startAiTurn", { requestId: 1, targetId: "help", replyTo: "interactive", text: "why?" });
      await settle();
      const turnId = phone.postsOf("aiReply")[0].content.turnId;
      phone.fakeMessage("aiReplyStatus", { turnId, shown: true });
      expect(debugRows()).toEqual(["Receipt: message none reserved", "Receipt: message none rendered"]);
    });
  });

  describe("directives", () => {
    let phone: MockInteractivePhone;
    const declare = (...ids: string[]) =>
      phone.fakeMessage("guidanceTargets", { targets: ids.map(id => ({ id, label: `the ${id}`, visible: true })) });

    beforeEach(() => {
      phone = new MockInteractivePhone();
      addHostedInteractive("sim", phone);
      setHostedSupport("sim", { guidance: true });
    });

    it("targets /highlight at the first two declared targets, through the presenter's receipts", async () => {
      declare("start", "wind", "terrain");
      const presenter = new DirectivePresenter(transport);
      addStepStatusListener(presenter.onStepStatus);
      transport.onReplyPresented(reply => presenter.present(reply));
      await sendAndSettle("/highlight");
      expect(turns[1]).toMatchObject({
        text: "Look at the start and the wind.", highlights: [{ label: "the start" }, { label: "the wind" }],
      });
      expect(presented).toHaveLength(1);
      const basis = basisOf("sim");
      expect(presented[0]).toEqual({
        replyId: turns[1].id, visit: { pageVisitId: "visit-1", activityId: 9, pageId: 2000 }, needsReservation: true,
        directives: [
          { kind: "highlight", highlight: {
            label: "the start", interactiveId: "sim", targetId: "start", directiveId: "fake-d-0", basis, order: 0 } },
          { kind: "highlight", highlight: {
            label: "the wind", interactiveId: "sim", targetId: "wind", directiveId: "fake-d-1", basis, order: 1 } },
        ],
      });
      await settle();
      const shows = phone.postsOf("showGuidanceStep");
      expect(shows).toHaveLength(1);
      phone.fakeMessage("guidanceStepStatus", { stepId: shows[0].content.stepId, status: "shown" });
      await flush();
      expect(debugRows()).toEqual(["Receipt: fake-d-0 none reserved", "Receipt: fake-d-0 none rendered"]);
      presenter.dispose();
    });

    it("gives /tour three steps over the declared targets", async () => {
      declare("start", "wind", "terrain", "reset");
      await sendAndSettle("/tour");
      expect(presented).toHaveLength(1);
      expect(presented[0].directives).toEqual([{
        kind: "tour",
        tour: {
          tourId: "fake-d-0", basis: basisOf("sim"), order: 0,
          steps: ["start", "wind", "terrain"].map((targetId, i) => ({
            interactiveId: "sim", targetId, text: `Step ${i + 1}: the ${targetId}`, advance: "button",
            receiptStepId: `fake-s-${i}`,
          })),
        },
      }]);
    });

    it("writes one final receipt per target", () => {
      const target = { replyId: "a1", component: "fake-d-0", stepId: "", visit: { pageVisitId, activityId: 9, pageId: 2000 } };
      transport.report(target, "rendered");
      transport.report(target, "stale");
      transport.dismiss({ ...target, component: "fake-d-1" });
      expect(debugRows()).toEqual(["Receipt: fake-d-0 none rendered", "Receipt: fake-d-1 none dismissed"]);
      expect(turns.every(t => t.sender === "assistant")).toBe(true);
    });

    it("grants a reservation in a later task", async () => {
      let granted: boolean | undefined;
      void transport.reserve({ replyId: "a1", component: "fake-d-0", stepId: "fake-s-1", visit: {
        pageVisitId, activityId: 9, pageId: 2000 } }).then(g => { granted = g; });
      await flush();
      expect(granted).toBeUndefined();
      jest.runAllTimers();
      await flush();
      expect(granted).toBe(true);
      expect(debugRows()).toEqual(["Receipt: fake-d-0 fake-s-1 reserved"]);
    });
  });

  describe("/set and /do", () => {
    let phone: MockInteractivePhone;
    let presenter: DirectivePresenter;
    let requestAction: jest.SpyInstance;

    beforeEach(() => {
      phone = new MockInteractivePhone();
      addHostedInteractive("sim", phone);
      setHostedSupport("sim", { aiConversation: true });
      phone.fakeMessage("aiActions", { actions: [
        { name: "wind-speed", label: "Wind speed", kind: "setting",
          parameters: { type: "object", properties: { value: { type: "number" } } } },
        { name: "start", label: "Start", kind: "command", parameters: { type: "object", properties: {} } },
        { name: "ignite", label: "Ignite", kind: "command",
          parameters: { type: "object", properties: { count: { type: "number" } } } },
      ] });
      presenter = new DirectivePresenter(transport);
      transport.onReplyPresented(reply => presenter.present(reply));
      requestAction = jest.spyOn(aiManager, "requestAction");
    });
    afterEach(() => presenter.dispose());

    it("/set asks the declaring interactive and shows the receipt and event rows", async () => {
      await sendAndSettle("/set wind-speed 10");
      expect(turns[1]).toMatchObject({ sender: "assistant", text: "Set **wind-speed** to 10?" });
      expect(presented[0].directives).toEqual([{ kind: "change", change: {
        directiveId: "fake-d-0", op: "set", interactiveId: "sim", targetId: "wind-speed", value: 10,
        label: "Set **wind-speed** to 10?", basis: basisOf("sim"), order: 0,
      } }]);
      phone.fakeMessage("aiContext", {
        context: { "wind-speed": 4 }, hostRequestId: phone.postsOf("getAiContext")[0].content.hostRequestId,
      });
      await flush();
      const posted = phone.postsOf("aiAction");
      expect(posted.map(p => p.content)).toEqual([{
        hostRequestId: expect.any(String), name: "wind-speed", parameters: { value: 10 }, label: "Set **wind-speed** to 10?",
      }]);
      phone.fakeMessage("aiActionResult", {
        hostRequestId: posted[0].content.hostRequestId, status: "declined", changeId: "chg-1", confirmationId: "conf-1",
      });
      await flush();
      expect(debugRows()).toEqual([
        "Receipt: fake-d-0 none reserved",
        "Receipt: fake-d-0 none rendered",
        'Event: setting_change rejected {"target_id":"wind-speed","requested":10,"from":4,"to":4} '
          + "(directive fake-d-0, confirmation conf-1, command chg-1)",
      ]);
    });

    it("/do with no value sends empty parameters", async () => {
      await sendAndSettle("/do start");
      expect(turns[1]).toMatchObject({ text: "Do **start**?" });
      expect(phone.postsOf("aiAction").map(p => p.content)).toEqual([
        { hostRequestId: expect.any(String), name: "start", parameters: {}, label: "Do **start**?" },
      ]);
    });

    it("/do with a value names it in the label and sends it as the one parameter", async () => {
      await sendAndSettle("/do ignite 3");
      expect(turns[1]).toMatchObject({ text: "Do **ignite** with 3?" });
      expect(phone.postsOf("aiAction").map(p => p.content)).toEqual([
        { hostRequestId: expect.any(String), name: "ignite", parameters: { count: 3 }, label: "Do **ignite** with 3?" },
      ]);
    });

    it("/set on a command is refused by the presenter's recheck", async () => {
      await sendAndSettle("/set start 3");
      jest.advanceTimersByTime(kTurnPrepareMs);
      await flush();
      expect(phone.postsOf("aiAction")).toEqual([]);
      expect(debugRows()).toEqual(["Receipt: fake-d-0 none reserved", "Receipt: fake-d-0 none unavailable"]);
    });

    it("/set and /do each go to the interactive declaring the target with their kind", async () => {
      const other = new MockInteractivePhone();
      addHostedInteractive("sim2", other);
      setHostedSupport("sim2", { aiConversation: true });
      other.fakeMessage("aiActions", { actions: [
        { name: "start", label: "Start year", kind: "setting",
          parameters: { type: "object", properties: { value: { type: "number" } } } },
      ] });
      await sendAndSettle("/set start 3");
      await sendAndSettle("/do start");
      expect(presented.map(r => r.directives[0].kind === "change" && r.directives[0].change.interactiveId))
        .toEqual(["sim2", "sim"]);
    });

    it("/set for an undeclared target answers in a debug row and asks nothing", async () => {
      await sendAndSettle("/set helitack 3");
      expect(debugRows()).toEqual(["Change helitack: refused (undeclared)"]);
      expect(turns.filter(t => t.sender === "assistant" && t.variant !== "debug")).toEqual([]);
      expect(presented).toEqual([]);
      expect(requestAction).not.toHaveBeenCalled();
      expect(state).toEqual({ status: "idle", recoveryOffered: false });
    });

    it.each([
      ["/set wind-speed", "Change: usage is /set <target> <json value>"],
      ["/do", "Change: usage is /do <target> [json value]"],
      [`/do ${"t".repeat(65)}`, `Change ${"t".repeat(65)}: the target id must be 1 to 64 characters`],
      ["/set wind-speed {", expect.stringMatching(/^Change wind-speed: the value is not JSON \(/)],
      ["/set wind-speed null", "Change wind-speed: the value must be a number, a string of 1 to 64 characters or a boolean"],
      ["/do start true", "Change start: the value must be a number, a string of 1 to 64 characters or null"],
    ])("%s answers in a debug row and asks nothing", async (command, row) => {
      await sendAndSettle(command);
      expect(debugRows()).toEqual([row]);
      expect(presented).toEqual([]);
      expect(requestAction).not.toHaveBeenCalled();
    });
  });

  describe("/action", () => {
    let phone: MockInteractivePhone;
    let requestAction: jest.SpyInstance;
    const declareActions = (...names: string[]) =>
      phone.fakeMessage("aiActions", { actions: names.map(name => ({ name, label: name, parameters: {} })) });

    beforeEach(() => {
      phone = new MockInteractivePhone();
      addHostedInteractive("sim", phone);
      requestAction = jest.spyOn(aiManager, "requestAction");
    });

    it("sends a declared action to the interactive and shows its outcome", async () => {
      setHostedSupport("sim", { aiConversation: true });
      declareActions("setWind");
      await sendAndSettle('/action setWind {"speed": 4}');
      expect(requestAction.mock.calls).toEqual([["sim", { name: "setWind", parameters: { speed: 4 } }]]);
      const posted = phone.postsOf("aiAction");
      expect(posted).toHaveLength(1);
      expect(posted[0].content).toMatchObject({ name: "setWind", parameters: { speed: 4 } });
      expect(debugRows()).toEqual([]);
      phone.fakeMessage("aiActionResult", {
        hostRequestId: posted[0].content.hostRequestId, status: "applied", changes: [{ field: "windSpeed", from: 2, to: 4 }],
      });
      await flush();
      expect(debugRows()).toEqual(["Action setWind: applied: windSpeed from 2 to 4"]);
      expect(state).toEqual({ status: "idle", recoveryOffered: false });
    });

    it("shows an action applied after its timeout, named, once", async () => {
      setHostedSupport("sim", { aiConversation: true });
      declareActions("setWind");
      await sendAndSettle('/action setWind {"speed": 4}');
      const { hostRequestId } = phone.postsOf("aiAction")[0].content;
      jest.advanceTimersByTime(defaultAiActionTimeout);
      await flush();
      expect(debugRows()).toEqual(["Action setWind: timeout"]);
      const late = { hostRequestId, status: "applied", changes: [{ field: "windSpeed", from: 2, to: 4 }] };
      phone.fakeMessage("aiActionResult", late);
      phone.fakeMessage("aiActionResult", late);
      await flush();
      expect(debugRows()).toEqual([
        "Action setWind: timeout",
        "Action setWind: applied: windSpeed from 2 to 4, after it was withdrawn",
      ]);
    });

    it("shows a refusal with its reason", async () => {
      setHostedSupport("sim", { aiConversation: true });
      declareActions("setWind");
      await sendAndSettle("/action setWind");
      phone.fakeMessage("aiActionResult", {
        hostRequestId: phone.postsOf("aiAction")[0].content.hostRequestId, status: "refused", reason: "out of range",
      });
      await flush();
      expect(debugRows()).toEqual(["Action setWind: refused (out of range)"]);
    });

    it("refuses an undeclared name without asking the interactive", async () => {
      setHostedSupport("sim", { aiConversation: true });
      declareActions("setTerrain");
      await sendAndSettle("/action setWind {}");
      expect(debugRows()).toEqual(["Action setWind: refused (undeclared)"]);
      expect(requestAction).not.toHaveBeenCalled();
    });

    it("refuses with no AI-supporting interactive on the page", async () => {
      await sendAndSettle("/action setWind {}");
      expect(debugRows()).toEqual(["Action setWind: refused (undeclared)"]);
      expect(requestAction).not.toHaveBeenCalled();
    });

    it("shows the usage for a bare /action", async () => {
      await sendAndSettle("/action");
      expect(debugRows()).toEqual(["Action: usage is /action <name> <json parameters>"]);
      expect(requestAction).not.toHaveBeenCalled();
    });

    it.each(["[1]", "4"])("shows an error row for parameters %s that are not an object", async json => {
      setHostedSupport("sim", { aiConversation: true });
      declareActions("setWind");
      await sendAndSettle(`/action setWind ${json}`);
      expect(debugRows()).toEqual(["Action setWind: the parameters must be a JSON object"]);
      expect(requestAction).not.toHaveBeenCalled();
    });

    it("shows an error row for parameters that are not JSON", async () => {
      setHostedSupport("sim", { aiConversation: true });
      declareActions("setWind");
      await sendAndSettle("/action setWind {speed: 4}");
      const rows = debugRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatch(/^Action setWind: the parameters are not JSON/);
      expect(requestAction).not.toHaveBeenCalled();
    });
  });
});
