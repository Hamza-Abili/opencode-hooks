/** Context from background hooks: what is taken from their output, and when OpenCode 2 gets it. */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { BackgroundContext } from "../src/background-context.ts";
import { HookRuntime } from "../src/runtime.ts";
import { emptyDecision } from "../src/types.ts";
import { capturedErrors, handler, host, options, source, tempDir } from "./helpers.ts";
import { setupContext } from "./v2-host.ts";

type Json = Record<string, unknown>;
const block = (text: string) => `<claude-hooks-context>\n${text}\n</claude-hooks-context>`;

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !check(); i += 1) await Bun.sleep(5);
  if (!check()) throw new Error(`not reached: ${check}`);
}

describe("background hook output", () => {
  /** Run one PreToolUse hook on a host that takes background context. */
  async function run(command: string, flags: Json) {
    const directory = await tempDir("och-bg-");
    const messages: string[] = [];
    const delivered: Array<{ sessionID: string; text: string }> = [];
    const hooks = [handler({ type: "command", command, ...flags })];
    const runtime = new HookRuntime({
      sources: [source([{ event: "PreToolUse", group: { hooks } }], { trustedByDefault: true })],
      options: options({ maxOutputBytes: 2048 }, directory),
      host: host(directory, {
        status: (message) => messages.push(message),
      }),
    });
    const payload = { tool_name: "Bash", tool_input: { command: "ls" } };
    const sessionID = "ses";
    const { decision } = await runtime.run("PreToolUse", payload, {
      sessionID,
      deliverContext: (text) => delivered.push({ sessionID, text }),
    });
    return { decision, delivered, messages, runtime };
  }
  const json = (fields: Json) => `echo '${JSON.stringify(fields)}'`;
  const note = json({ systemMessage: "context" });

  test.each([
    ["async exit 0", { async: true }, "exit 0"],
    ["async exit 1", { async: true }, "exit 1"],
    ["async exit 2", { async: true }, "echo err >&2; exit 2"],
    ["asyncRewake exit 0", { asyncRewake: true }, "exit 0"],
    ["asyncRewake exit 1", { asyncRewake: true }, "exit 1"],
  ] as const)("%s delivers only the context fields", async (_label, flags, end) => {
    const output = json({
      systemMessage: "note",
      continue: false,
      stopReason: "late-stop",
      decision: "block",
      reason: "late-block",
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        updatedInput: { command: "late" },
        additionalContext: "context",
      },
    });
    const { decision, delivered } = await run(`${output}; ${end}`, flags);
    expect(decision).toEqual(emptyDecision());
    await until(() => delivered.length > 0);
    expect(delivered).toEqual([{ sessionID: "ses", text: "note\n\ncontext" }]);
  });

  test.each([
    ["a timeout", { async: true, timeout: 0.3 }, `${note}; sleep 20`, "timeout=true"],
    ["output over the limit", { async: true }, `${note}; printf %3000d 0`, "maxOutputBytes"],
    ["asyncRewake exit 2", { asyncRewake: true }, `${note}; exit 2`, "cannot wake the model"],
    [
      "both flags exit 2",
      { async: true, asyncRewake: true },
      `${note}; exit 2`,
      "cannot wake the model",
    ],
    ["plain text", { async: true }, "echo context; exit 1", "exit=1"],
    ["blank text", { async: true }, `${json({ systemMessage: " " })}; exit 1`, "exit=1"],
  ] as const)("%s delivers nothing", async (_label, flags, script, status) => {
    const { delivered, messages } = await run(script, flags);
    await until(() => messages.length > 0);
    expect(messages.join("\n")).toContain(status);
    expect(messages.join("\n")).not.toContain("context");
    expect(delivered).toEqual([]);
  });

  test("too much stderr does not hold back the context", async () => {
    const { delivered } = await run(`${note}; printf %3000d 0 >&2`, { async: true });
    await until(() => delivered.length > 0);
    expect(delivered).toEqual([{ sessionID: "ses", text: "context" }]);
  });

  test("a host that cannot deliver context says nothing about its size", async () => {
    const directory = await tempDir("och-bg-");
    const messages: string[] = [];
    // The exit status confirms that the command with the oversized output finished.
    const hooks = [handler({ type: "command", command: "printf %3000d 0; exit 1", async: true })];
    const runtime = new HookRuntime({
      sources: [source([{ event: "PreToolUse", group: { hooks } }], { trustedByDefault: true })],
      options: options({ maxOutputBytes: 2048 }, directory),
      host: host(directory, { status: (message) => messages.push(message) }),
    });
    const payload = { tool_name: "Bash", tool_input: { command: "ls" } };
    await runtime.run("PreToolUse", payload, { sessionID: "ses" });
    await until(() => messages.length > 0);
    expect(messages.join("\n")).toContain("exit=1");
    expect(messages.join("\n")).not.toContain("maxOutputBytes");
  });

  test("unloading the plugin delivers nothing", async () => {
    const started = join(await tempDir("och-bg-"), "started");
    const script = `${note}; touch '${started}'; sleep 20`;
    const { delivered, messages, runtime } = await run(script, { async: true });
    await until(() => existsSync(started));
    runtime.dispose();
    await until(() => messages.length > 0);
    expect(messages.join("\n")).toContain("exit=130");
    expect(delivered).toEqual([]);
  });
});

/** An event stream the test feeds. `emit` returns once the plugin took the event. */
function eventStream() {
  const queue: Array<{ type: string; data: Json }> = [];
  let wake = () => {};
  let taken = 0;
  let sent = 0;
  async function* events() {
    for (;;) {
      for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
        yield next;
        taken += 1;
      }
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  }
  const emit = async (type: string, data: Json) => {
    queue.push({ type, data });
    sent += 1;
    wake();
    await until(() => taken === sent);
  };
  return { events: events(), emit };
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

/**
 * One background UserPromptSubmit hook per word. Each one ends after `finish(word)`
 * and works for the first prompt only.
 */
async function start(...words: string[]) {
  const dir = await tempDir("och-bg-");
  const command = (word: string) =>
    `[ -e '${dir}/${word}.started' ] && exit 0; touch '${dir}/${word}.started'; i=0; ` +
    `while [ ! -e '${dir}/${word}.go' ] && [ $i -lt 500 ]; do i=$((i+1)); sleep 0.02; done; ` +
    `echo '{"hookSpecificOutput":{"additionalContext":"${word}"}}'; exit 1`;
  const hooks = words.map((word) => ({ type: "command", async: true, command: command(word) }));
  const { events, emit } = eventStream();
  const { fake, directory, dispose } = await setupContext(
    {
      hooks: {
        UserPromptSubmit: [{ hooks }],
        StopFailure: [{ hooks: [{ type: "command", async: true, command: command("failure") }] }],
      },
    },
    events
  );
  cleanups.push(dispose);

  const call = async (name: string, event: Json) => {
    await fake.hooks.get(name)?.(event);
    return event;
  };
  // The runtime reports exit 1 once it has read stdout, even if the turn holds the text.
  const finish = (word: string) =>
    capturedErrors(async (seen) => {
      await until(() => existsSync(join(dir, `${word}.started`)));
      await Bun.write(join(dir, `${word}.go`), "");
      await until(() => seen.some((line) => line.includes("exit=1, timeout=false")));
    });
  const read = { tool: "read", id: "call", input: {} };
  const before = (sessionID: string, extra: Json = {}) =>
    call("execute.before", { sessionID, ...read, ...extra });
  const after = async (sessionID: string) => {
    const event = { sessionID, ...read, status: "completed", result: { content: "out" } };
    return (await call("execute.after", event)).result as Json;
  };
  return {
    fake,
    directory,
    emit,
    finish,
    before,
    after,
    prompt: async (sessionID: string, text = "go") =>
      (await call("prompt", { sessionID, prompt: { text } })).prompt as Json,
    request: (sessionID: string) => call("context", { sessionID, system: [] }),
  };
}

/** A message left in session `ses` for its next prompt. */
const parked = (text: string) => ({ sessionID: "ses", text: block(text), resume: false });

describe("background hook context on OpenCode 2", () => {
  test("an idle session gets it without being woken", async () => {
    const { fake, prompt, request, emit, finish } = await start("late");
    await prompt("ses");
    await request("ses");
    await emit("session.execution.succeeded", { sessionID: "ses" });
    await finish("late");
    expect(fake.synthetic).toEqual([parked("late")]);
  });

  test("a running turn keeps it until it ends, and then leaves one message", async () => {
    const { fake, prompt, request, emit, finish, before, after } = await start("one", "two");
    let lookups = 0;
    const { get } = fake.ctx.session as { get(input: Json): Promise<Json> };
    (fake.ctx.session as Json).get = (input: Json) => {
      lookups += 1;
      return get(input);
    };
    await prompt("ses");
    await request("ses");
    await finish("one");
    await before("ses");
    expect(await after("ses")).toEqual({ content: "out" });
    expect(await request("ses")).toEqual({ sessionID: "ses", system: [] });
    await finish("two");
    expect(fake.synthetic).toEqual([]);
    expect(lookups).toBe(0);
    await emit("session.execution.succeeded", { sessionID: "ses" });
    await until(() => fake.synthetic.length > 0);
    expect(fake.synthetic).toEqual([parked("one\n\ntwo")]);
    await emit("session.execution.started", { sessionID: "ses" });
    await emit("session.execution.succeeded", { sessionID: "ses" });
    expect(fake.synthetic).toHaveLength(1);
  });

  test.each(["succeeded", "failed", "interrupted"])(
    "a turn that %s leaves it for the next prompt",
    async (outcome) => {
      const { fake, prompt, request, emit, finish } = await start("late");
      await prompt("ses");
      await request("ses");
      await finish("late");
      expect(fake.synthetic).toEqual([]);
      await emit(`session.execution.${outcome}`, { sessionID: "ses" });
      await until(() => fake.synthetic.length > 0);
      expect(fake.synthetic).toEqual([parked("late")]);
    }
  );

  test("a session that moves to another folder does not leave it behind", async () => {
    const { fake, prompt, request, emit, finish } = await start("late");
    await prompt("ses");
    await request("ses");
    await finish("late");
    await emit("session.moved", { sessionID: "ses", location: { directory: "/elsewhere" } });
    await until(() => fake.synthetic.length > 0);
    expect(fake.synthetic).toEqual([parked("late")]);
  });

  test.each([undefined, "ws_a"])(
    "a session that moves to another workspace from %s takes the context with it",
    async (workspaceID) => {
      // OpenCode sends the end of the turn to the copy of that workspace only.
      const { fake, directory, prompt, request, emit, finish } = await start("late");
      (fake.ctx.location as Json).workspaceID = workspaceID;
      await prompt("ses");
      await request("ses");
      await finish("late");
      await emit("session.moved", {
        sessionID: "ses",
        location: { directory, workspaceID: "ws_new" },
      });
      await until(() => fake.synthetic.length > 0);
      expect(fake.synthetic).toEqual([parked("late")]);
    }
  );

  test.each([undefined, "ws_a"])(
    "a move to the same location (workspace %s) keeps it until the turn ends",
    async (workspaceID) => {
      const { fake, directory, prompt, request, emit, finish } = await start("late");
      (fake.ctx.location as Json).workspaceID = workspaceID;
      await prompt("ses");
      await request("ses");
      await finish("late");
      await emit("session.moved", { sessionID: "ses", location: { directory, workspaceID } });
      expect(fake.synthetic).toEqual([]);
      await emit("session.execution.succeeded", { sessionID: "ses" });
      await until(() => fake.synthetic.length > 0);
      expect(fake.synthetic).toEqual([parked("late")]);
    }
  );

  test("a turn that starts while the session is looked up keeps it", async () => {
    const { fake, prompt, request, emit, finish } = await start("late");
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let lookups = 0;
    await prompt("ses");
    await emit("session.execution.succeeded", { sessionID: "ses" });
    (fake.ctx.session as Json).get = async () => {
      lookups += 1;
      await gate;
      return {};
    };
    await finish("late");
    await until(() => lookups === 1);
    await request("ses");
    release();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(fake.synthetic).toEqual([]);
    await emit("session.execution.succeeded", { sessionID: "ses" });
    await until(() => fake.synthetic.length > 0);
    expect(fake.synthetic).toEqual([parked("late")]);
  });

  test("a turn that has not reached the model yet keeps it", async () => {
    // OpenCode may compact the session first, which can take a while.
    const { fake, prompt, emit, finish } = await start("late");
    await prompt("ses");
    await emit("session.execution.succeeded", { sessionID: "ses" });
    await emit("session.execution.started", { sessionID: "ses" });
    await finish("late");
    expect(fake.synthetic).toEqual([]);
    await emit("session.execution.succeeded", { sessionID: "ses" });
    await until(() => fake.synthetic.length > 0);
    expect(fake.synthetic).toEqual([parked("late")]);
  });

  test("a session without a turn seen so far gets it at once", async () => {
    // As after a restart, or when the turn that ended before began in another folder.
    const { fake, prompt, finish } = await start("late");
    await prompt("ses");
    await finish("late");
    expect(fake.synthetic).toEqual([parked("late")]);
  });

  test("the end of a turn that failed before anything else was seen counts", async () => {
    const { fake, emit, finish } = await start();
    await emit("session.execution.failed", { sessionID: "ses", error: { message: "no model" } });
    await finish("failure");
    expect(fake.synthetic).toEqual([parked("failure")]);
  });

  test("a call from a program that outlives its turn does not count as a turn", async () => {
    const { fake, prompt, request, emit, finish, before } = await start("late");
    await prompt("ses");
    await request("ses");
    await emit("session.execution.succeeded", { sessionID: "ses" });
    await before("ses", { id: "inner", codemode: true });
    await finish("late");
    expect(fake.synthetic).toEqual([parked("late")]);
  });

  test("a subagent gets nothing, also when it is resumed", async () => {
    const { fake, prompt, request, emit, finish, before, after } = await start("early", "late");
    let lookups = 0;
    const { get } = fake.ctx.session as { get(input: Json): Promise<Json> };
    (fake.ctx.session as Json).get = (input: Json) => {
      lookups += 1;
      return get(input);
    };
    await emit("session.created", { sessionID: "child", parentID: "root" });
    await prompt("child");
    await request("child");
    await finish("early");
    await emit("session.execution.succeeded", { sessionID: "child" });
    await finish("late");
    // OpenCode compares the exact text of this prompt, so it stays as it is.
    expect(await prompt("child", "more")).toEqual({ text: "more" });
    expect(await request("child")).toEqual({ sessionID: "child", system: [] });
    await before("child");
    expect(await after("child")).toEqual({ content: "out" });
    const asked = lookups;
    await emit("session.execution.succeeded", { sessionID: "child" });
    expect(fake.synthetic).toEqual([]);
    // Nothing is kept for later either.
    expect(lookups).toBe(asked);
  });

  test("a lookup that finds a resumed subagent drops its text immediately", async () => {
    let finishLookup = () => {};
    const lookup = new Promise<void>((resolve) => {
      finishLookup = resolve;
    });
    let lookups = 0;
    const messages: string[] = [];
    const context = new BackgroundContext({
      isSubagent: async () => {
        lookups += 1;
        await lookup;
        return true;
      },
      leave: async (text) => {
        messages.push(text);
      },
      status: () => {},
    });

    const delivery = context.add("late");
    context.turnStarted();
    finishLookup();
    await delivery;
    await context.turnEnded();
    expect(messages).toEqual([]);
    expect(lookups).toBe(1);
  });

  test("a refused message does not take the output of another hook with it", async () => {
    const { fake, prompt, emit, finish } = await start("one", "two");
    const session = fake.ctx.session as Json;
    const { get, synthetic } = session as Record<string, (input: Json) => Promise<unknown>>;
    await prompt("ses");
    await emit("session.execution.succeeded", { sessionID: "ses" });
    let refuse = () => {};
    let found = () => {};
    session.synthetic = () => new Promise((_, reject) => (refuse = () => reject(new Error("no"))));
    await finish("one");
    session.synthetic = synthetic;
    session.get = async (input: Json) => {
      await new Promise<void>((resolve) => (found = resolve));
      return get(input);
    };
    await finish("two");
    refuse();
    await new Promise<void>((resolve) => setImmediate(resolve));
    found();
    await until(() => fake.synthetic.length > 0);
    expect(fake.synthetic).toEqual([parked("two")]);
  });

  test("a refused lookup does not take the output of another hook with it", async () => {
    const { fake, prompt, emit, finish } = await start("one", "two");
    const session = fake.ctx.session as Json;
    await prompt("ses");
    await emit("session.execution.succeeded", { sessionID: "ses" });
    const lookups: Array<{ found(session: Json): void; refuse(error: Error): void }> = [];
    session.get = () =>
      new Promise((found, refuse) => {
        lookups.push({ found, refuse });
      });
    await finish("one");
    await finish("two");
    expect(lookups).toHaveLength(2);
    lookups[0]?.refuse(new Error("no"));
    await new Promise<void>((resolve) => setImmediate(resolve));
    lookups[1]?.found({});
    await until(() => fake.synthetic.length > 0);
    expect(fake.synthetic).toEqual([parked("two")]);
  });

  test("a deleted session gets nothing", async () => {
    const { fake, prompt, emit, finish } = await start("late");
    await prompt("ses");
    await emit("session.execution.succeeded", { sessionID: "ses" });
    await emit("session.deleted", { sessionID: "ses" });
    await finish("late");
    expect(fake.synthetic).toEqual([]);
  });

  test.each([
    ["prompt", "UserPromptSubmit", "session", "get"],
    ["execute.before", "PreToolUse", "mcp", "list"],
    ["execute.after", "PostToolUse", "mcp", "list"],
    ["context", "SessionStart", "session", "context"],
    ["compaction", "PreCompact", "session", "context"],
    ["experimental.idle", "Stop", "session", "get"],
    ["session.compaction.ended", "SessionStart", "session", "context"],
  ] as const)("%s keeps its original session across a wait", async (name, hook, domain, method) => {
    const { events, emit } = eventStream();
    const command = `echo '{"systemMessage":"from hook"}'; exit 1`;
    const hooks = {
      SessionStart: [{ hooks: [{ type: "command", command: "true" }] }],
      [hook]: [{ hooks: [{ type: "command", command, async: true }] }],
    };
    const { fake, dispose } = await setupContext({ hooks }, events);
    cleanups.push(dispose);
    const sessionID = "ses";
    const prompt = { sessionID, prompt: { text: "OLD" } };
    if (name === "experimental.idle") await fake.hooks.get("prompt")?.(prompt);

    // Restore the same ID while the plugin is still preparing the original hook.
    const host = fake.ctx[domain] as Json;
    const original = host[method];
    let release: ((value: unknown) => void) | undefined;
    host[method] = () => new Promise((resolve) => (release = resolve));
    const event = {
      ...prompt,
      tool: "db_query",
      id: "call",
      input: {},
      status: "completed",
      result: {},
      system: [],
    };
    const pending =
      name === "session.compaction.ended"
        ? emit(name, { sessionID })
        : fake.hooks.get(name)?.(event);
    await until(() => release !== undefined);
    await emit("session.deleted", { sessionID });
    await emit("session.created", { sessionID });
    host[method] = original;
    await capturedErrors(async (seen) => {
      release?.({ data: [] });
      await pending;
      await until(() => seen.some((line) => line.includes("exit=1, timeout=false")));
    });
    expect(fake.synthetic).toEqual([]);

    if (name === "prompt") {
      await capturedErrors(async (seen) => {
        await fake.hooks.get("prompt")?.({ sessionID, prompt: { text: "NEW" } });
        await until(() => seen.some((line) => line.includes("exit=1, timeout=false")));
      });
      expect(fake.synthetic).toEqual([parked("from hook")]);
    }
  });

  test("a restored session does not get a running hook's output", async () => {
    const { fake, prompt, emit, finish } = await start("late");
    await prompt("ses");
    await emit("session.execution.succeeded", { sessionID: "ses" });
    await emit("session.deleted", { sessionID: "ses" });
    await emit("session.created", { sessionID: "ses" });
    let lookups = 0;
    (fake.ctx.session as Json).get = async () => {
      lookups += 1;
      return {};
    };
    await finish("late");
    expect(fake.synthetic).toEqual([]);
    expect(lookups).toBe(0);
    await emit("session.execution.failed", { sessionID: "ses", error: { message: "no model" } });
    await finish("failure");
    expect(fake.synthetic).toEqual([parked("failure")]);
  });

  test("restoring a session during lookup discards the old output", async () => {
    const { fake, prompt, emit, finish } = await start("late");
    await prompt("ses");
    await emit("session.execution.succeeded", { sessionID: "ses" });
    let found: ((session: Json) => void) | undefined;
    (fake.ctx.session as Json).get = () => new Promise((resolve) => (found = resolve));
    await finish("late");
    await until(() => found !== undefined);
    await emit("session.deleted", { sessionID: "ses" });
    await emit("session.created", { sessionID: "ses" });
    found?.({});
    await emit("session.execution.succeeded", { sessionID: "ses" });
    expect(fake.synthetic).toEqual([]);
  });

  test.each(["get", "synthetic"])(
    "a refused session.%s is logged and not repeated",
    async (name) => {
      const { fake, prompt, emit, finish } = await start("late");
      const session = fake.ctx.session as Json;
      const working = session[name];
      await prompt("ses");
      await emit("session.execution.succeeded", { sessionID: "ses" });
      session[name] = async (input: Json) => {
        throw new TypeError(`bad input: ${input.text ?? "late"}`);
      };
      const logged = await finish("late");
      expect(logged).toContain("could not deliver background hook context (TypeError)");
      expect(logged).not.toContain("late");
      session[name] = working;
      await emit("session.execution.succeeded", { sessionID: "ses" });
      expect(fake.synthetic).toEqual([]);
    }
  );
});
