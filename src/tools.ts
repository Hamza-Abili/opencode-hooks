import { realpathSync } from "node:fs";
import { dirname, isAbsolute, join, parse, resolve, sep } from "node:path";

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

/** Tools whose input names one file. */
const FILE_TOOLS: ReadonlySet<string> = new Set(["read", "edit", "multiedit", "write"]);

export type Dialect = "v1" | "v2";

/** A path that starts at the home folder, as OpenCode 2 reads it. */
const HOME_PATH = sep === "\\" ? /^~(?=$|[\\/])/ : /^~(?=$|\/)/;

/** What it takes to read a path as OpenCode does. */
export interface Project {
  readonly directory: string;
  readonly home: string;
  readonly dialect: Dialect;
}

/**
 * The full path OpenCode uses for a path in a tool call. A relative one starts at
 * the project folder, and only OpenCode 2 expands `~`.
 */
function hostPath(path: string, project: Project): string {
  const fromHome = project.dialect === "v2" && HOME_PATH.test(path);
  return resolve(project.directory, fromHome ? join(project.home, path.slice(1)) : path);
}

/** The path with its links followed, or undefined if it cannot be looked up. */
function linkTarget(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

/**
 * The full path of a read, edit or write. OpenCode 1 opens an absolute path as written,
 * so a `..` after a link goes to the parent of the folder the link points to. Where
 * that is another folder than the written path suggests, the walk goes on from there.
 * The result leads to the opened file, but it can still pass through a link.
 */
function openedPath(path: string, project: Project): string {
  if (project.dialect !== "v1" || !isAbsolute(path)) return hostPath(path, project);

  let current = parse(path).root;
  for (const part of path.slice(current.length).split(sep)) {
    const next = join(current, part);
    if (part === "..") {
      // Bun folds dots before realpath, so look up the folder before taking the step.
      const target = linkTarget(current);
      if (target !== undefined && dirname(target) !== linkTarget(next)) {
        current = dirname(target);
        continue;
      }
    }
    // A folder may not exist yet, but a later link can still be followed.
    current = next;
  }
  return current;
}

/**
 * The folder a tool call runs in, which hooks receive as `cwd`. A shell call may
 * name its own `workdir`.
 */
export function toolCwd(opencodeTool: string, input: unknown, project: Project): string {
  const { workdir } = object(input);
  if (opencodeTool !== "shell" && opencodeTool !== "bash") return project.directory;
  if (typeof workdir !== "string") return project.directory;
  return hostPath(workdir, project);
}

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
 * `*** Delete File:`) the way the host's own parser reads it, so the body
 * lines reach the file OpenCode really changes:
 *
 * - V2 (2.6.x) trims a line at the top level and in an Add body, so an
 *   indented header starts a new file there; inside an Update body only the
 *   line end is trimmed, so an indented header-like line is a context line.
 *   `*** Move to:` is read only on the line after the Update header.
 * - V1 (1.19.x) never trims: a header must start at column 0, any line
 *   starting with `***` ends an Add/Update body, and an Add body keeps only
 *   `+` lines (an indented header-like line is skipped).
 *
 * The whole text is read, also outside `*** Begin Patch`/`*** End Patch`;
 * that can only report extra files. Headers accept a missing space after the colon (V1 does; V2 rejects such a
 * patch, so the leniency only causes extra hook runs). Hunk lines are
 * collected for hook context.
 */
export function parsePatchFiles(text: string, dialect: Dialect = "v2"): PatchFile[] {
  type Entry = {
    kind: PatchFile["kind"];
    path: string;
    movePath?: string;
    added: string[];
    removed: string[];
  };
  const output: Entry[] = [];
  let current: Entry | undefined;
  // An object: TypeScript does not see `top()` reassigning a plain local.
  const parser: { state: "top" | "add" | "update" } = { state: "top" };
  let afterUpdateHeader = false;
  const isMarker = (line: string): boolean =>
    line.startsWith("*** End Patch") || /^\*\*\* (Add|Update|Delete) File:/.test(line);
  const top = (line: string): void => {
    current = undefined;
    parser.state = "top";
    const header = /^\*\*\* (Add|Update|Delete) File:\s*(.+?)\s*$/.exec(line);
    if (header === null) return;
    const kind = header[1] === "Add" ? "add" : header[1] === "Update" ? "update" : "delete";
    const entry: Entry = { kind, path: header[2] ?? "", added: [], removed: [] };
    if (entry.path.length === 0) return;
    output.push(entry);
    if (kind === "delete") return;
    current = entry;
    parser.state = kind;
    afterUpdateHeader = kind === "update";
  };
  for (const raw of text.split(/\r?\n/)) {
    if (dialect === "v1") {
      const first = afterUpdateHeader;
      afterUpdateHeader = false;
      if (parser.state !== "top" && raw.startsWith("***")) {
        // V1 reads a move only on the line right after the Update header.
        const move = /^\*\*\* Move to:\s*(.+?)\s*$/.exec(raw);
        if (first && move !== null && current !== undefined) {
          current.movePath = move[1];
          continue;
        }
        top(raw);
        continue;
      }
      if (parser.state === "top") {
        top(raw);
        continue;
      }
    } else {
      if (parser.state === "update") {
        const line = raw.trimEnd();
        // V2 skips any `*** End of File` lines before reading the move.
        if (afterUpdateHeader && line === "*** End of File") continue;
        const move = /^\*\*\* Move to:\s*(.+?)\s*$/.exec(line);
        if (afterUpdateHeader && move !== null && current !== undefined) {
          current.movePath = move[1];
          afterUpdateHeader = false;
          continue;
        }
        afterUpdateHeader = false;
        if (isMarker(line)) {
          top(line);
          continue;
        }
      } else {
        const line = raw.trim();
        if (parser.state === "top" || isMarker(line)) {
          top(line);
          continue;
        }
      }
    }
    if (current === undefined) continue;
    if (raw.startsWith("+")) current.added.push(raw.slice(1));
    else if (raw.startsWith("-") && parser.state === "update") current.removed.push(raw.slice(1));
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
 *
 * As in Claude, `file_path` is the full path. Without a `project` it stays as
 * the model wrote it.
 */
export function claudeToolCalls(
  opencodeTool: string,
  input: unknown,
  dialect: Dialect = "v2",
  servers: readonly string[] = [],
  project?: Omit<Project, "dialect">
): ClaudeToolCall[] {
  const name = claudeToolName(opencodeTool, servers);
  const full = (path: string) =>
    project === undefined ? path : hostPath(path, { ...project, dialect });
  if (opencodeTool !== "patch" && opencodeTool !== "apply_patch") {
    const translated = claudeToolInput(opencodeTool, input, dialect);
    const path = translated.file_path;
    if (FILE_TOOLS.has(opencodeTool) && typeof path === "string") {
      // OpenCode 2 can also read a `skill://` address, which is not a path. One with
      // `..` never is an address: newer versions refuse it, older ones open the file.
      const address =
        opencodeTool === "read" &&
        dialect === "v2" &&
        path.startsWith("skill://") &&
        !path.split(/[\\/]/).includes("..");
      if (!address && project !== undefined) {
        translated.file_path = openedPath(path, { ...project, dialect });
      }
    }
    return [{ name, input: translated }];
  }
  const text = patchSource(object(input)) ?? "";
  const files = parsePatchFiles(text, dialect);
  if (files.length === 0) return [{ name: "Edit", input: { patch_text: text } }];
  const calls: ClaudeToolCall[] = [];
  for (const file of files) {
    const path = full(file.path);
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
        input: { ...edit, file_path: full(file.movePath), moved_from: path },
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

/**
 * `server_tool`, or the `server.tool` spelling OpenCode also accepts, becomes
 * `mcp__server__tool`. Any other tool keeps its name.
 */
function mcpToolName(opencodeTool: string, servers: readonly string[]): string {
  const server = [...servers]
    .sort((a, b) => b.length - a.length)
    .find((entry) => [`${entry}_`, `${entry}.`].some((prefix) => opencodeTool.startsWith(prefix)));
  if (server !== undefined) return `mcp__${server}__${opencodeTool.slice(server.length + 1)}`;
  return opencodeTool;
}

/**
 * A built-in whose Claude and Codex names never depend on the MCP servers.
 * A name without `_` or `.` can never take a server prefix; V1's
 * `apply_patch` could, as the `patch` tool of a server called `apply`.
 */
export function hasFixedHookName(opencodeTool: string): boolean {
  return Object.hasOwn(DIRECT, opencodeTool) && !/[._]/.test(opencodeTool);
}

export function claudeToolName(opencodeTool: string, mcpServers: readonly string[] = []): string {
  const direct = DIRECT[opencodeTool];
  if (direct !== undefined) return direct;
  return mcpToolName(opencodeTool, mcpServers);
}

function filePath(value: Record<string, unknown>, dialect: Dialect): unknown {
  return dialect === "v1" ? (value.filePath ?? value.path) : (value.path ?? value.filePath);
}

/**
 * The model an OpenCode 2 subagent call names, as `provider/model#variant`. Hooks get
 * it without the variant, and an `anthropic` model without the provider.
 */
function subagentModel(value: unknown, dialect: Dialect): string | undefined {
  if (dialect !== "v2" || typeof value !== "string" || value === "") return undefined;
  const model = value.replace(/#.*$/, "").replace(/^anthropic\//, "");
  return model === "" ? undefined : model;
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
    case "subagent": {
      const model = subagentModel(value.model, dialect);
      return {
        description: value.description,
        prompt: value.prompt,
        subagent_type: value.subagent_type ?? value.agent,
        ...(model === undefined ? {} : { model }),
      };
    }
    default:
      return value;
  }
}

/** OpenCode 2 refuses a call with an optional key that is present but undefined. */
function defined(input: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
}

/**
 * Translate a Claude `updatedInput` back into OpenCode arguments. Unknown
 * tools are ignored rather than merged blindly: injecting a foreign key into a
 * schema-validated tool call fails the whole call. `sentPath` is the `file_path`
 * the hooks received: one that comes back unchanged keeps the call's own path.
 */
export function opencodeToolInput(
  opencodeTool: string,
  claudeName: string,
  updated: unknown,
  original: unknown,
  dialect: Dialect = "v2",
  sentPath?: unknown
): Record<string, unknown> | undefined {
  const value = object(updated);
  if (Object.keys(value).length === 0) return undefined;
  if (claudeName.startsWith("mcp__")) return { ...object(original), ...value };
  const base = object(original);
  const pathKey = dialect === "v1" ? "filePath" : "path";
  const ownPath = filePath(base, dialect);
  const newPath = value.file_path === sentPath ? ownPath : (value.file_path ?? ownPath);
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
      return defined({
        ...base,
        [pathKey]: newPath,
        oldString: value.old_string ?? base.oldString,
        newString: value.new_string ?? base.newString,
        replaceAll: value.replace_all ?? base.replaceAll,
      });
    case "write":
      return defined({
        ...base,
        [pathKey]: newPath,
        content: value.content ?? base.content,
      });
    case "read":
      return defined({
        ...base,
        [pathKey]: newPath,
        offset: value.offset ?? base.offset,
        limit: value.limit ?? base.limit,
      });
    case "grep":
      return defined({
        ...base,
        pattern: value.pattern ?? base.pattern,
        path: value.path ?? base.path,
        include: value.glob ?? base.include,
      });
    case "glob":
      return defined({
        ...base,
        pattern: value.pattern ?? base.pattern,
        path: value.path ?? base.path,
      });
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
  return mcpToolName(opencodeTool, mcpServers);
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
