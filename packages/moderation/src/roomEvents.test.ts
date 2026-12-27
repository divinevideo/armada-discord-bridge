import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent, type NostrEvent } from "nostr-tools/pure";
import { createRoomEvents, localRelayQuery, MAX_PENDING_ROOM_RESPONSES, MAX_ROOM_EVENTS, readCgroupMemoryPressure, ROOM_EVENTS_PATH } from "./roomEvents";

const author = "a".repeat(64);
const event = (n: number, content = "sealed"): NostrEvent => ({ id: n.toString(16).padStart(64, "0"), pubkey: author, kind: 1059, created_at: 1000 + n, tags: [], content, sig: "0".repeat(128) }) as NostrEvent;
const found = (...events: NostrEvent[]) => ({ events, truncated: false });
const get = (query: string, init?: RequestInit) => new Request(`https://chat.example${ROOM_EVENTS_PATH}${query}`, init);
const good = `?author=${author}&kind=1059&limit=2`;

test("returns the newest events first and says when more were left out", async () => {
  const asked: unknown[] = [];
  const rooms = createRoomEvents(async (filter) => { asked.push(filter); return found(event(1), event(3), event(2)); }, () => 1_700_000_000_999);
  const response = await rooms(get(good));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ generatedAt: 1_700_000_000, complete: false, events: [event(3), event(2)] });
  expect(asked).toEqual([{ kinds: [1059], authors: [author], limit: 3 }]);
});

test("claims completeness only when nothing was left out", async () => {
  const rooms = createRoomEvents(async () => found(event(1), event(2)));
  expect(await (await rooms(get(good))).json()).toMatchObject({ complete: true, events: [event(2), event(1)] });
  const cut = createRoomEvents(async () => ({ events: [event(1)], truncated: true }));
  expect(await (await cut(get(good))).json()).toMatchObject({ complete: false, events: [event(1)] });
});

test("queries invite bundles by their signer", async () => {
  const invite = { ...event(1), kind: 33301, tags: [["d", "fixture"]] };
  const rooms = createRoomEvents(async (filter) => {
    expect(filter).toEqual({ kinds: [33301], authors: [author], limit: 3 });
    return found(invite);
  });
  const response = await rooms(get(good.replace("kind=1059", "kind=33301")));
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ complete: true, events: [invite] });
});

test("the extra event that detects a cut-off reply fits under the relay's own ceiling", () => {
  expect(MAX_ROOM_EVENTS + 1).toBeLessThanOrEqual(500);
});

test("successful responses are uncached and readable cross-origin", async () => {
  const response = await createRoomEvents(async () => found())(get(good));
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("surrogate-control")).toBeNull();
  expect(response.headers.get("access-control-allow-origin")).toBe("*");
});

test("refuses every spelling but one, unlisted kinds and other methods without reading", async () => {
  let reads = 0;
  const rooms = createRoomEvents(async () => { reads++; return found(); });
  for (const query of ["", `?author=${author}`, `${good}&t=1`, `?kind=1059&author=${author}&limit=2`, good.replace("limit=2", "limit=02"), good.replace("limit=2", "limit=0"), good.replace("limit=2", `limit=${MAX_ROOM_EVENTS + 1}`), good.replace("1059", "0"), good.replace(author, author.toUpperCase()), good.replace(author, "a".repeat(63))]) {
    const response = await rooms(get(query));
    expect([query, response.status, response.headers.get("cache-control")]).toEqual([query, 400, "no-store"]);
  }
  expect((await rooms(get(good, { method: "POST" }))).status).toBe(405);
  expect(reads).toBe(0);
});

test("identical reads share one relay query and excess distinct reads are refused", async () => {
  let reads = 0, release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const rooms = createRoomEvents(async () => { reads++; await held; return found(); });
  const waiting = [1, 1, 2, 3, 4].map((limit) => rooms(get(good.replace("limit=2", `limit=${limit}`))));
  const refused = await rooms(get(good.replace("limit=2", "limit=5")));
  expect([refused.status, refused.headers.get("cache-control")]).toEqual([503, "no-store"]);
  release();
  expect((await Promise.all(waiting)).map((response) => response.status)).toEqual([200, 200, 200, 200, 200]);
  expect(reads).toBe(4);
  expect((await rooms(get(good))).status).toBe(200);
});

test("a relay failure is never cached or mistaken for an empty room", async () => {
  const rooms = createRoomEvents(async () => { throw new Error("relay detail"); });
  const response = await rooms(get(good));
  expect([response.status, response.headers.get("cache-control")]).toEqual([503, "no-store"]);
  expect(await response.text()).toBe('{"error":"unavailable"}');
});

/** A stand-in relay on a real socket; `answer` sees each read's subscription. */
async function withRelay(answer: (send: (frame: unknown[]) => void, subscription: string, close: () => void) => void, work: (url: string) => Promise<void>) {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0,
    fetch(request, server) { if (server.upgrade(request)) return; return new Response("no", { status: 400 }); },
    websocket: { message(ws, value) {
      const [verb, subscription] = JSON.parse(String(value));
      if (verb === "REQ") answer((frame) => ws.send(JSON.stringify(frame)), subscription, () => ws.close());
    } },
  });
  try { await work(`ws://127.0.0.1:${server.port}`); } finally { server.stop(true); }
}

test("passes signed relay events through unchanged over a real socket", async () => {
  const key = generateSecretKey(), pubkey = getPublicKey(key);
  const wrap = JSON.parse(JSON.stringify(finalizeEvent({ kind: 1059, created_at: 1000, tags: [], content: "sealed" }, key)));
  await withRelay((send, id) => { send(["EVENT", "someone-else", event(9)]); send(["EVENT", id, wrap]); send(["EOSE", id]); }, async (url) => {
    const body = await (await createRoomEvents(localRelayQuery(url))(get(`?author=${pubkey}&kind=1059&limit=200`))).json() as { complete: boolean; events: NostrEvent[] };
    expect(body).toMatchObject({ complete: true, events: [wrap] });
    expect(verifyEvent(body.events[0])).toBe(true);
  });
});

test("a refused, dropped, unanswered or unreachable read is an error, not an empty room", async () => {
  const status = async (url: string) => (await createRoomEvents(localRelayQuery(url, 200))(get(good))).status;
  await withRelay((send, id) => send(["CLOSED", id, "error: unavailable"]), async (url) => expect(await status(url)).toBe(503));
  await withRelay((send, id, close) => { send(["EVENT", id, event(1)]); close(); }, async (url) => expect(await status(url)).toBe(503));
  await withRelay(() => {}, async (url) => expect(await status(url)).toBe(503));
  expect(await status("ws://127.0.0.1:1")).toBe(503);
});

test("stops reading at the size limit and reports the reply as incomplete", async () => {
  const large = "x".repeat(1024 * 1024);
  await withRelay((send, id) => { for (let n = 9; n > 0; n--) send(["EVENT", id, event(n, large)]); send(["EOSE", id]); }, async (url) => {
    const body = await (await createRoomEvents(localRelayQuery(url))(get(good.replace("limit=2", "limit=200")))).json() as { complete: boolean; events: NostrEvent[] };
    expect(body.complete).toBe(false);
    expect(body.events.map((e) => e.created_at)).toEqual([1009, 1008, 1007]);
  });
});

test("refuses new room reads when pending responses hit the cap and shortens idle timeout on accepted reads", async () => {
  let reads = 0;
  const timeouts: number[] = [];
  const rooms = createRoomEvents(async () => { reads++; return found(event(1)); }, undefined, { maxPendingResponses: 2, responseIdleTimeoutSeconds: 7 });
  const busyServer = { pendingRequests: 3, timeout: (_req: Request, seconds: number) => { timeouts.push(seconds); } };
  const refused = await rooms(get(good), busyServer);
  expect([refused.status, refused.headers.get("cache-control")]).toEqual([503, "no-store"]);
  expect(await refused.text()).toBe('{"error":"busy"}');
  expect(reads).toBe(0);
  expect(timeouts).toEqual([]);

  const okServer = { pendingRequests: 2, timeout: (_req: Request, seconds: number) => { timeouts.push(seconds); } };
  const ok = await rooms(get(good), okServer);
  expect(ok.status).toBe(200);
  expect(reads).toBe(1);
  expect(timeouts).toEqual([7]);
});

test("refuses excess coalesced in-flight requests and releases capacity after completion", async () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const rooms = createRoomEvents(async () => { await held; return found(event(1)); }, undefined, { maxPendingResponses: 2 });
  const first = rooms(get(good));
  const second = rooms(get(good));
  const third = await rooms(get(good));
  expect([third.status, third.headers.get("cache-control")]).toEqual([503, "no-store"]);
  release();
  expect((await Promise.all([first, second])).map((r) => r.status)).toEqual([200, 200]);
  expect((await rooms(get(good))).status).toBe(200);
});

test("refuses when pending responses exceed the cap while awaiting a relay read", async () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const rooms = createRoomEvents(async () => { await held; return found(event(1)); }, undefined, { maxPendingResponses: 2 });
  const server = { pendingRequests: 1 };
  const pending = rooms(get(good), server);
  server.pendingRequests = 3;
  release();
  const response = await pending;
  expect([response.status, response.headers.get("cache-control")]).toEqual([503, "no-store"]);
  expect(MAX_PENDING_ROOM_RESPONSES).toBe(16);
});

test("bounds pending responses over a real Bun.serve instance even when room activeRequests is zero", async () => {
  let releaseHold = () => {};
  const held = new Promise<void>((resolve) => { releaseHold = resolve; });
  let reads = 0;
  const rooms = createRoomEvents(async () => { reads++; return found(event(1)); }, undefined, { maxPendingResponses: 2, responseIdleTimeoutSeconds: 5, isMemoryPressured: () => false });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request, srv) {
      const path = new URL(request.url).pathname;
      if (path === "/healthz") return new Response("ok");
      if (path === "/hold") { await held; return new Response("ok"); }
      if (path === ROOM_EVENTS_PATH) return rooms(request, srv);
      return new Response(null, { status: 404 });
    },
  });
  try {
    const base = `http://127.0.0.1:${server.port}`;
    const h1 = fetch(`${base}/hold`);
    const h2 = fetch(`${base}/hold`);
    while (server.pendingRequests < 2) await Bun.sleep(5);
    // Two non-room requests are pending on the server (room activeRequests is 0),
    // so server.pendingRequests reaches 3 when the room read arrives and refuses it.
    const refused = await fetch(`${base}${ROOM_EVENTS_PATH}${good}`);
    expect([refused.status, refused.headers.get("cache-control")]).toEqual([503, "no-store"]);
    expect(reads).toBe(0);
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
    releaseHold();
    expect((await Promise.all([h1, h2])).map((r) => r.status)).toEqual([200, 200]);
    expect((await fetch(`${base}${ROOM_EVENTS_PATH}${good}`)).status).toBe(200);
    expect(reads).toBe(1);
  } finally {
    server.stop(true);
  }
});

test("refuses room reads under cgroup memory pressure before and after awaiting a relay read", async () => {
  let pressured = true, reads = 0;
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const rooms = createRoomEvents(async () => { reads++; await held; return found(event(1)); }, undefined, { isMemoryPressured: () => pressured });
  const before = await rooms(get(good));
  expect([before.status, before.headers.get("cache-control")]).toEqual([503, "no-store"]);
  expect(reads).toBe(0);

  pressured = false;
  const inflight = rooms(get(good));
  pressured = true;
  release();
  const after = await inflight;
  expect([after.status, after.headers.get("cache-control")]).toEqual([503, "no-store"]);
  expect(reads).toBe(1);
});

test("readCgroupMemoryPressure handles cgroup v2, cgroup v1, inactive_file, and unconstrained hosts", () => {
  const root = mkdtempSync(join(tmpdir(), "room-events-cgroup-"));
  try {
    expect(readCgroupMemoryPressure(join(root, "missing"))).toBe(false);

    // cgroup v2
    const v2 = join(root, "v2");
    mkdirSync(v2);
    writeFileSync(join(v2, "memory.max"), "max\n");
    writeFileSync(join(v2, "memory.current"), "400000000\n");
    expect(readCgroupMemoryPressure(v2)).toBe(false);

    writeFileSync(join(v2, "memory.max"), "536870912\n"); // 512 MiB
    writeFileSync(join(v2, "memory.current"), "300000000\n"); // ~56%
    writeFileSync(join(v2, "memory.stat"), "anon 50000000\nsock 250000000\ninactive_file 0\n");
    expect(readCgroupMemoryPressure(v2)).toBe(false);

    writeFileSync(join(v2, "memory.current"), "400000000\n"); // ~74%, non-reclaimable
    expect(readCgroupMemoryPressure(v2)).toBe(true);

    // Reclaimable inactive_file brings working set below 65%
    writeFileSync(join(v2, "memory.stat"), "anon 50000000\nsock 50000000\ninactive_file 200000000\n");
    expect(readCgroupMemoryPressure(v2)).toBe(false);

    // cgroup v1 fallback
    const v1 = join(root, "v1");
    mkdirSync(join(v1, "memory"), { recursive: true });
    writeFileSync(join(v1, "memory", "memory.limit_in_bytes"), "536870912\n");
    writeFileSync(join(v1, "memory", "memory.usage_in_bytes"), "400000000\n");
    writeFileSync(join(v1, "memory", "memory.stat"), "total_inactive_file 0\n");
    expect(readCgroupMemoryPressure(v1)).toBe(true);
    writeFileSync(join(v1, "memory", "memory.stat"), "total_inactive_file 200000000\n");
    expect(readCgroupMemoryPressure(v1)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
