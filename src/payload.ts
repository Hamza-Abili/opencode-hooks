import type { HookEventName, RunScope } from "./types.ts";

export function basePayload(
  event: HookEventName,
  scope: RunScope,
  cwd: string
): Record<string, unknown> {
  return {
    session_id: scope.sessionID,
    transcript_path: "",
    cwd,
    permission_mode: scope.permissionMode ?? "default",
    hook_event_name: event,
  };
}

export function promptPayload(
  event: HookEventName,
  scope: RunScope,
  cwd: string,
  prompt: string
): Record<string, unknown> {
  return { ...basePayload(event, scope, cwd), prompt };
}

export function toolPayload(
  event: HookEventName,
  scope: RunScope,
  cwd: string,
  toolName: string,
  toolInput: Record<string, unknown>,
  toolUseID: string
): Record<string, unknown> {
  return {
    ...basePayload(event, scope, cwd),
    tool_name: toolName,
    tool_input: toolInput,
    tool_use_id: toolUseID,
  };
}

/**
 * PermissionRequest receives the same tool fields as PreToolUse but without
 * `tool_use_id`, plus the optional `permission_suggestions` array.
 */
export function permissionRequestPayload(
  event: HookEventName,
  scope: RunScope,
  cwd: string,
  toolName: string,
  toolInput: Record<string, unknown>,
  suggestions?: readonly unknown[]
): Record<string, unknown> {
  return {
    ...basePayload(event, scope, cwd),
    tool_name: toolName,
    tool_input: toolInput,
    ...(suggestions === undefined || suggestions.length === 0
      ? {}
      : { permission_suggestions: suggestions }),
  };
}

export function sessionStartPayload(
  event: HookEventName,
  scope: RunScope,
  cwd: string,
  source: "startup" | "resume" | "compact" | "fork"
): Record<string, unknown> {
  return { ...basePayload(event, scope, cwd), source };
}

export function stopPayload(
  event: HookEventName,
  scope: RunScope,
  cwd: string,
  stopHookActive: boolean
): Record<string, unknown> {
  return { ...basePayload(event, scope, cwd), stop_hook_active: stopHookActive };
}

export function subagentPayload(
  event: HookEventName,
  scope: RunScope,
  cwd: string,
  agentID: string,
  agentType: string
): Record<string, unknown> {
  return {
    ...basePayload(event, scope, cwd),
    agent_id: agentID,
    agent_type: agentType,
    stop_hook_active: false,
  };
}

export function notificationPayload(
  event: HookEventName,
  scope: RunScope,
  cwd: string,
  type: string,
  message: string,
  title?: string
): Record<string, unknown> {
  return {
    ...basePayload(event, scope, cwd),
    notification_type: type,
    message,
    title,
  };
}

export function compactPayload(
  event: HookEventName,
  scope: RunScope,
  cwd: string,
  trigger: "auto" | "manual"
): Record<string, unknown> {
  return { ...basePayload(event, scope, cwd), trigger, custom_instructions: "" };
}

export function sessionEndPayload(
  event: HookEventName,
  scope: RunScope,
  cwd: string,
  reason: string
): Record<string, unknown> {
  return { ...basePayload(event, scope, cwd), reason };
}

/**
 * Claude adds `agent_id` and `agent_type` to the common fields when an event
 * fires inside a subagent. OpenCode runs subagents as child sessions, so the
 * child session ID is the agent ID.
 */
export function withAgent(
  payload: Record<string, unknown>,
  agentID: string | undefined,
  agentType: string | undefined
): Record<string, unknown> {
  if (agentID === undefined) return payload;
  return { ...payload, agent_id: agentID, agent_type: agentType ?? "general" };
}

/** OpenCode error type/name → Claude StopFailure `error` matcher value. */
export function stopFailureType(error: Record<string, unknown>): string {
  const raw = `${typeof error.type === "string" ? error.type : ""} ${
    typeof error.name === "string" ? error.name : ""
  }`.toLowerCase();
  const data =
    typeof error.data === "object" && error.data !== null
      ? (error.data as Record<string, unknown>)
      : {};
  const status =
    typeof error.status === "number"
      ? error.status
      : typeof data.statusCode === "number"
        ? data.statusCode
        : undefined;
  if (status === 429 || raw.includes("rate")) return "rate_limit";
  if (raw.includes("auth") || status === 401 || status === 403) return "authentication_failed";
  // V1 names it `MessageOutputLengthError`; V2 reports the type `output-limit`.
  if (raw.includes("length") || raw.includes("output-limit")) return "max_output_tokens";
  if (raw.includes("model") && raw.includes("not")) return "model_not_found";
  if (status !== undefined && status >= 500) return "server_error";
  if (status !== undefined && status >= 400) return "invalid_request";
  return "unknown";
}

export function stopFailurePayload(
  scope: RunScope,
  cwd: string,
  error: Record<string, unknown>
): Record<string, unknown> {
  const message = typeof error.message === "string" ? error.message : undefined;
  const nested =
    typeof error.data === "object" && error.data !== null
      ? (error.data as Record<string, unknown>).message
      : undefined;
  const details = message ?? (typeof nested === "string" ? nested : undefined);
  const rawType =
    typeof error.type === "string"
      ? error.type
      : typeof error.name === "string"
        ? error.name
        : "unknown";
  return {
    ...basePayload("StopFailure", scope, cwd),
    error: stopFailureType(error),
    ...(details === undefined ? {} : { error_details: details, last_assistant_message: details }),
    // Pre-0.4 field names, kept for existing hooks.
    error_type: rawType,
    error_message: details,
  };
}
