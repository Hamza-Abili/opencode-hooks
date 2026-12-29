import { homedir } from "node:os";
import { BackgroundContext } from "./background-context.ts";
import { runHooks, runToolHooks } from "./bridge.ts";
import { parseOptions } from "./options.ts";
import {
  compactPayload,
  notificationPayload,
  permissionRequestPayload,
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
import { discover } from "./sources.ts";
import {
  DOCTOR_COMMAND,
  STATUS_TOOL_DESCRIPTION,
  STATUS_TOOL_INPUT,
  STATUS_TOOL_NAME,
  statusTool,
} from "./tool.ts";
import {
  type ClaudeToolCall,
  claudeToolCalls,
  claudeToolName,
  claudeToolResponse,
  codexToolInput,
  codexToolName,
  codexUpdatedInput,
  hasFixedHookName,
  opencodeToolInput,
  renderToolOutput,
  toolCwd,
  toolResponsePreview,
} from "./tools.ts";
import type { AdapterEnvironment, Host, ModelRef, RunScope, SkillLike } from "./types.ts";
import { redact } from "./util.ts";
import { compactTrigger, eventMessageID, V2SessionContext } from "./v2-compaction.ts";

type Json = Record<string, unknown>;

interface Disposable {
  dispose(): Promise<void> | void;
}

interface V2Context {
  readonly app?: { readonly version?: string };
  readonly location?: { readonly directory?: string; readonly workspaceID?: string };
  readonly options?: unknown;
  readonly skill?: { list(): Promise<unknown> };
  readonly mcp?: { list(): Promise<unknown> };
  readonly permission?: {
    assert(input: Json): Promise<void>;
    hook?(name: "evaluate", callback: (event: Json) => Promise<void> | void): Promise<Disposable>;
  };
  readonly experimental?: { generate?: { text(input: Json): Promise<{ text: string }> } };
  readonly generate?: { text(input: Json): Promise<{ text: string }> };
  readonly model?: { default(): Promise<unknown> };
  readonly session: {
    hook(
      name: string,
      callback: (event: Json) => Promise<void> | void,
      options?: Json
    ): Promise<Disposable>;
    get(input: { sessionID: string }): Promise<{
      parentID?: string;
      agent?: string;
      outcome?: unknown;
      fork?: unknown;
      metadata?: Json;
    }>;
    context?(input: { sessionID: string }): Promise<unknown>;
    synthetic(input: { sessionID: string; text: string; resume?: boolean }): Promise<unknown>;
    interrupt(input: { sessionID: string; resume?: boolean }): Promise<unknown>;
    prompt(input: Json): Promise<unknown>;
  };
  readonly tool?: {
    transform(callback: (editor: { add(tool: Json): void }) => void): Promise<Disposable>;
    list?(): Promise<readonly Json[]>;
    hook?(name: string, callback: (event: Json) => Promise<void> | void): Promise<Disposable>;
  };
  readonly command?: {
    transform(callback: (editor: { add(command: Json): void }) => void): Promise<Disposable>;
  };
  readonly event?: {
    subscribe(input: {
      types?: readonly string[];
      signal?: AbortSignal;
    }): AsyncIterable<{ id?: string; type: string; data?: Json }>;
  };
}

interface Tracked {
  agent?: string;
  parentID?: string;
  started: boolean;
  stopActive: boolean;
  skills: Set<string>;
  /** Text of the last Stop continuation we injected; not a user prompt. */
  synthetic?: string;
  /** SessionStart context for the system prompt. */
  readonly context: V2SessionContext;
  readonly background: BackgroundContext;
}

interface PendingPermission {
  readonly sessionID: string;
  readonly calls: readonly ClaudeToolCall[];
  readonly cwd: string;
  readonly at: number;
}

/**
 * A tool permission ask follows `execute.before`, so the PreToolUse payload is
 * the only place that still knows the tool name and arguments. Keep a bounded,
 * short-lived cache keyed by the permission source identity.
 */
const PERMISSION_CACHE_LIMIT = 512;
const PERMISSION_CACHE_TTL_MS = 10 * 60 * 1000;

function object(value: unknown): Json {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Json)
    : {};
}

function stringField(value: unknown, key: string): string | undefined {
  const field = object(value)[key];
  return typeof field === "string" ? field : undefined;
}

function mcpServers(value: unknown): string[] {
  const data = Array.isArray(value)
    ? value
    : Array.isArray(object(value).data)
      ? (object(value).data as unknown[])
      : [];
  return data
    .map((entry) => (typeof entry === "string" ? entry : stringField(entry, "name")))
    .filter((entry): entry is string => entry !== undefined);
}

function skillList(value: unknown): readonly SkillLike[] {
  const data = Array.isArray(value) ? value : object(value).data;
  return Array.isArray(data) ? (data as SkillLike[]) : [];
}

async function toolFailure(message: string): Promise<Error> {
  try {
    const specifier = "@opencode/plugin";
    const module = (await import(specifier)) as {
      Tool?: { Error?: new (input: { message: string }) => Error };
    };
    if (module.Tool?.Error !== undefined) return new module.Tool.Error({ message });
  } catch {
    // V1, or the authoring package is not resolvable at runtime.
  }
  const error = new Error(message);
  error.name = "Tool.Error";
  return error;
}

function contextBlock(text: string): string {
  return `<claude-hooks-context>\n${text}\n</claude-hooks-context>`;
}

/**
 * V2 adapter: translate OpenCode session/tool/shell events into Claude hook
 * executions. Every registration is disposed on unload.
 */
function debug(...values: unknown[]): void {
  if (process.env.OPENCODE_HOOKS_DEBUG === "1" || process.env.OPENCODE_CLAUDE_HOOKS_DEBUG === "1") {
    console.error("[opencode-hooks:debug]", ...values);
  }
}

export async function setup(
  input: unknown,
  environment: AdapterEnvironment = {}
): Promise<() => Promise<void>> {
  const ctx = input as V2Context;
  const directory = ctx.location?.directory ?? process.cwd();
  const home = environment.home ?? homedir();
  const options = parseOptions(ctx.options, directory, home);
  debug("setup", directory);
  const skills = ctx.skill === undefined ? [] : skillList(await ctx.skill.list());
  debug("skills", skills.length);
  const discovery = await discover({ directory, home, options, skills, env: process.env });

  const generate = ctx.experimental?.generate?.text ?? ctx.generate?.text;
  const modelDefault = ctx.model;
  const permission = ctx.permission;
  const host: Host = {
    directory,
    home,
    env: process.env,
    generateText:
      generate === undefined
        ? undefined
        : async ({ model, prompt }) => {
            // experimental.generate.text has no cancellation signal; the
            // runtime enforces the timeout by racing the call.
            const result = await generate({
              model: { providerID: model.providerID, id: model.modelID },
              prompt,
            });
            return result.text;
          },
    defaultModel:
      modelDefault === undefined
        ? undefined
        : async (): Promise<ModelRef | undefined> => {
            const info = await modelDefault.default();
            const providerID = stringField(info, "providerID");
            const id = stringField(info, "id") ?? stringField(info, "modelID");
            return providerID !== undefined && id !== undefined
              ? { providerID, modelID: id }
              : undefined;
          },
    assertTrust:
      permission === undefined
        ? undefined
        : async ({ sessionID, fingerprint, summary, details, message }) => {
            if (sessionID === undefined) return false;
            try {
              await permission.assert({
                sessionID,
                action: "claude_hook",
                resources: [fingerprint.slice(0, 16)],
                save: [],
                metadata: { source: summary, command: details ?? summary, fingerprint, message },
              });
              return true;
            } catch {
              return false;
            }
          },
    status: (message) => console.error(`[opencode-hooks] ${redact(message)}`),
  };

  const runtime = new HookRuntime({
    sources: discovery.sources,
    options,
    host,
    warnings: discovery.warnings,
    unsupportedEvents: discovery.unsupportedEvents,
    unsupportedHandlers: discovery.unsupportedHandlers,
  });
  const codexEnabled = runtime.hasDialect("codex");

  debug("sources", discovery.sources.length, "trust", options.trust);
  await runtime.prefetchTrust();

  const status = (message: string) => host.status?.(message);
  const hasHooks = (event: "PreCompact" | "SessionStart") =>
    runtime.hasEvent(event) || runtime.hasEvent(event, "codex");
  const disposables: Disposable[] = [];
  const controller = new AbortController();
  const sessions = new Map<string, Tracked>();

  const now = () => host.now?.() ?? Date.now(); // allow-direct-time: fallback without a host clock
  const tracked = (sessionID: string): Tracked => {
    const current = sessions.get(sessionID);
    if (current !== undefined) return current;
    const context = new V2SessionContext({
      now,
      status,
      read: () => readSession(sessionID),
      run: () => {
        const run = startSession(sessionID, created, "compact").then(({ decision }) => {
          for (const message of decision.systemMessages) host.status?.(message);
          return decision.additionalContext;
        });
        quiet(run);
        return run;
      },
    });
    const background = new BackgroundContext({
      recipient: async () => {
        const info = await ctx.session.get({ sessionID });
        if (info.parentID !== undefined) return "subagent";
        return info.metadata?.homeMemoryMaintenance === true ? "maintenance" : "ordinary";
      },
      isCurrent: () => !controller.signal.aborted && sessions.get(sessionID) === created,
      leave: (text, resume) =>
        ctx.session.synthetic({ sessionID, text: contextBlock(text), resume }),
      countWake: (events) => {
        const counted = runtime.countWake(sessionID, events);
        if (counted.includes("Stop")) created.stopActive = true;
        return counted.length > 0;
      },
      status,
    });
    const created: Tracked = {
      started: false,
      context,
      background,
      stopActive: false,
      skills: new Set(),
    };
    sessions.set(sessionID, created);
    return created;
  };

  /**
   * MCP servers a tool call can belong to, spelled as in OpenCode's tool names.
   * Read per call: OpenCode's list is still empty while plugins are set up.
   * If it cannot be read, the call fails rather than skip an `mcp__` guard.
   */
  const toolServers = async (event: Json): Promise<string[]> => {
    const tool = stringField(event, "tool") ?? "";
    // Code mode calls can come without tool info, and may spell `server_tool` as
    // `server.tool`. Failing a lookup, the dot or else only the prefix tells the server.
    const registered = (entry: Json): boolean =>
      entry.id === tool || [stringField(entry.options, "namespace"), entry.name].join(".") === tool;
    const info =
      event.info ??
      (await ctx.tool?.list?.())?.find(registered) ??
      (tool.includes(".")
        ? { options: { namespace: tool.slice(0, tool.lastIndexOf(".")) } }
        : undefined);
    const hasInfo = info !== undefined;
    const toolOptions = object(info).options;
    // OpenCode's own browser tools share the namespace of an MCP server called
    // `browser`, but name a permission, which MCP tools never do.
    if (stringField(toolOptions, "permission") !== undefined) return [];
    const namespace = stringField(toolOptions, "namespace");
    if (ctx.mcp === undefined || (hasInfo && namespace === undefined)) return [];
    const names = mcpServers(await ctx.mcp.list()).map((name) =>
      name.replace(/[^a-zA-Z0-9_-]/g, "_")
    );
    return hasInfo ? names.filter((name) => name === namespace) : names;
  };

  const quiet = (promise: Promise<unknown>): void => {
    void promise.catch((error) => debug("hook run failed", error));
  };

  /** Claude tool payloads for one OpenCode call, with subagent fields. */
  const toolPayloads = (
    eventName: "PreToolUse" | "PostToolUse" | "PostToolUseFailure",
    scope: RunScope,
    calls: readonly ClaudeToolCall[],
    { callID, cwd, parentID }: { callID: string; cwd: string; parentID?: string },
    extra: (call: ClaudeToolCall) => Record<string, unknown> = () => ({})
  ): Record<string, unknown>[] => {
    return calls.map((call) =>
      withAgent(
        {
          ...toolPayload(eventName, scope, cwd, call.name, call.input, callID),
          ...extra(call),
        },
        parentID === undefined ? undefined : scope.sessionID,
        scope.agent
      )
    );
  };

  // After a wait, use the session that received the callback, even if its ID was reused.
  const scopeFor = (sessionID: string, current = tracked(sessionID)): RunScope => {
    return {
      sessionID,
      agent: current.agent,
      permissionMode: current.agent === "plan" ? "plan" : "default",
      activeSkills: current.skills,
      deliverContext: (text, wake) => {
        // An imported session can reuse the ID while a command is running.
        if (sessions.get(sessionID) === current) void current.background.add({ text, wake });
      },
    };
  };

  const pendingPermissions = new Map<string, PendingPermission>();
  const permissionKey = (sessionID: string, messageID: unknown, id: unknown): string =>
    `${sessionID}\u0000${typeof messageID === "string" ? messageID : ""}\u0000${
      typeof id === "string" ? id : ""
    }`;

  const prunePermissions = (now: number): void => {
    for (const [key, entry] of pendingPermissions) {
      if (now - entry.at > PERMISSION_CACHE_TTL_MS) pendingPermissions.delete(key);
    }
    while (pendingPermissions.size > PERMISSION_CACHE_LIMIT) {
      const oldest = pendingPermissions.keys().next().value;
      if (oldest === undefined) break;
      pendingPermissions.delete(oldest);
    }
  };

  if (permission?.hook !== undefined) {
    disposables.push(
      await permission.hook("evaluate", async (event) => {
        if (event.action === "claude_hook") {
          if (event.effect !== "deny") event.effect = "ask";
          return;
        }
        if (event.effect !== "ask" || !runtime.hasEvent("PermissionRequest")) return;
        const source = object(event.source);
        if (source.type !== "tool") return;
        const sessionID = typeof event.sessionID === "string" ? event.sessionID : "";
        if (sessionID.length === 0) return;
        const key = permissionKey(sessionID, source.messageID, source.id);
        const pending = pendingPermissions.get(key);
        if (pending === undefined) return;

        const scope = scopeFor(sessionID);
        const current = tracked(sessionID);
        const result = await runToolHooks(
          runtime,
          "PermissionRequest",
          pending.calls.map((call) =>
            withAgent(
              permissionRequestPayload(
                "PermissionRequest",
                scope,
                pending.cwd,
                call.name,
                call.input
              ),
              current.parentID === undefined ? undefined : sessionID,
              current.agent
            )
          ),
          undefined,
          scope
        );
        for (const message of result.decision.systemMessages) host.status?.(message);
        if (result.decision.updatedInput !== undefined) {
          host.status?.(
            "PermissionRequest updatedInput was ignored: OpenCode has already fixed the tool input"
          );
        }
        if (result.decision.updatedPermissions !== undefined) {
          host.status?.(
            "PermissionRequest updatedPermissions was ignored: OpenCode has no permission-update API"
          );
        }
        if (result.decision.permission === "deny" || result.decision.blocked) {
          event.effect = "deny";
          event.message = result.decision.reason ?? "denied by PermissionRequest hook";
          pendingPermissions.delete(key);
          if (result.decision.permissionInterrupt === true || result.decision.stop) {
            quiet(ctx.session.interrupt({ sessionID, resume: false }));
          }
          return;
        }
        if (result.decision.permission === "allow") event.effect = "allow";
        if (result.decision.stop) {
          quiet(ctx.session.interrupt({ sessionID, resume: false }));
        }
      })
    );
  }

  const register = async (
    name: string,
    callback: (event: Json) => Promise<void> | void
  ): Promise<void> => {
    disposables.push(await ctx.session.hook(name, callback));
  };

  const registerTool = async (
    name: string,
    callback: (event: Json) => Promise<void> | void
  ): Promise<void> => {
    if (ctx.tool?.hook === undefined) return;
    disposables.push(await ctx.tool.hook(name, callback));
  };

  // UserPromptSubmit ---------------------------------------------------------
  await register("prompt", async (event) => {
    debug("prompt hook", event.sessionID);
    const prompt = object(event.prompt);
    const text = typeof prompt.text === "string" ? prompt.text : "";
    const sessionID = typeof event.sessionID === "string" ? event.sessionID : "";
    if (sessionID.length === 0) return;
    const current = tracked(sessionID);
    if (current.synthetic !== undefined && text === current.synthetic) {
      // Our own Stop continuation re-entering the prompt hook: not a user
      // prompt, so keep stop_hook_active and the per-turn loop counter.
      current.synthetic = undefined;
      return;
    }
    current.synthetic = undefined;
    // OpenCode marks scheduled prompts with schedule or automation, depending on version.
    const { sessionOrigin, schedule, automation } = object(event.metadata);
    const typed = (sessionOrigin ?? automation ?? schedule) === undefined;
    if (runtime.noteTurn(sessionID, { typed })) {
      current.stopActive = false;
    }
    // The hooks below need text. An image-only prompt also resets the counters.
    if (text.length === 0) return;
    const contexts: string[] = [];
    if (!current.started) {
      current.started = true;
      const started = await startSession(sessionID, current);
      for (const message of started.decision.systemMessages) host.status?.(message);
      if (started.decision.stop) {
        throw new Error(started.decision.stopReason ?? "stopped by hook");
      }
      contexts.push(...started.decision.additionalContext);
    }
    const promptScope = scopeFor(sessionID, current);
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
      prompt.text = `${contextBlock(contexts.join("\n\n"))}\n\n${text}`;
    }
  });

  // PreToolUse ---------------------------------------------------------------
  await registerTool("execute.before", async (event) => {
    debug("pre hook", event.tool);
    const sessionID = typeof event.sessionID === "string" ? event.sessionID : "";
    if (sessionID.length === 0) return;
    const current = tracked(sessionID);
    runtime.noteActivity(sessionID);
    const tool = typeof event.tool === "string" ? event.tool : "";
    if (tool === "skill") {
      const skillID = stringField(event.input, "name") ?? stringField(event.input, "id");
      if (skillID !== undefined) current.skills.add(skillID);
    }
    // Only a hook can act on the name, and a fixed hook name never depends on the
    // servers, so neither case reads a list that could fail the call.
    const servers =
      !hasFixedHookName(tool) &&
      (runtime.hasEvent("PreToolUse") ||
        runtime.hasEvent("PreToolUse", "codex") ||
        runtime.hasEvent("PermissionRequest"))
        ? await toolServers(event)
        : [];
    const claudeName = claudeToolName(tool, servers);
    const calls = claudeToolCalls(tool, event.input, "v2", servers, { directory, home });
    const codexName = codexEnabled ? codexToolName(tool, servers) : "";
    const codexInput = codexEnabled ? codexToolInput(tool, event.input) : {};
    const toolScope = scopeFor(sessionID, current);
    const callID = String(event.id ?? "");
    const cwd = toolCwd(tool, event.input, { directory, home, dialect: "v2" });
    const result = await runToolHooks(
      runtime,
      "PreToolUse",
      toolPayloads("PreToolUse", toolScope, calls, { callID, cwd, parentID: current.parentID }),
      codexEnabled
        ? toolPayload("PreToolUse", toolScope, cwd, codexName, codexInput, callID)
        : undefined,
      toolScope
    );
    debug("pre decision", result.decision.permission, result.decision.blocked);
    for (const message of result.decision.systemMessages) host.status?.(message);
    const reason = result.decision.stopReason ?? result.decision.reason ?? "blocked by hook";
    if (result.decision.blocked || result.decision.permission === "deny" || result.decision.stop) {
      throw await toolFailure(reason);
    }
    if (result.decision.permission === "ask") {
      if (ctx.permission === undefined) throw await toolFailure(reason);
      try {
        await ctx.permission.assert({
          sessionID,
          agent: event.agent,
          action: "claude_hook",
          resources: [claudeName],
          save: [],
          source: { type: "tool", messageID: event.messageID, id: event.id },
          metadata: { hook: "PreToolUse", tool: claudeName, message: reason },
        });
      } catch {
        throw await toolFailure(reason);
      }
    }
    if (result.decision.updatedInput !== undefined) {
      const updated =
        result.decision.updatedInputDialect === "codex"
          ? codexUpdatedInput(codexName, result.decision.updatedInput, event.input)
          : opencodeToolInput(
              tool,
              claudeName,
              result.decision.updatedInput,
              event.input,
              "v2",
              calls[0]?.input.file_path
            );
      if (updated !== undefined) event.input = updated;
      else
        host.status?.(
          `ignored updatedInput for unsupported tool ${
            result.decision.updatedInputDialect === "codex" ? codexName : claudeName
          }`
        );
    }
    if (runtime.hasEvent("PermissionRequest")) {
      const messageID = event.messageID;
      const callID = event.id;
      if (typeof messageID === "string" && typeof callID === "string") {
        const now = Date.now();
        pendingPermissions.set(permissionKey(sessionID, messageID, callID), {
          sessionID,
          calls: claudeToolCalls(tool, event.input, "v2", servers, { directory, home }),
          cwd,
          at: now,
        });
        prunePermissions(now);
      }
    }
  });

  // PostToolUse / PostToolUseFailure ----------------------------------------
  await registerTool("execute.after", async (event) => {
    const sessionID = typeof event.sessionID === "string" ? event.sessionID : "";
    if (sessionID.length === 0) return;
    if (typeof event.messageID === "string" && typeof event.id === "string") {
      pendingPermissions.delete(permissionKey(sessionID, event.messageID, event.id));
    }
    runtime.noteActivity(sessionID);
    const tool = typeof event.tool === "string" ? event.tool : "";
    const current = tracked(sessionID);
    // The call has already run. On V2 a rejected after hook marks it failed or fails
    // the step, so a list that cannot be read keeps OpenCode's own name instead.
    const servers =
      !hasFixedHookName(tool) &&
      (runtime.hasEvent("PostToolUse") ||
        runtime.hasEvent("PostToolUseFailure") ||
        runtime.hasEvent("PostToolUse", "codex"))
        ? await toolServers(event).catch(() => {
            host.status?.(`could not read the MCP servers; ${tool} keeps its OpenCode name`);
            return [];
          })
        : [];
    const claudeName = claudeToolName(tool, servers);
    const calls = claudeToolCalls(tool, event.input, "v2", servers, { directory, home });
    const codexName = codexEnabled ? codexToolName(tool, servers) : "";
    const codexInput = codexEnabled ? codexToolInput(tool, event.input) : {};
    const completed = event.status === "completed";
    const eventName = completed ? "PostToolUse" : "PostToolUseFailure";
    const content = object(event.result).content;
    const response = completed
      ? toolResponsePreview(content)
      : (stringField(event.error, "message") ?? "tool failed");
    const toolScope = scopeFor(sessionID, current);
    const callID = String(event.id ?? "");
    const cwd = toolCwd(tool, event.input, { directory, home, dialect: "v2" });
    const result = await runToolHooks(
      runtime,
      { "claude-code": eventName, codex: "PostToolUse" },
      toolPayloads(
        eventName,
        toolScope,
        calls,
        { callID, cwd, parentID: current.parentID },
        (call) =>
          completed
            ? { tool_response: claudeToolResponse(call.name, call.input, content) }
            : { tool_response: response, error: response }
      ),
      codexEnabled
        ? {
            ...toolPayload("PostToolUse", toolScope, cwd, codexName, codexInput, callID),
            tool_response: response,
          }
        : undefined,
      toolScope
    );
    for (const message of result.decision.systemMessages) host.status?.(message);
    if (result.decision.stop) {
      await ctx.session.interrupt({ sessionID, resume: false }).catch(() => undefined);
    }
    if (!completed) {
      if (result.decision.blocked) {
        // Keep the Tool.Error instance: the V2 core yields it as an Effect
        // error, so replacing it with a plain object breaks the contract.
        const error = object(event.error);
        const current = stringField(error, "message");
        const reason = result.decision.reason ?? "blocked by hook";
        error.message = current === undefined ? reason : `${current}\n\n${reason}`;
        event.error = error;
      }
      return;
    }
    if (result.decision.stop) {
      event.result = {
        content: result.decision.stopReason ?? result.decision.reason ?? "stopped by hook",
      };
      return;
    }
    const replacement =
      claudeName.startsWith("mcp__") && result.decision.updatedMCPToolOutput !== undefined
        ? result.decision.updatedMCPToolOutput
        : result.decision.updatedToolOutput;
    if (replacement !== undefined) {
      event.result = { ...object(event.result), content: renderToolOutput(replacement) };
    }
    const append = (text: string): void => {
      const toolResult = object(event.result);
      const current = toolResult.content;
      if (typeof current === "string") toolResult.content = `${current}\n\n${text}`;
      else if (Array.isArray(current)) toolResult.content = [...current, { type: "text", text }];
      else toolResult.content = text;
      event.result = toolResult;
    };
    if (result.decision.blocked) {
      const reason = result.decision.reason ?? "blocked by hook";
      // Claude keeps the tool output and adds the reason next to it; Codex
      // feedback replaces the output.
      if (result.decision.replaceOnBlock === true) {
        event.result = { ...object(event.result), content: reason };
      } else {
        append(contextBlock(`PostToolUse hook feedback: ${reason}`));
      }
    }
    if (result.decision.additionalContext.length > 0) {
      append(contextBlock(result.decision.additionalContext.join("\n\n")));
    }
  });

  // SessionStart context ----------------------------------------------------
  /** Run the SessionStart hooks. After a compaction, Claude injects their context again. */
  async function startSession(sessionID: string, current: Tracked, source?: "compact") {
    const scope = scopeFor(sessionID, current);
    const start = source ?? (await startSource(sessionID));
    const payload = sessionStartPayload("SessionStart", scope, directory, start);
    return runHooks(runtime, "SessionStart", { claude: payload, codex: payload }, scope);
  }

  /** Classify the first SessionStart for this session from the host's records. */
  async function startSource(sessionID: string): Promise<"startup" | "resume" | "fork"> {
    if (!hasHooks("SessionStart")) return "startup";
    let cause = "no message list";
    try {
      const session = await ctx.session.get({ sessionID });
      if (session.outcome) return "resume";
      // A fresh fork inherits replies from its original session.
      if (session.fork) return "fork";
      // A shutdown can leave a reply without a recorded outcome.
      const result = await readSession(sessionID);
      const messages = Array.isArray(result) ? result : object(result).data;
      if (Array.isArray(messages)) {
        return messages.some((message) => stringField(message, "type") === "assistant")
          ? "resume"
          : "startup";
      }
    } catch (error) {
      cause = error instanceof Error ? error.message : String(error);
    }
    status(`SessionStart reports "startup", the session could not be read (${cause})`);
    return "startup";
  }

  /** The messages of a session, from its newest compaction on. */
  async function readSession(sessionID: string): Promise<unknown> {
    return ctx.session.context?.({ sessionID });
  }

  await register("context", async (event) => {
    const sessionID = typeof event.sessionID === "string" ? event.sessionID : "";
    if (sessionID.length === 0) return;
    const current = tracked(sessionID);
    // A primary model request means any pending Stop continuation was delivered (or
    // never re-entered the prompt hook); a later real prompt with the same
    // text must not be mistaken for it.
    current.synthetic = undefined;
    // A turn that began in another folder was not announced to this copy.
    current.background.turnStarted();
    const addContext = (parts: readonly string[]) => {
      const context = parts.join("\n\n");
      if (context.length > 0 && Array.isArray(event.system)) {
        event.system.push({ type: "text", text: contextBlock(context) });
      }
    };
    if (ctx.session.context !== undefined && hasHooks("SessionStart")) {
      await current.context.follow();
    }
    const starting = current.started ? undefined : startSession(sessionID, current);
    if (starting !== undefined) {
      current.started = true;
      // Requests can overlap, so all wait for this run.
      current.context.startup(
        starting.then(({ decision }) => (decision.stop ? [] : decision.additionalContext))
      );
    }
    for (const context of await current.context.current()) addContext(context);
    const result = await starting;
    if (result === undefined) return;
    for (const message of result.decision.systemMessages) host.status?.(message);
    if (result.decision.stop) {
      throw new Error(result.decision.stopReason ?? result.decision.reason ?? "stopped by hook");
    }
  });

  // PreCompact --------------------------------------------------------------
  await register("compaction", async (event) => {
    const sessionID = typeof event.sessionID === "string" ? event.sessionID : "";
    if (sessionID.length === 0) return;
    const current = tracked(sessionID);
    const trigger = hasHooks("PreCompact")
      ? await compactTrigger(() => readSession(sessionID), status)
      : "auto";
    const compactScope = scopeFor(sessionID, current);
    const compactBody = compactPayload("PreCompact", compactScope, directory, trigger);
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
    if (instructions.length > 0 && Array.isArray(event.system)) {
      event.system.push({ type: "text", text: contextBlock(instructions) });
    }
  });

  /** Text of the reply the session just finished, or undefined without one. */
  async function finalReply(sessionID: string): Promise<string | undefined> {
    let result: unknown;
    try {
      result = await ctx.session.context?.({ sessionID });
    } catch {
      return undefined;
    }
    const messages = Array.isArray(result) ? result : object(result).data;
    // Only the newest message counts: an older reply belongs to an earlier turn.
    const last = object(Array.isArray(messages) ? messages.at(-1) : undefined);
    if (last.type !== "assistant" || last.error) return undefined;
    // OpenCode 2.2.1-2.6.7 continue a reply cut off by the output limit instead
    // of going idle; a host that stops there still gets the newest reply.
    if (last.finish !== "stop" && last.finish !== "length") return undefined;
    const text = (Array.isArray(last.content) ? last.content : [])
      .filter((part) => stringField(part, "type") === "text")
      .map((part) => stringField(part, "text") ?? "")
      .filter((part) => part.length > 0)
      .join("\n\n");
    return text.trim().length > 0 ? text : undefined;
  }

  // Stop / SubagentStop -----------------------------------------------------
  await register("experimental.idle", async (event) => {
    const sessionID = typeof event.sessionID === "string" ? event.sessionID : "";
    if (sessionID.length === 0) return;
    const current = sessions.get(sessionID);
    if (current === undefined || !current.started) return;
    // Consume the flag before yielding. An interrupted callback can finish after a later wake.
    const stopActive = current.stopActive;
    current.stopActive = false;
    const info = await ctx.session.get({ sessionID }).catch(() => undefined);
    const parentID = info?.parentID ?? current.parentID;
    const agent = info?.agent ?? current.agent ?? "general";
    const isChild = parentID !== undefined;
    const eventName = isChild ? "SubagentStop" : "Stop";
    // A queued prompt can reset the counters while the Stop hooks are running.
    let ignoreStopBlock: string | undefined;
    if (options.allowAsyncWake && !isChild) {
      if (info === undefined) ignoreStopBlock = "Could not read the session at Stop";
      else if (info.metadata?.homeMemoryMaintenance === true) {
        ignoreStopBlock = "OpenCode is maintaining memory";
      }
    }
    const stopScope = { ...scopeFor(sessionID, current), ignoreStopBlock };
    const payload = isChild
      ? subagentPayload(eventName, stopScope, directory, sessionID, agent)
      : stopPayload(eventName, stopScope, directory, stopActive);
    if (isChild) payload.stop_hook_active = stopActive;
    // Reading the session costs a host call, so do it only when a hook will run.
    if (runtime.hasEvent(eventName) || runtime.hasEvent(eventName, "codex")) {
      const reply = await finalReply(sessionID);
      if (reply !== undefined) payload.last_assistant_message = reply;
    }
    const result = await runHooks(
      runtime,
      eventName,
      { claude: payload, codex: payload },
      stopScope
    );
    for (const message of result.decision.systemMessages) host.status?.(message);
    if (result.decision.stop) return;
    if (result.decision.blocked) {
      current.stopActive = true;
      const text = result.decision.reason ?? "Continue.";
      current.synthetic = text;
      await ctx.session.synthetic({ sessionID, text });
      return;
    }
    if (result.decision.additionalContext.length > 0) {
      current.stopActive = true;
      const text = result.decision.additionalContext.join("\n\n");
      current.synthetic = text;
      await ctx.session.synthetic({ sessionID, text });
      return;
    }
  });

  // Async lifecycle events --------------------------------------------------
  const eventDomain = ctx.event;
  if (eventDomain !== undefined) {
    void (async () => {
      for await (const event of eventDomain.subscribe({
        signal: controller.signal,
        types: [
          "session.created",
          "session.deleted",
          "session.moved",
          "permission.asked",
          "session.compaction.started",
          "session.compaction.ended",
          "session.compaction.failed",
          "session.execution.failed",
          "session.execution.interrupted",
          "session.execution.started",
          "session.execution.succeeded",
          "session.skill.activated",
        ],
      })) {
        const data = object(event.data);
        const sessionID =
          typeof data.sessionID === "string" ? data.sessionID : stringField(data, "id");
        if (sessionID === undefined) continue;
        if (event.type === "session.created") {
          const created = tracked(sessionID);
          created.agent = typeof data.agent === "string" ? data.agent : undefined;
          created.parentID = typeof data.parentID === "string" ? data.parentID : undefined;
          if (created.parentID !== undefined) {
            const subagentScope = scopeFor(sessionID);
            const payload = subagentPayload(
              "SubagentStart",
              subagentScope,
              directory,
              sessionID,
              created.agent ?? "general"
            );
            quiet(
              runHooks(runtime, "SubagentStart", { claude: payload, codex: payload }, subagentScope)
            );
          }
          continue;
        }
        if (event.type === "session.skill.activated") {
          const id =
            typeof data.id === "string"
              ? data.id
              : typeof data.name === "string"
                ? data.name
                : undefined;
          if (id !== undefined) tracked(sessionID).skills.add(id);
          continue;
        }
        if (event.type === "session.deleted") {
          const endScope = scopeFor(sessionID);
          const payload = sessionEndPayload("SessionEnd", endScope, directory, "other");
          quiet(runHooks(runtime, "SessionEnd", { claude: payload, codex: payload }, endScope));
          sessions.delete(sessionID);
          runtime.forgetSession(sessionID);
          continue;
        }
        if (event.type === "session.moved") {
          const moved = sessions.get(sessionID);
          const destination = object(data.location);
          const movedDirectory = destination.directory !== directory;
          const departed = movedDirectory || destination.workspaceID !== ctx.location?.workspaceID;
          // Both locations in a move can refer to the destination if it published the event.
          if (options.allowAsyncWake) runtime.exhaustWakeBudget(sessionID);
          if (moved !== undefined && (options.allowAsyncWake || departed)) {
            // A late Stop callback may have recorded text already consumed elsewhere.
            moved.synthetic = undefined;
          }
          if (departed) void moved?.background.turnEnded(false);
          if (movedDirectory) {
            // If the session comes back, the context can predate the last compaction.
            tracked(sessionID).context.clear();
          }
          continue;
        }
        if (event.type === "permission.asked") {
          quiet(
            runtime.run(
              "Notification",
              notificationPayload(
                "Notification",
                scopeFor(sessionID),
                directory,
                "permission_prompt",
                typeof data.message === "string"
                  ? data.message
                  : `Permission requested: ${String(data.action ?? "tool")}`,
                stringField(data, "title")
              ),
              scopeFor(sessionID)
            )
          );
          continue;
        }
        if (event.type === "session.compaction.started") {
          const id = stringField(data, "inputID") ?? eventMessageID(event.id);
          tracked(sessionID).context.running(id);
          continue;
        }
        if (event.type === "session.compaction.failed") {
          tracked(sessionID).context.running(undefined);
          continue;
        }
        if (event.type === "session.compaction.ended") {
          const compactScope = scopeFor(sessionID);
          const trigger = data.reason === "manual" ? "manual" : "auto";
          const compacted = compactPayload("PostCompact", compactScope, directory, trigger);
          // Claude documents `compact_summary`; Codex has no such field.
          const summarized = {
            ...compacted,
            compact_summary: stringField(data, "text") ?? "",
          };
          quiet(
            runHooks(runtime, "PostCompact", { claude: summarized, codex: compacted }, compactScope)
          );
          quiet(tracked(sessionID).context.ended(event.id));
          continue;
        }
        if (event.type === "session.execution.started") {
          tracked(sessionID).background.turnStarted();
          continue;
        }
        // The other types are the ends of a turn.
        if (event.type === "session.execution.failed") {
          const error = object(data.error);
          quiet(
            runtime.run(
              "StopFailure",
              stopFailurePayload(scopeFor(sessionID), directory, error),
              scopeFor(sessionID)
            )
          );
        }
        const completed = event.type === "session.execution.succeeded";
        // This copy may have loaded after the last model request.
        const ended =
          completed && options.allowAsyncWake ? tracked(sessionID) : sessions.get(sessionID);
        // The continuation of a Stop hook may not have come. The next prompt is not it.
        if (ended !== undefined && !completed) ended.synthetic = undefined;
        void ended?.background.turnEnded(completed);
      }
    })().catch(() => undefined);
  }

  // Doctor command + tool ---------------------------------------------------
  if (ctx.command !== undefined) {
    disposables.push(
      await ctx.command.transform((editor) => {
        editor.add({
          name: DOCTOR_COMMAND.name,
          description: DOCTOR_COMMAND.description,
          execute: async (input: Json) => {
            const prompt = object(input.prompt);
            await ctx.session.prompt({
              ...prompt,
              sessionID: input.sessionID,
              text: DOCTOR_COMMAND.template,
              delivery: input.delivery ?? "queue",
            });
          },
        });
      })
    );
  }
  if (ctx.tool !== undefined) {
    disposables.push(
      await ctx.tool.transform((editor) => {
        editor.add({
          name: STATUS_TOOL_NAME,
          description: STATUS_TOOL_DESCRIPTION,
          input: STATUS_TOOL_INPUT,
          execute: async (toolInput: unknown) => ({
            content: (await statusTool(runtime, toolInput)).content,
          }),
        });
      })
    );
  }

  debug("registered", disposables.length);
  host.status?.(`ready (sources=${discovery.sources.length}, trust=${options.trust})`);

  return async () => {
    controller.abort();
    runtime.dispose();
    for (const disposable of disposables.reverse()) {
      try {
        await disposable.dispose();
      } catch {
        // Unload must not throw.
      }
    }
  };
}
