// Research logs for guidance steps: every status an interactive reports for a step AP showed, and every end
// the host decided itself, as one TutorGuidanceStep event each.
import { GuidanceStepEnd } from "@concord-consortium/interactive-api-host";
import { IGuidanceStepStatusMessage } from "@concord-consortium/lara-interactive-api";
import { Logger } from "../../lib/logger";

export interface IGuidanceStepDetails {
  targetId?: string;
  tourId?: string;
  index?: number;
  count?: number;
  directiveId?: string;
  directiveStepId?: string;
}

export interface IGuidanceStepLog extends IGuidanceStepDetails {
  interactiveId: string;
  stepId?: string;
  status: string;
  reason?: string;
}

const kHostEnds = ["timeout", "gone", "unsupported", "ended"];

// What AP knows of each step it showed, by the guidance manager's step id, until the step is over.
const tracked = new Map<string, IGuidanceStepDetails & { interactiveId: string }>();

const defined = (o: Record<string, unknown>) => {
  const result: Record<string, unknown> = {};
  Object.keys(o).forEach(k => { if (o[k] !== undefined) result[k] = o[k]; });
  return result;
};

export function logGuidanceStep({ interactiveId, ...rest }: IGuidanceStepLog) {
  Logger.log({ event: "TutorGuidanceStep", interactive_id: interactiveId, parameters: defined({ ...rest }) });
}

export function trackStep(stepId: string, details: IGuidanceStepDetails & { interactiveId: string }) {
  tracked.set(stepId, details);
}

// For addStepStatusListener.
export function logStepStatus(interactiveId: string, { stepId, status, reason }: IGuidanceStepStatusMessage) {
  logGuidanceStep({ ...tracked.get(stepId), interactiveId, stepId, status, reason });
}

// Logs a step's end when the host decided it (the interactive reported nothing), and forgets the step.
export function logHostEnd(stepId: string, end: GuidanceStepEnd) {
  const details = tracked.get(stepId);
  tracked.delete(stepId);
  if (!details || !kHostEnds.includes(end.status)) return;
  logGuidanceStep({ ...details, stepId, status: end.status });
}
