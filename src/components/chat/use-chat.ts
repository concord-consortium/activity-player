// `useChat` hook.
//
// A partial rewrite of steps-copilot's `usePerformChat`: it keeps the compose/optimistic/serial
// shape but DROPS the `TurnKind`/`META_SENTINEL`/`LOG_SENTINEL`/`classify()` sentinel machinery —
// the live Firestore docs carry an explicit `kind`, and the structured `userText:null` reply
// replaces sentinel pairing. Transport-agnostic: it drives the sidebar off any `ChatTransport`
// (DebugTransport here; FirestoreTransport).
import { useCallback, useEffect, useRef, useState } from "react";
import { ChatConversationState, ChatStatus, ChatTransport, ChatTurn, kIdleState } from "./transport";
import { kTutorUnavailable, RecoveryAction } from "./chat-contract";

export interface UseChatResult {
  turns: ChatTurn[];
  status: ChatStatus;
  error: string | null;
  // The code behind `error`, shown small beside it; absent for a send or recovery failure.
  errorCode?: string;
  pending: boolean;
  sendMessage: (text: string) => Promise<void>;
  header: string;
  state: ChatConversationState;
  // Resolves true when the transport accepted the action.
  recover?: (action: RecoveryAction) => Promise<boolean>;
}

export interface UseChatOptions {
  transport: ChatTransport;
  header: string;
}

export function useChat({ transport, header }: UseChatOptions): UseChatResult {
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [conversationState, setConversationState] = useState<ChatConversationState>(kIdleState);
  const [sendError, setSendError] = useState<string | null>(null);

  // Re-subscribe whenever the transport instance changes, resetting transient UI state so a
  // conversation swap doesn't carry the previous conversation's status or error into the new one
  // before its first snapshot arrives.
  useEffect(() => {
    setSendError(null);
    setConversationState(kIdleState);
    setTurns([]);
    return transport.subscribe(setTurns, setConversationState);
  }, [transport]);

  // A write refused after the panel moved to another transport belongs to the old conversation.
  const activeTransport = useRef(transport);
  activeTransport.current = transport;

  // An authoritative `status:"error"` shows as the unavailable message (rather than an infinite
  // spinner) unless the recovery row is explaining it. Derived, so it clears when the status does,
  // while a send failure is separate state that survives a status change.
  const statusError = conversationState.status === "error" && !conversationState.recoveryOffered;
  const error = sendError ?? (statusError ? kTutorUnavailable : null);
  const errorCode = !sendError && statusError ? conversationState.errorCode : undefined;

  // Typing indicator follows the (effective) status. The live transport folds its optimistic
  // "a just-sent user message awaits a reply" check into the status it emits — computed from the raw
  // doc stream, so a silent `userText:null` reply clears it and it never spins forever.
  const pending = conversationState.status === "generating";

  const sendMessage = useCallback(async (text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    setSendError(null);
    try {
      await transport.sendUserMessage(trimmed);
    } catch (e) {
      if (activeTransport.current === transport) {
        setSendError((e as Error)?.message || "Failed to send your message. Please try again.");
      }
      throw e;
    }
  }, [transport]);

  const recover = useCallback(async (action: RecoveryAction) => {
    setSendError(null);
    try {
      await transport.recover?.(action);
      return true;
    } catch (e) {
      if (activeTransport.current === transport) {
        setSendError((e as Error)?.message || "That did not work. Please try again.");
      }
      return false;
    }
  }, [transport]);

  return {
    turns, status: conversationState.status, error, ...(errorCode ? { errorCode } : {}), pending, sendMessage, header, state: conversationState,
    ...(transport.recover ? { recover } : {}),
  };
}
