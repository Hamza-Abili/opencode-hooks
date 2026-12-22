import { isAbsolute, resolve } from "node:path";

const DIRECT: Readonly<Record<string, string>> = {
  shell: "Bash",
  bash: "Bash",
  edit: "Edit",
  write: "Write",
  read: "Read",
  grep: "Grep",
  glob: "Glob",
  webfetch: "WebFetch",
  websearch: "WebSearch",
  patch: "Edit",
  apply_patch: "Edit",
  multiedit: "Edit",
  task: "Task",
  subagent: "Task",
  todowrite: "TodoWrite",
  todoread: "TodoRead",
  question: "AskUserQuestion",
  skill: "Skill",
};

export type Dialect = "v1" | "v2";

export interface PatchFile {
  readonly kind: "add" | "update" | "delete";
  readonly path: string;
  readonly movePath?: string;
  readonly added: readonly string[];
  readonly removed: readonly string[];
}

/**
 * Parse the file headers of an OpenCode/Codex `apply_patch` patch
 * (`*** Add File:`, `*** Update File:` with optional `*** Move to:`, and
 * `*** Delete File:`). Hunk lines are collected only for hook context.
 */
export function parsePatchFiles(text: string): PatchFile[] {
  const output: Array<{
    kind: PatchFile["kind"];
    path: string;
    movePath?: string;
    added: string[];
    removed: string[];
  }> = [];
  let current: (typeof output)[number] | undefined;
  for (const rawLine of text.split(/\r?\n/)) {
    // OpenCode matches patch markers on the trimmed line, so an indented
    // header still starts a new file.
    const line = rawLine.trim();
    const header = /^\*\*\* (Add|Update|Delete) File:\s*(.+?)\s*$/.exec(line);
    if (header !== null) {
      const kind = header[1] === "Add" ? "add" : header[1] === "Update" ? "update" : "delete";
      current = { kind, path: header[2] ?? "", added: [], removed: [] };
      if (current.path.length > 0) output.push(current);
      continue;
    }
    const move = /^\*\*\* Move to:\s*(.+?)\s*$/.exec(line);
    if (move !== null && current !== undefined) {
      current.movePath = move[1];
      continue;
    }
    if (line.startsWith("***")) {
      if (line.startsWith("*** End Patch")) current = undefined;
      continue;
    }
    if (current === undefined) continue;
    if (rawLine.startsWith("+")) current.added.push(rawLine.slice(1));
    else if (rawLine.startsWith("-")) current.removed.push(rawLine.slice(1));
  }
  return output;
}

function patchSource(value: Record<string, unknown>): string | undefined {
  for (const key of ["patchText", "patch", "command"]) {
    const entry = value[key];
    if (typeof entry === "string") return entry;
  }
  return undefined;
}

function absolute(path: string, cwd: string | undefined): string {
  if (cwd === undefined || isAbsolute(path)) return path;
  return resolve(cwd, path);
}

export interface ClaudeToolCall {
  readonly name: string;
  readonly input: Record<string, unknown>;
}

/**
 * Translate one OpenCode tool call into the Claude tool calls hooks should
 * see. Patch tools touch several files, so they become one call per file:
 * `Add File` is a `Write`, `Update`/`Delete`/`Move to` are `Edit`s. A patch
 * with no parseable file header still yields one `Edit` so `Edit` matchers
 * run (and `if` path rules fail toward running).
 */
export function claudeToolCalls(
  opencodeTool: string,
  input: unknown,
  dialect: Dialect = "v2",
  servers: readonly string[] = [],
  cwd?: string
): ClaudeToolCall[] {
  const name = claudeToolName(opencodeTool, servers);
  if (opencodeTool !== "patch" && opencodeTool !== "apply_patch") {
    return [{ name, input: claudeToolInput(opencodeTool, input, dialect) }];
  }
  const text = patchSource(object(input)) ?? "";
  const files = parsePatchFiles(text);
  if (files.length === 0) return [{ name: "Edit", input: { patch_text: text } }];
  const calls: ClaudeToolCall[] = [];
  for (const file of files) {
    const path = absolute(file.path, cwd);
    if (file.kind === "add") {
      calls.push({ name: "Write", input: { file_path: path, content: file.added.join("\n") } });
      continue;
    }
    const edit: Record<string, unknown> = {
      file_path: path,
      old_string: file.removed.join("\n"),
      new_string: file.added.join("\n"),
    };
    if (file.kind === "delete") edit.delete = true;
    calls.push({ name: "Edit", input: edit });
    if (file.movePath !== undefined) {
      calls.push({
        name: "Edit",
        input: { ...edit, file_path: absolute(file.movePath, cwd), moved_from: path },
      });
    }
  }
  return calls;
}

function object(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function claudeToolName(opencodeTool: string, mcpServers: readonly string[] = []): string {
  const direct = DIRECT[opencodeTool];
  if (direct !== undefined) return direct;
  const server = [...mcpServers]
    .sort((a, b) => b.length - a.length)
    .find((entry) => opencodeTool.startsWith(`${entry}_`));
  if (server !== undefined) return `mcp__${server}__${opencodeTool.slice(server.length + 1)}`;
  return opencodeTool;
}

function filePath(value: Record<string, unknown>, dialect: Dialect): unknown {
  return dialect === "v1" ? (value.filePath ?? value.path) : (value.path ?? value.filePath);
}

/** Translate an OpenCode tool input into the shape a Claude hook expects. */
export function claudeToolInput(
  opencodeTool: string,
  input: unknown,
  dialect: Dialect = "v2"
): Record<string, unknown> {
  const value = object(input);
  switch (opencodeTool) {
    case "shell":
    case "bash": {
      const output: Record<string, unknown> = {};
      if (typeof value.command === "string") output.command = value.command;
      if (typeof value.timeout === "number") output.timeout = value.timeout;
      if (value.background === true) output.run_in_background = true;
      return Object.keys(output).length > 0 ? output : value;
    }
    case "edit":
      return {
        file_path: filePath(value, dialect),
        old_string: value.oldString,
        new_string: value.newString,
        replace_all: value.replaceAll,
      };
    case "multiedit":
      return {
        file_path: filePath(value, dialect),
        edits: Array.isArray(value.edits)
          ? value.edits.map((entry) => {
              const edit = object(entry);
              return {
                old_string: edit.oldString,
                new_string: edit.newString,
                replace_all: edit.replaceAll,
              };
            })
          : [],
      };
    case "write":
      return { file_path: filePath(value, dialect), content: value.content };
    case "read":
      return {
        file_path: filePath(value, dialect),
        offset: value.offset,
        limit: value.limit,
      };
    case "grep":
      return {
        pattern: value.pattern,
        path: value.path,
        glob: value.include,
      };
    case "glob":
      return { pattern: value.pattern, path: value.path };
    case "webfetch":
      return { url: value.url, format: value.format };
    case "task":
    case "subagent":
      return {
        description: value.description,
        prompt: value.prompt,
        subagent_type: value.subagent_type ?? value.agent,
      };
    default:
      return value;
  }
}

/**
 * Translate a Claude `updatedInput` back into OpenCode arguments. Unknown
 * tools are ignored rather than merged blindly: injecting a foreign key into a
 * schema-validated tool call fails the whole call.
 */
export function opencodeToolInput(
  opencodeTool: string,
  claudeName: string,
  updated: unknown,
  original: unknown,
  dialect: Dialect = "v2"
): Record<string, unknown> | undefined {
  const value = object(updated);
  if (Object.keys(value).length === 0) return undefined;
  if (claudeName.startsWith("mcp__")) return { ...object(original), ...value };
  const base = object(original);
  const pathKey = dialect === "v1" ? "filePath" : "path";
  switch (opencodeTool) {
    case "shell":
    case "bash": {
      const output = { ...base };
      if (typeof value.command === "string") output.command = value.command;
      if (typeof value.timeout === "number") output.timeout = value.timeout;
      if (typeof value.run_in_background === "boolean") output.background = value.run_in_background;
      return output;
    }
    case "edit":
      return {
        ...base,
        [pathKey]: value.file_path ?? base[pathKey],
        oldString: value.old_string ?? base.oldString,
        newString: value.new_string ?? base.newString,
        replaceAll: value.replace_all ?? base.replaceAll,
      };
    case "write":
      return {
        ...base,
        [pathKey]: value.file_path ?? base[pathKey],
        content: value.content ?? base.content,
      };
    case "read":
      return {
        ...base,
        [pathKey]: value.file_path ?? base[pathKey],
        offset: value.offset ?? base.offset,
        limit: value.limit ?? base.limit,
      };
    case "grep":
      return {
        ...base,
        pattern: value.pattern ?? base.pattern,
        path: value.path ?? base.path,
        include: value.glob ?? base.include,
      };
    case "glob":
      return {
        ...base,
        pattern: value.pattern ?? base.pattern,
        path: value.path ?? base.path,
      };
    case "webfetch":
      return { ...base, url: value.url ?? base.url };
    default:
      return undefined;
  }
}

const CODEX_DIRECT: Readonly<Record<string, string>> = {
  shell: "Bash",
  bash: "Bash",
  edit: "apply_patch",
  multiedit: "apply_patch",
  write: "apply_patch",
  patch: "apply_patch",
};

export function codexToolName(opencodeTool: string, mcpServers: readonly string[] = []): string {
  const direct = CODEX_DIRECT[opencodeTool];
  if (direct !== undefined) return direct;
  const server = [...mcpServers]
    .sort((a, b) => b.length - a.length)
    .find((entry) => opencodeTool.startsWith(`${entry}_`));
  if (server !== undefined) return `mcp__${server}__${opencodeTool.slice(server.length + 1)}`;
  return opencodeTool;
}

export function codexMatcherAliases(toolName: string): readonly string[] {
  return toolName === "apply_patch" ? ["apply_patch", "Edit", "Write"] : [toolName];
}

function patchText(text: unknown, prefix: string): string {
  const value = typeof text === "string" ? text : "";
  return value
    .split(/\r?\n/)
    .map((line) => `${prefix}${line}`)
    .join("\n");
}

function synthesizePatch(
  kind: "edit" | "write",
  path: unknown,
  value: Record<string, unknown>
): string {
  const file = typeof path === "string" && path.length > 0 ? path : "(unknown file)";
  if (kind === "write") {
    return `*** Begin Patch\n*** Add File: ${file}\n${patchText(value.content, "+")}\n*** End Patch`;
  }
  return `*** Begin Patch\n*** Update File: ${file}\n@@\n${patchText(
    value.oldString,
    "-"
  )}\n${patchText(value.newString, "+")}\n*** End Patch`;
}

/**
 * Translate OpenCode tool input into Codex's hook-visible shape. Codex models
 * file edits as `apply_patch` with a patch string; the bridge synthesises a
 * minimal, observation-oriented patch because OpenCode exposes structured edit
 * arguments. Hooks that parse the full patch should treat it as approximate.
 */
export function codexToolInput(
  opencodeTool: string,
  input: unknown,
  dialect: Dialect = "v2"
): Record<string, unknown> {
  const value = object(input);
  switch (opencodeTool) {
    case "shell":
    case "bash": {
      const output: Record<string, unknown> = {};
      if (typeof value.command === "string") output.command = value.command;
      if (typeof value.timeout === "number") output.timeout = value.timeout;
      return Object.keys(output).length > 0 ? output : value;
    }
    case "edit":
      return { command: synthesizePatch("edit", filePath(value, dialect), value) };
    case "multiedit": {
      const path = filePath(value, dialect);
      const edits = Array.isArray(value.edits) ? value.edits.map(object) : [];
      const hunks = edits
        .map((edit) => `@@\n${patchText(edit.oldString, "-")}\n${patchText(edit.newString, "+")}`)
        .join("\n");
      const file = typeof path === "string" && path.length > 0 ? path : "(unknown file)";
      return { command: `*** Begin Patch\n*** Update File: ${file}\n${hunks}\n*** End Patch` };
    }
    case "write":
      return { command: synthesizePatch("write", filePath(value, dialect), value) };
    case "apply_patch":
    case "patch":
      if (typeof value.patchText === "string") return { command: value.patchText };
      return typeof value.patch === "string"
        ? { command: value.patch }
        : typeof value.command === "string"
          ? { command: value.command }
          : value;
    default:
      return value;
  }
}

/**
 * Translate Codex `updatedInput` back to OpenCode arguments. Only Bash and MCP
 * tools have an unambiguous mapping; `apply_patch` rewrites are reported as
 * unsupported instead of being applied approximately.
 */
export function codexUpdatedInput(
  codexName: string,
  updated: unknown,
  original: unknown
): Record<string, unknown> | undefined {
  const value = object(updated);
  if (Object.keys(value).length === 0) return undefined;
  const base = object(original);
  if (codexName.startsWith("mcp__")) return { ...base, ...value };
  if (codexName !== "Bash") return undefined;
  const output = { ...base };
  if (typeof value.command === "string") output.command = value.command;
  if (typeof value.timeout === "number") output.timeout = value.timeout;
  if (typeof value.run_in_background === "boolean") output.background = value.run_in_background;
  return output;
}

function contentText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const texts = value
      .map((entry) => object(entry))
      .filter((entry) => entry.type === "text" && typeof entry.text === "string")
      .map((entry) => entry.text as string);
    return texts.length > 0 ? texts.join("\n") : undefined;
  }
  return undefined;
}

/**
 * Claude passes built-in tools' structured results as `tool_response`. Build
 * the documented shape for the tools whose result OpenCode exposes as text;
 * every other tool keeps a bounded string preview.
 */
export function claudeToolResponse(
  claudeName: string,
  claudeInput: Record<string, unknown>,
  content: unknown,
  max = 20_000
): unknown {
  const text = contentText(content);
  const preview = text === undefined ? toolResponsePreview(content, max) : text.slice(0, max);
  switch (claudeName) {
    case "Bash":
      return { stdout: preview, stderr: "", interrupted: false, isImage: false };
    case "Write":
    case "Edit":
      return typeof claudeInput.file_path === "string"
        ? { filePath: claudeInput.file_path, success: true, output: preview }
        : preview;
    default:
      return preview;
  }
}

/**
 * Render a hook's `updatedToolOutput` / `updatedMCPToolOutput` as the text
 * OpenCode shows the model. Strings pass through, content-block arrays keep
 * their text, a Bash-shaped object becomes stdout (+ stderr), and any other
 * value is serialised as JSON.
 */
export function renderToolOutput(value: unknown): string {
  if (typeof value === "string") return value;
  const blocks = contentText(value);
  if (blocks !== undefined) return blocks;
  const record = object(value);
  if (typeof record.stdout === "string" || typeof record.stderr === "string") {
    const stdout = typeof record.stdout === "string" ? record.stdout : "";
    const stderr = typeof record.stderr === "string" ? record.stderr : "";
    return stderr.length > 0 ? `${stdout}${stdout.length > 0 ? "\n" : ""}${stderr}` : stdout;
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function toolResponsePreview(value: unknown, max = 20_000): string {
  if (typeof value === "string") return value.slice(0, max);
  try {
    return JSON.stringify(value).slice(0, max);
  } catch {
    return String(value).slice(0, max);
  }
}
