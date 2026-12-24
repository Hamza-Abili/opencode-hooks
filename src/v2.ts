import { homedir } from "node:os";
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
import { SessionContext } from "./session-context.ts";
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

type Json = Record<string, unknown>;

interface Disposable {
  dispose(): Promise<void> | void;
}

interface V2Context {
  readonly app?: { readonly version?: string };
  readonly location?: { readonly directory?: string };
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
    get(input: { sessionID: string }): Promise<{ parentID?: string; agent?: string }>;
    context?(input: { sessionID: string }): Promise<unknown>;
    synthetic(input: { sessionID: string; text: string }): Promise<unknown>;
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
  readonly context: SessionContext;
  /** Message ID of the compaction that is running. */
  compactionID?: string;
}

/** ID OpenCode gives the message that an event creates. */
function eventMessageID(eventID: string | undefined): string | undefined {
  return eventID?.replace(/^evt_/, "msg_");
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

  const disposables: Disposable[] = [];
  const controller = new AbortController();
  const sessions = new Map<string, Tracked>();

  const tracked = (sessionID: string): Tracked => {
    const current = sessions.get(sessionID);
    if (current !== undefined) return current;
    const created: Tracked = {
      started: false,
      context: new SessionContext(),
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

  const scopeFor = (sessionID: string): RunScope => {
    const current = tracked(sessionID);
    return {
      sessionID,
      agent: current.agent,
      permissionMode: current.agent === "plan" ? "plan" : "default",
      activeSkills: current.skills,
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
    if (text.length === 0) return;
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
    current.stopActive = false;
    runtime.noteTurn(sessionID);
    const contexts: string[] = [];
    if (!current.started) {
      current.started = true;
      const sessionScope = scopeFor(sessionID);
      const startPayload = sessionStartPayload("SessionStart", sessionScope, directory, "startup");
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
    const promptScope = scopeFor(sessionID);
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
    const toolScope = scopeFor(sessionID);
    const callID = String(event.id ?? "");
    const cwd = toolCwd(tool, event.input, { directory, home, dialect: "v2" });
    const result = await runToolHooks(
      runtime,
      "PreToolUse",
      toolPayloads("PreToolUse", sessionID, calls, { callID, cwd }),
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
    const toolScope = scopeFor(sessionID);
    const callID = String(event.id ?? "");
    const cwd = toolCwd(tool, event.input, { directory, home, dialect: "v2" });
    const result = await runToolHooks(
      runtime,
      { "claude-code": eventName, codex: "PostToolUse" },
      toolPayloads(eventName, sessionID, calls, { callID, cwd }, (call) =>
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

  await register("context", async (event) => {
    const sessionID = typeof event.sessionID === "string" ? event.sessionID : "";
    if (sessionID.length === 0) return;
    const current = tracked(sessionID);
    // A model request means any pending Stop continuation was delivered (or
    // never re-entered the prompt hook); a later real prompt with the same
    // text must not be mistaken for it.
    current.synthetic = undefined;
    const addContext = (parts: readonly string[]) => {
      const context = parts.join("\n\n");
      if (context.length > 0 && Array.isArray(event.system)) {
        event.system.push({ type: "text", text: contextBlock(context) });
      }
    };
    const starting = current.started ? undefined : startSession(sessionID);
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
  /**
   * The `compaction` hook carries no reason, so read it from the running
   * compaction message. A summary prepared ahead has no message of its own.
   */
  async function compactTrigger(sessionID: string): Promise<"manual" | "auto"> {
    // Reading the session costs a host call, so do it only when a hook will run.
    if (!runtime.hasEvent("PreCompact") && !runtime.hasEvent("PreCompact", "codex")) return "auto";
    let cause = "no message list";
    try {
      const result = await ctx.session.context?.({ sessionID });
      const messages = Array.isArray(result) ? result : object(result).data;
      if (Array.isArray(messages)) {
        const running = messages
          .map(object)
          .findLast((message) => message.type === "compaction" && message.status === "running");
        return running?.reason === "manual" ? "manual" : "auto";
      }
    } catch (error) {
      cause = error instanceof Error ? error.message : String(error);
    }
    host.status?.(`PreCompact reports "auto", the session could not be read (${cause})`);
    return "auto";
  }

  await register("compaction", async (event) => {
    const sessionID = typeof event.sessionID === "string" ? event.sessionID : "";
    if (sessionID.length === 0) return;
    const trigger = await compactTrigger(sessionID);
    const compactScope = scopeFor(sessionID);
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
    const info = await ctx.session.get({ sessionID }).catch(() => undefined);
    const parentID = info?.parentID ?? current.parentID;
    const agent = info?.agent ?? current.agent ?? "general";
    const isChild = parentID !== undefined;
    const eventName = isChild ? "SubagentStop" : "Stop";
    const stopScope = scopeFor(sessionID);
    const payload = isChild
      ? subagentPayload(eventName, stopScope, directory, sessionID, agent)
      : stopPayload(eventName, stopScope, directory, current.stopActive);
    if (isChild) payload.stop_hook_active = current.stopActive;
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
    if (result.decision.stop) {
      current.stopActive = false;
      return;
    }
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
    current.stopActive = false;
  });

  /** IDs of the newest compaction and the messages after it, or undefined if unreadable. */
  async function messageIDs(sessionID: string): Promise<ReadonlySet<string> | undefined> {
    let cause = "no message list";
    try {
      const result = await ctx.session.context?.({ sessionID });
      const messages = Array.isArray(result) ? result : object(result).data;
      if (Array.isArray(messages)) {
        return new Set(messages.flatMap((message) => stringField(message, "id") ?? []));
      }
    } catch (error) {
      cause = error instanceof Error ? error.message : String(error);
    }
    host.status?.(`Undo keeps the SessionStart context, the session could not be read (${cause})`);
    return undefined;
  }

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
          "session.revert.committed",
          "session.execution.failed",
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
          // A move to the folder it is already in changes nothing.
          if (object(data.location).directory === directory) continue;
          // The other folder has its own copy of this plugin. If the session comes
          // back, what this copy kept can be older than the last compaction.
          const moved = tracked(sessionID);
          moved.context.clear();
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
          tracked(sessionID).compactionID =
            stringField(data, "inputID") ?? eventMessageID(event.id);
          continue;
        }
        if (event.type === "session.compaction.failed") {
          tracked(sessionID).compactionID = undefined;
          continue;
        }
        if (event.type === "session.revert.committed") {
          tracked(sessionID).context.undone(() => messageIDs(sessionID));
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
          const compactStart = sessionStartPayload(
            "SessionStart",
            compactScope,
            directory,
            "compact"
          );
          // Claude re-injects SessionStart(compact) context after compaction. The
          // `context` hook adds it to every model request until the next one.
          const run = runHooks(
            runtime,
            "SessionStart",
            { claude: compactStart, codex: compactStart },
            compactScope
          ).then((started) => {
            for (const message of started.decision.systemMessages) host.status?.(message);
            return started.decision.additionalContext;
          });
          quiet(run);
          const session = tracked(sessionID);
          session.context.compacted(run, session.compactionID ?? eventMessageID(event.id));
          session.compactionID = undefined;
          continue;
        }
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
