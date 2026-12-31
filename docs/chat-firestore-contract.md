# Chat Firestore contract

The documents the Activity Player chat panel and report-service's chat functions exchange in Firestore, and who writes each field. report-service implements the backend side (REPORT-213, REPORT-214), and later work extends it by addition. "AP" means the Activity Player client; "backend" means report-service's chat functions (Admin SDK). The rules referred to are report-service's `firestore.rules`.

### C1. Paths

All paths are under `sources/{source}`, where `{source}` is AP's `database.sourceKey`, the same value answers docs use (for learners the host of the offering's launch URL, `portal-api.ts:413`; for anonymous runs AP's canonical hostname, `portal-api.ts:480`).

| Conversation | Parent doc | Messages |
|---|---|---|
| Learner (new, both providers) | `sources/{source}/chats/{uid}/offerings/{offeringId}` | `.../offerings/{offeringId}/messages/{messageId}` |
| Anonymous (unchanged) | `sources/{source}/chats/{runKey}/activities/{activityId}/pages/{pageId}` | `.../pages/{pageId}/messages/{messageId}` |
| Learner (old, read by no new code) | `sources/{source}/chats/{learnerKey}/activities/{activityId}/pages/{pageId}` | kept for older AP builds until a later cleanup |

- `{uid}`: the signed-in Firebase user's uid (`request.auth.uid`), which rigse issues as `MD5(portal-qualified user URL)`.
- `{offeringId}`: the portal offering id as a decimal string, the same value AP writes as `resource_link_id` (`portalData.resourceLinkId`, `portal-api.ts:428`); the rules compare it with `string(request.auth.token.offering_id)`.
- `{activityId}`, `{pageId}` (anonymous path only): the activity's and page's `id`s from the activity JSON, as decimal strings. An activity without an `id` never uses a live path; AP gives it the dry run.
- `{runKey}`: the anonymous run key.

A learner has one conversation per offering. It spans every activity in the offering (a sequence offering covers all of its activities) and has one parent, `status`, `delivery` and cursor. Provider state follows REPORT-213: OpenAI's is per conversation, and the ForeverLearning session is per student per class, shared by the class's offerings (C3). Every `user`, `interactive`, `log`, `answer`, `recovery` and `receipt` doc carries integer `activityId` and `pageId` fields saying where the student was and the `pageVisitId` of that visit, and the backend copies `activityId` and `pageId` onto the `assistant` and `delivery` docs it writes; the path says nothing about activity or page. What the provider remembers of the conversation is the backend's and the provider's business; how much of it AP shows is a display setting (C9 `view`).

### C2. Owner fields

| Field | Type | On | Written by |
|---|---|---|---|
| `platform_id` | string | learner docs | AP on its docs; backend copies onto parent, assistant and delivery docs |
| `platform_user_id` | string | learner docs | same |
| `context_id` | string (class hash) | learner docs | same |
| `resource_link_id` | string (offering id) | learner docs | same |
| `run_key` | string (more than 10 characters) | anonymous docs | AP on its docs; backend copies onto parent and assistant docs |

A doc never carries both `run_key` and `platform_id`. Every doc in a learner messages collection carries `platform_id` and `platform_user_id`, so AP's query (C8) sees every kind.

### C3. Parent document

Created and written only by the backend; AP only reads it.

| Field | Type | Meaning |
|---|---|---|
| owner fields (C2) | | copied from the first message |
| `status` | `"idle"` \| `"generating"` \| `"error"` | the conversation's state; `generating` while a turn is being answered |
| `errorCode` | string (C6) | why the last turn failed; meaningful only with `status:"error"`; deleted when the status settles to `idle` |
| `error` | string | diagnostic message for logs and support; not shown to students |
| `delivery` | map, absent when there is nothing to recover | the current ForeverLearning delivery record, below |
| other fields | any | the backend's lock and cursor; AP ignores them. Provider state (model conversation ids, provider session and trace ids, turn numbers) never goes on the parent or a message, since the student can read them. It lives in REPORT-213's server-only docs: OpenAI's in the conversation's session doc (`{parentPath}/server/session`), and the ForeverLearning session, one per student per class and shared by the class's offerings, in the learner class doc (`sources/{source}/chats/{uid}/classes/{context_id}`) |

`delivery` map (ForeverLearning only; OpenAI turns never write it):

| Field | Type | Meaning |
|---|---|---|
| `id` | string, at most 80 characters | server-issued recovery id; changes with every new outcome, so a delayed or repeated click is stale |
| `messageId` | string | id of the source `user` doc whose delivery this describes, or of the source `interactive` doc (REPORT-216) for an interactive's turn answered in the chat |
| `state` | `"retryable"` \| `"unknown"` \| `"blocked"` \| `"failed"` \| `"closed"` | C5 |
| `code` | string (C6) | the delivery code shown in the recovery row |
| `requestId` | string, optional | the provider request id, for support |

AP treats a `delivery` value missing any of `id`, `messageId`, `state` (from the list) or `code` as absent.

The parent's `delivery` map is request recovery: whether the backend's request to the provider reached it and what to do if it didn't. It is unrelated to ForeverLearning's delivery receipts, which report whether a reply was shown (`kind:"receipt"`, C4 and C11).

### C4. Message documents

Messages are immutable to AP: it creates docs and never updates or deletes them. The backend updates three kinds after creating or receiving them: `recovery` (`processedAt`, `disposition`), `receipt` (`mayPresent`, `relayingAt`, `relayedAt`) and `delivery` (`resolved`, `resolution`). Those updates fire the messages trigger again, so the trigger acts only on a create of a `recovery` or `receipt` doc, never on its update (it skips `kind:"recovery"` when `change.before.exists`). AP shows `user`, `interactive`, `assistant` (non-null `userText`, subject to the reservation rules in C11) and `delivery` docs, ignores `log`, `answer`, `recovery` and `receipt` docs in the display, and ignores any other `kind`.

**`kind: "user"`**: a typed message. Written by AP.

| Field | Type | Notes |
|---|---|---|
| `kind` | `"user"` | |
| `text` | string | trimmed, non-empty, at most 4,000 characters (AP's composer stops there) |
| `createdAt` | server timestamp | |
| `activityId` | number | the current activity's `id` (on the anonymous path it also equals the path's `{activityId}`) |
| `pageId` | number | the current page's `id` |
| `pageVisitId` | string, 1 to 64 characters | the current page visit: a uuid AP mints each time the student enters a page |
| `activityUrl` | string | `getResourceUrl()`, at most 2,048 characters; host-only use on the server; required on learner docs |
| `sequenceTitle`, `activityTitle` | string, optional | display-only orientation hints; the other `OrientationHints` fields (`pageNumber`, `pageCount`) are never written |
| `activityIndex`, `activityCount` | number, optional | the activity's place in a sequence |
| owner fields | | C2; learners also `resource_link_id` |
| `interactive` | map, optional | learner paths only: the interactive the turn is about, when one on the page has declared guidance targets or AI context (the most recently active when several have); the map is described under `interactive` docs. The turn carries the page fields current when it is written, and leaves the map out if the page visit changed or the interactive reloaded while the turn waited for its context and the page's saves |

**`kind: "interactive"`**: a turn an interactive started (REPORT-216), learner paths only. Written by AP at an id it makes first, which it gives the interactive as the turn's id. AP shows it as the student's message, "Asked for help" when it has no text.

| Field | Type | Notes |
|---|---|---|
| `kind` | `"interactive"` | |
| `text` | string | trimmed; may be `""` |
| `replyTo` | `"interactive"` \| `"chat"` | where the interactive asked for the reply to be shown |
| `targetId` | string, 1 to 128 characters | the control the turn came from; need not be a declared guidance target |
| `interactive` | map | `interactiveId` (the embeddable's `ref_id`, 1 to 128), `basis {stateEpoch (1 to 128), stateCursor (1 to 20)}`, `targets` (at most 64 `{id, label, visible}`; AP drops the rest), `contextJson` (optional: the interactive's context as a JSON string of at most 16,384 characters, absent when larger) and `actionsJson` (optional: the actions the interactive declares, `{name, label, description, parameters, kind}` each as it sent them, as a JSON string of at most 16,384 characters; absent when it declares none or the string is larger). No URL |
| page, orientation and owner fields | | as on a `user` doc |

**`kind: "log"`**: a forwarded interactive log, or a change request's event (below). Written by AP.

| Field | Type | Notes |
|---|---|---|
| `kind` | `"log"` | |
| `createdAt` | server timestamp | |
| `activityId` | number | activity of the interactive that emitted the log |
| `pageId` | number | page of the interactive that emitted the log |
| `pageVisitId` | string, 1 to 64 characters | the page visit of the interactive that emitted the log |
| `activityUrl` | string | `getResourceUrl()`, the same value as on `user` docs, at most 2,048 characters; required on learner docs. The backend routes a conversation whose first units are logs by this host plus the doc's `activityId` |
| `interactive_id`, `interactive_url`, `action` | string | from the interactive's log (`interactive_url` absent on a change event) |
| `value`, `data` | any, optional | from the interactive's log |
| owner fields | | C2; learners also `resource_link_id` |
| `observation` | map, optional | learner paths only, and only for an interactive that has reported a `run` since its last `hello`: REPORT-216's event observation `{current, runActive, completedRun, learnerRequestActive, typing, guidanceActive}`, all booleans, read when the doc is written. `current` is always true; `runActive` is true when the latest run is `running`; `completedRun` when it is `ended` with `endReason: "completed"`; `learnerRequestActive` while a student turn this tab wrote (typed or interactive) has no reply, offered delivery or timeout yet, and no parent `error` with a delivery since it was written (an error with no delivery is retried, so the turn stays outstanding); `typing` while the open composer has focus and unsent text; `guidanceActive` while a tour is running. Absent when the run id is over 128 characters |
| `runId` | string, 1 to 128 characters, optional | with `observation`: the latest run's id, absent when the run is `idle` |
| `completeness` | map, optional | with `observation`: the page visit's capture completeness `{collectionActive, unknownPeriods, dropped}`. `collectionActive` is always true; `unknownPeriods` is true once, during the visit, logs went unforwarded (the panel closed for an assistant without `forwardLogsWhileClosed`) or an interactive on the page reloaded (a second `hello`, or its Reset button); `dropped` counts the visit's log docs whose write failed. Logs the forwarder filters on purpose count as neither |
| `interactive` | map, optional | with `observation` when `completedRun` is true: the completed interactive's map, as on `interactive` docs, from its latest context. `completedRun` stays true on every log until the next run change, so the backend takes the first log per `runId` with it as the trigger |

A change request's event (C7) is a `log` doc AP writes itself, at once, with no `interactive_url`, `observation`, `runId`, `completeness` or `interactive`, so it never starts an event turn. `activityId`, `pageId` and `pageVisitId` are the reply's; `interactive_id` is the interactive asked; `action` is `"setting_change"` or `"action_result"`; and `data` is `{directive_id, authorization_ref, command_id, outcome, details}`, where `authorization_ref` is the result's `confirmationId` and `command_id` its `changeId` (each 1 to 128 code points, made up as `ap-` and a uuid when the interactive gave none or one over 128 code points), `outcome` is `"applied"`, `"rejected"` or `"failed"`, and `details` is `{target_id, requested, from, to}` for a setting and `{target_id, requested}` for an action, each detail a number, a boolean, a string of 1 to 64 code points or `null`. These limits count code points, as ForeverLearning's schema and report-service do. The backend builds ForeverLearning's event from `action` and `data` and sets its `actor` and `initiated_by` (REPORT-232).

**`kind: "answer"`**: a saved question answer (REPORT-216), learner paths only, written only while the assistant's `uploadInteractiveState` is on. Written by AP for each save of an open response, multiple choice or image question, never for an `interactive_state` answer. It carries the answer as the student sees it and never whether it is right.

| Field | Type | Notes |
|---|---|---|
| `kind` | `"answer"` | |
| `createdAt` | server timestamp | |
| `activityId`, `pageId` | number | the activity and page of the question when its state arrived |
| `pageVisitId` | string, 1 to 64 characters | the page visit of the question when its state arrived |
| `activityUrl` | string | as on `log` docs |
| owner fields | | C2 including `resource_link_id` |
| `refId` | string, 1 to 128 characters | the question's embeddable `ref_id` |
| `answerText` | string, at most 16,384 characters, optional | present exactly when `cleared` is false; cut to 16,384. An open response's text, or `"(audio, no text)"` for a recording with no text (also forwarded when the recording is saved before the question has saved any state); an image question's text, or `"(drawing, no text)"` for a drawing with no text; for multiple choice the chosen choices' authored `content` in `choice_ids` order, joined with ", " (never the saved `answer_text`, which marks the correct choices) |
| `cleared` | boolean | true only for an emptied answer: an empty open response, an image question with neither text nor drawing, or no choice selected, or for one of the three that Clear & start over resets |

**`kind: "recovery"`**: a recovery control, learner paths only. Written by AP; never reaches the model.

| Field | Type | Notes |
|---|---|---|
| `kind` | `"recovery"` | |
| `createdAt` | server timestamp | |
| `action` | `"retry"` \| `"continue"` \| `"new_session"` | must match C5 for the current state |
| `recoveryId` | string, at most 80 characters | the parent's current `delivery.id` |
| `activityId`, `pageId` | number | the activity and page the student was on |
| `pageVisitId` | string, 1 to 64 characters | the page visit the student was on |
| owner fields | | C2 including `resource_link_id` |
| `processedAt` | timestamp | backend-only, set once when consumed |
| `disposition` | `"accepted"` \| `"stale_or_invalid"` | backend-only |

**`kind: "assistant"`**: a tutor reply. Written by the backend.

| Field | Type | Notes |
|---|---|---|
| `kind` | `"assistant"` | |
| `createdAt` | server timestamp | |
| `userText` | string \| null | `null` is a silent reply: it ends the wait and is not shown, and AP never reserves it or writes a receipt for it, in the panel or in an interactive. A silent reply with no `errorCode` to a Help (an `interactive` turn whose `text` is empty or only whitespace) adds AP's own line to the panel, "Nothing new to add yet. Try the next step, or type a question.", quiet when the Help's `replyTo` is `"interactive"` or the reply is `historyOnly` |
| `activityId`, `pageId` | number | the activity and page of the source docs it answers (a turn never mixes pages) |
| `sourceMessageId` | string | id of the last source doc answered; always present, and the reply-to marker REPORT-216 routes by |
| `highlights` | array (C7), optional | ForeverLearning only; omitted when empty |
| `changeRequests` | array (C7), optional | ForeverLearning only (REPORT-232); omitted when empty |
| `needsReservation` | boolean, optional | true when the reply may be shown only after a granted reservation (C11); ForeverLearning replies |
| `historyOnly` | boolean, optional | true only when ForeverLearning's `delivery.surface` is `"none"` (the reply it sends when a session ends), never from `delivery.fallback`, which `ap.response.v1` fixes as `"history_only"` on every reply (decided 2026-12-04); AP never shows it as a new message, and a `historyOnly` reply to an interactive turn reaches the interactive as no reply, with no reservation, receipt or directives |
| owner fields | | C2, copied from the source docs |

**`kind: "receipt"`**: a delivery receipt for a reply, learner paths only. Written by AP; relayed to ForeverLearning by the backend (C11); never shown.

| Field | Type | Notes |
|---|---|---|
| `kind` | `"receipt"` | |
| `createdAt` | server timestamp | |
| `sourceMessageId` | string | id of the `assistant` doc the receipt is about |
| `component` | string | `"message"` for the reply itself; AP-157 adds directive receipts, whose `component` is the directive's id. AP skips a highlight or tour whose id is `"message"`, so the two never share a receipt |
| `stepId` | string | `""` for a message, a highlight or a whole tour; a tour step's `receiptStepId` otherwise |
| `status` | `"reserved"` \| `"rendered"` \| `"stale"` \| `"unavailable"` \| `"unknown"` \| `"dismissed"` | C11; `"dismissed"`, for a whole tour, is allowed by REPORT-216's rules (its R3a) |
| `pageVisitId` | string, 1 to 64 characters | the page visit the reply is bound to |
| `activityId`, `pageId` | number | the activity and page of that visit |
| owner fields | | C2 including `resource_link_id` |
| `mayPresent` | boolean | backend-only, on a `reserved` receipt: ForeverLearning's answer (`may_present`) |
| `relayingAt` | timestamp | backend-only, set when the backend claims the receipt to relay it, so a redelivered create relays it once |
| `relayedAt` | timestamp | backend-only, set once when relayed |

**`kind: "delivery"`**: a delivery notice kept in the transcript. Written by the backend (ForeverLearning only), one per `delivery.id`: a retry that fails again gets a new notice, and the latest notice for a source message is its current one.

| Field | Type | Notes |
|---|---|---|
| `kind` | `"delivery"` | |
| `createdAt` | server timestamp | |
| `notice` | `"retryable"` \| `"unknown"` \| `"blocked"` \| `"failed"` \| `"closed"` \| `"new_session"` | what happened; AP owns the wording |
| `sourceMessageId` | string, optional | the `user` doc it is about, or the `interactive` doc (REPORT-216) for an interactive's turn answered in the chat (absent for `new_session`) |
| `code` | string, optional | C6 |
| `resolved` | boolean | true once recovered, continued, or for `new_session` |
| `resolution` | `"recovered"` \| `"continued"`, optional | set by the backend when resolved |
| `activityId`, `pageId` | number | activity and page of the source message, or of the recovery control for `new_session` |
| owner fields | | C2 |

The backend writes no student-facing text on any doc except `assistant.userText`; every other string the student sees is AP's.

### C5. Delivery states and recovery

| `delivery.state` | Meaning | AP offers | `action` | Backend on a valid control |
|---|---|---|---|---|
| `retryable` | the provider refused the request before accepting it, so sending it again can work | "Try again" | `retry` | send the saved message again under a new idempotency key (`learn-guide-recovery.md`: a request refused at the door was never accepted) |
| `unknown` | outcome not confirmed (in flight, stream lost, unclassified failure) | "Check for a reply" | `retry` | resend the same reserved request (the provider replays or reports it); never a new identity |
| `failed` | the provider confirmed the turn failed | "Keep going" | `continue` | consume the failed turn, advance the cursor, mark the notice `continued`, drain queued work |
| `blocked` | conflicting identity, damaged reservation, or a refusal that resending can't fix | "tell your teacher" message and "Keep going" | `continue` | as for `failed`: consume the blocked turn without resending it, mark the notice `continued`, drain queued work |
| `closed` | the provider ended the session | "Start a new chat" | `new_session` | clear the provider session, write a `new_session` notice, resume queued work under a new session. The ForeverLearning session is per class, so when it closes every conversation in that class gets `closed` ("Start a new chat") when next used by a typed turn, not only the one that hit it; a quiet turn (REPORT-216) instead moves the conversation to the class's open session with no notice |

- The backend sets `delivery.state` from ForeverLearning's error `code`, not from the HTTP status, except a 402 and a refusal whose code is missing or outside the table (`learn-guide-errors.md`; REPORT-214's `refusalFailure` and `streamFailure` in `fl/errors.ts`):

| ForeverLearning `code` | `delivery.state` |
|---|---|
| `DEVELOPER_POLICY_BLOCKED` (403) | `failed`: a refused message the student continues past; it is never resent |
| `DEVELOPER_INVALID_REQUEST` (400) | `failed`: resending the same body can never succeed, so the student continues past it (decided 2026-12-04) |
| `DEVELOPER_OPERATION_REFUSED` (403) | never resent. ForeverLearning returns it alike for a closed session and for an unknown session or request id, so the backend checks the session (`GET /v1/session/status`, REPORT-214): `closed` when the session is closed; `blocked` when it is still active or the check fails |
| `DEVELOPER_WORKLOAD_REVIEW_REQUIRED` (403), `REQUEST_FAILED` (409) | `retryable` |
| `DEVELOPER_MISUSE_COOLDOWN` (429), `DEVELOPER_MISUSE_REVIEW_REQUIRED` (403) | `retryable`: ForeverLearning has paused the student; the conversation is not locked, and a retry works once the pause ends |
| `DEVELOPER_WORKSPACE_NOT_READY` (503), 402 (balance or key budget used up) | `retryable`: nothing was accepted, so a retry works once the workspace is fixed |
| `REQUEST_IN_PROGRESS` (409), `DEVELOPER_UNAVAILABLE` (503) | `unknown` |
| `IDEMPOTENCY_KEY_REUSED` (422) | `blocked` |
| any other code, on a refusal below HTTP 500 | `retryable`: nothing was accepted, so a retry works (ForeverLearning, 2026-12-11) |
| any other code, on a refusal from HTTP 500 | `unknown` |
| any other code, or none, in a stream `error` event | `unknown`, with the code `DELIVERY_UNCONFIRMED` |
| no code, on a refusal | `unknown`, with the code `HTTP_<status>` (402 excepted, above) |

- A control is valid only if its owner fields match the parent's, its `recoveryId` equals the current `delivery.id` and its `action` is the one offered for the current state; otherwise the backend marks it `stale_or_invalid` and changes no `delivery`, cursor or provider state, then drains as usual.
- While a turn is dispatched the backend may hold `delivery.state:"unknown"` (code `REQUEST_PENDING`) with `status:"generating"`; AP shows the recovery row only once the status leaves `generating` or AP's reply timeout elapses. The typing indicator shows only while the student's own message is unanswered, so a turn started by logs alone shows neither.
- On success the backend deletes `delivery` in the same write as the reply.
- While a failure `delivery` exists (any state except an in-flight `unknown` with `status:"generating"`), the backend leaves newer `user` and `log` docs queued and unprocessed until the delivery is resolved, then drains them in order; they are never sent ahead of the failed turn.

### C6. Error and delivery codes

Codes are strings matching `^[A-Z][A-Z0-9_]{0,63}$`. AP shows any code verbatim, small, beside the line for its state. Recovery follows `delivery.state`, never `code`, so the backend may add codes without an AP release. Only the wording follows a few codes:

| `delivery.code` | Line AP shows | Code shown |
|---|---|---|
| `DEVELOPER_POLICY_BLOCKED` | "I can't help with that message. Try asking another way." | no |
| `DEVELOPER_MISUSE_COOLDOWN`, `DEVELOPER_MISUSE_REVIEW_REQUIRED` | "The tutor is paused for now. Tell your teacher." | yes |

| Code | Where | Meaning |
|---|---|---|
| `REQUEST_PENDING` | `delivery.code` | request dispatched, outcome not yet known (`unknown`) |
| `DELIVERY_UNCONFIRMED` | `delivery.code` | outcome could not be confirmed (`unknown`, or `blocked` without a reservation) |
| ForeverLearning's error codes | `delivery.code` | passed through as sent (for example `DEVELOPER_POLICY_BLOCKED`), except an unlisted code in a stream `error` event, which C5 records as `DELIVERY_UNCONFIRMED`; C5 maps them to states |
| `HTTP_<status>` | `delivery.code` | an HTTP failure with no ForeverLearning code (`unknown`; `HTTP_402` is `retryable`, as C5 maps 402) |
| `ACTIVITY_FETCH_FAILED` | `errorCode` | the activity could not be fetched, parsed or allowed (`fetch-activity.ts` failures) |
| `PAGE_NOT_FOUND` | `errorCode` | the message's `pageId` matches no visible page (`findPage`) |
| `PROVIDER_UNAVAILABLE` | `errorCode` | the matched assistant entry names a provider this deploy lacks; AP shows the generic error with the code |
| `PAGE_NOT_ENABLED` | `errorCode` | a `user` doc's `pageId` is not in the assistant's `pageIds` (C9) |
| `PROVIDER_ERROR` | `errorCode` | the provider call failed outside the delivery states with no turn sent (both providers; for ForeverLearning, for example the activity fetch, catalog or session prepare). Once a ForeverLearning turn is pending, any other failure is `delivery.state: "unknown"` with `DELIVERY_UNCONFIRMED` and the request id, and no `errorCode`, so the same request is checked rather than a new one sent |
| `SESSION_BUSY` | `errorCode` | the class's ForeverLearning session was busy with another turn too long, so nothing was sent (REPORT-214) |
| `INTERNAL_ERROR` | `errorCode` | anything else, including the drain's turn limit |
| `CLIENT_TIMEOUT` | AP only, never stored | no reply within AP's 75-second reply timeout |
| `CLIENT_READ_FAILED` | AP only, never stored | AP could not read the conversation |
| `FAKE_ERROR`, other `FAKE_` codes | fake assistant only | the fake's `/error` command, and the fake's `failed`, `blocked` and `closed` delivery codes (its other states use `HTTP_429` and `DELIVERY_UNCONFIRMED`, and its `/policy` and `/paused` commands use `DEVELOPER_POLICY_BLOCKED` and `DEVELOPER_MISUSE_COOLDOWN`) |

### C7. Highlights

`highlights` on an `assistant` doc is an array of maps. Each entry is `{label: string, op: "highlight" | "focus"}`: a non-empty label of at most 256 characters, shown as a label, and ForeverLearning's directive `op`, kept as sent (ForeverLearning does not relabel `focus` as `highlight`). AP keeps a missing or unknown `op` as absent. REPORT-216 adds optional `interactiveId`, `targetId`, `directiveId`, `basis {stateEpoch, stateCursor}` and `order` fields to entries, and a `tours` array beside `highlights`; AP shows an entry that has them all inside its interactive (see "How AP uses the contract"). These name the guidance API in LARA-235's spec (its "Message Shapes" section): `interactiveId` is the interactive's `ref_id` and `targetId` is the `id` of one of that interactive's `guidanceTargets`, so the shape extends without a rename. Target ids are stable only while their control exists, and across reloads only for fixed UI (LARA-235), so a stored `targetId` may name nothing by the time a reply is shown; AP rechecks the target before showing a step and always shows the label. Entries are written only by the backend.

`changeRequests` on an `assistant` doc (REPORT-232) is an array of the reply's ForeverLearning `set` and `do` directives, each `{directiveId, op, interactiveId, targetId, value, label, basis {stateEpoch, stateCursor}, order}`: `op` is `"set"` or `"do"`; `targetId` (1 to 64 code points) names one of the interactive's declared actions; `value` is a finite number or a string of 1 to 64 code points, or a boolean for `set` and `null` for `do`; `label` is the tutor's text of at most 256 code points, with the chat's bold, passed on unchanged; and `order` places it among the reply's highlights and tours. AP skips an entry that breaks any of these, has a malformed `basis` or `interactiveId`, or whose directive id is empty, over 128 characters or `"message"`.

### C8. What AP relies on from the rules

- A learner may create `user`, `interactive`, `log`, `answer`, `recovery` and `receipt` docs only under their own learner path (path `{uid}` equals `request.auth.uid`, path `{offeringId}` and `resource_link_id` equal `string(request.auth.token.offering_id)`, owner fields pinned to the token), with only the C4 fields for that kind.
- A learner may read their own parent doc whether or not it exists yet (so the status listener attaches before the first message), and their messages through the query `where("platform_user_id","==",…).where("platform_id","==",…).orderBy("createdAt")`.
- No client may create or update a parent doc, create `assistant` or `delivery` docs, or update or delete any message (so only the backend sets `mayPresent`).
- Anonymous paths keep their rules (run key of more than 10 characters, owner field pinned); their field whitelist already includes `activityId` and `pageId` for both `user` and `log` docs (`firestore.rules:208-212`), and REPORT-213 adds `pageVisitId` to both.
- On both paths the rules refuse a `user` doc whose `text` is over 4,000 characters, and a `user` or `log` doc whose `activityUrl` is over 2,048 (C4).

### C9. `matchAssistant` callable

- Firebase HTTPS callable named `matchAssistant` in the project AP uses (`report-service-dev` or `report-service-pro`, region `us-central1`), called through the Firebase SDK so the signed-in user's ID token is attached; unauthenticated calls are refused.
- Request: `{resourceUrl: string}`, AP's `getResourceUrl()` unchanged.
- Response: `{provider: string, intro: string | null, view: "sequence" | "activity" | "page", studentCanChooseView: boolean, forwardLogsWhileClosed: boolean, uploadInteractiveState: boolean, pageIds?: number[]}` for a matching enabled assistant, or `null`. `provider` (`"foreverlearning"` or `"openai"` today) is for diagnostics only; AP's behavior follows the settings, so a new provider needs no AP release.
- `forwardLogsWhileClosed` is a setting on the assistant entry: true for an assistant that reads logs between turns, even while the student has the panel closed, false where each forwarded log is a cost nobody reads (OpenAI today). AP treats a missing or non-boolean value as false. The server normalizes the URL and expands sequences; AP does neither.
- `uploadInteractiveState` is a setting on the assistant entry (REPORT-216): true for an assistant whose backend uploads the student's saved answers. With it on, AP writes each saved question answer as an `answer` doc (C4) and saves the page before each learner turn (see "The save before a turn" below). AP treats a missing or non-boolean value as false.
- `view` is a setting on the assistant entry: what the panel shows by default, `"page"` (the current page's messages), `"activity"` (the current activity's) or `"sequence"` (the whole conversation; AP offers it only when the offering is a sequence with more than one activity, and shows `"activity"` otherwise). AP treats a missing or unknown value and a `null` result as `"page"`, so an activity with no assistant entry shows one page at a time, as today.
- `studentCanChooseView` is a setting on the assistant entry: when true, AP shows a control so the student can switch among the views that apply. AP treats a missing or non-boolean value as false.
- The view changes only what AP shows and copies. It never changes what is stored, subscribed to, sent to the backend, or used for the typing indicator, so the backend ignores it.
- The Wildfire entries (sequences 855 and 856) are seeded with `view: "page"` and `studentCanChooseView: false`.
- A call that fails (rejects) is retried twice; if it still fails, AP shows no chat for that page load. AP never guesses settings after a failure.
- `pageIds` is an optional setting on the assistant entry: a non-empty array of page `id`s (numbers, from the activity JSON) on which the chat appears, for an assistant that works only on designated pages (the Wildfire simulation pages). Absent means every content page. AP treats any other value (an empty array, or one holding a non-number) as absent. The backend answers only from listed pages: it skips `log` docs from other pages without sending them to the provider, and a `user` doc from another page (which AP never writes) settles the turn with `status:"error"` and `errorCode: "PAGE_NOT_ENABLED"`. The rules do not check `pageIds`.

### C10. Compatibility

AP ignores unknown fields on any doc and unknown `kind` values, and shows unknown codes verbatim. Additions that keep these shapes need no AP change; renaming or retyping a field listed here, or a new `delivery.state`, is a contract change for both repos. Later stories extend the contract by addition: a new client-written field or kind is added to that kind's field whitelist in the rules (REPORT-216's originating interactive, reply surface and context snapshot on interactive turns, written by AP-157), and new backend fields need no rules change. The rules check fields per kind, so an addition touches one whitelist, not the rest of the chat rules.

### C11. Delivery receipts

- REPORT-213's rules let a learner create `receipt` docs (C8), and REPORT-214 relays them.
- AP writes a `receipt` doc (C4) for each step of showing a `needsReservation` reply: `reserved` first, then, once the backend has written the reservation's `mayPresent`, one of `rendered`, `stale`, `unavailable` or `unknown`. ForeverLearning refuses a final receipt with no reservation before it, and the backend relays each receipt on its own, so a final receipt is written only after `mayPresent: true` and never after `false`. A reply that arrives after its page visit ended is still reserved on that visit and then reported `stale`; one whose source doc carries no page visit gets no receipt and stays quiet in the history. Every receipt carries the page visit of the source doc the reply answers, never the student's current one. The backend relays each new receipt to ForeverLearning (`POST /v1/activity-player/sessions/{id}/delivery`, REPORT-214) with the reply's ForeverLearning request id, `component`, `step_id`, `status` and a binding of the receipt's `pageVisitId`, and writes ForeverLearning's `may_present` onto a `reserved` receipt as `mayPresent`.
- A plain message's `reserved` receipt is written at the fixed id `{replyId}-reserved` and its final receipt at `{replyId}-final` (the `assistant` doc's id plus the suffix). The rules check no message doc id and refuse every client update, so when two tabs both write the same receipt, the first lands and the second is refused with `permission-denied`, which AP takes as already recorded once the other tab's doc arrives at that id (it reports the refusal if none does). Each reply therefore has at most one reservation and one final message receipt, and the backend relays each once.
- A plain message's receipt uses `component: "message"` and `stepId: ""`. Reserving again after `rendered` returns `may_present: false`, so AP reserves each reply once. A directive can be reserved only after its message receipt is `rendered` (AP-157).
- `unknown` is the right report when the panel can't tell what happened. On a reply to the student's own text or Help it never holds back ForeverLearning's event help; only an unresolved receipt for an automatic reply does (REPORT-214).
- A change request's receipts are a directive's (`component` its directive id, `stepId: ""`). Its final receipt waits for the interactive's result, up to the action timeout and the late-result wait, and the reservation stays held meanwhile, so a snapshot during the wait never writes `unknown`. A tab closed mid-request writes nothing; the next load writes `unknown` for the held reservation.
- AP-157 adds directive and tour-step receipts by addition (`component` set to the directive's id, a `stepId`, and `dismissed`), with no change to this shape. For a reply shown inside an interactive, AP-157 maps the interactive's `aiReplyStatus` to the receipt: `shown: true` is `rendered` and `shown: false` is `unavailable`; `unknown` is only for an interactive that never reports.


## How AP uses the contract

The code is in `src/components/chat/`. These are the rules it follows that the code alone does not explain.

- **Which conversation:** a signed-in learner in an offering gets the learner path, keyed on the Firebase uid (taken from the signed-in user, never recomputed) and the offering. An anonymous run with a run key of more than 10 characters gets the per-page anonymous path. Teachers, researchers and `preview` runs get no chat. A live conversation also needs an activity URL and a numeric activity id; an activity without one takes the dry run.
- **One transport per conversation:** a learner's transport lives across the activity's pages and reads the current page, page visit and hints when it writes, so a page change neither rebuilds it nor drops its subscription. An activity change builds a new transport, which subscribes to the same offering conversation. Anonymous runs, the dry run and the fake are per page.
- **Page visits:** each page entry mints a new `pageVisitId`, including a return to a page. A forwarded log keeps the page and visit of the interactive that emitted it, since the forwarder can hold a log for up to 3 s and flush it after a page change. A held log is written at once, with its observation, when its interactive is about to unmount or reload, and when the conversation's transport is torn down; closing the panel without `forwardLogsWhileClosed` still discards held logs, and a tab close or reload loses them.
- **The lookup:** `matchAssistant` is asked once per page load for a learner (cached per resource URL, retried at 1 s and 4 s). A failure hides the chat for the page load; AP never guesses settings. Anonymous runs skip it.
- **The save before a turn:** with `uploadInteractiveState` on, a learner turn (typed, Help or interactive) first asks each question interactive on the page for its state (a `getInteractiveState` request without `unloading`) and waits for the answer writes those states start, and the `answer` docs they issue, alongside the turn interactive's fresh context and under the same 2 s bound. A save request settles when the state arrives, before its write starts, so the writes are tracked on their own; an interactive that does not answer, or a write that fails, never holds the turn past the bound.
- **Answer docs:** each `answer` doc is written right after its answer's batch commit is issued, in the same synchronous code path but not in the batch, so a refused `answer` doc never loses the saved answer, and the SDK's in-order writes commit it after the answer. A failed write is logged to the console and changes nothing else. The doc keeps the page and visit of the question when its state arrived, as a forwarded log does. It is written only on the pages the chat appears on, where a chat transport exists.
- **Typing indicator:** it shows only while the student's own message is unanswered, or while a held reply to it waits. A turn started by logs alone shows none, even though the parent reads `generating`. A reply timeout of 75 s turns an endless wait into `CLIENT_TIMEOUT`.
- **Unread indicator:** while the panel is closed, the launcher shows a reply dot, its name becomes "Open activity tutor chat, new reply", and a status region beside it reads "New reply from the tutor", for a reply that the panel's view shows and that arrives as a new arrival (never one in the history on load, which is everything up to the first snapshot from the server rather than the local cache, a quiet reply, or a reply to an interactive's own turn), and for AP's own line after a silent reply (not `historyOnly`) to a Help that asked for the chat, when it arrives after the history loaded, and for a `needsReservation` reply on the current page visit that is waiting for the panel to open before it is reserved. Saying a reply waits does not show it, so the reservation still happens when the panel opens. Opening the panel clears the dot, and so does a waiting reply turning quiet first (for example `stale` after a page change). The dot shows only while an unread reply is in the panel's current view, so moving to a page whose view hides it hides the dot until the student is back. Focus never moves.
- **Receipts** (C11), decided after each snapshot and whenever the panel opens or closes or the page visit changes, each written at most once:
  - A `needsReservation` reply is reserved when it would first appear in the open panel on its own page visit, and shown once `mayPresent: true` arrives; then `rendered` is written.
  - Each final receipt waits for the grant: `stale` when the reply's visit is not the current one, `unavailable` when the panel is closed, and `unknown` when a load finds a granted reservation with no final receipt. A reply that arrives after its visit ended is reserved on that visit (by the tab that held it, or by any tab once no tab does) and is then `stale`. A reservation with no answer within the reply timeout shows the reply quietly and is `unavailable` once granted. A refused reservation is followed by no final receipt, nor is one still waiting when the panel unmounts, which a later load reports once the answer is there. A reply whose source carries no page visit gets no receipt.
  - A reply to an interactive turn with `replyTo: "interactive"` is sent back to the interactive by the tab that wrote the turn, and is a quiet turn in the panel. When it needs a reservation, that tab reserves it on the turn's page visit and sends it once granted, unless the visit has ended, the interactive has reloaded since the turn, or the turn already ended with a timeout or failure (`stale`); the interactive's report of whether it showed the reply is the final receipt (`rendered` or `unavailable`), and `unknown` when none comes within the reply timeout or the visit ends, the interactive reloads or the panel unmounts first. A silent, error or `historyOnly` reply is sent at once with no receipt (`historyOnly` as no reply).
  - Directive and tour-step receipts use the same rules at their own fixed ids, and a load that finds any granted reservation with no final receipt writes `unknown`.
  - A rejected `reserved` write, an unanswered or refused reservation, `historyOnly`, and any final receipt but `rendered` make the reply a quiet turn: it stays in the history, but never scrolls the panel and is never announced. A silent reply (`userText: null`) is never reserved.
  - A receipt about another tab's page visit waits for that tab. Each tab holds a Web Lock named for its current page visit, which the browser releases when the tab closes, crashes or reloads (`visit-locks.ts`). A tab that would reserve a reply bound to another tab's visit, or write its `stale` or `unknown`, first checks that lock: while another tab holds it, that tab is left to report the reply; once it is released, the decision is made again shortly after (`kVisitEndSettleMs`), after that tab's own receipt has had time to land. So a second tab open on the same offering never hides a reply from the tab the student asked in, and a reply cut off by a reload is reported at once.
  - Known limitation: locks do not span browsers or devices, and a browser without Web Locks reads every other visit as ended, so two devices open on one offering at once can still mark each other's held replies `stale`.
- **Highlights in interactives:** a reply's targeted highlights are acted on only when the reply is shown here as a new arrival: after its `rendered` is written, when it first arrives for a reply without `needsReservation`, or, for a reply to an interactive's own turn, once it is sent to the interactive (without `needsReservation`) or the interactive reports showing it (with `needsReservation`). Never for a quiet reply or one in the history on load. They are shown in `order`, one at a time, each after the previous one is over. For a `needsReservation` reply each is reserved first (`component` its directive id, `stepId: ""`); on the grant AP checks that the reply's page visit is current, that the interactive has not reloaded since the directive (its epoch; a later cursor passes), that it supports guidance and that the target is still declared, writing `stale` or `unavailable` when a check fails. A reservation with no answer within the reply timeout skips the highlight, and is `unavailable` once granted. A passing highlight is shown as one guidance step with a Done button, and its result is the final receipt: `shown` is `rendered`; `cannotShow`, `timeout`, `unsupported` and `sendFailed` are `unavailable`; `gone` and `ended` are `stale`. A highlight naming an interactive not on the page is not reserved and shows only as its label, and for a `needsReservation` reply, a directive id over 128 characters is skipped. Leaving the page visit takes the step down and drops the rest; a highlight still waiting for its grant is `stale` once granted, and so is one waiting when the panel unmounts, if the grant arrives within the reply timeout. Opening or closing the panel changes nothing. A reply without `needsReservation` gets the same checks with no receipts. Every step status, and every end AP decided itself (`timeout`, `gone`, `unsupported`, `ended`, `sendFailed`), is logged to the research log as `TutorGuidanceStep`.
- **Tours in interactives:** a reply's `tours` entries are acted on with its highlights, in `order` and one at a time, through the page's one tour runner (`GuidanceTourRunner`); a new reply carrying a tour cancels a tour still running, unless it is from an earlier page visit. Each step, just before it is shown, is reserved (`component` the tour id, `stepId` the step's `receiptStepId`) and rechecked as a highlight is; a refused reservation or a failed recheck ends the tour there, with the recheck's `stale` or `unavailable` written, and so does a reservation with no answer within the reply timeout, which is `unavailable` once granted. A step is `rendered` once shown (or completed or dismissed with no `shown` first), and a step the interactive cannot show, does not answer or does not support is `unavailable` (`stale` when the interactive reloads). A dismissed step ends the tour with one `dismissed` receipt for the whole tour (`stepId: ""`), written at once since the dismissed step was already granted. Leaving the page visit, or another tour starting, cancels the tour and writes `stale` for each step reserved without a final receipt, with its own step id and once its grant arrives; no other receipt is written for the whole tour. A step whose `receiptStepId` is over 128 characters is read, and ends the tour there like a refused reservation, with a console warning and no reservation. A reply without `needsReservation` runs the same checks with no receipts. Tour step statuses and host-side ends, and a step the host refuses or that fails its recheck as `notPermitted`, are logged as `TutorGuidanceStep` with the tour id and the step's position; a host-side end carries no host step id.
- **Accessibility:** the live region announces only a reply after the student's last message that answers it, with its highlight labels ("Tutor points to: ..."), and AP's own line after a silent reply (not `historyOnly`) to a Help that asked for the chat, as a Tutor notice, when it arrives after the history loaded. Each is announced afresh, even when its text matches the one before it. The recovery row appears inside an always-mounted status region, never moves focus when it appears, and returns focus to the composer only when it clears after an action the student took and focus went with it. Tutor notices are a past-tense record; the recovery row says what to do, and names the page of the affected message when the current view hides it.
- **Change requests in interactives:** a reply's `changeRequests` are acted on with its highlights and tours, in `order` and one at a time, under the same new-arrival rule. Each is reserved and rechecked (page visit, epoch, and a declared action of the right `kind`), sent with `requestAction`, and its receipt and event follow the outcome table in `docs/interactives-and-the-tutor.md`. The next directive waits for its outcome. A reply without `needsReservation` runs the same path with no receipts.
- **The fake** (`?chatDebug=fake`): no backend, per page, with no lookup. Its send and recover calls resolve before the reply or outcome arrives, as a real backend's do, so a caller that learns a turn when the send resolves never misses its reply. It is the turn handler for the page's interactives too: a turn gets its id at once and its reply in a later task, after the AI manager has acknowledged the turn. Its targeted highlights and tours carry the interactive's current basis, and they and its replies to interactive turns go through the same presenter, reservation, recheck and report path as a live reply, against an in-memory channel that grants each reservation in a later task and shows each receipt as a debug row. A reply sent to an interactive is `rendered` or `unavailable` as the interactive reports it, and `unknown` when it does not report within the reply timeout, or its page visit ends, the interactive reloads or unmounts, or the fake is unsubscribed first. A plain reply is not reserved. Its `/set` and `/do` commands reply with a change request for the interactive that declares the target, through the same path, and show its event as a debug row. Its `/action` command asks the interactive that declares the action, shows any result that arrives after its request was withdrawn as one more debug row, and answers `refused` itself when none does, since the AI manager answers `gone` or `unsupported` before `undeclared` for an interactive without AI support.

- **Release order:** the learner path works only once report-service's rules, indexes and functions for it are deployed to the matching Firebase project, so an AP release that uses it follows that deploy. From that release every eligible portal learner moves to the offering conversation, matched or not, and their earlier per-page conversations are no longer shown; the tutor stays OpenAI until an assistant entry matches their activity.

Out of scope here: the rules, trigger, providers and relay (report-service); showing or migrating the old per-page learner conversations; teacher and report views of conversations; ForeverLearning for anonymous runs; opening the panel automatically.
