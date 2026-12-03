import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { DEFAULT_RECAP_PROMPT, MAX_AUTOMATIC_RAW_RECAP_CHARS } from "../src/recap.ts";
import plugin from "../src/server.ts";
import type { Recap, RecapSettings } from "../src/server.ts";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function createHarness(options: {
  timeline?: (args: { threadId: string; beforeAnchorSeq?: string }) => Promise<unknown>;
  wait?: (threadId: string) => Promise<void>;
  database?: Database.Database;
  prompt?: string;
  output?: string | string[];
  listThreads?: (args: { parentThreadId?: string }) => Promise<unknown[]>;
  spawn?: (input: { permissionMode?: string }) => void;
} = {}) {
  const db = options.database ?? new Database(":memory:");
  const settings = { auto: true, autoCleanup: true, afterSeconds: 86_400, minTurns: 1, maxConcurrent: 1, displayMode: "Compact banner", prompt: options.prompt ?? "Return a recap." } as RecapSettings;
  const events = new Map<string, (payload: unknown) => void>();
  const spawned: Array<{ prompt: string; reasoningLevel: string; serviceTier?: string; permissionMode?: string }> = [];
  const published: Array<Record<string, unknown>> = [];
  let cli!: { run: (argv: string[], context: { threadId?: string }) => Promise<{ exitCode: number; stdout?: string; stderr?: string }> };
  let dispose!: () => Promise<void>;
  let handlers!: {
    recap_generate: (input: { threadId: string; automatic: boolean }) => Promise<{ recap: Recap | null; reason: string | null }>;
    recap_get: (input: { threadId: string }) => Promise<{ recap: Recap | null; generating: boolean }>;
    recap_dismiss: (input: { threadId: string; recapId: string }) => Promise<{ dismissed: boolean }>;
    recap_settings_get: () => Promise<RecapSettings>;
    recap_settings_set: (input: RecapSettings) => Promise<RecapSettings>;
    recap_display_mode_set: (input: { displayMode: RecapSettings["displayMode"] }) => Promise<{ displayMode: RecapSettings["displayMode"] }>;
  };
  const thread = (id: string) => ({ id, projectId: "p", environmentId: null, providerId: "p", status: "idle", visibility: "visible" as const, originPluginId: null, originKind: null, parentThreadId: null as string | null });
  const bb = {
    pluginId: "catchup",
    storage: {
      database: () => db,
      migrate: (_: unknown, statements: string[]) => statements.forEach((statement) => db.exec(statement)),
      kv: { get: async (key: string) => key === "settings" ? settings : { providerId: "p", model: "m", reasoningLevel: "low" }, set: async () => {} },
    },
    sdk: {
      subscribe: () => () => {},
      threads: {
        get: async ({ threadId }: { threadId: string }) => thread(threadId),
        list: async (args: { parentThreadId?: string }) => (options.listThreads ?? (async () => []))(args),
        timeline: options.timeline ?? (async ({ threadId }: { threadId: string }) => ({
          rows: [{ id: `${threadId}-user`, kind: "conversation", role: "user", threadId, text: "Work" }],
          timelinePage: { hasOlderRows: false, olderCursor: null },
        })),
        spawn: async (input: (typeof spawned)[number]) => { options.spawn?.(input); spawned.push(input); return { id: String(spawned.length) }; },
        wait: async ({ threadId }: { threadId: string }) => { await options.wait?.(threadId); return {}; },
        output: async ({ threadId }: { threadId: string }) => ({
          output: Array.isArray(options.output)
            ? options.output[Number(threadId) - 1]
            : options.output ?? "We did work.",
        }),
        archive: async () => {}, stop: async () => {},
      },
      providers: { models: async () => ({ models: [{ id: "m", model: "m", supportedReasoningEfforts: [{ reasoningEffort: "low" }], defaultReasoningEffort: "low" }], providers: [{ id: "p" }] }) },
    },
    rpc: { register: (_: unknown, registered: typeof handlers) => { handlers = registered; } },
    cli: { register: (registered: typeof cli) => { cli = registered; } }, events: { on: (name: string, callback: (payload: unknown) => void) => { events.set(name, callback); } },
    realtime: { publish: (_: string, payload: Record<string, unknown>) => { published.push(payload); } }, log: { info: () => {}, warn: () => {} }, onDispose: (callback: typeof dispose) => { dispose = callback; },
  } as unknown as BbPluginApi;
  await plugin(bb);
  return {
    db,
    settings,
    handlers,
    spawned,
    published,
    cli: () => cli,
    activate: (id: string) => events.get("thread.active")?.({ thread: { ...thread(id), status: "running" } }),
    emit: (name: string, payload: { thread: Record<string, unknown> }) => events.get(name)?.(payload),
    close: async () => { await dispose(); db.close(); },
  };
}

test("a provider that only accepts full permission mode still gets a recap worker", async () => {
  const attempts: string[] = [];
  const harness = await createHarness({
    spawn: ({ permissionMode }) => {
      attempts.push(String(permissionMode));
      if (permissionMode !== "full") throw new Error("HTTP 400: Provider p only supports full permission mode.");
    },
  });
  try {
    const first = await harness.handlers.recap_generate({ threadId: "A", automatic: false });
    assert.equal(first.recap?.summary, "We did work.");
    assert.deepEqual(attempts, ["accept-edits", "full"]);

    await harness.handlers.recap_generate({ threadId: "B", automatic: false });
    assert.deepEqual(attempts, ["accept-edits", "full", "full"], "the provider's mode is remembered");
  } finally {
    await harness.close();
  }
});

test("other spawn failures are not retried with full permission mode", async () => {
  const attempts: string[] = [];
  const harness = await createHarness({
    spawn: ({ permissionMode }) => {
      attempts.push(String(permissionMode));
      throw new Error("HTTP 502: provider unavailable");
    },
  });
  try {
    await assert.rejects(harness.handlers.recap_generate({ threadId: "A", automatic: false }), /502/);
    assert.deepEqual(attempts, ["accept-edits"]);
  } finally {
    await harness.close();
  }
});

test("saves Expanded banner and reads it back", async () => {
  const harness = await createHarness();
  try {
    const saved = await harness.handlers.recap_display_mode_set({ displayMode: "Expanded banner" });
    assert.equal(saved.displayMode, "Expanded banner");
    assert.equal((await harness.handlers.recap_settings_get()).displayMode, "Expanded banner");
  } finally {
    await harness.close();
  }
});

test("a dismissed recap stays dismissed and the next recap is shown", async () => {
  const harness = await createHarness();
  try {
    const first = (await harness.handlers.recap_generate({ threadId: "A", automatic: false })).recap!;
    assert.equal(first.dismissedAt, null);

    assert.deepEqual(await harness.handlers.recap_dismiss({ threadId: "B", recapId: first.id }), { dismissed: false });
    assert.equal((await harness.handlers.recap_get({ threadId: "A" })).recap?.dismissedAt, null);

    assert.deepEqual(await harness.handlers.recap_dismiss({ threadId: "A", recapId: first.id }), { dismissed: true });
    const dismissed = (await harness.handlers.recap_get({ threadId: "A" })).recap;
    assert.equal(dismissed?.id, first.id);
    assert.equal(typeof dismissed?.dismissedAt, "number");
    assert.deepEqual(await harness.handlers.recap_dismiss({ threadId: "A", recapId: first.id }), { dismissed: false });

    await new Promise((resolve) => setTimeout(resolve, 2));
    const next = (await harness.handlers.recap_generate({ threadId: "A", automatic: false })).recap!;
    assert.notEqual(next.id, first.id);
    assert.equal((await harness.handlers.recap_get({ threadId: "A" })).recap?.dismissedAt, null);
  } finally {
    await harness.close();
  }
});

test("a dismissed recap still blocks a duplicate automatic recap for the same turn", async () => {
  const harness = await createHarness();
  try {
    const first = (await harness.handlers.recap_generate({ threadId: "A", automatic: true })).recap!;
    await harness.handlers.recap_dismiss({ threadId: "A", recapId: first.id });
    const again = await harness.handlers.recap_generate({ threadId: "A", automatic: true });
    assert.equal(again.reason, "already_exists");
    assert.equal(harness.spawned.length, 1);
  } finally {
    await harness.close();
  }
});

test("preview publishes the latest recap without generating, even after invalidation or dismissal", async () => {
  const harness = await createHarness();
  try {
    const recap = (await harness.handlers.recap_generate({ threadId: "A", automatic: false })).recap!;
    await harness.handlers.recap_dismiss({ threadId: "A", recapId: recap.id });
    harness.activate("A");
    assert.equal((await harness.handlers.recap_get({ threadId: "A" })).recap, null);

    const out = await harness.cli().run(["preview"], { threadId: "A" });
    assert.equal(out.exitCode, 0);
    const sent = harness.published.at(-1) as { threadId: string; preview: Recap };
    assert.equal(sent.threadId, "A");
    assert.equal(sent.preview.id, recap.id);
    assert.equal(sent.preview.dismissedAt, null);
    assert.equal(harness.spawned.length, 1);
    assert.equal((await harness.handlers.recap_get({ threadId: "A" })).recap, null);
  } finally {
    await harness.close();
  }
});

test("preview falls back to a sample and refuses the On demand mode", async () => {
  const harness = await createHarness();
  try {
    const out = await harness.cli().run(["preview", "--json"], { threadId: "empty" });
    assert.equal(JSON.parse(out.stdout!).threadId, "empty");
    assert.match(JSON.parse(out.stdout!).summary, /sample recap/);

    const { id } = JSON.parse(out.stdout!);
    assert.deepEqual(await harness.handlers.recap_dismiss({ threadId: "empty", recapId: id }), { dismissed: false });
    assert.deepEqual(harness.published.at(-1), { threadId: "empty", closePreview: id });

    await harness.handlers.recap_display_mode_set({ displayMode: "On demand" });
    assert.equal((await harness.cli().run(["preview"], { threadId: "empty" })).exitCode, 1);
  } finally {
    await harness.close();
  }
});

const talking = (text: string) => async () => ({
  rows: [{ id: "u1", kind: "conversation", role: "user", threadId: "A", text }],
  timelinePage: { hasOlderRows: false, olderCursor: null },
});
const RUSSIAN_USER = "Почему страница настроек не скроллится?";
const ENGLISH_USER = "Why did the settings page stop scrolling?";
const ENGLISH_RECAP = "You asked why the settings page stopped scrolling and we found the cause.";
const RUSSIAN_RECAP = "Ты спросил, почему не скроллится страница настроек, и мы нашли причину.";

test("an English recap in a Russian thread is rewritten by a worker without the transcript", async () => {
  const harness = await createHarness({ prompt: DEFAULT_RECAP_PROMPT, timeline: talking(RUSSIAN_USER), output: [ENGLISH_RECAP, RUSSIAN_RECAP] });
  try {
    const { recap } = await harness.handlers.recap_generate({ threadId: "A", automatic: false });
    assert.equal(recap?.summary, RUSSIAN_RECAP);
    assert.equal(harness.spawned.length, 2);
    assert.match(harness.spawned[1].prompt, /<recap>\nYou asked why/);
    assert.doesNotMatch(harness.spawned[1].prompt, /<session-transcript>/);
  } finally {
    await harness.close();
  }
});

test("a Russian recap in an English thread is rewritten too", async () => {
  const harness = await createHarness({ prompt: DEFAULT_RECAP_PROMPT, timeline: talking(ENGLISH_USER), output: [RUSSIAN_RECAP, ENGLISH_RECAP] });
  try {
    const { recap } = await harness.handlers.recap_generate({ threadId: "A", automatic: false });
    assert.equal(recap?.summary, ENGLISH_RECAP);
  } finally {
    await harness.close();
  }
});

test("a recap already in the user's script takes no second worker", async () => {
  const harness = await createHarness({ prompt: DEFAULT_RECAP_PROMPT, timeline: talking(RUSSIAN_USER), output: [RUSSIAN_RECAP] });
  try {
    const { recap } = await harness.handlers.recap_generate({ threadId: "A", automatic: false });
    assert.equal(recap?.summary, RUSSIAN_RECAP);
    assert.equal(harness.spawned.length, 1);
  } finally {
    await harness.close();
  }
});

test("a language setting reaches the worker and turns off the user-language check", async () => {
  const harness = await createHarness({ prompt: DEFAULT_RECAP_PROMPT, timeline: talking(RUSSIAN_USER), output: [ENGLISH_RECAP, RUSSIAN_RECAP] });
  try {
    await harness.handlers.recap_settings_set({ ...harness.settings, language: "English" });
    const { recap } = await harness.handlers.recap_generate({ threadId: "A", automatic: false });
    assert.equal(recap?.summary, ENGLISH_RECAP);
    assert.equal(harness.spawned.length, 1);
    assert.match(harness.spawned[0].prompt, /Write the recap in English\./);
  } finally {
    await harness.close();
  }
});

test("a previous recap in the wrong script is left out of the next prompt", async () => {
  const harness = await createHarness({ prompt: DEFAULT_RECAP_PROMPT, timeline: talking(RUSSIAN_USER), output: [ENGLISH_RECAP, "", RUSSIAN_RECAP, RUSSIAN_RECAP] });
  try {
    await harness.handlers.recap_generate({ threadId: "A", automatic: false });
    await new Promise((resolve) => setTimeout(resolve, 2));
    await harness.handlers.recap_generate({ threadId: "A", automatic: false });
    assert.equal(harness.spawned.length, 3);
    assert.doesNotMatch(harness.spawned[2].prompt, /<previous-recap>/);
    await new Promise((resolve) => setTimeout(resolve, 2));
    await harness.handlers.recap_generate({ threadId: "A", automatic: false });
    assert.match(harness.spawned[3].prompt, /<previous-recap>\nТы спросил/);
  } finally {
    await harness.close();
  }
});

test("a custom prompt is free to choose the language", async () => {
  const harness = await createHarness({ prompt: "Always answer in English.", timeline: talking(RUSSIAN_USER), output: [ENGLISH_RECAP, RUSSIAN_RECAP] });
  try {
    const { recap } = await harness.handlers.recap_generate({ threadId: "A", automatic: false });
    assert.equal(recap?.summary, ENGLISH_RECAP);
    assert.equal(harness.spawned.length, 1);
  } finally {
    await harness.close();
  }
});

test("a rewrite that is empty, unusable, oversized, or still in the wrong script keeps the first recap", async () => {
  for (const second of ["", "Summary:", "ч ".repeat(MAX_AUTOMATIC_RAW_RECAP_CHARS), ENGLISH_RECAP]) {
    const harness = await createHarness({ prompt: DEFAULT_RECAP_PROMPT, timeline: talking(RUSSIAN_USER), output: [ENGLISH_RECAP, second] });
    try {
      const { recap } = await harness.handlers.recap_generate({ threadId: "A", automatic: false });
      assert.equal(recap?.summary, ENGLISH_RECAP);
    } finally {
      await harness.close();
    }
  }
});

test("an automatic recap is kept up to the raw size limit and dropped above it", async () => {
  const kept = await createHarness({ output: "ч".repeat(MAX_AUTOMATIC_RAW_RECAP_CHARS) });
  const dropped = await createHarness({ output: "ч".repeat(MAX_AUTOMATIC_RAW_RECAP_CHARS + 1) });
  try {
    assert.ok((await kept.handlers.recap_generate({ threadId: "A", automatic: true })).recap);
    const result = await dropped.handlers.recap_generate({ threadId: "A", automatic: true });
    assert.equal(result.recap, null);
    assert.equal(result.reason, "suppressed");
  } finally {
    await kept.close();
    await dropped.close();
  }
});

test("the worker prompt ends with the user's latest messages and the language rule", async () => {
  const harness = await createHarness({ timeline: async () => ({
    rows: [
      { id: "u1", kind: "conversation", role: "user", threadId: "A", text: "Почему страница не скроллится?" },
      { id: "a1", kind: "conversation", role: "assistant", threadId: "A", text: "The layout breaks height propagation." },
    ],
    timelinePage: { hasOlderRows: false, olderCursor: null },
  }) });
  try {
    await harness.handlers.recap_generate({ threadId: "A", automatic: false });
    const { prompt } = harness.spawned[0];
    assert.match(prompt, /<latest-user-messages>\nПочему страница не скроллится\?\n<\/latest-user-messages>/);
    assert.match(prompt, /in the language of the user's most recent messages[^\n]*$/);
  } finally {
    await harness.close();
  }
});

test("disabling automatic recaps prevents queued requests from spawning", async () => {
  const started = deferred();
  const release = deferred();
  const harness = await createHarness({ wait: async (id) => { if (id === "1") { started.resolve(); await release.promise; } } });
  try {
    const first = harness.handlers.recap_generate({ threadId: "A", automatic: true });
    await started.promise;
    const queued = harness.handlers.recap_generate({ threadId: "B", automatic: true });
    assert.equal((await harness.handlers.recap_get({ threadId: "B" })).generating, true);
    await harness.handlers.recap_settings_set({ ...harness.settings, auto: false });
    release.resolve();
    await first;
    const stopped = await queued;
    assert.equal(harness.spawned.length, 1);
    assert.equal(stopped.reason, "automatic_disabled");
    const manual = await harness.handlers.recap_generate({ threadId: "B", automatic: false });
    assert.ok(manual.recap);
    assert.equal(harness.spawned.length, 2);
  } finally {
    release.resolve();
    await harness.close();
  }
});

test("pagination cannot skip new requests when older pages drop out of the window", async () => {
  let pageCount = 21;
  const harness = await createHarness({ timeline: async ({ beforeAnchorSeq }) => {
    const page = beforeAnchorSeq === undefined ? pageCount : Number(beforeAnchorSeq) - 1;
    return {
      rows: Array.from({ length: 50 }, (_, index) => ({ id: `page-${page}-${index}`, kind: "conversation", threadId: "source", role: index === 0 && page !== 2 ? "user" : "assistant", text: index === 0 && page !== 2 ? `New request ${page}` : `Activity ${page}.${index}` })),
      timelinePage: { hasOlderRows: page > 1, olderCursor: page > 1 ? { anchorId: `page-${page}`, anchorSeq: page } : null },
    };
  } });
  try {
    await harness.handlers.recap_settings_set({ ...harness.settings, auto: false });
    await harness.handlers.recap_generate({ threadId: "source", automatic: false });
    pageCount = 23;
    harness.activate("source");
    await harness.handlers.recap_generate({ threadId: "source", automatic: false });
    assert.match(harness.spawned[1].prompt, /<previous-recap>/);
    assert.match(harness.spawned[1].prompt, /New request 22/);
    assert.match(harness.spawned[1].prompt, /New request 23/);
    const secondPrompt = harness.spawned[1].prompt;
    assert.doesNotMatch(secondPrompt.slice(0, secondPrompt.indexOf("</session-transcript>")), /New request 21/);
    // Counts can stay the same in successive windows; the row ID still moves.
    await harness.handlers.recap_settings_set({ ...harness.settings, auto: true });
    pageCount = 25;
    harness.activate("source");
    await harness.handlers.recap_generate({ threadId: "source", automatic: true });
    assert.equal(harness.spawned.length, 3);
    assert.match(harness.spawned[2].prompt, /New request 24/);
    assert.match(harness.spawned[2].prompt, /New request 25/);
  } finally {
    await harness.close();
  }
});

test("cursor migration preserves recaps from an existing database", async () => {
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE recaps (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, summary TEXT NOT NULL, automatic INTEGER NOT NULL, generated_at INTEGER NOT NULL, turns INTEGER NOT NULL, model TEXT NOT NULL, suppressed INTEGER NOT NULL DEFAULT 0)`);
  db.prepare("INSERT INTO recaps VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run("legacy", "source", "Earlier decisions", 0, 100, 4, "p/m", 0);
  const harness = await createHarness({ database: db });
  try {
    assert.equal((db.prepare("SELECT last_user_row_id FROM recaps WHERE id = 'legacy'").get() as { last_user_row_id: null }).last_user_row_id, null);
    await harness.handlers.recap_settings_set({ ...harness.settings, auto: false });
    const generated = await harness.handlers.recap_generate({ threadId: "source", automatic: false });
    assert.match(harness.spawned[0].prompt, /Earlier decisions/);
    assert.equal(generated.recap?.lastUserRowId, "source-user");
  } finally {
    await harness.close();
  }
});

test("does not submit a transcript if its thread is hidden during model lookup", async () => {
  let visibility: "visible" | "hidden" = "visible";
  let notifyThreadChanged: (() => void) | undefined;
  let startModelLookup!: () => void;
  let finishModelLookup!: () => void;
  const modelLookupStarted = new Promise<void>((resolve) => {
    startModelLookup = resolve;
  });
  const modelLookupGate = new Promise<void>((resolve) => {
    finishModelLookup = resolve;
  });
  const db = new Database(":memory:");
  const disposers: Array<() => void | Promise<void>> = [];
  const spawned: unknown[] = [];
  let handlers: any;
  const thread = (threadId: string) => ({
    id: threadId,
    projectId: "test-project",
    environmentId: null,
    providerId: "test-provider",
    status: "idle",
    visibility,
    originPluginId: null,
  });
  const bb = {
    pluginId: "catchup",
    storage: {
      database: () => db,
      migrate: (_database: Database.Database, statements: string[]) => {
        for (const statement of statements) db.exec(statement);
      },
      kv: {
        get: async () => undefined,
        set: async () => undefined,
      },
    },
    sdk: {
      subscribe: ({ callback }: any) => {
        notifyThreadChanged = () =>
          callback({
            entity: "thread",
            type: "changed",
            id: "source-thread",
            changes: ["title-changed"],
          });
        return () => {
          notifyThreadChanged = undefined;
        };
      },
      threads: {
        get: async ({ threadId }: { threadId: string }) => thread(threadId),
        list: async () => [],
        timeline: async () => ({
          rows: [
            {
              kind: "conversation",
              role: "user",
              threadId: "source-thread",
              text: "Private discussion",
            },
          ],
          timelinePage: { hasOlderRows: false, olderCursor: null },
        }),
        spawn: async () => {
          spawned.push(true);
          return { id: "recap-worker" };
        },
        wait: async () => ({}),
        output: async () => ({ output: "We discussed a private topic." }),
        archive: async () => ({ ok: true }),
        stop: async () => ({ ok: true }),
      },
      system: {
        executionOptions: async () => ({
          models: [
            {
              isDefault: true,
              routeProviderId: "test-provider",
              model: "test-model",
              defaultReasoningEffort: "low",
            },
          ],
          providers: [{ id: "test-provider", available: true }],
        }),
      },
      providers: {
        models: async () => {
          startModelLookup();
          await modelLookupGate;
          return {
            models: [
              {
                id: "test-model",
                model: "test-model",
                isDefault: true,
                supportedReasoningEfforts: [{ reasoningEffort: "low" }],
                defaultReasoningEffort: "low",
              },
            ],
            providers: [{ id: "test-provider", serviceTiers: [] }],
          };
        },
      },
    },
    rpc: {
      register: (_contract: unknown, registeredHandlers: unknown) => {
        handlers = registeredHandlers;
      },
    },
    cli: { register: () => undefined },
    events: { on: () => undefined },
    realtime: { publish: () => undefined },
    log: { info: () => undefined, warn: () => undefined },
    onDispose: (dispose: () => void | Promise<void>) => {
      disposers.push(dispose);
    },
  } as unknown as BbPluginApi;

  await plugin(bb);
  try {
    const generation = handlers.recap_generate({
      threadId: "source-thread",
      automatic: false,
    });
    await modelLookupStarted;
    visibility = "hidden";
    notifyThreadChanged?.();
    await new Promise<void>((resolve) => setImmediate(resolve));
    finishModelLookup();

    const result = await generation;
    assert.ok(["hidden_thread", "aborted"].includes(result.reason));
    assert.equal(result.generated, false);
    assert.equal(spawned.length, 0);
  } finally {
    for (const dispose of disposers.reverse()) await dispose();
    db.close();
  }
});

function listedChild(overrides: Record<string, unknown> = {}) {
  return {
    id: "child",
    status: "active",
    visibility: "hidden",
    originKind: null,
    originPluginId: null,
    parentThreadId: "parent",
    archivedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

async function waitFor(predicate: () => boolean | Promise<boolean>) {
  const started = Date.now();
  while (Date.now() - started < 1_000) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("timed out waiting for recap state");
}

test("a running child thread keeps its parent active", async () => {
  let children = [listedChild()];
  const harness = await createHarness({
    listThreads: async ({ parentThreadId }) =>
      children.filter((child) => child.parentThreadId === parentThreadId),
  });
  try {
    await assert.rejects(
      harness.handlers.recap_generate({ threadId: "parent", automatic: false }),
      /Running child threads keep it active/,
    );
    assert.equal(harness.spawned.length, 0);

    children = [listedChild({ status: "idle" })];
    assert.ok((await harness.handlers.recap_generate({ threadId: "parent", automatic: false })).recap);

    children = [listedChild({ id: "worker", status: "active", originPluginId: "catchup" })];
    harness.activate("parent");
    assert.ok((await harness.handlers.recap_generate({ threadId: "parent", automatic: false })).recap);

    children = [listedChild({ status: "active", originKind: "fork" })];
    harness.activate("parent");
    assert.ok((await harness.handlers.recap_generate({ threadId: "parent", automatic: false })).recap);

    children = [listedChild({ status: "active", archivedAt: 1 })];
    harness.activate("parent");
    assert.ok((await harness.handlers.recap_generate({ threadId: "parent", automatic: false })).recap);

    children = [
      listedChild({ id: "mid", status: "idle" }),
      listedChild({ id: "leaf", status: "active", parentThreadId: "mid" }),
    ];
    harness.activate("parent");
    await assert.rejects(
      harness.handlers.recap_generate({ threadId: "parent", automatic: false }),
      /Running child threads keep it active/,
    );
  } finally {
    await harness.close();
  }
});

function idleParent() {
  return {
    id: "parent",
    projectId: "p",
    environmentId: null,
    providerId: "p",
    status: "idle",
    visibility: "visible" as const,
    originPluginId: null,
    originKind: null,
    parentThreadId: null,
  };
}

test("automatic recaps wait until running child threads finish", async () => {
  let children = [listedChild({ status: "active" })];
  const harness = await createHarness({
    listThreads: async ({ parentThreadId }) =>
      children.filter((child) => child.parentThreadId === parentThreadId),
  });
  try {
    await harness.handlers.recap_settings_set({
      ...harness.settings,
      afterSeconds: 0,
      auto: true,
      minTurns: 1,
    });
    harness.emit("thread.idle", { thread: idleParent() });
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(harness.spawned.length, 0);

    children = [];
    harness.emit("thread.idle", {
      thread: listedChild({ status: "idle", visibility: "hidden" }),
    });
    await waitFor(() => harness.spawned.length === 1);
  } finally {
    await harness.close();
  }
});

test("a child that starts running cancels an in-flight recap until it finishes", async () => {
  let children: Array<ReturnType<typeof listedChild>> = [];
  const started = deferred();
  const release = deferred();
  const harness = await createHarness({
    listThreads: async ({ parentThreadId }) =>
      children.filter((child) => child.parentThreadId === parentThreadId),
    wait: async (id) => {
      if (id !== "1") return;
      started.resolve();
      await release.promise;
    },
  });
  try {
    await harness.handlers.recap_settings_set({
      ...harness.settings,
      afterSeconds: 0,
      auto: true,
      minTurns: 1,
    });
    harness.emit("thread.idle", { thread: idleParent() });
    await started.promise;
    children = [listedChild({ status: "active" })];
    harness.emit("thread.active", { thread: listedChild({ status: "active" }) });
    release.resolve();
    await waitFor(async () => !(await harness.handlers.recap_get({ threadId: "parent" })).generating);
    assert.equal((await harness.handlers.recap_get({ threadId: "parent" })).recap, null);

    children = [];
    harness.emit("thread.idle", {
      thread: listedChild({ status: "idle", visibility: "hidden" }),
    });
    await waitFor(() => harness.spawned.length === 2);
    await waitFor(async () => (await harness.handlers.recap_get({ threadId: "parent" })).recap !== null);
  } finally {
    release.resolve();
    await harness.close();
  }
});
