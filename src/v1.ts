import { homedir } from "node:os";
import { runHooks, runToolHooks } from "./bridge.ts";
import { parseOptions } from "./options.ts";
import {
  compactPayload,
  notificationPayload,
  promptPayload,
  sessionEndPayload,
  sessionStartPayload,
  stopFailurePayload,
  stopPayload,
  subagentPayload,
  toolPayload,
  withAgent,
} from "./payload.ts";
import { HookRuntime } from "./runtime.ts";
import { SessionContext } from "./session-context.ts";
import { loadOpenCodeSkills } from "./skills.ts";
import { discover } from "./sources.ts";
import {
  type ClaudeToolCall,
  claudeToolCalls,
  claudeToolName,
  claudeToolResponse,
  codexToolInput,
  codexToolName,
  codexUpdatedInput,
  opencodeToolInput,
  renderToolOutput,
  toolCwd,
} from "./tools.ts";
import type { AdapterEnvironment, Host, RunScope } from "./types.ts";
import { redact } from "./util.ts";

type Json = Record<string, unknown>;

interface V1PluginInput {
  readonly directory?: unknown;
  readonly worktree?: unknown;
  readonly client?: {
    readonly session?: {
      abort(input: { path: { id: string } }): Promise<unknown>;
    };
  };
}

interface V1ToolBefore {
  readonly tool: string;
  readonly sessionID: string;
  readonly callID: string;
}

interface V1ToolAfter extends V1ToolBefore {
  readonly args: unknown;
}

interface V1Hooks {
  "chat.message"?: (
    input: { sessionID: string; agent?: string },
    output: { parts: Array<Json> }
  ) => Promise<void>;
  "tool.execute.before"?: (input: V1ToolBefore, output: { args: unknown }) => Promise<void>;
  "tool.execute.after"?: (
    input: V1ToolAfter,
    output: { title: string; output: string; metadata: unknown }
  ) => Promise<void>;
  "experimental.chat.system.transform"?: (
    input: { sessionID?: string },
    output: { system: string[] }
  ) => Promise<void>;
  "experimental.session.compacting"?: (
    input: { sessionID: string },
    output: { context: string[]; prompt?: string }
  ) => Promise<void>;
  event?: (input: { event: { type: string; properties?: Json } }) => Promise<void>;
  dispose?: () => Promise<void>;
}

interface Tracked {
  agent?: string;
  parentID?: string;
  started: boolean;
  skills: Set<string>;
  /** SessionStart context for the system prompt. */
  readonly context: SessionContext;
  /** Message ID of the newest compaction summary. */
  summaryID?: string;
}

function object(value: unknown): Json {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Json)
    : {};
}

function stringField(value: unknown, key: string): string | undefined {
  const field = object(value)[key];
  return typeof field === "string" ? field : undefined;
}

function contextBlock(text: string): string {
  return `<claude-hooks-context>\n${text}\n</claude-hooks-context>`;
}

/**
 * V1 adapter. OpenCode V1 has no shell hook and no stateless generation, so
 * prompt and HTTP hooks still run but Stop continuation and interactive trust
 * prompts are not available. The doctor reports the exact limitations.
 */
export async function server(
  input: unknown,
  options?: unknown,
  environment: AdapterEnvironment = {}
): Promise<V1Hooks> {
  const plugin = object(input) as unknown as V1PluginInput;
  const directory =
    typeof plugin.directory === "string"
      ? plugin.directory
      : typeof plugin.worktree === "string"
        ? plugin.worktree
        : process.cwd();
  const home = environment.home ?? homedir();
  const parsed = parseOptions(options, directory, home);
  const skills = await loadOpenCodeSkills(directory, home);
  const discovery = await discover({ directory, home, options: parsed, skills, env: process.env });
  const warnings = [...discovery.warnings];
  if (parsed.trust === "prompt") {
    warnings.push(
      "V1 has no interactive trust prompt; project hooks stay untrusted unless listed in options.trusted"
    );
  }

  const host: Host = {
    directory,
    home,
    env: process.env,
    status: (message) => console.error(`[opencode-hooks] ${redact(message)}`),
  };
  const runtime = new HookRuntime({
    sources: discovery.sources,
    options: parsed,
    host,
    warnings,
    unsupportedEvents: discovery.unsupportedEvents,
    unsupportedHandlers: discovery.unsupportedHandlers,
  });
  const codexEnabled = runtime.hasDialect("codex");
  await runtime.prefetchTrust();
  const sessions = new Map<string, Tracked>();

  const tracked = (sessionID: string): Tracked => {
    const current = sessions.get(sessionID);
    if (current !== undefined) return current;
    const created: Tracked = { started: false, context: new SessionContext(), skills: new Set() };
    sessions.set(sessionID, created);
    return created;
  };

  const scopeFor = (sessionID: string): RunScope => {
    const current = tracked(sessionID);
    return {
      sessionID,
      agent: current.agent,
      permissionMode: current.agent === "plan" ? "plan" : "default",
      activeSkills: current.skills,
    };
  };

  const toolPayloads = (
    eventName: "PreToolUse" | "PostToolUse",
    sessionID: string,
    calls: readonly ClaudeToolCall[],
    { callID, cwd }: { callID: string; cwd: string },
    extra: (call: ClaudeToolCall) => Record<string, unknown> = () => ({})
  ): Record<string, unknown>[] => {
    const current = tracked(sessionID);
    const scope = scopeFor(sessionID);
    return calls.map((call) =>
      withAgent(
        {
          ...toolPayload(eventName, scope, cwd, call.name, call.input, callID),
          ...extra(call),
        },
        current.parentID === undefined ? undefined : sessionID,
        current.agent
      )
    );
  };

  /** Run the SessionStart hooks of a session that made a request without a prompt. */
  const startSession = (sessionID: string) => {
    const sessionScope = scopeFor(sessionID);
    const startPayload = sessionStartPayload("SessionStart", sessionScope, directory, "startup");
    return runHooks(
      runtime,
      "SessionStart",
      { claude: startPayload, codex: startPayload },
      sessionScope
    );
  };

  const hooks: V1Hooks = {
    "chat.message": async (event, output) => {
      const textPart = [...output.parts].reverse().find((part) => part.type === "text");
      if (textPart === undefined) return;
      const text = typeof textPart.text === "string" ? textPart.text : "";
      if (text.length === 0 || typeof event.sessionID !== "string") return;
      runtime.noteTurn(event.sessionID);
      const current = tracked(event.sessionID);
      if (typeof event.agent === "string") current.agent = event.agent;
      const contexts: string[] = [];
      if (!current.started) {
        current.started = true;
        const sessionScope = scopeFor(event.sessionID);
        const startPayload = sessionStartPayload(
          "SessionStart",
          sessionScope,
          directory,
          "startup"
        );
        const started = await runHooks(
          runtime,
          "SessionStart",
          { claude: startPayload, codex: startPayload },
          sessionScope
        );
        for (const message of started.decision.systemMessages) host.status?.(message);
        if (started.decision.stop) {
          throw new Error(started.decision.stopReason ?? "stopped by hook");
        }
        contexts.push(...started.decision.additionalContext);
      }
      const promptScope = scopeFor(event.sessionID);
      const promptBody = promptPayload("UserPromptSubmit", promptScope, directory, text);
      const result = await runHooks(
        runtime,
        "UserPromptSubmit",
        { claude: promptBody, codex: promptBody },
        promptScope
      );
      for (const message of result.decision.systemMessages) host.status?.(message);
      if (result.decision.stop || result.decision.blocked) {
        throw new Error(result.decision.stopReason ?? result.decision.reason ?? "blocked by hook");
      }
      contexts.push(...result.decision.additionalContext);
      if (contexts.length > 0) {
        textPart.text = `${contextBlock(contexts.join("\n\n"))}\n\n${text}`;
      }
    },

    "tool.execute.before": async (event, output) => {
      if (typeof event.sessionID !== "string") return;
      runtime.noteActivity(event.sessionID);
      const current = tracked(event.sessionID);
      if (event.tool === "skill") {
        const skillID = stringField(output.args, "name") ?? stringField(output.args, "id");
        if (skillID !== undefined) current.skills.add(skillID);
      }
      const claudeName = claudeToolName(event.tool);
      const calls = claudeToolCalls(
        event.tool,
        output.args,
        "v1",
        [],
        runtime.hasEvent("PreToolUse") ? { directory, home } : undefined
      );
      const codexName = codexEnabled ? codexToolName(event.tool) : "";
      const codexInput = codexEnabled ? codexToolInput(event.tool, output.args, "v1") : {};
      const toolScope = scopeFor(event.sessionID);
      const cwd = toolCwd(event.tool, output.args, { directory, home, dialect: "v1" });
      const result = await runToolHooks(
        runtime,
        "PreToolUse",
        toolPayloads("PreToolUse", event.sessionID, calls, { callID: event.callID, cwd }),
        codexEnabled
          ? toolPayload("PreToolUse", toolScope, cwd, codexName, codexInput, event.callID)
          : undefined,
        toolScope
      );
      for (const message of result.decision.systemMessages) host.status?.(message);
      const reason = result.decision.stopReason ?? result.decision.reason ?? "blocked by hook";
      if (
        result.decision.blocked ||
        result.decision.permission === "deny" ||
        result.decision.permission === "ask" ||
        result.decision.stop
      ) {
        throw new Error(reason);
      }
      if (result.decision.updatedInput !== undefined) {
        const updated =
          result.decision.updatedInputDialect === "codex"
            ? codexUpdatedInput(codexName, result.decision.updatedInput, output.args)
            : opencodeToolInput(
                event.tool,
                claudeName,
                result.decision.updatedInput,
                output.args,
                "v1",
                calls[0]?.input.file_path
              );
        if (updated !== undefined && typeof output.args === "object" && output.args !== null) {
          // V1 retains the original args object, so mutate it instead of
          // replacing the reference.
          Object.assign(output.args, updated);
        } else if (updated === undefined) {
          host.status?.(
            `ignored updatedInput for unsupported tool ${
              result.decision.updatedInputDialect === "codex" ? codexName : claudeName
            }`
          );
        }
      }
    },

    "tool.execute.after": async (event, output) => {
      if (typeof event.sessionID !== "string") return;
      runtime.noteActivity(event.sessionID);
      const claudeName = claudeToolName(event.tool);
      const calls = claudeToolCalls(
        event.tool,
        event.args,
        "v1",
        [],
        runtime.hasEvent("PostToolUse") ? { directory, home } : undefined
      );
      const codexName = codexEnabled ? codexToolName(event.tool) : "";
      const codexInput = codexEnabled ? codexToolInput(event.tool, event.args, "v1") : {};
      const toolScope = scopeFor(event.sessionID);
      const cwd = toolCwd(event.tool, event.args, { directory, home, dialect: "v1" });
      const result = await runToolHooks(
        runtime,
        "PostToolUse",
        toolPayloads(
          "PostToolUse",
          event.sessionID,
          calls,
          { callID: event.callID, cwd },
          (call) => ({
            tool_response: claudeToolResponse(call.name, call.input, output.output),
          })
        ),
        codexEnabled
          ? {
              ...toolPayload("PostToolUse", toolScope, cwd, codexName, codexInput, event.callID),
              tool_response: output.output,
            }
          : undefined,
        toolScope
      );
      for (const message of result.decision.systemMessages) host.status?.(message);
      if (result.decision.stop) {
        void plugin.client?.session
          ?.abort({ path: { id: event.sessionID } })
          .catch(() => undefined);
        output.output = result.decision.stopReason ?? result.decision.reason ?? "stopped by hook";
        return;
      }
      const replacement =
        claudeName.startsWith("mcp__") && result.decision.updatedMCPToolOutput !== undefined
          ? result.decision.updatedMCPToolOutput
          : result.decision.updatedToolOutput;
      if (replacement !== undefined) output.output = renderToolOutput(replacement);
      if (result.decision.blocked) {
        const reason = result.decision.reason ?? "blocked by hook";
        // Claude appends the reason next to the output; Codex replaces it.
        output.output =
          result.decision.replaceOnBlock === true
            ? reason
            : `${output.output}\n\n${contextBlock(`PostToolUse hook feedback: ${reason}`)}`;
      }
      if (result.decision.additionalContext.length > 0) {
        output.output = `${output.output}\n\n${contextBlock(result.decision.additionalContext.join("\n\n"))}`;
      }
    },

    "experimental.chat.system.transform": async (event, output) => {
      if (typeof event.sessionID !== "string") return;
      const current = tracked(event.sessionID);
      const addContext = (parts: readonly string[]) => {
        const context = parts.join("\n\n");
        if (context.length > 0) output.system.push(contextBlock(context));
      };
      const starting = current.started ? undefined : startSession(event.sessionID);
      if (starting !== undefined) {
        current.started = true;
        // Requests can overlap (a title and the first turn), so all wait for this run.
        current.context.startup(
          starting.then(({ decision }) => (decision.stop ? [] : decision.additionalContext))
        );
      }
      for (const context of await current.context.current()) addContext(context);
      const result = await starting;
      if (result === undefined) return;
      for (const message of result.decision.systemMessages) host.status?.(message);
      if (result.decision.stop) {
        throw new Error(result.decision.stopReason ?? "stopped by hook");
      }
    },

    "experimental.session.compacting": async (event, output) => {
      if (typeof event.sessionID !== "string") return;
      const compactScope = scopeFor(event.sessionID);
      const compactBody = compactPayload("PreCompact", compactScope, directory, "auto");
      const result = await runHooks(
        runtime,
        "PreCompact",
        { claude: compactBody, codex: compactBody },
        compactScope
      );
      for (const message of result.decision.systemMessages) host.status?.(message);
      const instructions = [
        ...result.decision.customInstructions,
        ...result.decision.additionalContext,
      ].join("\n\n");
      if (instructions.length > 0) output.context.push(contextBlock(instructions));
    },

    event: async ({ event }) => {
      const data = object(event.properties);
      const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined;
      const info = object(data.info);
      const id = sessionID ?? (typeof info.id === "string" ? info.id : undefined);
      if (event.type === "session.created") {
        if (id === undefined) return;
        const current = tracked(id);
        current.parentID = typeof info.parentID === "string" ? info.parentID : undefined;
        if (typeof info.agent === "string") current.agent = info.agent;
        if (current.parentID !== undefined) {
          const subagentScope = scopeFor(id);
          const payload = subagentPayload(
            "SubagentStart",
            subagentScope,
            directory,
            id,
            current.agent ?? "general"
          );
          await runHooks(
            runtime,
            "SubagentStart",
            { claude: payload, codex: payload },
            subagentScope
          );
        }
        return;
      }
      if (id === undefined) return;
      if (event.type === "session.idle") {
        const current = tracked(id);
        if (!current.started) return;
        const isChild = current.parentID !== undefined;
        const eventName = isChild ? "SubagentStop" : "Stop";
        const stopScope = scopeFor(id);
        const payload = isChild
          ? subagentPayload(eventName, stopScope, directory, id, current.agent ?? "general")
          : stopPayload(eventName, stopScope, directory, false);
        const result = await runHooks(
          runtime,
          eventName,
          { claude: payload, codex: payload },
          stopScope
        );
        if (result.decision.blocked || result.decision.stop) {
          host.status?.(`a ${eventName} hook blocked this turn; V1 cannot continue automatically`);
        }
        return;
      }
      if (event.type === "session.deleted") {
        const endScope = scopeFor(id);
        const payload = sessionEndPayload("SessionEnd", endScope, directory, "other");
        await runHooks(runtime, "SessionEnd", { claude: payload, codex: payload }, endScope);
        sessions.delete(id);
        runtime.forgetSession(id);
        return;
      }
      if (event.type === "message.updated") {
        // The summary of a compaction. `session.compacted` does not name it.
        if (info.role === "assistant" && info.summary === true) {
          tracked(id).summaryID = stringField(info, "id");
        }
        return;
      }
      if (event.type === "message.removed") {
        const removed = stringField(data, "messageID");
        if (removed !== undefined) tracked(id).context.removed(removed);
        return;
      }
      if (event.type === "session.compacted") {
        const compactScope = scopeFor(id);
        const compacted = compactPayload("PostCompact", compactScope, directory, "auto");
        const observed = runHooks(
          runtime,
          "PostCompact",
          { claude: compacted, codex: compacted },
          compactScope
        );
        const compactStart = sessionStartPayload(
          "SessionStart",
          compactScope,
          directory,
          "compact"
        );
        // Claude re-injects this context after a compaction. The system transform
        // adds it to every request until the next one. OpenCode does not wait for
        // this event, so store the run now: the next request waits for it.
        const run = runHooks(
          runtime,
          "SessionStart",
          { claude: compactStart, codex: compactStart },
          compactScope
        ).then((started) => {
          for (const message of started.decision.systemMessages) host.status?.(message);
          return started.decision.additionalContext;
        });
        const current = tracked(id);
        current.context.compacted(run, current.summaryID);
        current.summaryID = undefined;
        await Promise.all([observed, run]);
        return;
      }
      if (event.type === "session.error") {
        const error = object(data.error);
        await runtime.run(
          "StopFailure",
          stopFailurePayload(scopeFor(id), directory, error),
          scopeFor(id)
        );
        return;
      }
      if (event.type === "permission.updated") {
        await runtime.run(
          "Notification",
          notificationPayload(
            "Notification",
            scopeFor(id),
            directory,
            "permission_prompt",
            String(data.title ?? "Permission requested")
          ),
          scopeFor(id)
        );
      }
    },
  };

  hooks.dispose = async () => {
    runtime.dispose();
  };

  return hooks;
}
