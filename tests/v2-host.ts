/** A fake OpenCode V2 host that records what the adapter does with it. */
import { join } from "node:path";
import { setup } from "../src/v2.ts";
import { tempDir, writeJson } from "./helpers.ts";

type Callback = (event: Record<string, unknown>) => Promise<void> | void;

interface Fake {
  ctx: Record<string, unknown>;
  hooks: Map<string, Callback>;
  commands: Array<Record<string, unknown>>;
  tools: Array<Record<string, unknown>>;
  synthetic: Array<Record<string, unknown>>;
  permissions: Array<Record<string, unknown>>;
  permissionHooks: Map<string, Callback>;
  generates: Array<Record<string, unknown>>;
  interrupts: Array<Record<string, unknown>>;
  disposed: number;
}

type HostEvent = {
  type: string;
  data: Record<string, unknown>;
  location?: { directory: string; workspaceID?: string };
};
/** A list, or a stream that a test feeds while the plugin runs. */
type HostEvents = Iterable<HostEvent> | AsyncIterable<HostEvent>;

/** Wait until something happened, for at most a few seconds. */
export async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !check(); i += 1) await Bun.sleep(5);
  if (!check()) throw new Error(`not reached: ${check}`);
}

/** An event stream the test feeds. `emit` returns once the plugin took the event. */
export function eventStream() {
  const queue: HostEvent[] = [];
  let wake = () => {};
  let taken = 0;
  let sent = 0;
  async function* events() {
    for (;;) {
      for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
        yield next;
        taken += 1;
      }
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  }
  const emit = async (
    type: string,
    data: Record<string, unknown>,
    location?: HostEvent["location"]
  ) => {
    queue.push({ type, data, location });
    sent += 1;
    wake();
    await until(() => taken === sent);
  };
  return { events: events(), emit };
}

function fakeContext(events: HostEvents = []): Fake {
  const hooks = new Map<string, Callback>();
  const commands: Array<Record<string, unknown>> = [];
  const tools: Array<Record<string, unknown>> = [];
  const synthetic: Array<Record<string, unknown>> = [];
  const permissions: Array<Record<string, unknown>> = [];
  const permissionHooks = new Map<string, Callback>();
  const generates: Array<Record<string, unknown>> = [];
  const interrupts: Array<Record<string, unknown>> = [];
  const fake: Fake = {
    ctx: {},
    hooks,
    commands,
    tools,
    synthetic,
    permissions,
    permissionHooks,
    generates,
    interrupts,
    disposed: 0,
  };
  const disposable = () => ({
    dispose: () => {
      fake.disposed += 1;
    },
  });
  fake.ctx = {
    app: { version: "2.2.6" },
    location: { directory: "" },
    options: { trust: "all" },
    skill: { list: async () => [] },
    mcp: { list: async () => ({ data: [] }) },
    model: { default: async () => ({ providerID: "test", modelID: "test" }) },
    experimental: {
      generate: {
        text: async (input: Record<string, unknown>) => {
          generates.push(input);
          return { text: '{"decision":"approve"}' };
        },
      },
    },
    permission: {
      hook: async (name: string, callback: Callback) => {
        permissionHooks.set(name, callback);
        return disposable();
      },
      assert: async (input: Record<string, unknown>) => {
        permissions.push(input);
      },
    },
    session: {
      hook: async (name: string, callback: Callback) => {
        hooks.set(name, callback);
        return disposable();
      },
      get: async ({ sessionID }: { sessionID: string }) => ({
        parentID: sessionID.startsWith("child") ? "root" : undefined,
        agent: "build",
      }),
      synthetic: async (input: Record<string, unknown>) => {
        synthetic.push(input);
        return {};
      },
      prompt: async () => ({}),
      context: async () => [],
      create: async () => ({}),
      remove: async () => undefined,
      interrupt: async (input: Record<string, unknown>) => {
        interrupts.push(input);
        return {};
      },
      wait: async () => undefined,
      compact: async () => ({}),
      command: async () => undefined,
      switchAgent: async () => undefined,
      switchModel: async () => undefined,
      update: async () => undefined,
      move: async () => undefined,
      generate: async () => ({ text: "" }),
    },
    command: {
      transform: async (
        callback: (editor: { add: (value: Record<string, unknown>) => void }) => void
      ) => {
        callback({ add: (value) => commands.push(value) });
        return disposable();
      },
    },
    tool: {
      hook: async (name: string, callback: Callback) => {
        hooks.set(name, callback);
        return disposable();
      },
      transform: async (
        callback: (editor: { add: (value: Record<string, unknown>) => void }) => void
      ) => {
        callback({ add: (value) => tools.push(value) });
        return disposable();
      },
    },
    event: {
      // As in OpenCode, only the event types the plugin asked for arrive.
      subscribe: ({ types }: { types?: readonly string[] } = {}) =>
        (async function* () {
          for await (const event of events) {
            if (types === undefined || types.includes(event.type)) yield event;
          }
        })(),
    },
  };
  return fake;
}

export async function setupContext(
  settings: unknown,
  events: HostEvents = [],
  options: Record<string, unknown> = { trust: "all" },
  codex?: unknown
): Promise<{ fake: Fake; directory: string; home: string; dispose: () => Promise<void> }> {
  const directory = await tempDir("och-v2-");
  const home = join(directory, "home");
  await writeJson(join(directory, ".claude", "settings.json"), settings);
  if (codex !== undefined) await writeJson(join(directory, ".codex", "hooks.json"), codex);
  const fake = fakeContext(events);
  (fake.ctx.location as Record<string, unknown>).directory = directory;
  fake.ctx.options = options;
  const dispose = await setup(fake.ctx, { home });
  return { fake, directory, home, dispose };
}
