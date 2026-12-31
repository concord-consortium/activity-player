import { defaultAiTurnTimeout } from "@concord-consortium/lara-interactive-api";
import { AiTurnRequest } from "@concord-consortium/interactive-api-host";
import {
  addHostedInteractive, addReloadListener, addReplyStatusListener, addStepStatusListener, aiManager, basisOf,
  declineTurns, guidanceManager, isHosted, kInteractiveTurnAckMs, kTurnHandlerWaitMs, kTurnPrepareMs,
  noteHostedReload, noteInteractiveActivity, onHostChange, removeHostedInteractive, resetInteractiveHostForTests,
  runOf, setHostedSupport, setTourStepGate, setTurnHandler, supportsGuidance, targetsOf, tourRunner, turnInteractive
} from "./interactive-host";
import { MockInteractivePhone as MockPhone } from "../../test-utils/mock-interactive-phone";

const flush = async () => {
  for (let i = 0; i < 10; i++) {
    await Promise.resolve();
  }
};

const target = { id: "start", label: "Start", visible: true };
const step = { targetId: "start", text: "Press Start", advance: "button" as const };

describe("interactive host", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(1000);
  });
  afterEach(() => {
    resetInteractiveHostForTests();
    jest.useRealTimers();
  });

  it("starts a new basis and empties the declarations on a second hello", () => {
    const phone = new MockPhone();
    const onChange = jest.fn();
    onHostChange(onChange);
    addHostedInteractive("a", phone);
    const first = basisOf("a");
    expect(first?.stateCursor).toBe("0");
    onChange.mockClear();
    phone.fakeMessage("guidanceTargets", { targets: [target] });
    expect(onChange).toHaveBeenCalledTimes(1);
    phone.fakeMessage("aiContext", { context: { wind: 1 }, run: { state: "running", runId: "r1" } });
    expect(basisOf("a")?.stateCursor).toBe("1");
    expect(targetsOf("a")).toHaveLength(1);
    expect(runOf("a")).toEqual({ state: "running", runId: "r1" });

    onChange.mockClear();
    addHostedInteractive("a", new MockPhone());
    const second = basisOf("a");
    expect(second?.stateCursor).toBe("0");
    expect(second?.stateEpoch).not.toBe(first?.stateEpoch);
    expect(targetsOf("a")).toEqual([]);
    expect(runOf("a")).toBeUndefined();
    expect(onChange).toHaveBeenCalled();
  });

  it("advances the cursor once for each push, getAiContext answer and turn context", async () => {
    const phone = new MockPhone();
    addHostedInteractive("a", phone);
    setHostedSupport("a", { aiConversation: true });

    phone.fakeMessage("aiContext", { context: { wind: 1 } });
    expect(basisOf("a")?.stateCursor).toBe("1");

    const answered = aiManager.requestContext("a");
    const requests = phone.postsOf("getAiContext");
    expect(requests).toHaveLength(1);
    phone.fakeMessage("aiContext", { context: { wind: 2 }, hostRequestId: requests[0].content.hostRequestId });
    expect(await answered).toEqual({ status: "ok", context: { wind: 2 }, run: undefined });
    expect(basisOf("a")?.stateCursor).toBe("2");

    phone.fakeMessage("startAiTurn", { requestId: 1, targetId: "help", replyTo: "chat", context: { wind: 3 } });
    await flush();
    expect(basisOf("a")?.stateCursor).toBe("3");

    phone.fakeMessage("startAiTurn", { requestId: 2, targetId: "help", replyTo: "chat" });
    await flush();
    expect(basisOf("a")?.stateCursor).toBe("3");
  });

  it("follows the run the interactive reports and clears it on reload", () => {
    const phone = new MockPhone();
    addHostedInteractive("a", phone);
    phone.fakeMessage("aiContext", { context: {}, run: { state: "running", runId: "r1" } });
    expect(runOf("a")).toEqual({ state: "running", runId: "r1" });
    phone.fakeMessage("aiContext", { context: {}, run: { state: "ended", runId: "r1", endReason: "completed" } });
    expect(runOf("a")).toEqual({ state: "ended", runId: "r1", endReason: "completed" });
    phone.fakeMessage("aiContext", { context: {} });
    expect(runOf("a")).toEqual({ state: "ended", runId: "r1", endReason: "completed" });
    addHostedInteractive("a", phone);
    expect(runOf("a")).toBeUndefined();
  });

  it("notifies host-change listeners when an interactive that declares nothing is added or removed", () => {
    const onChange = jest.fn();
    onHostChange(onChange);
    addHostedInteractive("a", new MockPhone());
    expect(onChange).toHaveBeenCalledTimes(1);
    removeHostedInteractive("a");
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it("forgets an interactive that is removed", () => {
    addHostedInteractive("a", new MockPhone());
    expect(isHosted("a")).toBe(true);
    removeHostedInteractive("a");
    expect(isHosted("a")).toBe(false);
    expect(basisOf("a")).toBeUndefined();
  });

  describe("turnInteractive", () => {
    it("is none when no interactive declares anything", () => {
      addHostedInteractive("a", new MockPhone());
      addHostedInteractive("b", new MockPhone());
      noteInteractiveActivity("a");
      expect(turnInteractive()).toBeUndefined();
    });

    it("is the declaring one of two, even when the other was active later", () => {
      const b = new MockPhone();
      addHostedInteractive("a", new MockPhone());
      addHostedInteractive("b", b);
      b.fakeMessage("guidanceTargets", { targets: [target] });
      jest.advanceTimersByTime(10);
      noteInteractiveActivity("a");
      expect(turnInteractive()).toBe("b");
    });

    it("counts an interactive that declares only actions", () => {
      const b = new MockPhone();
      addHostedInteractive("a", new MockPhone());
      addHostedInteractive("b", b);
      b.fakeMessage("aiActions", { actions: [
        { name: "start", label: "Start", kind: "command", parameters: { type: "object", properties: {} } },
      ] });
      jest.advanceTimersByTime(10);
      noteInteractiveActivity("a");
      expect(turnInteractive()).toBe("b");
    });

    it("is the most recently active of two declaring ones", () => {
      const a = new MockPhone();
      const b = new MockPhone();
      addHostedInteractive("a", a);
      addHostedInteractive("b", b);
      a.fakeMessage("guidanceTargets", { targets: [target] });
      b.fakeMessage("guidanceTargets", { targets: [target] });

      jest.advanceTimersByTime(10);
      noteInteractiveActivity("b");
      expect(turnInteractive()).toBe("b");

      jest.advanceTimersByTime(10);
      a.fakeMessage("aiContext", { context: { wind: 1 } });
      expect(turnInteractive()).toBe("a");

      jest.advanceTimersByTime(10);
      noteInteractiveActivity("b");
      expect(turnInteractive()).toBe("b");
    });

    it("is the one active last when both were active in the same millisecond", () => {
      const a = new MockPhone();
      const b = new MockPhone();
      addHostedInteractive("a", a);
      addHostedInteractive("b", b);
      a.fakeMessage("aiContext", { context: { wind: 1 } });
      b.fakeMessage("aiContext", { context: { wind: 2 } });
      expect(turnInteractive()).toBe("b");
      a.fakeMessage("aiContext", { context: { wind: 3 } });
      expect(turnInteractive()).toBe("a");
    });
  });

  it("forwards each supported feature to its own manager", async () => {
    const phone = new MockPhone();
    addHostedInteractive("a", phone);
    phone.fakeMessage("guidanceTargets", { targets: [target] });

    setHostedSupport("a", { aiConversation: true });
    expect(await guidanceManager.showStep("a", step).result).toEqual({ status: "unsupported" });
    expect(phone.postsOf("showGuidanceStep")).toHaveLength(0);
    aiManager.requestContext("a");
    expect(phone.postsOf("getAiContext")).toHaveLength(1);

    setHostedSupport("a", { guidance: true });
    expect(await aiManager.requestContext("a")).toEqual({ status: "unsupported" });
    guidanceManager.showStep("a", step);
    expect(phone.postsOf("showGuidanceStep")).toHaveLength(1);
  });

  it("clears the tour step gate only while it still holds the gate a cleanup was given for", async () => {
    const phone = new MockPhone();
    addHostedInteractive("a", phone);
    setHostedSupport("a", { guidance: true });
    phone.fakeMessage("guidanceTargets", { targets: [target] });
    const clearOlder = setTourStepGate(() => false);
    const clearNewer = setTourStepGate(() => false);
    clearOlder();
    const refused = tourRunner.start({ tourId: "t", steps: [{ interactiveId: "a", targetId: target.id, text: "x", advance: "button" }] });
    expect(await refused).toMatchObject({ status: "failed", step: { status: "notPermitted" } });
    clearNewer();
    void tourRunner.start({ tourId: "t", steps: [{ interactiveId: "a", targetId: target.id, text: "x", advance: "button" }] });
    await flush();
    expect(phone.postsOf("showGuidanceStep")).toHaveLength(1);
    tourRunner.cancel();
  });

  it("knows whether an interactive supports guidance until its next hello", () => {
    addHostedInteractive("a", new MockPhone());
    expect(supportsGuidance("a")).toBe(false);
    setHostedSupport("a", { guidance: true });
    expect(supportsGuidance("a")).toBe(true);
    setHostedSupport("a", { aiConversation: true });
    expect(supportsGuidance("a")).toBe(false);
    setHostedSupport("a", { guidance: true });
    addHostedInteractive("a", new MockPhone());
    expect(supportsGuidance("a")).toBe(false);
    expect(supportsGuidance("missing")).toBe(false);
  });

  describe("slots", () => {
    const turnAnswers = (phone: MockPhone) => phone.postsOf("aiTurnStarted").map(p => p.content);

    const askFrom = (phone: MockPhone, requestId: number, targetId = "help", text?: string) =>
      phone.fakeMessage("startAiTurn", { requestId, targetId, replyTo: "chat", ...(text ? { text } : {}) });
    const silenceWarnings = () => jest.spyOn(console, "warn").mockImplementation(() => undefined);
    afterEach(() => jest.restoreAllMocks());

    it("keeps the wait under the interactive's acknowledgment limit", () => {
      expect(kInteractiveTurnAckMs).toBe(defaultAiTurnTimeout);
      expect(kTurnHandlerWaitMs + kTurnPrepareMs).toBeLessThan(defaultAiTurnTimeout);
    });

    it("delivers a turn held before the handler is set", async () => {
      const phone = new MockPhone();
      addHostedInteractive("a", phone);
      askFrom(phone, 1);
      await flush();
      jest.advanceTimersByTime(kTurnHandlerWaitMs - 1);
      await flush();
      expect(turnAnswers(phone)).toEqual([]);
      setTurnHandler(() => ({ turnId: "t1" }));
      await flush();
      expect(turnAnswers(phone)).toEqual([{ requestId: 1, turnId: "t1" }]);
      jest.advanceTimersByTime(kTurnHandlerWaitMs);
      await flush();
      expect(turnAnswers(phone)).toEqual([{ requestId: 1, turnId: "t1" }]);
    });

    it("answers a held turn unavailable when the wait runs out", async () => {
      const warn = silenceWarnings();
      const phone = new MockPhone();
      addHostedInteractive("sim-1", phone);
      askFrom(phone, 1);
      await flush();
      jest.advanceTimersByTime(kTurnHandlerWaitMs - 1);
      await flush();
      expect(turnAnswers(phone)).toEqual([]);
      expect(warn).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);
      await flush();
      expect(turnAnswers(phone)).toEqual([{ requestId: 1, error: "unavailable" }]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain("[chat]");
      expect(warn.mock.calls[0][0]).toContain("sim-1");
    });

    it("times each held turn from its own arrival", async () => {
      silenceWarnings();
      const phone = new MockPhone();
      addHostedInteractive("a", phone);
      askFrom(phone, 1, "help");
      await flush();
      jest.advanceTimersByTime(3000);
      askFrom(phone, 2, "other");
      await flush();
      jest.advanceTimersByTime(kTurnHandlerWaitMs - 3000);
      await flush();
      expect(turnAnswers(phone)).toEqual([{ requestId: 1, error: "unavailable" }]);
      jest.advanceTimersByTime(2999);
      await flush();
      expect(turnAnswers(phone)).toHaveLength(1);
      jest.advanceTimersByTime(1);
      await flush();
      expect(turnAnswers(phone)).toEqual([{ requestId: 1, error: "unavailable" }, { requestId: 2, error: "unavailable" }]);
    });

    it("clears a leftover handler and decline on a reset", async () => {
      const old = jest.fn(() => ({ turnId: "old" }));
      setTurnHandler(old);
      declineTurns();
      resetInteractiveHostForTests();
      const phone = new MockPhone();
      addHostedInteractive("a", phone);
      askFrom(phone, 1);
      await flush();
      expect(turnAnswers(phone)).toEqual([]);
      setTurnHandler(() => ({ turnId: "new" }));
      await flush();
      expect(turnAnswers(phone)).toEqual([{ requestId: 1, turnId: "new" }]);
      expect(old).not.toHaveBeenCalled();
    });

    it("clears the turn handler on its cleanup only while it still holds that handler", async () => {
      silenceWarnings();
      const phone = new MockPhone();
      addHostedInteractive("a", phone);
      const clearFirst = setTurnHandler(() => ({ turnId: "first" }));
      const clearSecond = setTurnHandler(() => ({ turnId: "second" }));
      clearFirst();
      askFrom(phone, 1);
      await flush();
      clearSecond();
      askFrom(phone, 2);
      await flush();
      expect(turnAnswers(phone)).toEqual([{ requestId: 1, turnId: "second" }]);
      jest.advanceTimersByTime(kTurnHandlerWaitMs);
      await flush();
      expect(turnAnswers(phone)).toEqual([{ requestId: 1, turnId: "second" }, { requestId: 2, error: "unavailable" }]);
    });

    it("passes held turns to the handler in arrival order", async () => {
      const a = new MockPhone();
      const b = new MockPhone();
      addHostedInteractive("a", a);
      addHostedInteractive("b", b);
      askFrom(b, 1);
      await flush();
      askFrom(a, 1);
      await flush();
      const seen: string[] = [];
      setTurnHandler(id => { seen.push(id); return { turnId: `t-${id}` }; });
      await flush();
      expect(seen).toEqual(["b", "a"]);
      expect(turnAnswers(a)).toEqual([{ requestId: 1, turnId: "t-a" }]);
      expect(turnAnswers(b)).toEqual([{ requestId: 1, turnId: "t-b" }]);
    });

    it("replaces a held help press repeated from the same control", async () => {
      const phone = new MockPhone();
      addHostedInteractive("a", phone);
      askFrom(phone, 1);
      await flush();
      askFrom(phone, 2);
      await flush();
      expect(turnAnswers(phone)).toEqual([{ requestId: 1, error: "unavailable" }]);
      const handler = jest.fn(() => ({ turnId: "t2" }));
      setTurnHandler(handler);
      await flush();
      expect(handler).toHaveBeenCalledTimes(1);
      expect(turnAnswers(phone)).toEqual([{ requestId: 1, error: "unavailable" }, { requestId: 2, turnId: "t2" }]);
    });

    it("keeps held turns from different controls and held typed questions", async () => {
      const phone = new MockPhone();
      addHostedInteractive("a", phone);
      askFrom(phone, 1, "help");
      await flush();
      askFrom(phone, 2, "other");
      await flush();
      askFrom(phone, 3, "typed", "why?");
      await flush();
      askFrom(phone, 4, "typed");
      await flush();
      expect(turnAnswers(phone)).toEqual([]);
      let turn = 0;
      setTurnHandler(() => ({ turnId: `t${++turn}` }));
      await flush();
      expect(turnAnswers(phone).map(a => a.requestId).sort()).toEqual([1, 2, 3, 4]);
      expect(turnAnswers(phone).every(a => a.turnId)).toBe(true);
    });

    it("delivers a held turn's own context only while no newer context has come", async () => {
      const pushed = new MockPhone();
      const quiet = new MockPhone();
      addHostedInteractive("pushed", pushed);
      addHostedInteractive("quiet", quiet);
      pushed.fakeMessage("startAiTurn", { requestId: 1, targetId: "help", replyTo: "chat", context: { wind: 1 } });
      quiet.fakeMessage("startAiTurn", { requestId: 1, targetId: "help", replyTo: "chat", context: { wind: 2 } });
      await flush();
      pushed.fakeMessage("aiContext", { context: { wind: 3 } });
      const delivered = new Map<string, AiTurnRequest>();
      setTurnHandler((id, request) => { delivered.set(id, request); return { turnId: `t-${id}` }; });
      await flush();
      expect(delivered.size).toBe(2);
      expect(delivered.get("pushed")).toEqual({ targetId: "help", replyTo: "chat" });
      expect(delivered.get("quiet")?.context).toEqual({ wind: 2 });
    });

    it("does not pass a held turn to the handler when its interactive is replaced before delivery", async () => {
      const phone = new MockPhone();
      addHostedInteractive("a", phone);
      askFrom(phone, 1);
      await flush();
      const handler = jest.fn(() => ({ turnId: "t1" }));
      setTurnHandler(handler);
      addHostedInteractive("a", new MockPhone());
      await flush();
      expect(handler).not.toHaveBeenCalled();
    });

    it("passes a held turn to the handler set when it is delivered", async () => {
      const phone = new MockPhone();
      addHostedInteractive("a", phone);
      askFrom(phone, 1);
      await flush();
      const first = jest.fn(() => ({ turnId: "first" }));
      setTurnHandler(first);
      setTurnHandler(() => ({ turnId: "second" }));
      await flush();
      expect(first).not.toHaveBeenCalled();
      expect(turnAnswers(phone)).toEqual([{ requestId: 1, turnId: "second" }]);
    });

    it("answers a held turn unavailable when its handler is cleared before delivery", async () => {
      const phone = new MockPhone();
      addHostedInteractive("a", phone);
      askFrom(phone, 1);
      await flush();
      const handler = jest.fn(() => ({ turnId: "t1" }));
      setTurnHandler(handler)();
      await flush();
      expect(handler).not.toHaveBeenCalled();
      expect(turnAnswers(phone)).toEqual([{ requestId: 1, error: "unavailable" }]);
    });

    it("drops a held turn whose interactive reloads or is removed", async () => {
      const a = new MockPhone();
      const b = new MockPhone();
      addHostedInteractive("a", a);
      addHostedInteractive("b", b);
      askFrom(a, 1);
      askFrom(b, 1);
      await flush();
      const reloaded = new MockPhone();
      addHostedInteractive("a", reloaded);
      removeHostedInteractive("b");
      const handler = jest.fn(() => ({ turnId: "t" }));
      setTurnHandler(handler);
      await flush();
      jest.advanceTimersByTime(kTurnHandlerWaitMs);
      await flush();
      expect(handler).not.toHaveBeenCalled();
      expect(turnAnswers(a)).toEqual([]);
      expect(turnAnswers(b)).toEqual([]);
      expect(turnAnswers(reloaded)).toEqual([]);
    });

    it("fails a held turn whose handler throws", async () => {
      const phone = new MockPhone();
      addHostedInteractive("a", phone);
      askFrom(phone, 1);
      await flush();
      setTurnHandler(() => { throw new Error("boom"); });
      await flush();
      expect(turnAnswers(phone)).toEqual([{ requestId: 1, error: "failed", message: "boom" }]);
    });

    it("answers turns at once while turns are declined", async () => {
      const phone = new MockPhone();
      addHostedInteractive("a", phone);
      askFrom(phone, 1);
      await flush();
      const release = declineTurns();
      await flush();
      expect(turnAnswers(phone)).toEqual([{ requestId: 1, error: "unavailable" }]);
      askFrom(phone, 2);
      await flush();
      expect(turnAnswers(phone)).toEqual([{ requestId: 1, error: "unavailable" }, { requestId: 2, error: "unavailable" }]);
      release();
      askFrom(phone, 3);
      await flush();
      expect(turnAnswers(phone)).toHaveLength(2);
      setTurnHandler(() => ({ turnId: "t3" }));
      await flush();
      expect(turnAnswers(phone)[2]).toEqual({ requestId: 3, turnId: "t3" });
    });

    it("passes reply statuses to their listeners until they unsubscribe", async () => {
      const phone = new MockPhone();
      addHostedInteractive("a", phone);
      let turn = 0;
      setTurnHandler(() => ({ turnId: `t${++turn}` }));
      const listener = jest.fn();
      const unsubscribe = addReplyStatusListener(listener);
      const replyAndReport = async (requestId: number) => {
        phone.fakeMessage("startAiTurn", { requestId, targetId: "help", replyTo: "interactive" });
        await flush();
        const turnId = `t${turn}`;
        expect(aiManager.sendReply(turnId, { text: "Hi" })).toBe(true);
        phone.fakeMessage("aiReplyStatus", { turnId, shown: true });
      };

      await replyAndReport(1);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith("a", { turnId: "t1", shown: true });
      unsubscribe();
      await replyAndReport(2);
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it("passes step statuses to their listeners until they unsubscribe", () => {
      const phone = new MockPhone();
      addHostedInteractive("a", phone);
      setHostedSupport("a", { guidance: true });
      phone.fakeMessage("guidanceTargets", { targets: [target] });
      const listener = jest.fn();
      const unsubscribe = addStepStatusListener(listener);

      const { stepId } = guidanceManager.showStep("a", step);
      phone.fakeMessage("guidanceStepStatus", { stepId, status: "shown" });
      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith("a", { stepId, status: "shown" });
      unsubscribe();
      phone.fakeMessage("guidanceStepStatus", { stepId, status: "completed" });
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it("reports a reload on a second hello and when noted, not on a first hello, until unsubscribed", () => {
      const listener = jest.fn();
      const unsubscribe = addReloadListener(listener);
      addHostedInteractive("a", new MockPhone());
      addHostedInteractive("b", new MockPhone());
      expect(listener).not.toHaveBeenCalled();
      addHostedInteractive("a", new MockPhone());
      expect(listener.mock.calls).toEqual([["a"]]);
      removeHostedInteractive("b");
      noteHostedReload("b");
      expect(listener.mock.calls).toEqual([["a"], ["b"]]);
      unsubscribe();
      addHostedInteractive("a", new MockPhone());
      expect(listener).toHaveBeenCalledTimes(2);
    });
  });
});
