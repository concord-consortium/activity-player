# Add (LM) tag to name when running activity from Learner Mode

**Jira**: https://concord-consortium.atlassian.net/browse/AP-159
**Repo**: https://github.com/concord-consortium/activity-player
**Implementation Spec**: [implementation.md](implementation.md)
**Status**: **In Development**

## Overview

A teacher who runs an assigned activity from the portal's Learner Mode sees their name with an "(LM)" tag in the Activity Player's top right corner and in its inactivity warning, so they know they are working as a learner and not in their teacher account. Teacher previews and the teacher edition are unchanged.

## Project Owner Overview

Learner Mode (part of the Adult Learners epic, RIGSE-376) lets a teacher switch into a linked learner account and run assignments the way a student does. The learner account copies the teacher's first and last name, so inside the Activity Player it looks exactly like the teacher's own account. The portal already marks that account with "(LM)" wherever it lists students; the Activity Player is the one place a teacher in Learner Mode still sees a bare name.

This story adds the same "(LM)" tag next to the name in the Activity Player header, and in the warning shown before an idle session expires, when the run belongs to a Learner Mode account. A teacher previewing an activity or opening the teacher edition keeps seeing what they see today, because neither is a Learner Mode run. Nothing about how work is saved, logged or reported changes; filtering Learner Mode work out of reports is a separate story (REPORT-219).

## Background

**How a Learner Mode account is identified.** The portal creates the learner account with `Portal::Student.create!(user: learner_user, is_teacher_preview_student: true)`, copying the teacher's first and last name (`rails/app/models/portal/teacher.rb`, `create_teacher_preview_student_user!`). Report-service keys its `student_user_type` column (`teacher_learner` / `student`, REPORT-210, merge `8ce9c94b`) on the same `portal_students.is_teacher_preview_student` flag.

**What the Activity Player already receives.** A Learner Mode run is an ordinary learner launch: the portal JWT has `user_type: "learner"`, and `fetchPortalData` (`src/portal-api.ts`) fetches the class info from the JWT's `class_info_url`, the portal's `GET api/v1/classes/:id`. Since RIGSE-380 (portal commit `865c0caed`, first shipped in portal v2.32.0) each entry in that response's `students` array carries `is_teacher_preview_student`. Today `fetchPortalData` finds the launching student in that list by `uid` to get `fullName`, and ignores the flag. The portal's production and staging home pages both report v2.33.0 (checked 2026-12-22), so the flag is live wherever the Activity Player is launched from. No change is needed in any other repo.

**How the name is shown today.** `App` (`src/components/app.tsx`) keeps `state.username`, initialized to `kAnonymousUserName` ("Anonymous"). A throwaway test against the real `componentDidMount` confirmed the three launch paths:

| Launch | Token | `state.username` |
|---|---|---|
| Assigned run (student, or teacher in Learner Mode) | learner portal JWT | the student's `fullName` from class info |
| Teacher edition or preview from the portal | none (portal adds `domain` / `domain_uid` only) | "Anonymous" |
| Teacher edition from the class dashboard (OAuth) | teacher portal JWT | "Teacher" |

The portal's teacher Preview link goes through `ExternalActivitiesController#show`, which redirects to the activity's launch URL with `domain` and `domain_uid` and no token, so it lands on the "Anonymous" path. The teacher edition link (`make-teacher-edition-links.ts`) does the same with `mode=teacher-edition`.

`state.username` is rendered by `AccountOwner` inside `Header` (`src/components/activity-header/`), which appears both in the activity view and on the sequence introduction page. The same string is also passed to the logger (`Logger.initializeLogger({ username })`) and to `IdleWarning`'s "<name>, your session is about to expire" heading.

**The portal's own tag.** The portal renders a Learner Mode name with `StudentName` (`rails/react-components/src/library/components/common/student-name.tsx`): the name, a space, then `(<abbr title="Learner Mode user">LM</abbr>)`.

## Requirements

- When the launching learner's class info entry has `is_teacher_preview_student: true`, the name in the header's top right corner reads "<full name> (LM)".
- The tag matches the portal's: "LM" in parentheses after a space, with "LM" marked up as an abbreviation titled "Learner Mode user".
- The tag appears in every header that shows the name: the activity view and the sequence introduction page.
- The inactivity warning's heading reads "<full name> (LM), your session is about to expire." for a Learner Mode run, with the same tag markup, and is unchanged otherwise.
- A learner whose class info entry has `is_teacher_preview_student` false or missing sees their name with no tag.
- A teacher who previews an activity from the portal still sees "Anonymous", with no tag.
- A teacher who opens the teacher edition still sees the name they see today ("Anonymous" from the portal, "Teacher" from the class dashboard), with no tag.
- The tag is display only: the username given to the logger, and everything saved for the run, are unchanged for a Learner Mode run.
- Each acceptance criterion is covered by a test that fails if the change it guards is reverted:
  - AC1 (Learner Mode run shows the tag): fails if the flag is not read from class info, or if the header does not render the tag for it.
  - AC2 (teacher preview shows "Anonymous"): fails if the tag is rendered on a run with no portal data.
  - AC3 (teacher edition shows "Anonymous"): fails if teacher edition mode shows the tag or a name other than "Anonymous" on a portal launch, or shows the tag on the class dashboard's teacher-token launch (which keeps "Teacher").
  - AC4 (the inactivity warning shows the tag): fails if the warning's heading drops the tag for a Learner Mode run, shows it for anyone else, or `App` does not pass the flag to the warning.
- The tests that read the flag from class info use a class with more than one student, the flag set on only one, and launch as each: the flagged student is marked and the other is not. A fixture with one student, or with the flag on every student, cannot tell "the launching student's flag" from "any student's flag".
- A test fails if a Learner Mode launch logs any username other than the bare full name.

## Technical Notes

- Source of the flag: `RawUser` in `src/portal-api.ts` describes class info students and lacks `is_teacher_preview_student`; `fetchPortalData` already selects the launching student by `portalJWT.uid`.
- Display: `AccountOwner` renders `userName` in `.account-owner-name`. `Header` is used by `App.renderActivity` and by `SequenceIntroduction`.
- Logging: `Logger.initializeLogger` takes `newState.username || this.state.username` for a learner (a throwaway test confirmed a learner launch logs the bare `fullName`), so the tag must not be folded into the `username` string.
- Test harnesses: `src/components/app-auth.test.tsx` mocks `fetchPortalJWT` / `fetchPortalData` and shallow-mounts `App` through `componentDidMount`; `account-owner.test.tsx` and `header.test.tsx` mount the header pieces.
- Portal dependency: `is_teacher_preview_student` in `GET api/v1/classes/:id`, portal v2.32.0 or later. An older portal omits it, which reads as no tag.

## Out of Scope

- Any change to the portal, report-service or other repos.
- Filtering Learner Mode work out of reports (REPORT-219).
- Changing the names shown for teacher preview or teacher edition, including the class dashboard's "Teacher".
- The username sent to the logger and any saved data.
- Tagging the name anywhere other than the header and the inactivity warning.

## Open Questions

### RESOLVED: Judgment call: How should the tag look?
**Context**: The Jira story says "(LM) tag" without a format.
**Options considered**:
- A) Match the portal's `StudentName`: "Name (LM)" with `<abbr title="Learner Mode user">`.
- B) Plain text "Name (LM)".
- C) A styled badge.

**Decision**: A. The portal is where teachers learn what "(LM)" means, so the same text and tooltip keeps the two consistent; B loses the tooltip, C invents a design nobody asked for.

### RESOLVED: Judgment call: Does the sequence introduction page's header count as "the top right corner"?
**Context**: The sequence introduction page renders the same `Header` with the same name.
**Options considered**:
- A) Yes, tag the name in both headers.
- B) Only the activity view's header.

**Decision**: A. It is the same corner of the same header component; showing the tag on one page and not the next would look like a bug.

### RESOLVED: Judgment call: Is the tag part of the username string or a separate flag?
**Context**: `state.username` also feeds the logger and the idle warning.
**Options considered**:
- A) A separate flag, rendered next to the name by the header.
- B) Append " (LM)" to `state.username`.

**Decision**: A. B would change the username in every logged event for Learner Mode runs, which the story does not ask for and which researchers read.

### RESOLVED: Low confidence: AC3 says the teacher edition "still sees anonymous", but the class dashboard's teacher edition shows "Teacher"
**Context**: A teacher edition opened from the portal shows "Anonymous"; one opened from the class dashboard with a teacher token shows "Teacher" (confirmed by a throwaway test).
**Options considered**:
- A) Read AC2 and AC3 as "unchanged, and no (LM) tag": the dashboard path keeps "Teacher".
- B) Change the dashboard path to "Anonymous" too.

**Decision**: A. The criteria guard against the tag leaking into non-Learner Mode views; nothing in the story asks to rename the dashboard path, and "still sees" describes today's behavior.

### RESOLVED: Low confidence: Should the idle warning also show the tag?
**Context**: `IdleWarning` greets the learner as "<name>, your session is about to expire." The story names only the top right corner.
**Options considered**:
- A) No: header only, as the story says.
- B) Yes: "<name> (LM), your session is about to expire."

**Decision**: B, Doug's choice (2026-12-22), over a recommendation of A, and added to the Jira story as its fourth acceptance criterion. The warning's heading carries the tag, using the same markup as the header's.

## Self-Review

Roles: Senior Engineer, QA Engineer, Teacher, Education Researcher, WCAG Accessibility Expert. Each finding below was checked against the code before being recorded.

### QA Engineer

#### RESOLVED: The class dashboard's "Teacher" path had a requirement but no test
The requirements keep the dashboard teacher edition at "Teacher" with no tag, but the AC3 test only named the portal launch. The teacher-token branch of `componentDidMount` is separate code (`portalJWT.user_type === "teacher"`), so a tag leaking there would not be caught. Fixed in place: the AC3 test now covers both teacher edition launches.

#### RESOLVED: A single-student fixture cannot catch reading the wrong student's flag
`fetchPortalData` selects the launching student from the whole class list by `uid`. A fixture where the class has one student, or every student is flagged, passes even if the flag were read with `students.some(...)` across the class. Fixed in place: the AC1 test uses a mixed class and launches as each student.

### Cross-reference (stage 8)

#### RESOLVED: "Logged username unchanged" had no test
Every other requirement had a named test; this one held only because the plan does not touch `username`. Resolved by recommendation: an App test asserts a Learner Mode launch logs the bare full name, and fails if " (LM)" is appended to the username (checked in a throwaway run).

#### RESOLVED: The mixed-class requirement named "the AC1 test", but the plan puts it in the `fetchPortalData` tests
The App-level AC1 test mocks `fetchPortalData`, so it cannot see the class list; the mixed class belongs where the flag is read. Resolved by recommendation: the requirement now names the tests that read the flag from class info.
