import { defaultAiActionTimeout } from "@concord-consortium/interactive-api-host";
import {
  FirestoreTransport, ChatLiveContext, kMaxResubscribeAttempts, kResubscribeBaseMs, kVisitEndSettleMs,
} from "./transport-firestore";
import { kReplyTimeoutMs } from "./receipts";
import { holdVisitLock } from "./visit-locks";
import { FakeLockManager, installFakeLocks, removeFakeLocks } from "../../test-utils/fake-lock-manager";
import { ChatConversationState, ChatStatus, ChatTurn } from "./transport";
import {
  ChatPath, DeliveryState, ITutorDirective, kHelpNoMessageLine, kRecoveryUnavailable, kSendWhileRecoveryOffered,
  noticeText
} from "./chat-contract";
import { ChatOwnerFields } from "./chat-eligibility";
import {
  addHostedInteractive, aiManager, basisOf, kTurnPrepareMs, noteHostedReload, removeHostedInteractive,
  resetInteractiveHostForTests, setHostedSupport, setTurnHandler, tourRunner
} from "../interactive-host/interactive-host";
import { forwardInteractiveLog, kLogCoalesceMs } from "./chat-log-forwarder";
import { MockInteractivePhone } from "../../test-utils/mock-interactive-phone";
import { clearAnswerSavesForTests, registerStateSaver, trackAnswerWrite } from "../interactive-host/answer-saves";
import { prepareAnswerForward } from "./chat-answer-forwarder";
import { IExportableAnswerMetadata } from "../../types";
import { DirectivePresenter } from "./directive-presenter";
import { IChangeEvent } from "./change-outcome";
import * as observation from "../interactive-host/observation";

// Fakes for the firebase-db chat helpers so we can assert reads/writes without a real Firestore.
const messageAdds: any[] = [];
// The paths the ref helpers were called with, so a test can assert which conversation is read.
const refPaths: ChatPath[] = [];
// The ids of docs written with `doc(id).set`; a second write to one is refused, as the rules refuse
// every client update to a message.
const messageSetIds: string[] = [];
let autoDocIds = 0;
// Returns true for a doc whose `add` should reject, as a rules rejection would.
let rejectAdd: ((doc: any) => boolean) | undefined;
// The code such a rejection carries.
let rejectCode = "permission-denied";
// When it returns a promise, an `add` write lands only once that promise resolves.
let holdAdd: ((doc: any) => Promise<void> | undefined) | undefined;
// When it returns a promise, a `doc(id).set` write lands only once that promise resolves.
let holdSet: ((id: string, doc: any) => Promise<void> | undefined) | undefined;
// Runs once a `doc(id).set` write has landed, before the write's promise resolves.
let afterSet: ((id: string, doc: any) => void) | undefined;
let messagesSnapshotCb: ((snap: any) => void) | undefined;
let messagesErrorCb: ((err: any) => void) | undefined;
let parentSnapshotCb: ((doc: any) => void) | undefined;
let parentErrorCb: ((err: any) => void) | undefined;
// How many times each listener has been attached, so a test can assert a re-subscribe actually happened.
let messagesAttachCount = 0;
let parentAttachCount = 0;
// Records the where() constraints applied to the messages query, so a test can assert the read is
// owner-scoped (unconstrained anonymous list reads are denied by the Firestore rules).
let messagesWhere: Array<[string, string, any]> = [];
let messagesListenOptions: any;

jest.mock("../../firebase-db", () => {
  // Chainable query stub: orderBy()/where() return the same builder; onSnapshot captures callbacks.
  const query: any = {
    orderBy: () => query,
    where: (field: string, op: string, value: any) => { messagesWhere.push([field, op, value]); return query; },
    onSnapshot: (options: any, cb: (snap: any) => void, err: (e: any) => void) => {
      messagesListenOptions = options;
      messagesAttachCount++;
      messagesSnapshotCb = cb; messagesErrorCb = err;
      return () => {
        if (messagesSnapshotCb !== cb) return;
        messagesSnapshotCb = undefined; messagesErrorCb = undefined;
      };
    },
  };
  // No `set`, `update` or `get`: AP never writes or probes the parent, so a call would throw.
  return {
    getChatMessagesRef: (path: ChatPath) => {
      refPaths.push(path);
      const denied = (code = "permission-denied") =>
        Object.assign(new Error("Missing or insufficient permissions."), { code });
      return {
        ...query,
        add: async (doc: any) => {
          const hold = holdAdd?.(doc);
          if (hold) await hold;
          if (rejectAdd?.(doc)) throw denied(rejectCode);
          messageAdds.push(doc);
        },
        doc: (given?: string) => {
          const id = given ?? `auto-${++autoDocIds}`;
          return {
            id,
            set: async (doc: any) => {
              const hold = holdSet?.(id, doc);
              if (hold) await hold;
              if (rejectAdd?.(doc)) throw denied(rejectCode);
              if (messageSetIds.includes(id)) throw denied();
              messageSetIds.push(id);
              messageAdds.push(doc);
              afterSet?.(id, doc);
            },
          };
        },
      };
    },
    getChatParentRef: (path: ChatPath) => {
      refPaths.push(path);
      return {
        onSnapshot: (cb: (doc: any) => void, err: (e: any) => void) => {
          parentAttachCount++;
          parentSnapshotCb = cb; parentErrorCb = err;
          return () => { parentSnapshotCb = undefined; parentErrorCb = undefined; };
        },
      };
    },
    chatServerTimestamp: () => "SERVER_TS",
  };
});

const kActivityUrl = "https://authoring.concord.org/activities/9.json";
const kHints = {
  sequenceTitle: "Seq", activityTitle: "Act", activityIndex: 1, activityCount: 3, pageNumber: 2, pageCount: 5,
};
const kAnonymousPath: ChatPath = { kind: "anonymous", source: "s", key: "run-key-123456", activityId: 9, pageId: 2000 };
const kLearnerPath: ChatPath = { kind: "learner", source: "s", uid: "uid-1", offeringId: "77" };
const kLearnerOwner: ChatOwnerFields = {
  platform_id: "https://portal", platform_user_id: "555", context_id: "class-hash", resource_link_id: "77",
};

let live: ChatLiveContext;

const makeTransport = (path: ChatPath = kAnonymousPath,
    ownerFields: ChatOwnerFields = { run_key: "run-key-123456" }) => new FirestoreTransport({
  path,
  ownerFields,
  activityId: 9,
  activityUrl: kActivityUrl,
  getLive: () => live,
});
const makeLearnerTransport = () => makeTransport(kLearnerPath, kLearnerOwner);

// A snapshot whose docs are unchanged from the previous one, with `metadataOnly`, reports no doc changes.
const emitMessages = (docs: Array<{ id: string; data: any; pending?: boolean }>, fromCache = false, metadataOnly = false) => {
  messagesSnapshotCb?.({
    metadata: { fromCache },
    docChanges: () => (metadataOnly ? [] : docs),
    forEach: (fn: (d: any) => void) =>
      docs.forEach(d => fn({
        id: d.id,
        data: () => d.data,
        metadata: { hasPendingWrites: !!d.pending },
      })),
  });
};

const emitParent = (data?: any) => parentSnapshotCb?.({ exists: !!data, data: () => data });

// Firestore TERMINATES an onSnapshot listener after invoking its error callback: it can never fire
// again, and NOTHING arrives on that listener until something re-attaches. Model that contract by
// dropping the captured callbacks as the error is delivered — otherwise a test can "receive" events
// on a listener that is dead in production, which is exactly how the missing re-attach went unnoticed.
const emitParentError = (err: any) => {
  const cb = parentErrorCb;
  parentSnapshotCb = undefined;
  parentErrorCb = undefined;
  cb?.(err);
};

const emitMessagesError = (err: any) => {
  const cb = messagesErrorCb;
  messagesSnapshotCb = undefined;
  messagesErrorCb = undefined;
  cb?.(err);
};

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

const openResponse = (answer: string): IExportableAnswerMetadata => ({
  type: "open_response_answer", id: "answer-1", question_id: "managed_interactive_q1", question_type: "open_response",
  answer, answer_text: answer, submitted: null, report_state: "{}",
});

describe("FirestoreTransport", () => {
  beforeEach(() => {
    messageAdds.length = 0;
    messageSetIds.length = 0;
    rejectAdd = undefined;
    holdAdd = undefined;
    afterSet = undefined;
    holdSet = undefined;
    rejectCode = "permission-denied";
    refPaths.length = 0;
    live = { pageId: 2000, pageVisitId: "visit-1", hints: kHints };
    messagesWhere = [];
    messagesAttachCount = 0;
    parentAttachCount = 0;
    messagesSnapshotCb = undefined;
    messagesErrorCb = undefined;
    parentSnapshotCb = undefined;
    parentErrorCb = undefined;
  });

  it("constrains the messages read by the owner field (anonymous list reads are otherwise denied)", () => {
    const transport = makeTransport();
    transport.subscribe(() => undefined, () => undefined);
    // run_key owner → query must carry the matching where(), or the rules deny the anonymous list read
    expect(messagesWhere).toContainEqual(["run_key", "==", "run-key-123456"]);
    transport.dispose();
  });

  it("treats a permission-denied PARENT read as idle, not error", () => {
    jest.useFakeTimers();
    const transport = makeTransport();
    const statuses: ChatStatus[] = [];
    transport.subscribe(() => undefined, s => statuses.push(s.status));
    emitParentError({ code: "permission-denied", message: "denied" });
    expect(statuses[statuses.length - 1]).toBe("idle");
    // The listener is now dead, so the re-attach must happen before another error can be delivered.
    jest.advanceTimersByTime(kResubscribeBaseMs);
    expect(parentErrorCb).toBeDefined();
    // Any other code is a real read failure worth showing.
    emitParentError({ code: "unavailable", message: "network" });
    expect(statuses[statuses.length - 1]).toBe("error");
    transport.dispose();
    jest.useRealTimers();
  });

  // The parent listener carries the ONLY authoritative tutor-error signal. Once an error terminates
  // it, status:"error" is unreachable without a re-attach, and the student watches a typing
  // indicator forever.
  it("re-attaches the parent listener after it is terminated, and then sees status:error", () => {
    jest.useFakeTimers();
    const transport = makeTransport();
    const statuses: ChatStatus[] = [];
    transport.subscribe(() => undefined, s => statuses.push(s.status));
    expect(parentAttachCount).toBe(1);

    emitParentError({ code: "permission-denied", message: "denied" });
    expect(parentSnapshotCb).toBeUndefined(); // terminated

    jest.advanceTimersByTime(kResubscribeBaseMs);
    expect(parentAttachCount).toBe(2);
    expect(parentSnapshotCb).toBeDefined();

    // the authoritative error now reaches the UI, which it never did before the re-attach
    parentSnapshotCb?.({ exists: true, data: () => ({ status: "error" }) });
    expect(statuses[statuses.length - 1]).toBe("error");
    transport.dispose();
    jest.useRealTimers();
  });

  // A `list` read has no "doc doesn't exist yet" case, so permission-denied always means the rules
  // rejected the query. Swallowing it as idle showed a healthy-looking chat that would never render.
  it("surfaces a permission-denied MESSAGES read as an error rather than idle", () => {
    jest.useFakeTimers();
    const transport = makeTransport();
    const statuses: ChatStatus[] = [];
    transport.subscribe(() => undefined, s => statuses.push(s.status));
    emitMessagesError({ code: "permission-denied", message: "denied" });
    expect(statuses[statuses.length - 1]).toBe("error");
    // and it re-subscribes rather than leaving the conversation dead
    jest.advanceTimersByTime(kResubscribeBaseMs);
    expect(messagesAttachCount).toBe(2);
    transport.dispose();
    jest.useRealTimers();
  });

  it("recovers to idle once a re-subscribed messages listener delivers a snapshot", () => {
    jest.useFakeTimers();
    const transport = makeTransport();
    const statuses: ChatStatus[] = [];
    transport.subscribe(() => undefined, s => statuses.push(s.status));
    emitMessagesError({ code: "unavailable", message: "network" });
    expect(statuses[statuses.length - 1]).toBe("error");
    jest.advanceTimersByTime(kResubscribeBaseMs);
    emitMessages([]);
    expect(statuses[statuses.length - 1]).toBe("idle");
    transport.dispose();
    jest.useRealTimers();
  });

  it("recovers to idle on a re-subscribed listener's first snapshot even when the conversation is still empty", () => {
    jest.useFakeTimers();
    const transport = makeTransport();
    const statuses: ChatStatus[] = [];
    transport.subscribe(() => undefined, s => statuses.push(s.status));
    emitMessages([]);
    expect(statuses[statuses.length - 1]).toBe("idle");
    emitMessagesError({ code: "unavailable", message: "network" });
    expect(statuses[statuses.length - 1]).toBe("error");
    jest.advanceTimersByTime(kResubscribeBaseMs);
    emitMessages([], false, true);
    expect(statuses[statuses.length - 1]).toBe("idle");
    transport.dispose();
    jest.useRealTimers();
  });

  it("gives up re-subscribing after the bounded number of consecutive failures", () => {
    jest.useFakeTimers();
    const transport = makeTransport();
    transport.subscribe(() => undefined, () => undefined);
    for (let i = 0; i < kMaxResubscribeAttempts; i++) {
      emitParentError({ code: "unavailable", message: "network" });
      jest.advanceTimersByTime(kResubscribeBaseMs * Math.pow(2, i));
    }
    expect(parentAttachCount).toBe(1 + kMaxResubscribeAttempts);
    // one more failure exhausts the budget — nothing re-attaches
    emitParentError({ code: "unavailable", message: "network" });
    jest.advanceTimersByTime(60000);
    expect(parentAttachCount).toBe(1 + kMaxResubscribeAttempts);
    transport.dispose();
    jest.useRealTimers();
  });

  it("maps user and non-null assistant docs to turns; ignores logs and null assistant docs", () => {
    const transport = makeTransport();
    const turns: ChatTurn[][] = [];
    transport.subscribe(t => turns.push(t), () => undefined);
    emitMessages([
      { id: "u1", data: { kind: "user", text: "hi" } },
      { id: "a1", data: { kind: "assistant", userText: "hello there" } },
      { id: "a2", data: { kind: "assistant", userText: null } },
      { id: "l1", data: { kind: "log", action: "did thing" } },
    ]);
    const last = turns[turns.length - 1];
    expect(last).toEqual([
      { id: "u1", sender: "user", text: "hi", pending: false },
      { id: "a1", sender: "assistant", text: "hello there", fromHistory: true },
    ]);
    transport.dispose();
  });

  it("marks only the replies in the first snapshot as history, in every later snapshot too", () => {
    const transport = makeTransport();
    const turns: ChatTurn[][] = [];
    transport.subscribe(t => turns.push(t), () => undefined);
    const old = [{ id: "u1", data: { kind: "user", text: "hi" } }, { id: "a1", data: { kind: "assistant", userText: "one" } }];
    emitMessages(old);
    emitMessages([...old, { id: "a2", data: { kind: "assistant", userText: "two" } }]);
    const last = turns[turns.length - 1];
    expect(last.map(t => [t.id, t.fromHistory])).toEqual([["u1", undefined], ["a1", true], ["a2", undefined]]);
    transport.dispose();
  });

  it("folds an unanswered user message into generating, and a silent reply clears it", () => {
    const transport = makeTransport();
    const statuses: ChatStatus[] = [];
    transport.subscribe(() => undefined, s => statuses.push(s.status));
    parentSnapshotCb?.({ exists: false, data: () => undefined }); // parent idle
    emitMessages([{ id: "u1", data: { kind: "user", text: "hi" } }]);
    // newest raw doc is an unanswered user message → effective generating
    expect(statuses[statuses.length - 1]).toBe("generating");
    // a silent userText:null assistant doc follows (renders nothing) → effective idle
    emitMessages([
      { id: "u1", data: { kind: "user", text: "hi" } },
      { id: "a1", data: { kind: "assistant", userText: null } },
    ]);
    expect(statuses[statuses.length - 1]).toBe("idle");
    transport.dispose();
  });

  // A turn lost server-side with no status:"error" written (function never fired, cold-start timeout,
  // crash before the status commit) leaves an unanswered user doc and nothing to re-trigger the
  // function, so the indicator spun forever with no error and no way to retry.
  it("times out an unanswered user message and surfaces an error", () => {
    jest.useFakeTimers();
    const transport = makeTransport();
    const statuses: ChatStatus[] = [];
    transport.subscribe(() => undefined, s => statuses.push(s.status));
    emitMessages([{ id: "u1", data: { kind: "user", text: "hi" } }]);
    expect(statuses[statuses.length - 1]).toBe("generating");

    jest.advanceTimersByTime(kReplyTimeoutMs - 1);
    expect(statuses[statuses.length - 1]).toBe("generating");

    jest.advanceTimersByTime(1);
    expect(statuses[statuses.length - 1]).toBe("error");
    transport.dispose();
    jest.useRealTimers();
  });

  it("restarts the reply timeout for a new message and clears it on a reply", () => {
    jest.useFakeTimers();
    const transport = makeTransport();
    const statuses: ChatStatus[] = [];
    transport.subscribe(() => undefined, s => statuses.push(s.status));

    emitMessages([{ id: "u1", data: { kind: "user", text: "hi" } }]);
    jest.advanceTimersByTime(kReplyTimeoutMs);
    expect(statuses[statuses.length - 1]).toBe("error");

    // retrying writes a NEW user doc → fresh clock, error retracted
    emitMessages([
      { id: "u1", data: { kind: "user", text: "hi" } },
      { id: "u2", data: { kind: "user", text: "hi again" } },
    ]);
    expect(statuses[statuses.length - 1]).toBe("generating");

    // the reply lands well inside the new window → idle, and no late timeout fires afterwards
    jest.advanceTimersByTime(kReplyTimeoutMs / 2);
    emitMessages([
      { id: "u1", data: { kind: "user", text: "hi" } },
      { id: "u2", data: { kind: "user", text: "hi again" } },
      { id: "a1", data: { kind: "assistant", userText: "here you go" } },
    ]);
    expect(statuses[statuses.length - 1]).toBe("idle");
    jest.advanceTimersByTime(kReplyTimeoutMs * 2);
    expect(statuses[statuses.length - 1]).toBe("idle");
    transport.dispose();
    jest.useRealTimers();
  });

  it("surfaces parent status:error, but does NOT show typing for a bare status:generating", () => {
    // The function flips status→generating while silently processing forwarded logs (no user question
    // outstanding). That must NOT show the typing indicator — only an outstanding user turn does.
    const transport = makeTransport();
    const statuses: ChatStatus[] = [];
    transport.subscribe(() => undefined, s => statuses.push(s.status));
    parentSnapshotCb?.({ exists: true, data: () => ({ status: "generating" }) });
    parentSnapshotCb?.({ exists: true, data: () => ({ status: "error" }) });
    parentSnapshotCb?.({ exists: false, data: () => undefined });
    // subscribe() emits initial "idle"; generating-with-no-user-msg stays idle; error surfaces; then idle
    expect(statuses).toEqual(["idle", "idle", "error", "idle"]);
    transport.dispose();
  });

  it("keeps typing on when a log doc lands mid-wait, and clears it on the reply", () => {
    const transport = makeTransport();
    const statuses: ChatStatus[] = [];
    transport.subscribe(() => undefined, s => statuses.push(s.status));
    emitMessages([{ id: "u1", data: { kind: "user", text: "hi" } }]);
    expect(statuses[statuses.length - 1]).toBe("generating");
    // a forwarded telemetry log lands AFTER the user message but before the reply → still awaiting
    emitMessages([
      { id: "u1", data: { kind: "user", text: "hi" } },
      { id: "l1", data: { kind: "log", action: "scrolled out of view" } },
    ]);
    expect(statuses[statuses.length - 1]).toBe("generating");
    // the assistant reply arrives (even after the log) → wait clears
    emitMessages([
      { id: "u1", data: { kind: "user", text: "hi" } },
      { id: "l1", data: { kind: "log", action: "scrolled out of view" } },
      { id: "a1", data: { kind: "assistant", userText: "here you go" } },
    ]);
    expect(statuses[statuses.length - 1]).toBe("idle");
    transport.dispose();
  });

  describe("on a learner path", () => {
    it("reads and writes the learner offering conversation", async () => {
      const transport = makeLearnerTransport();
      transport.subscribe(() => undefined, () => undefined);
      await transport.sendUserMessage("hi");
      expect(refPaths.length).toBeGreaterThan(0);
      refPaths.forEach(path => expect(path).toEqual(kLearnerPath));
      expect(messagesWhere).toContainEqual(["platform_user_id", "==", "555"]);
      expect(messagesWhere).toContainEqual(["platform_id", "==", "https://portal"]);
      transport.dispose();
    });

    it("stamps the activity, page, visit and offering on user, log and recovery docs", async () => {
      const transport = makeLearnerTransport();
      transport.subscribe(() => undefined, () => undefined);
      await transport.sendUserMessage("hi");
      transport.forwardLog({ interactive_id: "int-1", interactive_url: "u", action: "changed" });
      await flush();
      emitParent({ status: "error", delivery: { id: "d1", messageId: "m1", state: "failed", code: "X" } });
      await transport.recover("continue");
      expect(messageAdds.map(d => d.kind)).toEqual(["user", "log", "recovery"]);
      messageAdds.forEach(doc => expect(doc).toMatchObject({
        activityId: 9, pageId: 2000, pageVisitId: "visit-1", resource_link_id: "77", platform_user_id: "555",
      }));
      expect(messageAdds[0].activityUrl).toBe(kActivityUrl);
      expect(messageAdds[1].activityUrl).toBe(kActivityUrl);
      transport.dispose();
    });

    it("reads the page at write time, so one transport serves every page", async () => {
      const transport = makeLearnerTransport();
      await transport.sendUserMessage("on page one");
      live = { pageId: 2001, pageVisitId: "visit-2", hints: kHints };
      await transport.sendUserMessage("on page two");
      expect(messageAdds.map(d => [d.pageId, d.pageVisitId])).toEqual([[2000, "visit-1"], [2001, "visit-2"]]);
    });
  });

  describe("on the anonymous path", () => {
    it("stamps the run key and visit, and no offering", async () => {
      const transport = makeTransport();
      await transport.sendUserMessage("hi");
      transport.forwardLog({ interactive_id: "int-1", interactive_url: "u", action: "changed" });
      await flush();
      expect(messageAdds).toHaveLength(2);
      messageAdds.forEach(doc => {
        expect(doc).toMatchObject({ run_key: "run-key-123456", pageVisitId: "visit-1" });
        expect(doc).not.toHaveProperty("resource_link_id");
      });
      expect(messageAdds[1]).toMatchObject({ kind: "log", activityId: 9, pageId: 2000, activityUrl: kActivityUrl });
      expect(refPaths.length).toBeGreaterThan(0);
      refPaths.forEach(path => expect(path).toEqual(kAnonymousPath));
    });

    it("carries a read-back turn's activity and page", () => {
      const transport = makeTransport();
      const turns: ChatTurn[][] = [];
      transport.subscribe(t => turns.push(t), () => undefined);
      emitMessages([{ id: "u1", data: { kind: "user", text: "hi", activityId: 9, pageId: 2000 } }]);
      expect(turns[turns.length - 1][0]).toMatchObject({ activityId: 9, pageId: 2000 });
      transport.dispose();
    });

    it("drops an activity or page that is not a number", () => {
      const transport = makeTransport();
      const turns: ChatTurn[][] = [];
      transport.subscribe(t => turns.push(t), () => undefined);
      emitMessages([{ id: "u1", data: { kind: "user", text: "hi", activityId: "9", pageId: "2000" } }]);
      const [turn] = turns[turns.length - 1];
      expect(turn).not.toHaveProperty("activityId");
      expect(turn).not.toHaveProperty("pageId");
      transport.dispose();
    });
  });

  it.each([
    ["a learner", makeLearnerTransport, [
      "platform_id", "platform_user_id", "context_id", "resource_link_id",
    ]],
    ["an anonymous run", () => makeTransport(), ["run_key"]],
  ])("writes exactly the user doc fields for %s, never the page number hints", async (_, make, owner) => {
    const transport = make();
    await transport.sendUserMessage("what is this?");
    expect(messageAdds).toHaveLength(1);
    expect(Object.keys(messageAdds[0]).sort()).toEqual([
      "kind", "text", "createdAt", "activityUrl", "activityId", "pageId", "pageVisitId",
      "sequenceTitle", "activityTitle", "activityIndex", "activityCount", ...owner,
    ].sort());
    expect(messageAdds[0]).toMatchObject({
      kind: "user", text: "what is this?", createdAt: "SERVER_TS", sequenceTitle: "Seq", activityTitle: "Act",
      activityIndex: 1, activityCount: 3,
    });
  });

  it("never writes the parent", async () => {
    const transport = makeTransport();
    transport.subscribe(() => undefined, () => undefined);
    emitParentError({ code: "permission-denied", message: "denied" });
    await transport.sendUserMessage("hi");
    expect(messageAdds).toHaveLength(1);
    transport.dispose();
  });

  it("maps highlights, keeping valid labels only", () => {
    const transport = makeTransport();
    const turns: ChatTurn[][] = [];
    transport.subscribe(t => turns.push(t), () => undefined);
    emitMessages([
      { id: "a1", data: { kind: "assistant", userText: "look", highlights: [{ label: "Wind", op: "focus" }, { label: " " }] } },
      { id: "a2", data: { kind: "assistant", userText: "plain", highlights: [] } },
    ]);
    const [a1, a2] = turns[turns.length - 1];
    expect(a1.highlights).toEqual([{ label: "Wind", op: "focus" }]);
    expect(a2).not.toHaveProperty("highlights");
    transport.dispose();
  });

  it("shows a delivery notice as a system turn in the contract's wording", () => {
    const transport = makeTransport();
    const turns: ChatTurn[][] = [];
    transport.subscribe(t => turns.push(t), () => undefined);
    emitMessages([{ id: "n1", data: { kind: "delivery", notice: "unknown", resolved: true, resolution: "recovered", pageId: 2000 } }]);
    expect(turns[turns.length - 1]).toEqual([
      { id: "n1", sender: "system", text: noticeText("unknown", "recovered"), pageId: 2000 },
    ]);
    transport.dispose();
  });

  it("ends the wait on a resolved notice, but not on an unresolved one", () => {
    const transport = makeTransport();
    const statuses: ChatStatus[] = [];
    transport.subscribe(() => undefined, s => statuses.push(s.status));
    const user = { id: "u1", data: { kind: "user", text: "hi" } };
    emitMessages([user, { id: "n1", data: { kind: "delivery", notice: "unknown", resolved: false } }]);
    expect(statuses[statuses.length - 1]).toBe("generating");
    emitMessages([user, { id: "n1", data: { kind: "delivery", notice: "failed", resolved: true, resolution: "continued" } }]);
    expect(statuses[statuses.length - 1]).toBe("idle");
    transport.dispose();
  });

  it("marks a reply to an earlier log turn that lands after the student's message", () => {
    let turns: ChatTurn[] = [];
    const transport = makeTransport();
    transport.subscribe(t => { turns = t; }, () => undefined);
    const log = { id: "l1", data: { kind: "log" } };
    const user = { id: "u1", data: { kind: "user", text: "hi" } };
    emitMessages([log, user, { id: "a1", data: { kind: "assistant", userText: "about the log", sourceMessageId: "l1" } },
      { id: "a2", data: { kind: "assistant", userText: "hello", sourceMessageId: "u1" } }]);
    expect(turns.map(t => [t.id, !!t.answersEarlier])).toEqual([["u1", false], ["a1", true], ["a2", false]]);
    transport.dispose();
  });

  it("revives a stopped parent listener after the first send, with a fresh retry budget", async () => {
    jest.useFakeTimers();
    const transport = makeTransport();
    transport.subscribe(() => undefined, () => undefined);
    for (let attempt = 1; attempt <= kMaxResubscribeAttempts + 1; attempt++) {
      emitParentError({ code: "permission-denied", message: "denied" });
      jest.advanceTimersByTime(kResubscribeBaseMs * Math.pow(2, attempt - 1));
    }
    const attached = parentAttachCount;
    expect(parentSnapshotCb).toBeUndefined();
    await transport.sendUserMessage("hi");
    expect(parentAttachCount).toBe(attached + 1);
    emitParentError({ code: "permission-denied", message: "denied" });
    jest.advanceTimersByTime(kResubscribeBaseMs);
    expect(parentAttachCount).toBe(attached + 2);
    transport.dispose();
    jest.useRealTimers();
  });

  it("keeps waiting on the student's message when a reply to an earlier log turn lands after it", () => {
    jest.useFakeTimers();
    const transport = makeTransport();
    const states: ChatConversationState[] = [];
    transport.subscribe(() => undefined, s => states.push(s));
    const log = { id: "l1", data: { kind: "log" } };
    const user = { id: "u1", data: { kind: "user", text: "hi" } };
    emitMessages([log, user, { id: "a1", data: { kind: "assistant", userText: "about the log", sourceMessageId: "l1" } }]);
    expect(states[states.length - 1].status).toBe("generating");
    jest.advanceTimersByTime(kReplyTimeoutMs);
    expect(states[states.length - 1]).toMatchObject({ status: "error", errorCode: "CLIENT_TIMEOUT" });
    emitMessages([log, user,
      { id: "a1", data: { kind: "assistant", userText: "about the log", sourceMessageId: "l1" } },
      { id: "a2", data: { kind: "assistant", userText: "hello", sourceMessageId: "u1" } }]);
    expect(states[states.length - 1].status).toBe("idle");
    transport.dispose();
    jest.useRealTimers();
  });

  it("keeps waiting when a resolved notice about an earlier message lands after the student's new one", () => {
    const transport = makeTransport();
    const statuses: ChatStatus[] = [];
    transport.subscribe(() => undefined, s => statuses.push(s.status));
    const earlier = { id: "u0", data: { kind: "user", text: "first" } };
    const user = { id: "u1", data: { kind: "user", text: "second" } };
    emitMessages([earlier, user, { id: "n1", data: {
      kind: "delivery", notice: "failed", resolved: true, resolution: "continued", sourceMessageId: "u0",
    } }]);
    expect(statuses[statuses.length - 1]).toBe("generating");
    transport.dispose();
  });

  it("ends the closed turn's wait on a new session, but not the wait on a message queued behind it", () => {
    const transport = makeTransport();
    const statuses: ChatStatus[] = [];
    transport.subscribe(() => undefined, s => statuses.push(s.status));
    const first = { id: "u1", data: { kind: "user", text: "first" } };
    const closed = { id: "n1", data: { kind: "delivery", notice: "closed", resolved: false, sourceMessageId: "u1" } };
    const newSession = { id: "n2", data: { kind: "delivery", notice: "new_session", resolved: true } };
    emitMessages([first, closed, newSession]);
    expect(statuses[statuses.length - 1]).toBe("idle");
    const queued = { id: "u2", data: { kind: "user", text: "second" } };
    emitMessages([first, queued, closed, newSession]);
    expect(statuses[statuses.length - 1]).toBe("generating");
    transport.dispose();
  });

  describe("conversation state", () => {
    const delivery = (state: DeliveryState) => ({ id: "d1", messageId: "u1", state, code: "CODE" });
    const subscribe = (transport: FirestoreTransport) => {
      const states: ChatConversationState[] = [];
      transport.subscribe(() => undefined, s => states.push(s));
      return () => states[states.length - 1];
    };

    it("reports the parent's error code with status:error", () => {
      const transport = makeTransport();
      const last = subscribe(transport);
      emitParent({ status: "error", errorCode: "PROVIDER_ERROR" });
      expect(last()).toEqual({ status: "error", errorCode: "PROVIDER_ERROR", recoveryOffered: false });
      emitParent({ status: "error", errorCode: "provider error" });
      expect(last()).toEqual({ status: "error", recoveryOffered: false });
      transport.dispose();
    });

    it("reports a read error as CLIENT_READ_FAILED", () => {
      jest.useFakeTimers();
      const transport = makeTransport();
      const last = subscribe(transport);
      emitMessagesError({ code: "unavailable", message: "network" });
      expect(last()).toMatchObject({ status: "error", errorCode: "CLIENT_READ_FAILED" });
      transport.dispose();
      jest.useRealTimers();
    });

    it("reports a timeout with no delivery as CLIENT_TIMEOUT", () => {
      jest.useFakeTimers();
      const transport = makeTransport();
      const last = subscribe(transport);
      emitMessages([{ id: "u1", data: { kind: "user", text: "hi" } }]);
      jest.advanceTimersByTime(kReplyTimeoutMs);
      expect(last()).toEqual({ status: "error", errorCode: "CLIENT_TIMEOUT", recoveryOffered: false });
      transport.dispose();
      jest.useRealTimers();
    });

    it("does not offer recovery while the turn is generating, until the reply timeout", () => {
      jest.useFakeTimers();
      const transport = makeTransport();
      const last = subscribe(transport);
      emitMessages([{ id: "u1", data: { kind: "user", text: "hi" } }]);
      emitParent({ status: "generating", delivery: delivery("unknown") });
      expect(last()).toMatchObject({ status: "generating", recoveryOffered: false });
      jest.advanceTimersByTime(kReplyTimeoutMs);
      expect(last()).toMatchObject({ status: "error", recoveryOffered: true });
      transport.dispose();
      jest.useRealTimers();
    });

    it("offers recovery for a delivery with status:error", () => {
      const transport = makeTransport();
      const last = subscribe(transport);
      emitParent({ status: "error", errorCode: "PROVIDER_ERROR", delivery: delivery("retryable") });
      expect(last()).toEqual({
        status: "error", errorCode: "PROVIDER_ERROR", delivery: delivery("retryable"), recoveryOffered: true,
      });
      transport.dispose();
    });

    it("offers a closed session with status:idle", () => {
      const transport = makeTransport();
      const last = subscribe(transport);
      emitParent({ status: "idle", delivery: delivery("closed") });
      expect(last()).toEqual({ status: "idle", delivery: delivery("closed"), recoveryOffered: true });
      transport.dispose();
    });

    it.each(["retryable", "unknown", "blocked", "failed", "closed"] as DeliveryState[])(
      "round-trips the %s delivery state", state => {
        const transport = makeTransport();
        const last = subscribe(transport);
        emitParent({ status: "idle", delivery: { ...delivery(state), requestId: "r1" } });
        expect(last().delivery).toEqual({ ...delivery(state), requestId: "r1" });
        transport.dispose();
      });
  });

  describe("recover", () => {
    it("writes the control with the current delivery id", async () => {
      const transport = makeLearnerTransport();
      transport.subscribe(() => undefined, () => undefined);
      emitParent({ status: "error", delivery: { id: "d7", messageId: "u1", state: "unknown", code: "X" } });
      await transport.recover("retry");
      expect(messageAdds).toHaveLength(1);
      expect(messageAdds[0]).toMatchObject({ kind: "recovery", action: "retry", recoveryId: "d7", createdAt: "SERVER_TS" });
      transport.dispose();
    });

    it("refuses a mismatched action and a missing delivery", async () => {
      const transport = makeLearnerTransport();
      transport.subscribe(() => undefined, () => undefined);
      await expect(transport.recover("retry")).rejects.toThrow(kRecoveryUnavailable);
      emitParent({ status: "error", delivery: { id: "d7", messageId: "u1", state: "failed", code: "X" } });
      await expect(transport.recover("retry")).rejects.toThrow(kRecoveryUnavailable);
      expect(messageAdds).toHaveLength(0);
      transport.dispose();
    });

    it("continues past a blocked delivery", async () => {
      const transport = makeLearnerTransport();
      transport.subscribe(() => undefined, () => undefined);
      emitParent({ status: "error", delivery: { id: "d8", messageId: "u1", state: "blocked", code: "X" } });
      await transport.recover("continue");
      expect(messageAdds).toHaveLength(1);
      expect(messageAdds[0]).toMatchObject({ kind: "recovery", action: "continue", recoveryId: "d8" });
      transport.dispose();
    });

    it("revives a stopped parent listener, so the cleared delivery reaches the student", async () => {
      jest.useFakeTimers();
      const transport = makeLearnerTransport();
      const states: ChatConversationState[] = [];
      transport.subscribe(() => undefined, s => states.push(s));
      emitParent({ status: "error", delivery: { id: "d7", messageId: "u1", state: "unknown", code: "X" } });
      for (let attempt = 1; attempt <= kMaxResubscribeAttempts + 1; attempt++) {
        emitParentError({ code: "unavailable", message: "down" });
        jest.advanceTimersByTime(kResubscribeBaseMs * Math.pow(2, attempt - 1));
      }
      expect(parentSnapshotCb).toBeUndefined();
      await transport.recover("retry");
      emitParent({ status: "idle" });
      expect(states[states.length - 1].recoveryOffered).toBe(false);
      transport.dispose();
      jest.useRealTimers();
    });

    it("restarts the reply timeout for the pending message", async () => {
      jest.useFakeTimers();
      const transport = makeLearnerTransport();
      const statuses: ChatStatus[] = [];
      transport.subscribe(() => undefined, s => statuses.push(s.status));
      emitMessages([{ id: "u1", data: { kind: "user", text: "hi" } }]);
      jest.advanceTimersByTime(kReplyTimeoutMs);
      emitParent({ status: "generating", delivery: { id: "d7", messageId: "u1", state: "unknown", code: "X" } });
      expect(statuses[statuses.length - 1]).toBe("error");
      await transport.recover("retry");
      expect(statuses[statuses.length - 1]).toBe("generating");
      jest.advanceTimersByTime(kReplyTimeoutMs - 1);
      expect(statuses[statuses.length - 1]).toBe("generating");
      jest.advanceTimersByTime(1);
      expect(statuses[statuses.length - 1]).toBe("error");
      transport.dispose();
      jest.useRealTimers();
    });
  });

  it("refuses a send while the recovery row shows, but not while a turn is merely in progress", async () => {
    const transport = makeLearnerTransport();
    transport.subscribe(() => undefined, () => undefined);
    emitMessages([{ id: "u1", data: { kind: "user", text: "hi" } }]);
    emitParent({ status: "generating", delivery: { id: "d7", messageId: "u1", state: "unknown", code: "X" } });
    await transport.sendUserMessage("still thinking?");
    emitParent({ status: "error", delivery: { id: "d7", messageId: "u1", state: "unknown", code: "X" } });
    await expect(transport.sendUserMessage("hello?")).rejects.toThrow(kSendWhileRecoveryOffered);
    expect(messageAdds).toHaveLength(1);
    transport.dispose();
  });

  it("reports the live page and visit to the log forwarder", () => {
    const transport = makeTransport();
    expect(transport.currentPageId()).toBe(2000);
    expect(transport.currentPageVisitId()).toBe("visit-1");
    live = { pageId: 2001, pageVisitId: "visit-2", hints: kHints };
    expect(transport.currentPageId()).toBe(2001);
    expect(transport.currentPageVisitId()).toBe("visit-2");
  });

  it("forwards a log stamped with the page it was queued on", async () => {
    const transport = makeTransport();
    live = { pageId: 2001, pageVisitId: "visit-2", hints: kHints };
    transport.forwardLog({
      interactive_id: "int-1", interactive_url: "https://wildfire.concord.org/", action: "changed", value: 2,
      data: { a: 1 }, pageId: 2000, pageVisitId: "visit-1",
    });
    await flush();
    expect(messageAdds).toHaveLength(1);
    expect(messageAdds[0]).toMatchObject({
      kind: "log", interactive_id: "int-1", pageId: 2000, pageVisitId: "visit-1", run_key: "run-key-123456",
    });
  });

  // The subscription stays alive while the panel is closed (the launcher's pending dot needs it), so
  // the log sink must be driven separately — a closed panel that forwarded logs billed a tutor turn
  // per interactive log for a conversation nobody was reading.
  it("registers as the log sink only when forwarding is explicitly enabled", async () => {
    const { getChatLogSink } = jest.requireActual("./chat-log-forwarder");
    const transport = makeTransport();
    transport.subscribe(() => undefined, () => undefined);
    expect(getChatLogSink()).toBeNull();

    transport.setLogForwarding(true);
    expect(getChatLogSink()).toBe(transport);

    transport.setLogForwarding(false);
    expect(getChatLogSink()).toBeNull();
    transport.dispose();
  });

  describe("delivery receipts", () => {
    // An activity and page unlike the transport's and the live ones, so a receipt shows whose it carries.
    const user = { id: "u1", data: { kind: "user", text: "hi", activityId: 10, pageId: 3000, pageVisitId: "visit-1" } };
    const reply = (extra: any = {}) =>
      ({ id: "a1", data: { kind: "assistant", userText: "hello", sourceMessageId: "u1", needsReservation: true, ...extra } });
    const receipt = (id: string, status: string, extra: any = {}) =>
      ({ id, data: { kind: "receipt", sourceMessageId: "a1", component: "message", stepId: "", status, ...extra } });
    const receipts = () => messageAdds.filter(d => d.kind === "receipt");
    const statuses = () => receipts().map(d => d.status);

    let turns: ChatTurn[][];
    let states: ChatConversationState[];
    const lastTurns = () => turns[turns.length - 1];
    // Lets the lock checks that precede a receipt about another page visit resolve.
    const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
    const lastStatus = () => states[states.length - 1].status;
    const open = () => { live = { ...live, panelOpen: true }; };
    const subscribe = (transport: FirestoreTransport) => {
      turns = []; states = [];
      transport.subscribe(t => turns.push(t), st => states.push(st));
    };

    it("shows a reply without needsReservation with no receipt", () => {
      const transport = makeLearnerTransport();
      subscribe(transport);
      emitMessages([user, reply({ needsReservation: undefined })]);
      expect(lastTurns().map(t => t.id)).toEqual(["u1", "a1"]);
      expect(lastTurns()[1].quiet).toBeUndefined();
      expect(receipts()).toHaveLength(0);
      transport.dispose();
    });

    it("reserves a reply in the open panel and shows it once the reservation is granted", () => {
      open();
      const transport = makeLearnerTransport();
      subscribe(transport);
      emitMessages([user, reply()]);
      expect(lastTurns().map(t => t.id)).toEqual(["u1"]);
      expect(receipts()).toEqual([{
        kind: "receipt", createdAt: "SERVER_TS", sourceMessageId: "a1", component: "message", stepId: "",
        status: "reserved", pageVisitId: "visit-1", activityId: 10, pageId: 3000, ...kLearnerOwner,
      }]);
      emitMessages([user, reply(), receipt("r1", "reserved")]);
      expect(lastTurns().map(t => t.id)).toEqual(["u1"]);
      emitMessages([user, reply(), receipt("r1", "reserved", { mayPresent: true })]);
      expect(lastTurns().map(t => t.id)).toEqual(["u1", "a1"]);
      expect(lastTurns()[1].quiet).toBeUndefined();
      emitMessages([user, reply(), receipt("r1", "reserved", { mayPresent: true }), receipt("r2", "rendered")]);
      expect(statuses()).toEqual(["reserved", "rendered"]);
      transport.dispose();
      expect(statuses()).toEqual(["reserved", "rendered"]);
    });

    it("shows a refused reply as a quiet turn and writes nothing more", () => {
      open();
      const transport = makeLearnerTransport();
      subscribe(transport);
      emitMessages([user, reply()]);
      emitMessages([user, reply(), receipt("r1", "reserved", { mayPresent: false })]);
      expect(lastTurns()[1]).toMatchObject({ id: "a1", quiet: true });
      transport.dispose();
      expect(statuses()).toEqual(["reserved"]);
    });

    it("reserves a reply that arrives after its visit ended on that visit, then writes stale once granted", async () => {
      live = { ...live, pageVisitId: "visit-2" };
      const transport = makeLearnerTransport();
      subscribe(transport);
      emitMessages([user, reply()]);
      await settle();
      expect(statuses()).toEqual(["reserved"]);
      expect(receipts()[0]).toMatchObject({ pageVisitId: "visit-1", activityId: 10, pageId: 3000 });
      expect(lastTurns()[1]).toMatchObject({ id: "a1", quiet: true });
      emitMessages([user, reply(), receipt("a1-reserved", "reserved")]);
      expect(statuses()).toEqual(["reserved"]);
      emitMessages([user, reply(), receipt("a1-reserved", "reserved", { mayPresent: true })]);
      expect(statuses()).toEqual(["reserved", "stale"]);
      expect(receipts()[1]).toMatchObject({ pageVisitId: "visit-1", activityId: 10, pageId: 3000 });
      expect(lastTurns()[1]).toMatchObject({ id: "a1", quiet: true });
      transport.dispose();
    });

    it("writes nothing more for a late reservation that is refused", async () => {
      live = { ...live, pageVisitId: "visit-2" };
      const transport = makeLearnerTransport();
      subscribe(transport);
      emitMessages([user, reply()]);
      await settle();
      emitMessages([user, reply(), receipt("a1-reserved", "reserved", { mayPresent: false })]);
      await settle();
      expect(statuses()).toEqual(["reserved"]);
      transport.dispose();
      expect(statuses()).toEqual(["reserved"]);
    });

    it("writes stale, bound to the turn's own visit, once a reservation on an earlier visit is granted", async () => {
      open();
      live = { ...live, pageVisitId: "visit-2" };
      const transport = makeLearnerTransport();
      subscribe(transport);
      emitMessages([user, reply(), receipt("r1", "reserved")]);
      await settle();
      expect(receipts()).toHaveLength(0);
      expect(lastTurns()[1]).toMatchObject({ id: "a1", quiet: true });
      emitMessages([user, reply(), receipt("r1", "reserved", { mayPresent: true })]);
      expect(statuses()).toEqual(["stale"]);
      expect(receipts()[0]).toMatchObject({ pageVisitId: "visit-1", activityId: 10, pageId: 3000 });
      transport.dispose();
    });

    it("writes stale only once granted when the page visit changes after reserving", () => {
      open();
      const transport = makeLearnerTransport();
      subscribe(transport);
      emitMessages([user, reply()]);
      live = { ...live, pageVisitId: "visit-2" };
      transport.presentationChanged();
      expect(statuses()).toEqual(["reserved"]);
      expect(lastTurns()[1]).toMatchObject({ id: "a1", quiet: true });
      emitMessages([user, reply(), receipt("a1-reserved", "reserved", { mayPresent: true })]);
      expect(statuses()).toEqual(["reserved", "stale"]);
      transport.dispose();
      expect(statuses()).toEqual(["reserved", "stale"]);
    });

    it("writes unavailable only once granted when the panel closes after reserving", () => {
      open();
      const transport = makeLearnerTransport();
      subscribe(transport);
      emitMessages([user, reply()]);
      live = { ...live, panelOpen: false };
      transport.presentationChanged();
      expect(statuses()).toEqual(["reserved"]);
      emitMessages([user, reply(), receipt("a1-reserved", "reserved", { mayPresent: true })]);
      expect(statuses()).toEqual(["reserved", "unavailable"]);
      expect(lastTurns()[1]).toMatchObject({ id: "a1", quiet: true });
      expect(lastStatus()).toBe("idle");
      transport.dispose();
    });

    it("shows a reply whose panel reopens before the reservation is answered", () => {
      open();
      const transport = makeLearnerTransport();
      subscribe(transport);
      emitMessages([user, reply()]);
      live = { ...live, panelOpen: false };
      transport.presentationChanged();
      open();
      transport.presentationChanged();
      emitMessages([user, reply(), receipt("a1-reserved", "reserved", { mayPresent: true })]);
      expect(statuses()).toEqual(["reserved", "rendered"]);
      expect(lastTurns()[1].quiet).toBeUndefined();
      transport.dispose();
    });

    it("writes unavailable for a grant that arrives after the panel closed, before it was told", () => {
      open();
      const transport = makeLearnerTransport();
      subscribe(transport);
      emitMessages([user, reply()]);
      live = { ...live, panelOpen: false };
      emitMessages([user, reply(), receipt("r1", "reserved", { mayPresent: true })]);
      expect(statuses()).toEqual(["reserved", "unavailable"]);
      expect(lastTurns()[1]).toMatchObject({ id: "a1", quiet: true });
      transport.dispose();
    });

    it("gives up a reservation with no answer after the reply timeout, and writes unavailable once granted", () => {
      jest.useFakeTimers();
      open();
      const transport = makeLearnerTransport();
      subscribe(transport);
      emitMessages([user, reply()]);
      jest.advanceTimersByTime(kReplyTimeoutMs - 1);
      expect(lastStatus()).toBe("generating");
      jest.advanceTimersByTime(1);
      expect(statuses()).toEqual(["reserved"]);
      expect(lastTurns()[1]).toMatchObject({ id: "a1", quiet: true });
      expect(lastStatus()).toBe("idle");
      emitMessages([user, reply(), receipt("a1-reserved", "reserved", { mayPresent: true })]);
      expect(statuses()).toEqual(["reserved", "unavailable"]);
      expect(lastTurns()[1]).toMatchObject({ id: "a1", quiet: true });
      transport.dispose();
      jest.useRealTimers();
    });

    it("does not give up a reservation granted before the reply timeout", () => {
      jest.useFakeTimers();
      open();
      const transport = makeLearnerTransport();
      subscribe(transport);
      emitMessages([user, reply()]);
      emitMessages([user, reply(), receipt("r1", "reserved", { mayPresent: true })]);
      jest.advanceTimersByTime(kReplyTimeoutMs);
      expect(statuses()).toEqual(["reserved", "rendered"]);
      transport.dispose();
      jest.useRealTimers();
    });

    it("waits to reserve a reply that arrives while the panel is closed until it opens", () => {
      const transport = makeLearnerTransport();
      subscribe(transport);
      emitMessages([user, reply()]);
      expect(receipts()).toHaveLength(0);
      expect(lastTurns().map(t => t.id)).toEqual(["u1"]);
      expect(lastStatus()).toBe("generating");
      open();
      transport.presentationChanged();
      expect(statuses()).toEqual(["reserved"]);
      transport.dispose();
    });

    describe("a reply waiting", () => {
      const waiting = () => states[states.length - 1].replyWaiting;

      it("is reported while a held reply on the current visit is not yet reserved", () => {
        const transport = makeLearnerTransport();
        subscribe(transport);
        emitMessages([user]);
        expect(waiting()).toBeUndefined();
        emitMessages([user, reply()]);
        expect(waiting()).toBe(true);
        open();
        transport.presentationChanged();
        expect(statuses()).toEqual(["reserved"]);
        emitMessages([user, reply(), receipt("a1-reserved", "reserved")]);
        expect(waiting()).toBeUndefined();
        transport.dispose();
      });

      it("ends when the held reply turns quiet after a page change", () => {
        const transport = makeLearnerTransport();
        subscribe(transport);
        emitMessages([user, reply()]);
        expect(waiting()).toBe(true);
        live = { ...live, pageVisitId: "visit-2" };
        transport.presentationChanged();
        expect(waiting()).toBeUndefined();
        expect(lastTurns()[1]).toMatchObject({ id: "a1", quiet: true });
        transport.dispose();
      });

      it("is never reported for a reply that needs no reservation", () => {
        const transport = makeLearnerTransport();
        subscribe(transport);
        emitMessages([user]);
        emitMessages([user, reply({ needsReservation: undefined })]);
        expect(lastTurns().map(t => t.id)).toEqual(["u1", "a1"]);
        expect(states.some(st => st.replyWaiting)).toBe(false);
        transport.dispose();
      });
    });

    it("holds a reply to a log-started turn without the typing indicator", () => {
      const log = { id: "l1", data: { kind: "log", activityId: 10, pageId: 3000, pageVisitId: "visit-1" } };
      const transport = makeLearnerTransport();
      subscribe(transport);
      emitMessages([log, reply({ sourceMessageId: "l1" })]);
      expect(lastTurns()).toEqual([]);
      expect(lastStatus()).toBe("idle");
      open();
      transport.presentationChanged();
      expect(statuses()).toEqual(["reserved"]);
      expect(lastStatus()).toBe("idle");
      transport.dispose();
    });

    it("keeps the typing indicator for a held reply whose turn took in the student's message and a later log", () => {
      const log = { id: "l1", data: { kind: "log", activityId: 10, pageId: 3000, pageVisitId: "visit-1" } };
      open();
      const transport = makeLearnerTransport();
      subscribe(transport);
      emitMessages([user, log, reply({ sourceMessageId: "l1" })]);
      expect(statuses()).toEqual(["reserved"]);
      expect(lastStatus()).toBe("generating");
      emitMessages([user, log, reply({ sourceMessageId: "l1" }), receipt("r1", "reserved", { mayPresent: true })]);
      expect(lastTurns()[1]).toMatchObject({ id: "a1" });
      expect(lastStatus()).toBe("idle");
      transport.dispose();
    });

    it("holds a reply to a log turn after an answered message without the typing indicator", () => {
      const answeredReply = { id: "a0", data: { kind: "assistant", userText: "earlier", sourceMessageId: "u1" } };
      const log = { id: "l1", data: { kind: "log", activityId: 10, pageId: 3000, pageVisitId: "visit-1" } };
      open();
      const transport = makeLearnerTransport();
      subscribe(transport);
      emitMessages([user, answeredReply, log, reply({ sourceMessageId: "l1" })]);
      expect(statuses()).toEqual(["reserved"]);
      expect(lastStatus()).toBe("idle");
      transport.dispose();
    });

    it("writes nothing on unsubscribe for a reservation still waiting for its answer", () => {
      open();
      const transport = makeLearnerTransport();
      subscribe(transport);
      emitMessages([user, reply()]);
      transport.dispose();
      expect(statuses()).toEqual(["reserved"]);
    });

    it("writes no receipt when a subscriber disposes the transport while it handles the turns", () => {
      open();
      const transport = makeLearnerTransport();
      turns = []; states = [];
      transport.subscribe(t => {
        turns.push(t);
        if (t.length) transport.dispose();
      }, st => states.push(st));
      emitMessages([user, reply()]);
      expect(receipts()).toHaveLength(0);
    });

    it("shows a historyOnly reply quietly and never reserves it", () => {
      open();
      const transport = makeLearnerTransport();
      subscribe(transport);
      emitMessages([user, reply({ historyOnly: true })]);
      expect(lastTurns()[1]).toMatchObject({ id: "a1", quiet: true });
      expect(receipts()).toHaveLength(0);
      transport.dispose();
    });

    it.each([false, true])("ends the wait on a silent reply with no receipt (panel open: %s)", panelOpen => {
      live = { ...live, panelOpen };
      const transport = makeLearnerTransport();
      subscribe(transport);
      emitMessages([user]);
      expect(lastStatus()).toBe("generating");
      emitMessages([user, reply({ userText: null })]);
      expect(lastStatus()).toBe("idle");
      expect(lastTurns().map(t => t.id)).toEqual(["u1"]);
      transport.dispose();
      expect(receipts()).toHaveLength(0);
    });

    it("writes unknown for a granted reservation found on load and shows the reply quietly", async () => {
      open();
      const transport = makeLearnerTransport();
      subscribe(transport);
      emitMessages([user, reply(), receipt("r1", "reserved", { mayPresent: true })]);
      await settle();
      expect(statuses()).toEqual(["unknown"]);
      expect(lastTurns()[1]).toMatchObject({ id: "a1", quiet: true });
      transport.dispose();
    });

    it("ends the wait for a reservation found on load still waiting, and writes stale once granted", async () => {
      open();
      live = { ...live, pageVisitId: "visit-2" };
      const transport = makeLearnerTransport();
      subscribe(transport);
      emitMessages([user, reply(), receipt("r1", "reserved")]);
      await settle();
      expect(receipts()).toHaveLength(0);
      expect(lastTurns()[1]).toMatchObject({ id: "a1", quiet: true });
      expect(lastStatus()).toBe("idle");
      emitMessages([user, reply(), receipt("r1", "reserved", { mayPresent: true })]);
      expect(statuses()).toEqual(["stale"]);
      transport.dispose();
      expect(statuses()).toEqual(["stale"]);
    });

    it("shows the reply quietly and ends the wait when the reserved write is rejected", async () => {
      const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
      rejectAdd = doc => doc.kind === "receipt" && doc.status === "reserved";
      open();
      const transport = makeLearnerTransport();
      subscribe(transport);
      emitMessages([user, reply()]);
      expect(lastStatus()).toBe("generating");
      await flush();
      expect(lastTurns()[1]).toMatchObject({ id: "a1", quiet: true });
      expect(lastStatus()).toBe("idle");
      transport.dispose();
      expect(receipts()).toHaveLength(0);
      warn.mockRestore();
    });

    it("writes a reply's reservation and its final receipt at their fixed ids", async () => {
      open();
      const transport = makeLearnerTransport();
      subscribe(transport);
      emitMessages([user, reply()]);
      emitMessages([user, reply(), receipt("a1-reserved", "reserved", { mayPresent: true })]);
      await flush();
      expect(statuses()).toEqual(["reserved", "rendered"]);
      expect(messageSetIds).toEqual(["a1-reserved", "a1-final"]);
      transport.dispose();
    });

    it("follows another tab's reservation of a late reply when its own is refused at the same id", async () => {
      jest.useFakeTimers();
      const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
      messageSetIds.push("a1-reserved");
      live = { ...live, pageVisitId: "visit-2" };
      const transport = makeLearnerTransport();
      subscribe(transport);
      emitMessages([user, reply()]);
      await settle();
      await settle();
      expect(receipts()).toHaveLength(0);
      emitMessages([user, reply(), receipt("a1-reserved", "reserved")]);
      await settle();
      jest.advanceTimersByTime(kVisitEndSettleMs);
      expect(warn).not.toHaveBeenCalled();
      emitMessages([user, reply(), receipt("a1-reserved", "reserved", { mayPresent: true })]);
      expect(statuses()).toEqual(["stale"]);
      transport.dispose();
      warn.mockRestore();
      jest.useRealTimers();
    });

    it("takes a refused final receipt as already recorded when another tab's final arrives", async () => {
      jest.useFakeTimers();
      const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
      messageSetIds.push("a1-final");
      live = { ...live, pageVisitId: "visit-2" };
      const transport = makeLearnerTransport();
      subscribe(transport);
      emitMessages([user, reply(), receipt("r1", "reserved", { mayPresent: true })]);
      await settle();
      await settle();
      expect(receipts()).toHaveLength(0);
      emitMessages([user, reply(), receipt("r1", "reserved", { mayPresent: true }), receipt("a1-final", "unknown")]);
      jest.advanceTimersByTime(kVisitEndSettleMs);
      expect(warn).not.toHaveBeenCalled();
      transport.dispose();
      warn.mockRestore();
      jest.useRealTimers();
    });

    it("reports a refused final receipt when no final for the reply arrives", async () => {
      jest.useFakeTimers();
      const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
      rejectAdd = doc => doc.kind === "receipt" && doc.status === "unknown";
      live = { ...live, pageVisitId: "visit-2" };
      const transport = makeLearnerTransport();
      subscribe(transport);
      emitMessages([user, reply(), receipt("r1", "reserved", { mayPresent: true })]);
      await settle();
      await settle();
      expect(statuses()).toEqual([]);
      expect(warn).not.toHaveBeenCalled();
      jest.advanceTimersByTime(kVisitEndSettleMs);
      expect(warn).toHaveBeenCalledWith("[chat] unknown receipt failed:", "Missing or insufficient permissions.");
      transport.dispose();
      warn.mockRestore();
      jest.useRealTimers();
    });

    describe("with another tab on the conversation", () => {
      let locks: FakeLockManager;
      beforeEach(() => { locks = installFakeLocks(); });
      afterEach(() => { removeFakeLocks(); jest.useRealTimers(); });

      it("leaves a reply to the other tab while it holds the visit, then decides once it ends", async () => {
        jest.useFakeTimers();
        const releaseOther = holdVisitLock("visit-1");
        await settle();
        open();
        live = { ...live, pageVisitId: "visit-2" };
        const transport = makeLearnerTransport();
        subscribe(transport);
        emitMessages([user, reply(), receipt("r1", "reserved")]);
        await settle();
        expect(receipts()).toHaveLength(0);
        expect(lastTurns()[1]).toMatchObject({ id: "a1", quiet: true });
        releaseOther();
        await settle();
        expect(receipts()).toHaveLength(0);
        jest.advanceTimersByTime(kVisitEndSettleMs);
        await settle();
        expect(receipts()).toHaveLength(0);
        emitMessages([user, reply(), receipt("r1", "reserved", { mayPresent: true })]);
        expect(statuses()).toEqual(["stale"]);
        transport.dispose();
      });

      it("leaves a late reply's reservation to the other tab while it holds the visit", async () => {
        jest.useFakeTimers();
        const releaseOther = holdVisitLock("visit-1");
        await settle();
        live = { ...live, pageVisitId: "visit-2" };
        const transport = makeLearnerTransport();
        subscribe(transport);
        emitMessages([user, reply()]);
        await settle();
        expect(receipts()).toHaveLength(0);
        releaseOther();
        await settle();
        jest.advanceTimersByTime(kVisitEndSettleMs);
        await settle();
        expect(statuses()).toEqual(["reserved"]);
        expect(receipts()[0]).toMatchObject({ pageVisitId: "visit-1" });
        transport.dispose();
      });

      it("does not reserve a late reply the other tab reserved as its visit ended", async () => {
        jest.useFakeTimers();
        const releaseOther = holdVisitLock("visit-1");
        await settle();
        live = { ...live, pageVisitId: "visit-2" };
        const transport = makeLearnerTransport();
        subscribe(transport);
        emitMessages([user, reply()]);
        await settle();
        const query = locks.query.bind(locks);
        const answers: Array<(value: { held: { name: string }[] }) => void> = [];
        locks.query = () => new Promise(resolve => { answers.push(resolve); });
        releaseOther();
        await settle();
        jest.advanceTimersByTime(kVisitEndSettleMs);
        await settle();
        expect(answers).toHaveLength(1);
        emitMessages([user, reply(), receipt("a1-reserved", "reserved")]);
        locks.query = query;
        answers.forEach(answer => answer({ held: [] }));
        await settle();
        expect(receipts()).toHaveLength(0);
        transport.dispose();
      });

      it("writes nothing when the other tab's own receipt lands as its visit ends", async () => {
        jest.useFakeTimers();
        const releaseOther = holdVisitLock("visit-1");
        await settle();
        live = { ...live, pageVisitId: "visit-2" };
        const transport = makeLearnerTransport();
        subscribe(transport);
        emitMessages([user, reply(), receipt("r1", "reserved")]);
        await settle();
        releaseOther();
        await settle();
        emitMessages([user, reply(), receipt("r1", "reserved"), receipt("r2", "stale")]);
        jest.advanceTimersByTime(kVisitEndSettleMs);
        await settle();
        expect(receipts()).toHaveLength(0);
        transport.dispose();
      });

      it("writes nothing for a snapshot that lands while the other tab's visit is settling", async () => {
        jest.useFakeTimers();
        const releaseOther = holdVisitLock("visit-1");
        await settle();
        live = { ...live, pageVisitId: "visit-2" };
        const transport = makeLearnerTransport();
        subscribe(transport);
        emitMessages([user, reply(), receipt("r1", "reserved")]);
        await settle();
        releaseOther();
        await settle();
        emitMessages([user, reply(), receipt("r1", "reserved")]);
        await settle();
        expect(receipts()).toHaveLength(0);
        jest.advanceTimersByTime(kVisitEndSettleMs);
        await settle();
        emitMessages([user, reply(), receipt("r1", "reserved", { mayPresent: true })]);
        expect(statuses()).toEqual(["stale"]);
        transport.dispose();
      });

      it("writes nothing when the other tab's visit starts settling during the lock check", async () => {
        jest.useFakeTimers();
        const releaseOther = holdVisitLock("visit-1");
        await settle();
        live = { ...live, pageVisitId: "visit-2" };
        const transport = makeLearnerTransport();
        subscribe(transport);
        emitMessages([user, reply(), receipt("r1", "reserved")]);
        await settle();
        const query = locks.query.bind(locks);
        let answerQuery: (value: { held: { name: string }[] }) => void = () => undefined;
        locks.query = () => new Promise(resolve => { answerQuery = resolve; });
        emitMessages([user, reply(), receipt("r1", "reserved")]);
        releaseOther();
        await settle();
        answerQuery({ held: [] });
        await settle();
        expect(receipts()).toHaveLength(0);
        locks.query = query;
        jest.advanceTimersByTime(kVisitEndSettleMs);
        await settle();
        emitMessages([user, reply(), receipt("r1", "reserved", { mayPresent: true })]);
        expect(statuses()).toEqual(["stale"]);
        transport.dispose();
      });

      it("writes unknown, not stale, when the grant arrives during the lock check", async () => {
        live = { ...live, pageVisitId: "visit-2" };
        const transport = makeLearnerTransport();
        subscribe(transport);
        const answers: Array<(value: { held: { name: string }[] }) => void> = [];
        const query = locks.query.bind(locks);
        locks.query = () => new Promise(resolve => { answers.push(resolve); });
        emitMessages([user, reply(), receipt("r1", "reserved")]);
        emitMessages([user, reply(), receipt("r1", "reserved", { mayPresent: true })]);
        locks.query = query;
        expect(answers).toHaveLength(2);
        answers[0]({ held: [] });
        await settle();
        answers[1]({ held: [] });
        await settle();
        expect(statuses()).toEqual(["unknown"]);
        transport.dispose();
      });

      it("writes nothing for a lock check that ends after a dispose and a new subscribe", async () => {
        live = { ...live, pageVisitId: "visit-2" };
        const transport = makeLearnerTransport();
        subscribe(transport);
        let answerQuery: (value: { held: { name: string }[] }) => void = () => undefined;
        const query = locks.query.bind(locks);
        locks.query = () => new Promise(resolve => { answerQuery = resolve; });
        emitMessages([user, reply(), receipt("r1", "reserved")]);
        locks.query = query;
        transport.dispose();
        subscribe(transport);
        answerQuery({ held: [] });
        await settle();
        expect(receipts()).toHaveLength(0);
        transport.dispose();
      });

      it("keeps a reply quiet here when the other tab renders it", async () => {
        const releaseOther = holdVisitLock("visit-1");
        await settle();
        open();
        live = { ...live, pageVisitId: "visit-2" };
        const transport = makeLearnerTransport();
        subscribe(transport);
        emitMessages([user, reply(), receipt("r1", "reserved", { mayPresent: true })]);
        await settle();
        expect(lastTurns()[1]).toMatchObject({ id: "a1", quiet: true });
        emitMessages([user, reply(), receipt("r1", "reserved", { mayPresent: true }), receipt("r2", "rendered")]);
        expect(lastTurns()[1]).toMatchObject({ id: "a1", quiet: true });
        transport.dispose();
        releaseOther();
      });

      it("writes at once for a visit no tab holds", async () => {
        live = { ...live, pageVisitId: "visit-2" };
        const transport = makeLearnerTransport();
        subscribe(transport);
        emitMessages([user, reply(), receipt("r1", "reserved", { mayPresent: true })]);
        await settle();
        expect(statuses()).toEqual(["unknown"]);
        transport.dispose();
      });

      it("leaves an unknown receipt to the other tab while it holds the visit", async () => {
        jest.useFakeTimers();
        const releaseOther = holdVisitLock("visit-1");
        await settle();
        live = { ...live, pageVisitId: "visit-2" };
        const transport = makeLearnerTransport();
        subscribe(transport);
        emitMessages([user, reply(), receipt("r1", "reserved", { mayPresent: true })]);
        await settle();
        expect(receipts()).toHaveLength(0);
        releaseOther();
        await settle();
        jest.advanceTimersByTime(kVisitEndSettleMs);
        await settle();
        expect(statuses()).toEqual(["unknown"]);
        transport.dispose();
      });

      it("stops waiting on the other tab when disposed", async () => {
        jest.useFakeTimers();
        const releaseOther = holdVisitLock("visit-1");
        await settle();
        live = { ...live, pageVisitId: "visit-2" };
        const transport = makeLearnerTransport();
        subscribe(transport);
        emitMessages([user, reply(), receipt("r1", "reserved")]);
        await settle();
        expect(locks.isWaiting("ap-chat-visit-visit-1")).toBe(true);
        transport.dispose();
        await settle();
        expect(locks.isWaiting("ap-chat-visit-visit-1")).toBe(false);
        releaseOther();
        await settle();
        jest.advanceTimersByTime(kVisitEndSettleMs);
        await settle();
        expect(receipts()).toHaveLength(0);
      });

      it("waits on the other tab again when subscribed after a dispose", async () => {
        jest.useFakeTimers();
        const releaseOther = holdVisitLock("visit-1");
        await settle();
        live = { ...live, pageVisitId: "visit-2" };
        const transport = makeLearnerTransport();
        subscribe(transport);
        emitMessages([user, reply(), receipt("r1", "reserved")]);
        await settle();
        transport.dispose();
        subscribe(transport);
        emitMessages([user, reply(), receipt("r1", "reserved")]);
        await settle();
        expect(receipts()).toHaveLength(0);
        releaseOther();
        await settle();
        jest.advanceTimersByTime(kVisitEndSettleMs);
        await settle();
        emitMessages([user, reply(), receipt("r1", "reserved", { mayPresent: true })]);
        expect(statuses()).toEqual(["stale"]);
        transport.dispose();
      });

      it("decides at once for this tab's own earlier visit, though its lock is not yet released", async () => {
        const releaseOwn = holdVisitLock("visit-1");
        await settle();
        const transport = makeLearnerTransport();
        subscribe(transport);
        emitMessages([user]);
        live = { ...live, pageVisitId: "visit-2" };
        emitMessages([user, reply(), receipt("r1", "reserved")]);
        await settle();
        emitMessages([user, reply(), receipt("r1", "reserved", { mayPresent: true })]);
        expect(statuses()).toEqual(["stale"]);
        transport.dispose();
        releaseOwn();
      });
    });

    it("shows a rendered reply found on load with no new receipt", () => {
      open();
      const transport = makeLearnerTransport();
      subscribe(transport);
      emitMessages([user, reply(), receipt("r1", "reserved", { mayPresent: true }), receipt("r2", "rendered")]);
      expect(lastTurns()[1].id).toBe("a1");
      expect(lastTurns()[1].quiet).toBeUndefined();
      transport.dispose();
      expect(receipts()).toHaveLength(0);
    });

    it("writes no receipt for a reply whose source carries no page visit, and shows it quietly", () => {
      open();
      const transport = makeLearnerTransport();
      subscribe(transport);
      emitMessages([{ id: "u1", data: { kind: "user", text: "hi" } }, reply()]);
      expect(receipts()).toHaveLength(0);
      expect(lastTurns()[1]).toMatchObject({ id: "a1", quiet: true });
      transport.dispose();
      expect(receipts()).toHaveLength(0);
    });

    it("never binds a receipt to the current visit when the turn's own is missing", () => {
      open();
      const transport = makeLearnerTransport();
      subscribe(transport);
      emitMessages([
        { id: "u1", data: { kind: "user", text: "hi" } }, reply(), receipt("r1", "reserved", { mayPresent: true }),
      ]);
      expect(receipts()).toHaveLength(0);
      expect(lastTurns()[1]).toMatchObject({ id: "a1", quiet: true });
      transport.dispose();
      expect(receipts()).toHaveLength(0);
    });

    it("writes a receipt once across snapshots that arrive before it lands", () => {
      open();
      const transport = makeLearnerTransport();
      subscribe(transport);
      emitMessages([user, reply()]);
      emitMessages([user, reply()]);
      transport.presentationChanged();
      expect(statuses()).toEqual(["reserved"]);
      transport.dispose();
    });

    it("ends the reply timeout on a held reply and stays generating until it is shown", () => {
      jest.useFakeTimers();
      open();
      const transport = makeLearnerTransport();
      subscribe(transport);
      emitMessages([user]);
      jest.advanceTimersByTime(kReplyTimeoutMs / 2);
      emitMessages([user, reply()]);
      jest.advanceTimersByTime(kReplyTimeoutMs - 1);
      expect(lastStatus()).toBe("generating");
      expect(states[states.length - 1].errorCode).toBeUndefined();
      emitMessages([user, reply(), receipt("r1", "reserved", { mayPresent: true })]);
      expect(lastStatus()).toBe("idle");
      transport.dispose();
      jest.useRealTimers();
    });

    describe("presented replies", () => {
      const kDirective = {
        label: "Press Start", interactiveId: "wild", targetId: "start", directiveId: "d1",
        basis: { stateEpoch: "e1", stateCursor: "2" }, order: 0,
      };
      const kVisit = { pageVisitId: "visit-1", activityId: 10, pageId: 3000 };
      let presented: any[];
      const watch = (transport: FirestoreTransport) => {
        presented = [];
        return transport.onReplyPresented(r => presented.push({ ...r, rendered: statuses().includes("rendered") }));
      };

      it("presents a reply without needsReservation once, when it arrives after the history", () => {
        const transport = makeLearnerTransport();
        subscribe(transport);
        watch(transport);
        emitMessages([user]);
        const arrived = reply({ needsReservation: undefined, highlights: [kDirective] });
        emitMessages([user, arrived]);
        emitMessages([user, arrived]);
        expect(presented).toEqual([{
          replyId: "a1", visit: kVisit, needsReservation: false, rendered: false,
          directives: [{ kind: "highlight", highlight: kDirective }],
        }]);
        transport.dispose();
      });

      it("never presents a reply whose source carries no page visit", () => {
        const transport = makeLearnerTransport();
        subscribe(transport);
        watch(transport);
        const noVisit = { id: "u1", data: { kind: "user", text: "hi", activityId: 10, pageId: 3000 } };
        emitMessages([noVisit]);
        emitMessages([noVisit, reply({ needsReservation: undefined, highlights: [kDirective] })]);
        expect(presented).toHaveLength(0);
        transport.dispose();
      });

      it("never presents a reply found in the history on load", () => {
        const transport = makeLearnerTransport();
        subscribe(transport);
        watch(transport);
        emitMessages([user, reply({ needsReservation: undefined, highlights: [kDirective] })]);
        emitMessages([user, reply({ needsReservation: undefined, highlights: [kDirective] })]);
        expect(presented).toHaveLength(0);
        transport.dispose();
      });

      it("presents a reserved reply once, after its rendered receipt is written", () => {
        open();
        const transport = makeLearnerTransport();
        subscribe(transport);
        watch(transport);
        emitMessages([user]);
        emitMessages([user, reply()]);
        emitMessages([user, reply(), receipt("r1", "reserved")]);
        expect(presented).toHaveLength(0);
        emitMessages([user, reply(), receipt("r1", "reserved", { mayPresent: true })]);
        emitMessages([user, reply(), receipt("r1", "reserved", { mayPresent: true }), receipt("r2", "rendered")]);
        expect(presented).toEqual([{
          replyId: "a1", visit: kVisit, needsReservation: true, rendered: true, directives: [],
        }]);
        transport.dispose();
      });

      it("never presents a reply in the history when the panel opens or closes before it loads", () => {
        const transport = makeLearnerTransport();
        subscribe(transport);
        watch(transport);
        transport.presentationChanged();
        emitMessages([user, reply({ needsReservation: undefined, highlights: [kDirective] })]);
        expect(presented).toHaveLength(0);
        transport.dispose();
      });

      it("never presents a rendered reply found on load", () => {
        open();
        const transport = makeLearnerTransport();
        subscribe(transport);
        watch(transport);
        emitMessages([user, reply(), receipt("r1", "reserved", { mayPresent: true }), receipt("r2", "rendered")]);
        expect(presented).toHaveLength(0);
        transport.dispose();
      });

      it.each([
        ["refused", [receipt("r1", "reserved", { mayPresent: false })], true],
        ["granted to another tab's reservation", [receipt("r1", "reserved", { mayPresent: true })], false],
      ])("never presents a reply that is %s", (_, docs, panelOpen) => {
        if (panelOpen) open();
        const transport = makeLearnerTransport();
        subscribe(transport);
        watch(transport);
        emitMessages([user]);
        emitMessages([user, reply()]);
        emitMessages([user, reply(), ...docs]);
        expect(presented).toHaveLength(0);
        transport.dispose();
      });

      it("never presents a historyOnly reply", () => {
        const transport = makeLearnerTransport();
        subscribe(transport);
        watch(transport);
        emitMessages([user]);
        emitMessages([user, reply({ needsReservation: undefined, historyOnly: true })]);
        expect(presented).toHaveLength(0);
        transport.dispose();
      });

      it("stops calling a listener once it unsubscribes", () => {
        const transport = makeLearnerTransport();
        subscribe(transport);
        const unsubscribe = watch(transport);
        unsubscribe();
        emitMessages([user]);
        emitMessages([user, reply({ needsReservation: undefined })]);
        expect(presented).toHaveLength(0);
        transport.dispose();
      });
    });
  });

  describe("receipts for any component and step", () => {
    const user = { id: "u1", data: { kind: "user", text: "hi", activityId: 10, pageId: 3000, pageVisitId: "visit-1" } };
    const reply = { id: "a1", data: { kind: "assistant", userText: "Look", sourceMessageId: "u1" } };
    const target = { replyId: "a1", component: "d/1", stepId: "s1", visit: { pageVisitId: "visit-1", activityId: 10, pageId: 3000 } };
    const reservedDoc = (extra: any = {}) => ({
      id: "a1:d%2F1:s1:reserved",
      data: {
        kind: "receipt", sourceMessageId: "a1", component: "d/1", stepId: "s1", status: "reserved",
        pageVisitId: "visit-1", activityId: 10, pageId: 3000, ...extra,
      },
    });
    const statuses = () => messageAdds.filter(d => d.kind === "receipt").map(d => d.status);
    const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
    let transport: FirestoreTransport;
    beforeEach(() => {
      transport = makeLearnerTransport();
      transport.subscribe(() => undefined, () => undefined);
      emitMessages([user, reply]);
    });
    afterEach(() => transport.dispose());

    it("reserves at the target's fixed id, holds a report until the grant, and writes one final receipt", async () => {
      let granted: boolean | undefined;
      void transport.reserve(target).then(g => { granted = g; });
      expect(messageAdds.filter(d => d.kind === "receipt")).toEqual([{
        kind: "receipt", createdAt: "SERVER_TS", sourceMessageId: "a1", component: "d/1", stepId: "s1",
        status: "reserved", pageVisitId: "visit-1", activityId: 10, pageId: 3000, ...kLearnerOwner,
      }]);
      transport.report(target, "stale");
      transport.report(target, "rendered");
      await settle();
      expect(granted).toBeUndefined();
      expect(statuses()).toEqual(["reserved"]);
      emitMessages([user, reply, reservedDoc({ mayPresent: true })]);
      await settle();
      expect(granted).toBe(true);
      expect(statuses()).toEqual(["reserved", "stale"]);
      expect(messageSetIds).toEqual(["a1:d%2F1:s1:reserved", "a1:d%2F1:s1:final"]);
      transport.report(target, "rendered");
      expect(statuses()).toEqual(["reserved", "stale"]);
    });

    it("resolves false on a refusal and drops a report held for it", async () => {
      let granted: boolean | undefined;
      void transport.reserve(target).then(g => { granted = g; });
      transport.report(target, "unavailable");
      emitMessages([user, reply, reservedDoc({ mayPresent: false })]);
      await settle();
      expect(granted).toBe(false);
      transport.report(target, "unavailable");
      expect(statuses()).toEqual(["reserved"]);
    });

    it("resolves false when the reserved write fails for a reason other than the id being taken", async () => {
      const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
      rejectAdd = doc => doc.kind === "receipt";
      rejectCode = "unavailable";
      expect(await transport.reserve(target)).toBe(false);
      expect(warn).toHaveBeenCalledWith("[chat] reserved receipt failed:", "Missing or insufficient permissions.");
      warn.mockRestore();
    });

    it("follows the doc another tab reserved at the same id", async () => {
      jest.useFakeTimers();
      const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
      messageSetIds.push("a1:d%2F1:s1:reserved");
      let granted: boolean | undefined;
      void transport.reserve(target).then(g => { granted = g; });
      await settle();
      emitMessages([user, reply, reservedDoc()]);
      jest.advanceTimersByTime(kVisitEndSettleMs);
      await settle();
      expect(granted).toBeUndefined();
      expect(warn).not.toHaveBeenCalled();
      emitMessages([user, reply, reservedDoc({ mayPresent: true })]);
      await settle();
      expect(granted).toBe(true);
      warn.mockRestore();
      jest.useRealTimers();
    });

    it("resolves false when another tab's reservation never arrives at the taken id", async () => {
      jest.useFakeTimers();
      const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
      messageSetIds.push("a1:d%2F1:s1:reserved");
      let granted: boolean | undefined;
      void transport.reserve(target).then(g => { granted = g; });
      await settle();
      expect(granted).toBeUndefined();
      jest.advanceTimersByTime(kVisitEndSettleMs);
      await settle();
      expect(granted).toBe(false);
      expect(warn).toHaveBeenCalledWith("[chat] reserved receipt failed:", "Missing or insufficient permissions.");
      warn.mockRestore();
      jest.useRealTimers();
    });

    it("writes a tour's dismissal once at its fixed final id, with no reservation of its own", async () => {
      const tour = { ...target, component: "t1", stepId: "" };
      transport.dismiss(tour);
      transport.dismiss(tour);
      await settle();
      expect(messageAdds.filter(d => d.kind === "receipt")).toEqual([{
        kind: "receipt", createdAt: "SERVER_TS", sourceMessageId: "a1", component: "t1", stepId: "",
        status: "dismissed", pageVisitId: "visit-1", activityId: 10, pageId: 3000, ...kLearnerOwner,
      }]);
      expect(messageSetIds).toEqual(["a1:t1::final"]);
    });

    it("writes unknown on load for a granted directive reservation with no final receipt", async () => {
      emitMessages([user, reply, reservedDoc({ mayPresent: true })]);
      await settle();
      expect(statuses()).toEqual(["unknown"]);
      expect(messageAdds.filter(d => d.kind === "receipt")[0]).toMatchObject({
        component: "d/1", stepId: "s1", pageVisitId: "visit-1", activityId: 10, pageId: 3000,
      });
      expect(messageSetIds).toEqual(["a1:d%2F1:s1:final"]);
    });

    it("answers a reservation with no grant within the reply timeout refused, and writes unavailable on a late grant", async () => {
      jest.useFakeTimers();
      let granted: boolean | undefined;
      void transport.reserve(target).then(g => { granted = g; });
      jest.advanceTimersByTime(kReplyTimeoutMs - 1);
      await settle();
      expect(granted).toBeUndefined();
      jest.advanceTimersByTime(1);
      await settle();
      expect(granted).toBe(false);
      expect(statuses()).toEqual(["reserved"]);
      emitMessages([user, reply, reservedDoc({ mayPresent: true })]);
      await settle();
      expect(statuses()).toEqual(["reserved", "unavailable"]);
      expect(messageSetIds).toEqual(["a1:d%2F1:s1:reserved", "a1:d%2F1:s1:final"]);
      jest.useRealTimers();
    });

    describe("when the reserved write fails after a report is held", () => {
      beforeEach(() => {
        jest.spyOn(console, "warn").mockImplementation(() => undefined);
        rejectAdd = doc => doc.kind === "receipt";
        rejectCode = "unavailable";
      });
      afterEach(() => { (console.warn as jest.Mock).mockRestore(); });

      it("drops the held report, ignores later ones, and closes the listener on dispose", async () => {
        void transport.reserve(target);
        transport.report(target, "stale");
        await settle();
        transport.report(target, "unavailable");
        transport.dispose();
        await flush();
        expect(messagesSnapshotCb).toBeUndefined();
        expect(statuses()).toEqual([]);
      });

      it("drops the held report and closes the listener when the failure lands after dispose", async () => {
        void transport.reserve(target);
        transport.report(target, "stale");
        transport.dispose();
        expect(messagesSnapshotCb).toBeDefined();
        await settle();
        await flush();
        expect(messagesSnapshotCb).toBeUndefined();
        expect(statuses()).toEqual([]);
      });
    });

    it("writes a report whose grant is known even after dispose has closed the listener", async () => {
      jest.useFakeTimers();
      void transport.reserve(target);
      emitMessages([user, reply, reservedDoc({ mayPresent: true })]);
      transport.dispose();
      jest.advanceTimersByTime(0);
      expect(messagesSnapshotCb).toBeUndefined();
      transport.report(target, "stale");
      await settle();
      expect(statuses()).toEqual(["reserved", "stale"]);
      jest.useRealTimers();
    });

    it("keeps a report already held when the reservation times out", async () => {
      jest.useFakeTimers();
      void transport.reserve(target);
      transport.report(target, "stale");
      jest.advanceTimersByTime(kReplyTimeoutMs);
      emitMessages([user, reply, reservedDoc({ mayPresent: true })]);
      await settle();
      expect(statuses()).toEqual(["reserved", "stale"]);
      jest.useRealTimers();
    });

    it("writes nothing on load for a directive reservation that has its final receipt or is unanswered", async () => {
      emitMessages([user, reply, reservedDoc(),
        { ...reservedDoc({ mayPresent: true, component: "d2" }), id: "a1:d2:s1:reserved" },
        { id: "a1:d2:s1:final", data: { kind: "receipt", sourceMessageId: "a1", component: "d2", stepId: "s1", status: "rendered" } }]);
      await settle();
      expect(statuses()).toEqual([]);
    });
  });

  describe("directives on the live channel", () => {
    const user = { id: "u1", data: { kind: "user", text: "hi", activityId: 10, pageId: 3000, pageVisitId: "visit-1" } };
    const kVisit = { pageVisitId: "visit-1", activityId: 10, pageId: 3000 };
    const grant = (component: string, stepId = "") => ({
      id: `a1:${component}:${stepId}:reserved`,
      data: {
        kind: "receipt", sourceMessageId: "a1", component, stepId, status: "reserved", mayPresent: true,
        pageVisitId: "visit-1", activityId: 10, pageId: 3000,
      },
    });
    const finals = () => messageAdds.filter(d => d.kind === "receipt" && d.status !== "reserved")
      .map(d => `${d.component}${d.stepId ? `/${d.stepId}` : ""} ${d.status}`);
    const settle = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
    let transport: FirestoreTransport;
    let presenter: DirectivePresenter;
    let phone: MockInteractivePhone;
    const highlight = (directiveId: string, targetId = "start"): ITutorDirective => ({
      kind: "highlight",
      highlight: {
        label: directiveId, interactiveId: "wild", targetId, directiveId, basis: basisOf("wild")!, order: 0,
      },
    });
    const present = (directives: ITutorDirective[]) =>
      presenter.present({ replyId: "a1", visit: kVisit, needsReservation: true, directives });
    const shows = () => phone.postsOf("showGuidanceStep").map(p => p.content.targetId);

    beforeEach(() => {
      jest.useFakeTimers();
      phone = new MockInteractivePhone();
      addHostedInteractive("wild", phone);
      setHostedSupport("wild", { guidance: true });
      phone.fakeMessage("guidanceTargets", {
        targets: [{ id: "start", label: "Start", visible: true }, { id: "wind", label: "Wind", visible: true }],
      });
      transport = makeLearnerTransport();
      transport.subscribe(() => undefined, () => undefined);
      emitMessages([user]);
      presenter = new DirectivePresenter(transport);
    });
    afterEach(() => {
      presenter.dispose();
      transport.dispose();
      resetInteractiveHostForTests();
      jest.useRealTimers();
    });

    it("shows the next highlight once a reservation goes unanswered for the reply timeout", async () => {
      present([highlight("d1"), highlight("d2", "wind")]);
      await settle();
      expect(messageSetIds).toEqual(["a1:d1::reserved"]);
      jest.advanceTimersByTime(kReplyTimeoutMs);
      await settle();
      expect(messageSetIds).toEqual(["a1:d1::reserved", "a1:d2::reserved"]);
      emitMessages([user, grant("d2")]);
      await settle();
      expect(shows()).toEqual(["wind"]);
      emitMessages([user, grant("d2"), grant("d1")]);
      await settle();
      expect(finals()).toEqual(["d1 unavailable"]);
      expect(shows()).toEqual(["wind"]);
    });

    it("ends a tour whose step's reservation goes unanswered for the reply timeout", async () => {
      presenter.present({ replyId: "a1", visit: kVisit, needsReservation: true, directives: [{ kind: "tour", tour: {
        tourId: "t1", basis: basisOf("wild")!, order: 0,
        steps: [{ interactiveId: "wild", targetId: "start", text: "Start", advance: "button", receiptStepId: "s0" }],
      } }] });
      await settle();
      expect(messageSetIds).toEqual(["a1:t1:s0:reserved"]);
      expect(tourRunner.running).toBe(true);
      jest.advanceTimersByTime(kReplyTimeoutMs);
      await settle();
      expect(tourRunner.running).toBe(false);
      expect(shows()).toEqual([]);
      emitMessages([user, grant("t1", "s0")]);
      await settle();
      expect(finals()).toEqual(["t1/s0 unavailable"]);
    });

    it("a messages snapshot during the 120 s wait writes no unknown receipt for the pending request", async () => {
      setHostedSupport("wild", { guidance: true, aiConversation: true });
      phone.fakeMessage("aiActions", { actions: [
        { name: "start", label: "Start", kind: "command", parameters: { type: "object", properties: {} } },
      ] });
      present([{ kind: "change", change: {
        directiveId: "c1", op: "do", interactiveId: "wild", targetId: "start", value: null, label: "Start?",
        basis: basisOf("wild")!, order: 0,
      } }]);
      await settle();
      emitMessages([user, grant("c1")]);
      await settle();
      const requests = phone.postsOf("aiAction");
      expect(requests).toHaveLength(1);
      jest.advanceTimersByTime(defaultAiActionTimeout - 1);
      emitMessages([user, grant("c1")]);
      await settle();
      expect(finals()).toEqual([]);
      phone.fakeMessage("aiActionResult", {
        hostRequestId: requests[0].content.hostRequestId, status: "declined", changeId: "chg-1", confirmationId: "conf-1",
      });
      await settle();
      expect(finals()).toEqual(["c1 rendered"]);
      expect(messageAdds.filter(d => d.kind === "log").map(d => [d.action, d.data.outcome]))
        .toEqual([["action_result", "rejected"]]);
    });

    describe("when the panel unmounts during a highlight's reservation", () => {
      const unmount = () => {
        presenter.dispose();
        transport.dispose();
      };

      it("writes stale once the grant arrives, and nothing more", async () => {
        present([highlight("d1")]);
        await settle();
        unmount();
        jest.advanceTimersByTime(0);
        emitMessages([user, grant("d1")]);
        await settle();
        expect(finals()).toEqual(["d1 stale"]);
        expect(messagesSnapshotCb).toBeUndefined();
        expect(shows()).toEqual([]);
      });

      it("writes nothing for a grant that arrives after the reply timeout", async () => {
        present([highlight("d1")]);
        await settle();
        unmount();
        expect(messagesSnapshotCb).toBeDefined();
        jest.advanceTimersByTime(kReplyTimeoutMs);
        expect(messagesSnapshotCb).toBeUndefined();
        emitMessages([user, grant("d1")]);
        await settle();
        expect(finals()).toEqual([]);
      });

      it("writes stale for a canceled tour's step once its grant arrives, though the cancel reports later", async () => {
        presenter.present({ replyId: "a1", visit: kVisit, needsReservation: true, directives: [{ kind: "tour", tour: {
          tourId: "t1", basis: basisOf("wild")!, order: 0,
          steps: [{ interactiveId: "wild", targetId: "start", text: "Start", advance: "button", receiptStepId: "s0" }],
        } }] });
        await settle();
        expect(messageSetIds).toEqual(["a1:t1:s0:reserved"]);
        unmount();
        await settle();
        jest.advanceTimersByTime(0);
        emitMessages([user, grant("t1", "s0")]);
        await settle();
        expect(finals()).toEqual(["t1/s0 stale"]);
        expect(messagesSnapshotCb).toBeUndefined();
      });

      it("closes the listener when no report is held", async () => {
        unmount();
        jest.advanceTimersByTime(0);
        expect(messagesSnapshotCb).toBeUndefined();
      });
    });
  });

  describe("interactive turns", () => {
    const kTurnDocKeys = [
      "kind", "text", "createdAt", "activityUrl", "activityId", "pageId", "pageVisitId",
      "sequenceTitle", "activityTitle", "activityIndex", "activityCount",
      "platform_id", "platform_user_id", "context_id", "resource_link_id",
    ];
    const target = (id: string) => ({ id, label: `Label ${id}`, visible: true });
    let phone: MockInteractivePhone;
    let warn: jest.SpyInstance;

    // An interactive that has declared a target and pushed a context, so it is the typed turn's interactive.
    const hostDeclaring = (id = "sim") => {
      phone = new MockInteractivePhone();
      addHostedInteractive(id, phone);
      phone.fakeMessage("guidanceTargets", { targets: [target("start")] });
      phone.fakeMessage("aiContext", { context: { wind: 3 } });
    };
    // A turn sent by the interactive through the AI manager, answered by the transport.
    const startTurn = async (transport: FirestoreTransport, request: any) => {
      const clear = setTurnHandler((id, req) => transport.startInteractiveTurn(id, req));
      phone.fakeMessage("startAiTurn", { requestId: 1, ...request });
      await flush();
      clear();
      const answers = phone.postsOf("aiTurnStarted");
      expect(answers).toHaveLength(1);
      return answers[0].content;
    };

    beforeEach(() => {
      warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    });
    afterEach(() => {
      resetInteractiveHostForTests();
      warn.mockRestore();
    });

    describe("on the anonymous path", () => {
      it("answers an interactive turn unavailable and writes nothing", async () => {
        hostDeclaring();
        const transport = makeTransport();
        expect(await startTurn(transport, { targetId: "help", replyTo: "chat", text: "hi" }))
          .toEqual({ requestId: 1, error: "unavailable" });
        expect(messageAdds).toHaveLength(0);
      });

      it("writes a typed turn with no interactive map, even with a declaring interactive", async () => {
        hostDeclaring();
        const transport = makeTransport();
        await transport.sendUserMessage("hi");
        expect(messageAdds).toHaveLength(1);
        expect(messageAdds[0]).not.toHaveProperty("interactive");
      });
    });

    describe("on a learner path", () => {
      it("writes an interactive doc with exactly the turn's fields, at the id it answers as the turnId", async () => {
        hostDeclaring();
        const transport = makeLearnerTransport();
        const answer = await startTurn(transport,
          { targetId: "help", replyTo: "interactive", text: "  why?  ", context: { wind: 4 } });
        expect(messageAdds).toHaveLength(1);
        const doc = messageAdds[0];
        expect(answer).toEqual({ requestId: 1, turnId: messageSetIds[0] });
        expect(Object.keys(doc).sort()).toEqual([...kTurnDocKeys, "replyTo", "targetId", "interactive"].sort());
        expect(doc).toMatchObject({
          kind: "interactive", text: "why?", replyTo: "interactive", targetId: "help", pageVisitId: "visit-1",
        });
        expect(Object.keys(doc.interactive).sort()).toEqual(["basis", "contextJson", "interactiveId", "targets"]);
        expect(doc.interactive).toMatchObject({
          interactiveId: "sim", targets: [target("start")], contextJson: JSON.stringify({ wind: 4 }),
        });
        // The turn's own context advanced the cursor before the basis was read.
        expect(doc.interactive.basis.stateCursor).toBe("2");
        expect(typeof doc.interactive.basis.stateEpoch).toBe("string");
      });

      it("writes a typed turn whose interactive's context cannot be written as JSON, without the context", async () => {
        hostDeclaring();
        const cyclic: any = { wind: 3 };
        cyclic.self = cyclic;
        phone.fakeMessage("aiContext", { context: cyclic });
        const transport = makeLearnerTransport();
        await transport.sendUserMessage("hi");
        expect(messageAdds).toHaveLength(1);
        expect(messageAdds[0].interactive).toMatchObject({ interactiveId: "sim", targets: [target("start")] });
        expect(messageAdds[0].interactive).not.toHaveProperty("contextJson");
      });

      it("writes a turn with no text as an empty text", async () => {
        hostDeclaring();
        const transport = makeLearnerTransport();
        expect(await startTurn(transport, { targetId: "help", replyTo: "chat" })).toHaveProperty("turnId");
        expect(messageAdds).toHaveLength(1);
        expect(messageAdds[0]).toMatchObject({ kind: "interactive", text: "" });
      });

      it("refuses a turn while the recovery row shows, writing nothing", async () => {
        hostDeclaring();
        const transport = makeLearnerTransport();
        transport.subscribe(() => undefined, () => undefined);
        emitMessages([{ id: "u1", data: { kind: "user", text: "hi" } }]);
        emitParent({ status: "error", delivery: { id: "d7", messageId: "u1", state: "unknown", code: "X" } });
        expect(await startTurn(transport, { targetId: "help", replyTo: "chat" }))
          .toEqual({ requestId: 1, error: "refused" });
        expect(messageAdds).toHaveLength(0);
        transport.dispose();
      });

      // A turn whose fresh context is still unanswered when `during` runs.
      const turnAwaitingContext = async (transport: FirestoreTransport, during: () => void) => {
        setHostedSupport("sim", { aiConversation: true });
        setTurnHandler((id, req) => transport.startInteractiveTurn(id, req));
        phone.fakeMessage("startAiTurn", { requestId: 1, targetId: "help", replyTo: "chat" });
        await flush();
        const requests = phone.postsOf("getAiContext");
        expect(requests).toHaveLength(1);
        during();
        phone.fakeMessage("aiContext", { context: { wind: 5 }, hostRequestId: requests[0].content.hostRequestId });
        await flush();
        const answers = phone.postsOf("aiTurnStarted");
        expect(answers).toHaveLength(1);
        return answers[0].content;
      };

      it("refuses a turn when the recovery row shows while it waits for the context", async () => {
        hostDeclaring();
        const transport = makeLearnerTransport();
        transport.subscribe(() => undefined, () => undefined);
        emitMessages([{ id: "u1", data: { kind: "user", text: "hi" } }]);
        const answer = await turnAwaitingContext(transport, () =>
          emitParent({ status: "error", delivery: { id: "d7", messageId: "u1", state: "unknown", code: "X" } }));
        expect(answer).toEqual({ requestId: 1, error: "refused" });
        expect(messageAdds).toHaveLength(0);
        transport.dispose();
      });

      it("fails a turn, writing nothing, when the interactive says hello again during the context wait", async () => {
        hostDeclaring();
        const transport = makeLearnerTransport();
        setHostedSupport("sim", { aiConversation: true });
        const decision = transport.startInteractiveTurn("sim", { targetId: "help", replyTo: "chat" });
        await flush();
        expect(phone.postsOf("getAiContext")).toHaveLength(1);
        addHostedInteractive("sim", phone);
        setHostedSupport("sim", { aiConversation: true });
        phone.fakeMessage("aiContext", { context: { wind: 5 } });
        expect(await decision).toMatchObject({ error: "failed" });
        expect(messageAdds).toHaveLength(0);
      });

      it("refuses a typed turn when the recovery row shows while it waits for the context", async () => {
        hostDeclaring();
        setHostedSupport("sim", { aiConversation: true });
        const transport = makeLearnerTransport();
        transport.subscribe(() => undefined, () => undefined);
        emitMessages([{ id: "u1", data: { kind: "user", text: "hi" } }]);
        const sent = transport.sendUserMessage("again");
        const requests = phone.postsOf("getAiContext");
        expect(requests).toHaveLength(1);
        emitParent({ status: "error", delivery: { id: "d7", messageId: "u1", state: "unknown", code: "X" } });
        phone.fakeMessage("aiContext", { context: { wind: 5 }, hostRequestId: requests[0].content.hostRequestId });
        await expect(sent).rejects.toThrow(kSendWhileRecoveryOffered);
        expect(messageAdds).toHaveLength(0);
        transport.dispose();
      });

      it("answers failed, writing nothing, when the interactive is removed while the turn waits for its context",
        async () => {
          // Called directly: the AI manager posts no answer to an interactive that is gone.
          hostDeclaring();
          setHostedSupport("sim", { aiConversation: true });
          const transport = makeLearnerTransport();
          const answer = transport.startInteractiveTurn("sim", { targetId: "help", replyTo: "chat" });
          expect(phone.postsOf("getAiContext")).toHaveLength(1);
          removeHostedInteractive("sim");
          expect(await answer).toEqual({ error: "failed", message: "The interactive is gone" });
          expect(messageAdds).toHaveLength(0);
        });

      it("answers failed when the write is refused", async () => {
        hostDeclaring();
        rejectAdd = doc => doc.kind === "interactive";
        const transport = makeLearnerTransport();
        expect(await startTurn(transport, { targetId: "help", replyTo: "chat" })).toEqual({
          requestId: 1, error: "failed", message: "Missing or insufficient permissions.",
        });
        expect(messageAdds).toHaveLength(0);
      });

      it("carries the typed turn's interactive on the user doc when there is one", async () => {
        const transport = makeLearnerTransport();
        addHostedInteractive("quiet", new MockInteractivePhone());
        await transport.sendUserMessage("before");
        hostDeclaring();
        await transport.sendUserMessage("after");
        expect(messageAdds).toHaveLength(2);
        expect(messageAdds[0]).not.toHaveProperty("interactive");
        expect(messageAdds[1]).toMatchObject({
          kind: "user", text: "after",
          interactive: { interactiveId: "sim", targets: [target("start")], contextJson: JSON.stringify({ wind: 3 }) },
        });
        expect(Object.keys(messageAdds[1]).sort()).toEqual([...kTurnDocKeys, "interactive"].sort());
      });

      it("leaves out a context over 16,384 characters, with a warning, and still writes the turn", async () => {
        hostDeclaring();
        const transport = makeLearnerTransport();
        await startTurn(transport, { targetId: "help", replyTo: "chat", context: { text: "x".repeat(20000) } });
        expect(messageAdds).toHaveLength(1);
        expect(messageAdds[0].interactive).not.toHaveProperty("contextJson");
        expect(messageAdds[0].interactive.interactiveId).toBe("sim");
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("too large"));
      });

      it("writes the first 64 of 65 declared targets, with a warning", async () => {
        hostDeclaring();
        const targets = Array.from({ length: 65 }, (_, i) => target(`t${i}`));
        phone.fakeMessage("guidanceTargets", { targets });
        const transport = makeLearnerTransport();
        await startTurn(transport, { targetId: "help", replyTo: "chat" });
        expect(messageAdds).toHaveLength(1);
        expect(messageAdds[0].interactive.targets).toEqual(targets.slice(0, 64));
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("more than 64"));
      });

      it("writes a context holding nested arrays as a JSON string", async () => {
        hostDeclaring();
        const context = { grid: [[1, 2], [3, 4]], cells: [{ fire: [true, false] }] };
        const transport = makeLearnerTransport();
        await startTurn(transport, { targetId: "help", replyTo: "chat", context });
        expect(messageAdds).toHaveLength(1);
        expect(messageAdds[0].interactive.contextJson).toBe(JSON.stringify(context));
        expect(JSON.parse(messageAdds[0].interactive.contextJson)).toEqual(context);
      });

      it("writes a typed turn on the page visit it is written on, without the context, when the page changed while it waited",
        async () => {
          hostDeclaring();
          setHostedSupport("sim", { aiConversation: true });
          const transport = makeLearnerTransport();
          const sent = transport.sendUserMessage("hi");
          const requests = phone.postsOf("getAiContext");
          expect(requests).toHaveLength(1);
          live = { pageId: 2001, pageVisitId: "visit-2", hints: kHints };
          phone.fakeMessage("aiContext", { context: { wind: 9 }, hostRequestId: requests[0].content.hostRequestId });
          await sent;
          expect(messageAdds).toHaveLength(1);
          expect(messageAdds[0]).toMatchObject({ kind: "user", text: "hi", pageId: 2001, pageVisitId: "visit-2" });
          expect(messageAdds[0]).not.toHaveProperty("interactive");
        });

      it("asks a supporting interactive for a fresh context before a typed turn", async () => {
        hostDeclaring();
        setHostedSupport("sim", { aiConversation: true });
        const transport = makeLearnerTransport();
        const sent = transport.sendUserMessage("hi");
        const requests = phone.postsOf("getAiContext");
        expect(requests).toHaveLength(1);
        phone.fakeMessage("aiContext", { context: { wind: 9 }, hostRequestId: requests[0].content.hostRequestId });
        await sent;
        expect(messageAdds).toHaveLength(1);
        expect(messageAdds[0].interactive.contextJson).toBe(JSON.stringify({ wind: 9 }));
      });
    });

    describe("read back", () => {
      const interactiveDoc = (data: any = {}) => ({
        id: "i1", data: { kind: "interactive", text: "", replyTo: "chat", targetId: "help", ...data },
      });

      it("maps an interactive doc to a student turn marked as the interactive's", () => {
        const transport = makeLearnerTransport();
        const turns: ChatTurn[][] = [];
        transport.subscribe(t => turns.push(t), () => undefined);
        emitMessages([{ id: "u1", data: { kind: "user", text: "typed" } }, interactiveDoc({ text: "why?" })]);
        const last = turns[turns.length - 1];
        expect(last).toHaveLength(2);
        expect(last[0]).not.toHaveProperty("fromInteractive");
        expect(last[1]).toMatchObject({ id: "i1", sender: "user", text: "why?", fromInteractive: true });
        transport.dispose();
      });

      it("waits for a reply to an interactive turn, and a reply naming it as its source answers it", () => {
        const transport = makeLearnerTransport();
        const states: ChatConversationState[] = [];
        transport.subscribe(() => undefined, s => states.push(s));
        emitMessages([interactiveDoc()]);
        expect(states[states.length - 1].status).toBe("generating");
        emitMessages([interactiveDoc(), { id: "a1", data: { kind: "assistant", userText: "Try it", sourceMessageId: "i1" } }]);
        expect(states[states.length - 1].status).toBe("idle");
        transport.dispose();
      });
    });

    describe("the Help line", () => {
      const silent = (sourceMessageId: string, extra: any = {}) =>
        ({ id: "a1", data: { kind: "assistant", userText: null, sourceMessageId, ...extra } });
      const help = (replyTo = "chat", text = "") =>
        ({ id: "i1", data: { kind: "interactive", text, replyTo, targetId: "help", pageId: 2000 } });
      const read = (docs: Array<{ id: string; data: any }>) => {
        const transport = makeLearnerTransport();
        const turns: ChatTurn[][] = [];
        transport.subscribe(t => turns.push(t), () => undefined);
        emitMessages(docs);
        transport.dispose();
        expect(turns.length).toBeGreaterThan(0);
        return turns[turns.length - 1];
      };

      it("follows a silent reply to a textless chat Help as a system turn that is not quiet", () => {
        const turns = read([help(), silent("i1", { pageId: 2000 })]);
        expect(turns.map(t => t.id)).toEqual(["i1", "a1-help-line"]);
        expect(turns[1]).toEqual({ id: "a1-help-line", sender: "system", text: kHelpNoMessageLine, pageId: 2000 });
      });

      it("treats a Help whose text is only whitespace as textless", () => {
        expect(read([help("chat", "  "), silent("i1")]).map(t => t.id)).toEqual(["i1", "a1-help-line"]);
      });

      it("adds nothing after a silent reply to a typed turn", () => {
        const turns = read([{ id: "u1", data: { kind: "user", text: "" } }, silent("u1")]);
        expect(turns.map(t => t.id)).toEqual(["u1"]);
      });

      it("adds nothing after a silent reply to an interactive turn with text", () => {
        expect(read([help("chat", "why?"), silent("i1")]).map(t => t.id)).toEqual(["i1"]);
      });

      it("adds nothing after a reply with an error code", () => {
        expect(read([help(), silent("i1", { errorCode: "TEXT_REQUIRED" })]).map(t => t.id)).toEqual(["i1"]);
      });

      it("adds nothing after a reply with text", () => {
        const turns = read([help(), { id: "a1", data: { kind: "assistant", userText: "Try it", sourceMessageId: "i1" } }]);
        expect(turns.map(t => t.id)).toEqual(["i1", "a1"]);
      });

      it("marks the line an arrival when its reply arrives after the history, and never in the history", () => {
        const transport = makeLearnerTransport();
        const turns: ChatTurn[][] = [];
        transport.subscribe(t => turns.push(t), () => undefined);
        emitMessages([help()]);
        emitMessages([help(), silent("i1")]);
        transport.dispose();
        expect(turns[turns.length - 1][1]).toEqual(
          { id: "a1-help-line", sender: "system", text: kHelpNoMessageLine, arrival: true });
        expect(read([help(), silent("i1")])[1]).not.toHaveProperty("arrival");
      });

      it("keeps the line of a historyOnly reply quiet, never an arrival", () => {
        const transport = makeLearnerTransport();
        const turns: ChatTurn[][] = [];
        transport.subscribe(t => turns.push(t), () => undefined);
        emitMessages([help()]);
        emitMessages([help(), silent("i1", { historyOnly: true })]);
        transport.dispose();
        expect(turns[turns.length - 1][1]).toEqual(
          { id: "a1-help-line", sender: "system", text: kHelpNoMessageLine, quiet: true });
      });

      it("reads the history from a server snapshot that only confirms the cache, so a later reply is an arrival", () => {
        const transport = makeLearnerTransport();
        const turns: ChatTurn[][] = [];
        transport.subscribe(t => turns.push(t), () => undefined);
        expect(messagesListenOptions).toEqual({ includeMetadataChanges: true });
        emitMessages([help()], true);
        const emitted = turns.length;
        emitMessages([help()], false, true);
        expect(turns).toHaveLength(emitted + 1);
        emitMessages([help()], false, true);
        expect(turns).toHaveLength(emitted + 1);
        emitMessages([help(), silent("i1")]);
        transport.dispose();
        expect(turns[turns.length - 1][1]).toMatchObject({ id: "a1-help-line", arrival: true });
      });

      it("never marks a reply the server's history holds an arrival, after a cached snapshot without it", () => {
        const transport = makeLearnerTransport();
        const turns: ChatTurn[][] = [];
        transport.subscribe(t => turns.push(t), () => undefined);
        emitMessages([help()], true);
        emitMessages([help(), silent("i1")]);
        expect(turns[turns.length - 1][1]).not.toHaveProperty("arrival");
        const help2 = { id: "i2", data: { ...help().data } };
        const silent2 = { ...silent("i2"), id: "a2" };
        emitMessages([help(), silent("i1"), help2, silent2]);
        transport.dispose();
        expect(turns[turns.length - 1][3]).toMatchObject({ id: "a2-help-line", arrival: true });
      });

      it("marks the line as answering an earlier turn when the student typed after the Help", () => {
        const typed = { id: "u2", data: { kind: "user", text: "next" } };
        const turns = read([help(), typed, silent("i1")]);
        expect(turns.map(t => t.id)).toEqual(["i1", "u2", "a1-help-line"]);
        expect(turns[2]).toMatchObject({ answersEarlier: true });
        expect(read([help(), silent("i1")])[1]).not.toHaveProperty("answersEarlier");
      });

      it("never marks the quiet line of a Help that asked for the interactive an arrival", () => {
        const transport = makeLearnerTransport();
        const turns: ChatTurn[][] = [];
        transport.subscribe(t => turns.push(t), () => undefined);
        emitMessages([help("interactive")]);
        emitMessages([help("interactive"), silent("i1")]);
        transport.dispose();
        expect(turns[turns.length - 1][1]).toEqual(
          { id: "a1-help-line", sender: "system", text: kHelpNoMessageLine, quiet: true });
      });

      it("shows the line once across snapshots and again, once, on a reload", () => {
        const transport = makeLearnerTransport();
        const turns: ChatTurn[][] = [];
        transport.subscribe(t => turns.push(t), () => undefined);
        emitMessages([help()]);
        emitMessages([help(), silent("i1")]);
        emitMessages([help(), silent("i1"), { id: "u2", data: { kind: "user", text: "next" } }]);
        transport.dispose();
        expect(turns[turns.length - 1].map(t => t.id)).toEqual(["i1", "a1-help-line", "u2"]);
        expect(read([help(), silent("i1")]).map(t => t.id)).toEqual(["i1", "a1-help-line"]);
      });
    });

    describe("replies", () => {
      let transport: FirestoreTransport;
      let turnId: string;
      let turnDoc: { id: string; data: any };
      let turns: ChatTurn[][];
      let states: ChatConversationState[];
      let sendReply: jest.SpyInstance;
      const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
      const replies = () => phone.postsOf("aiReply").map(p => p.content);
      const statuses = () => messageAdds.filter(d => d.kind === "receipt").map(d => d.status);
      const lastTurns = () => turns[turns.length - 1];
      // A parent error with an earlier message's delivery failure, which holds the queue until recovery.
      const fenced = (errorCode: string) => ({
        status: "error", errorCode, delivery: { id: `d-${errorCode}`, messageId: "earlier", state: "retryable", code: errorCode },
      });
      const reply = (extra: any = {}) =>
        ({ id: "a1", data: { kind: "assistant", userText: "Because.", sourceMessageId: turnId, ...extra } });
      const grant = (mayPresent: boolean) => ({
        id: "a1-reserved",
        data: {
          kind: "receipt", sourceMessageId: "a1", component: "message", stepId: "", status: "reserved", mayPresent,
          pageVisitId: "visit-1", activityId: 9, pageId: 2000,
        },
      });
      const deliver = async (...docs: Array<{ id: string; data: any }>) => {
        emitMessages([turnDoc, ...docs]);
        await settle();
      };
      // An interactive turn started through the AI manager, on visit-1, with its reply surface.
      const begin = async (replyTo = "interactive", text = "why?") => {
        hostDeclaring();
        transport = makeLearnerTransport();
        turns = [];
        states = [];
        transport.subscribe(t => turns.push(t), st => states.push(st));
        setTurnHandler((id, req) => transport.startInteractiveTurn(id, req));
        phone.fakeMessage("startAiTurn", { requestId: 1, targetId: "help", replyTo, text, context: { wind: 4 } });
        await settle();
        const started = phone.postsOf("aiTurnStarted");
        expect(started).toHaveLength(1);
        turnId = started[0].content.turnId;
        expect(messageAdds).toHaveLength(1);
        turnDoc = { id: turnId, data: messageAdds[0] };
        jest.advanceTimersByTime(0);
        sendReply = jest.spyOn(aiManager, "sendReply");
      };

      beforeEach(() => { jest.useFakeTimers(); });
      afterEach(() => {
        transport.dispose();
        sendReply?.mockRestore();
        jest.useRealTimers();
      });

      it("sends a text reply once, with no receipt, and maps it as a quiet turn", async () => {
        await begin();
        await deliver(reply());
        await deliver(reply());
        expect(replies()).toEqual([{ turnId, text: "Because." }]);
        expect(lastTurns().map(t => t.id)).toEqual([turnId, "a1"]);
        expect(lastTurns()[1]).toMatchObject({ sender: "assistant", text: "Because.", quiet: true });
        phone.fakeMessage("aiReplyStatus", { turnId, shown: true });
        jest.advanceTimersByTime(kReplyTimeoutMs);
        expect(statuses()).toEqual([]);
      });

      it("maps a held reply that arrives while the panel is closed as a quiet turn, never waiting for the panel", async () => {
        await begin();
        expect(live.panelOpen).toBeFalsy();
        await deliver();
        await deliver(reply({ needsReservation: true }));
        expect(lastTurns().map(t => t.id)).toEqual([turnId, "a1"]);
        expect(lastTurns()[1]).toMatchObject({ sender: "assistant", quiet: true });
        expect(lastTurns()[1].fromHistory).toBeUndefined();
        expect(states.length).toBeGreaterThan(0);
        expect(states.some(st => st.replyWaiting)).toBe(false);
      });

      it("sends a silent reply once as noReply", async () => {
        await begin();
        await deliver(reply({ userText: null }));
        await deliver(reply({ userText: null }));
        expect(replies()).toEqual([{ turnId, noReply: true }]);
        expect(lastTurns().map(t => t.id)).toEqual([turnId]);
      });

      it("sends a silent reply to a Help as noReply and adds the Help line as a quiet turn", async () => {
        await begin("interactive", "");
        await deliver(reply({ userText: null }));
        await deliver(reply({ userText: null }));
        expect(replies()).toEqual([{ turnId, noReply: true }]);
        expect(lastTurns().map(t => t.id)).toEqual([turnId, "a1-help-line"]);
        expect(lastTurns()[1]).toMatchObject({ sender: "system", text: kHelpNoMessageLine, quiet: true });
        jest.advanceTimersByTime(kReplyTimeoutMs);
        await settle();
        expect(statuses()).toEqual([]);
      });

      it("adds the Help line, not quiet, after a silent reply to a Help that asked for the chat", async () => {
        await begin("chat", "");
        await deliver(reply({ userText: null, needsReservation: true }));
        expect(lastTurns().map(t => t.id)).toEqual([turnId, "a1-help-line"]);
        expect(lastTurns()[1]).not.toHaveProperty("quiet");
        expect(replies()).toEqual([]);
        jest.advanceTimersByTime(kReplyTimeoutMs);
        await settle();
        expect(statuses()).toEqual([]);
      });

      it("sends failed, not noReply, for a reply with an error code, and writes no receipt", async () => {
        await begin();
        await deliver(reply({ userText: null, errorCode: "TEXT_REQUIRED", needsReservation: true }));
        jest.advanceTimersByTime(kReplyTimeoutMs);
        await settle();
        expect(replies()).toEqual([{ turnId, error: "failed" }]);
        expect(statuses()).toEqual([]);
      });

      it("sends timeout once when no reply arrives within the reply timeout, and nothing for a later one", async () => {
        await begin();
        jest.advanceTimersByTime(kReplyTimeoutMs - 1);
        await settle();
        expect(replies()).toEqual([]);
        jest.advanceTimersByTime(1);
        await settle();
        expect(replies()).toEqual([{ turnId, error: "timeout" }]);
        await deliver(reply());
        expect(replies()).toEqual([{ turnId, error: "timeout" }]);
      });

      it("sends failed once when the parent's error ends the turn", async () => {
        await begin();
        await deliver();
        emitParent(fenced("X"));
        emitParent(fenced("X"));
        await settle();
        expect(replies()).toEqual([{ turnId, error: "failed" }]);
      });

      it("keeps waiting through a parent error with no delivery, which the backend retries, and sends the reply", async () => {
        await begin();
        await deliver();
        emitParent({ status: "error", errorCode: "X" });
        await settle();
        expect(replies()).toEqual([]);
        emitParent({ status: "generating" });
        await deliver(reply());
        expect(replies()).toEqual([{ turnId, text: "Because." }]);
      });

      it("does not take an earlier turn's parent error as ending a new turn", async () => {
        hostDeclaring();
        transport = makeLearnerTransport();
        transport.subscribe(() => undefined, () => undefined);
        emitParent({ status: "error", errorCode: "X" });
        setTurnHandler((id, req) => transport.startInteractiveTurn(id, req));
        phone.fakeMessage("startAiTurn", { requestId: 1, targetId: "help", replyTo: "interactive", text: "again" });
        await settle();
        const started = phone.postsOf("aiTurnStarted");
        expect(started).toHaveLength(1);
        turnId = started[0].content.turnId;
        turnDoc = { id: turnId, data: messageAdds[0] };
        jest.advanceTimersByTime(0);
        await deliver();
        emitParent(fenced("X"));
        await settle();
        expect(replies()).toEqual([]);
        emitParent({ status: "generating" });
        emitParent(fenced("Y"));
        await settle();
        expect(replies()).toEqual([{ turnId, error: "failed" }]);
      });

      it.each([
        ["", false],
        [", after an earlier turn's error", true],
      ])("sends failed for a parent error that lands before the turn's write is acknowledged%s", async (_case, earlier) => {
        hostDeclaring();
        transport = makeLearnerTransport();
        transport.subscribe(() => undefined, () => undefined);
        if (earlier) emitParent({ status: "error", errorCode: "W" });
        let ack: () => void = () => undefined;
        let pendingDoc: { id: string; data: any } | undefined;
        holdSet = (id, doc) => {
          pendingDoc = { id, data: doc };
          return new Promise<void>(resolve => { ack = resolve; });
        };
        setTurnHandler((id, req) => transport.startInteractiveTurn(id, req));
        phone.fakeMessage("startAiTurn", { requestId: 1, targetId: "help", replyTo: "interactive", text: "why?" });
        await settle();
        expect(pendingDoc).toBeDefined();
        emitMessages([{ ...pendingDoc!, pending: true }]);
        emitParent({ status: "generating" });
        emitParent(fenced("X"));
        await settle();
        expect(replies()).toEqual([]);
        ack();
        await settle();
        jest.advanceTimersByTime(0);
        await settle();
        expect(phone.postsOf("aiTurnStarted").map(p => p.content)).toEqual([{ requestId: 1, turnId: pendingDoc!.id }]);
        expect(replies()).toEqual([{ turnId: pendingDoc!.id, error: "failed" }]);
      });

      it("sends failed for a parent error that lands before the turn's doc is first seen", async () => {
        hostDeclaring();
        transport = makeLearnerTransport();
        transport.subscribe(() => undefined, () => undefined);
        let ack: () => void = () => undefined;
        let pendingDoc: { id: string; data: any } | undefined;
        holdSet = (id, doc) => {
          pendingDoc = { id, data: doc };
          return new Promise<void>(resolve => { ack = resolve; });
        };
        setTurnHandler((id, req) => transport.startInteractiveTurn(id, req));
        phone.fakeMessage("startAiTurn", { requestId: 1, targetId: "help", replyTo: "interactive", text: "why?" });
        await settle();
        emitParent({ status: "generating" });
        emitParent(fenced("X"));
        ack();
        await settle();
        jest.advanceTimersByTime(0);
        emitMessages([pendingDoc!]);
        await settle();
        expect(replies()).toEqual([{ turnId: pendingDoc!.id, error: "failed" }]);
      });

      it("sends nothing for an in-flight unknown delivery while generating", async () => {
        await begin();
        await deliver();
        emitParent({ status: "generating", delivery: { id: "d1", messageId: turnId, state: "unknown", code: "X" } });
        await settle();
        expect(replies()).toEqual([]);
      });

      it("presents a reply to a chat turn with the turn's id", async () => {
        const presented: any[] = [];
        await begin("chat");
        transport.onReplyPresented(r => presented.push(r));
        await deliver();
        const directive = {
          label: "Press Start", interactiveId: "sim", targetId: "start", directiveId: "d1",
          basis: { stateEpoch: "e1", stateCursor: "1" }, order: 0,
        };
        await deliver(reply({ highlights: [directive] }));
        expect(presented).toEqual([expect.objectContaining({ replyId: "a1", turnId })]);
      });

      it("shows a reply to a chat turn as an ordinary reply and sends it nowhere", async () => {
        await begin("chat");
        await deliver(reply());
        expect(lastTurns()[1]).toMatchObject({ id: "a1", text: "Because." });
        expect(lastTurns()[1].quiet).toBeUndefined();
        jest.advanceTimersByTime(kReplyTimeoutMs);
        await settle();
        expect(sendReply).not.toHaveBeenCalled();
        expect(replies()).toEqual([]);
      });

      it("presents the highlights of a reply that needs no reservation once the interactive has it", async () => {
        const presented: any[] = [];
        await begin();
        transport.onReplyPresented(r => presented.push(r));
        const directive = {
          label: "Press Start", interactiveId: "sim", targetId: "start", directiveId: "d1",
          basis: { stateEpoch: "e1", stateCursor: "1" }, order: 0,
        };
        await deliver(reply({ highlights: [directive] }));
        expect(replies()).toEqual([{ turnId, text: "Because." }]);
        expect(presented).toEqual([{
          replyId: "a1", visit: { pageVisitId: "visit-1", activityId: 9, pageId: 2000 }, needsReservation: false,
          directives: [{ kind: "highlight", highlight: directive }], turnId,
        }]);
        expect(statuses()).toEqual([]);
      });

      describe("that need a reservation", () => {
        const needs = () => reply({ needsReservation: true });

        it("reserves the reply, sends it once granted, and writes rendered when it is shown", async () => {
          await begin();
          await deliver(needs());
          expect(messageAdds.filter(d => d.kind === "receipt")).toEqual([{
            kind: "receipt", createdAt: "SERVER_TS", sourceMessageId: "a1", component: "message", stepId: "",
            status: "reserved", pageVisitId: "visit-1", activityId: 9, pageId: 2000, ...kLearnerOwner,
          }]);
          expect(messageSetIds).toContain("a1-reserved");
          await deliver(needs(), { ...grant(true), data: { ...grant(true).data, mayPresent: undefined } });
          expect(replies()).toEqual([]);
          await deliver(needs(), grant(true));
          await deliver(needs(), grant(true));
          expect(replies()).toEqual([{ turnId, text: "Because." }]);
          expect(lastTurns()[1]).toMatchObject({ id: "a1", quiet: true });
          phone.fakeMessage("aiReplyStatus", { turnId, shown: true });
          expect(statuses()).toEqual(["reserved", "rendered"]);
          expect(messageSetIds).toContain("a1-final");
        });

        it("writes stale, sending failed, when the visit ends while the turn's write is acknowledged", async () => {
          hostDeclaring();
          transport = makeLearnerTransport();
          turns = [];
          transport.subscribe(t => turns.push(t), () => undefined);
          let ack: () => void = () => undefined;
          let pendingDoc: { id: string; data: any } | undefined;
          holdSet = (id, doc) => {
            if (doc.kind !== "interactive") return undefined;
            pendingDoc = { id, data: doc };
            return new Promise<void>(resolve => { ack = resolve; });
          };
          setTurnHandler((id, req) => transport.startInteractiveTurn(id, req));
          phone.fakeMessage("startAiTurn", { requestId: 1, targetId: "help", replyTo: "interactive", text: "why?" });
          await settle();
          turnId = pendingDoc!.id;
          turnDoc = { ...pendingDoc!, pending: true } as any;
          await deliver(needs());
          await deliver(needs(), grant(true));
          expect(statuses()).toEqual(["reserved"]);
          live = { ...live, pageVisitId: "visit-2" };
          ack();
          await settle();
          jest.advanceTimersByTime(0);
          await settle();
          expect(statuses()).toEqual(["reserved", "stale"]);
          expect(replies()).toEqual([{ turnId, error: "failed" }]);
        });

        it("presents the reply once the interactive reports it shown, after its rendered", async () => {
          const presented: any[] = [];
          await begin();
          transport.onReplyPresented(r => presented.push({ ...r, rendered: statuses().includes("rendered") }));
          const directive = {
            label: "Press Start", interactiveId: "sim", targetId: "start", directiveId: "d1",
            basis: { stateEpoch: "e1", stateCursor: "1" }, order: 0,
          };
          await deliver(reply({ needsReservation: true, highlights: [directive] }), grant(true));
          expect(replies()).toHaveLength(1);
          expect(presented).toHaveLength(0);
          phone.fakeMessage("aiReplyStatus", { turnId, shown: true });
          phone.fakeMessage("aiReplyStatus", { turnId, shown: true });
          expect(presented).toEqual([{
            replyId: "a1", visit: { pageVisitId: "visit-1", activityId: 9, pageId: 2000 }, needsReservation: true,
            rendered: true, directives: [{ kind: "highlight", highlight: directive }], turnId,
          }]);
        });

        it.each([
          ["did not show", () => phone.fakeMessage("aiReplyStatus", { turnId, shown: false }), "unavailable"],
          ["never reported", () => jest.advanceTimersByTime(kReplyTimeoutMs), "unknown"],
        ])("does not present a reply the interactive %s", async (_, act, final) => {
          const presented: any[] = [];
          await begin();
          transport.onReplyPresented(r => presented.push(r));
          await deliver(needs(), grant(true));
          expect(replies()).toHaveLength(1);
          act();
          expect(statuses()).toEqual([final]);
          expect(presented).toHaveLength(0);
        });

        it("writes unavailable when the interactive reports the reply was not shown", async () => {
          await begin();
          await deliver(needs());
          await deliver(needs(), grant(true));
          phone.fakeMessage("aiReplyStatus", { turnId, shown: false });
          phone.fakeMessage("aiReplyStatus", { turnId, shown: true });
          expect(statuses()).toEqual(["reserved", "unavailable"]);
        });

        it("sends failed and writes nothing more when the reservation is refused", async () => {
          await begin();
          await deliver(needs());
          await deliver(needs(), grant(false));
          jest.advanceTimersByTime(kReplyTimeoutMs);
          await settle();
          expect(replies()).toEqual([{ turnId, error: "failed" }]);
          expect(statuses()).toEqual(["reserved"]);
        });

        it("reserves on the turn's visit, and writes stale and sends failed once granted after the visit changed",
          async () => {
            await begin();
            live = { ...live, pageVisitId: "visit-2" };
            transport.presentationChanged();
            await deliver(needs());
            expect(messageAdds.filter(d => d.kind === "receipt")).toHaveLength(1);
            expect(messageAdds.filter(d => d.kind === "receipt")[0]).toMatchObject({ pageVisitId: "visit-1" });
            await deliver(needs(), { ...grant(true), data: { ...grant(true).data, mayPresent: undefined } });
            expect(statuses()).toEqual(["reserved"]);
            await deliver(needs(), grant(true));
            expect(statuses()).toEqual(["reserved", "stale"]);
            expect(replies()).toEqual([{ turnId, error: "failed" }]);
          });

        it("writes stale and sends failed once granted after the interactive reloaded", async () => {
          await begin();
          await deliver(needs());
          addHostedInteractive("sim", phone);
          await deliver(needs());
          expect(statuses()).toEqual(["reserved"]);
          await deliver(needs(), grant(true));
          expect(statuses()).toEqual(["reserved", "stale"]);
          expect(sendReply.mock.calls).toEqual([[turnId, { error: "failed" }]]);
        });

        it("sends timeout for a reservation unanswered at the reply timeout, and writes unavailable once granted",
          async () => {
            await begin();
            await deliver(needs());
            jest.advanceTimersByTime(kReplyTimeoutMs);
            await settle();
            expect(replies()).toEqual([{ turnId, error: "timeout" }]);
            expect(statuses()).toEqual(["reserved"]);
            await deliver(needs(), grant(true));
            expect(statuses()).toEqual(["reserved", "unavailable"]);
            expect(replies()).toEqual([{ turnId, error: "timeout" }]);
          });

        it("reserves a reply that arrives after the turn timed out, writes stale once granted, and sends nothing",
          async () => {
            await begin();
            jest.advanceTimersByTime(kReplyTimeoutMs);
            await settle();
            expect(replies()).toEqual([{ turnId, error: "timeout" }]);
            await deliver(needs());
            expect(statuses()).toEqual(["reserved"]);
            expect(messageAdds.filter(d => d.kind === "receipt")[0]).toMatchObject({ pageVisitId: "visit-1" });
            await deliver(needs(), grant(true));
            await deliver(needs(), grant(true), { id: "a1-final", data: { ...grant(true).data, status: "stale" } });
            expect(statuses()).toEqual(["reserved", "stale"]);
            expect(replies()).toEqual([{ turnId, error: "timeout" }]);
          });

        it("follows another tab's reservation when its own is refused at the same id", async () => {
          await begin();
          messageSetIds.push("a1-reserved");
          await deliver(needs());
          expect(statuses()).toEqual([]);
          expect(replies()).toEqual([]);
          await deliver(needs(), grant(true));
          expect(replies()).toEqual([{ turnId, text: "Because." }]);
          jest.advanceTimersByTime(kVisitEndSettleMs);
          expect(warn).not.toHaveBeenCalled();
        });

        it("writes unavailable when the interactive no longer takes the reply", async () => {
          await begin();
          sendReply.mockReturnValue(false);
          await deliver(needs());
          await deliver(needs(), grant(true));
          expect(sendReply).toHaveBeenCalledTimes(1);
          expect(statuses()).toEqual(["reserved", "unavailable"]);
        });

        it("writes unknown when no status arrives within the reply timeout, and nothing for a later status",
          async () => {
            await begin();
            await deliver(needs());
            await deliver(needs(), grant(true));
            jest.advanceTimersByTime(kReplyTimeoutMs - 1);
            expect(statuses()).toEqual(["reserved"]);
            jest.advanceTimersByTime(1);
            expect(statuses()).toEqual(["reserved", "unknown"]);
            phone.fakeMessage("aiReplyStatus", { turnId, shown: true });
            expect(statuses()).toEqual(["reserved", "unknown"]);
          });

        it("writes unknown when the page visit changes before the status, but not when the panel opens or closes",
          async () => {
            await begin();
            await deliver(needs());
            await deliver(needs(), grant(true));
            live = { ...live, panelOpen: true };
            transport.presentationChanged();
            live = { ...live, panelOpen: false };
            transport.presentationChanged();
            expect(statuses()).toEqual(["reserved"]);
            live = { ...live, pageVisitId: "visit-2" };
            transport.presentationChanged();
            expect(statuses()).toEqual(["reserved", "unknown"]);
          });

        it("writes unknown when the interactive reloads before the status", async () => {
          await begin();
          await deliver(needs());
          await deliver(needs(), grant(true));
          addHostedInteractive("sim", phone);
          expect(statuses()).toEqual(["reserved", "unknown"]);
        });

        it("writes unknown on unsubscribe while the status is awaited", async () => {
          await begin();
          await deliver(needs());
          await deliver(needs(), grant(true));
          transport.dispose();
          expect(statuses()).toEqual(["reserved", "unknown"]);
        });

        it("sends a reply kept only for the history as noReply, with no reservation, receipt or directives", async () => {
          await begin();
          const presented: unknown[] = [];
          transport.onReplyPresented(r => presented.push(r));
          await deliver(reply({ needsReservation: true, historyOnly: true, highlights: [{
            label: "Start", interactiveId: "sim", targetId: "start", directiveId: "d1",
            basis: { stateEpoch: "e1", stateCursor: "0" }, order: 0,
          }] }));
          expect(replies()).toEqual([{ turnId, noReply: true }]);
          jest.advanceTimersByTime(kReplyTimeoutMs);
          await settle();
          expect(statuses()).toEqual([]);
          expect(presented).toEqual([]);
          expect(replies()).toEqual([{ turnId, noReply: true }]);
        });

        it("reserves nothing for a reply kept only for the history that arrives after the turn timed out", async () => {
          await begin();
          jest.advanceTimersByTime(kReplyTimeoutMs);
          await settle();
          await deliver(reply({ needsReservation: true, historyOnly: true }));
          expect(statuses()).toEqual([]);
          expect(replies()).toEqual([{ turnId, error: "timeout" }]);
        });

        it("sends a silent reply as noReply with no reservation, receipt or timer", async () => {
          await begin();
          await deliver(reply({ userText: null, needsReservation: true }));
          expect(replies()).toEqual([{ turnId, noReply: true }]);
          jest.advanceTimersByTime(kReplyTimeoutMs);
          await settle();
          expect(statuses()).toEqual([]);
          expect(replies()).toEqual([{ turnId, noReply: true }]);
        });

        describe("to a turn this tab did not start", () => {
          beforeEach(() => { installFakeLocks(); });
          afterEach(() => { removeFakeLocks(); });

          it("leaves it to the tab holding the turn's visit, then reserves it there, writes stale and sends nothing",
            async () => {
              await begin();
              const releaseOther = holdVisitLock("visit-1");
              await settle();
              transport.dispose();
              live = { ...live, pageVisitId: "visit-2" };
              const other = makeLearnerTransport();
              const otherTurns: ChatTurn[][] = [];
              other.subscribe(t => otherTurns.push(t), () => undefined);
              await deliver(needs());
              expect(statuses()).toEqual([]);
              expect(otherTurns[otherTurns.length - 1][1]).toMatchObject({ id: "a1", quiet: true });
              releaseOther();
              await settle();
              jest.advanceTimersByTime(kVisitEndSettleMs);
              await settle();
              expect(statuses()).toEqual(["reserved"]);
              expect(messageAdds.filter(d => d.kind === "receipt")[0]).toMatchObject({ pageVisitId: "visit-1" });
              await deliver(needs(), grant(true));
              await settle();
              expect(statuses()).toEqual(["reserved", "stale"]);
              expect(sendReply).not.toHaveBeenCalled();
              other.dispose();
            });

          it("writes unknown for a granted reservation with no final receipt once the turn's visit ends", async () => {
            const releaseOther = holdVisitLock("visit-1");
            await settle();
            live = { ...live, pageVisitId: "visit-2" };
            hostDeclaring();
            transport = makeLearnerTransport();
            transport.subscribe(() => undefined, () => undefined);
            turnId = "t1";
            turnDoc = {
              id: "t1",
              data: {
                kind: "interactive", text: "why?", replyTo: "interactive", targetId: "help",
                pageVisitId: "visit-1", activityId: 9, pageId: 2000,
              },
            };
            await deliver(needs(), grant(true));
            expect(statuses()).toEqual([]);
            releaseOther();
            await settle();
            jest.advanceTimersByTime(kVisitEndSettleMs);
            await settle();
            expect(statuses()).toEqual(["unknown"]);
            expect(messageAdds.filter(d => d.kind === "receipt")[0]).toMatchObject({ pageVisitId: "visit-1" });
            expect(messageSetIds).toEqual(["a1-final"]);
          });
        });
      });

      // With the real AI manager, a reply that arrives with the turn's own write still reaches the
      // interactive after the manager has acknowledged the turn.
      it("posts a reply delivered with the turn's write after aiTurnStarted", async () => {
        hostDeclaring();
        transport = makeLearnerTransport();
        transport.subscribe(() => undefined, () => undefined);
        afterSet = (id, doc) => emitMessages([
          { id, data: doc }, { id: "a1", data: { kind: "assistant", userText: "Right away.", sourceMessageId: id } },
        ]);
        setTurnHandler((id, req) => transport.startInteractiveTurn(id, req));
        phone.fakeMessage("startAiTurn", { requestId: 1, targetId: "help", replyTo: "interactive", text: "why?" });
        await settle();
        jest.advanceTimersByTime(0);
        await settle();
        const posted = phone.posts.filter(p => p.message === "aiTurnStarted" || p.message === "aiReply");
        expect(posted.map(p => p.message)).toEqual(["aiTurnStarted", "aiReply"]);
        expect(posted[1].content).toEqual({ turnId: posted[0].content.turnId, text: "Right away." });
      });
    });
  });

  describe("event observation on logs", () => {
    let phone: MockInteractivePhone;
    let warn: jest.SpyInstance;
    const pushRun = (run: any, context: any = { wind: 1 }) => phone.fakeMessage("aiContext", { context, run });
    const kRunning = { state: "running", runId: "r1" };
    const kCompleted = { state: "ended", runId: "r1", endReason: "completed" };
    const quiet = {
      current: true, runActive: true, completedRun: false, learnerRequestActive: false, typing: false,
      guidanceActive: false,
    };
    const clean = { collectionActive: true, unknownPeriods: false, dropped: 0 };
    const log = async (transport: FirestoreTransport, extra: any = {}) => {
      const before = messageAdds.length;
      transport.forwardLog({ interactive_id: "sim", interactive_url: "u", action: "changed", ...extra });
      await flush();
      expect(messageAdds).toHaveLength(before + 1);
      return messageAdds[before];
    };
    const learner = () => {
      const transport = makeLearnerTransport();
      transport.subscribe(() => undefined, () => undefined);
      return transport;
    };

    beforeEach(() => {
      warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
      phone = new MockInteractivePhone();
      addHostedInteractive("sim", phone);
      setHostedSupport("sim", { aiConversation: true, guidance: true });
    });
    afterEach(() => {
      resetInteractiveHostForTests();
      warn.mockRestore();
      jest.useRealTimers();
    });

    it("writes the observation, run id and completeness on a learner's log from an interactive with a run", async () => {
      pushRun(kRunning);
      const transport = learner();
      const doc = await log(transport);
      expect(doc).toMatchObject({ kind: "log", interactive_id: "sim", action: "changed" });
      expect(doc.observation).toEqual(quiet);
      expect(doc.runId).toBe("r1");
      expect(doc.completeness).toEqual(clean);
      expect(doc).not.toHaveProperty("interactive");
      transport.dispose();
    });

    it("writes no run id for an idle run", async () => {
      pushRun({ state: "idle" });
      const transport = learner();
      const doc = await log(transport);
      expect(doc.observation).toMatchObject({ runActive: false, completedRun: false });
      expect(doc).not.toHaveProperty("runId");
      expect(doc.completeness).toEqual(clean);
      transport.dispose();
    });

    it("writes a log from an interactive with no run, or a run id the rules would refuse, with none of it", async () => {
      const transport = learner();
      const plain = await log(transport);
      pushRun({ state: "running", runId: "r".repeat(129) });
      const tooLong = await log(transport);
      [plain, tooLong].forEach(doc => {
        expect(doc).toMatchObject({ kind: "log", interactive_id: "sim" });
        ["observation", "runId", "completeness", "interactive"].forEach(key => expect(doc).not.toHaveProperty(key));
      });
      expect(warn).toHaveBeenCalledWith("run id from sim is too long to send");
      transport.dispose();
    });

    it("writes none of it on the anonymous path, even after a completed run", async () => {
      pushRun(kCompleted);
      const transport = makeTransport();
      transport.subscribe(() => undefined, () => undefined);
      const doc = await log(transport);
      expect(doc).toMatchObject({ kind: "log", interactive_id: "sim", run_key: "run-key-123456" });
      ["observation", "runId", "completeness", "interactive"].forEach(key => expect(doc).not.toHaveProperty(key));
      transport.dispose();
    });

    it("reads typing from the live context when the log is written", async () => {
      pushRun(kRunning);
      const transport = learner();
      live = { ...live, typing: true };
      expect((await log(transport)).observation).toEqual({ ...quiet, typing: true });
      live = { ...live, typing: false };
      expect((await log(transport)).observation).toEqual(quiet);
      transport.dispose();
    });

    it("follows a running tour", async () => {
      pushRun(kRunning);
      const transport = learner();
      void tourRunner.start({
        tourId: "t1", steps: [{ interactiveId: "sim", targetId: "start", text: "Press Start", advance: "button" }],
      });
      expect((await log(transport)).observation.guidanceActive).toBe(true);
      tourRunner.cancel();
      expect((await log(transport)).observation.guidanceActive).toBe(false);
      transport.dispose();
    });

    it("carries the interactive's map, from its latest context and without asking for one, after a completed run", async () => {
      phone.fakeMessage("guidanceTargets", { targets: [{ id: "start", label: "Start", visible: true }] });
      pushRun(kCompleted, { burned: 40 });
      const transport = learner();
      const doc = await log(transport);
      expect(doc.observation).toMatchObject({ runActive: false, completedRun: true });
      expect(doc.interactive).toEqual({
        interactiveId: "sim", basis: { stateEpoch: expect.any(String), stateCursor: "1" },
        targets: [{ id: "start", label: "Start", visible: true }], contextJson: JSON.stringify({ burned: 40 }),
      });
      expect(phone.postsOf("getAiContext")).toHaveLength(0);
      pushRun({ state: "ended", runId: "r1", endReason: "reset" });
      expect(await log(transport)).not.toHaveProperty("interactive");
      transport.dispose();
    });

    it("reads the run when a coalesced log is written, not when the interactive sent it", async () => {
      jest.useFakeTimers();
      pushRun(kRunning);
      const transport = learner();
      transport.setLogForwarding(true);
      forwardInteractiveLog({ logData: { action: "SimulationEnded" }, interactiveId: "sim", interactiveUrl: "u" });
      pushRun(kCompleted);
      expect(messageAdds).toHaveLength(0);
      jest.advanceTimersByTime(kLogCoalesceMs);
      expect(messageAdds).toHaveLength(1);
      expect(messageAdds[0]).toMatchObject({ action: "SimulationEnded", runId: "r1" });
      expect(messageAdds[0].observation).toMatchObject({ runActive: false, completedRun: true });
      expect(messageAdds[0]).toHaveProperty("interactive");
      transport.dispose();
    });

    describe("a log still queued when its interactive goes", () => {
      const queue = (action = "SimulationEnded") =>
        forwardInteractiveLog({ logData: { action }, interactiveId: "sim", interactiveUrl: "u" });
      const logs = () => messageAdds.filter(d => d.kind === "log");
      let transport: FirestoreTransport;
      beforeEach(() => {
        jest.useFakeTimers();
        pushRun(kCompleted);
        transport = learner();
        transport.setLogForwarding(true);
      });
      afterEach(() => transport.dispose());

      it("is written at once, with its observation and map, when the interactive is removed", () => {
        queue();
        removeHostedInteractive("sim");
        expect(logs()).toHaveLength(1);
        expect(logs()[0]).toMatchObject({ action: "SimulationEnded", runId: "r1" });
        expect(logs()[0].observation).toMatchObject({ completedRun: true });
        expect(logs()[0].interactive).toMatchObject({ interactiveId: "sim" });
        jest.advanceTimersByTime(kLogCoalesceMs);
        expect(logs()).toHaveLength(1);
      });

      it("is written at once, with its observation and no gap, when the interactive reloads its own page", () => {
        queue();
        addHostedInteractive("sim", new MockInteractivePhone());
        expect(logs()).toHaveLength(1);
        expect(logs()[0].observation).toMatchObject({ completedRun: true });
        expect(logs()[0].completeness).toEqual(clean);
      });

      it("leaves a new log with the same key to its own window after a reload", () => {
        queue();
        jest.advanceTimersByTime(1000);
        addHostedInteractive("sim", phone);
        pushRun(kCompleted);
        expect(logs()).toHaveLength(1);
        jest.advanceTimersByTime(1000);
        queue();
        jest.advanceTimersByTime(kLogCoalesceMs - 1);
        expect(logs()).toHaveLength(1);
        jest.advanceTimersByTime(1);
        expect(logs()).toHaveLength(2);
      });

      it("writes only the removed interactive's log, leaving another's to its window", () => {
        addHostedInteractive("other", new MockInteractivePhone());
        queue();
        forwardInteractiveLog({ logData: { action: "SimulationEnded" }, interactiveId: "other", interactiveUrl: "u" });
        removeHostedInteractive("sim");
        expect(logs().map(d => d.interactive_id)).toEqual(["sim"]);
        jest.advanceTimersByTime(kLogCoalesceMs);
        expect(logs().map(d => d.interactive_id)).toEqual(["sim", "other"]);
      });

      it("writes nothing when a transport that is not the registered sink is disposed", () => {
        const other = learner();
        queue();
        other.dispose();
        expect(logs()).toHaveLength(0);
        jest.advanceTimersByTime(kLogCoalesceMs);
        expect(logs()).toHaveLength(1);
      });

      it("is written, with its observation, when the transport is disposed first", () => {
        queue();
        transport.dispose();
        expect(logs()).toHaveLength(1);
        expect(logs()[0].observation).toMatchObject({ completedRun: true });
        expect(logs()[0].interactive).toMatchObject({ interactiveId: "sim" });
      });
    });

    describe("completeness", () => {
      beforeEach(() => pushRun(kRunning));

      it("marks a forwarding gap on its own page visit only, and starts the next visit clean", async () => {
        const transport = learner();
        transport.noteForwardingGap();
        expect((await log(transport)).completeness).toEqual({ ...clean, unknownPeriods: true });
        expect((await log(transport, { pageVisitId: "visit-0" })).completeness).toEqual(clean);
        live = { ...live, pageVisitId: "visit-2" };
        expect((await log(transport)).completeness).toEqual(clean);
        transport.dispose();
      });

      it("marks a second hello for a hosted interactive as a gap, and not a first hello", async () => {
        const transport = learner();
        addHostedInteractive("other", new MockInteractivePhone());
        expect((await log(transport)).completeness).toEqual(clean);
        phone = new MockInteractivePhone();
        addHostedInteractive("sim", phone);
        pushRun(kRunning);
        expect((await log(transport)).completeness).toEqual({ ...clean, unknownPeriods: true });
        live = { ...live, pageVisitId: "visit-2" };
        expect((await log(transport)).completeness).toEqual(clean);
        transport.dispose();
      });

      it("marks the Reset button's reload as a gap", async () => {
        const transport = learner();
        noteHostedReload("sim");
        expect((await log(transport)).completeness).toEqual({ ...clean, unknownPeriods: true });
        transport.dispose();
      });

      it("stops listening for reloads once disposed", async () => {
        const transport = learner();
        transport.dispose();
        noteHostedReload("sim");
        expect((await log(transport)).completeness).toEqual(clean);
      });

      it("never throws to its caller when the doc cannot be built, and counts the log as dropped", async () => {
        const transport = learner();
        const observe = jest.spyOn(observation, "observe").mockImplementationOnce(() => { throw new Error("bad run"); });
        expect(() => transport.forwardLog({ interactive_id: "sim", interactive_url: "u", action: "bad" })).not.toThrow();
        await flush();
        expect(messageAdds).toHaveLength(0);
        expect(warn).toHaveBeenCalledWith("[chat] log forward failed:", "bad run");
        expect((await log(transport)).completeness).toEqual({ ...clean, dropped: 1 });
        observe.mockRestore();
        transport.dispose();
      });

      it("counts the visit's log writes that failed", async () => {
        const transport = learner();
        rejectAdd = doc => doc.kind === "log" && doc.action === "refused";
        transport.forwardLog({ interactive_id: "sim", interactive_url: "u", action: "refused" });
        await flush();
        expect(messageAdds).toHaveLength(0);
        expect((await log(transport)).completeness).toEqual({ ...clean, dropped: 1 });
        live = { ...live, pageVisitId: "visit-2" };
        expect((await log(transport)).completeness).toEqual(clean);
        transport.dispose();
      });
    });

    describe("change events", () => {
      const visit = { pageVisitId: "visit-1", activityId: 8, pageId: 2000 };
      const event: IChangeEvent = {
        name: "setting_change", directive_id: "d-1", authorization_ref: "k-1", command_id: "c-1", outcome: "applied",
        details: { target_id: "wind-speed", requested: 10, from: 0, to: 10 },
      };

      it("writes the event as one log doc with the reply's visit, no observation, and data equal to the event less its name",
        async () => {
          const transport = learner();
          live = { ...live, pageId: 3000, pageVisitId: "visit-2" };
          transport.writeChangeEvent(event, visit, "sim");
          await flush();
          expect(messageAdds).toEqual([{
            kind: "log", createdAt: "SERVER_TS", activityUrl: kActivityUrl, activityId: 8, pageId: 2000,
            pageVisitId: "visit-1", interactive_id: "sim", action: "setting_change", ...kLearnerOwner,
            data: {
              directive_id: "d-1", authorization_ref: "k-1", command_id: "c-1", outcome: "applied",
              details: { target_id: "wind-speed", requested: 10, from: 0, to: 10 },
            },
          }]);
          transport.dispose();
        });

      it("writes two events from one interactive within 3 s as two docs", async () => {
        const transport = learner();
        transport.writeChangeEvent(event, visit, "sim");
        transport.writeChangeEvent({ ...event, directive_id: "d-2", command_id: "c-2" }, visit, "sim");
        await flush();
        expect(messageAdds.map(d => d.data.directive_id)).toEqual(["d-1", "d-2"]);
        transport.dispose();
      });

      it("writes the event with the panel closed and forwardLogsWhileClosed false", async () => {
        const transport = learner();
        transport.setLogForwarding(false);
        transport.writeChangeEvent(event, visit, "sim");
        await flush();
        expect(messageAdds).toHaveLength(1);
        transport.dispose();
      });

      it("counts a failed event write as dropped for the reply's visit", async () => {
        pushRun(kRunning);
        const transport = learner();
        rejectAdd = doc => doc.action === "setting_change";
        transport.writeChangeEvent(event, visit, "sim");
        await flush();
        expect(messageAdds).toHaveLength(0);
        expect(warn).toHaveBeenCalledWith("[chat] change event write failed:", "Missing or insufficient permissions.");
        expect((await log(transport)).completeness).toEqual({ ...clean, dropped: 1 });
        live = { ...live, pageVisitId: "visit-2" };
        expect((await log(transport)).completeness).toEqual(clean);
        transport.dispose();
      });
    });

    describe("learnerRequestActive", () => {
      const sent = async (transport: FirestoreTransport) => {
        await transport.sendUserMessage("why?");
        expect(messageSetIds).toHaveLength(1);
        const id = messageSetIds[0];
        emitMessages([{ id, data: { kind: "user", text: "why?", pageVisitId: "visit-1" } }]);
        return id;
      };

      // An interactive without AI support answers no request for a fresh context, so a typed turn never waits.
      beforeEach(() => {
        setHostedSupport("sim", { aiConversation: false });
        pushRun(kRunning);
      });

      it("is active from a typed turn's write until its reply, and is written on the log", async () => {
        const transport = learner();
        expect(transport.learnerRequestActive()).toBe(false);
        const id = await sent(transport);
        expect(transport.learnerRequestActive()).toBe(true);
        expect((await log(transport)).observation.learnerRequestActive).toBe(true);
        emitMessages([
          { id, data: { kind: "user", text: "why?", pageVisitId: "visit-1" } },
          { id: "a1", data: { kind: "assistant", userText: "Look again.", sourceMessageId: id } },
        ]);
        expect(transport.learnerRequestActive()).toBe(false);
        expect((await log(transport)).observation.learnerRequestActive).toBe(false);
        transport.dispose();
      });

      it("ends with a reply that answers a later doc, since one reply may answer several", async () => {
        const transport = learner();
        const id = await sent(transport);
        emitMessages([
          { id, data: { kind: "user", text: "why?", pageVisitId: "visit-1" } },
          { id: "l1", data: { kind: "log", action: "changed", pageVisitId: "visit-1" } },
        ]);
        expect(transport.learnerRequestActive()).toBe(true);
        emitMessages([
          { id, data: { kind: "user", text: "why?", pageVisitId: "visit-1" } },
          { id: "l1", data: { kind: "log", action: "changed", pageVisitId: "visit-1" } },
          { id: "a1", data: { kind: "assistant", userText: "Look again.", sourceMessageId: "l1" } },
        ]);
        expect(transport.learnerRequestActive()).toBe(false);
        transport.dispose();
      });

      it("is active from the moment the write starts", async () => {
        const transport = learner();
        let during: boolean | undefined;
        afterSet = () => { during = transport.learnerRequestActive(); };
        await transport.sendUserMessage("why?");
        expect(during).toBe(true);
        transport.dispose();
      });

      it("is not active for a turn whose write failed", async () => {
        const transport = learner();
        rejectAdd = doc => doc.kind === "user";
        await expect(transport.sendUserMessage("why?")).rejects.toThrow();
        expect(transport.learnerRequestActive()).toBe(false);
        transport.dispose();
      });

      it("ends with a parent error that carries a delivery, but not with one that was already there", async () => {
        const fenced = {
          status: "error", errorCode: "HTTP_429",
          delivery: { id: "d1", messageId: "earlier", state: "retryable", code: "HTTP_429" },
        };
        const transport = learner();
        emitParent({ status: "error", errorCode: "PROVIDER_ERROR" });
        await sent(transport);
        emitParent(fenced);
        expect(transport.learnerRequestActive()).toBe(true);
        emitParent({ status: "generating" });
        expect(transport.learnerRequestActive()).toBe(true);
        emitParent(fenced);
        expect(transport.learnerRequestActive()).toBe(false);
        transport.dispose();
      });

      it("stays active through a parent error with no delivery, which the backend retries with the next doc", async () => {
        const transport = learner();
        await sent(transport);
        emitParent({ status: "generating" });
        emitParent({ status: "error", errorCode: "PROVIDER_ERROR" });
        expect(transport.learnerRequestActive()).toBe(true);
        expect((await log(transport)).observation.learnerRequestActive).toBe(true);
        transport.dispose();
      });

      it("ends with the latest delivery for it that the recovery row offers, not an in-flight unknown", async () => {
        const transport = learner();
        const id = await sent(transport);
        emitParent({ status: "generating", delivery: { id: "d1", messageId: id, state: "unknown", code: "REQUEST_PENDING" } });
        expect(transport.learnerRequestActive()).toBe(true);
        emitParent({ status: "idle", delivery: { id: "d2", messageId: "other", state: "failed", code: "X" } });
        expect(transport.learnerRequestActive()).toBe(true);
        emitParent({ status: "idle", delivery: { id: "d3", messageId: id, state: "retryable", code: "HTTP_429" } });
        expect(transport.learnerRequestActive()).toBe(false);
        transport.dispose();
      });

      it("ends when the reply timeout passes", async () => {
        jest.useFakeTimers();
        const transport = learner();
        await sent(transport);
        jest.advanceTimersByTime(kReplyTimeoutMs - 1);
        expect(transport.learnerRequestActive()).toBe(true);
        jest.advanceTimersByTime(1);
        expect(transport.learnerRequestActive()).toBe(false);
        transport.dispose();
      });

      it("is active for an interactive's turn until its reply", async () => {
        setHostedSupport("sim", { aiConversation: true });
        const transport = learner();
        const clear = setTurnHandler((interactiveId, req) => transport.startInteractiveTurn(interactiveId, req));
        phone.fakeMessage("startAiTurn", { requestId: 1, targetId: "help", replyTo: "chat", text: "", context: {} });
        await flush();
        clear();
        expect(messageSetIds).toHaveLength(1);
        const id = messageSetIds[0];
        expect(transport.learnerRequestActive()).toBe(true);
        emitMessages([
          { id, data: { kind: "interactive", text: "", replyTo: "chat", pageVisitId: "visit-1" } },
          { id: "a1", data: { kind: "assistant", userText: "Try the wind.", sourceMessageId: id } },
        ]);
        expect(transport.learnerRequestActive()).toBe(false);
        transport.dispose();
      });
    });
  });

  describe("the save before a turn", () => {
    // What happened, in order: each save request, each answer write's commit and each turn doc's write.
    let events: string[];
    // An interactive whose save starts an answer write that commits when `commit` is called.
    const savingInteractive = (refId: string) => {
      const answer = { commit: () => undefined as void };
      registerStateSaver(refId, () => {
        events.push(`save ${refId}`);
        trackAnswerWrite(new Promise<void>(resolve => {
          answer.commit = () => { events.push(`commit ${refId}`); resolve(); };
        }));
        return Promise.resolve();
      });
      return answer;
    };
    const learnerSaving = (on = true) => {
      const transport = makeLearnerTransport();
      transport.setSaveBeforeTurn(on);
      return transport;
    };

    beforeEach(() => {
      jest.useFakeTimers();
      events = [];
      afterSet = (id, doc) => events.push(`write ${doc.kind}`);
      addHostedInteractive("sim", new MockInteractivePhone());
    });
    afterEach(() => {
      clearAnswerSavesForTests();
      resetInteractiveHostForTests();
      jest.useRealTimers();
    });

    it.each([
      ["the interactive reloads", () => addHostedInteractive("sim", new MockInteractivePhone())],
      ["the page visit changes", () => { live = { ...live, pageVisitId: "visit-2" }; }],
    ])("fails an interactive turn, writing nothing, when %s during the save wait", async (_case, during) => {
      savingInteractive("q1");
      const decision = learnerSaving().startInteractiveTurn("sim", { targetId: "help", replyTo: "chat", context: {} });
      await jest.advanceTimersByTimeAsync(0);
      expect(events).toEqual(["save q1"]);
      during();
      await jest.advanceTimersByTimeAsync(kTurnPrepareMs);
      expect(await decision).toMatchObject({ error: "failed" });
      expect(messageAdds).toHaveLength(0);
    });

    it("writes a typed turn only after every interactive saved and its answer write committed", async () => {
      const first = savingInteractive("q1");
      const second = savingInteractive("q2");
      const sent = learnerSaving().sendUserMessage("hi");
      await jest.advanceTimersByTimeAsync(0);
      expect(events).toEqual(["save q1", "save q2"]);
      first.commit();
      await jest.advanceTimersByTimeAsync(0);
      expect(messageAdds).toHaveLength(0);
      second.commit();
      await sent;
      expect(events).toEqual(["save q1", "save q2", "commit q1", "commit q2", "write user"]);
    });

    it("writes an interactive turn only after the answer write committed", async () => {
      const answer = savingInteractive("q1");
      const decision = learnerSaving().startInteractiveTurn("sim", { targetId: "help", replyTo: "chat" });
      await jest.advanceTimersByTimeAsync(1000);
      expect(messageAdds).toHaveLength(0);
      answer.commit();
      expect(await decision).toHaveProperty("turnId");
      expect(events).toEqual(["save q1", "commit q1", "write interactive"]);
    });

    it("writes the turn at 2 s when a save never answers", async () => {
      registerStateSaver("q1", () => new Promise<void>(() => undefined));
      const sent = learnerSaving().sendUserMessage("hi");
      await jest.advanceTimersByTimeAsync(kTurnPrepareMs - 1);
      expect(messageAdds).toHaveLength(0);
      await jest.advanceTimersByTimeAsync(1);
      await sent;
      expect(events).toEqual(["write user"]);
    });

    it("writes the turn at 2 s when an answer write never commits", async () => {
      savingInteractive("q1");
      const decision = learnerSaving().startInteractiveTurn("sim", { targetId: "help", replyTo: "chat" });
      await jest.advanceTimersByTimeAsync(kTurnPrepareMs - 1);
      expect(messageAdds).toHaveLength(0);
      await jest.advanceTimersByTimeAsync(1);
      expect(await decision).toHaveProperty("turnId");
      expect(events).toEqual(["save q1", "write interactive"]);
    });

    // The turn's interactive supports fresh contexts and never answers one, while a save never answers either.
    const contextAndSaveUnanswered = () => {
      const phone = new MockInteractivePhone();
      addHostedInteractive("sim", phone);
      phone.fakeMessage("guidanceTargets", { targets: [{ id: "start", label: "Start", visible: true }] });
      phone.fakeMessage("aiContext", { context: { wind: 3 } });
      setHostedSupport("sim", { aiConversation: true });
      registerStateSaver("q1", () => new Promise<void>(() => undefined));
      return phone;
    };

    it("waits for a typed turn's context and the saves together, 2 s in all", async () => {
      const phone = contextAndSaveUnanswered();
      const sent = learnerSaving().sendUserMessage("hi");
      expect(phone.postsOf("getAiContext")).toHaveLength(1);
      await jest.advanceTimersByTimeAsync(kTurnPrepareMs - 1);
      expect(messageAdds).toHaveLength(0);
      await jest.advanceTimersByTimeAsync(1);
      await sent;
      expect(events).toEqual(["write user"]);
    });

    it("writes a typed turn without the context when its interactive reloads while the saves run", async () => {
      const phone = contextAndSaveUnanswered();
      const sent = learnerSaving().sendUserMessage("hi");
      const requests = phone.postsOf("getAiContext");
      expect(requests).toHaveLength(1);
      phone.fakeMessage("aiContext", { context: { wind: 9 }, hostRequestId: requests[0].content.hostRequestId });
      await jest.advanceTimersByTimeAsync(0);
      addHostedInteractive("sim", new MockInteractivePhone());
      await jest.advanceTimersByTimeAsync(kTurnPrepareMs);
      await sent;
      expect(messageAdds).toHaveLength(1);
      expect(messageAdds[0]).toMatchObject({ kind: "user", text: "hi", pageVisitId: "visit-1" });
      expect(messageAdds[0]).not.toHaveProperty("interactive");
    });

    it("waits for an interactive turn's context and the saves together, 2 s in all", async () => {
      const phone = contextAndSaveUnanswered();
      const decision = learnerSaving().startInteractiveTurn("sim", { targetId: "help", replyTo: "chat" });
      expect(phone.postsOf("getAiContext")).toHaveLength(1);
      await jest.advanceTimersByTimeAsync(kTurnPrepareMs - 1);
      expect(messageAdds).toHaveLength(0);
      await jest.advanceTimersByTimeAsync(1);
      expect(await decision).toHaveProperty("turnId");
      expect(events).toEqual(["write interactive"]);
    });

    it("writes the turn at once when a save or an answer write fails", async () => {
      registerStateSaver("q1", () => Promise.reject(new Error("Some items on this page did not save")));
      registerStateSaver("q2", () => {
        trackAnswerWrite(Promise.reject(new Error("permission-denied")));
        return Promise.resolve();
      });
      await learnerSaving().sendUserMessage("hi");
      expect(events).toEqual(["write user"]);
    });

    it("asks for no save, and writes at once, when it is off", async () => {
      savingInteractive("q1");
      await learnerSaving(false).sendUserMessage("hi");
      expect(await learnerSaving(false).startInteractiveTurn("sim", { targetId: "help", replyTo: "chat" }))
        .toHaveProperty("turnId");
      expect(events).toEqual(["write user", "write interactive"]);
    });

    it("writes a typed turn only after the answer doc a save starts has been written", async () => {
      const transport = learnerSaving();
      transport.setAnswerForwarding(true);
      let land: () => void = () => undefined;
      holdAdd = doc => doc.kind === "answer"
        ? new Promise<void>(resolve => { land = () => { events.push("write answer"); resolve(); }; })
        : undefined;
      registerStateSaver("q1", () => {
        events.push("save q1");
        prepareAnswerForward(openResponse("hi"), {}, "q1")?.();
        return Promise.resolve();
      });
      const sent = transport.sendUserMessage("hi");
      await jest.advanceTimersByTimeAsync(1000);
      expect(events).toEqual(["save q1"]);
      land();
      await sent;
      expect(events).toEqual(["save q1", "write answer", "write user"]);
      transport.dispose();
    });

    it("asks for no save, and writes at once, on the anonymous path", async () => {
      savingInteractive("q1");
      const transport = makeTransport();
      transport.setSaveBeforeTurn(true);
      await transport.sendUserMessage("hi");
      expect(events).toEqual(["write user"]);
    });
  });

  describe("answer docs", () => {
    let transports: FirestoreTransport[];
    const learner = () => {
      const transport = makeLearnerTransport();
      transports.push(transport);
      return transport;
    };
    const authoredChoices = { choices: [{ id: 1, content: "A", correct: true }, { id: 2, content: "B", correct: false }] };
    const multipleChoice: IExportableAnswerMetadata = {
      type: "multiple_choice_answer", id: "answer-1", question_id: "managed_interactive_q1", question_type: "multiple_choice",
      answer: { choice_ids: ["1", "2"] }, answer_text: "(correct) A, B", submitted: null,
      report_state: "{\"interactiveState\":\"{}\"}",
    };

    beforeEach(() => { transports = []; });
    afterEach(() => {
      transports.forEach(transport => transport.dispose());
      clearAnswerSavesForTests();
    });

    it("writes B10's fields, with the chosen choices' text and nothing else of the saved answer", async () => {
      learner().setAnswerForwarding(true);
      prepareAnswerForward(multipleChoice, authoredChoices, "q1")?.();
      await flush();
      expect(messageAdds).toEqual([{
        kind: "answer", createdAt: "SERVER_TS", activityId: 9, pageId: 2000, pageVisitId: "visit-1", ...kLearnerOwner,
        activityUrl: kActivityUrl, refId: "q1", answerText: "A, B", cleared: false,
      }]);
      expect(JSON.stringify(messageAdds)).not.toContain("correct");
    });

    it("writes an emptied answer as cleared, with no answerText", async () => {
      await learner().writeAnswer({ refId: "q1", pageId: 2000, pageVisitId: "visit-1", cleared: true });
      expect(messageAdds).toEqual([{
        kind: "answer", createdAt: "SERVER_TS", activityId: 9, pageId: 2000, pageVisitId: "visit-1", ...kLearnerOwner,
        activityUrl: kActivityUrl, refId: "q1", cleared: true,
      }]);
    });

    it("is the answer sink only while it is on, and only on a learner path", () => {
      const forwards = () => prepareAnswerForward(openResponse("hi"), {}, "q1") !== undefined;
      const transport = learner();
      expect(forwards()).toBe(false);
      transport.setAnswerForwarding(true);
      expect(forwards()).toBe(true);
      transport.setAnswerForwarding(false);
      expect(forwards()).toBe(false);
      transport.setAnswerForwarding(true);
      transport.dispose();
      expect(forwards()).toBe(false);
      const anonymous = makeTransport();
      transports.push(anonymous);
      anonymous.setAnswerForwarding(true);
      expect(forwards()).toBe(false);
    });

    it("logs a refused answer write and changes nothing else", async () => {
      const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
      rejectAdd = doc => doc.kind === "answer";
      learner().setAnswerForwarding(true);
      prepareAnswerForward(openResponse("hi"), {}, "q1")?.();
      await flush();
      expect(messageAdds).toHaveLength(0);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("answer doc not written"), expect.any(String));
      warn.mockRestore();
    });
  });
});
