/** SessionStart context of one session, kept for the system prompt of its model requests. */

interface Entry {
  /** Message ID of the compaction whose hooks gave the context. None for `startup`. */
  readonly compaction?: string;
  readonly afterCompaction: boolean;
  readonly context: Promise<readonly string[]>;
}

/**
 * OpenCode builds the system prompt anew for every model request, so the context
 * is added to each one. A compaction replaces what came before it. Undoing the
 * compaction brings that back.
 */
export class SessionContext {
  #entries: readonly Entry[] = [];
  #undoing: Promise<void> = Promise.resolve();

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

  /**
   * Messages were undone, and the host does not name them. `read` gives the messages
   * left since the newest compaction left, or undefined if it cannot tell. It must
   * not reject. Requests wait for it.
   */
  undone(read: () => Promise<ReadonlySet<string> | undefined>): void {
    // A compaction that ends in the meantime is not part of this undo.
    const known = this.#entries.flatMap(({ compaction }) => compaction ?? []);
    if (known.length === 0) return;
    this.#undoing = this.#undoing.then(async () => {
      const left = await read();
      if (left === undefined) return;
      const newest = known.findLastIndex((compaction) => left.has(compaction));
      for (const compaction of known.slice(newest + 1)) this.removed(compaction);
    });
  }

  clear(): void {
    this.#entries = [];
  }

  /** The context for the next model request, one item for each hook run. */
  async current(): Promise<ReadonlyArray<readonly string[]>> {
    await this.#undoing;
    const last = this.#entries.findLastIndex(({ afterCompaction }) => afterCompaction);
    return Promise.all(this.#entries.slice(Math.max(last, 0)).map(({ context }) => context));
  }

  #add(entry: Entry): void {
    this.#entries = [...this.#entries, { ...entry, context: entry.context.catch(() => []) }];
  }
}
