import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { readTextFile } from "../src/util.ts";
import { setupContext } from "./v2-host.ts";

type Json = Record<string, unknown>;

/** Claude and Codex hooks that save their payload, and a session with a given history. */
async function stopHost(
  sessionContext: () => unknown,
  events: readonly string[],
  codexEvents: readonly string[] = events
) {
  const hooksFor = (file: string, names: readonly string[]) => ({
    hooks: Object.fromEntries(
      names.map((event) => [event, [{ hooks: [{ type: "command", command: `cat > ${file}` }] }]])
    ),
  });
  const { fake, directory } = await setupContext(
    hooksFor("claude.json", events),
    [],
    { trust: "all", dialects: ["claude-code", "codex"], codexSources: [".codex"] },
    hooksFor("codex.json", codexEvents)
  );
  const reads: string[] = [];
  (fake.ctx.session as Json).context = ({ sessionID }: { sessionID: string }) => {
    reads.push(sessionID);
    return sessionContext();
  };
  const stop = async (sessionID: string): Promise<{ claude: Json; codex: Json }> => {
    await fake.hooks.get("context")?.({ sessionID, system: [] });
    await fake.hooks.get("experimental.idle")?.({ sessionID, background: [] });
    const read = async (file: string) =>
      JSON.parse((await readTextFile(join(directory, file))) ?? "{}") as Json;
    return { claude: await read("claude.json"), codex: await read("codex.json") };
  };
  return { stop, reads };
}

const reply = {
  type: "assistant",
  finish: "stop",
  content: [
    { type: "text", text: "" },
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
    expect(host.reads).toEqual([sessionID]);
    expect(claude).not.toHaveProperty("agent_transcript_path");
    expect(codex.agent_transcript_path).toBe(event === "SubagentStop" ? null : undefined);
  });

  test.each([
    ["cut off by the output limit", [{ ...reply, finish: "length" }]],
    ["in a wrapped response", { data: [reply] }],
  ])("a reply %s is reported", async (_name, messages) => {
    const host = await stopHost(async () => messages, ["Stop"]);
    const { claude } = await host.stop("root");
    expect(claude.last_assistant_message).toBe("first\n\nlast");
  });

  test.each([
    ["a newer user message", { type: "user", text: "again" }],
    ["a failed reply", { ...reply, error: { type: "unknown" } }],
    ["a reply cut off by tool calls", { ...reply, finish: "tool-calls" }],
    ["a reply that never finished", { ...reply, finish: undefined }],
    ["a reply without text", { ...reply, content: [{ type: "reasoning", text: "hidden" }] }],
  ])("an older reply is not reported after %s", async (_name, newest) => {
    const host = await stopHost(async () => [reply, newest], ["Stop"]);
    const { claude, codex } = await host.stop("root");
    expect(claude.hook_event_name).toBe("Stop");
    expect(claude).not.toHaveProperty("last_assistant_message");
    expect(codex.last_assistant_message).toBeNull();
  });

  test.each([
    ["rejects", () => Promise.reject(new TypeError("unavailable"))],
    [
      "throws",
      () => {
        throw new TypeError("unavailable");
      },
    ],
  ])("Stop hooks still run when reading the session %s", async (_name, read) => {
    const host = await stopHost(read, ["Stop"]);
    const { claude, codex } = await host.stop("root");
    expect(claude.hook_event_name).toBe("Stop");
    expect(claude).not.toHaveProperty("last_assistant_message");
    expect(codex.last_assistant_message).toBeNull();
  });

  test("Codex SubagentStop hooks get null when the child has no reply", async () => {
    const newest = { type: "user", text: "again" };
    const host = await stopHost(async () => [reply, newest], ["SubagentStop"]);
    const { claude, codex } = await host.stop("child");
    expect(claude).not.toHaveProperty("last_assistant_message");
    expect(codex).toMatchObject({
      hook_event_name: "SubagentStop",
      last_assistant_message: null,
      agent_transcript_path: null,
    });
    expect(host.reads).toEqual(["child"]);
  });

  test("a Codex-only Stop hook still gets the reply", async () => {
    const host = await stopHost(async () => [reply], [], ["Stop"]);
    const { codex } = await host.stop("root");
    expect(codex).toMatchObject({
      hook_event_name: "Stop",
      last_assistant_message: "first\n\nlast",
    });
    expect(host.reads).toEqual(["root"]);
  });

  test("the session is not read when no hook listens for the event", async () => {
    const host = await stopHost(async () => [reply], ["Stop"]);
    await host.stop("child");
    expect(host.reads).toEqual([]);
    await host.stop("root");
    expect(host.reads).toEqual(["root"]);
  });
});
