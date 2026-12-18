import { clearAnswerSavesForTests, registerStateSaver, saveAndSettle, trackAnswerWrite } from "./answer-saves";

const deferred = <T = void>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

// Starts a wait whose `done` turns true when it finishes.
const startWait = (timeoutMs = 2000) => {
  const state = { done: false };
  void saveAndSettle(timeoutMs).then(() => { state.done = true; });
  return state;
};

describe("answer saves", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    clearAnswerSavesForTests();
    jest.useRealTimers();
  });

  it("asks every registered interactive to save, and finishes at once with nothing to wait for", async () => {
    const saves = [jest.fn(() => Promise.resolve()), jest.fn(() => Promise.resolve())];
    registerStateSaver("q1", saves[0]);
    registerStateSaver("q2", saves[1]);
    const wait = startWait();
    await jest.advanceTimersByTimeAsync(0);
    saves.forEach(save => expect(save).toHaveBeenCalledTimes(1));
    expect(wait.done).toBe(true);
  });

  it("waits for the answer write a save starts, not only for the save", async () => {
    const write = deferred();
    registerStateSaver("q1", () => {
      trackAnswerWrite(write.promise);
      return Promise.resolve();
    });
    const wait = startWait();
    await jest.advanceTimersByTimeAsync(1000);
    expect(wait.done).toBe(false);
    write.resolve();
    await jest.advanceTimersByTimeAsync(0);
    expect(wait.done).toBe(true);
  });

  it("waits for a write tracked while another is pending", async () => {
    const first = deferred();
    const second = deferred();
    trackAnswerWrite(first.promise);
    const wait = startWait();
    trackAnswerWrite(second.promise);
    first.resolve();
    await jest.advanceTimersByTimeAsync(0);
    expect(wait.done).toBe(false);
    second.resolve();
    await jest.advanceTimersByTimeAsync(0);
    expect(wait.done).toBe(true);
  });

  it("gives up at the timeout on a save that never answers", async () => {
    registerStateSaver("q1", () => new Promise<void>(() => undefined));
    const wait = startWait();
    await jest.advanceTimersByTimeAsync(1999);
    expect(wait.done).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    expect(wait.done).toBe(true);
  });

  it("gives up at the timeout on a write that never commits", async () => {
    trackAnswerWrite(new Promise(() => undefined));
    const wait = startWait();
    await jest.advanceTimersByTimeAsync(1999);
    expect(wait.done).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    expect(wait.done).toBe(true);
  });

  it("does not wait on a save or a write that fails", async () => {
    const write = deferred();
    registerStateSaver("q1", () => Promise.reject(new Error("did not save")));
    registerStateSaver("q2", () => {
      trackAnswerWrite(write.promise);
      return Promise.resolve();
    });
    const wait = startWait();
    write.reject(new Error("permission-denied"));
    await jest.advanceTimersByTimeAsync(0);
    expect(wait.done).toBe(true);
  });

  it("drops a write once it settles, so a later wait does not hold on it", async () => {
    const write = deferred();
    trackAnswerWrite(write.promise);
    write.resolve();
    await jest.advanceTimersByTimeAsync(0);
    const wait = startWait();
    await jest.advanceTimersByTimeAsync(0);
    expect(wait.done).toBe(true);
  });

  it("ignores a missing write", async () => {
    trackAnswerWrite(undefined);
    const wait = startWait();
    await jest.advanceTimersByTimeAsync(0);
    expect(wait.done).toBe(true);
  });

  it("unregisters a saver only while it is still the one registered for its id", async () => {
    const first = jest.fn(() => Promise.resolve());
    const second = jest.fn(() => Promise.resolve());
    const unregisterFirst = registerStateSaver("q1", first);
    const unregisterSecond = registerStateSaver("q1", second);
    unregisterFirst();
    await saveAndSettle(2000);
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
    unregisterSecond();
    await saveAndSettle(2000);
    expect(second).toHaveBeenCalledTimes(1);
  });
});
