/** SessionStart context that travels in the system prompt stays there, request after request. */
import { describe, expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SessionContext } from "../src/session-context.ts";
import { server } from "../src/v1.ts";
import { capturedErrors, tempDir, writeJson } from "./helpers.ts";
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

/** An initial hook that says STARTUP, and a `compact` hook that says what the file holds. */
async function sessionStartHooks(matcher: "startup" | "resume", startup = "echo STARTUP") {
  const file = join(await tempDir("och-context-"), "say");
  const runs = `${file}.runs`;
  await writeFile(runs, "");
  const compact = `if grep -q FAIL '${file}'; then exit 1; fi; cat '${file}'; echo >> '${runs}'`;
  return {
    async ran(count: number) {
      while ((await readFile(runs, "utf8")).length < count) await Bun.sleep(5);
    },
    say: (text: string) => writeFile(file, text),
    settings: {
      hooks: {
        SessionStart: [
          { matcher, hooks: [{ type: "command", command: startup }] },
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

interface Compaction {
  id: string;
  /** `root` if it is not given. */
  session?: string;
  /** When it started. */
  created: number;
}

interface V2Host extends Host {
  directory: string;
  /** Wait until the `compact` hook has run this often. */
  ran(count: number): Promise<void>;
  /** The compactions in the session. A new one here is one the plugin got no event for yet. */
  compactions: Compaction[];
  move(to?: string): Promise<void>;
  send(event: HostEvent): Promise<void>;
  /** Replace how the host reads the session. */
  read(context: () => Promise<unknown>): void;
}

async function v2(startup?: string): Promise<V2Host> {
  const { say, ran, settings } = await sessionStartHooks("resume", startup);
  const feed = eventFeed();
  const { fake, directory, dispose } = await setupContext(settings, feed.events);
  const compactions: Compaction[] = [];
  let count = 0;
  // As in OpenCode, the list starts at the newest compaction.
  let list = async (sessionID: string): Promise<unknown> => [
    ...compactions
      .filter(({ session = "root" }) => session === sessionID)
      .slice(-1)
      .map(({ id, created }) => ({
        id,
        type: "compaction",
        status: "completed",
        time: { created },
      })),
    { id: "msg_reply", type: "assistant" },
  ];
  (fake.ctx.session as Record<string, unknown>).context = async (input: { sessionID: string }) => {
    await Bun.sleep(5);
    return list(input.sessionID);
  };
  return {
    say,
    send: feed.send,
    ran,
    compactions,
    read: (context) => {
      list = context;
    },
    async undo(undone) {
      compactions.splice(compactions.length - undone);
    },
    async request(sessionID = "root") {
      const system: Array<{ text: string }> = [];
      // A provider's own compaction can keep the first messages, so they show nothing.
      const messages = [{ id: "msg_prompt" }, { id: "msg_reply" }];
      await fake.hooks.get("context")?.({ sessionID, system, messages });
      return system.map((part) => part.text).join("\n");
    },
    async prompt() {
      await fake.hooks.get("prompt")?.({ sessionID: "root", prompt: { text: "hello" } });
    },
    async compact(sessionID = "root") {
      count += 1;
      const data = { sessionID, reason: "auto" };
      // The message keeps the ID it got when the compaction started.
      compactions.push({ id: `msg_${count}`, session: sessionID, created: Date.now() });
      await feed.send({ id: `evt_${count}`, type: "session.compaction.started", data });
      await feed.send({ id: `evt_${count}_end`, type: "session.compaction.ended", data });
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
  const { say, settings } = await sessionStartHooks("startup", startup);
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

describe("the compaction a V2 request starts from", () => {
  const data = { sessionID: "root", reason: "auto" };

  test("a request before its event has the context, and the hooks run once", async () => {
    const host = await v2();
    await host.say("RULES");
    await host.prompt();
    expect(await host.request()).toBe("");
    host.compactions.push({ id: "msg_a", created: Date.now() });
    const [first, second] = await Promise.all([host.request(), host.request()]);
    expect(first.match(/RULES/g)).toHaveLength(1);
    expect(second).toBe(first);
    // A second run would say this instead.
    await host.say("AGAIN");
    await host.send({ id: "evt_a", type: "session.compaction.started", data });
    await host.send({ id: "evt_b", type: "session.compaction.ended", data });
    expect(await host.request()).toBe(first);
    await host.dispose();
  });

  test("knows a `/compact` by the ID it got when it was asked for", async () => {
    const host = await v2();
    await host.say("RULES");
    await host.prompt();
    const manual = { sessionID: "root", reason: "manual" };
    const asked = { ...manual, inputID: "msg_asked" };
    await host.send({ id: "evt_a", type: "session.compaction.started", data: asked });
    await host.send({ id: "evt_b", type: "session.compaction.ended", data: manual });
    await host.ran(1);
    await host.say("AGAIN");
    host.compactions.push({ id: "msg_asked", created: Date.now() });
    expect(await host.request()).toContain("RULES");
    await host.dispose();
  });

  test.each(["failed", "ended"])("a start is forgotten once it %s", async (outcome) => {
    const host = await v2();
    await host.say("FIRST");
    await host.prompt();
    await host.send({ id: "evt_a", type: "session.compaction.started", data });
    await host.send({ id: "evt_b", type: `session.compaction.${outcome}`, data });
    const before = outcome === "ended" ? 1 : 0;
    await host.ran(before);
    // This one comes without a start, so its own event names it.
    await host.say("SECOND");
    await host.send({ id: "evt_c", type: "session.compaction.ended", data });
    await host.ran(before + 1);
    await host.say("AGAIN");
    host.compactions.push({ id: "msg_c", created: Date.now() });
    expect(await host.request()).toContain("SECOND");
    await host.dispose();
  });

  test("one from before the plugin saw the session does not run the hooks", async () => {
    const host = await v2();
    await host.say("RULES");
    // The session was continued after a restart, or it is a fork.
    host.compactions.push({ id: "msg_old", created: Date.now() - 60_000 });
    await host.prompt();
    expect(await host.request()).toBe("");
    await host.compact();
    expect(await host.request()).toContain("RULES");
    await host.undo(1);
    expect(await host.request()).toBe("");
    await host.dispose();
  });

  test("undoing one that came before its event brings the context before it back", async () => {
    const host = await v2();
    await host.say("OLDER");
    await host.prompt();
    await host.compact();
    await host.request();
    await host.say("NEWER");
    host.compactions.push({ id: "msg_a", created: Date.now() });
    expect(await host.request()).toContain("NEWER");
    await host.undo(1);
    expect(await host.request()).toContain("OLDER");
    await host.dispose();
  });

  test("one that is still running does not count", async () => {
    const host = await v2();
    await host.say("RULES");
    await host.prompt();
    await host.compact();
    await host.ran(1);
    await host.say("TOO EARLY");
    const time = { created: Date.now() };
    host.read(async () => [
      { id: "msg_1", type: "compaction", status: "completed", time },
      { id: "msg_2", type: "compaction", status: "running", time },
    ]);
    expect(await host.request()).toContain("RULES");
    await host.dispose();
  });

  test("undoing one without a request in between brings the context before it back", async () => {
    const host = await v2();
    await host.say("OLDER");
    await host.prompt();
    await host.compact();
    expect(await host.request()).toContain("OLDER");
    await host.say("NEWER");
    await host.compact();
    await host.ran(2);
    await host.undo(1);
    expect(await host.request()).toContain("OLDER");
    await host.compact();
    await host.ran(3);
    await host.undo(2);
    expect(await host.request()).toBe("");
    await host.dispose();
  });

  test("one whose start is the first thing seen of the session has its context", async () => {
    const host = await v2();
    await host.say("RULES");
    host.compactions.push({ id: "msg_a", created: Date.now() - 1000 });
    await host.send({ id: "evt_a", type: "session.compaction.started", data });
    expect(await host.request()).toContain("RULES");
    await host.dispose();
  });

  test("one that started before a reload has its context until it is undone", async () => {
    const host = await v2();
    await host.say("RULES");
    host.compactions.push({ id: "msg_a", created: Date.now() - 1000 });
    await host.prompt();
    await host.send({ id: "evt_b", type: "session.compaction.ended", data });
    await host.ran(1);
    expect(await host.request()).toContain("RULES");
    await host.undo(1);
    expect(await host.request()).toBe("");
    await host.dispose();
  });

  test("the session is not read without a SessionStart hook", async () => {
    let reads = 0;
    const { fake, dispose } = await setupContext({ hooks: {} });
    (fake.ctx.session as Record<string, unknown>).context = async () => {
      reads += 1;
      return [];
    };
    const messages = [{ id: "msg_prompt" }];
    await fake.hooks.get("context")?.({ sessionID: "root", system: [], messages });
    expect(reads).toBe(0);
    await dispose();
  });

  test("a message list inside `data` is read too", async () => {
    const host = await v2();
    await host.say("RULES");
    await host.prompt();
    const time = { created: Date.now() + 1000 };
    const compaction = { id: "msg_a", type: "compaction", status: "completed", time };
    host.read(async () => ({ data: [compaction] }));
    const printed = await capturedErrors(async () => {
      expect(await host.request()).toContain("RULES");
    });
    expect(printed).not.toContain("could not be read");
    await host.dispose();
  });

  test.each([
    ["offline", () => Promise.reject(new Error("offline"))],
    ["no message list", async () => undefined],
  ])("an unreadable session (%s) keeps its context and is read again", async (cause, read) => {
    const host = await v2();
    await host.say("RULES");
    await host.prompt();
    await host.compact();
    host.read(read);
    const printed = await capturedErrors(async () => {
      expect(await host.request()).toContain("RULES");
    });
    expect(printed).toContain(
      `SessionStart context may be out of date, the session could not be read (${cause})`
    );
    host.read(async () => []);
    expect(await host.request()).toBe("");
    await host.dispose();
  });
});

describe("SessionContext", () => {
  const says = (text: string) => Promise.resolve([text]);

  test("a hook run that is rejected has no context", async () => {
    const context = new SessionContext();
    context.startup(Promise.reject(new Error("crash")));
    expect(await context.current()).toEqual([[]]);
    context.compacted(Promise.reject(new Error("crash")), "msg_1");
    expect(await context.current()).toEqual([[]]);
  });

  test("the newest 32 can be undone to", async () => {
    const context = new SessionContext();
    for (let count = 1; count <= 40; count++) context.compacted(says(`${count}`), `msg_${count}`);
    expect(context.has("msg_8")).toBe(false);
    context.startsAt("msg_9");
    expect(await context.current()).toEqual([["9"]]);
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
    // Nor when a compaction from after the move is undone.
    await host.compact();
    expect(await host.request()).toContain("RULES");
    await host.undo(1);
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

  test("follows a compaction from the other folder when it comes back", async () => {
    const host = await v2();
    await host.say("BEFORE");
    await host.prompt();
    await host.compact();
    await host.move();
    await Bun.sleep(2);
    await host.say("AFTER");
    host.compactions.push({ id: "msg_away", created: Date.now() });
    expect(await host.request()).toContain("AFTER");
    await host.dispose();
  });

  test("does not get initial context from before the move", async () => {
    const host = await v2();
    expect(await host.request()).toContain("STARTUP");
    await host.move();
    expect(await host.request()).toBe("");
    await host.dispose();
  });
});

test("a V1 request does not wait for the PostCompact hooks", async () => {
  const directory = await tempDir("och-context-v1-");
  const release = join(directory, "release");
  const wait = `until [ -e '${release}' ]; do sleep 0.02; done`;
  const settings = {
    hooks: {
      PostCompact: [{ hooks: [{ type: "command", command: wait }] }],
      SessionStart: [{ matcher: "compact", hooks: [{ type: "command", command: "echo RULES" }] }],
    },
  };
  await writeJson(join(directory, ".claude", "settings.json"), settings);
  const hooks = await server({ directory }, { trust: "all" }, { home: join(directory, "home") });
  const event = { type: "session.compacted", properties: { sessionID: "root" } };
  const compacted = hooks.event?.({ event });
  const output = { system: [] as string[] };
  // This would never end if the request waited for the PostCompact hook.
  await hooks["experimental.chat.system.transform"]?.({ sessionID: "root" }, output);
  expect(output.system.join("\n")).toContain("RULES");
  await writeFile(release, "");
  await compacted;
  await hooks.dispose?.();
});

test("V1 forgets the ID of a summary once its compaction ended", async () => {
  const settings = {
    hooks: {
      SessionStart: [{ matcher: "compact", hooks: [{ type: "command", command: "echo RULES" }] }],
    },
  };
  const directory = await tempDir("och-context-v1-");
  await writeJson(join(directory, ".claude", "settings.json"), settings);
  const hooks = await server({ directory }, { trust: "all" }, { home: join(directory, "home") });
  const send = (type: string, properties: Record<string, unknown>) =>
    hooks.event?.({ event: { type, properties: { sessionID: "root", ...properties } } });
  await send("message.updated", { info: { id: "msg_1", role: "assistant", summary: true } });
  await send("session.compacted", {});
  await send("session.compacted", {});
  await send("message.removed", { messageID: "msg_1" });
  const output = { system: [] as string[] };
  await hooks["experimental.chat.system.transform"]?.({ sessionID: "root" }, output);
  expect(output.system.join("\n")).toContain("RULES");
  await hooks.dispose?.();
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

  test("a message for the user from the compact hook is shown once", async () => {
    const host = await start();
    await host.say('{"systemMessage":"NOTICE"}');
    await host.prompt();
    const printed = await capturedErrors(async () => {
      await host.compact();
      await host.request();
      await host.request();
    });
    expect(printed.match(/NOTICE/g)).toHaveLength(1);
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

  test("requests that overlap at the start share one run of the initial hook", async () => {
    const runs = join(await tempDir("och-runs-"), "runs");
    const host = await start(`echo run >> '${runs}'; echo STARTUP`);
    for (const system of await Promise.all([host.request(), host.request()])) {
      expect(system.match(/STARTUP/g)).toHaveLength(1);
    }
    await host.request();
    expect(await readFile(runs, "utf8")).toBe("run\n");
    await host.dispose();
  });

  test("an initial hook that stops the session stops only the first of them", async () => {
    const output = { additionalContext: "UNUSED", hookEventName: "SessionStart" };
    const stop = { continue: false, stopReason: "halt", hookSpecificOutput: output };
    const host = await start(`echo '${JSON.stringify(stop)}'`);
    const [first, second] = await Promise.allSettled([host.request(), host.request()]);
    expect(first).toMatchObject({ status: "rejected", reason: { message: "halt" } });
    expect(second).toEqual({ status: "fulfilled", value: "" });
    await host.dispose();
  });

  test("initial context of a session without a prompt stays until a compaction", async () => {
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
