/** `allowAsyncWake`: when exit 2 of an `asyncRewake` hook may start a turn on OpenCode 2, and how often. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { BackgroundContext } from "../src/background-context.ts";
import { parseOptions } from "../src/options.ts";
import { HookRuntime } from "../src/runtime.ts";
import type { HookEventName } from "../src/types.ts";
import { captureErrors, handler, host, options, source, tempDir } from "./helpers.ts";
import { eventStream, setupContext, until } from "./v2-host.ts";

type Json = Record<string, unknown>;
const block = (text: string) => `<claude-hooks-context>\n${text}\n</claude-hooks-context>`;
const FAIL = "echo wake-text >&2; exit 2";
const TRUNCATED_STDOUT = "private-truncated-stdout";
const TRUNCATED_STDERR = "private-truncated-stderr";
const MARK_STREAMS = `echo ${TRUNCATED_STDOUT}; echo ${TRUNCATED_STDERR} >&2`;
const woken = { sessionID: "ses", text: block("wake-text"), resume: true };
const parked = { ...woken, resume: false };
const imagePrompt = {
  text: "",
  files: [
    {
      uri: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
    },
  ],
};

/** Time limit for tests that start dozens of processes, for a busy machine. */
const MANY_HOOKS = 20_000;

let errors: ReturnType<typeof captureErrors>;
const logged = () => errors.read();
beforeEach(() => {
  errors = captureErrors();
});

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  try {
    for (const cleanup of cleanups.splice(0)) await cleanup();
  } finally {
    errors.restore();
  }
  // The text of a hook never gets into the log, whatever the case.
  expect(logged()).not.toContain("wake-text");
});

/** Let a hook finish after a particular host event. */
async function commandGate() {
  const file = join(await tempDir("och-wake-gate-"), "release");
  return {
    wait: `while [ ! -e '${file}' ]; do sleep 0.02; done`,
    release: () => Bun.write(file, ""),
  };
}

/** One `asyncRewake` hook on an event, in a host where the test plays OpenCode. */
async function start(
  event: string | string[],
  command = FAIL,
  more: { hook?: Json; also?: string; options?: Json; fresh?: boolean } = {}
) {
  const hooks: Json[] = [{ type: "command", asyncRewake: true, command, ...more.hook }];
  if (more.also !== undefined) hooks.push({ type: "command", command: more.also });
  const { events, emit } = eventStream();
  const { fake, directory, dispose } = await setupContext(
    { hooks: Object.fromEntries([event].flat().map((name) => [name, [{ hooks }]])) },
    events,
    {
      trust: "all",
      allowAsyncWake: true,
      ...more.options,
    }
  );
  cleanups.push(dispose);
  // An idle session after a user turn. An image-only prompt runs no text hooks.
  if (more.fresh !== true) {
    await fake.hooks.get("prompt")?.({ sessionID: "ses", prompt: imagePrompt });
    await fake.hooks.get("context")?.({ sessionID: "ses", system: [] });
    await emit("session.execution.succeeded", { sessionID: "ses" });
  }
  const call = async (name: string, input: Json) => {
    const value = { sessionID: "ses", ...input };
    await fake.hooks.get(name)?.(value);
    return value as Json;
  };
  const tool = async (sessionID = "ses") => {
    const input = { sessionID, tool: "read", id: "call", input: {} };
    await call("execute.before", input);
    const result = { content: "out" };
    return (await call("execute.after", { ...input, status: "completed", result })).result;
  };
  return {
    fake,
    directory,
    emit,
    startTurn: () => emit("session.execution.started", { sessionID: "ses" }),
    call,
    tool,
    prompt: (sessionID = "ses") => call("prompt", { sessionID, prompt: { text: "go" } }),
    /** One turn: a model request, tool calls, the Stop hooks and the end. */
    turn: async ({ tools = 0 } = {}) => {
      await emit("session.execution.started", { sessionID: "ses" });
      await call("context", { system: [] });
      for (let i = 0; i < tools; i += 1) await tool();
      await call("experimental.idle", {});
      await emit("session.execution.succeeded", { sessionID: "ses" });
    },
  };
}

describe("allowAsyncWake", () => {
  test("is off by default", () => {
    expect(parseOptions(undefined, "/work", "/home/test").allowAsyncWake).toBe(false);
    expect(parseOptions({ allowAsyncWake: "yes" }, "/work", "/home/test").allowAsyncWake).toBe(
      false
    );
  });

  test("without it exit 2 gives the model nothing and the log names the option", async () => {
    const { fake, tool } = await start("PostToolUse", FAIL, {
      options: { allowAsyncWake: false },
    });
    await tool();
    await until(() => logged().includes("without allowAsyncWake"));
    expect(fake.synthetic).toEqual([]);
  });

  test.each([
    ["stderr", "echo other; echo wake-text >&2; exit 2"],
    ["stdout when stderr is blank", "echo wake-text; echo ' ' >&2; exit 2"],
  ])("exit 2 wakes an idle session with %s", async (_label, command) => {
    const { fake, tool } = await start("PostToolUse", command);
    await tool();
    await until(() => fake.synthetic.length > 0);
    expect(fake.synthetic).toEqual([woken]);
  });

  test("a hook parks its text before this copy has seen a turn end", async () => {
    const { fake, prompt, tool } = await start("PostToolUse", FAIL, { fresh: true });
    // Open the budget without reporting an execution ending.
    await prompt();
    await tool();
    await until(() => fake.synthetic.length > 0);
    expect(fake.synthetic).toEqual([parked]);
  });

  test.each([
    ["home memory maintenance", true],
    ["a user prompt", false],
  ] as const)("a queued turn from %s delivers background context", async (_label, maintenance) => {
    const { fake, call, startTurn, tool, emit } = await start("PostToolUse", FAIL, { fresh: true });
    const session = fake.ctx.session as Json;
    if (maintenance) session.get = async () => ({ metadata: { homeMemoryMaintenance: true } });
    await call("prompt", { prompt: { text: "go" }, delivery: "queue" });
    await startTurn();
    await tool();
    // Delivery must check the session even if the host never invokes Stop.
    await emit("session.execution.succeeded", { sessionID: "ses" });
    await until(() => fake.synthetic.length > 0);
    expect(fake.synthetic).toEqual([maintenance ? parked : woken]);
  });

  test.each([
    ["enabled", true],
    ["disabled", false],
  ] as const)(
    "home memory maintenance applies the Stop limit with wake-ups %s",
    async (_label, allowAsyncWake) => {
      const { fake, call, turn } = await start(
        "Stop",
        `echo '{"decision":"block","reason":"again"}'`,
        { hook: { asyncRewake: false }, options: { allowAsyncWake }, fresh: true }
      );
      (fake.ctx.session as Json).get = async () => ({ metadata: { homeMemoryMaintenance: true } });
      await call("prompt", { prompt: { text: "maintain memory" }, delivery: "queue" });
      await turn();
      expect(fake.synthetic).toEqual(allowAsyncWake ? [] : [{ sessionID: "ses", text: "again" }]);
    }
  );

  test("a failed idle lookup cannot continue memory maintenance", async () => {
    const { fake, call } = await start("Stop", `echo '{"decision":"block","reason":"again"}'`, {
      hook: { asyncRewake: false },
      fresh: true,
    });
    const session = fake.ctx.session as Json;
    const queued = { prompt: { text: "maintain memory" }, delivery: "queue" };
    session.get = async () => ({ metadata: { homeMemoryMaintenance: true } });
    await call("prompt", queued);
    await call("experimental.idle", {});
    session.get = () => Promise.reject(new TypeError("session unavailable"));
    await call("prompt", queued);
    await call("experimental.idle", {});
    expect(fake.synthetic).toEqual([]);
  });

  test("a queued prompt during the final reply lookup cannot enable a maintenance block", async () => {
    const { fake, call } = await start("Stop", `echo '{"decision":"block","reason":"again"}'`, {
      hook: { asyncRewake: false },
      fresh: true,
    });
    const session = fake.ctx.session as Json;
    const queued = { prompt: { text: "maintain memory" }, delivery: "queue" };
    session.get = async () => ({ metadata: { homeMemoryMaintenance: true } });
    await call("prompt", queued);
    let overlapped = false;
    session.context = async () => {
      await call("prompt", queued);
      overlapped = true;
      return [];
    };
    await call("experimental.idle", {});
    expect(overlapped).toBe(true);
    expect(fake.synthetic).toEqual([]);
  });

  test("a failed idle lookup preserves the user's last Stop continuation", async () => {
    const { fake, call, prompt } = await start(
      "Stop",
      `echo '{"decision":"block","reason":"again"}'`,
      {
        hook: { asyncRewake: false },
        options: { maxStopContinuations: 1 },
      }
    );
    await prompt();
    const session = fake.ctx.session as Json;
    const get = session.get;
    session.get = () => Promise.reject(new TypeError("session unavailable"));
    await call("experimental.idle", {});
    expect(fake.synthetic).toEqual([]);
    expect(logged()).toContain("Could not read the session at Stop");
    session.get = get;
    await call("experimental.idle", {});
    expect(fake.synthetic).toEqual([{ sessionID: "ses", text: "again" }]);
  });

  test("the first event can be a completed turn before a rejected resume prompt", async () => {
    const { fake, emit, prompt } = await start(
      ["SessionStart", "UserPromptSubmit"],
      `grep -q '"source":"resume"' || exit 0; ${FAIL}`,
      {
        fresh: true,
        also: `if grep -q '"UserPromptSubmit"'; then echo '{"decision":"block","reason":"not allowed"}'; fi`,
      }
    );
    (fake.ctx.session as Json).get = async () => ({ outcome: "succeeded" });
    await emit("session.execution.succeeded", { sessionID: "ses" });
    await expect(prompt()).rejects.toThrow("not allowed");
    await until(() => fake.synthetic.length > 0);
    expect(fake.synthetic).toEqual([woken]);
  });

  test.each(["background delivery", "Stop"])(
    "a deleted session's maintenance lookup at %s cannot close a new budget",
    async (lookupAt) => {
      const { fake, call, tool, prompt, emit } = await start("PostToolUse");
      await prompt();
      const session = fake.ctx.session as { get(input: Json): Promise<Json> };
      const get = session.get;
      let lookedUp = false;
      let finishLookup = () => {};
      const lookup = new Promise<void>((resolve) => {
        finishLookup = resolve;
      });
      session.get = async (input) => {
        if (lookedUp) return get(input);
        lookedUp = true;
        await lookup;
        return { metadata: { homeMemoryMaintenance: true } };
      };
      const pending = lookupAt === "Stop" ? call("experimental.idle", {}) : tool();
      try {
        await until(() => lookedUp);
        await emit("session.deleted", { sessionID: "ses" });
        await prompt();
        await emit("session.execution.succeeded", { sessionID: "ses" });
        finishLookup();
        await pending;
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(fake.synthetic).toEqual([]);
        await tool();
        await until(() => fake.synthetic.length > 0);
        expect(fake.synthetic).toEqual([woken]);
      } finally {
        session.get = get;
        finishLookup();
      }
    }
  );

  test("the Stop block of a deleted maintenance session cannot spend the allowance of a new one", async () => {
    const { fake, call, prompt, emit } = await start(
      "Stop",
      `echo '{"decision":"block","reason":"again"}'`,
      { hook: { asyncRewake: false }, options: { maxStopContinuations: 1 } }
    );
    const session = fake.ctx.session as { get(input: Json): Promise<Json> };
    const get = session.get;
    let lookedUp = false;
    let finishLookup = () => {};
    const lookup = new Promise<void>((resolve) => {
      finishLookup = resolve;
    });
    session.get = async () => {
      lookedUp = true;
      await lookup;
      return { metadata: { homeMemoryMaintenance: true } };
    };
    const old = call("experimental.idle", {});
    try {
      await until(() => lookedUp);
      session.get = get;
      await emit("session.deleted", { sessionID: "ses" });
      await prompt();
    } finally {
      finishLookup();
    }
    await old;
    expect(fake.synthetic).toEqual([]);
    // The one continuation of the new session is still there, and only one.
    await call("experimental.idle", {});
    expect(fake.synthetic).toEqual([{ sessionID: "ses", text: "again" }]);
    await call("experimental.idle", {});
    expect(fake.synthetic).toHaveLength(1);
  });

  test.each([
    ["another exit code", "echo wake-text >&2; exit 1", {}, "exit=1"],
    ["a timeout", "echo wake-text >&2; sleep 20", { timeout: 0.3 }, "timeout=true"],
    [
      "exit 2 with a child that runs into the timeout",
      "echo wake-text >&2; sleep 20 & exit 2",
      { timeout: 0.3 },
      "timeout=true",
    ],
    ["cut off output", `${MARK_STREAMS}; printf %3000d 0 >&2; exit 2`, {}, "maxOutputBytes"],
    [
      "cut off stdout with short stderr",
      `${MARK_STREAMS}; printf %3000d 0; exit 2`,
      {},
      "maxOutputBytes",
    ],
    [
      "stderr truncated after decoding invalid UTF-8",
      `${MARK_STREAMS}; head -c 1000 /dev/zero | LC_ALL=C tr '\\0' '\\377' >&2; exit 2`,
      {},
      "maxOutputBytes",
    ],
    [
      "stdout truncated after decoding invalid UTF-8, with short stderr",
      `${MARK_STREAMS}; head -c 1000 /dev/zero | LC_ALL=C tr '\\0' '\\377'; exit 2`,
      {},
      "maxOutputBytes",
    ],
    ["no output", "exit 2", {}, "no output"],
    ["only whitespace", "echo '  '; echo ' ' >&2; exit 2", {}, "no output"],
    ["a plain async hook", FAIL, { asyncRewake: false, async: true }, "exit=2"],
  ])("%s does not wake", async (_label, command, hook, status) => {
    const { fake, tool } = await start("PostToolUse", command, {
      hook,
      options: { maxOutputBytes: 2048 },
    });
    await tool();
    // The plugin decides about the output in the same step as it logs this.
    await until(() => logged().includes(status));
    if (status === "maxOutputBytes") {
      expect(logged()).toContain("truncated at maxOutputBytes");
      expect(logged()).not.toContain(TRUNCATED_STDOUT);
      expect(logged()).not.toContain(TRUNCATED_STDERR);
    }
    expect(fake.synthetic).toEqual([]);
  });

  test("context of a hook that does not exit with 2 waits, and no limit is logged", async () => {
    const command = `echo '{"systemMessage":"note"}'`;
    const { fake, tool } = await start("PostToolUse", command);
    await tool();
    await until(() => fake.synthetic.length > 0);
    expect(fake.synthetic).toEqual([{ ...parked, text: block("note") }]);
    expect(logged()).not.toContain("limit");
  });

  test("plain async delivers context to an idle session without waking it", async () => {
    const command = `echo '{"systemMessage":"note"}'`;
    const { fake, tool } = await start("PostToolUse", command, {
      hook: { asyncRewake: false, async: true },
    });
    await tool();
    await until(() => fake.synthetic.length > 0);
    expect(fake.synthetic).toEqual([{ ...parked, text: block("note") }]);
    expect(logged()).not.toContain("limit");
  });

  test("plain async keeps a complete message before invalid UTF-8 expands past the limit", async () => {
    const command = `echo '{"systemMessage":"note"}'; head -c 1000 /dev/zero | LC_ALL=C tr '\\0' '\\377'`;
    const { fake, tool } = await start("PostToolUse", command, {
      hook: { asyncRewake: false, async: true },
      options: { maxOutputBytes: 2048 },
    });
    await tool();
    await until(() => fake.synthetic.length > 0);
    expect(fake.synthetic).toEqual([{ ...parked, text: block("note") }]);
  });

  test("tool results stay unchanged when a hook requests a wake", async () => {
    const { wait, release } = await commandGate();
    const { fake, startTurn, tool, emit } = await start("PostToolUse", `${wait}; ${FAIL}`);
    await startTurn();
    expect(await tool()).toEqual({ content: "out" });
    await emit("session.execution.succeeded", { sessionID: "ses" });
    await release();
    await until(() => fake.synthetic.length > 0);
    expect(fake.synthetic).toEqual([woken]);
  });

  test.each([
    ["a completed turn in a current session", true, true],
    ["an unfinished turn in a current session", false, true],
    ["a completed turn in a stale session", true, false],
  ] as const)("background batch delivery after %s", async (_case, completed, current) => {
    const sent: Array<{ text: string; resume: boolean }> = [];
    const counts: Array<readonly HookEventName[]> = [];
    const context = new BackgroundContext({
      recipient: async () => "ordinary",
      isCurrent: () => current,
      leave: async (text, resume) => {
        sent.push({ text, resume });
      },
      countWake: (events) => {
        counts.push(events);
        return true;
      },
      status: (message) => {
        process.stderr.write(message);
      },
    });
    await context.turnEnded(true);
    context.turnStarted();
    await context.add({ text: "wake-text", wake: "PostToolUse" });
    await context.add({ text: "follow-up", wake: "Stop" });
    expect(sent).toEqual([]);
    expect(counts).toEqual([]);
    await context.turnEnded(completed);
    expect({ sent, counts }).toEqual({
      sent: current ? [{ text: "wake-text\n\nfollow-up", resume: completed }] : [],
      counts: current && completed ? [["PostToolUse", "Stop"]] : [],
    });
  });

  test.each(["interrupted", "failed"])(
    "a turn that %s parks results until a completed turn is seen",
    async (outcome) => {
      const { wait, release } = await commandGate();
      const { fake, startTurn, tool, emit } = await start("PostToolUse", `${wait}; ${FAIL}`);
      await startTurn();
      await tool();
      await emit(`session.execution.${outcome}`, { sessionID: "ses" });
      await release();
      await until(() => fake.synthetic.length === 1);
      await tool();
      await until(() => fake.synthetic.length === 2);
      expect(fake.synthetic).toEqual([parked, parked]);
      await startTurn();
      await emit("session.execution.succeeded", { sessionID: "ses" });
      await tool();
      await until(() => fake.synthetic.length === 3);
      expect(fake.synthetic.at(-1)).toEqual(woken);
    }
  );

  test("a Stop hook that always exits 2 stops at maxStopContinuations", async () => {
    const { fake, prompt, turn } = await start("Stop");
    await prompt();
    for (let i = 1; i <= 4; i += 1) {
      await turn();
      await until(() => fake.synthetic.length === i);
    }
    expect(fake.synthetic).toEqual([woken, woken, woken, parked]);
    expect(logged()).toContain("reached a continuation limit");
    expect(logged()).not.toContain("waits for the next prompt");
    // A user prompt starts over.
    await prompt();
    await turn();
    await until(() => fake.synthetic.length === 5);
    expect(fake.synthetic.at(-1)).toEqual(woken);
  });

  test("the Stop hook of a turn that a Stop hook started is told so", async () => {
    const command = `input=$(cat); case "$input" in *'"stop_hook_active":true'*) echo '{"systemMessage":"flag seen"}'; exit 0;; esac; ${FAIL}`;
    const { fake, prompt, turn } = await start("Stop", command);
    await prompt();
    await turn();
    await until(() => fake.synthetic.length > 0);
    await turn();
    await until(() => fake.synthetic.length === 2);
    const note = { ...parked, text: block("flag seen") };
    expect(fake.synthetic).toEqual([woken, note]);
    await prompt();
    await turn();
    await until(() => fake.synthetic.length === 3);
    expect(fake.synthetic).toEqual([woken, note, woken]);
  });

  test.each(["allows", "halts"])(
    "an interrupted Stop callback that %s the stop cannot clear a later wake flag",
    async (outcome) => {
      const { wait, release } = await commandGate();
      const waiting = join(await tempDir("och-wake-"), "waiting");
      const finish = outcome === "halts" ? `echo '{"continue":false}'` : ":";
      const slow = `if grep -q old-reply; then touch '${waiting}'; ${wait}; ${finish}; fi`;
      const wake = `input=$(cat); case "$input" in *old-reply*) exit 0;; *'"stop_hook_active":true'*) echo '{"systemMessage":"flag seen"}'; exit 0;; esac; ${FAIL}`;
      const { fake, startTurn, call, emit, prompt, turn } = await start("Stop", wake, {
        also: slow,
      });
      const session = fake.ctx.session as Json;
      session.context = async () => [
        { type: "assistant", finish: "stop", content: [{ type: "text", text: "old-reply" }] },
      ];
      await startTurn();
      await call("context", { system: [] });
      const old = call("experimental.idle", {});
      await until(() => existsSync(waiting));
      await emit("session.execution.interrupted", { sessionID: "ses" });
      session.context = async () => [];
      await prompt();
      await turn();
      await until(() => fake.synthetic.length === 1);
      expect(fake.synthetic).toEqual([woken]);

      await release();
      await old;
      await turn();
      await until(() => fake.synthetic.length === 2);
      expect(fake.synthetic.at(-1)).toEqual({ ...parked, text: block("flag seen") });
    },
    MANY_HOOKS
  );

  test.each([
    ["a rejected cross-session prompt", { sessionOrigin: { sessionID: "other" } }, true],
    ["a rejected scheduled prompt", { schedule: { id: "s" } }, true],
    ["a rejected automation prompt", { automation: { id: "timer" } }, true],
    ["a user image-only prompt", {}, false],
  ] as const)(
    "a Stop-initiated turn sees the expected Stop flag after %s",
    async (_, metadata, active) => {
      const stop = `input=$(cat); case "$input" in *'"hook_event_name":"Stop"'*) case "$input" in *'"stop_hook_active":true'*) echo '{"systemMessage":"flag seen"}'; exit 0;; esac; ${FAIL};; esac`;
      const reject = `if grep -q '"hook_event_name":"UserPromptSubmit"'; then echo '{"decision":"block","reason":"not allowed"}'; fi`;
      const { fake, call, startTurn, emit, turn } = await start(
        ["Stop", "UserPromptSubmit"],
        stop,
        {
          also: reject,
        }
      );
      await turn();
      await until(() => fake.synthetic.length === 1);
      expect(fake.synthetic).toEqual([woken]);

      await startTurn();
      await call("context", { system: [] });
      if (active) {
        const prompt = call("prompt", { prompt: { text: "automated" }, metadata });
        await expect(prompt).rejects.toThrow("not allowed");
      } else {
        await call("prompt", { prompt: imagePrompt });
      }
      await call("experimental.idle", {});
      await emit("session.execution.succeeded", { sessionID: "ses" });
      await until(() => fake.synthetic.length === 2);
      expect(fake.synthetic).toEqual([
        woken,
        active ? { ...parked, text: block("flag seen") } : woken,
      ]);
    }
  );

  test("with wake-ups off, a rejected automated prompt clears the synchronous Stop flag", async () => {
    const hook = `input=$(cat); case "$input" in *'"hook_event_name":"UserPromptSubmit"'*) echo '{"decision":"block","reason":"not allowed"}';; *'"stop_hook_active":true'*) echo '{"decision":"block","reason":"flag seen"}';; *) echo '{"decision":"block","reason":"again"}';; esac`;
    const { fake, call, startTurn, turn } = await start(["Stop", "UserPromptSubmit"], "exit 0", {
      also: hook,
      options: { allowAsyncWake: false, maxStopContinuations: 1 },
    });
    await turn();
    await startTurn();
    const automated = call("prompt", {
      prompt: { text: "automated" },
      metadata: { sessionOrigin: { sessionID: "other" } },
    });
    await expect(automated).rejects.toThrow("not allowed");
    await call("experimental.idle", {});
    expect(fake.synthetic).toEqual([
      { sessionID: "ses", text: "again" },
      { sessionID: "ses", text: "again" },
    ]);
  });

  test.each([
    ["no prompt", undefined],
    ["an automation prompt", { automation: { id: "timer" } }],
  ] as const)(
    "a Stop wake exhausts the consecutive budget with %s before the next Stop",
    async (_, metadata) => {
      const stop = `if grep -q '"stop_hook_active":true'; then echo '{"decision":"block","reason":"again"}'; fi`;
      const { fake, call, startTurn, turn } = await start("Stop", FAIL, {
        also: stop,
        options: { maxStopContinuations: 1 },
      });
      await turn();
      await until(() => fake.synthetic.length === 1);
      expect(fake.synthetic).toEqual([woken]);

      if (metadata) await call("prompt", { prompt: { text: "automated" }, metadata });
      await startTurn();
      await call("experimental.idle", {});
      expect(fake.synthetic).toEqual([woken]);
      expect(logged()).toContain(
        "No consecutive Stop continuations left. Ignoring the Stop hook's continuation to avoid a loop."
      );
    }
  );

  /** A runtime whose synchronous Stop hook blocks when `blocks` is called with true. */
  async function stopRuntime(more: Json) {
    const directory = await tempDir("och-wake-");
    const flag = join(directory, "block");
    const command = `[ -e '${flag}' ] && echo '{"decision":"block","reason":"again"}'; exit 0`;
    const group = { hooks: [handler({ type: "command", command })] };
    const runtime = new HookRuntime({
      sources: [source([{ event: "Stop", group }], { trustedByDefault: true })],
      options: options(more, directory),
      host: host(directory),
    });
    runtime.noteTurn("ses");
    const blocks = async (block: boolean) => {
      if (block) await Bun.write(flag, "");
      else await rm(flag, { force: true });
      return (await runtime.run("Stop", {}, { sessionID: "ses" })).decision.blocked;
    };
    /** Whether hooks of these events may start a turn. */
    const wakes = (...events: HookEventName[]) => runtime.countWake("ses", events).length > 0;
    return { runtime, blocks, wakes };
  }

  test("synchronous and background Stop hooks share maxStopContinuations", async () => {
    const { runtime, blocks, wakes } = await stopRuntime({
      maxStopContinuations: 1,
      allowAsyncWake: true,
    });
    expect(await blocks(true)).toBe(true);
    // Allowing the stop does not forget the turn that a hook started before.
    expect(await blocks(false)).toBe(false);
    expect(wakes("Stop")).toBe(false);
    runtime.noteTurn("ses");
    expect(wakes("Stop")).toBe(true);
    expect(await blocks(false)).toBe(false);
    expect(await blocks(true)).toBe(false);
    runtime.noteActivity("ses");
    expect(await blocks(true)).toBe(true);
  });

  test("without the option a stop that is allowed resets the count, as before", async () => {
    const { blocks } = await stopRuntime({ maxStopContinuations: 1 });
    expect(await blocks(true)).toBe(true);
    expect(await blocks(false)).toBe(false);
    expect(await blocks(true)).toBe(true);
  });

  test.each([1, 25])(
    "an automated prompt keeps a Stop limit reached after %i continuations",
    async (count) => {
      const { runtime, blocks, wakes } = await stopRuntime({
        allowAsyncWake: true,
        maxStopContinuations: 1,
      });
      for (let i = 0; i < count; i += 1) {
        if (i > 0) runtime.noteActivity("ses");
        expect(await blocks(true)).toBe(true);
      }
      if (count === 25) runtime.noteActivity("ses");
      runtime.noteTurn("ses", { typed: false });
      expect(wakes("Stop")).toBe(false);
      expect(await blocks(true)).toBe(false);
      runtime.noteTurn("ses");
      expect(wakes("Stop")).toBe(true);
    },
    MANY_HOOKS
  );

  test(
    "a background Stop hook stays within the 25 continuations of a turn",
    async () => {
      const { runtime, blocks, wakes } = await stopRuntime({ allowAsyncWake: true });
      for (let i = 0; i < 25; i += 1) {
        expect(await blocks(true)).toBe(true);
        runtime.noteActivity("ses");
      }
      expect(wakes("Stop")).toBe(false);
      expect(wakes("PostToolUse")).toBe(true);
    },
    MANY_HOOKS
  );

  test("hooks of all events share 10 wake-ups", async () => {
    const { runtime, wakes } = await stopRuntime({ allowAsyncWake: true });
    const events = ["PostToolUse", "Stop", "PreCompact"] as const;
    const allowed: boolean[] = [];
    for (let i = 0; i < 12; i += 1) {
      allowed.push(wakes(events[i % 3] ?? "Stop"));
      runtime.noteActivity("ses");
    }
    expect(allowed).toEqual([...Array(10).fill(true), false, false]);
    expect(runtime.countWake("other", ["PostToolUse"])).toEqual([]);
    runtime.noteTurn("other");
    expect(runtime.countWake("other", ["PostToolUse"])).toEqual(["PostToolUse"]);
    expect(wakes("PostToolUse")).toBe(false);
  });

  test("forgetting a session closes its wake budget until a real prompt", async () => {
    const { runtime, wakes } = await stopRuntime({ allowAsyncWake: true });
    expect(wakes("PostToolUse")).toBe(true);
    runtime.forgetSession("ses");
    runtime.noteTurn("ses", { typed: false });
    expect(wakes("PostToolUse")).toBe(false);
    runtime.noteTurn("ses");
    expect(wakes("PostToolUse")).toBe(true);
  });

  test(
    "a prompt of the user resets the limit, one that nobody typed does not",
    async () => {
      const { fake, call, turn, prompt } = await start("PostToolUse", `sleep 0.1; ${FAIL}`);
      await prompt();
      for (let i = 1; i <= 10; i += 1) {
        await turn({ tools: 1 });
        await until(() => fake.synthetic.length === i);
      }
      const next = async (event: Json) => {
        await call("prompt", event);
        const before = fake.synthetic.length;
        await turn({ tools: 1 });
        await until(() => fake.synthetic.length > before);
        return fake.synthetic.at(-1);
      };
      // OpenCode 2.2.1 uses schedule. Versions 2.4.3 and 2.5.0 use automation.
      for (const metadata of [
        { sessionOrigin: { sessionID: "other" } },
        { schedule: { id: "s" } },
        { automation: { id: "timer" } },
      ])
        expect(await next({ prompt: { text: "done" }, metadata })).toEqual(parked);
      // An image without text is a prompt too.
      expect(await next({ prompt: imagePrompt })).toEqual(woken);
    },
    MANY_HOOKS
  );

  test.each(["directory", "workspace"])(
    "a hook that finishes after the session changed %s parks its text",
    async (locationChange) => {
      const { wait, release } = await commandGate();
      const { fake, directory, tool, emit } = await start("PostToolUse", `${wait}; ${FAIL}`);
      await tool();
      const location =
        locationChange === "directory"
          ? { directory: "/elsewhere" }
          : { directory, workspaceID: "ws_new" };
      await emit("session.moved", { sessionID: "ses", location });
      await release();
      await until(() => fake.synthetic.length > 0);
      expect(fake.synthetic).toEqual([parked]);
      expect(logged()).not.toContain("reached a continuation limit");
    }
  );

  test.each([
    ["directory with wake-ups enabled", "directory", true],
    ["workspace with wake-ups enabled", "workspace", true],
    ["directory with wake-ups disabled", "directory", false],
  ] as const)(
    "late source hooks after departure across a %s",
    async (_label, change, allowAsyncWake) => {
      const { wait, release } = await commandGate();
      const started = await tempDir("och-wake-");
      const toolRunning = join(started, "tool");
      const stopRunning = join(started, "stop");
      const wake = `grep -q '"PostToolUse"' || exit 0; touch '${toolRunning}'; ${wait}; ${FAIL}`;
      const blockStop = `grep -q '"Stop"' || exit 0; touch '${stopRunning}'; ${wait}; echo '{"decision":"block","reason":"again"}'`;
      const { fake, directory, emit, tool, call, startTurn } = await start(
        ["PostToolUse", "Stop"],
        wake,
        { also: blockStop, options: { allowAsyncWake } }
      );
      await startTurn();
      await tool();
      const stopping = call("experimental.idle", {});
      await until(() => existsSync(toolRunning) && existsSync(stopRunning));
      expect(fake.synthetic).toEqual([]);
      const location =
        change === "directory" ? { directory: "/elsewhere" } : { directory, workspaceID: "ws_new" };
      await emit("session.moved", { sessionID: "ses", location }, { directory });
      // Both supported hosts can send the destination's successful ending to the source too.
      await emit("session.execution.succeeded", { sessionID: "ses" });
      await release();
      await stopping;
      if (allowAsyncWake) {
        await until(() => fake.synthetic.some(({ text }) => text === parked.text));
        expect(fake.synthetic).toEqual([parked]);
        expect(logged()).toContain("No Stop continuations left for this user turn");
      } else {
        await until(() => logged().includes("without allowAsyncWake"));
        expect(fake.synthetic).toEqual([{ sessionID: "ses", text: "again" }]);
      }
    }
  );

  test.each(["directory", "workspace"])(
    "arrival from another %s keeps both budgets closed until a real prompt",
    async (locationChange) => {
      const wake = `grep -q '"PostToolUse"' && { ${FAIL}; }; exit 0`;
      const blockStop = `if grep -q '"hook_event_name":"Stop"'; then echo '{"decision":"block","reason":"again"}'; fi`;
      const { fake, directory, emit, tool, call } = await start(["PostToolUse", "Stop"], wake, {
        also: blockStop,
      });
      const origin =
        locationChange === "directory"
          ? { directory: "/elsewhere" }
          : { directory, workspaceID: "previous" };
      await emit("session.moved", { sessionID: "ses", location: { directory } }, origin);
      await call("prompt", { prompt: { text: "automated" }, metadata: { schedule: { id: "s" } } });
      await call("experimental.idle", {});
      expect(fake.synthetic).toEqual([]);
      expect(logged()).toContain(
        "No Stop continuations left for this user turn. Ignoring the Stop hook's continuation to avoid a loop."
      );
      await emit("session.execution.succeeded", { sessionID: "ses" });
      await tool();
      await until(() => fake.synthetic.length > 0);
      expect(fake.synthetic).toEqual([parked]);

      await call("prompt", { prompt: imagePrompt });
      await call("experimental.idle", {});
      expect(fake.synthetic.at(-1)).toEqual({ sessionID: "ses", text: "again" });
      await tool();
      await until(() => fake.synthetic.length === 3);
      expect(fake.synthetic.at(-1)).toEqual(woken);
    }
  );

  test("a moved Stop turn leaves its flag behind and the next Stop result waits", async () => {
    const from = await start("Stop");
    const to = await start("Stop", `grep -q '"stop_hook_active":false' || exit 1; ${FAIL}`);
    await from.turn();
    await until(() => from.fake.synthetic.length === 1);
    expect(from.fake.synthetic).toEqual([woken]);
    await from.startTurn();
    const move = { sessionID: "ses", location: { directory: to.directory } };
    const origin = { directory: from.directory };
    await from.emit("session.moved", move, origin);
    await to.emit("session.moved", move, origin);
    await to.call("context", { system: [] });
    await to.call("experimental.idle", {});
    await to.emit("session.execution.succeeded", { sessionID: "ses" });
    await until(() => to.fake.synthetic.length === 1);
    expect(to.fake.synthetic).toEqual([parked]);
  });

  test.each([
    ["the destination published the move", true],
    ["the destination did not receive the move", false],
  ] as const)(
    "both destination budgets wait for a real prompt when %s",
    async (_scenario, receivedMove) => {
      const from = await start("PostToolUse");
      for (let i = 1; i <= 10; i += 1) {
        await from.tool();
        await until(() => from.fake.synthetic.length === i);
      }
      expect(from.fake.synthetic).toEqual(Array(10).fill(woken));

      const wake = `grep -q '"PostToolUse"' || exit 0; ${FAIL}`;
      const blockStop = `grep -q '"Stop"' && echo '{"decision":"block","reason":"again"}'; exit 0`;
      const to = await start(["PostToolUse", "Stop"], wake, {
        also: blockStop,
        fresh: !receivedMove,
      });
      const publisher = { directory: to.directory };
      const move = { sessionID: "ses", location: publisher };
      await from.emit("session.moved", move, publisher);
      if (receivedMove) await to.emit("session.moved", move, publisher);
      await to.call("prompt", {
        prompt: { text: "automated" },
        metadata: { sessionOrigin: { sessionID: "other" } },
      });
      await to.turn({ tools: 1 });
      await until(() => to.fake.synthetic.some(({ text }) => text === parked.text));
      expect(to.fake.synthetic).toEqual([parked]);
      expect(logged()).toContain(
        receivedMove
          ? "No Stop continuations left for this user turn"
          : "No Stop continuation budget until a real user prompt"
      );

      await to.prompt();
      await to.turn({ tools: 1 });
      await until(() => to.fake.synthetic.length === 3);
      expect(to.fake.synthetic).toEqual([parked, { sessionID: "ses", text: "again" }, woken]);
    },
    MANY_HOOKS
  );

  test(
    "a foreign PostCompact result waits when this copy has seen no user prompt",
    async () => {
      const foreign = await start("PostCompact", FAIL, { fresh: true });
      const owner = await start("PostToolUse");
      for (let i = 1; i <= 10; i += 1) {
        await owner.tool();
        await until(() => owner.fake.synthetic.length === i);
      }
      expect(owner.fake.synthetic).toEqual(Array(10).fill(woken));

      for (const copy of [owner, foreign]) {
        await copy.startTurn();
        await copy.emit("session.compaction.ended", { sessionID: "ses", reason: "auto" });
        await copy.emit("session.execution.succeeded", { sessionID: "ses" });
      }
      await until(() => foreign.fake.synthetic.length === 1);
      expect(foreign.fake.synthetic).toEqual([parked]);
    },
    MANY_HOOKS
  );

  test(
    "a same-location move closes the remaining wake budget",
    async () => {
      const { fake, directory, tool, emit } = await start("PostToolUse");
      for (let i = 1; i <= 9; i += 1) {
        await tool();
        await until(() => fake.synthetic.length === i);
      }
      await emit("session.moved", { sessionID: "ses", location: { directory } }, { directory });
      await tool();
      await until(() => fake.synthetic.length === 10);
      expect(fake.synthetic).toEqual([...Array(9).fill(woken), parked]);
    },
    MANY_HOOKS
  );

  test.each(["accepts", "rejects"])(
    "UserPromptSubmit text waits when a later overlapping prompt %s",
    async (outcome) => {
      const earliest = await commandGate();
      const latest = await commandGate();
      const blocked = `echo '{"decision":"block","reason":"not allowed"}'`;
      const { fake, call, turn } = await start(
        "UserPromptSubmit",
        `grep -q earlier || exit 0; ${latest.wait}; ${FAIL}`,
        {
          also: `if grep -q earlier; then ${earliest.wait}; else ${outcome === "rejects" ? blocked : ":"}; fi`,
        }
      );
      const first = call("prompt", { prompt: { text: "earlier" } });
      const next = call("prompt", { prompt: { text: "later" } });
      if (outcome === "rejects") await expect(next).rejects.toThrow("not allowed");
      else await next;
      await earliest.release();
      await first;
      await turn();
      await latest.release();
      await until(() => fake.synthetic.length > 0);
      expect(fake.synthetic).toEqual([parked]);
    }
  );

  test("UserPromptSubmit exit 2 waits even after its turn completes", async () => {
    const { wait, release } = await commandGate();
    const { fake, prompt, turn } = await start("UserPromptSubmit", `${wait}; ${FAIL}`);
    await prompt();
    await turn();
    await release();
    await until(() => fake.synthetic.length > 0);
    expect(fake.synthetic).toEqual([parked]);
  });

  test(
    "a rejected user prompt resets an exhausted wake budget",
    async () => {
      const { fake, prompt, tool } = await start(
        ["PostToolUse", "UserPromptSubmit"],
        `grep -q '"PostToolUse"' || exit 0; ${FAIL}`,
        {
          also: `if grep -q '"UserPromptSubmit"'; then echo '{"decision":"block","reason":"not allowed"}'; fi`,
        }
      );
      for (let i = 1; i <= 11; i += 1) {
        await tool();
        await until(() => fake.synthetic.length === i);
      }
      expect(fake.synthetic).toEqual([...Array(10).fill(woken), parked]);
      await expect(prompt()).rejects.toThrow("not allowed");
      await tool();
      await until(() => fake.synthetic.length === 12);
      expect(fake.synthetic.at(-1)).toEqual(woken);
    },
    MANY_HOOKS
  );

  test("a prompt rejection does not revoke the previous completed turn", async () => {
    const { wait, release } = await commandGate();
    const { fake, prompt, tool } = await start(
      ["PostToolUse", "UserPromptSubmit"],
      `grep -q '"PostToolUse"' || exit 0; ${wait}; ${FAIL}`,
      {
        also: `grep -q '"UserPromptSubmit"' && echo '{"decision":"block","reason":"not allowed"}'; exit 0`,
      }
    );
    await tool();
    await expect(prompt()).rejects.toThrow("not allowed");
    await release();
    await until(() => fake.synthetic.length > 0);
    expect(fake.synthetic).toEqual([woken]);
  });

  test("a background Stop that finishes during a halted turn wakes once it ends", async () => {
    const { wait, release } = await commandGate();
    const directory = await tempDir("och-wake-");
    const group = {
      hooks: [
        handler({ type: "command", asyncRewake: true, command: `${wait}; ${FAIL}` }),
        handler({ type: "command", command: `echo '{"continue":false,"stopReason":"halt"}'` }),
      ],
    };
    const sent: Array<{ text: string; resume: boolean }> = [];
    const context = new BackgroundContext({
      recipient: async () => "ordinary",
      isCurrent: () => true,
      leave: async (text, resume) => {
        sent.push({ text, resume });
      },
      countWake: (events) => runtime.countWake("ses", events).length > 0,
      status: (message) => process.stderr.write(message),
    });
    let delivery: Promise<void> | undefined;
    const runtime = new HookRuntime({
      sources: [source([{ event: "Stop", group }], { trustedByDefault: true })],
      options: options({ allowAsyncWake: true }, directory),
      host: host(directory),
    });
    try {
      runtime.noteTurn("ses");
      context.turnStarted();
      const { decision } = await runtime.run(
        "Stop",
        {},
        {
          sessionID: "ses",
          deliverContext: (text, wake) => {
            delivery = context.add({ text, wake });
          },
        }
      );
      expect({ stopped: decision.stop, reason: decision.stopReason }).toEqual({
        stopped: true,
        reason: "halt",
      });
      await release();
      await until(() => delivery !== undefined);
      await delivery;
      expect(sent).toEqual([]);
      await context.turnEnded(true);
      expect(sent).toEqual([{ text: "wake-text", resume: true }]);
    } finally {
      runtime.dispose();
    }
  });

  test("a background Stop released after a halted turn can wake", async () => {
    const { wait, release } = await commandGate();
    const { fake, prompt, turn } = await start("Stop", `${wait}; ${FAIL}`, {
      also: `echo '{"continue":false,"stopReason":"halt"}'`,
    });
    await prompt();
    await turn();
    expect(fake.synthetic).toEqual([]);
    await release();
    await until(() => fake.synthetic.length > 0);
    expect(fake.synthetic).toEqual([woken]);
  });

  test("a Stop halt holds background text until execution ends", async () => {
    const { fake, prompt, tool, startTurn, call, emit } = await start(
      ["PostToolUse", "Stop"],
      `grep -q '"PostToolUse"' || exit 0; ${FAIL}`,
      { also: `grep -q '"Stop"' && echo '{"continue":false,"stopReason":"halt"}'; exit 0` }
    );
    await prompt();
    const session = fake.ctx.session as Json;
    const getSession = session.get;
    let lookupStarted = false;
    let finishLookup = () => {};
    const lookup = new Promise<Json>((resolve) => {
      finishLookup = () => resolve({});
    });
    session.get = () => {
      lookupStarted = true;
      return lookup;
    };
    await tool();
    await until(() => lookupStarted);
    session.get = getSession;

    await startTurn();
    await call("experimental.idle", {});
    finishLookup();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(fake.synthetic).toEqual([]);

    await emit("session.execution.succeeded", { sessionID: "ses" });
    await until(() => fake.synthetic.length > 0);
    expect(fake.synthetic).toEqual([woken]);
  });

  test("a turn that starts during lookup holds the batch until its own ending", async () => {
    const sent: boolean[] = [];
    let wakes = 0;
    const context = new BackgroundContext({
      recipient: async () => "ordinary",
      isCurrent: () => true,
      leave: async (_text, resume) => sent.push(resume),
      countWake: () => {
        wakes += 1;
        return true;
      },
      status: () => {},
    });
    context.turnStarted();
    await context.add({ text: "wake-text", wake: "PostToolUse" });
    const interrupted = context.turnEnded(false);
    context.turnStarted();
    await interrupted;
    expect(sent).toEqual([]);
    expect(wakes).toBe(0);
    await context.turnEnded(true);
    expect(sent).toEqual([true]);
    expect(wakes).toBe(1);
  });

  test(
    "a refused Stop wake spends the attempt and leaves the flag for a scheduled turn",
    async () => {
      const command = `if grep -q '"stop_hook_active":true'; then echo '{"systemMessage":"flag seen"}'; else ${FAIL}; fi`;
      const { fake, turn, call, tool } = await start(["Stop", "PostToolUse"], command, {
        options: { maxStopContinuations: 1 },
      });
      const session = fake.ctx.session as Json;
      const send = session.synthetic;
      session.synthetic = async () => {
        throw new Error("refused");
      };
      await turn();
      await until(() => logged().includes("could not deliver background hook context"));
      session.synthetic = send;
      await call("prompt", { prompt: { text: "automated" }, metadata: { schedule: { id: "s" } } });
      await turn();
      await until(() => fake.synthetic.length === 1);
      expect(fake.synthetic).toEqual([{ ...parked, text: block("flag seen") }]);
      await turn();
      await until(() => fake.synthetic.length === 2);
      expect(fake.synthetic.at(-1)).toEqual(parked);
      expect(logged()).toContain("reached a continuation limit");
      for (let i = 3; i <= 12; i += 1) {
        await tool();
        await until(() => fake.synthetic.length === i);
      }
      expect(fake.synthetic.slice(2)).toEqual([...Array(9).fill(woken), parked]);
    },
    MANY_HOOKS
  );

  test("an interruption during the live-session lookup revokes the previous completion", async () => {
    const { fake, tool, emit } = await start("PostToolUse");
    let lookedUp = false;
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    (fake.ctx.session as Json).get = async () => {
      lookedUp = true;
      await gate;
      return {};
    };
    await tool();
    await until(() => lookedUp);
    await emit("session.execution.started", { sessionID: "ses" });
    await emit("session.execution.interrupted", { sessionID: "ses" });
    release();
    await until(() => fake.synthetic.length > 0);
    expect(fake.synthetic).toEqual([parked]);
  });

  test.each([
    "plugin disposed",
    "session deleted",
    "ID reused",
    "finished subagent",
    "session still live",
  ])("a background result held by a session lookup is handled with %s", async (state) => {
    const { fake, tool, emit, prompt } = await start("PostToolUse");
    const sessionID = state === "finished subagent" ? "child" : "ses";
    if (state === "finished subagent") {
      await emit("session.created", { sessionID, parentID: "root" });
      await emit("session.execution.started", { sessionID });
    }
    const session = fake.ctx.session as { get(input: Json): Promise<Json> };
    const get = session.get;
    let lookupStarted = false;
    let finishLookup = () => {};
    const lookup = new Promise<void>((resolve) => {
      finishLookup = resolve;
    });
    session.get = async (input) => {
      const snapshot = await get(input);
      lookupStarted = true;
      await lookup;
      return snapshot;
    };
    try {
      await tool(sessionID);
      if (state === "finished subagent") await emit("session.execution.succeeded", { sessionID });
      await until(() => lookupStarted);
      if (state === "plugin disposed") {
        const dispose = cleanups.pop();
        expect(dispose).toBeDefined();
        await dispose?.();
      }
      if (state === "session deleted" || state === "ID reused") {
        await emit("session.deleted", { sessionID });
      }
      if (state === "ID reused") {
        await emit("session.created", { sessionID });
        await prompt();
        await emit("session.execution.succeeded", { sessionID });
      }
      finishLookup();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(fake.synthetic).toEqual(state === "session still live" ? [woken] : []);
      if (state === "ID reused") {
        for (let i = 0; i < 10; i += 1) {
          await tool();
          await until(() => fake.synthetic.length > i);
          expect(fake.synthetic[i]).toEqual(woken);
        }
      }
    } finally {
      session.get = get;
      finishLookup();
    }
  });

  test.each([
    ["before a user prompt", false],
    ["after a user prompt and an interruption", true],
  ] as const)(
    "a host-reported completed compaction delivers context %s",
    async (_when, prompted) => {
      const { wait, release } = await commandGate();
      const { fake, call, startTurn, emit, prompt } = await start(
        "PreCompact",
        `${wait}; ${FAIL}`,
        {
          fresh: true,
        }
      );
      if (prompted) {
        await prompt();
        await startTurn();
        await emit("session.execution.interrupted", { sessionID: "ses" });
      }
      // Compaction can start before the first model request and never needs a prompt hook.
      await startTurn();
      await call("compaction", { messages: [] });
      await emit("session.execution.succeeded", { sessionID: "ses" });
      await release();
      await until(() => fake.synthetic.length > 0);
      expect(fake.synthetic).toEqual([prompted ? woken : parked]);
    }
  );

  test("during compaction, matching Stop text skips prompt hooks and keeps the Stop limit", async () => {
    const { fake, call, turn, startTurn, emit } = await start(
      ["Stop", "UserPromptSubmit"],
      `if grep -q '"Stop"'; then echo '{"decision":"block","reason":"keep going"}'; else echo '{"decision":"block","reason":"not allowed"}'; fi`,
      { hook: { asyncRewake: false }, options: { maxStopContinuations: 1 } }
    );
    await turn();
    expect(fake.synthetic).toEqual([{ sessionID: "ses", text: "keep going" }]);
    // OpenCode can start a summary before it requests the primary reply.
    await startTurn();
    await call("compaction", { system: [] });
    await call("prompt", { prompt: { text: "keep going" } });
    await call("context", { system: [] });
    await call("experimental.idle", {});
    await emit("session.execution.succeeded", { sessionID: "ses" });
    expect(fake.synthetic).toHaveLength(1);
    await expect(call("prompt", { prompt: { text: "keep going" } })).rejects.toThrow("not allowed");
  });

  test("text matching a pending Stop continuation does not reopen the Stop budget", async () => {
    const { wait, release } = await commandGate();
    const { fake, call, turn } = await start(
      ["Stop", "UserPromptSubmit"],
      `grep -q '"Stop"' || exit 0; ${wait}; ${FAIL}`,
      {
        also: `if grep -q '"Stop"'; then echo '{"decision":"block","reason":"keep going"}'; else echo '{"decision":"block","reason":"not allowed"}'; fi`,
        options: { maxStopContinuations: 1 },
      }
    );
    await turn();
    expect(fake.synthetic).toEqual([{ sessionID: "ses", text: "keep going" }]);
    await call("prompt", { prompt: { text: "keep going" } });
    await release();
    await until(() => fake.synthetic.length === 2);
    expect(fake.synthetic.at(-1)).toEqual(parked);
    await expect(call("prompt", { prompt: { text: "keep going" } })).rejects.toThrow("not allowed");
  });

  test(
    "a matching synchronous Stop continuation does not reopen ten spent tool wakes",
    async () => {
      const wake = `grep -q '"PostToolUse"' || exit 0; ${FAIL}`;
      const blockStop = `grep -q '"Stop"' && echo '{"decision":"block","reason":"keep going"}'; exit 0`;
      const { fake, tool, turn, call } = await start(["PostToolUse", "Stop"], wake, {
        also: blockStop,
      });
      for (let i = 1; i <= 10; i += 1) {
        await tool();
        await until(() => fake.synthetic.length === i);
      }
      expect(fake.synthetic).toEqual(Array(10).fill(woken));

      await turn();
      expect(fake.synthetic.at(-1)).toEqual({ sessionID: "ses", text: "keep going" });
      await call("prompt", { prompt: { text: "keep going" } });
      await tool();
      await until(() => fake.synthetic.length === 12);
      expect(fake.synthetic.at(-1)).toEqual(parked);
    },
    MANY_HOOKS
  );

  test("a session that returns from another directory no longer expects the old Stop text", async () => {
    const from = await start(
      ["Stop", "UserPromptSubmit"],
      `if grep -q '"Stop"'; then echo '{"decision":"block","reason":"keep going"}'; else echo '{"decision":"block","reason":"not allowed"}'; fi`,
      { hook: { asyncRewake: false }, options: { allowAsyncWake: false } }
    );
    const to = await start("Stop");
    await from.startTurn();
    await from.call("context", { system: [] });
    await from.call("experimental.idle", {});
    expect(from.fake.synthetic).toEqual([{ sessionID: "ses", text: "keep going" }]);

    // The host processes a move queued ahead of the continuation before the next request.
    const a = { directory: from.directory };
    const b = { directory: to.directory };
    for (const copy of [from, to]) {
      await copy.emit("session.moved", { sessionID: "ses", location: b }, a);
    }
    await to.call("context", { system: [] });
    await to.emit("session.execution.succeeded", { sessionID: "ses" });
    for (const copy of [to, from]) {
      await copy.emit("session.moved", { sessionID: "ses", location: a }, b);
    }
    await expect(from.call("prompt", { prompt: { text: "keep going" } })).rejects.toThrow(
      "not allowed"
    );
  });

  test(
    "a move parks a background Stop result and refuses a late synchronous continuation",
    async () => {
      const { wait, release } = await commandGate();
      const waiting = join(await tempDir("och-wake-"), "waiting");
      const slow = `if grep -q '"UserPromptSubmit"'; then echo '{"decision":"block","reason":"not allowed"}'; elif [ ! -e '${waiting}' ]; then touch '${waiting}'; ${wait}; echo '{"hookSpecificOutput":{"additionalContext":"keep going"}}'; fi`;
      const from = await start(
        ["Stop", "UserPromptSubmit"],
        `grep -q '"Stop"' || exit 0; ${wait}; ${FAIL}`,
        { also: slow }
      );
      const to = await start("Stop");
      await from.startTurn();
      await from.call("context", { system: [] });
      const old = from.call("experimental.idle", {});
      await until(() => existsSync(waiting));
      await from.emit("session.execution.interrupted", { sessionID: "ses" });
      const a = { directory: from.directory };
      const b = { directory: to.directory };
      for (const copy of [from, to]) {
        await copy.emit("session.moved", { sessionID: "ses", location: b }, a);
      }

      await release();
      await old;
      await until(() => from.fake.synthetic.length > 0);
      expect(from.fake.synthetic).toEqual([parked]);
      expect(logged()).toContain(
        "No Stop continuations left for this user turn. Ignoring the Stop hook's continuation to avoid a loop."
      );
      await to.call("context", { system: [] });
      await to.emit("session.execution.succeeded", { sessionID: "ses" });
      for (const copy of [to, from]) {
        await copy.emit("session.moved", { sessionID: "ses", location: a }, b);
      }
      await expect(from.call("prompt", { prompt: { text: "keep going" } })).rejects.toThrow(
        "not allowed"
      );
      await from.turn();
      await until(() => from.fake.synthetic.length > 1);
      expect(from.fake.synthetic).toEqual([parked, woken]);
    },
    MANY_HOOKS
  );

  test.each(["interrupted", "failed"])(
    "a Stop continuation after session.execution.%s does not swallow a matching user prompt",
    async (outcome) => {
      const { fake, call, startTurn, emit } = await start(
        ["Stop", "UserPromptSubmit"],
        `grep -q '"UserPromptSubmit"' && { ${FAIL}; }; exit 0`,
        { also: `if grep -q '"Stop"'; then echo '{"decision":"block","reason":"keep going"}'; fi` }
      );
      await startTurn();
      await call("context", { system: [] });
      await call("experimental.idle", {});
      expect(fake.synthetic.map(({ text }) => text)).toEqual(["keep going"]);
      await emit(`session.execution.${outcome}`, { sessionID: "ses" });
      await call("prompt", { prompt: { text: "keep going" } });
      await until(() => fake.synthetic.length === 2);
      expect(fake.synthetic.at(-1)).toEqual(parked);
    }
  );

  test("a turn that fails before this copy saw the session does not start one", async () => {
    const { fake, emit } = await start("StopFailure", FAIL, { fresh: true });
    await emit("session.execution.failed", { sessionID: "ses", error: { message: "no model" } });
    await until(() => fake.synthetic.length > 0);
    expect(fake.synthetic).toEqual([parked]);
  });

  test(
    "a Stop hook at its limit neither holds back nor is counted with another hook",
    async () => {
      const { runtime, blocks, wakes } = await stopRuntime({
        allowAsyncWake: true,
        maxStopContinuations: 1,
      });
      for (let i = 0; i < 23; i += 1) {
        expect(await blocks(true)).toBe(true);
        runtime.noteActivity("ses");
      }
      expect(runtime.countWake("ses", ["PostToolUse", "Stop"])).toEqual(["PostToolUse", "Stop"]);
      expect(wakes("Stop")).toBe(false);
      expect(runtime.countWake("ses", ["PostToolUse", "Stop"])).toEqual(["PostToolUse"]);
      // That was not the last of the 25 of this turn.
      runtime.noteActivity("ses");
      expect(wakes("Stop")).toBe(true);
      runtime.noteActivity("ses");
      expect(wakes("Stop")).toBe(false);
    },
    MANY_HOOKS
  );

  test("a turn that only another hook could start is no continuation by Stop hooks", async () => {
    const seen = join(await tempDir("och-wake-"), "seen");
    const command = `input=$(cat); case "$input" in *'"stop_hook_active":true'*) touch '${seen}';; esac; ${FAIL}`;
    const { fake, call, tool, startTurn, emit, prompt, turn } = await start(
      ["PostToolUse", "Stop"],
      command,
      {
        options: { maxStopContinuations: 0 },
      }
    );
    await prompt();
    const session = fake.ctx.session as Json;
    const realGet = session.get;
    const lookups: Array<(info: Json) => void> = [];
    session.get = () => new Promise<Json>((resolve) => lookups.push(resolve));
    const idle = call("experimental.idle", {});
    await until(() => lookups.length === 1);
    lookups.shift()?.({});
    await idle;
    await tool();
    // Both hook results reached the queue. Start a turn before either lookup returns.
    await until(() => lookups.length === 2);
    await startTurn();
    for (const resolve of lookups) resolve({});
    await new Promise<void>((resolve) => setImmediate(resolve));
    session.get = realGet;
    await emit("session.execution.succeeded", { sessionID: "ses" });
    await until(() => fake.synthetic.length === 1);
    expect(fake.synthetic).toEqual([{ ...woken, text: block("wake-text\n\nwake-text") }]);
    await turn();
    await until(() => fake.synthetic.length === 2);
    expect(fake.synthetic.at(-1)).toEqual(parked);
    expect(existsSync(seen)).toBe(false);
  });

  test.each(["Stop", "PostToolUse"])(
    "a %s hook in turns with tool calls stops at the limit of the turn",
    async (event) => {
      const { fake, prompt, turn } = await start(event, `sleep 0.1; ${FAIL}`);
      await prompt();
      for (let i = 1; i <= 11; i += 1) {
        await turn({ tools: 1 });
        await until(() => fake.synthetic.length === i);
      }
      expect(fake.synthetic).toEqual([...Array(10).fill(woken), parked]);
      await prompt();
      await turn({ tools: 1 });
      await until(() => fake.synthetic.length === 12);
      expect(fake.synthetic.at(-1)).toEqual(woken);
    },
    MANY_HOOKS
  );

  test("a capped blocking Stop cannot continue with its additional context", async () => {
    const mixed = `echo '{"decision":"block","reason":"retry","hookSpecificOutput":{"hookEventName":"Stop","additionalContext":"check tests"}}'`;
    const { fake, turn } = await start("Stop", mixed, {
      hook: { asyncRewake: false },
      options: { maxStopContinuations: 0 },
    });
    await turn();
    expect(fake.synthetic).toEqual([]);
    expect(logged()).toContain(
      "No consecutive Stop continuations left. Ignoring the Stop hook's continuation to avoid a loop."
    );
  });
});
