// The interactive a turn, or a completed run's log, carries to the conversation: its id, state basis,
// declared targets, context and declared actions. It has no URL, since the backend takes the model's URL from the
// authored activity. The context and actions go as JSON strings because Firestore refuses nested arrays and
// undefined values.
import { JsonObject } from "@concord-consortium/lara-interactive-api";
import { aiManager, basisOf, contextOf, IStateBasis, targetsOf } from "./interactive-host";

export const kMaxContextJson = 16384;
export const kMaxActionsJson = 16384;
export const kMaxTargets = 64;

export interface ITurnInteractive {
  interactiveId: string;
  basis: IStateBasis;
  targets: Array<{ id: string; label: string; visible: boolean }>;
  contextJson?: string;
  // The interactive's declared actions, as it sent them, when it declares any.
  actionsJson?: string;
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

// A value can hold what JSON cannot (a cycle, a BigInt), or be too long; the map then goes without it.
function jsonOf(id: string, what: string, value: unknown, max: number) {
  let json: string;
  try {
    json = JSON.stringify(value);
  } catch (e) {
    console.warn(`${what} from ${id} cannot be sent:`, (e as Error)?.message);
    return undefined;
  }
  if (json.length > max) {
    console.warn(`${what} from ${id} is too large to send`);
    return undefined;
  }
  return json;
}

// Synchronous, from the latest context, for a doc that must not wait on the interactive. Undefined once the
// interactive is gone. The basis is read after the context, so it is the one that context produced.
export function interactiveMap(id: string, context = contextOf(id)): ITurnInteractive | undefined {
  const basis = basisOf(id);
  if (!basis) return undefined;
  const contextJson = context === undefined ? undefined : jsonOf(id, "AI context", context, kMaxContextJson);
  const actions = aiManager.getActions(id);
  const actionsJson = actions.length ? jsonOf(id, "AI action list", actions, kMaxActionsJson) : undefined;
  const targets = targetsOf(id);
  if (targets.length > kMaxTargets) console.warn(`${id} declared more than ${kMaxTargets} guidance targets`);
  return {
    interactiveId: id,
    basis,
    targets: targets.slice(0, kMaxTargets).map(({ id: targetId, label, visible }) => ({ id: targetId, label, visible })),
    ...(contextJson ? { contextJson } : {}),
    ...(actionsJson ? { actionsJson } : {}),
  };
}
