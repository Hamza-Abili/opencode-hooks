import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { matchesCodexTool } from "./codex/matcher.ts";
import { mergeCodexDecisions, parseCodexCommandOutput } from "./codex/output.ts";
import { type ExecResult, runCommand } from "./exec.ts";
import { runHttp } from "./http.ts";
import { isToolEvent, type MatchContext, matchesIf, matchesTool, toolNames } from "./matcher.ts";
import {
  backgroundContext,
  type DecisionInput,
  mergeDecisions,
  parseCommandOutput,
  parseHttpOutput,
  parsePromptOutput,
} from "./output.ts";
import { hookFingerprint, hookSummary, TrustManager } from "./trust.ts";
import type {
  Decision,
  DialectID,
  DoctorReport,
  DoctorSource,
  HandlerResult,
  HookEntry,
  HookEventName,
  HookHandler,
  HookSource,
  Host,
  Options,
  RunResult,
  RunScope,
} from "./types.ts";
import { emptyDecision, runsInBackground } from "./types.ts";
import { firstLine, redact } from "./util.ts";
import { VERSION } from "./version.ts";

const CONCURRENCY = 8;
const PROMPT_DEFAULT_TIMEOUT_SEC = 30;

export interface RuntimeInput {
  readonly sources: readonly HookSource[];
  readonly options: Options;
  readonly host: Host;
  readonly warnings?: readonly string[];
  readonly unsupportedEvents?: readonly string[];
  readonly unsupportedHandlers?: readonly string[];
}

interface Execution {
  readonly source: HookSource;
  readonly entry: HookEntry;
  readonly handler: HookHandler;
  readonly groupMatcher?: string;
}

function matcherValue(event: HookEventName, payload: Record<string, unknown>): string | undefined {
  const value = (key: string): string | undefined =>
    typeof payload[key] === "string" ? (payload[key] as string) : undefined;
  switch (event) {
    case "PreToolUse":
    case "PermissionRequest":
    case "PostToolUse":
    case "PostToolUseFailure":
      return value("tool_name");
    case "SessionStart":
      return value("source");
    case "Notification":
      return value("notification_type");
    case "SubagentStart":
    case "SubagentStop":
      return value("agent_type");
    case "PreCompact":
    case "PostCompact":
      return value("trigger");
    case "StopFailure":
      return value("error") ?? value("error_type");
    case "SessionEnd":
      return value("reason");
    default:
      return undefined;
  }
}

function dialectOf(source: HookSource): DialectID {
  return source.dialect ?? "claude-code";
}

const PERMISSION_RANK: Readonly<Record<"allow" | "ask" | "deny", number>> = {
  allow: 1,
  ask: 2,
  deny: 3,
};

/** Merge the decisions of several runs (dialects or per-file patch calls). */
export function mergeRunDecisions(runs: readonly RunResult[]): Decision {
  const decision = emptyDecision();
  const reasons: string[] = [];
  for (const run of runs) {
    const current = run.decision;
    decision.blocked = decision.blocked || current.blocked;
    decision.stop = decision.stop || current.stop;
    decision.retry = decision.retry || current.retry;
    if (decision.stopReason === undefined && current.stopReason !== undefined) {
      decision.stopReason = current.stopReason;
    }
    if (current.permission !== undefined) {
      const existing = decision.permission;
      if (
        existing === undefined ||
        PERMISSION_RANK[current.permission] > PERMISSION_RANK[existing]
      ) {
        decision.permission = current.permission;
      }
    }
    if (current.updatedInput !== undefined) {
      if (
        decision.updatedInput !== undefined &&
        JSON.stringify(decision.updatedInput) !== JSON.stringify(current.updatedInput)
      ) {
        decision.systemMessages.push(
          "multiple hook dialects rewrote the tool input; the last completed rewrite wins"
        );
      }
      decision.updatedInput = current.updatedInput;
      decision.updatedInputDialect = current.updatedInputDialect;
    }
    if (current.updatedPermissions !== undefined) {
      decision.updatedPermissions = [
        ...(decision.updatedPermissions ?? []),
        ...current.updatedPermissions,
      ];
    }
    if (current.permissionInterrupt === true) decision.permissionInterrupt = true;
    if (current.replaceOnBlock === true) decision.replaceOnBlock = true;
    if (current.updatedToolOutput !== undefined) {
      decision.updatedToolOutput = current.updatedToolOutput;
    }
    if (current.updatedMCPToolOutput !== undefined) {
      decision.updatedMCPToolOutput = current.updatedMCPToolOutput;
    }
    decision.additionalContext.push(...current.additionalContext);
    decision.customInstructions.push(...current.customInstructions);
    decision.systemMessages.push(...current.systemMessages);
    if (current.reason !== undefined) reasons.push(current.reason);
  }
  if (runs.some((run) => run.event === "Stop" || run.event === "SubagentStop") && decision.stop) {
    decision.blocked = false;
  }
  if (decision.permission === "deny") decision.blocked = true;
  if (reasons.length > 0) decision.reason = reasons.join("\n");
  return decision;
}

async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<R>
): Promise<R[]> {
  const output = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      const item = items[index];
      if (item === undefined) continue;
      output[index] = await run(item);
    }
  });
  await Promise.all(workers);
  return output;
}

/**
 * Hard cap on Stop/SubagentStop continuations between two user prompts. The
 * consecutive cap (`maxStopContinuations`) resets on every tool call, as in
 * Claude, so a hook that always blocks plus a model that always calls a tool
 * could otherwise loop forever.
 */
export const STOP_CONTINUATIONS_PER_TURN = 25;

/** Most turns that `asyncRewake` hooks of any event may start between two user prompts. */
export const WAKES_PER_TURN = 10;

function isStop(event: HookEventName): boolean {
  return event === "Stop" || event === "SubagentStop";
}

/** Whether a finished background hook wants the model to look at its output now. */
function asksToWake(handler: HookHandler, result: ExecResult): boolean {
  const rewake = handler.type === "command" && handler.asyncRewake === true;
  return rewake && result.exitCode === 2 && !result.timedOut && result.error === undefined;
}

export class HookRuntime {
  private readonly trust: TrustManager;
  private readonly dialects: Set<DialectID>;
  private readonly once = new Set<string>();
  /** Background `once` hooks that have started but not finished. */
  private readonly onceRunning = new Set<string>();
  private readonly stops = new Map<string, number>();
  private readonly turnStops = new Map<string, number>();
  /** An entry is opened by a real user prompt. A missing entry cannot spend wake-ups. */
  private readonly turnWakes = new Map<string, number>();
  private readonly lifetime = new AbortController();
  private readonly warnings: string[];
  private readonly unsupportedEvents: string[];
  private readonly unsupportedHandlers: string[];

  constructor(private readonly input: RuntimeInput) {
    this.trust = new TrustManager(input.options, input.host.home, input.host.env, input.host);
    this.dialects = new Set(input.sources.map((source) => dialectOf(source)));
    this.warnings = [...(input.warnings ?? [])];
    this.unsupportedEvents = [...(input.unsupportedEvents ?? [])];
    this.unsupportedHandlers = [...(input.unsupportedHandlers ?? [])];
  }

  get options(): Options {
    return this.input.options;
  }

  get sources(): readonly HookSource[] {
    return this.input.sources;
  }

  hasDialect(dialect: DialectID): boolean {
    return this.dialects.has(dialect);
  }

  /** Whether any enabled source listens for the event in the given dialect. */
  hasEvent(event: HookEventName, dialect: DialectID = "claude-code"): boolean {
    if (this.input.options.disabledEvents.includes(event)) return false;
    return this.input.sources.some(
      (source) =>
        dialectOf(source) === dialect && source.entries.some((entry) => entry.event === event)
    );
  }

  pendingTrust(): readonly string[] {
    return this.report().pendingTrust;
  }

  /** Reset the consecutive Stop-hook continuation counter after tool activity. */
  noteActivity(sessionID: string): void {
    this.stops.delete(sessionID);
  }

  /**
   * With wake-ups enabled, only a real user prompt starts a fresh budget.
   * Returns whether the counters were reset.
   */
  noteTurn(sessionID: string, { typed = true } = {}): boolean {
    if (!typed && this.input.options.allowAsyncWake) return false;
    this.stops.delete(sessionID);
    this.turnStops.delete(sessionID);
    if (this.input.options.allowAsyncWake) this.turnWakes.set(sessionID, 0);
    return true;
  }

  /** After a move, this runtime may only have counted part of the current turn. */
  exhaustWakeBudget(sessionID: string): void {
    this.turnWakes.delete(sessionID);
    this.turnStops.set(sessionID, STOP_CONTINUATIONS_PER_TURN);
  }

  /** Forget per-session state (counters and skill `once` markers). */
  forgetSession(sessionID: string): void {
    this.stops.delete(sessionID);
    this.turnStops.delete(sessionID);
    this.turnWakes.delete(sessionID);
    const prefix = `${sessionID}\u0000`;
    for (const keys of [this.once, this.onceRunning]) {
      for (const key of keys) if (key.startsWith(prefix)) keys.delete(key);
    }
  }

  /**
   * Abort every running hook (sync and async). Command hooks run in their own
   * process group, which is killed. Called when the plugin unloads.
   */
  dispose(): void {
    this.lifetime.abort(new Error("opencode-hooks unloaded"));
  }

  private signalFor(signal?: AbortSignal): AbortSignal {
    return signal === undefined
      ? this.lifetime.signal
      : AbortSignal.any([signal, this.lifetime.signal]);
  }

  /** Directories Claude `if` path rules anchor at, for one source. */
  private matchContext(source: HookSource): MatchContext {
    const cwd = this.input.host.directory;
    const home = this.input.host.home;
    let anchor = cwd;
    if (source.scope === "user") anchor = join(home, ".claude");
    else if (source.label.startsWith("extra:")) anchor = dirname(source.path);
    return { cwd, home, anchor };
  }

  async prefetchTrust(): Promise<void> {
    await this.trust.prefetch();
  }

  private active(source: HookSource, scope: RunScope): boolean {
    if (source.activator === undefined) return true;
    if (source.activator.kind === "skill") {
      return scope.activeSkills?.has(source.activator.id) === true;
    }
    const agent = scope.agent ?? "";
    return agent === source.activator.id || agent.endsWith(`:${source.activator.id}`);
  }

  private executions(
    event: HookEventName,
    payload: Record<string, unknown>,
    scope: RunScope,
    dialect: DialectID
  ): Execution[] {
    if (this.input.options.disabledEvents.includes(event)) return [];
    const toolName = typeof payload.tool_name === "string" ? payload.tool_name : undefined;
    const value = matcherValue(event, payload);
    const names = value === undefined ? [] : isToolEvent(event) ? toolNames(value) : [value];
    const output: Execution[] = [];
    for (const source of this.input.sources) {
      if (dialectOf(source) !== dialect) continue;
      if (!this.active(source, scope)) continue;
      for (const entry of source.entries) {
        if (entry.event !== event) continue;
        if (
          value !== undefined &&
          !(dialect === "codex"
            ? matchesCodexTool(entry.group.matcher, value)
            : names.some((name) => matchesTool(entry.group.matcher, name)))
        ) {
          continue;
        }
        for (const handler of entry.group.hooks) {
          if (handler.if !== undefined) {
            if (!isToolEvent(event) || toolName === undefined) continue;
            if (!matchesIf(handler.if, toolName, payload.tool_input, this.matchContext(source))) {
              continue;
            }
          }
          output.push({ source, entry, handler, groupMatcher: entry.group.matcher });
        }
      }
    }
    return output;
  }

  private modelFor(
    handler: Extract<HookHandler, { type: "prompt" }>
  ): Promise<{ providerID: string; modelID: string } | undefined> {
    if (handler.model !== undefined) {
      const slash = handler.model.indexOf("/");
      if (slash > 0) {
        return Promise.resolve({
          providerID: handler.model.slice(0, slash),
          modelID: handler.model.slice(slash + 1),
        });
      }
    }
    if (this.input.options.promptModel !== undefined)
      return Promise.resolve(this.input.options.promptModel);
    return this.input.host.defaultModel?.() ?? Promise.resolve(undefined);
  }

  private async promptHook(
    handler: Extract<HookHandler, { type: "prompt" }>,
    payload: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<
    { kind: "ok"; text: string } | { kind: "disabled" } | { kind: "error"; message: string }
  > {
    if (!this.input.options.allowPromptHooks || this.input.host.generateText === undefined) {
      return { kind: "disabled" };
    }
    const model = await this.modelFor(handler);
    if (model === undefined) return { kind: "disabled" };
    const argumentsJson = JSON.stringify(payload, null, 2);
    const prompt = `${handler.prompt.includes("$ARGUMENTS") ? handler.prompt.split("$ARGUMENTS").join(argumentsJson) : `${handler.prompt}\n\nHook input JSON:\n${argumentsJson}`}\n\nReturn ONLY a JSON object for the Claude Code prompt-hook response schema: {"ok":true} to allow, or {"ok":false,"reason":"..."} to reject. No prose, no code fences.`;
    const promptDefault = Math.min(
      PROMPT_DEFAULT_TIMEOUT_SEC,
      this.input.options.defaultTimeoutSec
    );
    const timeoutMs =
      Math.min(handler.timeout ?? promptDefault, this.input.options.maxTimeoutSec) * 1000;
    const timeout = AbortSignal.timeout(timeoutMs);
    const controller = signal === undefined ? timeout : AbortSignal.any([timeout, signal]);
    let onAbort: (() => void) | undefined;
    try {
      const generation = this.input.host.generateText({ model, prompt, signal: controller });
      // The provider call cannot always be cancelled; do not leak a late rejection
      // when the timeout wins the race.
      void generation.catch(() => undefined);
      const text = await Promise.race([
        generation,
        new Promise<never>((_, reject) => {
          onAbort = () => reject(controller.reason ?? new Error("prompt hook timed out"));
          if (controller.aborted) onAbort();
          else controller.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
      return { kind: "ok", text };
    } catch (error) {
      return { kind: "error", message: error instanceof Error ? error.message : String(error) };
    } finally {
      if (onAbort !== undefined) controller.removeEventListener("abort", onAbort);
    }
  }

  /** Exit 2 of an `asyncRewake` hook. Raw output is never logged. */
  private wake(
    { source }: Execution,
    result: ExecResult,
    event: HookEventName,
    { deliverContext }: RunScope
  ): void {
    const { status } = this.input.host;
    const text = result.stderr.trim() || result.stdout.trim();
    let problem: string | undefined;
    if (deliverContext === undefined) problem = "it cannot wake the model";
    else if (!this.input.options.allowAsyncWake)
      problem = "it cannot wake the model without allowAsyncWake";
    else if (result.truncated) problem = "its output was truncated at maxOutputBytes";
    else if (text.length === 0) problem = "it printed no output for the model";
    if (problem === undefined) {
      const wake = event === "UserPromptSubmit" ? undefined : event;
      deliverContext?.(text, wake);
    } else status?.(`asyncRewake hook ${source.label} finished with exit=2, but ${problem}`);
  }

  /**
   * Count a turn that `asyncRewake` hooks of these events are about to start.
   * Returns the events that may start it, none when a limit is reached. The
   * limits of Stop hooks hold back only Stop and SubagentStop, and only a turn
   * that one of these may start counts as a continuation.
   */
  countWake(sessionID: string, events: readonly HookEventName[]): readonly HookEventName[] {
    const wakes = this.turnWakes.get(sessionID) ?? WAKES_PER_TURN;
    const stopAllowed = this.stopLimit(sessionID) === undefined;
    const allowed =
      wakes < WAKES_PER_TURN ? events.filter((event) => stopAllowed || !isStop(event)) : [];
    if (allowed.length === 0) {
      this.input.host.status?.("asyncRewake hooks reached a continuation limit.");
      return allowed;
    }
    this.turnWakes.set(sessionID, wakes + 1);
    if (allowed.some(isStop)) this.countStop(sessionID);
    return allowed;
  }

  /** Pass on what a finished background hook has for the model. */
  private deliverContext({ source }: Execution, result: ExecResult, scope: RunScope) {
    if (scope.deliverContext === undefined) return;
    // `error` is set when the hook was stopped or never started.
    if (result.timedOut || result.error !== undefined) return;
    if (result.stdoutTruncated) {
      this.input.host.status?.(
        `async hook ${source.label} printed more than maxOutputBytes to stdout, its output is not used`
      );
      return;
    }
    const text = backgroundContext(result.stdout).join("\n\n");
    if (text.length > 0) scope.deliverContext(text);
  }

  private async execute(
    execution: Execution,
    event: HookEventName,
    payload: Record<string, unknown>,
    scope: RunScope,
    dialect: DialectID,
    signal?: AbortSignal
  ): Promise<HandlerResult> {
    const started = this.input.host.now?.() ?? Date.now();
    const base = {
      sourceID: execution.source.id,
      sourceLabel: execution.source.label,
      dialect,
      event,
      handlerType: execution.handler.type,
    } as const;
    const elapsed = (): number => (this.input.host.now?.() ?? Date.now()) - started;
    const handler = execution.handler;
    signal = this.signalFor(signal);

    if (handler.type === "mcp_tool" || handler.type === "agent" || handler.type === "unknown") {
      return { ...base, status: "skipped", durationMs: elapsed(), message: handler.reason };
    }

    if (handler.type === "prompt" && event === "PermissionRequest") {
      return {
        ...base,
        status: "skipped",
        durationMs: elapsed(),
        message: "Claude prompt hooks cannot decide PermissionRequest; use a command or HTTP hook",
      };
    }

    // Claude honours `once` only for skill frontmatter hooks, and skill hooks
    // live per conversation, so the marker is scoped to the session.
    const once = handler.once === true && execution.source.scope === "skill";
    const key = `${scope.sessionID}\u0000${execution.source.id}:${hookFingerprint(execution.source, handler, event, execution.groupMatcher)}`;
    const skippedOnce = (): HandlerResult => ({
      ...base,
      status: "skipped",
      durationMs: elapsed(),
      message: "once hook already ran",
    });
    if (once && this.once.has(key)) {
      return skippedOnce();
    }

    const trusted = await this.trust.isTrusted(
      execution.source,
      handler,
      event,
      execution.groupMatcher,
      scope.sessionID
    );
    if (!trusted) {
      return {
        ...base,
        status: "untrusted",
        durationMs: elapsed(),
        message: `untrusted hook from ${execution.source.label}; review it and add its fingerprint to options.trusted`,
      };
    }

    if (handler.statusMessage !== undefined) {
      this.input.host.status?.(handler.statusMessage);
    }

    if (handler.type === "command") {
      if (runsInBackground(handler)) {
        // Checked again here, with no await before the start: parallel calls all pass the first check.
        if (once && (this.once.has(key) || this.onceRunning.has(key))) return skippedOnce();
        if (once) this.onceRunning.add(key);
        void runCommand(
          {
            handler,
            cwd: this.input.host.directory,
            source: execution.source,
            options: this.input.options,
            env: this.input.host.env,
            stdin: JSON.stringify(payload),
            // Background hooks outlive the triggering call, not the plugin.
            signal: this.lifetime.signal,
          },
          event
        )
          .then((result) => {
            // A session forgotten meanwhile has no running mark left and gets no new one.
            const succeeded = result.exitCode === 0 && !result.timedOut;
            if (succeeded && this.onceRunning.has(key)) this.once.add(key);
            if (asksToWake(handler, result)) {
              this.wake(execution, result, event, scope);
              return;
            }
            if (result.exitCode !== 0 || result.timedOut) {
              this.input.host.status?.(
                `async hook ${execution.source.label} failed (exit=${result.exitCode}, timeout=${result.timedOut})`
              );
            }
            this.deliverContext(execution, result, scope);
          })
          .catch(() => undefined)
          .finally(() => this.onceRunning.delete(key));
        return { ...base, status: "success", durationMs: elapsed(), message: "async hook started" };
      }
      const result = await runCommand(
        {
          handler,
          cwd: this.input.host.directory,
          source: execution.source,
          options: this.input.options,
          env: this.input.host.env,
          stdin: JSON.stringify(payload),
          signal,
        },
        event
      );
      const parsed =
        dialect === "codex"
          ? parseCodexCommandOutput(result, event)
          : parseCommandOutput(result, event, execution.source.scope);
      if (parsed.status === "success" && once) this.once.add(key);
      let output = parsed.output;
      let message = parsed.message;
      if (parsed.plainText !== undefined) {
        if (event === "SessionStart" || event === "UserPromptSubmit") {
          output = { ...(output ?? {}), additionalContext: parsed.plainText };
        } else if (event === "PreCompact") {
          output = { ...(output ?? {}), customInstructions: parsed.plainText };
        } else {
          message = parsed.plainText;
        }
      }
      return {
        ...base,
        status: parsed.status,
        exitCode: parsed.exitCode,
        durationMs: elapsed(),
        output,
        message,
      };
    }

    if (handler.type === "http") {
      const result = await runHttp({
        handler,
        source: execution.source,
        options: this.input.options,
        cwd: this.input.host.directory,
        event,
        payload,
        env: this.input.host.env,
        signal,
        fetchImpl: this.input.host.fetch,
      });
      const parsed = parseHttpOutput(result);
      if (parsed.status === "success" && once) this.once.add(key);
      return {
        ...base,
        status: parsed.status,
        exitCode: parsed.exitCode,
        durationMs: elapsed(),
        output: parsed.output,
        message: parsed.message,
      };
    }

    // Prompt hook.
    const promptResult = await this.promptHook(handler, payload, signal);
    if (promptResult.kind === "disabled") {
      return {
        ...base,
        status: "skipped",
        durationMs: elapsed(),
        message: "prompt hooks are disabled (allowPromptHooks=false) or no model is available",
      };
    }
    if (promptResult.kind === "error") {
      return {
        ...base,
        status: "error",
        durationMs: elapsed(),
        message: promptResult.message,
      };
    }
    const parsed = parsePromptOutput(promptResult.text);
    if (parsed.status === "success" && once) this.once.add(key);
    return {
      ...base,
      status: parsed.status,
      durationMs: elapsed(),
      output: parsed.output,
      message: parsed.message,
    };
  }

  private async runOne(
    event: HookEventName,
    payload: Record<string, unknown>,
    scope: RunScope,
    dialect: DialectID,
    signal?: AbortSignal
  ): Promise<RunResult> {
    const started = this.input.host.now?.() ?? Date.now();
    const executions = this.executions(event, payload, scope, dialect);
    const results = await mapLimit(executions, CONCURRENCY, (execution) =>
      this.execute(execution, event, payload, scope, dialect, signal)
    );

    const decisionInputs: DecisionInput[] = [];
    for (let index = 0; index < results.length; index += 1) {
      const result = results[index];
      const execution = executions[index];
      if (result === undefined || execution === undefined) continue;
      const onFailure =
        execution.handler.type === "command" ||
        execution.handler.type === "http" ||
        execution.handler.type === "prompt"
          ? execution.handler.onFailure
          : undefined;
      decisionInputs.push({
        sourceID: result.sourceID,
        sourceLabel: result.sourceLabel,
        event,
        status: result.status,
        output: result.output,
        message: result.message,
        exitCode: result.exitCode,
        onFailure,
      });
    }
    const decision =
      dialect === "codex"
        ? mergeCodexDecisions(event, decisionInputs)
        : mergeDecisions(event, decisionInputs, "claude-code");
    return {
      event,
      decision,
      results,
      durationMs: (this.input.host.now?.() ?? Date.now()) - started,
    };
  }

  /** Claude-only entry point kept for existing hosts and tests. */
  async run(
    event: HookEventName,
    payload: Record<string, unknown>,
    scope: RunScope,
    signal?: AbortSignal
  ): Promise<RunResult> {
    const started = this.input.host.now?.() ?? Date.now();
    const result = await this.runOne(event, payload, scope, "claude-code", signal);
    const decision = this.guardStop(event, scope, result.decision);
    void this.trace(event, scope, result.results, decision, started);
    return { ...result, decision };
  }

  /**
   * Run all enabled dialects for a host event. Each source gets the payload
   * built for its own dialect; decisions merge with deny > ask > allow and a
   * Codex `continue: false` winning over a Stop continuation.
   */
  async runDialects(
    events: HookEventName | Partial<Record<DialectID, HookEventName>>,
    payloads: Partial<Record<DialectID, Record<string, unknown>>>,
    scope: RunScope,
    signal?: AbortSignal
  ): Promise<RunResult> {
    const started = this.input.host.now?.() ?? Date.now();
    const selected: Array<{
      dialect: DialectID;
      event: HookEventName;
      payload: Record<string, unknown>;
    }> = [];
    for (const dialect of ["claude-code", "codex"] as const) {
      const payload = payloads[dialect];
      if (payload === undefined) continue;
      if (!this.hasDialect(dialect)) continue;
      const event = typeof events === "string" ? events : events[dialect];
      if (event === undefined) continue;
      selected.push({ dialect, event, payload });
    }
    if (selected.length === 0) {
      const event = typeof events === "string" ? events : "SessionStart";
      return {
        event,
        decision: emptyDecision(),
        results: [],
        durationMs: (this.input.host.now?.() ?? Date.now()) - started,
      };
    }
    const runs = await Promise.all(
      selected.map((entry) => this.runOne(entry.event, entry.payload, scope, entry.dialect, signal))
    );
    const event = runs[0]?.event ?? "SessionStart";
    const results = runs.flatMap((result) => result.results);
    const decision = this.guardStop(event, scope, mergeRunDecisions(runs));
    void this.trace(event, scope, results, decision, started);
    return {
      event,
      decision,
      results,
      durationMs: (this.input.host.now?.() ?? Date.now()) - started,
    };
  }

  /** Why Stop hooks may not continue the session again, if a cap is reached. */
  private stopLimit(sessionID: string): string | undefined {
    const count = this.stops.get(sessionID) ?? 0;
    if (count >= this.input.options.maxStopContinuations) {
      return "No consecutive Stop continuations left";
    }
    const turn = this.turnStops.get(sessionID) ?? 0;
    if (turn < STOP_CONTINUATIONS_PER_TURN) return undefined;
    return "No Stop continuations left for this user turn";
  }

  private countStop(sessionID: string): void {
    this.stops.set(sessionID, (this.stops.get(sessionID) ?? 0) + 1);
    this.turnStops.set(sessionID, (this.turnStops.get(sessionID) ?? 0) + 1);
  }

  private guardStop(event: HookEventName, scope: RunScope, decision: Decision): Decision {
    if (!isStop(event)) return decision;
    const { sessionID } = scope;
    const continuesWithContext =
      scope.deliverContext !== undefined && decision.additionalContext.length > 0;
    if (decision.stop || (!decision.blocked && !continuesWithContext)) {
      // With background wake-ups enabled, a hook can still spend the consecutive budget.
      if (!this.input.options.allowAsyncWake) this.stops.delete(sessionID);
      return decision;
    }
    const closedWakeBudget =
      event === "Stop" &&
      this.input.options.allowAsyncWake &&
      scope.deliverContext !== undefined &&
      !this.turnWakes.has(sessionID);
    const limit =
      scope.ignoreStopBlock ??
      this.stopLimit(sessionID) ??
      (closedWakeBudget ? "No Stop continuation budget until a real user prompt" : undefined);
    if (limit !== undefined) {
      const limited = emptyDecision();
      limited.systemMessages = [
        ...decision.systemMessages,
        `${limit}. Ignoring the Stop hook's continuation to avoid a loop.`,
      ];
      return limited;
    }
    this.countStop(sessionID);
    return decision;
  }

  report(): DoctorReport {
    const sources: DoctorSource[] = this.input.sources.map((source) => {
      const events: Record<string, number> = {};
      const handlerCounts: Record<string, number> = {};
      let totalHandlers = 0;
      let trustedHandlers = 0;
      for (const entry of source.entries) {
        events[entry.event] = (events[entry.event] ?? 0) + 1;
        for (const handler of entry.group.hooks) {
          handlerCounts[handler.type] = (handlerCounts[handler.type] ?? 0) + 1;
          if (handler.type === "command" || handler.type === "http" || handler.type === "prompt") {
            totalHandlers += 1;
            if (this.trust.state(source, handler, entry.event, entry.group.matcher) === "trusted") {
              trustedHandlers += 1;
            }
          }
        }
      }
      const trusted = totalHandlers > 0 && trustedHandlers === totalHandlers;
      return {
        id: source.id,
        label: source.label,
        dialect: dialectOf(source),
        scope: source.scope,
        path: source.path,
        trusted,
        activator: source.activator,
        events,
        handlers: handlerCounts,
        warnings: source.warnings,
      };
    });
    const pendingTrust: string[] = [];
    for (const source of this.input.sources) {
      for (const entry of source.entries) {
        for (const handler of entry.group.hooks) {
          if (
            handler.type === "agent" ||
            handler.type === "mcp_tool" ||
            handler.type === "unknown"
          ) {
            continue;
          }
          if (this.trust.state(source, handler, entry.event, entry.group.matcher) !== "trusted") {
            const fingerprint = hookFingerprint(source, handler, entry.event, entry.group.matcher);
            pendingTrust.push(
              `${fingerprint} ${source.label}: ${hookSummary(handler, entry.event)}`
            );
          }
        }
      }
    }
    return {
      version: VERSION,
      directory: this.input.host.directory,
      trust: this.input.options.trust,
      sources,
      unsupportedEvents: this.unsupportedEvents,
      unsupportedHandlers: this.unsupportedHandlers,
      pendingTrust: [...new Set(pendingTrust)],
      warnings: this.warnings,
    };
  }

  describe(): string {
    return formatReport(this.report());
  }

  private async trace(
    event: HookEventName,
    scope: RunScope,
    results: readonly HandlerResult[],
    decision: Decision,
    started: number
  ): Promise<void> {
    const path = this.input.options.trace;
    if (path === undefined) return;
    try {
      await mkdir(dirname(path), { recursive: true });
      const lines = results.map((result) =>
        JSON.stringify({
          at: new Date().toISOString(),
          session: scope.sessionID,
          event,
          source: result.sourceID,
          dialect: result.dialect,
          handler: result.handlerType,
          status: result.status,
          exitCode: result.exitCode,
          durationMs: result.durationMs,
          message: result.message === undefined ? undefined : firstLine(redact(result.message)),
          blocked: decision.blocked,
          permission: decision.permission,
          totalMs: (this.input.host.now?.() ?? Date.now()) - started,
        })
      );
      if (lines.length > 0) await appendFile(path, `${lines.join("\n")}\n`, { mode: 0o600 });
    } catch {
      // Tracing must never break a hook or a session.
    }
  }
}

export function formatReport(report: DoctorReport): string {
  const lines: string[] = [
    `opencode-hooks ${report.version}`,
    `directory: ${report.directory}`,
    `trust: ${report.trust}`,
    `sources: ${report.sources.length}`,
  ];
  for (const source of report.sources) {
    const activator =
      source.activator === undefined ? "" : ` [${source.activator.kind}:${source.activator.id}]`;
    lines.push(
      `- ${source.label}${activator} (${source.dialect}, ${source.scope}, ${source.trusted ? "trusted" : "untrusted"})`,
      `  path: ${source.path}`,
      `  events: ${
        Object.entries(source.events)
          .map(([event, count]) => `${event}=${count}`)
          .join(" ") || "none"
      }`,
      `  handlers: ${
        Object.entries(source.handlers)
          .map(([type, count]) => `${type}=${count}`)
          .join(" ") || "none"
      }`
    );
    for (const warning of source.warnings) lines.push(`  warning: ${warning}`);
  }
  if (report.unsupportedEvents.length > 0) {
    lines.push(`unsupported events: ${report.unsupportedEvents.join(", ")}`);
  }
  if (report.unsupportedHandlers.length > 0) {
    lines.push(`unsupported handlers: ${report.unsupportedHandlers.join(", ")}`);
  }
  if (report.pendingTrust.length > 0) {
    lines.push("untrusted hooks seen at runtime:");
    for (const entry of report.pendingTrust) lines.push(`  ${entry}`);
  }
  if (report.warnings.length > 0) {
    lines.push("warnings:");
    for (const warning of report.warnings) lines.push(`  ${warning}`);
  }
  return lines.join("\n");
}

/** Exported for tests. */
export { hookSummary };
