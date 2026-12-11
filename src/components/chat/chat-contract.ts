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

export function recoveryAction(state: DeliveryState): RecoveryAction | undefined {
  if (state === "retryable" || state === "unknown") return "retry";
  if (state === "failed") return "continue";
  if (state === "closed") return "new_session";
  return undefined;
}

export function recoveryButtonLabel(state: DeliveryState): string | undefined {
  switch (state) {
    case "retryable": return "Try again";
    case "unknown": return "Check for a reply";
    case "failed": return "Keep going";
    case "closed": return "Start a new chat";
    case "blocked": return undefined;
  }
}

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

export function readErrorCode(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(value) ? value : undefined;
}

export const kTutorUnavailable = "The tutor isn't available right now. Try again in a minute.";
