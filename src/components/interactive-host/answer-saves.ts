// Before a turn, the page's interactives are asked to save, and the turn waits until the answer writes
// those saves start have committed, so the turn follows the student's current answers. A save request
// resolves when the interactive's state arrives, before its answer write starts, so writes are tracked
// separately. The whole wait is bounded; a slow or failed save never holds a turn.
const savers = new Map<string, () => Promise<void>>();
const pendingWrites = new Set<Promise<unknown>>();

export const registerStateSaver = (refId: string, save: () => Promise<void>) => {
  savers.set(refId, save);
  return () => { if (savers.get(refId) === save) savers.delete(refId); };
};

export const trackAnswerWrite = (write: Promise<unknown> | undefined) => {
  if (!write) return;
  const settled: Promise<unknown> = write.catch(() => undefined).finally(() => pendingWrites.delete(settled));
  pendingWrites.add(settled);
};

export async function saveAndSettle(timeoutMs: number): Promise<void> {
  const settle = async () => {
    await Promise.all(Array.from(savers.values()).map(save => save().catch(() => undefined)));
    while (pendingWrites.size) await Promise.all(Array.from(pendingWrites));
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>(resolve => { timer = setTimeout(resolve, timeoutMs); });
  try {
    await Promise.race([settle(), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export const clearAnswerSavesForTests = () => {
  savers.clear();
  pendingWrites.clear();
};
