import { homedir } from "node:os";
import { posix } from "node:path";

const EXACT_MATCHER = /^[A-Za-z0-9_\-, |]+$/;
const IF_RULE = /^([A-Za-z][A-Za-z0-9_]*)\s*\((.*)\)$/s;

/** Claude Code 2.1.63 renamed `Task` to `Agent` and kept `Task` as an alias. */
const SUBAGENT_TOOL_NAMES: readonly string[] = ["Task", "Agent"];

/** Every name a Claude matcher or `if` rule may use for a tool. */
export function toolNames(toolName: string): readonly string[] {
  return SUBAGENT_TOOL_NAMES.includes(toolName) ? SUBAGENT_TOOL_NAMES : [toolName];
}

/** Claude matcher semantics: exact strings (optionally `|`/`,` separated) or a regex. */
export function matchesTool(matcher: string | undefined, toolName: string): boolean {
  if (matcher === undefined || matcher === "" || matcher === "*") return true;
  if (EXACT_MATCHER.test(matcher)) {
    return matcher
      .split(/[|,]/)
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0)
      .includes(toolName);
  }
  try {
    return new RegExp(matcher).test(toolName);
  } catch {
    return false;
  }
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Flat glob: `*` and `**` both match any run of characters (Bash and URL rules). */
export function globMatch(pattern: string, value: string): boolean {
  if (pattern === "*" || pattern === "") return true;
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index] ?? "";
    if (character === "*") {
      const next = pattern[index + 1];
      if (next === "*") {
        source += ".*";
        index += 1;
        if (pattern[index + 1] === "/") index += 1;
      } else {
        source += ".*";
      }
    } else if (character === "?") {
      source += ".";
    } else {
      source += escapeRegex(character);
    }
  }
  try {
    return new RegExp(`^${source}$`, "s").test(value);
  } catch {
    return false;
  }
}

function stringField(input: unknown, keys: readonly string[]): string | undefined {
  if (typeof input !== "object" || input === null) return undefined;
  const record = input as Record<string, unknown>;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string") return value;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Bash command analysis
//
// Claude's rule: "When Claude Code can't split the Bash input into
// subcommands, it runs your hook without applying the pattern." The lexer
// below understands quoting, escapes, separators, comments and command
// substitution. Anything it cannot reason about (subshells, groups, control
// flow, heredocs, `bash -c`, `eval`, `xargs`, wrappers with unknown flags)
// marks the command as unparseable, which runs the hook.
// ---------------------------------------------------------------------------

interface Word {
  text: string;
  /** Contains an unquoted/double-quoted expansion (`$x`, `$(..)`, backticks). */
  dynamic: boolean;
  /** Any part of the word was quoted or escaped. */
  quoted: boolean;
  /** Offset in `text` of the first quoted or escaped character. */
  quoteAt: number;
}

interface Lexed {
  readonly commands: Word[][];
  readonly substitutions: string[];
  unparseable: boolean;
}

const NAME_START = /[A-Za-z_{0-9?@*#!$\-[]/;

function closingParen(text: string, start: number): number {
  // `start` points just after the opening `(`. Returns the index of the
  // matching `)`, honouring nested parens and simple quoting, or -1.
  let depth = 1;
  for (let index = start; index < text.length; index += 1) {
    const character = text[index];
    if (character === "\\") {
      index += 1;
      continue;
    }
    if (character === "'") {
      const end = text.indexOf("'", index + 1);
      if (end === -1) return -1;
      index = end;
      continue;
    }
    if (character === '"') {
      let end = index + 1;
      while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      if (end >= text.length) return -1;
      index = end;
      continue;
    }
    if (character === "(") depth += 1;
    else if (character === ")") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function lex(command: string): Lexed {
  const result: Lexed = { commands: [], substitutions: [], unparseable: false };
  let words: Word[] = [];
  let word: Word | undefined;
  const fail = (): Lexed => {
    result.unparseable = true;
    return result;
  };
  const current = (): Word => {
    if (word === undefined) {
      word = { text: "", dynamic: false, quoted: false, quoteAt: Number.POSITIVE_INFINITY };
    }
    return word;
  };
  const markQuoted = (): void => {
    const target = current();
    if (!target.quoted) target.quoteAt = target.text.length;
    target.quoted = true;
  };
  const endWord = (): void => {
    if (word !== undefined) words.push(word);
    word = undefined;
  };
  const endCommand = (): void => {
    endWord();
    if (words.length > 0) result.commands.push(words);
    words = [];
  };
  // Returns the index after the expansion, or -1 when it is unbalanced.
  const expansion = (index: number): number => {
    const next = command[index + 1];
    if (next === "(") {
      if (command[index + 2] === "(") {
        const end = closingParen(command, index + 3);
        if (end === -1 || command[end + 1] !== ")") return -1;
        // Arithmetic can hide a command substitution: `$(( $(rm -rf x) ))`.
        const body = command.slice(index + 3, end);
        if (body.includes("$(") || body.includes("`")) return -1;
        current().text += command.slice(index, end + 2);
        current().dynamic = true;
        return end + 2;
      }
      const end = closingParen(command, index + 2);
      if (end === -1) return -1;
      result.substitutions.push(command.slice(index + 2, end));
      current().text += command.slice(index, end + 1);
      current().dynamic = true;
      return end + 1;
    }
    // `$'..'` (ANSI-C quoting) and `$"..."` (locale translation) can spell
    // any command name; treat both as dynamic.
    if (next !== undefined && (NAME_START.test(next) || next === "'" || next === '"')) {
      current().dynamic = true;
    }
    current().text += "$";
    return index + 1;
  };
  const backtick = (index: number): number => {
    let end = index + 1;
    while (end < command.length && command[end] !== "`") end += command[end] === "\\" ? 2 : 1;
    if (end >= command.length) return -1;
    result.substitutions.push(command.slice(index + 1, end));
    current().text += command.slice(index, end + 1);
    current().dynamic = true;
    return end + 1;
  };

  let index = 0;
  while (index < command.length) {
    const character = command[index] ?? "";
    const next = command[index + 1];
    if (character === "\\") {
      if (next === "\n") {
        index += 2;
        continue;
      }
      if (next === undefined) return fail();
      markQuoted();
      current().text += next;
      index += 2;
      continue;
    }
    if (character === "'") {
      const end = command.indexOf("'", index + 1);
      if (end === -1) return fail();
      markQuoted();
      current().text += command.slice(index + 1, end);
      index = end + 1;
      continue;
    }
    if (character === '"') {
      markQuoted();
      let cursor = index + 1;
      let closed = false;
      while (cursor < command.length) {
        const inner = command[cursor] ?? "";
        if (inner === '"') {
          closed = true;
          cursor += 1;
          break;
        }
        if (inner === "\\") {
          const escaped = command[cursor + 1];
          if (escaped === undefined) return fail();
          if (escaped === "\n") {
            cursor += 2;
            continue;
          }
          current().text += '$`"\\'.includes(escaped) ? escaped : `\\${escaped}`;
          cursor += 2;
          continue;
        }
        if (inner === "$") {
          cursor = expansion(cursor);
          if (cursor === -1) return fail();
          continue;
        }
        if (inner === "`") {
          cursor = backtick(cursor);
          if (cursor === -1) return fail();
          continue;
        }
        current().text += inner;
        cursor += 1;
      }
      if (!closed) return fail();
      index = cursor;
      continue;
    }
    if (character === "$") {
      index = expansion(index);
      if (index === -1) return fail();
      continue;
    }
    if (character === "`") {
      index = backtick(index);
      if (index === -1) return fail();
      continue;
    }
    if (character === "#" && word === undefined) {
      const end = command.indexOf("\n", index);
      index = end === -1 ? command.length : end;
      continue;
    }
    if (character === " " || character === "\t" || character === "\r") {
      endWord();
      index += 1;
      continue;
    }
    if (character === "\n" || character === ";") {
      endCommand();
      index += 1;
      continue;
    }
    if (character === "|") {
      endCommand();
      index += next === "|" || next === "&" ? 2 : 1;
      continue;
    }
    if (character === "&") {
      if (next === "&") {
        endCommand();
        index += 2;
        continue;
      }
      const previous = word?.text.at(-1);
      if (previous === ">" || previous === "<" || next === ">") {
        current().text += character;
        index += 1;
        continue;
      }
      endCommand();
      index += 1;
      continue;
    }
    if (character === "(" || character === ")") return fail();
    if (character === "<" && next === "<") return fail();
    current().text += character;
    index += 1;
  }
  endCommand();
  return result;
}

const CONTROL_WORDS = new Set([
  "if",
  "then",
  "elif",
  "else",
  "fi",
  "for",
  "while",
  "until",
  "do",
  "done",
  "case",
  "esac",
  "select",
  "function",
  "coproc",
  "[[",
  "]]",
  "{",
  "}",
]);

/** Commands that run another command from a string or a list we cannot see. */
const OPAQUE_COMMANDS = new Set([
  "alias",
  "eval",
  "xargs",
  "parallel",
  "watch",
  "source",
  ".",
  "trap",
  "su",
  "runuser",
  "script",
  "flock",
  "chroot",
  "unshare",
  "nsenter",
  "systemd-run",
  "ssh",
]);

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "mksh", "ash", "fish"]);
const POWERSHELLS = new Set(["pwsh", "powershell", "powershell.exe", "pwsh.exe"]);

/**
 * Known options per wrapper. Every option a wrapper accepts must be listed:
 * `flags` take no value, `values` take one (attached `-uroot`, separate
 * `-u root`, or `--user=root`). Anything not listed makes the command
 * unparseable, so the hook runs.
 */
interface WrapperSpec {
  readonly flags: string;
  readonly values: string;
  readonly longFlags: readonly string[];
  readonly longValues: readonly string[];
}

const WRAPPERS: Readonly<Record<string, WrapperSpec>> = {
  sudo: {
    flags: "ABbEHiKkNnPSs",
    values: "CDghpRrTtUu",
    longFlags: [
      "askpass",
      "background",
      "bell",
      "preserve-env",
      "set-home",
      "login",
      "remove-timestamp",
      "reset-timestamp",
      "non-interactive",
      "no-update",
      "preserve-groups",
      "stdin",
      "shell",
    ],
    longValues: [
      "close-from",
      "chdir",
      "group",
      "host",
      "prompt",
      "chroot",
      "role",
      "type",
      "command-timeout",
      "other-user",
      "user",
    ],
  },
  doas: { flags: "Lns", values: "aCu", longFlags: [], longValues: [] },
  env: {
    flags: "i0v",
    values: "uC",
    longFlags: ["ignore-environment", "null", "debug"],
    longValues: ["unset", "chdir"],
  },
  timeout: {
    flags: "v",
    values: "sk",
    longFlags: ["preserve-status", "foreground", "verbose"],
    longValues: ["signal", "kill-after"],
  },
  nice: { flags: "", values: "n", longFlags: [], longValues: ["adjustment"] },
  exec: { flags: "cl", values: "a", longFlags: [], longValues: [] },
  stdbuf: { flags: "", values: "ioe", longFlags: [], longValues: ["input", "output", "error"] },
  ionice: {
    flags: "t",
    values: "cn",
    longFlags: ["ignore"],
    longValues: ["class", "classdata"],
  },
  time: {
    flags: "apqv",
    values: "fo",
    longFlags: ["append", "portability", "quiet", "verbose"],
    longValues: ["format", "output"],
  },
  command: { flags: "p", values: "", longFlags: [], longValues: [] },
  builtin: { flags: "", values: "", longFlags: [], longValues: [] },
  nohup: { flags: "", values: "", longFlags: [], longValues: [] },
  setsid: { flags: "cfw", values: "", longFlags: ["ctty", "fork", "wait"], longValues: [] },
  nocorrect: { flags: "", values: "", longFlags: [], longValues: [] },
  noglob: { flags: "", values: "", longFlags: [], longValues: [] },
  unbuffer: { flags: "p", values: "", longFlags: [], longValues: [] },
  busybox: { flags: "", values: "", longFlags: [], longValues: [] },
};

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/;
const REDIRECTION = /^(?:[0-9]*|&)(?:>>?|<>?|>&|<&|>\|)(.*)$/s;

function baseName(value: string): string {
  const slash = value.lastIndexOf("/");
  return slash === -1 ? value : value.slice(slash + 1);
}

type Analysed = { words: Word[] } | "unparseable" | "dynamic-head";

/**
 * Strip one wrapper's options. Returns the remaining words, or undefined when
 * an option is not in the wrapper's table.
 */
function stripWrapperOptions(name: string, rest: Word[]): Word[] | undefined {
  const spec = WRAPPERS[name];
  if (spec === undefined) return undefined;
  let index = 0;
  while (index < rest.length) {
    const word = rest[index];
    if (word === undefined) break;
    const text = word.text;
    if (name === "env" && ASSIGNMENT.test(text)) {
      if (word.quoteAt < (ASSIGNMENT.exec(text)?.[0].length ?? 0)) return undefined;
      index += 1;
      continue;
    }
    if (text === "--") {
      index += 1;
      break;
    }
    if (name === "env" && text === "-") {
      index += 1;
      continue;
    }
    if (!text.startsWith("-") || text === "-") break;
    // A quoted option could be anything; do not guess.
    if (word.quoted) return undefined;
    if (name === "nice" && /^-[0-9]+$/.test(text)) {
      index += 1;
      continue;
    }
    if (text.startsWith("--")) {
      const equals = text.indexOf("=");
      const option = text.slice(2, equals === -1 ? undefined : equals);
      if (equals !== -1) {
        if (!spec.longValues.includes(option) && !(name === "sudo" && option === "preserve-env")) {
          return undefined;
        }
        index += 1;
        continue;
      }
      if (spec.longFlags.includes(option)) {
        index += 1;
        continue;
      }
      if (spec.longValues.includes(option)) {
        index += 2;
        continue;
      }
      return undefined;
    }
    const letters = text.slice(1);
    let consumed = 1;
    for (let position = 0; position < letters.length; position += 1) {
      const letter = letters[position] ?? "";
      if (spec.values.includes(letter)) {
        // `-uroot` carries its value; `-u root` takes the next word.
        if (position === letters.length - 1) consumed = 2;
        break;
      }
      if (!spec.flags.includes(letter)) return undefined;
    }
    index += consumed;
  }
  if (index > rest.length) return undefined;
  const remaining = rest.slice(index);
  if (name === "timeout") {
    // The first operand is the duration.
    const duration = remaining[0];
    if (duration === undefined || !/^[0-9.]+[smhd]?$/.test(duration.text)) return undefined;
    return remaining.slice(1);
  }
  if (name === "busybox") {
    // `busybox sh|ash|…` starts a shell whose script we cannot see.
    const applet = remaining[0]?.text ?? "";
    if (SHELLS.has(baseName(applet))) return undefined;
  }
  return remaining;
}

function analyseCommand(words: readonly Word[]): Analysed {
  let rest = [...words];
  for (let guard = 0; guard < 16; guard += 1) {
    // Leading assignments and redirections never name the command.
    while (rest.length > 0) {
      const head = rest[0];
      if (head === undefined) break;
      const assignment = ASSIGNMENT.exec(head.text);
      if (assignment !== null) {
        // `FOO="bar"` is an assignment as long as `FOO=` itself is unquoted;
        // `"FOO=bar"` is a command name we cannot reason about.
        if (head.quoteAt < assignment[0].length) return "unparseable";
        rest = rest.slice(1);
        continue;
      }
      const redirect = REDIRECTION.exec(head.text);
      if (redirect !== null) {
        const operator = head.text.length - (redirect[1] ?? "").length;
        if (head.quoteAt < operator) return "unparseable";
        rest = rest.slice((redirect[1] ?? "").length > 0 ? 1 : 2);
        continue;
      }
      break;
    }
    const head = rest[0];
    if (head === undefined) return { words: [] };
    // An expansion, glob or brace expression in the command word means the
    // real command name is only known at run time.
    if (head.dynamic || /[*?[{]/.test(head.text)) return "dynamic-head";
    if (!head.quoted && CONTROL_WORDS.has(head.text)) return "unparseable";
    const name = baseName(head.text);
    if (name === "!") {
      rest = rest.slice(1);
      continue;
    }
    if (OPAQUE_COMMANDS.has(name)) return "unparseable";
    if (name === "find" && rest.some((word) => /^-(?:exec|execdir|ok|okdir)$/.test(word.text))) {
      return "unparseable";
    }
    if (SHELLS.has(name) || POWERSHELLS.has(name)) {
      const runsString = rest
        .slice(1)
        .some(
          (word) =>
            /^-[A-Za-z]*c[A-Za-z]*$/.test(word.text) ||
            /^-(?:command|Command|EncodedCommand|e)$/i.test(word.text) ||
            word.text === "--command"
        );
      if (runsString) return "unparseable";
      // `bash` with no script reads commands from stdin.
      if (rest.length === 1) return "unparseable";
      return { words: rest };
    }
    if (name in WRAPPERS) {
      const stripped = stripWrapperOptions(name, rest.slice(1));
      if (stripped === undefined) return "unparseable";
      if (stripped.length === 0) {
        // `sudo -i`, `sudo -s`, `exec` with no command, ...: we cannot tell
        // what runs next.
        return name === "command" || name === "builtin" ? { words: rest } : "unparseable";
      }
      rest = stripped;
      continue;
    }
    return { words: rest };
  }
  return "unparseable";
}

interface BashAnalysis {
  readonly subcommands: string[];
  readonly unparseable: boolean;
  readonly dynamicHead: boolean;
  readonly dynamic: boolean;
}

function analyseBash(command: string, depth = 0): BashAnalysis {
  const lexed = lex(command);
  const output: BashAnalysis = {
    subcommands: [],
    unparseable: lexed.unparseable || depth > 4,
    dynamicHead: false,
    dynamic: lexed.substitutions.length > 0,
  };
  const mutable = output as { -readonly [K in keyof BashAnalysis]: BashAnalysis[K] };
  if (mutable.unparseable) return output;
  for (const words of lexed.commands) {
    if (words.some((word) => word.dynamic)) mutable.dynamic = true;
    const analysed = analyseCommand(words);
    if (analysed === "unparseable") {
      mutable.unparseable = true;
      return output;
    }
    if (analysed === "dynamic-head") {
      mutable.dynamicHead = true;
      continue;
    }
    if (analysed.words.length === 0) continue;
    const text = analysed.words.map((word) => word.text).join(" ");
    output.subcommands.push(text);
    const head = analysed.words[0]?.text ?? "";
    const bare = baseName(head);
    if (bare !== head) {
      output.subcommands.push(
        [bare, ...analysed.words.slice(1).map((word) => word.text)].join(" ")
      );
    }
  }
  for (const inner of lexed.substitutions) {
    const nested = analyseBash(inner, depth + 1);
    output.subcommands.push(...nested.subcommands);
    if (nested.unparseable) mutable.unparseable = true;
    if (nested.dynamicHead) mutable.dynamicHead = true;
    if (nested.dynamic) mutable.dynamic = true;
  }
  return output;
}

/** Split a Bash command into the simple commands Claude matches `if` rules against. */
export function bashSubcommands(command: string): string[] {
  return analyseBash(command).subcommands;
}

/** True when the command cannot be split reliably and `if` rules must run the hook. */
export function bashUnparseable(command: string): boolean {
  return analyseBash(command).unparseable;
}

function normalizeBashPattern(pattern: string): string {
  return pattern.trim().replace(/:\*$/, "*");
}

function matchBash(pattern: string, command: string): boolean {
  const normalized = normalizeBashPattern(pattern);
  const analysis = analyseBash(command);
  if (analysis.unparseable || analysis.dynamicHead) return true;
  // Claude: patterns that specify more than the command name run the hook
  // anyway on `$()`, backticks or `$VAR`.
  const nameOnly = /^[^\s*?]+(?:\*| \*)?$/.test(normalized);
  if (analysis.dynamic && !nameOnly) return true;
  const suffix = normalized.endsWith(" *") ? normalized.slice(0, -2) : undefined;
  return analysis.subcommands.some(
    (subcommand) =>
      globMatch(normalized, subcommand) || (suffix !== undefined && globMatch(suffix, subcommand))
  );
}

// ---------------------------------------------------------------------------
// File path rules (gitignore-style, per Claude's permission rules)
// ---------------------------------------------------------------------------

export interface MatchContext {
  /** Primary working directory: anchors `path` and `./path`. */
  readonly cwd?: string;
  /** Home directory: anchors `~/path`. */
  readonly home?: string;
  /** Settings-source directory: anchors `/path`. Defaults to `cwd`. */
  readonly anchor?: string;
}

const FILE_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit", "Read"]);
const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

function toPosix(value: string): string {
  return value.replace(/\\/g, "/");
}

function segmentRegex(pattern: string): RegExp | undefined {
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index] ?? "";
    if (character === "*" && pattern[index + 1] === "*") {
      const before = index === 0 || pattern[index - 1] === "/";
      const after = pattern[index + 2];
      if (before && after === "/") {
        source += "(?:.*/)?";
        index += 2;
      } else if (before && after === undefined) {
        source += ".*";
        index += 1;
      } else {
        source += "[^/]*";
        index += 1;
      }
    } else if (character === "*") {
      source += "[^/]*";
    } else if (character === "?") {
      source += "[^/]";
    } else {
      source += escapeRegex(character);
    }
  }
  try {
    return new RegExp(`^${source}$`, "s");
  } catch {
    return undefined;
  }
}

/**
 * Match one Claude file-path rule. `//x` is absolute, `~/x` is home-relative,
 * `/x` is relative to the settings source and `x` / `./x` is relative to the
 * working directory. A slashless pattern matches at any depth, and a pattern
 * that matches a directory also matches the files under it.
 */
export function pathRuleMatches(
  pattern: string,
  filePath: string,
  context: MatchContext = {}
): boolean {
  const cwd = toPosix(context.cwd ?? process.cwd());
  const home = toPosix(context.home ?? homedir());
  const anchor = toPosix(context.anchor ?? cwd);
  let raw = toPosix(pattern.trim());
  if (raw.startsWith("!")) return false;
  let base = cwd;
  let anchored = false;
  if (raw.startsWith("//")) {
    base = "/";
    raw = raw.slice(2);
    anchored = true;
  } else if (raw.startsWith("~/")) {
    base = home;
    raw = raw.slice(2);
    anchored = true;
  } else if (raw.startsWith("/")) {
    base = anchor;
    raw = raw.slice(1);
    anchored = true;
  } else if (raw.startsWith("./")) {
    raw = raw.slice(2);
  }
  raw = raw.replace(/\/+$/, "");
  if (raw === "" || raw === "**") return true;
  if (raw.includes("/")) anchored = true;
  const regex = segmentRegex(raw);
  if (regex === undefined) return false;

  let file = toPosix(filePath);
  if (file === "~" || file.startsWith("~/")) file = posix.join(home, file.slice(1));
  const absolute = posix.isAbsolute(file) ? posix.normalize(file) : posix.resolve(cwd, file);
  const relative = base === "/" ? absolute.slice(1) : posix.relative(base, absolute);
  const outside = relative === ".." || relative.startsWith("../") || posix.isAbsolute(relative);
  if (outside) {
    // Deliberate superset: a slashless pattern such as `.env` or `*.ts` also
    // matches files outside the working directory, so a guard hook errs
    // toward running.
    if (anchored) return false;
    return absolute
      .split("/")
      .filter((segment) => segment.length > 0)
      .some((segment) => regex.test(segment));
  }
  const segments = relative.split("/").filter((segment) => segment.length > 0);
  if (!anchored) return segments.some((segment) => regex.test(segment));
  for (let length = 1; length <= segments.length; length += 1) {
    if (regex.test(segments.slice(0, length).join("/"))) return true;
  }
  return false;
}

function filePaths(input: unknown): string[] {
  const output: string[] = [];
  const single = stringField(input, ["file_path", "path", "notebook_path"]);
  if (single !== undefined) output.push(single);
  if (typeof input === "object" && input !== null) {
    const files = (input as Record<string, unknown>).files;
    if (Array.isArray(files)) {
      for (const entry of files) if (typeof entry === "string") output.push(entry);
    }
  }
  return [...new Set(output)];
}

/**
 * Evaluate a Claude `if` permission rule such as `Bash(git *)` or
 * `Edit(*.ts)`. A malformed rule never runs the hook; an input the matcher
 * cannot analyse runs it.
 */
export function matchesIf(
  rule: string | undefined,
  toolName: string,
  input: unknown,
  context: MatchContext = {}
): boolean {
  if (rule === undefined || rule.trim() === "") return true;
  const parsed = IF_RULE.exec(rule.trim());
  if (parsed === null) return false;
  const ruleTool = parsed[1] ?? "";
  const pattern = parsed[2] ?? "";
  // Claude: `Edit` rules apply to every built-in tool that edits files.
  const editFamily = ruleTool === "Edit" && EDIT_TOOLS.has(toolName);
  if (!toolNames(toolName).includes(ruleTool) && !editFamily) return false;
  if (pattern === "" || pattern === "*") return true;

  if (ruleTool === "Bash" || ruleTool === "PowerShell") {
    const command = stringField(input, ["command"]);
    return command !== undefined && matchBash(pattern, command);
  }

  const paths = filePaths(input);
  if (paths.length > 0) return paths.some((path) => pathRuleMatches(pattern, path, context));
  if (FILE_TOOLS.has(ruleTool)) return true;

  // `Agent(Explore)` names the subagent type, so prompt text never decides it.
  if (SUBAGENT_TOOL_NAMES.includes(ruleTool)) {
    const agent = stringField(input, ["subagent_type"]);
    if (agent !== undefined) return globMatch(pattern, agent);
  }

  const url = stringField(input, ["url"]);
  if (url !== undefined) return globMatch(pattern, url);

  try {
    return globMatch(pattern, JSON.stringify(input ?? {}));
  } catch {
    return false;
  }
}

export function isToolEvent(event: string): boolean {
  return (
    event === "PreToolUse" ||
    event === "PermissionRequest" ||
    event === "PostToolUse" ||
    event === "PostToolUseFailure"
  );
}
