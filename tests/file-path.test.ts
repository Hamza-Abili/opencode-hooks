/** Read, edit, write and patch calls reach Claude hooks with the full path OpenCode uses. */
import { describe, expect, test } from "bun:test";
import { mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { claudeToolCalls } from "../src/tools.ts";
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

/** One V1 call and its hook events. `input` is what the tool then gets. */
async function v1(
  tool: string,
  input: Input,
  options: { rule?: string; directory?: string; beforeOnly?: boolean } = {}
) {
  const record = await recorder(options.rule);
  const directory = options.directory ?? (await tempDir("och-v1-path-"));
  const home = join(directory, "home");
  await writeJson(join(directory, ".claude", "settings.json"), record.settings);
  const hooks = await server({ directory }, { trust: "all" }, { home });
  const call = { tool, sessionID: "s", callID: "c" };
  const output = { args: { ...input } };
  await hooks["tool.execute.before"]?.(call, output);
  if (!options.beforeOnly) {
    await hooks["tool.execute.after"]?.(
      { ...call, args: output.args },
      { title: "t", output: "ok", metadata: {} }
    );
  }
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

  test("V1 names a path to the file it opens when `..` leaves through a link", async () => {
    const root = await realpath(await tempDir("och-link-"));
    await mkdir(join(root, "far", "inner"), { recursive: true });
    await symlink(join(root, "far", "inner"), join(root, "link"));
    await writeFile(join(root, "far", "a.ts"), "far");
    await writeFile(join(root, "a.ts"), "near");
    await symlink(join(root, "far"), join(root, "beside"));
    await mkdir(join(root, "far", "inner", "sub"));
    // Files that the reads below open, so each one really gets both events.
    await writeFile(join(root, "far", "inner", "a.ts"), "inner");
    await writeFile(join(root, "far", "inner", "b.ts"), "inner");
    await mkdir(join(root, "other", "inner"), { recursive: true });
    await symlink(join(root, "other", "inner"), join(root, "far", "second"));
    await symlink(join(root, "other"), join(root, "far", "suffix"));
    await symlink(join(root, "far", "a.ts"), join(root, "far", "alias.ts"));
    await symlink(join(root, "absent"), join(root, "unavailable"));

    const unavailable = { filePath: `${root}/unavailable/../a.ts` };
    const failed = await v1("read", unavailable, { directory: root, beforeOnly: true });
    expect(await failed.record.paths()).toEqual([`PreToolUse ${join(root, "a.ts")}`]);
    expect(failed.input).toEqual(unavailable);

    const edit = { filePath: `${root}/link/../a.ts`, oldString: "far", newString: "changed" };
    const edited = await v1("edit", edit, { directory: root });
    expect(await edited.record.paths()).toEqual(
      V1_EVENTS.map((event) => `${event} ${join(root, "far/a.ts")}`)
    );
    expect(edited.input).toEqual(edit);

    const cases = [
      { path: `${root}/link/../a.ts`, file: join(root, "far/a.ts"), tool: "read" },
      { path: `${root}/link/../new.ts`, file: join(root, "far/new.ts"), tool: "write" },
      {
        path: `${root}/missing/../link/../new.ts`,
        file: join(root, "far/new.ts"),
        tool: "write",
      },
      {
        path: `${root}/link/../missing/new.ts`,
        file: join(root, "far/missing/new.ts"),
        tool: "write",
      },
      // A missing folder after the jump keeps it.
      { path: `${root}/link/../missing/../new.ts`, file: join(root, "far/new.ts"), tool: "write" },
      {
        path: `${root}/link/../second/./../new.ts`,
        file: join(root, "other/new.ts"),
        tool: "write",
      },
      // A link after the jump stays in the path.
      {
        path: `${root}/link/../suffix/new.ts`,
        file: join(root, "far/suffix/new.ts"),
        tool: "write",
      },
      {
        path: `${root}/link/../suffix/inner/../newdir/x.ts`,
        file: join(root, "far/suffix/newdir/x.ts"),
        tool: "write",
      },
      { path: `${root}/link/../suffix/inner/..`, file: join(root, "far/suffix"), tool: "read" },
      {
        path: `${root}/far/second/../../beside/a.ts`,
        file: join(root, "beside/a.ts"),
        tool: "read",
      },
      { path: `${root}/link/../alias.ts`, file: join(root, "far/alias.ts"), tool: "read" },
      { path: `${root}/far/../a.ts`, file: join(root, "a.ts"), tool: "read" },
      { path: `${root}/beside/../a.ts`, file: join(root, "a.ts"), tool: "read" },
      { path: `${root}/link/sub/../b.ts`, file: join(root, "link/b.ts"), tool: "read" },
      { path: `${root}/missing/../a.ts`, file: join(root, "a.ts"), tool: "write" },
      { path: `${root}/link/a.ts`, file: join(root, "link/a.ts"), tool: "read" },
      { path: "link/../a.ts", file: join(root, "a.ts"), tool: "read" },
    ];
    for (const { path, file, tool } of cases) {
      const input = { filePath: path, ...(tool === "write" ? { content: "new" } : { offset: 1 }) };
      const run = await v1(tool, input, { directory: root });
      expect(await run.record.paths(), path).toEqual(V1_EVENTS.map((event) => `${event} ${file}`));
      expect(run.input).toEqual(input);
    }

    // An `if` rule is matched against the new path, so one for the written form stops running.
    const through = { filePath: `${root}/link/../a.ts` };
    const old = await v1("read", through, { directory: root, rule: "Read(/a.ts)" });
    expect(await old.record.paths()).toEqual([]);
    const replaced = await v1("read", through, { directory: root, rule: "Read(/far/a.ts)" });
    expect(await replaced.record.paths()).toEqual(
      V1_EVENTS.map((event) => `${event} ${join(root, "far/a.ts")}`)
    );
    const bare = await v1("read", through, { directory: root, rule: "Read(a.ts)" });
    expect(await bare.record.paths()).toEqual(
      V1_EVENTS.map((event) => `${event} ${join(root, "far/a.ts")}`)
    );
    // `multiedit` opens the path like the other file tools. A patch works `..` out lexically.
    const multi = await v1("multiedit", { ...through, edits: [] }, { directory: root });
    expect(await multi.record.paths()).toEqual(
      V1_EVENTS.map((event) => `${event} ${join(root, "far/a.ts")}`)
    );
    const patchText = `*** Begin Patch\n*** Add File: ${through.filePath}\n+x\n*** End Patch`;
    const patched = await v1("apply_patch", { patchText }, { directory: root });
    expect(await patched.record.paths()).toEqual(
      V1_EVENTS.map((event) => `${event} ${join(root, "a.ts")}`)
    );

    // Also start at the process directory so the link exists from either starting point.
    const directory = process.cwd();
    const relativePath = `${relative(directory, join(root, "link"))}/../a.ts`;
    const calls = claudeToolCalls("read", { filePath: relativePath }, "v1", [], {
      directory,
      home: join(root, "home"),
    });
    expect(calls[0]?.input.file_path).toEqual(join(root, "a.ts"));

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
    const other = await v1("read", { filePath: path }, { rule: "Read(~/.env)" });
    expect(await other.record.paths()).toEqual([]);
    const same = await v1("read", { filePath: path }, { rule: "Read(./~/.env)" });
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
