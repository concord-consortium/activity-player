// The page's side of the interactive API's guidance and AI messages: one GuidanceManager, one AiManager and one
// GuidanceTourRunner for every interactive on the page, keyed by the embeddable's ref_id, plus what AP keeps per
// interactive: its state basis and when it was last active. The AI manager keeps each interactive's latest run.
import { v4 as uuidv4 } from "uuid";
import {
  AiActionReport, AiManager, AiTurnHandler, GuidanceManager, GuidanceTourRunner, GuidanceTourStepCheck, IInteractivePhone
} from "@concord-consortium/interactive-api-host";
import {
  IAiReplyStatusMessage, IGuidanceStepStatusMessage, IGuidanceTarget, JsonObject
} from "@concord-consortium/lara-interactive-api";

export interface IStateBasis { stateEpoch: string; stateCursor: string; }

export interface IHostedInteractive {
  id: string;                 // ref_id
  epoch: string;
  cursor: number;
  lastActiveAt: number;       // order of the last context or log, for picking a chat turn's interactive
  guidance: boolean;          // supportedFeatures.guidance since its last hello
}

type Listener = () => void;
type ReplyStatusListener = (interactiveId: string, status: IAiReplyStatusMessage) => void;
type StepStatusListener = (interactiveId: string, status: IGuidanceStepStatusMessage) => void;
type ReloadListener = (interactiveId: string) => void;
type LateActionResultListener = (interactiveId: string, hostRequestId: string, result: AiActionReport) => void;

const interactives = new Map<string, IHostedInteractive>();
const listeners = new Set<Listener>();
const replyStatusListeners = new Set<ReplyStatusListener>();
const stepStatusListeners = new Set<StepStatusListener>();
const reloadListeners = new Set<ReloadListener>();
const retireListeners = new Set<ReloadListener>();
const lateActionResultListeners = new Set<LateActionResultListener>();
let turnHandler: AiTurnHandler | undefined;
let tourStepGate: GuidanceTourStepCheck | undefined;

const changed = () => listeners.forEach(l => l());
let activityCount = 0;
const touch = (id: string) => { const e = interactives.get(id); if (e) e.lastActiveAt = ++activityCount; };

export const guidanceManager = new GuidanceManager({
  onTargetsChange: changed,
  onStepStatus: (interactiveId, status) => stepStatusListeners.forEach(l => l(interactiveId, status)),
});
// How long a turn waits for its interactive's fresh context, and for the page's saves.
export const kTurnPrepareMs = 2000;

export const aiManager = new AiManager({
  contextTimeoutMs: kTurnPrepareMs,
  // Called for every context the interactive sends: a push, an answer to getAiContext, or a turn's context.
  onContextChange: (id, context) => {
    const entry = interactives.get(id);
    if (entry && context) { entry.cursor += 1; touch(id); }
    changed();
  },
  onRunChange: changed,
  onActionsChange: changed,
  onTurnRequest: (id, request) => turnHandler ? turnHandler(id, request) : { error: "unavailable" },
  onReplyStatus: (id, status) => replyStatusListeners.forEach(l => l(id, status)),
  onLateActionResult: (id, hostRequestId, result) => lateActionResultListeners.forEach(l => l(id, hostRequestId, result)),
});
export const tourRunner = new GuidanceTourRunner(guidanceManager, {
  beforeStep: (step, position) => tourStepGate ? tourStepGate(step, position) : true,
});

// Called on every hello: an interactive that reloaded starts a new epoch.
export function addHostedInteractive(id: string, phone: IInteractivePhone) {
  if (interactives.has(id)) noteHostedReload(id);
  interactives.set(id, { id, epoch: uuidv4(), cursor: 0, lastActiveAt: 0, guidance: false });
  guidanceManager.addInteractive(id, phone);
  aiManager.addInteractive(id, phone);
  changed();
}
export function removeHostedInteractive(id: string) {
  retireListeners.forEach(l => l(id));
  guidanceManager.removeInteractive(id);
  aiManager.removeInteractive(id);
  interactives.delete(id);
  changed();
}
export function setHostedSupport(id: string, features: { guidance?: boolean; aiConversation?: boolean }) {
  guidanceManager.setSupported(id, !!features.guidance);
  const entry = interactives.get(id);
  if (entry) entry.guidance = !!features.guidance;
  aiManager.setSupported(id, !!features.aiConversation);
}
export const noteInteractiveActivity = touch;
// For a reload that removes the interactive before its next hello, which then looks like a first one.
export function noteHostedReload(id: string) {
  retireListeners.forEach(l => l(id));
  reloadListeners.forEach(l => l(id));
}

export function basisOf(id: string): IStateBasis | undefined {
  const e = interactives.get(id);
  return e && { stateEpoch: e.epoch, stateCursor: String(e.cursor) };
}
export const runOf = (id: string) => aiManager.getRun(id);
export const targetsOf = (id: string): IGuidanceTarget[] => guidanceManager.getTargets(id);
export const contextOf = (id: string): JsonObject | undefined => aiManager.getContext(id);
export const isHosted = (id: string) => interactives.has(id);
export const supportsGuidance = (id: string) => !!interactives.get(id)?.guidance;
export const hostedIds = () => Array.from(interactives.keys());

// The interactive a typed chat turn is about. Only the current page's interactives are mounted, so every hosted
// interactive is on the current page.
export function turnInteractive(): string | undefined {
  let best: IHostedInteractive | undefined;
  interactives.forEach(e => {
    const declares = targetsOf(e.id).length > 0 || contextOf(e.id) !== undefined;
    if (declares && (!best || e.lastActiveAt > best.lastActiveAt)) best = e;
  });
  return best?.id;
}

export const onHostChange = (l: Listener) => { listeners.add(l); return () => { listeners.delete(l); }; };

// Returns a cleanup that clears the slot only while it still holds this handler.
export const setTurnHandler = (handler: AiTurnHandler) => {
  turnHandler = handler;
  return () => { if (turnHandler === handler) turnHandler = undefined; };
};
// Awaited before each tour step is shown; false fails the tour at that step. Returns a cleanup that clears the
// slot only while it still holds this gate.
export const setTourStepGate = (gate: GuidanceTourStepCheck) => {
  tourStepGate = gate;
  return () => { if (tourStepGate === gate) tourStepGate = undefined; };
};
export const addReplyStatusListener = (l: ReplyStatusListener) => {
  replyStatusListeners.add(l);
  return () => { replyStatusListeners.delete(l); };
};
export const addStepStatusListener = (l: StepStatusListener) => {
  stepStatusListeners.add(l);
  return () => { stepStatusListeners.delete(l); };
};
// An action applied after the host withdrew it, which the timeout or a cancel had already settled.
export const addLateActionResultListener = (l: LateActionResultListener) => {
  lateActionResultListeners.add(l);
  return () => { lateActionResultListeners.delete(l); };
};

export const addReloadListener = (l: ReloadListener) => {
  reloadListeners.add(l);
  return () => { reloadListeners.delete(l); };
};
// Called while an interactive's run, basis and targets can still be read, just before they are reset: on
// removal, and before a reload's listeners.
export const addRetireListener = (l: ReloadListener) => {
  retireListeners.add(l);
  return () => { retireListeners.delete(l); };
};

export function resetInteractiveHostForTests() {
  tourRunner.cancel();
  hostedIds().forEach(removeHostedInteractive);
  listeners.clear();
  replyStatusListeners.clear();
  stepStatusListeners.clear();
  reloadListeners.clear();
  retireListeners.clear();
  lateActionResultListeners.clear();
  turnHandler = undefined;
  tourStepGate = undefined;
}
