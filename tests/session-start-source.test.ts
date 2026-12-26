/** How a session started, as SessionStart hooks see it on OpenCode 2. */
import { describe, expect, test } from "bun:test";
import { capturedErrors, recordingHooks as hooks, lines } from "./helpers.ts";
import { setupContext } from "./v2-host.ts";

type Fake = Awaited<ReturnType<typeof setupContext>>["fake"];

const bothDialects = { trust: "all", dialects: ["claude-code", "codex"], codexSources: [".codex"] };
const fork = { sessionID: "original", boundary: { type: "through", messageID: "msg_1" } };
const user = { id: "msg_1", type: "user", text: "Hello assistant" };
const reply = {
  id: "msg_2",
  type: "assistant",
  time: { created: 1, completed: 2 },
  content: [{ type: "text", text: "Hello" }],
};
const partialReply = {
  id: "msg_3",
  type: "assistant",
  time: { created: 3 },
  content: [{ type: "text", text: "Partial reply" }],
};
const restartNotice = {
  id: "msg_4",
  type: "synthetic",
  text: "The server restarted.",
  metadata: { notice: "restart" },
};

interface SavedSession {
  record: unknown;
  messages?: unknown;
}

/** Give each session its own persisted record and history and log each lookup. */
function hostHolds(fake: Fake, sessions: Record<string, SavedSession>): string[] {
  const reads: string[] = [];
  const answer =
    (name: "get" | "context", read: (session: SavedSession) => unknown) =>
    async ({ sessionID }: { sessionID: string }) => {
      reads.push(`${name}:${sessionID}`);
      const session = sessions[sessionID];
      if (session === undefined) throw new Error(`unknown session ${sessionID}`);
      const value = read(session);
      if (value instanceof Error) throw value;
      return value;
    };
  Object.assign(fake.ctx.session as object, {
    get: answer("get", (session) => session.record),
    context: answer("context", (session) => session.messages ?? []),
  });
  return reads;
}

async function prompt(fake: Fake, sessionID = "root", text = "hello"): Promise<string> {
  const event = { sessionID, prompt: { text } };
  await fake.hooks.get("prompt")?.(event);
  return event.prompt.text;
}

/** A primary model request that OpenCode starts without a new prompt hook. */
async function request(fake: Fake, sessionID = "root"): Promise<string> {
  const system: Array<{ text: string }> = [];
  await fake.hooks.get("context")?.({ sessionID, system });
  return system.map((part) => part.text).join("\n");
}

const cases: Array<[name: string, source: string, record: unknown, messages?: unknown]> = [
  ["a new session", "startup", { agent: "build" }],
  ["a new session with a user message mentioning an assistant", "startup", {}, [user]],
  ["a restart with no recorded outcome or assistant", "startup", {}, [user, restartNotice]],
  ["a session that finished a run", "resume", { outcome: "succeeded" }],
  ["a session whose last run failed", "resume", { outcome: "failed" }],
  ["a session whose last run was interrupted", "resume", { outcome: "interrupted" }],
  [
    "a session with an assistant message followed by a restart notice",
    "resume",
    {},
    [user, partialReply, restartNotice],
  ],
  ["a session with an assistant message in a wrapped list", "resume", {}, { data: [reply] }],
  ["a new fork with copied replies", "fork", { fork }, [reply]],
  ["a fork cut off before its first outcome", "fork", { fork }, [reply, partialReply]],
  ["a fork that has run before", "resume", { fork, outcome: "succeeded" }, [reply]],
];

describe("SessionStart source on OpenCode 2", () => {
  for (const [name, source, record, messages] of cases) {
    test(`${name} is ${source} at a prompt and a request without one`, async () => {
      for (const start of [prompt, request]) {
        const { fake, directory, dispose } = await setupContext({ hooks: hooks(["SessionStart"]) });
        hostHolds(fake, { root: { record, messages } });
        await start(fake);
        expect((await lines(directory)).map((payload) => payload.source)).toEqual([source]);
        await dispose();
      }
    });
  }

  test("resume and grouped matchers supply context before the first request", async () => {
    const groups = [
      ["startup", "from-startup"],
      ["resume", "from-resume"],
      ["fork", "from-fork"],
      ["startup|resume|fork", "from-initial"],
    ].map(([matcher, marker]) => ({
      matcher,
      hooks: [{ type: "command", command: `echo ${marker}` }],
    }));
    for (const start of [prompt, request]) {
      const { fake, dispose } = await setupContext({ hooks: { SessionStart: groups } });
      hostHolds(fake, { root: { record: { outcome: "succeeded" } } });
      const text = await start(fake);
      expect(text).toContain("from-resume");
      expect(text).toContain("from-initial");
      expect(text).not.toContain("from-startup");
      expect(text).not.toContain("from-fork");
      await dispose();
    }
  });

  test("Codex-only SessionStart hooks get the same source", async () => {
    const { fake, directory, dispose } = await setupContext({}, [], bothDialects, {
      hooks: hooks(["SessionStart"], "codex.jsonl"),
    });
    hostHolds(fake, { root: { record: { fork } } });
    await prompt(fake);
    expect((await lines(directory, "codex.jsonl")).map((payload) => payload.source)).toEqual([
      "fork",
    ]);
    await dispose();
  });

  test("only the first prompt resolves the source for that session", async () => {
    const { fake, directory, dispose } = await setupContext({ hooks: hooks(["SessionStart"]) });
    const first = hostHolds(fake, { root: { record: {} } });
    await prompt(fake);
    const later = hostHolds(fake, { root: { record: { outcome: "succeeded" } } });
    await request(fake);
    await prompt(fake, "root", "again");
    expect((await lines(directory)).map((payload) => payload.source)).toEqual(["startup"]);
    expect(first).toEqual(["get:root", "context:root"]);
    // The later model request checks for compaction context.
    expect(later).toEqual(["context:root"]);
    await dispose();
  });

  test("outcome and fork are read from their own sessions without looking up history", async () => {
    const { fake, directory, dispose } = await setupContext({ hooks: hooks(["SessionStart"]) });
    const reads = hostHolds(fake, {
      original: { record: { outcome: "succeeded" }, messages: new Error("offline") },
      forked: { record: { fork }, messages: [reply] },
    });
    await prompt(fake, "original");
    await prompt(fake, "forked");
    const payloads = (await lines(directory)).map(({ session_id, source }) => ({
      session_id,
      source,
    }));
    expect(payloads).toEqual([
      { session_id: "original", source: "resume" },
      { session_id: "forked", source: "fork" },
    ]);
    expect(reads).toEqual(["get:original", "get:forked"]);
    await dispose();
  });

  test("the assistant history belongs to the session that is starting", async () => {
    const { fake, directory, dispose } = await setupContext({ hooks: hooks(["SessionStart"]) });
    const reads = hostHolds(fake, {
      root: { record: {}, messages: [reply] },
      fresh: { record: {}, messages: [user] },
    });
    await prompt(fake);
    await prompt(fake, "fresh");
    const payloads = (await lines(directory)).map(({ session_id, source }) => ({
      session_id,
      source,
    }));
    expect(payloads).toEqual([
      { session_id: "root", source: "resume" },
      { session_id: "fresh", source: "startup" },
    ]);
    expect(reads).toEqual(["get:root", "context:root", "get:fresh", "context:fresh"]);
    await dispose();
  });

  test("overlapping first requests wait for one resume hook run", async () => {
    const { fake, directory, dispose } = await setupContext({
      hooks: {
        SessionStart: [
          ...hooks(["SessionStart"]).SessionStart,
          { matcher: "resume", hooks: [{ type: "command", command: "echo resumed-context" }] },
        ],
      },
    });
    const reads = hostHolds(fake, { root: { record: { outcome: "succeeded" } } });
    const requests = await Promise.all([request(fake), request(fake)]);
    for (const text of requests) expect(text).toContain("resumed-context");
    expect((await lines(directory)).map((payload) => payload.source)).toEqual(["resume"]);
    expect(reads.filter((read) => read === "get:root")).toEqual(["get:root"]);
    await dispose();
  });

  test("the session is not read without a SessionStart hook", async () => {
    const { fake, dispose } = await setupContext({ hooks: hooks(["UserPromptSubmit"]) });
    const reads = hostHolds(fake, { root: { record: new Error("offline") } });
    await prompt(fake);
    await request(fake, "another-session");
    expect(reads).toEqual([]);
    await dispose();
  });

  for (const [name, record, messages, cause] of [
    ["session record", new Error("host is busy"), [], "host is busy"],
    ["message list", {}, new Error("history is busy"), "history is busy"],
    ["malformed message list", {}, { data: "not a list" }, "no message list"],
  ] as const) {
    test(`an unreadable ${name} is reported, and the hooks run as startup`, async () => {
      const { fake, directory, dispose } = await setupContext({ hooks: hooks(["SessionStart"]) });
      hostHolds(fake, { root: { record, messages } });
      const errors = await capturedErrors(async () => {
        await prompt(fake);
      });
      expect((await lines(directory)).map((payload) => payload.source)).toEqual(["startup"]);
      expect(errors).toContain(
        `SessionStart reports "startup", the session could not be read (${cause})`
      );
      await dispose();
    });
  }
});
