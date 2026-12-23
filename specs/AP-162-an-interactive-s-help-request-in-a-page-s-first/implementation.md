# Implementation Plan: An interactive's help request in a page's first seconds gets no tutor reply

**Jira**: https://concord-consortium.atlassian.net/browse/AP-162
**Requirements Spec**: [requirements.md](requirements.md)
**Status**: **In Development**

The plan follows the requirements spec's R4a (dropping a held turn whose interactive reloads or leaves), the "known no tutor" states it resolved (option C), and R2a (a repeated untexted request from the same control replaces the held one).

## Implementation Plan

### Hold an interactive's turn until the chat panel sets its handler

**Summary**: The host side of the fix: a turn that arrives with no handler set is held for `kTurnHandlerWaitMs`, released to the handler when one is set, answered `unavailable` when the wait runs out, dropped when its interactive reloads or leaves, and replaced by a newer turn from the same control when it has no text (R2a). It also adds `declineTurns`, and the panel uses it for a transport that cannot take interactive turns (the dry run), so the dry run keeps answering at once. One commit, because the panel's decline is what keeps the existing dry-run behavior while the host starts holding.

**Files affected**:
- `src/components/interactive-host/interactive-host.ts`: the wait's constants, the held turns, `declineTurns`, and the hold in `onTurnRequest`, `setTurnHandler`, `addHostedInteractive`, `removeHostedInteractive` and `resetInteractiveHostForTests`.
- `src/components/chat/chat-sidebar.tsx`: the turn-handler effect declines turns when the transport has no `startInteractiveTurn`; its comment describes that.
- `src/components/interactive-host/interactive-host.test.ts`: the "slots" cases that encode the old contract, and the new cases below.
- `src/components/chat/chat-sidebar.test.tsx`: the unmount half of "hands the page's interactive turns to the live transport while the panel is mounted".

**Estimated diff size**: ~220 lines (about 55 in source, the rest tests).

`interactive-host.ts` (this code was applied and run against the suites during speccing, then reverted):

```ts
import {
  AiActionReport, AiManager, AiTurnDecision, AiTurnHandler, AiTurnRequest, GuidanceManager, GuidanceTourRunner,
  GuidanceTourStepCheck, IInteractivePhone
} from "@concord-consortium/interactive-api-host";

// How long a turn waits for its interactive's fresh context, and for the page's saves.
export const kTurnPrepareMs = 2000;
// The interactive's own wait for aiTurnStarted: lara-interactive-api's defaultAiTurnTimeout, copied because
// importing a value from that package bundles its whole client into the page.
export const kInteractiveTurnAckMs = 10000;
// Room left, once a held turn reaches its handler, for the turn doc's write and the answer's way back.
export const kTurnWriteMarginMs = 2000;
// How long a turn that arrives before the chat panel sets its handler waits for one.
export const kTurnHandlerWaitMs = kInteractiveTurnAckMs - kTurnPrepareMs - kTurnWriteMarginMs;

const kUnavailable: AiTurnDecision = { error: "unavailable" };
interface IHeldTurn {
  id: string;
  request: AiTurnRequest;
  answer: (decision: AiTurnDecision | Promise<AiTurnDecision>) => void;
  timer: ReturnType<typeof setTimeout>;
}
let heldTurns: IHeldTurn[] = [];
const declines = new Set<symbol>();

const answerHeld = (held: IHeldTurn[], decide: (h: IHeldTurn) => AiTurnDecision | Promise<AiTurnDecision>) => {
  heldTurns = heldTurns.filter(h => !held.includes(h));
  held.forEach(h => { clearTimeout(h.timer); h.answer(decide(h)); });
};
// A help press repeated from the same control means the interactive gave up on the held one; a typed question
// is never replaced.
const repeats = (held: IHeldTurn, id: string, request: AiTurnRequest) =>
  held.id === id && held.request.targetId === request.targetId && !held.request.text;
const holdTurn = (id: string, request: AiTurnRequest) => new Promise<AiTurnDecision>(resolve => {
  answerHeld(heldTurns.filter(h => repeats(h, id, request)), () => kUnavailable);
  const held: IHeldTurn = {
    id, request, answer: resolve, timer: setTimeout(() => {
      console.warn(`[chat] a turn from ${id} waited ${kTurnHandlerWaitMs} ms for the tutor; answered unavailable`);
      answerHeld([held], () => kUnavailable);
    }, kTurnHandlerWaitMs),
  };
  heldTurns.push(held);
});
// Its interactive reloaded or left, so the AI manager posts the answer nowhere and the handler never sees it.
const dropHeldTurns = (id: string) => answerHeld(heldTurns.filter(h => h.id === id), () => kUnavailable);
```

In the `AiManager` options:

```ts
  onTurnRequest: (id, request) => turnHandler ? turnHandler(id, request)
    : declines.size ? kUnavailable : holdTurn(id, request),
```

`addHostedInteractive` and `removeHostedInteractive` each call `dropHeldTurns(id)` first. On a reload the held turn is answered after `AiManager.addInteractive` has moved to a new generation, so `handleTurn` posts nothing; on removal the entry is gone, with the same result.

```ts
// Returns a cleanup that clears the slot only while it still holds this handler. Turns held for a handler go to
// it in the order they arrived, in a microtask, so the caller's remaining synchronous work runs first.
export const setTurnHandler = (handler: AiTurnHandler) => {
  turnHandler = handler;
  answerHeld(heldTurns.slice(), h => Promise.resolve().then(() => handler(h.id, h.request)));
  return () => { if (turnHandler === handler) turnHandler = undefined; };
};
// Held while the page knows no turn handler will come, so turns are answered unavailable without a wait.
// Returns the release.
export const declineTurns = () => {
  const token = Symbol("decline");
  declines.add(token);
  answerHeld(heldTurns.slice(), () => kUnavailable);
  return () => { declines.delete(token); };
};
```

The handler is called inside `Promise.resolve().then(...)` so a handler that throws rejects that held turn's promise, which `AiManager.handleTurn` already turns into `{ error: "failed", message }`, rather than throwing out of `setTurnHandler` into the panel's effect and skipping the remaining held turns. The microtask also matters for the first mount: React runs all of `ChatPanel`'s passive effects in one synchronous pass, and the turn-handler effect comes before `useChat`'s subscribe and the `setSaveBeforeTurn` effect, so a held turn passed to the handler synchronously would reach `startInteractiveTurn` while `saveBeforeTurn` is still false and skip the save before the turn (`prepareTurn` reads it synchronously). Deferred, it runs after every effect of that commit. `declineTurns` takes tokens rather than a boolean so each owner (the panel here, the page and the sidebar in the next step) releases only its own decline.

`resetInteractiveHostForTests` clears `declines` beside clearing `turnHandler`. Its existing `removeHostedInteractive` of every hosted interactive already drops their held turns and clears their timers, so it needs no line of its own for them.

`chat-sidebar.tsx`:

```ts
  // Turns the page's interactives start go to this panel's conversation while it is mounted. A transport that
  // cannot write them declines them, so they are answered `unavailable` without waiting for a handler.
  useEffect(() => {
    const { startInteractiveTurn } = transport;
    if (!startInteractiveTurn) return declineTurns();
    return setTurnHandler((id, request) => startInteractiveTurn.call(transport, id, request));
  }, [transport]);
```

**Tests** (`interactive-host.test.ts`, under "slots", fake timers as the file already uses):

- Replace "answers every turn unavailable until a turn handler is set, and again after a reset" with:
  - *delivers a turn held before the handler is set* (T1): a turn, then `kTurnHandlerWaitMs - 1` ms with no answer, then `setTurnHandler` answers it with the handler's `turnId`; advancing past the wait posts nothing more. Fails if the hold is removed (answered `unavailable` at once) or if the release on set is removed (answered `unavailable` at the wait).
  - *answers a held turn unavailable when the wait runs out* (T2, R3a): with `console.warn` spied as a no-op (the `turn-interactive.test.ts` pattern), no answer and no warning at `kTurnHandlerWaitMs - 1`; at `kTurnHandlerWaitMs`, `unavailable` and exactly one warning whose message contains `[chat]` and the interactive's id. Fails if the warning line is deleted.
  - *times each held turn from its own arrival* (R4): `a` asks from `"help"`, 3,000 ms later from `"other"`; at `kTurnHandlerWaitMs` only the first is answered `unavailable`, and the second is answered 3,000 ms later. Fails if the wait is one shared timer or a window from the first turn. Spies `console.warn` as a no-op, since both turns time out.
  - *clears a leftover handler and decline on a reset*: with a handler set and a `declineTurns()` never released, a turn after `resetInteractiveHostForTests` is held (no answer after a flush) and reaches a handler set afterward, not the earlier one (keeps the reset half of the old case). Fails if the reset stops clearing `declines` (answered `unavailable` at once) or `turnHandler` (answered by the old handler).
- "clears the turn handler on its cleanup only while it still holds that handler": request 2, after the second cleanup, is now held; the case asserts no answer for it after a flush and `unavailable` after `kTurnHandlerWaitMs`, with `console.warn` spied as a no-op.
- *passes held turns to the handler in arrival order* (T5): turns from interactives `b` then `a` reach the handler as `["b", "a"]`.
- *replaces a held help press repeated from the same control* (R2a): `a` asks twice with `targetId: "help"` and no text; the first is answered `unavailable` at once and the second gets the handler's `turnId`.
- *keeps held turns from different controls and held typed questions* (R2a): `a` asks from `"help"` then `"other"`, and separately asks `"help"` with `text: "why?"` then `"help"` again; every one of them reaches the handler. Fails if `repeats` drops either its `targetId` or its text check.
- *drops a held turn whose interactive reloads or is removed*: the handler set afterwards is never called and neither phone gets an answer.
- *fails a held turn whose handler throws*: `{ requestId, error: "failed", message }`.
- *answers turns at once while turns are declined* (T4, host side): a held turn is answered `unavailable` when `declineTurns` is called, a new turn is answered at once, and after the release a turn is held again.
- *keeps the wait under the interactive's acknowledgment limit* (R6): imports `defaultAiTurnTimeout` from `@concord-consortium/lara-interactive-api` and asserts `kInteractiveTurnAckMs === defaultAiTurnTimeout` and `kTurnHandlerWaitMs + kTurnPrepareMs < defaultAiTurnTimeout`.
- T3 (behavior after the handler is set) is the existing "passes reply statuses…" and "clears the turn handler…" request 1, which keep passing unchanged.

`chat-sidebar.test.tsx`: "hands the page's interactive turns to the live transport while the panel is mounted" no longer expects `unavailable` after `unmount()`, since a sidebar unmounting is not a known "no tutor" state. Add a helper beside `answerToInteractiveTurn` that starts the same turn and returns its phone without asserting an answer (`postsOf` returns a filtered copy, so a case that waits for a later answer has to read it from the phone), and assert that the turn after unmount is held (no answer after the flush); `resetInteractiveHostForTests` in `afterEach` settles it. Add *delivers a turn held before the lookup answers after the panel's effects have run* (T1 at the panel): with the lookup pending, a turn is held (no answer after a flush); answering the lookup with `uploadInteractiveState: true` delivers it with the transport's `turnId`, and the mock's `startInteractiveTurn` records that `setSaveBeforeTurn(true)` had already been called. Fails if `setTurnHandler` calls the handler synchronously. "leaves the page's interactive turns unavailable on the dry run" passes unchanged through the panel's decline; it fails if the decline is removed, since the turn would be held.

---

### Answer turns at once on a page that will get no tutor

**Summary**: Wires the remaining "known no tutor" states (requirements R7, option C) to `declineTurns`: the page level in `App` (chat off for the run, a single-page activity, a page that is not a content page, the completion page, no chat identity) and the sidebar level in `ChatSidebar` (a failed lookup, a page outside the assistant's `pageIds`). A one-line component holds a decline while it is rendered, so the class component `App` and the early returns of `ChatSidebar` use the same thing.

**Files affected**:
- `src/components/chat/no-tutor.tsx` (new): the component.
- `src/components/chat/chat-eligibility.ts`: `pageHasNoTutor`, beside `shouldShowChat`, over the same inputs.
- `src/components/app.tsx`: builds the gate inputs once for both functions and renders `<NoTutor />` when `pageHasNoTutor` holds.
- `src/components/chat/chat-sidebar.tsx`: renders `<NoTutor />` in place of `null` for a failed lookup and a page outside `pageIds`.
- Tests: `chat-eligibility.test.ts`, `chat-sidebar.test.tsx`, `app.test.tsx`.

**Estimated diff size**: ~130 lines.

`no-tutor.tsx`:

```tsx
// Rendered while the page knows no turn handler will come, so its interactives' turns are answered at once.
import { useEffect } from "react";
import { declineTurns } from "../interactive-host/interactive-host";

export const NoTutor = () => {
  useEffect(() => declineTurns(), []);
  return null;
};
```

`chat-eligibility.ts`:

```ts
// States the page cannot leave by waiting. The identity is settled before the activity renders, so a page
// without one never gets a tutor.
export function pageHasNoTutor(inputs: ChatGateInputs): boolean {
  const { chatEnabled, isSinglePageActivity, isContentPage, isCompletionPage, identity } = inputs;
  return !chatEnabled || isSinglePageActivity || !isContentPage || isCompletionPage || !identity;
}
```

It takes the whole `ChatGateInputs` so `App` passes one object to both functions and the two decisions read the same values; `idle` and `hasError` are deliberately not read, since both clear (a network error clears itself, idle on Continue).

`app.tsx`, in `renderActivity`:

```tsx
    const chatGate: ChatGateInputs = {
      chatEnabled: this.chatEnabled,
      idle: !!idle,
      hasError: !!errorType,
      isSinglePageActivity: activity.layout === ActivityLayouts.SinglePage,
      isContentPage: !!currentPageObj,
      isCompletionPage: !!currentPageObj?.is_completion,
      identity: chatIdentity,
    };
    const showChat = shouldShowChat(chatGate);
    ...
        {pageHasNoTutor(chatGate) && <NoTutor />}
```

placed beside the `ChatSidebar` element.

`chat-sidebar.tsx`, in `ChatSidebar`:

```tsx
  // The match decides which pages the panel shows on and which view it opens in, so a learner's
  // panel waits for it. A failed lookup hides the chat, and neither it nor a page outside the
  // assistant's pages will get a tutor, so their interactives' turns are answered at once.
  if (match === undefined) return null;
  if (match === kLookupFailed) return <NoTutor />;
  if (match?.pageIds && !match.pageIds.includes(props.page.id)) return <NoTutor />;
```

**Tests**:

- `chat-eligibility.test.ts`, a `pageHasNoTutor` block: false for the `eligible` inputs the `shouldShowChat` block builds, moved to the file's top level so both blocks share them; true for each of chat off, single page, not a content page, the completion page and no identity, one input changed at a time; false with `idle` or `hasError`, each alone. Each clause has a case that fails when that clause is deleted.
- `chat-sidebar.test.tsx`, live path: "renders nothing when the lookup fails" also asserts `answerToInteractiveTurn()` is `unavailable` (it would be held without the decline, and `answerToInteractiveTurn` asserts exactly one answer); on a page outside `pageIds` a turn is answered `unavailable`, and after a rerender onto an included page a turn reaches the transport.
- `app.test.tsx` (shallow, as the file's cases are): with no `chat` parameter, `wrapper.setState({ activity, currentPage: 1 })` renders one `NoTutor`; with `?chat=true` set in the URL before `shallow(<App />)`, a content page and a chat identity (anonymous portal data with a run key longer than the minimum, set with `firebase-db`'s `setAnonymousPortalData` and cleared with `setPortalData(null)` in `afterEach`), none; with `?chat=true` and no portal data, one. The three cases were run against the step's code during speccing. This is the App half of T4; the host half is in the previous step.

---

### Document the held turn

**Summary**: Updates the prose that describes the old contract (R11).

**Files affected**:
- `docs/interactives-and-the-tutor.md`: the "Turns" section's first bullet.

**Estimated diff size**: ~15 lines.

The `unavailable` sub-bullet of "Turns an interactive starts" becomes two bullets:

- **Held** while no handler is set and the page may still get one: the chat panel sets it only once the assistant lookup answers, a few seconds into a page load. A held turn goes to the handler when the panel sets it, and is answered `unavailable`, with a `[chat]` console warning, after `kTurnHandlerWaitMs` (6 s: the interactive's 10 s `defaultAiTurnTimeout`, less `kTurnPrepareMs` and a 2 s margin for the write, so the interactive's own timer never fires first). A help press repeated from the same control replaces a held one with no text (a typed question is never replaced), and a turn whose interactive reloads or leaves is dropped.
- **`unavailable` at once** when the page knows no handler will come: chat off for the run, a single-page activity, an intro or completion page, a run with no chat identity (a teacher, a preview, Teacher Edition), a failed lookup, a page outside the assistant's `pageIds`, or the dry run; and from the anonymous path's handler, whose rules deny the `interactive` kind. Hazbot then falls back to its own rules.

The `chat-sidebar.tsx` comments changed in the earlier steps are part of those steps.

## Manual check

Not a commit: the check in a running app that the requirements spec's low-confidence question on the wait's length assigns to after implementation. As a logged-in learner in a chat-enabled Wildfire activity (`hazbotMode=chat`) running this branch's AP, press Hazbot as soon as a model page loads, before the Tutor button appears: the bubble shows "Thinking…" and then a tutor reply, and the conversation gets an "Asked for help" turn. Note how long after the page load the Tutor button appears; a mount slower than `kTurnHandlerWaitMs` becomes its own story. With chat off for the run (no `chat=true`), the same press shows the rules feedback at once.

## Open Questions

### RESOLVED: Judgment call: where the "no tutor" signal comes from
**Options considered**:
- A) A decline token per owner (`declineTurns`), held by a render-only `NoTutor` component in `App` and `ChatSidebar` and by the panel's effect.
- B) One boolean the host exposes, set by `App` from a lifecycle method.

**Decision**: A. The states are known in three places (`App`, `ChatSidebar`, `ChatPanel`), and `App` has no `componentDidUpdate` to set a boolean from; one writer per token means no owner can clear another's decline.

### RESOLVED: Judgment call: what a held turn's handler call looks like
**Options considered**:
- A) `Promise.resolve().then(() => handler(...))` per held turn.
- B) Call the handler directly inside `setTurnHandler`.

**Decision**: A. A throwing handler then fails only its own turn, through `AiManager`'s existing catch, and never throws into the panel's effect (verified: the throwaway case got `{ error: "failed", message: "boom" }`). It also lets the panel's later effects (the subscribe and `setSaveBeforeTurn`) run before a held turn reaches the transport; B skips the save before that turn (see the step's notes and the panel test that guards it).

### RESOLVED: Judgment call: one commit for the hold and the panel's decline
**Options considered**:
- A) The host's hold and the panel's decline for transports without turns in one step; the page and sidebar declines in the next.
- B) The hold alone first.

**Decision**: A. B leaves the dry-run test failing between commits, since a dry-run turn would be held. Between the first and second steps a chat-off run's Hazbot press waits out the 6 s before falling back; the branch lands as one PR, so no release carries that state.

## Self-Review

Roles: commit reviewer, test writer, senior engineer, operator. Both code steps were applied as written, with the second step's `app.test.tsx` cases, and the full jest suite run (1,615 tests): the only failures were the three this plan rewrites (the two "slots" cases in `interactive-host.test.ts` and the unmount half of the live-path case in `chat-sidebar.test.tsx`). The dry-run case passed through the panel's decline, the shallow `App` cases found one `NoTutor` with chat off and none with `?chat=true` (`queryValueBoolean` reads `window.location` on each call, so setting the URL before `shallow` works), and `tsc` reported no errors in `src/`. No finding survived that check.

### Second review: senior engineer, QA engineer, technical writer

Roles: senior engineer (the hold's timing against `ChatPanel`'s effects and the reload paths), QA engineer (whether each requirement has a test that can fail), technical writer (the test instructions as written). Both code steps were applied again from the spec with throwaway tests, then reverted; the three suites the plan rewrites failed as stated and no others (`interactive-host`, `chat`, `app.test.tsx`, `activity-page`: 3 of 898 failed). The reset button's reload was checked and needs nothing: its `noteHostedReload` is followed by the iframe effect's cleanup (`iframe-runtime.tsx`, effect keyed on `[reloadCount, url]`), which calls `removeHostedInteractive` and so drops the held turn.

#### RESOLVED: The microtask in `setTurnHandler` is load-bearing for the save before a held turn, and nothing said so or tested it
`ChatPanel`'s turn-handler effect (`chat-sidebar.tsx:155`) runs before `useChat`'s subscribe (line 182) and the `setSaveBeforeTurn` effect (line 230) in the same passive-effect pass, and `FirestoreTransport.prepareTurn` reads `saveBeforeTurn` synchronously (`transport-firestore.ts:1095`, reached synchronously from `startInteractiveTurn` at 1132). A throwaway panel test with `uploadInteractiveState: true` logged `subscribe | save=true | start save=true` with the plan's `Promise.resolve().then(...)`, and `start save=false | subscribe | save=true` with a direct call, so a direct call would skip the save before every held turn. The plan justified the microtask only by error isolation, and no listed test fails if it is removed. Fixed in place: the step's notes and the judgment call give this reason, the `setTurnHandler` comment says the release is deferred, and `chat-sidebar.test.tsx` gains a panel-level T1 case that asserts the save was set before the turn reached the transport.

#### RESOLVED: R4 (the wait is measured from each request's arrival) had no test
No listed case holds two turns that arrived at different times, so a shared timer from the first turn would pass every case. A throwaway case against the plan's code (one turn, then another from a different control 3,000 ms later) passed: the first was answered at `kTurnHandlerWaitMs`, the second 3,000 ms after. Fixed in place: added *times each held turn from its own arrival*.

#### RESOLVED: The `app.test.tsx` cases named `setPortalData` for anonymous portal data, which does not type-check
`setPortalData` takes `IPortalData | null` (`firebase-db.ts:202`) and `IPortalData` is the authenticated shape (`portal-types.ts:41`); under ts-jest a throwaway call with an `IAnonymousPortalData` failed with TS2345. The three shallow `App` cases passed with `setAnonymousPortalData` (`firebase-db.ts:212`) and `setPortalData(null)` to clear. Fixed in place, along with a missing comma in the plan's opening sentence.


### Third review: commit reviewer, operator, student, reliability, product/scope

Roles: commit reviewer (each step builds and passes on its own), operator (diagnosing a fallback on staging), student (what the bubble shows during the hold), reliability (the hold's timing against the interactive's and Wildfire's own timers), product/scope (every requirement, step and test against the Jira text and the recorded decisions). The first step's code was applied alone, as written, and the full jest suite run: `tsc` reported nothing in `src/`, and the only failures were the three cases that step rewrites (the two "slots" cases and the live-path unmount case), so the step stands without the second; then reverted. Checked and needing nothing: Wildfire shows "Thinking…" from the press (`use-ai-help-turn.ts` sets `pending` before `requestAiTurn`), so the hold reads as a slower reply; Wildfire's 75 s reply limit starts only at `aiTurnStarted` (`ai-turn.ts`), so the hold does not shorten it; `AiManager.handleTurn` calls `onTurnRequest` with no wait before it, so the hold starts within microtasks of the interactive's own 10 s timer; every requirement traces to the Jira text or to a recorded decision (R2a, R4a, option C, R5's scope, the microtask), and every Jira test has a case.

#### RESOLVED: The requirements point to a manual check that neither spec contains
The requirements' low-confidence question on the wait's length decides that measuring the panel's mount time "belongs to the manual check after implementation", but no section of either file described one (`grep -i manual` found only that sentence). Fixed in place: added a "Manual check" section after the last step, covering the early press, the time the Tutor button takes to appear, and the chat-off case.

#### RESOLVED: A held turn that times out is indistinguishable from a page with no tutor
When the wait runs out, the plan's timer answers `unavailable` and records nothing, which is exactly what a known "no tutor" page does: no turn doc, rules feedback, no console line. The requirements' own follow-up ("a mount slower than the wait becomes its own story") can then only be detected by someone timing the bubble by hand. AP already warns for the neighboring degraded state (`assistant-lookup.ts:46`, `[chat] assistant lookup failed; ... hiding the tutor`), so a support engineer reading a student's console sees the lookup failure but not the timeout. Jira does not ask for any diagnostic, so this would add behavior.
- A) Leave it silent, as the spec stands.
- B) One `console.warn` in the hold's timeout, in the lookup's style.

Decision: B (Doug, 2026-12-22, after an independent check), now requirements R3a. The repo reports degraded chat and interactive states with `console.warn` only (about 16 cases, most tagged `[chat]`), and the research log carries student actions only. The warning sits in the timer callback, not in `answerHeld`, so the test reset and a decline release stay silent, and known no-tutor pages never start a timer. T2 asserts it with a spy, so deleting the line fails the suite; the R4 and cleanup cases, whose turns also time out, silence it with a spy.

### Fourth review: cold reader, repo conventions, security and privacy, scope

Roles: cold reader (every snippet against the prose, the test list and the files it edits), repo conventions (`.eslintrc.js`, `.eslintrc.build.js`, `src/setupTests.js`, the test files' existing helpers and fixtures), security and privacy (what the new warning prints), scope (each requirement and test against the Jira text and the recorded decisions). Both code steps were applied from the snippets, with the imports they imply; `eslint` under both configs reported nothing on the five files, and `tsc` reported nothing in `src/`. Throwaway jest cases then ran against that code, and everything was reverted. Checked and needing nothing: every file:line the specs cite still matches the code (`chat-sidebar.tsx:155`, `:182`, `:230`; `transport-firestore.ts:1095`, `:1127`, `:1132`; `firebase-db.ts:202`, `:212`; `assistant-lookup.ts:46`; `iframe-runtime.tsx:432`); `interactive-api-host` 0.15.0 exports `AiTurnDecision` and `AiTurnRequest` but not `defaultAiTurnTimeout`, so the named copy stays necessary; decline tokens release independently (two declines, one released, still answer at once); an R2a replacement is queued behind another interactive's earlier held turn, in arrival order; the warning prints only the interactive's `ref_id` and the wait, never the request's text or context, and `setupTests.js` passes `[chat]` warnings through; `pageHasNoTutor` and `shouldShowChat` can never both hold, so the page's `NoTutor` never sits beside a mounted panel. Every Jira expectation has a requirement and a test, and nothing beyond Jira and the recorded decisions was found.

#### RESOLVED: The reset test asserted an answer the phone can never see, and the reset's own release of held turns was unreachable
The plan's reset case said a held turn "is answered `unavailable` by `resetInteractiveHostForTests`", but the reset first removes every hosted interactive (`interactive-host.ts:157`), and with the plan's code that drops each held turn before `AiManager` can post: a throwaway case found no `aiTurnStarted` on the phone after the reset. With the plan's extra `answerHeld` line deleted from the reset, the same case still found no timers left (2 before, 0 after) and the handler set afterward never called, so that line could not be reached and no test could fail without it. Fixed in place: the reset clears only `declines` beside `turnHandler`, and the case now asserts what a reset must clear, a leftover decline and handler (a throwaway check found the turn after the reset held, not answered at once).

#### RESOLVED: The panel-level helper as described could not observe the held turn's later answer
`chat-sidebar.test.tsx`'s new helper was to "return the answers without asserting one", but `MockInteractivePhone.postsOf` returns a filtered copy (`mock-interactive-phone.ts:17`), so the panel T1 case, which reads the answer only after the lookup resolves, would hold an empty array. A throwaway case confirmed it: the returned array stayed `[]` while the phone held `{ requestId: 1, turnId: "turn-1" }`, with the transport's start recorded after `setSaveBeforeTurn(true)`. Fixed in place: the helper returns the phone.

#### RESOLVED: The `pageHasNoTutor` tests reuse inputs that are scoped to another block
The step said the new block uses "the eligible inputs the `shouldShowChat` block already builds", but `eligible` is a `const` inside `describe("shouldShowChat")` (`chat-eligibility.test.ts:102`), out of reach of a sibling block. Fixed in place: the step says to move it to the file's top level.
