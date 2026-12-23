// Identity gate + path inputs for live chat.
//
// A learner's conversation is keyed on the Firebase uid and the offering; an anonymous run's on its
// run key. `learnerKey` is populated only for authenticated learners, so teachers/researchers get
// no identity, and every chat write from them would be rejected by the rules anyway. Anonymous
// PREVIEW runs go offline (disableNetwork()) so the trigger never fires, and "preview" is too short
// for the anonymous rules (`run_key` > 10 chars).
// So live chat is for authenticated learners and real online anonymous runs ONLY.
import { IPortalData, IAnonymousPortalData } from "../../portal-types";

// Owner fields carried on every browser-written chat doc — the subset of the identity fields `answers`
// docs carry that chat scopes/ownership-checks on (snake_case, value-checked against the auth token by
// the Firestore rules).
export interface ChatOwnerFields {
  run_key?: string;
  platform_user_id?: string;
  platform_id?: string;
  context_id?: string;
  resource_link_id?: string;
}

export interface ChatIdentity {
  source: string;              // {source} = database.sourceKey
  runKey?: string;             // an anonymous run's run key: its conversation {key}
  ownerFields: ChatOwnerFields;
  activityUrl?: string;        // activity/sequence URL; the backend uses only its host
  // An authenticated learner's conversation is keyed on the Firebase uid and the offering.
  learner?: { uid: string; offeringId: string };
}

const kMinRunKeyLength = 10; // anonymousCreate() requires run_key > 10 chars

export function getChatIdentity(
  portalData: IPortalData | IAnonymousPortalData | null | undefined,
  uid?: string
): ChatIdentity | null {
  if (!portalData) return null;

  if (portalData.type === "anonymous") {
    const runKey = portalData.runKey;
    // Exclude preview (offline; "preview" is also too short) and any too-short run key.
    if (!runKey || runKey === "preview" || runKey.length <= kMinRunKeyLength) return null;
    return {
      source: portalData.database.sourceKey,
      runKey,
      ownerFields: { run_key: runKey },
      activityUrl: portalData.resourceUrl,
    };
  }

  // authenticated: signed-in learners in an offering only, since the conversation path needs the uid
  // and the offering
  if (portalData.userType !== "learner" || !portalData.learnerKey || !uid || !portalData.resourceLinkId) {
    return null;
  }
  return {
    source: portalData.database.sourceKey,
    ownerFields: {
      platform_user_id: portalData.platformUserId?.toString(),
      platform_id: portalData.platformId,
      context_id: portalData.contextId,
      resource_link_id: portalData.resourceLinkId,
    },
    // resourceUrl, NOT offering.activityUrl. The offering's `activity_url` is the Portal's LAUNCH url
    // (`https://activity-player.concord.org/?activity=<encoded authoring url>`), whose host is not on the
    // function's AUTHORING_HOSTS allowlist, so resolveActivityUrl rejects it with "disallowed activity
    // host" and the turn dies with status:"error". That only shows up when the FIRST turn of a
    // conversation is a typed message: a log-first turn installs the prompt via the trusted default host
    // and never validates this field, which is what masked it in production. resourceUrl is the same
    // getResourceUrl() value the anonymous branch sends, and it resolves to the authoring URL.
    activityUrl: portalData.resourceUrl,
    learner: { uid, offeringId: portalData.resourceLinkId },
  };
}

// Inputs to the chat mount gate, as plain booleans plus the resolved identity, so the composed
// decision is testable on its own. It lived inline in App.renderActivity, where the individual
// helpers had unit tests but the assembled gate — the thing that actually enforces EXT-2 (no chat on
// single-page activities) and EXT-7 (no chat on the completion page) — had none.
export interface ChatGateInputs {
  chatEnabled: boolean;           // the ?chat / localStorage flag
  idle: boolean;                  // the idle-timeout screen is showing
  hasError: boolean;              // an app-level error screen is showing
  isSinglePageActivity: boolean;  // EXT-2 — a single-page layout has no per-page scoping to chat about
  isContentPage: boolean;         // false on the activity intro page (currentPage === 0)
  isCompletionPage: boolean;      // EXT-7 — the completion page is not a content page to tutor on
  identity: ChatIdentity | null;  // learner/anonymous identity with a usable conversation key
}

export function shouldShowChat(inputs: ChatGateInputs): boolean {
  const {
    chatEnabled, idle, hasError, isSinglePageActivity, isContentPage, isCompletionPage, identity,
  } = inputs;
  return chatEnabled
    && !idle
    && !hasError
    && !isSinglePageActivity
    && isContentPage
    && !isCompletionPage
    && !!identity;
}

// States the page cannot leave by waiting. The identity is settled before the activity renders, so a page
// without one never gets a tutor.
export function pageHasNoTutor(inputs: ChatGateInputs): boolean {
  const { chatEnabled, isSinglePageActivity, isContentPage, isCompletionPage, identity } = inputs;
  return !chatEnabled || isSinglePageActivity || !isContentPage || isCompletionPage || !identity;
}
