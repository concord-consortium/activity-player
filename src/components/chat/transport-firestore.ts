// Live FirestoreTransport — the real transport behind the same interface as DebugTransport (no UI
// changes). Also carries the `forwardLog` and `writeAnswer` write paths.
//
// Send:    `set()` a `user` message doc, at an id made first, with the client-sent refs, the page and page visit,
//          display-only orientation hints and owner fields. The backend creates the parent doc.
//          A turn an interactive starts is an `interactive` doc with the same common fields plus
//          `replyTo`, `targetId` and `interactive`, set at a pre-made id that is the turn's id.
//          With the save before a turn on, a learner turn is written once the page's answer saves have
//          committed, or after a bounded wait.
// Receive: onSnapshot on the messages subcollection (ordered by createdAt); render `user`,
//          `interactive`, non-null `assistant` and `delivery` notice docs. A reply with `needsReservation` shows
//          only once granted. A silent reply to a Help (a textless `interactive` turn) adds AP's own
//          system line. Reload restores history via the same subscription.
// Status:  onSnapshot on the parent doc's `status`, `errorCode` and `delivery`.
// Receipts: `receipt` docs report what happened to each reply that needs a reservation, and to its
//          directives and tour steps (ReceiptChannel). A reply to an interactive turn goes back to the
//          interactive through the AI manager.
// Logs:    a log from an interactive that has reported a run carries the event observation and the page
//          visit's capture completeness, read when the doc is written, on learner paths.
// Directives: each reply shown as a new arrival goes to the onReplyPresented listeners, which show its
//          highlights and tours, and send its change requests, in the interactives.
//
// Both listeners are re-attachable. Firestore TERMINATES an onSnapshot listener after invoking its
// error callback, so a listener attached once in subscribe() is gone for the life of the mount after
// the first error. See scheduleReattach().
import { AiReplyContent, AiTurnDecision, AiTurnRequest } from "@concord-consortium/interactive-api-host";
import { IAiReplyStatusMessage } from "@concord-consortium/lara-interactive-api";
import { getChatMessagesRef, getChatParentRef, chatServerTimestamp } from "../../firebase-db";
import {
  addReloadListener, addReplyStatusListener, addRetireListener, aiManager, basisOf, kTurnPrepareMs, onHostChange, turnInteractive
} from "../interactive-host/interactive-host";
import { buildTurnInteractive, interactiveMap } from "../interactive-host/turn-interactive";
import { saveAndSettle } from "../interactive-host/answer-saves";
import { observe } from "../interactive-host/observation";
import { OrientationHints } from "../../utilities/chat-context";
import { ChatConversationState, ChatStatus, ChatTransport, ChatTurn } from "./transport";
import { IPresentedReply } from "./directive-presenter";
import { IChangeEvent } from "./change-outcome";
import { ChatOwnerFields } from "./chat-eligibility";
import {
  ChatLogPayload, ChatLogSink, flushPendingLogsFor, flushPendingLogsTo, registerChatLogSink, unregisterChatLogSink
} from "./chat-log-forwarder";
import {
  ChatAnswerDoc, ChatAnswerSink, registerChatAnswerSink, unregisterChatAnswerSink,
} from "./chat-answer-forwarder";
import { isVisitLive, whenVisitEnds } from "./visit-locks";
import {
  FinalReceipt, IReceiptTarget, IReplyVisit, kFinalReceipts, kReplyTimeoutMs, ReceiptChannel, receiptDocId, receiptKey,
  ReceiptStatus
} from "./receipts";
import {
  ChatDelivery, ChatPath, RecoveryAction, kClientReadFailedCode, kClientTimeoutCode, kHelpNoMessageLine,
  kMessageComponent, kRecoveryUnavailable, kSendWhileRecoveryOffered, noticeText, readChatDelivery, readDirectives, readErrorCode,
  readHighlights, recoveryAction
} from "./chat-contract";

export interface ChatLiveContext {
  pageId: number;
  pageVisitId: string;
  hints: OrientationHints;
  panelOpen?: boolean;
  // The composer has focus and holds unsent text.
  typing?: boolean;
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

// What is known of one receipt target: its reservation, the backend's answer, and its final receipt.
interface TargetReceipts {
  reserved?: boolean;
  mayPresent?: boolean;
  final?: FinalReceipt;
  // From the `reserved` doc, so a later load can report a target it never saw reserved.
  target?: IReceiptTarget;
}

// An interactive turn this transport wrote, or is writing, whose reply goes back to the interactive.
interface InteractiveTurn {
  interactiveId: string;
  epoch: string;
  visit: IReplyVisit;
  // Resolves once the AI manager accepts replies for the turn.
  ready: Promise<void>;
  // The parent has been seen off "error" since the turn's write was issued, so a parent error is this turn's.
  parentCleared: boolean;
  settled?: boolean;
  // The reply sent back for the turn; any other reply to it arrives too late to send.
  routedReplyId?: string;
  timer?: ReturnType<typeof setTimeout>;
  // A text reply sent to the interactive, waiting for its aiReplyStatus.
  awaitingStatus?: { target: IReceiptTarget; timer: ReturnType<typeof setTimeout>; reply: IPresentedReply };
}

interface PendingReserve {
  promise: Promise<boolean>;
  resolve: (granted: boolean) => void;
  target: IReceiptTarget;
  timer: ReturnType<typeof setTimeout>;
}

// A student turn this transport wrote that is not yet settled.
interface LearnerRequest {
  deadline: number;
  // The parent has been seen off "error" since the turn was written, so a parent error settles it.
  parentCleared: boolean;
}

// Per page visit: whether forwarding had a break, and how many of its log docs failed to write.
class VisitCompleteness {
  private visits = new Map<string, { unknownPeriods: boolean; dropped: number }>();
  private entry(visitId: string) {
    let found = this.visits.get(visitId);
    if (!found) this.visits.set(visitId, found = { unknownPeriods: false, dropped: 0 });
    return found;
  }
  noteGap(visitId: string) { this.entry(visitId).unknownPeriods = true; }
  noteDropped(visitId: string) { this.entry(visitId).dropped += 1; }
  of(visitId: string) {
    const { unknownPeriods, dropped } = this.entry(visitId);
    return { collectionActive: true, unknownPeriods, dropped };
  }
}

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
// After another tab's page visit ends, how long to wait for that tab's own receipt before deciding.
export const kVisitEndSettleMs = 2000;

export class FirestoreTransport implements ChatTransport, ChatLogSink, ChatAnswerSink, ReceiptChannel {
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
  private replyWaiting = false;
  private docs: MessageDoc[] = [];
  // Receipt targets (by receiptKey) this transport reserved, and every receipt it has written, so each is
  // written once.
  private reservedHere = new Set<string>();
  private written = new Map<string, { reserved?: boolean; final?: FinalReceipt }>();
  // Targets whose `reserved` write was rejected: they can never be granted.
  private reserveFailed = new Set<string>();
  // Reservations with no answer within the reply timeout: quiet, and `unavailable` once granted.
  private reserveTimedOut = new Set<string>();
  private reserveTimers = new Map<string, ReturnType<typeof setTimeout>>();
  // Page visits this transport has been on: their replies' receipts are written at once.
  private ownVisits = new Set<string>();
  // Other tabs' page visits waited on before deciding their replies' receipts.
  private watchedVisits = new Set<string>();
  // Other tabs' visits that just ended, whose own receipts may still be landing.
  private settlingVisits = new Set<string>();
  // Reservations on another visit that ended before the answer, so a grant makes them `stale`.
  private endedBeforeAnswer = new Set<string>();
  // Replies already shown here as past messages, which a later receipt never turns into new arrivals.
  private quietReplies = new Set<string>();
  // ReceiptChannel callers waiting on a reservation's answer, and final receipts waiting for the grant.
  private pendingReserves = new Map<string, PendingReserve>();
  private heldReports = new Map<string, { target: IReceiptTarget; status: FinalReceipt }>();
  // After dispose, the messages listener stays only until the held reports are written or the reply timeout ends.
  private lingerTimer?: ReturnType<typeof setTimeout>;
  private lingering = false;
  // Interactive turns with `replyTo: "interactive"`, by turn id (the turn doc's id).
  private interactiveTurns = new Map<string, InteractiveTurn>();
  private unsubHost?: () => void;
  private watchAbort = new AbortController();
  private presentedListeners = new Set<(reply: IPresentedReply) => void>();
  // Replies seen in a snapshot, and whether the history (everything up to the first snapshot from the server)
  // has been read, so only a reply that arrives in a later snapshot is a new arrival.
  private seenReplies = new Set<string>();
  private historyReplies = new Set<string>();
  private historyRead = false;
  private messagesRead = false;
  private learnerRequests = new Map<string, LearnerRequest>();
  private saveBeforeTurn = false;
  private completeness = new VisitCompleteness();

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
      ...(this.replyWaiting ? { replyWaiting: true } : {}),
    };
    this.onState?.(state);
    this.failUnansweredTurn();
    this.settleLearnerRequests();
  }

  // A delivery failure settles every turn written before it, since none is answered until the student recovers;
  // an offered delivery settles the turn it names. An error with no delivery is retried with the next doc, so
  // its turns stay outstanding until a reply or the reply timeout.
  private settleLearnerRequests() {
    const offeredId = this.recoveryOffered ? this.delivery?.messageId : undefined;
    const fenced = this.parentStatus === "error" && !!this.delivery;
    this.learnerRequests.forEach((request, id) => {
      if (id === offeredId || (fenced && request.parentCleared)) {
        this.learnerRequests.delete(id);
      } else if (this.parentStatus !== "error") {
        request.parentCleared = true;
      }
    });
  }

  // Some student turn this transport wrote is still waiting on its reply.
  learnerRequestActive(): boolean {
    const now = Date.now();
    this.learnerRequests.forEach((request, id) => {
      if (request.deadline <= now) this.learnerRequests.delete(id);
    });
    return this.learnerRequests.size > 0;
  }

  private addLearnerRequest(id: string) {
    this.learnerRequests.set(id, {
      deadline: Date.now() + kReplyTimeoutMs, parentCleared: this.parentStatus !== "error",
    });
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
    if (this.disposed) return this.stopLingering();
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
    // Each listener's first snapshot is read even when it holds no change, since it is what clears a read error.
    this.messagesRead = false;
    // Estimate pending serverTimestamps so a just-sent doc orders correctly before the server
    // resolves it (otherwise it can momentarily sort to the top as null).
    // Metadata changes are heard so the server's confirmation arrives even when it matches the cache; every other
    // snapshot that changes only metadata is skipped.
    this.unsubMessages = this.messagesQuery().onSnapshot({ includeMetadataChanges: true },
      snapshot => {
        const fromCache = snapshot.metadata.fromCache;
        const metadataOnly = snapshot.docChanges().length === 0;
        if (metadataOnly && this.messagesRead && (this.historyRead || fromCache)) return;
        this.messagesRead = true;
        const docs: MessageDoc[] = [];
        snapshot.forEach(doc => {
          docs.push({ id: doc.id, data: doc.data({ serverTimestamps: "estimate" }), pending: doc.metadata.hasPendingWrites });
        });
        this.docs = docs;
        if (this.disposed) return this.flushLingering();
        this.messagesAttempts = 0;
        this.messagesReadError = false;
        this.update();
        // A snapshot from the cache may hold only part of the history, so the history is read once the server's is.
        if (!fromCache) this.historyRead = true;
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
    // A receipt to write, and whether it is about a visit another tab may still hold.
    const toWrite: Array<[IReceiptTarget, ReceiptStatus, boolean]> = [];
    const toRoute: Array<[MessageDoc, string, InteractiveTurn]> = [];
    const toPresent: IPresentedReply[] = [];
    // Message targets this snapshot's replies decide; the scan below reports the rest.
    const decided = new Set<string>();
    let lastUserIdx = -1;
    let lastAnsweredIdx = -1;
    const indexById = new Map(docs.map((doc, idx) => [doc.id, idx]));
    const answered = (sourceIdx: number) => { lastAnsweredIdx = Math.max(lastAnsweredIdx, sourceIdx); };
    let closedSourceIdx: number | undefined;
    let lastUserId: string | undefined;
    const userIdxs: number[] = [];
    let holding = false;
    let waiting = false;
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
        const key = receiptKey({ replyId: doc.id, component: kMessageComponent, stepId: "" });
        decided.add(key);
        const highlights = readHighlights(d.highlights);
        const turn: ChatTurn | undefined = d.userText == null ? undefined : {
          id: doc.id, sender: "assistant", text: d.userText, ...placeFields(d), ...(highlights ? { highlights } : {}),
        };
        const source = byId.get(d.sourceMessageId);
        // A Help answered with nothing gets AP's own line, so the student knows the tutor heard it.
        const helpLine: ChatTurn | undefined = !turn && d.errorCode == null && source?.kind === "interactive"
          && !(source.text ?? "").trim()
          ? { id: `${doc.id}-help-line`, sender: "system", text: kHelpNoMessageLine, ...placeFields(d) }
          : undefined;
        if (source?.kind === "interactive" && source.replyTo === "interactive") {
          // An interactive's reply is never a new arrival in the panel.
          if (turn) {
            this.quietReplies.add(doc.id);
            turns.push({ ...turn, quiet: true });
          }
          if (helpLine) turns.push({ ...helpLine, quiet: true });
          const recorded = this.interactiveTurns.get(d.sourceMessageId);
          if (!recorded || recorded.settled) {
            if (recorded?.routedReplyId !== doc.id) {
              this.lateInteractiveReply(doc, receipts.get(key), byId, toWrite, !!recorded);
            }
          } else {
            this.settleTurn(recorded);
            recorded.routedReplyId = doc.id;
            toRoute.push([doc, d.sourceMessageId, recorded]);
          }
          return;
        }
        const arrived = this.historyRead && !this.seenReplies.has(doc.id);
        this.seenReplies.add(doc.id);
        if (!this.historyRead) this.historyReplies.add(doc.id);
        if (helpLine) {
          if (sourceIdx < lastUserIdx && idx > lastUserIdx) helpLine.answersEarlier = true;
          turns.push(this.historyReplies.has(doc.id) ? helpLine
            : d.historyOnly === true ? { ...helpLine, quiet: true } : { ...helpLine, arrival: true });
        }
        if (!turn) return;
        if (this.historyReplies.has(doc.id)) turn.fromHistory = true;
        if (sourceIdx < lastUserIdx && idx > lastUserIdx) turn.answersEarlier = true;
        const found = receipts.get(key);
        const shown = this.presentation(doc, found, byId, live, toWrite);
        // A reserved reply is presented when its `rendered` is written, any other when it first arrives.
        const presented = d.needsReservation === true ? !found?.final : arrived;
        const visit = this.messageTarget(doc, byId)?.visit;
        if (shown === "shown" && presented && visit) {
          toPresent.push({
            replyId: doc.id, visit, needsReservation: d.needsReservation === true, directives: readDirectives(d),
          });
        }
        if (shown === "held") {
          // Only a reply whose turn includes the student's own message keeps the typing indicator on.
          if (userIdxs.some(u => u > prevAnsweredIdx && u <= sourceIdx)) holding = true;
          if (!found?.reserved) waiting = true;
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
    // A granted reservation with no final receipt that nothing here is still deciding was left by a tab or
    // load that ended first.
    receipts.forEach((found, key) => {
      if (decided.has(key) || !found.target || found.final || found.mayPresent !== true) return;
      if (this.reservedHere.has(key) || this.pendingReserves.has(key) || this.heldReports.has(key)) return;
      toWrite.push([found.target, "unknown", true]);
    });
    // Awaiting a reply when the last student doc comes after the last source a reply answered, so a
    // reply to an earlier log turn that lands after the student types does not end the student's wait.
    this.awaitingReply = lastUserIdx > lastAnsweredIdx;
    userIdxs.forEach(idx => { if (idx <= lastAnsweredIdx) this.learnerRequests.delete(docs[idx].id); });
    this.holdingReply = holding;
    this.replyWaiting = waiting;
    this.lastUserId = lastUserId;
    this.updateReplyTimeout(this.awaitingReply ? lastUserId : undefined);
    this.onTurns?.(turns);
    this.emitStatus();
    // A subscriber may dispose this transport while handling the turns.
    if (this.disposed) return;
    toWrite.forEach(([target, status, otherVisit]) => otherVisit
      ? this.writeIfVisitEnded(target, status)
      : this.writeReceipt(target, status));
    this.flushHeldReports(receipts);
    this.pendingReserves.forEach((pending, key) => {
      const mayPresent = this.reserveFailed.has(key) ? false : receipts.get(key)?.mayPresent;
      if (mayPresent === undefined) return;
      this.pendingReserves.delete(key);
      clearTimeout(pending.timer);
      pending.resolve(mayPresent);
    });
    toRoute.forEach(([reply, turnId, turn]) => { void this.routeInteractiveReply(reply, turnId, turn); });
    this.checkAwaitingStatus();
    toPresent.forEach(reply => this.presentedListeners.forEach(l => l(reply)));
  }

  // Writes each held final receipt once its reservation is granted, and drops it once refused.
  private flushHeldReports(receipts: Map<string, TargetReceipts>) {
    this.heldReports.forEach(({ target, status }, key) => {
      if (this.reserveFailed.has(key)) {
        this.heldReports.delete(key);
        return;
      }
      const found = receipts.get(key);
      if (found?.mayPresent === undefined && !found?.final) return;
      this.heldReports.delete(key);
      if (found.mayPresent === true && !found.final) this.writeReceipt(target, status);
    });
  }

  // Called for each reply shown as a new arrival here, after its `rendered` receipt when it needs one, and for
  // a reply to an interactive turn once the interactive reports it shown.
  onReplyPresented(listener: (reply: IPresentedReply) => void): () => void {
    this.presentedListeners.add(listener);
    return () => { this.presentedListeners.delete(listener); };
  }

  private readReceipts(docs: MessageDoc[]) {
    const receipts = new Map<string, TargetReceipts>();
    const entry = (key: string) => {
      let found = receipts.get(key);
      if (!found) receipts.set(key, found = {});
      return found;
    };
    docs.forEach(({ data: d }) => {
      if (d.kind !== "receipt" || typeof d.sourceMessageId !== "string" || typeof d.component !== "string") return;
      const id = { replyId: d.sourceMessageId, component: d.component, stepId: typeof d.stepId === "string" ? d.stepId : "" };
      const found = entry(receiptKey(id));
      if (d.status === "reserved") {
        found.reserved = true;
        if (typeof d.mayPresent === "boolean") found.mayPresent = d.mayPresent;
        const { activityId, pageId } = placeFields(d);
        if (typeof d.pageVisitId === "string" && d.pageVisitId && activityId != null && pageId != null) {
          found.target = { ...id, visit: { pageVisitId: d.pageVisitId, activityId, pageId } };
        }
      } else if ((kFinalReceipts as readonly string[]).includes(d.status)) {
        found.final = d.status;
      }
    });
    // Receipts this transport has written count at once, before the snapshot that carries them.
    this.written.forEach((mine, key) => {
      const found = entry(key);
      if (mine.reserved) found.reserved = true;
      if (mine.final) found.final ??= mine.final;
    });
    return receipts;
  }

  // Whether a reply shows as a new arrival, as a quiet past message, or not yet, queuing any receipt
  // the decision needs. A receipt about another page visit carries that visit, so it can wait for the
  // tab still on it.
  private presentation(
    reply: MessageDoc, receipts: TargetReceipts | undefined, byId: Map<string, any>, live: ChatLiveContext,
    toWrite: Array<[IReceiptTarget, ReceiptStatus, boolean]>
  ): "shown" | "quiet" | "held" {
    const d = reply.data;
    if (d.historyOnly === true) return "quiet";
    if (d.needsReservation !== true) return "shown";
    if (receipts?.final === "rendered") return this.quietReplies.has(reply.id) ? "quiet" : "shown";
    if (receipts?.final) return "quiet";
    if (receipts?.mayPresent === false) return "quiet";
    const target = this.messageTarget(reply, byId);
    const key = receiptKey({ replyId: reply.id, component: kMessageComponent, stepId: "" });
    if (this.reserveFailed.has(key)) return "quiet";
    const queue = (status: ReceiptStatus, otherVisit = false) => { if (target) toWrite.push([target, status, otherVisit]); };
    // A final receipt waits for the reservation's answer: the backend relays each receipt on its own, so
    // one written sooner could reach ForeverLearning before the reservation it follows.
    const granted = receipts?.mayPresent === true;
    if (this.reservedHere.has(key)) {
      if (target?.visit.pageVisitId !== live.pageVisitId) {
        if (granted) queue("stale");
        return "quiet";
      }
      const timedOut = this.reserveTimedOut.has(key);
      if (!granted) return timedOut ? "quiet" : "held";
      if (!live.panelOpen || timedOut) {
        queue("unavailable");
        return "quiet";
      }
      queue("rendered");
      return "shown";
    }
    if (granted) {
      if (this.endedBeforeAnswer.has(key)) queue("stale");
      else queue("unknown", true);
      return "quiet";
    }
    if (!target) return "quiet";
    if (!receipts?.reserved) {
      if (target.visit.pageVisitId === live.pageVisitId) {
        if (live.panelOpen) queue("reserved");
        return "held";
      }
      // A reply that arrives after its visit ended is still reserved on that visit, and then is `stale`.
      queue("reserved", true);
      return "quiet";
    }
    if (target.visit.pageVisitId !== live.pageVisitId) {
      queue("stale", true);
      return "quiet";
    }
    return "held";
  }

  // A text reply to an interactive turn that came too late to send: after the turn timed out or failed here,
  // or to a turn no live transport here recorded, which the tab that started it reports while that tab's
  // visit lasts. It is reserved on the turn's visit and reported `stale`, and nothing is sent.
  private lateInteractiveReply(
    reply: MessageDoc, receipts: TargetReceipts | undefined, byId: Map<string, any>,
    toWrite: Array<[IReceiptTarget, ReceiptStatus, boolean]>, ownTurn: boolean
  ) {
    const d = reply.data;
    if (d.needsReservation !== true || d.userText == null || d.errorCode != null || d.historyOnly === true) return;
    const target = this.messageTarget(reply, byId);
    const key = receiptKey(target ?? { replyId: reply.id, component: kMessageComponent, stepId: "" });
    if (!target || receipts?.final || receipts?.mayPresent === false || this.reserveFailed.has(key)) return;
    if (receipts?.mayPresent === true) {
      const mine = this.reservedHere.has(key) || this.endedBeforeAnswer.has(key);
      toWrite.push([target, mine ? "stale" : "unknown", !mine]);
    } else if (!receipts?.reserved) {
      toWrite.push([target, "reserved", !ownTurn]);
    } else if (!this.reservedHere.has(key)) {
      toWrite.push([target, "stale", true]);
    }
  }

  // A reply's message target, bound to the page visit of the doc it answers; none when that doc has no visit.
  private messageTarget(reply: MessageDoc, byId: Map<string, any>): IReceiptTarget | undefined {
    const d = reply.data;
    const source = typeof d.sourceMessageId === "string" ? byId.get(d.sourceMessageId) : undefined;
    const pageVisitId = source?.pageVisitId;
    if (typeof pageVisitId !== "string" || !pageVisitId) return undefined;
    const { activityId, pageId } = placeFields(source);
    return {
      replyId: reply.id, component: kMessageComponent, stepId: "",
      visit: { pageVisitId, activityId: activityId ?? this.opts.activityId, pageId: pageId ?? this.opts.getLive().pageId },
    };
  }

  private writeReceipt(target: IReceiptTarget, status: ReceiptStatus) {
    const key = receiptKey(target);
    const mine = this.written.get(key) ?? {};
    if (status === "reserved" ? mine.reserved : mine.final) return;
    this.written.set(key, status === "reserved" ? { ...mine, reserved: true } : { ...mine, final: status });
    if (status === "reserved") {
      this.reservedHere.add(key);
      this.reserveTimers.set(key, setTimeout(() => this.reservationTimedOut(key), kReplyTimeoutMs));
    } else {
      this.clearReserveTimer(key);
    }
    const { visit } = target;
    const receipt = {
      kind: "receipt",
      createdAt: chatServerTimestamp(),
      sourceMessageId: target.replyId,
      component: target.component,
      stepId: target.stepId,
      status,
      pageVisitId: visit.pageVisitId,
      activityId: visit.activityId,
      pageId: visit.pageId,
      ...this.opts.ownerFields,
    };
    const docId = receiptDocId(target, status === "reserved" ? "reserved" : "final");
    this.messagesRef().doc(docId).set(receipt).catch((e: { code?: string, message?: string }) => {
      const taken = e?.code === "permission-denied";
      // A taken id is another tab's reservation, which this tab then follows: always for a caller waiting on
      // the answer, and off the live visit for a reply in the panel.
      const follow = status === "reserved" && taken
        && (this.pendingReserves.has(key) || visit.pageVisitId !== this.opts.getLive().pageVisitId);
      if (taken) this.warnUnlessRecorded(docId, status, e.message, follow ? key : undefined);
      else console.warn(`[chat] ${status} receipt failed:`, e?.message);
      if (status !== "reserved") return;
      this.clearReserveTimer(key);
      this.reservedHere.delete(key);
      if (!follow) this.reserveFailed.add(key);
      if (this.disposed) this.flushLingering();
      else if (this.onTurns) this.update();
    });
  }

  // A refusal is reported only when no doc arrives at that id soon after, since then something else
  // refused it; a reservation followed at that id then fails.
  private warnUnlessRecorded(docId: string, status: ReceiptStatus, message?: string, followedKey?: string) {
    const timer = setTimeout(() => {
      this.retryTimers.delete(timer);
      if (this.docs.some(doc => doc.id === docId)) return;
      console.warn(`[chat] ${status} receipt failed:`, message);
      if (followedKey === undefined) return;
      this.reserveFailed.add(followedKey);
      if (!this.disposed && this.onTurns) this.update();
    }, kVisitEndSettleMs);
    this.retryTimers.add(timer);
  }

  // Decides a receipt for a target bound to another page visit at once when the visit was this tab's,
  // and otherwise only once no tab holds it, so a second tab open on the conversation leaves the reply
  // to the tab the student asked from. `stale` for a reservation still unanswered is only noted here,
  // and written once the grant arrives.
  private async writeIfVisitEnded(target: IReceiptTarget, status: ReceiptStatus) {
    const key = receiptKey(target);
    const pageVisitId = target.visit.pageVisitId;
    const mine = this.written.get(key);
    if ((status === "reserved" ? mine?.reserved : mine?.final) || this.settlingVisits.has(pageVisitId)) return;
    const signal = this.watchAbort.signal;
    if (!this.ownVisits.has(pageVisitId) && await isVisitLive(pageVisitId)) {
      this.watchVisit(pageVisitId);
      return;
    }
    if (signal.aborted || this.settlingVisits.has(pageVisitId)) return;
    const found = this.readReceipts(this.docs).get(key);
    if (found?.final || (status === "reserved" && found?.reserved)) return;
    if (status === "stale") {
      // A grant that arrived meanwhile makes the reply `unknown`, written by the call that grant queued.
      if (found?.mayPresent === undefined) this.endedBeforeAnswer.add(key);
      return;
    }
    this.writeReceipt(target, status);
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

  private clearReserveTimer(key: string) {
    const timer = this.reserveTimers.get(key);
    if (timer) clearTimeout(timer);
    this.reserveTimers.delete(key);
  }

  private reservationTimedOut(key: string) {
    this.reserveTimers.delete(key);
    if (this.disposed) return;
    const found = this.readReceipts(this.docs).get(key);
    if (found?.final || found?.mayPresent !== undefined) return;
    this.reserveTimedOut.add(key);
    if (this.onTurns) this.update();
  }

  reserve(target: IReceiptTarget): Promise<boolean> {
    const key = receiptKey(target);
    const pending = this.pendingReserves.get(key);
    if (pending) return pending.promise;
    const found = this.readReceipts(this.docs).get(key);
    if (this.reserveFailed.has(key) || this.disposed) return Promise.resolve(false);
    if (found?.mayPresent !== undefined) return Promise.resolve(found.mayPresent);
    let resolve: (granted: boolean) => void = () => undefined;
    const promise = new Promise<boolean>(r => { resolve = r; });
    const timer = setTimeout(() => this.reserveUnanswered(key), kReplyTimeoutMs);
    this.pendingReserves.set(key, { promise, resolve, target, timer });
    if (!found?.reserved) this.writeReceipt(target, "reserved");
    return promise;
  }

  // A caller waits on a reservation no longer than the reply timeout: it is answered refused, and a late
  // grant is reported `unavailable`.
  private reserveUnanswered(key: string) {
    const pending = this.pendingReserves.get(key);
    if (!pending) return;
    this.pendingReserves.delete(key);
    if (!this.heldReports.has(key)) this.heldReports.set(key, { target: pending.target, status: "unavailable" });
    pending.resolve(false);
  }

  // After dispose a report whose grant is already known is still written; one that would wait for its grant is
  // held only while the messages listener remains.
  report(target: IReceiptTarget, status: FinalReceipt): void {
    const key = receiptKey(target);
    if (this.heldReports.has(key) || this.reserveFailed.has(key)) return;
    const found = this.readReceipts(this.docs).get(key);
    if (found?.final || found?.mayPresent === false) return;
    if (found?.mayPresent === true) this.writeReceipt(target, status);
    else if (!this.disposed || this.unsubMessages) this.heldReports.set(key, { target, status });
  }

  dismiss(target: IReceiptTarget): void {
    this.writeReceipt(target, "dismissed");
  }

  private settleTurn(turn: InteractiveTurn) {
    turn.settled = true;
    if (turn.timer) clearTimeout(turn.timer);
    turn.timer = undefined;
  }

  private async sendToInteractive(turnId: string, turn: InteractiveTurn, content: AiReplyContent) {
    await turn.ready;
    return aiManager.sendReply(turnId, content);
  }

  // Sends an interactive turn's reply back to the interactive. A reply that needs a reservation is sent only
  // once granted, and only while the turn's page visit and the interactive's epoch are unchanged; a silent or
  // failed reply presents nothing, so it is sent at once with no receipt.
  private async routeInteractiveReply(reply: MessageDoc, turnId: string, turn: InteractiveTurn) {
    const d = reply.data;
    if (d.errorCode != null) return void this.sendToInteractive(turnId, turn, { error: "failed" });
    // A reply kept only for the history is never shown, so the interactive hears nothing from it.
    if (d.userText == null || d.historyOnly === true) {
      return void this.sendToInteractive(turnId, turn, { noReply: true });
    }
    const content = { text: String(d.userText) };
    if (d.needsReservation !== true) {
      // With no receipt to wait for, its directives follow once the interactive has the reply.
      if (await this.sendToInteractive(turnId, turn, content)) {
        const directives = readDirectives(d);
        const presented = { replyId: reply.id, visit: turn.visit, needsReservation: false, directives, turnId };
        if (directives.length) this.presentedListeners.forEach(l => l(presented));
      }
      return;
    }
    const target: IReceiptTarget = { replyId: reply.id, component: kMessageComponent, stepId: "", visit: turn.visit };
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      void this.sendToInteractive(turnId, turn, { error: "timeout" });
    }, kReplyTimeoutMs);
    const granted = await this.reserve(target);
    clearTimeout(timer);
    if (timedOut) {
      if (granted) this.report(target, "unavailable");
      return;
    }
    if (!granted) return void this.sendToInteractive(turnId, turn, { error: "failed" });
    // Checked once the interactive can take the reply, since the visit may end while its turn is acknowledged.
    await turn.ready;
    if (this.opts.getLive().pageVisitId !== turn.visit.pageVisitId
        || basisOf(turn.interactiveId)?.stateEpoch !== turn.epoch) {
      this.report(target, "stale");
      return void this.sendToInteractive(turnId, turn, { error: "failed" });
    }
    if (!(await this.sendToInteractive(turnId, turn, content))) return this.report(target, "unavailable");
    turn.awaitingStatus = {
      target, timer: setTimeout(() => this.endAwaitingStatus(turn, "unknown"), kReplyTimeoutMs),
      reply: { replyId: reply.id, visit: turn.visit, needsReservation: true, directives: readDirectives(d), turnId },
    };
  }

  private endAwaitingStatus(turn: InteractiveTurn, status: FinalReceipt) {
    const awaiting = turn.awaitingStatus;
    if (!awaiting) return;
    turn.awaitingStatus = undefined;
    clearTimeout(awaiting.timer);
    this.report(awaiting.target, status);
    if (status === "rendered") this.presentedListeners.forEach(l => l(awaiting.reply));
  }

  private onReplyStatus = (interactiveId: string, status: IAiReplyStatusMessage) => {
    const turn = this.interactiveTurns.get(status.turnId);
    if (turn?.interactiveId === interactiveId) this.endAwaitingStatus(turn, status.shown ? "rendered" : "unavailable");
  };

  // A reply sent to an interactive is `unknown` once the page visit ends or the interactive reloads or
  // unmounts before it reports.
  private checkAwaitingStatus = () => {
    const pageVisitId = this.opts.getLive().pageVisitId;
    this.interactiveTurns.forEach(turn => {
      if (turn.awaitingStatus && (turn.visit.pageVisitId !== pageVisitId
          || basisOf(turn.interactiveId)?.stateEpoch !== turn.epoch)) {
        this.endAwaitingStatus(turn, "unknown");
      }
    });
  };

  // A delivery failure holds every later turn until the student recovers, so an interactive waiting on the
  // student's last unanswered turn falls back. An error with no delivery is retried with the next doc, so the
  // turn waits for its own reply.
  private failUnansweredTurn() {
    if (this.parentStatus !== "error") {
      this.interactiveTurns.forEach(t => { t.parentCleared = true; });
    }
    const fenced = this.parentStatus === "error" && !!this.delivery;
    const turnId = fenced && this.awaitingReply ? this.lastUserId : undefined;
    const turn = turnId !== undefined ? this.interactiveTurns.get(turnId) : undefined;
    if (!turnId || !turn?.parentCleared || turn.settled) return;
    this.settleTurn(turn);
    void this.sendToInteractive(turnId, turn, { error: "failed" });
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
    this.replyWaiting = false;
    this.docs = [];
    this.messagesAttempts = 0;
    this.parentAttempts = 0;
    this.parentStopped = false;
    this.quietReplies.clear();
    this.seenReplies.clear();
    this.historyReplies.clear();
    this.historyRead = false;
    this.messagesRead = false;
    this.unsubHost?.();
    if (this.lingerTimer) clearTimeout(this.lingerTimer);
    this.lingerTimer = undefined;
    this.lingering = false;
    const unsubStatus = addReplyStatusListener(this.onReplyStatus);
    const unsubChange = onHostChange(this.checkAwaitingStatus);
    const unsubReload = addReloadListener(this.noteForwardingGap);
    const unsubRetire = addRetireListener(flushPendingLogsFor);
    this.unsubHost = () => { unsubStatus(); unsubChange(); unsubReload(); unsubRetire(); };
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

  // Logs of the current page visit were not forwarded for a while, or an interactive on it reloaded.
  noteForwardingGap = (): void => {
    this.completeness.noteGap(this.opts.getLive().pageVisitId);
  };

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

  setSaveBeforeTurn(on: boolean): void {
    this.saveBeforeTurn = on;
  }

  // The anonymous path's rules deny the `answer` kind.
  setAnswerForwarding(on: boolean): void {
    if (on && this.opts.path.kind === "learner") {
      registerChatAnswerSink(this);
    } else {
      unregisterChatAnswerSink(this);
    }
  }

  async writeAnswer(answer: ChatAnswerDoc): Promise<void> {
    const { refId, pageId, pageVisitId, ...fields } = answer;
    await this.messagesRef().add({
      kind: "answer",
      createdAt: chatServerTimestamp(),
      activityId: this.opts.activityId,
      pageId,
      pageVisitId,
      ...this.opts.ownerFields,
      activityUrl: this.opts.activityUrl,
      refId,
      ...fields,
    });
    this.reviveParent();
  }

  // Asks the page's interactives to save, so the turn's doc follows the answer writes those saves start.
  private prepareTurn(): Promise<void> {
    if (!this.saveBeforeTurn || this.opts.path.kind !== "learner") return Promise.resolve();
    return saveAndSettle(kTurnPrepareMs);
  }

  async sendUserMessage(text: string): Promise<void> {
    if (this.recoveryOffered) throw new Error(kSendWhileRecoveryOffered);
    const { pageVisitId } = this.opts.getLive();
    // The anonymous path's rules deny the `interactive` map.
    const interactiveId = this.opts.path.kind === "learner" ? turnInteractive() : undefined;
    const [built] = await Promise.all([
      interactiveId ? buildTurnInteractive(interactiveId) : undefined, this.prepareTurn(),
    ]);
    if (this.recoveryOffered) throw new Error(kSendWhileRecoveryOffered);
    // The turn is written on the page visit current now; the interactive's context goes with it only if it
    // was built on that visit and on the interactive's current basis.
    const base = this.turnDocBase("user");
    const interactive = built && interactiveId && base.pageVisitId === pageVisitId
      && basisOf(interactiveId)?.stateEpoch === built.basis.stateEpoch ? built : undefined;
    const ref = this.messagesRef().doc();
    this.addLearnerRequest(ref.id);
    try {
      await ref.set({ ...base, text, ...(interactive ? { interactive } : {}) });
    } catch (e) {
      this.learnerRequests.delete(ref.id);
      throw e;
    }
    this.reviveParent();
  }

  // The anonymous path's rules deny the `interactive` kind. The doc's id is the turn's id, so a reply's
  // `sourceMessageId` names the turn.
  async startInteractiveTurn(interactiveId: string, request: AiTurnRequest): Promise<AiTurnDecision> {
    if (this.opts.path.kind !== "learner") return { error: "unavailable" };
    if (this.recoveryOffered) return { error: "refused" };
    const base = this.turnDocBase("interactive");
    const epoch = basisOf(interactiveId)?.stateEpoch;
    if (epoch === undefined) return { error: "failed", message: "The interactive is gone" };
    const [interactive] = await Promise.all([buildTurnInteractive(interactiveId, request.context), this.prepareTurn()]);
    if (this.recoveryOffered) return { error: "refused" };
    if (!interactive) return { error: "failed", message: "The interactive is gone" };
    // A turn is written only for the interactive and page visit that started it.
    if (basisOf(interactiveId)?.stateEpoch !== epoch || interactive.basis.stateEpoch !== epoch) {
      return { error: "failed", message: "The interactive reloaded" };
    }
    if (this.disposed || this.opts.getLive().pageVisitId !== base.pageVisitId) {
      return { error: "failed", message: "The page changed" };
    }
    const ref = this.messagesRef().doc();
    // Recorded before the write, since its reply may arrive in the snapshot that carries the write.
    let ready: () => void = () => undefined;
    const turn: InteractiveTurn | undefined = request.replyTo !== "interactive" ? undefined : {
      interactiveId,
      epoch,
      visit: { pageVisitId: base.pageVisitId, activityId: base.activityId, pageId: base.pageId },
      ready: new Promise<void>(resolve => { ready = resolve; }),
      parentCleared: this.parentStatus !== "error",
    };
    if (turn) this.interactiveTurns.set(ref.id, turn);
    this.addLearnerRequest(ref.id);
    try {
      await ref.set({
        ...base, text: request.text?.trim() ?? "", replyTo: request.replyTo, targetId: request.targetId, interactive,
      });
    } catch (e) {
      this.interactiveTurns.delete(ref.id);
      this.learnerRequests.delete(ref.id);
      return { error: "failed", message: (e as Error)?.message };
    }
    if (turn) {
      if (!turn.parentCleared) turn.parentCleared = this.parentStatus !== "error";
      // The AI manager posts aiTurnStarted, and accepts the reply, a few microtasks after this returns.
      setTimeout(ready, 0);
      if (!turn.settled) {
        turn.timer = setTimeout(() => {
          if (turn.settled) return;
          this.settleTurn(turn);
          void this.sendToInteractive(ref.id, turn, { error: "timeout" });
        }, kReplyTimeoutMs);
      }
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

  // The event observation, the visit's completeness and, after a completed run, the interactive's map, all
  // read now. The anonymous path's rules deny them.
  private observationFields(payload: ChatLogPayload, pageVisitId: string, live: ChatLiveContext) {
    if (this.opts.path.kind !== "learner") return {};
    const obs = observe(payload.interactive_id, {
      typing: !!live.typing, learnerRequestActive: this.learnerRequestActive(),
    });
    if (!obs) return {};
    const interactive = obs.observation.completedRun ? interactiveMap(payload.interactive_id) : undefined;
    return { ...obs, completeness: this.completeness.of(pageVisitId), ...(interactive ? { interactive } : {}) };
  }

  // The event a tutor's change request leaves for the tutor's next context, written now rather than through the log
  // forwarder, so it is never merged with another or held, and whether or not logs are being forwarded. The backend
  // builds the event from `action` and `data` (docs/chat-firestore-contract.md, C4). It carries no observation, so it
  // never starts an event turn of its own.
  writeChangeEvent(event: IChangeEvent, visit: IReplyVisit, interactiveId: string): void {
    const { name, ...data } = event;
    void (async () => {
      try {
        await this.messagesRef().add({
          kind: "log", createdAt: chatServerTimestamp(), activityUrl: this.opts.activityUrl,
          activityId: visit.activityId, pageId: visit.pageId, pageVisitId: visit.pageVisitId,
          interactive_id: interactiveId, action: name, data, ...this.opts.ownerFields,
        });
        this.reviveParent();
      } catch (e) {
        this.completeness.noteDropped(visit.pageVisitId);
        console.warn("[chat] change event write failed:", (e as Error)?.message);
      }
    })();
  }

  // Forward an interactive log as a `kind:"log"` doc. The payload is already MC-enriched,
  // spam-filtered and debounced by the forwarder, and stamped with the page it came from.
  // Never throws: its callers include an interactive's removal and timer flushes. The doc is built before the
  // first await, so the observation is read when the log is forwarded.
  forwardLog(payload: ChatLogPayload): void {
    void (async () => {
      let pageVisitId = payload.pageVisitId;
      try {
        const live = this.opts.getLive();
        const visit = pageVisitId = pageVisitId ?? live.pageVisitId;
        const doc = {
          kind: "log",
          createdAt: chatServerTimestamp(),
          activityUrl: this.opts.activityUrl,
          activityId: this.opts.activityId,
          pageId: payload.pageId ?? live.pageId,
          pageVisitId: visit,
          interactive_id: payload.interactive_id,
          interactive_url: payload.interactive_url,
          action: payload.action,
          value: payload.value,
          data: payload.data,
          ...this.opts.ownerFields,
          ...this.observationFields(payload, visit, live),
        };
        await this.messagesRef().add(doc);
        this.reviveParent();
      } catch (e) {
        if (pageVisitId) this.completeness.noteDropped(pageVisitId);
        // Log forwarding is best-effort; never surface it on the student-facing error line.
        console.warn("[chat] log forward failed:", (e as Error)?.message);
      }
    })();
  }

  // A reservation still waiting for its answer is left to the next tab or load that sees the answer, unless a
  // final receipt is held for it once the current task's reports are in: the messages listener then stays, for
  // up to the reply timeout, to write it once granted.
  dispose(): void {
    if (this.disposed) return;
    // Queued logs belong to this conversation; the page's interactives may unmount after it in the same commit.
    flushPendingLogsTo(this);
    this.disposed = true;
    this.unsubHost?.();
    this.unsubHost = undefined;
    this.interactiveTurns.forEach(turn => {
      if (turn.timer) clearTimeout(turn.timer);
      turn.timer = undefined;
      this.endAwaitingStatus(turn, "unknown");
    });
    this.pendingReserves.forEach(pending => {
      clearTimeout(pending.timer);
      pending.resolve(false);
    });
    this.pendingReserves.clear();
    // Guidance taken down as the panel goes reports a microtask or more later.
    this.lingerTimer = setTimeout(() => this.decideLingering(), 0);
    this.unsubParent?.();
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
    unregisterChatAnswerSink(this);
  }

  private decideLingering() {
    this.lingerTimer = undefined;
    if (this.heldReports.size === 0 || !this.unsubMessages) return this.stopLingering();
    this.lingering = true;
    this.lingerTimer = setTimeout(() => this.stopLingering(), kReplyTimeoutMs);
  }

  private flushLingering() {
    if (!this.unsubMessages) return;
    this.flushHeldReports(this.readReceipts(this.docs));
    if (this.lingering && this.heldReports.size === 0) this.stopLingering();
  }

  private stopLingering() {
    if (this.lingerTimer) clearTimeout(this.lingerTimer);
    this.lingerTimer = undefined;
    this.lingering = false;
    this.heldReports.clear();
    this.unsubMessages?.();
    this.unsubMessages = undefined;
  }
}
