// An in-memory stand-in for `navigator.locks`, enough for exclusive named locks, abort signals and
// `query()`. Install it on `navigator` for a test and remove it afterward.
type Callback = (lock: unknown) => Promise<void> | void;

export class FakeLockManager {
  private held = new Set<string>();
  private queues = new Map<string, Array<() => void>>();

  async request(name: string, options: { signal?: AbortSignal }, callback: Callback) {
    if (options.signal?.aborted) throw new Error("aborted");
    if (this.held.has(name)) {
      await new Promise<void>((resolve, reject) => {
        const queue = this.queues.get(name) ?? [];
        queue.push(resolve);
        this.queues.set(name, queue);
        options.signal?.addEventListener("abort", () => {
          this.queues.set(name, (this.queues.get(name) ?? []).filter(waiter => waiter !== resolve));
          reject(new Error("aborted"));
        });
      });
    }
    this.held.add(name);
    try {
      return await callback({ name });
    } finally {
      const next = this.queues.get(name)?.shift();
      if (!next) this.held.delete(name);
      next?.();
    }
  }

  async query() {
    return { held: Array.from(this.held).map(name => ({ name })) };
  }

  isHeld(name: string) {
    return this.held.has(name);
  }

  isWaiting(name: string) {
    return (this.queues.get(name) ?? []).length > 0;
  }
}

export const installFakeLocks = (): FakeLockManager => {
  const locks = new FakeLockManager();
  Object.defineProperty(navigator, "locks", { value: locks, configurable: true });
  return locks;
};

export const removeFakeLocks = () => {
  delete (navigator as any).locks;
};
