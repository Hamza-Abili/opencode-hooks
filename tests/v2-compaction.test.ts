/** PreCompact and PostCompact hooks on OpenCode 2: the trigger and the summary. */
import { describe, expect, test } from "bun:test";
import { capturedErrors, recordingHooks as hooks, lines } from "./helpers.ts";
import { setupContext } from "./v2-host.ts";

type Event = { type: string; data: Record<string, unknown> };
type Callback = (event: Record<string, unknown>) => Promise<void> | void;
type Fake = { ctx: Record<string, unknown>; hooks: Map<string, Callback> };

const bothDialects = { trust: "all", dialects: ["claude-code", "codex"], codexSources: [".codex"] };

/** Wait, with a limit, until the log holds this many payloads. */
async function logged(directory: string, count: number, log = "log.jsonl") {
  let found = await lines(directory, log);
  for (let attempt = 0; attempt < 160 && found.length < count; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    found = await lines(directory, log);
  }
  expect(found.length).toBeGreaterThanOrEqual(count);
  return found;
}

/** The recording command for one event, to put in a matcher group of our own. */
const recording = (event: "PreCompact" | "PostCompact", log: string) =>
  hooks([event], log)[event]?.[0]?.hooks ?? [];

const compaction = (reason: string, status = "running") => ({
  type: "compaction",
  status,
  reason,
});

/** Make the fake session hold `result`, and record how it was read. */
function sessionReturns(fake: Fake, result: unknown): unknown[] {
  const reads: unknown[] = [];
  (fake.ctx.session as Record<string, unknown>).context = async (input: unknown) => {
    reads.push(input);
    if (result instanceof Error) throw result;
    return result;
  };
  return reads;
}

/** Call the compaction hook and return what it added to the request. */
async function compact(fake: Fake): Promise<string> {
  const system: Array<{ text: string }> = [];
  await fake.hooks.get("compaction")?.({ sessionID: "root", system });
  return system.map((part) => part.text).join("\n");
}

const ended = (data: { reason: string; text?: string }): Event => ({
  type: "session.compaction.ended",
  data: { sessionID: "root", ...data },
});

describe("PreCompact trigger on OpenCode 2", () => {
  test("a running /compact is manual, and a manual hook can add instructions", async () => {
    const settings = {
      hooks: {
        PreCompact: [
          {
            matcher: "manual",
            hooks: [
              { type: "command", command: "echo keep the plan" },
              ...recording("PreCompact", "log.jsonl"),
            ],
          },
        ],
      },
    };
    const { fake, directory, dispose } = await setupContext(settings);
    const reads = sessionReturns(fake, [compaction("manual")]);
    expect(await compact(fake)).toContain("keep the plan");
    const [payload] = await logged(directory, 1);
    expect(payload?.trigger).toBe("manual");
    expect(reads).toEqual([{ sessionID: "root" }]);
    await dispose();
  });

  const automatic: Array<[string, unknown[]]> = [
    ["an automatic compaction", [compaction("manual", "completed"), compaction("auto")]],
    ["no compaction message", []],
    ["only a finished /compact", [compaction("manual", "completed")]],
    ["only a failed /compact", [compaction("manual", "failed")]],
    ["a message of another kind", [{ type: "user", status: "running", reason: "manual" }]],
    ["an older running /compact", [compaction("manual"), compaction("auto")]],
  ];
  for (const [name, messages] of automatic) {
    test(`${name} is auto`, async () => {
      const { fake, directory, dispose } = await setupContext({ hooks: hooks(["PreCompact"]) });
      sessionReturns(fake, messages);
      const reported = await capturedErrors(async () => {
        await compact(fake);
      });
      const [payload] = await logged(directory, 1);
      expect(payload?.trigger).toBe("auto");
      expect(reported).not.toContain("could not be read");
      await dispose();
    });
  }

  test("a Codex hook gets the trigger too", async () => {
    const { fake, directory, dispose } = await setupContext({ hooks: {} }, [], bothDialects, {
      hooks: hooks(["PreCompact"]),
    });
    sessionReturns(fake, { data: [compaction("manual")] });
    await compact(fake);
    const [payload] = await logged(directory, 1);
    expect(payload?.trigger).toBe("manual");
    await dispose();
  });

  test("the session is not read without a PreCompact hook", async () => {
    const { fake, dispose } = await setupContext({ hooks: hooks(["PostCompact"]) });
    const reads = sessionReturns(fake, [compaction("manual")]);
    await compact(fake);
    expect(reads).toEqual([]);
    await dispose();
  });

  const unreadable: Array<{ name: string; result: unknown; cause: string }> = [
    {
      name: "the read throws",
      result: new Error("database is locked"),
      cause: "database is locked",
    },
    { name: "the read returns an error", result: { error: "Gone" }, cause: "no message list" },
    { name: "the read returns nothing", result: undefined, cause: "no message list" },
  ];
  for (const { name, result, cause } of unreadable) {
    test(`when ${name}, the hook runs as auto and the cause is reported`, async () => {
      const { fake, directory, dispose } = await setupContext({ hooks: hooks(["PreCompact"]) });
      sessionReturns(fake, result);
      const reported = await capturedErrors(async () => {
        await compact(fake);
      });
      const [payload] = await logged(directory, 1);
      expect(payload?.trigger).toBe("auto");
      expect(reported).toContain(`PreCompact reports "auto"`);
      expect(reported).toContain(cause);
      await dispose();
    });
  }
});

describe("PostCompact on OpenCode 2", () => {
  const summary = "## Objective\nKeep the plan.";

  /** The PostCompact payload each dialect gets for one finished compaction. */
  async function postCompact(event: Event) {
    const { directory, dispose } = await setupContext(
      { hooks: hooks(["PostCompact"], "claude.jsonl") },
      [event],
      bothDialects,
      { hooks: hooks(["PostCompact"], "codex.jsonl") }
    );
    const [claude] = await logged(directory, 1, "claude.jsonl");
    const [codex] = await logged(directory, 1, "codex.jsonl");
    await dispose();
    return { claude: claude ?? {}, codex: codex ?? {} };
  }

  for (const reason of ["auto", "manual"]) {
    test(`a finished ${reason} compaction reports its trigger and summary`, async () => {
      const { claude, codex } = await postCompact(ended({ reason, text: summary }));
      expect(claude.trigger).toBe(reason);
      expect(claude.compact_summary).toBe(summary);
      expect(codex.trigger).toBe(reason);
      expect(codex).not.toHaveProperty("compact_summary");
    });
  }

  for (const { name, data } of [
    { name: "an empty summary", data: { reason: "manual", text: "" } },
    { name: "no summary", data: { reason: "manual" } },
  ]) {
    test(`a compaction with ${name} reports an empty compact_summary`, async () => {
      const { claude } = await postCompact(ended(data));
      expect(claude.compact_summary).toBe("");
    });
  }

  test("a manual matcher runs for a manual compaction only", async () => {
    const settings = {
      hooks: {
        PostCompact: [
          { matcher: "manual", hooks: recording("PostCompact", "manual.jsonl") },
          { matcher: "auto", hooks: recording("PostCompact", "auto.jsonl") },
        ],
      },
    };
    const event = ended({ reason: "manual", text: summary });
    const { directory, dispose } = await setupContext(settings, [event]);
    await logged(directory, 1, "manual.jsonl");
    await dispose();
    expect(await lines(directory, "auto.jsonl")).toEqual([]);
  });
});
