# The account name and Learner Mode

Which name the Activity Player shows for each kind of launch, and how it marks a teacher's Learner Mode account. Learner Mode is the portal's way for a teacher to switch into a linked learner account and run assignments as a student does. That account copies the teacher's first and last name, so without a mark it looks exactly like the teacher's own account.

## Which name is shown

`App` keeps the name in `state.username`, which starts as "Anonymous" (`kAnonymousUserName`). `componentDidMount` sets it from the launch:

| Launch | Token | Name |
|---|---|---|
| Assigned run (a student, or a teacher in Learner Mode) | learner portal JWT | the student's full name from class info |
| Preview or teacher edition from the portal | none (the portal adds only `domain` and `domain_uid`) | "Anonymous" |
| Teacher edition from the class dashboard (OAuth) | teacher portal JWT | "Teacher" |

The name appears in three places: `AccountOwner`, in both the activity header and the sequence introduction page's header, and the heading of `IdleWarning` ("<name>, your session is about to expire."). For a learner launch, the same string goes to `Logger.initializeLogger` as the logged username. The other two launches log the teacher as `<uid>@<portal hostname>` (`getLoggingTeacherUsername`), from `domain_uid` and `domain` or from the teacher JWT, so the shown "Anonymous" or "Teacher" does not find their logged events.

## The (LM) tag

- **Where the flag comes from.** Each student in the portal's class info (`GET api/v1/classes/:id`, the portal JWT's `class_info_url`) carries `is_teacher_preview_student`, from portal v2.32.0. `getClassInfo` reads it into a boolean, the one place it is normalized, and `fetchPortalData` copies the launching student's value onto `IPortalData.isTeacherPreviewStudent`. An older portal sends no field, which reads as no tag. Report-service's `student_user_type` (`teacher_learner`) keys on the same portal flag.
- **Where it is shown.** `App` reads the flag from `state.portalData` in render rather than keeping a copy in state, and passes it to both headers and the idle warning. Preview and teacher edition launches have no learner portal data, so they never show the tag.
- **What it looks like.** `LearnerModeTag` renders the portal's own markup from its `StudentName` component: a space, then `(<abbr title="Learner Mode user">LM</abbr>)`. Teachers learn what "(LM)" means in the portal, so the Activity Player matches it. The visible "(LM)" is the cue: Chromium's accessibility tree names the account with it, and the `title` is a tooltip that keyboard users cannot reach. Spoken output has not been checked in a screen reader.
- **Display only.** The tag is a separate flag, not part of `state.username`. Folding it into the name would change the username in every logged event for a Learner Mode run, which researchers read, and nothing saved for the run differs from a student's.

## Testing

- `app-auth.test.tsx` ("App header name") drives the real `componentDidMount` for each launch above and checks the name and flag that `App` passes to `Header`, `SequenceIntroduction` and `IdleWarning`, plus the logged username.
- The `fetchPortalData` tests in `portal-api.test.ts` launch as each student of a class where only one is flagged and one sends no field. A class with one student, or with every student flagged, cannot tell the launching student's flag from any student's.
- The component tests assert the heading's text content, not `getByRole("heading", { name })`. Chromium names the idle warning heading "<name> (LM), your session is about to expire.", but jsdom's `dom-accessibility-api` substitutes the `abbr`'s title and computes "<name> ( Learner Mode user ), …", so a name assertion fails on correct code.
- To see the tag in a browser without a portal account, run the dev server and launch with `?activity=sample-activity-1&token=fake-token&domain=https://fake-portal.test/&emulator=true&enableFirestorePersistence=true&clearFirestorePersistence=true&__skipGetApRun=true` from Playwright, with routes that answer:
  - the portal's `api/v1/jwt/portal`, `api/v1/classes/1` (set `is_teacher_preview_student` on the launching student), `api/v1/offerings/` and `api/v1/jwt/firebase`, with unsigned JWTs and CORS headers;
  - Firebase Auth's `accounts:signInWithCustomToken` and `accounts:lookup` on `identitytoolkit.googleapis.com`.

  Abort other cross-origin requests that are not GETs, so no log events or analytics leave the browser. For the idle warning, call `page.clock.install()` before loading and `page.clock.fastForward("21:00")` after.
