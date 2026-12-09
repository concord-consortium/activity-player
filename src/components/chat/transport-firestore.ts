// Live FirestoreTransport — the real transport behind the same interface as DebugTransport (no UI
// changes). Also carries the log `forwardLog` write path.
//
// Send:    `add()` a `user` message doc with the client-sent refs, the page and page visit,
//          display-only orientation hints and owner fields. The backend creates the parent doc.
// Receive: onSnapshot on the messages subcollection (ordered by createdAt); render `user`,
//          non-null `assistant` and `delivery` notice docs. Reload restores history via the same
//          subscription.
// Status:  onSnapshot on the parent doc's `status`, `errorCode` and `delivery`.
//
// Both listeners are re-attachable. Firestore TERMINATES an onSnapshot listener after invoking its
// error callback, so a listener attached once in subscribe() is gone for the life of the mount after
// the first error. See scheduleReattach().
import { getChatMessagesRef, getChatParentRef, chatServerTimestamp } from "../../firebase-db";
import { OrientationHints } from "../../utilities/chat-context";
import { ChatConversationState, ChatStatus, ChatTransport, ChatTurn } from "./transport";
import { ChatOwnerFields } from "./chat-eligibility";
import { ChatLogPayload, ChatLogSink, registerChatLogSink, unregisterChatLogSink } from "./chat-log-forwarder";
import {
  ChatDelivery, ChatPath, RecoveryAction, kClientReadFailedCode, kClientTimeoutCode, noticeText, readChatDelivery,
  readErrorCode, readHighlights, recoveryAction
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
  // An activity change remounts the sidebar and builds a new transport, so the activity is fixed.
  activityId: number;
  // Read at write time, so one transport serves every page of the activity.
  getLive: () => ChatLiveContext;
}

export const kSendWhileRecoveryOffered = "Resolve the saved message before sending another one.";
export const kRecoveryUnavailable = "This recovery action is no longer available.";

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
// How long an unanswered `user` doc may sit before the wait is called a failure. Long enough to clear
// a cold start plus a slow generation, short enough that the student isn't left watching dots.
export const kReplyTimeoutMs = 75000;

export class FirestoreTransport implements ChatTransport, ChatLogSink {
  private unsubMessages?: () => void;
  private unsubParent?: () => void;
  // Combined status inputs: the authoritative parent `status`, plus an optimistic check on the RAW
  // doc stream (a just-sent `user` doc with no following doc yet). Using the raw stream — not the
  // filtered render list — means a `userText:null` reply clears "awaiting" even though it renders
  // nothing, so the typing indicator can't spin forever.
  private parentStatus: ChatStatus = "idle";
  private parentErrorCode?: string;
  private delivery?: ChatDelivery;
  private recoveryOffered = false;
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
  // Id of the unanswered `user` doc the reply timeout is currently running against, so a NEW
  // unanswered message restarts the clock while an unchanged wait leaves it alone.
  private pendingUserId?: string;
  private disposed = false;

  private lastUserId?: string;

  constructor(private readonly opts: FirestoreTransportOptions) {}

  private emitStatus() {
    // The typing indicator means "the tutor is preparing a reply to the student's message" — driven by
    // an outstanding user turn (`awaitingReply`), NOT by the parent `status` field on its own. The
    // function also flips status→"generating" while SILENTLY processing forwarded interactive logs
    // (e.g. "scrolled out of view" telemetry) that yield a `userText:null` non-reply; keying the
    // indicator off that made "..." flash on open with no question asked. `error` stays authoritative.
    //
    // A failed read and a timed-out wait are both surfaced as `error` rather than left as a healthy
    // -looking idle/generating: a chat that will never render anything, and a wait that will never
    // end, are both tutor failures from the student's point of view. A delivery takes over from the
    // timeout once the turn is no longer in progress: the recovery row explains it instead.
    const delivery = this.delivery;
    const inProgress = this.parentStatus === "generating" && !this.replyTimedOut;
    const recoveryOffered = !!delivery && !inProgress;
    const failed = (recoveryOffered && delivery.state !== "closed") || this.parentStatus === "error"
      || this.messagesReadError || this.parentReadError || (this.replyTimedOut && !delivery);
    const status: ChatStatus = failed ? "error" : recoveryOffered ? "idle" : this.awaitingReply ? "generating" : "idle";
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
        const turns: ChatTurn[] = [];
        let idx = 0;
        let lastUserIdx = -1;
        let lastAssistantIdx = -1;
        let lastUserId: string | undefined;
        snapshot.forEach(doc => {
          const d = doc.data({ serverTimestamps: "estimate" }) as any;
          if (d.kind === "user") {
            lastUserIdx = idx;
            lastUserId = doc.id;
            turns.push({
              id: doc.id, sender: "user", text: d.text ?? "", pending: doc.metadata.hasPendingWrites, ...placeFields(d),
            });
          } else if (d.kind === "assistant") {
            lastAssistantIdx = idx;
            // `assistant` docs with userText === null are silent replies — they clear the wait but render nothing.
            if (d.userText != null) {
              const highlights = readHighlights(d.highlights);
              turns.push({
                id: doc.id, sender: "assistant", text: d.userText, ...placeFields(d), ...(highlights ? { highlights } : {}),
              });
            }
          } else if (d.kind === "delivery") {
            // A resolved notice ends the wait it answered; an unresolved one leaves it to the recovery row.
            if (d.resolved === true) lastAssistantIdx = idx;
            turns.push({ id: doc.id, sender: "system", text: noticeText(d.notice, d.resolution), ...placeFields(d) });
          }
          // `log`, `recovery` and `receipt` docs render nothing and are ignored for the wait computation below.
          idx++;
        });
        // Awaiting a visible reply when the last typed `user` doc is newer than the last `assistant` doc
        // — i.e. a message with no (even silent, userText:null) reply after it yet. Index-based so a
        // trailing `log` doc (forwarded telemetry) neither clears it during a real wait nor pins it on
        // after a completed reply.
        this.awaitingReply = lastUserIdx > lastAssistantIdx;
        this.lastUserId = lastUserId;
        this.updateReplyTimeout(this.awaitingReply ? lastUserId : undefined);
        this.onTurns?.(turns);
        this.emitStatus();
      },
      err => this.onMessagesError(err)
    );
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
    this.messagesAttempts = 0;
    this.parentAttempts = 0;
    onTurns([]);
    this.emitStatus();
    this.attachMessages();
    this.attachParent();
    return () => this.dispose();
  }

  // Registered only while the panel is OPEN (driven by the sidebar), never merely because we are
  // subscribed. The subscription stays alive while closed so the launcher's pending dot works, but a
  // closed panel that also forwarded logs wrote a Firestore doc and billed an OpenAI turn per
  // interactive log, for a conversation nobody was reading.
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

  async sendUserMessage(text: string): Promise<void> {
    if (this.recoveryOffered) throw new Error(kSendWhileRecoveryOffered);
    const { ownerFields, activityUrl, activityId } = this.opts;
    const { pageId, pageVisitId, hints } = this.opts.getLive();
    await this.messagesRef().add({
      kind: "user",
      text,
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
    });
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
    // The backend may take a while to act on the control; wait for it afresh, so a "Check for reply"
    // in progress shows the typing indicator rather than the old error.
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
      } catch (e) {
        // Log forwarding is best-effort; never surface it on the student-facing error line.
        console.warn("[chat] log forward failed:", (e as Error)?.message);
      }
    })();
  }

  dispose(): void {
    this.disposed = true;
    this.unsubMessages?.();
    this.unsubParent?.();
    this.unsubMessages = undefined;
    this.unsubParent = undefined;
    this.retryTimers.forEach(t => clearTimeout(t));
    this.retryTimers.clear();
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
