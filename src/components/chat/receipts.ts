import { kMaxIdLength, kMessageComponent } from "./chat-contract";

// Delivery receipts for one reply's message, directives and tour steps.
export type ReceiptStatus = "reserved" | "rendered" | "stale" | "unavailable" | "unknown" | "dismissed";
export type FinalReceipt = Exclude<ReceiptStatus, "reserved">;
export const kFinalReceipts: readonly FinalReceipt[] = ["rendered", "stale", "unavailable", "unknown", "dismissed"];

// How long an unanswered student doc may sit before the wait is called a failure, and how long a reply waits
// for its reservation's answer or its interactive's report. Long enough to clear a cold start plus a slow
// generation, short enough that the student isn't left watching dots.
export const kReplyTimeoutMs = 75000;

export interface IReplyVisit { pageVisitId: string; activityId: number; pageId: number; }

export interface IReceiptTarget {
  replyId: string;          // the assistant doc's id (the receipt's sourceMessageId)
  component: string;        // "message", or a directive id
  stepId: string;           // "" for a message, a highlight or a whole tour, a tour step's id otherwise
  visit: IReplyVisit;
}

export interface ReceiptChannel {
  // Writes `reserved` at the target's fixed id and resolves with mayPresent once the backend answers; false if
  // the write fails, the answer is false, no answer comes within kReplyTimeoutMs (a late grant is then reported
  // `unavailable`), or the channel is disposed. A `permission-denied` means another tab wrote it; the answer on
  // that doc is used.
  reserve(target: IReceiptTarget): Promise<boolean>;
  // Writes the target's one final receipt at its fixed id once the reservation's mayPresent is true; never
  // after false, and a second final receipt for the same target is ignored.
  report(target: IReceiptTarget, status: FinalReceipt): void;
  // Writes `dismissed` at a whole tour's fixed final id. The tour has no reservation of its own: the student
  // dismissed it from a step that was granted and shown.
  dismiss(target: IReceiptTarget): void;
}

type ReceiptId = Pick<IReceiptTarget, "replyId" | "component" | "stepId">;

export const receiptKey = (t: ReceiptId) => `${t.replyId}\u0000${t.component}\u0000${t.stepId}`;

// Fixed doc ids, so when two tabs write the same receipt only the first lands. A message keeps the
// `{replyId}-reserved` and `-final` ids; the rest join their URI-encoded parts with `:`, which encoding
// always escapes inside a part, so no two targets share an id.
export const receiptDocId = (t: ReceiptId, phase: "reserved" | "final") =>
  t.component === kMessageComponent && t.stepId === "" ? `${t.replyId}-${phase}`
    : [t.replyId, t.component, t.stepId, phase].map(encodeURIComponent).join(":");

// The rules' receipt limits; a target over them cannot be reserved.
export const fitsReceiptLimits = (t: ReceiptId) => t.component.length <= kMaxIdLength && t.stepId.length <= kMaxIdLength;
