# opencode-hooks

[![CI](https://github.com/Hamza-Abili/opencode-hooks/actions/workflows/ci.yml/badge.svg)](https://github.com/Hamza-Abili/opencode-hooks/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/%40hamzaabili%2Fopencode-hooks)](https://www.npmjs.com/package/@hamzaabili/opencode-hooks)
[![npm downloads](https://img.shields.io/npm/dt/%40hamzaabili%2Fopencode-hooks)](https://www.npmjs.com/package/@hamzaabili/opencode-hooks)
[![GitHub stars](https://img.shields.io/github/stars/Hamza-Abili/opencode-hooks?style=social)](https://github.com/Hamza-Abili/opencode-hooks/stargazers)
[![license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

**Run Claude Code and Codex hooks natively in OpenCode V1 and V2.**

`opencode-hooks` reads the native configuration you already use — Claude Code
settings, plugins, skills and subagent frontmatter, and Codex `hooks.json` — and
executes it at the matching OpenCode lifecycle point. One package, two dialects,
no wrapper binary, no daemon, zero runtime dependencies.

```text
Claude Code settings / plugins / skills ─┐
                                          ├─▶ discovery ─▶ trust ─▶ execute ─▶ decision
Codex hooks.json                         ─┘                                      │
                                                                          OpenCode hooks
```

The previous package name, `@hamzaabili/opencode-claude-hooks`, is retained for
existing Claude-only installs. New installs should use
`@hamzaabili/opencode-hooks`.

## Why

Hooks are small, useful, and already written: block `rm -rf`, run a formatter
after edits, inject project context at session start, validate a prompt, stop a
turn until tests pass. Moving between harnesses should not mean rewriting them.

Most compatibility packages cover commands, agents, skills or provider auth,
but not the hook runtime. This plugin is the missing layer, with the safety rails
a hook runner needs: explicit trust, timeouts, output limits, environment
minimisation, and an honest compatibility report.

## Install

### OpenCode V2

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "@hamzaabili/opencode-hooks",
      "options": { "trust": "user" }
    }
  ]
}
```

### OpenCode V1

V1 uses the legacy `plugin` list (singular) and the same package:

```jsonc
{
  "plugin": [
    ["@hamzaabili/opencode-hooks", { "trust": "user" }]
  ]
}
```

V2 requires OpenCode **2.2.1 or newer** (the first release with the
`experimental.idle` hook used for Stop/SubagentStop) and is tested on 2.7.0;
V1 requires 1.19.5 or newer. Windows is not supported or tested; use WSL.

Restart OpenCode. The plugin logs:

```text
[opencode-hooks] ready (sources=2, trust=user)
```

Claude Code discovery is unchanged and enabled by default. It reads:

- `~/.claude/settings.json`
- `<project>/.claude/settings.json`
- `<project>/.claude/settings.local.json`
- the managed settings file, when present
- enabled Claude plugins (`hooks/hooks.json`, manifest `hooks` paths and inline hooks)
- `.claude/skills/*` plugins enabled with `@skills-dir`
- Claude subagent frontmatter (`~/.claude/agents`, `.claude/agents`)
- OpenCode skills with `hooks:` frontmatter (V2 registry, V1 filesystem scan)

When the project directory is your home directory, the plugin loads user
settings, skills-directory plugins and subagent hooks once, including when one
of the two paths reaches the home directory through a symlink. It still reads
`.claude/settings.local.json` with its usual project trust rules.

Untrusted project and local settings cannot weaken your user policy:
`disableAllHooks` there only switches off that file's own hooks, and an
`enabledPlugins: false` cannot turn off a plugin your user settings enabled.
Both are reported as `ignored: untrusted …` warnings in the doctor. Trust the
settings source (its source ID in `trusted`, or `trust: "all"`) to get
Claude's normal precedence back.

### Codex

Codex support is opt-in so upgrading a Claude-only install never starts a new
set of hooks by surprise.

Enable Codex user hooks (`$CODEX_HOME/hooks.json` or `~/.codex/hooks.json`):

```jsonc
{
  "plugins": [
    {
      "package": "@hamzaabili/opencode-hooks",
      "options": {
        "trust": "user",
        "dialects": ["claude-code", "codex"]
      }
    }
  ]
}
```

Add project or system sources explicitly:

```jsonc
{
  "plugins": [
    {
      "package": "@hamzaabili/opencode-hooks",
      "options": {
        "trust": "user",
        "dialects": ["claude-code", "codex"],
        "codexSources": [".codex", "/etc/codex/hooks.json"]
      }
    }
  ]
}
```

Codex project hooks are untrusted by default, like Claude project hooks. A
directory source looks for `hooks.json` and `.codex/hooks.json`. Inline
`[hooks]` in `config.toml` and inline managed hooks in `requirements.toml` are
reported as unsupported. Codex plugin discovery and native Windows are not
implemented; run OpenCode and Codex hooks under WSL or a POSIX shell.
`commandWindows` is reported as unsupported and ignored rather than selecting
an ambiguous Windows command path.

The bridge's trust store is not Codex's native `/hooks` review. `trust: "user"`
trusts the default user/managed sources for both dialects; project sources,
custom `CODEX_HOME` locations and explicit cross-project `codexSources` require
an explicit fingerprint or `trust: "prompt"`.

Managed policy is read from the platform managed root (`/etc/codex` by default):
`requirements.toml`, legacy `managed_config.toml`, and `config.toml`; managed
system `hooks.json` is considered whenever Codex hooks are enabled, including
`codexSources`-only installs. `features.hooks = false` is honoured from those
files with Codex's layer precedence: an enforced `requirements.toml` value wins
over legacy `managed_config.toml`, which wins over the user `config.toml`, which
wins over the system `config.toml`. The `feature_requirements` alias and
`allow_managed_hooks_only = true` are read from `requirements.toml` only; the
latter restricts discovery to the managed `hooks.json` when hooks are enabled.
An explicit project source still honours its own `config.toml`
`features.hooks = false` as a project-local opt-out. Managed inline hooks and
invalid or unreadable managed policy fail closed (no Codex sources loaded). An
invalid or unreadable user `config.toml` also skips user and project sources.
macOS MDM-managed preferences are not read; use the managed directory for
policy.

## Quick start

### Claude Code

Keep your existing hook:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash",
        "hooks": [
          {
            "type": "command",
            "command": "${CLAUDE_PROJECT_DIR}/.claude/hooks/block-rm.sh"
          }
        ]
      }
    ]
  }
}
```

`block-rm.sh` is the canonical Claude example:

```sh
#!/bin/sh
COMMAND=$(cat | jq -r '.tool_input.command')

if echo "$COMMAND" | grep -q 'rm -rf'; then
  jq -n '{
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: "Destructive command blocked by hook"
    }
  }'
else
  exit 0
fi
```

OpenCode now blocks the same command, with the same reason shown to the model.
`updatedInput`, `additionalContext`, exit code `2`, `continue: false` and
`systemMessage` work as documented by Claude Code. `suppressOutput` is parsed
but has no effect in OpenCode.

### Codex

Keep your existing `~/.codex/hooks.json`:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "^Bash$",
        "hooks": [
          {
            "type": "command",
            "command": "python3 ~/.codex/hooks/block_rm.py"
          }
        ]
      }
    ]
  }
}
```

Codex matches plain tool names and `|`-separated names exactly. Other patterns use regular expressions. The `apply_patch` tool also matches the `Edit` and `Write` aliases. Hooks receive Codex JSON on stdin with `session_id`, `cwd`, `hook_event_name`, `tool_name`, `tool_input`, `tool_use_id`, and `permission_mode`. The bridge supplies `null` for `transcript_path`, for `agent_transcript_path` on `SubagentStop`, and for `last_assistant_message` on `Stop` and `SubagentStop` when no reply is available.

## Compatibility

### Claude Code events

| Event | V2 | V1 | Notes |
| --- | --- | --- | --- |
| `SessionStart` | yes | yes | See [SessionStart sources](#sessionstart-sources). After a compaction, `compact`-matched hooks run and the context of the synchronous ones is part of the system prompt of every later request of the conversation, until the next compaction (V2 `context` hook, V1 system transform). It is kept in memory, so it is gone when OpenCode restarts, reloads (`/reload`), unloads an idle project or moves the session to another folder. OpenCode 1 does not tell plugins about a move, so there a session that moves away and comes back gets the context it had in that folder. A fork does not get the context of the session it was made from. Undoing the messages back to before a compaction brings back the context from before it. The context of the last 32 hook runs is kept for that. On V1, the requests for titles and compaction summaries get it too, because OpenCode 1 passes them through the same transform. On V2, those requests and `generate` calls, such as the `/goal` reviewer's, do not get it, and neither does OpenCode's own `claude-agent` provider, which copies the system prompt before plugins add to it. |
| `UserPromptSubmit` | yes | yes | Can add context or block; V1 blocks by throwing before the turn. |
| `PreToolUse` | yes | yes | Deny, ask, allow and `updatedInput`. `allow` means the hook has no objection; OpenCode's own permission rules still apply. V1 has no interactive ask, so `ask` is denied. For a shell call with its own `workdir`, the hooks of that call (also `PostToolUse`, `PostToolUseFailure` and `PermissionRequest`) receive the folder as `cwd`, while the hook command still starts in the project folder. OpenCode 2's experimental `machines` feature is not covered: a `machine:/path` folder is read as a folder name under the project folder, and the `cd` tool is not followed. A folder that another plugin changes with `shell.create.before` is not followed either, and in a workspace (sandbox) location `~` is expanded with this machine's home, not the sandbox's. On V2, a subagent call that names a model passes it to the tool hooks as `model`: OpenCode's `provider/model` ID with the `#variant` removed, such as `openai/gpt-5.2`; for `anthropic` models the `anthropic/` prefix is dropped too, so `anthropic/claude-haiku-4-5#high` arrives as `claude-haiku-4-5`. Claude Code sends an alias such as `haiku` there, so a hook that expects the alias has to look for it inside the ID, and a provider-based guard has to treat bare Anthropic names as Anthropic. No `effort` is sent. A call that names no model has no `model` field, and hooks do not see which model OpenCode picks. `updatedInput` cannot change a subagent call: a call that runs keeps the model it named, and the plugin warns that the change was ignored. `Agent(...)` rules still compare only the subagent type. V1's `task` tool takes no model. |
| `PermissionRequest` | yes | no | V2 only. Runs only for real OpenCode permission asks, never overriding a deny rule and never on automatic allows, through V2's permission `evaluate` hook. V1 declares `permission.ask` in its types, but the 1.19.5 host never triggers it, so V1 does not decide this event. `updatedInput` and `updatedPermissions` are reported and ignored. Exit code 2 is not a decision; `onFailure: "block"` denies. Prompt handlers are skipped (trace only). |
| `PostToolUse` | yes | yes | `additionalContext` is appended to the tool result. `decision: "block"` appends the `reason` next to the original output, as in Claude; `updatedToolOutput` (and `updatedMCPToolOutput` for MCP tools) replaces the output the model sees. `tool_response` is structured for `Bash` (`stdout`, `stderr`, …), `Write`/`Edit` (`filePath`, `success`, `output`); other tools get a string preview. |
| `PostToolUseFailure` | yes | no | V1 has no reliable failure hook. |
| `Stop` | yes | partial | V2 continues with a synthetic message. V1 only observes. `onFailure` has no effect here, as in Claude. Blocks and synchronous `additionalContext` both count toward `maxStopContinuations` in a row (reset by tool calls) and 25 per user turn. With `allowAsyncWake`, wakes from `Stop` share these limits. Once either limit is reached, the plugin reports it and skips the continuation. |
| `SubagentStart` | yes | partial | V1 reports the child session; agent type may be `general`. |
| `SubagentStop` | yes | partial | V2 applies the same consecutive and per-turn continuation caps as `Stop` for the child session; wake budgets and maintenance skips apply only to top-level `Stop`. V1 observes child idle via `session.created`/`parentID`. |
| `PreCompact` | yes | yes | Hook instructions are added to the compaction prompt; blocking is not honoured. On V2 `trigger` is `manual` for a compaction that was asked for (`/compact`, a compact API call, or a plugin, as the `/goal` reviewer does when its own request is too large) and `auto` when OpenCode starts one itself. A summary that V2 prepares ahead runs these hooks as `auto` at that moment, and a `/compact` that reuses it does not run them again. A summary still being prepared as a new `/compact` arrives can be reported as `manual`. V1 always reports `auto`. |
| `PostCompact` | yes | yes | Observational. On V2 `trigger` is OpenCode's own reason and `compact_summary` holds the summary, which is empty when the provider compacts natively. V1 reports `auto` and no summary. |
| `SessionEnd` | yes | yes | Fired on session deletion, not on process exit. |
| `Notification` | yes | partial | Permission requests; V1 shape is limited. |
| `StopFailure` | yes | yes | Observational. Receives Claude's `error` (also the matcher value), `error_details` and `last_assistant_message` (the error text); the older `error_type`/`error_message` fields stay as aliases. |

Claude events recognised but **not** executed: `Setup`,
`UserPromptExpansion`, `PermissionDenied`,
`PostToolBatch`, `MessageDisplay`, `TaskCreated`, `TaskCompleted`,
`TeammateIdle`, `InstructionsLoaded`, `ConfigChange`, `CwdChanged`,
`DirectoryAdded`, `FileChanged`, `WorktreeCreate`, `WorktreeRemove`,
`PreModelSwitch`, `PostModelSwitch`, `Elicitation`, `ElicitationResult`,
`Interrupt`, `PreSkillShellCommand`. The
doctor lists them explicitly; they are never silently dropped.

### Codex events

| Event | V2 | V1 | Notes |
| --- | --- | --- | --- |
| `SessionStart` | yes | yes | See [SessionStart sources](#sessionstart-sources). After a compaction, context is kept as for Claude. |
| `UserPromptSubmit` | yes | yes | Can add context or block. |
| `PreToolUse` | yes | yes | Deny, allow and `updatedInput` for `Bash`/MCP; structured edit/write inputs are approximate. |
| `PostToolUse` | yes | partial | Context and result replacement; `continue: false` replaces the result and continues. V1 `tool.execute.after` is success-only, so failed Bash calls are not covered. |
| `Stop` | yes | partial | V2 continues with a synthetic message. V1 only observes. |
| `SubagentStart` | partial | partial | Child-session mapping is best-effort; V2 does not inject the hook's `additionalContext`. |
| `SubagentStop` | yes | partial | V1 observes; V2 can continue. |
| `PreCompact` | yes | yes | Context is added to the compaction prompt; cancellation is not wired. `trigger` is set as for Claude. |
| `PostCompact` | yes | yes | Observational. `trigger` is set as for Claude. |
| `SessionEnd` | yes | yes | Fired on session deletion; Codex's 1s/3s timeout clamp is applied. |

Codex events recognised but **not** executed: `PermissionRequest`,
`PreModelRequest`, `PostModelRequest`, `Interrupt`. `mcp_tool` handlers are
parsed and reported but not dispatched. `prompt`/`agent` handlers are skipped
by Codex itself and are reported here too. Codex has no HTTP handler.

### SessionStart sources

On OpenCode 2, the plugin sets the initial `source` before matching the
session's SessionStart hooks on the first prompt with text or the first
primary model request handled by that plugin instance. A prompt with
no text, such as an attachment-only prompt, can reach SessionStart
through its primary model request.

- `resume` if OpenCode recorded an outcome for an earlier run.
- `fork` if OpenCode records a fork and no outcome. This includes a fork
  whose first run was cut off after it saved a reply.
- `resume` if the active history (the messages after the newest completed
  compaction) contains an assistant message and the session has neither an
  outcome nor a fork record.
- `startup` otherwise. This includes restarting a session without a fork
  record before it saves an outcome or an assistant message, and a session
  restarted after a compaction with no outcome and no new assistant message.

A failed source lookup also reports `startup` and shows a status message.
`clear` is never emitted. A `startup` matcher skips sessions that report
`resume` or `fork`. Use
`startup|resume|fork` to cover all three initial sources, or omit the
matcher to include `compact` too. OpenCode 1 reports `startup` on first use
and `compact` after compaction.

### Handler types

| Type | Claude | Codex | Notes |
| --- | --- | --- | --- |
| `command` | yes | yes | JSON on stdin, exit code 2, timeout, `statusMessage`. Claude also supports `args`, `shell`, `once`, `async` and `asyncRewake` (V2 can deliver their context and opt in to wake-ups), `onFailure` and `if`. Codex `async` runs synchronously with a warning; Codex `commandWindows` is reported and ignored, so use WSL or a POSIX shell. |
| `http` | yes | no | Claude only: POST JSON, header env interpolation, host allowlist, no redirects. |
| `prompt` | V2 only | no | Claude opt-in with `allowPromptHooks`; Codex parses but does not execute it. |
| `mcp_tool` | no | no | Both report it as unsupported; it needs an MCP dispatcher the plugin API does not expose. |
| `agent` | no | no | Needs a nested agent runner. |

## Doctor

V2 exposes a `claude_hooks_status` tool and a `/claude-hooks` command. The names
are retained for compatibility and report both dialects. The same report is
available without OpenCode:

```sh
npx @hamzaabili/opencode-hooks doctor
npx @hamzaabili/opencode-hooks doctor --json --directory ./repo
npx @hamzaabili/opencode-hooks doctor --dialect codex --codex-source ./.codex
```

It lists every source, dialect, scope, trust state, event/handler count,
unsupported entries, and untrusted fingerprints. V1 has no dynamic command/tool
registry, so use the CLI for the same report.

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `trust` | `"user"` | `user` trusts user/managed settings; `all` trusts everything; `none` only trusts `trusted`; `prompt` raises `claude_hook` permission checks to `ask` through an evaluate hook (V2), never downgrading an existing `deny`. |
| `trusted` | `[]` | Trusted hook fingerprints or source IDs (e.g. `project:/path/.claude/settings.json`, which also lets that file's `disableAllHooks`/`enabledPlugins` apply). |
| `trustFile` | `~/.config/opencode/claude-hooks-trust.json` | Trust store, written atomically with mode `0600`. The legacy filename is kept so existing approvals survive the rename. `XDG_CONFIG_HOME` is not used, so a repository `.env` cannot relocate it. |
| `dialects` | `["claude-code"]` | Enabled native dialects. Add `"codex"` to auto-discover Codex user hooks. `codexSources` enables Codex even when this list is Claude-only. |
| `codexSources` | `[]` | Explicit Codex `hooks.json` files or project directories. Project hooks stay untrusted by default. |
| `managedSettings` | system path | Explicit Claude managed settings file; must be outside the project. |
| `sources` | `[]` | Extra Claude settings files or directories. |
| `plugins` | `[]` | Extra Claude plugin directories. |
| `disabledEvents` | `[]` | Events to skip entirely. |
| `allowHttpHooks` | `true` | Disable Claude HTTP hooks. |
| `allowPromptHooks` | `false` | Enable Claude prompt hooks (they spend model tokens). |
| `allowAsyncWake` | `false` | Let eligible Claude `asyncRewake` hooks start a turn on V2. Each wake-up spends model tokens. |
| `httpAllowlist` | `[]` | Allowed hostnames (supports `*`); empty allows any host. |
| `inheritEnv` | `false` | Pass the full process environment to command hooks. |
| `env` | `{}` | Extra environment variables. |
| `defaultTimeoutSec` | `600` | Default per-hook timeout; prompt hooks are capped at 30s unless a per-hook `timeout` is set. Codex `SessionEnd` defaults to 1s and is clamped to 3s. |
| `maxTimeoutSec` | `3600` | Hard timeout ceiling. |
| `maxOutputBytes` | `1048576` | stdout/stderr/HTTP body cap. |
| `promptModel` | selected model | Model used by Claude prompt hooks, as `provider/model`. |
| `trace` | unset | Opt-in JSONL trace path (no payloads or command text; messages redacted). |
| `maxStopContinuations` | `3` | Stop-hook loop guard per session. |

## Security

Hooks are arbitrary local code. They run with the same operating-system
privileges as OpenCode. Treat a hook exactly like a script you are about to
run; the plugin cannot sandbox it.

The plugin still applies several boundaries:

- **Project hooks are untrusted by default.** `trust: "user"` trusts only user
  and managed settings. Project, local, plugin, skill, agent and explicit Codex
  project hooks need an explicit fingerprint. `trust: "prompt"` asks through
  OpenCode's permission UI (V2) and stores the approval with mode `0600`.
- **Fingerprints cover the hook definition, not the files it runs.** Command,
  args, shell, URL, headers, prompt, model and `if` rule are hashed; changing
  any of them requires a new approval. Presentation fields (`timeout`,
  `statusMessage`, `once`) do not. A command such as
  `${CLAUDE_PROJECT_DIR}/.claude/hooks/check.sh` is approved as that command
  line: if the script's contents change (for example after `git pull`), the
  approval still applies. Review referenced scripts, not just the command. The
  legacy trust filename is retained so Claude approvals survive the upgrade,
  except those of background hooks from before 0.11.0 and those of
  `asyncRewake` hooks from 0.11.0.
- **Trust prompts show the whole hook.** The V2 prompt message and its
  `command` metadata contain every line of the (redacted) command or prompt,
  with its line and byte count. For a background hook a line above the
  command, included in the count, says what its output can do. The terminal UI
  of OpenCode 2.2.1 and 2.6.7 does not display them, so read the hook in its
  settings file first. Hooks longer than 8 KiB are never approved by prompt;
  list their fingerprint in `trusted` after reviewing them.
- **No ambient secrets.** Command hooks receive a small allowlist (`PATH`,
  `HOME`, `USER`, `LANG`, `TERM`, `TMPDIR`, locale variables) plus
  `CLAUDE_PROJECT_DIR`, `CLAUDE_PLUGIN_ROOT`, `CLAUDE_PLUGIN_DATA` and
  `CLAUDE_HOOK_EVENT` for Claude. Codex hooks receive `PLUGIN_ROOT` and
  `PLUGIN_DATA` (plus the Claude-compatible plugin variables) and no ambient
  secrets. `inheritEnv: true` is an explicit opt-out.
- **Bounded execution.** Timeouts kill the process group, output is capped,
  HTTP redirects are disabled, and HTTP hosts can be allowlisted.
- **No raw output logging.** Trace entries contain event, dialect, source,
  status, exit code, duration and a redacted one-line message. Raw hook
  stdout/stderr is not logged.

Read [SECURITY.md](SECURITY.md) before enabling hooks from a repository you do
not control.

## Differences from Claude Code and Codex

- `transcript_path` is an empty string for Claude and `null` for Codex: the
  bridge does not fabricate a native transcript.
- `permission_mode` is `plan` for the plan agent and `default` otherwise.
- Claude `Setup` has no faithful OpenCode equivalent. On V2, `PermissionRequest`
  runs only for real OpenCode permission asks, using the permission `evaluate`
  hook. V1 declares `permission.ask` in its plugin types, but the 1.19.5 host
  never triggers it, so V1 does not decide this event. `permission_suggestions`
  are not provided; `updatedInput` and `updatedPermissions` are accepted but
  ignored with a status warning because OpenCode has no rewrite/update path at
  that boundary; prompt handlers are skipped and appear only in the trace.
  Deny reasons reach V2's permission result.
- Codex `PermissionRequest`, `PreModelRequest`, `PostModelRequest` and
  `Interrupt` are reported as unsupported.
- Codex `mcp_tool` handlers are reported as unsupported; `prompt`/`agent` are
  parsed but not executed by Codex itself.
- Codex inline `[hooks]` in `config.toml`, managed inline hooks, plugin
  discovery and native Windows are not implemented; use WSL or a POSIX shell.
  Codex `commandWindows` is reported and ignored.
- Codex hooks receive the original patch text for V1 `apply_patch` and V2 `patch`. For structured edit and write tools the bridge synthesises an approximate patch. Patch input rewrites remain unsupported.
- Codex `model` and `turn_id` are not projected yet; hooks that require them
  should use Claude or wait for a later release. `additionalContextLimit` is not
  applied; the bridge's `maxOutputBytes` cap applies instead. Codex
  `suppressOutput` is rejected on `PreToolUse`/`PostToolUse` and parsed but
  ignored on the common lifecycle events where Codex accepts it.
- Codex matchers use JavaScript `RegExp`; the common Rust-regex forms work, but
  Rust-specific constructs are not guaranteed.
- Codex command hooks run through `/bin/sh -c` with the bridge's environment
  allowlist; login-shell startup files are not sourced.
- Codex tool names outside `Bash`, `apply_patch` and MCP tools are passed
  through with OpenCode's names; matchers for Codex-only function names may not
  fire.
- When Claude and Codex hooks both rewrite the same `PreToolUse` input, the
  last completed rewrite wins and the conflict is surfaced as a system message.
- Prompt hooks are opt-in and use an OpenCode model, not Claude.
- Claude `async` and `asyncRewake` command hooks run in the background. On V2,
  `additionalContext` and `systemMessage` from their JSON output normally
  reach the model with your next prompt. If the plugin sees that a turn is
  running when the hook finishes, it keeps them until the turn ends. Claude
  can already give them to the model in that turn. Then, or at once in an idle
  session, the plugin leaves them in the session with `resume: false`, unless
  they are sent together with the text of an `asyncRewake` hook that starts a
  turn (see `allowAsyncWake`). The message is saved with the conversation. The
  terminal UI of OpenCode 2.2.1 and 2.6.7 does not show it, but other programs
  that read the session can.
  How OpenCode handles it has limits:
  - A subagent does not get them. A message that waits in a finished subagent
    can hold back its report to the parent, so the plugin drops them.
  - `maxOutputBytes` limits the output of each hook, but nothing limits the
    total that waits for one session. A long turn with many background hooks
    can add up to a long message.
  - Text from separate hooks can reach the model in a different order than
    the hooks finish.
  - A prompt that you send while a turn runs joins that turn or is queued
    behind it. Usually it is answered without them, and they come with the
    prompt after it. They can come with a queued prompt when you interrupt the
    turn before it. If other hooks are still checking a prompt when the turn
    ends, or when a background hook finishes in an idle session, they usually
    come with that prompt, but when its turn starts at that moment they wait
    for the end of it.
  - They reach the model also when another hook blocked the prompt or the tool
    call that the background hook ran for.
  - If something else starts work in the session first, such as `/compact`, or
    `/cd` or `/redo` on OpenCode 2.2.1, OpenCode lets the model answer them
    then. The same goes for a prompt sent with `delivery: "queue"` to an idle
    session: the model can answer them first.
  - When you interrupt, the terminal asks OpenCode to resume waiting steering
    input. OpenCode can make another model request to answer the message, even
    if the interrupt reaches the server after the previous turn has ended.
  - OpenCode also lets the model answer them when the session moves to another
    folder or workspace during a turn, or while the hook runs and is busy there
    when the hook finishes. That can take one more model request, and more if
    the model uses tools for its answer. A prompt sent at the moment the
    message is left can also take one more request.
  - If OpenCode compacts the session on its own before it answers the next
    prompt, the model may see only what the summary kept of them.
  - Unloading the plugin (for example with `/reload`) drops background
    results it hasn't submitted yet, even during a session lookup. It
    cannot recall a message already submitted to OpenCode.
  - If `/undo` cancels a queued prompt, the waiting context stays in the
    session. If `/undo` rolls back the conversation instead, OpenCode drops
    the context after the rollback point when you send your next prompt.
    On 2.6.7 the terminal can also take back a prompt that you interrupt
    before the model has answered it with text or a tool call. OpenCode
    then drops everything that came into the session after that prompt,
    including the context. If the hook finishes after that, the context
    waits for your next prompt.
  - If OpenCode loads the plugin during a turn, the plugin does not know of
    that turn until its next model request. When a hook finishes before that,
    the model can get them in the same turn, with one more request.
  - A background `SessionStart` hook can deliver unchanged text again if it
    runs on resume, for example after an OpenCode restart. Switching back to a
    session in the same plugin instance keeps the original `SessionStart` run.
    Claude usually skips repeated text on resume.
- The plugin ignores plain text and late decisions or rewritten input for
  ordinary background context. It drops the context on timeout or when
  stdout exceeds `maxOutputBytes` before decoding. If invalid UTF-8 expands
  past the limit during decoding, a complete message before the cut can
  still supply context.
  Once this copy sees a deletion, it discards pending
  output from callbacks it already received, including wake requests. After
  an import with the same ID it cannot tell whether a callback that arrives
  then belongs to the old session.
  Claude ignores `timeout` for `async` hooks, the plugin enforces it. Claude
  gives a preview and file path for text longer than 10,000 characters, while
  the plugin passes on the whole text.
- On V2, `allowAsyncWake: true` lets a trusted Claude `asyncRewake` hook that
  exits with code 2 start a turn with its stderr, or its stdout if stderr is
  blank. Otherwise exit 2 of `asyncRewake` only leaves a log line. A timeout,
  abort, truncated or empty output, or a different exit code cannot wake the
  model. Plain `async` hooks cannot wake it either.
  - The last turn this copy of the plugin saw end must have completed. Text
    that arrives during a turn waits until it ends, outside the tool results.
    If the last ending at delivery was a failure, an interruption or a
    departure, or this copy saw no ending, the text goes in as background
    context.
    If another turn starts during the session lookup, the text waits again.
    When that newer turn completes, even text from the interrupted turn can
    start a turn within the limits below. `UserPromptSubmit` hook text only
    supplies background context, even on exit 2.
  - `/compact` counts when OpenCode reports a successful execution. On 2.2.1
    and 2.6.7 it can report success even when the compaction summary failed.
    A background `Stop` hook can wake the model after another `Stop` hook
    returned `continue: false`.
  - At most 10 wake-ups per session between user prompts. With wake-ups
    enabled, this copy must see a user prompt for the session before
    it can wake the model or continue a top-level `Stop`.
    It cannot tell how many turns another copy already started. Even a
    successful `/compact` before that prompt leaves the text waiting like
    other background context. Reloading loses the counts and the new copy
    waits for a user prompt too. If another project receives a compaction
    event for the session, its hook text can wait as background context.
    Seeing that event gives the other copy no wake budget.
  - A recognised user prompt, including an image alone, resets both budgets
    even if a hook rejects it. A prompt matching a pending synchronous
    `Stop` continuation skips `UserPromptSubmit` and keeps both counts.
    A primary model request, failure or interruption clears the expected
    text. A compaction request leaves it in place, so the same rule applies
    while OpenCode prepares a summary before the primary request.
  - Prompts marked with `schedule`, `automation` or `sessionOrigin` keep
    both counts. In sessions OpenCode marks for memory maintenance,
    background text waits and the plugin skips `Stop` continuations. A
    failed session lookup at idle skips the top-level `Stop` continuation
    without spending one.
    A failed lookup at background delivery drops that batch. In ordinary
    sessions an API prompt without an automation marker counts as a user
    prompt.
  - With wake-ups enabled, every reported move clears the expected text
    and closes both budgets until a recognised user prompt. This includes
    moves within the same directory. OpenCode can report the same location
    for a move from elsewhere. A delayed hook at the source cannot wake
    the model when the destination finishes the turn.
  - A wake-up from `Stop` also uses `maxStopContinuations` and the limit of 25
    continuations per user turn. The next `Stop` in this copy of the plugin
    takes `stop_hook_active: true` when it starts, unless a recognised user
    prompt cleared it first. An interrupted callback that finishes later
    cannot clear a newer wake's flag. After a move the destination can see
    `false` even though a Stop hook started the turn. A tool call resets the
    consecutive count. A failed Stop wake still spends an attempt and
    leaves the flag set unless a recognised user prompt resets it. A stop
    that hooks allow can still be followed by a background wake-up, so it
    leaves the count in place while the option is on.
    Synchronous `Stop` context is discarded at the continuation limit.
    Text over a wake limit waits like other background context. A different
    hook can still wake the model with that text.
- The output of background hooks is not used on V1. Use a synchronous hook when
  the result must affect the turn.
- `asyncRewake` hooks approved in 0.11.0 or earlier need a new approval (V1
  and V2), because approving one now also covers starting a turn with
  `allowAsyncWake`. `async` hooks need one after an upgrade from 0.10.0 or
  earlier. Hooks trusted by their source (user and managed ones by default,
  source IDs in `trusted`, or `trust: "all"`) do not, so on V2 their context
  can reach the model without a prompt, and their `asyncRewake` hooks can
  start turns once `allowAsyncWake` is on.
- V1 cannot continue a Stop/SubagentStop hook or prompt for trust; see the
  matrices above.
- `if` rules: Bash rules split commands on `&&`, `||`, `;`, `|`, `&` and
  newlines, strip leading `VAR=value` assignments (quoted values included) and
  redirections, strip common wrappers (`sudo`, `doas`, `env`, `timeout`,
  `nice`, `nohup`, `exec`, `command`, `builtin`, `stdbuf`, `ionice`, `time`,
  `setsid`, `unbuffer`, `busybox`), and look inside `$(…)` and backticks. Each
  wrapper has an explicit table of the options it accepts; any other option
  makes the command unparseable. Commands the matcher cannot split reliably
  (subshells, `{ …; }` groups, `if`/`for`/`while`, heredocs, `bash -c`,
  `busybox sh`, `eval`, `alias`, `xargs`, `find -exec`, unknown wrapper
  options, arithmetic containing a substitution, a quoted name before `=`, or
  a dynamic, `$'…'`/`$"…"`-quoted or globbed command name) run the hook
  without applying the pattern, as Claude documents. Like Claude's, the filter
  is best-effort: use it to skip work, not as a security boundary.
- File `if` rules use Claude's gitignore-style anchors: `path`/`./path` from
  the project directory, `/path` from the settings source (`~/.claude` for
  user settings, the file's directory for `sources` entries, the project for
  everything else), `~/path` from home and `//path` absolute. A slashless
  pattern such as `.env` matches at any depth; as a deliberate superset it
  also matches files outside the project so a guard errs toward running.
  Symlinks are not resolved and `!` negation is not supported. As in Claude,
  an `Edit(...)` rule applies to every file-editing tool (`Edit`, `Write`,
  `MultiEdit`, `NotebookEdit`); `Write(...)` matches only `Write`.
- Claude matchers and `if` rules accept both `Agent` and `Task` for subagent
  calls; the Claude payload reports `tool_name: "Task"`. Subagent types are
  case-sensitive and OpenCode's built-in ones are lowercase, so write
  `Agent(explore)`, not `Agent(Explore)`.
- On V2, MCP tools reach hooks as `mcp__<server>__<tool>`; `PreToolUse` and
  `PostToolUse` also do for calls made from code mode. Characters OpenCode
  replaces in a server name are replaced here too: tools of `my.server` are
  `mcp__my_server__<tool>`. V1 passes OpenCode's own name (`<server>_<tool>`),
  and so do V2 tools of a server that is not in OpenCode's MCP list. A V2
  tool from OpenCode or another plugin whose namespace equals an MCP server's
  name, such as OpenCode's `automation_*` tools next to a server called
  `automation`, also gets an `mcp__` name, so a hook written for that server,
  including a `PermissionRequest` allow, applies to it too.
- On V2, some code-mode operations (`fetch`, automation shell commands,
  opt-in `Bun.*` and `agent()`) reach no tool hook; see
  [SECURITY.md](SECURITY.md#known-limitations).
- As in Claude, `file_path` is a full path for `Read`, `Edit` and `Write`, also
  when the model wrote a relative one. It is the path OpenCode uses: a relative
  one starts at the project folder, and only V2 expands `~`. A `..` is worked
  out. In an absolute path of a V1 file tool other than `apply_patch`, a `..`
  after a symbolic link that leads to another folder goes where the system
  goes, to the parent of the folder the link points to. This follows the
  folders as they are when the hook runs, and the path is not fully resolved:
  it can still pass through a symbolic link. A `skill://` address in a V2
  `Read` stays as it is. The
  `path` of `Grep` and `Glob` stays as the model wrote it. Three V2 cases are
  not followed: a workspace (sandbox) location, where `~` is still expanded with
  this machine's home, the experimental `machines` feature, where a
  `machine:/path` file is read as a name under the project folder and the `cd`
  tool does not change where a relative path starts, and a `Read` that OpenCode
  answers from a file whose name is spelled a little differently (another kind
  of space or apostrophe, or accents stored another way).
- Patch tools (V2 `patch`, V1 `apply_patch`) run Claude tool hooks once per
  file: `Add File` is a `Write`, `Update`/`Delete`/`Move to` are `Edit`s with
  an absolute `file_path`. A deny on any file denies the whole patch;
  `updatedInput` cannot rewrite a patch and is ignored with a warning. V1
  `multiedit` maps to `Edit` with an `edits` array.
- `once` is honoured only for skill frontmatter hooks and only once per
  session, as in Claude; in settings files and agent frontmatter it is ignored.
- Tool events fired inside a subagent (child session) carry `agent_id` (the
  child session ID) and `agent_type`.
- On V2, Stop/SubagentStop hooks receive `last_assistant_message`, the text of
  the reply that just ended. When there is no such reply, and always on V1,
  Claude hooks get no such field and Codex hooks get `null`. OpenCode
  continues a reply cut off by the output limit, so the hook gets the last
  continuation's text; if the limit is still hit after two continuations, the
  turn ends in `StopFailure` with `max_output_tokens` instead.
  `transcript_path` stays empty (`null` for Codex).
- Unloading the plugin kills running command hooks (their process group),
  including `async` ones. The V2 tool hook API exposes no per-call abort
  signal, so interrupting a turn does not cancel a running `PreToolUse` hook;
  its timeout still applies.

## Migration from `opencode-claude-hooks`

The old package continues to work for Claude-only installs. To get Codex
support and the new name:

1. Replace `@hamzaabili/opencode-claude-hooks` with
   `@hamzaabili/opencode-hooks` in `opencode.json`.
2. Keep the same `trust`/`trusted` options. The trust store path is unchanged,
   so reviewed hooks do not need to be approved again, except `async` and
   `asyncRewake` ones.
3. Add `"dialects": ["claude-code", "codex"]` and/or `codexSources` when you
   want Codex hooks.
4. The plugin id changes from `opencode-claude-hooks` to `opencode-hooks`; the
   `claude_hooks_status` tool and `/claude-hooks` command keep their names.

## Related projects

- The [hook conformance corpus](https://github.com/Hamza-Abili/opencode-hooks/blob/main/tests/conformance/README.md)
  comes from [j-256/opencode-harness-hooks](https://github.com/j-256/opencode-harness-hooks),
  a retired experimental implementation. Its native observations and host
  profiles are available for further comparisons.
- [magarcia/opencode-claude-hooks](https://github.com/magarcia/opencode-claude-hooks) —
  older V1-era Claude Code hook bridge.

## Other OpenCode plugins by the same author

Same constraints: MIT, zero runtime dependencies, OpenCode V1 + V2.

- [opencode-sandbox](https://github.com/Hamza-Abili/opencode-sandbox) — native command sandbox: bubblewrap on Linux, Seatbelt on macOS, fail-closed, network denied by default.
- [opencode-telegram-notify](https://github.com/Hamza-Abili/opencode-telegram-notify) — Telegram notifications for permissions, questions and idle sessions, with tap-only inline buttons.
- [opencode-agent-plugins](https://github.com/Hamza-Abili/opencode-agent-plugins) — Agent Plugins 1.0 client: portable skills and MCP servers from standard directories and npm, trusted before enabled.
- [opencode-integrity](https://github.com/Hamza-Abili/opencode-integrity) — lock plugins, MCP tool definitions and skills; detect drift, tool poisoning and rug pulls.

## Support

- Bugs: [open an issue](https://github.com/Hamza-Abili/opencode-hooks/issues/new/choose)
  with the bug template and include `doctor` output.
- Mapping questions: use [Discussions](https://github.com/Hamza-Abili/opencode-hooks/discussions),
  not an issue.
- Security: [private advisory](https://github.com/Hamza-Abili/opencode-hooks/security/advisories/new),
  never a public issue.
- If this saves you time, a [star](https://github.com/Hamza-Abili/opencode-hooks/stargazers)
  helps other OpenCode users find it.

## Development

```sh
bun install
bun run ci        # biome + tsc + tests + build + smoke
bun run smoke     # doctor against a temporary fixture
bun run compat    # ci + live smoke against a real OpenCode binary
```

`bun run compat` starts an ephemeral `opencode serve` in an isolated
HOME/XDG, so it needs an OpenCode binary on `PATH` (`OPENCODE_BIN=/path`
overrides it) and no model or API key.

The repository has no runtime dependencies. The plugin runs inside OpenCode's
Bun runtime; the published CLI is a Node-compatible bundle. If Bun is present,
frontmatter is parsed with `Bun.YAML`; otherwise a small built-in YAML subset
keeps the doctor working. Codex policy files use a TOML parser in both
environments: Bun's parser in the plugin, and a bundled smol-toml parser in the
Node CLI. Invalid or unreadable managed policy disables Codex discovery and
produces a diagnostic.

## License

MIT. See [LICENSE](LICENSE). The Node CLI bundle embeds smol-toml under the
BSD-3-Clause license; its notice is included at the end of `dist/cli.mjs`.
