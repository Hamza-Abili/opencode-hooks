import { codexize } from "./codex/payload.ts";
import { type HookRuntime, mergeRunDecisions } from "./runtime.ts";
import type { DialectID, HookEventName, RunResult, RunScope } from "./types.ts";

export interface HostPayloads {
  readonly claude: Record<string, unknown>;
  readonly codex?: Record<string, unknown>;
}

/**
 * Small host-facing seam: build one Claude payload and, when a Codex source is
 * enabled, the equivalent Codex payload. The runtime selects the payload per
 * source dialect and merges the decisions.
 */
export function runHooks(
  runtime: HookRuntime,
  events: HookEventName | Partial<Record<DialectID, HookEventName>>,
  payloads: HostPayloads,
  scope: RunScope
): Promise<RunResult> {
  const codex =
    payloads.codex === undefined || !runtime.hasDialect("codex")
      ? undefined
      : codexize(payloads.codex);
  return runtime.runDialects(
    events,
    {
      "claude-code": payloads.claude,
      ...(codex === undefined ? {} : { codex }),
    },
    scope
  );
}

/**
 * Run a tool event whose OpenCode call maps to several Claude calls (one per
 * file of a patch). The Codex payload runs once, with the first Claude call;
 * decisions merge with deny > ask > allow. A tool-input rewrite is dropped when
 * more than one call ran, because it cannot be mapped back to one patch.
 */
export async function runToolHooks(
  runtime: HookRuntime,
  events: HookEventName | Partial<Record<DialectID, HookEventName>>,
  claude: readonly Record<string, unknown>[],
  codex: Record<string, unknown> | undefined,
  scope: RunScope
): Promise<RunResult> {
  const [first, ...rest] = claude;
  if (first === undefined) return await runHooks(runtime, events, { claude: {}, codex }, scope);
  if (rest.length === 0) return await runHooks(runtime, events, { claude: first, codex }, scope);
  const runs = await Promise.all([
    runHooks(runtime, events, { claude: first, codex }, scope),
    ...rest.map((payload) =>
      runHooks(
        runtime,
        typeof events === "string" ? events : { "claude-code": events["claude-code"] },
        { claude: payload },
        scope
      )
    ),
  ]);
  const decision = mergeRunDecisions(runs);
  // One OpenCode call (and one permission answer) covers every file of the
  // patch: an "allow" for one file must not approve the others. It holds only
  // when every per-file run allowed; ask/deny still win as usual.
  if (decision.permission === "allow" && runs.some((run) => run.decision.permission !== "allow")) {
    decision.permission = undefined;
    decision.systemMessages.push(
      "ignored allow: a hook allowed only some files of this patch; OpenCode asks as usual"
    );
  }
  if (decision.updatedInput !== undefined && decision.updatedInputDialect !== "codex") {
    decision.updatedInput = undefined;
    decision.systemMessages.push(
      "ignored updatedInput: this patch touches several files and cannot be rewritten per file"
    );
  }
  return {
    event: runs[0]?.event ?? (typeof events === "string" ? events : "PreToolUse"),
    decision,
    results: runs.flatMap((run) => run.results),
    durationMs: Math.max(...runs.map((run) => run.durationMs)),
  };
}
