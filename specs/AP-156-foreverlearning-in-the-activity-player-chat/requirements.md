# ForeverLearning in the Activity Player chat

**Jira**: https://concord-consortium.atlassian.net/browse/AP-156
**Repo**: https://github.com/concord-consortium/activity-player
**Implementation Spec**: [implementation.md](implementation.md)
**Status**: **In Development**

## Overview

The Activity Player's chat panel answers with OpenAI today. This story lets the same panel be answered by ForeverLearning on activities set up for it, keeps one conversation per student per class assignment (across a sequence's activities), shows as much of it as each assistant is set up to show, and defines the Firestore document contract that report-service (REPORT-213) implements.

## Project Owner Overview

Concord is connecting ForeverLearning's tutor to the Activity Player, starting with the Wildfire sequences copied for it (sequences 855 and 856). A student launched from the portal into one of those activities chats with ForeverLearning in the existing tutor panel; on every other activity the panel keeps OpenAI's tutor, and anonymous runs are unchanged. Which tutor answers is decided by report-service from the activity, never by the student or the URL.

A student has one conversation per class assignment (offering), kept across reloads and across every activity of a sequence. What the tutor remembers of it is up to the tutor's provider. How much of it the panel shows is a setting on each assistant: the current page (the Wildfire entries, and every activity with no assistant entry, so the OpenAI chat looks and behaves as today), the current activity, or the whole sequence, with a divider at each page and activity change in the wider views, and optionally a control that lets the student switch. ForeverLearning replies can use bold text and point at things on the page (shown as labels for now), are shown only once ForeverLearning grants their delivery reservation, with the panel reporting back whether each was actually shown, and when a ForeverLearning turn fails or its outcome is uncertain the panel offers the right recovery (retry, check for reply, continue, start a new conversation, or a "support required" notice) instead of a dead end. A no-backend fake assistant gives the team and the automated tests canned replies, highlights, errors and every delivery and recovery state without report-service or ForeverLearning.

## Background

AP-156 is the first story in epic AP-155 ("ForeverLearning in the Activity Player"), Sprint 32. It blocks REPORT-213 ("Chat contract, rules and provider seam for ForeverLearning"), which implements the backend side of the contract defined in the [Firestore chat contract](#firestore-chat-contract) section below; REPORT-214 adds the ForeverLearning provider, durable delivery and context; REPORT-216 adds interactive targets to highlights; AP-157 routes highlights and guidance to interactives. The sources are the Jira stories:

- [AP-156](https://concord-consortium.atlassian.net/browse/AP-156): its AI instructions are the authoritative scope.
- The linked stories' Jira: [REPORT-213](https://concord-consortium.atlassian.net/browse/REPORT-213) (the backend side of this contract), [REPORT-214](https://concord-consortium.atlassian.net/browse/REPORT-214) (delivery and recovery), [REPORT-216](https://concord-consortium.atlassian.net/browse/REPORT-216) (interactive highlight targets) and [AP-157](https://concord-consortium.atlassian.net/browse/AP-157) (routing highlights and guidance to interactives).
- ForeverLearning's Dec 4 integration package (`concord-integration-20261204-v1.zip`, from [Terry's message](https://concord-consortium.slack.com/archives/C0BBR9FES5A/p1796395568773899)): `documents/ap/ap-integration.md` and the AP contracts in `contracts/ap/`. It sets the reply format (`text_bold`), the highlight ops and label length, page visits, reserve-before-show delivery receipts, and recovery keyed on ForeverLearning's error `code` (`learn-guide-errors.md`, `learn-guide-recovery.md`). Whether the reservation can be made by the backend when the reply arrives, rather than by the panel, is an open question for ForeverLearning (AP-156's Jira); until it is answered the panel reserves (R28).
- The #drk12-island thread of 2026-12-01 ([Leslie Bondaryk's question](https://concord-consortium.slack.com/archives/C07S1AX2XD1/p1796134888952529)): Amy Pallant and Hee-Sun Lee answered that the Wildfire Hazbot is task (page) oriented and works only on designated simulation pages for now, while flood and hurricane may be more holistic. This is why the pages the chat appears on and the initial view are assistant settings (C9). After Doug's 2026-12-03 1:1 with Leslie Bondaryk, what the tutor remembers was left to the provider: a learner has one stored conversation per offering, and how much of it the panel shows is a display setting.

What exists today (verified on `master`):

- **Flag and gate.** `?chat` turns the panel on (`src/utilities/chat-flag.ts:12`); `?chatDebug` swaps in the no-backend `DebugTransport` (`chat-flag.ts:16`, `src/components/chat/transport.ts`). The mount gate (`shouldShowChat`, `chat-eligibility.ts:82-93`) allows authenticated learners and anonymous runs with a real run key, on content pages of multi-page activities only.
- **Identity and paths.** Conversations are per page: `sources/{source}/chats/{key}/activities/{activityId}/pages/{pageId}`, with a `messages` subcollection (`src/firebase-db.ts:41-48`). `{key}` is the learner key (the last segment of the Firebase JWT's `returnUrl`, `portal-api.ts:124-128`) or the anonymous run key (`chat-eligibility.ts:35-45`). Docs carry owner fields `platform_user_id`, `platform_id`, `context_id` (learners) or `run_key` (anonymous).
- **Transport.** `ChatSidebar` builds a new transport for every page and closes the panel on every page change (`chat-sidebar.tsx:61-91,125-128`); the `useMemo` that builds it carries an `eslint-disable-next-line react-hooks/exhaustive-deps` (`chat-sidebar.tsx:85`). `FirestoreTransport` creates the parent doc from the client (`ensureParent`, `transport-firestore.ts:278-320`), renders `user` and non-null `assistant` docs, reads only `status` from the parent, and times out an unanswered message after 75 s (`kReplyTimeoutMs`, `transport-firestore.ts:36`).
- **Logs.** Interactive logs reach the chat through a single module-level sink (`chat-log-forwarder.ts`), registered only while the panel is open (`chat-sidebar.tsx:106-110`); with no sink they are dropped (`forwardInteractiveLog` returns early). Log docs carry no `pageId` (`transport-firestore.ts:344-357`). Forwarded logs are billed OpenAI turns today (the client coalesces bursts per interactive and action over 3 s, and each drained run of up to 20 adjacent logs is one turn, `drain.ts:35`), which is why forwarding is limited to an open panel.
- **Rules (report-service).** The chat rules whitelist the client doc fields and kinds (`firestore.rules:186-213` in report-service): a `provider`, `resource_link_id`, `kind:"recovery"` or any new field is denied today, and a learner can create a parent or messages at another learner's path (the ownership defect REPORT-213 closes by keying learner conversations on the Firebase uid). The existing collection-scoped `messages` indexes (`platform_id`, `platform_user_id`, `createdAt` and `run_key`, `createdAt`) apply to any path whose last collection is `messages`, so the new path needs no new index for AP's query.
- **Backend.** The trigger (`report-service functions/src/chat-tutor.ts:34-50`) handles only the per-page path. The drain writes `status`, `lockedAt`, `error` (a diagnostic string), `conversationId`, `promptInstalled` and the cursor on the parent, and `{kind:"assistant", userText, createdAt, ...ownerFields}` replies (`drain.ts:221,299-303,332-336,348-352,379-383`; on a thrown failure the trigger writes `status:"error"` and `error`, `chat-tutor.ts:81`). It already creates the parent with owner fields when it takes the lock, so a client-created parent is not needed.
- **ForeverLearning's CLUE handoff** (2026-11-21) is the model for delivery and recovery: a `delivery` record on the parent, `kind:"recovery"` control docs, delivery notice docs in the transcript, and a recovery row in the panel (`chat.tsx` `.chat-recovery`, `firestore-transport.ts recover()`, `shared/chat-delivery.ts`, `docs/fl-integration.md` "Delivery recovery").
- **Firebase.** AP uses the v9 compat SDK (`firebase/compat/*`, firebase 9.8.1); `firebase/compat/functions` provides `httpsCallable` and `useEmulator`. `?emulator=true` points only Firestore at the emulator today (`firebase-db.ts:150-153`); `firebase-job-executor.ts:6-17` points its HTTP function at `localhost:5001` only when `emulator=true` exactly (checked at module load), so a bare `?emulator` switches Firestore but not the job executor.
- **Docs.** The README does not mention the chat parameters.

## Requirements

### Provider lookup

- R1. When the chat panel mounts for an authenticated learner, AP calls report-service's `matchAssistant` callable once with `{resourceUrl: getResourceUrl()}` (`src/lara-api.ts:6-15`), sending the value unchanged; only the server normalizes it. The result is reused for the rest of the page load (a sequence's activities share one resource URL).
- R2. The result's `view` and `studentCanChooseView` (C9) set what the panel shows (R13), and its `pageIds`, when present, limit the panel to those pages: on any other page of the activity the panel and its launcher are not shown, no transport runs and no logs are forwarded. Without `pageIds`, or with a `null` result, the panel shows on every content page, as today. A result with `forwardLogsWhileClosed: true` makes logs forwarded while the panel is closed (R14), and a non-empty `intro` is shown (R3). AP never branches on `provider`. Highlights, error codes and recovery follow the docs (C3, C4) for any assistant. A result without those settings, or `null`, leaves the panel's behavior as today: no client-side provider switch exists, and no message or doc carries a provider field. A failed call is retried twice, after about 1 s and about 4 s, with a console warning each time; if it still fails, the panel and its launcher are not shown for the rest of the page load (a reload tries again), so the chat fails safe rather than showing on pages without chat or in the wrong view. Nothing about the failure is shown to the student.
- R3. A non-empty `intro` in the result is shown at the top of the conversation as the tutor's introduction. It is not a stored message, is not announced as a new reply, and is not copied into the transcript. Reply text (`assistant.userText`) is ForeverLearning's `text_bold` format: paired `**` markers render as bold and everything else as plain text, with newlines kept; an unpaired `**` shows as typed. The intro, highlight labels and every other backend string are rendered as plain text. Nothing is ever rendered as HTML.
- R4. Anonymous runs never call `matchAssistant` and always behave as today.
- R5. With `?emulator=true`, the callable goes to the Functions emulator on `localhost:5001`, as Firestore goes to its emulator today.

### Conversation and paths

- R6. An authenticated learner has one conversation per offering, for either provider, stored at the learner path in C1. It spans every page of every activity in the offering (all of a sequence's activities), continues across reloads, and has one parent, status, delivery and cursor. Provider state follows REPORT-213: OpenAI's is per conversation, and the ForeverLearning session is per student per class, shared by the class's offerings (REPORT-213's server-only learner class doc). What the tutor remembers of it is the provider's business; the view (R13) changes only what AP shows. A learner's panel (its launcher included) appears only once the lookup has answered, because `pageIds` decides whether it shows on this page and `view` decides what it shows first; a failed lookup shows no panel (R2).
- R7. A learner's existing per-page OpenAI conversations stay stored where they are and are not shown or read by the new panel. Reason (Doug, 2026-12-03): the Activity Player chat hasn't been used in any class or research work, so nothing needs showing or migrating.
- R8. Anonymous runs keep today's per-page `run_key` paths and per-page conversations, unchanged apart from the `activityId` and `pageId` on log docs (C4), which today's rules already allow, and `pageVisitId` on `user` and `log` docs, which REPORT-213 adds to the anonymous whitelist (one write path and one rules shape for both paths).
- R9. AP never creates or writes a parent doc on either path (the backend creates it); `ensureParent`, its memo, its retry logic and its tests are removed.
- R10. Every doc AP writes carries the fields listed for its kind in C4, including `activityId` and `pageId` on every doc, `pageVisitId` on every `user`, `log`, `recovery` and `receipt` doc (C4), anonymous included, `activityUrl` on every `user` and `log` doc, and `resource_link_id` on every learner doc; a forwarded log's `pageId` and `pageVisitId` are those of the interactive that emitted it, even when it is written after the student has changed pages. AP mints a new `pageVisitId` each time the student enters a page, including a return to a page already visited and the first page after a load (ForeverLearning requires `page_visit_id` on every turn's context and every delivery receipt, and counts event help per page visit; the backend can't rebuild visits from the docs).

### Panel across pages

- R11. For a learner, one transport serves an activity's pages: changing pages within the activity keeps the subscription, the log forwarding state and the view. In the `"page"` view a page change closes the panel, as today, since what it shows changes with the page; in the `"activity"` and `"sequence"` views the panel keeps its open or closed state across the activity's pages, including when the page change switches the panel between push and overlay layouts (`fullWidth` is computed per page, `app.tsx:548`). Changing activity within a sequence remounts the panel (`App` keys the activity's container by activity, `app.tsx:561`): the next activity's panel subscribes to the same stored conversation and starts closed, in the initial view; the transport is not kept across activities (see Open Questions). A page outside `pageIds` (R2) removes the panel, so on the next listed page it starts closed, in the initial view, on the same stored conversation. An anonymous run, the dry run and the fake assistant behave as the panel does today: a new conversation on each page, the panel closing on a page change, and no dividers or view control. The transport-building code no longer needs an `eslint-disable` for `react-hooks/exhaustive-deps`.
- R12. A learner's conversation is shown in time order. In the `"activity"` and `"sequence"` views a divider comes before the first visible message and wherever a message's activity or page differs from the previous visible message's. A divider names the page by its number among its activity's visible pages and its name (for example "Page 3: Fire spread"); in the sequence view a divider at an activity change also names the activity ("Activity 2: Fire behavior, page 3: Fire spread"). A page or activity no longer in the offering is labeled "Earlier page". The `"page"` view has no dividers, as today, since every message it shows is on the current page. Messages are placed by both `activityId` and `pageId`, since a page id can repeat across a sequence's activities (the bundled sample sequence reuses page id 1000).
- R13. A learner's panel opens in the match's `view` (C9): `"page"` shows the current page's messages, `"activity"` the current activity's, and `"sequence"` the whole conversation. `"sequence"` applies only when the offering is a sequence with more than one activity; otherwise it shows as `"activity"`. A `null` result, or a missing or unknown `view`, means `"page"`, so a learner on an activity with no assistant entry (the OpenAI chat) sees one page at a time, as today. When `studentCanChooseView` is true the panel has a control to switch among the views that apply (page and activity, and sequence in a multi-activity sequence); otherwise it has none. The view changes only what is shown and copied, never what is stored, subscribed to, sent to the backend or used to compute the typing indicator, and the recovery row shows in every view. The copied transcript is titled for the view (today's page-scoped title for `"page"`, the activity's name for `"activity"`, the sequence's title for `"sequence"`) and has a heading at each divider.

### Logs

- R14. When the assistant forwards logs while closed (`forwardLogsWhileClosed`, C9), interactive logs are forwarded for the life of the transport, whether the panel is open or closed. Otherwise (the flag false or missing, or `null`) they are forwarded only while the panel is open, as today. A unit test covers each case.

### Replies, highlights and errors

- R15. An assistant reply's `highlights` (C7) are shown under the reply as labels of up to 256 characters. Each entry keeps its `op` (`"highlight"` or `"focus"`), so the stories that act on highlights know which ForeverLearning sent. Entries without a non-empty string `label` are skipped, and fields other than `label` and `op` are ignored.
- R16. When the parent's `status` is `"error"` and no `delivery` is present, the panel shows today's unavailable message followed by the parent's `errorCode` when present, for example "The tutor is currently unavailable. Please try again. (Error code: PROVIDER_ERROR)". A client-side failure (a read error or the 75-second reply timeout) shows its own client code from C6.
- R17. Delivery notice docs (C4, `kind:"delivery"`) are shown in the transcript as notices, attributed "Delivery notice" to assistive technology and in the copied transcript; their wording comes from AP's own table, keyed by `notice` and `resolution`; a `notice` or `resolution` value AP does not know gets a generic notice ("There was a problem delivering a message.") rather than being hidden.

### Recovery

- R18. When the parent has a valid `delivery` (C3) and the turn is not still in progress (the parent is not `generating`, or the reply timeout has elapsed), the panel shows a recovery row with AP's message for the state, the delivery `code`, and the offered action from C5: "Retry saved message" (`retryable`), "Check for reply" (`unknown`), "Continue conversation" (`failed`), "Start a new conversation" (`closed`), or no button and a "support required" message (`blocked`).
- R19. Pressing the action writes one `kind:"recovery"` doc (C4) with the action and the current `delivery.id` as `recoveryId`; the button is disabled until the write settles, and a failed write shows its error. While the recovery row is showing, the composer is marked unavailable with `aria-disabled` (it stays focusable, so a student typing when the row appears keeps focus) and a send is refused, so the student resolves the failed or uncertain turn before adding to it. While a turn is merely in progress the composer stays enabled, as today; a message sent then is queued behind the turn (C5).
- R20. After a recovery write, the panel follows the parent: a cleared `delivery` removes the row, and a new `delivery` (a new `id`) shows the row for the new state.

### Delivery receipts

- R28. A reply whose doc has `needsReservation: true` (C4; the backend sets it on ForeverLearning replies) is shown only after its delivery reservation is granted. When the reply would first appear in the open panel, on the page visit of the doc it answers (its `sourceMessageId`), AP writes one `receipt` doc with `status: "reserved"` (C4, C11), and shows the reply only once the backend sets `mayPresent: true` on that receipt. Until then the typing indicator stays for a reply to the student's own message; a reply to a turn started by logs alone shows no indicator (C5). AP reserves a reply at most once, and replies without `needsReservation` (OpenAI's) are shown as today, with no receipts. A silent reply (`userText: null`, ForeverLearning's `no_reply`) creates no delivery obligation (Doug, 2026-12-05): AP never reserves it and writes no receipt for it, in the panel or (per AP-157) in an interactive, even when it carries `needsReservation: true`. In the panel it ends the wait whether the panel is open or closed.
- R29. After the reservation, AP reports what actually happened with one more `receipt` doc: `rendered` once the granted reply is shown; `stale` when the student leaves the page visit before it is shown (including a reply that arrives after the student has left); `unavailable` when the panel closes or unmounts after reserving and before the grant arrives, or when no grant arrives within the reply timeout; `unknown` when AP can't tell, for example a reply found on load with a granted reservation and no final receipt. A refused reservation needs no further receipt. A reply whose final receipt is `rendered` shows in the conversation's history as usual, with no new reservation.
- R30. A reply marked `historyOnly: true`, or whose reservation was refused (`mayPresent: false`), or whose final receipt is `stale`, `unavailable` or `unknown`, or whose `reserved` receipt could not be written, stays in the stored conversation and shows in the transcript like any past message (for example after a reload), but never as a new arrival: the panel does not scroll to it, it does not set the launcher's dot, and it is not announced. AP never reserves it again.

### Fake assistant

- R21. `?chatDebug=fake` replaces the backend with a fake assistant (the Jira's "fake ForeverLearning assistant") beside `DebugTransport`, with no Firestore or network calls. A bare `?chatDebug` (or `?chatDebug=true`) keeps today's dry-run `DebugTransport` unchanged.
- R22. The fake works for anonymous runs and the bundled sample activities, so `cypress/e2e/chat.test.ts`-style tests can drive it. It is the panel with no assistant entry: replies that need no reservation (R28), a conversation per page, the panel closing on a page change, no intro, no view control or dividers, and logs not shown. Its replies and state changes arrive in a later task (`setTimeout`), never within the send or the recovery call, as a real backend's would; AP-157 relies on this, because the interactive API host's `AiManager` accepts a turn's reply only after it has learned the turn.
- R23. The fake's behavior is chosen by the message text, so a test can reach each state: `/highlight` replies with two highlights; `/error` sets `status:"error"` with `errorCode: "FAKE_ERROR"`; `/retryable`, `/unknown`, `/failed`, `/blocked` and `/closed` produce that delivery state with a notice; any other text gets a canned reply. Recovery actions resolve as the backend would (C5): `retry` answers the saved message, `continue` clears the failure, `new_session` writes the new-conversation notice.

### Accessibility

- R24. The panel's title ("Ask the Tutor") is an `h2` heading, under the page's `h1` page title, and dividers are `h3` headings in the reading order, so screen reader users can move between pages of the conversation; highlight labels are read with their reply ("Tutor points to: ..."); the view control and recovery buttons are native buttons reachable with Tab and with accessible names, and the view control is a labeled group whose buttons expose the current view with `aria-pressed`; the recovery row is a polite status region so a new state is announced, and its appearing never moves focus (WCAG 4.1.3); when the row clears after a recovery action, focus returns to the composer rather than falling to the page body. New replies are announced as today, and the intro and delivery notices are not announced as tutor replies.

### Release and docs

- R25. Nothing changes for any student until an assistant entry matches; AP-156 is released only after REPORT-213's rules, indexes and functions are deployed to the matching project.
- R26. The README documents the chat parameters `chat`, `chatDebug` (including `chatDebug=fake`) and `emulator` (Firestore and Functions emulators).

### Tests

- R27. Unit tests cover: the lookup (match, no match, a failure that recovers on retry, a failure that hides the panel after two retries, anonymous skip, emulator target, `view` and `studentCanChooseView` read and defaulted, `pageIds` read and ignored when malformed); the panel hidden on a page not in `pageIds` and shown on a listed one; the learner offering path and the fields on each written doc kind; one transport across page changes for a learner, a new one per page for an anonymous run, and the same path subscribed after an activity change; page and activity dividers in the activity and sequence views and none in the page view, each view, the panel closing on a page change in the page view and staying open in the activity view, the control shown only with `studentCanChooseView`, and `"sequence"` shown as `"activity"` outside a multi-activity sequence; log forwarding open and closed with `forwardLogsWhileClosed` true and false; highlights with their `op` and 256-character labels; `text_bold` rendering (paired, unpaired and nested markers, and text that looks like HTML); a new `pageVisitId` on each page entry and on each doc kind; the receipt sequence for a granted, refused, stale, unavailable and history-only reply, and a reload with a granted reservation and no final receipt; error codes; each delivery state's row and action, and the recovery write; the fake assistant's scripted states. Cypress tests drive the fake on a sample activity. The real transport is checked by hand against report-service's emulator and end to end with a staging-portal launch using `&emulator=true`; AP has no Firestore emulator setup of its own, and the rules tests live in REPORT-213. REPORT-213 is built the day after this story, so on the story's own day the learner path is verified only by unit tests and the fake; the hand checks run once REPORT-213's branch exists, and before this story is released.

## Firestore chat contract

This section is the contract REPORT-213 and REPORT-214 implement and later stories extend. It is complete without the implementation plan. "AP" means the Activity Player client; "backend" means report-service's chat functions (Admin SDK). The rules referred to are report-service's `firestore.rules`.

### C1. Paths

All paths are under `sources/{source}`, where `{source}` is AP's `database.sourceKey`, the same value answers docs use (for learners the host of the offering's launch URL, `portal-api.ts:413`; for anonymous runs AP's canonical hostname, `portal-api.ts:480`).

| Conversation | Parent doc | Messages |
|---|---|---|
| Learner (new, both providers) | `sources/{source}/chats/{uid}/offerings/{offeringId}` | `.../offerings/{offeringId}/messages/{messageId}` |
| Anonymous (unchanged) | `sources/{source}/chats/{runKey}/activities/{activityId}/pages/{pageId}` | `.../pages/{pageId}/messages/{messageId}` |
| Learner (old, read by no new code) | `sources/{source}/chats/{learnerKey}/activities/{activityId}/pages/{pageId}` | kept for AP builds without this story until the cleanup PR |

- `{uid}`: the signed-in Firebase user's uid (`request.auth.uid`), which rigse issues as `MD5(portal-qualified user URL)`.
- `{offeringId}`: the portal offering id as a decimal string, the same value AP writes as `resource_link_id` (`portalData.resourceLinkId`, `portal-api.ts:428`); the rules compare it with `string(request.auth.token.offering_id)`.
- `{activityId}`, `{pageId}` (anonymous path only): the activity's and page's `id`s from the activity JSON, as decimal strings, as today. An activity without an `id` never uses a live path; AP gives it the dry run.
- `{runKey}`: as today.

A learner has one conversation per offering. It spans every activity in the offering (a sequence offering covers all of its activities) and has one parent, `status`, `delivery` and cursor. Provider state follows REPORT-213: OpenAI's is per conversation, and the ForeverLearning session is per student per class, shared by the class's offerings (C3). Every `user`, `log`, `recovery` and `receipt` doc carries integer `activityId` and `pageId` fields saying where the student was and the `pageVisitId` of that visit, and the backend copies `activityId` and `pageId` onto the `assistant` and `delivery` docs it writes; the path says nothing about activity or page. What the provider remembers of the conversation is the backend's and the provider's business; how much of it AP shows is a display setting (C9 `view`).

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

Messages are immutable to AP: it creates docs and never updates or deletes them. The backend updates three kinds after creating or receiving them: `recovery` (`processedAt`, `disposition`), `receipt` (`mayPresent`, `relayedAt`) and `delivery` (`resolved`, `resolution`). Those updates fire the messages trigger again, so the trigger acts only on a create of a `recovery` or `receipt` doc, never on its update (the handoff's trigger skips `kind:"recovery"` when `change.before.exists`). AP shows `user`, `assistant` (non-null `userText`, subject to R28 to R30) and `delivery` docs, ignores `log`, `recovery` and `receipt` docs in the display, and ignores any other `kind`.

**`kind: "user"`**: a typed message. Written by AP.

| Field | Type | Notes |
|---|---|---|
| `kind` | `"user"` | |
| `text` | string | trimmed, non-empty |
| `createdAt` | server timestamp | |
| `activityId` | number | the current activity's `id` (on the anonymous path it also equals the path's `{activityId}`) |
| `pageId` | number | the current page's `id` |
| `pageVisitId` | string, 1 to 64 characters | the current page visit (R10) |
| `activityUrl` | string | `getResourceUrl()`; host-only use on the server, as today; required on learner docs |
| `sequenceTitle`, `activityTitle` | string, optional | display-only orientation hints, as today; the other `OrientationHints` fields (`pageNumber`, `pageCount`) are never written |
| `activityIndex`, `activityCount` | number, optional | as today |
| owner fields | | C2; learners also `resource_link_id` |

**`kind: "log"`**: a forwarded interactive log. Written by AP.

| Field | Type | Notes |
|---|---|---|
| `kind` | `"log"` | |
| `createdAt` | server timestamp | |
| `activityId` | number | activity of the interactive that emitted the log (new) |
| `pageId` | number | page of the interactive that emitted the log (new) |
| `pageVisitId` | string, 1 to 64 characters | the page visit of the interactive that emitted the log |
| `activityUrl` | string | `getResourceUrl()`, the same value as on `user` docs (new); required on learner docs. The backend routes a conversation whose first units are logs by this host plus the doc's `activityId` |
| `interactive_id`, `interactive_url`, `action` | string | as today |
| `value`, `data` | any, optional | as today |
| owner fields | | C2; learners also `resource_link_id` |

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
| `userText` | string \| null | `null` is a silent reply: it ends the wait and is not shown, and AP never reserves it or writes a receipt for it, in the panel or in an interactive (R28) |
| `activityId`, `pageId` | number | the activity and page of the source docs it answers (a turn never mixes pages) |
| `sourceMessageId` | string | id of the last source doc answered; always present, and the reply-to marker REPORT-216 routes by |
| `highlights` | array (C7), optional | ForeverLearning only; omitted when empty |
| `needsReservation` | boolean, optional | true when the reply may be shown only after a granted reservation (R28, C11); ForeverLearning replies |
| `historyOnly` | boolean, optional | true only when ForeverLearning's `delivery.surface` is `"none"` (the reply it sends when a session ends), never from `delivery.fallback`, which `ap.response.v1` fixes as `"history_only"` on every reply (Doug, 2026-12-04); AP never shows it as a new message (R30) |
| owner fields | | C2, copied from the source docs |

**`kind: "receipt"`**: a delivery receipt for a reply, learner paths only. Written by AP; relayed to ForeverLearning by the backend (C11); never shown.

| Field | Type | Notes |
|---|---|---|
| `kind` | `"receipt"` | |
| `createdAt` | server timestamp | |
| `sourceMessageId` | string | id of the `assistant` doc the receipt is about |
| `component` | string | `"message"` for the reply itself; AP-157 adds directive receipts, whose `component` is the directive's id |
| `stepId` | string | `""` for a message |
| `status` | `"reserved"` \| `"rendered"` \| `"stale"` \| `"unavailable"` \| `"unknown"` | R28, R29 |
| `pageVisitId` | string, 1 to 64 characters | the page visit the reply is bound to |
| `activityId`, `pageId` | number | the activity and page of that visit |
| owner fields | | C2 including `resource_link_id` |
| `mayPresent` | boolean | backend-only, on a `reserved` receipt: ForeverLearning's answer (`may_present`) |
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
| `retryable` | the provider refused the request before accepting it, so sending it again can work | "Retry saved message" | `retry` | send the saved message again under a new idempotency key (`learn-guide-recovery.md`: a request refused at the door was never accepted) |
| `unknown` | outcome not confirmed (in flight, stream lost, unclassified failure) | "Check for reply" | `retry` | resend the same reserved request (the provider replays or reports it); never a new identity |
| `failed` | the provider confirmed the turn failed | "Continue conversation" | `continue` | consume the failed turn, advance the cursor, mark the notice `continued`, drain queued work |
| `blocked` | conflicting identity, damaged reservation, or a refusal that resending can't fix | "support required" message, no button | none | nothing; support resolves it |
| `closed` | the provider ended the session | "Start a new conversation" | `new_session` | clear the provider session, write a `new_session` notice, resume queued work under a new session. The ForeverLearning session is per class, so when it closes every conversation in that class gets `closed` ("Start a new conversation") when next used by a typed turn, not only the one that hit it; a quiet turn (REPORT-216) instead moves the conversation to the class's open session with no notice |

- The backend sets `delivery.state` from ForeverLearning's error `code`, not from the HTTP status (`learn-guide-errors.md`):

| ForeverLearning `code` | `delivery.state` |
|---|---|
| `DEVELOPER_POLICY_BLOCKED` (403) | `failed`: a refused message the student continues past |
| `DEVELOPER_INVALID_REQUEST` (400) | `failed`: resending the same body can never succeed, so the student continues past it (Doug, 2026-12-04) |
| `DEVELOPER_OPERATION_REFUSED` (403) | never resent. ForeverLearning returns it alike for a closed session and for an unknown session or request id, so the backend checks the session (`GET /v1/session/status`, REPORT-214): `closed` when the session is closed; `blocked` when it is still active or the check fails |
| `DEVELOPER_WORKLOAD_REVIEW_REQUIRED` (403), `REQUEST_FAILED` (409), other refusals before acceptance | `retryable` |
| `REQUEST_IN_PROGRESS` (409), `DEVELOPER_UNAVAILABLE` (503) | `unknown` |
| `DEVELOPER_WORKSPACE_NOT_READY` (503), `IDEMPOTENCY_KEY_REUSED` (422), 402 | `blocked` |
| any other code, or none | `unknown` |

- A control is valid only if its owner fields match the parent's, its `recoveryId` equals the current `delivery.id` and its `action` is the one offered for the current state; otherwise the backend marks it `stale_or_invalid` and changes no `delivery`, cursor or provider state, then drains as usual.
- While a turn is dispatched the backend may hold `delivery.state:"unknown"` (code `REQUEST_PENDING`) with `status:"generating"`; AP shows the recovery row only once the status leaves `generating` or AP's reply timeout elapses. The typing indicator shows only while the student's own message is unanswered, so a turn started by logs alone shows neither.
- On success the backend deletes `delivery` in the same write as the reply.
- While a failure `delivery` exists (any state except an in-flight `unknown` with `status:"generating"`), the backend leaves newer `user` and `log` docs queued and unprocessed until the delivery is resolved, then drains them in order; they are never sent ahead of the failed turn.

### C6. Error and delivery codes

Codes are strings matching `^[A-Z][A-Z0-9_]{0,63}$`. AP shows any code verbatim and never branches on its value (recovery follows `delivery.state`, not `code`), so the backend may add codes without an AP release.

| Code | Where | Meaning |
|---|---|---|
| `REQUEST_PENDING` | `delivery.code` | request dispatched, outcome not yet known (`unknown`) |
| `DELIVERY_UNCONFIRMED` | `delivery.code` | outcome could not be confirmed (`unknown`, or `blocked` without a reservation) |
| ForeverLearning's error codes | `delivery.code` | passed through as sent (for example `DEVELOPER_POLICY_BLOCKED`); C5 maps them to states |
| `HTTP_<status>` | `delivery.code` | an HTTP failure with no ForeverLearning code (`unknown`) |
| `ACTIVITY_FETCH_FAILED` | `errorCode` | the activity could not be fetched, parsed or allowed (`fetch-activity.ts` failures) |
| `PAGE_NOT_FOUND` | `errorCode` | the message's `pageId` matches no visible page (`findPage`) |
| `PROVIDER_UNAVAILABLE` | `errorCode` | the matched assistant entry names a provider this deploy lacks; AP shows the generic error with the code |
| `PAGE_NOT_ENABLED` | `errorCode` | a `user` doc's `pageId` is not in the assistant's `pageIds` (C9) |
| `PROVIDER_ERROR` | `errorCode` | the provider call failed outside the delivery states (both providers) |
| `SESSION_BUSY` | `errorCode` | the class's ForeverLearning session was busy with another turn too long, so nothing was sent (REPORT-214) |
| `INTERNAL_ERROR` | `errorCode` | anything else, including the drain's turn limit |
| `CLIENT_TIMEOUT` | AP only, never stored | no reply within AP's 75-second reply timeout |
| `CLIENT_READ_FAILED` | AP only, never stored | AP could not read the conversation |
| `FAKE_ERROR`, other `FAKE_` codes | fake assistant only | R23, and the fake's `failed`, `blocked` and `closed` delivery codes (its other states use `HTTP_429` and `DELIVERY_UNCONFIRMED`) |

### C7. Highlights

`highlights` on an `assistant` doc is an array of maps. In this story each entry is `{label: string, op: "highlight" | "focus"}`: a non-empty label of at most 256 characters, shown as a label (R15), and ForeverLearning's directive `op`, kept as sent (ForeverLearning does not relabel `focus` as `highlight`). AP keeps a missing or unknown `op` as absent. REPORT-216 adds optional `interactiveId` and `targetId` strings to entries; AP-156 ignores them, and AP-157 acts on them. These name the guidance API in LARA-235's spec (its "Message Shapes" section): `interactiveId` is the interactive's `ref_id` and `targetId` is the `id` of one of that interactive's `guidanceTargets`, so the shape extends without a rename. Guidance for the stories that act on targets (REPORT-216, AP-157), not an AP-156 requirement: target ids are stable only while their control exists, and across reloads only for fixed UI (LARA-235), so a stored `targetId` may name nothing when a reply is shown again after a reload; a consumer that acts on targets treats an unknown `targetId` as absent and still shows the label. Entries are written only by the backend.

### C8. What AP relies on from the rules

- A learner may create `user`, `log`, `recovery` and `receipt` docs only under their own learner path (path `{uid}` equals `request.auth.uid`, path `{offeringId}` and `resource_link_id` equal `string(request.auth.token.offering_id)`, owner fields pinned to the token), with only the C4 fields for that kind.
- A learner may read their own parent doc whether or not it exists yet (so the status listener attaches before the first message), and their messages through the query `where("platform_user_id","==",…).where("platform_id","==",…).orderBy("createdAt")`.
- No client may create or update a parent doc, create `assistant` or `delivery` docs, or update or delete any message (so only the backend sets `mayPresent`).
- Anonymous paths keep today's rules (run key of more than 10 characters, owner field pinned); their field whitelist already includes `activityId` and `pageId` for both `user` and `log` docs (`firestore.rules:208-212`), and REPORT-213 adds `pageVisitId` to both.

### C9. `matchAssistant` callable

- Firebase HTTPS callable named `matchAssistant` in the project AP uses (`report-service-dev` or `report-service-pro`, region `us-central1`), called through the Firebase SDK so the signed-in user's ID token is attached; unauthenticated calls are refused.
- Request: `{resourceUrl: string}`, AP's `getResourceUrl()` unchanged.
- Response: `{provider: string, intro: string | null, view: "sequence" | "activity" | "page", studentCanChooseView: boolean, forwardLogsWhileClosed: boolean, pageIds?: number[]}` for a matching enabled assistant, or `null`. `provider` (`"foreverlearning"` or `"openai"` today) is for diagnostics only; AP's behavior follows the settings, so a new provider needs no AP release.
- `forwardLogsWhileClosed` is a setting on the assistant entry: true for an assistant that reads logs between turns, even while the student has the panel closed, false where each forwarded log is a cost nobody reads (OpenAI today). AP treats a missing or non-boolean value as false. The server normalizes the URL and expands sequences; AP does neither.
- `view` is a setting on the assistant entry: what the panel shows by default, `"page"` (the current page's messages), `"activity"` (the current activity's) or `"sequence"` (the whole conversation; AP offers it only when the offering is a sequence with more than one activity, and shows `"activity"` otherwise). AP treats a missing or unknown value and a `null` result as `"page"`, so an activity with no assistant entry shows one page at a time, as today.
- `studentCanChooseView` is a setting on the assistant entry: when true, AP shows a control so the student can switch among the views that apply. AP treats a missing or non-boolean value as false.
- The view changes only what AP shows and copies. It never changes what is stored, subscribed to, sent to the backend, or used for the typing indicator, so the backend ignores it.
- The Wildfire entries (sequences 855 and 856) are seeded with `view: "page"` and `studentCanChooseView: false`.
- A call that fails (rejects) is retried twice; if it still fails, AP shows no chat for that page load (R2). AP never guesses settings after a failure.
- `pageIds` is an optional setting on the assistant entry: a non-empty array of page `id`s (numbers, from the activity JSON) on which the chat appears, for an assistant that works only on designated pages (the Wildfire simulation pages). Absent means every content page. AP treats any other value (an empty array, or one holding a non-number) as absent. The backend answers only from listed pages: it skips `log` docs from other pages without sending them to the provider, and a `user` doc from another page (which AP never writes) settles the turn with `status:"error"` and `errorCode: "PAGE_NOT_ENABLED"`. The rules do not check `pageIds`.

### C10. Compatibility

AP ignores unknown fields on any doc and unknown `kind` values, and shows unknown codes verbatim. Additions that keep these shapes need no AP change; renaming or retyping a field listed here, or a new `delivery.state`, is a contract change for both repos. Later stories extend the contract by addition: a new client-written field or kind is added to that kind's field whitelist in the rules (REPORT-216's originating interactive, reply surface and context snapshot on interactive turns, written by AP-157), and new backend fields need no rules change. The rules check fields per kind, so an addition touches one whitelist, not the rest of the chat rules.

### C11. Delivery receipts

- REPORT-213's rules let a learner create `receipt` docs (C8), and REPORT-214 relays them.
- AP writes a `receipt` doc (C4) for each step of showing a `needsReservation` reply: `reserved` first, then one of `rendered`, `stale`, `unavailable` or `unknown` (R28, R29). A reply AP never reserved can get a final receipt with no `reserved` before it: `stale` when it arrives after its page visit ended, `unknown` when its source doc carries no page visit. The backend relays these the same way. The backend relays each new receipt to ForeverLearning (`POST /v1/activity-player/sessions/{id}/delivery`, REPORT-214) with the reply's ForeverLearning request id, `component`, `step_id`, `status` and a binding of the receipt's `pageVisitId`, and writes ForeverLearning's `may_present` onto a `reserved` receipt as `mayPresent`.
- A plain message's receipt uses `component: "message"` and `stepId: ""`. Reserving again after `rendered` returns `may_present: false`, so AP reserves each reply once. A directive can be reserved only after its message receipt is `rendered` (AP-157).
- `unknown` is the right report when the panel can't tell what happened. On a reply to the student's own text or Help it never holds back ForeverLearning's event help; only an unresolved receipt for an automatic reply does (REPORT-214).
- AP-157 adds directive and tour-step receipts by addition (`component` set to the directive's id, a `stepId`, and `dismissed`), with no change to this shape. For a reply shown inside an interactive, AP-157 maps the interactive's `aiReplyStatus` to the receipt: `shown: true` is `rendered` and `shown: false` is `unavailable`; `unknown` is only for an interactive that never reports.

## Technical Notes

- **Files touched (expected):** `src/components/chat/` (`chat-sidebar.tsx`, `transport.ts`, `transport-firestore.ts`, `chat.tsx`, `chat.scss`, `use-chat.ts`, `chat-log-forwarder.ts`, `chat-eligibility.ts` and their tests), `src/firebase-db.ts` (learner path refs, Functions emulator), `src/utilities/chat-flag.ts`, a new lookup module and a new fake transport, `cypress/e2e/chat.test.ts` and its support element, `README.md`.
- **Uid source:** rules compare the path uid with `request.auth.uid`, so AP takes it from the signed-in Firebase user rather than recomputing it.
- **Callable SDK:** `firebase/compat/functions` (already in the installed `firebase` 9.8.1) gives `app.functions().httpsCallable("matchAssistant")` and `useEmulator("localhost", 5001)`.
- **Verified by a throwaway probe (firebase 9.8.1, Node, deleted after):** with `useEmulator("localhost", 5001)`, `app.functions().httpsCallable("matchAssistant")` on an app with `projectId: "report-service-dev"` posts to `/report-service-dev/us-central1/matchAssistant` with body `{"data":{"resourceUrl":...}}`; a `{"result":null}` response arrives as `data === null`. The learner parent path has an even segment count (a doc) and its `messages` collection is valid. report-service's `firebase.json` runs the Firestore emulator on 9090 and Functions on 5001, matching AP's ports.
- **Indexes:** the collection-scoped `messages` indexes in report-service's `firestore.indexes.json` already cover AP's learner and anonymous queries on the new path.
- **Coalesced logs:** the forwarder holds a log for up to 3 s (`kLogCoalesceMs`) and discards pending logs when the sink changes; with one sink per activity a held log can flush after a page change, which is why R10 fixes `pageId` at the emitting interactive.
- **Mount points:** `App` keys the activity's container by activity index (`app.tsx:561`), so `ChatSidebar` remounts on an activity change and stays mounted across content pages; it unmounts on the intro and completion pages, which ends that activity's transport until the student returns to a content page. A learner's new transport subscribes to the same offering conversation. A sequence activity change can land straight on a content page (`handleSelectActivity` resumes the saved page, `app.tsx:857-893`).
- **Handoff port:** the recovery row, `recover()` and the delivery state table come from the handoff patch (`chat.tsx`, `firestore-transport.ts`, `shared/chat-delivery.ts`), adapted: no `provider` field on the control, AP-owned notice wording (C4), and Activity Player codes (C6).

## Out of Scope

- Backend work: the rules, trigger, provider seam, assistant entries and `matchAssistant` (REPORT-213); the ForeverLearning provider, context, durable delivery and recovery processing (REPORT-214); turns started by interactives and interactive highlight targets (REPORT-216).
- Acting on highlights (highlighting a control, tours) and routing anything to interactives (AP-157).
- Showing or migrating old per-page learner conversations.
- Teacher, researcher or report views of conversations.
- Removing the old learner path from the rules (the cleanup PR after this story is released everywhere).
- ForeverLearning for anonymous runs.
- Opening the panel automatically: the student opens it with the launcher, as today (Doug, 2026-12-02); how students reach Hazbot is a design question for the 2027 cycles.
- An AP Firestore emulator setup or an automated authenticated AP test (the portal would need stubbing).

## Open Questions

<!-- Requirements-focused questions only (scope, acceptance criteria, business rules).
     Implementation questions go in implementation.md. -->

### RESOLVED: Does a reply that is not shown as a new message appear in the conversation's history?
**Context**: The Jira says a history-only or refused reply "stays in the stored conversation and is not shown as a new message", without saying whether the transcript lists it.
**Options considered**:
- A) Stored only: the panel never lists it.
- B) Listed in the transcript like any past message, never as a new arrival.

**Decision**: B (Doug, 2026-12-04): it shows in the transcript like any past message (for example after a reload) but never as a new arrival: no scroll-to, unread dot or announcement (R30). Terry confirms what `history_only` means at the Dec 7 check-in; a different answer is a one-line change.

### RESOLVED: Do anonymous docs carry `pageVisitId`?
**Context**: The Jira says every `user`, `log` and `recovery` doc carries it; today's anonymous whitelist would deny it.
**Options considered**:
- A) Learner docs only.
- B) Every doc on both paths; REPORT-213 adds it to the anonymous whitelist.

**Decision**: B (Doug, 2026-12-04), as the Jira says: one write path and one rules shape (R8, R10, C8).

### RESOLVED: Which delivery state does `DEVELOPER_OPERATION_REFUSED` map to?
**Context**: ForeverLearning returns the same 403 for a closed session and for an unknown session or request id, and the Jira says it is never worth resending.
**Options considered**:
- A) Always `closed`.
- B) Always `blocked`.
- C) Check the session first.

**Decision**: C (Doug, 2026-12-04): the backend checks `GET /v1/session/status` (REPORT-214's Jira); a closed session gives `closed` ("Start a new conversation"), and an active session or a failed check gives `blocked` ("support required"). No new states (C5).

### RESOLVED: Is the provider session per conversation?
**Context**: REPORT-213's Jira (Doug's decision 2 on ForeverLearning's Dec 4 package) puts the ForeverLearning session per student per class, shared by the class's offerings, while this spec said each conversation had its own provider session.
**Decision**: Doug, 2026-12-04: a conversation has one parent, status, delivery and cursor, and provider state follows REPORT-213: OpenAI's per conversation, the ForeverLearning session per student per class in REPORT-213's server-only learner class doc (R6, C1, C3). When that session closes, every conversation in the class gets "Start a new conversation" when next used by a typed turn (C5).

### RESOLVED: Judgment call: do learners on OpenAI activities also move to the new learner path?
**Context**: The story could have moved only ForeverLearning conversations to the new path, leaving OpenAI learners per page.
**Options considered**:
- A) Both providers use the new learner path.
- B) Only ForeverLearning uses it; OpenAI learners stay on the old per-page path.

**Decision**: A. The Jira paths section and REPORT-213 key all learner conversations on the uid to close the ownership defect for both providers, and the client does not know the provider until the lookup answers. How each provider remembers the conversation is the backend's business (C3).

### RESOLVED: Judgment call: how does `?chatDebug` choose between the dry run and the fake ForeverLearning assistant?
**Context**: The acceptance criteria say "with `?chatDebug`, a fake ForeverLearning assistant answers"; the existing Cypress tests rely on `?chatDebug=true` showing the dry-run rows.
**Options considered**:
- A) `?chatDebug=foreverlearning` selects the fake; bare or `true` keeps the dry run.
- B) Replace the dry run with the fake.
- C) A second flag, `?chatFake`.

**Decision**: A, with the value later renamed `fake` (see the Extra review). The Jira places the fake "beside `DebugTransport`", the dry run stays useful for the OpenAI prompt, and `queryValueBoolean` already treats any value but `false` as on, so existing URLs keep working.

### RESOLVED: Judgment call: does the panel stay open across page changes?
**Context**: Today the panel closes on every page change because the conversation changes with the page.
**Options considered**:
- A) Keep it open (or closed) across pages within an activity; close on an activity change.
- B) Keep closing on every page change.

**Decision**: A for the `"activity"` and `"sequence"` views, where what the panel shows does not change with the page. In the `"page"` view, the default since 2026-12-03 (Doug, goal check, now in the Jira), the panel closes on a page change as today. Focus is not moved on a page change.

### RESOLVED: Low confidence: should the panel open showing the whole activity or only the current page?
**Context**: The Jira leaves the default view to Leslie Bondaryk and the Wildfire PIs. It was asked on 2026-11-30 ([Slack](https://concord-consortium.slack.com/archives/C0BBR9FES5A/p1796074348235439)). The 2026-12-01 #drk12-island replies made Wildfire per page, where there is only one view.
**Options considered**:
- A) Whole activity, with the filter to narrow it.
- B) Current page, with the control to widen it.

**Decision**: Superseded (Doug, 2026-12-03, after his 1:1 with Leslie Bondaryk): the initial view is the assistant entry's `view` (C9), and `studentCanChooseView` adds a control; the Wildfire entries use `"page"` with no control. A missing value or no match means `"page"` (Doug, 2026-12-03 goal check, in the Jira), so the OpenAI chat looks and behaves as today.

### RESOLVED: How is a learner's conversation stored, and what does the panel show?
**Context**: The Jira stores learner conversations per activity. On 2026-12-01 Amy Pallant and Hee-Sun Lee answered Leslie Bondaryk that the Wildfire Hazbot is task (page) oriented, and that flood may be more holistic.
**Options considered**:
- A) Scope is a setting on the assistant entry, returned by `matchAssistant`, with a per-page learner path beside the per-activity one.
- B) Per page for everyone.
- C) Per activity, with the panel defaulting to the page view.

**Decision**: A on 2026-12-02, replaced on 2026-12-03 (Doug, after his 1:1 with Leslie Bondaryk): what the tutor remembers is ForeverLearning's business, not ours, so storage no longer follows memory. A learner has one conversation per student per offering (C1), and how much of it the panel shows is the assistant's `view` and `studentCanChooseView` (C9). This removed the per-activity and per-page learner paths, `scope`, and the fake's `chatScope` (its replacement `chatView` was removed later the same day, when the fake was cut back to what testing needs); ForeverLearning's session is per student per class, shared by the class's offerings (Doug, 2026-12-04; see "Is the provider session per conversation?").

### RESOLVED: Does the chat appear only on designated pages?
**Context**: Hee-Sun Lee (2026-12-01): the Wildfire Hazbot "will work within the designated simulation pages only for now." Pages have no authored chat setting, and the assistant entry already decides the provider.
**Options considered**:
- A) An optional `pageIds` list on the assistant entry, returned by `matchAssistant`; AP shows the panel only on listed pages and the backend answers only from them.
- B) Defer to a later story and show the chat on every page of the test copies.
- C) Show the chat only on pages with a simulation interactive.

**Decision**: A (Doug, 2026-12-02). Provider-neutral, no authoring change, and absent means today's behavior. C is a Wildfire-specific rule.

### RESOLVED: Does a learner's transport live across activity changes?
**Context**: With one conversation per offering, a sequence's activities share a conversation, but `App` keys the activity's container by activity (`app.tsx:561`), so `ChatSidebar` and its transport remount on an activity change.
**Options considered**:
- A) Keep the remount: the next activity's panel builds a new transport on the same offering path and starts closed, in the initial view.
- B) Move `ChatSidebar` out of the keyed container so one transport and the open panel survive an activity change.

**Decision**: A (decided for the 2026-12-03 contract change). The stored conversation is the same either way, and the lookup is cached per resource URL, so the cost is one re-subscription. `ChatSidebar` already unmounts on intro and completion pages, so B would not give one unbroken transport, and moving it out of the activity container changes the layout code that `fullWidth` relies on. A coalesced log held at the moment of the change is discarded, as it is today when the panel unmounts.

### RESOLVED: Low confidence: what should the panel do when the lookup fails?
**Context**: R2 treats a failed `matchAssistant` call like no match. On a ForeverLearning activity the server still routes turns to ForeverLearning, so only the client behaviors differ (logs while closed, the intro), while the recovery row still follows `delivery`.
**Options considered**:
- A) Treat a failure as no match, with a console warning.
- B) Retry with backoff before falling back.
- C) Hide the chat on failure.

**Decision**: A (resolved without needing a decision). The likely failures are the callable not yet deployed to the project (`not-found`), a network error, or an expired session, none of which a retry within the page load fixes reliably. The server routes every turn by the activity regardless (REPORT-214 refuses ForeverLearning per turn when nothing matches and uses it when something does), so a failure loses only the intro and forwarding while closed; hiding the chat (C) would remove a working tutor over a cosmetic difference. Superseded on 2026-12-02: once the lookup also decided the pages the chat appears on, a failure was no longer cosmetic, and Doug chose retry then hide (see the Extra review).

### RESOLVED: Low confidence: are the backend `errorCode` values in C6 the right set for REPORT-213?
**Context**: Today's backend writes only a diagnostic `error` string. C6 names four backend codes so REPORT-213 has a target; AP shows any code, so the list affects only consistency, not AP behavior.
**Options considered**:
- A) Keep C6's list as the initial set, owned by REPORT-213 from here on.
- B) Leave the backend codes entirely to REPORT-213 and keep only the format rule in the contract.

**Decision**: A, revised against the drain's actual failure sources (resolved without needing a decision): `fetch-activity.ts` throws for the URL, host, size, status and JSON checks (`ACTIVITY_FETCH_FAILED`), `drain.ts:91` for an unknown page (`PAGE_NOT_FOUND`), the OpenAI call can fail (`PROVIDER_ERROR`), and `drain.ts:360` for the turn limit (`INTERNAL_ERROR`). A separate code for a skipped unit was dropped: whether a unit was skipped is internal, and the cause is what a student or support person can act on. AP shows any code, so REPORT-213 may extend the list without an AP change (C10).

## Self-Review

Roles: Senior Engineer, Contract consumer (the REPORT-213 and REPORT-214 engineer), Security Engineer, QA Engineer, WCAG Accessibility Expert, Student, DevOps Engineer. A second pass added Product Manager (fidelity to the Jira story). Each finding below was checked against the code or the handoff before being recorded, and fixed in place.

### Contract consumer

#### RESOLVED: C5 said the backend rejects messages written during a failure
The handoff's drain returns early while a `delivery` exists (`prepareRecovery` with no control, patch `drain.ts` +78) and drains queued work after recovery; nothing is rejected. C5 now says newer docs stay queued and are drained in order after the delivery is resolved.

### Student

#### RESOLVED: the composer was disabled during every ForeverLearning turn
R19 disabled the composer whenever `delivery` existed, and the backend holds an in-flight `unknown` delivery for every turn (`recordPendingDelivery`), so students could never type ahead, unlike today (`chat.tsx:264`, disabled only while sending). Since queued messages are drained after the turn (C5), R19 now disables the composer only while the recovery row shows.

### Senior Engineer

#### RESOLVED: a page change can switch the layout
`fullWidth` is computed per page (`app.tsx:548`) and today's close effect depends on it (`chat-sidebar.tsx:128`). R11 now keeps the panel's state across a layout switch within the activity.

#### RESOLVED: unknown delivery notice values had no defined display
C10 lets the backend add values (the handoff already writes a `rejected` resolution, patch `drain.ts` +136). R17 now shows a generic notice for unknown values.

#### RESOLVED: Background cited the wrong `ensureParent` lines
`ensureParent` and its comment are `transport-firestore.ts:278-320` (the Jira's range); the Background said 276-317. Corrected.

#### RESOLVED: R11 did not say what `pageIds` does to an open panel
R11 keeps the open state across pages, but the plan unmounts the panel on a page outside `pageIds` (implementation, sidebar step), so it comes back closed and in the initial view. R11 now says so, matching R2.

#### RESOLVED: the C4 tightening item misdescribed id-less activities
It said an id-less activity takes the dry run today (`chat-sidebar.tsx:59`); the bundled samples have an `activityUrl` (the sample name, `lara-api.ts:6-15`), so today they take the live transport under a `url-` hash id (`chat-sidebar.tsx:55-56`). The context line is corrected; the decision is unchanged.

### Security Engineer

#### RESOLVED: backend strings had no rendering rule
The intro arrives from a callable and highlight labels from the provider; R3 now requires that no backend string is rendered as HTML (today's bubbles already render React text, `chat.tsx:233`); reply text renders paired `**` as bold (`text_bold`, 2026-12-04).

### QA Engineer

#### RESOLVED: the hand check could not run on the story's day
REPORT-213 is scheduled the day after AP-156, so its emulator rules do not exist when AP-156 is built. R27 now says when the hand checks run.

### WCAG Accessibility Expert

#### RESOLVED: divider semantics and filter state were not testable
R24 allowed "headings or separators"; separators are not reliably reached in browse mode, so dividers are headings. The filter must also expose its state.

### DevOps Engineer

#### RESOLVED: the anonymous `pageId` change looked like it needed a rules change
Today's whitelist (`firestore.rules:208-212` in report-service) already includes `pageId` for both kinds, so the anonymous change ships independently of REPORT-213. R8 and C8 say so. Superseded in part (Doug, 2026-12-04): anonymous `user` and `log` docs now also carry `pageVisitId`, which REPORT-213 adds to the anonymous whitelist.

### Contract consumer (second pass)

#### RESOLVED: C6 named only `FAKE_ERROR` for the fake
The fake's `failed`, `blocked` and `closed` states use `FAKE_TURN_FAILED`, `FAKE_IDEMPOTENCY_CONFLICT` and `FAKE_SESSION_ENDED` (implementation, `kFakeCodes`). C6's fake row now covers them; nothing REPORT-213 writes changes.

### QA Engineer (second pass)

#### RESOLVED: R27 tested log forwarding "for each provider"
R2 and R14 key forwarding on `forwardLogsWhileClosed`, never on `provider`, and the sidebar tests already vary the flag. R27 now says `forwardLogsWhileClosed` true and false.

### WCAG Accessibility Expert (second pass)

#### RESOLVED: focus is lost when the recovery row appears or clears
Pressing "Continue conversation" (or any action) removes the focused button with the row (R20), which drops focus to the document body; the row also disables the composer (R19), so a student typing when it appears loses the focused input. Nothing in R19, R20 or R24 says where focus goes, and the panel's only focus rules are on open, close and send (`chat.tsx:150-160`, `chat-sidebar.tsx:134-141`).
- A) When the row clears, return focus to the composer; when it appears while the composer has focus, move focus to the action button (or the row, for `blocked`).
- B) Leave focus unspecified; the polite status region (R24) still announces the state.

**Decision**: Doug, 2026-12-02, after checking the WCAG guidance: the row's appearing does not move focus (4.1.3: a status message is announced without a change of context); the composer is `aria-disabled` rather than `disabled` while the row shows, so a focused composer keeps focus; when the row clears after an action, focus returns to the composer (W3C's "focus placed" guidance: never let focus fall to the body). R19 and R24 say so.

### Product Manager

#### RESOLVED: R13 ships a placeholder default view where the Jira asks for the PIs' choice before release
The Jira acceptance criterion says the default view is "set to Leslie and the PIs' choice before release"; R13 ships `"activity"` and moves the choice to "before a per-activity assistant is used with students" (Open Questions, the default view item). The reasoning holds (Wildfire is per page, where there is one view), but the spec and the story disagree.
- A) Keep R13 and update the Jira criterion to match.
- B) Get Leslie's and the PIs' answer before release, as the Jira says.

**Decision**: A, widened (Doug, 2026-12-02): the Jira acceptance criteria and implementation notes were updated to match the spec on all five points that had drifted (conversation scope, designated pages, the default view, log forwarding as an assistant setting, and `?chatDebug=fake`), plus the lookup retry and the recovery-row focus rule. Superseded for the default view (Doug, 2026-12-03, goal check): a missing `view` or no match now means `"page"` (R13, C9), and that is what the Jira says.

#### RESOLVED: C7 sets a rule for AP-157 that this story does not need
C7's last sentences (stored `targetId`s may be stale after a reload, and a consumer that acts on targets must treat an unknown one as absent) are about AP-157 and REPORT-216 behavior; AP-156 ignores `interactiveId` and `targetId`, and the Jira asks only for label-only highlights "until REPORT-216 adds interactive targets".
- A) Keep the field names in C7 (so the shape extends without a rename) and move the staleness rule to AP-157's spec.
- B) Keep C7 as written.

**Decision**: B, reworded (Doug, 2026-12-02): C7 is where REPORT-216 and AP-157 will look first, and neither has a spec yet, so the note stays there, marked as guidance for the stories that act on targets rather than an AP-156 requirement.

## Extra review (before the squash)

Four rounds, each checked against the code: downstream consumer (REPORT-213, and REPORT-214 and REPORT-216 extending the contract), API flexibility (no narrowing to Wildfire or ForeverLearning), decision fidelity, and a fresh-eyes code check. Fixed in place: provider state is barred from the parent (C3, matching REPORT-213's server-only session doc and OpenAI ids); the trigger re-firing on the backend's own `recovery` and `delivery` updates (C4); how later stories extend the contract (C10). The fresh-eyes round corrected six Background citations: the `chat-eligibility.ts` line ranges, what `{source}` is (C1, the same value as answers docs, no change to the path), log billing, the drain's write lines, and the job executor's exact `emulator=true` check. The 2026-12-01 #drk12-island replies reopened per-activity storage; Doug chose a per-assistant scope (see Open Questions; replaced on 2026-12-03 by one conversation per offering and the `view` setting), and limiting the chat to designated pages adds `pageIds` to C9 and `PAGE_NOT_ENABLED` to C6. C7 notes that a stored `targetId` may be stale after a reload. The items below change the contract or touch a settled decision, so they wait for Doug.

### Downstream consumer

#### RESOLVED: Tighten three C4 field definitions for the rules and REPORT-216
REPORT-213 writes per-kind rules from C4, and REPORT-216 adds "a reply-to marker on assistant reply docs". Three definitions are looser than the rules and that marker need: `assistant.sourceMessageId` is optional, but it is exactly the reply-to marker REPORT-216 routes by, and the backend always knows it; `user.activityId` is "number or string", but `Activity.id` is `number | null` (`src/types.ts:182`) and an id-less activity has no use on a live path (today it falls back to a `url-` hash id, `chat-sidebar.tsx:55-56`, and C1 gives it the dry run); and `recovery.recoveryId` has no bound, while the handoff's rule caps it at 80 characters (`validChatRecovery`).
**Options considered**:
- A) Make `sourceMessageId` required on every `assistant` doc (the id of the last source doc answered, REPORT-216's reply-to marker), type `activityId` as a number equal to the path's `{activityId}`, and cap `recoveryId` at 80 characters.
- B) Leave C4 as written and let REPORT-213 choose.

**Decision**: A (Doug, 2026-12-02). C3's `delivery.id` gets the same 80-character cap so a valid control always fits. The live path now requires a numeric `activity.id`, which removes the sidebar's URL-hash fallback id.

### API flexibility

#### RESOLVED: Should AP branch on the provider's name?
R2 and R14 make "ForeverLearning panel" behavior (logs forwarded while closed) depend on `matchAssistant` returning `provider: "foreverlearning"`. A third provider, or the AI server answering the same lookup, would then need an AP release to get the same behavior, and OpenAI could never opt in. The behavior is a property of the assistant (does it bill per log, does it want logs between turns), not of the vendor.
**Options considered**:
- A) `matchAssistant` returns `{provider, intro, forwardLogsWhileClosed}` (a boolean set from the assistant entry); AP keys log forwarding on the flag and never on `provider`, which stays for display and diagnostics. R2, R14, R22 and C9 say "an assistant that forwards logs while closed" instead of "a ForeverLearning panel".
- B) Keep `{provider, intro}` and branch on `provider === "foreverlearning"`, as the Jira states the callable.

**Decision**: A (Doug, 2026-12-02). Consistent with `pageIds` and `view`: behavior is an assistant setting, so a renamed vendor (Leslie now calls the system CogOS) or a third provider needs no AP release.

#### RESOLVED: Provider-neutral delivery codes
C6's backend codes `FL_REQUEST_PENDING` and `FL_DELIVERY_UNCONFIRMED` (taken from the handoff) describe the delivery mechanism, not ForeverLearning; a third provider using durable delivery would either reuse an `FL_` name or add a synonym. Codes are display-only in AP (C6), so renaming costs nothing in AP.
**Options considered**:
- A) `REQUEST_PENDING` and `DELIVERY_UNCONFIRMED`; provider-issued codes pass through under the provider's own names.
- B) Keep the handoff's `FL_` names.

**Decision**: A (Doug, 2026-12-02). REPORT-214 uses these names when it ports the handoff's delivery code; codes ForeverLearning issues itself pass through unchanged.

#### RESOLVED: Name the fake assistant's parameter for what it is
R21 used `?chatDebug=foreverlearning`. The fake exercises contract features (highlights, codes, delivery states) that no provider name describes, and the Jira's acceptance criterion says simply "with `?chatDebug`". The existing Cypress tests use `?chatDebug=true` for the dry run (`cypress/e2e/chat.test.ts:19-20`).
**Options considered**:
- A) `?chatDebug=fake` ("the fake assistant"), with the fake named `FakeAssistantTransport`.
- B) Keep `?chatDebug=foreverlearning`.
- C) Make bare `?chatDebug` and `?chatDebug=true` the fake and move the dry run to `?chatDebug=dry-run`, updating the existing Cypress tests.

**Decision**: A (Doug, 2026-12-02). The fake stands in for the backend rather than one vendor, and bare `?chatDebug` and `?chatDebug=true` keep the dry run, so no existing URL or test changes.

### Contract consumer (REPORT-213)

#### RESOLVED: a `log` doc carried no host for routing
REPORT-213 routes a conversation to its assistant entry by authoring host plus activity id, and only `user` docs carried `activityUrl`; with `forwardLogsWhileClosed`, logs usually arrive first, so the backend would guess the host from `AUTHORING_HOST` (staging on `report-service-dev`) and misroute Wildfire's production activities.
**Decision**: A (Doug, 2026-12-02, at REPORT-213's question): every `log` doc carries `activityUrl` (`getResourceUrl()`), on every path; REPORT-213 requires it on learner `user` and `log` docs, and the anonymous whitelist already allows it (`firestore.rules:208-212`).

### Decision fidelity

#### RESOLVED: A failed lookup falls back to the default tutor, while the AI server design says chat hides itself
Stage 2 resolved a failed `matchAssistant` call as "no match" (R2): the panel stays, with the default tutor's client behavior. Doug's AI server decision of 2026-11-24 reads "Operations: email alarms, and failing safe so chat hides itself". That decision was made for the AI server, where a failed join means no tutor at all; here the lookup only selects client behavior and every turn is still routed by report-service, so hiding would remove a working tutor. Since 2026-12-02 the lookup also decides the pages the chat appears on, so falling back after a failure shows chat on pages the assistant does not cover.
**Options considered**:
- A) Keep R2's fallback, and record that design section 2's "chat hides itself" applies when the backend cannot answer turns, not to the lookup.
- B) Hide the chat when the lookup fails.
- C) Retry the lookup a few times with backoff, then hide the chat for that page load.

**Decision**: C (Doug, 2026-12-02). With `pageIds` (and later `view`) the fallback no longer fails safe; two short retries cover transient network errors, and the result is cached per URL, so a page load retries and hides once. A lasting failure also hides the chat on OpenAI-only activities, where report-service is then likely failing turns too.
