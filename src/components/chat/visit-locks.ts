// Page visit liveness across the tabs of one browser, through the Web Locks API. Each tab holds a lock
// named for its current page visit while the visit lasts, and the browser releases it when the tab
// closes, crashes or reloads. Another tab that sees a reply bound to that visit can then tell whether
// the tab that owns it is still there to report what happened to it. Locks do not span browsers or
// devices, and without the API every visit reads as ended.

interface ILockManager {
  request(name: string, options: { signal?: AbortSignal },
    callback: (lock: unknown) => Promise<void> | void): Promise<void>;
  query(): Promise<{ held?: { name?: string }[] }>;
}

const lockManager = (): ILockManager | undefined =>
  (typeof navigator !== "undefined" ? (navigator as any).locks : undefined) ?? undefined;

const lockName = (pageVisitId: string) => `ap-chat-visit-${pageVisitId}`;

// Holds the visit's lock until the returned function is called.
export function holdVisitLock(pageVisitId: string): () => void {
  const locks = lockManager();
  if (!locks) return () => undefined;
  let release: () => void = () => undefined;
  const held = new Promise<void>(resolve => { release = resolve; });
  locks.request(lockName(pageVisitId), {}, () => held).catch(() => undefined);
  return () => release();
}

// Whether a tab in this browser still holds the visit.
export async function isVisitLive(pageVisitId: string): Promise<boolean> {
  const locks = lockManager();
  if (!locks) return false;
  try {
    const { held } = await locks.query();
    return !!held?.some(lock => lock.name === lockName(pageVisitId));
  } catch {
    return false;
  }
}

// Resolves once no tab holds the visit; rejects if the signal aborts first.
export function whenVisitEnds(pageVisitId: string, signal: AbortSignal): Promise<void> {
  const locks = lockManager();
  if (!locks) return Promise.resolve();
  return locks.request(lockName(pageVisitId), { signal }, () => undefined);
}
