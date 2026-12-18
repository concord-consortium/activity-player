import {
  addHostedInteractive, addReloadListener, addReplyStatusListener, addStepStatusListener, aiManager, basisOf,
  guidanceManager, isHosted, noteHostedReload, noteInteractiveActivity, onHostChange, removeHostedInteractive,
  resetInteractiveHostForTests, runOf, setHostedSupport, setTourStepGate, setTurnHandler, supportsGuidance, targetsOf,
  tourRunner, turnInteractive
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

    it("answers every turn unavailable until a turn handler is set, and again after a reset", async () => {
      const phone = new MockPhone();
      addHostedInteractive("a", phone);
      phone.fakeMessage("startAiTurn", { requestId: 1, targetId: "help", replyTo: "chat" });
      await flush();
      setTurnHandler(() => ({ turnId: "t1" }));
      phone.fakeMessage("startAiTurn", { requestId: 2, targetId: "help", replyTo: "chat" });
      await flush();
      expect(turnAnswers(phone)).toEqual([{ requestId: 1, error: "unavailable" }, { requestId: 2, turnId: "t1" }]);

      resetInteractiveHostForTests();
      const next = new MockPhone();
      addHostedInteractive("a", next);
      next.fakeMessage("startAiTurn", { requestId: 3, targetId: "help", replyTo: "chat" });
      await flush();
      expect(turnAnswers(next)).toEqual([{ requestId: 3, error: "unavailable" }]);
    });

    it("clears the turn handler on its cleanup only while it still holds that handler", async () => {
      const phone = new MockPhone();
      addHostedInteractive("a", phone);
      const clearFirst = setTurnHandler(() => ({ turnId: "first" }));
      const clearSecond = setTurnHandler(() => ({ turnId: "second" }));
      clearFirst();
      phone.fakeMessage("startAiTurn", { requestId: 1, targetId: "help", replyTo: "chat" });
      await flush();
      clearSecond();
      phone.fakeMessage("startAiTurn", { requestId: 2, targetId: "help", replyTo: "chat" });
      await flush();
      expect(turnAnswers(phone)).toEqual([{ requestId: 1, turnId: "second" }, { requestId: 2, error: "unavailable" }]);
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
