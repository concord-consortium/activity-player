# Interactives and the tutor

How the Activity Player hosts the interactive API's guidance and AI messages, so an interactive's state reaches the tutor and the tutor's replies, highlights and tours reach the interactive. The Firestore side (the `interactive`, `log`, `answer` and `receipt` docs, receipts and directives) is in [chat-firestore-contract.md](chat-firestore-contract.md); this page covers the host side and the decisions behind it. The message shapes are the interactive API's own: lara's `lara-typescript/src/interactive-api-host/interactive-host-guide.md`, section 7 "Guidance and AI messages".

The code is in `src/components/interactive-host/` (the page's managers and what AP keeps per interactive) and `src/components/chat/` (turns, replies, receipts and directives).

## The host

- `initInteractive` advertises `aiConversation` and `guidance` in `hostFeatures` to every interactive, beside `modal`, `getFirebaseJwt`, `questionGating` and `domain`. They say AP speaks the messages, not that a conversation is available; that is answered per turn.
- One `GuidanceManager`, one `AiManager` and one `GuidanceTourRunner` serve the page (`interactive-host.ts`), beside the pubsub and job managers. Each interactive is added on every `hello` under its embeddable's `ref_id` and removed on unmount. AP's single `supportedFeatures` listener forwards `guidance` and `aiConversation` to the managers with `setSupported`; the managers add no listener of their own. An interactive that never sets those flags is posted none of the new messages, so it behaves as it did before.
- Only the current page's interactives are mounted, so every hosted interactive is on the current page.
- The id ForeverLearning gets is the `ref_id`, Wildfire's `MwInteractive` id included. It need not be a catalog id: "The host supplies interactive_id for the actual interactive instance" (ForeverLearning's `ap-week-one-integration`, question 12a). The catalog constrains model URLs, target ids and operations only.

## State basis

Every directive ForeverLearning sends echoes the `interactive_context.basis {state_epoch, state_cursor}` it was prepared against, so AP gives each interactive one:

- a new random epoch on each `hello`, so a reload starts a new epoch;
- a cursor, a decimal string from `"0"`, that advances by one on each context the interactive sends: a push, an answer to `getAiContext`, or the context carried by a turn it starts.

Before showing a highlight or tour step AP compares the directive's basis with the interactive's current one. A different epoch means the interactive reloaded, and the step is `stale`. A cursor that advanced is fine once the target is rechecked, so a student acting on one step does not make the next one stale. The basis is independent of the backend's observation cursors ("They need not have equal counters or epoch strings", questions 12 and 12a). A receipt keeps the directive's original basis.

## Turns

- **Turns an interactive starts** (`startAiTurn`) are answered by the mounted chat transport's turn handler:
  - **Held** while no handler is set and the page may still get one: the chat panel sets it only once the assistant lookup answers, a few seconds into a page load. A held turn goes to the handler when the panel sets it, and is answered `unavailable`, with a `[chat]` console warning, after `kTurnHandlerWaitMs` (6 s: the interactive's 10 s `defaultAiTurnTimeout`, less `kTurnPrepareMs`, which leaves a 2 s margin for the write and the answer under the interactive's default timeout). A newer turn from the same control replaces a held help press (a held typed question is never replaced), and a turn whose interactive reloads or leaves is dropped. A held turn's own context goes with it only while no newer context has come from its interactive; otherwise the turn asks for a fresh one, so its context and basis agree.
  - **`unavailable` at once** when the page knows no handler will come: chat off for the run, a single-page activity, an intro or completion page, a run with no chat identity (a teacher, a preview, Teacher Edition), a failed lookup, a page outside the assistant's `pageIds`, or the dry run; and from the anonymous path's handler, whose rules deny the `interactive` kind. Hazbot then falls back to its own rules.
  - **Why the page holds the turn:** an interactive decides whether to offer chat from `aiConversation` in `hostFeatures`, so AP keeps advertising it from the start rather than waiting for the panel. A readiness message the interactive waits on was rejected: it would need a new message in the interactive API and changes in three repos, while the hold needs none outside AP and the interactive keeps showing "Thinking…" from the press.
  - **How the hold reaches the handler:** held turns go to the handler in arrival order, each in a microtask after `setTurnHandler`. The panel's turn-handler effect runs before its subscribe and its `setSaveBeforeTurn` effect in the same commit, and the transport reads the save setting as a turn starts, so a synchronous call would skip the save before every held turn. The microtask also confines a handler that throws to its own turn, which `AiManager` answers `failed`.
  - **Who declines:** `declineTurns` hands out one token per owner, released on unmount: `App`'s `NoTutor` (`pageHasNoTutor`), `ChatSidebar`'s `NoTutor` (a failed lookup, a page outside `pageIds`), and the panel for a transport with no `startInteractiveTurn`. A lookup that finds no assistant (`null`) is not a decline, since the panel still mounts and takes the turn. The idle and error screens are not declines either, since both clear; they unmount the interactives, which drops their held turns.
  - `refused` while the panel's recovery row is showing, since a send is refused until the failed turn is resolved.
  - `failed` when the interactive reloads, the page visit ends or the transport is torn down while the turn's context and saves are awaited. Its origin can no longer take the reply, so nothing is written.
  - Otherwise AP writes one `interactive` doc and answers with its id as the `turnId`. A reply's `sourceMessageId` then names the turn, with no second map.
- **A turn with no text** (a Help) is written and sent. The backend decides whether its provider answers it.
- **The turn's interactive for a typed chat turn** is the interactive on the page that has declared guidance targets or AI context; when several have, the one that most recently sent a context or a log; when none has, the turn carries no interactive.
- **Fresh context:** before writing a turn, AP asks its interactive for a fresh context with `getAiContext` when it supports `aiConversation`, and otherwise uses the latest one. The wait is at most 2 s (`kTurnPrepareMs`, shared with the save before a turn): the student has just pressed send, and every second adds to ForeverLearning's own reply time, while interactives push context on each change, so the latest is a good fallback. A turn that carries its own `context` uses it, since the interactive API makes that context replace the pushed one.
- **Context size:** AP writes the context as the interactive sent it, serialized as JSON, since Firestore refuses the nested arrays and `undefined` values free-form JSON may hold. Over 16,384 characters, or not serializable, it is left out with a console warning and the turn is still written. Flattening it into ForeverLearning's snapshot is the backend's job.
- **Replying:** `AiManager.sendReply` works only once the manager has posted `aiTurnStarted`, a few microtasks after the handler returns; an earlier call returns false and posts nothing. Firestore replies arrive long after, and the fake replies in a later task for the same reason.
- **A parent `error`** never belongs to a turn answered on its interactive, whose own failure comes back as an error reply. A delivery failure for an earlier message holds the queue until the student recovers, so the student's last unanswered turn is sent `failed` at once rather than waiting out the reply timeout. An error with no delivery is retried with the next doc, so the turn keeps waiting for its own reply. A reply that arrives after a turn ended is still reserved, and written `stale`.

## Guidance

- **Directives go one at a time,** in ForeverLearning's directive order, each after the previous one is over. A shown step has no timeout, so a later directive waits for the student to close the highlight before it.
- **Tours** all run through the page's one `GuidanceTourRunner`, which owns step order, advancing and cancel. AP reserves and rechecks each step from the runner's `beforeStep`, and a refusal ends the tour there.
- **Steps on AP's own UI** are out of scope. ForeverLearning's tour steps always name an interactive target, and the backend drops directives naming a target the interactive did not declare. AP supplies no host step drawer, so such a step would fail as `unsupported`.
- **Research log:** every step status AP receives, and every end AP decided itself, is logged once as `TutorGuidanceStep` to the research log, never to the chat. Wildfire does not log them itself. Host-side ends are logged too, so research can tell a step the student ignored from one that never showed.
- **No replay from history:** highlights and tours are never shown again from the history after a reload.

## Actions

AP forwards an action request only for an action the interactive currently declares; the AI manager refuses others as `undeclared` without posting. An action the interactive applies after AP withdrew it (a timeout or cancel) comes back through `onLateActionResult` and is reported to the same asker. No backend sends action requests today ("Simulation mutations remain a declared stretch", ForeverLearning's `ap-integration`), so only the fake asks (`/action`).

## Event observation

ForeverLearning offers help unprompted only after an observed opportunity whose flags reflect real host state, and only the browser sees an interactive's logs in order and knows the chat and guidance state. So AP builds the observation (`observation.ts`) and writes it with each forwarded log doc, read when the doc is written:

- **Run state comes only from the interactive's `run`,** never from its logs. A `paused` run is neither active nor completed, and an `ended` run with `endReason: "reset"` is not a completion. An interactive that never reports a run gets no observation, so its logs never start an event turn.
- **Logs are written late:** the log forwarder drops spam and replaces a queued log with a newer one of the same interactive and action within 3 s (`kLogCoalesceMs`). Wildfire pushes its ended run with the `SimulationEnded` log, so by the time the coalesced log is written the run state it reads is the ended one. A log still queued when its interactive unmounts or reloads, or its transport is torn down, is written at once with its observation.
- **`dropped` counts only log docs whose write failed.** The 3-second merge is an allowed burst merge (`ap-attention` §4), not an omission, so it is not counted, and AP writes no `coalesced` count; ForeverLearning's engine never reads one.
- **Known limit:** the merge can fold a burn-out and a quick Restart into one `restarted` end, or a start, Restart and start inside 3 s into one short run. The backend accepts this. If research ever needs those cases, the fix is to exempt Wildfire's run actions from the merge.
- Logs still queued in the 3 s window when the tab closes or reloads are lost, as they were before.

## Release and testing

- AP pins the interactive API packages exactly. A pre-release is pinned while its stories are open, and moving to the final release is one commit once lara publishes it.
- A release that writes the new docs follows the deploy of report-service's matching rules to the same Firebase project. Until then a learner's interactive turns, observation fields, `answer` docs and `dismissed` receipts are denied. `uploadInteractiveState` stays off until the backend returns it.
- The fake assistant (`?chatDebug=fake`, see the README) covers interactive turns, highlights, tours, receipts and actions without a backend. Cypress drives it on a sample activity only for what needs no interactive, since no bundled sample embeds one that speaks these messages.
- **On staging,** launch from the portal: the ForeverLearning materials there have the chat setting on, so the launch already carries `chat=true`. To try local AP, keep the launched query string and change only the origin.
- **A press in a page's first seconds** is hard to time by hand, because on a fast load the panel mounts about when the model does. To check the hold, delay the assistant lookup (for example with a Playwright route that waits 5 s before passing on `matchAssistant`), press Hazbot as soon as the model shows, and expect "Thinking…" and then a tutor reply once the Tutor button appears.
- **A local Wildfire** has to be served under the origin the activity authored it at (`wildfire.concord.org`), for example through a proxy. A redirect to localhost breaks the iframe-phone handshake: the interactive gets no init, Hazbot falls back to its rules with no error, and AP warns that it never declared question-gating support.
