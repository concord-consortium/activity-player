import { addHostedInteractive, resetInteractiveHostForTests, setHostedSupport } from "./interactive-host";
import { buildTurnInteractive, interactiveMap } from "./turn-interactive";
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

  it("is undefined for an interactive that is not hosted", () => {
    expect(interactiveMap("gone")).toBeUndefined();
  });
});
