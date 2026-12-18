// Asks report-service which assistant matches the activity or sequence. The server routes every turn
// itself; the answer selects client behavior, the pages the chat shows on and its initial view, so a
// call that still fails after two retries hides the chat (kLookupFailed).
import { callMatchAssistant } from "../../firebase-db";
import { ChatView, readChatView } from "./chat-contract";

export interface AssistantMatch {
  provider: string;
  intro?: string;
  view: ChatView;
  studentCanChooseView: boolean;
  // The pages the chat appears on; absent means every content page.
  pageIds?: number[];
  forwardLogsWhileClosed: boolean;
  uploadInteractiveState: boolean;
}

export const kLookupFailed = "failed";
export type AssistantLookup = AssistantMatch | null | typeof kLookupFailed;

const kRetryDelaysMs = [1000, 4000];
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const lookups = new Map<string, Promise<AssistantLookup>>();

export const readAssistantMatch = (value: any): AssistantMatch | null => {
  if (!value || typeof value.provider !== "string") return null;
  const intro = typeof value.intro === "string" && value.intro.trim() ? value.intro.trim() : undefined;
  const view = readChatView(value.view);
  const studentCanChooseView = value.studentCanChooseView === true;
  const pageIds = Array.isArray(value.pageIds) && value.pageIds.length > 0
    && value.pageIds.every((id: unknown) => typeof id === "number") ? value.pageIds as number[] : undefined;
  const forwardLogsWhileClosed = value.forwardLogsWhileClosed === true;
  const uploadInteractiveState = value.uploadInteractiveState === true;
  return {
    provider: value.provider, view, studentCanChooseView, forwardLogsWhileClosed, uploadInteractiveState,
    ...(intro ? { intro } : {}), ...(pageIds ? { pageIds } : {}),
  };
};

const lookUp = async (resourceUrl: string): Promise<AssistantLookup> => {
  for (let attempt = 0; ; attempt++) {
    try {
      return readAssistantMatch(await callMatchAssistant(resourceUrl));
    } catch (e) {
      const retrying = attempt < kRetryDelaysMs.length;
      console.warn(`[chat] assistant lookup failed; ${retrying ? "retrying" : "hiding the tutor"}:`,
        (e as Error)?.message);
      if (!retrying) return kLookupFailed;
      await wait(kRetryDelaysMs[attempt]);
    }
  }
};

export const matchAssistant = (resourceUrl: string): Promise<AssistantLookup> => {
  let lookup = lookups.get(resourceUrl);
  if (!lookup) {
    lookup = lookUp(resourceUrl);
    lookups.set(resourceUrl, lookup);
  }
  return lookup;
};

export const clearAssistantLookupsForTests = () => lookups.clear();
