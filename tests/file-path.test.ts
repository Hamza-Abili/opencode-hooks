/** Read, edit, write and patch calls reach Claude hooks with the full path OpenCode uses. */
import { describe, expect, test } from "bun:test";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readTextFile } from "../src/util.ts";
import { server } from "../src/v1.ts";
import { tempDir, writeJson } from "./helpers.ts";
import { setupContext } from "./v2-host.ts";

type Input = Record<string, unknown>;
type At = { directory: string; home: string };

const EVENTS = ["PreToolUse", "PermissionRequest", "PostToolUse", "PostToolUseFailure"];
const V2_EVENTS = ["PermissionRequest", "PostToolUse", "PreToolUse"];
const V1_EVENTS = ["PostToolUse", "PreToolUse"];

/** Hooks that log every payload, or with `rule` only what that `if` rule matches. */
async function recorder(rule?: string) {
  const log = join(await tempDir("och-path-log-"), "hooks");
  // One write per line: the hooks of a patch run at the same time.
  const command = `line=$(cat); printf '%s\\n' "$line" >> '${log}'`;
  const record = { type: "command", command, ...(rule === undefined ? {} : { if: rule }) };
  type Payload = { hook_event_name: string; tool_input: Input; tool_response?: unknown };
  const payloads = async (): Promise<Payload[]> => {
    const lines = ((await readTextFile(log)) ?? "").split("\n").filter(Boolean);
    return lines.map((line) => JSON.parse(line));
  };
  return {
    settings: { hooks: Object.fromEntries(EVENTS.map((event) => [event, [{ hooks: [record] }]])) },
    payloads,
    /** `event path` for every payload, sorted. */
    paths: async () =>
      (await payloads())
        .map((line) => `${line.hook_event_name} ${line.tool_input.file_path}`)
        .sort(),
  };
}

/** One V2 call through every event that names it. `input` is what the tool then gets. */
async function v2(
  tool: string,
  input: Input,
  status: "completed" | "error" = "completed",
  rule?: string
) {
  const record = await recorder(rule);
  const context = await setupContext(record.settings);
  const { fake } = context;
  const call = { sessionID: "root", messageID: "m", id: "c", tool };
  const before = { ...call, input: { ...input } };
  await fake.hooks.get("execute.before")?.(before);
  await fake.permissionHooks.get("evaluate")?.({
    sessionID: "root",
    action: tool,
    resources: ["*"],
    source: { type: "tool", messageID: "m", id: "c" },
    effect: "ask",
  });
  await fake.hooks.get("execute.after")?.({
    ...before,
    status,
    result: { content: [{ type: "text", text: "ok" }] },
    error: { message: "failed" },
  });
  return { ...context, record, input: before.input };
}

/** One V1 call before and after it runs. `input` is what the tool then gets. */
async function v1(tool: string, input: Input, rule?: string) {
  const record = await recorder(rule);
  const directory = await tempDir("och-v1-path-");
  const home = join(directory, "home");
  await writeJson(join(directory, ".claude", "settings.json"), record.settings);
  const hooks = await server({ directory }, { trust: "all" }, { home });
  const call = { tool, sessionID: "s", callID: "c" };
  const output = { args: { ...input } };
  await hooks["tool.execute.before"]?.(call, output);
  await hooks["tool.execute.after"]?.(
    { ...call, args: output.args },
    { title: "t", output: "ok", metadata: {} }
  );
  return { directory, home, record, input: output.args };
}

const inside =
  (path: string) =>
  ({ directory }: At) =>
    join(directory, path);
const underHome =
  (path: string) =>
  ({ home }: At) =>
    join(home, path);

// Each path as the model wrote it, and the file OpenCode 2 opens. `onV1` is set
// where OpenCode 1 opens another one.
const CASES: Array<{
  name: string;
  path: string;
  file: (at: At) => string;
  onV1?: (at: At) => string;
}> = [
  { name: "a relative path", path: "src/a.ts", file: inside("src/a.ts") },
  { name: "a path that leaves the project", path: "../b.ts", file: inside("../b.ts") },
  { name: "an absolute path", path: "/srv/a.ts", file: () => "/srv/a.ts" },
  { name: "an absolute path with dots", path: "/srv/app/../a.ts", file: () => "/srv/a.ts" },
  { name: "a path under home", path: "~/.env", file: underHome(".env"), onV1: inside("~/.env") },
  { name: "a name that only starts with ~", path: "~a.ts", file: inside("~a.ts") },
];

const TOOLS: Array<[string, Input]> = [
  ["read", { offset: 1 }],
  ["edit", { oldString: "a", newString: "b" }],
  ["write", { content: "x" }],
];

describe("file_path in Claude hook payloads", () => {
  for (const [tool, rest] of TOOLS) {
    for (const { name, path, file, onV1 = file } of CASES) {
      test(`V2 ${tool}: ${name}`, async () => {
        const run = await v2(tool, { path, ...rest });
        expect(await run.record.paths()).toEqual(V2_EVENTS.map((event) => `${event} ${file(run)}`));
        // Only the hooks see the full path.
        expect(run.input).toEqual({ path, ...rest });
        await run.dispose();
      });

      test(`V1 ${tool}: ${name}`, async () => {
        const run = await v1(tool, { filePath: path, ...rest });
        expect(await run.record.paths()).toEqual(V1_EVENTS.map((event) => `${event} ${onV1(run)}`));
        expect(run.input).toEqual({ filePath: path, ...rest });
      });
    }
  }

  test("V1 keeps `..` after a link when working it out would name another file", async () => {
    const root = await tempDir("och-link-");
    await mkdir(join(root, "far", "inner"), { recursive: true });
    await symlink(join(root, "far", "inner"), join(root, "link"));
    await writeFile(join(root, "far", "a.ts"), "far");
    await writeFile(join(root, "a.ts"), "near");
    const seen = async (path: string) => (await v1("read", { filePath: path })).record.paths();
    const events = (path: string) => V1_EVENTS.map((event) => `${event} ${path}`);
    // An existing file and a new one. Both are in `far`, not in `root`.
    const path = `${root}/link/../a.ts`;
    expect(await seen(path)).toEqual(events(path));
    const created = `${root}/link/../new.ts`;
    const write = await v1("write", { filePath: created, content: "new" });
    expect(await write.record.paths()).toEqual(events(created));
    // Also when a folder before the link does not exist. A write creates it.
    const late = `${root}/missing/../link/../new.ts`;
    const lateWrite = await v1("write", { filePath: late, content: "new" });
    expect(await lateWrite.record.paths()).toEqual(events(late));
    // Any other `..` is worked out: without a link, inside one, or in a missing folder.
    expect(await seen(`${root}/far/../a.ts`)).toEqual(events(join(root, "a.ts")));
    // Also after a link to a folder beside it, where both ways name the same file.
    await symlink(join(root, "far"), join(root, "beside"));
    expect(await seen(`${root}/beside/../a.ts`)).toEqual(events(join(root, "a.ts")));
    await mkdir(join(root, "far", "inner", "sub"));
    expect(await seen(`${root}/link/sub/../b.ts`)).toEqual(events(join(root, "link/b.ts")));
    expect(await seen(`${root}/missing/../a.ts`)).toEqual(events(join(root, "a.ts")));
    // OpenCode 2 always works it out.
    const two = await v2("read", { path: `${root}/link/../a.ts` });
    expect(await two.record.paths()).toEqual(V2_EVENTS.map((e) => `${e} ${join(root, "a.ts")}`));
    await two.dispose();
  });

  test("an `if` rule reads `~` in a call as OpenCode does", async () => {
    const path = "~/.env";
    const two = await v2("read", { path }, "completed", "Read(~/.env)");
    const underHome = join(two.home, ".env");
    expect(await two.record.paths()).toEqual(V2_EVENTS.map((event) => `${event} ${underHome}`));
    await two.dispose();
    // OpenCode 1 opens a file in a folder named `~`, which is not under home.
    const other = await v1("read", { filePath: path }, "Read(~/.env)");
    expect(await other.record.paths()).toEqual([]);
    const same = await v1("read", { filePath: path }, "Read(./~/.env)");
    const inProject = join(same.directory, path);
    expect(await same.record.paths()).toEqual(V1_EVENTS.map((event) => `${event} ${inProject}`));
  });

  test("V1 multiedit", async () => {
    const run = await v1("multiedit", { filePath: "a.ts", edits: [] });
    const file = join(run.directory, "a.ts");
    expect(await run.record.paths()).toEqual(V1_EVENTS.map((event) => `${event} ${file}`));
  });

  test("a patch under home names the file OpenCode changes", async () => {
    const patchText = [
      "*** Begin Patch",
      "*** Update File: ~/a.ts",
      "*** Move to: ~/b.ts",
      "@@",
      "-a",
      "+b",
      "*** End Patch",
    ].join("\n");
    const pre = (folder: string) => ["a.ts", "b.ts"].map((name) => join(folder, name));
    const seen = async (record: { payloads: Awaited<ReturnType<typeof recorder>>["payloads"] }) =>
      (await record.payloads())
        .filter((line) => line.hook_event_name === "PreToolUse")
        .map((line) => String(line.tool_input.file_path))
        .sort();
    const two = await v2("patch", { patchText });
    expect(await seen(two.record)).toEqual(pre(two.home));
    const moved = (await two.record.payloads()).map((line) => line.tool_input.moved_from);
    expect(new Set(moved)).toEqual(new Set([undefined, join(two.home, "a.ts")]));
    await two.dispose();
    const one = await v1("apply_patch", { patchText });
    expect(await seen(one.record)).toEqual(pre(join(one.directory, "~")));
  });

  test("a failed call reports the same path", async () => {
    const run = await v2("read", { path: "a.ts" }, "error");
    const file = join(run.directory, "a.ts");
    expect(await run.record.paths()).toContain(`PostToolUseFailure ${file}`);
    await run.dispose();
  });

  test("a skill address is not a file and stays as it is", async () => {
    const path = "skill://docs/SKILL.md";
    const run = await v2("read", { path });
    expect(await run.record.paths()).toEqual(V2_EVENTS.map((event) => `${event} ${path}`));
    await run.dispose();
  });

  test.each([["skill://../secret.txt"], ["skill://docs/../../secret.txt"]])(
    "%s is a file, because OpenCode 2.2 opens it as one",
    async (path) => {
      const run = await v2("read", { path });
      const file = join(run.directory, "secret.txt");
      expect(await run.record.paths()).toEqual(V2_EVENTS.map((event) => `${event} ${file}`));
      await run.dispose();
    }
  );

  test("only a V2 read takes a skill address, any other tool takes it as a path", async () => {
    const path = "skill://docs/a.txt";
    const two = await v2("write", { path, content: "x" });
    const file = join(two.directory, "skill:/docs/a.txt");
    expect(await two.record.paths()).toEqual(V2_EVENTS.map((event) => `${event} ${file}`));
    await two.dispose();
    const one = await v1("read", { filePath: path });
    const other = join(one.directory, "skill:/docs/a.txt");
    expect(await one.record.paths()).toEqual(V1_EVENTS.map((event) => `${event} ${other}`));
  });

  test.each([[undefined], [7]])("a path that is not text stays as it is: %p", async (path) => {
    const run = await v2("read", { path });
    const seen = (await run.record.payloads()).map((line) => line.tool_input.file_path);
    expect(seen).toEqual(V2_EVENTS.map(() => path));
    await run.dispose();
  });

  test.each([["edit"], ["write"]])("the response of %s names the same path", async (tool) => {
    const run = await v2(tool, { path: "a.ts", oldString: "a", newString: "b", content: "x" });
    const after = (await run.record.payloads()).find((line) => line.tool_response !== undefined);
    expect(after?.tool_response).toMatchObject({ filePath: join(run.directory, "a.ts") });
    await run.dispose();
    const input = { filePath: "a.ts", oldString: "a", newString: "b", content: "x" };
    const one = await v1(tool, input);
    const last = (await one.record.payloads()).find((line) => line.tool_response !== undefined);
    expect(last?.tool_response).toMatchObject({ filePath: join(one.directory, "a.ts") });
  });

  test.each([["grep"], ["glob"]])("the folder of %s stays as the model wrote it", async (tool) => {
    const run = await v2(tool, { pattern: "a", path: "src" });
    const seen = (await run.record.payloads()).map((line) => line.tool_input.path);
    expect(seen).toEqual(V2_EVENTS.map(() => "src"));
    await run.dispose();
  });
});

describe("updatedInput with a file_path", () => {
  /** A hook that sends the whole tool_input back after one `sed` edit, on either host. */
  async function rewrite({ host, edit, path }: { host: "v1" | "v2"; edit: string; path: string }) {
    const command = `sed -E -e 's/.*"tool_input":([{][^}]*[}]).*/{"hookSpecificOutput":{"updatedInput":\\1}}/' -e '${edit}'`;
    const settings = { hooks: { PreToolUse: [{ hooks: [{ type: "command", command }] }] } };
    if (host === "v1") {
      const directory = await tempDir("och-v1-path-");
      await writeJson(join(directory, ".claude", "settings.json"), settings);
      const home = join(directory, "home");
      const hooks = await server({ directory }, { trust: "all" }, { home });
      const output = { args: { filePath: path, content: "old" } };
      const call = { tool: "write", sessionID: "s", callID: "c" };
      await hooks["tool.execute.before"]?.(call, output);
      return { directory, path: output.args.filePath, content: output.args.content };
    }
    const { fake, directory, dispose } = await setupContext(settings);
    const event = { sessionID: "root", id: "c", tool: "write", input: { path, content: "old" } };
    await fake.hooks.get("execute.before")?.(event);
    await dispose();
    return { directory, ...event.input };
  }

  test("V2 asks permission for the file the hook changed it to", async () => {
    const record = await recorder();
    const answer = {
      hookSpecificOutput: { updatedInput: { file_path: "src/b.ts", content: "x" } },
    };
    const change = { type: "command", command: `echo '${JSON.stringify(answer)}'` };
    const { PermissionRequest } = record.settings.hooks;
    const { fake, directory, dispose } = await setupContext({
      hooks: { PreToolUse: [{ hooks: [change] }], PermissionRequest },
    });
    const input = { path: "src/a.ts", content: "x" };
    const call = { sessionID: "root", messageID: "m", id: "c", tool: "write", input };
    await fake.hooks.get("execute.before")?.(call);
    await fake.permissionHooks.get("evaluate")?.({
      sessionID: "root",
      // OpenCode 2 asks for `edit` when a write runs.
      action: "edit",
      resources: ["src/b.ts"],
      source: { type: "tool", messageID: "m", id: "c" },
      effect: "ask",
    });
    expect(await record.paths()).toEqual([`PermissionRequest ${join(directory, "src/b.ts")}`]);
    await dispose();
  });

  for (const host of ["v1", "v2"] as const) {
    test.each([["src/a.ts"], ["~/a.ts"], ["/srv/a.ts"]])(
      `${host}: a path sent back unchanged leaves the call's own: %s`,
      async (path) => {
        // With the quotes, because the temporary folder can have "old" in its name.
        const edit = 's/"old"/"new"/';
        const { directory: _, ...input } = await rewrite({ host, edit, path });
        expect(input).toEqual({ path, content: "new" });
      }
    );

    test(`${host}: a path the hook changed is used`, async () => {
      const edit = "s/a[.]ts/b.ts/";
      const { directory, ...input } = await rewrite({ host, edit, path: "src/a.ts" });
      expect(input).toEqual({ path: join(directory, "src/b.ts"), content: "old" });
    });
  }
});
