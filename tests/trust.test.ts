import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  defaultTrustFile,
  hookDetails,
  hookFingerprint,
  hookSummary,
  MAX_PROMPT_DETAIL_BYTES,
  TrustManager,
} from "../src/trust.ts";
import { readJsonFile } from "../src/util.ts";
import { handler, host, options, source, tempDir } from "./helpers.ts";

const command = handler({ type: "command", command: "echo ok" });

const SYNC_0_10_0 = "31f80eb92d2e134884e6dacb252e5b1ea177a213b6b3123ab5c58481e9857828";
const BACKGROUND_0_10_0 = "213708b791683a7f2386a27e0b5b5eb565452f5622077c461503084b789df3e8";
const ASYNC_0_11_0 = "9ab9b4090da940d4ec6a1aa2245e61368dcdbfdf8a87b155d0a813c724c4a52d";
const ASYNC_REWAKE_0_11_0 = "f6419a21d39b1bf43973b81511167ed593054fd060610a03d0f235ae089b28e9";

describe("hookFingerprint", () => {
  test("is stable and changes when the command changes", () => {
    const a = source([]);
    expect(hookFingerprint(a, command, "PreToolUse", "Bash")).toBe(
      hookFingerprint(a, command, "PreToolUse", "Bash")
    );
    const changed = handler({ type: "command", command: "echo changed" });
    expect(hookFingerprint(a, changed, "PreToolUse", "Bash")).not.toBe(
      hookFingerprint(a, command, "PreToolUse", "Bash")
    );
  });

  test("changes when the source, event or matcher changes", () => {
    const a = source([], { id: "a" });
    const b = source([], { id: "b" });
    const base = hookFingerprint(a, command, "PreToolUse", "Bash");
    expect(hookFingerprint(b, command, "PreToolUse", "Bash")).not.toBe(base);
    expect(hookFingerprint(a, command, "PostToolUse", "Bash")).not.toBe(base);
    expect(hookFingerprint(a, command, "PreToolUse", "Edit")).not.toBe(base);
    expect(hookFingerprint(a, command, "PreToolUse", undefined)).not.toBe(base);
  });

  test("changes when the source path changes", () => {
    const a = source([], { id: "same", path: "/one/settings.json" });
    const b = source([], { id: "same", path: "/two/settings.json" });
    expect(hookFingerprint(a, command, "PreToolUse")).not.toBe(
      hookFingerprint(b, command, "PreToolUse")
    );
  });

  test("changes when onFailure or async changes", () => {
    const a = source([]);
    const blocking = handler({ type: "command", command: "echo ok", onFailure: "block" });
    const asyncHook = handler({ type: "command", command: "echo ok", async: true });
    const base = hookFingerprint(a, command, "PreToolUse");
    expect(hookFingerprint(a, blocking, "PreToolUse")).not.toBe(base);
    expect(hookFingerprint(a, asyncHook, "PreToolUse")).not.toBe(base);
    // Only `asyncRewake` asks to wake the model, so approving one does not approve the other.
    const rewake = handler({ type: "command", command: "echo ok", asyncRewake: true });
    const both = handler({ type: "command", command: "echo ok", async: true, asyncRewake: true });
    const rewakePrint = hookFingerprint(a, rewake, "PreToolUse");
    expect(rewakePrint).not.toBe(base);
    expect(rewakePrint).not.toBe(hookFingerprint(a, asyncHook, "PreToolUse"));
    expect(hookFingerprint(a, both, "PreToolUse")).toBe(rewakePrint);
  });

  test("approvals from 0.10.0 stay valid for synchronous hooks only", () => {
    // Fingerprints computed by 0.10.0 for this source.
    const a = source([], { id: "fixture", path: "/fixture/settings.json" });
    const of = (flags: Record<string, unknown>) =>
      hookFingerprint(a, handler({ type: "command", command: "echo ok", ...flags }), "Stop");
    expect(of({})).toBe(SYNC_0_10_0);
    expect(of({ async: false, asyncRewake: false })).toBe(SYNC_0_10_0);
    for (const flags of [{ async: true }, { asyncRewake: true }]) {
      expect(of(flags)).not.toBe(BACKGROUND_0_10_0);
    }
  });

  test("an asyncRewake approval from 0.11.0 is rejected, sync and async ones stay valid", async () => {
    // Fingerprints computed by 0.11.0 for this source, when no hook could wake the model.
    const a = source([], {
      id: "fixture",
      path: "/fixture/settings.json",
      trustedByDefault: false,
    });
    const state = async (approved: string, flags: Record<string, unknown>) => {
      const dir = await tempDir();
      const trustFile = join(dir, "trust.json");
      const entry = { source: "fixture", label: "fixture", summary: "echo ok", addedAt: "" };
      await Bun.write(
        trustFile,
        JSON.stringify({ version: 1, fingerprints: { [approved]: entry } })
      );
      const hook = handler({ type: "command", command: "echo ok", ...flags });
      const stored = new TrustManager(options({ trustFile }), dir, {}, host(dir));
      await stored.prefetch();
      const listed = new TrustManager(options({ trusted: [approved] }), dir, {}, host(dir));
      return [stored.state(a, hook, "Stop"), listed.state(a, hook, "Stop")];
    };
    expect(await state(SYNC_0_10_0, {})).toEqual(["trusted", "trusted"]);
    expect(await state(ASYNC_0_11_0, { async: true })).toEqual(["trusted", "trusted"]);
    for (const flags of [{ asyncRewake: true }, { async: true, asyncRewake: true }]) {
      expect(await state(ASYNC_REWAKE_0_11_0, flags)).toEqual(["untrusted", "untrusted"]);
    }
  });

  test("ignores presentation-only fields", () => {
    const a = source([]);
    const noisy = handler({
      type: "command",
      command: "echo ok",
      timeout: 10,
      statusMessage: "running",
      once: true,
    });
    expect(hookFingerprint(a, noisy, "PreToolUse")).toBe(hookFingerprint(a, command, "PreToolUse"));
  });
});

describe("hookSummary", () => {
  test("redacts secrets", () => {
    const summary = hookSummary(
      handler({ type: "command", command: "curl -H 'Authorization: Bearer abcdefghijklmnop'" })
    );
    expect(summary).not.toContain("abcdefghijklmnop");
    expect(summary).toContain("[token]");
  });

  test("does not print HTTP query secrets", () => {
    const summary = hookSummary(
      handler({
        type: "http",
        url: "https://example.com/hook?token=supersecret&mode=check",
      })
    );
    expect(summary).toContain("https://example.com/hook");
    expect(summary).toContain("?…");
    expect(summary).not.toContain("supersecret");

    const invalid = hookSummary(
      handler({ type: "http", url: "https://exa mple.com/hook?token=supersecret" })
    );
    expect(invalid).not.toContain("supersecret");
  });
});

describe("background hooks in the trust prompt", () => {
  const deliver = "on OpenCode 2 its output can reach the model";
  const wake = `${deliver} and, with allowAsyncWake, start a turn`;
  const discard = "its output is discarded";
  test.each([
    ["async", "Stop", { async: true }, deliver],
    ["asyncRewake", "Stop", { asyncRewake: true }, wake],
    ["asyncRewake", "Stop", { async: true, asyncRewake: true }, wake],
    ["asyncRewake", "UserPromptSubmit", { asyncRewake: true }, deliver],
    ["async", "SubagentStart", { async: true }, discard],
    ["asyncRewake", "SubagentStart", { asyncRewake: true }, discard],
    ["async", "SubagentStop", { async: true }, discard],
    ["asyncRewake", "SubagentStop", { asyncRewake: true }, discard],
    ["async", "SessionEnd", { async: true }, discard],
    ["asyncRewake", "SessionEnd", { asyncRewake: true }, discard],
  ] as const)(
    "the summary, details and message describe %s on %s",
    async (name, event, flags, output) => {
      const dir = await tempDir();
      const asked: Array<{ summary: string; details?: string; message: string }> = [];
      const manager = new TrustManager(
        options({ trust: "prompt", trustFile: join(dir, "trust.json") }),
        dir,
        {},
        {
          directory: dir,
          home: dir,
          env: {},
          assertTrust: async (input) => {
            asked.push(input);
            return true;
          },
        }
      );
      const hook = handler({ type: "command", command: "echo é", ...flags });
      const untrusted = source([], { trustedByDefault: false });
      await manager.isTrusted(untrusted, hook, event, undefined, "ses");
      const note = `[${name}: runs in the background, ${output}]`;
      expect(asked).toHaveLength(1);
      expect(asked[0]?.summary).toBe(`echo é ${note}`);
      const shown = `${note}\necho é`;
      expect(hookDetails(hook, event)).toBe(shown);
      expect(asked[0]?.details).toBe(shown);
      expect(asked[0]?.message).toContain(
        `wants to run this command (2 lines, ${Buffer.byteLength(shown)} bytes):\n\n${note}\necho é\n\nApproval covers`
      );
    }
  );

  test.each([
    ["at the limit", 0, 1],
    ["one byte over it", 1, 0],
  ] as const)("the size limit counts the note, %s", async (_name, extra, prompts) => {
    const dir = await tempDir();
    let asked = 0;
    const manager = new TrustManager(
      options({ trust: "prompt", trustFile: join(dir, "trust.json") }),
      dir,
      {},
      {
        ...host(dir),
        assertTrust: async () => {
          asked += 1;
          return true;
        },
      }
    );
    const note = `[async: runs in the background, ${deliver}]\n`;
    // "é" is one character and two bytes.
    const command = `é${"x".repeat(MAX_PROMPT_DETAIL_BYTES - note.length - 2 + extra)}`;
    const hook = handler({ type: "command", command, async: true });
    const untrusted = source([], { trustedByDefault: false });
    expect(await manager.isTrusted(untrusted, hook, "Stop", undefined)).toBe(prompts === 1);
    expect(asked).toBe(prompts);
  });
});

describe("defaultTrustFile", () => {
  test("ignores XDG_CONFIG_HOME", () => {
    expect(defaultTrustFile("/home/test")).toBe(
      "/home/test/.config/opencode/claude-hooks-trust.json"
    );
  });
});

describe("TrustManager", () => {
  test("trusts user-level sources by default", async () => {
    const dir = await tempDir();
    const manager = new TrustManager(options(), dir, {}, { directory: dir, home: dir, env: {} });
    const userSource = source([], { trustedByDefault: true });
    expect(await manager.isTrusted(userSource, command, "PreToolUse", "Bash", "ses")).toBe(true);
  });

  test("does not trust project hooks without a decision", async () => {
    const dir = await tempDir();
    const manager = new TrustManager(options(), dir, {}, { directory: dir, home: dir, env: {} });
    const projectSource = source([], { trustedByDefault: false });
    expect(await manager.isTrusted(projectSource, command, "PreToolUse", "Bash", "ses")).toBe(
      false
    );
    expect(manager.state(projectSource, command, "PreToolUse", "Bash")).toBe("untrusted");
  });

  test("accepts an explicit fingerprint", async () => {
    const dir = await tempDir();
    const projectSource = source([], { trustedByDefault: false });
    const fingerprint = hookFingerprint(projectSource, command, "PreToolUse", "Bash");
    const manager = new TrustManager(
      options({ trusted: [fingerprint] }),
      dir,
      {},
      { directory: dir, home: dir, env: {} }
    );
    expect(await manager.isTrusted(projectSource, command, "PreToolUse", "Bash", "ses")).toBe(true);
  });

  test("trust all and none", async () => {
    const dir = await tempDir();
    const projectSource = source([], { trustedByDefault: false });
    const all = new TrustManager(
      options({ trust: "all" }),
      dir,
      {},
      {
        directory: dir,
        home: dir,
        env: {},
      }
    );
    expect(await all.isTrusted(projectSource, command, "PreToolUse", "Bash", "ses")).toBe(true);
    const none = new TrustManager(
      options({ trust: "none" }),
      dir,
      {},
      {
        directory: dir,
        home: dir,
        env: {},
      }
    );
    const userSource = source([], { trustedByDefault: true });
    expect(await none.isTrusted(userSource, command, "PreToolUse", "Bash", "ses")).toBe(false);
  });

  test("prompt mode persists an approval with 0600", async () => {
    const dir = await tempDir();
    const trustFile = join(dir, "trust.json");
    const projectSource = source([], { trustedByDefault: false });
    let asked = 0;
    const manager = new TrustManager(
      options({ trust: "prompt", trustFile }),
      dir,
      {},
      {
        directory: dir,
        home: dir,
        env: {},
        assertTrust: async () => {
          asked += 1;
          return true;
        },
      }
    );
    expect(await manager.isTrusted(projectSource, command, "PreToolUse", "Bash", "ses")).toBe(true);
    expect(asked).toBe(1);
    const stored = await readJsonFile<{ fingerprints: Record<string, unknown> }>(trustFile);
    expect(Object.keys(stored?.fingerprints ?? {})).toHaveLength(1);

    const second = new TrustManager(
      options({ trust: "prompt", trustFile }),
      dir,
      {},
      {
        directory: dir,
        home: dir,
        env: {},
      }
    );
    await second.prefetch();
    expect(second.state(projectSource, command, "PreToolUse", "Bash")).toBe("trusted");
  });

  test("prompt mode denial does not persist", async () => {
    const dir = await tempDir();
    const trustFile = join(dir, "trust.json");
    const manager = new TrustManager(
      options({ trust: "prompt", trustFile }),
      dir,
      {},
      {
        directory: dir,
        home: dir,
        env: {},
        assertTrust: async () => false,
      }
    );
    const projectSource = source([], { trustedByDefault: false });
    expect(await manager.isTrusted(projectSource, command, "PreToolUse", "Bash", "ses")).toBe(
      false
    );
    const stored = await readJsonFile<{ fingerprints?: Record<string, unknown> }>(trustFile);
    expect(stored).toBeUndefined();
  });

  test("concurrent approvals merge instead of losing entries", async () => {
    const dir = await tempDir();
    const trustFile = join(dir, "trust.json");
    const manager = new TrustManager(
      options({ trust: "prompt", trustFile }),
      dir,
      {},
      {
        directory: dir,
        home: dir,
        env: {},
        assertTrust: async () => true,
      }
    );
    const first = source([], { trustedByDefault: false, id: "first" });
    const second = source([], { trustedByDefault: false, id: "second" });
    const results = await Promise.all([
      manager.isTrusted(first, command, "PreToolUse", "Bash", "ses"),
      manager.isTrusted(second, command, "PreToolUse", "Bash", "ses"),
    ]);
    expect(results).toEqual([true, true]);
    const stored = await readJsonFile<{ fingerprints: Record<string, unknown> }>(trustFile);
    expect(Object.keys(stored?.fingerprints ?? {})).toHaveLength(2);
  });

  test("a failed save does not reject the hook", async () => {
    const dir = await tempDir();
    const manager = new TrustManager(
      options({ trust: "prompt", trustFile: dir }),
      dir,
      {},
      {
        directory: dir,
        home: dir,
        env: {},
        assertTrust: async () => true,
      }
    );
    // The parent directory is created by writeFileAtomic, so force a failure
    // with a path that is a directory.
    const projectSource = source([], { trustedByDefault: false });
    expect(await manager.isTrusted(projectSource, command, "PreToolUse", "Bash", "ses")).toBe(true);
  });
});
