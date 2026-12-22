// ForeverLearning's event observation for a log from one interactive, read at the moment the log doc is written:
// run state from the interactive's reported run only (never from its logs), the rest from the host.
import { runOf, tourRunner } from "./interactive-host";

export interface IObservation {
  observation: {
    current: true;
    runActive: boolean;
    completedRun: boolean;
    learnerRequestActive: boolean;
    typing: boolean;
    guidanceActive: boolean;
  };
  runId?: string;
}

export const kMaxRunId = 128;

export function observe(
  interactiveId: string, host: { typing: boolean; learnerRequestActive: boolean }
): IObservation | undefined {
  const run = runOf(interactiveId);
  if (!run) return undefined;
  // The rules would deny the whole log.
  if (run.state !== "idle" && run.runId.length > kMaxRunId) {
    console.warn(`run id from ${interactiveId} is too long to send`);
    return undefined;
  }
  return {
    observation: {
      current: true,
      runActive: run.state === "running",
      completedRun: run.state === "ended" && run.endReason === "completed",
      learnerRequestActive: host.learnerRequestActive,
      typing: host.typing,
      guidanceActive: tourRunner.running,
    },
    ...(run.state !== "idle" ? { runId: run.runId } : {}),
  };
}
