// The page's side of the interactive API's guidance and AI messages: one GuidanceManager, one AiManager and one
// GuidanceTourRunner for every interactive on the page, keyed by the embeddable's ref_id, plus what AP keeps per
// interactive: its state basis and when it was last active. The AI manager keeps each interactive's latest run.
import { v4 as uuidv4 } from "uuid";
import {
  AiActionReport, AiManager, AiTurnDecision, AiTurnHandler, AiTurnRequest, GuidanceManager, GuidanceTourRunner,
  GuidanceTourStepCheck, IInteractivePhone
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
// The interactive's own wait for aiTurnStarted: lara-interactive-api's defaultAiTurnTimeout, copied because
// importing a value from that package bundles its whole client into the page.
export const kInteractiveTurnAckMs = 10000;
// Room left, once a held turn reaches its handler, for the turn doc's write and the answer's way back.
export const kTurnWriteMarginMs = 2000;
// How long a turn that arrives before the chat panel sets its handler waits for one.
export const kTurnHandlerWaitMs = kInteractiveTurnAckMs - kTurnPrepareMs - kTurnWriteMarginMs;

const kUnavailable: AiTurnDecision = { error: "unavailable" };
interface IHeldTurn {
  id: string;
  request: AiTurnRequest;
  answer: (decision: AiTurnDecision | Promise<AiTurnDecision>) => void;
  timer: ReturnType<typeof setTimeout>;
  epoch: string | undefined;
  cursor: number;             // its interactive's cursor once the turn's own context was counted
}
let heldTurns: IHeldTurn[] = [];
const declines = new Set<symbol>();

const answerHeld = (held: IHeldTurn[], decide: (h: IHeldTurn) => AiTurnDecision | Promise<AiTurnDecision>) => {
  heldTurns = heldTurns.filter(h => !held.includes(h));
  held.forEach(h => { clearTimeout(h.timer); h.answer(decide(h)); });
};
// A newer turn from the same control means the interactive gave up on a held help press; a held typed question
// is never replaced.
const repeats = (held: IHeldTurn, id: string, request: AiTurnRequest) =>
  held.id === id && held.request.targetId === request.targetId && !held.request.text;
const holdTurn = (id: string, request: AiTurnRequest) => new Promise<AiTurnDecision>(resolve => {
  answerHeld(heldTurns.filter(h => repeats(h, id, request)), () => kUnavailable);
  const held: IHeldTurn = {
    id, request, answer: resolve, timer: setTimeout(() => {
      console.warn(`[chat] a turn from ${id} waited ${kTurnHandlerWaitMs} ms for the tutor; answered unavailable`);
      answerHeld([held], () => kUnavailable);
    }, kTurnHandlerWaitMs),
    epoch: interactives.get(id)?.epoch,
    cursor: interactives.get(id)?.cursor ?? 0,
  };
  heldTurns.push(held);
});
// Its interactive reloaded or left, so the AI manager posts the answer nowhere and the handler never sees it.
const dropHeldTurns = (id: string) => answerHeld(heldTurns.filter(h => h.id === id), () => kUnavailable);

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
  onTurnRequest: (id, request) => turnHandler ? turnHandler(id, request)
    : declines.size ? kUnavailable : holdTurn(id, request),
  onReplyStatus: (id, status) => replyStatusListeners.forEach(l => l(id, status)),
  onLateActionResult: (id, hostRequestId, result) => lateActionResultListeners.forEach(l => l(id, hostRequestId, result)),
});
export const tourRunner = new GuidanceTourRunner(guidanceManager, {
  beforeStep: (step, position) => tourStepGate ? tourStepGate(step, position) : true,
});

// Called on every hello: an interactive that reloaded starts a new epoch.
export function addHostedInteractive(id: string, phone: IInteractivePhone) {
  dropHeldTurns(id);
  if (interactives.has(id)) noteHostedReload(id);
  interactives.set(id, { id, epoch: uuidv4(), cursor: 0, lastActiveAt: 0, guidance: false });
  guidanceManager.addInteractive(id, phone);
  aiManager.addInteractive(id, phone);
  changed();
}
export function removeHostedInteractive(id: string) {
  dropHeldTurns(id);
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
    const declares = targetsOf(e.id).length > 0 || contextOf(e.id) !== undefined || aiManager.getActions(e.id).length > 0;
    if (declares && (!best || e.lastActiveAt > best.lastActiveAt)) best = e;
  });
  return best?.id;
}

export const onHostChange = (l: Listener) => { listeners.add(l); return () => { listeners.delete(l); }; };

// A held turn's own context goes with it only while it is still its interactive's latest, so the turn's
// context and basis agree.
const deliverable = ({ id, request, cursor }: IHeldTurn): AiTurnRequest => {
  if (!request.context || interactives.get(id)?.cursor === cursor) return request;
  const { context, ...rest } = request;
  return rest;
};
// Returns a cleanup that clears the slot only while it still holds this handler. Held turns go to the handler in
// the order they arrived, in a microtask, so the caller's remaining synchronous work runs first; a turn whose
// interactive was replaced, or that finds no handler set, by then is answered unavailable.
export const setTurnHandler = (handler: AiTurnHandler) => {
  turnHandler = handler;
  answerHeld(heldTurns.slice(), h => Promise.resolve().then(() => {
    if (interactives.get(h.id)?.epoch !== h.epoch || !turnHandler) return kUnavailable;
    return turnHandler(h.id, deliverable(h));
  }));
  return () => { if (turnHandler === handler) turnHandler = undefined; };
};
// Until the returned release is called, turns are answered unavailable at once: for a page that knows no turn
// handler will come.
export const declineTurns = () => {
  const token = Symbol("decline");
  declines.add(token);
  answerHeld(heldTurns.slice(), () => kUnavailable);
  return () => { declines.delete(token); };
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
// The result of an action the host withdrew, applied or not, arriving after its timeout or a cancel settled the
// request.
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
  declines.clear();
  tourStepGate = undefined;
}
