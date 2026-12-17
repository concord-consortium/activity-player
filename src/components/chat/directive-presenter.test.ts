import { DirectiveChannel, DirectivePresenter, IPresentedReply } from "./directive-presenter";
import { FinalReceipt, IReceiptTarget } from "./receipts";
import { ITargetedHighlight, ITutorDirective } from "./chat-contract";
import {
  addHostedInteractive, basisOf, removeHostedInteractive, resetInteractiveHostForTests, setHostedSupport
} from "../interactive-host/interactive-host";
import { MockInteractivePhone } from "../../test-utils/mock-interactive-phone";

jest.mock("../../lib/logger", () => ({ Logger: { log: jest.fn() } }));

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

// A receipt channel that records calls, answers each reservation when the test says, and, as the transport
// does, holds a final receipt until its grant and drops it on a refusal.
class FakeChannel implements DirectiveChannel {
  public pageVisitId = "visit-1";
  public calls: string[] = [];
  public written: string[] = [];
  private answers = new Map<string, (granted: boolean) => void>();
  private granted = new Map<string, boolean>();
  private held = new Map<string, FinalReceipt>();

  currentPageVisitId() { return this.pageVisitId; }

  reserve(target: IReceiptTarget) {
    this.calls.push(`reserve ${target.component}`);
    return new Promise<boolean>(resolve => this.answers.set(target.component, resolve));
  }

  report(target: IReceiptTarget, status: FinalReceipt) {
    this.calls.push(`report ${target.component} ${status}`);
    const granted = this.granted.get(target.component);
    if (granted === true) this.written.push(`${target.component} ${status}`);
    else if (granted === undefined) this.held.set(target.component, status);
  }

  answer(component: string, granted: boolean) {
    this.granted.set(component, granted);
    const held = this.held.get(component);
    this.held.delete(component);
    if (granted && held) this.written.push(`${component} ${held}`);
    this.answers.get(component)?.(granted);
  }

  isReserving(component: string) { return this.answers.has(component); }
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

    it("writes unavailable when the interactive never answers", async () => {
      await showOne();
      jest.advanceTimersByTime(5000);
      await flush();
      expect(channel.written).toEqual(["d1 unavailable"]);
    });

    it("writes unavailable when the interactive does not support guidance", async () => {
      setHostedSupport("wild", { guidance: false });
      await showOne();
      expect(shows()).toHaveLength(0);
      expect(channel.written).toEqual(["d1 unavailable"]);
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

  it("skips a directive id over 64 characters with a warning and no receipt", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const id = "d".repeat(65);
    presenter.present(reply([highlight(id), highlight("d".repeat(64))]));
    await flush();
    expect(channel.calls).toEqual([`reserve ${"d".repeat(64)}`]);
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
});
