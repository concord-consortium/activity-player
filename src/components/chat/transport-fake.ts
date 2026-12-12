// An assistant with no backend, for `?chatDebug=fake`: canned replies, highlights, error codes
// and every delivery state, driven by the message text so tests can reach each one, through the
// same ChatTurn and ChatConversationState shapes the live transport emits.
import { ChatConversationState, ChatTransport, ChatTurn, kIdleState } from "./transport";
import {
  ChatDelivery, DeliveryState, kRecoveryUnavailable, kSendWhileRecoveryOffered, noticeText, recoveryAction, RecoveryAction
} from "./chat-contract";

const kFakeCodes: Record<DeliveryState, string> = {
  retryable: "HTTP_429", unknown: "DELIVERY_UNCONFIRMED", failed: "FAKE_TURN_FAILED",
  blocked: "FAKE_IDEMPOTENCY_CONFLICT", closed: "FAKE_SESSION_ENDED",
};

// ForeverLearning's own codes for the outcomes whose line follows the code rather than the state.
const kCodeCommands: Record<string, { state: DeliveryState; code: string }> = {
  "/policy": { state: "failed", code: "DEVELOPER_POLICY_BLOCKED" },
  "/paused": { state: "retryable", code: "DEVELOPER_MISUSE_COOLDOWN" },
};

export class FakeAssistantTransport implements ChatTransport {
  private turns: ChatTurn[] = [];
  private state: ChatConversationState = kIdleState;
  private seq = 0;
  private onTurns?: (turns: ChatTurn[]) => void;
  private onState?: (state: ChatConversationState) => void;

  subscribe(onTurns: (t: ChatTurn[]) => void, onState: (s: ChatConversationState) => void) {
    this.onTurns = onTurns; this.onState = onState;
    this.emit();
    return () => { this.onTurns = undefined; this.onState = undefined; };
  }

  setLogForwarding() { /* no logs */ }

  // Resolves once the message is recorded; the reply follows in a later task, as a real backend's would.
  async sendUserMessage(text: string) {
    if (this.state.recoveryOffered) throw new Error(kSendWhileRecoveryOffered);
    const userId = this.push({ sender: "user", text });
    this.setState({ status: "generating", recoveryOffered: false });
    setTimeout(() => this.reply(text, userId), 0);
  }

  // Resolves once the action is accepted; its outcome follows in a later task.
  async recover(action: RecoveryAction) {
    const delivery = this.state.delivery;
    if (!delivery || recoveryAction(delivery.state) !== action) {
      throw new Error(kRecoveryUnavailable);
    }
    setTimeout(() => this.recovered(action, delivery.state), 0);
  }

  private reply(text: string, userId: string) {
    const command = text.trim().toLowerCase();
    const state = (["retryable", "unknown", "failed", "blocked", "closed"] as DeliveryState[])
      .find(s => command === `/${s}`);
    const failure = Object.prototype.hasOwnProperty.call(kCodeCommands, command)
      ? kCodeCommands[command] : state && { state, code: kFakeCodes[state] };
    if (failure) {
      this.push({ sender: "system", text: noticeText(failure.state, undefined) });
      const delivery: ChatDelivery = {
        id: `fake-delivery-${this.seq++}`, messageId: userId, state: failure.state, code: failure.code,
      };
      this.setState({ status: failure.state === "closed" ? "idle" : "error", delivery, recoveryOffered: true });
    } else if (command === "/error") {
      this.setState({ status: "error", errorCode: "FAKE_ERROR", recoveryOffered: false });
    } else {
      const highlight = command === "/highlight";
      this.push({
        sender: "assistant",
        text: highlight ? "Look at the wind controls and the terrain map." : `You said: "${text}". What do you notice?`,
        ...(highlight ? { highlights: [{ label: "Wind speed" }, { label: "Terrain map" }] } : {}),
      });
      this.setState(kIdleState);
    }
  }

  private recovered(action: RecoveryAction, state: DeliveryState) {
    if (action === "retry") {
      this.push({ sender: "system", text: noticeText(state, "recovered") });
      this.push({ sender: "assistant", text: "Here is the reply to your saved message." });
    } else if (action === "continue") {
      this.push({ sender: "system", text: noticeText(state, "continued") });
    } else {
      this.push({ sender: "system", text: noticeText("new_session", undefined) });
    }
    this.setState(kIdleState);
  }

  private push(turn: Omit<ChatTurn, "id">): string {
    const id = `fake-${this.seq++}`;
    this.turns.push({ id, ...turn });
    this.emit();
    return id;
  }

  private setState(state: ChatConversationState) { this.state = state; this.emit(); }

  private emit() { this.onTurns?.([...this.turns]); this.onState?.(this.state); }
}
