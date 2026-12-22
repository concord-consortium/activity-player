// The interactive a turn, or a completed run's log, carries to the conversation: its id, state basis,
// declared targets and context. It has no URL, since the backend takes the model's URL from the authored
// activity. The context goes as a JSON string because Firestore refuses nested arrays and undefined values.
import { JsonObject } from "@concord-consortium/lara-interactive-api";
import { aiManager, basisOf, contextOf, IStateBasis, targetsOf } from "./interactive-host";

export const kMaxContextJson = 16384;
export const kMaxTargets = 64;

export interface ITurnInteractive {
  interactiveId: string;
  basis: IStateBasis;
  targets: Array<{ id: string; label: string; visible: boolean }>;
  contextJson?: string;
}

// A turn that carries its own context uses it: the AI manager has already stored it and advanced the cursor.
// Otherwise asks for a fresh one, falling back to the latest when the interactive does not answer in time.
export async function buildTurnInteractive(id: string, turnContext?: JsonObject) {
  let context = turnContext;
  if (!context) {
    const fresh = await aiManager.requestContext(id);
    context = fresh.status === "ok" ? fresh.context : contextOf(id);
  }
  return interactiveMap(id, context);
}

// A context can hold what JSON cannot (a cycle, a BigInt); the map then goes without it.
function contextJsonOf(id: string, context: JsonObject) {
  try {
    return JSON.stringify(context);
  } catch (e) {
    console.warn(`AI context from ${id} cannot be sent:`, (e as Error)?.message);
    return undefined;
  }
}

// Synchronous, from the latest context, for a doc that must not wait on the interactive. Undefined once the
// interactive is gone. The basis is read after the context, so it is the one that context produced.
export function interactiveMap(id: string, context = contextOf(id)): ITurnInteractive | undefined {
  const basis = basisOf(id);
  if (!basis) return undefined;
  const json = context === undefined ? undefined : contextJsonOf(id, context);
  if (json && json.length > kMaxContextJson) console.warn(`AI context from ${id} is too large to send`);
  const targets = targetsOf(id);
  if (targets.length > kMaxTargets) console.warn(`${id} declared more than ${kMaxTargets} guidance targets`);
  return {
    interactiveId: id,
    basis,
    targets: targets.slice(0, kMaxTargets).map(({ id: targetId, label, visible }) => ({ id: targetId, label, visible })),
    ...(json && json.length <= kMaxContextJson ? { contextJson: json } : {}),
  };
}
