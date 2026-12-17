import { callMatchAssistant } from "../../firebase-db";
import { clearAssistantLookupsForTests, kLookupFailed, matchAssistant, readAssistantMatch } from "./assistant-lookup";

jest.mock("../../firebase-db", () => ({ callMatchAssistant: jest.fn() }));

const mockCall = callMatchAssistant as jest.Mock;
const kUrl = "https://authoring.concord.org/activities/9";

describe("assistant lookup", () => {
  let warn: jest.SpyInstance;

  beforeEach(() => {
    clearAssistantLookupsForTests();
    mockCall.mockReset();
    warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    warn.mockRestore();
    jest.useRealTimers();
  });

  it("resolves a match with its settings", async () => {
    mockCall.mockResolvedValue({
      provider: "foreverlearning", intro: " Hi there ", view: "activity", studentCanChooseView: true,
      pageIds: [3, 4], forwardLogsWhileClosed: true, uploadInteractiveState: true,
    });
    await expect(matchAssistant(kUrl)).resolves.toEqual({
      provider: "foreverlearning", intro: "Hi there", view: "activity", studentCanChooseView: true,
      pageIds: [3, 4], forwardLogsWhileClosed: true, uploadInteractiveState: true,
    });
    expect(mockCall).toHaveBeenCalledWith(kUrl);
  });

  it("resolves null for no match and for a result with no provider", async () => {
    mockCall.mockResolvedValueOnce(null);
    await expect(matchAssistant(kUrl)).resolves.toBeNull();
    expect(readAssistantMatch({ view: "page" })).toBeNull();
  });

  it("reads the view and defaults a missing or unknown one to page", () => {
    expect(readAssistantMatch({ provider: "p", view: "activity" })!.view).toBe("activity");
    expect(readAssistantMatch({ provider: "p", view: "sequence" })!.view).toBe("sequence");
    expect(readAssistantMatch({ provider: "p" })!.view).toBe("page");
    expect(readAssistantMatch({ provider: "p", view: "offering" })!.view).toBe("page");
  });

  it("treats only a literal true as true for the boolean settings", () => {
    expect(readAssistantMatch({ provider: "p", studentCanChooseView: "true", forwardLogsWhileClosed: 1 }))
      .toMatchObject({ studentCanChooseView: false, forwardLogsWhileClosed: false });
    expect(readAssistantMatch({ provider: "p", studentCanChooseView: true, forwardLogsWhileClosed: true }))
      .toMatchObject({ studentCanChooseView: true, forwardLogsWhileClosed: true });
  });

  it("turns uploadInteractiveState on only for a literal true", () => {
    expect(readAssistantMatch({ provider: "p", uploadInteractiveState: true })!.uploadInteractiveState).toBe(true);
    expect(readAssistantMatch({ provider: "p" })!.uploadInteractiveState).toBe(false);
    for (const value of [false, "true", 1]) {
      expect(readAssistantMatch({ provider: "p", uploadInteractiveState: value })!.uploadInteractiveState).toBe(false);
    }
  });

  it("keeps pageIds only when they are a non-empty array of numbers", () => {
    expect(readAssistantMatch({ provider: "p", pageIds: [1, 2] })!.pageIds).toEqual([1, 2]);
    expect(readAssistantMatch({ provider: "p", pageIds: [] })).not.toHaveProperty("pageIds");
    expect(readAssistantMatch({ provider: "p", pageIds: [1, "2"] })).not.toHaveProperty("pageIds");
  });

  it("drops a whitespace intro", () => {
    expect(readAssistantMatch({ provider: "p", intro: "   " })).not.toHaveProperty("intro");
  });

  it("retries a failed call once and resolves the match", async () => {
    jest.useFakeTimers();
    mockCall.mockRejectedValueOnce(new Error("unavailable")).mockResolvedValueOnce({ provider: "openai" });
    const result = matchAssistant(kUrl);
    await jest.advanceTimersByTimeAsync(1000);
    await expect(result).resolves.toMatchObject({ provider: "openai" });
    expect(mockCall).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("gives up after two retries", async () => {
    jest.useFakeTimers();
    mockCall.mockRejectedValue(new Error("not-found"));
    const result = matchAssistant(kUrl);
    await jest.advanceTimersByTimeAsync(999);
    expect(mockCall).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(mockCall).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(4000);
    await expect(result).resolves.toBe(kLookupFailed);
    expect(mockCall).toHaveBeenCalledTimes(3);
    expect(warn).toHaveBeenCalledTimes(3);
  });

  it("calls once for two lookups of the same URL", async () => {
    mockCall.mockResolvedValue({ provider: "openai" });
    await Promise.all([matchAssistant(kUrl), matchAssistant(kUrl)]);
    expect(mockCall).toHaveBeenCalledTimes(1);
  });
});
