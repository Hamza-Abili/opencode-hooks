import type { ExecResult } from "./exec.ts";
import type { HttpResult } from "./http.ts";
import type {
  Decision,
  DialectID,
  HandlerStatus,
  HookEventName,
  RawHookOutput,
  Scope,
} from "./types.ts";
import { emptyDecision } from "./types.ts";
import { firstLine } from "./util.ts";

export interface ParsedOutput {
  readonly status: HandlerStatus;
  readonly output?: RawHookOutput;
  readonly message?: string;
  readonly exitCode?: number;
  /** Plain stdout from an exit-0 command hook, per the Claude contract. */
  readonly plainText?: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function booleanValue(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

export function stripFences(text: string): string {
  const trimmed = text.trim();
  const fence = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(trimmed);
  return fence === null ? trimmed : (fence[1] ?? "").trim();
}

const PROMPT_FALLBACK_FIELDS: ReadonlyArray<keyof RawHookOutput> = [
  "continue",
  "stopReason",
  "suppressOutput",
  "systemMessage",
  "decision",
  "permissionDecision",
  "updatedInput",
  "additionalContext",
  "customInstructions",
  "retry",
];

function hasPromptFallback(output: RawHookOutput): boolean {
  return PROMPT_FALLBACK_FIELDS.some((key) => output[key] !== undefined);
}

function readOutput(value: unknown): RawHookOutput | undefined {
  if (!isObject(value)) return undefined;
  const specific = isObject(value.hookSpecificOutput) ? value.hookSpecificOutput : {};
  const specificDecision = isObject(specific.decision) ? specific.decision : {};
  const permissionRaw = specific.permissionDecision ?? value.permissionDecision;
  const permission =
    permissionRaw === "allow" || permissionRaw === "ask" || permissionRaw === "deny"
      ? permissionRaw
      : undefined;
  const decisionRaw = value.decision;
  const decision = decisionRaw === "block" || decisionRaw === "approve" ? decisionRaw : undefined;
  const behaviorRaw = specificDecision.behavior;
  return {
    continue: booleanValue(value.continue),
    stopReason: stringValue(value.stopReason),
    suppressOutput: booleanValue(value.suppressOutput),
    systemMessage: stringValue(value.systemMessage),
    decision,
    reason: stringValue(value.reason),
    permissionDecision: permission,
    permissionDecisionReason: stringValue(
      specific.permissionDecisionReason ?? value.permissionDecisionReason
    ),
    permissionBehavior: behaviorRaw === "allow" || behaviorRaw === "deny" ? behaviorRaw : undefined,
    permissionMessage: stringValue(specificDecision.message),
    permissionInterrupt: booleanValue(specificDecision.interrupt),
    updatedInput: isObject(specificDecision.updatedInput)
      ? specificDecision.updatedInput
      : isObject(specific.updatedInput)
        ? specific.updatedInput
        : undefined,
    updatedPermissions: Array.isArray(specificDecision.updatedPermissions)
      ? specificDecision.updatedPermissions
      : undefined,
    additionalContext: stringValue(specific.additionalContext ?? value.additionalContext),
    customInstructions: stringValue(specific.customInstructions ?? value.customInstructions),
    updatedToolOutput: specific.updatedToolOutput,
    updatedMCPToolOutput: specific.updatedMCPToolOutput,
    retry: booleanValue(specific.retry ?? value.retry),
  };
}

/** Parse a JSON hook decision. Invalid JSON returns undefined; callers decide. */
export function parseHookJson(text: string): RawHookOutput | undefined {
  const candidate = stripFences(text);
  if (candidate.length === 0) return {};
  try {
    const parsed = JSON.parse(candidate) as unknown;
    return readOutput(parsed) ?? {};
  } catch {
    return undefined;
  }
}

function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(text) as unknown;
    return isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** The object that is the whole output, or else what each line has, one at a time. */
function* outputObjects(stdout: string): Generator<Record<string, unknown> | undefined> {
  const whole = parseObject(stripFences(stdout));
  if (whole !== undefined) yield whole;
  else for (const line of stdout.split("\n")) yield parseObject(line);
}

/**
 * What Claude gives the model from the stdout of a background hook, whatever the
 * exit code: `systemMessage` and `additionalContext` of the JSON object that is the
 * whole output, or else of the first line that is one. Claude does not read an object
 * with an `async` field as a result. Decisions come too late, and plain text is not used.
 */
export function backgroundContext(stdout: string): string[] {
  for (const object of outputObjects(stdout)) {
    if (object === undefined || "async" in object) continue;
    const output = readOutput(object);
    return [output?.systemMessage, output?.additionalContext].filter(
      (text): text is string => text !== undefined && text.trim().length > 0
    );
  }
  return [];
}

/**
 * Claude treats exit 2 with blank stdout and a "No such file" / "can't open"
 * stderr as a missing script, not a decision, on events where exit 2 would
 * otherwise force Claude to keep working.
 */
function missingScript(result: ExecResult, event?: HookEventName, scope?: Scope): boolean {
  if (result.exitCode !== 2 || result.stdout.trim().length > 0) return false;
  const continuation =
    event === "Stop" ||
    event === "SubagentStop" ||
    (event === "UserPromptSubmit" && scope === "plugin");
  return continuation && /no such file|can't open/i.test(result.stderr);
}

export function parseCommandOutput(
  result: ExecResult,
  event?: HookEventName,
  scope?: Scope
): ParsedOutput {
  if (result.timedOut) {
    return {
      status: "timeout",
      message: `hook timed out${result.error === undefined ? "" : `: ${result.error}`}`,
    };
  }
  if (result.exitCode === 2 && event === "PermissionRequest") {
    // Claude explicitly does not read exit 2 as a PermissionRequest decision.
    // It stays a failed run, so `onFailure: "block"` can still deny below.
    return {
      status: "error",
      exitCode: 2,
      message: firstLine(result.stderr.trim() || "exit 2 is not a PermissionRequest decision"),
    };
  }
  if (missingScript(result, event, scope)) {
    return {
      status: "error",
      exitCode: 2,
      message: firstLine(`hook script looks missing: ${result.stderr.trim()}`),
    };
  }
  if (result.exitCode === 2) {
    const reason = result.stderr.trim().length > 0 ? result.stderr.trim() : result.stdout.trim();
    return {
      status: "blocked",
      exitCode: 2,
      output: {
        decision: "block",
        reason: reason.length > 0 ? reason : "blocked by hook (exit 2)",
      },
    };
  }

  const stdout = result.stdout.trim();
  if (result.stdoutTruncated && stdout.length > 0) {
    return { status: "error", exitCode: result.exitCode, message: "hook output was truncated" };
  }
  if (stdout.length > 0) {
    const output = parseHookJson(stdout);
    if (output !== undefined) {
      return {
        status: "success",
        exitCode: result.exitCode,
        output,
        message:
          result.exitCode === 0
            ? undefined
            : firstLine(`hook exited ${result.exitCode}; JSON output parsed`),
      };
    }
  }

  if (result.error !== undefined && result.exitCode !== 0 && stdout.length === 0) {
    return { status: "error", exitCode: result.exitCode, message: result.error };
  }

  if (result.exitCode === 0) {
    // Claude: plain text, or nothing, is a successful hook with no decision.
    return { status: "success", output: {}, plainText: stdout.length > 0 ? stdout : undefined };
  }

  return {
    status: "error",
    exitCode: result.exitCode,
    message: firstLine(result.stderr.trim() || stdout || `hook exited ${result.exitCode}`),
  };
}

export function parseHttpOutput(result: HttpResult): ParsedOutput {
  if (result.status === 0) return { status: "error", message: result.error ?? "http hook failed" };
  if (result.status < 200 || result.status > 299) {
    return { status: "error", message: `http hook returned ${result.status}` };
  }
  if (result.body.trim().length === 0) return { status: "success", output: {} };
  const output = parseHookJson(result.body);
  if (output === undefined)
    return { status: "error", message: "invalid JSON in http hook response" };
  return { status: "success", output };
}

/**
 * Prompt hooks use Claude's native `ok`/`reason`/`impossible` schema, not the
 * command-hook output schema. Keep command-style JSON as a compatibility
 * fallback, but never treat an unrecognized object as a silent allow.
 */
export function parsePromptOutput(text: string): ParsedOutput {
  const candidate = stripFences(text);
  if (candidate.length === 0) {
    return { status: "error", message: "prompt hook returned no decision" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return { status: "error", message: "prompt hook did not return JSON" };
  }
  if (!isObject(parsed)) {
    return { status: "error", message: "prompt hook returned a non-object decision" };
  }
  if (Object.hasOwn(parsed, "ok")) {
    if (typeof parsed.ok !== "boolean") {
      return { status: "error", message: "prompt hook returned an invalid ok field" };
    }
    const reason = stringValue(parsed.reason)?.trim();
    return {
      status: "success",
      output: {
        ok: parsed.ok,
        impossible: booleanValue(parsed.impossible),
        reason:
          parsed.ok === false && (reason === undefined || reason.length === 0)
            ? "rejected by prompt hook"
            : reason,
      },
    };
  }
  const output = readOutput(parsed);
  if (output === undefined || !hasPromptFallback(output)) {
    return { status: "error", message: "prompt hook returned an unrecognized decision" };
  }
  return { status: "success", output };
}

const PERMISSION_RANK: Readonly<Record<"allow" | "ask" | "deny", number>> = {
  allow: 1,
  ask: 2,
  deny: 3,
};

const TOOL_EVENTS = new Set<HookEventName>(["PreToolUse", "PostToolUse", "PostToolUseFailure"]);

export interface DecisionInput {
  readonly sourceID: string;
  readonly sourceLabel: string;
  readonly event: HookEventName;
  readonly status: HandlerStatus;
  readonly output?: RawHookOutput;
  readonly message?: string;
  readonly exitCode?: number;
  readonly onFailure?: "continue" | "block";
}

/**
 * Merge hook decisions. Safety wins: deny beats ask beats allow, and any
 * remaining stop request stops the session. Context strings are concatenated
 * in registration order.
 */
export function mergeDecisions(
  event: HookEventName,
  inputs: readonly DecisionInput[],
  dialect: DialectID = "claude-code"
): Decision {
  const decision = emptyDecision();
  const reasons: string[] = [];
  // Claude: `onFailure` has no effect on Stop/SubagentStop, because exit 2
  // there sends the model back to work and it cannot repair a broken hook.
  const failureCanBlock = event !== "Stop" && event !== "SubagentStop";
  for (const input of inputs) {
    const permissionRequest = event === "PermissionRequest";
    const blockOnFailure = failureCanBlock && input.onFailure === "block";
    // A command hook that prints JSON keeps its decision, but it is still a
    // failed run when it exits with anything other than 0 or 2. An explicit
    // blocking failure policy must win over that JSON.
    const failedExit = input.exitCode !== undefined && input.exitCode !== 0 && input.exitCode !== 2;
    if (blockOnFailure && failedExit) {
      if (permissionRequest) decision.permission = "deny";
      else decision.blocked = true;
      reasons.push(
        input.status === "success" || input.message === undefined
          ? `${input.event} hook failed (exit ${input.exitCode})`
          : input.message
      );
      continue;
    }
    if (input.status === "error" || input.status === "timeout") {
      if (blockOnFailure) {
        if (permissionRequest) decision.permission = "deny";
        else decision.blocked = true;
        reasons.push(input.message ?? `${input.event} hook failed`);
      }
      continue;
    }
    if (input.status !== "success" && input.status !== "blocked") continue;
    const output = input.output ?? {};
    if (permissionRequest) {
      // PermissionRequest only reads hookSpecificOutput.decision. Top-level
      // `decision`, `permissionDecision` and prompt `ok` are not decisions here.
      if (output.continue === false) {
        decision.stop = true;
        decision.stopReason =
          output.stopReason ?? output.reason ?? input.message ?? "stopped by hook";
      }
      if (output.systemMessage !== undefined && output.systemMessage.length > 0) {
        decision.systemMessages.push(output.systemMessage);
      }
      if (output.permissionBehavior === "deny") {
        decision.permission = "deny";
        reasons.push(
          output.permissionMessage ??
            output.reason ??
            `${input.event} hook denied the permission request`
        );
        if (output.permissionInterrupt === true) decision.permissionInterrupt = true;
      } else if (output.permissionBehavior === "allow" && decision.permission !== "deny") {
        decision.permission = "allow";
      }
      if (output.updatedInput !== undefined) {
        decision.updatedInput = { ...(decision.updatedInput ?? {}), ...output.updatedInput };
        decision.updatedInputDialect = dialect;
      }
      if (output.updatedPermissions !== undefined) {
        decision.updatedPermissions = [
          ...(decision.updatedPermissions ?? []),
          ...output.updatedPermissions,
        ];
      }
      if (output.additionalContext !== undefined && output.additionalContext.length > 0) {
        decision.additionalContext.push(output.additionalContext);
      }
      if (output.customInstructions !== undefined && output.customInstructions.length > 0) {
        decision.customInstructions.push(output.customInstructions);
      }
      continue;
    }
    if (output.ok !== undefined) {
      if (output.ok === false) {
        const impossibleStop =
          output.impossible === true && (event === "Stop" || event === "SubagentStop");
        if (!impossibleStop) {
          decision.blocked = true;
          if (event === "PreToolUse") decision.permission = "deny";
          reasons.push(output.reason ?? `${event} prompt hook rejected the action`);
        }
      }
      continue;
    }
    if (output.continue === false) {
      decision.stop = true;
      decision.stopReason =
        output.stopReason ?? output.reason ?? input.message ?? "stopped by hook";
    }
    if (output.systemMessage !== undefined && output.systemMessage.length > 0) {
      decision.systemMessages.push(output.systemMessage);
    }
    if (output.permissionDecision !== undefined) {
      const current = decision.permission;
      if (
        current === undefined ||
        PERMISSION_RANK[output.permissionDecision] > PERMISSION_RANK[current]
      ) {
        decision.permission = output.permissionDecision;
        if (output.permissionDecisionReason !== undefined)
          reasons.push(output.permissionDecisionReason);
      }
    }
    if (output.decision === "approve" && decision.permission === undefined)
      decision.permission = "allow";
    if (output.decision === "block") {
      if (TOOL_EVENTS.has(event) && event !== "PreToolUse") {
        decision.blocked = true;
        if (event === "PostToolUse" && dialect === "codex") decision.replaceOnBlock = true;
      } else if (event === "PreToolUse") {
        decision.permission = "deny";
      } else decision.blocked = true;
      if (output.reason !== undefined) reasons.push(output.reason);
      else if (input.message !== undefined) reasons.push(input.message);
    }
    if (event === "PostToolUse" && dialect === "claude-code") {
      if (output.updatedToolOutput !== undefined) {
        if (decision.updatedToolOutput !== undefined) {
          decision.systemMessages.push(
            "multiple PostToolUse hooks returned updatedToolOutput; the last one wins"
          );
        }
        decision.updatedToolOutput = output.updatedToolOutput;
      }
      if (output.updatedMCPToolOutput !== undefined) {
        decision.updatedMCPToolOutput = output.updatedMCPToolOutput;
      }
    }
    if (output.updatedInput !== undefined && event === "PreToolUse") {
      decision.updatedInput = { ...(decision.updatedInput ?? {}), ...output.updatedInput };
      decision.updatedInputDialect = dialect;
    }
    if (output.additionalContext !== undefined && output.additionalContext.length > 0) {
      decision.additionalContext.push(output.additionalContext);
    }
    if (output.customInstructions !== undefined && output.customInstructions.length > 0) {
      decision.customInstructions.push(output.customInstructions);
    }
    if (output.retry === true) decision.retry = true;
  }
  if (decision.permission === "deny") decision.blocked = true;
  if (reasons.length > 0) decision.reason = reasons.join("\n");
  return decision;
}
