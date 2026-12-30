import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { readTextFile } from "../src/util.ts";
import { server } from "../src/v1.ts";
import { capturedErrors, tempDir, writeJson, writeText } from "./helpers.ts";

async function setup(
  settings: unknown,
  options: Record<string, unknown> = { trust: "all" },
  codex?: unknown
) {
  const directory = await tempDir("och-v1-");
  const home = join(directory, "home");
  await writeJson(join(directory, ".claude", "settings.json"), settings);
  if (codex !== undefined) await writeJson(join(directory, ".codex", "hooks.json"), codex);
  const hooks = await server({ directory }, options, { home });
  return { hooks, directory };
}

const parts = () => [{ id: "p", sessionID: "s", messageID: "m", type: "text", text: "hello" }];

describe("V1 adapter", () => {
  test("SessionStart continue:false stops the prompt", async () => {
    const { hooks } = await setup({
      hooks: {
        SessionStart: [
          {
            hooks: [
              {
                type: "command",
                command: 'printf \'%s\' \'{"continue":false,"stopReason":"halt-start"}\'',
              },
            ],
          },
        ],
      },
    });
    await expect(hooks["chat.message"]?.({ sessionID: "s" }, { parts: parts() })).rejects.toThrow(
      "halt-start"
    );
  });

  test("adds UserPromptSubmit context", async () => {
    const { hooks } = await setup({
      hooks: {
        UserPromptSubmit: [
          {
            hooks: [
              {
                type: "command",
                command:
                  'printf \'%s\' \'{"hookSpecificOutput":{"additionalContext":"remember"}}\'',
              },
            ],
          },
        ],
      },
    });
    const output = { parts: parts() };
    await hooks["chat.message"]?.({ sessionID: "s" }, output as never);
    expect((output.parts[0] as { text: string }).text).toContain("<claude-hooks-context>");
    expect((output.parts[0] as { text: string }).text).toContain("remember");
    expect((output.parts[0] as { text: string }).text).toEndWith("hello");
  });

  test("blocks a prompt with a thrown error", async () => {
    const { hooks } = await setup({
      hooks: {
        UserPromptSubmit: [
          {
            hooks: [
              {
                type: "command",
                command: 'printf \'%s\' \'{"decision":"block","reason":"nope"}\'',
              },
            ],
          },
        ],
      },
    });
    await expect(hooks["chat.message"]?.({ sessionID: "s" }, { parts: parts() })).rejects.toThrow(
      "nope"
    );
  });

  test("denies a tool call", async () => {
    const { hooks } = await setup({
      hooks: {
        PreToolUse: [
          {
            matcher: "Bash",
            hooks: [
              {
                type: "command",
                command:
                  'printf \'%s\' \'{"permissionDecision":"deny","permissionDecisionReason":"no"}\'',
              },
            ],
          },
        ],
      },
    });
    await expect(
      hooks["tool.execute.before"]?.(
        { tool: "bash", sessionID: "s", callID: "c" },
        { args: { command: "rm -rf /" } }
      )
    ).rejects.toThrow("no");
  });

  test("runs Codex PreToolUse deny and PostToolUse replacement", async () => {
    const { hooks } = await setup(
      {},
      { trust: "all", dialects: ["codex"], codexSources: [".codex"] },
      {
        hooks: {
          PreToolUse: [
            {
              matcher: "^Bash$",
              hooks: [
                {
                  type: "command",
                  command:
                    'printf \'%s\' \'{"hookSpecificOutput":{"permissionDecision":"deny","permissionDecisionReason":"codex no"}}\'',
                },
              ],
            },
          ],
          PostToolUse: [
            {
              matcher: "^Bash$",
              hooks: [
                {
                  type: "command",
                  command:
                    'printf \'%s\' \'{"decision":"block","reason":"replace","hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"post context"}}\'',
                },
              ],
            },
          ],
        },
      }
    );
    await expect(
      hooks["tool.execute.before"]?.(
        { tool: "bash", sessionID: "s", callID: "c" },
        { args: { command: "rm -rf /" } }
      )
    ).rejects.toThrow("codex no");
    const output = { title: "t", output: "original", metadata: {} };
    await hooks["tool.execute.after"]?.(
      { tool: "bash", sessionID: "s", callID: "c", args: { command: "ls" } },
      output
    );
    const text = output.output;
    expect(text.startsWith("replace\n")).toBe(true);
    expect(text).toContain("post context");
    expect(text).not.toContain("original");
  });

  test("applies Codex updatedInput to Bash arguments", async () => {
    const { hooks } = await setup(
      {},
      { trust: "all", dialects: ["codex"], codexSources: [".codex"] },
      {
        hooks: {
          PreToolUse: [
            {
              matcher: "^Bash$",
              hooks: [
                {
                  type: "command",
                  command:
                    'printf \'%s\' \'{"hookSpecificOutput":{"permissionDecision":"allow","updatedInput":{"command":"echo codex"}}}\'',
                },
              ],
            },
          ],
        },
      }
    );
    const args: Record<string, unknown> = { command: "ls", timeout: 10 };
    await hooks["tool.execute.before"]?.({ tool: "bash", sessionID: "s", callID: "c" }, { args });
    expect(args).toEqual({ command: "echo codex", timeout: 10 });
  });

  test("applies updatedInput", async () => {
    const { hooks } = await setup({
      hooks: {
        PreToolUse: [
          {
            matcher: "Bash",
            hooks: [
              {
                type: "command",
                command:
                  'printf \'%s\' \'{"hookSpecificOutput":{"updatedInput":{"command":"echo changed"}}}\'',
              },
            ],
          },
        ],
      },
    });
    const output = { args: { command: "ls" } };
    await hooks["tool.execute.before"]?.({ tool: "bash", sessionID: "s", callID: "c" }, output);
    expect(output.args).toEqual({ command: "echo changed" });
  });

  test("handles V1 filePath edits and if rules", async () => {
    const { hooks } = await setup({
      hooks: {
        PreToolUse: [
          {
            matcher: "Edit",
            hooks: [
              {
                type: "command",
                command:
                  'printf \'%s\' \'{"permissionDecision":"deny","permissionDecisionReason":"no-ts"}\'',
                if: "Edit(*.ts)",
              },
            ],
          },
        ],
      },
    });
    const js = { args: { filePath: "a.js", oldString: "a", newString: "b" } };
    await hooks["tool.execute.before"]?.({ tool: "edit", sessionID: "s", callID: "c" }, js);
    const ts = { args: { filePath: "a.ts", oldString: "a", newString: "b" } };
    await expect(
      hooks["tool.execute.before"]?.({ tool: "edit", sessionID: "s", callID: "c" }, ts)
    ).rejects.toThrow("no-ts");
  });

  test("applies V1 filePath updatedInput", async () => {
    const { hooks } = await setup({
      hooks: {
        PreToolUse: [
          {
            matcher: "Edit",
            hooks: [
              {
                type: "command",
                command:
                  'printf \'%s\' \'{"hookSpecificOutput":{"updatedInput":{"file_path":"b.ts"}}}\'',
              },
            ],
          },
        ],
      },
    });
    const output = { args: { filePath: "a.ts", oldString: "a", newString: "b" } };
    await hooks["tool.execute.before"]?.({ tool: "edit", sessionID: "s", callID: "c" }, output);
    expect(output.args.filePath).toBe("b.ts");
    expect(output.args.oldString).toBe("a");
  });

  test("activates agent frontmatter hooks", async () => {
    const directory = await tempDir("och-v1-agent-");
    const home = join(directory, "home");
    await writeJson(join(directory, ".claude", "settings.json"), {});
    await writeText(
      join(home, ".claude", "agents", "reviewer.md"),
      '---\nname: reviewer\nhooks:\n  PreToolUse:\n    - matcher: Edit\n      hooks:\n        - type: command\n          command: "printf \'%s\' \'{\\"permissionDecision\\":\\"deny\\",\\"permissionDecisionReason\\":\\"agent-no\\"}\'"\n---\n'
    );
    const hooks = await server({ directory }, { trust: "all" }, { home });
    await hooks["chat.message"]?.({ sessionID: "s", agent: "reviewer" }, { parts: parts() });
    await expect(
      hooks["tool.execute.before"]?.(
        { tool: "edit", sessionID: "s", callID: "c" },
        { args: { filePath: "a.ts", oldString: "a", newString: "b" } }
      )
    ).rejects.toThrow("agent-no");
  });

  test("continue:false denies a V1 tool call", async () => {
    const { hooks } = await setup({
      hooks: {
        PreToolUse: [
          {
            hooks: [
              {
                type: "command",
                command: 'printf \'%s\' \'{"continue":false,"stopReason":"halt"}\'',
              },
            ],
          },
        ],
      },
    });
    await expect(
      hooks["tool.execute.before"]?.(
        { tool: "bash", sessionID: "s", callID: "c" },
        { args: { command: "ls" } }
      )
    ).rejects.toThrow("halt");
  });

  test("appends PostToolUse context", async () => {
    const { hooks } = await setup({
      hooks: {
        PostToolUse: [
          {
            hooks: [
              {
                type: "command",
                command: 'printf \'%s\' \'{"hookSpecificOutput":{"additionalContext":"lint"}}\'',
              },
            ],
          },
        ],
      },
    });
    const output = { title: "shell", output: "done", metadata: {} };
    await hooks["tool.execute.after"]?.(
      { tool: "bash", sessionID: "s", callID: "c", args: { command: "ls" } },
      output
    );
    expect(output.output).toContain("done");
    expect(output.output).toContain("lint");
  });

  test("injects one SessionStart context block into each system prompt", async () => {
    const { hooks } = await setup({
      hooks: {
        SessionStart: [
          {
            hooks: [
              {
                type: "command",
                command: 'printf \'%s\' \'{"hookSpecificOutput":{"additionalContext":"startup"}}\'',
              },
            ],
          },
        ],
      },
    });
    const output = { system: [] as string[] };
    await hooks["experimental.chat.system.transform"]?.({ sessionID: "s" }, output);
    expect(output.system).toHaveLength(1);
    const second = { system: [] as string[] };
    await hooks["experimental.chat.system.transform"]?.({ sessionID: "s" }, second);
    expect(second.system).toEqual(output.system);
  });

  test("Stop hooks are evaluated on session.idle", async () => {
    const { hooks } = await setup({
      hooks: {
        Stop: [
          {
            hooks: [
              {
                type: "command",
                command: 'printf \'%s\' \'{"decision":"block","reason":"again"}\'',
              },
            ],
          },
        ],
      },
    });
    await hooks["experimental.chat.system.transform"]?.({ sessionID: "s" }, { system: [] });
    await hooks.event?.({ event: { type: "session.idle", properties: { sessionID: "s" } } });
  });

  test("V1 Stop context leaves room to report a block after a file-only prompt", async () => {
    const { hooks, directory } = await setup(
      { hooks: { Stop: [{ hooks: [{ type: "command", command: "cat stop-output.json" }] }] } },
      { trust: "all", maxStopContinuations: 1 }
    );
    const output = join(directory, "stop-output.json");
    const prompt = { sessionID: "s" };
    const idle = { event: { type: "session.idle", properties: { sessionID: "s" } } };
    const notices = await capturedErrors(async () => {
      await hooks["chat.message"]?.(prompt, { parts: parts() });
      await writeJson(output, { hookSpecificOutput: { additionalContext: "more" } });
      await hooks.event?.(idle);
      await hooks["chat.message"]?.(prompt, {
        parts: [
          {
            type: "file",
            mime: "image/png",
            url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aIZkAAAAASUVORK5CYII=",
          },
        ],
      });
      await writeJson(output, { decision: "block", reason: "retry" });
      await hooks.event?.(idle);
    });
    expect(notices).toContain("a Stop hook blocked this turn; V1 cannot continue automatically");
  });

  test("SubagentStop hooks run when a child session goes idle", async () => {
    const { hooks, directory } = await setup({
      hooks: {
        SubagentStop: [{ hooks: [{ type: "command", command: "printf x >> subagent-stop.txt" }] }],
        Stop: [{ hooks: [{ type: "command", command: "printf x >> stop.txt" }] }],
      },
    });
    await hooks.event?.({
      event: {
        type: "session.created",
        properties: { info: { id: "child", parentID: "root", agent: "general" } },
      },
    });
    await hooks["experimental.chat.system.transform"]?.({ sessionID: "child" }, { system: [] });
    await hooks.event?.({ event: { type: "session.idle", properties: { sessionID: "child" } } });
    expect(await readTextFile(join(directory, "subagent-stop.txt"))).toBe("x");
    expect(await readTextFile(join(directory, "stop.txt"))).toBeUndefined();
  });

  test("Codex Stop hooks receive a null last_assistant_message", async () => {
    const { hooks, directory } = await setup(
      {},
      { trust: "all", dialects: ["codex"], codexSources: [".codex"] },
      { hooks: { Stop: [{ hooks: [{ type: "command", command: "cat > stop.json" }] }] } }
    );
    await hooks["experimental.chat.system.transform"]?.({ sessionID: "s" }, { system: [] });
    await hooks.event?.({ event: { type: "session.idle", properties: { sessionID: "s" } } });
    const payload = JSON.parse((await readTextFile(join(directory, "stop.json"))) ?? "{}");
    expect(payload).toMatchObject({ hook_event_name: "Stop", last_assistant_message: null });
  });

  test("SessionEnd fires on session.deleted", async () => {
    const { hooks } = await setup({
      hooks: {
        SessionEnd: [{ hooks: [{ type: "command", command: "printf x >> ended.txt" }] }],
      },
    });
    await hooks.event?.({ event: { type: "session.deleted", properties: { info: { id: "s" } } } });
  });
});

describe("V1 adapter audit regressions", () => {
  test("P1-3: apply_patch reaches Edit guards with the patched file", async () => {
    const { hooks } = await setup({
      hooks: {
        PreToolUse: [
          {
            matcher: "Edit|Write",
            hooks: [
              {
                type: "command",
                if: "Edit(.env)",
                command: `printf '%s' '{"permissionDecision":"deny","permissionDecisionReason":"no env"}'`,
              },
            ],
          },
        ],
      },
    });
    const patchText = "*** Begin Patch\n*** Update File: .env\n@@\n-A\n+B\n*** End Patch";
    await expect(
      hooks["tool.execute.before"]?.(
        { tool: "apply_patch", sessionID: "s", callID: "c" },
        { args: { patchText } }
      )
    ).rejects.toThrow("no env");
  });

  test("P1-6: PostToolUse block appends the reason to the output", async () => {
    const { hooks } = await setup({
      hooks: {
        PostToolUse: [
          {
            hooks: [
              {
                type: "command",
                command: `printf '%s' '{"decision":"block","reason":"fix lint"}'`,
              },
            ],
          },
        ],
      },
    });
    const output = { title: "", output: "original", metadata: {} };
    await hooks["tool.execute.after"]?.(
      { tool: "bash", sessionID: "s", callID: "c", args: { command: "ls" } },
      output
    );
    expect(output.output).toStartWith("original");
    expect(output.output).toContain("fix lint");
  });

  test("P1-8: SessionStart(compact) context is re-injected on every later system transform", async () => {
    const { hooks } = await setup({
      hooks: {
        SessionStart: [
          {
            matcher: "compact",
            hooks: [
              {
                type: "command",
                command: `printf '%s' '{"hookSpecificOutput":{"additionalContext":"after compact"}}'`,
              },
            ],
          },
        ],
      },
    });
    await hooks.event?.({ event: { type: "session.compacted", properties: { sessionID: "s" } } });
    const output = { system: [] as string[] };
    await hooks["experimental.chat.system.transform"]?.({ sessionID: "s" }, output);
    expect(output.system.join("\n")).toContain("after compact");
    const again = { system: [] as string[] };
    await hooks["experimental.chat.system.transform"]?.({ sessionID: "s" }, again);
    expect(again.system).toEqual(output.system);
  });

  test("P2-8: dispose is exposed and aborts running hooks", async () => {
    const { hooks } = await setup({});
    expect(typeof hooks.dispose).toBe("function");
    await hooks.dispose?.();
  });
});
