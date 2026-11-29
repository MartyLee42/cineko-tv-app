// Releases whose torrent just gave nothing on this TV (no peer and no byte
// for 30 s: «no_peers», or no metadata at all: «no_metadata»). The server
// records the same (release_health) and ranks them lower in fresh lists, but
// a list fetched before the failure is still in memory here: without this,
// going back to the title and pressing Play picks the same dead copy again.
// In memory only; forgotten after DEAD_RELEASE_MS (seeders come back).

export const DEAD_RELEASE_MS = 12 * 60 * 60_000;
/** The TV ranking's factor for such a release: below any live one, still listed. */
export const DEAD_RELEASE_FACTOR = 0.1;
/** Failure codes that say «this torrent delivers nothing». */
export const DEAD_CODES: readonly string[] = ["no_peers", "no_metadata"];

const marks = new Map<string, number>();
let version = 0;
const listeners = new Set<() => void>();

export const deadReleases = {
  mark(id: string, now = Date.now()) {
    marks.set(id, now);
    version++;
    for (const l of listeners) l();
  },
  /** Bumped on every mark: a memoised «best release» (DetailsScreen) recomputes. */
  version(): number {
    return version;
  },
  subscribe(l: () => void): () => void {
    listeners.add(l);
    return () => listeners.delete(l);
  },
  /** The ids marked within DEAD_RELEASE_MS. */
  ids(now = Date.now()): ReadonlySet<string> {
    for (const [id, at] of marks) if (now - at >= DEAD_RELEASE_MS) marks.delete(id);
    return new Set(marks.keys());
  },
  clear() {
    marks.clear();
  },
};
