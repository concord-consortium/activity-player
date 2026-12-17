# Implementation Plan: Interactives in the AI conversation and guidance

**Jira**: https://concord-consortium.atlassian.net/browse/AP-157
**Requirements Spec**: [requirements.md](requirements.md)
**Status**: **In Development**

## Implementation Plan

This plan starts from AP-156 as its implementation spec lays it out (`specs/AP-156-foreverlearning-in-the-activity-player-chat/implementation.md`): `chat-contract.ts`, `ChatTransport` with `onState`, `FirestoreTransport` with `ChatPath` and `getLive`, its receipt decisions and `quiet` turns, `ChatPanel` with `visit` and `live` refs, and `FakeAssistantTransport`. AP-156 is merged to `master`, which carries its contract in `docs/chat-firestore-contract.md` and the assistant lookup in `assistant-lookup.ts`. Names from LARA-235 are those of its host package code in `lara-typescript/src/interactive-api-host/` (`GuidanceManager`, `GuidanceTourRunner`, `AiManager` and their options).

### Pin LARA-235's prereleases and advertise the host features

**Summary**: The dependency bump and the two `hostFeatures` entries (R1, R2), alone, so the bump's effect on the existing suites is visible on its own.

**Files affected**:
- `package.json`, `package-lock.json`: `"@concord-consortium/interactive-api-host": "0.15.0-pre.0"`, `"@concord-consortium/lara-interactive-api": "1.16.0-pre.0"` (exact, no caret), installed with `npm install`.
- `src/components/activity-page/managed-interactive/iframe-runtime.tsx`: `baseProps.hostFeatures` gains `aiConversation: { version: "1.0.0" }` and `guidance: { version: "1.0.0" }`.
- `src/components/activity-page/managed-interactive/iframe-runtime.test.tsx`: the existing `initInteractive` assertions gain the two entries.

**Estimated diff size**: ~30 lines (plus the lockfile).

---

### Interactive host: managers, registry and basis

**Summary**: One module owns the page's guidance and AI managers, the tour runner, and a registry per `ref_id` (R3, R4, R6). `iframe-runtime.tsx` adds and removes interactives and forwards `supportedFeatures`, as it does for pubsub and jobs. Nothing reads the registry yet; interactives that declare nothing see no difference (R5).

**Files affected**:
- `src/components/interactive-host/interactive-host.ts` (new), `interactive-host.test.ts` (new)
- `src/components/activity-page/managed-interactive/iframe-runtime.tsx`, `iframe-runtime.test.tsx`
- `src/components/activity-page/managed-interactive/managed-interactive.tsx`: `handleLog` calls `noteInteractiveActivity(embeddableRefId)` beside the chat forwarder.

**Estimated diff size**: ~380 lines (about 60% tests).

```ts
// src/components/interactive-host/interactive-host.ts
// The page's side of the interactive API's guidance and AI messages (LARA-235): one GuidanceManager, one
// AiManager and one GuidanceTourRunner for every interactive on the page, keyed by the embeddable's ref_id,
// plus what AP keeps per interactive: its state basis and when it was last active. The AI manager keeps each
// interactive's latest run (getRun).
import { v4 as uuidv4 } from "uuid";
import { AiManager, GuidanceManager, GuidanceTourRunner, IInteractivePhone } from "@concord-consortium/interactive-api-host";
import { IGuidanceTarget, JsonObject } from "@concord-consortium/lara-interactive-api";

export interface IStateBasis { stateEpoch: string; stateCursor: string; }

export interface IHostedInteractive {
  id: string;                 // ref_id
  epoch: string;
  cursor: number;
  lastActiveAt: number;       // last context or log, for picking a chat turn's interactive (R8)
}

const interactives = new Map<string, IHostedInteractive>();
type Listener = () => void;
const listeners = new Set<Listener>();
const changed = () => listeners.forEach(l => l());

const touch = (id: string) => { const e = interactives.get(id); if (e) e.lastActiveAt = Date.now(); };

export const guidanceManager = new GuidanceManager({
  onTargetsChange: changed,
  onStepStatus: (interactiveId, status) => stepStatusListeners.forEach(l => l(interactiveId, status)),
});
export const aiManager = new AiManager({
  contextTimeoutMs: 2000,                                   // R9's wait
  onContextChange: (id, context) => {
    const entry = interactives.get(id);
    if (entry && context) { entry.cursor += 1; touch(id); }
    changed();
  },
  onRunChange: changed,
  onActionsChange: changed,
  onTurnRequest: (id, request) => turnHandler ? turnHandler(id, request) : { error: "unavailable" },
  onReplyStatus: (id, status) => replyStatusListeners.forEach(l => l(id, status)),
});
export const tourRunner = new GuidanceTourRunner(guidanceManager);

// Called from iframe-runtime's initInteractive callback, on every hello.
export function addHostedInteractive(id: string, phone: IInteractivePhone) {
  interactives.set(id, { id, epoch: uuidv4(), cursor: 0, lastActiveAt: 0 });
  guidanceManager.addInteractive(id, phone);
  aiManager.addInteractive(id, phone);
  changed();
}
export function removeHostedInteractive(id: string) {
  guidanceManager.removeInteractive(id);
  aiManager.removeInteractive(id);
  interactives.delete(id);
  changed();
}
export function setHostedSupport(id: string, features: { guidance?: boolean; aiConversation?: boolean }) {
  guidanceManager.setSupported(id, !!features.guidance);
  aiManager.setSupported(id, !!features.aiConversation);
}
export const noteInteractiveActivity = touch;

export function basisOf(id: string): IStateBasis | undefined {
  const e = interactives.get(id);
  return e && { stateEpoch: e.epoch, stateCursor: String(e.cursor) };
}
export const runOf = (id: string) => aiManager.getRun(id);
export const targetsOf = (id: string): IGuidanceTarget[] => guidanceManager.getTargets(id);
export const contextOf = (id: string): JsonObject | undefined => aiManager.getContext(id);
export const isHosted = (id: string) => interactives.has(id);

// R8: the interactive a typed chat turn is about. Only the current page's interactives are mounted
// (app.tsx:700), so every hosted interactive is on the current page.
export function turnInteractive(): string | undefined {
  let best: IHostedInteractive | undefined;
  interactives.forEach(e => {
    const declares = targetsOf(e.id).length > 0 || contextOf(e.id) !== undefined;
    if (declares && (!best || e.lastActiveAt > best.lastActiveAt)) best = e;
  });
  return best?.id;
}

export const onHostChange = (l: Listener) => { listeners.add(l); return () => { listeners.delete(l); }; };
```

The turn handler and the reply-status and step-status listener sets are module-level slots the later steps fill (`setTurnHandler`, `addReplyStatusListener`, `addStepStatusListener`); in this step they hold nothing, so every turn is answered `unavailable`. The runner is built without options here; the tour step adds `beforeStep` (LARA-235 R32), whose gate needs the directive presenter that step builds.

`iframe-runtime.tsx`: in the `initInteractive` callback beside `pubSubManager.addInteractive` (`:188`), `addHostedInteractive(id, phone)`; in the `supportedFeatures` listener beside `notifyCapability` (`:233`), `setHostedSupport(id, features)`; in the cleanup beside `pubSubManager.removeInteractive` (`:534`), `removeHostedInteractive(id)`.

Tests (`interactive-host.test.ts`, a mock phone recording listeners and posts, as LARA-235's manager tests use): a second `addHostedInteractive` for an id gives a new epoch and cursor `"0"` and reports emptied targets; each `aiContext` push, `getAiContext` answer and turn `context` advances the cursor by one; `runOf` follows `aiContext.run` and clears on reload; `turnInteractive` returns none with no declarations, the declaring one of two, and the most recently active of two declaring ones (activity from a log through `noteInteractiveActivity` and from a context push); a step to an interactive without `setHostedSupport(..., {guidance: true})` settles `unsupported` with nothing posted. `iframe-runtime.test.tsx`: `hello` calls `addHostedInteractive` with the `ref_id`, `supportedFeatures` calls `setHostedSupport`, unmount calls `removeHostedInteractive`. The module exports `resetInteractiveHostForTests()` (removes every interactive, clears the slots), called in `afterEach`, since the managers are page-wide singletons like `pubSubManager`.

---

### Interactive turns and the turn's interactive on chat turns

**Summary**: `startAiTurn` reaches the mounted transport, which writes the turn as REPORT-216's `kind: "interactive"` doc (R7, R9, R10, C12); typed chat turns carry their interactive on their `user` doc (R8); an `interactive` doc shows as a student message, "Asked for help" when it has no text (R11).

**Files affected**:
- `src/components/interactive-host/interactive-host.ts`: `setTurnHandler`.
- `src/components/interactive-host/turn-interactive.ts` (new): builds the C12 `interactive` map.
- `src/components/chat/transport.ts`: `ChatTransport.startInteractiveTurn?(interactiveId, request): Promise<AiTurnDecision>`; `ChatTurn.fromInteractive?: true` on the student turn an `interactive` doc maps to.
- `src/components/chat/transport-firestore.ts`, `transport-firestore.test.ts`: the messages snapshot's doc-to-turn mapping (AP-156's transport step) maps `kind: "interactive"` to a student turn with `fromInteractive: true`, and the reply bookkeeping that finds the last unanswered student doc counts `interactive` docs beside `user` docs.
- `src/components/chat/chat-sidebar.tsx`, `chat-sidebar.test.tsx`: registers the transport as the turn handler while mounted, for a live transport only.
- `src/components/chat/chat.tsx`, `chat.test.tsx`: a `fromInteractive` turn with empty text renders "Asked for help".

**Estimated diff size**: ~480 lines (about 55% tests).

```ts
// src/components/interactive-host/turn-interactive.ts
// The interactive a turn or a completed run's log carries to the conversation (requirements C12): its id, state
// basis, declared targets and context, with no URL (ForeverLearning takes model_url from the authored activity). The context goes as a JSON string because Firestore refuses nested arrays and undefined.
export const kMaxContextJson = 16384;
export const kMaxTargets = 64;

export async function buildTurnInteractive(id: string, turnContext?: JsonObject) {
  let context = turnContext;
  if (!context) {
    const fresh = await aiManager.requestContext(id);           // unsupported and timeout fall through
    context = fresh.status === "ok" ? fresh.context : contextOf(id);
  }
  return interactiveMap(id, context);
}

// Synchronous, from the latest context: for a log doc, which must not wait on the interactive. Undefined for an
// interactive that is no longer hosted.
export function interactiveMap(id: string, context = contextOf(id)) {
  const json = context === undefined ? undefined : JSON.stringify(context);
  if (json && json.length > kMaxContextJson) console.warn(`AI context from ${id} is too large to send`);
  const basis = basisOf(id);
  if (!basis) return undefined;
  const targets = targetsOf(id);
  if (targets.length > kMaxTargets) console.warn(`${id} declared more than ${kMaxTargets} guidance targets`);
  return {
    interactiveId: id,
    basis,
    targets: targets.slice(0, kMaxTargets).map(({ id: tid, label, visible }) => ({ id: tid, label, visible })),
    ...(json && json.length <= kMaxContextJson ? { contextJson: json } : {}),
  };
}
```

`requestContext` for an interactive turn's own `context` is skipped, because the AI manager already stored it and advanced the cursor before calling the handler; the basis is read after the context, so the doc's basis is the one the context produced.

`FirestoreTransport`:
- `startInteractiveTurn(interactiveId, request)`: returns `{error: "unavailable"}` when `this.path.kind !== "learner"` (AP-156's `ChatPath`; the anonymous path's rules deny the `interactive` kind, R7) and `{error: "refused"}` while `recoveryOffered` (the same guard as `sendUserMessage`); otherwise makes the doc ref first (`messagesRef.doc()`, so `turnId` is its id), writes `{...turnDocBase("interactive"), text: request.text?.trim() ?? "", replyTo: request.replyTo, targetId: request.targetId, interactive: await buildTurnInteractive(interactiveId, request.context)}`, where `turnDocBase(kind)` is the part of AP-156's `sendUserMessage` doc that is not the text (`kind`, `createdAt`, `activityUrl`, `activityId`, `pageId`, `pageVisitId`, the four orientation hint fields picked explicitly, and the owner fields), moved into one private method both sends call, so the two student doc kinds cannot drift apart under the rules' `hasOnly` lists, and returns `{turnId: ref.id}`; a failed write returns `{error: "failed", message}`, and an interactive removed during the context wait returns `{error: "failed"}` with nothing written. The page and visit fields are read when the turn starts, before the context wait, so a page change during the wait never moves the doc. `recoveryOffered` is checked again after the wait, right before the write, in both sends. The reply step records the turn (`turnId`, `interactiveId`, `replyTo`, the basis epoch written, the page visit).
- `sendUserMessage(text)` writes `{...turnDocBase("user"), text}` and, on a learner path when `turnInteractive()` names one, `interactive: await buildTurnInteractive(id)`.

`ChatPanel` registers the handler in an effect on `[transport]`: `if (!transport.startInteractiveTurn) return; return setTurnHandler((id, req) => transport.startInteractiveTurn!(id, req));`, so the dry run, which has no `startInteractiveTurn`, registers nothing, where `setTurnHandler` returns a cleanup that clears the slot only if it still holds this handler (as `unregisterChatLogSink` does). The fake registers its own in the fake's step. With no panel mounted the slot is empty and turns are `unavailable` (R7).

Tests: `transport-firestore.test.ts`: on an anonymous path an interactive turn answers `unavailable` and writes nothing, and a typed send with a declaring interactive writes no `interactive` map; on a learner path an interactive turn writes a `kind: "interactive"` doc with exactly the C12 keys and no `origin` or `interactiveUrl`, `turnId` equals the written doc's id, a textless turn writes `text: ""`, a refused turn while the recovery row shows writes nothing; a typed send carries `interactive` when `turnInteractive` names one and not otherwise; a 20,000-character context leaves `contextJson` out and still writes; 65 declared targets write the first 64; a context with a nested array is written as a string (the throwaway test's case). `chat-sidebar.test.tsx`: the handler is set while a live panel is mounted and cleared on unmount, and not set for the dry run. The snapshot mapping (`transport-firestore.test.ts`): an `interactive` doc maps to a `fromInteractive` student turn, never to a "You said:" `user` turn, and a reply with its id as `sourceMessageId` answers it. `chat.test.tsx`: an empty-text `fromInteractive` turn shows "Asked for help", and one with text shows its text; a `fromInteractive` row's screen-reader prefix is "You, from the interactive:", never "You said:", and the copied transcript labels it "You (from the interactive)".

---

### Replies to interactive turns and their receipts

**Summary**: A reply to an interactive turn goes back to its interactive through `AiManager.sendReply`, reserved first when it needs a reservation, and the interactive's `aiReplyStatus` becomes its final receipt (R12 to R14). The receipt code AP-156 put in the transport is generalized to any component and step, which the directive steps reuse. The panel's own message reservations keep AP-156's synchronous decisions on top of the one shared receipt writer, rather than calling `reserve` and `report`.

**Files affected**:
- `src/components/chat/receipts.ts` (new), `receipts.test.ts` (new): the `ReceiptChannel` interface and the key helper.
- `src/components/chat/transport-firestore.ts`, `transport-firestore.test.ts`
- `src/components/interactive-host/interactive-host.ts`: `addReplyStatusListener`.

**Estimated diff size**: ~450 lines (about 60% tests).

```ts
// src/components/chat/receipts.ts
// Delivery receipts for one reply's message, directives and tour steps (requirements C4, C11, C12).
export type ReceiptStatus = "reserved" | "rendered" | "stale" | "unavailable" | "unknown" | "dismissed";

export interface IReplyVisit { pageVisitId: string; activityId: number; pageId: number; }

export interface IReceiptTarget {
  replyId: string;          // the assistant doc's id (the receipt's sourceMessageId)
  component: string;        // "message", or a directive id
  stepId: string;           // "" for a message or a highlight, a tour step's id otherwise
  visit: IReplyVisit;
}

export interface ReceiptChannel {
  // Writes `reserved` at the target's fixed id and resolves with mayPresent once the backend answers; false
  // if the write fails or the answer is false. A `permission-denied` means another tab wrote it; the answer
  // on that doc is used.
  reserve(target: IReceiptTarget): Promise<boolean>;
  // Writes the target's one final receipt at its fixed id once the reservation's mayPresent is true; never
  // after false, and a second final receipt for the same target is ignored.
  report(target: IReceiptTarget, status: Exclude<ReceiptStatus, "reserved">): void;
}

export const receiptKey = (t: Pick<IReceiptTarget, "replyId" | "component" | "stepId">) =>
  `${t.replyId}\u0000${t.component}\u0000${t.stepId}`;

// Fixed doc ids, so two tabs write each receipt once (C11): AP-156's `{replyId}-reserved` and `-final` for the
// message; for the rest, the parts URI-encoded and joined with `:`, which encoding always escapes inside a part, so
// ids with dashes in them never collide (requirements R17).
export const receiptDocId = (t: Pick<IReceiptTarget, "replyId" | "component" | "stepId">, phase: "reserved" | "final") =>
  t.component === "message" && t.stepId === "" ? `${t.replyId}-${phase}`
    : [t.replyId, t.component, t.stepId, phase].map(encodeURIComponent).join(":");

// REPORT-213's receipt limits; a target over them cannot be reserved.
export const fitsReceiptLimits = (t: IReceiptTarget) => t.component.length <= 64 && t.stepId.length <= 128;
```

`FirestoreTransport` implements `ReceiptChannel`:
- The messages snapshot already collects `receipt` docs (AP-156's step); the map is now keyed by `receiptKey` instead of `sourceMessageId`, and the message decisions use `component: "message", stepId: ""`. A `reserved` receipt whose `mayPresent` arrives resolves the pending `reserve` promise for its key; `report` writes `{kind: "receipt", createdAt, sourceMessageId: replyId, component, stepId, status, pageVisitId, activityId, pageId, ...ownerFields}` (`createdAt` the server timestamp AP-156's writer uses) at `receiptDocId(target, "final")` once the target's `mayPresent` is true, holding it until then and dropping it on `false`; AP-156's message receipts already work this way, so the step generalizes its code rather than adding a second path. The load scan that writes `unknown` for a granted reservation with no final receipt runs over every `receiptKey`, so a directive or step left pending at an unload is reported by a later load.
- **Routing (R12):** a reply whose `sourceMessageId` is a recorded interactive turn with `replyTo: "interactive"` is never a new arrival: it maps as a `quiet` turn. Its content is `{text: userText}`; `{error: "failed"}` for a doc with an `errorCode` (REPORT-216's quiet failure for interactive-surface turns, `userText: null` and no `delivery`), sent at once with no reservation or receipt since it presents no tutor content, and checked before the next case; `{noReply: true}` for `userText: null` without an `errorCode`; or, when the turn ends without a reply, `{error: "failed"}` (parent `status: "error"` with the turn the last unanswered student doc; REPORT-216 never writes a failure `delivery` for a `replyTo: "interactive"` turn) or `{error: "timeout"}` (the reply timer for that turn). A parent `status: "error"` ends a turn only once the parent has been seen off `error` after the turn was written, so an earlier turn's error never fails a new one. Each recorded turn has its own 75-second timer, started when its doc is written, so a typed message after it never hides its timeout. Only `replyTo: "interactive"` turns are recorded.
- **When a reply is sent:** the AI manager accepts replies for a turn only after it posts `aiTurnStarted`, a few microtasks after the turn handler returns, so the transport waits one `setTimeout(0)` after the turn is written before any `sendReply`; a reply delivered with the turn's own write would otherwise be refused.
- **Without `needsReservation`:** `aiManager.sendReply(turnId, content)` at once; status reports for it are ignored.
- **Silent replies (R13):** `{noReply: true}` is sent at once through `sendReply`, with no reservation and no receipt, whatever `needsReservation` says: a model `no_reply` creates no delivery obligation.
- **With `needsReservation` (R13), for text:** only the tab that recorded the turn acts; `reserve` on the turn's own visit. On `false` send `{error: "failed"}`. On `true`, if the turn's page visit is not the current one, or `basisOf(interactiveId)?.stateEpoch` differs from the epoch written with the turn, `report("stale")` and send `{error: "failed"}`; otherwise call `sendReply`, and if it returns false `report("unavailable")`; if it returns true, start a 75-second timer (`kReplyTimeoutMs`) and wait for that turn's `aiReplyStatus`. A reservation still unanswered at 75 s sends `{error: "timeout"}`, and `unavailable` is reported once the grant arrives. A reply to a turn no tab has recorded (its tab closed) is AP-156's late reply: reserved on its visit once that visit's lock is released, then `stale`, or `unknown` for a grant it finds already made, and nothing is sent. A reply to this tab's turn after the turn already ended (timeout or failure) is reserved at once on the turn's visit, then `stale`, and nothing is sent. A `permission-denied` on the `reserved` write is followed as another tab's reservation; if no doc appears at that id within `kVisitEndSettleMs`, `reserve` resolves `false`.
- **Final receipt (R14):** the reply-status listener maps `shown` to `rendered` or `unavailable`; the timer, a page-visit change (seen when `presentationChanged` finds `getLive().pageVisitId` differs from the turn's visit, since AP-156's effect also calls it when the panel opens or closes), a reload (the interactive's epoch changes, seen through `onHostChange`) or `unsubscribe` report `unknown`. Any waiting `reserve` resolves `false` after `kReplyTimeoutMs` with no answer, holding `unavailable` for a late grant (an already-held report is kept), so a directive or tour step the backend never answers never stalls the presenter. `dispose` reports `unknown` for replies waiting on a status, resolves any waiting `reserve` with `false`, and keeps only the messages listener while final receipts are held, writing them as their grants land and dropping what is left once they are written or after `kReplyTimeoutMs`; a second `dispose` does nothing. The first final receipt wins.
- A turn's reply is sent at most once, even when a later snapshot repeats it.

Tests (fake timers; the AI manager mocked with `sendReply` returning true or false and a way to emit a reply status): text, silent, error and timeout replies each sent once with the right content; a doc with `userText: null` and an `errorCode` sends `{error: "failed"}`, not `{noReply: true}`, and writes no receipt even with `needsReservation`; a reply to a `replyTo: "chat"` turn maps as an ordinary reply and is not sent; an interactive reply maps as a quiet turn; with `needsReservation`: `reserved` written at `{replyId}-reserved` with the turn's visit, nothing sent before `mayPresent`, sent after `true`, `{error: "failed"}` and no further receipt after `false`, `stale` after the grant and `{error: "failed"}` sent when the visit or the epoch changed before it, no `stale` written while the grant is pending, `{error: "timeout"}` at 75 s with no grant and `unavailable` once it arrives, a reply to a turn this tab did not start reserving and sending nothing, a `permission-denied` on the `reserved` write taken as the other tab's reservation, `unavailable` when `sendReply` returns false, `rendered` and `unavailable` from the two statuses, `unknown` after 75 s, after a page change and on unsubscribe, a silent reply with `needsReservation: true` sent as `{noReply: true}` with no `reserved` or other receipt and no timer (advancing 75 s writes nothing), which catches a silent reply routed through the reservation path, none when the panel opens or closes with the visit unchanged, and a status after `unknown` writing nothing; an in-flight `unknown` delivery with `status: "generating"` sends nothing. One test runs the real `AiManager` over a mock phone (LARA-235's test harness): an interactive's `startAiTurn` reaches the transport through the handler, the mocked snapshot delivers the reply as soon as the doc write resolves, and the phone's post log shows `aiTurnStarted` before `aiReply` with the reply's text, which catches a transport that calls `sendReply` before the manager has acknowledged the turn (the call would return false and post nothing; R31, Doug 2026-12-04). `receipts.test.ts`: `receiptKey` keeps `("a", "b:c", "")` and `("a:b", "c", "")` apart; `receiptDocId` gives AP-156's ids for the message, encodes a `/` in a directive id, and keeps `("a", "b-c", "")` and `("a-b", "c", "")` apart, and `("a", "b:c", "")` and `("a:b", "c", "")`; `fitsReceiptLimits` accepts 64 and 128 characters and refuses 65 and 129.

---

### Highlights in interactives, and step logging

**Summary**: A directive presenter, one per transport, acts on a newly shown reply's targeted highlights in order, one at a time: reserve, recheck, show, report (R15 to R18); every step status and host-side end is logged (R22). It talks to the transport only through `ReceiptChannel` and a "reply presented" callback, so the fake can drive it too.

**Files affected**:
- `src/components/chat/chat-contract.ts`, `chat-contract.test.ts`: `readDirectives(doc)` reads C12's targeted highlights and tours.
- `src/components/chat/directive-presenter.ts` (new), `directive-presenter.test.ts` (new)
- `src/components/chat/transport.ts`: `ChatTransport.onReplyPresented?(listener: (reply: IPresentedReply) => void): () => void`.
- `src/components/chat/transport-firestore.ts`, `transport-firestore.test.ts`: calls the listener when a reply is emitted as a new arrival (after `rendered` is written for a reserved reply, at once for one without `needsReservation`; never for quiet or historical replies, where the history is the first messages snapshot after `subscribe`), and after an interactive reply's `rendered`, so an interactive reply without `needsReservation` is never presented. A reply whose source doc has no page visit is never presented, since the visit recheck needs one.
- `src/components/chat/chat-sidebar.tsx`: `const presenter = useMemo(() => new DirectivePresenter(transport), [transport]);` subscribed to `onReplyPresented`, `presenter.pageVisitEnded()` from an effect of its own on `[presenter, pageVisitId]` (not AP-156's `presentationChanged` effect, which also runs on `open` and would take guidance down whenever the panel opens or closes), `presenter.dispose()` on unmount; the same effect registers `logStepStatus` with `addStepStatusListener`. A presenter is built only for a transport that is also a `ReceiptChannel` with `currentPageVisitId`.
- `src/components/interactive-host/interactive-host.ts`: `addStepStatusListener`.
- `src/components/interactive-host/guidance-log.ts` (new): `logGuidanceStep(...)` through `Logger.log`.

**Estimated diff size**: ~480 lines (about 55% tests).

```ts
// chat-contract.ts
export interface IDirectiveBasis { stateEpoch: string; stateCursor: string; }
export interface ITargetedHighlight { label: string; op?: "highlight" | "focus"; interactiveId: string; targetId: string; directiveId: string; basis: IDirectiveBasis; order: number; }
export interface ITutorTourStep { interactiveId: string; targetId: string; text: string; advance: "button"; receiptStepId: string; }
export interface ITutorTour { tourId: string; basis: IDirectiveBasis; order: number; steps: ITutorTourStep[]; }
export type ITutorDirective = { kind: "highlight"; highlight: ITargetedHighlight } | { kind: "tour"; tour: ITutorTour };

// Directives in ForeverLearning's order: REPORT-216 writes each highlight's and tour's index in that list as `order`,
// and the two arrays are merged by it. Anything malformed, `order` included, is skipped.
export function readDirectives(doc: any): ITutorDirective[] { /* validate each field's type; an entry with a label over 256 or text over 512 is skipped, not truncated; ids up to 128 */ }
```

```ts
// src/components/chat/directive-presenter.ts
// Shows a reply's highlights and tours inside interactives, one at a time and in order, after the reply itself
// was shown. Each is reserved, rechecked against the page visit, the interactive's state basis and its declared
// targets, shown, and reported (requirements R15 to R21).
export interface IPresentedReply { replyId: string; visit: IReplyVisit; needsReservation: boolean; directives: ITutorDirective[]; }

export class DirectivePresenter {
  private queue: Array<{ reply: IPresentedReply; directive: ITutorDirective }> = [];
  private active?: { end: () => void };
  private generation = 0;           // bumped by pageVisitEnded, so work from an ended visit stops at its next await
  constructor(private channel: DirectiveChannel) {}   // ReceiptChannel with dismiss and currentPageVisitId; directiveChannelOf(transport) builds one

  present(reply: IPresentedReply) { reply.directives.forEach(d => this.queue.push({ reply, directive: d })); this.next(); }

  pageVisitEnded() { /* end the active step or cancel the tour (R18, R21), report stale for what is reserved and unfinished (written once its grant arrives), drop the queue */ }
  dispose() { this.pageVisitEnded(); }

  private recheck(reply: IPresentedReply, interactiveId: string, targetId: string, basis: IDirectiveBasis): "ok" | "stale" | "unavailable" {
    if (reply.visit.pageVisitId !== this.channel.currentPageVisitId()) return "stale";
    const current = basisOf(interactiveId);
    if (!current || current.stateEpoch !== basis.stateEpoch) return "stale";        // a later cursor is fine (R6)
    if (!supportsGuidance(interactiveId)) return "unavailable";                       // R17's capability check, before anything is shown
    if (!targetsOf(interactiveId).some(t => t.id === targetId)) return "unavailable";
    return "ok";
  }

  private async showHighlight(reply: IPresentedReply, h: ITargetedHighlight) {
    if (!isHosted(h.interactiveId)) return;                                               // not on the page: never reserved
    const target = { replyId: reply.replyId, component: h.directiveId, stepId: "", visit: reply.visit };
    if (reply.needsReservation && !fitsReceiptLimits(target)) { console.warn(`directive id ${h.directiveId} is too long to report`); return; }
    if (reply.needsReservation && !(await this.channel.reserve(target))) return;          // refused: skip it
    const check = this.recheck(reply, h.interactiveId, h.targetId, h.basis);
    if (check !== "ok") { if (reply.needsReservation) this.channel.report(target, check); return; }
    const shown = guidanceManager.showStep(h.interactiveId, { targetId: h.targetId, text: h.label, advance: "button" });
    this.active = { end: () => guidanceManager.endStep(h.interactiveId, shown.stepId) };
    trackStep(shown.stepId, { interactiveId: h.interactiveId, targetId: h.targetId, directiveId: h.directiveId });
    const result = await shown.result;
    if (reply.needsReservation) this.channel.report(target, kResultReceipt[result.status]);
    const end = await shown.finished;                                                        // the next waits for it
    logHostEnd(shown.stepId, end);
  }
}

// shown -> rendered; cannotShow, timeout, unsupported -> unavailable; gone, ended -> stale (R17).
const kResultReceipt = { shown: "rendered", cannotShow: "unavailable", timeout: "unavailable", unsupported: "unavailable", gone: "stale", ended: "stale" } as const;
```

A highlight is the `kind: "highlight"` branch of `next()`; the tour branch arrives in the tour step and is skipped until then (a tour directive is dropped with a console note in this commit). The `showStep` input's `advance: "button"` gives the student a Done control (R16).

`guidance-log.ts`: `logGuidanceStep({interactiveId, stepId, status, reason?, targetId?, tourId?, index?, count?, directiveId?, directiveStepId?})` calls `Logger.log({ event: "TutorGuidanceStep", interactive_id: interactiveId, parameters: {...the rest} })`. The step-status listener logs every status the guidance manager reports, with the details `trackStep` recorded for that step id; `logHostEnd` logs `timeout`, `gone`, `unsupported` and `ended` (the interactive never reported those). `Logger.log` is a no-op before the logger is initialized (`logger.ts:126`), as for every other event.

Tests (`directive-presenter.test.ts`, with a fake `ReceiptChannel` recording calls and resolving `reserve` on demand, and the guidance manager over a mock phone): nothing happens for a reply that is not presented; two highlights are shown one after the other, the second only after the first's `finished`; with `needsReservation`, `reserve` precedes `showStep`, a refused reservation skips the highlight with no further receipt, each recheck failure writes its receipt and shows nothing (another visit, another epoch, an undeclared target), a later cursor with the target still declared is shown, and each `result` writes its mapped receipt; a later `completed` or `dismissed` writes nothing; without `needsReservation` no receipt is written and the rechecks still run; `pageVisitEnded` ends the active step and drops the queue, and a highlight reserved but not yet granted writes `stale` only after its grant arrives (nothing after `false`); a 65-character directive id is skipped with no receipt. `chat-sidebar.test.tsx`: opening and closing the panel leaves a shown highlight up, and a page change takes it down. A log test: each status and each host-side end produces one `TutorGuidanceStep` with the target, directive and step ids. `chat-contract.test.ts`: `readDirectives` merges a reply's highlights and tours by `order` (a tour at 0 and highlights at 1 and 2 come back tour first, and a highlight at 2 with a tour at 0 (a dropped directive's slot skipped) comes back tour first with nothing missing, which catches indexing by `order` instead of sorting, which catches reading the arrays one after the other), and skips each malformed field, a missing or non-integer `order` included.

---

### Tours through the tour runner

**Summary**: A reply's tour runs through `GuidanceTourRunner`, and each step is reserved and rechecked in the runner's `beforeStep` hook before it is shown (R19 to R21). LARA-235 adds `beforeStep` (requirements' resolved question, Doug 2026-12-04); a throwaway build of LARA-235's planned runner with the hook confirmed it (Verification). Every step runs the same `recheck` as a highlight, which compares only the epoch, so the student acting on an earlier step does not make the later ones stale (R20).

**Files affected**:
- `src/components/chat/directive-presenter.ts`, `directive-presenter.test.ts`
- `src/components/interactive-host/interactive-host.ts`: `setTourStepGate`, replaced at each tour start.
- `src/components/chat/receipts.ts`, `transport-firestore.ts`: `ReceiptChannel.dismiss(target)`, which writes the whole-tour `dismissed` receipt at once. `report` holds a final receipt until its own target's grant, and the whole tour is never reserved; REPORT-214's relay governs it by the shown step's grant, which always exists since a tour ends `dismissed` only after a step was shown.
- `src/components/interactive-host/guidance-log.ts`: `logTourStepEnd`; `src/components/chat/chat-sidebar.tsx` registers the presenter's `onStepStatus`, which links a host step id to its tour step and then logs, in place of `logStepStatus`.

**Estimated diff size**: ~300 lines (about 60% tests).

- **Start:** the tour branch of `next()` maps `ITutorTour` to `{tourId, steps: steps.map(({receiptStepId, ...s}) => s)}` (the runner's format, whose own `stepId` is its correlation id; ForeverLearning's step ids stay in the presenter by index), sets the gate, and awaits `tourRunner.start(...)`. `this.active.end` is `() => tourRunner.cancel()`.
- **Hook:** `interactive-host.ts` builds the runner with `{ beforeStep: (step, position) => tourStepGate(step, position) }` and exports `setTourStepGate`; with no gate set the hook resolves `true`.
- **Gate (`beforeStep`):** for step `i`, `reserve({component: tourId, stepId: steps[i].receiptStepId})` when the reply needs reservations (a refusal returns `false`, so the runner fails the tour at `i`), then `recheck`; a failure reports its receipt and returns `false`. The gate records step `i` as reserved and unshown.
- **Statuses:** the runner does not expose a step's host id, so the presenter takes the first status with a new step id from the step's interactive after the gate for step `i` resolves `true` as step `i`'s (directives run one at a time, so no other step of AP's is active). For that step: `shown` reports `rendered` and marks it shown; a `completed` or `dismissed` with no `shown` first reports `rendered` before anything else, since LARA-235 R12 counts it as shown; `waiting` and `completed` are logged only. Host-side ends of a tour step arrive only in the tour's end result and are logged with the tour id and index and no host id (R22).
- **End (R20, R21):** `dismissed` reports one `dismissed` receipt with `component: tourId, stepId: ""`. `failed` with `notPermitted` (LARA-235's status when `beforeStep` returns `false`, throws or rejects) is logged only, with the tour details and no host step id, since the gate already wrote the step's receipt for a refusal or a failed recheck, and a gate that throws wrote nothing it must close. `failed` with `cannotShow`, `timeout` or `unsupported` reports `unavailable` for the failing step if it was reserved and has no final receipt; with `gone` or `ended`, `stale`. A reply carrying a tour cancels a tour still running when it is presented, since directives run one at a time and a queued tour could never start while the old one runs. A cancel, because another tour started or because `pageVisitEnded()` canceled the runner, reports `stale` for every step of the tour that was reserved and has no final receipt, each with its own `receiptStepId` and written once its grant arrives, and writes no receipt with `stepId: ""` (R21). A step in an interactive without guidance support fails the shared recheck in the gate, so the tour fails `notPermitted` with the step's `unavailable` already written, and no host-side `unsupported` end is logged for steps AP shows. The parser accepts any non-empty `receiptStepId`, so the gate, not the parser, refuses a step whose `receiptStepId` is over 128 characters, or a tour whose id is over 64, like a refused one (`beforeStep` returns `false`).
- **`guidanceActive`** is `tourRunner.running`, true from `start` until the tour ends (`cancel()` clears it at once, a few microtasks before the promise resolves `canceled`), including while a step waits on its reservation (checked in the throwaway build).

Tests: a three-step tour reserves step 0, shows it only after the grant, reports `rendered` on `shown`, reserves step 1 only after step 0 `completed`; a refused step 1 fails the tour at 1 with `notPermitted`, no `showStep` for it and no receipt beyond the refusal; a recheck failure at step 1 reports `stale` and fails the tour; `dismissed` at step 1 writes one `dismissed` receipt with an empty step id; `cannotShow` writes `unavailable`; a page change during step 1's reservation writes `stale` for step 1 only, with its step id, and posts nothing more; a second reply's tour cancels the first and writes `stale` for its reserved, unshown step; no cancel writes a receipt with an empty step id; a step whose cursor advanced (the student pressed the control step 0 pointed at) is still shown; `waiting` writes no receipt and the tour neither advances nor fails; a step whose first status is `completed` reports `rendered` for it and the next step is reserved; `tourRunner.running` is true while a step's reservation is pending.

---

### Event observation on forwarded logs

**Summary**: Each forwarded log from an interactive that has reported a run carries the six flags, the run id and the page visit's capture completeness, read when the doc is written, and a log with a completed run carries that interactive's map (R23 to R25, R32).

**Files affected**:
- `src/components/interactive-host/observation.ts` (new), `observation.test.ts` (new)
- `src/components/chat/transport-firestore.ts`, `transport-firestore.test.ts`: `forwardLog` adds the observation, the completeness and the map; `learnerRequestActive()` from the turns it tracks; a `VisitCompleteness` record per page visit. A typed turn is written with `doc().set()` at an id made first, like an interactive turn, so it counts as active from the start of its write. A turn settles on a reply whose source is that turn or a later doc (AP-156's `awaitingReply` rule, since one reply may answer several queued docs), on a parent error seen after the parent was off `error` since the turn was written, on the parent's current `delivery` naming it while the recovery row offers it, or after 75 s.
- `src/components/interactive-host/interactive-host.ts`: `addReloadListener` and `noteHostedReload(id)`; `addHostedInteractive` calls the listeners when the `ref_id` is already hosted (a second `hello`, the interactive reloaded in place), and so does `noteHostedReload`.
- `src/components/activity-page/managed-interactive/iframe-runtime.tsx`: `handleResetButtonClick` calls `noteHostedReload(id)`, since its reload removes the interactive in the effect's cleanup before the new `hello`, which then looks like a first one.
- `src/components/chat/chat-sidebar.tsx`: tells the transport when forwarding is off during a page visit (`transport.noteForwardingGap?.()` when `forwarding` turns false, and at a visit's start while it is false).
- `src/components/chat/chat.tsx`: `onDraftChange?(typing: boolean)` reports whether the composer has focus and unsent text (`onFocus`, `onBlur`, `onChange`), and `false` on unmount.
- `src/components/chat/chat-sidebar.tsx`, `transport-firestore.ts`: keeps `typing` in the `live` ref, and `getLive` and `FirestoreTransportOptions.getLive`'s type both gain `typing`, since AP-156's `getLive` copies its fields one by one.

**Estimated diff size**: ~380 lines (about 60% tests).

```ts
// src/components/interactive-host/observation.ts
// ForeverLearning's event observation for a log from one interactive, read at the moment the log doc is
// written: run state from the interactive's reported run only (never from its logs), the rest from the host.
export interface IObservation {
  observation: { current: true; runActive: boolean; completedRun: boolean; learnerRequestActive: boolean; typing: boolean; guidanceActive: boolean };
  runId?: string;
}

export const kMaxRunId = 128;

export function observe(interactiveId: string, host: { typing: boolean; learnerRequestActive: boolean }): IObservation | undefined {
  const run = runOf(interactiveId);
  if (!run) return undefined;                              // no run reported since its last hello
  if (run.state !== "idle" && run.runId.length > kMaxRunId) {  // the rules would deny the whole log (C12)
    console.warn(`run id from ${interactiveId} is too long to send`);
    return undefined;
  }
  return {
    observation: {
      current: true,
      runActive: run.state === "running",
      completedRun: run.state === "ended" && run.endReason === "completed",
      learnerRequestActive: host.learnerRequestActive,
      typing: host.typing,
      guidanceActive: tourRunner.running,
    },
    ...(run.state !== "idle" ? { runId: run.runId } : {}),
  };
}
```

`FirestoreTransport.forwardLog`: `const obs = observe(payload.interactive_id, { typing: !!live.typing, learnerRequestActive: this.learnerRequestActive() });` and, when `obs` and `this.path.kind === "learner"` (R23), spreads `{...obs, completeness: this.completeness.of(payload.pageVisitId), ...(obs.observation.completedRun ? { interactive: interactiveMap(payload.interactive_id) } : {})}` into the log doc.

`VisitCompleteness` (inside `transport-firestore.ts`) keeps `{unknownPeriods: boolean, dropped: number}` per page visit id, created fresh at a visit's first use: `noteForwardingGap()` and a reload listener (registered in `subscribe`, removed in `dispose`) set `unknownPeriods` for the current visit; a failed log write increments `dropped` for the log's visit; `of(visitId)` returns `{collectionActive: true, unknownPeriods, dropped}`. Logs the forwarder filters on purpose never reach the transport, so they count as neither. `learnerRequestActive()` is true while any `user` doc this transport wrote (typed or interactive) is unsettled: no reply with its `sourceMessageId`, no error, no offered `delivery` naming it (matched by `messageId`, the latest of its notices used, since REPORT-214 writes one per `delivery.id`), and its reply timer not expired; AP-156's reply bookkeeping tracks only the last unanswered doc, so this keeps the set beside it.

Tests: each flag from each `run` state (`running`, `paused`, `ended` with `completed` and with `reset`, `idle` without `runId`); no observation for an interactive with no run, and none after its reload until it reports again; `guidanceActive` follows a running tour; `typing` follows `onDraftChange` (focus with text true, blur false, empty false, panel closed false); `learnerRequestActive` from send until the reply, the error, an offered delivery or the timeout (with two notices for one turn, an earlier not offered and the latest offered, the latest settles it), and still true during an in-flight `unknown` delivery while `generating`; a log queued while running and flushed after an `ended`/`completed` push carries the ended state (fake timers across `kLogCoalesceMs`). On an anonymous path a log from an interactive with a running run carries no `observation`, `runId`, `completeness` or `interactive`, and is still written. Completeness: a fresh visit writes `{collectionActive: true, unknownPeriods: false, dropped: 0}`; `noteForwardingGap` and a second `hello` for a hosted id each turn `unknownPeriods` true for that visit only, and the next visit starts clean; a rejected log write makes the next doc's `dropped` 1; a first `hello` sets nothing; the Reset button's reload sets it; a `runId` of 129 characters gives no observation and the log is still written. The map: present with `completedRun` and absent otherwise, built without a `getAiContext` post (the mock phone's log shows none).

A queued log is flushed before its interactive's registry entry is retired. `interactive-host` runs `addRetireListener` listeners at the top of `removeHostedInteractive` and of `noteHostedReload` (which a self-reload's `hello` and Reset reach), before the reload listeners note the forwarding gap; the transport subscribes `flushPendingLogsFor` in `subscribe()`. Since React runs sibling cleanups in tree order, the chat may unmount first, so `dispose()` starts with `flushPendingLogsTo(this)`, writing every queued log while the interactives are still hosted.

---

### Save before a turn, for Attention

**Summary**: With the lookup's `uploadInteractiveState` on, a Help, typed or interactive turn first asks the page's interactives to save and waits, up to 2 s in all, for their answer writes to commit (R33, R36). The next step adds the `answer` docs, which this wait also covers; log forwarding is AP-156's and unchanged.

**Files affected**:
- `src/components/chat/assistant-lookup.ts`, `assistant-lookup.test.ts`: `AssistantMatch.uploadInteractiveState`, read in `readAssistantMatch` with `=== true`, as `forwardLogsWhileClosed` is.
- `src/components/interactive-host/answer-saves.ts` (new), `answer-saves.test.ts` (new): `registerStateSaver(refId, save)`, `trackAnswerWrite(promise)` and `saveAndSettle(timeoutMs)`.
- `src/components/activity-page/managed-interactive/iframe-runtime.tsx`: registers its `saveInteractiveStateBeforeClose` (a named function read through a ref, so the saver is always the current one) for its `ref_id` on each `hello`, beside `addInteractive`, and removes it on unmount. It registers only when its new `saveBeforeTurn` prop is true, which `ManagedInteractive` sets from `shouldWatchAnswer`, so an interactive the page-change save skips is never asked before a turn either. A page change's `{unloading: true}` request made while a pre-turn request is pending still posts, once, and returns the pending promise.
- `src/components/activity-page/managed-interactive/managed-interactive.tsx`, `managed-interactive.test.tsx`: `handleNewInteractiveState` passes `createOrUpdateAnswer`'s promise to `trackAnswerWrite`.
- `src/components/chat/transport-firestore.ts`, `transport-firestore.test.ts`, `chat-sidebar.tsx`: the sidebar passes `uploadInteractiveState` to the transport through an optional `setSaveBeforeTurn(on)`, from an effect, so the lookup answering never rebuilds the transport; `prepareTurn()` runs alongside the context wait (`Promise.all`), so the two 2 s waits overlap, and both use `kTurnPrepareMs`; `prepareTurn()` runs before a turn's doc is written.

**Estimated diff size**: ~260 lines (about 60% tests).

```ts
// src/components/interactive-host/answer-saves.ts
// Before a turn, the page's interactives are asked to save, and the turn waits until the answer writes those
// saves start have committed, and their `answer` docs with them, so the turn follows the student's current answers (requirements R36). A save
// request resolves when the interactive's state arrives, before its answer write starts, so writes are
// tracked separately. The whole wait is bounded; a slow or failed save never holds a turn.
const savers = new Map<string, () => Promise<void>>();
const pendingWrites = new Set<Promise<unknown>>();

export const registerStateSaver = (refId: string, save: () => Promise<void>) => {
  savers.set(refId, save);
  return () => { if (savers.get(refId) === save) savers.delete(refId); };
};

export const trackAnswerWrite = (write: Promise<unknown> | undefined) => {
  if (!write) return;
  const settled = write.catch(() => undefined).finally(() => pendingWrites.delete(settled));
  pendingWrites.add(settled);
};

export async function saveAndSettle(timeoutMs: number): Promise<void> {
  const settle = async () => {
    await Promise.all(Array.from(savers.values()).map(save => save().catch(() => undefined)));
    while (pendingWrites.size) await Promise.all(Array.from(pendingWrites));   // no downlevelIteration
  };
  await Promise.race([settle(), new Promise(resolve => setTimeout(resolve, timeoutMs))]);   // the timer is cleared once settled
}
```

`FirestoreTransport.prepareTurn()` returns at once unless `uploadInteractiveState` is on and the path is a learner one; otherwise it awaits `saveAndSettle(kTurnPrepareMs)`, with `kTurnPrepareMs` R9's 2 s, one constant both waits use. `sendUserMessage` and `startInteractiveTurn` run it and the turn's `buildTurnInteractive` together (`Promise.all`), so the two waits overlap. `handleNewInteractiveState` tracks the write after the state arrives and before the save request's promise resolves in the same `interactiveState` listener, so `saveAndSettle` always sees it.

Tests: the lookup reads `uploadInteractiveState` as on only for `true` (absent, `false`, `"true"` and `1` are off); with it on, every registered saver is called before a typed turn and an interactive turn, and the turn's doc is written only after the tracked answer write resolves (the write order recorded), which catches waiting on the state message alone; a saver that never resolves and a write that never resolves each release the turn at 2 s (fake timers); a rejected save or write does not hold the turn; with it off, or on an anonymous path, no saver is called and the turn is written at once; `trackAnswerWrite` removes a settled write, so a later turn does not wait on it.

---


The runtime keeps its pending state requests in a queue, since `interactiveState` responses carry no request id and the client answers in order: each response settles the oldest. An unloading request posted behind a pending pre-turn request gets its own promise and timeout, so navigation waits for the response after the pending one, the one the interactive's `onUnload` produced. Retiring an iframe generation (Reset, a URL change, or a new `hello` from the interactive reloading its own page) settles and clears every pending request, so a later save asks the replacement afresh. The tour gate slot is owner-aware: `setTourStepGate` returns a cleanup that clears the gate only while it is still that run's.

### Saved answers as `answer` docs

**Summary**: With `uploadInteractiveState` on, each open-response, multiple-choice or image-question save also writes a learner `kind: "answer"` doc right after the answer's batch commit is issued, and the pre-turn save waits for it (R35, R36, C12). A separate step from the save before a turn, because it touches the answer write path and adds a chat doc kind.

**Files affected**:
- `src/components/chat/chat-answer-forwarder.ts` (new), `chat-answer-forwarder.test.ts` (new): `answerFieldsOf`, the answer sink and `prepareAnswerForward`.
- `src/firebase-db.ts`, `src/firebase-db.test.ts`: `createOrUpdateAnswer` takes an optional `afterCommitIssued` callback, called once, synchronously, right after `batch.commit()` is issued.
- `src/components/activity-page/managed-interactive/managed-interactive.tsx`, `managed-interactive.test.tsx`: `handleNewInteractiveState` calls `prepareAnswerForward` when the state arrives and passes the result to `createOrUpdateAnswer`.
- `src/components/chat/transport-firestore.ts`, `transport-firestore.test.ts`, `chat-sidebar.tsx`: `writeAnswer` on the learner transport (typed by the exported `ChatAnswerDoc`, and like `forwardLog` it calls `reviveParent()` after a write), and the sidebar registers it as the answer sink while `uploadInteractiveState` is on, through `setAnswerForwarding(on)` from the same effect that sets the save before a turn.

**Estimated diff size**: ~240 lines (about 60% tests).

```ts
// src/components/chat/chat-answer-forwarder.ts
// With Attention on, a saved question answer is also written to the conversation as an `answer` doc
// (requirements R35), as the student sees it and never with whether it is right.
export type AnswerFields = { answerText: string; cleared: false } | { cleared: true };

export const kAnswerTextMax = 16384;
export const kDrawingNoText = "(drawing, no text)";

const choiceText = (answer: IExportableMultipleChoiceAnswerMetadata, authoredState: unknown) => {
  const choices: { id: unknown; content?: unknown }[] = Array.isArray((authoredState as any)?.choices) ? (authoredState as any).choices : [];
  return (answer.answer?.choice_ids ?? [])
    .map(id => choices.find(c => String(c.id) === String(id))?.content)
    .filter((content): content is string => typeof content === "string" && content !== "")
    .join(", ");
};

// The answer's text for the three question types, or undefined for any other answer (`interactive_state`).
// Multiple choice never uses `answer_text`, which marks the correct choices.
export const answerFieldsOf = (answer: IExportableAnswerMetadata, authoredState: unknown): AnswerFields | undefined => {
  const text =
    answer.type === "open_response_answer" ? (typeof answer.answer === "string" ? answer.answer : "")
    : answer.type === "image_question_answer" ? (answer.answer?.text || (answer.answer?.image_url ? kDrawingNoText : ""))
    : answer.type === "multiple_choice_answer" ? choiceText(answer, authoredState)
    : undefined;
  if (text === undefined) return undefined;
  return text === "" ? { cleared: true } : { answerText: text.slice(0, kAnswerTextMax), cleared: false };
};

export interface ChatAnswerSink {
  writeAnswer(doc: { refId: string; pageId: number; pageVisitId: string } & AnswerFields): Promise<void>;
  currentPageId(): number;
  currentPageVisitId(): string;
}

let answerSink: ChatAnswerSink | null = null;
export const registerChatAnswerSink = (sink: ChatAnswerSink) => { answerSink = sink; };
export const unregisterChatAnswerSink = (sink: ChatAnswerSink) => { if (answerSink === sink) answerSink = null; };

// Called when the state arrives, so the doc keeps that page and visit even if the answer write's lookup
// finishes after a page change; the returned callback runs once the answer's batch commit is issued.
export const prepareAnswerForward = (answer: IExportableAnswerMetadata, authoredState: unknown, refId: string) => {
  const sink = answerSink;
  const fields = sink && answerFieldsOf(answer, authoredState);
  if (!sink || !fields) return undefined;
  const place = { refId, pageId: sink.currentPageId(), pageVisitId: sink.currentPageVisitId() };
  return () => trackAnswerWrite(sink.writeAnswer({ ...place, ...fields })
    .catch(e => console.warn("[chat] answer doc not written:", e?.message)));
};
```

`createOrUpdateAnswer(answer, interactiveStateHistoryId?, afterCommitIssued?)` calls `afterCommitIssued?.()` on the line after `requestTracker.registerRequest(batchPromise)`, so the `answer` doc's write is issued after the answer's batch and in the same synchronous path; it is not called when `createAnswerDoc` returns nothing. The other caller, `onAnswerMetaUpdate`'s attachment save, passes none. `FirestoreTransport.writeAnswer` adds `{kind: "answer", createdAt: serverTimestamp(), activityId, pageId, pageVisitId, ...ownerFields, activityUrl, refId, answerText?, cleared}` to the conversation's messages; `setAnswerForwarding(on)` registers the transport as the answer sink only on a learner path. The sidebar calls it from an effect keyed on `[transport, match?.uploadInteractiveState]`, as AP-156 keys log forwarding, so the sink lives for the transport's life and the panel opening or closing never drops it. `trackAnswerWrite` (previous step) holds the doc's write, which `createOrUpdateAnswer`'s own tracked promise outlives until its batch commits, so `saveAndSettle`'s loop always sees it.

Tests: `answerFieldsOf` for an open response, an image question's `text`, a multiple choice with two chosen choices (one authored `correct: true`) giving `"A, B"` with no "(correct)" though the exportable answer's `answer_text` has it, an unknown choice id skipped, an empty open response, an image question with neither text nor `image_url`, and no choice selected each `{cleared: true}`, an image question with an `image_url` and no text `{answerText: "(drawing, no text)", cleared: false}` and one with both its text, a 16,385-character text cut to 16,384, and `interactive_state` undefined; `createOrUpdateAnswer` calls `afterCommitIssued` once, after `batch.commit()` is called (call order recorded) and before its promise resolves, and not when `createAnswerDoc` returns nothing; `prepareAnswerForward` returns undefined with no sink and for `interactive_state`, and keeps the page and visit read when it was called, after the sink's page changes; `writeAnswer` writes B10's fields with no `interactive_state`, `answer_text` or `report_state`; the sink is registered only with the switch on and a learner path; a rejected `writeAnswer` logs and leaves the answer's save resolved; with the switch on, a typed turn's doc is written only after a pending `answer` doc's write resolves (the write order recorded).

---

### A Help with no message

**Summary**: A silent reply to a textless `interactive` turn adds AP's own short line to the transcript (R37).

**Files affected**:
- `src/components/chat/transport-firestore.ts`, `transport-firestore.test.ts`: where the snapshot mapping skips a `userText: null` reply, it emits the line when the reply's `sourceMessageId` names an `interactive` doc with empty text and the reply has no `errorCode`.
- `src/components/chat/chat-contract.ts`: `kHelpNoMessageLine`, the line's text.

**Estimated diff size**: ~90 lines.

The line is a `sender: "system"` turn (AP-156's `ChatTurn` already has the sender) with id `<replyId>-help-line`, so it never reads as a tutor reply, is never reserved and gets no receipt, and `quiet` when the Help's `replyTo` is `"interactive"`. It is derived from the docs on every snapshot, so it appears again when the history loads, and the id keeps it from repeating.

Tests: a silent reply to a textless `replyTo: "chat"` interactive turn adds the line as a new arrival; to a `replyTo: "interactive"` one, as a quiet turn, beside `{noReply: true}` sent to the interactive; a silent reply to a typed `user` turn and to an interactive turn with text adds nothing; an `errorCode` reply adds nothing; a reload shows the line once.

---

### Correct C5's mapping for unlisted ForeverLearning codes

**Summary**: `docs/chat-firestore-contract.md` C5 says "any other code, or none" is `unknown`, but REPORT-214 maps an unlisted code on a refusal below HTTP 500 to `retryable` (`refusalFailure`, `functions/src/chat/fl/errors.ts:56-58`, and its README's "Delivery and recovery"), as ForeverLearning advised on 2026-12-11: nothing was accepted, so a retry works. The doc changes to match the code; AP's code does not change. A step of its own because it corrects a contract another repo implements.

**Files affected**:
- `docs/chat-firestore-contract.md`: C5's code table and the sentence before it.

**Estimated diff size**: ~6 lines.

The sentence "The backend sets `delivery.state` from ForeverLearning's error `code`, not from the HTTP status" gains "except a 402 and a refusal whose code is missing or outside the table". The last row, `| any other code, or none | unknown |`, becomes four rows, citing `refusalFailure` and `streamFailure` by name:

| ForeverLearning `code` | `delivery.state` |
|---|---|
| any other code, on a refusal below HTTP 500 | `retryable`: nothing was accepted |
| any other code, on a refusal from HTTP 500 | `unknown` |
| any other code, or none, in a stream `error` event | `unknown`, with the code `DELIVERY_UNCONFIRMED` (`streamFailure` replaces an unlisted code) |
| no code, on a refusal | `unknown`, with the code `HTTP_<status>` (402 excepted, above) |

The `REQUEST_FAILED` row drops "other refusals before acceptance", which the new rows now cover, and C6's note that codes pass through as sent gains the stream exception.

The panel already fits: it chooses recovery from `delivery.state` alone (`chat-contract.ts:53`, `recoveryButtonLabel` at `:59-61`), and a code changes only the line's wording (`chat-contract.ts:80-86`), so an unlisted code below 500 shows "Try again" and the backend resends under a new key, as C5's `retryable` row says. No test changes: no AP test maps a code to a state.

---

### Unread indicator

**Summary**: The closed launcher shows a reply-waiting dot and announces it once (R26, R29).

**Files affected**:
- `src/components/chat/transport.ts`: `ChatConversationState.replyWaiting?: boolean`, and `ChatTurn.fromHistory`, set on the replies of the first messages snapshot and kept in later ones, so the history a panel mounts with never counts as a new reply.
- `src/components/chat/transport-firestore.ts`, `transport-firestore.test.ts`: `replyWaiting` is true while a held reply (needing a reservation, not yet reserved) is bound to the current page visit.
- `src/components/chat/chat-sidebar.tsx`, `chat-sidebar.scss`, `chat-sidebar.test.tsx`

**Estimated diff size**: ~170 lines.

- `ChatPanel` shows the dot when the panel is closed and either a non-quiet, non-history assistant turn arrived while it was closed (state, cleared when the panel opens and reset when the transport changes, so an anonymous run's next conversation starts clean) or `state.replyWaiting` is true (read directly, so a held reply turning quiet clears it without clearing a different reply that already arrived). A reply reserved but not yet granted is not waiting: the panel was open when it was reserved.
- Launcher: `{unread && <span className="chat-launcher-reply" data-cy="chat-launcher-reply" aria-hidden="true" />}` beside the typing dot, a different style (`chat-sidebar.scss`: a larger white dot ringed in orange, against the typing dot's plain orange); the launcher's `aria-label` becomes "Open activity tutor chat, new reply" while `unread`; a visually hidden `role="status"` span rendered beside the launcher (not inside the button, whose name is its `aria-label`) holds "New reply from the tutor" while `unread` and is empty otherwise; a live region announces a change of its text, so the message is announced once per unread reply and staying in place does not repeat it, where emptying it right after the render can cut the announcement off in some screen readers. Focus never moves.

Tests: a reply arriving while closed sets the dot, the status text and the label; opening clears all three; a history reply, a quiet turn and a reply while open set nothing, and the transport marks a reply to an interactive's own turn quiet and never waiting; `replyWaiting` sets the dot, and its turning false before the panel opens clears it; the typing dot and the reply dot are separate elements with separate names.

---

### Fake assistant: interactive turns, directives, receipts and actions

**Summary**: The fake answers interactive turns, targets highlights and tours at the page's declared targets, routes them through the same presenter with an in-memory receipt stand-in shown as debug rows, and sends action requests (R27, R28). Cypress covers what needs no interactive.

**Files affected**:
- `src/components/chat/transport-fake.ts`, `transport-fake.test.ts`
- `src/components/chat/chat-sidebar.tsx`: the fake registers as the turn handler too, and is built with the sidebar's `getLive` (`new FakeAssistantTransport({ getLive, activityId })`, where AP-156 builds it with no arguments; the page comes from `getLive().pageId`, and an `activityId` of `null`, as bundled samples have, becomes 0 in the visit), since the presenter's channel needs `currentPageVisitId()` and every receipt target an `IReplyVisit`.
- `cypress/e2e/chat.test.ts`, `cypress/support/elements/chat.js`
- `src/components/interactive-host/interactive-host.ts`: `hostedIds()`, which `/action` uses to find the interactive declaring an action.

**Estimated diff size**: ~420 lines (about half tests).

- **Turns:** `startInteractiveTurn(id, request)` pushes a `fromInteractive` student turn, returns `{turnId}` at once, and in a later task replies: `/noreply` sends `{noReply: true}`, no text a canned Help reply, other text the canned reply. `replyTo: "interactive"` goes through `aiManager.sendReply` (with the fake's reservation path, below, for every reply but `/noreply`, which is never reserved) and adds a quiet turn; `replyTo: "chat"` adds an ordinary reply. A reply sent to an interactive that never reports is `unknown` after `kReplyTimeoutMs` (shared from `receipts.ts`), when its page visit ends, when the interactive reloads or unmounts, and when the fake is unsubscribed, as for a live reply. A typed `/noreply` also gets no reply.
- **Directives:** `/highlight` and `/tour` pick the interactive a turn is about (`turnInteractive()`) when it has declared targets, and build directives with `directiveId`s `fake-d-<n>`, `receiptStepId`s `fake-s-<n>`, and the interactive's current `basisOf(id)`; with none, `/highlight` keeps AP-156's two label-only highlights and `/tour` gives a plain reply. The reply is emitted, then `onReplyPresented` fires with `needsReservation: true`.
- **Receipts:** the fake implements `ReceiptChannel` and `currentPageVisitId()` (from `getLive().pageVisitId`), and stamps each reply with the visit it was sent in: `reserve` resolves `true` in a later task, and every `reserve` and `report` pushes a debug row ("Receipt: <component> <stepId, or "none"> <status>"), `variant: "debug"` so it is neither announced nor copied. AP-156's plain replies are unchanged (no reservation).
- **Actions:** `/action <name> <json>` parses the JSON (a parse error shows a debug row) and finds a hosted interactive declaring `name` (`aiManager.getActions`). When none declares it, the fake shows `refused` (`undeclared`) itself and asks nothing, since the AI manager answers `gone` or `unsupported`, not `refused`, for an interactive that does not support AI, which is every embed on the Cypress sample (R27, R28). Otherwise it calls `aiManager.requestAction(id, {name, parameters})` and shows the outcome as a debug row (`applied` with its changes, `declined`, `refused` with the reason, `failed`, or the host-side status). It keeps the action's name for a request that ended `timeout` or `canceled`, and when the host module's late-result listener (`addLateActionResultListener`, fed by the AI manager's `onLateActionResult`) reports it `applied`, shows one more row ending "after it was withdrawn".

Tests (`transport-fake.test.ts`, fake timers): an interactive turn gets `turnId` before any reply, and its reply arrives after `runAllTimers` through `sendReply` (mocked) with each content kind, and `/noreply` writes no receipt row; with the real `AiManager` over a mock phone, the fake's reply is posted as `aiReply` after `aiTurnStarted` (catches a fake that replies in a microtask, before the acknowledgment); `/highlight` with a declared target presents a directive with the interactive's basis and writes reserve and report rows; `/tour` with three targets presents a three-step tour; `/action` on a declared name calls `requestAction` and shows the result, an undeclared name shows `refused` with no `requestAction` call, also with no AI-supporting interactive on the page, bad JSON shows an error row. Cypress (`?activity=sample-activity-1&chat=true&chatDebug=fake`): `/highlight` shows its two labels and no receipt rows (no interactive declares targets), and `/action setWind {}` shows `refused`.

## Verification

- **The tour runner with a per-step hook** (throwaway, deleted after): LARA-235's planned `GuidanceTourRunner`, copied from its implementation spec at the time (now `guidance-tour-runner.ts`, described under the host guide's "Tour runner"), with an optional async `beforeStep(step, position)` awaited before `showOne` and a `run.canceled` check after the await (about ten lines), compiled with TypeScript 4.5 and run against a fake `GuidanceManager`: a step is shown only after its gate resolves `true`; a `false` at step 1 fails the tour at index 1; `cancel()` while a gate is pending resolves `canceled` and shows nothing; `running` is true while a gate is pending; a second `start()` during the first tour's gate cancels it and shows only the second tour's step. Removing the `run.canceled` check left the canceled tour showing a step and its promise unsettled.
- **Firestore and free-form context** (throwaway, requirements Verification): nested arrays and `undefined` make `set()` throw; JSON strings do not.

## Open Questions

<!-- Implementation-focused questions only. Requirements questions go in requirements.md. -->

### RESOLVED: Low confidence: R9's wait for a fresh context delays the student's typed message by up to 2 s
**Context**: `sendUserMessage` awaits `buildTurnInteractive`, which asks for a fresh context and waits up to `contextTimeoutMs` (2 s) when the interactive does not answer. Wildfire answers at once, but an interactive that declares `aiConversation` and never answers would make every typed message appear 2 s late, since the panel shows a message from the Firestore snapshot after the write.
**Options considered**:
- A) Keep the wait; 2 s is the cost of an interactive that broke its own contract.
- B) Use the latest context for typed turns and ask for a fresh one only for interactive-started turns that sent none.
- C) Show the typed message optimistically before the write.

**Decision**: A. R9 asks for a fresh context on every turn, and LARA-235 R7 defines `supportedFeatures.aiConversation: true` as "handles `getAiContext`": its client helper answers from the interactive's handler, and the AI manager returns `unsupported` at once, without waiting, for an interactive that does not claim the feature (LARA-235 R25). The 2 s wait therefore falls only on an interactive whose handler throws or never resolves. B would send typed turns a context that can be a push behind, against R9; C changes AP-156's message display for a broken-interactive case.

### RESOLVED: Judgment call: a directive presenter beside the transport, not inside it
**Context**: AP-156 put message receipts in `FirestoreTransport`, which sees every doc.
**Options considered**:
- A) A `DirectivePresenter` per transport that talks to it through `ReceiptChannel` and `onReplyPresented`.
- B) Directive and tour handling inside `FirestoreTransport`, with a copy in the fake.

**Decision**: A. Directives need the page-wide guidance manager and tour runner rather than Firestore, the fake has to run the same sequence (R28) and B would write it twice, and the presenter is testable with a fake channel and a mock phone.

### RESOLVED: Judgment call: module-level host singletons, bridged to the panel through slots
**Context**: `iframe-runtime.tsx` and `ChatSidebar` are in different subtrees; AP already solves this twice with module-level state (`pubSubManager`, the chat log sink).
**Options considered**:
- A) Module-level managers and runner, with handler slots the mounted panel fills (as `registerChatLogSink`).
- B) A React context provider above both subtrees.

**Decision**: A. It follows the two existing patterns, needs no change to `App`'s tree, and the managers must outlive any one interactive's or panel's mount; tests reset it with `resetInteractiveHostForTests`.

### RESOLVED: Judgment call: the tour step is written for the per-step hook
**Context**: The requirements leave open how each tour step is reserved (A: a LARA-235 hook; B: reserve all up front; C: no runner).
**Options considered**:
- A) Write the step for A and describe B and C as deltas.
- B) Leave the tour step unwritten until Doug decides.

**Decision**: A, and Doug chose the hook on 2026-12-04 (requirements Open Questions). It was built and run as throwaway code before the choice, so the step was written against a shape known to work.

## Self-Review

Roles: Senior Engineer, Commit Reviewer, Test Writer, Accessibility, Interactive Author (Wildfire as the consumer).

### Senior Engineer

#### RESOLVED: The registry kept a second copy of each interactive's run
LARA-235's `AiManager` stores the latest `run` and exposes `getRun` (`ai-manager.ts`; run state under the host guide's "Rules both sides follow"), and clears it on reload. The registry's own `run` field duplicated it. `runOf` now reads `aiManager.getRun`, and `onRunChange` only notifies listeners.

#### RESOLVED: Interactive turns wrote fewer common fields than typed turns
AP-156's `sendUserMessage` writes the four orientation hint fields beside the page fields; the interactive turn's doc listed only the page and owner fields, so the two student docs would have differed for the backend. Both now build their common fields in one `turnDocBase(kind)`.

### Commit Reviewer

#### RESOLVED: The host step passed `beforeStep` to a runner that does not have it yet
LARA-235's `IGuidanceTourRunnerOptions` has only `showHostStep`; `beforeStep` exists only under the requirements' option A. Passing it in the host step would not compile against `0.15.0-pre.0`. The host step builds the runner with no options and the tour step adds the hook.

### Interactive Author

#### RESOLVED: A tour's later steps go stale whenever the student acts on an earlier one
R20 applies R17's basis recheck to every tour step, against the tour's one `basis`. The cursor advances on every context the interactive sends, and Wildfire pushes on each run change and after each assisted change (WM-72 R21, WM-74 R21), and R9 asks for a fresh context on every typed turn. So a tour whose step 0 points at Start, which the student presses before Next, fails at step 1 with `stale`. As written this is R20, which traces to the Jira's rechecks; changing it changes what the receipts tell ForeverLearning.
- A) Recheck the basis only before step 0; later steps recheck the page visit, the epoch (the interactive did not reload) and the target. Recommended: a tour is one directive generated against one state, and the student acting on step 0 is the tour working.
- B) Keep R20 as written: every step rechecks the full basis.
- C) Ask ForeverLearning whether a tour's basis covers its later steps, and keep B until they answer.

**Decision**: A, from AP-157's Jira (2026-12-14): a cursor that advanced since the directive is fine once the target is rechecked, and only a new epoch makes a step stale. It applies to every step and to highlights alike (R6, R17, R20).

### Accessibility

#### RESOLVED: The unread announcement emptied right after one render
A `role="status"` region emptied immediately after its text is set can be cut off before a screen reader speaks it, and a live region inside the launcher button is overridden by the button's `aria-label`. The region now sits beside the launcher and holds its text while the reply is unread; a live region speaks changes, so the text is announced once.

### Test Writer

No findings: each named test runs against the mock phone, fake `ReceiptChannel` and fake timers the steps provide, and each names the line whose removal it catches (the reserve-before-show order, the first-final-receipt rule, the 16,384 limit, the separate key parts).

### Second review

Roles: Library consumer (LARA-235's managers and runner), Backend contract (REPORT-213, REPORT-214, REPORT-216), Senior Engineer (AP-156 as the base), Test Writer, Scope guard. Requirements-level findings of this round are in requirements.md's Self-Review; each below was checked against the cited spec lines or AP's code first, and all were fixed in place.

#### RESOLVED: the host step's reason for building the runner without `beforeStep` was stale
LARA-235 now defines `beforeStep` in `IGuidanceTourRunnerOptions` (its R32, R33, implementation `GuidanceTourStepCheck`), so "would not compile against `0.15.0-pre.0`" no longer holds. The host step still builds the runner without options, now because the gate needs the presenter the tour step builds. The Commit Reviewer finding above describes the spec as it then stood.

#### RESOLVED: `IInteractivePhone` is not exported by `interactive-api-host`
LARA-235's implementation exports it from the package index after its external review, so the host module imports it directly.

#### RESOLVED: the panel opening or closing would have taken guidance down
AP-156's effect calling `presentationChanged` runs on `[transport, open, pageVisitId]`, so hooking `pageVisitEnded()` into it ended highlights and tours whenever the student opened or closed the panel, and reported a pending interactive reply `unknown`. The presenter now has its own effect on the page visit, and the transport compares the visit itself on `presentationChanged`.

#### RESOLVED: the fake had no page visit for receipts
AP-156 builds `FakeAssistantTransport` with no arguments and no `getLive`, while the presenter's channel needs `currentPageVisitId()` and each receipt target a visit. The fake step now builds it with the sidebar's `getLive` and `activityId`, reading the page from `getLive().pageId`.

#### RESOLVED: `typing` needed more than the `live` ref
AP-156's `getLive` copies `pageId`, `pageVisitId`, `hints` and `panelOpen` one by one and has a declared type, so adding `typing` to the ref alone would not reach the transport. The observation step now changes the getter and its type.

#### RESOLVED: the fake's `/action` could not show `refused` on the Cypress sample
LARA-235's `requestAction` answers `gone` or `unsupported` before `undeclared` for an interactive that does not support AI, and no embed on `sample-activity-1` does, so the step's fallback to "the first AI-supporting one" had nothing to call and the Cypress expectation of `refused` could not be met. The fake now answers `refused` itself when no interactive declares the name, which is what R27 forwards.

#### RESOLVED: names and claims that did not match AP-156
AP-156 has no `mapDocsToTurns` and no doc mapping in `chat-contract.ts`; its snapshot mapping is in the transport, so the interactive kind's mapping and its tests moved there. Its reply bookkeeping tracks the last unanswered doc (`pendingUserId = lastUserId`, `transport-firestore.ts`), not the oldest, so `learnerRequestActive()` keeps its own set.

### Test Writer (second review)

Tests added for this round's fixes, each naming the line it catches: 65 targets writing 64 (the slice), a 129-character `runId` giving no observation (the length guard), the Reset button setting `unknownPeriods` (the `noteHostedReload` call), a tour step whose first status is `completed` getting `rendered` (the status rule), the panel opening leaving a highlight up and a pending reply's wait running (the separate effect and the visit comparison), and `/action` with no AI-supporting interactive showing `refused` without calling `requestAction`.

### Scope guard

Every step traces to a requirement, and none of this round's changes adds behavior the requirements do not name.
