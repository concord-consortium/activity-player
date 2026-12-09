# Implementation Plan: ForeverLearning in the Activity Player chat

**Jira**: https://concord-consortium.atlassian.net/browse/AP-156
**Requirements Spec**: [requirements.md](requirements.md)
**Status**: **In Development**

## Implementation Plan

Eight steps, each a commit that builds and passes its tests on its own. The contract types come first so every later step reads one definition of the Firestore shapes (requirements C1 to C11). Line references are to `master`.

### Contract module and transport interface

**Summary**: One module holds the client side of the Firestore contract: the delivery states and actions, the student-facing wording for delivery notices and recovery rows, the readers that validate backend data, the client error codes and the default view setting. `ChatTurn` and `ChatTransport` gain the fields every later step uses. No behavior changes yet; this is the single source of truth the transport, the UI and the fake all import.

**Files affected**:
- `src/components/chat/chat-contract.ts` (new): types, readers, wording table.
- `src/components/chat/chat-contract.test.ts` (new).
- `src/components/chat/transport.ts`: `ChatTurn` gains `sender: "system"`, `activityId`, `pageId`, `highlights`; `ChatTransport.subscribe` takes an `onState` callback with `ChatConversationState`; optional `recover`. `DebugTransport` emits the new state shape.
- `src/components/chat/use-chat.ts`, `use-chat.test.ts`: consume `ChatConversationState`; the unavailable error becomes derived state. The test's fake transports call `onState({status, recoveryOffered: false})` where they call `onStatus(status)` today (`use-chat.test.ts:48-111`).
- `src/components/chat/chat.test.tsx`: `makeChat` (`chat.test.tsx:9-17`) gains `state: { status: "idle", recoveryOffered: false }`; ts-jest type-checks test files, so the suite fails to compile without it.
- `src/components/chat/transport-firestore.ts`, `transport-firestore.test.ts`: emit the new state shape with today's values (status only), so the step compiles.

**Estimated diff size**: ~330 lines (about half tests).

```ts
// src/components/chat/chat-contract.ts
// Client side of the chat Firestore contract shared with report-service. The document shapes
// are specified in specs/AP-156-foreverlearning-in-the-activity-player-chat/requirements.md
// ("Firestore chat contract"); this module is the only place AP reads backend-written fields.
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
  // ForeverLearning's directive op, kept so the stories that act on highlights know which was sent.
  op?: "highlight" | "focus";
}

// What the panel shows of a learner's conversation (requirements C9 `view`).
export type ChatView = "sequence" | "activity" | "page";
// The view when the assistant entry names none, or names one AP does not know.
export const kChatDefaultView: ChatView = "page";

export const readChatView = (value: unknown): ChatView =>
  value === "page" || value === "activity" || value === "sequence" ? value : kChatDefaultView;

// A page visit id, minted each time the student enters a page; ForeverLearning binds turns and receipts to it.
export const newPageVisitId = (): string => uuidv4();

export const kClientTimeoutCode = "CLIENT_TIMEOUT";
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
    case "retryable": return "Retry saved message";
    case "unknown": return "Check for reply";
    case "failed": return "Continue conversation";
    case "closed": return "Start a new conversation";
    case "blocked": return undefined;
  }
}

export function deliveryMessage(state: DeliveryState): string {
  switch (state) {
    case "failed": return "The tutor could not complete this message. It is saved here. Continue when you are ready to move on.";
    case "retryable": return "The tutor is temporarily unavailable. Retry this saved message to continue.";
    case "unknown": return "We could not confirm a reply. Check for the reply before sending another message.";
    case "blocked": return "Support required: this message needs help before the conversation can continue. Your messages are saved.";
    case "closed": return "This conversation is closed. Start a new conversation to continue.";
  }
}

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
      ...(h.op === "highlight" || h.op === "focus" ? { op: h.op } : {}),
    }));
  return highlights.length ? highlights : undefined;
}

export function readErrorCode(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(value) ? value : undefined;
}

export const kTutorUnavailable = "The tutor is currently unavailable. Please try again.";

export function unavailableMessage(code?: string): string {
  return code ? `${kTutorUnavailable} (Error code: ${code})` : kTutorUnavailable;
}
```

`transport.ts` changes:

```ts
export interface ChatTurn {
  id: string;
  sender: "user" | "assistant" | "system";
  text: string;
  pending?: boolean;
  activityId?: number;
  pageId?: number;
  highlights?: ChatHighlight[];
  variant?: "debug";
  debugSegments?: DebugSegment[];
}

export interface ChatConversationState {
  status: ChatStatus;           // effective: error | generating | idle
  errorCode?: string;           // parent errorCode, or a client code (chat-contract)
  delivery?: ChatDelivery;
  recoveryOffered: boolean;     // the recovery row shows (delivery present and the turn not in progress)
}

export interface ChatTransport {
  subscribe(onTurns: (turns: ChatTurn[]) => void, onState: (state: ChatConversationState) => void): () => void;
  sendUserMessage(text: string): Promise<void>;
  setLogForwarding(enabled: boolean): void;
  recover?(action: RecoveryAction): Promise<void>;
}
```

`use-chat.ts` keeps its send-error state and derives the status error instead of setting and retracting it in an effect:

```ts
const [state, setState] = useState<ChatConversationState>(kIdleState);
const [sendError, setSendError] = useState<string | null>(null);
// subscribe effect: reset turns/state/sendError, then transport.subscribe(setTurns, setState)
const statusError = state.status === "error" && !state.recoveryOffered ? unavailableMessage(state.errorCode) : null;
const error = sendError ?? statusError;
const pending = state.status === "generating";
const recover = useCallback(async (action: RecoveryAction) => {
  setSendError(null);
  try { await transport.recover?.(action); } catch (e) { setSendError((e as Error)?.message || "That did not work. Please try again."); }
}, [transport]);
return { turns, status: state.status, error, pending, sendMessage, header, state, ...(transport.recover ? { recover } : {}) };
```

`kTutorUnavailable` moves from `use-chat.ts` to `chat-contract.ts`; no test imports it today, and `use-chat.ts` is its only user.

Tests (`chat-contract.test.ts`): `recoveryAction` and `recoveryButtonLabel` for all five states (asserting `blocked` has neither); `readChatDelivery` rejects each missing field and an unknown state, and drops a non-string `requestId`; `readHighlights` skips empty, whitespace-only and non-string labels, keeps `op` when it is `highlight` or `focus` and drops any other value, ignores extra fields (`interactiveId`, `targetId`), truncates at 256 and returns `undefined` for an all-invalid array; `readChatView` keeps each of the three views and maps a missing or unknown value to `"page"`; `readErrorCode` accepts `PROVIDER_ERROR`, rejects `provider error` and a 65-character code; `noticeText` for a known state, `new_session`, an unknown notice (generic), each resolution and an unknown resolution (generic, R17). `use-chat.test.ts`: an error state with `errorCode` shows the code; `recoveryOffered` suppresses the unavailable message; a send error survives a status change (the case the old retraction logic existed for).

---

### Learner paths, uid and the assistant lookup

**Summary**: `ChatPath` and `chatParentPath` describe the learner offering path and the anonymous page path, the chat identity carries the signed-in uid and offering id for learners, and `matchAssistant` is callable with the Functions emulator honored. Nothing uses the learner path or the lookup yet, and no written doc changes, so behavior is unchanged. (The ref helpers switch to `ChatPath` in the transport step, together with their only caller, so this commit compiles.)

**Files affected**:
- `src/components/chat/chat-contract.ts`: `ChatPath` type.
- `src/firebase-db.ts`: `chatParentPath(path)`; `getFirebaseUid()`; `callMatchAssistant(resourceUrl)`; `useEmulator("localhost", 5001)` for Functions under `?emulator=true`.
- `src/components/chat/chat-eligibility.ts`, `chat-eligibility.test.ts`: `ChatIdentity.learner?: { uid, offeringId }`; `getChatIdentity(portalData, uid?)`.
- `src/components/chat/assistant-lookup.ts` (new), `assistant-lookup.test.ts` (new).
- `src/components/app.tsx`: pass `getFirebaseUid()` to `getChatIdentity` for authenticated portal data (reading `auth()` for an anonymous run is pointless, and the compat auth instance cannot be built under jsdom, which the app tests render in).
- `src/firebase-db.test.ts`: path helper cases, the callable and the emulator target.

**Estimated diff size**: ~260 lines.

```ts
// chat-contract.ts
export type ChatPath =
  // One learner conversation per offering; the activity and page are fields on each doc.
  | { kind: "learner"; source: string; uid: string; offeringId: string }
  | { kind: "anonymous"; source: string; key: string; activityId: number; pageId: number };
```

```ts
// firebase-db.ts (chatParentPath here; the transport step replaces chatPageBasePath and switches
// getChatParentRef/getChatMessagesRef to these signatures)
import "firebase/compat/functions";
import type { ChatPath } from "./components/chat/chat-contract";

export const chatParentPath = (path: ChatPath) => {
  if (path.kind === "anonymous") {
    return `sources/${path.source}/chats/${path.key}/activities/${path.activityId}/pages/${path.pageId}`;
  }
  return `sources/${path.source}/chats/${path.uid}/offerings/${path.offeringId}`;
};
export const getChatParentRef = (path: ChatPath) => getFirestoreDb().doc(chatParentPath(path));
export const getChatMessagesRef = (path: ChatPath) =>
  getFirestoreDb().collection(`${chatParentPath(path)}/messages`);

// The rules compare the learner path's uid with request.auth.uid, so read it from the signed-in user.
export const getFirebaseUid = (): string | undefined => app?.auth().currentUser?.uid ?? undefined;

export const callMatchAssistant = async (resourceUrl: string): Promise<unknown> => {
  const result = await app.functions().httpsCallable("matchAssistant")({ resourceUrl });
  return result.data;
};
```

In `initializeDB`, beside the Firestore emulator line: `app.functions().useEmulator("localhost", 5001);` with the same `queryValueBoolean("emulator")` guard and a matching `console.warn`.

`getChatIdentity` for learners adds, when a uid is passed, `learner: { uid, offeringId: portalData.resourceLinkId }`. (`resource_link_id` joins the owner fields in the transport step: the transport spreads the owner fields onto every doc, and today's rules reject the field on the old path, `firestore.rules:208-212`.) Without a uid or a `resourceLinkId` a learner gets no identity (no chat), since no conversation path can be built; a learner identity carries no `runKey`, so the sidebar picks the learner path from `learner` and the anonymous path from `runKey`, and never falls back from one to the other; `App` signs in (`app.tsx:268`) before `setPortalData`, so the uid is present whenever learner portal data is.

```ts
// src/components/chat/assistant-lookup.ts
// Asks report-service which assistant matches the activity or sequence (requirements C9). The
// server routes every turn itself; the answer selects client behavior, the pages the chat shows
// on and its initial view, so a call that still fails after two retries hides the chat (kLookupFailed).
import { callMatchAssistant } from "../../firebase-db";
import { ChatView, readChatView } from "./chat-contract";

export interface AssistantMatch {
  provider: string;
  intro?: string;
  view: ChatView;
  studentCanChooseView: boolean;
  // The pages the chat appears on; absent means every content page.
  pageIds?: number[];
  forwardLogsWhileClosed: boolean;
}

export const kLookupFailed = "failed";
export type AssistantLookup = AssistantMatch | null | typeof kLookupFailed;

const kRetryDelaysMs = [1000, 4000];
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const lookups = new Map<string, Promise<AssistantLookup>>();

export const readAssistantMatch = (value: any): AssistantMatch | null => {
  if (!value || typeof value.provider !== "string") return null;
  const intro = typeof value.intro === "string" && value.intro.trim() ? value.intro.trim() : undefined;
  const view = readChatView(value.view);
  const studentCanChooseView = value.studentCanChooseView === true;
  const pageIds = Array.isArray(value.pageIds) && value.pageIds.length > 0
    && value.pageIds.every((id: unknown) => typeof id === "number") ? value.pageIds as number[] : undefined;
  const forwardLogsWhileClosed = value.forwardLogsWhileClosed === true;
  return { provider: value.provider, view, studentCanChooseView, forwardLogsWhileClosed, ...(intro ? { intro } : {}), ...(pageIds ? { pageIds } : {}) };
};

const lookUp = async (resourceUrl: string): Promise<AssistantLookup> => {
  for (let attempt = 0; ; attempt++) {
    try {
      return readAssistantMatch(await callMatchAssistant(resourceUrl));
    } catch (e) {
      const retrying = attempt < kRetryDelaysMs.length;
      console.warn(`[chat] assistant lookup failed; ${retrying ? "retrying" : "hiding the tutor"}:`,
        (e as Error)?.message);
      if (!retrying) return kLookupFailed;
      await wait(kRetryDelaysMs[attempt]);
    }
  }
};

export const matchAssistant = (resourceUrl: string): Promise<AssistantLookup> => {
  let lookup = lookups.get(resourceUrl);
  if (!lookup) {
    lookup = lookUp(resourceUrl);
    lookups.set(resourceUrl, lookup);
  }
  return lookup;
};

export const clearAssistantLookupsForTests = () => lookups.clear();
```

Tests: `assistant-lookup.test.ts` mocks `callMatchAssistant` and checks a match, `null`, a malformed result (no `provider`), `view` read as `"activity"` and `"sequence"` and defaulted to `"page"` when missing or unknown, `studentCanChooseView` true only for a literal `true`, `pageIds` kept when it is a non-empty array of numbers and dropped when empty or holding a string, `forwardLogsWhileClosed` true only for a literal `true`, a call rejected once then answered (resolves the match after the 1 s wait, one warning), a call rejected three times (resolves `kLookupFailed` after 1 s and 4 s, three warnings, with jest fake timers advancing the waits), a whitespace intro dropped, and one call for two lookups of the same URL. `chat-eligibility.test.ts`: learner identity carries `learner`; learner without uid is `null`; anonymous is unchanged and has no `learner`. `firebase-db.test.ts`: `chatParentPath` for the anonymous and learner paths, asserting the exact strings; `callMatchAssistant` sending only `{resourceUrl}` and returning the result's data; and `?emulator=true` pointing Functions at `localhost:5001`.

---

### Firestore transport on the learner paths

**Summary**: `FirestoreTransport` takes a `ChatPath`, its activity id and a live-context getter, stops creating parents, stamps `activityId`, `pageId`, `pageVisitId` and the learner `resource_link_id` on every doc, and reads the rest of the contract: `errorCode`, `delivery`, highlights, assistant `pageId`, and `delivery` notice docs. It gains `recover()` and refuses a send while the recovery row shows.

**Files affected**:
- `src/components/chat/transport-firestore.ts`
- `src/components/chat/transport-firestore.test.ts`
- `src/components/chat/chat-log-forwarder.ts`, `chat-log-forwarder.test.ts`: `ChatLogPayload.pageId` and `pageVisitId`; `ChatLogSink.currentPageId?()` and `currentPageVisitId?()`; the page and visit are stamped when a log is queued.
- `src/firebase-db.ts`, `src/firebase-db.test.ts`: `getChatParentRef(path)` and `getChatMessagesRef(path)` built on `chatParentPath`; `chatPageBasePath` deleted.
- `src/components/chat/chat-eligibility.ts`, `chat-eligibility.test.ts`: learner owner fields gain `resource_link_id: portalData.resourceLinkId`.
- `src/components/chat/chat-sidebar.tsx`: the one constructor call (`chat-sidebar.tsx:66`) passes `path` (learner when `identity.learner` is set, else anonymous with `page.id`), `activityId` and `getLive: () => ({ pageId: page.id, pageVisitId, hints })`, inside today's per-page memo (`pageVisitId` comes from the `visit` ref the sidebar step also uses: a new id whenever `page.id` differs from the ref's; a `useMemo` keyed on `page.id` draws an unnecessary-dependency lint warning), so the commit compiles; the sidebar step restructures it. `ChatPath.activityId` is a number, so this step also sends an activity without a numeric `id` to the dry run (`useDebug` gains `|| typeof activity.id !== "number"`) and deletes `hashString` and the `url-`/`"standalone"` fallback (`chat-sidebar.tsx:35-43,55-56`); with the fallback kept, `activityId` is `string | number` and `tsc` rejects the path.
- Comments that describe the removed parent creation are updated: the `Send:` lines of the `transport-firestore.ts` header (`:4-6`).

**Estimated diff size**: ~500 lines (the test file is about 60% of it; ~120 lines of `ensureParent` code and tests are deleted).

Options:

```ts
export interface FirestoreTransportOptions {
  path: ChatPath;
  ownerFields: ChatOwnerFields;
  activityUrl?: string;
  // An activity change remounts the sidebar and builds a new transport, so the activity is fixed.
  activityId: number;
  // Read at write time, so one transport serves every page of the activity.
  getLive: () => { pageId: number; pageVisitId: string; hints: OrientationHints; panelOpen?: boolean };
}
```

- **Removed:** `ensureParent`, `parentEnsured`, the `parentRef().set` create (`transport-firestore.ts:298`, and the `parentSet` mock in its test), and the "revive the listener after ensureParent" branches in `scheduleReattach`. The parent listener still re-attaches after an error with backoff; a missing parent is readable (requirements C8), so on the new rules the first snapshot simply reports "does not exist".
- **Writes:** `sendUserMessage` writes `{kind:"user", text, createdAt, activityUrl, activityId, pageId: live.pageId, sequenceTitle, activityTitle, activityIndex, activityCount, ...ownerFields}`, picking the four hint fields explicitly as `transport-firestore.ts:333-336` does today (never `...hints`: `OrientationHints` also carries `pageNumber` and `pageCount`, which the rules' `hasOnly` field list rejects); `forwardLog` writes `{kind:"log", createdAt, activityUrl, activityId, pageId: payload.pageId ?? live.pageId, interactive_id, interactive_url, action, value, data, ...ownerFields}`; `recover(action)` writes `{kind:"recovery", createdAt, action, recoveryId: delivery.id, activityId, pageId: live.pageId, ...ownerFields}`. Every one of these docs, on both paths, also carries `pageVisitId` (`live.pageVisitId`, or the log payload's for a log). The learner owner fields include `resource_link_id`; the anonymous ones are unchanged.
- **`currentPageId()`** and **`currentPageVisitId()`** return `getLive().pageId` and `.pageVisitId`, so the forwarder stamps the emitting page and visit when the log is queued (the interactive is on the current page at that moment, `app.tsx:686` mounts only the current page).
- **Reads:** every mapped turn carries the doc's `activityId` and `pageId` when they are numbers. The messages snapshot maps `user` to `{sender:"user", pageId}`; `assistant` with non-null `userText` to `{sender:"assistant", pageId, highlights: readHighlights(d.highlights)}`; `delivery` to `{sender:"system", text: noticeText(d.notice, d.resolution), pageId}`. For the wait computation a resolved `delivery` doc counts as a reply (it ends the wait it answered); an unresolved one does not. The parent snapshot stores `status`, `readErrorCode(errorCode)` and `readChatDelivery(delivery)`.
- **State:** `emitState()` computes

```ts
const inProgress = this.parentStatus === "generating" && !this.replyTimedOut;
const recoveryOffered = !!this.delivery && !inProgress;
const failed = (recoveryOffered && this.delivery!.state !== "closed") || this.parentStatus === "error"
  || this.messagesReadError || this.parentReadError || (this.replyTimedOut && !this.delivery);
const status: ChatStatus = failed ? "error" : recoveryOffered ? "idle" : this.awaitingReply ? "generating" : "idle";
const errorCode = this.messagesReadError || this.parentReadError ? kClientReadFailedCode
  : this.parentStatus === "error" ? this.parentErrorCode
  : this.replyTimedOut ? kClientTimeoutCode : undefined;
this.onState?.({ status, errorCode, delivery: this.delivery, recoveryOffered });
```

- **Send guard:** `sendUserMessage` throws `"Resolve the saved message before sending another one."` while `recoveryOffered`.
- **`recover(action)`:** throws `"This recovery action is no longer available."` unless a delivery is present and `action === recoveryAction(delivery.state)`; after the write it clears `replyTimedOut` and restarts the reply timer for the pending message, so a "Check for reply" that is being processed shows the typing indicator again rather than the old row.

Tests (rewritten around `ChatPath`; the mock's `getChatMessagesRef`/`getChatParentRef` record the path they were called with):
- learner path: the refs get the learner offering `ChatPath`; user, log and recovery docs carry the transport's `activityId`, `pageId`, `pageVisitId` and `resource_link_id`, and user and log docs carry `activityUrl`; a `getLive` that changes page between two sends stamps two different `pageId`s on one transport.
- anonymous path: docs carry `run_key` and `pageVisitId`, and no `resource_link_id`; `activityId`, `pageId` and `activityUrl` on log docs; a turn read back carries its doc's `activityId`.
- a written `user` doc's keys are exactly the C4 set (the four hint fields, no `pageNumber` or `pageCount`) on a learner path and on the anonymous path, with `getLive` returning hints that include `pageNumber` and `pageCount`, so the test fails if `...hints` comes back.
- no parent write ever happens (`set` is not on the mock any more, so a call would throw).
- the messages query stays owner-constrained for both kinds (existing test, updated).
- highlights mapped and filtered; a delivery notice becomes a `system` turn with the contract wording; a resolved notice ends the wait, an unresolved one does not.
- state: `status:"error"` with `errorCode` reports the code; a read error reports `CLIENT_READ_FAILED`; a timeout without delivery reports `CLIENT_TIMEOUT`; `delivery` with `generating` is not offered until the timeout; `delivery` with `error` is offered; `closed` is offered with `status:"idle"`; each of the five states round-trips.
- `recover`: writes the control with the current `delivery.id`; refuses a mismatched action and a missing delivery; restarts the timeout.
- send refused while offered, allowed while a turn is merely in progress.
- forwarder: a log queued on page A and flushed after `currentPageId()` changes to B keeps `pageId` A and A's `pageVisitId`.

The kept tests for re-subscribe backoff, the reply timeout and the silent reply carry over with the new constructor.

---

### Chat panel: dividers, views, highlights, errors and recovery

**Summary**: The presentational changes: page and activity dividers as headings in the wider views, the view control, highlight labels, delivery notices, the error code, the intro, the recovery row and the composer lock. The panel title becomes an `h2` so the `h3` dividers sit under it.

**Files affected**:
- `src/components/chat/chat.tsx`, `chat.test.tsx`
- `src/components/chat/chat.scss`
- `src/components/chat/use-chat.ts` (exposes `state` and `recover`, done in the first step)

**Estimated diff size**: ~380 lines.

New `Chat` props: `intro?: string`, `view?: ChatView`, `views?: ChatView[]`, `onViewChange?: (view: ChatView) => void`, `current?: ChatLocation`, `dividerLabel?: (at: ChatLocation, withActivity: boolean) => string`, where `ChatLocation` is `{ activityId?: number; pageId: number }`. Filtering needs `view` and `current`, dividers also need `dividerLabel`, and the view control needs `onViewChange` and more than one entry in `views`; without them every turn is shown and the panel renders as today.

- **Visible turns:** `"page"` keeps turns whose `activityId` and `pageId` both equal `current`'s; `"activity"` keeps turns whose `activityId` equals `current.activityId`; `"sequence"` keeps every turn. Matching on both ids matters because a page id can repeat across a sequence's activities (`src/data/sample-sequence.json` uses 1000 in all five).
- **Dividers:** none in `"page"` view, as today. In `"activity"` and `"sequence"` view, while mapping visible turns, a turn whose `pageId` is defined and whose `activityId` or `pageId` differs from the previous visible turn's (or is the first) is preceded by `<h3 className="chat-page-divider" data-cy="chat-page-divider">{dividerLabel(turn, view === "sequence" && (first || turn.activityId !== previous.activityId))}</h3>`.
- **View control:** in the header actions, `<div role="group" aria-label="Show messages from" data-cy="chat-view-control">` with one `<button aria-pressed={v === view}>` per entry of `views`, labeled "This page", "This activity" and "Whole sequence".
- **Reply text:** an assistant bubble renders `userText` through `textBoldSegments(text)`, which splits on paired `**` markers into `{text, bold}` segments; bold segments render as `<strong>`, the rest as text, and an unpaired `**` stays as typed. React text nodes only, never `dangerouslySetInnerHTML`; newlines already survive (`chat.scss` `pre-wrap`). The copied transcript keeps the markers as typed.
- **Highlights:** after an assistant bubble with `highlights`, a visually hidden "Tutor points to:" and `<ul className="chat-highlights" data-cy="chat-highlights">` with one `<li>` per label; plain text. The live region reads the reply followed by "Tutor points to:" and the labels.
- **System turns:** `className="chat-row system"`, visually hidden prefix "Delivery notice:", excluded from `lastAssistantText` (the live region) and copied as `**Delivery notice:**`.
- **Intro:** `<div className="chat-intro" data-cy="chat-intro">{intro}</div>` at the top of the message list; when there is an intro the empty-state text is not shown. Not in the live region or the copy.
- **Recovery row:** inside an always-mounted `<div role="status" data-cy="chat-recovery-status">` (a live region inserted together with its text is not reliably announced), when `state.recoveryOffered && state.delivery`:

```tsx
<div className="chat-recovery" data-cy="chat-recovery">
  <p>{deliveryMessage(delivery.state)} <span className="chat-recovery-code">(Code: {delivery.code})</span></p>
  {label && action && recover &&
    <button type="button" disabled={recovering} data-cy="chat-recovery-action"
      onClick={async () => { setRecovering(true); try { await recover(action); } finally { setRecovering(false); } }}>
      {label}
    </button>}
</div>
```

  where `action = recoveryAction(delivery.state)` and `label = recoveryButtonLabel(delivery.state)`.
- **Composer:** input and send are `disabled` while `sending`, as today. While `state.recoveryOffered` they get `aria-disabled="true"` instead (so a focused input keeps focus when the row appears), and the submit handler returns early. When `recoveryOffered` goes from true to false after a recovery action in this panel, an effect focuses the composer, beside the existing refocus after a send (`chat.tsx:154-158`); a row cleared by the backend with no action taken does not move focus.
- **Copy:** `buildChatTranscript(visibleTurns, title, dividerLabel)` copies the visible turns and writes `#### <divider label>` at each divider.

Tests (`chat.test.tsx`, rendering `Chat` with a hand-built `UseChatResult`):
- dividers: three turns in activity A on pages 1, 1, 2 produce two `h3`s with the right labels; `view="page"` with `current` A/2 shows one turn and no divider; `"activity"` hides a turn from activity B, and `"sequence"` shows it after a divider whose label was asked for with `withActivity` true; turns on page 1000 of activities A and B are told apart in `"page"` view. The `dividerLabel` prop supplies each divider's text (the "Earlier page" wording belongs to the sidebar's label function and is tested in the sidebar step).
- the view control renders one button per entry of `views`, exposes the current one with `aria-pressed`, and calls `onViewChange`; it is absent with a single view.
- `textBoldSegments`: `"a **b** c"` gives one bold segment; `"a **b"` keeps the `**`; `"**a** **b**"` gives two; `"<b>x</b>"` renders as literal text.
- highlights render as a labeled list after the reply; a reply without highlights has no list.
- a system turn has the "Delivery notice:" prefix and is not announced in the live region.
- the error row shows "(Error code: PROVIDER_ERROR)".
- recovery row per state: the button label for the four actionable states, none for `blocked` with "support required" in the text; clicking calls `recover` with the action and disables the button until it settles; the composer has `aria-disabled="true"` and no `disabled` while offered, keeps focus when the row appears while it is focused, and refuses Enter; after clicking the action and the row clearing, the composer has focus.
- intro shown, not copied, not announced.
- the transcript copy includes page headings and "Delivery notice".

---

### One transport per conversation in the sidebar

**Summary**: `ChatSidebar` runs the assistant lookup first and shows a learner's panel once it answers, then builds one transport per mount: one for the activity's pages on a learner's offering conversation (an activity change remounts it on the same path), and one per page for anonymous runs, the dry run and the fake. It does this without the `eslint-disable`, keeps log forwarding on while closed for an assistant that asks for it (`forwardLogsWhileClosed`), closes the panel on a page change in the page view (as today) and keeps it open across the activity's pages in the wider views, and opens in the assistant's view with a control when `studentCanChooseView` is set. `App` passes the offering's outline (activities and their visible pages) for divider labels.

**Files affected**:
- `src/components/chat/chat-sidebar.tsx`, `chat-sidebar.test.tsx`
- `src/utilities/chat-flag.ts`, `chat-flag.test.ts`: `resolveChatDebugMode()` replaces `resolveChatDebug()` (its only caller is the sidebar).
- `src/components/app.tsx`: `outline={(sequence?.activities ?? [activity]).map(a => ({ id: a.id, name: a.name, pages: this.getVisiblePages(a) }))}` on `ChatSidebar`, so other activities' pages are numbered with the same visibility rule (`app.tsx:215`).

**Estimated diff size**: ~300 lines.

```ts
// chat-flag.ts
export type ChatDebugMode = "off" | "dry-run" | "fake";
// `?chatDebug=fake` runs the fake assistant; a bare `?chatDebug` or any
// other value except `false` keeps the dry run that shows what would be sent.
export const resolveChatDebugMode = (): ChatDebugMode =>
  !queryValueBoolean("chatDebug") ? "off"
    : queryValue("chatDebug") === "fake" ? "fake" : "dry-run";
```

The sidebar splits in two, because hooks cannot wait: `ChatSidebar` runs the lookup and renders nothing for a learner until it answers, and `ChatPanel` (today's body) receives the answer as a prop. On a page outside the match's `pageIds`, `ChatSidebar` renders nothing, so `ChatPanel` and its transport unmount there and the conversation is subscribed again on the next listed page (the stored conversation is unchanged; the panel starts closed). The lookup state lives in `ChatSidebar`, which stays mounted across the activity's pages, so it is not repeated. A cached lookup answers on the next tick, so after the first page the wait is invisible; `App` keys the container by activity (`app.tsx:561`), so a new activity mounts a new `ChatSidebar` and a new lookup.

```tsx
export const ChatSidebar: React.FC<IProps> = (props) => {
  const debugMode = resolveChatDebugMode();
  const { activityUrl, learner } = props.identity;
  const lookupUrl = debugMode === "off" && learner ? activityUrl : undefined;
  const [match, setMatch] = useState<AssistantLookup | undefined>(lookupUrl ? undefined : null);
  useEffect(() => {
    if (!lookupUrl) return;
    let current = true;
    matchAssistant(lookupUrl).then(result => { if (current) setMatch(result); });
    return () => { current = false; };
  }, [lookupUrl]);
  // pageIds decide whether the panel shows on this page and view what it shows first, so a learner's panel waits.
  if (match === undefined || match === kLookupFailed) return null;
  if (match?.pageIds && !match.pageIds.includes(props.page.id)) return null;
  return <ChatPanel {...props} debugMode={debugMode} match={match} />;
};
```

`ChatPanel` shape (the lint check in the Open Questions confirms it passes `exhaustive-deps` as written):

```tsx
const { fullWidth, activity, page, hints, identity, outline, debugMode, match } = props;
const { source, runKey, activityUrl, learner } = identity;
const { run_key, platform_user_id, platform_id, context_id, resource_link_id } = identity.ownerFields;
const uid = learner?.uid;
const offeringId = learner?.offeringId;
// The contract types activityId as a number (requirements C4), so an id-less activity takes the dry run.
const activityId = activity.id;

// Latest page, page visit, hints and open state, read by the transport when it writes.
const visit = useRef<{ pageId: number; id: string } | null>(null);
if (!visit.current) visit.current = { pageId: page.id, id: newPageVisitId() };
if (visit.current.pageId !== page.id) visit.current = { pageId: page.id, id: newPageVisitId() };
const live = useRef({ page, hints, pageVisitId: visit.current.id, open });
live.current = { page, hints, pageVisitId: visit.current.id, open };

const isLive = debugMode === "off" && !!activityUrl && typeof activityId === "number";
// A learner has one conversation for the offering; anonymous runs, the dry run and the fake are per page.
const offeringConversation = isLive && !!learner;
const pageScopedId = offeringConversation ? undefined : page.id;

const transport: ChatTransport = useMemo(() => {
  const getLive = () => ({ pageId: live.current.page.id, pageVisitId: live.current.pageVisitId,
    hints: live.current.hints, panelOpen: live.current.open });
  if (debugMode === "fake") return new FakeAssistantTransport();   // fake's step
  const path: ChatPath | undefined = !isLive || typeof activityId !== "number" ? undefined
    : uid && offeringId ? { kind: "learner", source, uid, offeringId }
    : runKey ? { kind: "anonymous", source, key: runKey, activityId, pageId: pageScopedId as number }
    : undefined;
  if (!path || typeof activityId !== "number") {
    return new DebugTransport({ activity, page: live.current.page, hints: live.current.hints });
  }
  const ownerFields = { run_key, platform_user_id, platform_id, context_id, resource_link_id };
  return new FirestoreTransport({ path, activityId, ownerFields, activityUrl, getLive });
}, [debugMode, isLive, activity, source, runKey, uid, offeringId, activityId, pageScopedId, activityUrl,
    run_key, platform_user_id, platform_id, context_id, resource_link_id]);
```

`pageScopedId` is `undefined` exactly when the conversation is the offering's, so a learner's transport is kept across the activity's pages and an anonymous, dry-run or fake one is rebuilt on navigation.

- **No fallback activity id.** The transport step deleted `hashString` and the `url-`/`"standalone"` fallback: the contract's `activityId` is a number equal to the path segment. Most bundled samples have no `id` but do have an `activityUrl` (`getResourceUrl()` returns the sample name, `src/lara-api.ts:6-15`), so without `?chatDebug` they took the live transport under a `url-` hash id; they now take the dry run, as C1 requires. A sample with a numeric id (the sample sequences, for one) still takes the live transport without `?chatDebug`, as on master. The second `typeof` check narrows the type inside the memo.
- **Comments.** Comments that describe the per-page, open-only contract are updated or deleted: `transport.ts:45-48` and `:135-136`, `chat-log-forwarder.ts:3-6`, `use-chat.ts:35-36`, `transport-firestore.ts:266-269`, and the sidebar's own header and memo comments.
- **Hints no longer rebuild the transport.** They are read through `getLive` at send time, so a sequence title that loads late reaches the next message without dropping the subscription. This is what removes the reason for the old disable comment.
- **Lookup:** `const forwardLogsWhileClosed = !!match?.forwardLogsWhileClosed;` and `const intro = match?.intro;`. `ChatPanel` receives only `AssistantMatch | null`; a failed lookup never reaches it.
- **Forwarding:** `const forwarding = open || forwardLogsWhileClosed;` and the effect depends on `[transport, forwarding]`, so opening and closing the panel of an assistant that forwards while closed does not unregister the sink and discard queued logs.
- **Open state:** the panel closes on a page change for a per-page conversation (anonymous runs, the dry run and the fake, as today) and for an offering conversation in `"page"` view, and keeps its state in the wider views. The view is state, so the effect reads it through a ref and depends on `page.id` alone, which keeps `exhaustive-deps` satisfied without firing when the student switches views: `const closesOnPageChange = useRef(false); closesOnPageChange.current = !offeringConversation || view === "page";` then `useEffect(() => { if (!closesOnPageChange.current) return; closedByNav.current = true; setOpen(false); }, [page.id]);`. An activity change remounts the sidebar (`app.tsx:561` keys the container by activity).
- **View:** `const multiActivity = outline.length > 1;` `chatViews(canChoose, multiActivity)` returns `["page", "activity"]`, plus `"sequence"` when `multiActivity`, and `shownView(view, multiActivity)` maps `"sequence"` to `"activity"` when not (both exported from the sidebar module). The initial view is `shownView(match?.view ?? kChatDefaultView, multiActivity)`; `views` is `chatViews(...)` when `match?.studentCanChooseView`, else just the initial view. `const [view, setView] = useState<ChatView>(initialView)` lives here so it survives closing and reopening within the activity. `Chat` gets `view`, `views`, `onViewChange: setView`, `current: { activityId, pageId: page.id }` and `dividerLabel` built from `outline` ("Page N: name", "Page N" without a name, "Activity M: name, page N: name" when `withActivity`, "Earlier page" when the activity or page is not in the outline). `view`, `current`, `dividerLabel` and the view control are passed only when `offeringConversation`, so a per-page conversation renders as today.
- **Transcript title:** today's page-scoped title for `"page"` (and for anonymous runs), `activity.name` for `"activity"`, `hints.sequenceTitle ?? activity.name` for `"sequence"`.

Tests (`chat-sidebar.test.tsx`, which already renders with the dry run; add a mocked `FirestoreTransport` module and `assistant-lookup` for the live cases):
- nothing renders for a learner until the lookup resolves, and nothing renders when it resolves `kLookupFailed`.
- with `pageIds: [2]`, nothing renders on page 1 and the panel renders on page 2; moving from page 2 to page 1 unregisters the log sink (the transport unmounts with the panel).
- rerendering with a new `page` keeps the same transport instance for a learner, whatever the match's `view` (the mock counts constructions), and builds a new one for an anonymous identity; the learner `ChatPath` is the offering path and the transport gets the activity's id; remounting with the next activity of a sequence builds a transport on the same `ChatPath`.
- rerendering with new `hints` does not rebuild the transport.
- the panel closes on a page change for a learner in `"page"` view (and for a match of `null`); with `view: "activity"` it stays open across a page change and across a `fullWidth` change, and switching the view does not close it; it closes on a page change for an anonymous run.
- view: opens in the match's `view`, and in `"page"` for a `null` match; `"sequence"` opens as `"activity"` with a one-activity outline; no control without `studentCanChooseView`; with it, two choices for one activity and three for a multi-activity outline.
- log sink: lookup `null`, and a match with `forwardLogsWhileClosed: false`, registered only while open (existing test, kept); a match with `forwardLogsWhileClosed: true` registered while closed (whatever its `provider`), and toggling the panel does not unregister it.
- lookup: not called for anonymous identities; called once for a learner.
- `dividerLabel`: "Page 2: <name>" for a named visible page, "Page 3" for an unnamed one, "Activity 2: <name>, page 1: <name>" with `withActivity`, and "Earlier page" for an activity or page not in the outline.
- `chat-flag.test.ts`: the four forms of `chatDebug`.

---

### Delivery receipts

**Summary**: A reply with `needsReservation` is shown only after ForeverLearning grants its reservation, and the panel reports what happened through `receipt` docs (requirements R28 to R30, C4 and C11). The transport owns this, because it already sees every doc and writes every one AP sends; the sidebar tells it when the panel opens or closes and when the page visit changes.

**Files affected**:
- `src/components/chat/transport.ts`: optional `ChatTransport.presentationChanged?(): void`; `ChatTurn.quiet?: boolean`, a past message that is never a new arrival.
- `src/components/chat/chat.tsx`, `chat.test.tsx`: `lastAssistantText` (the live region) skips quiet turns, and the auto-scroll effect depends on the id of the last turn that is not quiet and on the view, instead of `turns`, so a quiet turn neither scrolls nor is announced while a view switch still scrolls to the newest message.
- `src/components/chat/transport-firestore.ts`, `transport-firestore.test.ts`
- `src/components/chat/chat-sidebar.tsx`, `chat-sidebar.test.tsx`: an effect on `[transport, open, pageVisitId]` (with `const pageVisitId = visit.current.id;`, since a ref's `.current` is not a valid dependency) calls `transport.presentationChanged?.()`.

**Estimated diff size**: ~400 lines (about two thirds tests).

- **Reading receipts:** the messages snapshot collects `receipt` docs by `sourceMessageId` (status, and `mayPresent` on the `reserved` one). They are never turns.
- **Which replies are held:** an `assistant` doc with non-null `userText`, `needsReservation: true` and no decision yet (no receipt, or a `reserved` one still waiting for `mayPresent`) is not a turn. It becomes an ordinary turn when this transport reserved it and `mayPresent` is `true`, or when it has a `rendered` receipt. It becomes a quiet turn (`quiet: true`) when it is `historyOnly: true`, when `mayPresent` is `false`, or when its final receipt is `stale`, `unavailable` or `unknown`. Every other `assistant` doc maps as before, including a silent one (`userText: null`), which ends the wait and gets no receipt even with `needsReservation: true` (requirements R28: AP never reserves a silent reply, in the panel or in an interactive). A held reply still ends the wait for the reply timeout, so it is not reported as `CLIENT_TIMEOUT`, and, when it answers the student's own `user` doc, `status` stays `"generating"` while it is held (a held reply to a log-started turn leaves `status` alone, per C5): while the panel is closed it waits for the panel to open, and once reserved it waits up to the reply timeout for the grant.
- **The reply's visit:** the `pageVisitId` (and `activityId`, `pageId`) of the doc named by its `sourceMessageId`; a reply whose source doc carries none gets `unknown`, written with the current visit, activity and page, since a receipt's `pageVisitId` is required.
- **Decisions, run after each snapshot and each `presentationChanged()`**, for each held reply, writing each receipt at most once (a `Set` of `sourceMessageId:status` keys, so a snapshot that arrives before the write lands does not write it again):
  - no receipt, the reply's visit is the current one and `panelOpen`: write `reserved`.
  - no receipt and the reply's visit is not the current one: write `stale`.
  - reserved by this transport, not refused and with no final receipt: write `stale` if the reply's visit is not the current one; otherwise write `unavailable` if the panel is closed; otherwise, with `mayPresent: true` and no final receipt, emit it as a turn and write `rendered`.
  - `reserved` by another load with no `mayPresent`: write `stale` if the reply's visit is not the current one (a reservation found on load always belongs to an earlier visit). AP cannot tell an earlier load from a second tab or device open on the same offering, so two live loads mark each other's held replies `stale` and each shows them quietly. Accepted: the reply stays in both histories, and treating unknown visits as live would leave every reply interrupted by a reload unresolved until the backend expires it.
  - a reservation this transport made that has no `mayPresent` after the reply timeout (`kReplyTimeoutMs`): write `unavailable`, so the wait ends.
  - a `reserved` write the rules reject: the reply can never be granted, so it maps as a quiet turn and ends the wait.
  - `reserved` with `mayPresent: true` and no final receipt, not reserved by this transport (found on load): write `unknown`.
  - `mayPresent: false`, or a final receipt: no receipt; the reply maps as above.
- **Unsubscribe:** a reservation this transport made that has no final receipt is reported `unavailable`, best effort.
- **Receipt doc:** `{kind:"receipt", createdAt, sourceMessageId, component:"message", stepId:"", status, pageVisitId, activityId, pageId, ...ownerFields}`, with the reply's visit, activity and page.

Tests (`transport-firestore.test.ts`, feeding snapshots through the existing mock):
- a reply without `needsReservation` shows with no receipt (OpenAI, as today).
- granted: `reserved` is written with the reply's visit; the reply is not a turn until `mayPresent: true` arrives, then it is, and `rendered` is written once.
- refused: `mayPresent: false` makes the reply a quiet turn and writes nothing more.
- a reply whose visit is not the current one writes `stale` and becomes a quiet turn; a visit change after reserving writes `stale`; closing the panel after reserving writes `unavailable`; a reply that arrives while the panel is closed is not reserved until it opens.
- `historyOnly` is a quiet turn and is never reserved.
- a silent reply (`userText: null`) with `needsReservation: true` that arrives while the panel is closed ends the wait (`status` leaves `"generating"`) and writes no receipt, and the same with the panel open.
- a load that finds `reserved` with `mayPresent: true` and no final receipt writes `unknown` and maps the reply as a quiet turn; a load that finds `rendered` shows it with no new receipt.
- two snapshots before a write lands produce one receipt.
- a held reply ends the reply timeout and keeps `status` `"generating"` until it is shown.

`chat.test.tsx`: a quiet assistant turn renders in the list, is not in the live region and does not scroll the list; an ordinary turn after it does both.

`chat-sidebar.test.tsx`: opening and closing the panel and a page change each call `presentationChanged`; `getLive` reports a new `pageVisitId` after a page change and after leaving a page and returning to it.

---

### Fake assistant and Cypress

**Summary**: A no-backend transport selected by `?chatDebug=fake`, with scripted commands for canned replies, highlights, errors and every delivery and recovery state, replying in a later task; Cypress tests drive it on a sample activity. Like the dry run it is per page, with no lookup, so the panel treats it as an activity with no assistant entry.

**Files affected**:
- `src/components/chat/transport-fake.ts` (new), `transport-fake.test.ts` (new)
- `src/components/chat/chat-sidebar.tsx`: the `FakeAssistantTransport` branch.
- `cypress/e2e/chat.test.ts`, `cypress/support/elements/chat.js`

**Estimated diff size**: ~260 lines.

```ts
// src/components/chat/transport-fake.ts
// An assistant with no backend, for `?chatDebug=fake`: canned replies, highlights, error codes
// and every delivery state, driven by the message text so tests can reach each one, through the
// same ChatTurn and ChatConversationState shapes the live transport emits.
import { ChatConversationState, ChatTransport, ChatTurn, kIdleState } from "./transport";
import {
  ChatDelivery, DeliveryState, kRecoveryUnavailable, kSendWhileRecoveryOffered, noticeText, recoveryAction, RecoveryAction
} from "./chat-contract";

const kFakeCodes: Record<DeliveryState, string> = {
  retryable: "HTTP_429", unknown: "DELIVERY_UNCONFIRMED", failed: "FAKE_TURN_FAILED",
  blocked: "FAKE_IDEMPOTENCY_CONFLICT", closed: "FAKE_SESSION_ENDED",
};

export class FakeAssistantTransport implements ChatTransport {
  private turns: ChatTurn[] = [];
  private state: ChatConversationState = kIdleState;
  private seq = 0;
  private onTurns?: (turns: ChatTurn[]) => void;
  private onState?: (state: ChatConversationState) => void;

  subscribe(onTurns: (t: ChatTurn[]) => void, onState: (s: ChatConversationState) => void) {
    this.onTurns = onTurns; this.onState = onState;
    this.emit();
    return () => { this.onTurns = undefined; this.onState = undefined; };
  }

  setLogForwarding() { /* no logs */ }

  // Resolves once the message is recorded; the reply follows in a later task, as a real backend's would.
  async sendUserMessage(text: string) {
    if (this.state.recoveryOffered) throw new Error(kSendWhileRecoveryOffered);
    const userId = this.push({ sender: "user", text });
    this.setState({ status: "generating", recoveryOffered: false });
    setTimeout(() => this.reply(text, userId), 0);
  }

  // Resolves once the action is accepted; its outcome follows in a later task.
  async recover(action: RecoveryAction) {
    const delivery = this.state.delivery;
    if (!delivery || recoveryAction(delivery.state) !== action) {
      throw new Error(kRecoveryUnavailable);
    }
    setTimeout(() => this.recovered(action, delivery.state), 0);
  }

  private reply(text: string, userId: string) {
    const command = text.trim().toLowerCase();
    const failure = (["retryable", "unknown", "failed", "blocked", "closed"] as DeliveryState[])
      .find(s => command === `/${s}`);
    if (failure) {
      this.push({ sender: "system", text: noticeText(failure, undefined) });
      const delivery: ChatDelivery = {
        id: `fake-delivery-${this.seq++}`, messageId: userId, state: failure, code: kFakeCodes[failure],
      };
      this.setState({ status: failure === "closed" ? "idle" : "error", delivery, recoveryOffered: true });
    } else if (command === "/error") {
      this.setState({ status: "error", errorCode: "FAKE_ERROR", recoveryOffered: false });
    } else {
      const highlight = command === "/highlight";
      this.push({
        sender: "assistant",
        text: highlight ? "Look at the wind controls and the terrain map." : `You said: "${text}". What do you notice?`,
        ...(highlight ? { highlights: [{ label: "Wind speed" }, { label: "Terrain map" }] } : {}),
      });
      this.setState(kIdleState);
    }
  }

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

  private push(turn: Omit<ChatTurn, "id">): string {
    const id = `fake-${this.seq++}`;
    this.turns.push({ id, ...turn });
    this.emit();
    return id;
  }

  private setState(state: ChatConversationState) { this.state = state; this.emit(); }

  private emit() { this.onTurns?.([...this.turns]); this.onState?.(this.state); }
}
```

Unit tests (jest fake timers): a send or `recover` resolves with no reply or outcome yet, and the reply arrives after `jest.runAllTimers()`; each command's turns and state; `recover` per action, including refusing a stale or mismatched action; a send refused while offered.

Cypress (`chat.test.ts`, a new `describe("fake assistant")` with `?activity=sample-activity-1&chat=true&chatDebug=fake`):
- a plain message gets the canned reply.
- `/highlight` shows the two labels.
- `/failed` shows the recovery row with "Continue conversation", the composer has `aria-disabled="true"`, and clicking the action clears the row and focuses the composer.
- `/blocked` shows "support required" with no button.

The views, dividers and view control are covered by the panel and sidebar unit tests, which set `view` and `studentCanChooseView` through the mocked lookup, so no Cypress test needs a non-default view.

The existing dry-run test "swaps the conversation when the student navigates to another page" stays as is: dry runs are still per page. The file's header comment (`chat.test.ts:12-15`) says a sample takes the live transport without `chatDebug`; an id-less sample now takes the dry run, so that reason is rewritten (the flag is still needed for the dry-run rows the tests assert). `chat.js` gains `getHighlights`, `getRecovery`, `getRecoveryAction`, `getAssistantRows`.

---

### README

**Summary**: Document the chat parameters.

**Files affected**: `README.md`

**Estimated diff size**: ~25 lines.

A "Chat parameters" subsection beside the other URL parameters: `chat` (`?chat` or `?chat=true` shows the tutor panel on content pages, for signed-in learners and anonymous runs with a real run key; which tutor answers, and on which pages, is decided by report-service from the activity) and `chatDebug` (bare or `true`: dry run showing what would be sent, no backend; `fake`: the fake assistant, with its commands). `emulator=true` (Firestore on `localhost:9090` and Functions on `localhost:5001`, for report-service's emulators) goes under "User data loading", since it moves all of the app's Firestore traffic.

## Open Questions

<!-- Implementation-focused questions only. Requirements questions go in requirements.md. -->

### RESOLVED: Judgment call: how does the sidebar build one transport per activity without the lint disable?
**Options considered**:
- A) Depend only on primitive identity values and read the page and hints through a ref at write time.
- B) Keep the transport per page and switch subscriptions inside a wrapper.
- C) Keep the hint values in the deps and rebuild on hint changes.

**Decision**: A. The page and hints are inputs to each write, not to the conversation's identity, so they belong in a getter. C would drop and re-attach the subscription whenever a sequence title arrives. A throwaway component with this exact shape passed the repo's `eslint` (`react-hooks/exhaustive-deps` on), and the same file with one dependency removed was flagged, so the check can fail. The two-component shape (`ChatSidebar` waiting on the lookup, `ChatPanel` building its transport in a memo that depends on `pageScopedId`) was rechecked the same way after the 2026-12-03 offering path: it passes `eslint` and `tsc --strict`, and dropping `pageScopedId` from the deps is flagged.

### RESOLVED: Judgment call: where does a forwarded log get its `pageId`?
**Options considered**:
- A) The forwarder asks the sink for its current page when the log is queued.
- B) Thread the page id through `Embeddable` and `ManagedInteractive` props.
- C) The transport stamps the page when it writes.

**Decision**: A. Only the current page's interactives are mounted (`app.tsx:686`), so the current page at queue time is the emitting page, and nothing outside the chat module changes. C is wrong for a log queued just before a page change, because the coalescing window can flush it after the change (`kLogCoalesceMs`).

### RESOLVED: Judgment call: static or lazy import of `firebase/compat/functions`?
**Options considered**:
- A) Static import in `firebase-db.ts`.
- B) Dynamic `import()` on the first lookup.

**Decision**: A. The lookup runs on every learner chat mount, so a lazy chunk would load in the common case anyway, and a static import keeps `useEmulator` in `initializeDB` beside Firestore's. The bundle grows by the compat Functions module; the code-review step measures it on the built bundle rather than estimating it here. A throwaway jest test (deleted after) imported `firebase/compat/functions` beside the real `firebase-db`, ran `initializeDB`, and got `httpsCallable` and `useEmulator` from the app under jsdom, so the existing tests that use the real Firebase namespace (`firebase-db.test.ts` spies on `initializeApp`) are unaffected by the side-effect import.

## Self-Review

Roles: Commit reviewer, Test writer, Senior Engineer, Operator, WCAG Accessibility Expert. Findings were checked against the code before being recorded and fixed in place; the test writer, operator and accessibility passes found nothing beyond what the requirements review already fixed.

### Commit reviewer

#### RESOLVED: the first step did not compile its tests
ts-jest type-checks test files (`package.json` jest transform), and `chat.test.tsx:9-17` builds a full `UseChatResult` while `use-chat.test.ts:48-111` calls `onStatus(status)`. Both are now in the first step's file list.

#### RESOLVED: the path step changed ref signatures its caller still used
`transport-firestore.ts:86,107` call `getChatMessagesRef`/`getChatParentRef` with `(key, activityId, pageId)`. The signature change moved into the transport step with its only caller; the path step adds `chatParentPath` alone.

#### RESOLVED: the transport step changed the constructor the sidebar still called
`chat-sidebar.tsx:66` constructs `FirestoreTransport` with today's options. The transport step now updates that call inside the existing per-page memo; the sidebar step restructures it.

#### RESOLVED: the path step claimed no behavior change while adding `resource_link_id`
The transport spreads owner fields onto every doc, and today's whitelist rejects `resource_link_id` (`firestore.rules:208-212` in report-service), so learner sends would have been denied from that commit on. The field moved to the transport step, where the learner path it belongs to arrives.

#### RESOLVED: the sidebar step passed `Chat` props the panel step had not added yet
The sidebar passed `view`, `pageLabel`, `currentPageId` and `intro` to `Chat`, whose `IProps` has none of them today, so JSX excess-prop checking failed under `tsc` and ts-jest. The panel step now comes before the sidebar step (its new props are optional and render as today when absent).

#### RESOLVED: the transport step's sidebar call could not build a numeric `ChatPath`
The step kept today's `activityId = activity.id ?? "url-…"` (`chat-sidebar.tsx:55-56`), which is `string | number`, while `ChatPath.activityId` is a number; a throwaway file with that expression failed `tsc` (TS2322). The id-less dry run and the deletion of the hash fallback moved from the sidebar step into the transport step.

### Senior Engineer

#### RESOLVED: the samples were said to have no `activityUrl`
The sidebar step said id-less activities already took the dry run because the bundled samples have no `activityUrl`. `getResourceUrl()` returns the sample name (`src/lara-api.ts:6-15`), so they took the live transport under a hash id. The bullet now states the behavior change, and the Cypress step rewrites that test's header comment.

#### RESOLVED: comments describing the old contract were left out of the plan
`transport.ts:45-48,135-136`, `chat-log-forwarder.ts:3-6`, `use-chat.ts:35-36`, `transport-firestore.ts:4-6,266-269` describe per-page conversations, client parent creation or open-only forwarding, which this story changes. The transport and sidebar steps now list them.
