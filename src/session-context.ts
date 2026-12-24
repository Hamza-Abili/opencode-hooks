/** SessionStart context of one session, kept for the system prompt of its model requests. */

interface Entry {
  /** Message ID of the compaction whose hooks gave the context. None for `startup`. */
  readonly compaction?: string;
  readonly afterCompaction: boolean;
  readonly context: Promise<readonly string[]>;
}

/** How many entries an undo can go back to. */
const KEPT_ENTRIES = 32;

/**
 * OpenCode builds the system prompt anew for every model request, so the context
 * is added to each one. A compaction replaces what came before it. Undoing the
 * compaction brings that back.
 */
export class SessionContext {
  #entries: readonly Entry[] = [];

  /** Keep the context of a `startup` run. A failed run has none. */
  startup(context: Promise<readonly string[]>): void {
    this.#add({ afterCompaction: false, context });
  }

  /** Keep the context of a `compact` run instead of what came before. */
  compacted(context: Promise<readonly string[]>, compaction?: string): void {
    this.#add({ afterCompaction: true, compaction, context });
  }

  /** The message of this compaction was removed by an undo. */
  removed(compaction: string): void {
    this.#entries = this.#entries.filter((entry) => entry.compaction !== compaction);
  }

  /** Whether the hooks for this compaction have run, or are running. */
  has(compaction: string): boolean {
    return this.#entries.some((entry) => entry.compaction === compaction);
  }

  /** The session now starts at this compaction, or at none. Later ones were undone. */
  startsAt(compaction: string | undefined): void {
    const known = this.#entries.flatMap((entry) => entry.compaction ?? []);
    const newest = compaction === undefined ? -1 : known.lastIndexOf(compaction);
    for (const undone of known.slice(newest + 1)) this.removed(undone);
  }

  clear(): void {
    this.#entries = [];
  }

  /** The context for the next model request, one item for each hook run. */
  current(): Promise<ReadonlyArray<readonly string[]>> {
    const last = this.#entries.findLastIndex(({ afterCompaction }) => afterCompaction);
    return Promise.all(this.#entries.slice(Math.max(last, 0)).map(({ context }) => context));
  }

  #add(entry: Entry): void {
    const added = { ...entry, context: entry.context.catch(() => []) };
    this.#entries = [...this.#entries, added].slice(-KEPT_ENTRIES);
  }
}
