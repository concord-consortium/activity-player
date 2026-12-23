# An interactive's help request in a page's first seconds gets no tutor reply

**Jira**: https://concord-consortium.atlassian.net/browse/AP-162
**Repo**: https://github.com/concord-consortium/activity-player
**Implementation Spec**: [implementation.md](implementation.md)
**Status**: **In Development**

## Overview

A help request an interactive sends in the first seconds after a page loads is answered "unavailable" because the chat panel has not yet set the turn handler, so Hazbot shows its rules feedback instead of asking the tutor. The Activity Player will hold such a request for a short, bounded wait and deliver it once the handler is set, so an early press gets the same tutor reply as a later one.

## Project Owner Overview

In a chat-enabled activity, a student who presses Hazbot right after a model page loads, before the Tutor button appears, gets Hazbot's built-in rules text, and no help request reaches the conversation. A press a few seconds later gets a tutor reply. The student sees two different kinds of help depending only on how quickly they asked.

After this change an early request waits for the tutor to become ready and then gets a tutor reply, with no change to Wildfire or to the interactive API. A request still falls back to the rules feedback when the tutor never becomes ready in time or the offering has no tutor, and requests made once the tutor is ready behave exactly as they do now.

## Background

Seen on staging on Tue 2026-12-22 (sequence 767, MwInteractive 731, AP master at `feed81c2`, Wildfire master, `hazbotMode=chat`) during WM-72's staging cleanup: a press at 11:12:36Z fell back to the rules text with no "Asked for help" turn written, and a press at 11:14:28Z got a reply in 32 s.

The mechanism, as the Jira story records it and the code confirms:

- AP advertises `aiConversation` (and `guidance`) in `hostFeatures` to every interactive from its first `initInteractive` (`src/components/activity-page/managed-interactive/iframe-runtime.tsx`, around line 432). Wildfire decides chat mode from it.
- The page's one `AiManager` (`src/components/interactive-host/interactive-host.ts`) answers each `startAiTurn` through its `onTurnRequest` option, which today is `turnHandler ? turnHandler(id, request) : { error: "unavailable" }`.
- The turn handler is set only by `ChatPanel`'s effect (`src/components/chat/chat-sidebar.tsx`, around lines 153 to 159). For a learner, `ChatSidebar` renders nothing until the `matchAssistant` lookup answers (`assistant-lookup.ts`: a Firebase callable, retried at 1 s and 4 s). The learner's chat identity is not the delay: `App.componentDidMount` awaits the Firebase sign-in and stores the portal data before it puts the activity into state, and renders only "Loading" until then, so no interactive mounts before the identity exists. So the handler is unset for the first seconds of a page load, while the lookup runs, and any `startAiTurn` in that window is answered `unavailable` at once.
- `lara-interactive-api`'s `startAiTurn` waits up to `defaultAiTurnTimeout` (10,000 ms) for `aiTurnStarted` and settles `unavailable` itself if none arrives. Wildfire's `src/ai/ai-turn.ts` uses that default, and treats `unavailable` as "fall back to rules" (WM-72).

**Chosen fix (Doug, 2026-12-22, from the Jira story):** AP holds a turn request that arrives before the handler is set, delivers it once the handler is set, and answers `unavailable` only if no handler arrives within a bounded wait that stays under the interactive's 10 s acknowledgment limit. The interactive then sees "Thinking…" and the reply, with no change on the Wildfire side.

**Rejected (Jira):** a Wildfire-side "disable Hazbot until ready", because it needs a new readiness message in `lara-interactive-api` and changes in three repos. Advertising `aiConversation` only once the panel mounts is also ruled out, since Wildfire decides chat mode from it.

Related, for context only: AP-157 (activity-player #600, interactives in the AI conversation), WM-72 (wildfire-model #158, Hazbot chat mode), LARA-235 (the interactive API's AI messages), and [docs/interactives-and-the-tutor.md](../../docs/interactives-and-the-tutor.md).

## Requirements

### Holding an early request

- R1. A `startAiTurn` request that arrives while no turn handler is set, and while a tutor may still become ready on the page, is held rather than answered `unavailable`.
- R2. When the turn handler is set within the wait, every held request (less those R2a replaced) is passed to it, in the order the requests arrived, and the interactive is answered with the handler's decision, exactly as if the request had arrived after the handler was set.
- R2a. A held request with no text is replaced when a newer request from the same interactive and the same control (`targetId`) arrives: the held one is answered `unavailable` at once and never passed to the handler, and the newer one is held in its place. That is a repeated help press, whose older request the interactive has abandoned. A held request with text (a typed question) is never replaced, and requests from different controls are all kept.
- R3. A held request still unanswered when the wait runs out is answered `unavailable`, so the interactive falls back to its rules feedback.
- R3a. A held request answered `unavailable` because its wait ran out logs one `[chat]` console warning naming its interactive, in the style of the assistant lookup's warning, so a panel that mounts slower than the wait can be told apart from a page with no tutor. Nothing the interactive sees changes.
- R4. The wait is measured from each request's arrival, not from page load.
- R4a. A held request whose interactive reloads or is removed before the handler is set is dropped: it is never passed to the handler, and it gets no answer, since its interactive is gone.

### The wait's length

- R5. The wait is one named value, defined once, in `interactive-host.ts` beside `kTurnPrepareMs`. No other source file repeats the number; the docs name the constant and may quote its value, as `docs/interactives-and-the-tutor.md` already does for `kTurnPrepareMs`.
- R6. The wait is short enough that a request delivered at its last moment still has `aiTurnStarted` posted before the interactive's own `defaultAiTurnTimeout` (10,000 ms) fires: the wait plus the handler's own preparation (up to `kTurnPrepareMs`, 2,000 ms, for the fresh context and the save before a turn) plus the turn doc's write stays under that limit. The value is derived from `kTurnPrepareMs` and AP's own named copy of the interactive's limit rather than written as an independent literal, so a change to either moves it. A test asserts that copy equals `lara-interactive-api`'s `defaultAiTurnTimeout`, and asserts the bound (see the RESOLVED question on the wait's length).

### No tutor

- R7. Once AP knows no turn handler will come for the current page, a held request is answered `unavailable` at once rather than at the end of the wait, and a new request is answered `unavailable` promptly, as today. An offering whose chat is off for the run (no `chat=true`) is known from page load, so its interactives see no added delay. The other "known" states are a single-page activity, an intro or completion page, a run with no chat identity (a teacher, a preview, Teacher Edition, or an unusable run key), a failed assistant lookup, a page outside the assistant's `pageIds`, and a panel whose transport cannot take interactive turns (the dry run); idle and an error dialog are not, since both clear (see the RESOLVED question below). An activity with no assistant entry (`matchAssistant` answers `null`) is not a "no tutor" case: its panel mounts with default settings and sets a handler, so its turns are answered as they are today (R8).

### Unchanged behavior

- R8. While a turn handler is set, requests go straight to it with no added delay, and every answer it gives today (`turnId`, `refused`, `failed`, `unavailable` from the anonymous path) reaches the interactive unchanged.
- R9. AP keeps advertising `aiConversation` and `guidance` in `hostFeatures` from the first `initInteractive`, before the panel mounts.
- R10. Nothing changes in Wildfire, `lara-interactive-api` or `interactive-api-host`.

### Tests

T1 to T4 are the Jira story's four tests; T5 covers R2's order and the recorded decisions R2a and R6.

- T1. A turn requested before the handler exists, with the handler set within the wait, is delivered and answered with the handler's `turnId`.
- T2. A turn whose handler never arrives is answered `unavailable` after the wait, and not before it.
- T3. Behavior once the handler is set is unchanged: answered at once, with the handler's decision.
- T4. With no tutor (chat off for the run), a turn is answered `unavailable` promptly, without waiting out the wait.
- T5. Held requests are passed to the handler in arrival order (R2); a second untexted request from the same control replaces the held one, while two from different controls, and a held one with text followed by another from the same control, are all delivered (R2a); and the wait's bound (R6) is asserted against the imported `defaultAiTurnTimeout` and `kTurnPrepareMs`.

### Prose

- R11. The descriptions of the old contract are updated: the "Turns" section of `docs/interactives-and-the-tutor.md` (`unavailable` "when no live learner transport is mounted"), the comment above the turn-handler effect in `chat-sidebar.tsx`, and the `interactive-host.test.ts` case named "answers every turn unavailable until a turn handler is set".

## Technical Notes

- `AiManager.handleTurn` (interactive-api-host 0.15.0, `lara-typescript/src/interactive-api-host/ai-manager.ts`) awaits `onTurnRequest`, whose type is `AiTurnDecision | Promise<AiTurnDecision>`, so AP can hold a request by returning a promise from its own `onTurnRequest` in `interactive-host.ts`. "The AI manager holds the request" therefore means AP's `onTurnRequest` callback, with no package change (R10).
- `handleTurn` checks the interactive's generation after the handler resolves and posts nothing to an interactive that reloaded or was removed meanwhile. It does not cancel the handler call: a throwaway jest test against the real `AiManager` showed a held request from an interactive that reloaded during the wait still reaching the handler when it was set, with nothing posted to either phone (see the RESOLVED question on reloads).
- `FirestoreTransport.startInteractiveTurn` (`transport-firestore.ts`, around line 1126) captures the interactive's epoch when it is called, then awaits `buildTurnInteractive` (a fresh context, at most `kTurnPrepareMs`) and `prepareTurn()` (the save before a turn, the same bound) in parallel, then writes the `interactive` doc. So its own time to a decision is about `kTurnPrepareMs` plus one Firestore write.
- `defaultAiTurnTimeout` is exported by `@concord-consortium/lara-interactive-api` (1.16.0), but AP's source imports that package for types only, which TypeScript erases. The package is one 244 KB UMD bundle with no `sideEffects` flag, so importing a single value into page code would bundle all of it. AP therefore keeps its own named copy of the 10 s limit, and a jest test (where the import costs nothing) asserts it equals `defaultAiTurnTimeout`.
- A `DebugTransport` (the dry run) has no `startInteractiveTurn`, so the panel sets no handler at all while it is mounted; the anonymous path's handler answers `unavailable` itself.
- `ChatSidebar` returns `null` (no panel, no handler) while the lookup is pending, when it failed (`kLookupFailed`), and on a page outside the assistant's `pageIds`. A `null` match (no assistant entry) still mounts the panel with default settings.
- `app.tsx` renders `ChatSidebar` only when `shouldShowChat` holds: chat flag on, not idle, no error, not a single-page activity, a content page that is not the completion page, and a chat identity (for a learner, a signed-in Firebase uid, which arrives asynchronously).

## Out of Scope

- Any change in Wildfire, `lara-interactive-api` or `interactive-api-host`, including a readiness message (rejected in Jira).
- Changing when `aiConversation` is advertised.
- Making the panel mount sooner (a faster lookup or sign-in).
- Typed chat turns from the panel, which cannot exist before the panel mounts.
- Guidance directives, action requests and log forwarding, which do not go through the turn handler.

## Open Questions

### RESOLVED: Judgment call: hold the request in AP's `onTurnRequest`, or in `interactive-api-host`'s `AiManager`?
**Context**: The Jira text says "the AI manager holds a turn request". `AiManager` lives in lara's `interactive-api-host`; AP configures it in `interactive-host.ts`.
**Options considered**:
- A) In AP's `onTurnRequest` callback, which may return a promise.
- B) A new hold option in `AiManager`, released in `interactive-api-host`.

**Decision**: A. `AiManager` already awaits a promise from `onTurnRequest` (verified with the real class), AP's handler slot (`setTurnHandler`) is where "set" happens, and B would need a lara release for an AP-only timing problem, which the Jira story's "no change on the Wildfire side" and its rejection of three-repo changes argue against.

### RESOLVED: Judgment call: the wait's length and where it lives
**Context**: Jira asks for a bounded wait under the interactive's 10 s acknowledgment limit; the spec has to say how the value is chosen and keep it in one place.
**Options considered**:
- A) A literal (say 5,000 ms) in `interactive-host.ts`.
- B) Derived in `interactive-host.ts`: the interactive's limit (AP's copy of `defaultAiTurnTimeout`) `- kTurnPrepareMs - ` a margin for the turn doc's write and the message round trip, giving 10,000 - 2,000 - 2,000 = 6,000 ms.
- C) Derived as `defaultAiTurnTimeout - kTurnPrepareMs` with no margin (8,000 ms).

**Decision**: B. A request delivered at the end of the wait then has its handler's 2 s preparation and a 2 s allowance for the Firestore write before the interactive's own timer fires. Past that limit the interactive falls back to rules while AP still writes a turn no one hears, which is worse than an early fallback, so C's zero margin is rejected. A cannot follow a change to either input. The margin is a named constant beside the wait. The limit is a named copy rather than an import, since importing a value from `lara-interactive-api` would bundle the whole client library into the page (Technical Notes); a test asserts the copy equals `defaultAiTurnTimeout` and that `wait + kTurnPrepareMs < defaultAiTurnTimeout`.

### RESOLVED: Judgment call: wait per request, or a window from page load?
**Context**: "Within a bounded wait" could start at page load or at each request.
**Options considered**:
- A) Per request, from its arrival.
- B) One window from page load, after which unset means `unavailable` at once.

**Decision**: A. The 10 s limit is per request, so a per-request wait is what keeps each one under it, and the handler can also be briefly unset later in a page's life (a remount), which B would answer `unavailable` again.

### RESOLVED: Which states count as "known there's no tutor", answered `unavailable` without waiting?
**Context**: Jira's fourth test says offerings with no assistant still answer `unavailable` promptly "once it's known there's no tutor". The code has several states where no handler will come for the page, and others where it is only not yet set. Every state left out of the "known" list makes a Hazbot press there wait the full wait (about 6 s) before the rules feedback.
**Options considered**:
- A) Only chat off for the run (no `chat=true`), the case Jira names. Everything else waits out the wait.
- B) A, plus every state where the code already decides the panel will not show for this page: a single-page activity, a page that is not a content page or is the completion page, a failed assistant lookup, a page outside the assistant's `pageIds`, and a mounted panel whose transport cannot take interactive turns (the dry run). A missing chat identity, idle and an error dialog are treated as "not yet known" and wait.
- C) B, plus a missing chat identity.

**Decision**: C (Doug, 2026-12-22, after an independent check of the code). Each state is final for the page or page load: the failed lookup stays in `assistant-lookup.ts`'s cache, the page kind and `pageIds` are fixed, and a missing identity is settled before any interactive mounts, because `componentDidMount` awaits `signInWithToken` and sets the portal data before it sets the activity, the sign-in is never undone, and `renderActivity` shows only "Loading" until the activity is set. So none of them can later bring a handler, and leaving one out would make every Hazbot press there wait about 6 s for nothing; without the identity case that would include every teacher preview and Teacher Edition run of a chat-enabled activity. Idle and an error dialog clear, and a `null` match still mounts the panel, so those wait or answer as today.

### RESOLVED: Drop a held request whose interactive reloads or unmounts during the wait?
**Context**: Jira does not cover it. `AiManager` posts nothing to an interactive that reloaded or was removed, but it still calls the handler when the held request is released. `FirestoreTransport.startInteractiveTurn` reads the interactive's epoch when called, so a request held across a reload would be written as a turn for the reloaded interactive, whose new instance never asked for it and never hears the reply.
**Options considered**:
- A) Drop it: a held request whose interactive reloads or is removed before the handler is set is never passed to the handler and gets no answer (its interactive is gone, so there is no one to answer).
- B) Deliver it anyway and let the handler's own checks deal with it.

**Decision**: A (R4a). B has no defensible use: it writes an orphan turn to the conversation in the reload case, since the handler's epoch check runs after the reload and passes, and the interactive that would hear the answer is gone in both cases.

### RESOLVED: Low confidence: does a 6 s wait cover the time the panel takes to mount on staging?
**Context**: The wait is bounded by the 10 s limit, not chosen from the panel's mount time, which was not measured: the staging report gives press times but not when the Tutor button appeared. If sign-in plus the `matchAssistant` lookup often takes longer than about 6 s, early presses would still fall back, only later.
**Options considered**:
- A) Accept the derived 6 s; a longer wait is not available without breaching the 10 s limit, and a slower mount is a separate story (out of scope).
- B) Measure the mount time on staging first.

**Decision**: A. No measurement could change the value, since the 10 s limit caps it and R6 already takes all the room under it. Measuring needs a logged-in staging student, so it belongs to the manual check after implementation: note when the Tutor button appears after a page load, and a mount slower than the wait becomes its own story.

## Self-Review

### Product Manager

#### RESOLVED: "Offerings with no assistant" could be read as a `null` assistant match
Jira's fourth test says offerings with no assistant answer `unavailable` promptly. In the code a `null` result from `matchAssistant` means "no assistant entry, use the defaults": `ChatSidebar` still mounts `ChatPanel`, which sets the turn handler, so AP never answers those turns `unavailable` today. Reading "no assistant" as a `null` match would make T4 contradict R8 (behavior after mount unchanged). Fixed in place: R7 now says a `null` match is not a "no tutor" case, and T4 keeps "chat off for the run" as its example.

### Senior Engineer / Student

#### RESOLVED: A bubble closed and reopened during the hold sends a second request that is also held
Wildfire's Hazbot abandons a turn when the student closes its bubble (`use-hazbot-chat.ts`, "closing the bubble abandons the turn"), and the interactive API has no message that withdraws a `startAiTurn`, so AP never hears of the abandon. A student who presses Hazbot early, closes the bubble while it shows "Thinking…", and presses again leaves two requests held; under R2 both reach the handler when it is set, writing two `interactive` turns and getting two tutor replies, one of which Wildfire reports not shown. The same can happen today only within the handler's own preparation time (up to `kTurnPrepareMs`), so the hold widens an existing window rather than creating a new kind of case. Jira does not address it.
- A) Deliver every held request, as R2 says (today's semantics, over a longer window).
- B) Keep only the newest held request per interactive: an older one still held when a newer one from the same interactive arrives is answered `unavailable` at once (its interactive has already given up on it).

- C) Like B, but only for a newer request from the same control (`targetId`).
- D) Like C, and only when the held request has no text.

Decision: D (Doug, 2026-12-22, after an independent check across AP, Wildfire and lara), now R2a. Wildfire's close only abandons locally and posts nothing to the host (`use-ai-help-turn.ts`, `ai-turn.ts`), and the API has no withdraw message, so AP cannot learn of the abandon; under A the duplicate writes two turn docs and bills two tutor replies, a window that is about 2 s today and about 8 s with the hold. The API does not limit an interactive to one live turn, and `targetId` is "the control the turn came from", so B could drop a second control's request, and C could drop the first of two typed questions asked from one control. A help press carries no text (Hazbot sends only `targetId` and `context`), so D removes Hazbot's duplicate and never drops anything a student typed.

---

### Scope reviewer (fourth review)

#### RESOLVED: The tests heading attributed T5 to the Jira story
The heading read "Tests (from the Jira story)", but Jira lists four tests (delivered within the wait, `unavailable` after it, unchanged after mount, prompt with no tutor), which are T1 to T4. T5's replacement and bound cases come from the recorded decisions R2a and R6, so the heading credited Jira with tests it does not ask for. Fixed in place: the heading is "Tests", with a line saying which tests come from Jira and which from the decisions.
