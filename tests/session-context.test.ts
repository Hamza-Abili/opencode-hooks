/** SessionStart context that travels in the system prompt stays there, request after request. */
import { describe, expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { server } from "../src/v1.ts";
import { tempDir, writeJson } from "./helpers.ts";
import { setupContext } from "./v2-host.ts";

interface Host {
  /** The system text the plugin adds to the next model request. */
  request(sessionID?: string): Promise<string>;
  prompt(): Promise<void>;
  compact(sessionID?: string): Promise<void>;
  /** The user undoes the newest `compactions`, or with 0 only messages after them. */
  undo(compactions: number): Promise<void>;
  /** What the `compact` hook says from now on. FAIL makes the hook exit 1. */
  say(text: string): Promise<void>;
  dispose(): Promise<void>;
}

/** A `startup` hook that says STARTUP, and a `compact` hook that says what the file holds. */
async function sessionStartHooks(startup = "echo STARTUP") {
  const file = join(await tempDir("och-context-"), "say");
  const compact = `if grep -q FAIL '${file}'; then exit 1; fi; cat '${file}'`;
  return {
    say: (text: string) => writeFile(file, text),
    settings: {
      hooks: {
        SessionStart: [
          { matcher: "startup", hooks: [{ type: "command", command: startup }] },
          { matcher: "compact", hooks: [{ type: "command", command: compact }] },
        ],
      },
    },
  };
}

type HostEvent = { id?: string; type: string; data: Record<string, unknown> };

/** Host events sent one at a time. `send` resolves once the plugin has taken the event in. */
function eventFeed() {
  let deliver: (event: HostEvent) => void = () => undefined;
  let next = new Promise<HostEvent>((resolve) => {
    deliver = resolve;
  });
  let taken: () => void = () => undefined;
  async function* events() {
    for (;;) {
      const event = await next;
      next = new Promise((resolve) => {
        deliver = resolve;
      });
      yield event;
      // The plugin asks for another event only after it handled this one.
      taken();
    }
  }
  return {
    events: events(),
    send: (event: HostEvent) =>
      new Promise<void>((resolve) => {
        taken = resolve;
        deliver(event);
      }),
  };
}

interface V2Host extends Host {
  directory: string;
  move(to?: string): Promise<void>;
  send(event: HostEvent): Promise<void>;
  /** IDs of the compactions in the session. */
  compactions: string[];
  /** Replace how the host reads the session. */
  read(context: () => Promise<unknown>): void;
}

async function v2(startup?: string): Promise<V2Host> {
  const { say, settings } = await sessionStartHooks(startup);
  const feed = eventFeed();
  const { fake, directory, dispose } = await setupContext(settings, feed.events);
  const compactions: string[] = [];
  let count = 0;
  const session = fake.ctx.session as Record<string, unknown>;
  // As in OpenCode, the list starts at the newest compaction.
  session.context = async () => {
    await Bun.sleep(5);
    return [
      ...compactions.slice(-1).map((id) => ({ id, type: "compaction", status: "completed" })),
      { id: "msg_reply", type: "assistant" },
    ];
  };
  return {
    say,
    send: feed.send,
    compactions,
    read: (context) => {
      session.context = context;
    },
    undo: (undone) => {
      compactions.splice(compactions.length - undone);
      return feed.send({
        type: "session.revert.committed",
        data: { sessionID: "root", to: "msg_prompt" },
      });
    },
    async request(sessionID = "root") {
      const system: Array<{ text: string }> = [];
      await fake.hooks.get("context")?.({ sessionID, system });
      return system.map((part) => part.text).join("\n");
    },
    async prompt() {
      await fake.hooks.get("prompt")?.({ sessionID: "root", prompt: { text: "hello" } });
    },
    async compact(sessionID = "root") {
      count += 1;
      const data = { sessionID, reason: "auto" };
      await feed.send({ id: `evt_${count}`, type: "session.compaction.started", data });
      await feed.send({ id: `evt_${count}_end`, type: "session.compaction.ended", data });
      // The message keeps the ID it got when the compaction started.
      compactions.push(`msg_${count}`);
    },
    move: (to = "/elsewhere") =>
      feed.send({
        type: "session.moved",
        data: { sessionID: "root", location: { directory: to } },
      }),
    directory,
    dispose,
  };
}

async function v1(startup?: string): Promise<Host> {
  const { say, settings } = await sessionStartHooks(startup);
  const directory = await tempDir("och-context-v1-");
  await writeJson(join(directory, ".claude", "settings.json"), settings);
  const hooks = await server({ directory }, { trust: "all" }, { home: join(directory, "home") });
  // OpenCode 1 does not wait for this hook before it sends the next request.
  const send = (type: string, properties: Record<string, unknown>) => {
    void hooks.event?.({ event: { type, properties } });
  };
  const summaries: string[] = [];
  let count = 0;
  return {
    say,
    async undo(undone) {
      const removed = summaries.splice(summaries.length - undone);
      for (const messageID of [...removed, "msg_prompt"]) {
        send("message.removed", { sessionID: "root", messageID });
      }
    },
    async request(sessionID = "root") {
      const output = { system: [] as string[] };
      await hooks["experimental.chat.system.transform"]?.({ sessionID }, output);
      return output.system.join("\n");
    },
    async prompt() {
      const parts = [{ id: "p", sessionID: "root", messageID: "m", type: "text", text: "hello" }];
      await hooks["chat.message"]?.({ sessionID: "root" }, { parts });
    },
    async compact(sessionID = "root") {
      count += 1;
      const id = `msg_${count}`;
      const message = (info: Record<string, unknown>) =>
        send("message.updated", { sessionID, info: { sessionID, ...info } });
      message({ id, role: "assistant", summary: true });
      // A user message has a summary too, of the files it changed.
      message({ id: "msg_user", role: "user", summary: { diffs: [] } });
      message({ id: "msg_reply", role: "assistant" });
      send("session.compacted", { sessionID });
      summaries.push(id);
    },
    dispose: async () => hooks.dispose?.(),
  };
}

describe("undoing a compaction on V2", () => {
  test("knows a `/compact` by the ID it got when it was asked for", async () => {
    const host = await v2();
    await host.say("RULES");
    await host.prompt();
    const data = { sessionID: "root", reason: "manual" };
    await host.send({
      id: "evt_a",
      type: "session.compaction.started",
      data: { ...data, inputID: "msg_asked" },
    });
    await host.send({ id: "evt_b", type: "session.compaction.ended", data });
    host.compactions.push("msg_asked");
    await host.undo(0);
    expect(await host.request()).toContain("RULES");
    await host.undo(1);
    expect(await host.request()).toBe("");
    await host.dispose();
  });

  test("knows a compaction without a start, also after one that failed", async () => {
    const host = await v2();
    await host.say("RULES");
    await host.prompt();
    const data = { sessionID: "root", reason: "auto" };
    await host.send({ id: "evt_a", type: "session.compaction.started", data });
    await host.send({ id: "evt_b", type: "session.compaction.failed", data });
    await host.send({ id: "evt_c", type: "session.compaction.ended", data });
    host.compactions.push("msg_c");
    await host.undo(0);
    expect(await host.request()).toContain("RULES");
    await host.undo(1);
    expect(await host.request()).toBe("");
    await host.dispose();
  });

  test("keeps the context when the session cannot be read", async () => {
    const host = await v2();
    await host.say("RULES");
    await host.prompt();
    await host.compact();
    for (const read of [() => Promise.reject(new Error("offline")), async () => undefined]) {
      host.read(read);
      await host.undo(1);
      expect(await host.request()).toContain("RULES");
    }
    await host.dispose();
  });

  test("keeps the context of a compaction that ends while the session is read", async () => {
    const host = await v2();
    await host.say("FIRST");
    await host.prompt();
    await host.compact();
    let answer: (messages: unknown[]) => void = () => undefined;
    host.read(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        })
    );
    await host.undo(1);
    await host.say("SECOND");
    await host.compact();
    answer([]);
    expect(await host.request()).toContain("SECOND");
    await host.dispose();
  });

  test("a request waits for every undo before it, not only for the last", async () => {
    const host = await v2();
    await host.say("RULES");
    await host.prompt();
    await host.compact();
    let answer: (messages: unknown[]) => void = () => undefined;
    host.read(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        })
    );
    await host.undo(1);
    host.read(() => Promise.reject(new Error("offline")));
    await host.undo(0);
    const request = host.request();
    await Bun.sleep(5);
    answer([]);
    expect(await request).toBe("");
    await host.dispose();
  });
});

describe("a V2 session that is moved", () => {
  test("does not get compact context from before the move", async () => {
    const host = await v2();
    await host.say("RULES");
    await host.prompt();
    await host.compact();
    expect(await host.request()).toContain("RULES");
    await host.move();
    expect(await host.request()).toBe("");
    await host.dispose();
  });

  test("keeps its context when the move is to the folder it is in", async () => {
    const host = await v2();
    await host.say("RULES");
    await host.prompt();
    await host.compact();
    await host.move(host.directory);
    expect(await host.request()).toContain("RULES");
    await host.dispose();
  });

  test("does not get startup context from before the move", async () => {
    const host = await v2();
    expect(await host.request()).toContain("STARTUP");
    await host.move();
    expect(await host.request()).toBe("");
    await host.dispose();
  });
});

describe.each([
  ["V2", v2],
  ["V1", v1],
] as const)("SessionStart context in the system prompt on %s", (_name, start) => {
  test("compact context reaches every request after the compaction", async () => {
    const host = await start();
    await host.say("RULES");
    await host.prompt();
    expect(await host.request()).toBe("");
    await host.compact();
    const first = await host.request();
    expect(first.match(/RULES/g)).toHaveLength(1);
    // The same text each time, so it does not break the provider's prompt cache.
    expect(await host.request()).toBe(first);
    await host.prompt();
    expect(await host.request()).toBe(first);
    await host.dispose();
  });

  test("the next compaction replaces it", async () => {
    const host = await start();
    await host.say("FIRST");
    await host.prompt();
    await host.compact();
    expect(await host.request()).toContain("FIRST");
    await host.say("SECOND");
    await host.compact();
    const system = await host.request();
    expect(system).toContain("SECOND");
    expect(system).not.toContain("FIRST");
    await host.dispose();
  });

  test.each([
    ["says nothing", ""],
    ["fails", "FAIL"],
  ])("it ends when the hook of the next compaction %s", async (_label, text) => {
    const host = await start();
    await host.say("FIRST");
    await host.prompt();
    await host.compact();
    expect(await host.request()).toContain("FIRST");
    await host.say(text);
    await host.compact();
    expect(await host.request()).toBe("");
    await host.dispose();
  });

  test("undoing a compaction brings back the context from before it", async () => {
    const host = await start();
    const first = await host.request();
    expect(first).toContain("STARTUP");
    await host.say("FIRST");
    await host.compact();
    expect(await host.request()).toContain("FIRST");
    await host.say("SECOND");
    await host.compact();
    const second = await host.request();
    expect(second).toContain("SECOND");
    // Undoing later messages only.
    await host.undo(0);
    expect(await host.request()).toBe(second);
    await host.undo(1);
    const system = await host.request();
    expect(system).toContain("FIRST");
    expect(system).not.toContain("SECOND");
    await host.undo(1);
    expect(await host.request()).toBe(first);
    await host.dispose();
  });

  test("one undo can take back several compactions", async () => {
    const host = await start();
    await host.say("RULES");
    await host.prompt();
    await host.compact();
    await host.compact();
    await host.undo(2);
    expect(await host.request()).toBe("");
    await host.dispose();
  });

  test("another session does not get it", async () => {
    const host = await start();
    await host.say("RULES");
    await host.compact("other");
    expect(await host.request("root")).not.toContain("RULES");
    expect(await host.request("other")).toContain("RULES");
    await host.dispose();
  });

  test("requests that overlap at the start share one run of the startup hook", async () => {
    const runs = join(await tempDir("och-runs-"), "runs");
    const host = await start(`echo run >> '${runs}'; echo STARTUP`);
    for (const system of await Promise.all([host.request(), host.request()])) {
      expect(system.match(/STARTUP/g)).toHaveLength(1);
    }
    await host.request();
    expect(await readFile(runs, "utf8")).toBe("run\n");
    await host.dispose();
  });

  test("a startup hook that stops the session stops only the first of them", async () => {
    const host = await start(`echo '{"continue":false,"stopReason":"halt"}'`);
    const [first, second] = await Promise.allSettled([host.request(), host.request()]);
    expect(first).toMatchObject({ status: "rejected", reason: { message: "halt" } });
    expect(second).toEqual({ status: "fulfilled", value: "" });
    await host.dispose();
  });

  test("startup context of a session without a prompt stays until a compaction", async () => {
    const host = await start();
    await host.say("RULES");
    const first = await host.request();
    expect(first.match(/STARTUP/g)).toHaveLength(1);
    expect(await host.request()).toBe(first);
    await host.compact();
    const after = await host.request();
    expect(after).toContain("RULES");
    expect(after).not.toContain("STARTUP");
    await host.dispose();
  });
});
