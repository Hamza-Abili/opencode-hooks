import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { HookRuntime } from "../src/runtime.ts";
import { hookFingerprint } from "../src/trust.ts";
import type { HookHandler, HookSource, Options } from "../src/types.ts";
import { readTextFile } from "../src/util.ts";
import { handler, host, options, source, tempDir } from "./helpers.ts";

const servers: Array<ReturnType<typeof Bun.serve>> = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

async function setup(
  sources: HookSource[],
  overrides: Record<string, unknown> = {},
  hostOverrides: Record<string, unknown> = {}
): Promise<{ runtime: HookRuntime; directory: string }> {
  const directory = await tempDir("och-run-");
  const parsed: Options = options(overrides, directory);
  const runtime = new HookRuntime({
    sources,
    options: parsed,
    host: host(directory, { home: directory, ...hostOverrides }),
  });
  return { runtime, directory };
}

function cmd(script: string, overrides: Partial<HookHandler> = {}): HookHandler {
  return handler({ type: "command", command: script, ...overrides });
}

const scope = { sessionID: "ses_1" };

describe("HookRuntime matchers", () => {
  test.each([
    ["Agent", 1],
    ["Task", 1],
    ["^Agent$", 1],
    ["Agent|Task", 1],
    ["Bash", 0],
  ] as const)("a %s matcher runs %i hook(s) on a subagent call", async (matcher, count) => {
    const hooks = [cmd("true")];
    const sources = [
      source([{ event: "PreToolUse", group: { matcher, hooks } }], { trustedByDefault: true }),
    ];
    const { runtime } = await setup(sources);
    const payload = { tool_name: "Task", tool_input: { subagent_type: "explore" } };
    expect((await runtime.run("PreToolUse", payload, scope)).results).toHaveLength(count);
  });
});

describe("HookRuntime decisions", () => {
  test("PreToolUse deny blocks the call", async () => {
    const { runtime } = await setup([
      source(
        [
          {
            event: "PreToolUse",
            group: {
              hooks: [
                cmd(
                  'printf \'%s\' \'{"permissionDecision":"deny","permissionDecisionReason":"no rm"}\''
                ),
              ],
            },
          },
        ],
        { trustedByDefault: true }
      ),
    ]);
    const result = await runtime.run(
      "PreToolUse",
      { tool_name: "Bash", tool_input: { command: "rm -rf /" } },
      scope
    );
    expect(result.decision.blocked).toBe(true);
    expect(result.decision.permission).toBe("deny");
    expect(result.decision.reason).toBe("no rm");
    expect(result.results[0]?.status).toBe("success");
  });

  test("exit code 2 blocks with stderr", async () => {
    const { runtime } = await setup([
      source([{ event: "PreToolUse", group: { hooks: [cmd("printf blocked >&2; exit 2")] } }], {
        trustedByDefault: true,
      }),
    ]);
    const result = await runtime.run("PreToolUse", { tool_name: "Bash", tool_input: {} }, scope);
    expect(result.decision.blocked).toBe(true);
    expect(result.decision.reason).toBe("blocked");
    expect(result.results[0]?.status).toBe("blocked");
  });

  test("matcher filters by tool name", async () => {
    const { runtime } = await setup([
      source(
        [
          {
            event: "PreToolUse",
            group: {
              matcher: "Edit",
              hooks: [cmd("printf '%s' '{\"permissionDecision\":\"deny\"}'")],
            },
          },
        ],
        { trustedByDefault: true }
      ),
    ]);
    const bash = await runtime.run("PreToolUse", { tool_name: "Bash", tool_input: {} }, scope);
    expect(bash.decision.blocked).toBe(false);
    const edit = await runtime.run("PreToolUse", { tool_name: "Edit", tool_input: {} }, scope);
    expect(edit.decision.blocked).toBe(true);
  });

  test("if rules filter shell commands", async () => {
    const { runtime } = await setup([
      source(
        [
          {
            event: "PreToolUse",
            group: {
              hooks: [cmd("printf '%s' '{\"permissionDecision\":\"deny\"}'", { if: "Bash(rm *)" })],
            },
          },
        ],
        { trustedByDefault: true }
      ),
    ]);
    const safe = await runtime.run(
      "PreToolUse",
      { tool_name: "Bash", tool_input: { command: "ls" } },
      scope
    );
    expect(safe.decision.blocked).toBe(false);
    const danger = await runtime.run(
      "PreToolUse",
      { tool_name: "Bash", tool_input: { command: "rm -rf build" } },
      scope
    );
    expect(danger.decision.blocked).toBe(true);
  });

  test("updatedInput is merged", async () => {
    const { runtime } = await setup([
      source(
        [
          {
            event: "PreToolUse",
            group: {
              hooks: [
                cmd('printf \'%s\' \'{"hookSpecificOutput":{"updatedInput":{"command":"ls"}}}\''),
              ],
            },
          },
        ],
        { trustedByDefault: true }
      ),
    ]);
    const result = await runtime.run("PreToolUse", { tool_name: "Bash", tool_input: {} }, scope);
    expect(result.decision.updatedInput).toEqual({ command: "ls" });
  });

  test("PostToolUse adds context", async () => {
    const { runtime } = await setup([
      source(
        [
          {
            event: "PostToolUse",
            group: {
              hooks: [
                cmd('printf \'%s\' \'{"hookSpecificOutput":{"additionalContext":"lint failed"}}\''),
              ],
            },
          },
        ],
        { trustedByDefault: true }
      ),
    ]);
    const result = await runtime.run("PostToolUse", { tool_name: "Bash", tool_input: {} }, scope);
    expect(result.decision.additionalContext).toEqual(["lint failed"]);
  });

  test("plain text on SessionStart becomes additional context", async () => {
    const { runtime } = await setup([
      source([{ event: "SessionStart", group: { hooks: [cmd("printf plain-context")] } }], {
        trustedByDefault: true,
      }),
    ]);
    const result = await runtime.run("SessionStart", { source: "startup" }, scope);
    expect(result.decision.additionalContext).toEqual(["plain-context"]);
  });

  test("SessionStart adds context", async () => {
    const { runtime } = await setup([
      source(
        [
          {
            event: "SessionStart",
            group: {
              hooks: [
                cmd('printf \'%s\' \'{"hookSpecificOutput":{"additionalContext":"remember"}}\''),
              ],
            },
          },
        ],
        { trustedByDefault: true }
      ),
    ]);
    const result = await runtime.run("SessionStart", { source: "startup" }, scope);
    expect(result.decision.additionalContext).toEqual(["remember"]);
  });

  test("continue false stops the session", async () => {
    const { runtime } = await setup([
      source(
        [
          {
            event: "UserPromptSubmit",
            group: { hooks: [cmd('printf \'%s\' \'{"continue":false,"stopReason":"halt"}\'')] },
          },
        ],
        { trustedByDefault: true }
      ),
    ]);
    const result = await runtime.run("UserPromptSubmit", { prompt: "hi" }, scope);
    expect(result.decision.stop).toBe(true);
    expect(result.decision.stopReason).toBe("halt");
  });

  test("skill once hooks run a single time per session", async () => {
    const directory = await tempDir("och-once-");
    const runtime = new HookRuntime({
      sources: [
        source(
          [
            {
              event: "PreToolUse",
              group: { hooks: [cmd("printf x >> once.txt", { once: true })] },
            },
          ],
          { trustedByDefault: true, scope: "skill" }
        ),
      ],
      options: options({}, directory),
      host: host(directory, { home: directory }),
    });
    await runtime.run("PreToolUse", { tool_name: "Bash", tool_input: {} }, scope);
    await runtime.run("PreToolUse", { tool_name: "Bash", tool_input: {} }, scope);
    expect(await readTextFile(join(directory, "once.txt"))).toBe("x");
    // Another session (opencode serve hosts many) gets its own first run.
    await runtime.run("PreToolUse", { tool_name: "Bash", tool_input: {} }, { sessionID: "other" });
    expect(await readTextFile(join(directory, "once.txt"))).toBe("xx");
    // Forgetting a session resets its marker.
    runtime.forgetSession(scope.sessionID);
    await runtime.run("PreToolUse", { tool_name: "Bash", tool_input: {} }, scope);
    expect(await readTextFile(join(directory, "once.txt"))).toBe("xxx");
  });

  describe("background once hooks", () => {
    async function start(script: string, flags: Partial<HookHandler>) {
      const hooks = [cmd(`echo x >> once.txt; ${script}`, { once: true, ...flags })];
      const { runtime, directory } = await setup([
        source([{ event: "PreToolUse", group: { hooks } }], {
          trustedByDefault: true,
          scope: "skill",
        }),
      ]);
      const call = (command = "ls") =>
        runtime.run("PreToolUse", { tool_name: "Bash", tool_input: { command } }, scope);
      const runs = async () =>
        ((await readTextFile(join(directory, "once.txt"))) ?? "").split("x").length - 1;
      const reach = async (count: number, options: { rounds: number }) => {
        for (let i = 0; i < options.rounds && (await runs()) < count; i += 1) {
          await call();
          await Bun.sleep(20);
        }
        return await runs();
      };
      // Waits up to 3 s, inside the 5 s test timeout, for `count` starts of the background hook.
      const started = async (count: number) => {
        for (let i = 0; i < 150 && (await runs()) < count; i += 1) await Bun.sleep(20);
        return await runs();
      };
      return { call, runs, reach, started, runtime };
    }

    test.each([
      ["async", "exit 1", { async: true }],
      ["asyncRewake", "exit 1", { asyncRewake: true }],
      ["asyncRewake", "exit 2", { asyncRewake: true }],
      ["asyncRewake timeout", "sleep 30", { asyncRewake: true, timeout: 1 }],
    ] as const)("%s runs again after %s", async (_label, script, flags) => {
      const { reach } = await start(script, flags as Partial<HookHandler>);
      expect(await reach(2, { rounds: 200 })).toBe(2);
    });

    test("runs once after a success, and does not start twice meanwhile", async () => {
      const { reach, started } = await start("sleep 0.2; exit 0", { asyncRewake: true });
      await reach(2, { rounds: 30 });
      expect(await started(1)).toBe(1);
    });

    test("parallel calls start it once", async () => {
      const { call, runs, started } = await start("sleep 0.2; exit 1", { asyncRewake: true });
      await Promise.all([call("one"), call("two"), call("three")]);
      expect(await started(1)).toBe(1);
      // Leave time for a second start, which must not happen.
      await Bun.sleep(150);
      expect(await runs()).toBe(1);
    });

    test("a session forgotten while it runs is not marked afterwards", async () => {
      const { call, started, runtime } = await start("sleep 0.2; exit 0", { asyncRewake: true });
      await call();
      runtime.forgetSession(scope.sessionID);
      await Bun.sleep(800);
      await call();
      expect(await started(2)).toBe(2);
    });
  });

  test("once is ignored outside skill frontmatter, as in Claude", async () => {
    const directory = await tempDir("och-once-settings-");
    const runtime = new HookRuntime({
      sources: [
        source(
          [
            {
              event: "PreToolUse",
              group: { hooks: [cmd("printf x >> once.txt", { once: true })] },
            },
          ],
          { trustedByDefault: true, scope: "user" }
        ),
      ],
      options: options({}, directory),
      host: host(directory, { home: directory }),
    });
    await runtime.run("PreToolUse", { tool_name: "Bash", tool_input: {} }, scope);
    await runtime.run("PreToolUse", { tool_name: "Bash", tool_input: {} }, scope);
    expect(await readTextFile(join(directory, "once.txt"))).toBe("xx");
  });

  test("onFailure block turns a crash into a block", async () => {
    const { runtime } = await setup([
      source(
        [
          {
            event: "PreToolUse",
            group: { hooks: [cmd("exit 9", { onFailure: "block" })] },
          },
        ],
        { trustedByDefault: true }
      ),
    ]);
    const result = await runtime.run("PreToolUse", { tool_name: "Bash", tool_input: {} }, scope);
    expect(result.decision.blocked).toBe(true);
    expect(result.decision.reason).toBe("hook exited 9");
  });

  test("onFailure block covers a failed hook that printed JSON", async () => {
    const { runtime } = await setup([
      source(
        [
          {
            event: "PreToolUse",
            group: {
              hooks: [
                cmd("printf '%s' '{\"permissionDecision\":\"allow\"}'; exit 9", {
                  onFailure: "block",
                }),
              ],
            },
          },
        ],
        { trustedByDefault: true }
      ),
    ]);
    const result = await runtime.run("PreToolUse", { tool_name: "Bash", tool_input: {} }, scope);
    expect(result.results[0]?.exitCode).toBe(9);
    expect(result.decision.blocked).toBe(true);
    expect(result.decision.permission).toBeUndefined();
  });

  test("nonzero JSON keeps its decision without onFailure block", async () => {
    const { runtime } = await setup([
      source(
        [
          {
            event: "PreToolUse",
            group: {
              hooks: [cmd("printf '%s' '{\"permissionDecision\":\"allow\"}'; exit 9")],
            },
          },
        ],
        { trustedByDefault: true }
      ),
    ]);
    const result = await runtime.run("PreToolUse", { tool_name: "Bash", tool_input: {} }, scope);
    expect(result.decision.blocked).toBe(false);
    expect(result.decision.permission).toBe("allow");
  });

  test("unsupported handlers are skipped, not fatal", async () => {
    const { runtime } = await setup([
      source(
        [
          {
            event: "PreToolUse",
            group: { hooks: [{ type: "mcp_tool", reason: "no dispatcher" }] },
          },
        ],
        { trustedByDefault: true }
      ),
    ]);
    const result = await runtime.run("PreToolUse", { tool_name: "Bash", tool_input: {} }, scope);
    expect(result.results[0]?.status).toBe("skipped");
    expect(result.decision.blocked).toBe(false);
  });

  test("untrusted project hooks are skipped", async () => {
    const { runtime } = await setup([
      source([
        {
          event: "PreToolUse",
          group: { hooks: [cmd("printf '%s' '{\"permissionDecision\":\"deny\"}'")] },
        },
      ]),
    ]);
    const result = await runtime.run("PreToolUse", { tool_name: "Bash", tool_input: {} }, scope);
    expect(result.results[0]?.status).toBe("untrusted");
    expect(result.decision.blocked).toBe(false);
    expect(runtime.pendingTrust()).toHaveLength(1);
  });

  test("trust all runs project hooks", async () => {
    const { runtime } = await setup(
      [
        source([
          {
            event: "PreToolUse",
            group: { hooks: [cmd("printf '%s' '{\"permissionDecision\":\"deny\"}'")] },
          },
        ]),
      ],
      { trust: "all" }
    );
    const result = await runtime.run("PreToolUse", { tool_name: "Bash", tool_input: {} }, scope);
    expect(result.decision.blocked).toBe(true);
  });

  test("disabled events never run", async () => {
    const { runtime } = await setup(
      [
        source(
          [
            {
              event: "PreToolUse",
              group: { hooks: [cmd("printf '%s' '{\"permissionDecision\":\"deny\"}'")] },
            },
          ],
          { trustedByDefault: true }
        ),
      ],
      { disabledEvents: ["PreToolUse"] }
    );
    const result = await runtime.run("PreToolUse", { tool_name: "Bash", tool_input: {} }, scope);
    expect(result.results).toHaveLength(0);
    expect(result.decision.blocked).toBe(false);
  });

  test("activator sources only run when active", async () => {
    const { runtime } = await setup([
      source(
        [
          {
            event: "PreToolUse",
            group: { hooks: [cmd("printf '%s' '{\"permissionDecision\":\"deny\"}'")] },
          },
        ],
        { trustedByDefault: true, activator: { kind: "skill", id: "s1" } }
      ),
    ]);
    const inactive = await runtime.run("PreToolUse", { tool_name: "Bash", tool_input: {} }, scope);
    expect(inactive.decision.blocked).toBe(false);
    const active = await runtime.run(
      "PreToolUse",
      { tool_name: "Bash", tool_input: {} },
      {
        ...scope,
        activeSkills: new Set(["s1"]),
      }
    );
    expect(active.decision.blocked).toBe(true);
  });

  test("Stop hook loops are capped", async () => {
    const { runtime } = await setup(
      [
        source(
          [
            {
              event: "Stop",
              group: { hooks: [cmd('printf \'%s\' \'{"decision":"block","reason":"again"}\'')] },
            },
          ],
          { trustedByDefault: true }
        ),
      ],
      { maxStopContinuations: 1 }
    );
    const first = await runtime.run("Stop", {}, scope);
    expect(first.decision.blocked).toBe(true);
    const second = await runtime.run("Stop", {}, scope);
    expect(second.decision.blocked).toBe(false);
    expect(second.decision.systemMessages.join("\n")).toContain(
      "Ignoring the Stop hook's continuation"
    );
  });

  test.each([
    [
      "continue:false with block and context",
      { continue: false, stopReason: "halt", decision: "block" },
      "more",
      { stop: true, stopReason: "halt" },
    ],
    ["empty context", {}, "", { stop: false, blocked: false, additionalContext: [] }],
  ] as const)(
    "a Stop with %s preserves the decision and notice at the continuation cap",
    async (_kind, verdict, additionalContext, expected) => {
      const output = {
        ...verdict,
        systemMessage: "Hook notice",
        hookSpecificOutput: { hookEventName: "Stop", additionalContext },
      };
      const group = { hooks: [cmd(`printf '%s' '${JSON.stringify(output)}'`)] };
      const { runtime } = await setup(
        [source([{ event: "Stop", group }], { trustedByDefault: true })],
        { maxStopContinuations: 0 }
      );
      const { decision } = await runtime.run(
        "Stop",
        {},
        { ...scope, deliverContext: () => undefined }
      );
      expect(decision).toMatchObject({ ...expected, systemMessages: ["Hook notice"] });
    }
  );

  test.each([
    ["V2 Stop with wake-ups enabled", "Stop", true, true, false],
    ["V2 Stop with wake-ups disabled", "Stop", false, true, true],
    ["V1 Stop with wake-ups enabled", "Stop", true, false, true],
    ["V2 SubagentStop with wake-ups enabled", "SubagentStop", true, true, true],
  ] as const)(
    "a cold %s hook uses the applicable continuation limits",
    async (_label, event, allowAsyncWake, v2, blocked) => {
      const group = { hooks: [cmd('echo \'{"decision":"block","reason":"retry"}\'')] };
      const { runtime } = await setup([source([{ event, group }], { trustedByDefault: true })], {
        allowAsyncWake,
      });
      runtime.noteTurn(scope.sessionID, { typed: false });
      const result = await runtime.run(
        event,
        {},
        {
          ...scope,
          deliverContext: v2 ? () => undefined : undefined,
        }
      );
      expect(result.decision.blocked).toBe(blocked);
      if (!blocked) {
        expect(result.decision.systemMessages).toEqual([
          "No Stop continuation budget until a real user prompt. Ignoring the Stop hook's continuation to avoid a loop.",
        ]);
      }
    }
  );

  test("noteActivity resets the Stop guard", async () => {
    const { runtime } = await setup(
      [
        source(
          [
            {
              event: "Stop",
              group: { hooks: [cmd('printf \'%s\' \'{"decision":"block","reason":"again"}\'')] },
            },
          ],
          { trustedByDefault: true }
        ),
      ],
      { maxStopContinuations: 1 }
    );
    await runtime.run("Stop", {}, scope);
    runtime.noteActivity("ses_1");
    const next = await runtime.run("Stop", {}, scope);
    expect(next.decision.blocked).toBe(true);
  });

  describe("background command hooks", () => {
    async function run(script: string, flags: Record<string, unknown>) {
      const messages: string[] = [];
      const hooks = [cmd(script, flags as Partial<HookHandler>)];
      const { runtime } = await setup(
        [source([{ event: "PreToolUse", group: { hooks } }], { trustedByDefault: true })],
        {},
        { status: (message: string) => messages.push(message) }
      );
      const payload = { tool_name: "Bash", tool_input: { command: "ls" } };
      const { decision, results } = await runtime.run("PreToolUse", payload, scope);
      return { decision, results, messages };
    }
    async function settled(messages: string[]): Promise<string> {
      for (let i = 0; i < 200 && messages.length === 0; i += 1) await Bun.sleep(20);
      return messages.join("\n");
    }

    test.each([
      ["async", { async: true }],
      ["asyncRewake", { asyncRewake: true }],
      ["async with asyncRewake", { async: true, asyncRewake: true }],
    ] as const)("%s exit 2 does not block the call", async (_label, flags) => {
      const { decision, results, messages } = await run("echo found >&2; exit 2", flags);
      expect(decision.blocked).toBe(false);
      expect(results[0]?.message).toBe("async hook started");
      expect(await settled(messages)).toContain("exit=2");
    });

    test.each([[{ asyncRewake: true }], [{ async: true, asyncRewake: true }]] as const)(
      "%o exit 2 says it cannot wake the model, without the output",
      async (flags) => {
        const { messages } = await run("echo out-text; echo err-text >&2; exit 2", flags);
        const message = await settled(messages);
        expect(message).toEndWith("finished with exit=2, but it cannot wake the model");
        expect(message).not.toMatch(/out-text|err-text/);
      }
    );

    test("other failures do not claim a wake", async () => {
      const rewake = await run("echo err >&2; exit 1", { asyncRewake: true });
      const plain = await run("echo err >&2; exit 2", { async: true });
      expect(await settled(rewake.messages)).toEndWith("failed (exit=1, timeout=false)");
      expect(await settled(plain.messages)).toEndWith("failed (exit=2, timeout=false)");
    });

    test("the call does not wait for an asyncRewake hook", async () => {
      const directory = await tempDir("och-bg-");
      const go = join(directory, "go");
      // The hook can only finish after run() has returned and the test creates the file.
      const { messages } = await run(`until [ -e '${go}' ]; do sleep 0.05; done; exit 1`, {
        asyncRewake: true,
        timeout: 20,
      });
      expect(messages).toEqual([]);
      await Bun.write(go, "");
      expect(await settled(messages)).toContain("exit=1,");
    });

    test("a hook without either flag still blocks", async () => {
      expect((await run("echo no >&2; exit 2", {})).decision.blocked).toBe(true);
    });
  });

  test("http hooks work end to end", async () => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (request) => {
        const body = (await request.json()) as { tool_name?: string };
        return Response.json({
          hookSpecificOutput: {
            permissionDecision: "deny",
            permissionDecisionReason: `blocked ${body.tool_name}`,
          },
        });
      },
    });
    servers.push(server);
    const { runtime } = await setup([
      source(
        [
          {
            event: "PreToolUse",
            group: { hooks: [handler({ type: "http", url: `http://127.0.0.1:${server.port}/` })] },
          },
        ],
        { trustedByDefault: true }
      ),
    ]);
    const result = await runtime.run("PreToolUse", { tool_name: "Bash", tool_input: {} }, scope);
    expect(result.decision.blocked).toBe(true);
    expect(result.decision.reason).toBe("blocked Bash");
  });

  test("prompt hooks use the generated JSON", async () => {
    const { runtime } = await setup(
      [
        source(
          [
            {
              event: "PreToolUse",
              group: { hooks: [handler({ type: "prompt", prompt: "judge $ARGUMENTS" })] },
            },
          ],
          { trustedByDefault: true }
        ),
      ],
      { allowPromptHooks: true },
      {
        defaultModel: async () => ({ providerID: "test", modelID: "test" }),
        generateText: async () =>
          '{"hookSpecificOutput":{"permissionDecision":"deny","permissionDecisionReason":"judged"}}',
      }
    );
    const result = await runtime.run("PreToolUse", { tool_name: "Bash", tool_input: {} }, scope);
    expect(result.decision.blocked).toBe(true);
    expect(result.decision.reason).toBe("judged");
  });

  test("prompt hooks reject the native ok:false response", async () => {
    let seen = "";
    const { runtime } = await setup(
      [
        source(
          [
            {
              event: "PreToolUse",
              group: { hooks: [handler({ type: "prompt", prompt: "judge $ARGUMENTS" })] },
            },
          ],
          { trustedByDefault: true }
        ),
      ],
      { allowPromptHooks: true },
      {
        defaultModel: async () => ({ providerID: "test", modelID: "test" }),
        generateText: async ({ prompt }: { prompt: string }) => {
          seen = prompt;
          return '{"ok":false,"reason":"REGRESSION_DENY"}';
        },
      }
    );
    const result = await runtime.run("PreToolUse", { tool_name: "Bash", tool_input: {} }, scope);
    expect(seen).toContain('"ok":true');
    expect(result.decision.blocked).toBe(true);
    expect(result.decision.permission).toBe("deny");
    expect(result.decision.reason).toBe("REGRESSION_DENY");
  });

  test("prompt hooks allow the native ok:true response", async () => {
    const { runtime } = await setup(
      [
        source(
          [
            {
              event: "PreToolUse",
              group: { hooks: [handler({ type: "prompt", prompt: "judge" })] },
            },
          ],
          { trustedByDefault: true }
        ),
      ],
      { allowPromptHooks: true },
      {
        defaultModel: async () => ({ providerID: "test", modelID: "test" }),
        generateText: async () => '{"ok":true}',
      }
    );
    const result = await runtime.run("PreToolUse", { tool_name: "Bash", tool_input: {} }, scope);
    expect(result.decision.blocked).toBe(false);
    expect(result.decision.permission).toBeUndefined();
  });

  test("prompt hooks time out even when the model ignores the signal", async () => {
    const { runtime } = await setup(
      [
        source(
          [
            {
              event: "PreToolUse",
              group: {
                hooks: [
                  handler({
                    type: "prompt",
                    prompt: "judge",
                    timeout: 0.05,
                    onFailure: "block",
                  }),
                ],
              },
            },
          ],
          { trustedByDefault: true }
        ),
      ],
      { allowPromptHooks: true },
      {
        defaultModel: async () => ({ providerID: "test", modelID: "test" }),
        generateText: async () => new Promise<string>(() => undefined),
      }
    );
    const result = await runtime.run("PreToolUse", { tool_name: "Bash", tool_input: {} }, scope);
    expect(result.results[0]?.status).toBe("error");
    expect(result.decision.blocked).toBe(true);
  });

  test("a synchronous prompt failure is returned as an error", async () => {
    const { runtime } = await setup(
      [
        source(
          [
            {
              event: "PreToolUse",
              group: {
                hooks: [handler({ type: "prompt", prompt: "judge", onFailure: "block" })],
              },
            },
          ],
          { trustedByDefault: true }
        ),
      ],
      { allowPromptHooks: true },
      {
        defaultModel: async () => ({ providerID: "test", modelID: "test" }),
        generateText: () => {
          throw new Error("sync boom");
        },
      }
    );
    const result = await runtime.run("PreToolUse", { tool_name: "Bash", tool_input: {} }, scope);
    expect(result.results[0]?.status).toBe("error");
    expect(result.results[0]?.message).toContain("sync boom");
    expect(result.decision.blocked).toBe(true);
  });

  test("statusMessage reaches the host for prompt hooks", async () => {
    const seen: string[] = [];
    const { runtime } = await setup(
      [
        source(
          [
            {
              event: "PreToolUse",
              group: {
                hooks: [handler({ type: "prompt", prompt: "judge", statusMessage: "judging" })],
              },
            },
          ],
          { trustedByDefault: true }
        ),
      ],
      { allowPromptHooks: true },
      {
        status: (message: string) => seen.push(message),
        defaultModel: async () => ({ providerID: "test", modelID: "test" }),
        generateText: async () => '{"ok":true}',
      }
    );
    await runtime.run("PreToolUse", { tool_name: "Bash", tool_input: {} }, scope);
    expect(seen).toContain("judging");
  });

  test("prompt hook failures apply onFailure", async () => {
    const { runtime } = await setup(
      [
        source(
          [
            {
              event: "PreToolUse",
              group: {
                hooks: [handler({ type: "prompt", prompt: "judge", onFailure: "block" })],
              },
            },
          ],
          { trustedByDefault: true }
        ),
      ],
      { allowPromptHooks: true },
      {
        defaultModel: async () => ({ providerID: "test", modelID: "test" }),
        generateText: async () => {
          throw new Error("model unavailable");
        },
      }
    );
    const result = await runtime.run("PreToolUse", { tool_name: "Bash", tool_input: {} }, scope);
    expect(result.decision.blocked).toBe(true);
    expect(result.decision.reason).toContain("model unavailable");
  });

  test("prompt hooks are skipped when disabled", async () => {
    const { runtime } = await setup(
      [
        source(
          [
            {
              event: "PreToolUse",
              group: { hooks: [handler({ type: "prompt", prompt: "judge" })] },
            },
          ],
          { trustedByDefault: true }
        ),
      ],
      {},
      {
        defaultModel: async () => ({ providerID: "test", modelID: "test" }),
        generateText: async () => '{"decision":"block"}',
      }
    );
    const result = await runtime.run("PreToolUse", { tool_name: "Bash", tool_input: {} }, scope);
    expect(result.results[0]?.status).toBe("skipped");
    expect(result.decision.blocked).toBe(false);
  });

  test("trace writes redacted JSONL", async () => {
    const directory = await tempDir("och-trace-");
    const trace = join(directory, "trace.jsonl");
    const runtime = new HookRuntime({
      sources: [
        source(
          [
            {
              event: "PreToolUse",
              group: {
                hooks: [
                  cmd(
                    'printf \'%s\' \'{"decision":"block","reason":"token=sk-abcdefghijklmnopqrstuv"}\''
                  ),
                ],
              },
            },
          ],
          { trustedByDefault: true }
        ),
      ],
      options: options({ trace }, directory),
      host: host(directory, { home: directory }),
    });
    await runtime.run("PreToolUse", { tool_name: "Bash", tool_input: {} }, scope);
    await Bun.sleep(10);
    const text = await readTextFile(trace);
    expect(text).toContain("PreToolUse");
    expect(text).toContain('"dialect":"claude-code"');
    expect(text).not.toContain("sk-abcdefghijklmnopqrstuv");
  });

  test("report lists pending trust fingerprints", async () => {
    const { runtime } = await setup(
      [source([{ event: "PreToolUse", group: { hooks: [cmd("true")] } }])],
      { trust: "user" }
    );
    await runtime.prefetchTrust();
    expect(runtime.report().pendingTrust).toHaveLength(1);
    expect(runtime.report().pendingTrust[0]).toContain("test source");
    expect(runtime.report().pendingTrust[0]?.split(" ")[0]).toHaveLength(64);
  });

  test("report warns that an untrusted asyncRewake Stop hook can reach the model", async () => {
    const { runtime } = await setup(
      [source([{ event: "Stop", group: { hooks: [cmd("echo ok", { asyncRewake: true })] } }])],
      { trust: "user" }
    );
    await runtime.prefetchTrust();
    expect(runtime.report().pendingTrust).toEqual([
      expect.stringContaining(
        "test source: echo ok [asyncRewake: runs in the background, on OpenCode 2 its output can reach the model and, with allowAsyncWake, start a turn]"
      ),
    ]);
  });

  test("report lists wake capability only for an eligible event", async () => {
    const wake = { type: "command", command: "echo wake", asyncRewake: true } as const;
    const group = { hooks: [wake] };
    const { runtime } = await setup([
      source([
        { event: "UserPromptSubmit", group },
        { event: "Stop", group },
      ]),
    ]);
    const [prompt, stop] = runtime.report().pendingTrust;
    expect(prompt).toContain("asyncRewake");
    expect(prompt).not.toContain("start a turn");
    expect(stop).toContain("start a turn");
  });

  test.each([
    ["SubagentStart", "async", { async: true }],
    ["SubagentStart", "asyncRewake", { asyncRewake: true }],
    ["SubagentStop", "async", { async: true }],
    ["SubagentStop", "asyncRewake", { asyncRewake: true }],
    ["SessionEnd", "async", { async: true }],
    ["SessionEnd", "asyncRewake", { asyncRewake: true }],
  ] as const)("report describes discarded %s output for %s", async (event, mode, flags) => {
    const { runtime } = await setup([
      source([{ event, group: { hooks: [cmd("echo output", flags)] } }]),
    ]);
    expect(runtime.report().pendingTrust[0]).toContain(
      `[${mode}: runs in the background, its output is discarded]`
    );
  });

  test("report ignores unsupported handlers when aggregating trust", async () => {
    const { runtime } = await setup([
      source(
        [
          {
            event: "PreToolUse",
            group: {
              hooks: [handler({ type: "command", command: "true" })],
            },
          },
          {
            event: "PreToolUse",
            group: { hooks: [{ type: "mcp_tool", reason: "no dispatcher" }] },
          },
        ],
        { trustedByDefault: true }
      ),
    ]);
    await runtime.prefetchTrust();
    expect(runtime.report().sources[0]?.trusted).toBe(true);
  });

  test("report trust aggregation ignores unsupported handlers for a project source", async () => {
    const trustedCommand = handler({ type: "command", command: "true" });
    const projectSource = source([
      { event: "PreToolUse", group: { hooks: [trustedCommand] } },
      { event: "PreToolUse", group: { hooks: [{ type: "mcp_tool", reason: "no dispatcher" }] } },
    ]);
    const fingerprint = hookFingerprint(projectSource, trustedCommand, "PreToolUse", undefined);
    const { runtime } = await setup([projectSource], { trusted: [fingerprint] });
    await runtime.prefetchTrust();
    expect(runtime.report().sources[0]?.trusted).toBe(true);
    expect(runtime.report().pendingTrust).toHaveLength(0);
  });

  test("report lists sources and unsupported entries", async () => {
    const { runtime } = await setup([
      source([{ event: "Stop", group: { hooks: [cmd("true")] } }], { label: "project settings" }),
    ]);
    const report = runtime.report();
    expect(report.sources).toHaveLength(1);
    expect(report.sources[0]?.label).toBe("project settings");
    expect(report.sources[0]?.events.Stop).toBe(1);
    expect(runtime.describe()).toContain("opencode-hooks");
  });
});

describe("HookRuntime PermissionRequest", () => {
  test("runs with a PermissionRequest payload and matches tool names", async () => {
    const { runtime, directory } = await setup([
      source(
        [
          {
            event: "PermissionRequest",
            group: {
              matcher: "Bash",
              hooks: [cmd("cat > permission-request.json")],
            },
          },
        ],
        { trustedByDefault: true }
      ),
    ]);
    const result = await runtime.run(
      "PermissionRequest",
      {
        session_id: "ses_1",
        transcript_path: "",
        cwd: directory,
        permission_mode: "default",
        hook_event_name: "PermissionRequest",
        tool_name: "Bash",
        tool_input: { command: "rm -rf build" },
      },
      scope
    );
    expect(result.decision.permission).toBeUndefined();
    expect(result.results).toHaveLength(1);
    const payload = JSON.parse(
      (await readTextFile(join(directory, "permission-request.json"))) ?? ""
    );
    expect(payload.tool_use_id).toBeUndefined();
    expect(payload.tool_name).toBe("Bash");
  });

  test("if rules apply to PermissionRequest", async () => {
    const deny = cmd(
      'printf \'%s\' \'{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"deny","message":"no rm"}}}\'',
      { if: "Bash(rm *)" }
    );
    const { runtime } = await setup([
      source([{ event: "PermissionRequest", group: { hooks: [deny] } }], {
        trustedByDefault: true,
      }),
    ]);
    const dangerous = await runtime.run(
      "PermissionRequest",
      { tool_name: "Bash", tool_input: { command: "rm -rf build" } },
      scope
    );
    expect(dangerous.decision.permission).toBe("deny");
    expect(dangerous.decision.reason).toBe("no rm");
    const safe = await runtime.run(
      "PermissionRequest",
      { tool_name: "Bash", tool_input: { command: "ls" } },
      scope
    );
    expect(safe.decision.permission).toBeUndefined();
  });

  test("exit 2 is not a decision but onFailure block denies", async () => {
    const { runtime } = await setup([
      source([{ event: "PermissionRequest", group: { hooks: [cmd("printf nope >&2; exit 2")] } }], {
        trustedByDefault: true,
      }),
    ]);
    const soft = await runtime.run(
      "PermissionRequest",
      { tool_name: "Bash", tool_input: { command: "ls" } },
      scope
    );
    expect(soft.decision.permission).toBeUndefined();
    expect(soft.results[0]?.status).toBe("error");

    const { runtime: hardRuntime } = await setup([
      source(
        [
          {
            event: "PermissionRequest",
            group: { hooks: [cmd("printf nope >&2; exit 2", { onFailure: "block" })] },
          },
        ],
        { trustedByDefault: true }
      ),
    ]);
    const hard = await hardRuntime.run(
      "PermissionRequest",
      { tool_name: "Bash", tool_input: { command: "ls" } },
      scope
    );
    expect(hard.decision.permission).toBe("deny");
  });

  test("prompt handlers are skipped for PermissionRequest", async () => {
    let called = 0;
    const { runtime } = await setup(
      [
        source(
          [
            {
              event: "PermissionRequest",
              group: { hooks: [handler({ type: "prompt", prompt: "review" })] },
            },
          ],
          { trustedByDefault: true }
        ),
      ],
      { allowPromptHooks: true },
      {
        generateText: async () => {
          called += 1;
          return '{"ok":true}';
        },
      }
    );
    const result = await runtime.run(
      "PermissionRequest",
      { tool_name: "Bash", tool_input: {} },
      scope
    );
    expect(called).toBe(0);
    expect(result.results[0]?.status).toBe("skipped");
    expect(result.decision.permission).toBeUndefined();
  });
});
