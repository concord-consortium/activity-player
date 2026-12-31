// Client side of the chat Firestore contract shared with report-service (docs/chat-firestore-contract.md):
// the delivery states and recovery actions, the student-facing wording for them, and the readers that
// validate backend-written fields with constrained values.
import { v4 as uuidv4 } from "uuid";

export type DeliveryState = "retryable" | "unknown" | "blocked" | "failed" | "closed";
export type RecoveryAction = "retry" | "continue" | "new_session";
export type DeliveryNotice = DeliveryState | "new_session";

export interface ChatDelivery {
  id: string;
  messageId: string;
  state: DeliveryState;
  code: string;
  requestId?: string;
}

export interface ChatHighlight {
  label: string;
  // ForeverLearning's directive op, kept so code acting on a highlight knows which was sent.
  op?: "highlight" | "focus";
}

// What the panel shows of a learner's conversation.
export type ChatView = "sequence" | "activity" | "page";
// The view when the assistant entry names none, or names one AP does not know.
export const kChatDefaultView: ChatView = "page";

export const readChatView = (value: unknown): ChatView =>
  value === "page" || value === "activity" || value === "sequence" ? value : kChatDefaultView;

// A page visit id, minted each time the student enters a page; ForeverLearning binds turns and receipts to it.
export const newPageVisitId = (): string => uuidv4();

export type ChatPath =
  // One learner conversation per offering; the activity and page are fields on each doc.
  | { kind: "learner"; source: string; uid: string; offeringId: string }
  | { kind: "anonymous"; source: string; key: string; activityId: number; pageId: number };

export const kClientTimeoutCode = "CLIENT_TIMEOUT";

// The rules refuse a `user` doc whose `text` is longer, so the composer stops the student here.
export const kMaxMessageLength = 4000;

export const kSendWhileRecoveryOffered = "Resolve the saved message before sending another one.";
export const kRecoveryUnavailable = "This recovery action is no longer available.";
export const kClientReadFailedCode = "CLIENT_READ_FAILED";

const kDeliveryStates: readonly DeliveryState[] = ["retryable", "unknown", "blocked", "failed", "closed"];
const kMaxHighlightLabel = 256;

const kContinue = { action: "continue", label: "Keep going" } as const;
const kRecovery: Record<DeliveryState, { action: RecoveryAction, label: string }> = {
  retryable: { action: "retry", label: "Try again" },
  unknown: { action: "retry", label: "Check for a reply" },
  failed: kContinue,
  blocked: kContinue,
  closed: { action: "new_session", label: "Start a new chat" },
};

export const recoveryAction = (state: DeliveryState): RecoveryAction => kRecovery[state].action;

export const recoveryButtonLabel = (state: DeliveryState): string => kRecovery[state].label;

const kDeliveryMessage: Record<DeliveryState, string> = {
  retryable: "The tutor is busy right now. Your message is saved.",
  unknown: "We're not sure the tutor got your message. Check before you send another one.",
  failed: "The tutor couldn't answer that message. You can keep going.",
  closed: "This chat has ended.",
  blocked: "Something went wrong with the tutor. Tell your teacher. Your messages are saved.",
};

// ForeverLearning codes whose line says more than their state's; recovery still follows the state.
const kPausedMessage = "The tutor is paused for now. Tell your teacher.";
const kCodeMessage: Record<string, string> = {
  DEVELOPER_POLICY_BLOCKED: "I can't help with that message. Try asking another way.",
  DEVELOPER_MISUSE_COOLDOWN: kPausedMessage,
  DEVELOPER_MISUSE_REVIEW_REQUIRED: kPausedMessage,
};

// A refusal for what the student wrote is a judgment of the message, not a fault, so it shows no code.
const kHiddenCodes = ["DEVELOPER_POLICY_BLOCKED"];

export function deliveryMessage(state: DeliveryState, code?: string): string {
  return (code && Object.prototype.hasOwnProperty.call(kCodeMessage, code) && kCodeMessage[code])
    || kDeliveryMessage[state];
}

export const showsDeliveryCode = (code: string): boolean => !kHiddenCodes.includes(code);

const kGenericNotice = "There was a problem delivering a message.";

// A notice is a record of what happened, so it says it in the past and gives no instructions; the
// recovery row says what to do.
const kNoticeText: Record<DeliveryNotice, string> = {
  failed: "The tutor could not complete this message.",
  retryable: "The tutor was temporarily unavailable.",
  unknown: "A reply could not be confirmed.",
  blocked: "This message needed support.",
  closed: "The conversation was closed.",
  new_session: "A new conversation has started. Earlier messages remain in this history.",
};

export function noticeText(notice: unknown, resolution: unknown): string {
  const base = Object.prototype.hasOwnProperty.call(kNoticeText, notice as string)
    ? kNoticeText[notice as DeliveryNotice] : kGenericNotice;
  if (resolution == null) return base;
  if (resolution === "recovered") return `${base} The reply was recovered.`;
  if (resolution === "continued") return `${base} You chose to continue.`;
  return kGenericNotice;
}

export function readChatDelivery(value: any): ChatDelivery | undefined {
  if (!value || typeof value.id !== "string" || typeof value.messageId !== "string"
      || typeof value.code !== "string" || !kDeliveryStates.includes(value.state)) {
    return undefined;
  }
  const { id, messageId, state, code, requestId } = value;
  return { id, messageId, state, code, ...(typeof requestId === "string" ? { requestId } : {}) };
}

export function readHighlights(value: unknown): ChatHighlight[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const highlights = value
    .filter(h => h && typeof h.label === "string" && h.label.trim().length > 0)
    .map(h => ({
      label: (h.label as string).trim().slice(0, kMaxHighlightLabel),
      ...(h.op === "highlight" || h.op === "focus" ? { op: h.op as "highlight" | "focus" } : {}),
    }));
  return highlights.length ? highlights : undefined;
}

export interface IDirectiveBasis { stateEpoch: string; stateCursor: string; }
export interface ITargetedHighlight {
  label: string;
  op?: "highlight" | "focus";
  interactiveId: string;
  targetId: string;
  directiveId: string;
  basis: IDirectiveBasis;
  order: number;
}
export interface ITutorTourStep {
  interactiveId: string; targetId: string; text: string; advance: "button"; receiptStepId: string;
}
export interface ITutorTour { tourId: string; basis: IDirectiveBasis; order: number; steps: ITutorTourStep[]; }
// The value a tutor's change request asks for: a setting's new value, or an action's argument (null for none).
export type ChangeValue = number | string | boolean | null;
export interface ITutorChangeRequest {
  directiveId: string;
  op: "set" | "do";
  interactiveId: string;
  targetId: string;
  value: ChangeValue;
  label: string;
  basis: IDirectiveBasis;
  order: number;
}
export type ITutorDirective =
  | { kind: "highlight"; highlight: ITargetedHighlight }
  | { kind: "tour"; tour: ITutorTour }
  | { kind: "change"; change: ITutorChangeRequest };

const kMaxStepText = 512;
export const kMaxIdLength = 128;
// The receipt `component` of a reply's own message, so never a directive's id.
export const kMessageComponent = "message";

const isId = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= kMaxIdLength;
const isText = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.trim().length > 0 && value.length <= max;
const isOrder = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0;

const readBasis = (value: any): IDirectiveBasis | undefined =>
  value && isId(value.stateEpoch) && typeof value.stateCursor === "string" && value.stateCursor.length > 0
    ? { stateEpoch: value.stateEpoch, stateCursor: value.stateCursor } : undefined;

function readTargetedHighlight(h: any): ITargetedHighlight | undefined {
  const basis = h && readBasis(h.basis);
  if (!basis || !isText(h.label, kMaxHighlightLabel) || !isId(h.interactiveId) || !isId(h.targetId)
      || !isId(h.directiveId) || h.directiveId === kMessageComponent || !isOrder(h.order)) {
    return undefined;
  }
  const { label, op, interactiveId, targetId, directiveId, order } = h;
  return {
    label: label.trim(), ...(op === "highlight" || op === "focus" ? { op } : {}),
    interactiveId, targetId, directiveId, basis, order,
  };
}

// The contract's limits: a setting's or action's id is 1 to 64 characters, and a string value, in a change
// request or in its event's details, 1 to 64.
export const kMaxChangeTargetId = 64;
export const kMaxChangeString = 64;
// A string's length in code points, as ForeverLearning's schema and report-service count the change limits.
export const textLength = (text: string) => Array.from(text).length;
export const isChangeValue = (op: "set" | "do", v: unknown): v is ChangeValue =>
  (typeof v === "number" && Number.isFinite(v))
  || (typeof v === "string" && v.length > 0 && textLength(v) <= kMaxChangeString)
  || (op === "set" ? typeof v === "boolean" : v === null);

function readChangeRequest(c: any): ITutorChangeRequest | undefined {
  const basis = c && readBasis(c.basis);
  if (!basis || (c.op !== "set" && c.op !== "do") || !isId(c.directiveId) || c.directiveId === kMessageComponent
      || !isId(c.interactiveId) || typeof c.targetId !== "string" || c.targetId.length === 0
      || textLength(c.targetId) > kMaxChangeTargetId || typeof c.label !== "string" || !c.label.trim()
      || textLength(c.label) > kMaxHighlightLabel || !isOrder(c.order)
      || !("value" in c) || !isChangeValue(c.op, c.value)) {
    return undefined;
  }
  const { directiveId, op, interactiveId, targetId, value, label, order } = c;
  return { directiveId, op, interactiveId, targetId, value, label, basis, order };
}

function readTourStep(s: any): ITutorTourStep | undefined {
  // A step id over the receipt limit still parses; the presenter skips that step like a refused one.
  if (!s || !isId(s.interactiveId) || !isId(s.targetId) || !isText(s.text, kMaxStepText)
      || s.advance !== "button" || typeof s.receiptStepId !== "string" || s.receiptStepId === "") {
    return undefined;
  }
  const { interactiveId, targetId, text, receiptStepId } = s;
  return { interactiveId, targetId, text, advance: "button", receiptStepId };
}

function readTour(t: any): ITutorTour | undefined {
  const basis = t && readBasis(t.basis);
  if (!basis || !isId(t.tourId) || t.tourId === kMessageComponent || !isOrder(t.order) || !Array.isArray(t.steps)
      || t.steps.length === 0) {
    return undefined;
  }
  const steps = t.steps.map(readTourStep);
  if (steps.some((s: ITutorTourStep | undefined) => !s)) return undefined;
  return { tourId: t.tourId, basis, order: t.order, steps };
}

// A reply's targeted highlights, tours and change requests in ForeverLearning's directive order: each carries its
// index in that list as `order`, so the arrays are merged by it. An entry with anything malformed, `order` included, is
// skipped; a highlight without an interactive and target still shows as a label (readHighlights).
export function readDirectives(doc: any): ITutorDirective[] {
  const highlights: ITutorDirective[] = (Array.isArray(doc?.highlights) ? doc.highlights : [])
    .map(readTargetedHighlight)
    .filter((h: ITargetedHighlight | undefined): h is ITargetedHighlight => !!h)
    .map((highlight: ITargetedHighlight) => ({ kind: "highlight", highlight }));
  const tours: ITutorDirective[] = (Array.isArray(doc?.tours) ? doc.tours : [])
    .map(readTour)
    .filter((t: ITutorTour | undefined): t is ITutorTour => !!t)
    .map((tour: ITutorTour) => ({ kind: "tour", tour }));
  const changes: ITutorDirective[] = (Array.isArray(doc?.changeRequests) ? doc.changeRequests : [])
    .map(readChangeRequest)
    .filter((c: ITutorChangeRequest | undefined): c is ITutorChangeRequest => !!c)
    .map((change: ITutorChangeRequest) => ({ kind: "change", change }));
  const orderOf = (d: ITutorDirective) =>
    d.kind === "highlight" ? d.highlight.order : d.kind === "tour" ? d.tour.order : d.change.order;
  return [...highlights, ...tours, ...changes].sort((a, b) => orderOf(a) - orderOf(b));
}

export function readErrorCode(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(value) ? value : undefined;
}

export const kHelpNoMessageLine = "Nothing new to add yet. Try the next step, or type a question.";

export const kTutorUnavailable = "The tutor isn't available right now. Try again in a minute.";
