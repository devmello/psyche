import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeHeapSnapshot } from "node:v8";
import { drainCaptures, FakeModelProvider } from "@psyche/testing";
import { describe, it } from "vitest";
import { composeGateway } from "../../src/compose/index.ts";
import { silentLogger } from "../../src/log.ts";
import { desktopClient, ik, type TestClient } from "../helpers.ts";

/**
 * Soak: drives a composed Gateway as a paired device through chat turns, thread create/read/delete,
 * memory, search, run and task lists, event subscriptions and connect/disconnect, and records the
 * heap after a forced GC every SOAK_SAMPLE_EVERY iterations. Writes heap snapshots at the end of
 * warm-up and at the end. Not part of `vitest run` (own config, own file suffix).
 *
 *   cd apps/gateway
 *   SOAK_ITERATIONS=3000 SOAK_OUT=/tmp/soak nice -n 10 pnpm exec vitest run \
 *     -c vitest.soak.config.ts --maxWorkers=1
 *   node test/soak/snapshot-diff.mjs /tmp/soak/start.heapsnapshot /tmp/soak/end.heapsnapshot
 *
 * The test fails when the post-GC heap grows by more than SOAK_MAX_GROWTH_MB (default 15) between
 * the first sample after warm-up and the last.
 */

const ITERATIONS = Number(process.env.SOAK_ITERATIONS ?? 300);
const SAMPLE_EVERY = Number(process.env.SOAK_SAMPLE_EVERY ?? 100);
const WARMUP = Number(process.env.SOAK_WARMUP ?? Math.min(100, Math.floor(ITERATIONS / 3)));
const MAX_GROWTH_MB = Number(process.env.SOAK_MAX_GROWTH_MB ?? 15);
const OUT = process.env.SOAK_OUT ?? mkdtempSync(join(tmpdir(), "psyche-soak-out-"));

/** SOAK_ONLY=chat,threads,memory,search,lists,subs,clients narrows the flows (to bisect a leak). */
const ONLY = new Set(
  (process.env.SOAK_ONLY ?? "chat,threads,memory,search,lists,subs,clients").split(","),
);

const gc = (globalThis as { gc?: () => void }).gc;

function heapMb(): number {
  gc?.();
  gc?.();
  return process.memoryUsage().heapUsed / 1024 / 1024;
}

describe("gateway soak", () => {
  it("heap stays flat under authenticated use", async () => {
    if (!gc) throw new Error("run with --expose-gc (use vitest.soak.config.ts)");
    mkdirSync(OUT, { recursive: true });
    const home = mkdtempSync(join(tmpdir(), "psyche-soak-"));
    const model = new FakeModelProvider();
    const composed = await composeGateway({
      logger: silentLogger,
      retentionIntervalMs: 0,
      background: false,
      // A soak is far above the per-device budgets a person hits.
      limits: {
        pairingsPerHour: 1e9,
        deviceRequestsPerMinute: 1e9,
        deviceSideEffectsPerMinute: 1e9,
        modelBudget: {
          burstCalls: 1e9,
          burstWindowMs: 60_000,
          hourlyCalls: 1e9,
          hourlyWindowMs: 3_600_000,
        },
      },
      config: { home, port: 0, dbPath: join(home, "psyche.db") },
      model: { provider: model, model: "fake/model" },
    });
    const gw = composed.gateway;
    const c = await desktopClient(gw);
    const samples: { i: number; heapMb: number; rssMb: number }[] = [];
    const trimHarness = (client: TestClient) => {
      // The test client and the fake provider keep everything they see: not the Gateway heap.
      client.events.length = 0;
      model.requests.length = 0;
      model.callContexts.length = 0;
      drainCaptures(); // the fakes record every prompt for the secret scanner
    };
    const sample = (i: number) => {
      trimHarness(c);
      const s = { i, heapMb: heapMb(), rssMb: process.memoryUsage().rss / 1024 / 1024 };
      samples.push(s);
      console.log(`soak i=${i} heapUsed=${s.heapMb.toFixed(1)}MB rss=${s.rssMb.toFixed(0)}MB`);
    };
    // Some methods refuse in a bare home; the soak cares that the handler runs, not the answer.
    const refused = new Map<string, number>();
    const tolerant = async (method: string, params?: unknown) => {
      const res = await c.request(method, params, ik());
      if (res.ok !== true) {
        const code = String((res.error as { code?: string } | undefined)?.code ?? "error");
        refused.set(`${method}:${code}`, (refused.get(`${method}:${code}`) ?? 0) + 1);
      }
    };

    let started = false;
    for (let i = 1; i <= ITERATIONS; i++) {
      // chat.send against the fake model, then thread read and delete.
      const { thread } = await c.call<{ thread: { id: string } }>(
        "threads.create",
        { kind: "side" },
        ik(),
      );
      if (ONLY.has("chat")) {
        await c.call("chat.send", { threadId: thread.id, content: `soak ${i} kayak` }, ik());
        await gw.context.sessions.idle();
      }
      if (ONLY.has("threads")) {
        await tolerant("threads.get", { threadId: thread.id });
        await tolerant("threads.list", {});
      }
      await tolerant("threads.delete", { threadId: thread.id });

      // Memory and search.
      if (ONLY.has("memory")) {
        if (i % 5 === 0) await tolerant("memory.remember", { text: `soak fact ${i}: kayak` });
        await tolerant("memory.entities.search", { q: "kayak" });
        await tolerant("memory.search", { query: "kayak" });
      }
      if (ONLY.has("search")) {
        await tolerant("search.query", { query: "soak", scopes: ["memory", "threads"] });
      }

      // Run and task lists.
      if (ONLY.has("lists")) {
        await tolerant("runs.list", {});
        await tolerant("tasks.list", {});
      }

      // Subscribe (each call replaces the filter) and connect/disconnect a second client.
      if (ONLY.has("subs")) {
        await tolerant("events.subscribe", {
          filters: { events: ["chat.*"], threadIds: [thread.id] },
        });
      }
      if (ONLY.has("clients") && i % 2 === 0) {
        const extra = await desktopClient(gw);
        await extra.call("events.subscribe", { filters: { events: ["run.*"] } });
        await extra.request("threads.list", {}, ik());
        extra.close();
      }
      trimHarness(c);

      if (i === WARMUP) {
        sample(i);
        started = true;
        writeHeapSnapshot(join(OUT, "start.heapsnapshot"));
      } else if (i % SAMPLE_EVERY === 0) sample(i);
    }
    sample(ITERATIONS);
    writeHeapSnapshot(join(OUT, "end.heapsnapshot"));
    const refusals = Object.fromEntries(refused);
    writeFileSync(join(OUT, "samples.json"), JSON.stringify({ samples, refusals }, null, 2));
    console.log(`soak refusals (method:code -> count): ${JSON.stringify(refusals)}`);

    c.close();
    await composed.stop("soak");
    rmSync(home, { recursive: true, force: true });

    const first = samples.find((s) => s.i >= WARMUP) ?? samples[0];
    const last = samples[samples.length - 1];
    if (!started || !first || !last) throw new Error("too few iterations to measure growth");
    const growth = last.heapMb - first.heapMb;
    const perIter = growth / Math.max(1, last.i - first.i);
    console.log(
      `soak result: ${first.heapMb.toFixed(1)} -> ${last.heapMb.toFixed(1)} MB (${growth.toFixed(1)} MB, ${(perIter * 1000).toFixed(2)} KB/iteration). Snapshots in ${OUT}`,
    );
    if (growth > MAX_GROWTH_MB) {
      throw new Error(`heap grew ${growth.toFixed(1)} MB (max ${MAX_GROWTH_MB})`);
    }
  });
});
