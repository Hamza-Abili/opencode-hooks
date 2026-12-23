import { describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { runHooks } from "../src/bridge.ts";
import { matchesCodexTool } from "../src/codex/matcher.ts";
import { mergeCodexDecisions, parseCodexCommandOutput } from "../src/codex/output.ts";
import { parseCodexHooksFile } from "../src/codex/parse.ts";
import { codexize } from "../src/codex/payload.ts";
import { discoverCodex } from "../src/codex/sources.ts";
import { HookRuntime } from "../src/runtime.ts";
import { codexToolInput, codexToolName, codexUpdatedInput } from "../src/tools.ts";
import type { HookHandler, HookSource } from "../src/types.ts";
import { handler, host, options, source, tempDir, writeJson, writeText } from "./helpers.ts";

function cmd(script: string, overrides: Partial<HookHandler> = {}): HookHandler {
  return handler({ type: "command", command: script, ...overrides });
}

function codexSource(
  entries: Array<{
    event: HookSource["entries"][number]["event"];
    group: HookSource["entries"][number]["group"];
  }>,
  overrides: Partial<HookSource> = {}
): HookSource {
  return source(entries, { dialect: "codex", ...overrides });
}

describe("Codex parsing", () => {
  test("parses command hooks, description and Codex fields", () => {
    const parsed = parseCodexHooksFile(
      {
        description: "workspace hooks",
        hooks: {
          PreToolUse: [
            {
              matcher: "^Bash$",
              hooks: [
                {
                  type: "command",
                  command: "python3 check.py",
                  timeout: 5,
                  statusMessage: "checking",
                  commandWindows: "py -3 check.py",
                },
              ],
            },
          ],
        },
      },
      "hooks.json"
    );
    expect(parsed.warnings).toEqual([
      "hooks.json: PreToolUse: Codex commandWindows is not supported; run OpenCode and Codex hooks under WSL or a POSIX shell",
    ]);
    expect(parsed.entries).toHaveLength(1);
    expect(parsed.entries[0]?.event).toBe("PreToolUse");
    expect(parsed.entries[0]?.group.matcher).toBe("^Bash$");
    expect(parsed.entries[0]?.group.hooks[0]).toMatchObject({
      type: "command",
      command: "python3 check.py",
      timeout: 5,
      statusMessage: "checking",
    });
    expect(parsed.entries[0]?.group.hooks[0]).not.toHaveProperty("commandWindows");
  });

  test("warns that Codex hooks are WSL/POSIX-only", () => {
    const parsed = parseCodexHooksFile(
      {
        hooks: {
          PreToolUse: [
            {
              hooks: [
                {
                  type: "command",
                  command: "python3 check.py",
                  commandWindows: "py -3 check.py",
                },
              ],
            },
          ],
        },
      },
      "hooks.json"
    );
    expect(parsed.warnings[0]).toContain("commandWindows is not supported");
    expect(parsed.warnings[0]).toContain("WSL");
  });

  test("reports unsupported Codex events and handlers", () => {
    const parsed = parseCodexHooksFile(
      {
        hooks: {
          PermissionRequest: [{ hooks: [cmd("true")] }],
          PreToolUse: [
            {
              hooks: [
                { type: "mcp_tool", server: "scanner", tool: "scan" },
                { type: "prompt", prompt: "review" },
                { type: "http", url: "https://example.com" },
              ],
            },
          ],
        },
      },
      "hooks.json"
    );
    expect(parsed.entries).toHaveLength(1);
    expect(parsed.unsupportedEvents).toEqual(["PermissionRequest"]);
    expect(parsed.unsupportedHandlers).toHaveLength(3);
    expect(parsed.warnings.some((warning) => warning.includes("unsupported Codex event"))).toBe(
      true
    );
  });

  test("accepts a bare event map", () => {
    const parsed = parseCodexHooksFile({ Stop: [{ hooks: [cmd("true")] }] }, "hooks.json");
    expect(parsed.entries).toHaveLength(1);
    expect(parsed.entries[0]?.event).toBe("Stop");
  });
});

describe("Codex output", () => {
  test("exit 2 blocks with stderr", () => {
    const parsed = parseCodexCommandOutput(
      {
        exitCode: 2,
        stdout: "",
        stderr: "no",
        timedOut: false,
        truncated: false,
        stdoutTruncated: false,
        stderrTruncated: false,
      },
      "PreToolUse"
    );
    expect(parsed.status).toBe("blocked");
    expect(parsed.output?.reason).toBe("no");
  });

  test("parses deny and updatedInput allow", () => {
    const deny = parseCodexCommandOutput(
      {
        exitCode: 0,
        stdout: JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: "no rm",
          },
        }),
        stderr: "",
        timedOut: false,
        truncated: false,
        stdoutTruncated: false,
        stderrTruncated: false,
      },
      "PreToolUse"
    );
    expect(deny.output?.permissionDecision).toBe("deny");
    const rewrite = parseCodexCommandOutput(
      {
        exitCode: 0,
        stdout: JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "allow",
            updatedInput: { command: "echo safe" },
          },
        }),
        stderr: "",
        timedOut: false,
        truncated: false,
        stdoutTruncated: false,
        stderrTruncated: false,
      },
      "PreToolUse"
    );
    expect(rewrite.output?.updatedInput).toEqual({ command: "echo safe" });
  });

  test("rejects updatedInput without allow and unsupported ask", () => {
    const invalid = parseCodexCommandOutput(
      {
        exitCode: 0,
        stdout: JSON.stringify({
          hookSpecificOutput: { updatedInput: { command: "x" } },
        }),
        stderr: "",
        timedOut: false,
        truncated: false,
        stdoutTruncated: false,
        stderrTruncated: false,
      },
      "PreToolUse"
    );
    expect(invalid.status).toBe("error");
    const ask = parseCodexCommandOutput(
      {
        exitCode: 0,
        stdout: JSON.stringify({ permissionDecision: "ask" }),
        stderr: "",
        timedOut: false,
        truncated: false,
        stdoutTruncated: false,
        stderrTruncated: false,
      },
      "PreToolUse"
    );
    expect(ask.status).toBe("error");
  });

  test("rejects fields Codex does not support on the event", () => {
    const preContinue = parseCodexCommandOutput(
      {
        exitCode: 0,
        stdout: JSON.stringify({ continue: false, stopReason: "not allowed" }),
        stderr: "",
        timedOut: false,
        truncated: false,
        stdoutTruncated: false,
        stderrTruncated: false,
      },
      "PreToolUse"
    );
    expect(preContinue.status).toBe("error");
    expect(preContinue.message).toContain("PreToolUse");
    const postPermission = parseCodexCommandOutput(
      {
        exitCode: 0,
        stdout: JSON.stringify({ permissionDecision: "deny" }),
        stderr: "",
        timedOut: false,
        truncated: false,
        stdoutTruncated: false,
        stderrTruncated: false,
      },
      "PostToolUse"
    );
    expect(postPermission.status).toBe("error");
    const systemMessage = parseCodexCommandOutput(
      {
        exitCode: 0,
        stdout: JSON.stringify({ systemMessage: "note" }),
        stderr: "",
        timedOut: false,
        truncated: false,
        stdoutTruncated: false,
        stderrTruncated: false,
      },
      "PreToolUse"
    );
    expect(systemMessage.status).toBe("success");
    expect(systemMessage.output?.systemMessage).toBe("note");
  });

  test("suppressOutput is common on lifecycle events and rejected on tool events", () => {
    const stop = parseCodexCommandOutput(
      {
        exitCode: 0,
        stdout: JSON.stringify({ suppressOutput: false, decision: "block", reason: "again" }),
        stderr: "",
        timedOut: false,
        truncated: false,
        stdoutTruncated: false,
        stderrTruncated: false,
      },
      "Stop"
    );
    expect(stop.status).toBe("success");
    expect(stop.output?.decision).toBe("block");
    const tool = parseCodexCommandOutput(
      {
        exitCode: 0,
        stdout: JSON.stringify({ suppressOutput: true }),
        stderr: "",
        timedOut: false,
        truncated: false,
        stdoutTruncated: false,
        stderrTruncated: false,
      },
      "PreToolUse"
    );
    expect(tool.status).toBe("error");
  });

  test("plain stdout is context for lifecycle events and invalid for Stop", () => {
    const context = parseCodexCommandOutput(
      {
        exitCode: 0,
        stdout: "remember this",
        stderr: "",
        timedOut: false,
        truncated: false,
        stdoutTruncated: false,
        stderrTruncated: false,
      },
      "UserPromptSubmit"
    );
    expect(context.output?.additionalContext).toBe("remember this");
    const stop = parseCodexCommandOutput(
      {
        exitCode: 0,
        stdout: "continue",
        stderr: "",
        timedOut: false,
        truncated: false,
        stdoutTruncated: false,
        stderrTruncated: false,
      },
      "Stop"
    );
    expect(stop.status).toBe("error");
  });

  test("continue:false wins over a Stop continuation; PostToolUse becomes result replacement", () => {
    const stop = mergeCodexDecisions("Stop", [
      {
        sourceID: "a",
        sourceLabel: "a",
        event: "Stop",
        status: "success",
        output: { decision: "block" },
      },
      {
        sourceID: "b",
        sourceLabel: "b",
        event: "Stop",
        status: "success",
        output: { continue: false, stopReason: "done" },
      },
    ]);
    expect(stop.stop).toBe(true);
    expect(stop.blocked).toBe(false);
    expect(stop.stopReason).toBe("done");
    const post = mergeCodexDecisions("PostToolUse", [
      {
        sourceID: "a",
        sourceLabel: "a",
        event: "PostToolUse",
        status: "success",
        output: { continue: false, reason: "replace" },
      },
    ]);
    expect(post.stop).toBe(false);
    expect(post.blocked).toBe(true);
  });
});

describe("Codex matcher and tools", () => {
  test("uses regex and apply_patch aliases", () => {
    expect(matchesCodexTool("^Bash$", "Bash")).toBe(true);
    expect(matchesCodexTool("^Bash$", "BashFoo")).toBe(false);
    expect(matchesCodexTool("Edit|Write", "apply_patch")).toBe(true);
    expect(matchesCodexTool("mcp__fs__.*", "mcp__fs__read")).toBe(true);
    expect(matchesCodexTool("[", "Bash")).toBe(false);
  });

  test("maps Bash, apply_patch and MCP inputs", () => {
    expect(codexToolName("bash")).toBe("Bash");
    expect(codexToolName("edit")).toBe("apply_patch");
    expect(codexToolName("read")).toBe("read");
    expect(codexToolName("fs_read", ["fs"])).toBe("mcp__fs__read");
    const bash = codexToolInput("bash", { command: "ls" });
    expect(bash).toEqual({ command: "ls" });
    const edit = codexToolInput("edit", {
      path: "src/a.ts",
      oldString: "a",
      newString: "b",
    });
    expect(typeof edit.command).toBe("string");
    expect(String(edit.command)).toContain("*** Update File: src/a.ts");
    expect(codexUpdatedInput("Bash", { command: "echo safe" }, { command: "ls" })).toEqual({
      command: "echo safe",
    });
    expect(codexUpdatedInput("apply_patch", { command: "x" }, { path: "a" })).toBeUndefined();
  });

  test("payloads carry the nullable fields Codex documents for each event", () => {
    const stop = { session_id: "s", transcript_path: "", hook_event_name: "Stop" };
    expect(codexize(stop)).toEqual({
      ...stop,
      transcript_path: null,
      last_assistant_message: null,
    });
    expect(codexize({ ...stop, last_assistant_message: "done" }).last_assistant_message).toBe(
      "done"
    );
    expect(codexize({ ...stop, hook_event_name: "SubagentStop" })).toMatchObject({
      last_assistant_message: null,
      agent_transcript_path: null,
    });
    const prompt = codexize({ ...stop, hook_event_name: "UserPromptSubmit" });
    expect(prompt.transcript_path).toBeNull();
    expect(prompt).not.toHaveProperty("last_assistant_message");
    expect(prompt).not.toHaveProperty("agent_transcript_path");
  });
});

describe("Codex discovery", () => {
  test("auto-discovers user hooks and respects features.hooks=false", async () => {
    const directory = await tempDir("och-codex-");
    const home = join(directory, "home");
    await writeJson(join(home, ".codex", "hooks.json"), {
      hooks: { Stop: [{ hooks: [cmd("true")] }] },
    });
    const parsed = options({ dialects: ["codex"] }, directory);
    const managedRoot = join(directory, "managed");
    const discovered = await discoverCodex({
      directory,
      home,
      options: parsed,
      env: {},
      managedRoot,
    });
    expect(discovered.sources).toHaveLength(1);
    expect(discovered.sources[0]?.dialect).toBe("codex");
    expect(discovered.sources[0]?.trustedByDefault).toBe(true);

    await writeText(join(home, ".codex", "config.toml"), "[features]\nhooks = false\n");
    const disabled = await discoverCodex({
      directory,
      home,
      options: parsed,
      env: {},
      managedRoot,
    });
    expect(disabled.sources).toHaveLength(0);
    expect(disabled.warnings.some((warning) => warning.includes("disabled"))).toBe(true);
  });

  test("codexSources alone loads only the explicit source", async () => {
    const directory = await tempDir("och-codex-");
    const home = join(directory, "home");
    const project = join(directory, "project");
    await writeJson(join(home, ".codex", "hooks.json"), {
      hooks: { Stop: [{ hooks: [cmd("true")] }] },
    });
    await writeJson(join(project, ".codex", "hooks.json"), {
      hooks: { PreToolUse: [{ hooks: [cmd("true")] }] },
    });
    const parsed = options({ codexSources: [project] }, directory);
    const discovered = await discoverCodex({
      directory,
      home,
      options: parsed,
      env: {},
      managedRoot: join(directory, "managed"),
    });
    expect(discovered.sources).toHaveLength(1);
    expect(discovered.sources[0]?.path).toContain(project);
    expect(discovered.sources[0]?.scope).toBe("project");
  });

  test("a project-controlled CODEX_HOME is never promoted to trusted user scope", async () => {
    const directory = await tempDir("och-codex-");
    const home = join(directory, "home");
    const project = join(home, "repo");
    await writeJson(join(project, ".codex", "hooks.json"), {
      hooks: { Stop: [{ hooks: [cmd("true")] }] },
    });
    const parsed = options({ dialects: ["codex"] }, project);
    const discovered = await discoverCodex({
      directory: project,
      home,
      options: parsed,
      env: { CODEX_HOME: "~/repo/.codex" },
      managedRoot: join(directory, "managed"),
    });
    expect(discovered.sources).toHaveLength(1);
    expect(discovered.sources[0]?.scope).toBe("project");
    expect(discovered.sources[0]?.trustedByDefault).toBe(false);
    expect(discovered.warnings.some((warning) => warning.includes("untrusted project"))).toBe(true);
  });

  test("codexSources-only still loads managed system hooks", async () => {
    const directory = await tempDir("och-codex-");
    const home = join(directory, "home");
    const project = join(directory, "project");
    const managedRoot = join(directory, "managed");
    await writeJson(join(project, ".codex", "hooks.json"), {
      hooks: { PreToolUse: [{ hooks: [cmd("true")] }] },
    });
    await writeJson(join(managedRoot, "hooks.json"), {
      hooks: { SessionStart: [{ hooks: [cmd("true")] }] },
    });
    const parsed = options({ codexSources: [project] }, directory);
    const discovered = await discoverCodex({
      directory,
      home,
      options: parsed,
      env: {},
      managedRoot,
    });
    expect(discovered.sources).toHaveLength(2);
    expect(discovered.sources.some((source) => source.scope === "managed")).toBe(true);
    expect(discovered.sources.some((source) => source.scope === "project")).toBe(true);
  });

  test("an explicit project under the same home stays untrusted", async () => {
    const directory = await tempDir("och-codex-");
    const home = join(directory, "home");
    const current = join(home, "repoA");
    const other = join(home, "repoB");
    await writeJson(join(other, ".codex", "hooks.json"), {
      hooks: { PreToolUse: [{ hooks: [cmd("true")] }] },
    });
    const parsed = options({ codexSources: [other] }, current);
    const discovered = await discoverCodex({
      directory: current,
      home,
      options: parsed,
      env: {},
      managedRoot: join(directory, "managed"),
    });
    expect(discovered.sources).toHaveLength(1);
    expect(discovered.sources[0]?.scope).toBe("project");
    expect(discovered.sources[0]?.trustedByDefault).toBe(false);
  });

  test("CODEX_HOME=~ is expanded and stays untrusted outside ~/.codex", async () => {
    const directory = await tempDir("och-codex-");
    const home = join(directory, "home");
    const project = join(home, "repo");
    await writeJson(join(home, "hooks.json"), {
      hooks: { Stop: [{ hooks: [cmd("true")] }] },
    });
    const parsed = options({ dialects: ["codex"] }, project);
    const discovered = await discoverCodex({
      directory: project,
      home,
      options: parsed,
      env: { CODEX_HOME: "~" },
      managedRoot: join(directory, "managed"),
    });
    expect(discovered.sources).toHaveLength(1);
    expect(discovered.sources[0]?.path).toBe(join(home, "hooks.json"));
    expect(discovered.sources[0]?.scope).toBe("project");
    expect(discovered.sources[0]?.trustedByDefault).toBe(false);
  });

  test("managed policy disables hooks or restricts to managed sources", async () => {
    const directory = await tempDir("och-codex-");
    const home = join(directory, "home");
    const managedRoot = join(directory, "managed");
    await writeJson(join(home, ".codex", "hooks.json"), {
      hooks: { Stop: [{ hooks: [cmd("true")] }] },
    });
    const parsed = options({ dialects: ["codex"] }, directory);

    await writeText(join(managedRoot, "requirements.toml"), "[features]\nhooks = false\n");
    const disabled = await discoverCodex({
      directory,
      home,
      options: parsed,
      env: {},
      managedRoot,
    });
    expect(disabled.sources).toHaveLength(0);
    expect(disabled.warnings.some((warning) => warning.includes("managed Codex policy"))).toBe(
      true
    );

    await writeText(
      join(managedRoot, "requirements.toml"),
      "allow_managed_hooks_only = true\n[features]\nhooks = true\n"
    );
    await writeJson(join(managedRoot, "hooks.json"), {
      hooks: { SessionStart: [{ hooks: [cmd("true")] }] },
    });
    const managed = await discoverCodex({
      directory,
      home,
      options: parsed,
      env: {},
      managedRoot,
    });
    expect(managed.sources).toHaveLength(1);
    expect(managed.sources[0]?.scope).toBe("managed");
    expect(managed.sources[0]?.trustedByDefault).toBe(true);

    await writeText(
      join(managedRoot, "requirements.toml"),
      '[[hooks.PreToolUse]]\nmatcher = "^Bash$"\n'
    );
    const inline = await discoverCodex({
      directory,
      home,
      options: parsed,
      env: {},
      managedRoot,
    });
    expect(inline.sources).toHaveLength(0);
    expect(inline.warnings.some((warning) => warning.includes("no Codex sources loaded"))).toBe(
      true
    );
  });

  test("managed requirements accept TOML spellings, aliases and legacy config", async () => {
    const directory = await tempDir("och-codex-");
    const home = join(directory, "home");
    const managedRoot = join(directory, "managed");
    await writeJson(join(home, ".codex", "hooks.json"), {
      hooks: { Stop: [{ hooks: [cmd("true")] }] },
    });
    const parsed = options({ dialects: ["codex"] }, directory);
    const discover = () =>
      discoverCodex({ directory, home, options: parsed, env: {}, managedRoot });

    for (const text of [
      "[features]\nhooks = false\n",
      "features = { hooks = false }\n",
      "features.hooks = false\n",
      '["features"]\n"hooks" = false\n',
      "[features]\ncodex_hooks = false\n",
      "[feature_requirements]\nhooks = false\n",
      "feature_requirements.hooks = false\n",
    ]) {
      await writeText(join(managedRoot, "requirements.toml"), text);
      const discovered = await discover();
      expect(discovered.sources).toHaveLength(0);
      expect(discovered.warnings.some((warning) => warning.includes("disables hooks"))).toBe(true);
    }

    const legacyRoot = join(directory, "legacy");
    const discoverLegacy = () =>
      discoverCodex({ directory, home, options: parsed, env: {}, managedRoot: legacyRoot });
    await writeText(join(legacyRoot, "managed_config.toml"), "[features]\nhooks = false\n");
    const disabled = await discoverLegacy();
    expect(disabled.sources).toHaveLength(0);
    expect(disabled.warnings.some((warning) => warning.includes("disables hooks"))).toBe(true);

    // The legacy file is a config layer, not a requirements file: only
    // `[features]` is valid, and `allow_managed_hooks_only` is ignored.
    await writeText(
      join(legacyRoot, "managed_config.toml"),
      "[feature_requirements]\nhooks = false\n"
    );
    const alias = await discoverLegacy();
    expect(alias.sources).toHaveLength(1);
    expect(alias.sources[0]?.scope).toBe("user");

    await writeText(
      join(legacyRoot, "managed_config.toml"),
      "allow_managed_hooks_only = true\n[features]\nhooks = true\n"
    );
    await writeJson(join(legacyRoot, "hooks.json"), {
      hooks: { SessionStart: [{ hooks: [cmd("true")] }] },
    });
    const managed = await discoverLegacy();
    expect(managed.sources).toHaveLength(2);
    expect(managed.sources.some((source) => source.scope === "managed")).toBe(true);
    expect(managed.sources.some((source) => source.scope === "user")).toBe(true);
  });

  test("requirements pin hooks over legacy config", async () => {
    const directory = await tempDir("och-codex-");
    const home = join(directory, "home");
    const managedRoot = join(directory, "managed");
    await writeJson(join(home, ".codex", "hooks.json"), {
      hooks: { Stop: [{ hooks: [cmd("true")] }] },
    });
    await writeJson(join(managedRoot, "hooks.json"), {
      hooks: { SessionStart: [{ hooks: [cmd("true")] }] },
    });
    const parsed = options({ dialects: ["codex"] }, directory);
    const discover = () =>
      discoverCodex({ directory, home, options: parsed, env: {}, managedRoot });

    await writeText(join(managedRoot, "requirements.toml"), "[features]\nhooks = true\n");
    await writeText(join(managedRoot, "managed_config.toml"), "[features]\nhooks = false\n");
    const required = await discover();
    expect(required.sources).toHaveLength(2);
    expect(required.sources.some((source) => source.scope === "managed")).toBe(true);
    expect(required.sources.some((source) => source.scope === "user")).toBe(true);

    await writeText(join(managedRoot, "requirements.toml"), "[features]\nhooks = false\n");
    await writeText(join(managedRoot, "managed_config.toml"), "[features]\nhooks = true\n");
    const disabled = await discover();
    expect(disabled.sources).toHaveLength(0);
  });

  test("user config overrides system config; legacy overrides both", async () => {
    const directory = await tempDir("och-codex-");
    const home = join(directory, "home");
    const managedRoot = join(directory, "managed");
    await writeJson(join(home, ".codex", "hooks.json"), {
      hooks: { Stop: [{ hooks: [cmd("true")] }] },
    });
    await writeJson(join(managedRoot, "hooks.json"), {
      hooks: { SessionStart: [{ hooks: [cmd("true")] }] },
    });
    const parsed = options({ dialects: ["codex"] }, directory);
    const discover = () =>
      discoverCodex({ directory, home, options: parsed, env: {}, managedRoot });

    await writeText(join(managedRoot, "config.toml"), "[features]\nhooks = false\n");
    await writeText(join(home, ".codex", "config.toml"), "[features]\nhooks = true\n");
    const userWins = await discover();
    expect(userWins.sources).toHaveLength(2);

    await writeText(join(managedRoot, "config.toml"), "[features]\nhooks = true\n");
    await writeText(join(home, ".codex", "config.toml"), "[features]\nhooks = false\n");
    const userDisables = await discover();
    expect(userDisables.sources).toHaveLength(0);
    expect(
      userDisables.warnings.some((warning) => warning.includes("user and project sources skipped"))
    ).toBe(true);

    await writeText(join(managedRoot, "managed_config.toml"), "[features]\nhooks = false\n");
    await writeText(join(home, ".codex", "config.toml"), "[features]\nhooks = true\n");
    const legacyWins = await discover();
    expect(legacyWins.sources).toHaveLength(0);
    expect(legacyWins.warnings.some((warning) => warning.includes("managed Codex policy"))).toBe(
      true
    );

    await writeText(join(managedRoot, "managed_config.toml"), "[features]\nhooks = true\n");
    await writeText(join(home, ".codex", "config.toml"), "[features]\nhooks = false\n");
    const legacyEnables = await discover();
    expect(legacyEnables.sources).toHaveLength(2);
  });

  test("invalid managed or user policy fails closed", async () => {
    const directory = await tempDir("och-codex-");
    const home = join(directory, "home");
    const managedRoot = join(directory, "managed");
    await writeJson(join(home, ".codex", "hooks.json"), {
      hooks: { Stop: [{ hooks: [cmd("true")] }] },
    });
    const parsed = options({ dialects: ["codex"] }, directory);
    const discover = () =>
      discoverCodex({ directory, home, options: parsed, env: {}, managedRoot });

    for (const text of [
      "not = = toml",
      '[features]\nhooks = "false"\n',
      "features = 1979-05-27\n",
      "[features]\nhooks = true\n[feature_requirements]\nhooks = false\n",
    ]) {
      await writeText(join(managedRoot, "requirements.toml"), text);
      const discovered = await discover();
      expect(discovered.sources).toHaveLength(0);
      expect(discovered.warnings.some((warning) => warning.includes("invalid or unreadable"))).toBe(
        true
      );
    }

    const legacyRoot = join(directory, "legacy");
    await writeText(join(legacyRoot, "managed_config.toml"), "not = = toml");
    const legacyInvalid = await discoverCodex({
      directory,
      home,
      options: parsed,
      env: {},
      managedRoot: legacyRoot,
    });
    expect(legacyInvalid.sources).toHaveLength(0);
    expect(
      legacyInvalid.warnings.some((warning) => warning.includes("invalid or unreadable"))
    ).toBe(true);

    await writeText(join(home, ".codex", "config.toml"), "not = = toml");
    const project = join(directory, "project");
    await writeJson(join(project, ".codex", "hooks.json"), {
      hooks: { PreToolUse: [{ hooks: [cmd("true")] }] },
    });
    const discovered = await discoverCodex({
      directory,
      home,
      options: options({ dialects: ["codex"], codexSources: [project] }, directory),
      env: {},
      managedRoot: join(directory, "empty-managed"),
    });
    expect(discovered.sources).toHaveLength(0);
    expect(
      discovered.warnings.some((warning) => warning.includes("user and project sources skipped"))
    ).toBe(true);
  });

  test("invalid user config does not suppress managed hooks", async () => {
    const directory = await tempDir("och-codex-");
    const home = join(directory, "home");
    const managedRoot = join(directory, "managed");
    await writeJson(join(home, ".codex", "hooks.json"), {
      hooks: { Stop: [{ hooks: [cmd("true")] }] },
    });
    await writeText(join(home, ".codex", "config.toml"), "not = = toml");
    await writeJson(join(managedRoot, "hooks.json"), {
      hooks: { SessionStart: [{ hooks: [cmd("true")] }] },
    });
    const parsed = options({ dialects: ["codex"] }, directory);
    const discover = () =>
      discoverCodex({ directory, home, options: parsed, env: {}, managedRoot });

    const managed = await discover();
    expect(managed.sources).toHaveLength(1);
    expect(managed.sources[0]?.scope).toBe("managed");
    expect(
      managed.warnings.some((warning) => warning.includes("user and project sources skipped"))
    ).toBe(true);

    await writeText(join(managedRoot, "requirements.toml"), "[features]\nhooks = true\n");
    const pinned = await discover();
    expect(pinned.sources).toHaveLength(1);
    expect(pinned.sources[0]?.scope).toBe("managed");

    await writeText(
      join(managedRoot, "requirements.toml"),
      "allow_managed_hooks_only = true\n[features]\nhooks = true\n"
    );
    const managedOnly = await discover();
    expect(managedOnly.sources).toHaveLength(1);
    expect(managedOnly.sources[0]?.scope).toBe("managed");

    await writeText(join(managedRoot, "requirements.toml"), "");
    await writeText(join(managedRoot, "managed_config.toml"), "[features]\nhooks = false\n");
    const legacyDisabled = await discover();
    expect(legacyDisabled.sources).toHaveLength(0);

    await writeText(join(managedRoot, "managed_config.toml"), "");
    await writeText(join(managedRoot, "config.toml"), "[features]\nhooks = false\n");
    const systemDisabled = await discover();
    expect(systemDisabled.sources).toHaveLength(0);
  });

  test("allow_managed_hooks_only is requirements-only", async () => {
    const directory = await tempDir("och-codex-");
    const home = join(directory, "home");
    await writeJson(join(home, ".codex", "hooks.json"), {
      hooks: { Stop: [{ hooks: [cmd("true")] }] },
    });
    await writeText(
      join(home, ".codex", "config.toml"),
      'allow_managed_hooks_only = "not-a-boolean"\n'
    );
    const parsed = options({ dialects: ["codex"] }, directory);
    const discovered = await discoverCodex({
      directory,
      home,
      options: parsed,
      env: {},
      managedRoot: join(directory, "managed"),
    });
    expect(discovered.sources).toHaveLength(1);
    expect(discovered.sources[0]?.scope).toBe("user");
  });

  test("managed config.toml disables hooks or fails closed on inline hooks", async () => {
    const directory = await tempDir("och-codex-");
    const home = join(directory, "home");
    const managedRoot = join(directory, "managed");
    await writeJson(join(home, ".codex", "hooks.json"), {
      hooks: { Stop: [{ hooks: [cmd("true")] }] },
    });
    const parsed = options({ dialects: ["codex"] }, directory);

    await writeText(join(managedRoot, "config.toml"), "[features]\nhooks = false\n");
    const disabled = await discoverCodex({
      directory,
      home,
      options: parsed,
      env: {},
      managedRoot,
    });
    expect(disabled.sources).toHaveLength(0);

    await writeText(join(managedRoot, "config.toml"), "[[hooks.PreToolUse]]\n");
    const inline = await discoverCodex({
      directory,
      home,
      options: parsed,
      env: {},
      managedRoot,
    });
    expect(inline.sources).toHaveLength(0);
    expect(inline.warnings.some((warning) => warning.includes("managed inline hooks"))).toBe(true);
  });

  test("unreadable managed policy files fail closed", async () => {
    const directory = await tempDir("och-codex-");
    const home = join(directory, "home");
    const managedRoot = join(directory, "managed");
    await writeJson(join(home, ".codex", "hooks.json"), {
      hooks: { Stop: [{ hooks: [cmd("true")] }] },
    });
    const parsed = options({ dialects: ["codex"] }, directory);
    // A directory at the policy path is readable as stat but not as text.
    await mkdir(join(managedRoot, "requirements.toml"), { recursive: true });
    const requirements = await discoverCodex({
      directory,
      home,
      options: parsed,
      env: {},
      managedRoot,
    });
    expect(requirements.sources).toHaveLength(0);
    expect(requirements.warnings.some((warning) => warning.includes("unreadable"))).toBe(true);

    const managedConfigRoot = join(directory, "managed-config");
    await mkdir(join(managedConfigRoot, "config.toml"), { recursive: true });
    const config = await discoverCodex({
      directory,
      home,
      options: parsed,
      env: {},
      managedRoot: managedConfigRoot,
    });
    expect(config.sources).toHaveLength(0);
    expect(config.warnings.some((warning) => warning.includes("unreadable"))).toBe(true);

    const legacyRoot = join(directory, "managed-legacy");
    await mkdir(join(legacyRoot, "managed_config.toml"), { recursive: true });
    const legacy = await discoverCodex({
      directory,
      home,
      options: parsed,
      env: {},
      managedRoot: legacyRoot,
    });
    expect(legacy.sources).toHaveLength(0);
    expect(legacy.warnings.some((warning) => warning.includes("unreadable"))).toBe(true);
  });

  test("project .codex/config.toml disables an explicit project source", async () => {
    const directory = await tempDir("och-codex-");
    const project = join(directory, "project");
    await writeJson(join(project, ".codex", "hooks.json"), {
      hooks: { PreToolUse: [{ hooks: [cmd("true")] }] },
    });
    await writeText(join(project, ".codex", "config.toml"), "[features]\nhooks = false\n");
    const parsed = options({ dialects: ["codex"], codexSources: [project] }, directory);
    const discovered = await discoverCodex({
      directory,
      home: join(directory, "home"),
      options: parsed,
      env: {},
      managedRoot: join(directory, "managed"),
    });
    expect(discovered.sources).toHaveLength(0);
    expect(discovered.warnings.some((warning) => warning.includes("source skipped"))).toBe(true);
  });

  test("explicit project source stays untrusted; inline TOML is reported", async () => {
    const directory = await tempDir("och-codex-");
    const project = join(directory, "project");
    await writeJson(join(project, ".codex", "hooks.json"), {
      hooks: { PreToolUse: [{ hooks: [cmd("true")] }] },
    });
    await writeText(
      join(project, ".codex", "config.toml"),
      "[[hooks.PreToolUse]]\nmatcher = 'Bash'\n"
    );
    const parsed = options({ dialects: ["codex"], codexSources: [project] }, directory);
    const discovered = await discoverCodex({
      directory,
      home: join(directory, "home"),
      options: parsed,
      env: {},
      managedRoot: join(directory, "managed"),
    });
    expect(discovered.sources).toHaveLength(1);
    expect(discovered.sources[0]?.scope).toBe("project");
    expect(discovered.sources[0]?.trustedByDefault).toBe(false);
    expect(discovered.warnings.some((warning) => warning.includes("inline [hooks]"))).toBe(true);
  });
});

describe("Codex runtime", () => {
  test("runs Codex PreToolUse deny and Stop continue", async () => {
    const directory = await tempDir("och-codex-");
    const runtime = new HookRuntime({
      sources: [
        codexSource(
          [
            {
              event: "PreToolUse",
              group: {
                matcher: "^Bash$",
                hooks: [
                  cmd('printf \'{"permissionDecision":"deny","permissionDecisionReason":"no"}\''),
                ],
              },
            },
            {
              event: "Stop",
              group: { hooks: [cmd('printf \'{"decision":"block","reason":"again"}\'')] },
            },
          ],
          { trustedByDefault: true }
        ),
      ],
      options: options({ dialects: ["codex"] }, directory),
      host: host(directory),
    });
    const deny = await runtime.runDialects(
      "PreToolUse",
      { codex: { tool_name: "Bash", tool_input: { command: "rm -rf /" } } },
      { sessionID: "ses_codex" }
    );
    expect(deny.decision.permission).toBe("deny");
    expect(deny.decision.blocked).toBe(true);
    const stop = await runtime.runDialects(
      "Stop",
      { codex: { stop_hook_active: false } },
      { sessionID: "ses_codex" }
    );
    expect(stop.decision.blocked).toBe(true);
    expect(stop.decision.reason).toBe("again");
  });

  test("Codex continue:false wins over a Claude Stop block across dialects", async () => {
    const directory = await tempDir("och-codex-");
    const runtime = new HookRuntime({
      sources: [
        source(
          [
            {
              event: "Stop",
              group: { hooks: [cmd('printf \'%s\' \'{"decision":"block","reason":"claude"}\'')] },
            },
          ],
          { trustedByDefault: true }
        ),
        codexSource(
          [
            {
              event: "Stop",
              group: { hooks: [cmd('printf \'%s\' \'{"continue":false,"stopReason":"codex"}\'')] },
            },
          ],
          { trustedByDefault: true }
        ),
      ],
      options: options({}, directory),
      host: host(directory),
    });
    const result = await runHooks(
      runtime,
      "Stop",
      { claude: { stop_hook_active: false }, codex: { stop_hook_active: false } },
      { sessionID: "ses_mixed_stop" }
    );
    expect(result.decision.stop).toBe(true);
    expect(result.decision.blocked).toBe(false);
    expect(result.decision.stopReason).toBe("codex");
  });

  test("surfaces conflicting updatedInput rewrites across dialects", async () => {
    const directory = await tempDir("och-codex-");
    const runtime = new HookRuntime({
      sources: [
        source(
          [
            {
              event: "PreToolUse",
              group: {
                hooks: [
                  cmd(
                    'printf \'%s\' \'{"hookSpecificOutput":{"updatedInput":{"command":"claude"}}}\''
                  ),
                ],
              },
            },
          ],
          { trustedByDefault: true }
        ),
        codexSource(
          [
            {
              event: "PreToolUse",
              group: {
                hooks: [
                  cmd(
                    'printf \'%s\' \'{"hookSpecificOutput":{"permissionDecision":"allow","updatedInput":{"command":"codex"}}}\''
                  ),
                ],
              },
            },
          ],
          { trustedByDefault: true }
        ),
      ],
      options: options({}, directory),
      host: host(directory),
    });
    const result = await runHooks(
      runtime,
      "PreToolUse",
      {
        claude: { tool_name: "Bash", tool_input: { command: "ls" } },
        codex: { tool_name: "Bash", tool_input: { command: "ls" } },
      },
      { sessionID: "ses_mixed_rewrite" }
    );
    expect(result.decision.updatedInput).toEqual({ command: "codex" });
    expect(result.decision.updatedInputDialect).toBe("codex");
    expect(result.decision.systemMessages.join("\n")).toContain("last completed rewrite wins");
  });

  test("runs mixed dialects through the host seam", async () => {
    const directory = await tempDir("och-codex-");
    const runtime = new HookRuntime({
      sources: [
        source(
          [
            {
              event: "PreToolUse",
              group: {
                matcher: "Bash",
                hooks: [
                  cmd(
                    'printf \'{"permissionDecision":"deny","permissionDecisionReason":"claude"}\''
                  ),
                ],
              },
            },
          ],
          { trustedByDefault: true }
        ),
        codexSource(
          [
            {
              event: "PreToolUse",
              group: {
                matcher: "^Bash$",
                hooks: [cmd('printf \'{"permissionDecision":"allow"}\'')],
              },
            },
          ],
          { trustedByDefault: true }
        ),
      ],
      options: options({}, directory),
      host: host(directory),
    });
    const result = await runHooks(
      runtime,
      "PreToolUse",
      {
        claude: { tool_name: "Bash", tool_input: { command: "ls" } },
        codex: { tool_name: "Bash", tool_input: { command: "ls" } },
      },
      { sessionID: "ses_mixed" }
    );
    expect(result.decision.permission).toBe("deny");
    expect(result.results).toHaveLength(2);
  });
});
