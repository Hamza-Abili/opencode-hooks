import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseOptions } from "../src/options.ts";
import type {
  HookEntry,
  HookEventName,
  HookGroup,
  HookHandler,
  HookSource,
  Host,
  Options,
  Scope,
} from "../src/types.ts";
import { readTextFile } from "../src/util.ts";

export async function tempDir(prefix = "och-"): Promise<string> {
  return await mkdtemp(join(tmpdir(), prefix));
}

export async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

export async function writeText(path: string, value: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, value, "utf8");
}

export function options(
  overrides: Record<string, unknown> = {},
  directory = process.cwd()
): Options {
  return parseOptions(overrides, directory, "/home/test");
}

export function host(directory: string, overrides: Partial<Host> = {}): Host {
  return {
    directory,
    home: "/home/test",
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: "/home/test" },
    status: () => undefined,
    now: () => Date.now(),
    ...overrides,
  };
}

export function handler(
  value: { type: HookHandler["type"] } & Record<string, unknown>
): HookHandler {
  const { type, ...base } = value;
  if (type === "command") return { type: "command", command: "true", ...base } as HookHandler;
  if (type === "http") return { type: "http", url: "http://127.0.0.1:1/", ...base } as HookHandler;
  if (type === "prompt") return { type: "prompt", prompt: "review", ...base } as HookHandler;
  return { type, reason: "unsupported", ...base } as HookHandler;
}

export function group(hooks: HookHandler[], matcher?: string): HookGroup {
  return { matcher, hooks };
}

export function source(
  entries: Array<{ event: HookEventName; group: HookGroup }>,
  overrides: Partial<HookSource> = {}
): HookSource {
  const scope: Scope = overrides.scope ?? "project";
  return {
    id: overrides.id ?? `project:/tmp/${Math.random().toString(16).slice(2)}`,
    label: overrides.label ?? "test source",
    path: overrides.path ?? "/tmp/settings.json",
    scope,
    trustedByDefault: overrides.trustedByDefault ?? false,
    entries,
    warnings: [],
    ...overrides,
  };
}

export function entry(event: HookEventName, hooks: HookHandler[], matcher?: string): HookEntry {
  return { event, group: group(hooks, matcher) };
}

/** A settings `hooks` object whose command hooks append their payload to `log`. */
export function recordingHooks(names: readonly string[], log = "log.jsonl") {
  const command = `printf '%s\\n' "$(cat)" >> ${log}`;
  return Object.fromEntries(
    names.map((name) => [name, [{ hooks: [{ type: "command", command }] }]])
  );
}

/** The JSON lines a recording hook has finished writing. */
export async function lines(directory: string, log = "log.jsonl") {
  const text = (await readTextFile(join(directory, log))) ?? "";
  // A line still being written has no newline yet.
  return text
    .split("\n")
    .slice(0, -1)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** Collect V2 status lines as they arrive. */
export function captureErrors() {
  const original = console.error;
  const seen: string[] = [];
  console.error = (...args: unknown[]) => void seen.push(args.join(" "));
  return {
    seen,
    read: () => seen.join("\n"),
    restore: () => {
      console.error = original;
    },
  };
}

/** What `run` printed with `console.error`, which is how V2 reports a status line. */
export async function capturedErrors(
  run: (seen: readonly string[]) => Promise<void>
): Promise<string> {
  const capture = captureErrors();
  try {
    await run(capture.seen);
    return capture.read();
  } finally {
    capture.restore();
  }
}

export const BASE_PAYLOAD = {
  session_id: "ses_test",
  cwd: "/tmp/project",
  permission_mode: "default",
  hook_event_name: "PreToolUse",
};
