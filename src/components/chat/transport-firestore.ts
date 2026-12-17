// Live FirestoreTransport — the real transport behind the same interface as DebugTransport (no UI
// changes). Also carries the log `forwardLog` write path.
//
// Send:    `add()` a `user` message doc with the client-sent refs, the page and page visit,
//          display-only orientation hints and owner fields. The backend creates the parent doc.
//          A turn an interactive starts is an `interactive` doc with the same common fields plus
//          `replyTo`, `targetId` and `interactive`, set at a pre-made id that is the turn's id.
// Receive: onSnapshot on the messages subcollection (ordered by createdAt); render `user`,
//          `interactive`, non-null `assistant` and `delivery` notice docs. A reply with `needsReservation` shows
//          only once granted. Reload restores history via the same subscription.
// Status:  onSnapshot on the parent doc's `status`, `errorCode` and `delivery`.
// Receipts: `receipt` docs report what happened to each reply that needs a reservation.
//
// Both listeners are re-attachable. Firestore TERMINATES an onSnapshot listener after invoking its
// error callback, so a listener attached once in subscribe() is gone for the life of the mount after
// the first error. See scheduleReattach().
import { AiTurnDecision, AiTurnRequest } from "@concord-consortium/interactive-api-host";
import { getChatMessagesRef, getChatParentRef, chatServerTimestamp } from "../../firebase-db";
import { turnInteractive } from "../interactive-host/interactive-host";
import { buildTurnInteractive } from "../interactive-host/turn-interactive";
import { OrientationHints } from "../../utilities/chat-context";
import { ChatConversationState, ChatStatus, ChatTransport, ChatTurn } from "./transport";
import { ChatOwnerFields } from "./chat-eligibility";
import { ChatLogPayload, ChatLogSink, registerChatLogSink, unregisterChatLogSink } from "./chat-log-forwarder";
import { isVisitLive, whenVisitEnds } from "./visit-locks";
import {
  ChatDelivery, ChatPath, RecoveryAction, kClientReadFailedCode, kClientTimeoutCode, kRecoveryUnavailable,
  kSendWhileRecoveryOffered, noticeText, readChatDelivery, readErrorCode, readHighlights, recoveryAction
} from "./chat-contract";

export interface ChatLiveContext {
  pageId: number;
  pageVisitId: string;
  hints: OrientationHints;
  panelOpen?: boolean;
}

export interface FirestoreTransportOptions {
  path: ChatPath;
  ownerFields: ChatOwnerFields;
  activityUrl?: string;
  // An activity change builds a new transport, so the activity is fixed.
  activityId: number;
  // Read at write time, so one transport serves every page of the activity.
  getLive: () => ChatLiveContext;
}

interface MessageDoc {
  id: string;
  data: any;
  pending: boolean;
}

const kFinalReceipts = ["rendered", "stale", "unavailable", "unknown"] as const;
type FinalReceipt = typeof kFinalReceipts[number];
type ReceiptStatus = "reserved" | FinalReceipt;

interface ReplyReceipts {
  reserved?: boolean;
  mayPresent?: boolean;
  final?: FinalReceipt;
}

const receiptKey = (replyId: string, status: ReceiptStatus) => `${replyId}:${status}`;
// A reply's reservation and its final receipt are each written at one fixed id, so only the first tab
// to write one records it: the rules refuse any later write to that id as an update. A refusal is
// reported only when no doc arrives at that id soon after, since then something else refused it.
const reservedReceiptId = (replyId: string) => `${replyId}-reserved`;
const finalReceiptId = (replyId: string) => `${replyId}-final`;
const splitReceiptKey = (key: string) => {
  const at = key.lastIndexOf(":");
  return [key.slice(0, at), key.slice(at + 1)];
};

const numberField = (value: unknown) => (typeof value === "number" ? value : undefined);
const placeFields = (d: any) => {
  const activityId = numberField(d.activityId);
  const pageId = numberField(d.pageId);
  return { ...(activityId != null ? { activityId } : {}), ...(pageId != null ? { pageId } : {}) };
};

// Bounded re-subscribe. Without it a single transient `unavailable` permanently kills the
// conversation until the student navigates away.
export const kMaxResubscribeAttempts = 5;
export const kResubscribeBaseMs = 1000;
// How long an unanswered student doc may sit before the wait is called a failure. Long enough to clear
// a cold start plus a slow generation, short enough that the student isn't left watching dots.
export const kReplyTimeoutMs = 75000;
// After another tab's page visit ends, how long to wait for that tab's own receipt before deciding.
export const kVisitEndSettleMs = 2000;

export class FirestoreTransport implements ChatTransport, ChatLogSink {
  private unsubMessages?: () => void;
  private unsubParent?: () => void;
  private parentStatus: ChatStatus = "idle";
  private parentErrorCode?: string;
  private delivery?: ChatDelivery;
  private recoveryOffered = false;
  // The student's last `user` or `interactive` doc is not yet answered by a reply or resolved notice.
  private awaitingReply = false;
  private onState?: (state: ChatConversationState) => void;
  private onTurns?: (turns: ChatTurn[]) => void;
  // Per-listener read-failure flags (kept separate so a recovered listener clears only its own).
  private messagesReadError = false;
  private parentReadError = false;
  private messagesAttempts = 0;
  private parentAttempts = 0;
  private retryTimers = new Set<ReturnType<typeof setTimeout>>();
  private replyTimer?: ReturnType<typeof setTimeout>;
  private replyTimedOut = false;
  private parentStopped = false;
  // Id of the unanswered student doc the reply timeout is currently running against, so a NEW
  // unanswered message restarts the clock while an unchanged wait leaves it alone.
  private pendingUserId?: string;
  private disposed = false;

  private lastUserId?: string;
  private holdingReply = false;
  private docs: MessageDoc[] = [];
  // Replies this transport reserved, and every receipt it has written, so each is written once.
  private reservedHere = new Set<string>();
  private receiptsWritten = new Set<string>();
  // Replies whose `reserved` write was rejected: they can never be granted, so they show quietly.
  private reserveFailed = new Set<string>();
  // Replies whose reservation had no answer within the reply timeout: quiet, and `unavailable` once granted.
  private reserveTimedOut = new Set<string>();
  private reserveTimers = new Map<string, ReturnType<typeof setTimeout>>();
  // Page visits this transport has been on: their replies' receipts are written at once.
  private ownVisits = new Set<string>();
  // Other tabs' page visits waited on before deciding their replies' receipts.
  private watchedVisits = new Set<string>();
  // Other tabs' visits that just ended, whose own receipts may still be landing.
  private settlingVisits = new Set<string>();
  // Replies reserved on another visit that ended before the answer, so a grant makes them `stale`.
  private endedBeforeAnswer = new Set<string>();
  // Replies already shown here as past messages, which a later receipt never turns into new arrivals.
  private quietReplies = new Set<string>();
  private watchAbort = new AbortController();

  constructor(private readonly opts: FirestoreTransportOptions) {}

  private docsById() {
    return new Map(this.docs.map(doc => [doc.id, doc.data]));
  }

  private emitStatus() {
    // Typing follows the student's unanswered message or a held reply to it, not the parent's
    // `generating` (log turns set it too). Read failures are always errors; a timed-out wait is one
    // unless a delivery's recovery row explains it.
    const delivery = this.delivery;
    const inProgress = this.parentStatus === "generating" && !this.replyTimedOut;
    const recoveryOffered = !!delivery && !inProgress;
    const failed = (recoveryOffered && delivery.state !== "closed") || this.parentStatus === "error"
      || this.messagesReadError || this.parentReadError || (this.replyTimedOut && !delivery);
    const waiting = this.awaitingReply || this.holdingReply;
    const status: ChatStatus = failed ? "error" : recoveryOffered ? "idle" : waiting ? "generating" : "idle";
    const errorCode = this.messagesReadError || this.parentReadError ? kClientReadFailedCode
      : this.parentStatus === "error" ? this.parentErrorCode
      : this.replyTimedOut ? kClientTimeoutCode : undefined;
    this.recoveryOffered = recoveryOffered;
    const state: ChatConversationState = {
      status, recoveryOffered, ...(errorCode ? { errorCode } : {}), ...(delivery ? { delivery } : {}),
    };
    this.onState?.(state);
  }

  private messagesRef() {
    return getChatMessagesRef(this.opts.path);
  }
  // The messages subscription is a `list`, so the Firestore rules evaluate `studentWorkRead()` against
  // the QUERY, not a concrete doc. If the query isn't constrained by the owner field, `anonymousRead()`
  // can't be statically satisfied and evaluation falls through to `teacherOfContext()`, which derefs
  // `request.auth.token` — null on an anonymous (unauthenticated) run — and the whole read is denied
  // (surfacing as the generic "tutor unavailable"). Constraining by the owner field (exactly as
  // `getAnswerDocsQuery` does) lets the matching read branch short-circuit before touching null auth.
  // Every doc kind carries owner fields, so nothing is filtered out.
  private messagesQuery() {
    const q = this.messagesRef().orderBy("createdAt");
    const { run_key, platform_user_id, platform_id } = this.opts.ownerFields;
    if (run_key) {
      return q.where("run_key", "==", run_key);
    }
    if (platform_user_id && platform_id) {
      return q.where("platform_user_id", "==", platform_user_id).where("platform_id", "==", platform_id);
    }
    return q;
  }
  private parentRef() {
    return getChatParentRef(this.opts.path);
  }

  // The messages subscription is a `list`, so there is no "the doc doesn't exist yet" case here: a
  // `permission-denied` always means the rules rejected the QUERY. Mapping it to `idle` (as the
  // shared handler used to) presented a chat that looked healthy and would never render anything,
  // evidenced only by a console warning. Treat every messages read failure as an error and retry.
  private onMessagesError(err: { code?: string; message?: string }) {
    console.warn(`[chat] messages read error (${err.code}):`, err.message);
    this.messagesReadError = true;
    this.emitStatus();
    this.scheduleReattach("messages");
  }

  // A `permission-denied` parent read is treated as `idle` (no conversation yet); any other code
  // (network `unavailable`, etc.) is a real read failure worth showing. Either way the listener is
  // now dead, so re-attach: otherwise the authoritative `status:"error"` is unreachable for the rest
  // of this mount.
  private onParentError(err: { code?: string; message?: string }) {
    console.warn(`[chat] parent read error (${err.code}):`, err.message);
    if (err.code === "permission-denied") {
      this.parentStatus = "idle";
    } else {
      this.parentReadError = true;
    }
    this.emitStatus();
    this.scheduleReattach("parent");
  }

  // Exponential backoff, bounded so a genuinely broken conversation doesn't retry forever. A delivered
  // snapshot resets the counter, so only *consecutive* failures count toward the cap.
  private scheduleReattach(which: "messages" | "parent") {
    if (this.disposed) return;
    const attempts = which === "messages" ? ++this.messagesAttempts : ++this.parentAttempts;
    if (attempts > kMaxResubscribeAttempts) {
      console.warn(`[chat] ${which} listener gave up after ${kMaxResubscribeAttempts} attempts`);
      if (which === "parent") this.parentStopped = true;
      return;
    }
    const timer = setTimeout(() => {
      this.retryTimers.delete(timer);
      if (this.disposed) return;
      if (which === "messages") {
        this.attachMessages();
      } else {
        this.attachParent();
      }
    }, kResubscribeBaseMs * Math.pow(2, attempts - 1));
    this.retryTimers.add(timer);
  }

  private attachMessages() {
    if (this.disposed) return;
    this.unsubMessages?.();
    // Estimate pending serverTimestamps so a just-sent doc orders correctly before the server
    // resolves it (otherwise it can momentarily sort to the top as null).
    this.unsubMessages = this.messagesQuery().onSnapshot(
      snapshot => {
        this.messagesAttempts = 0;
        this.messagesReadError = false;
        const docs: MessageDoc[] = [];
        snapshot.forEach(doc => {
          docs.push({ id: doc.id, data: doc.data({ serverTimestamps: "estimate" }), pending: doc.metadata.hasPendingWrites });
        });
        this.docs = docs;
        this.update();
      },
      err => this.onMessagesError(err)
    );
  }

  // Maps the messages snapshot to turns and the wait, and decides each held reply's receipts.
  private update() {
    const docs = this.docs;
    const byId = this.docsById();
    const receipts = this.readReceipts(docs);
    const live = this.opts.getLive();
    this.ownVisits.add(live.pageVisitId);
    const turns: ChatTurn[] = [];
    const toWrite: Array<[MessageDoc, ReceiptStatus, string?]> = [];
    let lastUserIdx = -1;
    let lastAnsweredIdx = -1;
    const indexById = new Map(docs.map((doc, idx) => [doc.id, idx]));
    const answered = (sourceIdx: number) => { lastAnsweredIdx = Math.max(lastAnsweredIdx, sourceIdx); };
    let closedSourceIdx: number | undefined;
    let lastUserId: string | undefined;
    const userIdxs: number[] = [];
    let holding = false;
    docs.forEach((doc, idx) => {
      const d = doc.data;
      if (d.kind === "user" || d.kind === "interactive") {
        lastUserIdx = idx;
        lastUserId = doc.id;
        userIdxs.push(idx);
        turns.push({
          id: doc.id, sender: "user", text: d.text ?? "", pending: doc.pending, ...placeFields(d),
          ...(d.kind === "interactive" ? { fromInteractive: true } : {}),
        });
      } else if (d.kind === "assistant") {
        // Every reply ends the wait for its source and what came before it, including a silent one
        // (userText null), which renders nothing, creates no delivery obligation and is never reserved.
        const prevAnsweredIdx = lastAnsweredIdx;
        const sourceIdx = indexById.get(d.sourceMessageId) ?? idx;
        answered(sourceIdx);
        if (d.userText == null) return;
        const highlights = readHighlights(d.highlights);
        const turn: ChatTurn = {
          id: doc.id, sender: "assistant", text: d.userText, ...placeFields(d), ...(highlights ? { highlights } : {}),
        };
        if (sourceIdx < lastUserIdx && idx > lastUserIdx) turn.answersEarlier = true;
        const shown = this.presentation(doc, receipts.get(doc.id), byId, live, toWrite);
        if (shown === "held") {
          // Only a reply whose turn includes the student's own message keeps the typing indicator on.
          if (userIdxs.some(u => u > prevAnsweredIdx && u <= sourceIdx)) holding = true;
        } else {
          if (shown === "quiet") this.quietReplies.add(doc.id);
          turns.push(shown === "quiet" ? { ...turn, quiet: true } : turn);
        }
      } else if (d.kind === "delivery") {
        // A resolved notice ends the wait it answered; an unresolved one leaves it to the recovery row.
        if (d.notice === "closed") closedSourceIdx = indexById.get(d.sourceMessageId);
        // A `new_session` notice names no source: it answers the closed turn, not work queued behind it.
        const sourceIdx = d.notice === "new_session" ? closedSourceIdx : indexById.get(d.sourceMessageId) ?? idx;
        if (d.resolved === true && sourceIdx !== undefined) answered(sourceIdx);
        turns.push({ id: doc.id, sender: "system", text: noticeText(d.notice, d.resolution), ...placeFields(d) });
      }
    });
    // Awaiting a reply when the last student doc comes after the last source a reply answered, so a
    // reply to an earlier log turn that lands after the student types does not end the student's wait.
    this.awaitingReply = lastUserIdx > lastAnsweredIdx;
    this.holdingReply = holding;
    this.lastUserId = lastUserId;
    this.updateReplyTimeout(this.awaitingReply ? lastUserId : undefined);
    this.onTurns?.(turns);
    this.emitStatus();
    // A subscriber may dispose this transport while handling the turns.
    if (this.disposed) return;
    toWrite.forEach(([reply, status, ownerVisit]) => ownerVisit
      ? this.writeIfVisitEnded(reply, status, ownerVisit)
      : this.writeReceipt(reply, status, byId));
  }

  private readReceipts(docs: MessageDoc[]) {
    const receipts = new Map<string, ReplyReceipts>();
    const entry = (id: string) => {
      let found = receipts.get(id);
      if (!found) receipts.set(id, found = {});
      return found;
    };
    docs.forEach(({ data: d }) => {
      if (d.kind !== "receipt" || d.component !== "message" || typeof d.sourceMessageId !== "string") return;
      const found = entry(d.sourceMessageId);
      if (d.status === "reserved") {
        found.reserved = true;
        if (typeof d.mayPresent === "boolean") found.mayPresent = d.mayPresent;
      } else if ((kFinalReceipts as readonly string[]).includes(d.status)) {
        found.final = d.status;
      }
    });
    // Receipts this transport has written count at once, before the snapshot that carries them.
    this.receiptsWritten.forEach(key => {
      const [id, status] = splitReceiptKey(key);
      const found = entry(id);
      if (status === "reserved") found.reserved = true; else found.final ??= status as FinalReceipt;
    });
    return receipts;
  }

  // Whether a reply shows as a new arrival, as a quiet past message, or not yet, queuing any receipt
  // the decision needs. A receipt about another page visit carries that visit, so it can wait for the
  // tab still on it.
  private presentation(
    reply: MessageDoc, receipts: ReplyReceipts | undefined, byId: Map<string, any>, live: ChatLiveContext,
    toWrite: Array<[MessageDoc, ReceiptStatus, string?]>
  ): "shown" | "quiet" | "held" {
    const d = reply.data;
    if (d.historyOnly === true) return "quiet";
    if (d.needsReservation !== true) return "shown";
    if (receipts?.final === "rendered") return this.quietReplies.has(reply.id) ? "quiet" : "shown";
    if (receipts?.final) return "quiet";
    if (receipts?.mayPresent === false) return "quiet";
    if (this.reserveFailed.has(reply.id)) return "quiet";
    const visit = this.replyVisit(d, byId);
    // A final receipt waits for the reservation's answer: the backend relays each receipt on its own, so
    // one written sooner could reach ForeverLearning before the reservation it follows.
    const granted = receipts?.mayPresent === true;
    if (this.reservedHere.has(reply.id)) {
      if (visit?.pageVisitId !== live.pageVisitId) {
        if (granted) toWrite.push([reply, "stale"]);
        return "quiet";
      }
      const timedOut = this.reserveTimedOut.has(reply.id);
      if (!granted) return timedOut ? "quiet" : "held";
      if (!live.panelOpen || timedOut) {
        toWrite.push([reply, "unavailable"]);
        return "quiet";
      }
      toWrite.push([reply, "rendered"]);
      return "shown";
    }
    if (granted) {
      if (this.endedBeforeAnswer.has(reply.id)) toWrite.push([reply, "stale"]);
      else toWrite.push([reply, "unknown", visit?.pageVisitId]);
      return "quiet";
    }
    if (!visit) return "quiet";
    if (!receipts?.reserved) {
      if (visit.pageVisitId === live.pageVisitId) {
        if (live.panelOpen) toWrite.push([reply, "reserved"]);
        return "held";
      }
      // A reply that arrives after its visit ended is still reserved on that visit, and then is `stale`.
      toWrite.push([reply, "reserved", visit.pageVisitId]);
      return "quiet";
    }
    if (visit.pageVisitId !== live.pageVisitId) {
      toWrite.push([reply, "stale", visit.pageVisitId]);
      return "quiet";
    }
    return "held";
  }

  // The page visit a reply is bound to: that of the doc it answers.
  private replyVisit(reply: any, byId: Map<string, any>) {
    const source = typeof reply.sourceMessageId === "string" ? byId.get(reply.sourceMessageId) : undefined;
    const pageVisitId = source?.pageVisitId;
    if (typeof pageVisitId !== "string" || !pageVisitId) return undefined;
    return { pageVisitId, ...placeFields(source) };
  }

  // A receipt is bound to the page visit of the turn the reply answers, so a reply with none gets none.
  private writeReceipt(reply: MessageDoc, status: ReceiptStatus, byId: Map<string, any>) {
    const key = receiptKey(reply.id, status);
    const visit = this.replyVisit(reply.data, byId);
    if (this.receiptsWritten.has(key) || !visit) return;
    this.receiptsWritten.add(key);
    if (status === "reserved") {
      this.reservedHere.add(reply.id);
      this.reserveTimers.set(reply.id, setTimeout(() => this.reservationTimedOut(reply.id), kReplyTimeoutMs));
    } else {
      this.clearReserveTimer(reply.id);
    }
    const live = this.opts.getLive();
    const receipt = {
      kind: "receipt",
      createdAt: chatServerTimestamp(),
      sourceMessageId: reply.id,
      component: "message",
      stepId: "",
      status,
      pageVisitId: visit.pageVisitId,
      activityId: visit.activityId ?? this.opts.activityId,
      pageId: visit.pageId ?? live.pageId,
      ...this.opts.ownerFields,
    };
    const docId = status === "reserved" ? reservedReceiptId(reply.id) : finalReceiptId(reply.id);
    this.messagesRef().doc(docId).set(receipt).catch((e: { code?: string, message?: string }) => {
      const taken = e?.code === "permission-denied";
      if (taken) this.warnUnlessRecorded(docId, status, e.message);
      else console.warn(`[chat] ${status} receipt failed:`, e?.message);
      if (status !== "reserved") return;
      this.clearReserveTimer(reply.id);
      this.reservedHere.delete(reply.id);
      // A taken id off the live visit is another tab's reservation, which this tab then follows.
      if (!taken || visit.pageVisitId === this.opts.getLive().pageVisitId) this.reserveFailed.add(reply.id);
      if (!this.disposed && this.onTurns) this.update();
    });
  }

  private warnUnlessRecorded(docId: string, status: ReceiptStatus, message?: string) {
    const timer = setTimeout(() => {
      this.retryTimers.delete(timer);
      if (this.docs.some(doc => doc.id === docId)) return;
      console.warn(`[chat] ${status} receipt failed:`, message);
    }, kVisitEndSettleMs);
    this.retryTimers.add(timer);
  }

  // Decides a receipt for a reply bound to another page visit at once when the visit was this tab's,
  // and otherwise only once no tab holds it, so a second tab open on the conversation leaves the reply
  // to the tab the student asked from. `stale` for a reservation still unanswered is only noted here,
  // and written once the grant arrives.
  private async writeIfVisitEnded(reply: MessageDoc, status: ReceiptStatus, pageVisitId: string) {
    if (this.receiptsWritten.has(receiptKey(reply.id, status)) || this.settlingVisits.has(pageVisitId)) return;
    const signal = this.watchAbort.signal;
    if (!this.ownVisits.has(pageVisitId) && await isVisitLive(pageVisitId)) {
      this.watchVisit(pageVisitId);
      return;
    }
    if (signal.aborted || this.settlingVisits.has(pageVisitId)) return;
    const found = this.readReceipts(this.docs).get(reply.id);
    if (found?.final || (status === "reserved" && found?.reserved)) return;
    if (status === "stale") {
      // A grant that arrived meanwhile makes the reply `unknown`, written by the call that grant queued.
      if (found?.mayPresent === undefined) this.endedBeforeAnswer.add(reply.id);
      return;
    }
    this.writeReceipt(reply, status, this.docsById());
  }

  private watchVisit(pageVisitId: string) {
    if (this.watchedVisits.has(pageVisitId)) return;
    this.watchedVisits.add(pageVisitId);
    whenVisitEnds(pageVisitId, this.watchAbort.signal).then(() => {
      this.watchedVisits.delete(pageVisitId);
      this.settlingVisits.add(pageVisitId);
      const timer = setTimeout(() => {
        this.retryTimers.delete(timer);
        this.settlingVisits.delete(pageVisitId);
        if (!this.disposed && this.onTurns) this.update();
      }, kVisitEndSettleMs);
      this.retryTimers.add(timer);
    }, () => undefined);
  }

  private clearReserveTimer(id: string) {
    const timer = this.reserveTimers.get(id);
    if (timer) clearTimeout(timer);
    this.reserveTimers.delete(id);
  }

  private reservationTimedOut(id: string) {
    this.reserveTimers.delete(id);
    if (this.disposed) return;
    const reply = this.docs.find(doc => doc.id === id);
    const found = this.readReceipts(this.docs).get(id);
    if (!reply || found?.final || found?.mayPresent !== undefined) return;
    this.reserveTimedOut.add(id);
    if (this.onTurns) this.update();
  }

  presentationChanged(): void {
    if (this.disposed || !this.onTurns) return;
    this.update();
  }

  // An anonymous parent can't be read until the backend creates it on the first write, which may come
  // after the listener has spent its retries.
  private reviveParent() {
    if (!this.parentStopped || this.disposed) return;
    this.parentStopped = false;
    this.parentAttempts = 0;
    this.attachParent();
  }

  private attachParent() {
    if (this.disposed) return;
    this.unsubParent?.();
    this.unsubParent = this.parentRef().onSnapshot(
      doc => {
        this.parentAttempts = 0;
        this.parentReadError = false;
        const data = doc.exists ? (doc.data() as any) : undefined;
        const status = data?.status;
        this.parentStatus = status === "generating" ? "generating" : status === "error" ? "error" : "idle";
        this.parentErrorCode = readErrorCode(data?.errorCode);
        this.delivery = readChatDelivery(data?.delivery);
        this.emitStatus();
      },
      err => this.onParentError(err)
    );
  }

  // A turn can be lost server-side with no `status:"error"` ever written — the function never fired, a
  // cold start timed out, or it crashed before the status commit. The newest doc is then an unanswered
  // `user` doc, so `awaitingReply` stays true and the typing indicator spins with no error and no
  // recovery; the 5-minute stale-lock reclaim doesn't help, because nothing re-triggers the function.
  // Time the wait out and surface an error so the student can retry.
  private updateReplyTimeout(pendingUserId?: string) {
    // An unchanged wait keeps its running clock; only a new (or cleared) unanswered message resets it.
    if (pendingUserId === this.pendingUserId) return;
    this.pendingUserId = pendingUserId;
    if (this.replyTimer) {
      clearTimeout(this.replyTimer);
      this.replyTimer = undefined;
    }
    this.replyTimedOut = false;
    if (!pendingUserId) return;
    this.replyTimer = setTimeout(() => {
      this.replyTimer = undefined;
      if (this.disposed || !this.awaitingReply) return;
      this.replyTimedOut = true;
      this.emitStatus();
    }, kReplyTimeoutMs);
  }

  subscribe(onTurns: (turns: ChatTurn[]) => void, onState: (state: ChatConversationState) => void): () => void {
    this.onState = onState;
    this.onTurns = onTurns;
    this.disposed = false;
    this.watchAbort = new AbortController();
    // Emit the reset current state synchronously (per the ChatTransport contract) so a subscriber
    // that swapped from another conversation doesn't briefly show the previous one's status.
    this.parentStatus = "idle";
    this.parentErrorCode = undefined;
    this.delivery = undefined;
    this.awaitingReply = false;
    this.messagesReadError = false;
    this.parentReadError = false;
    this.replyTimedOut = false;
    this.pendingUserId = undefined;
    this.lastUserId = undefined;
    this.holdingReply = false;
    this.docs = [];
    this.messagesAttempts = 0;
    this.parentAttempts = 0;
    this.parentStopped = false;
    this.quietReplies.clear();
    onTurns([]);
    this.emitStatus();
    this.attachMessages();
    this.attachParent();
    return () => this.dispose();
  }

  // Driven by the sidebar: on while the panel is open, or always for an assistant that forwards logs
  // while closed. Each forwarded log is a Firestore write and a backend turn.
  setLogForwarding(enabled: boolean): void {
    if (enabled) {
      registerChatLogSink(this);
    } else {
      unregisterChatLogSink(this);
    }
  }

  currentPageId(): number {
    return this.opts.getLive().pageId;
  }

  currentPageVisitId(): string {
    return this.opts.getLive().pageVisitId;
  }

  // The fields every student turn doc carries besides its text, shared so the `user` and `interactive`
  // kinds cannot drift apart under the rules' field lists.
  private turnDocBase(kind: "user" | "interactive") {
    const { ownerFields, activityUrl, activityId } = this.opts;
    const { pageId, pageVisitId, hints } = this.opts.getLive();
    return {
      kind,
      createdAt: chatServerTimestamp(),
      activityUrl,
      activityId,
      pageId,
      pageVisitId,
      // display-only orientation hints, picked one by one because the rules' field whitelist rejects
      // the others (undefined fields are dropped via ignoreUndefinedProperties)
      sequenceTitle: hints.sequenceTitle ?? undefined,
      activityTitle: hints.activityTitle,
      activityIndex: hints.activityIndex,
      activityCount: hints.activityCount,
      ...ownerFields,
    };
  }

  async sendUserMessage(text: string): Promise<void> {
    if (this.recoveryOffered) throw new Error(kSendWhileRecoveryOffered);
    const base = this.turnDocBase("user");
    // The anonymous path's rules deny the `interactive` map.
    const interactiveId = this.opts.path.kind === "learner" ? turnInteractive() : undefined;
    const interactive = interactiveId ? await buildTurnInteractive(interactiveId) : undefined;
    if (this.recoveryOffered) throw new Error(kSendWhileRecoveryOffered);
    await this.messagesRef().add({ ...base, text, ...(interactive ? { interactive } : {}) });
    this.reviveParent();
  }

  // The anonymous path's rules deny the `interactive` kind. The doc's id is the turn's id, so a reply's
  // `sourceMessageId` names the turn.
  async startInteractiveTurn(interactiveId: string, request: AiTurnRequest): Promise<AiTurnDecision> {
    if (this.opts.path.kind !== "learner") return { error: "unavailable" };
    if (this.recoveryOffered) return { error: "refused" };
    const base = this.turnDocBase("interactive");
    const interactive = await buildTurnInteractive(interactiveId, request.context);
    if (this.recoveryOffered) return { error: "refused" };
    if (!interactive) return { error: "failed", message: "The interactive is gone" };
    const ref = this.messagesRef().doc();
    try {
      await ref.set({
        ...base, text: request.text?.trim() ?? "", replyTo: request.replyTo, targetId: request.targetId, interactive,
      });
    } catch (e) {
      return { error: "failed", message: (e as Error)?.message };
    }
    this.reviveParent();
    return { turnId: ref.id };
  }

  async recover(action: RecoveryAction): Promise<void> {
    const delivery = this.delivery;
    if (!delivery || action !== recoveryAction(delivery.state)) throw new Error(kRecoveryUnavailable);
    const { pageId, pageVisitId } = this.opts.getLive();
    await this.messagesRef().add({
      kind: "recovery",
      createdAt: chatServerTimestamp(),
      action,
      recoveryId: delivery.id,
      activityId: this.opts.activityId,
      pageId,
      pageVisitId,
      ...this.opts.ownerFields,
    });
    this.reviveParent();
    // Messages sent after the failed turn queue behind it in the backend, so the newest one's wait
    // starts afresh here, and a "Check for a reply" in progress shows the typing indicator rather than
    // the old error.
    this.pendingUserId = undefined;
    this.updateReplyTimeout(this.awaitingReply ? this.lastUserId : undefined);
    this.emitStatus();
  }

  // Forward an interactive log as a `kind:"log"` doc. The payload is already MC-enriched,
  // spam-filtered and debounced by the forwarder, and stamped with the page it came from.
  forwardLog(payload: ChatLogPayload): void {
    void (async () => {
      try {
        const live = this.opts.getLive();
        await this.messagesRef().add({
          kind: "log",
          createdAt: chatServerTimestamp(),
          activityUrl: this.opts.activityUrl,
          activityId: this.opts.activityId,
          pageId: payload.pageId ?? live.pageId,
          pageVisitId: payload.pageVisitId ?? live.pageVisitId,
          interactive_id: payload.interactive_id,
          interactive_url: payload.interactive_url,
          action: payload.action,
          value: payload.value,
          data: payload.data,
          ...this.opts.ownerFields,
        });
        this.reviveParent();
      } catch (e) {
        // Log forwarding is best-effort; never surface it on the student-facing error line.
        console.warn("[chat] log forward failed:", (e as Error)?.message);
      }
    })();
  }

  // A reservation still waiting for its answer is left to the next tab or load that sees the answer.
  dispose(): void {
    this.disposed = true;
    this.unsubMessages?.();
    this.unsubParent?.();
    this.unsubMessages = undefined;
    this.unsubParent = undefined;
    this.retryTimers.forEach(t => clearTimeout(t));
    this.retryTimers.clear();
    this.reserveTimers.forEach(t => clearTimeout(t));
    this.reserveTimers.clear();
    this.watchAbort.abort();
    this.watchedVisits.clear();
    this.settlingVisits.clear();
    if (this.replyTimer) {
      clearTimeout(this.replyTimer);
      this.replyTimer = undefined;
    }
    this.pendingUserId = undefined;
    this.onState = undefined;
    this.onTurns = undefined;
    unregisterChatLogSink(this);
  }
}
