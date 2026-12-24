/** Compactions of an OpenCode 2 session, and the SessionStart context that follows them. */
import { SessionContext } from "./session-context.ts";

type Json = Record<string, unknown>;

function object(value: unknown): Json {
  return typeof value === "object" && value !== null ? (value as Json) : {};
}

/** ID OpenCode gives the message that an event creates. */
export function eventMessageID(eventID: string | undefined): string | undefined {
  return eventID?.replace(/^evt_/, "msg_");
}

type Newest = { readonly message?: Json } | { readonly unreadable: string };

function compactionID(newest: Newest): string | undefined {
  const id = "unreadable" in newest ? undefined : newest.message?.id;
  return typeof id === "string" ? id : undefined;
}

/** The newest compaction message with this status, or why the session cannot be read. */
async function newestCompaction(
  read: () => Promise<unknown>,
  status: "running" | "completed"
): Promise<Newest> {
  try {
    const result = await read();
    const messages = Array.isArray(result) ? result : object(result).data;
    if (!Array.isArray(messages)) return { unreadable: "no message list" };
    const message = messages
      .map(object)
      .findLast((entry) => entry.type === "compaction" && entry.status === status);
    return { message };
  } catch (error) {
    return { unreadable: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * The `compaction` hook carries no reason, so read it from the running compaction
 * message. A summary prepared ahead has no message of its own.
 */
export async function compactTrigger(
  read: () => Promise<unknown>,
  status: (message: string) => void
): Promise<"manual" | "auto"> {
  const newest = await newestCompaction(read, "running");
  if ("unreadable" in newest) {
    status(`PreCompact reports "auto", the session could not be read (${newest.unreadable})`);
    return "auto";
  }
  return newest.message?.reason === "manual" ? "manual" : "auto";
}

interface CompactionHost {
  readonly now: () => number;
  readonly status: (message: string) => void;
  /** The messages of the session, from its newest compaction on. */
  readonly read: () => Promise<unknown>;
  /** Run the SessionStart hooks for a compaction and give their context. */
  readonly run: () => Promise<readonly string[]>;
}

/**
 * OpenCode 2 does not wait for plugins to take in an event. After an automatic
 * compaction, the next request can come before `session.compaction.ended`. So the
 * hooks run for whichever comes first, and the session says which compaction counts.
 */
export class V2SessionContext extends SessionContext {
  readonly #host: CompactionHost;
  /** When this plugin first saw the session. Older compactions are not its own to follow. */
  #since: number;
  /** Message ID of the compaction that is running. */
  #running?: string;

  constructor(host: CompactionHost) {
    super();
    this.#host = host;
    this.#since = host.now();
  }

  /** A compaction started. Without an ID, none is running any more. */
  running(compaction: string | undefined): void {
    this.#running = compaction;
  }

  /** The event of a compaction that ended came in. */
  async ended(eventID: string | undefined): Promise<void> {
    let compaction = this.#running;
    this.#running = undefined;
    // Without its start, for example after a reload, only the session knows its ID.
    compaction ??= compactionID(await newestCompaction(this.#host.read, "completed"));
    compaction ??= eventMessageID(eventID);
    // A request that came before this event has run the hooks already.
    if (compaction !== undefined && this.has(compaction)) return;
    this.compacted(this.#host.run(), compaction);
  }

  /**
   * Line the context up with the compaction that a request starts from. The messages
   * of the request do not tell: a provider's own compaction can keep the first ones,
   * and an undo can bring them back. So this reads the session for each request. If
   * that fails, the context stays and the next request tries again.
   */
  async follow(): Promise<void> {
    const newest = await newestCompaction(this.#host.read, "completed");
    if ("unreadable" in newest) {
      this.#host.status(
        `SessionStart context may be out of date, the session could not be read (${newest.unreadable})`
      );
      return;
    }
    const id = compactionID(newest);
    const created = object(newest.message?.time).created;
    // Its start can be the first thing this plugin sees of a session.
    const own = id === this.#running || (typeof created === "number" && created >= this.#since);
    if (id !== undefined && own && !this.has(id)) this.compacted(this.#host.run(), id);
    else this.startsAt(id);
  }

  override clear(): void {
    super.clear();
    this.#since = this.#host.now();
  }
}
