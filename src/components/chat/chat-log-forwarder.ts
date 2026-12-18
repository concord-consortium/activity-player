// Cross-component bridge for forwarding interactive logs into the active chat.
//
// `managed-interactive`'s `handleLog` lives in a different subtree from the ChatSidebar, so the
// mounted transport registers itself here as the single "active log sink" while it forwards logs.
// handleLog builds an (MC-enriched, spam-filtered) payload and hands it to the sink. When no chat
// is forwarding (flag off, unsupported page, panel closed, etc.) there is no sink and forwarding is
// a no-op.

export interface ChatLogPayload {
  interactive_id: string;
  interactive_url: string;
  action: string;
  value?: unknown;
  data?: unknown;
  // The page and page visit the emitting interactive was on when the log was queued.
  pageId?: number;
  pageVisitId?: string;
}

export interface ChatLogSink {
  forwardLog(payload: ChatLogPayload): void;
  currentPageId?(): number;
  currentPageVisitId?(): string;
}

// Viewport-visibility log actions emitted by the shared interactive runtime (not by any sim's domain
// logic) as an embeddable scrolls in/out of view. Exact strings so meaningful domain actions that merely
// contain "scroll" (e.g. "SliderScrolled") are NOT caught.
const VIEWPORT_VISIBILITY_ACTIONS = new Set(["scrolled into view", "scrolled out of view"]);

// Map an opaque multiple-choice choice id to its human label using the emitting embeddable's
// authored_state. MC logs carry only an opaque `target_value` ("2"), so without this the tutor
// reads "2" instead of "Overall increase". The choice shape is coded defensively — authored_state
// choice objects vary (`content` / `text` / `label`).
const mcChoiceLabel = (authoredState: any, choiceId: unknown): string | undefined => {
  const choices = authoredState?.choices;
  if (!Array.isArray(choices)) return undefined;
  const match = choices.find((c: any) => c != null && String(c.id) === String(choiceId));
  if (!match) return undefined;
  const label = match.content ?? match.text ?? match.label;
  return typeof label === "string" ? label : undefined;
};

// Build the payload to forward for one interactive log, or null to drop it. Pure + defensively
// coded (the MC field shape is an observed runtime contract, not a typed shape in this codebase).
export const buildForwardedLog = (params: {
  logData: any;
  interactiveId: string;
  interactiveUrl: string;
  authoredState?: any;
}): ChatLogPayload | null => {
  const { logData, interactiveId, interactiveUrl, authoredState } = params;
  const action = String(logData?.action ?? "");
  if (!action) return null;
  // precautionary generic spam drop (mouse-move/-button); a no-op for the pilot wildfire
  // sim but keeps lab/MW-style frameworks that do flood from fanning out into billed calls.
  if (/mouse/i.test(action)) return null;
  // Drop viewport-visibility telemetry the shared interactive runtime emits for ANY embeddable as it
  // scrolls in/out of view — zero tutoring value, and each one is a Firestore write + a report-service
  // wake-up (the dominant noise source in practice). Matched as EXACT strings, not a loose /scroll/,
  // so a real domain action like "SliderScrolled" is still forwarded.
  if (VIEWPORT_VISIBILITY_ACTIONS.has(action)) return null;

  let data = logData?.data;
  // MC choice-map enrichment (client-side; exposes nothing new — the client already holds
  // authored_state). Add the readable label alongside the opaque id rather than replacing it.
  if (data && data.target_name === "answer" && data.target_value != null && authoredState) {
    const label = mcChoiceLabel(authoredState, data.target_value);
    if (label) {
      data = { ...data, target_label: label };
    }
  }

  return { interactive_id: interactiveId, interactive_url: interactiveUrl, action, value: logData?.value, data };
};

// Trailing-edge coalesce window. The spec lists a client-side spam drop AND debounce as required cost
// controls; only the drop above had shipped. Server-side coalescing bounds the token cost but not the
// per-log Firestore write and function invocation, and a steady trickle at idle bills a turn each time.
export const kLogCoalesceMs = 3000;

// Keyed by page visit, interactive AND action: a burst of the same action (a slider dragged across
// its range) collapses to one forwarded doc carrying the latest state, while two genuinely
// different actions from the same interactive both survive. Keying on the interactive alone would
// silently discard the earlier of two distinct actions.
const coalesceKey = (payload: ChatLogPayload): string =>
  `${payload.pageVisitId ?? ""}::${payload.interactive_id}::${payload.action}`;

interface PendingLog {
  payload: ChatLogPayload;
  timer: ReturnType<typeof setTimeout>;
}

const pendingLogs = new Map<string, PendingLog>();

// Trailing edge of a FIXED window opened by the first log of a burst — later logs in the window
// replace the payload but do not push the deadline out. (A restart-on-every-log debounce would let a
// continuous stream starve forever and never forward anything.)
const flushPendingLog = (key: string): void => {
  const entry = pendingLogs.get(key);
  if (!entry) return;
  pendingLogs.delete(key);
  activeSink?.forwardLog(entry.payload);
};

const forwardNow = (keep: (entry: PendingLog) => boolean): void => {
  pendingLogs.forEach((entry, key) => {
    if (!keep(entry)) return;
    clearTimeout(entry.timer);
    pendingLogs.delete(key);
    activeSink?.forwardLog(entry.payload);
  });
};

// Forwards an interactive's queued logs at once, while what they are written with can still be read.
export const flushPendingLogsFor = (interactiveId: string): void => {
  forwardNow(entry => entry.payload.interactive_id === interactiveId);
};

// Forwards every queued log at once, when the sink is about to go and the logs are still its own.
export const flushPendingLogsTo = (sink: ChatLogSink): void => {
  if (activeSink === sink) forwardNow(() => true);
};

// Drop anything still in flight. Called on any sink change: a queued payload belongs to the
// conversation that was active when it was built, and must never land in a different one.
const discardPendingLogs = (): void => {
  pendingLogs.forEach(entry => clearTimeout(entry.timer));
  pendingLogs.clear();
};

// Convenience for callers (managed-interactive): build + forward to the active sink, if any.
export const forwardInteractiveLog = (params: {
  logData: any;
  interactiveId: string;
  interactiveUrl: string;
  authoredState?: any;
}): void => {
  const sink = getChatLogSink();
  if (!sink) return;
  const built = buildForwardedLog(params);
  if (!built) return;
  // Stamped now: only the current page's interactives are mounted, so the log came from it, and a
  // page change before the coalesce window closes must not move it to the next page.
  const pageId = sink.currentPageId?.();
  const pageVisitId = sink.currentPageVisitId?.();
  const payload: ChatLogPayload = {
    ...built, ...(pageId != null ? { pageId } : {}), ...(pageVisitId != null ? { pageVisitId } : {}),
  };
  const key = coalesceKey(payload);
  const entry = pendingLogs.get(key);
  if (entry) {
    entry.payload = payload; // newest state wins; the window's deadline is untouched
    return;
  }
  pendingLogs.set(key, { payload, timer: setTimeout(() => flushPendingLog(key), kLogCoalesceMs) });
};

let activeSink: ChatLogSink | null = null;

export const registerChatLogSink = (sink: ChatLogSink): void => {
  if (activeSink !== sink) discardPendingLogs();
  activeSink = sink;
};

// Only clear if the caller is still the registered sink (avoids a late unmount clobbering a newer
// sink that registered during a page swap).
export const unregisterChatLogSink = (sink: ChatLogSink): void => {
  if (activeSink === sink) {
    discardPendingLogs();
    activeSink = null;
  }
};

export const getChatLogSink = (): ChatLogSink | null => activeSink;
