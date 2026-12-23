/** How long a failed read may be answered with what was read before it. */
const STALE_SECONDS = 60;

/**
 * Keeps what `load` returned for some seconds, for each key. Visitors who ask at the same moment share one read, and a
 * read that fails is answered with the last good one when that is recent.
 */
export function remember<T>(seconds: number, load: (key: string) => Promise<T>): (key?: string) => Promise<T> {
  const kept = new Map<string, { at: number; value: Promise<T>; good?: { at: number; value: T } }>();
  return (key = "") => {
    const now = Date.now();
    const found = kept.get(key);
    if (found && now - found.at < seconds * 1000) return found.value;
    const good = found?.good;
    const slot: { at: number; value: Promise<T>; good?: { at: number; value: T } } = {
      at: now,
      good,
      value: load(key).then(
        value => {
          slot.good = { at: now, value };
          return value;
        },
        error => {
          kept.delete(key);
          if (good && now - good.at < STALE_SECONDS * 1000) return good.value;
          throw error;
        }
      )
    };
    kept.set(key, slot);
    // The oldest go first, so that a visitor asking for many things cannot fill the memory.
    if (kept.size > 2000) for (const old of kept.keys()) if (kept.delete(old)) break;
    return slot.value;
  };
}
