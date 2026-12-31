# Implementation Plan: The tutor suggests a setting change and the Activity Player records the student's answer

**Jira**: https://concord-consortium.atlassian.net/browse/AP-163
**Requirements Spec**: [requirements.md](requirements.md)
**Status**: **In Development**

The plan takes the recommended option for each of the requirements spec's open questions (1A, 2A, 3A, and 4B narrowed by R6b), so every step below names the question it rests on. A different answer changes only the step that names it.

## Before the first step: yalc (never committed)

LARA-237's packages are not on npm yet. From `/home/doug/projects/lara.worktrees/LARA-237/lara-typescript/`, build and publish both to the local yalc store (`NODE_OPTIONS=--openssl-legacy-provider npm run publish:interactive-api-client:yalc` and `...-host:yalc`, expecting 1.17.0-pre.0 and 0.16.0-pre.0), then in this worktree `npx yalc add @concord-consortium/interactive-api-host @concord-consortium/lara-interactive-api` (after `source ~/.nvm/nvm.sh` and `npm install`; this worktree has no `node_modules` yet). The open todo on AP-163 has the full commands, including building Wildfire's WM-74 worktree against the yalc'd client for the timed-out case.

yalc rewrites `package.json` and adds `.yalc/` and `yalc.lock`: none of it is ever staged. Every commit before the pin step keeps `package.json` at 0.15.0 and 1.16.0, so those commits build only with yalc in place; the pin step makes the branch build from npm, and it lands before the PR.

## Implementation Plan

### Read a reply's change request

**Summary**: The `assistant` doc's `changeRequests` array (question 1A) parses into a third directive kind, merged with highlights and tours by `order`. Pure parsing, so it is its own commit with its own tests.

**Files affected**:
- `src/components/chat/chat-contract.ts`: the `ITutorChangeRequest` type, its reader, the `change` member of `ITutorDirective`, and `readDirectives` reading `changeRequests`.
- `src/components/chat/chat-contract.test.ts`: reader tests.
- `src/components/chat/directive-presenter.ts`: `drain`'s `else` becomes `else if (directive.kind === "tour")`, so the widened union compiles (a bare `else` reads `directive.tour` on a `change`) and a change directive is skipped until the presenter step adds its branch.

**Estimated diff size**: ~110 lines

```ts
export type ChangeValue = number | string | boolean | null;
export interface ITutorChangeRequest {
  directiveId: string;
  op: "set" | "do";
  interactiveId: string;
  targetId: string;
  value: ChangeValue;
  label: string;
  basis: IDirectiveBasis;
  order: number;
}
export type ITutorDirective =
  | { kind: "highlight"; highlight: ITargetedHighlight }
  | { kind: "tour"; tour: ITutorTour }
  | { kind: "change"; change: ITutorChangeRequest };

// The contract's limits: a setting's or action's id is 1 to 64 characters, a string value 1 to 64.
const kMaxChangeTargetId = 64;
const kMaxChangeString = 64;
// A setting takes a number, a string or a boolean; an action a number, a string or null.
const isChangeValue = (op: "set" | "do", v: unknown): v is ChangeValue =>
  (typeof v === "number" && Number.isFinite(v))
  || (typeof v === "string" && v.length > 0 && v.length <= kMaxChangeString)
  || (op === "set" ? typeof v === "boolean" : v === null);

function readChangeRequest(c: any): ITutorChangeRequest | undefined {
  const basis = c && readBasis(c.basis);
  if (!basis || (c.op !== "set" && c.op !== "do") || !isId(c.directiveId) || c.directiveId === kMessageComponent
      || !isId(c.interactiveId) || typeof c.targetId !== "string" || c.targetId.length === 0
      || c.targetId.length > kMaxChangeTargetId || !isText(c.label, kMaxHighlightLabel) || !isOrder(c.order)
      || !("value" in c) || !isChangeValue(c.op, c.value)) {
    return undefined;
  }
  const { directiveId, op, interactiveId, targetId, value, label, order } = c;
  return { directiveId, op, interactiveId, targetId, value, label: label.trim(), basis, order };
}
```

`readDirectives` adds `changeRequests` the way it reads `tours`, and `orderOf` gains the `change` case. A directive id over 128 characters fails `isId` and is skipped here, as `readTargetedHighlight` skips a highlight's (R8); the presenter's `fitsReceiptLimits` check stays as the highlight's does, for a directive handed to it directly.

Tests, each named for what it catches:
- "reads a set and a do change request, keeping value, label and basis" (a reader that drops `value` or the basis fails);
- "orders a change request between highlights and tours by order" (one `changeRequests` entry at `order: 1` between a highlight at 0 and a tour at 2; an append without sorting fails);
- "skips a set with a null value, a do with an object value, a 65-character target id, an op of highlight, a directive id of message, and a 129-character directive id", one assertion per case, after asserting the valid sibling entry is kept (so an empty-result reader cannot pass);
- "reads no change requests from a doc without the field" (R14: `readDirectives` on today's doc shapes returns what it returns today; the existing `readDirectives` tests stay unchanged).

---

### The outcome table, as a pure module

**Summary**: Everything R6 to R8 decide that needs no interactive: the receipt and event for each result, the parameters, the plain label, the detail values and ids. Pure functions with an exhaustive table test, so the mapping is reviewed on its own before the presenter uses it.

**Files affected**:
- `src/components/chat/change-outcome.ts` (new)
- `src/components/chat/change-outcome.test.ts` (new)
- `src/components/chat/text-bold.ts` (new): `TextSegment` and `textBoldSegments`, moved unchanged out of `chat.tsx`, so the outcome module does not import the chat component (its React, its stylesheet and `use-chat`), plus `plainText = (text) => textBoldSegments(text).map(s => s.text).join("")`, which `chat.tsx`'s `announcement` already computes inline and now calls. `chat.tsx` imports them from here; its `textBoldSegments` tests move to `text-bold.test.ts` unchanged.

**Estimated diff size**: ~260 lines

```ts
// What a tutor's change request leaves behind: the directive's final receipt and the event the tutor gets in its
// next context, from the interactive's result (ForeverLearning's ap-setting-changes contract, sections 5 and 6).
import { AiActionOutcome, AiActionReport } from "@concord-consortium/interactive-api-host";
import { IAiActionDeclaration, JsonObject } from "@concord-consortium/lara-interactive-api";
import { v4 as uuidv4 } from "uuid";
import { ChangeValue, ITutorChangeRequest, kMaxIdLength } from "./chat-contract";
import { FinalReceipt } from "./receipts";

export type DetailValue = number | string | boolean | null;
export type ChangeEventOutcome = "applied" | "rejected" | "failed";
export interface IChangeEvent {
  name: "setting_change" | "action_result";
  directive_id: string;
  authorization_ref: string;
  command_id: string;
  outcome: ChangeEventOutcome;
  details: { target_id: string; requested: ChangeValue; from?: DetailValue; to?: DetailValue };
}

// How the request ended, as the presenter saw it: the result on time, a late result after the AI manager's
// timeout withdrew it, or no result once the confirmation may have opened.
export type ChangeEnd =
  | { kind: "result"; outcome: AiActionOutcome }
  | { kind: "late"; report: AiActionReport }
  | { kind: "noResult" };

// The detail values the contract allows; anything else goes as null.
export const detailValue = (v: unknown): DetailValue =>
  (typeof v === "number" && Number.isFinite(v)) || typeof v === "boolean"
  || (typeof v === "string" && v.length > 0 && v.length <= 64) ? v as DetailValue : null;

// A made-up id says it is AP's, so an inferred confirmation is never mistaken for one the interactive reported.
const idOrNew = (id: string | undefined) => id && id.length <= kMaxIdLength ? id : `ap-${uuidv4()}`;

// `{}` for an action that takes no value, else the one parameter the declaration's schema lists.
export function parametersFor(declaration: IAiActionDeclaration, value: ChangeValue):
    Record<string, unknown> | undefined {
  const properties = declaration.parameters?.properties;
  const names = properties && typeof properties === "object" ? Object.keys(properties) : [];
  if (value === null) return names.length === 0 ? {} : undefined;
  return names.length === 1 ? { [names[0]]: value } : undefined;
}

export const declarationFor = (declarations: IAiActionDeclaration[], change: ITutorChangeRequest) =>
  declarations.find(d => d.name === change.targetId && d.kind === (change.op === "set" ? "setting" : "command"));

const kOnTime: Record<string, ChangeEventOutcome> = {
  applied: "applied", declined: "rejected", refused: "failed", failed: "failed",
};

export interface IChangeResult { receipt: FinalReceipt; event?: IChangeEvent; }

// `from` is the setting's value before the request; `to` its value after an applied one (unused otherwise).
export function changeResult(change: ITutorChangeRequest, end: ChangeEnd, from: DetailValue,
                             to: DetailValue): IChangeResult {
  const setting = change.op === "set";
  const event = (outcome: ChangeEventOutcome, confirmationId?: string, changeId?: string): IChangeEvent => ({
    name: setting ? "setting_change" : "action_result",
    directive_id: change.directiveId,
    authorization_ref: idOrNew(confirmationId),
    command_id: idOrNew(changeId),
    outcome,
    details: setting
      ? { target_id: change.targetId, requested: change.value, from, to: outcome === "applied" ? to : from }
      : { target_id: change.targetId, requested: change.value },
  });
  // A request still pending once sent had its confirmation on screen (R6b).
  if (end.kind === "noResult") return { receipt: "rendered", event: event("failed") };
  const report = end.kind === "late" ? end.report : end.outcome;
  if (!("confirmationId" in report) || !report.confirmationId) return { receipt: "unavailable" };
  const outcome = end.kind === "late" ? (report.status === "applied" ? "applied" : "failed") : kOnTime[report.status];
  return { receipt: "rendered", event: event(outcome, report.confirmationId, "changeId" in report ? report.changeId : undefined) };
}

export const settingValue = (context: JsonObject | undefined, targetId: string) => detailValue(context?.[targetId]);
```

Host-side outcomes (`timeout`, `canceled`, `gone`, `unsupported`, `sendFailed`) carry no `confirmationId`, so they fall to `unavailable` here; the presenter turns `timeout` into a wait for the late result and `gone` into `noResult` before calling `changeResult`, so only `unsupported` and `sendFailed` reach this line as host-side statuses (R6's AI-manager row). `refused` with `reason: "undeclared"` comes from the AI manager with no `confirmationId`, the same row.

Tests: one `it` per R6 row, each with its own `changeId` (`c-<row>`) and `confirmationId` (`k-<row>`), asserting the receipt and the whole event with `toEqual` (so an extra key, a swapped id or a collapsed row fails):
- "applied with a confirmation is rendered and applied, with to from the after-context";
- "declined on time is rejected, with to equal to from" (pass `to` different from `from` so a mapping that ignores the rule fails);
- "refused with a confirmation is failed"; "failed after Apply is failed, with to equal to from";
- "a late declined with a confirmation is failed, not rejected"; "a late applied is applied";
- "applied without a confirmation writes no event", and the same for declined, refused, failed and a late declined (a mapping keyed on status alone fails);
- "unsupported, sendFailed and an undeclared refusal are unavailable with no event";
- "no result is rendered and failed, with to equal to from and both ids made up" (pass `to` different from `from`; asserts both ids match `/^ap-[0-9a-f-]{36}$/` and differ from each other);
- "an action's event has only target_id and requested in its details" (`Object.keys` equality);
- "a 129-character confirmationId or a missing changeId is replaced by ap- and a uuid";
- `parametersFor`: `{}` for a schema with no properties and value null; `{ zone: 2 }`; `{ value: 10 }`; undefined for two properties, for null with one property, and for a value with none;
- `declarationFor`: finds a `setting` for set and a `command` for do; undefined for each mismatch and for a declaration without `kind`;
- `plainText` (`text-bold.test.ts`): removes paired markers, keeps an unpaired one, keeps a label with none byte-for-byte;
- `detailValue`: keeps 0, false and a 64-character string; nulls an object, an array, `""`, a 65-character string, NaN and undefined.

---

### Write the event as a log doc

**Summary**: The Firestore transport writes the event as a `log` doc (question 2A) at once, outside the log forwarder; the fake shows it as a debug row. `DirectiveChannel` gains `writeChangeEvent` here, before the presenter uses it, so no step carries a stub.

**Files affected**:
- `src/components/chat/directive-presenter.ts`: `writeChangeEvent` on `DirectiveChannel` (below), and `directiveChannelOf` checking it.
- `src/components/chat/directive-presenter.test.ts`, `src/components/interactive-host/guidance-log.test.ts`: their test channels record `writeChangeEvent` calls.
- `src/components/chat/chat-sidebar.test.tsx`: its mocked transport gains a no-op `writeChangeEvent`; without it `directiveChannelOf` returns undefined, the sidebar builds no presenter, and its `expect(presentReply).toBeDefined()` cases fail.
- `src/components/chat/transport-firestore.ts`: `writeChangeEvent`.
- `src/components/chat/transport-fake.ts`: `writeChangeEvent` as a debug row.
- `src/components/chat/transport-firestore.test.ts`, `transport-fake.test.ts`.

**Estimated diff size**: ~140 lines

```ts
export interface DirectiveChannel extends ReceiptChannel {
  currentPageVisitId(): string;
  // Writes the event the tutor gets in its next context, bound to the reply's page visit, at once.
  writeChangeEvent(event: IChangeEvent, visit: IReplyVisit, interactiveId: string): void;
}
```

```ts
// The event a tutor's change request leaves for the tutor's next context, written now rather than through the log
// forwarder, so it is never merged with another or held, and whether or not logs are being forwarded. The backend
// builds the event from `action` and `data` (docs/chat-firestore-contract.md, C4).
writeChangeEvent(event: IChangeEvent, visit: IReplyVisit, interactiveId: string): void {
  const { name, ...data } = event;
  void this.messagesRef().add({
    kind: "log", createdAt: chatServerTimestamp(), activityUrl: this.opts.activityUrl,
    activityId: visit.activityId, pageId: visit.pageId, pageVisitId: visit.pageVisitId,
    interactive_id: interactiveId, action: name, data, ...this.opts.ownerFields,
  }).then(() => this.reviveParent(), e => {
    this.completeness.noteDropped(visit.pageVisitId);
    console.warn("[chat] change event write failed:", (e as Error)?.message);
  });
}
```

No `observation`, `runId`, `completeness` or `interactive` fields: the doc must never start an event turn of its own. `data` holds the three ids, `outcome` and `details`, within the rules' 100-entry map; report-service adds `actor` and `initiated_by` when it builds the event (REPORT-232).

Tests:
- "writes the event as one log doc with the reply's visit, no observation, and data equal to the event less its name" (`toEqual` on the doc, after changing the live page visit, so stamping the current visit fails);
- "writes two events from one interactive within 3 s as two docs" (catches routing through `forwardInteractiveLog`);
- "writes the event with the panel closed and forwardLogsWhileClosed false" (no registered log sink);
- "counts a failed event write as dropped for the reply's visit";
- fake: "shows the event as a debug row".

---

### The presenter asks the interactive and reports the result

**Summary**: `DirectivePresenter` runs a `change` directive: reserve, recheck, request, wait, report the receipt and hand the event to the channel's `writeChangeEvent`.

**Files affected**:
- `src/components/chat/directive-presenter.ts`: `showChange`, the late-result wait, `IPresentedReply.turnId`.
- `src/components/chat/directive-presenter.test.ts`: the change cases.
- `src/components/chat/transport-firestore.ts`, `transport-fake.ts`: `turnId` on the replies `routeInteractiveReply` and the fake send to an interactive's turn.
- `src/components/interactive-host/interactive-host.ts`: the comment on `addLateActionResultListener` ("An action applied after the host withdrew it") describes every late result, applied or not, as LARA-237's AI manager passes them.

**Estimated diff size**: ~330 lines (about half tests)

```ts
export interface IPresentedReply {
  replyId: string;
  visit: IReplyVisit;
  needsReservation: boolean;
  directives: ITutorDirective[];
  // The interactive turn the reply answers, when it answers one.
  turnId?: string;
}

// How long a request the AI manager withdrew at its timeout waits for the interactive's own result. An
// interactive on lara-interactive-api 1.17.0 answers the cancel as it closes its confirmation.
export const kLateResultWaitMs = 5000;
```

`drain` gains the `change` branch, awaiting `showChange`. The method:

```ts
private async showChange(reply: IPresentedReply, change: ITutorChangeRequest, generation: number) {
  if (!isHosted(change.interactiveId)) return;                                         // R14
  const target: IReceiptTarget = { replyId: reply.replyId, component: change.directiveId, stepId: "",
                                   visit: reply.visit };
  // The event needs the directive's id within the contract's 128 characters, receipts or not.
  if (!fitsReceiptLimits(target)) { console.warn(`directive id ${change.directiveId} is too long to report`); return; }
  const receipts = reply.needsReservation;
  if (receipts) {
    const key = receiptKey(target);
    this.awaiting.set(key, target);
    const granted = await this.channel.reserve(target);
    if (generation !== this.generation) return;
    this.awaiting.delete(key);
    if (!granted) return;
  }
  const report = (status: FinalReceipt) => { if (receipts) this.channel.report(target, status); };
  // An interactive need not push a context on every change, so `from` comes from a fresh one, asked before
  // the recheck so the recheck and the request stay in one synchronous block.
  const before = change.op === "set" ? await aiManager.requestContext(change.interactiveId) : undefined;
  if (reply.visit.pageVisitId !== this.channel.currentPageVisitId()
      || basisOf(change.interactiveId)?.stateEpoch !== change.basis.stateEpoch) {
    report("stale");
    return;
  }
  const declaration = declarationFor(aiManager.getActions(change.interactiveId), change);
  const parameters = declaration && parametersFor(declaration, change.value);
  if (!parameters) {
    report("unavailable");
    return;
  }
  const from = settingValue(before?.status === "ok" ? before.context : contextOf(change.interactiveId), change.targetId);
  const { hostRequestId, result } = aiManager.requestAction(change.interactiveId, {
    name: change.targetId, parameters, label: plainText(change.label),
    ...(reply.turnId ? { turnId: reply.turnId } : {}),
  });
  const late = this.lateResult(change.interactiveId, hostRequestId);   // listening before the timeout can fire
  const outcome = await result;
  const end: ChangeEnd = outcome.status === "timeout" ? await late.wait()
    : (late.stop(), outcome.status === "gone" ? { kind: "noResult" } : { kind: "result", outcome });
  let to: DetailValue = null;
  if (change.op === "set" && changeApplied(end)) {
    const fresh = await aiManager.requestContext(change.interactiveId);
    to = settingValue(fresh.status === "ok" ? fresh.context : contextOf(change.interactiveId), change.targetId);
  }
  const { receipt, event } = changeResult(change, end, from, to);
  report(receipt);
  if (event) this.channel.writeChangeEvent(event, reply.visit, change.interactiveId);
}
```

`lateResult` subscribes with `addLateActionResultListener` for that `hostRequestId` and interactive, and with `addRetireListener` for that interactive, and returns `wait()` (resolves `{kind: "late", report}` on the result, or `{kind: "noResult"}` on the interactive's retirement or after `kLateResultWaitMs`) and `stop()`; both remove the listeners and the timer. `changeApplied(end)` is true for an `applied` result or late report. Both `requestContext` calls are bounded by the AI manager's `contextTimeoutMs`, which `interactive-host.ts` sets to `kTurnPrepareMs`. The receipt and event are written whatever the generation: a page change while the request is pending unmounts the interactive, which settles it `gone` (R6's no-result row), and the event belongs to the reply's own visit (R9).

`pageVisitEnded` needs no change: a change request still waiting for its grant is in `awaiting` and reported `stale` like a highlight.

Tests (MockInteractivePhone declaring `aiActions` with `kind`, answering `aiAction` with `aiActionResult`; jest fake timers for the 120 s timeout and the late wait). Each named for its mutation:
- "posts aiAction with the declared parameter, the plain label and the reply's turn id" (asserts the whole posted content);
- "reserves before asking, and asks nothing on a refused reservation";
- "writes stale and asks nothing after a reload" (new epoch) and "after the page visit changed";
- "writes unavailable and asks nothing for a set naming a command, a do naming a setting, and an undeclared target";
- "reports rendered and writes one applied setting_change with from and to from the fresh contexts" (the interactive pushes `{ "wind-speed": 0 }`, answers the first `getAiContext` with `{ "wind-speed": 5 }`, answers applied with `confirmationId`, then answers the second with `{ "wind-speed": 10 }`; `from` 5 catches reading the pushed context);
- "a timed-out request takes the late declined result as failed" (advance 120 s, the mock answers the cancel with `declined` and a `confirmationId`);
- "a timed-out request with no late result reports rendered and writes one failed event" (advance 120 s plus `kLateResultWaitMs`);
- "an interactive removed while the request is pending reports rendered and writes one failed event";
- "a messages snapshot during the 120 s wait writes no unknown receipt for the pending request" (`transport-firestore.test.ts`: reserve, deliver a snapshot holding the granted reservation, assert no receipt doc; catches the reservation leaving `reservedHere` before the final report);
- "a highlight after a change request waits for its outcome" (the highlight's `showGuidanceStep` is not posted until `aiActionResult` arrives);
- "a reply without needsReservation asks and writes the event with no receipts";
- "skips a change request whose directive id is over 128 characters, with or without receipts" (catches a length check only on the reserved path, which would put an over-long `directive_id` in the event);
- "an interactive with no declared actions: a reply with highlights only presents exactly as before" (the existing presenter suite runs unchanged, which is the R13 check for this module).

---

### The interactive's declarations on turns and completed-run logs

**Summary**: The `interactive` map carries the interactive's declared actions as `actionsJson` (question 3A), a JSON string like `contextJson`, only when it declares any. report-service's rules refuse the map with an extra key until REPORT-232 deploys, so this step is the one that makes the release order matter.

**Files affected**:
- `src/components/interactive-host/turn-interactive.ts`: `actionsJson`.
- `src/components/interactive-host/turn-interactive.test.ts`.

**Estimated diff size**: ~70 lines

```ts
export const kMaxActionsJson = 16384;

export interface ITurnInteractive {
  interactiveId: string;
  basis: IStateBasis;
  targets: Array<{ id: string; label: string; visible: boolean }>;
  contextJson?: string;
  // The interactive's declared actions, as it sent them, when it declares any.
  actionsJson?: string;
}
```

In `interactiveMap`, `const actions = aiManager.getActions(id)`; when non-empty, serialize them like the context (a failed or oversized serialization is left out with a console warning) and add `actionsJson`. The declarations go as sent: `name`, `label`, `description`, `parameters`, `kind`. A JSON string is used rather than a list of maps because a parameter schema may hold `undefined` or nested arrays that Firestore refuses, as with the context.

Tests:
- "an interactive with no declared actions has no actionsJson key" (`"actionsJson" in map` is false: R13);
- "carries the declared actions as sent, kind included" (`JSON.parse(map.actionsJson)` equals the `aiActions` content);
- "leaves out actions over 16,384 characters with a warning, and keeps the rest of the map".

---

### The fake's change requests

**Summary**: `/set <target> <json value>` and `/do <target> [json value]` make the fake reply with a change request for the interactive that declares the target, so the whole path runs without a backend (R15).

**Files affected**:
- `src/components/chat/transport-fake.ts`: the two commands, building a `change` directive with the interactive's current basis.
- `src/components/chat/transport-fake.test.ts`.
- `README.md`: the fake's command list.

**Estimated diff size**: ~120 lines

The reply's text is the label ("Set **wind-speed** to 10?" or "Do **start**?"), and its directive goes through the same presenter and in-memory channel as the fake's highlights. A target no interactive declares answers in a debug row, as `/action` does. `/action` stays: it asks the interactive directly, with no directive and no event.

Tests: "/set asks the declaring interactive and shows the receipt and event rows"; "/do with no value sends empty parameters"; "/set for an undeclared target answers in a debug row and asks nothing".

---

### Docs

**Summary**: The docs describe the new contract and drop the lines it makes untrue.

**Files affected**:
- `docs/interactives-and-the-tutor.md`: "Actions" becomes "Change requests": the recheck, the parameters rule, the plain label, the outcome table, the late-result wait, the event. Removes "No backend sends action requests today". "Release and testing" gains the staging test of R18 and the release order.
- `docs/chat-firestore-contract.md`: C4 `log` gains the event doc (`action` `setting_change` or `action_result`, its `data`); the `interactive` map gains `actionsJson`; C7 gains `changeRequests`; C11 notes a change request's receipts; the "How AP uses the contract" list gains the change request, and its fake paragraph gains `/set` and `/do` and says `/action` shows any result after a withdrawal, not only an applied one.
- `README.md`: the `/action` line likewise ("plus one more row if the interactive applies the action after the request timed out" becomes any late result).

**Estimated diff size**: ~90 lines

The release order goes in "Release and testing": the `actionsJson` step makes report-service's rules refuse every turn doc, and every completed-run log doc, whose interactive declares actions, until REPORT-232's rules are deployed to the same Firebase project. Staging activities run AP master, so the branch merges only once REPORT-232's rules are on `report-service-dev`, and an AP production release follows their deploy to `report-service-pro`.

---

### Pin the interactive API prereleases

**Summary**: Once Doug publishes LARA-237's prereleases to npm, `package.json` pins `@concord-consortium/interactive-api-host` `0.16.0-pre.0` and `@concord-consortium/lara-interactive-api` `1.17.0-pre.0` exactly, and `package-lock.json` follows (`npx yalc remove --all`, then `npm install` under nvm). The branch then builds and tests from npm alone. Lands last, before the PR.

**Files affected**: `package.json`, `package-lock.json`.

**Estimated diff size**: ~20 lines

## Open Questions

### RESOLVED: Judgment call: a pure outcome module rather than logic inside the presenter
**Options considered**: A) `change-outcome.ts` with the table as pure functions; B) all of it inside `showChange`.
**Decision**: A. The table is the part most likely to be wrong and the part ForeverLearning reads; as pure functions it gets one exhaustive test per row without a mock interactive, and the presenter's tests cover only sequencing.

### RESOLVED: Judgment call: how long to wait for a late result
**Options considered**: A) 5 s after the timeout; B) until the reply timeout (75 s); C) no wait, the no-result row at once.
**Decision**: A. A 1.17.0 interactive answers the cancel as it closes the dialog, in the same task, so seconds are ample; B holds the next directive for over a minute more; C would never use the late result LARA-237 was built to send.

### RESOLVED: Judgment call: declarations as one JSON string
**Options considered**: A) `actionsJson`; B) a list of maps.
**Decision**: A, for the same reason as `contextJson`: a parameter schema is free-form JSON that Firestore may refuse, and report-service already parses a JSON string from the same map.

## Self-Review

Roles: commit reviewer, test writer, Senior Engineer, operator, Security Engineer. Each finding was checked against the code, the LARA-237 sources or report-service's rules before it was written, and each had one defensible correction, fixed in place.

### Commit reviewer

#### RESOLVED: the presenter step carried a stub for the next step
The presenter step added `writeChangeEvent` to the channel interface and stubbed it in both transports for the step after it to replace. The event step now comes first and adds the interface member with its real implementations, so every step's code is final when committed.

### Senior Engineer

#### RESOLVED: an over-long directive id could reach the event
`fitsReceiptLimits` guarded only the reserved path, as for a highlight, but a change request also puts its id in the event's `directive_id`, which the contract caps at 128; a reply without `needsReservation` (the fake's) would have sent one over. The check now runs first on every path, with a test.

#### RESOLVED: `textBoldSegments` lives in the chat component
Importing it from `chat.tsx` would pull the component, its stylesheet and `use-chat` into the presenter's module graph. It moves unchanged to `text-bold.ts` with its tests, one definition for both callers.

### Operator

#### RESOLVED: merging before REPORT-232's rules breaks staging turns
report-service's rules check the `interactive` map with `hasOnly(['interactiveId', 'targets', 'basis', 'contextJson'])`, so a map with `actionsJson` is refused, and Wildfire declares actions whenever the host offers AI. Staging runs AP master, so a merge ahead of the rules deploy would fail every Wildfire turn on staging. The docs step now records the order, and R17 already requires it.

### Test writer

Every named test was checked against the harness the plan provides: `MockInteractivePhone` records `aiAction` and `cancelAiAction` posts and fakes `aiActions`, `aiContext` and `aiActionResult`; the AI manager's 120 s timeout and the late wait run under jest fake timers; `requestContext` is answered as `turn-interactive.test.ts` answers it. No finding.


### Second pass (commit reviewer, test writer, Senior Engineer)

Each finding was confirmed in the code (and the first with `tsc` 4.9 on a throwaway copy of the union) before it was written, and fixed in place.

#### RESOLVED: the reader step did not compile on its own
Adding `change` to `ITutorDirective` makes `drain`'s bare `else` read `directive.tour` on a `change` (TS2339). The reader step now narrows that branch to `tour`.

#### RESOLVED: the directive-id paragraph misread the highlight reader
`readTargetedHighlight` already drops an id over 128 with `isId`; nothing reaches the presenter's warning from Firestore. The change reader keeps `isId` like it, with a reader test.

#### RESOLVED: the sidebar suite would lose its presenter
`chat-sidebar.test.tsx`'s mocked transport has no `writeChangeEvent`, so the stricter `directiveChannelOf` would build no presenter. Added to the event step.

#### RESOLVED: `from` read from a context the interactive may not have refreshed
Wildfire pushes a context on run changes and after each assisted outcome, not on the student's own setup edits (`connect-ai.ts`, `ai-context.ts`), so an edit made while the reply was generated left `from` stale. `from` now comes from a fresh context asked before the synchronous recheck, with a test that tells the two apart.

#### RESOLVED: prose that LARA-237's late results make untrue, and a duplicated join
`addLateActionResultListener`'s comment, the fake paragraph in `chat-firestore-contract.md` and the README's `/action` line say only an applied late result arrives; each is now listed for update. `plainLabel` repeated `chat.tsx`'s inline join, so both use `plainText` in `text-bold.ts`.
