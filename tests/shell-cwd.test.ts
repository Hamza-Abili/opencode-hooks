/** A shell call with its own `workdir` reaches hooks with that folder as `cwd`. */
import { describe, expect, test } from "bun:test";
import { mkdir, realpath, symlink } from "node:fs/promises";
import { join } from "node:path";
import { readTextFile } from "../src/util.ts";
import { server } from "../src/v1.ts";
import { tempDir, writeJson } from "./helpers.ts";
import { setupContext } from "./v2-host.ts";

const BOTH = { trust: "all", dialects: ["claude-code", "codex"], codexSources: [".codex"] };
const EVENTS = ["PreToolUse", "PermissionRequest", "PostToolUse", "PostToolUseFailure"];

interface Seen {
  dialect: string;
  ran: string;
  project: string;
  payload: { hook_event_name: string; cwd: string };
}

/** Hook files that write every payload, and where the hook itself ran, to one log. */
async function recorders() {
  const log = join(await tempDir("och-cwd-log-"), "hooks");
  const hooks = (dialect: string, events: readonly string[]) => ({
    hooks: Object.fromEntries(
      events.map((event) => [
        event,
        [
          {
            hooks: [
              {
                type: "command",
                command: `printf '{"dialect":"${dialect}","ran":"%s","project":"%s","payload":%s}\\n' "$(pwd -P)" "$CLAUDE_PROJECT_DIR" "$(cat)" >> '${log}'`,
              },
            ],
          },
        ],
      ])
    ),
  });
  return {
    claude: hooks("claude", EVENTS),
    codex: hooks("codex", ["PreToolUse", "PostToolUse"]),
    async seen(): Promise<Seen[]> {
      const lines = ((await readTextFile(log)) ?? "").split("\n").filter(Boolean);
      return lines.map((line) => JSON.parse(line) as Seen);
    },
  };
}

const folders = (seen: readonly Seen[]) =>
  seen.map((line) => `${line.dialect} ${line.payload.hook_event_name} ${line.payload.cwd}`).sort();

/** One V2 shell call through every event that names it. */
async function v2(
  input: Record<string, unknown>,
  tool = "shell",
  status = "completed",
  folder?: string
) {
  const record = await recorders();
  const context = await setupContext(record.claude, [], BOTH, record.codex);
  if (folder !== undefined) await mkdir(join(context.directory, folder), { recursive: true });
  const { fake } = context;
  const call = { sessionID: "root", messageID: "m", id: "c", tool };
  await fake.hooks.get("execute.before")?.({ ...call, input: { ...input } });
  await fake.permissionHooks.get("evaluate")?.({
    sessionID: "root",
    action: tool,
    resources: ["*"],
    source: { type: "tool", messageID: "m", id: "c" },
    effect: "ask",
  });
  await fake.hooks.get("execute.after")?.({
    ...call,
    input: { ...input },
    status,
    result: { content: [{ type: "text", text: "ok" }] },
    error: { message: "failed" },
  });
  return { ...context, seen: await record.seen() };
}

/** One V1 shell call before and after it runs. */
async function v1(input: Record<string, unknown>, tool = "bash") {
  const record = await recorders();
  const directory = await tempDir("och-v1-cwd-");
  const home = join(directory, "home");
  await writeJson(join(directory, ".claude", "settings.json"), record.claude);
  await writeJson(join(directory, ".codex", "hooks.json"), record.codex);
  const hooks = await server({ directory }, BOTH, { home });
  const call = { tool, sessionID: "s", callID: "c" };
  await hooks["tool.execute.before"]?.(call, { args: { ...input } });
  await hooks["tool.execute.after"]?.(
    { ...call, args: { ...input } },
    { title: "t", output: "ok", metadata: {} }
  );
  return { directory, home, seen: await record.seen() };
}

const expected = (dialects: Record<string, readonly string[]>, cwd: string) =>
  Object.entries(dialects)
    .flatMap(([dialect, events]) => events.map((event) => `${dialect} ${event} ${cwd}`))
    .sort();

const V2_EVENTS = {
  claude: ["PreToolUse", "PermissionRequest", "PostToolUse"],
  codex: ["PreToolUse", "PostToolUse"],
};
const V1_EVENTS = { claude: ["PreToolUse", "PostToolUse"], codex: ["PreToolUse", "PostToolUse"] };

type Folder = (at: { directory: string; home: string }) => string;
const project: Folder = ({ directory }) => directory;
const inside =
  (path: string): Folder =>
  ({ directory }) =>
    join(directory, path);

// Each `workdir`, and the folder OpenCode 2 runs the command in. `onV1` is set
// where OpenCode 1 runs it elsewhere.
const CASES: Array<{ name: string; workdir: unknown; folder: Folder; onV1?: Folder }> = [
  { name: "a relative folder", workdir: "sub", folder: inside("sub") },
  { name: "a path with dots", workdir: "./sub/../other", folder: inside("other") },
  { name: "a trailing slash", workdir: "sub/", folder: inside("sub") },
  { name: "an absolute folder", workdir: "/srv/app", folder: () => "/srv/app" },
  { name: "a missing folder", workdir: "no/such/folder", folder: inside("no/such/folder") },
  { name: "the home folder", workdir: "~", folder: ({ home }) => home, onV1: inside("~") },
  {
    name: "a folder under home",
    workdir: "~/work",
    folder: ({ home }) => join(home, "work"),
    onV1: inside("~/work"),
  },
  {
    name: "a folder under home with a trailing slash",
    workdir: "~/work/",
    folder: ({ home }) => join(home, "work"),
    onV1: inside("~/work"),
  },
  {
    name: "a folder under home with a doubled slash",
    workdir: "~//work",
    folder: ({ home }) => join(home, "work"),
    onV1: inside("~//work"),
  },
  {
    name: "a folder on another machine",
    workdir: "gpu:/work",
    folder: project,
    onV1: inside("gpu:/work"),
  },
  {
    name: "a Windows folder on another machine",
    workdir: "win:C:\\work",
    folder: project,
    onV1: inside("win:C:\\work"),
  },
  {
    name: "a folder that names this computer",
    workdir: "local:/srv/app",
    folder: () => "/srv/app",
    onV1: inside("local:/srv/app"),
  },
  {
    name: "a folder under this computer's home",
    workdir: "local:~/work",
    folder: ({ home }) => join(home, "work"),
    onV1: inside("local:~/work"),
  },
  { name: "a one-letter prefix", workdir: "C:/work", folder: inside("C:/work") },
  { name: "an empty string", workdir: "", folder: project },
  { name: "no folder", workdir: undefined, folder: project },
  { name: "something that is not text", workdir: 7, folder: project },
];

describe("a shell call's own workdir", () => {
  for (const { name, workdir, folder, onV1 = folder } of CASES) {
    test(`V2 hooks get ${name} as cwd`, async () => {
      const run = await v2({ command: "ls", workdir });
      expect(folders(run.seen)).toEqual(expected(V2_EVENTS, folder(run)));
      await run.dispose();
    });

    test(`V1 hooks get ${name} as cwd`, async () => {
      const run = await v1({ command: "ls", workdir });
      expect(folders(run.seen)).toEqual(expected(V1_EVENTS, onV1(run)));
    });
  }

  test("a failed call reports the same folder", async () => {
    const { directory, seen, dispose } = await v2(
      { command: "ls", workdir: "sub" },
      "shell",
      "error"
    );
    const events = {
      claude: ["PreToolUse", "PermissionRequest", "PostToolUseFailure"],
      codex: V2_EVENTS.codex,
    };
    expect(folders(seen)).toEqual(expected(events, join(directory, "sub")));
    await dispose();
  });

  // OpenCode reads a machine path only with its experimental `machines` flag on.
  // With the flag off, the command runs in the folder of that name.
  for (const workdir of ["local:/srv/app", "gpu:/work"]) {
    test(`an existing folder named ${workdir} is that folder`, async () => {
      const run = await v2({ command: "ls", workdir }, "shell", "completed", workdir);
      expect(folders(run.seen)).toEqual(expected(V2_EVENTS, join(run.directory, workdir)));
      await run.dispose();
    });
  }

  test("a symlinked folder keeps the path the call named", async () => {
    const target = await tempDir("och-cwd-target-");
    const link = join(await tempDir("och-cwd-link-"), "link");
    await symlink(target, link);
    const { seen, dispose } = await v2({ command: "ls", workdir: link });
    expect(folders(seen)).toEqual(expected(V2_EVENTS, link));
    await dispose();
  });

  test("hooks still start in the project folder", async () => {
    const { directory, seen, dispose } = await v2({ command: "ls", workdir: "sub" });
    const root = await realpath(directory);
    expect(seen).toHaveLength(Object.values(V2_EVENTS).flat().length);
    expect(seen.map((line) => line.ran)).toEqual(seen.map(() => root));
    const claude = seen.filter((line) => line.dialect === "claude");
    expect(claude.map((line) => line.project)).toEqual(claude.map(() => directory));
    await dispose();
  });

  test("an existing folder does not change where hooks start", async () => {
    const record = await recorders();
    const { fake, directory, dispose } = await setupContext(record.claude);
    await mkdir(join(directory, "sub"));
    await fake.hooks.get("execute.before")?.({
      sessionID: "root",
      id: "c",
      tool: "bash",
      input: { command: "ls", workdir: "sub" },
    });
    const root = await realpath(directory);
    expect((await record.seen()).map((line) => [line.payload.cwd, line.ran])).toEqual([
      [join(directory, "sub"), root],
    ]);
    await dispose();
  });

  test("another tool with a workdir input keeps the project folder", async () => {
    const two = await v2({ workdir: "sub" }, "db_query");
    expect(folders(two.seen)).toEqual(expected(V2_EVENTS, two.directory));
    await two.dispose();
    const one = await v1({ workdir: "sub" }, "db_query");
    expect(folders(one.seen)).toEqual(expected(V1_EVENTS, one.directory));
  });
});
