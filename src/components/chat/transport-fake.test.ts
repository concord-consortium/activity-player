import { FakeAssistantTransport } from "./transport-fake";
import { ChatConversationState, ChatTurn } from "./transport";
import { noticeText } from "./chat-contract";

describe("FakeAssistantTransport", () => {
  let transport: FakeAssistantTransport;
  let turns: ChatTurn[];
  let state: ChatConversationState;

  beforeEach(() => {
    jest.useFakeTimers();
    transport = new FakeAssistantTransport();
    transport.subscribe(t => { turns = t; }, s => { state = s; });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  const send = async (text: string) => {
    const sent = transport.sendUserMessage(text);
    jest.runAllTimers();
    await sent;
  };
  const recover = async (action: "retry" | "continue" | "new_session") => {
    const recovered = transport.recover(action);
    jest.runAllTimers();
    await recovered;
  };
  const texts = () => turns.map(t => `${t.sender}: ${t.text}`);

  it("starts idle with no turns", () => {
    expect(turns).toEqual([]);
    expect(state).toEqual({ status: "idle", recoveryOffered: false });
  });

  it("resolves the send before the reply, which arrives in a later task", async () => {
    await transport.sendUserMessage("hello");
    expect(texts()).toEqual(["user: hello"]);
    expect(state.status).toBe("generating");
    jest.runAllTimers();
    expect(texts()).toEqual(["user: hello", 'assistant: You said: "hello". What do you notice?']);
    expect(state).toEqual({ status: "idle", recoveryOffered: false });
  });

  it("sends highlights for /highlight", async () => {
    await send("/highlight");
    expect(texts()).toEqual(["user: /highlight", "assistant: Look at the wind controls and the terrain map."]);
    expect(state).toEqual({ status: "idle", recoveryOffered: false });
    expect(turns[1].highlights).toEqual([{ label: "Wind speed" }, { label: "Terrain map" }]);
  });

  it("reports an error code for /error with no recovery", async () => {
    await send("/error");
    expect(state).toEqual({ status: "error", errorCode: "FAKE_ERROR", recoveryOffered: false });
    expect(turns).toHaveLength(1);
  });

  it.each([
    ["retryable", "HTTP_429", "error"],
    ["unknown", "DELIVERY_UNCONFIRMED", "error"],
    ["failed", "FAKE_TURN_FAILED", "error"],
    ["blocked", "FAKE_IDEMPOTENCY_CONFLICT", "error"],
    ["closed", "FAKE_SESSION_ENDED", "idle"],
  ] as const)("offers recovery for /%s", async (deliveryState, code, status) => {
    await send(`/${deliveryState}`);
    expect(turns[1]).toMatchObject({ sender: "system", text: noticeText(deliveryState, undefined) });
    expect(state).toMatchObject({ status, recoveryOffered: true, delivery: { state: deliveryState, code, messageId: turns[0].id } });
  });

  it.each([
    ["/policy", "failed", "DEVELOPER_POLICY_BLOCKED", "continue"],
    ["/paused", "retryable", "DEVELOPER_MISUSE_COOLDOWN", "retry"],
  ] as const)("offers %s with ForeverLearning's code and its state's action", async (command, deliveryState, code, action) => {
    await send(command);
    expect(turns[1]).toMatchObject({ sender: "system", text: noticeText(deliveryState, undefined) });
    expect(state).toMatchObject({ status: "error", recoveryOffered: true, delivery: { state: deliveryState, code } });
    await recover(action);
    expect(state.recoveryOffered).toBe(false);
  });

  it("refuses a send while recovery is offered", async () => {
    await send("/failed");
    await expect(transport.sendUserMessage("again")).rejects.toThrow();
    expect(turns).toHaveLength(2);
  });

  it("retries a saved message with a recovered notice and a reply, in a later task", async () => {
    await send("/retryable");
    await transport.recover("retry");
    expect(turns).toHaveLength(2);
    jest.runAllTimers();
    expect(texts().slice(2)).toEqual([
      `system: ${noticeText("retryable", "recovered")}`,
      "assistant: Here is the reply to your saved message.",
    ]);
    expect(state).toEqual({ status: "idle", recoveryOffered: false });
  });

  it("continues past a failed message", async () => {
    await send("/failed");
    await recover("continue");
    expect(texts().slice(2)).toEqual([`system: ${noticeText("failed", "continued")}`]);
    expect(state.recoveryOffered).toBe(false);
  });

  it("starts a new session after a closed one", async () => {
    await send("/closed");
    await recover("new_session");
    expect(texts().slice(2)).toEqual([`system: ${noticeText("new_session", undefined)}`]);
    expect(state.recoveryOffered).toBe(false);
  });

  it("refuses a recovery action that does not match the delivery", async () => {
    await send("/failed");
    await expect(transport.recover("retry")).rejects.toThrow();
    expect(state.recoveryOffered).toBe(true);
  });

  it("refuses a recovery action once recovery is done", async () => {
    await send("/failed");
    await recover("continue");
    await expect(transport.recover("continue")).rejects.toThrow();
  });

  it("refuses recovery for a blocked message", async () => {
    await send("/blocked");
    await expect(transport.recover("retry")).rejects.toThrow();
  });
});
