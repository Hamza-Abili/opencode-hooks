import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { readTextFile } from "../src/util.ts";
import { setup } from "../src/v2.ts";
import { tempDir, writeJson } from "./helpers.ts";

type Json = Record<string, unknown>;

/** A V2 host that only offers what the Stop path needs. */
async function stopHost(sessionContext: () => Promise<unknown>, events: readonly string[]) {
  const directory = await tempDir("och-stop-");
  const hooksFor = (file: string) => ({
    hooks: Object.fromEntries(
      events.map((event) => [event, [{ hooks: [{ type: "command", command: `cat > ${file}` }] }]])
    ),
  });
  await writeJson(join(directory, ".claude", "settings.json"), hooksFor("claude.json"));
  await writeJson(join(directory, ".codex", "hooks.json"), hooksFor("codex.json"));
  const callbacks = new Map<string, (event: Json) => Promise<void> | void>();
  const disposable = async () => ({ dispose: () => undefined });
  let reads = 0;
  await setup(
    {
      app: { version: "2.6.7" },
      location: { directory },
      options: { trust: "all", dialects: ["claude-code", "codex"], codexSources: [".codex"] },
      session: {
        hook: async (name: string, callback: (event: Json) => Promise<void> | void) => {
          callbacks.set(name, callback);
          return { dispose: () => undefined };
        },
        get: async ({ sessionID }: { sessionID: string }) => ({
          parentID: sessionID === "child" ? "root" : undefined,
          agent: "build",
        }),
        context: () => {
          reads += 1;
          return sessionContext();
        },
        synthetic: async () => ({}),
        interrupt: async () => ({}),
        prompt: async () => ({}),
      },
      command: { transform: disposable },
      tool: { hook: disposable, transform: disposable },
    },
    { home: join(directory, "home") }
  );
  const stop = async (sessionID: string): Promise<{ claude: Json; codex: Json }> => {
    await callbacks.get("context")?.({ sessionID, system: [] });
    await callbacks.get("experimental.idle")?.({ sessionID, background: [] });
    const read = async (file: string) =>
      JSON.parse((await readTextFile(join(directory, file))) ?? "{}") as Json;
    return { claude: await read("claude.json"), codex: await read("codex.json") };
  };
  return { stop, reads: () => reads };
}

const reply = {
  type: "assistant",
  finish: "stop",
  content: [
    { type: "text", text: "first" },
    { type: "reasoning", text: "hidden" },
    { type: "text", text: "last" },
  ],
};

describe("last_assistant_message on V2", () => {
  test.each([
    ["Stop", "root"],
    ["SubagentStop", "child"],
  ] as const)("%s hooks receive the reply that just finished", async (event, sessionID) => {
    const host = await stopHost(async () => [{ type: "user", text: "hi" }, reply], [event]);
    const { claude, codex } = await host.stop(sessionID);
    for (const payload of [claude, codex]) {
      expect(payload).toMatchObject({
        hook_event_name: event,
        last_assistant_message: "first\n\nlast",
      });
    }
  });

  test.each([
    ["a newer user message", { type: "user", text: "again" }],
    ["a failed reply", { ...reply, error: { type: "unknown" } }],
    ["a reply cut off by tool calls", { ...reply, finish: "tool-calls" }],
    ["a reply without text", { ...reply, content: [{ type: "reasoning", text: "hidden" }] }],
  ])("an older reply is not reported after %s", async (_name, newest) => {
    const host = await stopHost(async () => [reply, newest], ["Stop"]);
    const { claude } = await host.stop("root");
    expect(claude.hook_event_name).toBe("Stop");
    expect(claude).not.toHaveProperty("last_assistant_message");
  });

  test("Stop hooks still run when the session cannot be read", async () => {
    const host = await stopHost(() => Promise.reject(new TypeError("unavailable")), ["Stop"]);
    const { claude } = await host.stop("root");
    expect(claude.hook_event_name).toBe("Stop");
    expect(claude).not.toHaveProperty("last_assistant_message");
  });

  test("the session is not read when no hook listens for the event", async () => {
    const host = await stopHost(async () => [reply], ["Stop"]);
    await host.stop("child");
    expect(host.reads()).toBe(0);
    await host.stop("root");
    expect(host.reads()).toBe(1);
  });
});
