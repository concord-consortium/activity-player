import { Logger } from "../../lib/logger";
import { addStepStatusListener, addHostedInteractive, basisOf, resetInteractiveHostForTests, setHostedSupport }
  from "./interactive-host";
import { logStepStatus } from "./guidance-log";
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
    addStepStatusListener(logStepStatus);
    presenter = new DirectivePresenter(channel);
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

  it("logs ended when the page visit takes the step down", async () => {
    const stepId = await showHighlight();
    status("shown");
    presenter.pageVisitEnded();
    await flush();
    expect(logged().map(l => l.parameters.status)).toEqual(["shown", "ended"]);
    expect(logged()[1].parameters).toEqual({ stepId, status: "ended", targetId: "start", directiveId: "d1" });
  });

  it("logs unsupported for an interactive that does not support guidance", async () => {
    setHostedSupport("wild", { guidance: false });
    presenter.present({
      replyId: "a1", visit: { pageVisitId: "visit-1", activityId: 9, pageId: 2000 }, needsReservation: false,
      directives: [{ kind: "highlight", highlight: {
        label: "Press Start", interactiveId: "wild", targetId: "start", directiveId: "d1", basis: basisOf("wild")!, order: 0,
      } }],
    });
    await flush();
    expect(logged()).toEqual([{ event: "TutorGuidanceStep", interactive_id: "wild",
      parameters: { stepId: expect.any(String), status: "unsupported", targetId: "start", directiveId: "d1" } }]);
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
});
