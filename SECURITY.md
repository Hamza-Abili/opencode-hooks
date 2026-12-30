# Security

## The trust boundary

Claude Code and Codex hooks are scripts, HTTP calls, or model prompts that run at
agent lifecycle points. A command hook has the same filesystem, process, and network
access as the user running OpenCode. **The plugin does not sandbox hooks.** It
decides whether a hook is trusted, constrains its resources, and translates its
decision; it cannot make untrusted code safe.

Only enable hooks you have reviewed, and prefer user-level hooks over hooks
committed to a repository you do not control.

## Defaults

- `trust: "user"` trusts hooks from `~/.claude/settings.json`, the Claude
  managed settings file and the default `~/.codex/hooks.json`. Project, local,
  plugin, skill, agent, custom `CODEX_HOME` and explicit Codex project hooks are
  untrusted until approved.
- `trust: "prompt"` asks through OpenCode's permission UI before the first run
  of each hook (V2). A permission `evaluate` hook raises every `claude_hook`
  action to `ask` without downgrading an existing `deny`, so a permissive `*`
  rule cannot silently approve a hook.
  The prompt has a fingerprint resource. The message and the `command`
  metadata carry the full redacted command or prompt (every line, with line
  and byte counts). Hooks over 8 KiB are refused in prompt mode; trust them
  by fingerprint after review. Concurrent tool calls share one prompt per
  hook.
  Approvals are stored in
  `~/.config/opencode/claude-hooks-trust.json` with mode `0600`, keyed by a
  SHA-256 fingerprint of the hook definition. The path is not read from
  `XDG_CONFIG_HOME`, so a repository `.env` cannot relocate the store. An
  explicit `trustFile` option overrides it.
- `trust: "none"` runs only hooks listed in `trusted`.
- `trust: "all"` trusts everything and is intended for disposable or fully
  trusted repositories only.

A fingerprint covers the source path, event, matcher, command, arguments,
shell, URL, headers, prompt, model, `if` rule, `onFailure` and whether the hook
runs in the background, as `async` or as `asyncRewake`.
Editing any of them changes the fingerprint and requires a new approval.
`asyncRewake` hooks approved in 0.11.0 or earlier need a new approval, because
approving one now also covers starting paid turns with `allowAsyncWake`, and a
repository's own `opencode.json` can turn that option on. `async` hooks
approved in 0.10.0 or earlier need one because their output can now reach the
model. This also applies to fingerprints listed in `trusted`, on V1 too. The
text of the trust prompt and the doctor's list of untrusted hooks mark them,
but the terminal UI of OpenCode 2.2.1 and 2.6.7 does not display that text.
Hooks trusted by their source get this without a new approval: user and
managed ones by default, source IDs in `trusted`, and `trust: "all"`. This
includes the ability to wake the model when you enable `allowAsyncWake`. For
text left with `resume: false`, OpenCode can still send it to the model if the
terminal resumes waiting input during an interrupt.
The fingerprint hashes the command **text**, not the files it executes: a
hook that runs `${CLAUDE_PROJECT_DIR}/.claude/hooks/check.sh` keeps its
approval when `check.sh` changes. Review the scripts a hook runs, and do not
approve script-path hooks in repositories whose contents you do not control.

The trust store is written atomically under an advisory lock file and
re-read before each write; only the new approval is added on top of what is
on disk, so approvals from concurrent OpenCode instances merge and entries
removed by hand stay removed. A store that cannot be parsed is renamed to
`claude-hooks-trust.json.corrupt-<timestamp>` before a new one is written;
it is never silently overwritten.

Untrusted project and local settings cannot disable trusted hooks:
`disableAllHooks` in an untrusted file only drops that file's own hooks, and
its `enabledPlugins: false` cannot turn off a plugin a trusted scope enabled.
Plugin options themselves can also come from a project `opencode.json`;
OpenCode loads project plugins and their options, so options are not a
boundary against a malicious repository.
Timeout, `statusMessage` and `once` are presentation/operational fields and do
not trigger re-approval. Skill hooks are keyed by skill id and path, so two
skills with the same name cannot share trust.

## Environment

Command hooks do **not** inherit the ambient environment by default. The
allowlist is:

```text
PATH HOME USER LOGNAME SHELL TERM LANG TZ TMPDIR TEMP TMP
SYSTEMROOT WINDIR COMSPEC PATHEXT PWD  (+ LC_*)
```

The plugin adds `CLAUDE_PROJECT_DIR`, `CLAUDE_PLUGIN_ROOT`,
`CLAUDE_PLUGIN_DATA` and `CLAUDE_HOOK_EVENT` for Claude. Codex command hooks
use the same allowlist; `PLUGIN_ROOT`/`PLUGIN_DATA` and the Claude-compatible
plugin variables are set only when a plugin source supplies them. Codex plugin
discovery is not implemented in this release. API keys, cloud credentials and
provider tokens are therefore not passed accidentally. `inheritEnv: true`
removes this protection; `env` adds specific values.

This is defense in depth, not isolation: a hook can still read any file the
user can read.

## Execution limits

- Command hooks have a per-hook timeout (default 600s, hard ceiling 3600s)
  with process-group kill. HTTP hooks use an abort signal. Prompt hooks are
  capped at 30s by racing the provider call.
- stdout/stderr and HTTP response bodies are read through a hard
  `maxOutputBytes` cap; oversized HTTP responses are cancelled early.
- HTTP hooks disable redirects and can be limited with `httpAllowlist`.
- HTTP header interpolation only reads variables listed in `allowedEnvVars`.
- On V2, each session allows up to `maxStopContinuations` (default 3)
  consecutive `Stop` or `SubagentStop` continuations and up to 25 per user
  turn. Tool calls reset the consecutive count. Blocks and synchronous
  `additionalContext` share both limits. Once either limit is reached, the
  plugin reports it and discards both forms of synchronous continuation.
- On V2, `allowAsyncWake` is off by default. When on, a trusted
  `asyncRewake` hook can start a paid turn on exit 2 after a completed turn.
  The limit is 10 wake-ups per session between user prompts. `Stop` wake-ups
  also use the `Stop` continuation limits. Each copy needs a recognised
  user prompt for the session to open both budgets for wake-ups and
  synchronous top-level `Stop` continuations. Every reported move closes
  both budgets. A user prompt reopens them, including an API prompt without
  an automation marker. In sessions marked for memory maintenance,
  background text waits and the plugin skips `Stop` continuations. A
  failed session lookup drops the batch at background delivery or skips
  the top-level `Stop` continuation at idle.
  On a shared OpenCode server another project can see a compaction event
  and leave hook output as context for the session.
  If the next prompt matches a pending synchronous Stop continuation, the
  plugin skips UserPromptSubmit hooks and keeps both counts even if the user
  typed it. Reloading loses the counts and requires a new user prompt.
- Command-hook stdout is parsed as JSON when valid. Invalid JSON on exit 0 is
  treated as plain text, matching Claude Code; HTTP and prompt hooks reject
  invalid JSON instead. A malformed deny decision is therefore non-blocking,
  so test deny hooks. For background hooks the first line that is a JSON
  object without an `async` field is read even when the rest of stdout is not
  JSON.
- Prompt hooks use Claude's native `{ok, reason, impossible}` schema. `ok: false`
  rejects the event; `Stop`/`SubagentStop` allow the stop when `impossible` is
  true. Malformed or unrecognized prompt responses are errors, never silent
  allows.
- A hook that fails is non-blocking unless `onFailure: "block"` is set. A
  blocking policy applies to any command exit other than 0 or 2, even when the
  hook printed JSON, but not to Claude `async` or `asyncRewake` hooks, which
  cannot block. On `PermissionRequest`, exit code 2 is a failure and not a
  decision; `onFailure: "block"` denies the request.
- `PermissionRequest` hooks run only when OpenCode actually asks for permission.
  A hook decision can allow or deny that ask, but never overrides an existing
  deny rule and never runs on automatic allows. `updatedInput` and
  `updatedPermissions` are reported and ignored; `interrupt: true` (or
  `continue: false`) aborts the session on deny. Prompt hooks cannot decide this
  event and are skipped; the skip appears only in the trace.

## Data handling

- Hook payloads contain tool inputs and responses, prompt text, the final
  assistant reply (V2 Stop/SubagentStop), and session identifiers. They are
  sent to the hook process or HTTP endpoint, and by prompt hooks to the
  configured model, by design.
- On V2, Claude `PostCompact` payloads also contain the compaction summary,
  a digest of the conversation, usually written by the model, that can
  repeat anything from it, including pasted secrets.
- On V2, `additionalContext` and `systemMessage` from background hooks are
  sent to the model provider, and context from any hook can be stored in the
  session. `maxOutputBytes` limits each hook, not the total that waits for a
  session. Once the plugin sees a deletion, it drops pending background
  context from callbacks it already received for that session. If you restore
  the same ID, messages sent before the plugin saw the deletion and output
  from callbacks that arrive after the import can reach the restored session.
  Eligible `asyncRewake` exit-2 output uses stderr or, if blank, stdout.
  The plugin can save it in the session and send it to the model. The raw
  output does not go into the plugin log.
- `trace` is opt-in. Trace records contain event, source, handler type, status,
  exit code, duration and a redacted one-line message. They do not contain
  payloads or full command text.
- Trust-store records contain the source, label, redacted summary, timestamp
  and fingerprint, not the full command. Trust prompts (V2) pass the full
  redacted command to OpenCode's permission UI, which may not display it.
- Redaction is best effort. Do not put secrets in hook commands.

## Known limitations

- Command hooks are not sandboxed.
- An approval that could not be saved (for example, a read-only trust store)
  is honoured only until the OpenCode process exits; OpenCode asks again after
  a restart.
- `mcp_tool` and `agent` handlers are not executed for either dialect.
- On V2, MCP tools reach hooks as `mcp__<server>__<tool>`, matched against
  OpenCode's MCP server list when the tool is called. A tool from OpenCode or
  another plugin whose namespace equals a server's name gets that server's
  `mcp__` name, so a `PermissionRequest` allow written for the server also
  answers for it; tools that set a `permission` option keep their own names.
  If the server list cannot be read, the call fails when a `PreToolUse` or
  `PermissionRequest` hook exists; after the call, hooks see OpenCode's name
  instead, so `mcp__` PostToolUse hooks, including one that redacts output
  with `updatedMCPToolOutput`, do not run for it, and only a status line says
  so. V1 hooks see OpenCode's own name (`<server>_<tool>`), so write V1 guards
  for that name. Before 0.6.0, V2 hooks also got OpenCode's own name and
  `mcp__` guards did not run there.
- Claude `Read`, `Edit` and `Write` hooks receive the full `file_path`
  OpenCode uses, as Claude documents. Up to 0.7.0 they received the path as
  the model wrote it (patches excepted): a guard comparing full paths such as
  `$CLAUDE_PROJECT_DIR/.env` missed `.env` or `src/../.env` and let the call
  through. A guard that compares a relative path such as `.env` with the whole
  `file_path` no longer matches: compare the full path, match its end
  (`*/.env`), or use an `if` rule such as `Edit(.env)`, which matches both.
  On V1, when a `..` after a symbolic link leads to another folder, in an
  absolute path of a file tool other than `apply_patch`, hooks receive a path
  through the link's target, as the folders are when the hook runs. An
  existing guard written for the path as the model wrote it may no longer
  match there, so it may stop running: write it for the path hooks now
  receive. Symbolic links are not fully resolved, so a guard that must hold
  against links should resolve `file_path` with `realpath`, not lexically.
  The README lists the V2 cases where OpenCode
  opens another file than the one reported. On V1, a file tool call for `~/x`
  matches as OpenCode 1 opens it, a file in a folder named `~` in the project;
  a rule written as `~/x` still means a file under home. The `path` of `Grep`
  and `Glob` stays as written, and Codex hooks still get the path as the model
  wrote it.
- On OpenCode 2, a `SessionStart` hook with a `startup` matcher skips
  sessions reported as `resume` or `fork`. Use `startup|resume|fork` to
  cover those sessions too, or omit the matcher to include compactions.
  After a restart, a session without a fork record, an outcome or an
  assistant message in its active history (after the newest completed
  compaction) still reports `startup`, even if older assistant messages
  exist before a compaction. `clear` is never emitted. A fork interrupted
  before its first outcome reports `fork`. A failed source lookup reports
  `startup` and shows a status message.
- On V2, code mode (`execute`) runs every `tools.*` call through the tool
  hooks under the tool's own name, and so does a top-level call to a tool
  that OpenCode offers only in code mode. Some code-mode operations are not
  tools and reach no tool hook: `fetch` from a script, also in an
  automation's code action (OpenCode's `webfetch` permission rules still
  apply); an automation's shell command, which OpenCode checks against the
  shell rules when `automation_create` or `automation_update` sets it, not on
  each run; and, when enabled, full code mode's
  `Bun.file`/`Bun.write`/`Bun.Glob` and code-mode `agent()` (the child
  session's own tool calls are hooked). So `Bash`, `WebFetch`, `Read`,
  `Write`, `Edit`, `Glob` and `Agent` guards do not cover these paths.
  Denying the `execute` permission turns code mode off and closes all of them
  except automation shell commands: OpenCode then offers `automation_create`
  and its other code-mode tools directly. Close those with
  `"automations": false`, or with a `PreToolUse` hook on
  `automation_create|automation_update`, which sees the command in
  `tool_input.action.command`. A `PreToolUse` hook on `execute` gets the
  script in `tool_input.code` and can deny it, but it never sees an
  automation's runs, and reading a script is not a reliable filter.
  `full_codemode` and `codemode_agents` are off by default in release
  builds. A project's own OpenCode config ranks above yours and can turn
  them, automations or `execute` back on;
  `OPENCODE_FLAGS=-full_codemode,-codemode_agents` and managed settings take
  precedence over it.
- Claude `Setup` is not emitted. Claude `PermissionRequest` runs only on actual
  OpenCode asks on V2, omits `permission_suggestions`, skips prompt handlers
  (trace only), and ignores `updatedInput`/`updatedPermissions` with a status
  warning. V1 declares `permission.ask` in its plugin types, but the 1.19.5 host
  never triggers it, so V1 cannot decide this event.
- Codex `PermissionRequest`, `PreModelRequest`, `PostModelRequest` and
  `Interrupt` are not emitted. Codex inline `config.toml` hooks, managed inline
  hooks, plugins and async delivery are not implemented. Managed
  `requirements.toml`, legacy `managed_config.toml`, managed `config.toml`
  policy and managed system `hooks.json` are read with Codex layer precedence;
  `allow_managed_hooks_only` is honoured from `requirements.toml` only. Invalid
  or unreadable policy files and managed inline hooks fail closed. An invalid
  or unreadable user `config.toml` skips user and project Codex sources. macOS
  MDM-managed Codex preferences are not read; use the managed directory for
  policy.
- Codex policy parsing uses the host Bun's TOML parser in the plugin. It is
  tested with Bun 1.4.3; older Bun parsers may accept malformed TOML, so use a
  current Bun when managed policy enforcement matters. The Node CLI bundles
  smol-toml and is not affected.
- Codex `apply_patch` hook input is synthesised from OpenCode edit arguments and
  is approximate; `updatedInput` rewrites for `apply_patch` are not applied.
- Codex matchers use JavaScript `RegExp`; Rust-specific regex constructs are
  not guaranteed.
- V1 has no interactive trust prompt; project hooks stay untrusted unless
  listed in `trusted`.
- V1 `ask` decisions are denied because the legacy API cannot prompt from that
  hook.
- The Node CLI uses a small built-in YAML subset; OpenCode's Bun runtime uses
  `Bun.YAML`.
- Windows is not supported or tested. Use WSL. Codex `commandWindows` is
  reported and ignored rather than selecting a native Windows command path.
- OpenCode V2 must be 2.2.1 or newer for Stop/SubagentStop (`experimental.idle`).

## Reporting

Open a private security advisory on GitHub:
<https://github.com/Hamza-Abili/opencode-hooks/security/advisories/new>

Do not include live credentials in a report. A minimal reproduction with fake
values is enough.
