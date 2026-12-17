# Interactives in the AI conversation and guidance

**Jira**: https://concord-consortium.atlassian.net/browse/AP-157
**Repo**: https://github.com/concord-consortium/activity-player
**Implementation Spec**: [implementation.md](implementation.md)
**Status**: **In Development**

## Overview

The Activity Player connects its interactives to the tutor: an interactive's targets and state reach the conversation, an interactive can start a turn and get the reply in its own UI, and the tutor's highlights and tours are drawn inside the interactive, each one reserved before it is shown and reported afterward. The browser also builds the event observation ForeverLearning needs before it offers help unprompted, and, when the assistant lookup turns Attention on, forwards each saved answer to the conversation and has the page save the student's answers before each turn so the tutor reads them.

## Project Owner Overview

With this story the tutor stops being only a chat panel beside the activity. When a student presses Hazbot in Wildfire (WM-72), the question goes into the same conversation as the chat and the answer appears in Hazbot's bubble. When the tutor wants to point at a control ("the wind speed slider") or walk the student through the setup panel, Wildfire draws the highlight or the tour step itself (WM-73), and the Activity Player decides when it starts, keeps it to one at a time, stops it when the student changes pages, and logs every step so research can see whether students followed it.

ForeverLearning requires honest delivery reports: nothing it sends may be shown until it grants a reservation, and afterward the Activity Player says what actually happened (shown, out of date, not possible, unknown, or dismissed). This story extends the panel's message receipts (AP-156) to highlights, tour steps and replies shown inside an interactive. It also gives ForeverLearning the facts it needs to decide whether to step in after a simulation run (is a run going, is the student typing, is a tour showing, is a question already waiting), taken from the browser, which is the only place that sees them in order. With ForeverLearning's Attention release, the tutor also reads what the student does and the answers they save; the backend already receives the student's activity, and when it turns Attention on for an activity, the Activity Player passes each answer the student saves to the conversation, as the student sees it and never whether it is right, and saves the page's answers before a question goes out, so the tutor sees the student's current work. Interactives that use none of this behave exactly as today, and the fake assistant lets the team test all of it without the backend.

## Background

AP-157 is in epic AP-155 ("ForeverLearning in the Activity Player"), Sprint 32. It is blocked by LARA-235 (the interactive API's guidance and AI messages) and REPORT-216 (interactive and event turns, interactive directives), and blocks WM-72 (Hazbot chat mode), WM-73 (Wildfire guidance targets) and WM-74 (Wildfire setting changes). It builds on AP-156 (the chat panel, the Firestore chat contract C1 to C11, delivery receipts and the fake assistant). Sources:

- [AP-157](https://concord-consortium.atlassian.net/browse/AP-157): its AI instructions (updated twice on 2026-12-04, and on 2026-12-14 for saved answers and the save before a turn, the Help with no message, and the tour, basis and run-state edits) are the authoritative scope.
- ForeverLearning's Attention release, live on 2026-12-14: `status-attention-release` and `ap-attention` in the Concord knowledge service (release `concord-knowledge-attention-1`). Doug decided on 2026-12-14 that Attention goes in REPORT-216 (backend) and AP-157 (browser), with no new stories, and that interactives declare nothing for it (AP-157's Jira).
- The linked stories' Jira: LARA-235, REPORT-216, REPORT-214 (the receipt relay), WM-72, WM-73, WM-74, and AP-156.
- Doug's decisions of 2026-12-04 (`streams/foreverlearning-ap/fl-package-2026-12-04/decisions-2026-12-04.md` in the global oob namespace): decision 3 (AP-157 reserves and reports each directive and tour step, rechecks the basis, reports `stale`) and decision 5 (run state comes from the interactive's LARA-235 `run`; AP-157 builds the six observation flags in the browser and writes them with the triggering log doc).
- AP-156, merged to `master`: the chat contract C1 to C11 in `docs/chat-firestore-contract.md`, and the assistant lookup in `src/components/chat/assistant-lookup.ts`. The requirement numbers cited below as "AP-156 R..." are those of AP-156's spec (R28 to R30 for receipts, R21 to R23 for the fake).
- The specs this one builds on: LARA-235's contract, now lara's `lara-typescript/src/interactive-api-host/interactive-host-guide.md`, section 7 "Guidance and AI messages": its "Message Shapes" heading (with "Rules both sides follow") and its "Tour runner" heading, with the field-level shapes in `lara-typescript/src/interactive-api-shared/types.ts`, the release and prerelease policy in `lara-typescript/README.md` ("Publishing LARA Interactive API package to NPM"), and the `GuidanceManager`, `GuidanceTourRunner` and `AiManager` code in `lara-typescript/src/interactive-api-host/`. "LARA-235 R<n>" below names a requirement of LARA-235's spec, since mined into that section; REPORT-213's B1 rules table in report-service. REPORT-216's spec is being written in parallel; WM-72, WM-73 and WM-74 are consumers.
- ForeverLearning's Dec 4 integration package (`concord-integration-20261204-v1.zip`): `documents/ap/ap-integration.md` ("Presentation, Hazbot and tours", "Questions, Help and activity events") and `contracts/ap/schemas/` (`ap.delivery-request.v1`, `ap.response.v1`, `ap.context.v1`).
- Doug's API probes against production on 2026-12-04 (the "Results" sections of `streams/foreverlearning-ap/fl-api-probes/plan.md`) and Terry Boyle's answers in [the #foreverlearning thread](https://concord-consortium.slack.com/archives/C0BBR9FES5A/p1796408533668819): directive receipts use the `directive_id` as `component` and `""` as `step_id`, with the interactive id and the directive's `basis` in the binding; a directive can be reserved only after its message receipt is `rendered`; `unknown` on a reply to the student's own request never holds back event help; an event is eligible only when the interval ends with an `APOpportunityObserved` event whose six boolean details reflect real host state (`current` and `completed_run` true, `run_active`, `learner_request_active`, `typing` and `guidance_active` false), with Terry's sanitized dispatched example.

What exists today (verified on `master`):

- **Interactive host.** `iframe-runtime.tsx` creates page-wide `PubSubManager` and `JobManager` singletons (`:116-117`, from `@concord-consortium/interactive-api-host` `0.14.0`; `lara-interactive-api` is `1.15.0`, `package.json:172-173`), calls their `addInteractive(id, phone)` in the `initInteractive` callback that iframe-phone runs on every `hello` (`:188-189`) and `removeInteractive(id)` on unmount (`:534-535`). It owns the single `supportedFeatures` listener and forwards the focus capability from it (`:218-235`); `hostFeatures` is built at `:402-416` (`modal`, `getFirebaseJwt`, `questionGating`, `domain`). The `id` is the embeddable's `ref_id` (`managed-interactive.tsx:97`), the key already used for pubsub, jobs and log forwarding. Wildfire's embeds are `MwInteractive`s (for example `106719-MwInteractive` on page 164319 of activity 14384), rendered through `ManagedInteractive` (`embeddable.tsx:114`).
- **Logs.** `ManagedInteractive.handleLog` sends each interactive log to the research logger (`Logger.log`) and to the chat forwarder (`managed-interactive.tsx:358-370`). The forwarder drops spam and coalesces logs per interactive and action over 3 s (`kLogCoalesceMs`, `chat-log-forwarder.ts`) before the registered sink (the transport) writes a `log` doc, so a log doc is written up to 3 s after the interactive sent it.
- **Launcher dot.** The closed launcher shows a dot only while a reply is pending ("Tutor is typing", `chat-sidebar.tsx:234-235`); nothing marks or announces a reply that arrived while the panel was closed. The open panel announces each new reply in a polite live region (`chat.tsx:467-470`).
- **ForeverLearning's catalog** (probe captures of the registry, `GET /v1/activity-player/catalog`, and of a session's pinned catalog, `GET /v1/activity-player/sessions/{id}/catalog`, which REPORT-214 reads, `fl/client.ts:136`; both 2026-12-04 and identical for these pages): each simulation page lists its `model_urls` (the Wildfire embed's URL), `target_ids` and `operations` (`highlight`, `focus`, `tour`), while its `task_ids` list only `page:<id>` and the page's `ManagedInteractive` ref ids. The Wildfire embed's `MwInteractive` ref id is in none of them.

## Requirements

### Interactive API host

- R1. AP pins LARA-235's prereleases exactly: `lara-interactive-api` `1.16.0-pre.0` and `@concord-consortium/interactive-api-host` `0.15.0-pre.0` (or the `-pre.N` LARA-235 publishes after the Dec 14 review). Moving to the final versions is LARA-235's follow-up pull request.
- R2. `hostFeatures` in `initInteractive` gains `aiConversation: {version: "1.0.0"}` and `guidance: {version: "1.0.0"}` for every interactive, beside the existing entries (`iframe-runtime.tsx:402-416`, shared by every mode; LARA-235's client helpers already refuse a turn outside runtime mode, its R9). As LARA-235 R8 defines it, `aiConversation` says AP speaks the messages, not that a conversation is available; availability is answered per turn (R9).
- R3. One `GuidanceManager` and one `AiManager` serve the page, beside the existing pubsub and job managers. Each interactive is added on every `hello` with its `ref_id` and removed on unmount; AP's `supportedFeatures` listener forwards `guidance` and `aiConversation` to the managers with `setSupported`, as it forwards the focus capability today. Neither manager adds a listener for `supportedFeatures` or any existing message.
- R4. AP keeps a registry per `ref_id` of what each interactive declared (guidance targets, AI actions, the latest pushed or answered context, the latest `run`), and its state basis (R6). Only the current page's interactives are mounted, so every hosted interactive is on the current page, and the page comes from the live page state rather than the registry. A `hello` resets the interactive's entry (the managers report its emptied declarations, its `run` is cleared and a new basis epoch is minted); unmounting removes it.
- R5. Interactives that use none of the new messages behave exactly as today: AP posts them no new message (the managers settle requests to an interactive without the matching `supportedFeatures` flag as `unsupported` without posting), and the existing unit and Cypress suites pass, changed only where a new field or option appears in what they assert (the `hostFeatures` entries, `uploadInteractiveState`, `fromHistory`, the fake's constructor).

### State basis

- R6. AP gives each interactive a state basis `{stateEpoch, stateCursor}`: a new random epoch on each `hello`, and a cursor, a decimal string starting at `"0"`, that advances by one on each context the interactive sends (a push, an answer to `getAiContext`, or the context carried by a turn it starts). ForeverLearning requires the basis in `interactive_context` and echoes it on every directive (`ap.context.v1`, `ap.response.v1`); AP writes it with the turn's interactive context (R10) and compares a directive's basis with the interactive's current basis before showing each highlight or tour step (R17, R20): a cursor that advanced since the directive is fine once the target is rechecked, and a different epoch (the interactive reloaded) makes the step stale (AP-157's Jira, 2026-12-14). The basis is independent of the observation interval's cursors: "They need not have equal counters or epoch strings" (ForeverLearning's `ap-week-one-integration`, questions 12 and 12a, 2026-12-14), so R6's per-context cursor stands. A new epoch, a different interactive or a different page visit invalidates old guidance, and the receipt keeps the original basis even after AP rechecks the target (same source), as R17 and C12 have it.

### Turns and the turn's interactive

- R7. AP answers each `startAiTurn` through the AI manager's turn handler. It answers `unavailable` when no live chat transport is mounted for the page (the chat flag off, a page outside the assistant's `pageIds`, a lookup that failed or has not answered, an intro or completion page) or when the transport is the dry run or an anonymous run's (AP-156's old per-page path, whose rules deny the `interactive` kind, so Hazbot falls back to its own rules; Doug, 2026-12-04), and `refused` while the chat panel's recovery row is showing (AP-156 R19: a send is refused until the failed turn is resolved). Otherwise it writes one `interactive` doc for the turn (R10, C12) and answers with the doc's id as the `turnId`. A turn with no text is accepted and sent; the backend decides whether its provider answers it (REPORT-216: OpenAI answers a textless turn with an error).
- R8. A turn the student types in the chat panel carries the interactive it is about: on the current page, the interactive that has declared guidance targets or AI context; when several have, the one that most recently sent a context or a log; when none has, the turn carries no interactive.
- R9. Before writing a turn's doc, AP asks the turn's interactive for a fresh context with `getAiContext` when the interactive supports `aiConversation`, waiting at most 2 s, and otherwise uses the latest context it has. The wait is short because the student has just pressed send and every second delays the turn on top of ForeverLearning's own reply time, and the latest context is a good fallback because interactives push context on each change (Doug, 2026-12-04). An interactive-started turn that carries its own `context` uses it, since LARA-235's "Message Shapes" (host guide section 7) make that context replace the pushed one.
- R10. An interactive-started turn is written as REPORT-216's `kind: "interactive"` doc (C12), carrying the turn's text (possibly empty), the reply surface (`replyTo`), the `targetId` the turn came from, and the `interactive` map. `targetId` is required: ForeverLearning refuses an interactive-origin turn without one, and since Terry's Dec 4 evening fix accepts one that is not a declared guidance target (probe phase 7, `fl-api-probes/plan.md`); LARA-235's `startAiTurn` makes it required to match, and its shape check drops a turn without one before it reaches AP's handler. A typed chat turn with an interactive (R8) stays a `user` doc and carries the same `interactive` map, on a learner conversation only: the anonymous path's rules deny the map, so an anonymous typed turn is written as today (Doug, 2026-12-04). The map holds the interactive's id, basis (R6), declared guidance targets (id, label and visibility) and free-form context; it has no URL, since ForeverLearning's `model_url` comes from the authored activity, not the runtime URL (REPORT-216). Flattening the context into ForeverLearning's snapshot is REPORT-216's; AP writes the context as the interactive sent it, serialized as a JSON string of at most 16,384 characters (Firestore refuses nested arrays and `undefined` values, which free-form JSON may hold); a larger context is left out of the doc, with a console warning, and the turn is still written. The same holds for the rules' other limits on values an interactive supplies (C12): targets past the 64th are left out with a console warning, and a `targetId` over 128 characters fails the doc's write, so the turn is answered `failed`. A context that cannot be serialized as JSON is left out with a console warning, the same way. A turn whose interactive reloads (a new basis epoch), whose page visit ends, or whose conversation is torn down while its context and saves are awaited is answered `failed` and never written, since its origin can no longer take the reply.
- R11. A typed chat turn is shown in the panel as today. An `interactive` doc is shown in the transcript as a student-side message: its text, or "Asked for help" when it has none, so a reply that follows never reads as the tutor speaking unprompted (Doug, 2026-12-04).

### Replies to interactive turns

- R12. AP routes a reply to an interactive turn by its `sourceMessageId` (AP-156 C4), which is the turn's `turnId`, since REPORT-216 answers an `interactive` doc as a unit of its own (REPORT-216 R5). For `replyTo: "interactive"` it calls the AI manager's `sendReply` with the reply text, `{error: "failed"}` for an `assistant` doc carrying an `errorCode` (REPORT-216 writes one, with `userText: null` and no `delivery`, for every error on a ForeverLearning turn, delivery failures, permanent and transient errors alike, R9a, and for a textless turn on OpenAI, R6, so a `replyTo: "interactive"` turn's failure never arrives as a failure `delivery` (Doug, 2026-12-04); the code is checked before the silent case), `{noReply: true}` for a silent reply (`userText: null` with no `errorCode`), `{error: "failed"}` when the turn ends with the parent's `status: "error"` or a refused reservation, and `{error: "timeout"}` when AP's 75-second reply timeout passes. Such a reply is shown in the chat transcript as a past message, never as a new arrival (no scroll, unread dot or announcement), since the student saw it in the interactive. For `replyTo: "chat"` the reply is shown in the panel as any reply is (AP-156 R28 to R30).
- R12a. A `historyOnly` reply to an interactive turn goes back as `{noReply: true}`, with no reservation, receipt or directives, since AP never shows a `historyOnly` reply as a new message. The parent's `error` counts for a turn from when its write is issued, so an error that lands before the write's acknowledgment still answers the turn `failed`; an error already present when the write is issued, from an earlier turn, does not.
- R13. A reply to `replyTo: "interactive"` that needs a reservation (`needsReservation: true`) is reserved before it is sent to the interactive, except a silent one, with AP-156's message receipts (`component: "message"`, `stepId: ""`, the fixed ids `{replyId}-reserved` and `{replyId}-final`, C11 in `docs/chat-firestore-contract.md`). The tab that started the turn reserves it when the reply arrives, always on the turn's own page visit, never the current one. On `mayPresent: true` AP rechecks: if the turn's page visit is no longer the current one, or the interactive has reloaded since the turn (its basis epoch is not the one written with the turn), it writes `stale` and sends `{error: "failed"}` (which the manager drops if the interactive is gone); otherwise it sends the reply, and if `sendReply` returns false (the interactive reloaded meanwhile) it writes `unavailable`. On `mayPresent: false` it sends `{error: "failed"}`, so the interactive falls back, and writes nothing more. A reservation not answered within the 75-second reply timeout sends `{error: "timeout"}` and is reported `unavailable` once the grant arrives. Every final receipt waits for `mayPresent: true` (ForeverLearning refuses a final receipt with no granted reservation before it). A reply this tab did not start is quiet in its transcript and is left to the tab that started it; once that tab's page visit has ended (AP-156's visit locks), any tab reserves it on that visit and reports it `stale`, as AP-156 does for a message reply, and sends nothing. A silent reply (`userText: null` with no `errorCode`) is sent as `{noReply: true}` at once, never reserved and given no receipt, whatever its `needsReservation` (REPORT-214 sets it only for `disposition: "reply"`): a model `no_reply` creates no delivery obligation (ForeverLearning's `ap-system-events` and `ap-integration`; Doug, 2026-12-05; AP-156 R28).
- R14. After sending a granted reply, AP reports the interactive's `aiReplyStatus` (LARA-235 R34): `shown: true` as `rendered` and `shown: false` as `unavailable`. When no status arrives within 75 s of the send, or the page visit ends or the interactive reloads or unmounts first, AP writes `unknown`; when the tab closes first, a later load finds the granted reservation with no final receipt and writes `unknown`, as AP-156 does (Doug, 2026-12-04, in the Jira and AP-156 C11). Each reply gets at most one final receipt; a status that arrives after it is ignored. A silent reply is never reserved (R13), so it gets no final receipt either; LARA-235 reports no `aiReplyStatus` for it. Replies without `needsReservation` (OpenAI) are sent with no receipts, and their status reports are ignored.

### Directives: highlights

- R15. AP acts on a reply's directives (REPORT-216's directive fields on the `assistant` doc, C12) only when the reply is shown as a new arrival in this page load: once its message receipt is `rendered` (R13, R14, AP-156 R29), or, for a reply without `needsReservation`, once it is shown. A reply that is quiet (AP-156 R30) or found in the history on load never has its directives acted on again. Directives are handled in the reply's order, one at a time: each starts after the previous one has finished. A highlight finishes when the student completes or dismisses it, or when it cannot be shown, so a later directive waits for the student to close the highlight before it (LARA-235 R12 and R31: a shown step has no timeout).
- R16. A `highlight` or `focus` entry that names an interactive on the current page and one of its declared targets is shown inside that interactive as a single guidance step (no `tour`), with the entry's label as the step text and `advance: "button"`. Its label is still shown under the reply in the panel (AP-156 R15). An entry naming no interactive or target, or one not on the page, is shown as its label only and is never reserved.
- R17. For a reply that needs reservations, each highlight is reserved before it is shown (`component` its directive id, `stepId: ""`), and on the grant AP rechecks, in order, the page visit (the reply's visit must be the current one), the interactive's state basis (its epoch equal to the directive's; a cursor that advanced since the directive passes, R6), and the capability and target (the interactive supports guidance and has the target declared). A failed visit or basis check writes `stale`; a failed capability or target check writes `unavailable`; a refused reservation skips the highlight and writes nothing more. Directive and step receipts follow AP-156's receipt rules (C11): a `reserved` doc at the fixed id `{replyId}:{component}:{stepId}:reserved` and a final one at `{replyId}:{component}:{stepId}:final` (each part URI-encoded, so a `:` inside a part never reads as the separator), so two tabs write each once and a `permission-denied` at that id means it is already written; every final receipt waits for `mayPresent: true`, never follows `false`, and carries the reply's page visit. A directive whose id is over the rules' 64 characters, or a tour step whose id is over 128 (REPORT-213's receipt limits), cannot be reserved: it is skipped like a refused one, with a console warning. When the checks pass AP shows the step and reports its result: `shown` as `rendered`; `cannotShow`, `timeout` or `unsupported` as `unavailable`; `gone` or `ended` (the interactive reloaded, or AP took the step down for a page change) as `stale`. A `completed` or `dismissed` after `shown` is logged (R22) and writes no receipt. For a reply without `needsReservation` the same checks run, with no receipts.
- R18. Leaving the page visit takes down any highlight AP is showing (`endGuidanceStep`) and drops the reply's remaining directives. A highlight whose reservation is still waiting for its answer is reported `stale` once `mayPresent: true` arrives; when the page unloads first, nothing is written, and a later load finds the granted reservation with no final receipt and writes `unknown` (AP-156's rule, extended to every component and step).

### Directives: tours

- R19. Every tour from the tutor runs through `interactive-api-host`'s `GuidanceTourRunner`, one at a time: starting a tour cancels the running one. AP maps the reply doc's tour (REPORT-216, already in the runner's format) onto the runner, and starts it in its turn among the reply's directives (R15).
- R20. Each tour step is reserved just before it is shown, in order, from the runner's `beforeStep` (LARA-235; Doug, 2026-12-04), `component` the tour's directive id and `stepId` the step's ForeverLearning step id (`receiptStepId` on the reply doc), with R17's rechecks before every step (the epoch compared and the target rechecked, so a student acting on an earlier step does not make the later ones stale; AP-157's Jira, 2026-12-14), and their `stale` and `unavailable` outcomes, and is reported `rendered` once shown. A refused reservation or a failed recheck makes `beforeStep` return `false`, and the runner ends the tour as failed at that step. Step statuses map to receipts as the Jira lists: `shown` to `rendered` (as is a `completed` or `dismissed` with no `shown` before it, which LARA-235 R12 counts as shown), `cannotShow` to `unavailable`, `dismissed` to one `dismissed` receipt for the tour (its directive id and an empty step id, `ap-integration.md`); `completed` and `waiting` are logged only (R22), and `waiting` counts as a step still in progress. A host-side `timeout` or `unsupported` (including a drawer that throws) writes `unavailable` for the step.
- R21. Leaving the page visit cancels a running tour, and so does another tour starting from a reply on the current page visit (a reply from an earlier visit never takes down the current tour). A canceled tour reports each of its unfinished steps `stale`, one by one, each with its own step id, and never the tour as a whole: ForeverLearning has no `stale` receipt for a whole tour, and only a dismissal is reported for the whole tour (AP-157's Jira, 2026-12-14). An unfinished step is one that was reserved and has no final receipt yet; its `stale` waits for its `mayPresent: true`, as every final receipt does (R17, R18); a step never reserved gets no receipt, since ForeverLearning counts a directive that was never reserved as neither shown nor unresolved (Technical Notes).

LARA-235 adds an optional async `beforeStep(step, position)` to `IGuidanceTourRunnerOptions`, awaited before each step is shown; `false` ends the tour as failed at that step (Doug, 2026-12-04; Open Questions).

### Step status logging

- R22. Every guidance step status AP receives (`waiting`, `shown`, `completed`, `dismissed`, `cannotShow`), and every host-side end of a step AP showed (`timeout`, `gone`, `unsupported`, `ended`), is logged through the research logger (`Logger.log`) as one `TutorGuidanceStep` event carrying the interactive's `ref_id`, the step's host id (absent for a tour step's host-side end, which the runner reports by the tour's end result alone, without the host id; its tour id and position identify it), the status and its reason, the target id, the tour id and the step's position for a tour step, and the directive id and step id when the step came from a directive. These logs go to the research log only, never to the chat as forwarded logs. Wildfire does not log the statuses itself (WM-73 R20), so each is recorded once. The host-side endings are logged too because research needs to tell a step the student ignored from one that never showed (Doug, 2026-12-04).

### Event observation

- R23. Every forwarded `log` doc from an interactive that has reported a `run` since its last `hello` on a learner conversation carries REPORT-216's event observation (C12; Firestore's camelCase names, which REPORT-216 sends as ForeverLearning's snake_case ones): `current: true`; `runActive`, true when the interactive's latest `run` is `running`; `completedRun`, true when it is `ended` with `endReason: "completed"` (a `paused` run is unfinished, neither active nor completed, and an `ended` run with `endReason: "reset"` is not a completion; AP-157's Jira, 2026-12-14); `learnerRequestActive` (R25); `typing` (R24); `guidanceActive`, true while the tour runner is running a tour; and the run id, the latest `run`'s `runId` (absent for `idle`). The values are read when the doc is written, after the forwarder's coalescing, so they describe the state at that moment. A log still queued when its interactive is about to unmount or reload, or when the transport is torn down, is written at once, so it still carries its observation, `runId` and `interactive` map (Doug, 2026-12-15). A log from an interactive that has reported no run carries no observation, so it never starts an event turn (REPORT-216). A log whose interactive's `runId` is over the rules' 128 characters (C12) carries none either, with a console warning, and is still written. Run state comes only from the `run` field, never from logs (decision 5; LARA-235 R35). On an anonymous run, log docs carry no observation, `runId`, completeness or `interactive` map (R32), since the old path's rules deny them, and are written as today (Doug, 2026-12-04).
- R32. A log doc that carries an observation also carries (Doug, 2026-12-04, in the Jira; C12):
  - the page visit's capture completeness `completeness {collectionActive, unknownPeriods, dropped}`: `collectionActive` (true: AP writes the doc only while it is forwarding); `unknownPeriods`, true once forwarding had a break during the visit, either because logs were not forwarded (the panel closed for an assistant without `forwardLogsWhileClosed`, AP-156 R14) or because an interactive on the page reloaded (a second `hello` for a mounted `ref_id`, or the Reset button reloading it); and `dropped`, the number of the visit's log docs whose write failed. Logs the forwarder filters on purpose (spam and viewport telemetry) are neither a break nor dropped. A page reload starts a new page visit (AP-156), with a fresh record;
  - when `completedRun` is true, the `interactive` map (R10) of the interactive whose run completed, built from its latest context without asking for a fresh one, so an event reply can point at its controls.
  REPORT-216 passes both through to ForeverLearning.
- R24. `typing` is true while the chat panel is open and its composer has focus and holds text that has not been sent (Doug, 2026-12-04).
- R25. `learnerRequestActive` is true from the write of a student turn (typed, Help, or interactive-started) until the turn settles: a reply naming it in `sourceMessageId` arrives, the parent reports an error or a delivery failure the recovery row offers (AP-156 R18; for a typed turn or a `replyTo: "chat"` interactive turn, matched by `messageId` with the latest notice used, since REPORT-214 writes one notice per `delivery.id`; the in-flight `unknown` delivery held while the turn is `generating` still counts as active), or AP's 75-second reply timeout passes.

### Saved answers and the save before a turn, for Attention

ForeverLearning's Attention release has the tutor read what a student does and the answers they save, uploaded under the student's session (`ap-attention`). The backend does the uploads (REPORT-216). Logs need nothing new: AP-156 already forwards every interactive log on an assistant page with the panel open or closed (`forwardLogsWhileClosed`, true on every ForeverLearning entry). AP-157 forwards each saved answer as an `answer` doc and saves the page before a turn; nothing provider-specific runs in the browser, and the browser never calls ForeverLearning. Interactives declare nothing (AP-157's Jira, Doug 2026-12-14; REPORT-216's R28a and B10 state AP-157's obligations).

- R33. AP reads REPORT-216's `uploadInteractiveState` from the assistant lookup AP-156 already makes (`matchAssistant`, `assistant-lookup.ts`), on only when the value is `true`, as `forwardLogsWhileClosed` is read. REPORT-216's log switch is backend-only and is not returned. With it off, or with no assistant, AP behaves as it does without it: no `answer` doc and no save before a turn. It applies on a learner conversation only, the only path REPORT-216 uploads for.
- R35. With `uploadInteractiveState` on, each save of an `open_response_answer`, `multiple_choice_answer` or `image_question_answer` (the exportable answer's `type`; never `interactive_state`, which Wildfire and the video player save) also writes a learner `kind: "answer"` doc (C12, REPORT-216's B10). It holds the save's page, visit and question, and the answer as the student sees it: an open response's text; an image question's `text`; a multiple-choice answer's chosen choices' authored `content`, in `choice_ids` order and joined with ", ", from `choice_ids` and the embeddable's authored choices, never from the exportable answer's `answer_text`, which multiple choice prefixes with "(correct) " for each correct choice (`question-interactives` `getAnswerText`) and so would tell the tutor whether the answer is right ("Never send whether an answer is right", REPORT-216 R28a). An image question with a drawing (an `image_url`) and no text is written with `answerText` "(drawing, no text)" (Doug, 2026-12-14). An emptied answer (an empty open response, an image question with neither text nor drawing, or no choice selected) is written as `cleared: true` with no `answerText`, and `cleared` is used for nothing else; a text over 16,384 characters is cut to 16,384. The doc is written right after the answer's batch commit is issued (`createOrUpdateAnswer`), in the same synchronous code path but not the same batch, so a refused chat doc never loses the student's saved work, and the web SDK's in-order writes commit it after its answer (REPORT-216 R28a relies on that order). The `interactive_state` is never forwarded. A failed `answer` write is logged to the console and changes nothing else. The page and visit are those of the interactive's page when its state arrived, as a forwarded log keeps its own (AP-156). It is written only where the chat transport exists, on the pages the chat appears on (AP-156's `pageIds`, or every page when the entry sets none), as forwarded logs are (Doug, 2026-12-14). Preparing the `answer` doc never blocks the answer's own save: malformed answer metadata is warned about and only the `answer` doc is skipped.
- R36. With `uploadInteractiveState` on, before writing a Help, typed or interactive turn, AP asks the page's interactives to save (the `getInteractiveState` request AP already sends before a page change) and waits for each resulting answer write (`createOrUpdateAnswer`) and its `answer` doc (R35) to commit, not only for the state message (the existing request resolves on the message, `iframe-runtime.tsx:195-213`, and the write starts after it, `firebase-db.ts:492-555`), so the turn's `answer` docs come before the turn in the drain and the backend has the student's current answers ("If a student can press Help before that save, ask the page to save first", `ap-attention`). The wait is at most 2 seconds in total, alongside R9's context wait; on a timeout AP writes the turn anyway (AP-157's Jira, Doug 2026-12-14). An interactive that does not answer, or a save that fails, never holds the turn back.

### A Help with no message

- R37. When the tutor answers a Help (an `interactive` turn with no text, R11) with a silent reply (`userText: null` and no `errorCode`), the panel shows a short line of its own after the "Asked for help" entry, so the student knows the tutor heard them: "Nothing new to add yet. Try the next step, or type a question." (ForeverLearning's suggested line, `ap-attention` section 8 and `status-attention-release`; wording open to change in review). It is AP's text, not a reply: never reserved, with no receipt (R13). It follows the turn's surface: quiet for `replyTo: "interactive"` (R12; the interactive still gets `{noReply: true}`) and a new arrival for `replyTo: "chat"` (announced as a tutor notice and counted for the unread dot, R26, when it arrives after the history). A silent reply to a typed turn or to an event turn shows nothing, as today ("A silent reply to an automatic event needs no line", `ap-attention`). The line is derived from the docs, so it is shown again when the history loads.

### Unread indicator

- R26. A reply that arrives as a new arrival while the panel is closed (a typed or chat-surface reply, not a quiet one, not one routed to an interactive) sets an unread dot on the launcher and is announced once, politely, as "New reply from the tutor", without moving focus. A reply held for its reservation (AP-156 R28) counts: the dot and the announcement say a reply is waiting without showing it, and it is reserved when the student opens the panel, as R28 says. Opening the panel clears the dot; so does the reply becoming quiet before the panel opens (for example `stale` after a page change). The dot is distinct from today's typing dot ("Tutor is typing"), in look and in its accessible name. The announcement's wording is decided (Doug, 2026-12-04) and open to change in review.

### Actions

- R27. AP forwards an action request to an interactive only for an action that interactive currently declares (the AI manager refuses others as `undeclared` without posting, LARA-235 R25), and reports the outcome (`applied` with its changes, `declined`, `refused`, `failed`, or a host-side `timeout`, `gone`, `unsupported` or `canceled`) to whoever asked. No backend sends action requests: ForeverLearning's AP contract has none ("Simulation mutations remain a declared stretch", `ap-integration.md`) and REPORT-216 maps none, so in this story only the fake assistant asks (R28).

### Fake assistant

- R28. The fake assistant (`?chatDebug=fake`, AP-156 R21 to R23) also covers interactive turns, highlights, tours, receipts and actions, so interactive stories can be tested without the backend:
  - it accepts interactive-started turns, with or without text, and replies in a later task (`setTimeout`, AP-156 R22) to the surface asked for; a turn whose text is `/noreply` gets a silent reply, and a textless turn a canned Help reply;
  - `/highlight` targets, when the interactive a turn is about (`turnInteractive()`, the most recently active one with targets or context) has declared targets, the first two of them (keeping today's two label-only highlights otherwise), and `/tour` gives a tour over up to three of them; the fake stamps each with the interactive's current basis, as ForeverLearning echoes the turn's;
  - replies to interactive turns and replies carrying targeted highlights or a tour go through the same reservation, recheck and report path as a ForeverLearning reply, against an in-memory stand-in that grants every reservation in a later task; each receipt is shown in the transcript as a debug row (component, step id and status). Other replies keep AP-156's behavior (no reservation);
  - `/action <name> <json parameters>` sends that action request to the interactive on the page that declared it and shows the outcome as a debug row; an undeclared name shows `refused`.

### Accessibility

- R29. The unread announcement is a polite status message that never moves focus (WCAG 4.1.3), and the launcher's accessible name says when a reply is waiting: "Open activity tutor chat, new reply" (Doug, 2026-12-04; wording open to change in review). Guidance steps are drawn by the interactive, which owns their accessibility (WM-73); AP moves no focus when a step is shown or taken down.

### Release

- R30. AP-157 is released after LARA-235's prerelease is published, AP-156 is released, and REPORT-216's rules additions (C12) are deployed to the matching project; until those rules are deployed, a learner's interactive-turn fields, observation fields, `answer` docs or `dismissed` receipts would be denied. `uploadInteractiveState` (R33) is off until REPORT-216 returns it, so AP-157 can ship first.

### Tests

- R31. Unit tests cover: the `hostFeatures` entries; `addInteractive` on each `hello` and `removeInteractive` on unmount for both managers, and `setSupported` from the `supportedFeatures` listener; the registry reset on a reload (declarations emptied, `run` cleared, new epoch) and the cursor advancing on each context; each `startAiTurn` answer (`unavailable` with no transport and on the dry run, `refused` while the recovery row shows, a `turnId` equal to the written doc's id otherwise); the turn's interactive for a chat turn (none, one, several); the fields on an `interactive` doc and on a typed `user` doc with an interactive, with 65 declared targets written as 64; on an anonymous run, an interactive turn answered `unavailable` with nothing written, and typed turns and logs written without any C12 field; reply routing for each reply outcome and surface (an `errorCode` reply as `failed`, never `noReply`), including a reply sent only after `aiTurnStarted`; the message receipts from `aiReplyStatus` (`shown` true and false, no status within 75 s, a page change first, an interactive reload before the send), and none at all for a silent reply that carries `needsReservation`; directive handling only after `rendered`, in order, one at a time, and never for a quiet or historical reply; each recheck failure and each step result's receipt, and a cursor that advanced with the target still declared passing the recheck while a new epoch fails it; a tour's per-step receipts (a step completed without `shown` included), its dismissal, a page change during it and a second tour canceling the first (each reserved step without a final receipt `stale` with its own step id, and no receipt with an empty step id); step status logs; the observation on log docs (each flag, the completeness values for a closed-panel break, an interactive reload, the Reset button, a failed write and none, no observation for an over-long `runId`, the `interactive` map only with `completedRun`, `paused` not active, `ended` with `reset` not completed, a log from an interactive with no run carrying none, the values read at write time after coalescing); the unread dot and announcement, including a held reply and one that turns stale; `uploadInteractiveState` read from the lookup (absent, `false` and non-boolean values off); with it on, an `answer` doc written for each of the three answer types with B10's fields and none for `interactive_state`, a multiple-choice answer whose authored choices include a correct one written as the chosen choices' text with no "(correct)" anywhere in the doc, `cleared: true` with no `answerText` for an emptied open response, an image question with neither text nor drawing and no choice selected, an image question with a drawing and no text written as "(drawing, no text)" with `cleared: false`, a 16,385-character text cut to 16,384, the `answer` doc written after the answer batch's commit is issued and not in that batch, no `answer` doc with the switch off, on an anonymous run or when `createOrUpdateAnswer` writes nothing, and a refused `answer` write leaving the answer saved; with it on, the page's saves requested before a typed and an interactive turn, the turn's doc written only after the answer write and its `answer` doc commit (not when the state message arrives), a save that never answers and a write that never commits each releasing the turn at 2 s, and no save requested with it off or on an anonymous run; receipts at the fixed ids, a `permission-denied` taken as already written, no final receipt before `mayPresent: true` or after `false`, a late interactive reply reserved on its own visit and then `stale` with `{error: "failed"}`, a reply another tab started left to it, a directive or step reservation pending at a page change reported `stale` once granted, a load writing `unknown` for a granted directive or step reservation with no final receipt, and a directive id of 65 characters skipped; the Help line after a silent reply to a textless interactive turn, quiet for the interactive surface, and no line after a silent reply to a typed turn; the fake's new commands and its receipts. Cypress drives the fake on a sample activity for what needs no interactive: `/highlight` staying label-only and `/action` on an undeclared name showing `refused`. The unread dot is covered by unit tests, since the fake replies in the next task, before a Cypress test could close the panel, and no bundled sample embeds an interactive that speaks LARA-235's messages. The interactive side is checked by hand against LARA-235's testbed interactive and Wildfire's WM-72 and WM-73 branches.

## Firestore contract additions (C12)

AP-156's C10 says later stories extend the contract by addition; REPORT-216 adds these fields to REPORT-213's per-kind rules, all written by AP-157. REPORT-216 owns the names; those below are REPORT-216's reconciled list (2026-12-04), except the log doc's `completeness` and `interactive`, added to AP-157's Jira the same day, whose names REPORT-216 confirms.

**`interactive` docs** (a new kind, interactive-started turns, R10):

| Field | Type | Notes |
|---|---|---|
| `kind` | `"interactive"` | a separate kind, so AP-156's mapping never shows it as "You said:" and REPORT-213's non-empty `text` rule for `user` docs is untouched |
| `text` | string, optional | may be `""` (a Help turn) |
| `replyTo` | `"interactive"` \| `"chat"` | the reply surface (LARA-235 `AiReplySurface`) |
| `targetId` | string, 1 to 128 | required; the control the turn came from, not necessarily a declared guidance target |
| `interactive` | map, required | see below |
| page, owner and orientation fields | | as on a `user` doc (AP-156) |

**The `interactive` map** (required on `interactive` docs, optional on `user` docs, R8): `interactiveId` (its `ref_id`, 1 to 128), `basis {stateEpoch (1 to 128), stateCursor (1 to 20)}` (R6), `targets` (at most 64, `[{id, label, visible}]`), and `contextJson` (optional; the free-form context, LARA-235's `JsonObject`, as a JSON string of at most 16,384 characters, absent when larger; R10). No URL: REPORT-216's rules deny `interactiveUrl`.

**On `log` docs** (R23, R32): `observation {current, runActive, completedRun, learnerRequestActive, typing, guidanceActive}` (booleans) and `runId` (string, 1 to 128, absent when the run is `idle`), present only for an interactive that has reported a run; with them, `completeness {collectionActive, unknownPeriods, dropped}` (booleans and a count); and, on a log with `completedRun`, the `interactive` map. `completedRun` stays true on every log of that interactive until its next run change, so the backend takes the first log per `runId` with `completedRun` as the trigger; AP marks no log as the trigger itself.

**On `delivery` docs (backend-written, read by AP)**: `messageId` may name an `interactive` doc for a `replyTo: "chat"` turn (REPORT-216's contract additions); a `replyTo: "interactive"` turn's failure comes as an error reply instead. There may be several notices for one turn, one per `delivery.id` (REPORT-214); AP uses the latest.

**On `receipt` docs**: `status` gains `"dismissed"` (R20), which ForeverLearning's `ap.delivery-request.v1` allows and REPORT-213's rules do not yet (its B1 `receipt` row lists five statuses). REPORT-216 adds it to the `receipt` clause by addition (its R3a), as it adds its other fields. Directive and step receipts are written at fixed ids, `{replyId}:{component}:{stepId}:reserved` and `:final` (R17), within REPORT-213's limits (`component` at most 64 characters, `stepId` at most 128) and with a server-timestamp `createdAt`, as AP-156's receipts are. `component` is a directive id and `stepId` a tour step's id for directive and step receipts (AP-156 C4 and C11 already allow both); REPORT-214 fills the binding's interactive id and basis from the reply's directive, not from the receipt.

**On the assistant lookup's answer (backend-written, read by AP, R33)**: REPORT-216 adds `uploadInteractiveState`, a boolean, always present (`false` when absent from the entry).

**`kind: "answer"` docs (R35, written by AP, REPORT-216's B10)**: learner path only. `kind: "answer"`; `createdAt` (server timestamp); `activityId`, `pageId`, `pageVisitId` and the owner fields, as on `log` docs; `activityUrl`, as on `log` docs; `refId`, the question's embed `ref_id` (1 to 128 characters); `answerText`, a string of at most 16,384, present exactly when `cleared` is `false`; `cleared`, a boolean. The rules are REPORT-216's `chatAnswerKeys()`, added by addition (AP-156 C10); AP-157 only writes the doc. The names match REPORT-216's message of 2026-12-14 and its spec.

**On `assistant` docs (backend-written, read by AP)**: each `highlights` entry gains `interactiveId`, `targetId`, `directiveId`, `basis {stateEpoch, stateCursor}` and `order`; a `tours` array holds `{tourId, basis, order, steps: [{interactiveId, targetId, text, advance: "button", receiptStepId}]}`, with `tourId` the directive id and `receiptStepId` ForeverLearning's step id, named apart from the runner's own `stepId` (REPORT-216). No `title` is written. `order` is the directive's index in ForeverLearning's directive list, on every highlight and tour entry, so AP merges the two arrays back into ForeverLearning's order (R15). AP treats an entry missing any of these as label-only (R16) and a malformed tour as absent.

## Technical Notes

- **Files touched (expected):** `package.json`; `src/components/activity-page/managed-interactive/iframe-runtime.tsx` (managers, `hostFeatures`, `setSupported`); a new interactive registry module in `src/components/interactive-host/` (registry, basis, run state, and the bridge from the managers to the mounted transport, which lives in a different subtree, as the log forwarder does); `src/components/chat/` (`transport-firestore.ts` for interactive turns, reply routing, directive and step receipts and the observation on log docs; `chat-sidebar.tsx` for the unread dot and announcement and `typing`; `chat.tsx` for the composer draft; the fake transport from AP-156) and their tests; `cypress/e2e/chat.test.ts`.
- **`turnId` is the `interactive` doc's id.** AP can make the id before writing the doc, so the AI manager learns the turn from the handler's return and the reply's `sourceMessageId` routes back to it with no second map.
- **Reply timing:** `AiManager.sendReply` works only after the manager has posted `aiTurnStarted`, a few microtasks after the handler returns (LARA-235 R26); a Firestore reply arrives through a snapshot long after, and the fake replies in a later task (AP-156 R22).
- **Logs written late:** a log doc is written up to 3 s after the interactive sent the log (`kLogCoalesceMs`). Wildfire logs `SimulationEnded` (reason `ByItself`) when a fire burns out and pushes `run: {state: "ended", endReason: "completed"}` on the same change (WM-72 R21), so by the time the coalesced log is written the run state it reads is the ended one. An interactive that never pushes `run` gets no observation (R23).
- **Directive targets:** REPORT-216 drops directives naming a target or tour the interactive did not declare, and ForeverLearning's tour steps always name an interactive target, so no tour step lands on AP's own UI or on an interactive without guidance; AP-157 supplies no host step drawer, and such a step fails as `unsupported` (R20).
- **Rechecks happen after the grant.** Each directive and step is reserved first and rechecked when the grant arrives, so every reserved directive gets a final receipt; ForeverLearning counts a directive that was never reserved as neither shown nor unresolved (Terry, 2026-12-04).
- **`typing` and Hazbot:** Hazbot has no text input (WM-72), so `typing` comes from the chat composer alone.

### Questions for ForeverLearning

Raised here for the Dec 7 check-in (Terry's agenda); none blocks this spec.

- **Answered (ForeverLearning's `ap-week-one-integration`, 2026-12-14):**
  - *The basis and the observation interval* (questions 12 and 12a): independent. "`interactive_context.basis` identifies the interactive state against which guidance was prepared. They need not have equal counters or epoch strings." R6 stands.
  - *No receipt for a silent reply* (questions 7 and 14c): "Intentional `no_reply` has no message or directive to reserve, including interactive-origin silence." R13 stands.
  - *Interactive ids* (question 12a): "The host supplies interactive_id for the actual interactive instance. It is not required to be a catalog ID." The catalog constrains the model URL, target ids and operations, so AP's `ref_id` (R3, R4) stands, Wildfire's `MwInteractive` id included.
- **`completeness.coalesced`** (agenda question 14b, Dec 7): `ap.context.v1` requires a `coalesced` count, and AP's forwarder replaces a queued log with a newer one of the same interactive and action within 3 s, so some logs never reach Firestore. Should `coalesced` count those? AP writes no such count today (Doug, 2026-12-04).

## Verification

- **Wildfire's ref ids** (production authoring JSON for activity 14384, fetched 2026-12-04): page 164319's Wildfire embed is `106719-MwInteractive` (type `MwInteractive`), beside `ManagedInteractive` question embeds `374897` to `374902`.
- **ForeverLearning's catalog** (Doug's probe captures `02-p0.2-ap-catalog.json`, the registry `GET /v1/activity-player/catalog`, and `02-p1.2-session-catalog.json`, the session's pinned catalog `GET /v1/activity-player/sessions/{id}/catalog` that REPORT-214 reads; both 2026-12-04, with the same entry for page 164319): page 164319 lists `task_ids` `page:164319` and four `ManagedInteractive` ids, `model_urls` with the Wildfire embed URL, eight `target_ids` and `operations` `highlight`, `focus`, `tour`; no `MwInteractive` id appears anywhere in the catalog.
- **The runner's per-step hook** (read from LARA-235's `guidance-tour-runner.ts`, `GuidanceTourRunner.runSteps`, `permitted` and `showOne`; described under the host guide's "Tour runner"): `IGuidanceTourRunnerOptions` holds `showHostStep` and `beforeStep` (`GuidanceTourStepCheck`, which may return a boolean or a promise), awaited before each step; `false`, a throw or a rejection fails the tour at that step as `notPermitted`, and a cancel while it is pending resolves `canceled` at once. The runner keeps each step's host id to itself, and `onStepStatus` statuses carry no tour position.
- **The AI manager's callbacks** (read from LARA-235's `ai-manager.ts`, `AiManager`): `handleTurn` passes a turn's `context` through `handleContext`, so `onContextChange` fires for pushes, `getAiContext` answers and turn context alike (R6); `onRunChange` reports each `run` and `undefined` on a reload or removal (R4, R23); `onReplyStatus` reports `aiReplyStatus` only for replies sent with text (R14); `sendReply` returns false for an unknown turn and for one whose interactive reloaded (`generation`), and records only `replyTo: "interactive"` turns (R12, R13); `contextTimeoutMs` is a manager option, so R9's 2 s wait is AP's setting.
- **Free-form context in Firestore** (throwaway Node test, firebase 9.8.1, deleted): `DocumentReference.set()` throws on a nested array and on an `undefined` value; arrays of maps holding arrays and JSON strings are accepted (R10).
- **Delivery request shape** (`ap.delivery-request.v1.schema.json`): `status` allows `reserved`, `rendered`, `unavailable`, `stale`, `unknown` and `dismissed`; `step_id` may be empty; `binding.interactive_id` and `basis` may be null.

## Out of Scope

- The backend (REPORT-216): the fields' rules, flattening context into ForeverLearning's snapshot, mapping directives onto reply docs, event turns and deciding which log triggers one. The receipt relay (REPORT-214).
- Logs lost in the forwarder's 3 s window when React cleanups never run (a tab close or reload), and queued logs discarded when the panel closes without `forwardLogsWhileClosed`: both as before (R23).
- Interactives (WM-72, WM-73, WM-74): drawing steps, Hazbot's bubble and its `aiReplyStatus`, run state, action confirmation.
- Steps on AP's own UI and a frame-anchored fallback for interactives without guidance (Technical Notes, directive targets).
- A Firestore shape for action requests from a backend (R27).
- Authored tours, and interactives starting a host tour (LARA-235 Out of Scope).
- Relaying the new messages through container interactives (LARA-235 Out of Scope; its R29 has container authors relay or strip the flags).
- Re-showing highlights or tours from the history after a reload (C7's note on stale target ids).
- Opening the panel automatically when a reply arrives (AP-156 Out of Scope; Doug, 2026-12-02).
- ForeverLearning for anonymous runs (AP-156).
- Everything about Attention past the `answer` docs and the save before a turn (REPORT-216): the uploads themselves, the log switch, the restore read of saved answers when a session starts, turning `answer` docs into signals and skipping repeats, the signals, question ids, the 4,000-character cut, `unsaved_answers`, receipts for uploads, and ForeverLearning's one session per activity, which the backend starts and ends from the `activityId` already on every chat and log doc (REPORT-216's Jira; Open Questions).

## Open Questions

<!-- Requirements-focused questions only (scope, acceptance criteria, business rules).
     Implementation questions go in implementation.md. -->

### RESOLVED: Does AP-157 detect an activity's start and end for one session per activity?
**Context**: ForeverLearning advises one tutoring session per activity (`ap-attention`, sections 3 and 9); Doug moved it from REPORT-214 to "REPORT-216/AP-157" on 2026-12-14.
**Decision**: REPORT-216 owns it, and AP-157 adds nothing. REPORT-216's Jira (2026-12-14) says an activity starts "with the student's first chat or log doc carrying an `activityId` with no open session" and a doc with another `activityId` means the student moved on, read from the docs AP already writes, and REPORT-216's spec builds it (its R23 to R27). AP-157's Jira asks for no browser signal.

### RESOLVED: Which story adds `dismissed` to the `receipt` rules?
**Decision**: REPORT-216, as C12 says: its spec adds `"dismissed"` to the `receipt` clause by addition (its R3a), with a rules test that moves REPORT-213's denial into the allowed table. REPORT-214's README leaves the receipt statuses to the story that adds them and does not assign `dismissed` to AP-157.

### RESOLVED: Forward answers saved on pages the chat does not appear on?
**Decision**: A (Doug, 2026-12-14): `answer` docs are written only on the pages the chat appears on (the entry's `pageIds`), as logs are forwarded. REPORT-216's restore read at a session's start follows the same rule, limited to the entry's `pageIds` pages, or all pages when unset. Removing `pageIds` from an entry puts the chat, and answer forwarding, on every page with no code change.

### RESOLVED: Forward saved answers as `answer` docs?
**Decision**: Yes (Doug, 2026-12-14, AP-157's Jira), replacing the same day's choice to have the backend read the answer docs, since a trigger on every answer write would run for every Activity Player answer. R35 writes the doc; REPORT-216 adds its rules and uploads it.

### RESOLVED: An image question saved with a drawing and no text (R35)
**Decision**: C (Doug, 2026-12-14): it writes an `answer` doc with `answerText` "(drawing, no text)" and `cleared: false`. Typed text alongside a drawing is sent as usual, and `cleared` is only for an emptied answer.

### RESOLVED: Fold AP-156's receipt rules into this spec before the build?
**Decision**: Yes (Doug, 2026-12-14). R13, R14, R17, R18 and R21 follow C11 in `docs/chat-firestore-contract.md` on `master`: fixed receipt ids, every final receipt after `mayPresent: true` and never after `false`, a late reply reserved on its own visit and then `stale`, nothing written while a grant is pending at unload, and REPORT-213's receipt limits.

### RESOLVED: How long does a turn wait for the page's saves? (R36)
**Decision**: Up to 2 seconds in total, for the state messages and the answer writes together, then the turn is written anyway (AP-157's Jira, Doug 2026-12-14). Measured on the sample question interactives (`sample-activity-all-question-interactives`, local AP, 2026-12-14), a page change's save request answered and navigated in 57 to 77 ms, so 2 s leaves room for the answer write.

### RESOLVED: Judgment call: the Help line's wording and surface (R37)
**Options considered**: wording of AP's own, or ForeverLearning's suggested line; showing it as a new arrival always, or following the turn's surface.
**Decision**: ForeverLearning's suggested line, open to change in review, and following the surface, so a Help answered in an interactive does not make the panel announce something the student did not ask it for.

### RESOLVED: How does AP reserve and recheck each tour step when the tour runner shows the next step itself?
**Context**: ForeverLearning requires each ordered tour step to be reserved, and the page visit, basis and target rechecked, before it is shown (`ap-integration.md`; Doug's decision 3; AP-157's Jira). AP-157's Jira also says every tour runs through `GuidanceTourRunner`. As LARA-235 specifies it (`implementation.md`, `runSteps`), the runner calls `GuidanceManager.showStep` for step N+1 as soon as step N reports `completed`, and has no per-step callback: LARA-235 dropped `onStep` on 2026-12-02 (Doug) because no consumer needed it then; decision 3 came on 2026-12-04. AP has no point between steps at which to reserve.
**Options considered**:
- A) LARA-235 adds an optional async `beforeStep(step, position)` to `IGuidanceTourRunnerOptions`; the runner awaits it before showing each step, and a `false` result ends the tour as failed at that step. Additive, so it fits LARA-235's `-pre` cycle; LARA-235's spec and the Dec 11 prerelease change.
- B) AP reserves every step of the tour before starting it, and reports each step never reached as `unavailable` or `stale`. No LARA-235 change, but steps are reserved long before they are shown, and the rechecks happen only once.
- C) AP sequences tours itself with `GuidanceManager`, against the Jira's "run every tour through `GuidanceTourRunner`".

**Decision**: A (Doug, 2026-12-04, sent to LARA-235). A throwaway copy of LARA-235's planned runner with the hook showed a step only after its gate resolved, failed the tour at a refused step, and showed nothing when canceled during the wait (implementation Verification).

### RESOLVED: Low confidence: which interactive is a typed chat turn about? (R8)
**Context**: REPORT-216 sends one interactive per turn, "the originating one, or the one the chat turn is about", without saying how the chat turn's is chosen. Wildfire pages have one simulation and several question interactives, and only the simulation will declare targets or context, so R8's rule picks it there; a page with two such interactives needs a tie-break.
**Options considered**:
- A) R8 as written: the declaring interactive on the current page, the most recently active one when several.
- B) The declaring interactive only when exactly one exists on the page; otherwise none.
- C) Every declaring interactive on the page, leaving the choice to REPORT-216.

**Decision**: A (resolved without needing a decision). AP already knows each interactive's last log (`ManagedInteractive.handleLog`, keyed by `ref_id`) and its last context (the AI manager's change callback), so recency costs nothing; B would send no interactive on any page with two simulations, losing the context the student is probably asking about; C contradicts REPORT-216's "one interactive" and `ap.context.v1`'s single `interactive_context`. Wildfire pages have one declaring interactive, so the tie-break never applies to the Sprint 32 sequences.

### RESOLVED: Low confidence: what counts as `typing`? (R24)
**Context**: ForeverLearning suppresses event help while the student is typing, and the value must reflect real host state. R24 counts unsent text in an open composer; a draft left in the composer would then hold back event help until it is sent, cleared, or the panel is closed.
**Options considered**:
- A) R24 as written: the panel is open and the composer holds unsent text.
- B) Also require the composer to have focus.
- C) Only while keystrokes are recent (a last keystroke within a few seconds).

**Decision**: B (resolved without needing a decision). The composer's draft is local state in `Chat` (`chat.tsx:267`), which mounts only while the panel is open, so a draft never outlives the open panel; the only case A and B differ on is a student who typed something and then clicked into the simulation, and counting that as typing would suppress the help that a completed run invites (`active_work`) while the student is plainly working in the simulation. C adds a timer to state the host already has. The value has to reflect real host state, which focus plus unsent text does.

### RESOLVED: Low confidence: how does the fake assistant show receipts? (R28)
**Context**: The Jira asks the fake to cover receipts; AP-156 R22 has the fake's replies need no reservation, and nothing in the fake's panel shows a receipt today. R28 routes only directive, tour and interactive-reply paths through the receipt code, against an in-memory grant, and shows each receipt as a debug row.
**Options considered**:
- A) R28 as written: receipts on the fake's directive, tour and interactive replies, shown as debug rows.
- B) Every fake reply needs a reservation, changing AP-156 R22's plain replies too.
- C) No visible rows: receipts are checked by unit tests only, through a hook the fake exposes.

**Decision**: A (resolved without needing a decision). It meets the Jira's "covers ... receipts" while leaving AP-156 R22's plain fake replies and their Cypress tests unchanged (B would alter another story's settled behavior), and the debug rows reuse `DebugTransport`'s existing `variant: "debug"` rows (`transport.ts`), which the panel already excludes from announcements and copies. C would leave a tester at the panel (or a WM-73 developer checking Wildfire's steps) no way to see what was reported.

### RESOLVED: Judgment call: the unread indicator for a reply held for its reservation (AP-156 R28 against AP-157's criterion)
**Context**: AP-156 R28 reserves a ForeverLearning reply only "when the reply would first appear in the open panel", so a reply arriving while the panel is closed waits. AP-157's criterion says a reply that arrives while the panel is closed shows an unread indicator and is announced. The consistency review found the two at odds.
**Options considered**:
- A) The dot and announcement say a reply is waiting without showing it; reservation still happens when the panel opens (R26).
- B) Reserve on arrival while closed, so the reply counts as delivered, and set the dot only after the grant.
- C) Leave held replies without a dot.

**Decision**: A. Saying that a reply exists is not showing it, so ForeverLearning's "reserve before displaying" and R28 hold unchanged, and the student still learns a reply is waiting (the criterion). B would reserve and then have to report `unavailable` or `stale` for most event replies, which arrive while the student works in the simulation with the panel closed; C fails the criterion for exactly the replies (ForeverLearning's) the story is about.

### RESOLVED: Judgment call: a reply shown inside an interactive is quiet in the chat transcript (R12)
**Context**: A reply to `replyTo: "interactive"` is stored in the conversation like any reply, so the panel lists it.
**Options considered**:
- A) Show it in the transcript as a past message, never as a new arrival.
- B) Show it as a new arrival in the panel too.
- C) Hide it from the panel.

**Decision**: A. ForeverLearning says to route an interactive-origin response "to the designated component rather than silently turning it into ordinary chat" (`ap-integration.md`), and its message receipt comes from the interactive (R14), so presenting it again in the panel would be a second, unreserved display. The conversation stays one record (the reason turns from Hazbot join the chat at all), as AP-156 R30 already does for quiet replies.

### RESOLVED: Judgment call: a reply's directives are shown one at a time (R15)
**Context**: A reply carries up to four directives (`ap.response.v1`), and the guidance manager shows at most one step per interactive, ending the active step before showing another (LARA-235 R13), so showing them all at once would leave only the last on screen.
**Options considered**:
- A) In order, each after the previous one finishes.
- B) Only the first directive.
- C) All at once, accepting that each replaces the last.

**Decision**: A. Every directive gets its reservation and its honest outcome, in ForeverLearning's order ("reserve each directive/ordered tour step"); B would never reserve the others, and C would report steps `rendered` that the student barely saw.

## Self-Review

Roles: Senior Engineer, Contract consumer (the REPORT-214 and REPORT-216 engineer), Interactive author (WM-72, WM-73), Security Engineer, QA Engineer, Education Researcher. Each finding was checked against the code, the neighboring specs or a throwaway test before it was written; all were fixed in place.

### Senior Engineer

#### RESOLVED: An in-flight turn would have been failed in the interactive
R12 sent `{error: "failed"}` on any delivery state, and R25 ended `learnerRequestActive` on one, but the backend holds `delivery.state: "unknown"` (`REQUEST_PENDING`) with `status: "generating"` for every ForeverLearning turn in flight (AP-156 C5). Both now count only a failure the recovery row offers (AP-156 R18) for that turn.

#### RESOLVED: "Has not reloaded" had no test
R13 now compares the interactive's basis epoch with the one written with the turn, since R6 mints a new epoch on each `hello`.

#### RESOLVED: R2 limited `hostFeatures` to runtime mode
`baseProps.hostFeatures` is shared by every mode (`iframe-runtime.tsx:402-416`); R2 adds the entries there, and LARA-235's client refuses turns outside runtime mode itself.

#### RESOLVED: A turn's own context did not advance the cursor
LARA-235's "Message Shapes" (host guide section 7) make a turn's context replace the pushed one, so R6 counts it as a context update; otherwise a directive echoing the turn's basis could be compared with a basis from before the turn's context.

### Security Engineer

#### RESOLVED: Free-form context could make the turn's write throw
A throwaway Node test against firebase 9.8.1 (deleted after) showed `DocumentReference.set()` throwing synchronously on a nested array ("Nested arrays are not supported") and on an `undefined` value, both possible in a free-form context, while an array of maps holding arrays and a JSON string were accepted. One interactive could therefore break every turn on its page. R10 and C12 now write the context as a bounded JSON string, left out when too large, so the turn is always written; the rules can check a string's length, which they cannot do for a map.

### Contract consumer (REPORT-216)

#### RESOLVED: Nothing said which log is the trigger
Every log after a completed run carries `completedRun: true` until the next run change, so a backend that started an event on each would ask once per log. C12 now says the backend takes the first log per `runId`; AP marks none.

### Interactive author (WM-73)

#### RESOLVED: The fake's directives had no basis
R17 compares a directive's basis with the interactive's, so a fake highlight without one would always be `stale`. R28 now has the fake stamp the interactive's current basis, as ForeverLearning echoes the turn's.

### Education Researcher

#### RESOLVED: Step logs did not name the target
"Whether each step was followed" needs to know what the step pointed at, and a host step id cannot be joined to a target. R22 now logs the target id.

### QA Engineer

#### RESOLVED: The unread dot could not be reached from Cypress
The fake replies in the next task (AP-156 R22), before a test can close the panel, and no bundled sample embeds an interactive that speaks LARA-235's messages, so no Cypress test could produce a reply while the panel is closed. R31 now covers the dot by unit tests and keeps Cypress to what needs no interactive.


### Second review

Roles: Library consumer (LARA-235's managers and runner), Backend contract (REPORT-213, REPORT-214, REPORT-216), Senior Engineer (AP-156 as the base, and AP's code on `master`), Education Researcher, Scope guard. Each finding below was checked against the cited spec lines or code before it was written.

#### RESOLVED: `interactive` docs carry the orientation fields REPORT-216's rules deny
AP-157 writes "page, owner and orientation fields, as on a `user` doc" on an `interactive` doc (C12), and its implementation builds both student docs from one `turnDocBase`, which includes the four orientation hints (`sequenceTitle`, `activityTitle`, `activityIndex`, `activityCount`, REPORT-213 B1). REPORT-216's `chatInteractiveKeys()` lists only `kind`, `createdAt`, `activityUrl`, `activityId`, `pageId`, `pageVisitId`, `text`, `replyTo`, `targetId` and `interactive`, under `hasOnly` (REPORT-216 implementation, rules block; requirements B1 additions). As both specs stand, the rules deny every interactive turn, and AP-157's "exactly the C12 keys" test cannot catch it because it is written against AP-157's own list.
- A) REPORT-216 adds the four orientation fields to `chatInteractiveKeys()`, so both student kinds share one field list and the backend sees the same orientation for an interactive turn as for a typed one (an OpenAI interactive turn with text is answered "exactly as a `user` doc", REPORT-216 R6).
- B) AP-157 leaves the orientation fields off `interactive` docs; C12's row becomes "page and owner fields" and `turnDocBase` takes a flag.

**Recommendation**: A. It keeps one source of truth for the student doc's common fields, and REPORT-216 is still a spec. Either way the two specs must agree before either is built.

**Decision**: A (Doug, 2026-12-04). REPORT-216 adds the four orientation fields to its `interactive` doc rules.

#### RESOLVED: a `delivery` naming an `interactive` doc is not in the contract
R12 and R25 settle a `replyTo: "chat"` interactive turn on a `delivery` whose `messageId` is the `interactive` doc. AP-156 C3 defines `messageId` as "id of the source `user` doc", and REPORT-214 R24 says the same. REPORT-216 R9a says a `replyTo: "chat"` interactive doc "keeps REPORT-214's student-turn recovery", which implies the interactive doc's id but does not say it, and C12 lists no such widening.
- A) C12 adds that `delivery.messageId` may name an `interactive` doc (for `replyTo: "chat"` turns, REPORT-216 R9a), and REPORT-216 states it.
- B) Leave C3 as is and have AP treat a `replyTo: "chat"` turn's failure only through the parent's `status: "error"`.

**Recommendation**: A. B would leave the recovery row (AP-156 R18) unable to name the failed turn, and R9a already intends student-turn recovery for these docs.

**Decision**: A (Doug, 2026-12-04). REPORT-216 states in its contract additions that `delivery.messageId` may name an `interactive` doc, for `replyTo: "chat"` turns. It also answers a permanent error on a `replyTo: "interactive"` turn with an error reply, so interactive-surface failures never arrive as a `delivery` (R12). REPORT-214 writes one notice per `delivery.id`, so AP matches a turn's failure by `messageId` and uses the latest notice (R25).

#### RESOLVED: whether a silent reply to an interactive turn is reserved
REPORT-214 sets `needsReservation` only on a `disposition: "reply"` response (`functions/src/chat/fl/reply.ts:70-72`), so a `no_reply` arrives without it; LARA-235 reports no `aiReplyStatus` for `{noReply: true}`, so a reserved silent reply would end `unknown` unless AP reported it `rendered` itself. R13 also never reserves a silent reply that carries the flag.

**Decision**: never reserve it (Doug, 2026-12-05): ForeverLearning's `ap-system-events` and `ap-integration` say "A model `no_reply` creates no delivery obligation." R13 sends `{noReply: true}` with no reservation and no receipt, as AP-156 R28 does in the panel; ForeverLearning confirmed it for interactive-started turns (`ap-week-one-integration`, questions 7 and 14c, 2026-12-14: "Intentional `no_reply` has no message or directive to reserve, including interactive-origin silence").

#### RESOLVED: ForeverLearning's `completeness.coalesced` and the browser's 3-second coalescing
`ap.context.v1`'s `completeness` requires `coalesced` (an integer) beside `collection_active`, `dropped` and `unknown_periods`, and `ap-integration.md` asks to "preserve ordering, completeness and honest capture provenance". AP's forwarder replaces a queued log with a newer one of the same interactive and action within 3 s (`chat-log-forwarder.ts`, `forwardInteractiveLog`), so some logs never reach Firestore; REPORT-216 fills `coalesced` only from its own buffer's fold. The Jira names three completeness values, not `coalesced`.
- A) No requirement change; add the question to Questions for ForeverLearning (does `coalesced` need to count logs the browser coalesced?).
- B) Add a per-visit `coalesced` count to the log doc's `completeness`, which changes C12 and REPORT-216's rules and goes past the Jira's list.

**Recommendation**: A. B adds scope to this story and to REPORT-216 for a count ForeverLearning has not asked for; the question costs nothing to ask on Dec 7.

**Decision**: A (Doug, 2026-12-04). Recorded under Questions for ForeverLearning; agenda question 14b for Terry on Dec 7.

#### RESOLVED: R12 cited the wrong source for `sourceMessageId` equal to the turn
AP-156 C4 promises only "id of the last source doc answered", which could name a later doc answered in the same unit. REPORT-216 R5 makes an `interactive` doc a unit of its own whose reply names it; R12 now cites it.

#### RESOLVED: R12 overstated when REPORT-216 writes an `errorCode` reply
REPORT-216 writes one for every error on a `replyTo: "interactive"` turn, whatever the provider (R9a), and for a textless OpenAI turn (R6, `TEXT_REQUIRED`). R12 says so; its parent `status: "error"` case remains only as a fallback.

#### RESOLVED: a tour step completed without `shown` got no `rendered`
LARA-235 R12 settles a step's `result` as shown when `completed` or `dismissed` arrives with no `shown` first, and its `onStepStatus` then reports only `completed` or `dismissed` (LARA-235 implementation, `handleStatus`). Highlights read `result` and were right; tour steps map statuses and missed it. R20 now counts those as shown.

#### RESOLVED: R22 asked for a host step id the runner does not expose
LARA-235's runner keeps each step's host id private and reports a tour step's host-side end (`timeout`, `gone`, `unsupported`, `ended`) only in the tour's end result. R22 now logs those by tour id and position, without the host id.

#### RESOLVED: an interactive's own values could make AP's writes fail
REPORT-216's rules cap `targets` at 64 and `targetId` and `runId` at 128 characters, and LARA-235 bounds none of them. An interactive declaring 65 targets would have made every turn on its page fail, since typed turns carry its map too, and an over-long `runId` would have had every log of that interactive denied. R10 now leaves extra targets out (as for an oversized context) and R23 leaves the observation off a log with an over-long `runId`; an over-long `targetId` fails only that interactive's own turn, answered `failed`. A throwaway emulator test (Firestore emulator 1.20.2, deleted) showed the rules' `size()` counts UTF-16 code units, as JavaScript's `length` does, so R10's 16,384 check in the browser and the rules agree for any text.

#### RESOLVED: a reply's later directives waiting on the student was unstated
A highlight is shown with `advance: "button"` (R16) and a shown step has no timeout (LARA-235 R31), so R15's "after the previous one has finished" means a later directive waits until the student closes the highlight before it. R15 now says so; the behavior is unchanged.

#### RESOLVED: the Reset button's reload was not an unknown period
R32 counts an interactive reload as a break, detected as a second `hello` for a mounted `ref_id`. The Reset button (`handleResetButtonClick`, `iframe-runtime.tsx`) reloads the iframe through `reloadCount`, whose effect cleanup removes the interactive before the new `hello`, so that reload was never seen. R32 now names it.

#### RESOLVED: stale and wrong citations
Requirements Verification still said the runner has no per-step point; LARA-235 now defines `beforeStep` (R32, R33), and the bullet describes it. "LARA-235 R17" for a turn's context replacing the pushed one is its Message Shapes, and container relaying is its Out of Scope, not R29.

### Scope guard

Every requirement was traced to AP-157's Jira, the linked stories' Jira, Doug's 2026-12-04 decisions, ForeverLearning's package the Jira quotes, or AP's code. None was found without a source. The second review's fixes clarify or guard existing requirements and add none; the one candidate that would add scope (`coalesced`) was resolved above as not added.
