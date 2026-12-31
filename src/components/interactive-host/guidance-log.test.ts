import { Logger } from "../../lib/logger";
import { logStepStatus } from "./guidance-log";
import {
  addStepStatusListener, addHostedInteractive, basisOf, guidanceManager, resetInteractiveHostForTests, setHostedSupport
} from "./interactive-host";
import { DirectiveChannel, DirectivePresenter } from "../chat/directive-presenter";
import { MockInteractivePhone } from "../../test-utils/mock-interactive-phone";

jest.mock("../../lib/logger", () => ({ Logger: { log: jest.fn() } }));

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

const channel: DirectiveChannel = {
  currentPageVisitId: () => "visit-1",
  reserve: () => Promise.resolve(true),
  report: () => undefined,
  dismiss: () => undefined,
  writeChangeEvent: () => undefined,
};

describe("guidance step logs", () => {
  let phone: MockInteractivePhone;
  let presenter: DirectivePresenter;
  const log = Logger.log as jest.Mock;
  const logged = () => log.mock.calls.map(([params]) => params);
  const shows = () => phone.postsOf("showGuidanceStep").map(p => p.content);
  const status = (value: string, reason?: string) =>
    phone.fakeMessage("guidanceStepStatus", { stepId: shows()[shows().length - 1].stepId, status: value, reason });

  // Shows one highlight from a reserved reply, and returns its host step id.
  const showHighlight = async (directiveId = "d1") => {
    presenter.present({
      replyId: "a1", visit: { pageVisitId: "visit-1", activityId: 9, pageId: 2000 }, needsReservation: true,
      directives: [{
        kind: "highlight",
        highlight: {
          label: "Press Start", interactiveId: "wild", targetId: "start", directiveId,
          basis: basisOf("wild")!, order: 0,
        },
      }],
    });
    await flush();
    expect(shows()).not.toHaveLength(0);
    return shows()[shows().length - 1].stepId as string;
  };

  beforeEach(() => {
    jest.useFakeTimers();
    log.mockClear();
    phone = new MockInteractivePhone();
    addHostedInteractive("wild", phone);
    setHostedSupport("wild", { guidance: true });
    phone.fakeMessage("guidanceTargets", { targets: [{ id: "start", label: "Start", visible: true }] });
    presenter = new DirectivePresenter(channel);
    addStepStatusListener(presenter.onStepStatus);
  });
  afterEach(() => {
    presenter.dispose();
    resetInteractiveHostForTests();
    jest.useRealTimers();
  });

  it("logs each status the interactive reports, once, with the step's target and directive", async () => {
    const stepId = await showHighlight();
    status("waiting");
    status("shown");
    status("cannotShow", "busy");
    await flush();
    expect(logged()).toEqual([
      { event: "TutorGuidanceStep", interactive_id: "wild",
        parameters: { stepId, status: "waiting", targetId: "start", directiveId: "d1" } },
      { event: "TutorGuidanceStep", interactive_id: "wild",
        parameters: { stepId, status: "shown", targetId: "start", directiveId: "d1" } },
      { event: "TutorGuidanceStep", interactive_id: "wild",
        parameters: { stepId, status: "dismissed", reason: "busy", targetId: "start", directiveId: "d1" } },
    ]);
  });

  it("logs completed with its step's details", async () => {
    const stepId = await showHighlight("d7");
    status("completed");
    await flush();
    expect(logged()).toEqual([{ event: "TutorGuidanceStep", interactive_id: "wild",
      parameters: { stepId, status: "completed", targetId: "start", directiveId: "d7" } }]);
  });

  it.each([
    ["timeout", () => jest.advanceTimersByTime(5000)],
    ["gone", () => addHostedInteractive("wild", new MockInteractivePhone())],
  ])("logs a %s the host decided once", async (expected, act) => {
    const stepId = await showHighlight();
    act();
    await flush();
    expect(logged()).toEqual([{ event: "TutorGuidanceStep", interactive_id: "wild",
      parameters: { stepId, status: expected, targetId: "start", directiveId: "d1" } }]);
  });

  it("logs sendFailed for a step that could not be sent", async () => {
    phone.failing.add("showGuidanceStep");
    const show = jest.spyOn(guidanceManager, "showStep");
    presenter.present({
      replyId: "a1", visit: { pageVisitId: "visit-1", activityId: 9, pageId: 2000 }, needsReservation: true,
      directives: [{
        kind: "highlight",
        highlight: {
          label: "Press Start", interactiveId: "wild", targetId: "start", directiveId: "d1",
          basis: basisOf("wild")!, order: 0,
        },
      }],
    });
    await flush();
    expect(show).toHaveBeenCalledTimes(1);
    const { stepId } = show.mock.results[0].value;
    expect(logged()).toEqual([{ event: "TutorGuidanceStep", interactive_id: "wild",
      parameters: { stepId, status: "sendFailed", targetId: "start", directiveId: "d1" } }]);
    show.mockRestore();
  });

  it("logs ended when the page visit takes the step down", async () => {
    const stepId = await showHighlight();
    status("shown");
    presenter.pageVisitEnded();
    await flush();
    expect(logged().map(l => l.parameters.status)).toEqual(["shown", "ended"]);
    expect(logged()[1].parameters).toEqual({ stepId, status: "ended", targetId: "start", directiveId: "d1" });
  });

  it("logs nothing for a highlight in an interactive that does not support guidance, since it is never shown", async () => {
    setHostedSupport("wild", { guidance: false });
    presenter.present({
      replyId: "a1", visit: { pageVisitId: "visit-1", activityId: 9, pageId: 2000 }, needsReservation: false,
      directives: [{ kind: "highlight", highlight: {
        label: "Press Start", interactiveId: "wild", targetId: "start", directiveId: "d1", basis: basisOf("wild")!, order: 0,
      } }],
    });
    await flush();
    expect(shows()).toHaveLength(0);
    expect(logged()).toEqual([]);
  });

  it("logs nothing more once the step is over", async () => {
    await showHighlight();
    status("completed");
    await flush();
    jest.advanceTimersByTime(5000);
    presenter.pageVisitEnded();
    await flush();
    expect(logged()).toHaveLength(1);
  });
  describe("for tour steps", () => {
    const kTourStep = { targetId: "start", tourId: "t1", count: 2, directiveId: "t1" };
    const showTour = async () => {
      presenter.present({
        replyId: "a1", visit: { pageVisitId: "visit-1", activityId: 9, pageId: 2000 }, needsReservation: true,
        directives: [{ kind: "tour", tour: {
          tourId: "t1", basis: basisOf("wild")!, order: 0,
          steps: ["s0", "s1"].map(receiptStepId =>
            ({ interactiveId: "wild", targetId: "start", text: "Press Start", advance: "button", receiptStepId })),
        } }],
      });
      await flush();
      expect(shows()).toHaveLength(1);
    };

    afterEach(() => jest.restoreAllMocks());

    it("logs each status with the tour, the step's position and its ids", async () => {
      await showTour();
      const first = shows()[0].stepId;
      status("shown");
      status("completed");
      await flush();
      expect(shows()).toHaveLength(2);
      const second = shows()[1].stepId;
      status("waiting");
      await flush();
      expect(logged()).toEqual([
        { event: "TutorGuidanceStep", interactive_id: "wild",
          parameters: { ...kTourStep, stepId: first, status: "shown", index: 0, directiveStepId: "s0" } },
        { event: "TutorGuidanceStep", interactive_id: "wild",
          parameters: { ...kTourStep, stepId: first, status: "completed", index: 0, directiveStepId: "s0" } },
        { event: "TutorGuidanceStep", interactive_id: "wild",
          parameters: { ...kTourStep, stepId: second, status: "waiting", index: 1, directiveStepId: "s1" } },
      ]);
    });

    it("logs a host-side end by the tour and position, without a host step id", async () => {
      await showTour();
      jest.advanceTimersByTime(5000);
      await flush();
      expect(logged()).toEqual([{ event: "TutorGuidanceStep", interactive_id: "wild",
        parameters: { ...kTourStep, status: "timeout", index: 0, directiveStepId: "s0" } }]);
    });

    it("logs ended when the page visit cancels the tour during a step", async () => {
      await showTour();
      status("shown");
      presenter.pageVisitEnded();
      await flush();
      expect(logged().map(l => l.parameters.status)).toEqual(["shown", "ended"]);
      expect(logged()[1].parameters).toEqual({ ...kTourStep, status: "ended", index: 0, directiveStepId: "s0" });
    });

    it("logs notPermitted, with no host step id, for a step whose reservation is refused", async () => {
      const reserve = jest.spyOn(channel, "reserve")
        .mockReturnValueOnce(Promise.resolve(true)).mockReturnValueOnce(Promise.resolve(false));
      await showTour();
      status("completed");
      await flush();
      expect(reserve).toHaveBeenCalledTimes(2);
      expect(shows()).toHaveLength(1);
      expect(logged().map(l => l.parameters.status)).toEqual(["completed", "notPermitted"]);
      expect(logged()[1].parameters).toEqual({ ...kTourStep, status: "notPermitted", index: 1, directiveStepId: "s1" });
    });

    it("forgets a tour's steps once the tour is over", async () => {
      await showTour();
      const first = shows()[0].stepId;
      status("completed");
      await flush();
      status("completed");
      await flush();
      expect(logged().map(l => l.parameters.status)).toEqual(["completed", "completed"]);
      logStepStatus("wild", { stepId: first, status: "shown" });
      expect(logged()[2].parameters).toEqual({ stepId: first, status: "shown" });
    });

    it("logs nothing for a step canceled while it waits for its reservation", async () => {
      const reserve = jest.spyOn(channel, "reserve")
        .mockReturnValueOnce(Promise.resolve(true)).mockReturnValueOnce(new Promise(() => undefined));
      await showTour();
      status("completed");
      await flush();
      expect(reserve).toHaveBeenCalledTimes(2);
      presenter.pageVisitEnded();
      await flush();
      expect(shows()).toHaveLength(1);
      expect(logged().map(l => l.parameters.status)).toEqual(["completed"]);
    });
  });
});
