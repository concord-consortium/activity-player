// An assistant with no backend, for `?chatDebug=fake`: canned replies, highlights, error codes
// and every delivery state, driven by the message text so tests can reach each one, through the
// same ChatTurn and ChatConversationState shapes the live transport emits.
import { ChatConversationState, ChatTransport, ChatTurn } from "./transport";
import { ChatDelivery, DeliveryState, noticeText, recoveryAction, RecoveryAction } from "./chat-contract";

// Every reply and state change after a send or recovery arrives in a later task, as a real
// backend's would.
const nextTask = () => new Promise<void>(resolve => setTimeout(resolve, 0));

const kFakeCodes: Record<DeliveryState, string> = {
  retryable: "HTTP_429", unknown: "DELIVERY_UNCONFIRMED", failed: "FAKE_TURN_FAILED",
  blocked: "FAKE_IDEMPOTENCY_CONFLICT", closed: "FAKE_SESSION_ENDED",
};

export class FakeAssistantTransport implements ChatTransport {
  private turns: ChatTurn[] = [];
  private state: ChatConversationState = { status: "idle", recoveryOffered: false };
  private seq = 0;
  private onTurns?: (turns: ChatTurn[]) => void;
  private onState?: (state: ChatConversationState) => void;

  subscribe(onTurns: (t: ChatTurn[]) => void, onState: (s: ChatConversationState) => void) {
    this.onTurns = onTurns; this.onState = onState;
    this.emit();
    return () => { this.onTurns = undefined; this.onState = undefined; };
  }

  // The fake does not take interactive logs.
  setLogForwarding() { /* no logs */ }

  async sendUserMessage(text: string) {
    if (this.state.recoveryOffered) throw new Error("Resolve the saved message before sending another one.");
    const userId = this.push({ sender: "user", text });
    this.setState({ status: "generating", recoveryOffered: false });
    await nextTask();
    const command = text.trim().toLowerCase();
    const failure = (["retryable", "unknown", "failed", "blocked", "closed"] as DeliveryState[])
      .find(s => command === `/${s}`);
    if (failure) {
      this.push({ sender: "system", text: noticeText(failure, undefined) });
      const delivery: ChatDelivery = {
        id: `fake-delivery-${this.seq++}`, messageId: userId, state: failure, code: kFakeCodes[failure],
      };
      this.setState({ status: failure === "closed" ? "idle" : "error", delivery, recoveryOffered: true });
    } else if (command === "/error") {
      this.setState({ status: "error", errorCode: "FAKE_ERROR", recoveryOffered: false });
    } else {
      const highlight = command === "/highlight";
      this.push({
        sender: "assistant",
        text: highlight ? "Look at the wind controls and the terrain map." : `You said: "${text}". What do you notice?`,
        ...(highlight ? { highlights: [{ label: "Wind speed" }, { label: "Terrain map" }] } : {}),
      });
      this.setState({ status: "idle", recoveryOffered: false });
    }
  }

  async recover(action: RecoveryAction) {
    const delivery = this.state.delivery;
    if (!delivery || recoveryAction(delivery.state) !== action) {
      throw new Error("This recovery action is no longer available.");
    }
    await nextTask();
    if (action === "retry") {
      this.push({ sender: "system", text: noticeText(delivery.state, "recovered") });
      this.push({ sender: "assistant", text: "Here is the reply to your saved message." });
    } else if (action === "continue") {
      this.push({ sender: "system", text: noticeText(delivery.state, "continued") });
    } else {
      this.push({ sender: "system", text: noticeText("new_session", undefined) });
    }
    this.setState({ status: "idle", recoveryOffered: false });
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
