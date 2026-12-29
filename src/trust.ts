import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { CommandHook, HookHandler, HookSource, Host, Options } from "./types.ts";
import { firstLine, redact, sha256, writeFileAtomic } from "./util.ts";

/**
 * Prompt approval is refused for hooks whose full text is longer than this:
 * the user must be able to see everything they approve. Longer hooks can
 * still be trusted by listing their fingerprint in `options.trusted`.
 */
export const MAX_PROMPT_DETAIL_BYTES = 8192;
const LOCK_TIMEOUT_MS = 5000;
const LOCK_STALE_MS = 30_000;

interface TrustEntry {
  readonly source: string;
  readonly label: string;
  readonly summary: string;
  readonly addedAt: string;
}

interface TrustStore {
  readonly version: 1;
  readonly fingerprints: Record<string, TrustEntry>;
}

const EMPTY_STORE: TrustStore = { version: 1, fingerprints: {} };

/** How a hook runs in the background, or `false` for a synchronous hook. */
function backgroundMode(handler: CommandHook): "async" | "asyncRewake" | false {
  if (handler.asyncRewake === true) return "asyncRewake";
  return handler.async === true ? "async" : false;
}

/** What approving a background hook allows beyond running its command. */
function backgroundNote(handler: HookHandler, event?: string): string | undefined {
  const mode = handler.type === "command" && backgroundMode(handler);
  if (mode === false) return undefined;
  if (event === "SubagentStart" || event === "SubagentStop" || event === "SessionEnd") {
    return `[${mode}: runs in the background, its output is discarded]`;
  }
  const wakes =
    mode === "asyncRewake" && event !== "UserPromptSubmit"
      ? " and, with allowAsyncWake, start a turn"
      : "";
  return `[${mode}: runs in the background, on OpenCode 2 its output can reach the model${wakes}]`;
}

/**
 * What an approval of this hook covers when it runs in the background. A new
 * capability needs a new value, so that older approvals do not include it:
 * both kinds were `true` up to 0.10.0, when their output was not used, and
 * `asyncRewake` was its own name in 0.11.0, when it could not start a turn.
 */
function backgroundApproval(handler: CommandHook): "async" | "asyncRewake:wake" | false {
  const mode = backgroundMode(handler);
  return mode === "asyncRewake" ? "asyncRewake:wake" : mode;
}

function fingerprintPayload(handler: HookHandler): unknown {
  switch (handler.type) {
    case "command":
      return {
        type: handler.type,
        command: handler.command,
        args: handler.args ?? null,
        shell: handler.shell ?? null,
        if: handler.if ?? null,
        onFailure: handler.onFailure ?? null,
        async: backgroundApproval(handler),
      };
    case "http":
      return {
        type: handler.type,
        url: handler.url,
        headers: handler.headers ?? null,
        allowedEnvVars: handler.allowedEnvVars ?? null,
        if: handler.if ?? null,
        onFailure: handler.onFailure ?? null,
      };
    case "prompt":
      return {
        type: handler.type,
        prompt: handler.prompt,
        model: handler.model ?? null,
        if: handler.if ?? null,
        onFailure: handler.onFailure ?? null,
      };
    default:
      return { type: handler.type, reason: handler.reason, if: handler.if ?? null };
  }
}

export function hookFingerprint(
  source: HookSource,
  handler: HookHandler,
  event?: string,
  matcher?: string
): string {
  return sha256(
    JSON.stringify({
      source: source.id,
      scope: source.scope,
      path: source.path,
      pluginRoot: source.pluginRoot ?? null,
      event: event ?? null,
      matcher: matcher ?? null,
      handler: fingerprintPayload(handler),
    })
  );
}

/** First line of `text`, with an explicit marker when anything was left out. */
function summaryLine(text: string): string {
  const lines = text.split(/\r?\n/);
  const head = firstLine(text);
  const more = lines.length - 1;
  const cut = head.length < (lines[0] ?? "").length;
  if (more === 0 && !cut) return head;
  const bytes = Buffer.byteLength(text, "utf8");
  return `${head} … (${more > 0 ? `+${more} more line${more === 1 ? "" : "s"}, ` : ""}${bytes} bytes total)`;
}

function commandText(handler: Extract<HookHandler, { type: "command" }>): string {
  if (handler.args === undefined) return handler.command;
  return [handler.command, ...handler.args.map((arg) => JSON.stringify(arg))].join(" ");
}

/**
 * Full, redacted hook text for approval UIs: every line of the command (with
 * exec-form arguments quoted), the full prompt, or the HTTP target. A line
 * above the command of a background hook says what its output can do.
 */
export function hookDetails(handler: HookHandler, event?: string): string {
  switch (handler.type) {
    case "command": {
      const note = backgroundNote(handler, event);
      const command = redact(commandText(handler));
      return note === undefined ? command : `${note}\n${command}`;
    }
    case "prompt":
      return redact(handler.prompt);
    default:
      return hookSummary(handler);
  }
}

export function hookSummary(handler: HookHandler, event?: string): string {
  switch (handler.type) {
    case "command": {
      const note = backgroundNote(handler, event);
      const command = summaryLine(redact(commandText(handler)));
      return note === undefined ? command : `${command} ${note}`;
    }
    case "http": {
      try {
        const url = new URL(handler.url);
        return `HTTP POST ${url.origin}${url.pathname}${url.search.length > 0 ? "?…" : ""}`;
      } catch {
        const cut = handler.url.search(/[?#]/);
        const safe = cut === -1 ? handler.url : `${handler.url.slice(0, cut)}?…`;
        return `HTTP POST ${redact(safe)}`;
      }
    }
    case "prompt":
      return `prompt hook: ${summaryLine(redact(handler.prompt))}`;
    default:
      return `${handler.type} hook (${handler.reason})`;
  }
}

export function defaultTrustFile(home: string): string {
  return join(home, ".config", "opencode", "claude-hooks-trust.json");
}

function parseStore(raw: unknown): TrustStore | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as { version?: unknown; fingerprints?: unknown };
  if (
    record.version !== 1 ||
    typeof record.fingerprints !== "object" ||
    record.fingerprints === null ||
    Array.isArray(record.fingerprints)
  ) {
    return undefined;
  }
  return { version: 1, fingerprints: record.fingerprints as Record<string, TrustEntry> };
}

type StoreRead = { kind: "ok"; store: TrustStore } | { kind: "missing" } | { kind: "corrupt" };

async function readStore(path: string): Promise<StoreRead> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { kind: "missing" }
      : { kind: "corrupt" };
  }
  try {
    const store = parseStore(JSON.parse(text));
    return store === undefined ? { kind: "corrupt" } : { kind: "ok", store };
  } catch {
    return { kind: "corrupt" };
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function lockState(lock: string): Promise<{ mtimeMs: number; owner: string } | undefined> {
  try {
    const info = await stat(lock);
    const owner = await readFile(lock, "utf8");
    return { mtimeMs: info.mtimeMs, owner };
  } catch {
    return undefined;
  }
}

/** Advisory lock file shared by every OpenCode instance using the store. */
async function withLock<T>(path: string, run: () => Promise<T>): Promise<T> {
  const lock = `${path}.lock`;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      const handle = await open(lock, "wx", 0o600);
      await handle.writeFile(`${process.pid} ${randomUUID()}\n`);
      await handle.close();
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const seen = await lockState(lock);
      if (seen !== undefined && Date.now() - seen.mtimeMs > LOCK_STALE_MS) {
        // Take over a stale lock only if nobody refreshed or replaced it
        // since we looked; otherwise another waiter already won.
        const again = await lockState(lock);
        if (again !== undefined && again.mtimeMs === seen.mtimeMs && again.owner === seen.owner) {
          await unlink(lock).catch(() => undefined);
        }
        continue;
      }
      if (Date.now() > deadline) throw new Error(`trust store is locked (${lock})`);
      await sleep(25 + Math.floor(Math.random() * 50));
    }
  }
  try {
    return await run();
  } finally {
    await unlink(lock).catch(() => undefined);
  }
}

export class TrustManager {
  private store: TrustStore | undefined;
  private readonly path: string;
  private saving: Promise<void> = Promise.resolve();
  /** Approvals whose save failed; kept in memory so this process never re-prompts. */
  private readonly unsaved: Record<string, TrustEntry> = {};
  private readonly inflight = new Map<string, Promise<boolean>>();

  constructor(
    private readonly options: Options,
    home: string,
    _env: Readonly<Record<string, string | undefined>>,
    private readonly host: Host
  ) {
    this.path = options.trustFile ?? defaultTrustFile(home);
  }

  get file(): string {
    return this.path;
  }

  async prefetch(): Promise<void> {
    await this.load();
  }

  isStored(source: HookSource, handler: HookHandler, event?: string, matcher?: string): boolean {
    if (this.store === undefined) return false;
    return this.store.fingerprints[hookFingerprint(source, handler, event, matcher)] !== undefined;
  }

  state(
    source: HookSource,
    handler: HookHandler,
    event?: string,
    matcher?: string
  ): "trusted" | "untrusted" {
    if (this.options.trust === "all") return "trusted";
    const fingerprint = hookFingerprint(source, handler, event, matcher);
    if (this.options.trusted.some((entry) => entry === fingerprint || entry === source.id)) {
      return "trusted";
    }
    if (this.options.trust === "none") return "untrusted";
    if (source.trustedByDefault) return "trusted";
    return this.isStored(source, handler, event, matcher) ? "trusted" : "untrusted";
  }

  /** Re-read the store from disk; a missing or corrupt file reads as empty. */
  private async refresh(): Promise<TrustStore> {
    const read = await readStore(this.path);
    if (read.kind === "corrupt") {
      this.host.status?.(
        `trust store ${this.path} is unreadable or invalid; it is treated as empty and will be backed up before the next approval`
      );
    }
    const disk = read.kind === "ok" ? read.store.fingerprints : {};
    this.store = { version: 1, fingerprints: { ...disk, ...this.unsaved } };
    return this.store;
  }

  private async load(): Promise<TrustStore> {
    if (this.store !== undefined) return this.store;
    return await this.refresh();
  }

  async isTrusted(
    source: HookSource,
    handler: HookHandler,
    event: string,
    matcher: string | undefined,
    sessionID?: string
  ): Promise<boolean> {
    if (this.state(source, handler, event, matcher) === "trusted") return true;
    if (this.options.trust !== "prompt" || this.host.assertTrust === undefined) return false;

    const fingerprint = hookFingerprint(source, handler, event, matcher);
    // One prompt per hook, however many tool calls are waiting on it.
    const pending = this.inflight.get(fingerprint);
    if (pending !== undefined) return await pending;
    const prompt = this.prompt(source, handler, event, matcher, fingerprint, sessionID);
    this.inflight.set(fingerprint, prompt);
    try {
      return await prompt;
    } finally {
      this.inflight.delete(fingerprint);
    }
  }

  private async prompt(
    source: HookSource,
    handler: HookHandler,
    event: string,
    matcher: string | undefined,
    fingerprint: string,
    sessionID?: string
  ): Promise<boolean> {
    // Another OpenCode instance may have approved it since we last read.
    await this.refresh().catch(() => undefined);
    if (this.state(source, handler, event, matcher) === "trusted") return true;
    const assertTrust = this.host.assertTrust;
    if (assertTrust === undefined) return false;

    const details = hookDetails(handler, event);
    const bytes = Buffer.byteLength(details, "utf8");
    if (bytes > MAX_PROMPT_DETAIL_BYTES) {
      this.host.status?.(
        `hook from ${source.label} is ${bytes} bytes, too long to show in a trust prompt; review it and add fingerprint ${fingerprint} to options.trusted`
      );
      return false;
    }
    const lines = details.split(/\r?\n/).length;
    const dialect = source.dialect === "codex" ? "Codex" : "Claude Code";
    const kind = handler.type === "command" ? "command" : handler.type;
    const ok = await assertTrust({
      sessionID,
      fingerprint,
      source: source.id,
      summary: hookSummary(handler, event),
      details,
      message: `${dialect} ${event} hook from ${source.label} (${source.path}) wants to run this ${kind} (${lines} line${lines === 1 ? "" : "s"}, ${bytes} bytes):\n\n${details}\n\nApproval covers this exact text, not the contents of files it runs. Trust only hooks you have reviewed.`,
    });
    if (!ok) return false;
    await this.approve(fingerprint, {
      source: source.id,
      label: source.label,
      summary: hookSummary(handler, event),
      addedAt: new Date().toISOString(),
    });
    return true;
  }

  private async approve(fingerprint: string, entry: TrustEntry): Promise<void> {
    // Remember the approval in memory first so this process never re-prompts,
    // even if persisting it fails.
    const memory = this.store ?? EMPTY_STORE;
    this.store = { version: 1, fingerprints: { ...memory.fingerprints, [fingerprint]: entry } };
    this.saving = this.saving
      .catch(() => undefined)
      .then(() =>
        withLock(this.path, async () => {
          // Re-read under the lock and merge, so approvals made by another
          // OpenCode instance are never lost.
          const read = await readStore(this.path);
          if (read.kind === "corrupt") {
            const backup = `${this.path}.corrupt-${Date.now()}`;
            await rename(this.path, backup);
            this.host.status?.(`trust store was invalid; kept a backup at ${backup}`);
          }
          // Only the new approval is added on top of what is on disk, so an
          // entry another process (or the user) removed is not resurrected.
          const disk = read.kind === "ok" ? read.store.fingerprints : {};
          const merged: TrustStore = {
            version: 1,
            fingerprints: { ...disk, [fingerprint]: entry },
          };
          await writeFileAtomic(this.path, `${JSON.stringify(merged, null, 2)}\n`);
          delete this.unsaved[fingerprint];
          this.store = { version: 1, fingerprints: { ...merged.fingerprints, ...this.unsaved } };
        })
      );
    try {
      await this.saving;
    } catch (error) {
      this.unsaved[fingerprint] = entry;
      this.host.status?.(
        `could not persist trust decision: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
}
