// Shows a reply's highlights and tours inside interactives, and asks them to apply its change requests, one at a time
// and in order, once the reply itself was shown. Each highlight and tour step is rechecked against the page visit, the
// interactive's state basis, its guidance support and its declared targets, then shown; a change request is
// rechecked against the page visit, the basis and the interactive's declared actions, then sent, and its outcome
// written as an event for the tutor. For a reply that needs reservations each is reserved first and its result
// reported.
import { GuidanceShowResult, GuidanceTourEnd } from "@concord-consortium/interactive-api-host";
import { IGuidanceStepStatusMessage } from "@concord-consortium/lara-interactive-api";
import {
  addLateActionResultListener, addRetireListener, aiManager, basisOf, contextOf, guidanceManager, isHosted,
  setTourStepGate, supportsGuidance, targetsOf, tourRunner
} from "../interactive-host/interactive-host";
import {
  IGuidanceStepDetails, logGuidanceStep, logHostEnd, logStepStatus, logTourStepEnd, trackStep, untrackStep
} from "../interactive-host/guidance-log";
import { FinalReceipt, fitsReceiptLimits, IReceiptTarget, IReplyVisit, ReceiptChannel, receiptKey } from "./receipts";
import { IDirectiveBasis, ITargetedHighlight, ITutorChangeRequest, ITutorDirective, ITutorTour } from "./chat-contract";
import {
  ChangeEnd, changeResult, declarationFor, DetailValue, IChangeEvent, parametersFor, settingValue
} from "./change-outcome";

export interface IPresentedReply {
  replyId: string;
  visit: IReplyVisit;
  needsReservation: boolean;
  directives: ITutorDirective[];
  // The interactive turn the reply answers, when it answers one.
  turnId?: string;
}

// How long a request the AI manager withdrew at its timeout waits for the interactive's own result. An
// interactive on lara-interactive-api 1.17.0 answers the cancel as it closes its confirmation.
export const kLateResultWaitMs = 5000;

export interface DirectiveChannel extends ReceiptChannel {
  currentPageVisitId(): string;
  // Writes the event the tutor gets in its next context, bound to the reply's page visit, at once.
  writeChangeEvent(event: IChangeEvent, visit: IReplyVisit, interactiveId: string): void;
}

export const directiveChannelOf = (transport: object): DirectiveChannel | undefined => {
  const t = transport as Partial<DirectiveChannel>;
  return typeof t.reserve === "function" && typeof t.report === "function" && typeof t.dismiss === "function"
    && typeof t.currentPageVisitId === "function" && typeof t.writeChangeEvent === "function"
    ? t as DirectiveChannel : undefined;
};

type Recheck = "ok" | "stale" | "unavailable";

const kResultReceipt: Record<GuidanceShowResult["status"], FinalReceipt> = {
  shown: "rendered", cannotShow: "unavailable", timeout: "unavailable", unsupported: "unavailable",
  sendFailed: "unavailable", gone: "stale", ended: "stale",
};

interface ITourStepState {
  target?: IReceiptTarget;    // reserved, with no final receipt yet
  passed?: boolean;           // its gate let the runner show it
  hostId?: string;
}

interface ITourRun {
  reply: IPresentedReply;
  tour: ITutorTour;
  steps: ITourStepState[];
  // The step whose gate passed and whose host step id is not known yet.
  awaitingHostId?: number;
}

// Only an applied result with a confirmation needs the value after it.
const confirmedApplied = (end: ChangeEnd) => {
  const report = end.kind === "late" ? end.report : end.kind === "result" ? end.outcome : undefined;
  return !!report && report.status === "applied" && !!report.confirmationId;
};

export class DirectivePresenter {
  private queue: Array<{ reply: IPresentedReply; directive: ITutorDirective }> = [];
  private draining = false;
  // Bumped when the page visit ends, so work started on the old visit stops at its next await.
  private generation = 0;
  private active?: { end: () => void };
  private tour?: ITourRun;
  // Reserved targets still waiting for the backend's answer.
  private awaiting = new Map<string, IReceiptTarget>();
  private disposed = false;

  constructor(private channel: DirectiveChannel) {}

  present(reply: IPresentedReply) {
    if (this.disposed) return;
    // A new tour on the current page visit replaces the running one; one from an earlier visit is never shown.
    if (this.tour && reply.visit.pageVisitId === this.channel.currentPageVisitId()
        && reply.directives.some(d => d.kind === "tour")) {
      this.active?.end();
    }
    reply.directives.forEach(directive => this.queue.push({ reply, directive }));
    if (this.draining || this.queue.length === 0) return;
    this.draining = true;
    void this.drain(this.generation);
  }

  // Takes down the highlight being shown and drops what is queued. A target still waiting for its grant is
  // reported `stale`, which the channel writes once the grant arrives.
  pageVisitEnded() {
    this.generation += 1;
    this.draining = false;
    this.queue = [];
    const active = this.active;
    this.active = undefined;
    active?.end();
    this.awaiting.forEach(target => this.channel.report(target, "stale"));
    this.awaiting.clear();
  }

  // For addStepStatusListener: follows the running tour's steps, then logs the status.
  onStepStatus = (interactiveId: string, status: IGuidanceStepStatusMessage) => {
    if (this.tour) this.tourStepStatus(this.tour, interactiveId, status);
    logStepStatus(interactiveId, status);
  };

  dispose() {
    this.pageVisitEnded();
    this.disposed = true;
  }

  private async drain(generation: number) {
    let next = this.queue.shift();
    while (generation === this.generation && next) {
      const { reply, directive } = next;
      if (directive.kind === "highlight") {
        await this.showHighlight(reply, directive.highlight, generation);
      } else if (directive.kind === "tour") {
        await this.showTour(reply, directive.tour);
      } else {
        await this.showChange(reply, directive.change, generation);
      }
      next = generation === this.generation ? this.queue.shift() : undefined;
    }
    if (generation === this.generation) this.draining = false;
  }

  private recheck(reply: IPresentedReply, interactiveId: string, targetId: string, basis: IDirectiveBasis): Recheck {
    if (reply.visit.pageVisitId !== this.channel.currentPageVisitId()) return "stale";
    // A later cursor is fine once the target is rechecked; only a reload (a new epoch) makes it stale.
    if (basisOf(interactiveId)?.stateEpoch !== basis.stateEpoch) return "stale";
    if (!supportsGuidance(interactiveId)) return "unavailable";
    if (!targetsOf(interactiveId).some(t => t.id === targetId)) return "unavailable";
    return "ok";
  }

  private async showHighlight(reply: IPresentedReply, h: ITargetedHighlight, generation: number) {
    // An entry for an interactive not on the page shows as its label only and is never reserved.
    if (!isHosted(h.interactiveId)) return;
    const target: IReceiptTarget = { replyId: reply.replyId, component: h.directiveId, stepId: "", visit: reply.visit };
    const receipts = reply.needsReservation;
    if (receipts) {
      if (!fitsReceiptLimits(target)) {
        console.warn(`directive id ${h.directiveId} is too long to report`);
        return;
      }
      const key = receiptKey(target);
      this.awaiting.set(key, target);
      const granted = await this.channel.reserve(target);
      if (generation !== this.generation) return;
      this.awaiting.delete(key);
      if (!granted) return;
    }
    const check = this.recheck(reply, h.interactiveId, h.targetId, h.basis);
    if (check !== "ok") {
      if (receipts) this.channel.report(target, check);
      return;
    }
    const shown = guidanceManager.showStep(h.interactiveId, { targetId: h.targetId, text: h.label, advance: "button" });
    trackStep(shown.stepId, { interactiveId: h.interactiveId, targetId: h.targetId, directiveId: h.directiveId });
    const active = { end: () => guidanceManager.endStep(h.interactiveId, shown.stepId) };
    this.active = active;
    const result = await shown.result;
    if (receipts) this.channel.report(target, kResultReceipt[result.status]);
    const end = await shown.finished;
    if (this.active === active) this.active = undefined;
    logHostEnd(shown.stepId, end);
  }

  // Once the request is sent, its receipt and event are written whatever the generation: a page change while it is
  // pending unmounts the interactive, which settles it, and the event belongs to the reply's own page visit.
  private async showChange(reply: IPresentedReply, change: ITutorChangeRequest, generation: number) {
    if (!isHosted(change.interactiveId)) return;
    const target: IReceiptTarget = {
      replyId: reply.replyId, component: change.directiveId, stepId: "", visit: reply.visit,
    };
    // The event needs the directive's id within the contract's 128 characters, receipts or not.
    if (!fitsReceiptLimits(target)) {
      console.warn(`directive id ${change.directiveId} is too long to report`);
      return;
    }
    const receipts = reply.needsReservation;
    if (receipts) {
      const key = receiptKey(target);
      this.awaiting.set(key, target);
      const granted = await this.channel.reserve(target);
      if (generation !== this.generation) return;
      this.awaiting.delete(key);
      if (!granted) return;
    }
    const report = (status: FinalReceipt) => { if (receipts) this.channel.report(target, status); };
    // An interactive need not push a context on every change, so `from` comes from a fresh one, asked before
    // the recheck so the recheck and the request stay in one synchronous block.
    const before = change.op === "set" ? await aiManager.requestContext(change.interactiveId) : undefined;
    if (generation !== this.generation || reply.visit.pageVisitId !== this.channel.currentPageVisitId()
        || basisOf(change.interactiveId)?.stateEpoch !== change.basis.stateEpoch) {
      report("stale");
      return;
    }
    const declaration = declarationFor(aiManager.getActions(change.interactiveId), change);
    const parameters = declaration && parametersFor(declaration, change.value);
    if (!parameters) {
      report("unavailable");
      return;
    }
    const from = settingValue(before?.status === "ok" ? before.context : contextOf(change.interactiveId),
      change.targetId);
    const { hostRequestId, result } = aiManager.requestAction(change.interactiveId, {
      name: change.targetId, parameters, label: change.label, ...(reply.turnId ? { turnId: reply.turnId } : {}),
    });
    // Listening before the timeout can fire, so a result sent as the request is withdrawn is never missed.
    const late = this.lateResult(change.interactiveId, hostRequestId);
    const outcome = await result;
    let end: ChangeEnd;
    if (outcome.status === "timeout") {
      end = await late.wait();
    } else {
      late.stop();
      end = outcome.status === "gone" ? { kind: "noResult" } : { kind: "result", outcome };
    }
    let to: DetailValue = null;
    if (change.op === "set" && confirmedApplied(end)) {
      const fresh = await aiManager.requestContext(change.interactiveId);
      // The latest context is only a stand-in while the instance that applied the change is still there.
      const sameInstance = basisOf(change.interactiveId)?.stateEpoch === change.basis.stateEpoch;
      const context = fresh.status === "ok" ? fresh.context : sameInstance ? contextOf(change.interactiveId) : undefined;
      to = settingValue(context, change.targetId);
    }
    const { receipt, event } = changeResult(change, end, from, to);
    report(receipt);
    if (event) this.channel.writeChangeEvent(event, reply.visit, change.interactiveId);
  }

  // The interactive's result for a request the AI manager withdrew: `wait` resolves with it, or with no result once
  // the interactive retires or kLateResultWaitMs passes.
  private lateResult(interactiveId: string, hostRequestId: string) {
    let settle: (end: ChangeEnd) => void = () => undefined;
    const ended = new Promise<ChangeEnd>(resolve => { settle = resolve; });
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      done = true;
      stopLate();
      stopRetire();
      if (timer) clearTimeout(timer);
    };
    const finish = (end: ChangeEnd) => { if (!done) { stop(); settle(end); } };
    const stopLate = addLateActionResultListener((id, requestId, report) => {
      if (id === interactiveId && requestId === hostRequestId) finish({ kind: "late", report });
    });
    const stopRetire = addRetireListener(id => { if (id === interactiveId) finish({ kind: "noResult" }); });
    return {
      wait: () => {
        if (!done) timer = setTimeout(() => finish({ kind: "noResult" }), kLateResultWaitMs);
        return ended;
      },
      stop,
    };
  }

  private async showTour(reply: IPresentedReply, tour: ITutorTour) {
    const run: ITourRun = { reply, tour, steps: tour.steps.map(() => ({})) };
    this.tour = run;
    const release = setTourStepGate((_step, { index }) => this.tourStepGate(run, index));
    const done = tourRunner.start({ tourId: tour.tourId, steps: tour.steps.map(({ receiptStepId, ...s }) => s) });
    const active = { end: () => tourRunner.cancel() };
    this.active = active;
    const end = await done;
    release();
    if (this.tour === run) this.tour = undefined;
    if (this.active === active) this.active = undefined;
    this.tourEnded(run, end);
  }

  private async tourStepGate(run: ITourRun, index: number): Promise<boolean> {
    const { reply, tour } = run;
    const step = tour.steps[index];
    const state = run.steps[index];
    if (reply.needsReservation) {
      const target: IReceiptTarget = {
        replyId: reply.replyId, component: tour.tourId, stepId: step.receiptStepId, visit: reply.visit,
      };
      if (!fitsReceiptLimits(target)) {
        console.warn(`tour ${tour.tourId} step ${step.receiptStepId} is too long to report`);
        return false;
      }
      state.target = target;
      if (!(await this.channel.reserve(target))) return false;
    }
    const check = this.recheck(reply, step.interactiveId, step.targetId, tour.basis);
    if (check !== "ok") {
      this.closeTourStep(state, check);
      return false;
    }
    state.passed = true;
    run.awaitingHostId = index;
    return true;
  }

  // The runner keeps each step's host id to itself. Directives run one at a time, so the first status from the
  // step's interactive after its gate passed is that step's.
  private tourStepStatus(run: ITourRun, interactiveId: string, { stepId, status }: IGuidanceStepStatusMessage) {
    let index = run.steps.findIndex(s => s.hostId === stepId);
    const awaiting = run.awaitingHostId;
    if (index < 0 && awaiting !== undefined && run.tour.steps[awaiting].interactiveId === interactiveId) {
      index = awaiting;
      run.awaitingHostId = undefined;
      run.steps[index].hostId = stepId;
      trackStep(stepId, this.tourStepDetails(run, index));
    }
    if (index < 0) return;
    // A completed or dismissed with no shown before it counts as shown.
    if (status === "shown" || status === "completed" || status === "dismissed") {
      this.closeTourStep(run.steps[index], "rendered");
    }
  }

  private tourEnded(run: ITourRun, end: GuidanceTourEnd) {
    const { reply, tour, steps } = run;
    if (end.status === "dismissed") {
      if (reply.needsReservation) {
        this.channel.dismiss({ replyId: reply.replyId, component: tour.tourId, stepId: "", visit: reply.visit });
      }
    } else if (end.status === "canceled") {
      steps.forEach(s => this.closeTourStep(s, "stale"));
      if (steps[end.index].passed) logTourStepEnd(this.tourStepDetails(run, end.index), { status: "ended" });
    } else if (end.status === "failed") {
      const details = this.tourStepDetails(run, end.index);
      if (end.step.status === "notPermitted") {
        // The gate already wrote whatever receipt the step needs.
        logGuidanceStep({ ...details, status: "notPermitted" });
      } else {
        // A step that fails a tour never completed, so its end is one of the show results.
        this.closeTourStep(steps[end.index], kResultReceipt[end.step.status as GuidanceShowResult["status"]]);
        logTourStepEnd(details, end.step);
      }
    }
    steps.forEach(s => s.hostId && untrackStep(s.hostId));
  }

  private closeTourStep(state: ITourStepState, status: FinalReceipt) {
    if (!state.target) return;
    this.channel.report(state.target, status);
    state.target = undefined;
  }

  private tourStepDetails({ tour }: ITourRun, index: number): IGuidanceStepDetails & { interactiveId: string } {
    const { interactiveId, targetId, receiptStepId } = tour.steps[index];
    return {
      interactiveId, targetId, tourId: tour.tourId, index, count: tour.steps.length,
      directiveId: tour.tourId, directiveStepId: receiptStepId,
    };
  }
}
