# The tutor suggests a setting change and the Activity Player records the student's answer

**Jira**: https://concord-consortium.atlassian.net/browse/AP-163
**Repo**: https://github.com/concord-consortium/activity-player
**Implementation Spec**: [implementation.md](implementation.md)
**Status**: **In Development**

## Overview

When ForeverLearning's tutor suggests changing a simulation's setting or running one of its actions, the Activity Player passes the suggestion to the interactive, which asks the student to confirm it in its own dialog. The Activity Player then reports whether the dialog was shown and records what the student decided, so the tutor learns the result on its next turn.

## Project Owner Overview

Wildfire (WM-74) can now let a tutor change its wind, terrain, vegetation, drought and speed, place a spark, start, restart, or reuse the last run's setup, always behind a confirmation the student answers. ForeverLearning's next release (`ap-learn-setting-changes-v1`) lets its tutor suggest those changes. The Activity Player is the piece in the middle: it is the only part that sees both the tutor's suggestion and what the simulation did with it.

This story makes that middle work: the suggestion reaches the simulation with the tutor's own wording, the student stays in control (nothing changes without their yes), and every suggestion that was shown leaves one record tying the suggestion, the confirmation and the outcome together, which is how the change is credited to the tutor rather than to the student's own work. Pages whose interactives offer no settings behave exactly as they do today.

## Background

**The story.** AP-163's description and AI instructions set the scope: a setting change or one of four Wildfire actions (start, restart, `useSetupFromRun`, `placeSpark`), suggested by the tutor, passed to the interactive's `aiAction` with the tutor's label, and answered with a receipt and one event. It builds on AP-157 (interactives in the AI conversation: turns, highlights, tours, receipts) and AP-162 (held interactive turns). Wildfire's side is WM-74 (`docs/setting-actions.md` on its branch); the interactive API's side is LARA-237 (the `kind`, `label`, `changeId` and `confirmationId` fields, and a result after a cancel); report-service's side is REPORT-232 (settings, actions and `set` in the tutor's context, the new schemas, assisted events as the system's).

**The contract.** ForeverLearning's contract of December 24 (`ap-setting-changes-contract-20261223.zip`, confirmed still current by Terry Boyle on December 27) is the authority on names and shapes where it differs from the AI instructions, which were written from the December 23 answers. Its essentials for the Activity Player:

- A reply carries at most one change request: `tier: "act"` with `op: "set"` (a setting) or `op: "do"` (an action), a `target {interactive_id, target_id}`, a `value` (a number, a string or a boolean for a setting; a number, a string or `null` for an action, `null` when the action's `kind` is `none`), a `basis`, and a `label` of up to 256 characters in the chat's text-and-bold format. A spark's zone is its `value`.
- Receipts work as for a highlight: the message is shown and reported first, then the directive is reserved with `step_id` empty, the target and basis are checked again, the dialog is shown once with the label as its question, and the final receipt says whether it was on the student's screen.
- The outcome table (contract section 5) and the event (section 6), both quoted in the Requirements below.
- The event goes in `between_turn_activity.events` of the next context: `setting_change` for a setting with `details` exactly `{target_id, requested, from, to}`, `action_result` for an action with `details` exactly `{target_id, requested}`; both with `actor: "system"`, `initiated_by: "tutor"`, and the three ids `directive_id`, `authorization_ref` and `command_id`, each 1 to 128 characters, on every event.

**How the Activity Player is placed.** The Activity Player never talks to ForeverLearning. It exchanges Firestore docs with report-service (`docs/chat-firestore-contract.md`): report-service writes each reply as an `assistant` doc, carrying highlights and tours as fields AP reads (`readDirectives`, `chat-contract.ts`); AP writes `receipt` docs that report-service relays; and AP writes interactive logs as `log` docs that report-service turns into `between_turn_activity` events (`activity-buffer.ts` `eventOfLog`, with its 12-event list and its fold order). So "the Activity Player writes the event" means AP writes a doc carrying the event's fields, and report-service puts it in the next context.

**What exists in AP today.** `DirectivePresenter` (`directive-presenter.ts`) shows a reply's highlights and tours one at a time, in ForeverLearning's order, after the reply was shown, reserving each and rechecking the page visit, the interactive's epoch, its support and its targets. The page's one `AiManager` (`interactive-host.ts`) already tracks each interactive's declared actions and forwards `requestAction`; only the fake's `/action` command uses it (`transport-fake.ts`). Late results after a timeout arrive through `addLateActionResultListener`. The `interactive` map AP writes on turns and completed-run logs (`turn-interactive.ts`) carries the interactive's id, basis, guidance targets and context JSON, and no action declarations.

**What Wildfire does** (WM-74, read from its branch). Each setting is its own action, named by the setting's id (`wind-speed`, `zone1-vegetation`) and taking one parameter, `value`; `placeSpark` takes `zone`; `start`, `restart` and `useSetupFromRun` take none. Each declaration carries `kind`: `setting` for an action whose current value is in the context under its name, `command` for the rest. The result is `applied` with `changes: [{field, from, to}]`, `declined`, `refused` with a `reason`, or `failed`; it always carries `changeId`, and carries `confirmationId` exactly when the confirmation opened. A request whose effect would change nothing answers `applied` with no changes and no confirmation. The change fields are Wildfire's own names (`windSpeed`, `zone1.vegetation`), not the action names, and an applied change can list more fields than the one asked for (a terrain change that coerces vegetation). Wildfire shows the label as plain text, never as markup.

**What LARA-237 adds** (implemented locally, not pushed). The action declaration's optional `kind`, the request's optional `label`, and the result's optional `changeId` and `confirmationId`, passed through by the host. After a cancel (the host's 120 s action timeout, or `cancelAction`), an interactive built on lara-interactive-api 1.17.0 still sends its result, `declined` with the `confirmationId` when its confirmation had opened, and `AiManager` passes every late result to `onLateActionResult`; an interactive on 1.16.0 or earlier sends only `applied` after a cancel. A reload or removal settles a pending action as `gone` and forgets any withdrawn one.

## Requirements

### Passing the suggestion to the interactive

- **R1.** AP reads a reply's change request from the `assistant` doc's `changeRequests` list (written by REPORT-232) and acts on it in ForeverLearning's directive order with the reply's highlights and tours, one directive at a time, under the same rule as a highlight: only when the reply is shown here as a new arrival, never for a quiet reply or one in the history on load, and never replayed from the history after a reload. The directive is over once its outcome is known (R6), so a highlight or tour after it in the same reply waits for the student's answer, up to the action timeout and the short wait for a late result after it.
- **R2.** For a reply that needs reservations, AP reserves the change request (`component` its directive id, `stepId: ""`) after the message's `rendered`, and on the grant rechecks it: the reply's page visit is current, the interactive has not reloaded since the directive's basis (its epoch; a later cursor passes), and the interactive currently declares an action whose `name` is the directive's `target_id` and whose `kind` is `setting` for `op: "set"` and `command` for `op: "do"`. A failed recheck writes `stale` (page visit or epoch) or `unavailable` (no such declaration), sends no request, and writes no event.
- **R3.** A passing request is sent to the interactive with `requestAction`, its `parameters` built from the directive's `value` and the declaration: `{}` for an action whose `value` is `null`; otherwise `{ <name>: value }`, where `<name>` is the one property the declaration's parameter schema lists (`value` for Wildfire's settings, `zone` for `placeSpark`). A declaration whose schema does not list exactly one property, or a `null` value for one that does, fails the recheck as `unavailable`.
- **R4.** The request carries the tutor's `label` as plain text: paired `**` bold markers are removed, as the chat's own bold rendering reads them (`textBoldSegments`, `chat.tsx`), so the student never sees asterisks in the interactive's dialog. The request also carries the reply's source turn id when the reply answers an interactive's own turn.
- **R5.** AP passes on whatever the interactive declares, with no interactive-specific list of allowed actions or settings: which actions the tutor can suggest is decided by the interactive's declarations and report-service's gating.

### The receipt and the event

- **R6.** AP derives the receipt and the event from the interactive's result, following the contract's table:

| What came back | Receipt | Event |
| --- | --- | --- |
| A result with a `confirmationId`, `applied` | `rendered` | `outcome: "applied"` |
| A result with a `confirmationId`, `declined` (Not now, Close, Escape, a click outside), before AP withdrew the request | `rendered` | `outcome: "rejected"` |
| A result with a `confirmationId`, `refused` (the confirmation opened, then closed because the model changed) | `rendered` | `outcome: "failed"` |
| A result with a `confirmationId`, `failed` (the change broke after Apply) | `rendered` | `outcome: "failed"` |
| A late result with a `confirmationId` after AP's request timed out: `applied` | `rendered` | `outcome: "applied"` |
| A late result with a `confirmationId` after AP's request timed out: anything else (the confirmation closed without an answer) | `rendered` | `outcome: "failed"` |
| A result, on time or late, with no `confirmationId` (refused before opening, or nothing would change) | `unavailable` | none |
| The AI manager refused or could not send the request (`undeclared`, `unsupported`, `sendFailed`) | `unavailable` | none |
| No result at all for a request AP sent (it timed out and no late result came within the wait, or the interactive reloaded or left while it was pending) | `rendered` | `outcome: "failed"`, `to` equal to `from`, both ids made up (R7) |

- **R6a.** A confirmation that opened and closed without the student's answer changed nothing and is `failed`, with `to` equal to `from`; only Not now, Close, Escape or a click outside is `rejected`. So once AP has withdrawn a request itself (its timeout, or any cancel it sends), a result with a `confirmationId` other than `applied` is `failed` even when the interactive reports `declined`, as Wildfire does for a canceled request.
- **R6b.** The no-result row differs from a highlight's, where a timeout is `unavailable` and `gone` is `stale` (`directive-presenter.ts`): a highlight's result comes when it is shown, a change request's only when its confirmation closes. It is inferred from how Wildfire behaves (it answers at once whenever it cannot open its confirmation, so a request still pending after it was sent was on screen), not guaranteed for every interactive; an interactive that declares actions but never answers them is reported the same way after 120 s, a claim that nothing changed. The row applies only once `requestAction` has posted the request: R2's recheck reads the declarations in the same synchronous block, so an interactive already gone ends there as `unavailable`. A tab closed while the request is pending writes nothing; on the next load AP-157's recovery writes `unknown` for the reservation, and the reservation stays held here for the whole wait, so a snapshot mid-request never writes `unknown` early.
- **R7.** An event, when there is one, is written once, from the tab that sent the request, and carries:
  - `name`: `"setting_change"` for `op: "set"`, `"action_result"` for `op: "do"`;
  - `actor: "system"` and `initiated_by: "tutor"`, which report-service sets when it builds the event from AP's log doc (REPORT-232), so AP's log doc carries neither;
  - `directive_id`: the directive's id;
  - `authorization_ref`: the result's `confirmationId`, or a made-up id when no result came back (R6b);
  - `command_id`: the result's `changeId`, or a made-up id when the result has none or none came back, so no two attempts share one;
  - a made-up id is `ap-` and a uuid (39 characters), so research can tell an id AP inferred from one the interactive reported;
  - `outcome`, from R6, never `proposed`;
  - `details`: for a setting exactly `{target_id, requested, from, to}`, for an action exactly `{target_id, requested}`, where `requested` is the directive's `value`, `from` is the setting's value in a fresh context AP asks the interactive for just before sending the request (under `kTurnPrepareMs`, falling back to the latest it holds, since an interactive need not push a context for the student's own edits), and `to` is the setting's value in the interactive's context after an `applied` result, and equals `from` for every other outcome. The after-context is a fresh one AP asks the interactive for once the result arrives, under the same bound as a turn's (`kTurnPrepareMs`), falling back to the latest it holds, since the result can arrive before the interactive's own push. `from` and `to` are sent only as a number, a boolean, or a string of 1 to 64 characters, the contract's limits on a detail value; anything else, or a value the context does not hold, is `null`, so one odd context value can never make report-service refuse the whole context.
- **R8.** An id over 128 characters is never sent: a directive whose id is over 128 characters is skipped when the reply is read, as a highlight's is (`readTargetedHighlight`), so it is never reserved, and a `confirmationId` or `changeId` over 128 characters is replaced by one AP makes up, since the contract caps all three.
- **R9.** The event is written at once, bypassing the log forwarder's spam filters and its 3-second same-name merge (`kLogCoalesceMs`, `chat-log-forwarder.ts`), so two suggestions' events never merge and neither waits. It is written whether or not the panel is open and whether or not the assistant forwards logs while closed, since it is the tutor's record, not a student log. It carries the page and page visit of the reply it answers.
- **R10.** AP never drops the event. The 12-event list and its fold order are report-service's (`activity-buffer.ts`); keeping the event out of the fold is REPORT-232's requirement, and this story's docs say so. A write that Firestore refuses is counted as dropped in the reply's page visit's completeness, as a refused forwarded log is (`transport-firestore.ts`), and warned about.
- **R11.** The interactive's own logs for the change (Wildfire's `assisted: true` events and `AssistedChange`) are forwarded as today, unchanged. Marking them as the system's is REPORT-232's.

### Declarations reaching the tutor

- **R12.** The interactive's declared actions reach report-service, so it can tell the tutor which settings and actions it may suggest as the `interactive` map's `actionsJson` on turns and completed-run logs, which REPORT-232 converts into the tutor's settings and actions.

### Unchanged behavior

- **R13.** An interactive that declares no actions behaves exactly as today: AP writes nothing new for it, its turns, logs, highlights, tours and receipts are unchanged, and the docs AP writes for it are byte-for-byte the same shape as before.
- **R14.** A reply with no change request is presented exactly as today. A reply whose change request names an interactive not on the page is not reserved and writes no event, as a highlight for an interactive not on the page shows only as its label.
- **R15.** The fake assistant (`?chatDebug=fake`) can send a change request through the same presenter, reservation, recheck, request and event path, and shows the receipt and the event it would write as debug rows, so the whole path is testable without a backend.

### Tests

- **R16.** Each requirement above has a jest test that fails when the line it guards is removed. At minimum, each named for the mutation it catches:
  - the outcome table: one case per row of R6, each asserting both the receipt and the event (or its absence), with distinct `changeId` and `confirmationId` values per case, so a mapping that collapses two rows fails;
  - a late `declined` with a `confirmationId` after a timeout is `failed`, not `rejected` (catches treating a withdrawal as the student's answer);
  - a result with no `confirmationId` writes no event, whatever its status, `applied` included (catches keying on status alone);
  - `details` is exactly the four (or two) keys, `to` equals `from` on every non-applied outcome, and `requested` is the directive's value, not the context's;
  - `from` comes from the fresh context asked before sending, not the last pushed one (catches reading `contextOf` alone);
  - parameters: `{}` for `start`, `{ zone: 2 }` for `placeSpark` with value 2, `{ value: 10 }` for `wind-speed`; a schema with two properties fails as `unavailable`;
  - `kind` mismatch (`set` naming a `command`, `do` naming a `setting`) is `unavailable` with no request posted;
  - the label reaches the interactive without `**` markers and unchanged otherwise;
  - the event bypasses the 3-second merge: two events from one interactive within 3 s are both written;
  - the event is written with the panel closed and `forwardLogsWhileClosed` false;
  - the event carries the reply's page visit, not the current one, after the student changes page while the request is pending;
  - a context value that is an object, an empty string or a 65-character string goes as `null` in `from` or `to`;
  - a highlight after a change request in the same reply is not shown until the change request's outcome is known;
  - an interactive declaring no actions: its turn and log docs equal today's, and a reply with no change request presents and reports exactly as before (the existing presenter and transport suites stay green unchanged).

### Release and staging test

- **R17.** The release follows its dependencies: LARA-237's packages pinned exactly at their published prereleases (never yalc in a commit), and report-service's REPORT-232 deployed to the same Firebase project before an AP release that writes a new field the rules would refuse. ForeverLearning keeps production sessions on the current release until Doug says the release is out.
- **R18.** The staging test runs on staging's second ForeverLearning assignment (Terry Boyle, December 27): `ap-learn-setting-changes-v1` is in report-service's `FL_ATTENTION_RELEASES` on staging first (REPORT-231), report-service-dev's assignment id and key are switched together, and the test uses a new class or new test students, since a session saved for another assignment is refused. Keys and environment values are Doug's and are never read or copied. The test covers, on Wildfire's plains two-zone page: an applied wind change, a declined change, a confirmation that closes because the model changed, a request refused before opening (the setup panel open), a spark in a named zone, and a confirmation left open past the 120 s action timeout, each checked in the next context's events.

## Technical Notes

- **Files likely touched:** `src/components/chat/chat-contract.ts` (reading the change request), `directive-presenter.ts` (the directive kind, its recheck and request), `transport-firestore.ts` and `transport-fake.ts` (writing the event), `src/components/interactive-host/interactive-host.ts` and `turn-interactive.ts` (declarations, if question 3 puts them here), `docs/interactives-and-the-tutor.md` and `docs/chat-firestore-contract.md` (the contract and its "No backend sends action requests today" line, which this story makes untrue).
- **Packages:** `@concord-consortium/interactive-api-host` 0.15.0 and `@concord-consortium/lara-interactive-api` 1.16.0 are pinned today (`package.json`). LARA-237's 0.16.0-pre.0 and 1.17.0-pre.0 carry the fields this story needs. During implementation they come from yalc, built from LARA-237's branch head (the open todo on AP-163 has the commands); yalc's `package.json` rewrite and `.yalc/` are never committed, and the PR pins the npm prereleases exactly once Doug publishes them after LARA-237's approval.
- **The timeout.** `AiManager`'s default action timeout is 120 s (`defaultAiActionTimeout`), and the host's timer starts when the request is sent, so a request queued behind another in Wildfire has less time once its dialog opens. On timeout the manager sends `cancelAiAction`; a 1.17.0 interactive's late result then comes through `onLateActionResult`. Wildfire's bundled client decides what follows a cancel, so the timed-out case end to end needs Wildfire built against LARA-237's client too (the todo covers it).
- **Firestore rules.** A `log` doc's `data` may be any map of up to 100 top-level entries and `interactive_url` is optional (`chatLearnerKindOk`, report-service `firestore.rules`), so an event written as a `log` doc needs no rules change. The `interactive` map is checked with `hasOnly(['interactiveId', 'targets', 'basis', 'contextJson'])`, so adding declarations to it does need one.
- **Verified by throwaway code** (December 28, deleted after): events built as R7 describes validate against the contract's `ap.context.v1` event item for an applied setting, a setting with `null` `from` and `to`, a rejected action and an action whose `requested` is `null`; a 65-character string, an empty string or an object in `from` or `to`, and a 129-character `command_id`, are refused, so the R7 and R8 guards are needed. `textBoldSegments` turns "Set the **wind speed** to 10 mph?" into "Set the wind speed to 10 mph?" and leaves an unpaired marker as typed. Wildfire's parameter schemas list one property (`value` or `zone`) or none (`definitions.ts`), so R3's rule maps every action it declares.
- **The contract's other differences from the AI instructions,** followed here per the contract: an action's result is its own event, `action_result`, with two detail keys; a `failed` outcome has `to` equal to `from` (the AI instructions said part of the change may have applied, with the next context holding the values); the outcome `unknown` and the receipt `stale` exist; the operations are `set` and `do`; the label is in the chat's bold format.

## Out of Scope

- report-service's side: the new schemas, gating settings and actions on `accepts`, the context's capabilities and snapshot, assisted events as the system's, the 12-event fold, and relaying receipts (REPORT-232, REPORT-231).
- Wildfire's dialog, its declarations and which actions it offers (WM-74); the interactive API's fields (LARA-237).
- A setting change from the tutor that starts a new tutor turn on Apply (ForeverLearning may add it later).
- Filtering actions in AP (fire line and helitack are left out by Wildfire's declarations).
- Showing the suggestion or its outcome in the chat panel beyond the reply's own text.
- Anonymous runs, which have no ForeverLearning tutor.

## Open Questions

### RESOLVED: Which story writes the change request onto the `assistant` doc, and in what shape?
**Context**: AP reads directives only from `assistant` docs, which report-service writes. AP-163's Jira says AP turns the directive into an `aiAction`; REPORT-232's covers validating replies but never says it writes `set` or `do` directives onto the reply doc, and Terry's December 27 message lists "handling set and do in report-service" as still to come. Without that field, AP has nothing to act on.
**Options considered**:
- A) REPORT-232 writes it, as a `changeRequests` array beside `highlights` and `tours`, each entry `{directiveId, op, interactiveId, targetId, value, label, basis {stateEpoch, stateCursor}, order}`, the shape AP-163 reads and documents in `chat-firestore-contract.md` C7 (recommended: it is report-service code, and the shape follows the existing highlight entries).
- B) A new report-service story.
- C) AP-163 specifies only AP's reader and leaves the field's name to REPORT-232's spec.

**Decision**: A (Doug, 2026-12-29). REPORT-232's spec writes the same `changeRequests` list with the same entry shape. A list merges with highlights and tours by `order` with no new path, and the one-per-reply limit is in ForeverLearning's checker, not its schema, so it stays ForeverLearning's to enforce. The name stays clear of the interactive result's `changes`.

### RESOLVED: Which doc carries the event to report-service, and which story maps it?
**Context**: The event's fields must reach `between_turn_activity.events` exactly as the contract shapes them. report-service turns every `log` doc into an event with `actor: "student"` and `details` flattened from `value` and `data` (`eventOfLog`), which gives neither the top-level ids nor the exact `details`. REPORT-232 says writing the event is AP-163's; AP-163 says AP writes it. Something in report-service has to pass it through.
**Options considered**:
- A) AP writes a `log` doc with `action` `"setting_change"` or `"action_result"` and `data: {directive_id, authorization_ref, command_id, outcome, details}`, and REPORT-232 builds the event from it unflattened (recommended: no rules change, and the log path already carries page, visit and ordering).
- B) A new `kind: "change"` doc, which needs a rules change and a new trigger path in report-service.
- C) The event's fields as top-level `log` doc fields, which needs a rules change.

**Decision**: A, without `initiated_by` in `data`; it does not need Doug's call, since REPORT-232's spec settles the same question the same way. REPORT-232's spec builds the event from this log doc and sets `actor: "system"` and `initiated_by: "tutor"` itself, so a log can never claim another actor and the two values live in one place. The rules already allow it (a log's `data` is any map of up to 100 entries), and a log with no `observation` never starts an event turn (`drain.ts`).

### RESOLVED: Who sends the interactive's declared actions to report-service?
**Context**: REPORT-232 sends settings and actions in the tutor's context, but report-service sees only what AP writes, and AP writes no action declarations today: the `interactive` map has the id, basis, targets and context only, and the rules allow nothing else in it. Neither story's Jira text names this. Without it, the tutor is never told a setting exists, so it never suggests one.
**Options considered**:
- A) AP-163 adds `actions` to the `interactive` map on turns and completed-run logs (`{name, label, description, kind, parameters}` per declaration, capped and serialized like `contextJson`), and REPORT-232 adds it to the rules and maps it to `capabilities.settings` and `actions`; the Jira texts are updated to say so (recommended: AP owns the map, and the mapping of a schema to `number`/`choice`/`none` belongs beside the gating).
- B) AP-163 maps declarations to ForeverLearning's `settings` and `actions` shapes itself and writes those.
- C) A separate story.

**Decision**: A, as `actionsJson`: the declarations as sent (`name`, `label`, `description`, `parameters`, `kind`) serialized like `contextJson`, at most 16,384 characters, only when the interactive declares any. It does not need Doug's call: REPORT-232's spec settles the same question the same way and plans the rules key and the conversion into ForeverLearning's shapes. Neither Jira text names the field yet.

### RESOLVED: What does AP report when no result comes back after the confirmation may have opened?
**Context**: Wildfire's result is the only way AP knows whether its dialog opened. After a timeout, a 1.17.0 interactive sends a late result, but none comes from a 1.16.0 client (Wildfire's production bundle until it moves to LARA-237's client), from an interactive that reloaded or left (the AI manager settles the request `gone` and forgets it), or when the student leaves the page. The contract says to make up `command_id` "if no result comes back", but `authorization_ref` has to name the confirmation the student saw, which AP cannot know without a result.
**Options considered**:
- A) Receipt `unknown`, no event (AP cannot say the dialog was on screen, `unknown` is the receipt AP-157 already writes when an interactive never reports, and inventing an `authorization_ref` would claim a confirmation nobody can confirm).
- B) Receipt `rendered` and a `failed` event with a made-up `authorization_ref` and `command_id`, following the contract's "If no result comes back, make one up" literally.
- C) Receipt `stale` (the interactive reloaded) or `unavailable` (timeout), no event.

**Decision**: B, narrowed (Doug, 2026-12-29): `rendered` and a `failed` event only for a request AP actually sent that then timed out with no late result or was settled `gone` while pending (R6b), with `ap-` ids (R7). Wildfire pins `lara-interactive-api` 1.16.0, whose client drops every result after a cancel except `applied`, so until LARA-237 moves Wildfire onto 1.17.0 a timeout brings no result, and no result means no Apply (afterwards a timeout brings the late result R6a maps, and this row is left to a result that never arrives within the wait or a `gone`); Wildfire answers at once whenever it cannot open its dialog, so a request still pending was on screen. That is the contract's "closed without an answer (... or it timed out)" row, and WM-74's docs say "A timeout is failed too". A (`unknown`, no event) would leave that row unused; C misuses `stale` and `unavailable`, which mean the dialog never opened. A tab closed mid-request stays with AP-157's recovery, which writes `unknown`.

### RESOLVED: Judgment call: where do the setting's `from` and `to` come from?
**Context**: The AI instructions say an applied event carries the result's `changes`. The contract wants `details` exactly `{target_id, requested, from, to}`, and Wildfire's `changes` use field names that are not the setting's id (`windSpeed` for `wind-speed`) and can list coerced fields beside the one asked for.
**Options considered**:
- A) Read them from the interactive's context, where Wildfire keeps each setting's value under its action name (the meaning of `kind: "setting"`): `from` from a fresh context just before the request is sent, `to` from the context after an applied result.
- B) Map Wildfire's change fields to setting ids, which is interactive-specific code (against the story's "no Wildfire-specific filtering").
- C) Ask Wildfire to name change fields by setting id, which changes WM-74 after its approval.

**Decision**: A. It needs no knowledge of any interactive, the contract's `to` is "the value after the attempt", which the context states directly, and every non-applied outcome has `to` equal to `from` by contract, so only the applied case reads the after-context.

### RESOLVED: Judgment call: remove the label's bold markers?
**Context**: The contract's `label` is "in the same text and bold format as the chat"; the interactive API and Wildfire show it as text, so `**` would show literally.
**Options considered**:
- A) Remove paired markers, keeping the words (AP's own chat rendering decides what is paired).
- B) Pass the label unchanged, as the Jira text says ("passing the directive's label").

**Decision**: A. The student reads the tutor's question, not its markup; the words are unchanged.

### RESOLVED: Judgment call: does a later cursor make the change request stale?
**Context**: A highlight passes once its target is rechecked when only the cursor advanced; a setting's value may have changed since the tutor read it.
**Options considered**:
- A) Same rule as a highlight: only a new epoch (a reload) is stale.
- B) Any cursor change is stale.

**Decision**: A. The interactive rechecks its own state, the dialog shows the changes as they would apply now, and the student confirms those; B would make every setting request stale, since each context advances the cursor, the fresh one R7 asks for before sending included.

## Self-Review

Roles: Senior Engineer, Security Engineer, QA Engineer, Education Researcher, Operator. Each finding below was checked against the code or the contract before it was written; each had one defensible correction and is fixed in place.

### Security Engineer

#### RESOLVED: `from` and `to` could break the whole context
The contract's detail values are a string of 1 to 64 characters, a number, a boolean or `null` (`ap.context.v1`, `between_turn_activity.events[].details`), and report-service validates every outgoing context, so a context value outside those (an object, a long label) would have failed the tutor's turn. R7 now sends only conforming values and `null` otherwise, with a test in R16.

### Senior Engineer

#### RESOLVED: `to` read too early
Wildfire pushes its fresh context after each outcome, but nothing orders that push before the result message, so "the context after an applied result" could have been the one before it. R7 now asks for a fresh context once the result arrives, as a turn does, falling back to the latest.

#### RESOLVED: what follows a change request in the same reply was unstated
The presenter shows a reply's directives one at a time, each after the previous one is over (`DirectivePresenter.drain`); a change request is over only at its outcome, which can take up to the 120 s action timeout. R1 now says so, with a test.

### Education Researcher

#### RESOLVED: a made-up `command_id` must be unique
`command_id` is "which attempt to make the change", the trail ForeverLearning credits the change by. R7 now makes it a new uuid per attempt.

### QA Engineer

#### RESOLVED: no test pinned the event's page visit
R9 says the event carries the reply's page and visit, the rule a forwarded log already follows, but R16 had no test that fails if the current visit is used. Added.


### Second pass (Education Researcher, Senior Engineer, scope guardian)

#### RESOLVED: `from` could be stale
Wildfire pushes a context on run changes and after each assisted outcome, not on the student's own setup edits (WM-74 `connect-ai.ts`, `ai-context.ts`), so an edit made while the reply was generated gave a wrong `from`. R7 now asks for a fresh context just before sending, with a test in R16; the cursor judgment call's rationale is corrected to match.

#### RESOLVED: R8 misdescribed a highlight's over-long id
`readTargetedHighlight` drops it when the reply is read, with no warning; R8 now says the change request is skipped the same way.

Scope: each requirement was checked against AP-163's description and AI instructions; R12 (`actionsJson`) and the made-up ids follow the settled questions above, and R15 and R4's `turnId` are the existing fake and the interactive API's own field. No drift found.
