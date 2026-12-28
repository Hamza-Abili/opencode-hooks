import { describe, expect, test } from "bun:test";
import { matchesCodexTool } from "../src/codex/matcher.ts";
import { parseCodexCommandOutput } from "../src/codex/output.ts";
import { backgroundContext, mergeDecisions, parseCommandOutput } from "../src/output.ts";
import { codexToolInput } from "../src/tools.ts";
import artifactsOracle from "./conformance/fixtures/claude-background-artifacts-oracle.json";
import backgroundOracle from "./conformance/fixtures/claude-background-oracle.json";
import stopOracle from "./conformance/fixtures/claude-stop-output-oracle.json";

describe("Claude Code 2.1.318 recorded Stop decisions", () => {
  for (const name of [
    "empty",
    "warning",
    "block-warning",
    "block-exit1",
    "stop-warning",
    "plain-stderr-success",
    "two-json-lines",
    "stderr-context",
  ]) {
    test(name, () => {
      const row = stopOracle.cases.find((candidate) => candidate.name === name);
      if (!row) throw new Error(`missing native Stop case: ${name}`);
      const parsed = parseCommandOutput({
        ...row.input,
        timedOut: false,
        truncated: false,
        stdoutTruncated: false,
        stderrTruncated: false,
      });
      const decision = mergeDecisions("Stop", [
        { event: "Stop", sourceID: "fixture", sourceLabel: row.name, ...parsed },
      ]);
      expect(decision.blocked && !decision.stop).toBe(row.modelRequests > 1);
    });
  }
});

describe("Claude Code 2.1.318 recorded background output", () => {
  for (const { name, stdout, expected } of backgroundOracle.cases) {
    test(name, () => {
      expect(backgroundContext(stdout)).toEqual(expected.map(({ text }) => text));
    });
  }
  for (const { name, stdout, rendered } of artifactsOracle.cases) {
    test(`artifacts: ${name}`, () => {
      const reminders = backgroundContext(stdout).map(
        (text) => `<system-reminder>\n${text}\n</system-reminder>`
      );
      expect(reminders).toEqual(rendered);
    });
  }
});

test("a line that only announces an async hook does not hide its result", () => {
  expect(backgroundContext('{"async":true}\n{"systemMessage":"late"}\n')).toEqual(["late"]);
});

test("a line inside an object that only announces an async hook is not its result", () => {
  const nested = '{"async":true,"hookSpecificOutput":\n{"additionalContext":"no"}\n}';
  expect(backgroundContext(nested)).toEqual([]);
});

describe("Codex 0.167.0 and 0.172.0 tool matching", () => {
  test.each([
    ["Bash", "Bashful", false],
    ["Bash", "Bash", true],
    ["Edit|Write", "Editor", false],
    ["Edit|Write", "apply_patch", true],
    ["mcp__fs__read", "mcp__fs__read_extra", false],
    ["^mcp__fs__.*$", "mcp__fs__read", true],
    ["^Bash$", "Bashful", false],
    ["", "Read", true],
    ["*", "Read", true],
    ["bash", "Bash", false],
  ] as const)("%s against %s", (pattern, tool, expected) => {
    expect(matchesCodexTool(pattern, tool)).toBe(expected);
  });
});

test("both patch tools preserve the original patch including its final newline", () => {
  const patchText = "*** Begin Patch\n*** Add File: hello.txt\n+hello\n*** End Patch\n";
  expect(codexToolInput("apply_patch", { patchText }, "v1")).toEqual({ command: patchText });
  expect(codexToolInput("patch", { patchText }, "v2")).toEqual({ command: patchText });
});

describe("Codex command feedback", () => {
  for (const event of ["Stop", "SubagentStop", "PostToolUse"] as const) {
    test(event, () => {
      const exec = {
        stdout: '{"decision":"block","reason":"retry"}',
        stderr: "",
        timedOut: false,
        truncated: false,
        stdoutTruncated: false,
        stderrTruncated: false,
      };
      expect(parseCodexCommandOutput({ ...exec, exitCode: 1 }, event).status).toBe("error");
      expect(parseCodexCommandOutput({ ...exec, exitCode: 2 }, event).status).toBe("error");
      expect(
        parseCodexCommandOutput({ ...exec, exitCode: 0, stdout: '{"decision":"block"}' }, event)
          .status
      ).toBe("error");
      expect(
        parseCodexCommandOutput({ ...exec, exitCode: 2, stderr: " feedback " }, event).output
          ?.reason
      ).toBe("feedback");
    });
  }
});
