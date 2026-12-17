// Shows a reply's highlights inside interactives, one at a time and in order, once the reply itself was shown.
// Each is rechecked against the page visit, the interactive's state basis and its declared targets, then shown;
// for a reply that needs reservations it is reserved first and its result reported.
import { GuidanceShowResult } from "@concord-consortium/interactive-api-host";
import { basisOf, guidanceManager, isHosted, targetsOf } from "../interactive-host/interactive-host";
import { logHostEnd, trackStep } from "../interactive-host/guidance-log";
import { FinalReceipt, fitsReceiptLimits, IReceiptTarget, IReplyVisit, ReceiptChannel, receiptKey } from "./receipts";
import { IDirectiveBasis, ITargetedHighlight, ITutorDirective } from "./chat-contract";

export interface IPresentedReply {
  replyId: string;
  visit: IReplyVisit;
  needsReservation: boolean;
  directives: ITutorDirective[];
}

export interface DirectiveChannel extends ReceiptChannel {
  currentPageVisitId(): string;
}

export const directiveChannelOf = (transport: object): DirectiveChannel | undefined => {
  const t = transport as Partial<DirectiveChannel>;
  return typeof t.reserve === "function" && typeof t.report === "function"
    && typeof t.currentPageVisitId === "function" ? t as DirectiveChannel : undefined;
};

type Recheck = "ok" | "stale" | "unavailable";

const kResultReceipt: Record<GuidanceShowResult["status"], FinalReceipt> = {
  shown: "rendered", cannotShow: "unavailable", timeout: "unavailable", unsupported: "unavailable",
  gone: "stale", ended: "stale",
};

export class DirectivePresenter {
  private queue: Array<{ reply: IPresentedReply; directive: ITutorDirective }> = [];
  private draining = false;
  // Bumped when the page visit ends, so work started on the old visit stops at its next await.
  private generation = 0;
  private active?: { end: () => void };
  // Reserved targets still waiting for the backend's answer.
  private awaiting = new Map<string, IReceiptTarget>();
  private disposed = false;

  constructor(private channel: DirectiveChannel) {}

  present(reply: IPresentedReply) {
    if (this.disposed) return;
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
      } else {
        console.warn(`tour ${directive.tour.tourId} skipped: tours are not shown yet`);
      }
      next = generation === this.generation ? this.queue.shift() : undefined;
    }
    if (generation === this.generation) this.draining = false;
  }

  private recheck(reply: IPresentedReply, interactiveId: string, targetId: string, basis: IDirectiveBasis): Recheck {
    if (reply.visit.pageVisitId !== this.channel.currentPageVisitId()) return "stale";
    // A later cursor is fine once the target is rechecked; only a reload (a new epoch) makes it stale.
    if (basisOf(interactiveId)?.stateEpoch !== basis.stateEpoch) return "stale";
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
}
