# Implementation Plan: Add (LM) tag to name when running activity from Learner Mode

**Jira**: https://concord-consortium.atlassian.net/browse/AP-159
**Requirements Spec**: [requirements.md](requirements.md)
**Status**: **In Development**

## Implementation Plan

### Read the Learner Mode flag from the portal's class info

**Summary**: Carry the launching student's `is_teacher_preview_student` from the class info `fetchPortalData` already fetches onto `IPortalData`, so the rest of the app can read it from the portal data it already holds. Nothing renders it yet, so this step changes no behavior.

**Files affected**:
- `src/portal-api.ts`: a `RawStudent` type for class info students, `isTeacherPreviewStudent` on `StudentUser`, and the flag on the returned portal data.
- `src/portal-types.ts`: optional `isTeacherPreviewStudent` on `IPortalData`.
- `src/portal-api.test.ts`: `fetchPortalData` tests.

**Estimated diff size**: ~65 lines (most of it the test; measured on a throwaway build of this step).

`src/portal-api.ts`, types. Teachers in class info carry no such field, so the flag goes on a student-only type rather than on `RawUser`:

```ts
interface RawStudent extends RawUser {
  is_teacher_preview_student?: boolean;
}

export interface RawClassInfo {
  // ...unchanged fields...
  teachers: RawUser[];
  students: RawStudent[];
  offerings: IOffering[];
}

interface StudentUser extends User {
  type: "student";
  isTeacherPreviewStudent: boolean;
}
```

`getClassInfo`, in the `students` map, beside `fullName`:

```ts
              fullName,
              isTeacherPreviewStudent: !!rawStudent.is_teacher_preview_student,
```

`fetchPortalData`, replacing the `fullName` lookup:

```ts
  const student = classInfo.students.find(s => s.id.toString() === portalJWT.uid.toString());
  const fullName = student?.fullName;
```

and in `rawPortalData`, after `fullName,`:

```ts
    isTeacherPreviewStudent: student?.isTeacherPreviewStudent,
```

`getClassInfo` is the one place the portal's field is normalized to a boolean. `fetchPortalData` passes the student's value through, so a launching student missing from the list leaves the flag `undefined`, as it leaves `fullName`; `App` turns that into `false`.

`src/portal-types.ts`, in `IPortalData` after `fullName?: string;`:

```ts
  // The launching student is a teacher's Learner Mode account.
  isTeacherPreviewStudent?: boolean;
```

Optional, like `fullName`, so the existing `type: "authenticated"` fixtures across the tests compile unchanged and read as "not Learner Mode".

`src/portal-api.test.ts`: the file's `superagent` mock returns one `mockRequest` for every `get`; the new tests answer `end` by the URL of the latest `get` call, so the three requests `fetchPortalData` makes (class info, offering, Firebase JWT) each get their own body. A throwaway run of exactly this harness against the current `fetchPortalData` resolved `fullName` and showed the three URLs in that order.

```ts
describe("fetchPortalData", () => {
  const classInfoUrl = "https://portal/api/v1/classes/1";
  const classInfo = {
    id: 1, uri: classInfoUrl, name: "Class", state: "MA", class_hash: "hash", teachers: [], offerings: [],
    students: [
      { id: "https://portal/users/7", first_name: "Pat", last_name: "Teacher", is_teacher_preview_student: true },
      { id: "https://portal/users/8", first_name: "Sam", last_name: "Student", is_teacher_preview_student: false },
      { id: "https://portal/users/9", first_name: "Old", last_name: "Portal" }
    ]
  };
  const firebaseToken = jwt.sign({ returnUrl: "https://portal/learners/5",
    claims: { user_type: "learner", platform_id: "https://portal", platform_user_id: 7 } }, "secret");
  const launchAs = (uid: number) => fetchPortalData("raw-portal-jwt", {
    uid, user_type: "learner", domain: "https://portal/", class_info_url: classInfoUrl, offering_id: 3
  } as PortalJWT);

  beforeEach(() => {
    setQueryValue("domain", "https://portal/");
    mockRequest.end.mockImplementation((cb: any) => {
      const calls = (superagent.get as jest.Mock).mock.calls;
      const url = calls[calls.length - 1][0];
      if (url === classInfoUrl) cb(null, { body: classInfo });
      else if (url.includes("/api/v1/offerings/")) cb(null, { body: { id: 3, activity_url: "https://authoring/1", rubric_url: "", locked: false, students: [] } });
      else cb(null, { body: { token: firebaseToken } });
    });
  });
  afterEach(() => window.history.replaceState(null, "", "/"));

  it("marks a launch by a teacher's Learner Mode account", async () => {
    const portalData = await launchAs(7);
    expect(portalData.fullName).toBe("Pat Teacher");
    expect(portalData.isTeacherPreviewStudent).toBe(true);
  });

  it("does not mark a student in the same class", async () => {
    const portalData = await launchAs(8);
    expect(portalData.fullName).toBe("Sam Student");
    expect(portalData.isTeacherPreviewStudent).toBe(false);
  });

  it("does not mark a student when the portal sends no flag", async () => {
    const portalData = await launchAs(9);
    expect(portalData.fullName).toBe("Old Portal");
    expect(portalData.isTeacherPreviewStudent).toBe(false);
  });
});
```

Mutations these catch, each run against a throwaway build: not reading `is_teacher_preview_student` (first test fails); reading any student's flag, such as `classInfo.students.some(...)` (second and third fail); dropping `getClassInfo`'s `!!` so a missing field passes `undefined` through (third fails on `toBe(false)`). The `fullName` assertions in each guard the refactored lookup.

Imports added to the test: `fetchPortalData` from `./portal-api`, `PortalJWT` from `./portal-types`, `setQueryValue` from `./utilities/url-query`.

---

### Show the (LM) tag next to the name in the header

**Summary**: A `LearnerModeTag` component holds the tag's markup; `AccountOwner` renders it when told the run is a Learner Mode run; `Header` and `SequenceIntroduction` pass that through; `App` derives it from the portal data already in its state. This is the step that delivers AC1 to AC3, and the App-level tests are their AC tests.

**Files affected**:
- `src/components/learner-mode-tag.tsx`: new, the tag's markup, shared with the idle warning step.
- `src/components/activity-header/account-owner.tsx`: optional `isTeacherPreviewStudent` prop and the tag.
- `src/components/activity-header/header.tsx`: pass the prop through.
- `src/components/sequence-introduction/sequence-introduction.tsx`: pass the prop through.
- `src/components/app.tsx`: derive the prop from `portalData` for both headers.
- `src/components/activity-header/account-owner.test.tsx`, `header.test.tsx`, `src/components/sequence-introduction/sequence-introduction.test.tsx`, `src/components/app-auth.test.tsx`: tests.

**Estimated diff size**: ~145 lines (~130 measured on a throwaway build of this step, plus the logger test).

`learner-mode-tag.tsx`, new. The markup matches the portal's `StudentName`: a space, then `(`, an `abbr`, `)`. The header and the idle warning both render it, so the markup lives in one place:

```tsx
import React from "react";

// The portal's mark for a teacher's Learner Mode account, shown after the account's name.
export const LearnerModeTag: React.FC = () => <> (<abbr title="Learner Mode user">LM</abbr>)</>;
```

`account-owner.tsx`, importing `LearnerModeTag` from `../learner-mode-tag`:

```tsx
interface IProps {
  userName: string;
  isTeacherPreviewStudent?: boolean;
}
export class AccountOwner extends React.PureComponent <IProps> {
  render() {
    const { userName, isTeacherPreviewStudent } = this.props;
    return (
      <div className="account-owner" data-cy="account-owner">
        <AccountOwnerIcon className="icon" aria-hidden="true" focusable="false" />
        <div className="account-owner-name">
          {userName}
          {isTeacherPreviewStudent && <LearnerModeTag />}
        </div>
      </div>
    );
  }
}
```

No style change: the tag inherits the name's bold 18px charcoal, as the portal's tag inherits its surroundings. The browser's default dotted underline on `abbr[title]` marks it as having a tooltip.

`header.tsx`: add `isTeacherPreviewStudent?: boolean;` to `IProps`, destructure it in `render`, and render `<AccountOwner userName={userName} isTeacherPreviewStudent={isTeacherPreviewStudent} />`.

`sequence-introduction.tsx`: add `isTeacherPreviewStudent?: boolean;` to `IProps`, destructure it, and pass `isTeacherPreviewStudent={isTeacherPreviewStudent}` to its `Header`.

`app.tsx`. The flag is read from `portalData`, which `componentDidMount` already puts in state for a learner launch; it is not copied into a second state field. In `render`, on `SequenceIntroduction`:

```tsx
              ? <SequenceIntroduction
                  sequence={this.state.sequence}
                  username={this.state.username}
                  isTeacherPreviewStudent={!!this.state.portalData?.isTeacherPreviewStudent}
                  onSelectActivity={this.handleSelectActivity}
                />
```

and in `renderActivity`, on `Header`, beside `userName={username}`:

```tsx
          isTeacherPreviewStudent={!!portalData?.isTeacherPreviewStudent}
```

`portalData` is set in state before the activity is, but neither header renders until the activity (or sequence) is in state, so the tag never shows beside the initial "Anonymous". `username`, the logger call and `IdleWarning` are untouched.

**Tests**

`account-owner.test.tsx`, with `render`/`screen` from `@testing-library/react`:

```tsx
  it("adds (LM) with a tooltip for a teacher's Learner Mode account", () => {
    const { container } = render(<AccountOwner userName="Pat Teacher" isTeacherPreviewStudent={true} />);
    expect(container.querySelector(".account-owner-name")).toHaveTextContent(/^Pat Teacher \(LM\)$/);
    expect(screen.getByTitle("Learner Mode user").tagName).toBe("ABBR");
    expect(screen.getByTitle("Learner Mode user")).toHaveTextContent(/^LM$/);
  });

  it("shows only the name otherwise", () => {
    const { container } = render(<AccountOwner userName="Sam Student" />);
    expect(container.querySelector(".account-owner-name")).toHaveTextContent(/^Sam Student$/);
    expect(container.querySelector("abbr")).toBeNull();
  });
```

Catches: the tag not rendered, rendered unconditionally (second test's anchored regex), or rendered without the `abbr`.

`header.test.tsx`:

```tsx
  it("tells the account owner when the run is a Learner Mode run", () => {
    const tagged = shallow(<Header project={project1} userName="Pat Teacher" isTeacherPreviewStudent={true} contentName="a" />);
    expect(tagged.find(AccountOwner).prop("isTeacherPreviewStudent")).toBe(true);
    const plain = shallow(<Header project={project1} userName="Sam Student" contentName="a" />);
    expect(plain.find(AccountOwner).prop("isTeacherPreviewStudent")).toBeFalsy();
  });
```

Catches `Header` dropping the prop.

`sequence-introduction.test.tsx`:

```tsx
  it("passes the Learner Mode tag to its header", () => {
    const wrapper = shallow(<SequenceIntroduction sequence={sequence} username="Pat Teacher" isTeacherPreviewStudent={true} onSelectActivity={() => undefined} />);
    expect(wrapper.find(Header).prop("isTeacherPreviewStudent")).toBe(true);
  });
```

Catches `SequenceIntroduction` dropping the prop.

`app-auth.test.tsx`: a new `describe("App header name", ...)` in the existing harness, which drives the real `componentDidMount` with `fetchPortalJWT` and `fetchPortalData` mocked and shallow-renders `App`, so `wrapper.find(Header)` is the activity header. `afterEach` resets the query string with `window.history.replaceState(null, "", "/")`, since the preview and teacher edition tests set query parameters.

```tsx
  const header = (wrapper: ShallowWrapper) => wrapper.find(Header);

  // AC1
  it("shows a Learner Mode account's name with the (LM) tag", async () => {
    mockBearerToken = "launch-token";
    mockFetchPortalJWT.mockResolvedValue({ basePortalUrl: "https://portal/", rawPortalJWT: "portal-jwt", portalJWT: mockPortalJWT("learner") });
    mockFetchPortalData.mockResolvedValue({ ...mockPortalData, fullName: "Pat Teacher", isTeacherPreviewStudent: true });
    const wrapper = await mountApp();
    expect(header(wrapper).prop("userName")).toBe("Pat Teacher");
    expect(header(wrapper).prop("isTeacherPreviewStudent")).toBe(true);
  });

  it("shows a student's name without the tag", async () => {
    mockBearerToken = "launch-token";
    mockFetchPortalJWT.mockResolvedValue({ basePortalUrl: "https://portal/", rawPortalJWT: "portal-jwt", portalJWT: mockPortalJWT("learner") });
    mockFetchPortalData.mockResolvedValue({ ...mockPortalData, fullName: "Sam Student", isTeacherPreviewStudent: false });
    const wrapper = await mountApp();
    expect(header(wrapper).prop("userName")).toBe("Sam Student");
    expect(header(wrapper).prop("isTeacherPreviewStudent")).toBe(false);
  });

  // AC2
  it("shows Anonymous without the tag on a teacher's preview from the portal", async () => {
    mockBearerToken = null;
    setQueryValue("preview", "true");
    setQueryValue("domain", "https://portal/");
    setQueryValue("domain_uid", "7");
    const wrapper = await mountApp();
    expect(header(wrapper).prop("userName")).toBe("Anonymous");
    expect(header(wrapper).prop("isTeacherPreviewStudent")).toBe(false);
  });

  // AC3
  it("shows Anonymous without the tag in the teacher edition from the portal", async () => {
    mockBearerToken = null;
    setQueryValue("mode", "teacher-edition");
    setQueryValue("domain", "https://portal/");
    setQueryValue("domain_uid", "7");
    const wrapper = await mountApp();
    expect(wrapper.state("teacherEditionMode")).toBe(true);
    expect(header(wrapper).prop("userName")).toBe("Anonymous");
    expect(header(wrapper).prop("isTeacherPreviewStudent")).toBe(false);
  });

  it("keeps Teacher without the tag in the teacher edition from the class dashboard", async () => {
    mockBearerToken = "launch-token";
    setQueryValue("mode", "teacher-edition");
    mockFetchPortalJWT.mockResolvedValue({ basePortalUrl: "https://portal/", rawPortalJWT: "portal-jwt", portalJWT: mockPortalJWT("teacher") });
    const wrapper = await mountApp();
    expect(header(wrapper).prop("userName")).toBe("Teacher");
    expect(header(wrapper).prop("isTeacherPreviewStudent")).toBe(false);
  });

  it("shows the (LM) tag on a sequence's introduction page", async () => {
    mockBearerToken = "launch-token";
    setQueryValue("sequence", "https://authoring/sequences/1.json");
    mockFetchPortalJWT.mockResolvedValue({ basePortalUrl: "https://portal/", rawPortalJWT: "portal-jwt", portalJWT: mockPortalJWT("learner") });
    mockFetchPortalData.mockResolvedValue({ ...mockPortalData, fullName: "Pat Teacher", isTeacherPreviewStudent: true });
    const wrapper = await mountApp();
    expect(wrapper.state("showSequenceIntro")).toBe(true);
    expect(wrapper.find(SequenceIntroduction).prop("username")).toBe("Pat Teacher");
    expect(wrapper.find(SequenceIntroduction).prop("isTeacherPreviewStudent")).toBe(true);
  });
```

The sequence test needs the file's `../lara-api` mock to also answer `getSequenceDefinition: jest.fn(() => Promise.resolve(_sequence))`, with `_sequence` imported from `../data/version-2/sample-new-sections-sequence.json`. With no `sequenceActivity` and `getApRun` mocked to `null`, `componentDidMount` lands on the introduction page.

The display-only requirement gets its own test in the same `describe`. `App` calls `Modal.setAppElement("#app")` before `Logger.initializeLogger`, and jsdom has no `#app`, so the test adds one or the logger is never reached:

```tsx
  it("logs a Learner Mode account under its bare name", async () => {
    const appElement = document.createElement("div");
    appElement.id = "app";
    document.body.appendChild(appElement);
    const initializeLogger = jest.spyOn(Logger, "initializeLogger").mockImplementation(() => undefined);
    mockBearerToken = "launch-token";
    mockFetchPortalJWT.mockResolvedValue({ basePortalUrl: "https://portal/", rawPortalJWT: "portal-jwt", portalJWT: mockPortalJWT("learner") });
    mockFetchPortalData.mockResolvedValue({ ...mockPortalData, fullName: "Pat Teacher", isTeacherPreviewStudent: true });
    await mountApp();
    expect(initializeLogger).toHaveBeenCalledWith(expect.objectContaining({ username: "Pat Teacher" }));
    initializeLogger.mockRestore();
    appElement.remove();
  });
```

It fails if the tag is folded into `state.username` (checked in a throwaway run by appending " (LM)" to `newState.username` for a flagged launch).

Mutations, each run against a throwaway build: AC1 fails if `App` does not pass the flag to the activity header; the student test fails if `App` hardcodes `true`; AC2 and AC3 fail if the tag is shown with no portal data, or if either path stops showing its current name; the sequence test fails if `App` does not pass the flag to `SequenceIntroduction` (no other test in the suite does). Each asserts `toBe(false)`, not falsiness, so dropping `App`'s `!!` (prop `undefined` with no portal data) fails AC2 and AC3.

Imports added: `Logger` from `../lib/logger`, `Header` from `./activity-header/header`, `SequenceIntroduction` from `./sequence-introduction/sequence-introduction`, `ShallowWrapper` from `enzyme`, `setQueryValue` from `../utilities/url-query`, and the sequence fixture above. The new `describe` repeats the existing one's `beforeEach` (clear mocks, default `mockFetchPortalData`) and its `afterEach` dispose of the portal JWT manager.

**Browser check**: the unit tests cannot show the tag in a real portal launch. Once built, run a Learner Mode assignment on staging against the local build by swapping the launched URL's host, as for other unmerged Activity Player work, and confirm the header reads "<name> (LM)" with the tooltip; then a teacher preview and a teacher edition, which should be unchanged. The inactivity warning needs 20 idle minutes, so check it there only if convenient; its unit tests cover the heading.

---

### Show the (LM) tag in the inactivity warning

**Summary**: For a Learner Mode run, the heading of the warning shown before an idle session expires reads "<name> (LM), your session is about to expire." This delivers AC4. A step of its own because it is a second place beyond the header, and it depends on the display step only for `LearnerModeTag`.

**Files affected**:
- `src/components/error/idle-warning.tsx`: optional `isTeacherPreviewStudent` prop and the tag in the logged-in heading.
- `src/components/app.tsx`: pass the prop to `IdleWarning`.
- `src/components/error/idle-warning.test.tsx`, `src/components/app-auth.test.tsx`: tests.

**Estimated diff size**: ~55 lines (~45 measured on a throwaway build of this step, plus the student case).

`idle-warning.tsx`: import `LearnerModeTag` from `../learner-mode-tag`, add `isTeacherPreviewStudent?: boolean;` to `IProps`, destructure it, and change the logged-in heading:

```tsx
          <h1>{username}{isTeacherPreviewStudent && <LearnerModeTag />}, your session is about to expire.</h1>
```

The anonymous branch ("You've been idle for too long.") shows no name and is unchanged; a Learner Mode run always has portal data, so it never takes that branch.

`app.tsx`, on `IdleWarning` in `renderActivity`, beside `username={username}`:

```tsx
            isTeacherPreviewStudent={!!portalData?.isTeacherPreviewStudent}
```

**Tests**

`idle-warning.test.tsx`, inside `describe("when user is logged in")`, with `render`/`screen` from `@testing-library/react`:

```tsx
    it("adds (LM) after a Learner Mode account's name", () => {
      render(<IdleWarning {...getProps()} username="Pat Teacher" isTeacherPreviewStudent={true} />);
      expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(/^Pat Teacher \(LM\), your session is about to expire\.$/);
      expect(screen.getByTitle("Learner Mode user").tagName).toBe("ABBR");
    });

    it("shows only the name otherwise", () => {
      render(<IdleWarning {...getProps()} username="Sam Student" />);
      expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(/^Sam Student, your session is about to expire\.$/);
    });
```

`app-auth.test.tsx`, in the `App header name` describe, importing `IdleWarning` from `./error/idle-warning`:

```tsx
  const idleWarningFor = async (portalData: Record<string, unknown>) => {
    mockBearerToken = "launch-token";
    mockFetchPortalJWT.mockResolvedValue({ basePortalUrl: "https://portal/", rawPortalJWT: "portal-jwt", portalJWT: mockPortalJWT("learner") });
    mockFetchPortalData.mockResolvedValue(portalData);
    const wrapper = await mountApp();
    wrapper.setState({ idle: true });
    return wrapper.find(IdleWarning);
  };

  // AC4
  it("tags a Learner Mode account's name in the idle warning", async () => {
    const warning = await idleWarningFor({ ...mockPortalData, fullName: "Pat Teacher", isTeacherPreviewStudent: true });
    expect(warning.prop("username")).toBe("Pat Teacher");
    expect(warning.prop("isTeacherPreviewStudent")).toBe(true);
  });

  it("leaves a student's name untagged in the idle warning", async () => {
    const warning = await idleWarningFor({ ...mockPortalData, fullName: "Sam Student" });
    expect(warning.prop("username")).toBe("Sam Student");
    expect(warning.prop("isTeacherPreviewStudent")).toBe(false);
  });
```

The student fixture leaves the flag out, as a portal before v2.32.0 would, so `toBe(false)` also pins `App`'s `!!`.

Mutations, each run against a throwaway build: `App` not passing the prop fails the first App test; `App` passing `true`, or dropping the `!!`, fails the second; the heading dropping the tag fails the first component test; the heading showing it unconditionally fails the second. Type-check and ESLint were clean on the build.

The component tests assert the heading's text content, not `getByRole("heading", { name })`. Chromium names the heading "Pat Teacher (LM), your session is about to expire." (read from its accessibility tree with Playwright), but jsdom's `dom-accessibility-api` substitutes the `abbr`'s title and computes "Pat Teacher ( Learner Mode user ), your session is about to expire.", so a name assertion would fail on correct code.

## Open Questions

### RESOLVED: Judgment call: Where does App keep the flag?
**Options considered**:
- A) Derive it in render from `state.portalData`.
- B) Copy it into a new `state.isTeacherPreviewStudent` in `componentDidMount`.

**Decision**: A. `portalData` is already in state and is the one source; B would hold the same value twice.

### RESOLVED: Judgment call: What is the flag called in the Activity Player?
**Options considered**:
- A) `isTeacherPreviewStudent`, the portal API field in camelCase, also the prop name of the portal's `StudentName`.
- B) `isLearnerMode` or `isTeacherLearner` (report-service's `teacher_learner` value).

**Decision**: A. One name from the API through to the component, so a reader can grep from the portal field to the tag.

### RESOLVED: Judgment call: Two steps, or one per component?
**Options considered**:
- A) Data step, then display step.
- B) Split the display step into component props and App wiring.

**Decision**: A. The display step is about 145 lines, and splitting it would leave a commit whose new props nothing passes. The idle warning (AC4) is its own small step because it is a separate component from the header.

## Self-Review

Roles: Senior Engineer, Test Writer, Commit Reviewer, WCAG Accessibility Expert, Operator. Every claim was checked by building the first two steps as throwaway code in the worktree (the idle warning step was built the same way afterward; see its section): type-check of `src/` clean, ESLint clean, the full Jest suite green (131 suites, 1617 tests), and each mutation named above applied one at a time and seen to fail its test. The throwaway code was then reverted.

### Test Writer

#### RESOLVED: The two `!!` normalizations masked each other
The first draft normalized the flag in `getClassInfo` and again in `fetchPortalData`. Removing either one left every test green, so the "missing field" test guarded neither. Fixed in place: only `getClassInfo` normalizes, and `fetchPortalData` passes the value through; the mutation run now fails the third test when `getClassInfo`'s `!!` is dropped.

#### RESOLVED: Nothing caught App dropping the flag on the sequence introduction page
With the plan built, deleting `isTeacherPreviewStudent` from `App`'s `SequenceIntroduction` left all 1075 component tests green: the `SequenceIntroduction` unit test covers the component, not the wiring. Fixed in place: an App-level sequence test, which fails under that mutation.

### Idle warning step (a separate round, after Doug's answer)

Roles: Teacher, WCAG Accessibility Expert, Test Writer. The step was built again as throwaway code and reverted.

#### RESOLVED: The App test could not catch App hardcoding the flag
With only the Learner Mode case, `App` passing `isTeacherPreviewStudent={true}` to `IdleWarning`, or dropping its `!!`, left every test green: the header tests check `Header`, not `IdleWarning`. Fixed in place: a student case that expects `false`, which fails under both mutations.

#### No change: what a screen reader hears
Chromium's accessibility tree names the heading "Pat Teacher (LM), your session is about to expire.", the same as plain text, so the tag reads cleanly. jsdom computes a different name (see the step), which is why its tests assert text content.

#### No change: the Cypress idle tests
`cypress/e2e/idle-warning.test.ts` checks the heading with an unanchored `contain` and runs without portal data, so it sees no tag and passes unchanged.

The Teacher role found nothing: the tag is the only change, and the warning's buttons behave as before.

### Commit Reviewer

No findings. The data step compiles and passes alone (it adds an optional field nothing reads yet); the display step depends only on it, and the idle warning step only on the display step's `LearnerModeTag`.

### WCAG Accessibility Expert

No change. Screen readers announce the visible "(LM)" with the name, but most do not read an `abbr`'s `title`, and the tooltip cannot be reached by keyboard. The visible text is the cue the story asks for, the tooltip only expands it, and the markup is the portal's own, so the two stay the same.

### Operator

No findings. The portal field ships in v2.32.0 and production and staging run v2.33.0; an older portal reads as no tag. No configuration, migration or deploy ordering.
