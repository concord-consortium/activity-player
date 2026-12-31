// An assistant with no backend, for ?chatDebug=fake: canned replies, directives, delivery states, interactive
// turns and actions, driven by the message text. Receipts go to an in-memory channel that grants every
// reservation and shows each one as a debug row.
import {
  AiActionOutcome, AiActionReport, AiTurnDecision, AiTurnRequest
} from "@concord-consortium/interactive-api-host";
import { IAiReplyStatusMessage } from "@concord-consortium/lara-interactive-api";
import { ChatConversationState, ChatTransport, ChatTurn, kIdleState } from "./transport";
import {
  ChatDelivery, ChatHighlight, DeliveryState, isChangeValue, ITutorDirective, kMaxChangeString, kMaxChangeTargetId, kMessageComponent, textLength,
  kRecoveryUnavailable, kSendWhileRecoveryOffered, noticeText, recoveryAction, RecoveryAction
} from "./chat-contract";
import { DirectiveChannel, IPresentedReply } from "./directive-presenter";
import { IChangeEvent, kindFor } from "./change-outcome";
import { FinalReceipt, IReceiptTarget, IReplyVisit, kReplyTimeoutMs, receiptKey, ReceiptStatus } from "./receipts";
import {
  addLateActionResultListener, addReplyStatusListener, aiManager, basisOf, hostedIds, onHostChange, targetsOf,
  turnInteractive
} from "../interactive-host/interactive-host";

const kFakeCodes: Record<DeliveryState, string> = {
  retryable: "HTTP_429", unknown: "DELIVERY_UNCONFIRMED", failed: "FAKE_TURN_FAILED",
  blocked: "FAKE_IDEMPOTENCY_CONFLICT", closed: "FAKE_SESSION_ENDED",
};

// ForeverLearning's own codes for the outcomes whose line follows the code rather than the state.
const kCodeCommands: Record<string, { state: DeliveryState; code: string }> = {
  "/policy": { state: "failed", code: "DEVELOPER_POLICY_BLOCKED" },
  "/paused": { state: "retryable", code: "DEVELOPER_MISUSE_COOLDOWN" },
};

export const kFakeHelpReply = "Try changing one setting at a time, and watch what happens.";

export interface FakeAssistantOptions {
  getLive: () => { pageId: number; pageVisitId: string };
  activityId?: number | null;
}

interface FakeReply {
  text: string;
  highlights?: ChatHighlight[];
  directives: ITutorDirective[];
}

interface AwaitingStatus {
  interactiveId: string;
  epoch: string | undefined;
  target: IReceiptTarget;
  reply: IPresentedReply;
  timer: ReturnType<typeof setTimeout>;
}

// Each fake conversation numbers its turns apart from the others, as Firestore's ids never repeat, so a turn id
// seen in one page's conversation is never reused by the next.
let fakeConversations = 0;

export class FakeAssistantTransport implements ChatTransport, DirectiveChannel {
  private readonly idPrefix = `fake-${++fakeConversations}`;
  private turns: ChatTurn[] = [];
  private state: ChatConversationState = kIdleState;
  private seq = 0;
  private directiveSeq = 0;
  private stepSeq = 0;
  private onTurns?: (turns: ChatTurn[]) => void;
  private onState?: (state: ChatConversationState) => void;
  private presentedListeners = new Set<(reply: IPresentedReply) => void>();
  private finals = new Set<string>();
  // Replies sent to an interactive, by turn id, until it reports whether the student saw them.
  private awaiting = new Map<string, AwaitingStatus>();
  // Action names by host request id, for requests the AI manager withdrew, so a late `applied` can be named.
  private withdrawnActions = new Map<string, string>();
  private disposed = false;

  constructor(private opts: FakeAssistantOptions) {}

  subscribe(onTurns: (t: ChatTurn[]) => void, onState: (s: ChatConversationState) => void) {
    this.onTurns = onTurns; this.onState = onState;
    this.disposed = false;
    const unsubs = [
      addReplyStatusListener(this.onReplyStatus), onHostChange(this.checkAwaiting),
      addLateActionResultListener(this.onLateActionResult),
    ];
    this.emit();
    return () => {
      this.disposed = true;
      unsubs.forEach(unsub => unsub());
      this.withdrawnActions.clear();
      Array.from(this.awaiting.keys()).forEach(turnId => this.endAwaiting(turnId, "unknown"));
      this.onTurns = undefined; this.onState = undefined;
    };
  }

  setLogForwarding() { /* no logs */ }

  // Resolves once the message is recorded; the reply follows in a later task, as a real backend's would.
  async sendUserMessage(text: string) {
    if (this.state.recoveryOffered) throw new Error(kSendWhileRecoveryOffered);
    const visit = this.visit();
    const userId = this.push({ sender: "user", text });
    this.setState({ status: "generating", recoveryOffered: false });
    setTimeout(() => this.reply(text, userId, visit), 0);
  }

  // Answers with the turn's id at once and replies in a later task, after the AI manager acknowledges the turn.
  async startInteractiveTurn(interactiveId: string, request: AiTurnRequest): Promise<AiTurnDecision> {
    if (this.state.recoveryOffered) return { error: "refused" };
    const text = request.text?.trim() ?? "";
    const visit = this.visit();
    const epoch = basisOf(interactiveId)?.stateEpoch;
    const turnId = this.push({ sender: "user", text, fromInteractive: true });
    this.setState({ status: "generating", recoveryOffered: false });
    setTimeout(() => {
      if (request.replyTo === "interactive") void this.replyToInteractive(turnId, interactiveId, epoch, text, visit);
      else this.replyInChat(text, visit);
    }, 0);
    return { turnId };
  }

  // Resolves once the action is accepted; its outcome follows in a later task.
  async recover(action: RecoveryAction) {
    const delivery = this.state.delivery;
    if (!delivery || recoveryAction(delivery.state) !== action) {
      throw new Error(kRecoveryUnavailable);
    }
    setTimeout(() => this.recovered(action, delivery.state), 0);
  }

  onReplyPresented(listener: (reply: IPresentedReply) => void): () => void {
    this.presentedListeners.add(listener);
    return () => { this.presentedListeners.delete(listener); };
  }

  currentPageVisitId(): string {
    return this.opts.getLive().pageVisitId;
  }

  reserve(target: IReceiptTarget): Promise<boolean> {
    this.receiptRow(target, "reserved");
    return new Promise(resolve => setTimeout(() => resolve(true), 0));
  }

  report(target: IReceiptTarget, status: FinalReceipt): void {
    const key = receiptKey(target);
    if (this.finals.has(key)) return;
    this.finals.add(key);
    this.receiptRow(target, status);
  }

  dismiss(target: IReceiptTarget): void {
    this.report(target, "dismissed");
  }

  writeChangeEvent(event: IChangeEvent): void {
    const { name, outcome, details, directive_id, authorization_ref, command_id } = event;
    this.debugRow(`Event: ${name} ${outcome} ${JSON.stringify(details)} (directive ${directive_id}, `
      + `confirmation ${authorization_ref}, command ${command_id})`);
  }

  private reply(text: string, userId: string, visit: IReplyVisit) {
    const command = text.trim().toLowerCase();
    const state = (["retryable", "unknown", "failed", "blocked", "closed"] as DeliveryState[])
      .find(s => command === `/${s}`);
    const failure = Object.prototype.hasOwnProperty.call(kCodeCommands, command)
      ? kCodeCommands[command] : state && { state, code: kFakeCodes[state] };
    if (failure) {
      this.push({ sender: "system", text: noticeText(failure.state, undefined) });
      const delivery: ChatDelivery = {
        id: `fake-delivery-${this.seq++}`, messageId: userId, state: failure.state, code: failure.code,
      };
      this.setState({ status: failure.state === "closed" ? "idle" : "error", delivery, recoveryOffered: true });
    } else if (command === "/error") {
      this.setState({ status: "error", errorCode: "FAKE_ERROR", recoveryOffered: false });
    } else if (command === "/action" || command.startsWith("/action ")) {
      this.setState(kIdleState);
      void this.requestAction(text.trim().slice("/action".length).trim());
    } else if (/^\/(set|do)(\s|$)/.test(command)) {
      const change = this.changeReply(text);
      if (typeof change === "string") {
        this.setState(kIdleState);
        this.debugRow(change);
      } else {
        this.replyInChat(text, visit, change);
      }
    } else {
      this.replyInChat(text, visit);
    }
  }

  private replyInChat(text: string, visit: IReplyVisit, composed?: FakeReply) {
    if (text.trim().toLowerCase() === "/noreply") return this.setState(kIdleState);
    const { text: replyText, highlights, directives } = composed ?? this.compose(text);
    const replyId = this.push({ sender: "assistant", text: replyText, ...(highlights ? { highlights } : {}) });
    this.setState(kIdleState);
    if (directives.length) this.presented({ replyId, visit, needsReservation: true, directives });
  }

  private async replyToInteractive(
    turnId: string, interactiveId: string, epoch: string | undefined, text: string, visit: IReplyVisit
  ) {
    this.setState(kIdleState);
    if (this.disposed) return void aiManager.sendReply(turnId, { error: "failed" });
    if (text.toLowerCase() === "/noreply") return void aiManager.sendReply(turnId, { noReply: true });
    const { text: replyText, directives } = this.compose(text);
    const replyId = this.push({ sender: "assistant", text: replyText, quiet: true });
    const target: IReceiptTarget = { replyId, component: kMessageComponent, stepId: "", visit };
    await this.reserve(target);
    if (this.disposed) {
      this.report(target, "unknown");
      return void aiManager.sendReply(turnId, { error: "failed" });
    }
    if (visit.pageVisitId !== this.currentPageVisitId() || basisOf(interactiveId)?.stateEpoch !== epoch) {
      this.report(target, "stale");
      return void aiManager.sendReply(turnId, { error: "failed" });
    }
    if (!aiManager.sendReply(turnId, { text: replyText })) return this.report(target, "unavailable");
    this.awaiting.set(turnId, {
      interactiveId, epoch, target, reply: { replyId, visit, needsReservation: true, directives, turnId },
      timer: setTimeout(() => this.endAwaiting(turnId, "unknown"), kReplyTimeoutMs),
    });
  }

  private onReplyStatus = (interactiveId: string, { turnId, shown }: IAiReplyStatusMessage) => {
    if (this.awaiting.get(turnId)?.interactiveId === interactiveId) {
      this.endAwaiting(turnId, shown ? "rendered" : "unavailable");
    }
  };

  // A reply sent to an interactive is `unknown` once the page visit ends or the interactive reloads or
  // unmounts before it reports.
  private checkAwaiting = () => {
    const pageVisitId = this.currentPageVisitId();
    this.awaiting.forEach(({ interactiveId, epoch, reply }, turnId) => {
      if (basisOf(interactiveId)?.stateEpoch !== epoch || reply.visit.pageVisitId !== pageVisitId) {
        this.endAwaiting(turnId, "unknown");
      }
    });
  };

  private endAwaiting(turnId: string, status: FinalReceipt) {
    const awaiting = this.awaiting.get(turnId);
    if (!awaiting) return;
    this.awaiting.delete(turnId);
    clearTimeout(awaiting.timer);
    this.report(awaiting.target, status);
    if (status === "rendered" && awaiting.reply.directives.length) this.presented(awaiting.reply);
  }

  private compose(text: string): FakeReply {
    const command = text.trim().toLowerCase();
    if (!command) return { text: kFakeHelpReply, directives: [] };
    if (command === "/highlight") return this.highlightReply();
    if (command === "/tour") return this.tourReply();
    return { text: `You said: "${text}". What do you notice?`, directives: [] };
  }

  // The interactive turnInteractive() picks, when it declares targets, with its current basis.
  private targeted(max: number) {
    const interactiveId = turnInteractive();
    const basis = interactiveId && basisOf(interactiveId);
    const targets = interactiveId ? targetsOf(interactiveId).slice(0, max) : [];
    return interactiveId && basis && targets.length ? { interactiveId, basis, targets } : undefined;
  }

  private highlightReply(): FakeReply {
    const found = this.targeted(2);
    if (!found) {
      return {
        text: "Look at the wind controls and the terrain map.",
        highlights: [{ label: "Wind speed" }, { label: "Terrain map" }],
        directives: [],
      };
    }
    const { interactiveId, basis, targets } = found;
    return {
      text: `Look at ${targets.map(t => t.label).join(" and ")}.`,
      highlights: targets.map(t => ({ label: t.label })),
      directives: targets.map((t, order) => ({
        kind: "highlight",
        highlight: {
          label: t.label, interactiveId, targetId: t.id, directiveId: this.nextDirectiveId(), basis, order,
        },
      })),
    };
  }

  private tourReply(): FakeReply {
    const found = this.targeted(3);
    if (!found) return { text: "There is nothing on this page to take a tour of.", directives: [] };
    const { interactiveId, basis, targets } = found;
    const tourId = this.nextDirectiveId();
    const steps = targets.map((t, i) => ({
      interactiveId, targetId: t.id, text: `Step ${i + 1}: ${t.label}`, advance: "button" as const,
      receiptStepId: `fake-s-${this.stepSeq++}`,
    }));
    return { text: "Let's take a quick tour.", directives: [{ kind: "tour", tour: { tourId, basis, order: 0, steps } }] };
  }

  private nextDirectiveId() { return `fake-d-${this.directiveSeq++}`; }

  // A reply whose change request goes to the interactive declaring the target, or the debug row to show instead.
  private changeReply(text: string): FakeReply | string {
    const [, verb, targetId, json] = /^\/(set|do)\s*(\S*)\s*([\s\S]*)$/i.exec(text.trim()) ?? [];
    const op = verb.toLowerCase() === "set" ? "set" : "do";
    if (!targetId || (op === "set" && !json)) {
      return `Change: usage is ${op === "set" ? "/set <target> <json value>" : "/do <target> [json value]"}`;
    }
    if (textLength(targetId) > kMaxChangeTargetId) {
      return `Change ${targetId}: the target id must be 1 to ${kMaxChangeTargetId} characters`;
    }
    let value: unknown;
    try {
      value = json ? JSON.parse(json) : null;
    } catch (e) {
      return `Change ${targetId}: the value is not JSON (${(e as Error).message})`;
    }
    if (!isChangeValue(op, value)) {
      return `Change ${targetId}: the value must be a number, a string of 1 to ${kMaxChangeString} characters`
        + (op === "set" ? " or a boolean" : " or null");
    }
    // A declaration of the op's kind wins; one of another kind still gets the request, for the recheck to refuse.
    const declaring = (sameKind: boolean) => hostedIds().find(id => aiManager.getActions(id)
      .some(a => a.name === targetId && (!sameKind || a.kind === kindFor(op))));
    const interactiveId = declaring(true) ?? declaring(false);
    const basis = interactiveId && basisOf(interactiveId);
    if (!interactiveId || !basis) return `Change ${targetId}: refused (undeclared)`;
    const label = op === "set"
      ? `Set **${targetId}** to ${JSON.stringify(value)}?`
      : `Do **${targetId}**${value === null ? "" : ` with ${JSON.stringify(value)}`}?`;
    return {
      text: label,
      directives: [{ kind: "change", change: {
        directiveId: this.nextDirectiveId(), op, interactiveId, targetId, value, label, basis, order: 0,
      } }],
    };
  }

  // `/action <name> <json parameters>`, sent to the interactive on the page that declares the action.
  private async requestAction(args: string) {
    const [, name, json] = /^(\S+)\s*([\s\S]*)$/.exec(args) ?? [];
    if (!name) return this.debugRow("Action: usage is /action <name> <json parameters>");
    let parameters: unknown;
    try {
      parameters = JSON.parse(json || "{}");
    } catch (e) {
      return this.debugRow(`Action ${name}: the parameters are not JSON (${(e as Error).message})`);
    }
    if (!parameters || typeof parameters !== "object" || Array.isArray(parameters)) {
      return this.debugRow(`Action ${name}: the parameters must be a JSON object`);
    }
    // The AI manager answers `gone` or `unsupported` before `undeclared` for an interactive without AI support.
    const interactiveId = hostedIds().find(id => aiManager.getActions(id).some(a => a.name === name));
    if (!interactiveId) return this.debugRow(`Action ${name}: refused (undeclared)`);
    const { hostRequestId, result } = aiManager.requestAction(interactiveId, {
      name, parameters: parameters as Record<string, unknown>,
    });
    const outcome = await result;
    if (outcome.status === "timeout" || outcome.status === "canceled") this.withdrawnActions.set(hostRequestId, name);
    this.debugRow(`Action ${name}: ${describeOutcome(outcome)}`);
  }

  private onLateActionResult = (_interactiveId: string, hostRequestId: string, report: AiActionReport) => {
    const name = this.withdrawnActions.get(hostRequestId);
    if (name === undefined) return;
    this.withdrawnActions.delete(hostRequestId);
    this.debugRow(`Action ${name}: ${describeOutcome(report)}, after it was withdrawn`);
  };

  private recovered(action: RecoveryAction, state: DeliveryState) {
    if (action === "retry") {
      this.push({ sender: "system", text: noticeText(state, "recovered") });
      this.push({ sender: "assistant", text: "Here is the reply to your saved message." });
    } else if (action === "continue") {
      this.push({ sender: "system", text: noticeText(state, "continued") });
    } else {
      this.push({ sender: "system", text: noticeText("new_session", undefined) });
    }
    this.setState(kIdleState);
  }

  private visit(): IReplyVisit {
    const { pageId, pageVisitId } = this.opts.getLive();
    return { pageVisitId, activityId: this.opts.activityId ?? 0, pageId };
  }

  private presented(reply: IPresentedReply) {
    this.presentedListeners.forEach(l => l(reply));
  }

  private receiptRow(target: IReceiptTarget, status: ReceiptStatus) {
    this.debugRow(`Receipt: ${target.component} ${target.stepId || "none"} ${status}`);
  }

  // Neither announced nor copied.
  private debugRow(text: string) {
    this.push({ sender: "assistant", variant: "debug", text });
  }

  private push(turn: Omit<ChatTurn, "id">): string {
    const id = `${this.idPrefix}-${this.seq++}`;
    this.turns.push({ id, ...turn });
    this.emit();
    return id;
  }

  private setState(state: ChatConversationState) { this.state = state; this.emit(); }

  private emit() { this.onTurns?.([...this.turns]); this.onState?.(this.state); }
}

function describeOutcome(outcome: AiActionOutcome): string {
  const changes = "changes" in outcome && outcome.changes?.length
    ? `: ${outcome.changes.map(c => `${c.field} from ${JSON.stringify(c.from)} to ${JSON.stringify(c.to)}`).join(", ")}`
    : "";
  const reason = "reason" in outcome && outcome.reason ? ` (${outcome.reason})` : "";
  return `${outcome.status}${reason}${changes}`;
}
