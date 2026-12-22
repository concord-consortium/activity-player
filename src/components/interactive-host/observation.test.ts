import { addHostedInteractive, resetInteractiveHostForTests, tourRunner } from "./interactive-host";
import { kMaxRunId, observe } from "./observation";
import { MockInteractivePhone } from "../../test-utils/mock-interactive-phone";

const host = { typing: false, learnerRequestActive: false };

describe("observe", () => {
  let phone: MockInteractivePhone;
  const pushRun = (run: any) => phone.fakeMessage("aiContext", { context: { wind: 1 }, run });

  beforeEach(() => {
    phone = new MockInteractivePhone();
    addHostedInteractive("a", phone);
  });
  afterEach(() => {
    resetInteractiveHostForTests();
    jest.restoreAllMocks();
  });

  it.each([
    ["running", { state: "running", runId: "r1" }, true, false, "r1"],
    ["paused", { state: "paused", runId: "r1" }, false, false, "r1"],
    ["ended, completed", { state: "ended", runId: "r1", endReason: "completed" }, false, true, "r1"],
    ["ended, reset", { state: "ended", runId: "r1", endReason: "reset" }, false, false, "r1"],
    ["ended with no reason", { state: "ended", runId: "r1" }, false, false, "r1"],
    ["idle", { state: "idle" }, false, false, undefined],
  ])("reads a %s run", (_name, run, runActive, completedRun, runId) => {
    pushRun(run);
    const obs = observe("a", host);
    expect(obs).toEqual({
      observation: {
        current: true, runActive, completedRun, learnerRequestActive: false, typing: false, guidanceActive: false,
      },
      ...(runId ? { runId } : {}),
    });
    if (!runId) expect(obs).not.toHaveProperty("runId");
  });

  it("passes the host's typing and learner request through", () => {
    pushRun({ state: "running", runId: "r1" });
    expect(observe("a", { typing: true, learnerRequestActive: false })?.observation)
      .toMatchObject({ typing: true, learnerRequestActive: false });
    expect(observe("a", { typing: false, learnerRequestActive: true })?.observation)
      .toMatchObject({ typing: false, learnerRequestActive: true });
  });

  it("observes nothing for an interactive that has reported no run, a context without one included", () => {
    expect(observe("a", host)).toBeUndefined();
    phone.fakeMessage("aiContext", { context: { wind: 1 } });
    expect(observe("a", host)).toBeUndefined();
    expect(observe("not-hosted", host)).toBeUndefined();
  });

  it("observes nothing after the interactive reloads, until it reports a run again", () => {
    pushRun({ state: "running", runId: "r1" });
    expect(observe("a", host)).toBeDefined();
    phone = new MockInteractivePhone();
    addHostedInteractive("a", phone);
    expect(observe("a", host)).toBeUndefined();
    pushRun({ state: "running", runId: "r2" });
    expect(observe("a", host)?.runId).toBe("r2");
  });

  it("follows whether the tour runner is running a tour", () => {
    pushRun({ state: "running", runId: "r1" });
    void tourRunner.start({
      tourId: "t1", steps: [{ interactiveId: "a", targetId: "start", text: "Press Start", advance: "button" }],
    });
    expect(observe("a", host)?.observation.guidanceActive).toBe(true);
    tourRunner.cancel();
    expect(observe("a", host)?.observation.guidanceActive).toBe(false);
  });

  it("observes nothing, with a warning, for a run id the rules would refuse", () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    pushRun({ state: "running", runId: "r".repeat(kMaxRunId) });
    expect(observe("a", host)?.runId).toHaveLength(kMaxRunId);
    expect(warn).not.toHaveBeenCalled();
    pushRun({ state: "running", runId: "r".repeat(kMaxRunId + 1) });
    expect(observe("a", host)).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
