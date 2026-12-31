import { addHostedInteractive, resetInteractiveHostForTests, setHostedSupport } from "./interactive-host";
import { buildTurnInteractive, interactiveMap, kMaxActionsJson } from "./turn-interactive";
import { MockInteractivePhone } from "../../test-utils/mock-interactive-phone";

const flush = async () => {
  for (let i = 0; i < 10; i++) {
    await Promise.resolve();
  }
};

describe("buildTurnInteractive", () => {
  let phone: MockInteractivePhone;
  beforeEach(() => {
    phone = new MockInteractivePhone();
    addHostedInteractive("a", phone);
    phone.fakeMessage("aiContext", { context: { wind: "latest" } });
  });
  afterEach(() => {
    resetInteractiveHostForTests();
    jest.useRealTimers();
  });

  it("asks a supporting interactive for a fresh context and carries it with the basis it produced", async () => {
    setHostedSupport("a", { aiConversation: true });
    const built = buildTurnInteractive("a");
    const requests = phone.postsOf("getAiContext");
    expect(requests).toHaveLength(1);
    phone.fakeMessage("aiContext", { context: { wind: "fresh" }, hostRequestId: requests[0].content.hostRequestId });
    const map = await built;
    expect(map?.contextJson).toBe(JSON.stringify({ wind: "fresh" }));
    expect(map?.basis.stateCursor).toBe("2");
  });

  it("uses the latest context when the interactive does not answer within 2 s", async () => {
    jest.useFakeTimers();
    setHostedSupport("a", { aiConversation: true });
    let map: Awaited<ReturnType<typeof buildTurnInteractive>> | undefined;
    buildTurnInteractive("a").then(m => { map = m; });
    jest.advanceTimersByTime(1999);
    await flush();
    expect(map).toBeUndefined();
    jest.advanceTimersByTime(1);
    await flush();
    expect(map?.contextJson).toBe(JSON.stringify({ wind: "latest" }));
  });

  it("uses the latest context, without asking, for an interactive that does not support the conversation", async () => {
    const map = await buildTurnInteractive("a");
    expect(phone.postsOf("getAiContext")).toHaveLength(0);
    expect(map?.contextJson).toBe(JSON.stringify({ wind: "latest" }));
  });

  it("uses a turn's own context without asking for another", async () => {
    setHostedSupport("a", { aiConversation: true });
    const map = await buildTurnInteractive("a", { wind: "turn" });
    expect(phone.postsOf("getAiContext")).toHaveLength(0);
    expect(map?.contextJson).toBe(JSON.stringify({ wind: "turn" }));
  });

  it("keeps the map without the context when the context cannot be written as JSON", () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const cyclic: any = { wind: 3 };
    cyclic.self = cyclic;
    const map = interactiveMap("a", cyclic);
    expect(map).toMatchObject({ interactiveId: "a", targets: [] });
    expect(map).not.toHaveProperty("contextJson");
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("an interactive with no declared actions has no actionsJson key", () => {
    setHostedSupport("a", { aiConversation: true });
    expect("actionsJson" in interactiveMap("a")!).toBe(false);
  });

  it("carries the declared actions as sent, kind included", () => {
    setHostedSupport("a", { aiConversation: true });
    const actions = [
      { name: "wind-speed", label: "Wind speed", description: "Wind in mph", kind: "setting",
        parameters: { type: "object", properties: { value: { type: "number", minimum: 0 } } } },
      { name: "start", label: "Start", kind: "command", parameters: { type: "object", properties: {} } },
    ];
    phone.fakeMessage("aiActions", { actions });
    expect(JSON.parse(interactiveMap("a")!.actionsJson!)).toEqual(actions);
  });

  it("leaves out actions over 16,384 characters with a warning, and keeps the rest of the map", () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    setHostedSupport("a", { aiConversation: true });
    phone.fakeMessage("aiActions", { actions: [
      { name: "start", label: "Start", description: "x".repeat(kMaxActionsJson), kind: "command", parameters: {} },
    ] });
    const map = interactiveMap("a", { wind: 3 });
    expect(map).toMatchObject({ interactiveId: "a", targets: [], contextJson: "{\"wind\":3}" });
    expect(map).not.toHaveProperty("actionsJson");
    expect(warn).toHaveBeenCalledWith("AI action list from a is too large to send");
    warn.mockRestore();
  });

  it("carries actions of exactly 16,384 characters and leaves out one more", () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    setHostedSupport("a", { aiConversation: true });
    const base = { name: "start", label: "Start", description: "", kind: "command", parameters: {} };
    const pad = kMaxActionsJson - JSON.stringify([base]).length;
    phone.fakeMessage("aiActions", { actions: [{ ...base, description: "x".repeat(pad) }] });
    expect(interactiveMap("a")!.actionsJson).toHaveLength(kMaxActionsJson);
    phone.fakeMessage("aiActions", { actions: [{ ...base, description: "x".repeat(pad + 1) }] });
    expect(interactiveMap("a")).not.toHaveProperty("actionsJson");
    warn.mockRestore();
  });

  it("is undefined for an interactive that is not hosted", () => {
    expect(interactiveMap("gone")).toBeUndefined();
  });
});
