import { defaultAiActionTimeout, GuidanceTourEnd } from "@concord-consortium/interactive-api-host";
import { DirectiveChannel, DirectivePresenter, IPresentedReply, kLateResultWaitMs } from "./directive-presenter";
import { FinalReceipt, IReceiptTarget, IReplyVisit } from "./receipts";
import { IChangeEvent } from "./change-outcome";
import {
  ITargetedHighlight, ITutorChangeRequest, ITutorDirective, ITutorTour, readDirectives
} from "./chat-contract";
import {
  addHostedInteractive, addStepStatusListener, basisOf, guidanceManager, kTurnPrepareMs, removeHostedInteractive,
  resetInteractiveHostForTests, setHostedSupport, tourRunner
} from "../interactive-host/interactive-host";
import { MockInteractivePhone } from "../../test-utils/mock-interactive-phone";

jest.mock("../../lib/logger", () => ({ Logger: { log: jest.fn() } }));

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

// A receipt channel that records calls, answers each reservation when the test says, and, as the transport
// does, holds a final receipt until its grant and drops it on a refusal. Targets are named by their component,
// and by `component/stepId` when they have a step id.
const nameOf = (target: IReceiptTarget) => target.stepId ? `${target.component}/${target.stepId}` : target.component;

class FakeChannel implements DirectiveChannel {
  public pageVisitId = "visit-1";
  public calls: string[] = [];
  public written: string[] = [];
  public events: Array<{ event: IChangeEvent; visit: IReplyVisit; interactiveId: string }> = [];
  private answers = new Map<string, (granted: boolean) => void>();
  private granted = new Map<string, boolean>();
  private held = new Map<string, FinalReceipt>();

  currentPageVisitId() { return this.pageVisitId; }

  reserve(target: IReceiptTarget) {
    this.calls.push(`reserve ${nameOf(target)}`);
    return new Promise<boolean>(resolve => this.answers.set(nameOf(target), resolve));
  }

  report(target: IReceiptTarget, status: FinalReceipt) {
    const name = nameOf(target);
    this.calls.push(`report ${name} ${status}`);
    const granted = this.granted.get(name);
    if (granted === true) this.written.push(`${name} ${status}`);
    else if (granted === undefined) this.held.set(name, status);
  }

  dismiss(target: IReceiptTarget) {
    this.calls.push(`dismiss ${nameOf(target)}`);
    this.written.push(`${nameOf(target)} dismissed`);
  }

  answer(component: string, granted: boolean) {
    this.granted.set(component, granted);
    const held = this.held.get(component);
    this.held.delete(component);
    if (granted && held) this.written.push(`${component} ${held}`);
    this.answers.get(component)?.(granted);
  }

  isReserving(component: string) { return this.answers.has(component); }

  writeChangeEvent(event: IChangeEvent, visit: IReplyVisit, interactiveId: string) {
    this.events.push({ event, visit, interactiveId });
  }
}

describe("DirectivePresenter", () => {
  let phone: MockInteractivePhone;
  let channel: FakeChannel;
  let presenter: DirectivePresenter;
  let epoch: string;

  const shows = () => phone.postsOf("showGuidanceStep").map(p => p.content);
  const ends = () => phone.postsOf("endGuidanceStep").map(p => p.content);
  const status = (stepId: string, value: string) => phone.fakeMessage("guidanceStepStatus", { stepId, status: value });
  const declare = (...ids: string[]) =>
    phone.fakeMessage("guidanceTargets", { targets: ids.map(id => ({ id, label: id, visible: true })) });

  const highlight = (directiveId: string, extra: Partial<ITargetedHighlight> = {}): ITutorDirective => ({
    kind: "highlight",
    highlight: {
      label: `Look at ${directiveId}`, interactiveId: "wild", targetId: "start", directiveId,
      basis: { stateEpoch: epoch, stateCursor: "0" }, order: 0, ...extra,
    },
  });
  const reply = (directives: ITutorDirective[], needsReservation = true): IPresentedReply => ({
    replyId: "a1", visit: { pageVisitId: "visit-1", activityId: 9, pageId: 2000 }, needsReservation, directives,
  });

  beforeEach(() => {
    jest.useFakeTimers();
    phone = new MockInteractivePhone();
    addHostedInteractive("wild", phone);
    setHostedSupport("wild", { guidance: true });
    declare("start", "wind");
    epoch = basisOf("wild")!.stateEpoch;
    channel = new FakeChannel();
    presenter = new DirectivePresenter(channel);
    addStepStatusListener(presenter.onStepStatus);
  });
  afterEach(() => {
    presenter.dispose();
    resetInteractiveHostForTests();
    jest.useRealTimers();
  });

  it("shows highlights one at a time, each after the previous one is over", async () => {
    presenter.present(reply([highlight("d1"), highlight("d2", { targetId: "wind" })], false));
    await flush();
    expect(shows()).toHaveLength(1);
    expect(shows()[0]).toEqual({ stepId: expect.any(String), targetId: "start", text: "Look at d1", advance: "button" });
    status(shows()[0].stepId, "shown");
    await flush();
    expect(shows()).toHaveLength(1);
    status(shows()[0].stepId, "completed");
    await flush();
    expect(shows()).toHaveLength(2);
    expect(shows()[1]).toMatchObject({ targetId: "wind", text: "Look at d2" });
  });

  it("queues a second reply's highlights behind the first's", async () => {
    presenter.present(reply([highlight("d1")], false));
    presenter.present({ ...reply([highlight("d2", { targetId: "wind" })], false), replyId: "a2" });
    await flush();
    expect(shows()).toHaveLength(1);
    status(shows()[0].stepId, "dismissed");
    await flush();
    expect(shows().map(s => s.targetId)).toEqual(["start", "wind"]);
  });

  it("shows a reply presented after the previous reply's highlights are over", async () => {
    presenter.present(reply([highlight("d1")], false));
    await flush();
    expect(shows()).toHaveLength(1);
    status(shows()[0].stepId, "completed");
    await flush();
    presenter.present({ ...reply([highlight("d2", { targetId: "wind" })], false), replyId: "a2" });
    await flush();
    expect(shows().map(s => s.targetId)).toEqual(["start", "wind"]);
  });

  it("reserves a highlight before showing it, and reports rendered once shown", async () => {
    presenter.present(reply([highlight("d1")]));
    await flush();
    expect(channel.calls).toEqual(["reserve d1"]);
    expect(shows()).toHaveLength(0);
    channel.answer("d1", true);
    await flush();
    expect(shows()).toHaveLength(1);
    status(shows()[0].stepId, "shown");
    await flush();
    expect(channel.written).toEqual(["d1 rendered"]);
  });

  it("binds each receipt to the reply, the directive and its visit, with an empty step id", async () => {
    const reserve = jest.spyOn(channel, "reserve");
    presenter.present(reply([highlight("d1")]));
    await flush();
    expect(reserve).toHaveBeenCalledWith(
      { replyId: "a1", component: "d1", stepId: "", visit: { pageVisitId: "visit-1", activityId: 9, pageId: 2000 } });
  });

  it("writes nothing more for a later completed or dismissed", async () => {
    presenter.present(reply([highlight("d1"), highlight("d2")]));
    await flush();
    channel.answer("d1", true);
    await flush();
    status(shows()[0].stepId, "shown");
    status(shows()[0].stepId, "completed");
    await flush();
    channel.answer("d2", true);
    await flush();
    status(shows()[1].stepId, "shown");
    status(shows()[1].stepId, "dismissed");
    await flush();
    expect(channel.calls).toEqual(["reserve d1", "report d1 rendered", "reserve d2", "report d2 rendered"]);
  });

  it("skips a refused highlight with no further receipt and goes on to the next", async () => {
    presenter.present(reply([highlight("d1"), highlight("d2")]));
    await flush();
    channel.answer("d1", false);
    await flush();
    expect(shows()).toHaveLength(0);
    expect(channel.calls).toEqual(["reserve d1", "reserve d2"]);
  });

  describe("rechecks after the grant", () => {
    const grantAndCheck = async (directive: ITutorDirective) => {
      presenter.present(reply([directive]));
      await flush();
      channel.answer("d1", true);
      await flush();
    };

    it("writes stale and shows nothing when the page visit changed", async () => {
      presenter.present(reply([highlight("d1")]));
      await flush();
      channel.pageVisitId = "visit-2";
      channel.answer("d1", true);
      await flush();
      expect(shows()).toHaveLength(0);
      expect(channel.written).toEqual(["d1 stale"]);
    });

    it("writes stale and shows nothing when the interactive reloaded", async () => {
      presenter.present(reply([highlight("d1")]));
      await flush();
      addHostedInteractive("wild", phone);
      setHostedSupport("wild", { guidance: true });
      declare("start");
      channel.answer("d1", true);
      await flush();
      expect(shows()).toHaveLength(0);
      expect(channel.written).toEqual(["d1 stale"]);
    });

    it("writes unavailable and shows nothing for a target no longer declared", async () => {
      presenter.present(reply([highlight("d1")]));
      await flush();
      declare("wind");
      channel.answer("d1", true);
      await flush();
      expect(shows()).toHaveLength(0);
      expect(channel.written).toEqual(["d1 unavailable"]);
    });

    it("shows a highlight whose cursor advanced while the target is still declared", async () => {
      setHostedSupport("wild", { guidance: true, aiConversation: true });
      phone.fakeMessage("aiContext", { context: { wind: 3 } });
      expect(basisOf("wild")?.stateCursor).toBe("1");
      await grantAndCheck(highlight("d1"));
      expect(shows()).toHaveLength(1);
    });

    it("runs the checks with no receipts for a reply without needsReservation", async () => {
      presenter.present(reply([highlight("d1", { targetId: "gone" }), highlight("d2")], false));
      await flush();
      expect(shows().map(s => s.targetId)).toEqual(["start"]);
      expect(channel.calls).toEqual([]);
    });
  });

  describe("maps each step result to its receipt", () => {
    const showOne = async () => {
      presenter.present(reply([highlight("d1")]));
      await flush();
      channel.answer("d1", true);
      await flush();
    };

    it("writes unavailable for cannotShow", async () => {
      await showOne();
      status(shows()[0].stepId, "cannotShow");
      await flush();
      expect(channel.written).toEqual(["d1 unavailable"]);
    });

    it("writes unavailable for a step that could not be sent", async () => {
      phone.failing.add("showGuidanceStep");
      await showOne();
      expect(shows()).toEqual([]);
      expect(channel.written).toEqual(["d1 unavailable"]);
    });

    it("writes unavailable when the interactive never answers", async () => {
      await showOne();
      jest.advanceTimersByTime(5000);
      await flush();
      expect(channel.written).toEqual(["d1 unavailable"]);
    });

    it("writes unavailable without asking the interactive to show when it does not support guidance", async () => {
      const showStep = jest.spyOn(guidanceManager, "showStep");
      setHostedSupport("wild", { guidance: false });
      await showOne();
      expect(showStep).not.toHaveBeenCalled();
      expect(shows()).toHaveLength(0);
      expect(channel.written).toEqual(["d1 unavailable"]);
      showStep.mockRestore();
    });

    it("writes stale when the interactive reloads before answering", async () => {
      await showOne();
      addHostedInteractive("wild", new MockInteractivePhone());
      await flush();
      expect(channel.written).toEqual(["d1 stale"]);
    });
  });

  describe("when the page visit ends", () => {
    it("takes down the shown step and drops the rest of the queue", async () => {
      presenter.present(reply([highlight("d1"), highlight("d2")], false));
      await flush();
      const stepId = shows()[0].stepId;
      status(stepId, "shown");
      presenter.pageVisitEnded();
      await flush();
      expect(ends()).toEqual([{ stepId }]);
      expect(shows()).toHaveLength(1);
    });

    it("writes stale for a step taken down before it was shown", async () => {
      presenter.present(reply([highlight("d1")]));
      await flush();
      channel.answer("d1", true);
      await flush();
      presenter.pageVisitEnded();
      await flush();
      expect(channel.written).toEqual(["d1 stale"]);
    });

    it("writes stale for a highlight still waiting for its grant only once granted, and shows nothing", async () => {
      presenter.present(reply([highlight("d1")]));
      await flush();
      presenter.pageVisitEnded();
      await flush();
      expect(channel.written).toEqual([]);
      channel.answer("d1", true);
      await flush();
      expect(channel.written).toEqual(["d1 stale"]);
      expect(shows()).toHaveLength(0);
    });

    it("writes nothing for a highlight waiting for its grant that is then refused", async () => {
      presenter.present(reply([highlight("d1")]));
      await flush();
      presenter.pageVisitEnded();
      channel.answer("d1", false);
      await flush();
      expect(channel.written).toEqual([]);
    });

    it("shows the next visit's highlights while the old one still waits for its grant", async () => {
      presenter.present(reply([highlight("d1")]));
      await flush();
      presenter.pageVisitEnded();
      channel.pageVisitId = "visit-2";
      presenter.present({ ...reply([highlight("d2")], false), visit: { pageVisitId: "visit-2", activityId: 9, pageId: 2000 } });
      await flush();
      expect(shows()).toHaveLength(1);
    });
  });

  it("skips a directive id over 128 characters with a warning and no receipt", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const id = "d".repeat(129);
    presenter.present(reply([highlight(id), highlight("d".repeat(128))]));
    await flush();
    expect(channel.calls).toEqual([`reserve ${"d".repeat(128)}`]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(id));
    warn.mockRestore();
  });

  it("never reserves a highlight for an interactive not on the page", async () => {
    removeHostedInteractive("wild");
    presenter.present(reply([highlight("d1")]));
    await flush();
    expect(channel.isReserving("d1")).toBe(false);
    expect(channel.calls).toEqual([]);
  });

  it("presents nothing after it is disposed", async () => {
    presenter.dispose();
    presenter.present(reply([highlight("d1")], false));
    await flush();
    expect(shows()).toHaveLength(0);
  });
  describe("tours", () => {
    let tourEnds: GuidanceTourEnd[];

    const tour = (tourId = "t1", extra: Partial<ITutorTour> = {}): ITutorDirective => ({
      kind: "tour",
      tour: {
        tourId, basis: { stateEpoch: epoch, stateCursor: "0" }, order: 0,
        steps: ["start", "wind", "speed"].map((targetId, i) => ({
          interactiveId: "wild", targetId, text: `Step ${i}`, advance: "button" as const, receiptStepId: `s${i}`,
        })),
        ...extra,
      },
    });
    const stepAt = (i: number) => shows()[i].stepId as string;
    // Runs t1 from a reserved reply up to the reservation of step `index`, each earlier step granted, shown and
    // completed.
    const runTo = async (index: number) => {
      presenter.present(reply([tour()]));
      await flush();
      for (let i = 0; i < index; i++) {
        channel.answer(`t1/s${i}`, true);
        await flush();
        status(stepAt(i), "shown");
        status(stepAt(i), "completed");
        await flush();
      }
      expect(channel.isReserving(`t1/s${index}`)).toBe(true);
    };

    beforeEach(() => {
      declare("start", "wind", "speed");
      tourEnds = [];
      const start = tourRunner.start.bind(tourRunner);
      jest.spyOn(tourRunner, "start").mockImplementation(t => {
        const done = start(t);
        void done.then((end: GuidanceTourEnd) => tourEnds.push(end));
        return done;
      });
    });
    afterEach(() => jest.restoreAllMocks());

    it("reserves each step just before it is shown, and reports it rendered once shown", async () => {
      presenter.present(reply([tour()]));
      await flush();
      expect(channel.calls).toEqual(["reserve t1/s0"]);
      expect(shows()).toHaveLength(0);
      channel.answer("t1/s0", true);
      await flush();
      expect(shows()).toEqual([{
        stepId: expect.any(String), targetId: "start", text: "Step 0", advance: "button",
        tour: { tourId: "t1", index: 0, count: 3 },
      }]);
      status(stepAt(0), "shown");
      await flush();
      expect(channel.written).toEqual(["t1/s0 rendered"]);
      expect(channel.calls).toEqual(["reserve t1/s0", "report t1/s0 rendered"]);
      status(stepAt(0), "completed");
      await flush();
      expect(channel.calls).toEqual(["reserve t1/s0", "report t1/s0 rendered", "reserve t1/s1"]);
      expect(shows()).toHaveLength(1);
      channel.answer("t1/s1", true);
      await flush();
      expect(shows().map(s => s.targetId)).toEqual(["start", "wind"]);
    });

    it("binds each step's receipt to the reply, the tour and the step's own id", async () => {
      const reserve = jest.spyOn(channel, "reserve");
      await runTo(1);
      expect(reserve).toHaveBeenLastCalledWith(
        { replyId: "a1", component: "t1", stepId: "s1", visit: { pageVisitId: "visit-1", activityId: 9, pageId: 2000 } });
    });

    it("is running while a step waits for its reservation", async () => {
      presenter.present(reply([tour()]));
      await flush();
      expect(shows()).toHaveLength(0);
      expect(tourRunner.running).toBe(true);
    });

    it("fails the tour at a refused step, showing nothing and writing nothing more", async () => {
      await runTo(1);
      const calls = [...channel.calls];
      channel.answer("t1/s1", false);
      await flush();
      expect(shows()).toHaveLength(1);
      expect(tourEnds).toEqual([{ status: "failed", index: 1, step: { status: "notPermitted" } }]);
      expect(channel.calls).toEqual(calls);
      expect(tourRunner.running).toBe(false);
    });

    it("writes stale and fails the tour when a step's recheck fails", async () => {
      await runTo(1);
      addHostedInteractive("wild", phone);
      setHostedSupport("wild", { guidance: true });
      declare("start", "wind", "speed");
      channel.answer("t1/s1", true);
      await flush();
      expect(shows()).toHaveLength(1);
      expect(channel.written).toEqual(["t1/s0 rendered", "t1/s1 stale"]);
      expect(tourEnds).toEqual([{ status: "failed", index: 1, step: { status: "notPermitted" } }]);
    });

    it("writes unavailable and fails the tour when a step's target is no longer declared", async () => {
      await runTo(1);
      declare("start", "speed");
      channel.answer("t1/s1", true);
      await flush();
      expect(channel.written).toEqual(["t1/s0 rendered", "t1/s1 unavailable"]);
      expect(tourEnds).toEqual([{ status: "failed", index: 1, step: { status: "notPermitted" } }]);
    });

    it("shows a step whose cursor advanced since the tour while the target is still declared", async () => {
      await runTo(1);
      setHostedSupport("wild", { guidance: true, aiConversation: true });
      phone.fakeMessage("aiContext", { context: { started: true } });
      expect(basisOf("wild")?.stateCursor).toBe("1");
      channel.answer("t1/s1", true);
      await flush();
      expect(shows().map(s => s.targetId)).toEqual(["start", "wind"]);
    });

    it("writes one dismissed receipt for the tour, with an empty step id, when a step is dismissed", async () => {
      const dismiss = jest.spyOn(channel, "dismiss");
      await runTo(1);
      channel.answer("t1/s1", true);
      await flush();
      status(stepAt(1), "shown");
      status(stepAt(1), "dismissed");
      await flush();
      expect(channel.written).toEqual(["t1/s0 rendered", "t1/s1 rendered", "t1 dismissed"]);
      expect(dismiss).toHaveBeenCalledTimes(1);
      expect(dismiss).toHaveBeenCalledWith(
        { replyId: "a1", component: "t1", stepId: "", visit: { pageVisitId: "visit-1", activityId: 9, pageId: 2000 } });
      expect(tourEnds).toEqual([{ status: "dismissed", index: 1 }]);
    });

    it("reports rendered for a step whose first status is completed, and reserves the next", async () => {
      await runTo(0);
      channel.answer("t1/s0", true);
      await flush();
      status(stepAt(0), "completed");
      await flush();
      expect(channel.calls).toEqual(["reserve t1/s0", "report t1/s0 rendered", "reserve t1/s1"]);
      expect(channel.written).toEqual(["t1/s0 rendered"]);
    });

    it("reports rendered for a step whose first status is dismissed, before the tour's dismissal", async () => {
      await runTo(0);
      channel.answer("t1/s0", true);
      await flush();
      status(stepAt(0), "dismissed");
      await flush();
      expect(channel.written).toEqual(["t1/s0 rendered", "t1 dismissed"]);
    });

    it("takes a step's host id only from the step's own interactive", async () => {
      const other = new MockInteractivePhone();
      addHostedInteractive("other", other);
      setHostedSupport("other", { guidance: true });
      other.fakeMessage("guidanceTargets", { targets: [{ id: "go", label: "Go", visible: true }] });
      await runTo(0);
      channel.answer("t1/s0", true);
      await flush();
      expect(shows()).toHaveLength(1);
      const unrelated = guidanceManager.showStep("other", { targetId: "go", text: "Go", advance: "button" });
      other.fakeMessage("guidanceStepStatus", { stepId: unrelated.stepId, status: "shown" });
      await flush();
      expect(channel.written).toEqual([]);
      status(stepAt(0), "shown");
      await flush();
      expect(channel.written).toEqual(["t1/s0 rendered"]);
    });

    it("writes nothing for waiting, and neither advances nor fails the tour", async () => {
      await runTo(0);
      channel.answer("t1/s0", true);
      await flush();
      status(stepAt(0), "waiting");
      jest.advanceTimersByTime(10000);
      await flush();
      expect(channel.calls).toEqual(["reserve t1/s0"]);
      expect(shows()).toHaveLength(1);
      expect(tourEnds).toEqual([]);
      expect(tourRunner.running).toBe(true);
    });

    it.each([
      ["cannotShow", "unavailable", () => status(stepAt(0), "cannotShow")],
      ["timeout", "unavailable", () => jest.advanceTimersByTime(5000)],
      ["gone", "stale", () => addHostedInteractive("wild", new MockInteractivePhone())],
    ])("writes %s's receipt, %s, for the failing step", async (failure, receipt, act) => {
      await runTo(0);
      channel.answer("t1/s0", true);
      await flush();
      act();
      await flush();
      expect(channel.written).toEqual([`t1/s0 ${receipt}`]);
      expect(tourEnds).toEqual([{ status: "failed", index: 0, step: expect.objectContaining({ status: failure }) }]);
    });

    it("writes unavailable for a step that could not be sent, which fails the tour", async () => {
      await runTo(0);
      phone.failing.add("showGuidanceStep");
      channel.answer("t1/s0", true);
      await flush();
      expect(channel.written).toEqual(["t1/s0 unavailable"]);
      expect(tourEnds).toEqual([{ status: "failed", index: 0, step: { status: "sendFailed" } }]);
    });

    it("writes unavailable for a step in an interactive that does not support guidance", async () => {
      setHostedSupport("wild", { guidance: false });
      await runTo(0);
      channel.answer("t1/s0", true);
      await flush();
      expect(shows()).toHaveLength(0);
      expect(channel.written).toEqual(["t1/s0 unavailable"]);
      expect(tourEnds).toEqual([{ status: "failed", index: 0, step: { status: "notPermitted" } }]);
    });

    it("on a page change during a step's reservation, writes stale for that step only once granted", async () => {
      await runTo(1);
      const posts = phone.posts.length;
      presenter.pageVisitEnded();
      channel.pageVisitId = "visit-2";
      await flush();
      expect(tourEnds).toEqual([{ status: "canceled", index: 1 }]);
      expect(channel.written).toEqual(["t1/s0 rendered"]);
      channel.answer("t1/s1", true);
      await flush();
      expect(channel.written).toEqual(["t1/s0 rendered", "t1/s1 stale"]);
      expect(channel.calls.filter(c => c.startsWith("report") || c.startsWith("dismiss")))
        .toEqual(["report t1/s0 rendered", "report t1/s1 stale"]);
      expect(phone.posts).toHaveLength(posts);
    });

    it("on a page change, takes the shown step down and writes nothing for steps never reserved", async () => {
      await runTo(1);
      channel.answer("t1/s1", true);
      await flush();
      status(stepAt(1), "shown");
      presenter.pageVisitEnded();
      await flush();
      expect(ends()).toEqual([{ stepId: stepAt(1) }]);
      expect(channel.written).toEqual(["t1/s0 rendered", "t1/s1 rendered"]);
      expect(channel.calls.filter(c => c.includes("s2"))).toEqual([]);
    });

    it("cancels a running tour when another reply's tour arrives, writing stale for its reserved, unshown step", async () => {
      await runTo(0);
      channel.answer("t1/s0", true);
      await flush();
      expect(shows()).toHaveLength(1);
      presenter.present({ ...reply([tour("t2")]), replyId: "a2" });
      await flush();
      expect(tourEnds).toEqual([{ status: "canceled", index: 0 }]);
      expect(ends()).toEqual([{ stepId: stepAt(0) }]);
      expect(channel.written).toEqual(["t1/s0 stale"]);
      expect(channel.calls).toEqual(["reserve t1/s0", "report t1/s0 stale", "reserve t2/s0"]);
    });

    it("leaves the running tour alone when a reply from an earlier page visit carries a tour", async () => {
      await runTo(0);
      channel.answer("t1/s0", true);
      await flush();
      expect(shows()).toHaveLength(1);
      presenter.present({ ...reply([tour("t2")]), replyId: "a0", visit: { pageVisitId: "visit-0", activityId: 9, pageId: 2000 } });
      await flush();
      expect(tourEnds).toEqual([]);
      expect(ends()).toEqual([]);
      expect(tourRunner.running).toBe(true);
    });

    it("parses a step id over 128 characters, and skips that step like a refused one with a warning", async () => {
      const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
      const longId = "s".repeat(129);
      const directives = readDirectives({ tours: [{
        tourId: "t1", basis: { stateEpoch: epoch, stateCursor: "0" }, order: 0,
        steps: [
          { interactiveId: "wild", targetId: "start", text: "Step 0", advance: "button", receiptStepId: "s0" },
          { interactiveId: "wild", targetId: "wind", text: "Step 1", advance: "button", receiptStepId: longId },
        ],
      }] });
      expect(directives).toHaveLength(1);
      presenter.present(reply(directives));
      await flush();
      channel.answer("t1/s0", true);
      await flush();
      status(stepAt(0), "shown");
      status(stepAt(0), "completed");
      await flush();
      expect(shows()).toHaveLength(1);
      expect(channel.calls).toEqual(["reserve t1/s0", "report t1/s0 rendered"]);
      expect(tourEnds).toEqual([{ status: "failed", index: 1, step: { status: "notPermitted" } }]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(longId));
    });

    it("releases the tour step gate once the tour ends", async () => {
      await runTo(2);
      channel.answer("t1/s2", true);
      await flush();
      status(stepAt(2), "completed");
      await flush();
      expect(tourEnds).toEqual([{ status: "completed" }]);
      const calls = [...channel.calls];
      void tourRunner.start({ tourId: "plain", steps: [
        { interactiveId: "wild", targetId: "start", text: "Plain", advance: "button" },
      ] });
      await flush();
      expect(shows().map(s => s.text)).toEqual(["Step 0", "Step 1", "Step 2", "Plain"]);
      expect(channel.calls).toEqual(calls);
      tourRunner.cancel();
    });

    it("runs a tour from a reply without needsReservation with the rechecks and no receipts", async () => {
      declare("start", "speed");
      presenter.present(reply([tour()], false));
      await flush();
      status(stepAt(0), "shown");
      status(stepAt(0), "completed");
      await flush();
      expect(shows()).toHaveLength(1);
      expect(tourEnds).toEqual([{ status: "failed", index: 1, step: { status: "notPermitted" } }]);
      expect(channel.calls).toEqual([]);
    });

    it("skips a tour whose id is over 128 characters with a warning and no receipt", async () => {
      const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
      const id = "t".repeat(129);
      presenter.present(reply([tour(id)]));
      await flush();
      expect(channel.calls).toEqual([]);
      expect(shows()).toHaveLength(0);
      expect(tourEnds).toEqual([{ status: "failed", index: 0, step: { status: "notPermitted" } }]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(id));
    });

    it("shows a highlight after the reply's tour before it is over", async () => {
      presenter.present(reply([tour(), highlight("d1")], false));
      await flush();
      for (let i = 0; i < 3; i++) {
        status(stepAt(i), "completed");
        await flush();
      }
      expect(tourEnds).toEqual([{ status: "completed" }]);
      expect(shows().map(s => s.tour?.tourId ?? s.text)).toEqual(["t1", "t1", "t1", "Look at d1"]);
    });
  });
});

describe("DirectivePresenter change requests", () => {
  let phone: MockInteractivePhone;
  let channel: FakeChannel;
  let presenter: DirectivePresenter;
  let epoch: string;
  let warn: jest.SpyInstance;
  const kVisit = { pageVisitId: "visit-1", activityId: 9, pageId: 2000 };
  const kMadeUp = /^ap-[0-9a-f-]{36}$/;

  const declareActions = () => phone.fakeMessage("aiActions", { actions: [
    { name: "wind-speed", label: "Wind speed", kind: "setting",
      parameters: { type: "object", properties: { value: { type: "number" } } } },
    { name: "start", label: "Start", kind: "command", parameters: { type: "object", properties: {} } },
    { name: "restart", label: "Restart", parameters: { type: "object", properties: {} } },
  ] });
  const change = (directiveId: string, extra: Partial<ITutorChangeRequest> = {}): ITutorDirective => ({
    kind: "change",
    change: {
      directiveId, op: "set", interactiveId: "wild", targetId: "wind-speed", value: 10,
      label: "Set the **wind speed** to 10?", basis: { stateEpoch: epoch, stateCursor: "0" }, order: 0, ...extra,
    },
  });
  const start = (directiveId: string, extra: Partial<ITutorChangeRequest> = {}) =>
    change(directiveId, { op: "do", targetId: "start", value: null, label: "Start the model?", ...extra });
  const reply = (directives: ITutorDirective[], needsReservation = true, turnId?: string): IPresentedReply => ({
    replyId: "a1", visit: kVisit, needsReservation, directives, ...(turnId ? { turnId } : {}),
  });
  const actions = () => phone.postsOf("aiAction").map(p => p.content);
  const contextRequests = () => phone.postsOf("getAiContext").map(p => p.content.hostRequestId);
  const answerContext = (index: number, context: object) =>
    phone.fakeMessage("aiContext", { context, hostRequestId: contextRequests()[index] });
  const answerAction = (result: object, index = 0) =>
    phone.fakeMessage("aiActionResult", { hostRequestId: actions()[index].hostRequestId, ...result });
  const events = () => channel.events.map(e => e.event);

  beforeEach(() => {
    jest.useFakeTimers();
    warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    phone = new MockInteractivePhone();
    addHostedInteractive("wild", phone);
    setHostedSupport("wild", { guidance: true, aiConversation: true });
    phone.fakeMessage("guidanceTargets", { targets: [{ id: "start", label: "Start", visible: true }] });
    declareActions();
    epoch = basisOf("wild")!.stateEpoch;
    channel = new FakeChannel();
    presenter = new DirectivePresenter(channel);
    addStepStatusListener(presenter.onStepStatus);
  });
  afterEach(() => {
    presenter.dispose();
    resetInteractiveHostForTests();
    warn.mockRestore();
    jest.useRealTimers();
  });

  it("posts aiAction with the declared parameter, the label unchanged and the reply's turn id", async () => {
    presenter.present(reply([change("c1")], false, "turn-7"));
    await flush();
    answerContext(0, { "wind-speed": 0 });
    await flush();
    expect(actions()).toEqual([{
      hostRequestId: expect.any(String), name: "wind-speed", parameters: { value: 10 },
      label: "Set the **wind speed** to 10?", turnId: "turn-7",
    }]);
  });

  it("posts empty parameters for an action with no value, and no turn id for a chat reply", async () => {
    presenter.present(reply([start("c1")], false));
    await flush();
    expect(actions()).toEqual([
      { hostRequestId: expect.any(String), name: "start", parameters: {}, label: "Start the model?" },
    ]);
  });

  it("reserves before asking, and asks nothing on a refused reservation", async () => {
    presenter.present(reply([change("c1")]));
    await flush();
    expect(channel.calls).toEqual(["reserve c1"]);
    expect(contextRequests()).toEqual([]);
    expect(actions()).toEqual([]);
    channel.answer("c1", false);
    await flush();
    expect(contextRequests()).toEqual([]);
    expect(actions()).toEqual([]);
    expect(events()).toEqual([]);
  });

  it("writes stale and asks nothing after a reload", async () => {
    presenter.present(reply([start("c1", { basis: { stateEpoch: "old", stateCursor: "0" } })]));
    await flush();
    channel.answer("c1", true);
    await flush();
    expect(channel.written).toEqual(["c1 stale"]);
    expect(actions()).toEqual([]);
    expect(events()).toEqual([]);
  });

  it("writes stale and asks nothing after the page visit changed", async () => {
    presenter.present(reply([change("c1")]));
    await flush();
    channel.answer("c1", true);
    await flush();
    channel.pageVisitId = "visit-2";
    answerContext(0, { "wind-speed": 0 });
    await flush();
    expect(channel.written).toEqual(["c1 stale"]);
    expect(actions()).toEqual([]);
  });

  it.each([
    ["a set naming a command", { op: "set" as const, targetId: "start", value: 1 }],
    ["a do naming a setting", { op: "do" as const, targetId: "wind-speed", value: null }],
    ["an undeclared target", { op: "do" as const, targetId: "helitack", value: null }],
    ["a declaration without kind", { op: "do" as const, targetId: "restart", value: null }],
    ["a value for an action that takes none", { op: "do" as const, targetId: "start", value: 3 }],
  ])("writes unavailable and asks nothing for %s", async (_, extra) => {
    presenter.present(reply([change("c1", extra)]));
    await flush();
    channel.answer("c1", true);
    await flush();
    if (extra.op === "set") answerContext(0, {});
    await flush();
    expect(channel.written).toEqual(["c1 unavailable"]);
    expect(actions()).toEqual([]);
    expect(events()).toEqual([]);
  });

  it("reports rendered and writes one applied setting_change with from and to from the fresh contexts", async () => {
    phone.fakeMessage("aiContext", { context: { "wind-speed": 0 } });
    presenter.present(reply([change("c1")]));
    await flush();
    channel.answer("c1", true);
    await flush();
    answerContext(0, { "wind-speed": 5 });
    await flush();
    answerAction({ status: "applied", changeId: "chg-1", confirmationId: "conf-1",
      changes: [{ field: "windSpeed", from: 5, to: 10 }] });
    await flush();
    expect(channel.written).toEqual([]);
    answerContext(1, { "wind-speed": 10 });
    await flush();
    expect(channel.written).toEqual(["c1 rendered"]);
    expect(channel.events).toEqual([{
      event: {
        name: "setting_change", directive_id: "c1", authorization_ref: "conf-1", command_id: "chg-1",
        outcome: "applied", details: { target_id: "wind-speed", requested: 10, from: 5, to: 10 },
      },
      visit: kVisit, interactiveId: "wild",
    }]);
  });

  it("takes from from the latest context when the fresh one times out", async () => {
    phone.fakeMessage("aiContext", { context: { "wind-speed": 3 } });
    presenter.present(reply([change("c1")], false));
    await flush();
    jest.advanceTimersByTime(kTurnPrepareMs);
    await flush();
    answerAction({ status: "declined", changeId: "chg-1", confirmationId: "conf-1" });
    await flush();
    expect(events()).toEqual([expect.objectContaining({
      outcome: "rejected", details: { target_id: "wind-speed", requested: 10, from: 3, to: 3 },
    })]);
  });

  it("takes to from the latest context when the after-context times out", async () => {
    presenter.present(reply([change("c1")], false));
    await flush();
    answerContext(0, { "wind-speed": 3 });
    await flush();
    answerAction({ status: "applied", changeId: "chg-1", confirmationId: "conf-1" });
    await flush();
    phone.fakeMessage("aiContext", { context: { "wind-speed": 10 } });
    jest.advanceTimersByTime(kTurnPrepareMs);
    await flush();
    expect(events()).toEqual([expect.objectContaining({
      outcome: "applied", details: { target_id: "wind-speed", requested: 10, from: 3, to: 10 },
    })]);
  });

  it("leaves to null when the interactive reloads during the after-context", async () => {
    presenter.present(reply([change("c1")], false));
    await flush();
    answerContext(0, { "wind-speed": 3 });
    await flush();
    answerAction({ status: "applied", changeId: "chg-1", confirmationId: "conf-1" });
    await flush();
    const replacement = new MockInteractivePhone();
    addHostedInteractive("wild", replacement);
    replacement.fakeMessage("aiContext", { context: { "wind-speed": 0 } });
    jest.advanceTimersByTime(kTurnPrepareMs);
    await flush();
    expect(events()).toEqual([expect.objectContaining({
      outcome: "applied", details: { target_id: "wind-speed", requested: 10, from: 3, to: null },
    })]);
  });

  it("a late applied result is applied, with to from a fresh after-context", async () => {
    presenter.present(reply([change("c1")], false));
    await flush();
    answerContext(0, { "wind-speed": 3 });
    await flush();
    jest.advanceTimersByTime(defaultAiActionTimeout);
    answerAction({ status: "applied", changeId: "chg-1", confirmationId: "conf-1" });
    await flush();
    answerContext(1, { "wind-speed": 10 });
    await flush();
    expect(events()).toEqual([expect.objectContaining({
      outcome: "applied", authorization_ref: "conf-1", details: { target_id: "wind-speed", requested: 10, from: 3, to: 10 },
    })]);
  });

  it("reports stale and asks nothing when the page visit ends during the reservation", async () => {
    presenter.present(reply([change("c1")]));
    await flush();
    presenter.pageVisitEnded();
    channel.answer("c1", true);
    await flush();
    expect(channel.written).toEqual(["c1 stale"]);
    expect(contextRequests()).toEqual([]);
    expect(actions()).toEqual([]);
    expect(events()).toEqual([]);
  });

  it("writes stale and asks nothing once the presenter is disposed during the fresh context request", async () => {
    presenter.present(reply([change("c1")]));
    await flush();
    channel.answer("c1", true);
    await flush();
    presenter.dispose();
    answerContext(0, { "wind-speed": 0 });
    await flush();
    expect(channel.written).toEqual(["c1 stale"]);
    expect(actions()).toEqual([]);
  });

  it("a timed-out request takes the late declined result as failed", async () => {
    presenter.present(reply([start("c1")]));
    await flush();
    channel.answer("c1", true);
    await flush();
    jest.advanceTimersByTime(defaultAiActionTimeout);
    answerAction({ status: "declined", changeId: "chg-1", confirmationId: "conf-1" });
    await flush();
    expect(phone.postsOf("cancelAiAction")).toHaveLength(1);
    expect(channel.written).toEqual(["c1 rendered"]);
    expect(events()).toEqual([{
      name: "action_result", directive_id: "c1", authorization_ref: "conf-1", command_id: "chg-1",
      outcome: "failed", details: { target_id: "start", requested: null },
    }]);
  });

  it("a timed-out request with no late result reports rendered and writes one failed event", async () => {
    phone.fakeMessage("aiContext", { context: { "wind-speed": 0 } });
    presenter.present(reply([change("c1")]));
    await flush();
    channel.answer("c1", true);
    await flush();
    answerContext(0, { "wind-speed": 4 });
    await flush();
    jest.advanceTimersByTime(defaultAiActionTimeout);
    await flush();
    jest.advanceTimersByTime(kLateResultWaitMs - 1);
    await flush();
    expect(channel.written).toEqual([]);
    jest.advanceTimersByTime(1);
    await flush();
    expect(channel.written).toEqual(["c1 rendered"]);
    expect(events()).toEqual([{
      name: "setting_change", directive_id: "c1", outcome: "failed",
      authorization_ref: expect.stringMatching(kMadeUp), command_id: expect.stringMatching(kMadeUp),
      details: { target_id: "wind-speed", requested: 10, from: 4, to: 4 },
    }]);
    expect(contextRequests()).toHaveLength(1);
  });

  it("an interactive removed while the request is pending reports rendered and writes one failed event", async () => {
    presenter.present(reply([start("c1")]));
    await flush();
    channel.answer("c1", true);
    await flush();
    expect(actions()).toHaveLength(1);
    removeHostedInteractive("wild");
    await flush();
    expect(channel.written).toEqual(["c1 rendered"]);
    expect(events()).toEqual([expect.objectContaining({ name: "action_result", outcome: "failed" })]);
  });

  it("an interactive removed during the late wait reports rendered and writes one failed event", async () => {
    presenter.present(reply([start("c1")], false));
    await flush();
    jest.advanceTimersByTime(defaultAiActionTimeout);
    await flush();
    removeHostedInteractive("wild");
    await flush();
    expect(events()).toEqual([expect.objectContaining({ outcome: "failed", command_id: expect.stringMatching(kMadeUp) })]);
  });

  it("an applied result without a confirmation asks no after-context and is unavailable at once", async () => {
    presenter.present(reply([change("c1")]));
    await flush();
    channel.answer("c1", true);
    await flush();
    answerContext(0, { "wind-speed": 0 });
    await flush();
    answerAction({ status: "applied", changeId: "chg-1" });
    await flush();
    expect(contextRequests()).toHaveLength(1);
    expect(channel.written).toEqual(["c1 unavailable"]);
    expect(events()).toEqual([]);
  });

  it("a page change while the request is pending still reports on the reply's visit", async () => {
    presenter.present(reply([start("c1")]));
    await flush();
    channel.answer("c1", true);
    await flush();
    expect(actions()).toHaveLength(1);
    channel.pageVisitId = "visit-2";
    presenter.pageVisitEnded();
    answerAction({ status: "declined", changeId: "chg-1", confirmationId: "conf-1" });
    await flush();
    expect(channel.written).toEqual(["c1 rendered"]);
    expect(channel.events).toEqual([
      { event: expect.objectContaining({ outcome: "rejected" }), visit: kVisit, interactiveId: "wild" },
    ]);
  });

  it("a result without a confirmation is unavailable and writes no event", async () => {
    presenter.present(reply([start("c1")]));
    await flush();
    channel.answer("c1", true);
    await flush();
    answerAction({ status: "refused", reason: "a run is going", changeId: "chg-1" });
    await flush();
    expect(channel.written).toEqual(["c1 unavailable"]);
    expect(events()).toEqual([]);
  });

  it("a highlight after a change request waits for its outcome", async () => {
    const highlight: ITutorDirective = { kind: "highlight", highlight: {
      label: "Look at start", interactiveId: "wild", targetId: "start", directiveId: "h1",
      basis: { stateEpoch: epoch, stateCursor: "0" }, order: 1,
    } };
    presenter.present(reply([start("c1"), highlight], false));
    await flush();
    expect(actions()).toHaveLength(1);
    expect(phone.postsOf("showGuidanceStep")).toHaveLength(0);
    answerAction({ status: "applied", changeId: "chg-1", confirmationId: "conf-1" });
    await flush();
    expect(phone.postsOf("showGuidanceStep")).toHaveLength(1);
  });

  it("a reply without needsReservation asks and writes the event with no receipts", async () => {
    presenter.present(reply([start("c1")], false));
    await flush();
    answerAction({ status: "declined", changeId: "chg-1", confirmationId: "conf-1" });
    await flush();
    expect(channel.calls).toEqual([]);
    expect(events()).toEqual([expect.objectContaining({ outcome: "rejected" })]);
  });

  it.each([true, false])("skips a change request whose directive id is over 128 characters (receipts: %s)",
    async needsReservation => {
      presenter.present(reply([start("d".repeat(129))], needsReservation));
      await flush();
      expect(channel.calls).toEqual([]);
      expect(actions()).toEqual([]);
      expect(events()).toEqual([]);
      expect(warn).toHaveBeenCalledWith(`directive id ${"d".repeat(129)} is too long to report`);
    });

  it("skips a change request for an interactive not on the page", async () => {
    presenter.present(reply([start("c1", { interactiveId: "elsewhere" })]));
    await flush();
    expect(channel.calls).toEqual([]);
    expect(events()).toEqual([]);
  });
});
