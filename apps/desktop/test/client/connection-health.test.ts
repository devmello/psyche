import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  GatewayConnection,
  type GatewayConnectionOptions,
  healthPollDelay,
} from "../../src/client/connection.ts";
import { type GatewayStatus, INITIAL_STATUS, sameStatus } from "../../src/client/status.ts";

/** A socket that never opens: the connection stays unpaired, so only the health check runs. */
class InertSocket {
  readyState = 0;
  readonly listeners = new Map<string, (ev: { data?: unknown }) => void>();
  send(): void {}
  close(): void {}
  addEventListener(type: string, cb: (ev: { data?: unknown }) => void): void {
    this.listeners.set(type, cb);
  }
}

let conn: GatewayConnection | undefined;

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  conn?.stop();
  conn = undefined;
  vi.useRealTimers();
});

function setup(extra: Partial<GatewayConnectionOptions> = {}) {
  let healthy = true;
  const statuses: GatewayStatus[] = [];
  const fetchCalls: string[] = [];
  const sockets: InertSocket[] = [];
  const fetch = vi.fn(async (url: string | URL | Request) => {
    fetchCalls.push(String(url));
    return new Response(JSON.stringify({ ok: healthy }), { status: 200 });
  }) as unknown as typeof globalThis.fetch;
  conn = new GatewayConnection({
    wsUrl: "ws://gateway.test/ws",
    healthUrl: "http://gateway.test/healthz",
    connectParams: async () => ({}) as never,
    sign: () => "sig",
    onStatus: (s) => statuses.push(s),
    fetch,
    createWebSocket: () => {
      const s = new InertSocket();
      sockets.push(s);
      return s;
    },
    random: () => 0,
    ...extra,
  });
  conn.start();
  return {
    statuses,
    fetchCalls,
    sockets,
    setHealthy(value: boolean) {
      healthy = value;
    },
  };
}

describe("GatewayConnection status broadcasts", () => {
  it("does not call onStatus again while the health check keeps returning the same answer", async () => {
    const t = setup();
    await vi.advanceTimersByTimeAsync(0);
    const before = t.statuses.length;
    const checksBefore = t.fetchCalls.length;

    await vi.advanceTimersByTimeAsync(30_000);

    expect(t.fetchCalls.length - checksBefore).toBe(3); // still polling at 10 s while unpaired
    expect(t.statuses.length).toBe(before);
  });

  it("broadcasts once when the health answer changes", async () => {
    const t = setup();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.statuses.at(-1)?.health).toBe("ok");

    t.setHealthy(false);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(t.statuses.at(-1)?.health).toBe("unreachable");
    const changed = t.statuses.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.statuses.length).toBe(changed); // unchanged again: silent
  });

  it("recovers the reconnect path when the socket closes", async () => {
    const t = setup();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sockets.length).toBe(1);

    t.sockets[0]?.listeners.get("close")?.({});
    expect(t.statuses.at(-1)?.phase).toBe("disconnected");

    // The first retry is scheduled with backoff, then a new socket opens.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.sockets.length).toBeGreaterThanOrEqual(2);
  });
});

describe("healthPollDelay", () => {
  it("polls at the fast rate while unpaired, whatever the health says", () => {
    expect(healthPollDelay({ fastMs: 10_000, idleMs: 60_000, paired: false, health: "ok" })).toBe(
      10_000,
    );
    expect(
      healthPollDelay({ fastMs: 10_000, idleMs: 60_000, paired: false, health: "unknown" }),
    ).toBe(10_000);
  });

  it("polls at the fast rate while paired but unhealthy", () => {
    expect(
      healthPollDelay({ fastMs: 10_000, idleMs: 60_000, paired: true, health: "unreachable" }),
    ).toBe(10_000);
  });

  it("backs off to the idle rate once paired and healthy", () => {
    expect(healthPollDelay({ fastMs: 10_000, idleMs: 60_000, paired: true, health: "ok" })).toBe(
      60_000,
    );
  });

  it("never polls faster than the fast rate", () => {
    expect(healthPollDelay({ fastMs: 10_000, idleMs: 5_000, paired: true, health: "ok" })).toBe(
      10_000,
    );
  });
});

describe("sameStatus", () => {
  it("treats the same fields in another key order as equal", () => {
    const a: GatewayStatus = { ...INITIAL_STATUS, health: "ok", phase: "paired", scopes: ["r"] };
    const b: GatewayStatus = { scopes: ["r"], phase: "paired", health: "ok", attempt: 0 };
    expect(sameStatus(a, b)).toBe(true);
  });

  it("sees a changed health, phase or scope list", () => {
    const base: GatewayStatus = { ...INITIAL_STATUS, health: "ok", phase: "paired", scopes: ["r"] };
    expect(sameStatus(base, { ...base, health: "unreachable" })).toBe(false);
    expect(sameStatus(base, { ...base, phase: "disconnected" })).toBe(false);
    expect(sameStatus(base, { ...base, scopes: ["r", "w"] })).toBe(false);
  });
});
