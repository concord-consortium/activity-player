// What a tutor's change request leaves behind: the directive's final receipt and the event the tutor gets in its
// next context, from the interactive's result (ForeverLearning's ap-setting-changes contract, sections 5 and 6).
import { AiActionOutcome, AiActionReport } from "@concord-consortium/interactive-api-host";
import { AiActionStatus, IAiActionDeclaration, JsonObject } from "@concord-consortium/lara-interactive-api";
import { v4 as uuidv4 } from "uuid";
import { ChangeValue, ITutorChangeRequest, kMaxChangeString, kMaxIdLength, textLength } from "./chat-contract";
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
// timeout withdrew it, or no result once the request was sent.
export type ChangeEnd =
  | { kind: "result"; outcome: AiActionOutcome }
  | { kind: "late"; report: AiActionReport }
  | { kind: "noResult" };

// The detail values the contract allows; anything else goes as null.
export const detailValue = (v: unknown): DetailValue =>
  (typeof v === "number" && Number.isFinite(v)) || typeof v === "boolean"
  || (typeof v === "string" && v.length > 0 && textLength(v) <= kMaxChangeString) ? v as DetailValue : null;

// A made-up id says it is AP's, so an inferred confirmation is never mistaken for one the interactive reported.
const idOrNew = (id: string | undefined) => id && textLength(id) <= kMaxIdLength ? id : `ap-${uuidv4()}`;

// `{}` for an action that takes no value, else the one parameter the declaration's schema lists.
export function parametersFor(declaration: IAiActionDeclaration, value: ChangeValue):
    Record<string, unknown> | undefined {
  const properties = declaration.parameters?.properties;
  const names = properties && typeof properties === "object" ? Object.keys(properties) : [];
  if (value === null) return names.length === 0 ? {} : undefined;
  return names.length === 1 ? { [names[0]]: value } : undefined;
}

export const kindFor = (op: ITutorChangeRequest["op"]) => op === "set" ? "setting" : "command";

export const declarationFor = (declarations: IAiActionDeclaration[], change: ITutorChangeRequest) =>
  declarations.find(d => d.name === change.targetId && d.kind === kindFor(change.op));

const kOnTime: Record<AiActionStatus, ChangeEventOutcome> = {
  applied: "applied", declined: "rejected", refused: "failed", failed: "failed",
};

export interface IChangeResult { receipt: FinalReceipt; event?: IChangeEvent; }

// `from` is the setting's value before the request; `to` its value after an applied one (unused otherwise).
export function changeResult(change: ITutorChangeRequest, end: ChangeEnd, from: DetailValue,
                             to: DetailValue): IChangeResult {
  const setting = change.op === "set";
  const event = (ended: ChangeEventOutcome, confirmationId?: string, changeId?: string): IChangeEvent => ({
    name: setting ? "setting_change" : "action_result",
    directive_id: change.directiveId,
    authorization_ref: idOrNew(confirmationId),
    command_id: idOrNew(changeId),
    outcome: ended,
    details: setting
      ? { target_id: change.targetId, requested: change.value, from, to: ended === "applied" ? to : from }
      : { target_id: change.targetId, requested: change.value },
  });
  // Wildfire answers at once when it cannot open its confirmation, so a request still pending was on screen.
  if (end.kind === "noResult") return { receipt: "rendered", event: event("failed") };
  const report = end.kind === "late" ? end.report : end.outcome;
  if (!("confirmationId" in report) || !report.confirmationId) return { receipt: "unavailable" };
  const outcome = end.kind === "late" ? (report.status === "applied" ? "applied" : "failed") : kOnTime[report.status];
  return { receipt: "rendered", event: event(outcome, report.confirmationId, report.changeId) };
}

export const settingValue = (context: JsonObject | undefined, targetId: string) => detailValue(context?.[targetId]);
