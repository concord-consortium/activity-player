import { act, renderHook } from "@testing-library/react-hooks";
import { useChat } from "./use-chat";
import { kTutorUnavailable } from "./chat-contract";
import { ChatConversationState, ChatStatus, ChatTransport, DebugTransport } from "./transport";
import { Activity } from "../../types";
import { getVisiblePages } from "../../utilities/page-walk";
import _activity from "../../data/version-2/sample-new-sections-activity-1.json";

const activity = _activity as unknown as Activity;
const page = getVisiblePages(activity)[1];

describe("useChat with DebugTransport", () => {
  it("seeds the debug page system prompt up front (no send needed) and echoes on send", async () => {
    const transport = new DebugTransport({ activity, page });
    const { result } = renderHook(() => useChat({ transport, header: "Chat about: Page 2" }));

    // the page prompt is present immediately — so it shows on open, including right after a page change
    expect(result.current.turns).toHaveLength(1);
    expect(result.current.turns[0].sender).toBe("assistant");
    expect(result.current.turns[0].variant).toBe("debug");
    // the REAL client-derived page context is shown, bracketed by placeholders for the two server-only
    // pieces (generic prompt + sim map) — the removed AP tutor-prompt body is no longer duplicated here
    expect(result.current.turns[0].text).toContain("Page 2 of");            // real page context
    expect(result.current.turns[0].text).toContain("generic tutor prompt"); // [1] server-only placeholder
    expect(result.current.turns[0].text).toContain("per-sim prompt");       // [3] server-only placeholder
    expect(result.current.turns[0].text).not.toContain("Never reveal answers"); // server-owned, not client-side
    expect(result.current.header).toBe("Chat about: Page 2");

    await act(async () => { await result.current.sendMessage("hello tutor"); });

    expect(result.current.turns).toHaveLength(3);
    expect(result.current.turns[1]).toMatchObject({ sender: "user", text: "hello tutor" });
    expect(result.current.turns[2].sender).toBe("assistant");
    expect(result.current.status).toBe("idle");
    expect(result.current.pending).toBe(false);
  });

  it("ignores empty/whitespace messages (leaving only the seeded prompt)", async () => {
    const transport = new DebugTransport({ activity, page });
    const { result } = renderHook(() => useChat({ transport, header: "h" }));
    await act(async () => { await result.current.sendMessage("   "); });
    expect(result.current.turns).toHaveLength(1);
    expect(result.current.turns[0].variant).toBe("debug");
  });

  it("drives the pending indicator from the (effective) status", () => {
    let emitState: (s: ChatConversationState) => void = () => undefined;
    const emitStatus = (status: ChatStatus) => emitState({ status, recoveryOffered: false });
    const transport: ChatTransport = {
      subscribe: (onTurns, onState) => {
        emitState = onState;
        onTurns([]); onState({ status: "idle", recoveryOffered: false });
        return () => undefined;
      },
      sendUserMessage: async () => undefined,
      setLogForwarding: () => undefined,
    };
    const { result } = renderHook(() => useChat({ transport, header: "h" }));
    expect(result.current.pending).toBe(false);

    act(() => { emitStatus("generating"); });
    expect(result.current.pending).toBe(true);

    // a silent (userText:null) reply returns the effective status to idle → indicator clears
    act(() => { emitStatus("idle"); });
    expect(result.current.pending).toBe(false);

    act(() => { emitStatus("error"); });
    expect(result.current.pending).toBe(false);
  });

  it("surfaces an error when status becomes error", () => {
    let emitState: (s: ChatConversationState) => void = () => undefined;
    const emitStatus = (status: ChatStatus) => emitState({ status, recoveryOffered: false });
    const transport: ChatTransport = {
      subscribe: (onTurns, onState) => { emitState = onState; onTurns([]); onState({ status: "idle", recoveryOffered: false }); return () => undefined; },
      sendUserMessage: async () => undefined,
      setLogForwarding: () => undefined,
    };
    const { result } = renderHook(() => useChat({ transport, header: "h" }));
    expect(result.current.error).toBeNull();
    act(() => { emitStatus("error"); });
    expect(result.current.error).toBe(kTutorUnavailable);
  });

  it("retracts the unavailable error once the conversation recovers", () => {
    let emitState: (s: ChatConversationState) => void = () => undefined;
    const emitStatus = (status: ChatStatus) => emitState({ status, recoveryOffered: false });
    const transport: ChatTransport = {
      subscribe: (onTurns, onState) => { emitState = onState; onTurns([]); onState({ status: "idle", recoveryOffered: false }); return () => undefined; },
      sendUserMessage: async () => undefined,
      setLogForwarding: () => undefined,
    };
    const { result } = renderHook(() => useChat({ transport, header: "h" }));

    // A conversation whose parent doc still carries status:"error" from an earlier failure shows the
    // banner on its first snapshot...
    act(() => { emitStatus("error"); });
    expect(result.current.error).toBe(kTutorUnavailable);

    // ...and must clear it once a later drain succeeds, rather than leaving a stale error sitting
    // underneath the tutor's own replies for the life of the page.
    act(() => { emitStatus("generating"); });
    expect(result.current.error).toBeNull();

    act(() => { emitStatus("error"); });
    expect(result.current.error).toBe(kTutorUnavailable);
    act(() => { emitStatus("idle"); });
    expect(result.current.error).toBeNull();
  });

  it("does not retract a sendMessage failure when the status changes", async () => {
    let emitState: (s: ChatConversationState) => void = () => undefined;
    const emitStatus = (status: ChatStatus) => emitState({ status, recoveryOffered: false });
    const transport: ChatTransport = {
      subscribe: (onTurns, onState) => { emitState = onState; onTurns([]); onState({ status: "idle", recoveryOffered: false }); return () => undefined; },
      sendUserMessage: async () => { throw new Error("write rejected"); },
      setLogForwarding: () => undefined,
    };
    const { result } = renderHook(() => useChat({ transport, header: "h" }));

    await act(async () => { await result.current.sendMessage("hi").catch(() => undefined); });
    expect(result.current.error).toBe("write rejected");

    // the status effect owns only its own message — an unrelated transition must leave this one alone
    act(() => { emitStatus("generating"); });
    expect(result.current.error).toBe("write rejected");

    // nor does the parent's code attach to it
    act(() => { emitState({ status: "error", errorCode: "PROVIDER_ERROR", recoveryOffered: false }); });
    expect(result.current.error).toBe("write rejected");
    expect(result.current.errorCode).toBeUndefined();
  });

  it("shows the parent's error code with the unavailable message", () => {
    let emitState: (s: ChatConversationState) => void = () => undefined;
    const transport: ChatTransport = {
      subscribe: (onTurns, onState) => { emitState = onState; onTurns([]); onState({ status: "idle", recoveryOffered: false }); return () => undefined; },
      sendUserMessage: async () => undefined,
      setLogForwarding: () => undefined,
    };
    const { result } = renderHook(() => useChat({ transport, header: "h" }));
    act(() => { emitState({ status: "error", errorCode: "PROVIDER_ERROR", recoveryOffered: false }); });
    expect(result.current.error).toBe("The tutor isn't available right now. Try again in a minute.");
    expect(result.current.errorCode).toBe("PROVIDER_ERROR");
  });

  it("shows no unavailable message while the recovery row is offered", () => {
    let emitState: (s: ChatConversationState) => void = () => undefined;
    const transport: ChatTransport = {
      subscribe: (onTurns, onState) => { emitState = onState; onTurns([]); onState({ status: "idle", recoveryOffered: false }); return () => undefined; },
      sendUserMessage: async () => undefined,
      setLogForwarding: () => undefined,
    };
    const { result } = renderHook(() => useChat({ transport, header: "h" }));
    const delivery = { id: "d1", messageId: "m1", state: "failed" as const, code: "DEVELOPER_INVALID_REQUEST" };
    act(() => { emitState({ status: "error", errorCode: "PROVIDER_ERROR", delivery, recoveryOffered: true }); });
    expect(result.current.error).toBeNull();
    expect(result.current.state.delivery).toEqual(delivery);
  });

  it("exposes recover only when the transport supports it, and shows a recover failure", async () => {
    const recoverFn = jest.fn().mockRejectedValue(new Error("recover rejected"));
    const transport: ChatTransport = {
      subscribe: (onTurns, onState) => { onTurns([]); onState({ status: "idle", recoveryOffered: false }); return () => undefined; },
      sendUserMessage: async () => undefined,
      setLogForwarding: () => undefined,
      recover: recoverFn,
    };
    const { result } = renderHook(() => useChat({ transport, header: "h" }));
    let accepted: boolean | undefined;
    await act(async () => { accepted = await result.current.recover?.("retry"); });
    expect(accepted).toBe(false);
    expect(recoverFn).toHaveBeenCalledWith("retry");
    expect(result.current.error).toBe("recover rejected");

    const debugTransport = new DebugTransport({ activity, page });
    const debug = renderHook(() => useChat({ transport: debugTransport, header: "h" }));
    expect(debug.result.current.recover).toBeUndefined();
  });

  it.each(["send", "recover"])("shows no %s failure from a transport the panel has moved on from", async kind => {
    let reject: (e: Error) => void = () => undefined;
    const refused = () => new Promise<void>((_, r) => { reject = r; });
    const makeTransport = (): ChatTransport => ({
      subscribe: (onTurns, onState) => { onTurns([]); onState({ status: "idle", recoveryOffered: false }); return () => undefined; },
      sendUserMessage: refused,
      setLogForwarding: () => undefined,
      recover: refused,
    });
    const first = makeTransport();
    const { result, rerender } = renderHook(({ transport }) => useChat({ transport, header: "h" }),
      { initialProps: { transport: first } });
    let done: Promise<unknown> = Promise.resolve();
    act(() => {
      done = kind === "send" ? result.current.sendMessage("hi").catch(() => undefined) : result.current.recover!("retry");
    });
    rerender({ transport: makeTransport() });
    await act(async () => { reject(new Error("old write refused")); await done; });
    expect(result.current.error).toBeNull();
  });
});
