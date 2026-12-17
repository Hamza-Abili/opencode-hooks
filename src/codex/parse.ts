import type { ParsedHooks } from "../parse.ts";
import {
  CODEX_HOOK_EVENTS,
  type CommandHook,
  type HookEntry,
  type HookEventName,
  type HookHandler,
  type UnsupportedHook,
} from "../types.ts";

export const CODEX_SUPPORTED_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "Stop",
  "SubagentStart",
  "SubagentStop",
  "PreCompact",
  "PostCompact",
  "SessionEnd",
] as const;

export const CODEX_EVENT_SET = new Set<string>(CODEX_HOOK_EVENTS);

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function positive(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function codexCommand(value: Record<string, unknown>): {
  handler: CommandHook | UnsupportedHook;
  warnings: string[];
} {
  const command = stringValue(value.command);
  if (command === undefined) {
    return {
      handler: { type: "unknown", reason: "Codex command hook without a command string" },
      warnings: [],
    };
  }
  const warnings: string[] = [];
  if (value.async === true) {
    warnings.push("Codex async hooks run synchronously in this bridge");
  }
  if (value.args !== undefined) warnings.push("Codex hooks do not support args; ignored");
  if (value.shell !== undefined) warnings.push("Codex hooks do not support shell; ignored");
  if (value.once !== undefined) warnings.push("Codex hooks do not support once; ignored");
  if (value.onFailure !== undefined) warnings.push("Codex hooks do not support onFailure; ignored");
  if (value.if !== undefined) warnings.push("Codex hooks do not support if; ignored");
  if (value.commandWindows !== undefined) {
    warnings.push(
      "Codex commandWindows is not supported; run OpenCode and Codex hooks under WSL or a POSIX shell"
    );
  }
  return {
    handler: {
      type: "command",
      command,
      timeout: positive(value.timeout),
      statusMessage: stringValue(value.statusMessage),
    },
    warnings,
  };
}

function normalizeCodexHandler(value: unknown): {
  handler: HookHandler;
  warnings: string[];
  unsupported: boolean;
} {
  if (!isObject(value)) {
    return {
      handler: { type: "unknown", reason: "Codex handler is not an object" },
      warnings: [],
      unsupported: true,
    };
  }
  switch (value.type) {
    case "command": {
      const parsed = codexCommand(value);
      return { ...parsed, unsupported: parsed.handler.type === "unknown" };
    }
    case "mcp_tool":
      return {
        handler: {
          type: "mcp_tool",
          reason: "Codex mcp_tool hooks need an MCP dispatcher; not supported by this bridge",
        },
        warnings: [],
        unsupported: true,
      };
    case "prompt":
    case "agent":
      return {
        handler: {
          type: "unknown",
          reason: `Codex parses but does not execute ${String(value.type)} handlers`,
        },
        warnings: [],
        unsupported: true,
      };
    case "http":
      return {
        handler: { type: "unknown", reason: "Codex does not support HTTP hook handlers" },
        warnings: [],
        unsupported: true,
      };
    default:
      return {
        handler: {
          type: "unknown",
          reason: `unsupported Codex hook type ${JSON.stringify(value.type ?? null)}`,
        },
        warnings: [],
        unsupported: true,
      };
  }
}

/**
 * Parse a Codex hooks map. The shape is intentionally close to Claude's
 * (`event -> [{ matcher, hooks }]`) but uses Codex event names, regex matchers
 * and Codex handler fields. Unsupported events and handlers are reported.
 */
export function parseCodexHooksMap(value: unknown, label: string): ParsedHooks {
  const entries: HookEntry[] = [];
  const warnings: string[] = [];
  const unsupportedEvents: string[] = [];
  const unsupportedHandlers: string[] = [];
  if (!isObject(value)) {
    return {
      entries,
      warnings: [`${label}: hooks is not an object`],
      unsupportedEvents,
      unsupportedHandlers,
      disabledAll: false,
    };
  }

  for (const [event, groups] of Object.entries(value)) {
    if (!CODEX_EVENT_SET.has(event)) {
      warnings.push(`${label}: unknown Codex hook event ${event}`);
      unsupportedEvents.push(event);
      continue;
    }
    if (!(CODEX_SUPPORTED_EVENTS as readonly string[]).includes(event)) {
      warnings.push(`${label}: unsupported Codex event ${event}`);
      unsupportedEvents.push(event);
      continue;
    }
    if (!Array.isArray(groups)) {
      warnings.push(`${label}: ${event} is not an array`);
      continue;
    }
    for (const groupValue of groups) {
      if (!isObject(groupValue)) {
        warnings.push(`${label}: ${event} contains a non-object group`);
        continue;
      }
      const matcher = stringValue(groupValue.matcher);
      if (matcher !== undefined && matcher !== "" && matcher !== "*") {
        try {
          new RegExp(matcher);
        } catch {
          warnings.push(`${label}: ${event}: invalid Codex matcher ${JSON.stringify(matcher)}`);
        }
      }
      const rawHooks = groupValue.hooks;
      if (!Array.isArray(rawHooks)) {
        warnings.push(`${label}: ${event} group has no hooks array`);
        continue;
      }
      const hooks: HookHandler[] = [];
      for (const raw of rawHooks) {
        const parsed = normalizeCodexHandler(raw);
        warnings.push(...parsed.warnings.map((warning) => `${label}: ${event}: ${warning}`));
        if (parsed.unsupported) {
          unsupportedHandlers.push(`${event}:${parsed.handler.type}`);
        }
        hooks.push(parsed.handler);
      }
      if (hooks.length === 0) continue;
      entries.push({ event: event as HookEventName, group: { matcher, hooks } });
    }
  }

  return { entries, warnings, unsupportedEvents, unsupportedHandlers, disabledAll: false };
}

/**
 * A Codex `hooks.json` wraps registrations under `hooks`; some tools also emit
 * a bare event map. Top-level `description` is metadata and is ignored.
 */
export function parseCodexHooksFile(value: unknown, label: string): ParsedHooks {
  if (isObject(value) && isObject(value.hooks)) return parseCodexHooksMap(value.hooks, label);
  if (isObject(value) && Object.keys(value).some((key) => CODEX_EVENT_SET.has(key))) {
    return parseCodexHooksMap(value, label);
  }
  return {
    entries: [],
    warnings: [`${label}: not a Codex hooks file (missing top-level "hooks" object)`],
    unsupportedEvents: [],
    unsupportedHandlers: [],
    disabledAll: false,
  };
}
