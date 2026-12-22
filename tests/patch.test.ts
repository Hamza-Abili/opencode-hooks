import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { readTextFile } from "../src/util.ts";
import { server } from "../src/v1.ts";
import { setup as setupV2 } from "../src/v2.ts";
import { tempDir, writeJson } from "./helpers.ts";

type Callback = (event: Record<string, unknown>) => Promise<void> | void;

interface HookSettings {
  readonly event: string;
  readonly command: string;
  readonly matcher?: string;
}

function hooksFor({ event, command, matcher = "Edit|Write" }: HookSettings): unknown {
  return { hooks: { [event]: [{ matcher, hooks: [{ type: "command", command }] }] } };
}

/** Blocks when the hook is told about protected.txt, like a file guard would. */
const guard = hooksFor({
  event: "PreToolUse",
  command: `grep -q '"file_path":"protected.txt"' && { printf protected >&2; exit 2; }; exit 0`,
});
const record = "cat >> payloads; echo >> payloads";

function patch(...lines: string[]): string {
  return ["*** Begin Patch", ...lines, "*** End Patch"].join("\n");
}

interface Started {
  readonly directory: string;
  readonly before: (patchText: string) => Promise<void>;
  readonly after: (patchText: string) => Promise<void>;
}

interface StartOptions {
  readonly codex?: unknown;
  readonly trust?: "all" | "prompt";
  readonly onTrustPrompt?: () => void;
}

function pluginOptions(options: StartOptions): Record<string, unknown> {
  return {
    trust: options.trust ?? "all",
    // Keep hooks managed on the developer's machine out of these tests.
    managedSettings: "no-managed-settings.json",
    ...(options.codex === undefined
      ? {}
      : { dialects: ["claude-code", "codex"], codexSources: [".codex"] }),
  };
}

async function project(settings: unknown, options: StartOptions): Promise<string> {
  const directory = await tempDir("och-patch-");
  await writeJson(join(directory, ".claude", "settings.json"), settings);
  if (options.codex !== undefined) {
    await writeJson(join(directory, ".codex", "hooks.json"), options.codex);
  }
  return directory;
}

async function startV1(settings: unknown, options: StartOptions = {}): Promise<Started> {
  const directory = await project(settings, options);
  const hooks = await server({ directory }, pluginOptions(options), {
    home: join(directory, "home"),
  });
  const call = { tool: "apply_patch", sessionID: "s", callID: "c" };
  return {
    directory,
    before: async (patchText) => {
      await hooks["tool.execute.before"]?.(call, { args: { patchText } });
    },
    after: async (patchText) => {
      const output = { title: "", output: "ok", metadata: {} };
      await hooks["tool.execute.after"]?.({ ...call, args: { patchText } }, output);
    },
  };
}

async function startV2(settings: unknown, options: StartOptions = {}): Promise<Started> {
  const directory = await project(settings, options);
  const hooks = new Map<string, Callback>();
  const hook = async (name: string, callback: Callback) => {
    hooks.set(name, callback);
    return { dispose: () => undefined };
  };
  const register = async () => ({ dispose: () => undefined });
  const context = {
    app: { version: "2.6.7" },
    location: { directory },
    options: pluginOptions(options),
    mcp: { list: async () => ({ data: [] }) },
    permission: {
      hook: register,
      assert: async () => {
        options.onTrustPrompt?.();
        throw new Error("declined");
      },
    },
    session: { hook, get: async () => ({ agent: "build" }), context: async () => [] },
    command: { transform: register },
    tool: { hook, transform: register },
    event: { subscribe: () => (async function* () {})() },
  };
  await setupV2(context, { home: join(directory, "home") });
  const call = { sessionID: "root", messageID: "m", id: "c", agent: "build", tool: "patch" };
  return {
    directory,
    before: async (patchText) => {
      await hooks.get("execute.before")?.({ ...call, input: { patchText } });
    },
    after: async (patchText) => {
      await hooks.get("execute.after")?.({
        ...call,
        input: { patchText },
        status: "completed",
        result: { content: "ok" },
      });
    },
  };
}

async function recorded(directory: string): Promise<Array<Record<string, unknown>>> {
  const lines = (await readTextFile(join(directory, "payloads")))?.trim() ?? "";
  return lines === "" ? [] : lines.split("\n").map((line) => JSON.parse(line));
}

for (const [host, start] of [
  ["V1 apply_patch", startV1],
  ["V2 patch", startV2],
] as const) {
  describe(`file hooks on ${host}`, () => {
    for (const [name, lines] of [
      ["an update", ["*** Update File: protected.txt", "@@", "-a", "+b"]],
      ["an addition", ["*** Add File: protected.txt", "+a"]],
      ["a deletion", ["*** Delete File: protected.txt"]],
      ["a move source", ["*** Update File: protected.txt", "*** Move to: b.txt", "@@", "-a", "+b"]],
      [
        "a move destination",
        ["*** Update File: a.txt", "*** Move to: protected.txt", "@@", "-a", "+b"],
      ],
      ["a later file", ["*** Add File: a.txt", "+a", "*** Delete File: protected.txt"]],
    ] as const) {
      test(`a file guard blocks ${name}`, async () => {
        const { before } = await start(guard);
        await expect(before(patch(...lines))).rejects.toThrow("protected");
      });
    }

    test("a file guard ignores patch text that only looks like a header", async () => {
      const { before } = await start(guard);
      await before(
        patch(
          "*** Add File: a.txt",
          "+*** Delete File: protected.txt",
          "*** Update File: b.txt",
          "@@",
          " *** Update File: protected.txt",
          "-a",
          "+b"
        )
      );
    });

    test("PostToolUse receives each path once, in order", async () => {
      const { directory, after } = await start(hooksFor({ event: "PostToolUse", command: record }));
      const patchText = patch(
        "*** Add File: a",
        "+one",
        "+two",
        "*** Update File: b",
        "*** Move to: c",
        "@@",
        "-old",
        "+new",
        "*** Delete File: d"
      );
      await after(patchText);
      const payloads = await recorded(directory);
      expect(payloads.map((entry) => [entry.tool_name, entry.tool_input])).toEqual([
        ["Write", { patchText, file_path: "a", content: "one\ntwo\n" }],
        ["Edit", { patchText, file_path: "b" }],
        ["Edit", { patchText, file_path: "c" }],
        ["Edit", { patchText, file_path: "d" }],
      ]);
      expect(payloads.every((entry) => entry.tool_response === "ok")).toBe(true);
    });

    test("Codex hooks still receive the whole patch once", async () => {
      const { directory, after } = await start(
        { hooks: {} },
        { codex: hooksFor({ event: "PostToolUse", command: record, matcher: "apply_patch" }) }
      );
      const patchText = patch("*** Add File: a", "+a", "*** Delete File: b");
      await after(patchText);
      expect((await recorded(directory)).map((entry) => entry.tool_input)).toEqual([
        { command: patchText },
      ]);
    });
  });
}

test("V1 headers without a space after the colon are still guarded", async () => {
  const { before } = await startV1(guard);
  await expect(before(patch("*** Delete File:protected.txt"))).rejects.toThrow("protected");
});

test("V2 indented headers are still guarded", async () => {
  const { before } = await startV2(guard);
  await expect(
    before(patch("*** Add File: a.txt", "+a", "  *** Delete File: protected.txt  \r"))
  ).rejects.toThrow("protected");
});

test("declining trust asks once per patch, then again for the next one", async () => {
  let prompts = 0;
  const { before } = await startV2(guard, {
    trust: "prompt",
    onTrustPrompt: () => {
      prompts += 1;
    },
  });
  const patchText = patch("*** Delete File: a", "*** Delete File: b", "*** Add File: c", "+c");
  await before(patchText);
  expect(prompts).toBe(1);
  await before(patchText);
  expect(prompts).toBe(2);
});
