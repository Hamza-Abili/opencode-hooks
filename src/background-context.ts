/** Context from the background hooks of one V2 session, on its way to the model. */
import type { HookEventName } from "./types.ts";

interface Held {
  readonly text: string;
  readonly wake?: HookEventName;
}

interface SessionAccess {
  /** Identify the recipient at delivery. Rejects once the session is gone. */
  recipient(): Promise<"subagent" | "maintenance" | "ordinary">;
  /** Whether this session is still tracked by the active plugin instance. */
  isCurrent(): boolean;
  /** Leave a message in the session. With `resume`, start a turn for it. */
  leave(text: string, resume: boolean): Promise<unknown>;
  /** Count a turn started by these hooks. False when a limit is reached. */
  countWake(events: readonly HookEventName[]): boolean;
  status(message: string): void;
}

/**
 * A message left in an idle session normally waits for the next prompt. OpenCode
 * can answer one that arrives during a turn with another model request even with
 * `resume: false`, so an `async` Stop hook could keep a session going. Hold the
 * context here until the turn ends.
 */
export class BackgroundContext {
  #held: Held[] = [];
  #turn = false;
  #completed = false;

  constructor(private readonly session: SessionAccess) {}

  async add(output: Held): Promise<void> {
    this.#held.push(output);
    await this.#leave();
  }

  turnStarted(): void {
    this.#turn = true;
  }

  /** Only a completed turn seen by this copy can be followed by a wake-up. */
  async turnEnded(completed: boolean): Promise<void> {
    this.#turn = false;
    this.#completed = completed;
    await this.#leave();
  }

  async #leave(): Promise<void> {
    if (this.#turn || this.#held.length === 0) return;
    const held = this.#held.splice(0);
    try {
      // A message waiting in a finished subagent can hold back its report to the parent.
      const recipient = await this.session.recipient();
      if (recipient === "subagent") return;
      if (!this.session.isCurrent()) return;
      if (this.#turn) {
        // A turn started meanwhile, and its end sends them.
        this.#held.unshift(...held);
        return;
      }
      const events = recipient === "maintenance" ? [] : held.flatMap(({ wake }) => wake ?? []);
      const resume = this.#completed && events.length > 0 && this.session.countWake(events);
      await this.session.leave(held.map(({ text }) => text).join("\n\n"), resume);
    } catch (error) {
      // The message of the error could repeat the text.
      const name = error instanceof Error ? error.name : typeof error;
      this.session.status(`could not deliver background hook context (${name})`);
    }
  }
}
