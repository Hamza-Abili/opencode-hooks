/** Context from the background hooks of one V2 session, on its way to the model. */

interface SessionAccess {
  /** Whether the session belongs to a subagent. Rejects once the session is gone. */
  isSubagent(): Promise<boolean>;
  /** Leave a message in the session with resumption disabled for this call. */
  leave(text: string): Promise<unknown>;
  status(message: string): void;
}

/**
 * A message left in an idle session normally waits for the next prompt. OpenCode
 * can answer one that arrives during a turn with another model request even with
 * `resume: false`, so an `async` Stop hook could keep a session going. Hold the
 * context here until the turn ends.
 */
export class BackgroundContext {
  #held: string[] = [];
  #turn = false;

  constructor(private readonly session: SessionAccess) {}

  async add(text: string): Promise<void> {
    this.#held.push(text);
    await this.#leave();
  }

  turnStarted(): void {
    this.#turn = true;
  }

  async turnEnded(): Promise<void> {
    this.#turn = false;
    await this.#leave();
  }

  async #leave(): Promise<void> {
    if (this.#turn || this.#held.length === 0) return;
    const texts = this.#held.splice(0);
    try {
      // A message waiting in a finished subagent can hold back its report to the parent.
      if (await this.session.isSubagent()) return;
      if (this.#turn) {
        // A turn started meanwhile, and its end sends them.
        this.#held.unshift(...texts);
        return;
      }
      await this.session.leave(texts.join("\n\n"));
    } catch (error) {
      // The message of the error could repeat the text.
      const name = error instanceof Error ? error.name : typeof error;
      this.session.status(`could not deliver background hook context (${name})`);
    }
  }
}
