# Changelog

## 0.12.1

Contribution from @aaron13100 (#49). Counts synchronous `Stop`/`SubagentStop`
`additionalContext` toward the continuation limits and drops it at the cap.

- On V2, synchronous `Stop` and `SubagentStop` `additionalContext` now counts
  toward `maxStopContinuations` in a row and the 25-per-turn limit, sharing
  them with `decision: "block"`. At the limit both continuations are dropped
  while `systemMessage` output and the limit notice are kept. `continue: false`
  still stops without spending a continuation. V1 is unchanged.

## 0.12.0

Contribution from @aaron13100 (#48). Opt-in `allowAsyncWake` lets eligible
`asyncRewake` hooks start a turn on OpenCode 2; read "Behaviour changes"
before upgrading.

- On V2, `allowAsyncWake` (off by default) lets an `asyncRewake` hook that
  exits with code 2 start a turn after a completed turn (#44). The model sees
  stderr, or stdout when stderr is blank. `UserPromptSubmit` output waits like
  other background context. Up to 10 wake-ups per session between user prompts,
  including image-only prompts. `Stop` wake-ups also use the existing
  Stop limits.
- With `allowAsyncWake`, a stop that hooks allow keeps the consecutive Stop
  count. Tool calls and recognised user prompts reset it. Text matching a
  pending synchronous Stop continuation still counts as that continuation.
  Each copy needs a user prompt for the session before it can wake the
  model or continue a top-level Stop with a block. This also applies after
  a reload or any reported move, even within the same directory. The Stop
  flag stays at the source. In sessions marked for memory maintenance,
  background output waits and the plugin ignores Stop blocks. If it
  cannot read the session at idle it ignores a top-level Stop block.
- The line that marks a background hook in the trust prompt now counts toward
  the line and byte count in the prompt and the 8 KiB limit.

Behaviour changes:

- `asyncRewake` hooks approved in 0.11.0 or earlier need a new approval, on V1
  and V2, whether or not you use `allowAsyncWake`. Their fingerprint changed
  because approving one now also covers starting a turn. Replace their
  fingerprints in `trusted` too. Approvals of `async` hooks from 0.11.0 and of
  synchronous hooks stay valid.
- `asyncRewake` hooks trusted by their source need no new approval: user and
  managed ones by default, source IDs in `trusted`, and `trust: "all"`. They
  can start turns once `allowAsyncWake` is on.

## 0.11.0

Contribution from @aaron13100 (#47). On OpenCode 2, background Claude hooks
can now give the model context (#44). Read "Behaviour changes" before
upgrading.

- `additionalContext` and `systemMessage` from `async` and `asyncRewake`
  command hooks normally reach the model with the next prompt. During a turn
  they wait until it ends. The plugin leaves them with `resume: false`.
  If `/compact` comes first or an interrupt resumes waiting input, OpenCode can
  answer the message then. A subagent does not get the context. Plain text and
  late decisions are ignored. The plugin drops output on timeout or stdout
  over `maxOutputBytes`. When it sees a session deletion, it discards pending
  context from callbacks it already received for that session. On V1 the
  output is still not used.
- The text of the trust prompt and the doctor's list of untrusted hooks say
  when a hook runs in the background. The terminal UI of OpenCode 2.2.1 and
  2.6.7 does not display the text of the prompt.

Behaviour changes:

- Background hooks need a new approval, on V1 and V2: their fingerprints
  changed, and `async` and `asyncRewake` now differ. Fingerprints listed in
  `trusted` must be replaced too. Approvals of synchronous hooks stay valid.
- Background hooks trusted by their source need no new approval: user and
  managed ones by default, source IDs in `trusted`, and `trust: "all"`. On V2
  one that already prints `additionalContext` or `systemMessage` starts to give
  it to the model after the upgrade.

## 0.10.0

Contributions from @aaron13100 (#41, #42, #43). It changes which SessionStart
hooks run on resumed and forked sessions and what file path V1 hooks see;
read "Behaviour changes" before upgrading.

- On OpenCode 2, the initial `SessionStart` now reports the actual initial
  source instead of always `startup` (#41): `resume` when OpenCode recorded an
  outcome for an earlier run, `fork` for a fork without an outcome, `resume`
  when the active history (the messages after the newest completed compaction)
  contains an assistant message, and `startup` otherwise. The first prompt
  and the first primary model request share the lookup; a failed lookup
  reports `startup` and logs a status message. `clear` is never emitted.
  Codex SessionStart hooks receive the same sources; V1 still reports only
  `startup` and `compact`.
- On OpenCode 2, Claude tool hooks for a subagent call now receive the
  requested `model` (#42): OpenCode's `provider/model` ID with the `#variant`
  removed and the `anthropic/` prefix dropped for Anthropic models
  (`claude-haiku-4-5`); no field is sent when no model was named. `updatedInput`
  for a subagent is still ignored with a warning; V1 and Codex are unchanged.
- On OpenCode 1, Claude file-tool hooks (`Read`, `Edit`, `Write`, `multiedit`)
  now report the file OpenCode 1 opens for an absolute path with `..` after a
  symbolic link (#43): the path follows the link target's parent as the
  filesystem resolves it when the hook runs, instead of staying as written.
  `apply_patch`, relative paths, V2 and Codex are unchanged. Path resolution
  only runs when the corresponding Claude PreToolUse/PostToolUse hook exists.

Behaviour changes:

- On V2, a `SessionStart` hook matched only to `startup` now skips resumed and
  forked sessions. Hooks that relied on running on every initial session
  should use `startup|resume|fork` (or omit the matcher to include `compact`).
  Classification uses the session's active history after its newest completed
  compaction: a restarted session whose recorded outcome is missing and whose
  active history has no assistant message still reports `startup`, even if
  older assistant messages exist before a compaction.
- On V1, a Claude file-tool hook for an absolute path with `..` after a
  symbolic link can now receive a different path than before (through the
  link's target parent), and path-based `if` rules can match the new spelling
  instead of the old one. A guard written for the path as the model wrote it
  may stop matching there; guards that must hold against symlinks should
  resolve `file_path` with `realpath`.
- V2 Claude subagent hook inputs now include `model` when the call names one,
  with the variant removed and the `anthropic/` provider prefix dropped. Hooks
  that assumed no `model` field or a full `provider/model` value for Anthropic
  should account for this.

## 0.9.0

Contribution from @aaron13100 (#39). It changes which requests get
`SessionStart` context and what some requests wait for; read "Behaviour
changes" before upgrading.

- `SessionStart` context is now part of the system prompt of every later
  request of the conversation, until the next compaction, instead of only
  one request (#39). That covers `compact`-matched hooks after a compaction
  and `startup` context when the plugin first sees the session at a model
  request rather than a prompt. On V2 the first request after an automatic
  compaction in the middle of a turn also gets it: before each primary
  request the plugin reads the session through `session.context` to find
  the newest completed compaction, and runs its `SessionStart` hooks if
  they have not run yet, waiting up to the hook timeout. On V1 the system
  transform waits for a running `compact` hook, and `PostCompact` and
  `SessionStart` start together.
- Undoing messages back to before a compaction brings back the context
  from before it: on V2 through the same session read, on V1 through
  `message.removed`. The newest 32 hook runs are kept. On V2, an undo that
  reaches a compaction older than that runs its hooks again; on V1 such a
  compaction has no kept context.
- A session move (`session.moved`) clears the context on V2; moving away
  and back runs this folder's `compact` hooks for the next request if a
  compaction happened in between. V1 does not report moves, so a V1 session
  that moves away and back keeps the context it had in that folder while
  the plugin stays loaded.
- The README lists the remaining limits: context is kept in memory (lost on
  restart, `/reload`, idle unload or a move), a fork does not inherit it,
  V1 title and compaction-summary requests get it, and V2 title, summary,
  `generate` requests and the `claude-agent` provider do not.

Behaviour changes:

- The context now counts as input tokens in every later request, not in
  one. The text stays the same between compactions, so it should suit
  prompt caching.
- On V2, each primary request reads the session when a `SessionStart` hook
  is configured. The read covers the active messages since the newest
  completed compaction, or the whole session before the first one, so its
  cost grows with the conversation; before, requests did not read it.
- On V1, a request that arrives while a `compact` `SessionStart` hook is
  still running waits for it (up to its timeout), as on V2. `PostCompact`
  and `SessionStart` now start together on V1, so a `SessionStart` hook can
  no longer count on `PostCompact` hooks having finished.
- Requests that overlap at the start of a session without a prompt both
  get the `startup` context; before, only the first did. If the hook
  answers `continue: false`, only the first request is stopped.
- After a reload during a compaction, a V2 request that arrives before
  `session.compaction.ended` goes without the context; later ones have it.
- If a turn that goes on after a restart is compacted before its first
  request, both the `startup` and the `compact` context stay until the next
  compaction.

## 0.8.0

Security release with a contribution from @aaron13100 (#40). It changes what
file guards see; read "Behaviour changes" before upgrading.

- Claude `Read`, `Edit` and `Write` hooks get the full `file_path` OpenCode
  uses, as Claude documents (#40). Up to 0.7.0 they got the path as the model
  wrote it, so a guard comparing full paths (`$CLAUDE_PROJECT_DIR/.env`)
  missed a relative path (`.env`, `src/../.env`) and the call went through. A
  relative path starts at the project folder and `..` is worked out; V2
  expands a leading `~` as OpenCode 2 does, V1 does not. On V2, patches with
  `~` now name the file under home.
- V2 `updatedInput` for `Edit`, `Read`, `Grep` and `Glob` no longer fails
  when an optional field (such as `replace_all`, `offset`, `limit` or `path`)
  is unset in both the hook's output and the model's call. OpenCode 2.6.7
  refuses a call with an optional key that is present but undefined, so up to
  0.7.0 such a rewrite failed, for example any `Edit` without `replace_all`
  (#40).
- SECURITY.md lists the V2 code-mode operations that reach no tool hook
  (`fetch`, automation shell actions, and the opt-in full code mode and
  `agent()`), and how to close them.

Behaviour changes:

- Guards that compare `file_path` with a relative path (`.env`) no longer
  match and let the call through. Compare the full path, match its end
  (`*/.env`), or use an `if` rule (`Edit(.env)`), which matches both (#40).
- On V1, a file tool call for `~/x` means a file in a folder named `~` in the
  project, as OpenCode 1 opens it, and no longer matches a home rule (#40).

## 0.7.0

Claude and Codex fidelity release with contributions from @aaron13100 (#37,
#38). Both change what hooks see; read "Behaviour changes" before upgrading.

- On V2, `PreCompact` and `PostCompact` hooks get the real `trigger` (#37):
  `manual` for a compaction that was asked for (`/compact`, the compact API
  or a plugin) and `auto` when OpenCode starts one itself. It used to be
  `auto` for every compaction, so `manual` matchers never ran on V2.
  - `PreCompact` reads the reason from the running compaction message
    through `session.context`, only when a `PreCompact` hook exists. If the
    session cannot be read, the hooks run as `auto` and a status line says
    why.
  - A summary that V2 prepares ahead runs `PreCompact` as `auto` at that
    moment, and a `/compact` that reuses it does not run it again.
  - `PostCompact` uses the reason OpenCode reports when the compaction ends.
  - Codex hooks get the same `trigger`. V1 still reports `auto`.
- On V2, Claude `PostCompact` payloads carry `compact_summary`, as Claude
  documents; it is empty when the provider compacts natively. Codex
  documents no such field, and V1 has no summary (#37).
- Hooks for a shell call with its own `workdir` receive that folder as `cwd`
  (#38), in both dialects: `PreToolUse` and `PostToolUse`, and on V2 also
  Claude `PermissionRequest` and `PostToolUseFailure`. A relative folder
  starts from the project folder; V2 expands a leading `~` as OpenCode 2 does,
  V1 does not. The hook command still starts in the project folder, and
  `CLAUDE_PROJECT_DIR` is unchanged. Not followed: OpenCode 2's experimental
  `machines` paths, the `cd` tool, and a folder that another plugin changes
  with `shell.create.before`.

Behaviour changes:

- V2 `PreCompact` and `PostCompact` hooks matched on `auto`, Claude and Codex
  alike, no longer run for a compaction that was asked for, such as
  `/compact`; `manual` matchers now do. A `/compact` that reuses a summary
  prepared ahead runs no `PreCompact`, and its `PostCompact` says `manual`
  (#37).
- V2 Claude `PostCompact` payloads contain the compaction summary. Command,
  HTTP and prompt hooks receive it like other conversation text; see
  SECURITY.md (#37).
- Hooks of a shell call with a `workdir` that read `cwd` as the project
  folder now get the call's folder, in Claude and Codex hooks and on V2 also
  in Claude `PermissionRequest` and `PostToolUseFailure`. Claude hooks that
  find project files through `cwd` should use `CLAUDE_PROJECT_DIR`; Codex
  hooks, which get no such variable, can use their working directory, which
  is still the project folder (#38).

## 0.6.0

Security and Claude-fidelity release with contributions from @aaron13100
(#35, #36). Some changes alter which hooks run and what they see; read
"Behaviour changes" before upgrading.

Security / correctness:

- On V2, Claude and Codex hooks see MCP tools as `mcp__<server>__<tool>`
  (#36). The bridge used to read the MCP server list once, while the plugin
  was set up, and OpenCode registers its servers only after that (checked on
  2.6.7). Hooks therefore got OpenCode's own name, such as `db_query`, and
  `mcp__` matchers, including `PreToolUse` guards, never ran on V2.
  - The list is now read when a hook can use the name.
  - The tool's namespace picks the server, so `my_db_query` is told apart
    between servers `my` and `my_db`.
  - Calls made from code mode, and the dotted spelling `db.query`, get the
    same name.
  - Server names are rewritten as OpenCode does: tools of `my.server` are
    `mcp__my_server__<tool>`.
  - If the list cannot be read before the call and a `PreToolUse` or
    `PermissionRequest` hook exists, the call fails instead of skipping a
    guard. After the call, hooks see OpenCode's name and a status line says
    so; for that call `mcp__` PostToolUse and PostToolUseFailure hooks and
    `updatedMCPToolOutput` do not apply.
  - Tools whose hook names cannot change, such as `shell` and `edit`, never
    read the list.
  - V1 still passes OpenCode's own name.
- Claude `asyncRewake` command hooks run in the background, as Claude
  documents (#35). A hook with only `asyncRewake: true` used to run
  synchronously, hold up the event and block it on exit 2. As with `async`,
  its output is not used. Exit 2 cannot wake the model; it leaves a log line
  without the hook's output.
- Background `once` skill hooks are removed only after a successful run, as
  Claude documents: a run that fails, exits 2 or times out leaves the hook in
  place (#35). They also no longer start twice in parallel.
- The background `once` tests wait for the hook to start instead of sleeping
  a fixed time, which fixes a flake on loaded machines.

Behaviour changes:

- V2 hooks written for OpenCode's own MCP names (`db_query`) must use the
  `mcp__` name (`mcp__db__query`); `PermissionRequest` hooks see the new names
  too (#36).
- `updatedInput` and `updatedMCPToolOutput` now apply to MCP tools on V2,
  because both key on the `mcp__` name (#36).
- A V2 tool from OpenCode or another plugin whose namespace equals an MCP
  server's name, such as OpenCode's `automation_*` tools next to a server
  called `automation`, also gets an `mcp__` name, so hooks for that server
  apply to it. Tools that set a `permission` option keep their own names
  (#36).
- `asyncRewake` hooks no longer block the event, and `onFailure` does not
  apply to them (#35).
- A hook with `asyncRewake` but no `async` gets a new trust fingerprint, so
  project, local, plugin, skill and agent hooks with that flag need approval
  again (#35).

## 0.5.0

Claude and Codex fidelity release with contributions from @aaron13100 (#31,
#32, #33, #34). Some changes alter which hooks run; read "Behaviour changes"
before upgrading.

- On V2, `Stop` and `SubagentStop` hooks receive `last_assistant_message`, the
  text of the reply that just ended, in both the Claude and Codex dialects
  (#33, #34). It is read through `session.context` only when a hook listens
  for the event, and empty text parts are skipped. When the newest message is
  not a finished assistant text reply, Claude hooks get no field and Codex
  hooks get `null`, so a hook never gets an older reply. V1 does not provide
  the text; its Codex hooks get `null`.
- Codex `SubagentStop` payloads carry `agent_transcript_path: null`, which
  Codex documents as nullable; Claude payloads still omit it (#34).
- Claude Code 2.1.63 renamed the `Task` tool to `Agent` and kept `Task` as an
  alias. Claude matchers and `if` rules now accept both names on subagent
  calls; Claude payloads still report `tool_name: "Task"`. Subagent types are
  case-sensitive and OpenCode's built-in ones are lowercase, so write
  `Agent(explore)` (#32).
- The StopFailure payload test waits for the hook file's content instead of
  its existence, which fixes a flake on loaded machines (#31).
- `SECURITY.md` lists tool responses and the final assistant reply among the
  data hook payloads carry, and notes that prompt hooks send the payload to
  the configured model.

Behaviour changes:

- A matcher or `if` rule naming `Agent` now runs on subagent calls (#32).
- `subagent_type` alone decides an `Agent(...)` or `Task(...)` rule (#32). An
  exact or prefix type rule such as `Task(explore)` now matches that subagent
  type (in 0.4.0 it never matched), and a wildcard rule such as
  `Task(*security*)` no longer matches prompt or description text.
- A regex matcher that excludes only one of the names, such as `^(?!Task$)`,
  now matches through the other and runs the hook (#32).
- On V2, a turn that still hits the output limit after OpenCode's automatic
  continuations reaches `StopFailure` as `max_output_tokens` (V2 reports the
  `output-limit` error type) instead of `unknown`, so `max_output_tokens`
  matchers now run.

## 0.4.0

Security and Claude-fidelity release from a full audit. Several fixes change
behaviour; read the "Behaviour changes" list before upgrading.

Security / correctness:

- A patch is one OpenCode permission answer for all of its files: a
  `PermissionRequest` allow from a hook now holds only when the hooks allowed
  every file of the patch; otherwise OpenCode asks as usual. Patch bodies are
  read the way each host parses them (V2 trims headers only outside an
  Update body, V1 never trims), so hunk lines reach the file OpenCode really
  changes. Both points were raised by @aaron13100 in #30.
- `if` Bash rules now fail toward running the hook. A quote-aware lexer splits
  `&&`, `||`, `;`, `|`, `&` and newlines, ignores comments, strips leading
  assignments (including quoted values such as `FOO="bar"`) and redirections,
  strips wrappers (`sudo -u X`, `env -i`, `timeout -s SIG N`, `nice`, `nohup`,
  `exec`, `command`, `builtin`, `stdbuf`, `ionice`, `doas`, `time`, `setsid`,
  `unbuffer`, `busybox`, `!`) using an explicit per-wrapper table of accepted
  options, and checks `$(…)`/backtick bodies. Subshells, `{ …; }` groups,
  control flow, heredocs, `bash -c`, `busybox sh`, `eval`, `alias`, `xargs`,
  `find -exec`, any wrapper option not in its table, arithmetic containing a
  substitution, quoted names before `=`, and dynamic, `$'…'`/`$"…"`-quoted
  or globbed command names run the hook, as Claude documents. Escaped or
  quoted command names (`\rm`, `'rm'`) are unquoted and matched. Previously
  `(rm -rf x)`, `sudo -u root rm`, `bash -c 'rm …'`, `\rm` and similar
  skipped a `Bash(rm *)` guard. Per the Claude table, `Bash(rm *)` no longer
  runs on `echo $(date)`.
- `if` file rules follow Claude's gitignore-style anchors against the absolute
  paths OpenCode passes: `path`/`./path` from the project, `/path` from the
  settings source, `~/path` from home, `//path` absolute. `Edit(.env)`,
  `Edit(./.env)` and `Edit(src/**)` now match `/project/.env` and
  `/project/src/a.ts`. File-tool inputs without a path run the hook. As in
  Claude, `Edit(...)` rules also apply to `Write`, `MultiEdit` and
  `NotebookEdit`.
- Patch tools reach `Edit|Write` hooks: V2 `patch` and V1 `apply_patch` run
  tool hooks once per patched file (`Write` for added files, `Edit` for
  updates, deletes and move targets, with an absolute `file_path`); a deny on
  any file denies the patch. Patch markers are matched on the trimmed line,
  as OpenCode does, so an indented header cannot hide a file. V1 `multiedit`
  maps to `Edit` (and to Codex `apply_patch`).
- An untrusted project or local settings file can no longer weaken user
  policy: its `disableAllHooks` only drops its own hooks, and its
  `enabledPlugins: false` cannot disable a plugin a trusted scope enabled.
  Both are reported as `ignored: untrusted …` warnings. Trusting the source
  (source ID in `trusted`, or `trust: "all"`) restores Claude's precedence.
- Trust prompts show the whole hook: the message and new `command` metadata
  carry every line of the redacted command or prompt with line and byte
  counts, and summaries mark hidden lines (`… (+3 more lines, 412 bytes
  total)`). Hooks over 8 KiB are refused in prompt mode (trust them by
  fingerprint). Concurrent tool calls share a single prompt per hook.
- Trust store: each approval is merged onto a fresh read of the file under an
  advisory lock, so concurrent OpenCode instances no longer lose approvals and
  an entry removed from the file is not resurrected; an approval made
  elsewhere is picked up before prompting. A stale lock (over 30 s) is taken
  over only if it has not changed since it was inspected. A corrupt store is
  kept as `*.corrupt-<timestamp>` instead of being overwritten. The store
  directory is created on first approval.
- Stop/SubagentStop: `onFailure: "block"` has no effect, as in Claude, so a
  broken Stop hook no longer forces continuations. A new hard cap of 25
  continuations per user turn backs up `maxStopContinuations` (which resets on
  tool calls). Exit 2 with blank stdout and a "No such file"/"can't open"
  stderr is a missing script, not a block, on Stop, SubagentStop and plugin
  UserPromptSubmit. On V2, our own Stop continuation re-entering the prompt
  hook no longer resets `stop_hook_active` or runs UserPromptSubmit.
- Unloading the plugin kills running command hooks (process group), sync and
  async.

Claude fidelity:

- PostToolUse `decision: "block"` appends the reason next to the original
  output instead of replacing it (Codex keeps replacement semantics).
  `updatedToolOutput` and `updatedMCPToolOutput` replace the output the model
  sees, on V1 and V2.
- SessionStart(`compact`) context is now injected into the next model request
  after a compaction (V2 `context` hook, V1 system transform).
- StopFailure sends `error` (Claude's error-type values, also the matcher
  value), `error_details` and `last_assistant_message`; `error_type` and
  `error_message` remain as aliases.
- PostToolUse `tool_response` is structured for `Bash`
  (`stdout`/`stderr`/`interrupted`/`isImage`) and `Write`/`Edit`
  (`filePath`/`success`/`output`); other tools still get a string preview.
- Tool events inside a subagent carry `agent_id` and `agent_type`.
- `once` is honoured only for skill frontmatter hooks, once per session.
- `Interrupt` and `PreSkillShellCommand` are listed as recognised but
  unsupported events instead of "unknown".
- Fire-and-forget hook runs on V2 lifecycle events are now caught.

Behaviour changes:

- PostToolUse block no longer hides the tool output.
- `once` in settings files and agent frontmatter is ignored; skill `once` is
  per session.
- `tool_response` for Bash/Write/Edit is an object, not a string.
- `if` rules: some hooks now run more often (unparseable commands, file tools
  without a path, slashless patterns on files outside the project) and
  `Bash(rm *)` no longer runs on unrelated `$(…)` commands.
- Untrusted project `disableAllHooks`/`enabledPlugins: false` no longer
  affect user hooks or user-enabled plugins.

Documented limits: `last_assistant_message` on Stop and `transcript_path` are
still not provided; the V2 tool hook exposes no per-call abort signal, so an
interrupted turn does not cancel a running PreToolUse hook (its timeout
applies); `if` path rules do not resolve symlinks or support `!` negation;
approval covers the command text, not the scripts it runs.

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
