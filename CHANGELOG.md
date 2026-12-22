# Changelog

## 0.3.3

Symlink containment hardening for hook paths.

- The managed-settings guard in Claude discovery now compares canonical paths,
  so a managed-settings path pointing inside a project directory spelled
  through a symlink no longer bypasses the guard and loads as trusted managed
  settings (#27).
- Plugin hook containment now compares canonical paths too. A manifest hooks
  entry or the implicit `hooks/hooks.json` that resolves outside the plugin
  root through a symlink is rejected; a symlinked plugin install path and
  symlinks inside the root keep working (#28).
- Added regression tests for both escape directions and the implicit plugin
  hook file.

## 0.3.2

Claude discovery fixes from @aaron13100 (#25, #26).

- A symlinked home directory (for example `/home` -> `/var/home` on Fedora
  Atomic) is now recognised as the home directory, so user settings,
  skills-directory plugins and subagent hooks still load once when the host
  passes the other path spelling. The check compares real paths and falls back
  to `resolve()` when `realpath` fails.
- Claude `settings.json` files without a `hooks` key (for example files that
  only set permissions, a model or env) no longer produce a
  `hooks is not an object` doctor warning. A present but non-object `hooks`
  value still warns, and plugin hook files still require `hooks`.
- Added regression tests for both cases.

## 0.3.1

Claude discovery fix when the project directory is the home directory.

- When OpenCode starts in the home directory, Claude discovery no longer reads
  `~/.claude/settings.json`, skills-directory plugins and subagent definitions a
  second time as project sources. Each source now appears once, so its hooks
  run once. User settings stay trusted and `.claude/settings.local.json` keeps
  its local, untrusted scope. Codex discovery already deduplicated these paths.
  Reported in #24 and fixed in #23 by @aaron13100.
- Added a regression test for discovery with the home directory as project.

## 0.3.0

Native PermissionRequest support.

- Added Claude `PermissionRequest` hooks for V2 only, run from the permission
  `evaluate` hook for real OpenCode permission asks. A hook can allow or deny
  with `hookSpecificOutput.decision`; deny messages flow to V2's permission
  result, and deny with `interrupt: true` (or `continue: false`) interrupts the
  session. V1 declares `permission.ask` in its plugin types, but the 1.19.5 host
  never triggers it, so V1 does not claim this event. Initial `deny` rules are
  never downgraded and automatic allows never run the hook.
- PermissionRequest hooks receive `tool_name` and `tool_input` without
  `tool_use_id`, using the same Claude tool-name and input mapping as
  `PreToolUse`. `if` rules and tool matchers work on the event. OpenCode does not
  expose `permission_suggestions`, so that field is omitted.
- Honest limits: `updatedInput` and `updatedPermissions` are parsed
  but reported as ignored because OpenCode has no rewrite/update path at the
  permission boundary; prompt handlers on PermissionRequest are skipped
  (trace only) because their `ok` result cannot decide this event; exit code 2
  is a failure, not a decision, and only denies when `onFailure: "block"` is
  set.
- Removed the ambiguous Codex `commandWindows` override. It is now parsed only
  to warn that OpenCode hooks must run under WSL or a POSIX shell on Windows.
- Added tests for PermissionRequest output parsing, exit-code handling, `if`
  rules, runtime matching, V2 evaluate behaviour, cache cleanup and Codex
  `commandWindows` warnings.

## 0.2.1

Security and compatibility release.

- Fixed GHSA-fqm2-gmjc-6hg4 (reported by j-256): managed Codex policy
  parsing. `features.hooks = false` is now read as TOML in every valid form,
  including quoted keys, dotted keys and inline tables, and the
  `feature_requirements` alias is accepted in `requirements.toml`. The legacy
  `/etc/codex/managed_config.toml` config layer is honoured with Codex layer
  precedence, and user config now correctly overrides the system config layer.
  `allow_managed_hooks_only` remains requirements-only, and invalid or
  unreadable managed policy fails closed instead of loading user hooks.
- An invalid or unreadable user `config.toml` now skips user and project Codex
  sources and reports a diagnostic.
- Codex matchers now treat plain tool names and `|`-separated alternatives
  exactly; regex matchers are unchanged. `apply_patch` matches the `Edit` and
  `Write` aliases, and V1/V2 preserve the original patch text.
- `Stop`, `SubagentStop` and `PostToolUse` treat non-zero exits as failures,
  require a non-empty block reason, and keep model-facing feedback together with
  `additionalContext`.
- Added the MIT hook conformance corpus and catalog from
  j-256/opencode-harness-hooks. Fixtures are reference material; executable
  cases cover Stop decisions, matcher semantics, patch input and feedback.
- Codex policy parsing uses Bun's TOML parser in the plugin and a bundled
  smol-toml parser in the Node CLI, preserving zero runtime dependencies.

## 0.2.0

Universal hook bridge release. Claude Code behaviour is preserved; Codex support
is additive and opt-in.

- Renamed the package to `@hamzaabili/opencode-hooks`. The previous
  `@hamzaabili/opencode-claude-hooks` name remains available as a compatibility
  shim for Claude-only installs.
- Added a Codex dialect: `hooks.json` discovery, regex matchers, Codex payloads,
  Codex output parsing, deny/allow/`updatedInput`, `PostToolUse` feedback,
  `Stop` continuation and `continue: false` precedence.
- Codex is opt-in through `dialects` and `codexSources`; an upgrade never starts
  Codex hooks by surprise. Managed policy (`features.hooks = false`,
  `allow_managed_hooks_only = true`) is read from the platform managed
  `requirements.toml`/`config.toml`, and system `hooks.json` is discovered as a
  managed source. Unreadable or inline managed policy fails closed.
- Codex support covers `SessionStart`, `UserPromptSubmit`, `PreToolUse`,
  `PostToolUse`, `Stop`, `SubagentStart`, `SubagentStop`, `PreCompact`,
  `PostCompact` and `SessionEnd` with command handlers.
- Codex `PermissionRequest`, `PreModelRequest`, `PostModelRequest`,
  `Interrupt` and `mcp_tool` are reported as unsupported. Inline `config.toml`
  hooks and inline managed hooks in `requirements.toml` are reported; Codex
  plugin discovery and Windows are not implemented. `commandWindows` is parsed
  but only used on Windows.
- Added a dialect-aware doctor, CLI `--dialect` and `--codex-source`, and a
  Codex source matrix in the README.
- Kept the legacy trust store filename, `claude_hooks_status` tool and
  `/claude-hooks` command so existing users keep their approvals and workflow.

## 0.1.3

Compatibility and hardening release.

- Prompt hooks enforce their timeout (default 30s) even when the provider
  cannot cancel the request.
- `statusMessage` is honoured for command, HTTP and prompt hooks.
- V1 maps a child session going idle to `SubagentStop` instead of `Stop`.
- V2 `PostToolUseFailure` includes the `error` field in the hook payload.
- The V2 permission evaluator never downgrades an existing `deny` to `ask`.
- Trust and doctor summaries omit HTTP query strings so tokens are not shown.
- `doctor --trust none|prompt` is parsed correctly and no longer consumes the
  following flag. The built CLI entry point is detected under Node, Bun and
  symlinked installs; smoke covers the built artifact under both runtimes.
- Clarify that malformed JSON on command exit 0 is plain text, matching Claude
  Code.

## 0.1.2

Security fix.

- Prompt hooks now honour Claude's native `{ok, reason, impossible}` response
  schema. `ok: false` rejects the event instead of becoming a successful no-op,
  and `Stop`/`SubagentStop` honour `impossible: true`. Unrecognized or
  malformed prompt responses are errors, never silent allows. Command-style
  prompt responses remain supported as a compatibility fallback.
- A `PostToolUseFailure` block reason is appended to the V2 tool error while
  preserving the `Tool.Error` instance.

## 0.1.1

Security fix.

- `onFailure: "block"` is no longer bypassed when a command hook prints valid
  JSON and exits with a status other than 0 or 2. The blocking failure policy
  now wins over the hook's JSON decision. Exit 0 and exit 2 keep their existing
  behaviour, and nonzero-exit JSON remains non-blocking when no blocking
  policy is set.

## 0.1.0

First release.

- OpenCode V2 and V1 adapters in one package.
- Discovers hooks from user, project, local, managed, plugin, skill and
  subagent sources.
- Events: `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`,
  `PostToolUseFailure`, `Stop`, `SubagentStart`, `SubagentStop`, `PreCompact`,
  `PostCompact`, `SessionEnd`, `Notification`, `StopFailure`.
- Handler types: `command` (shell/exec form), `http`, `prompt` (opt-in).
- Claude decision schema: exit codes, `permissionDecision`, `updatedInput`,
  `additionalContext`, `customInstructions`, `continue`, `stopReason`,
  `systemMessage`, legacy `decision`.
- Matchers and `if` permission rules, including Bash subcommand matching.
- Trust modes (`user`, `all`, `none`, `prompt`), SHA-256 fingerprints and a
  `0600` trust store.
- Environment allowlist, timeouts, process-group kill, output caps, HTTP
  allowlist and redirect blocking.
- `claude_hooks_status` tool, `/claude-hooks` command and `doctor` CLI.
- Opt-in redacted JSONL trace.
- Claude exit-code contract: plain text, JSON on any exit code, exit 2 wins.
- Merged `disableAllHooks`, managed-only mode, plugin force-enable exemption.
- Trust fingerprints include source path, event, matcher, `onFailure`, `async`.
- Serialized trust-store writes and unique temporary files.
- V1 `filePath` translation and agent activation.
- V2 model references use `{ providerID, id }`; prompt failures honour `onFailure`.
- `continue:false` stops instead of continuing; Stop `additionalContext` continues.
- Subagent `Stop` hooks map to `SubagentStop`.
- HTTP bodies are streamed with a hard cap.
- Expanded `if` matching (`:*`, wrappers, `&`, uncertain dynamic commands).
- 160+ unit/contract tests, live V1 and V2 harnesses, GitHub Actions CI.
