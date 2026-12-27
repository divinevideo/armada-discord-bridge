import { readFileSync } from "node:fs";
import type { NostrEvent } from "nostr-tools/pure";

export const ROOM_EVENTS_PATH = "/api/rooms/events";
/**
 * Stored carriers a room reader opens with: stream wraps and invite bundles.
 * Anything else the relay may hold stays reachable only through the relay.
 */
const KINDS = new Set([1059, 33301]);
/**
 * The relay answers with at most 500 events whatever a filter asks for, and
 * says nothing when it cuts a reply short. One extra event is requested to
 * learn whether more exist, so this has to stay below that ceiling.
 */
export const MAX_ROOM_EVENTS = 400;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_CONCURRENT_READS = 4;
export const MAX_PENDING_ROOM_RESPONSES = 16;
const ROOM_RESPONSE_IDLE_TIMEOUT_SECONDS = 10;
const MEMORY_PRESSURE_RATIO = 0.65;
// Cgroup v1 reports an unconstrained limit near 2^63 bytes.
const MAX_FINITE_CGROUP_LIMIT_BYTES = 1024 ** 5;
const QUERY_TIMEOUT_MS = 3000;

export interface RoomEventsServer {
  readonly pendingRequests: number;
  timeout?: (request: Request, seconds: number) => void;
}

export interface RoomEventsOptions {
  maxPendingResponses?: number;
  responseIdleTimeoutSeconds?: number;
  isMemoryPressured?: () => boolean;
}

function readCgroupInt(path: string): number | undefined {
  try {
    const raw = readFileSync(path, "utf8").trim();
    if (!raw || raw === "max") return undefined;
    const value = Number(raw);
    return Number.isFinite(value) && value > 0 && value < MAX_FINITE_CGROUP_LIMIT_BYTES ? value : undefined;
  } catch { return undefined; }
}

function readCgroupStatField(path: string, field: string): number {
  try {
    const prefix = `${field} `;
    for (const line of readFileSync(path, "utf8").split("\n")) {
      if (line.startsWith(prefix)) {
        const value = Number(line.slice(prefix.length));
        return Number.isFinite(value) && value >= 0 ? value : 0;
      }
    }
  } catch {}
  return 0;
}

/**
 * Checks whether the container's non-reclaimable memory (including kernel TCP
 * socket buffers charged to the cgroup after Bun writes a reply to the socket)
 * has reached the safety ceiling. Returns false outside a memory-limited cgroup.
 */
export function readCgroupMemoryPressure(cgroupRoot = "/sys/fs/cgroup", ratio = MEMORY_PRESSURE_RATIO): boolean {
  const v2Max = readCgroupInt(`${cgroupRoot}/memory.max`);
  if (v2Max !== undefined) {
    const current = readCgroupInt(`${cgroupRoot}/memory.current`);
    if (current === undefined || current < v2Max * ratio) return false;
    const inactiveFile = readCgroupStatField(`${cgroupRoot}/memory.stat`, "inactive_file");
    return Math.max(0, current - inactiveFile) >= v2Max * ratio;
  }
  const v1Max = readCgroupInt(`${cgroupRoot}/memory/memory.limit_in_bytes`);
  if (v1Max !== undefined) {
    const current = readCgroupInt(`${cgroupRoot}/memory/memory.usage_in_bytes`);
    if (current === undefined || current < v1Max * ratio) return false;
    const inactiveFile = readCgroupStatField(`${cgroupRoot}/memory/memory.stat`, "total_inactive_file");
    return Math.max(0, current - inactiveFile) >= v1Max * ratio;
  }
  return false;
}

type Filter = { kinds: number[]; authors: string[]; limit: number };
type Query = (filter: Filter) => Promise<{ events: NostrEvent[]; truncated: boolean }>;

/**
 * Reads the relay beside this process on a socket of its own, as the anonymous
 * reader it answers for. RelayPool.queryStrict cannot be used here: its client
 * library ends a refused read the way it ends an empty one, which would
 * publish "this room has no messages" for a relay that never answered.
 */
export function localRelayQuery(relayUrl: string, timeoutMs = QUERY_TIMEOUT_MS): Query {
  return (filter) => new Promise((resolve, reject) => {
    const ws = new WebSocket(relayUrl), subscription = crypto.randomUUID();
    const events: NostrEvent[] = [];
    let bytes = 0, settled = false;
    const finish = (outcome: { truncated: boolean } | Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      outcome instanceof Error ? reject(outcome) : resolve({ events, truncated: outcome.truncated });
      ws.close();
    };
    const timer = setTimeout(() => finish(new Error("Relay read timed out")), timeoutMs);
    ws.onopen = () => ws.send(JSON.stringify(["REQ", subscription, filter]));
    ws.onerror = () => finish(new Error("Relay read unavailable"));
    ws.onclose = () => finish(new Error("Relay read interrupted"));
    ws.onmessage = (message) => {
      if (settled) return;
      try {
        const wire = String(message.data), frame = JSON.parse(wire);
        if (frame[1] !== subscription) return;
        if (frame[0] === "EVENT") {
          // The relay sends newest first, so stopping here keeps the newest.
          bytes += Buffer.byteLength(wire);
          if (bytes > MAX_BODY_BYTES) finish({ truncated: true });
          else events.push(frame[2]);
        }
        if (frame[0] === "EOSE") finish({ truncated: false });
        if (frame[0] === "CLOSED") finish(new Error("Relay refused the read"));
      } catch { finish(new Error("Relay read malformed")); }
    };
  });
}

// Relay removals do not invalidate HTTP caches.
const RESPONSE_HEADERS = { "content-type": "application/json", "access-control-allow-origin": "*", "cache-control": "no-store" } as const;
const refuse = (error: string, status: number) =>
  new Response(JSON.stringify({ error }), { status, headers: RESPONSE_HEADERS });
const encoder = new TextEncoder();

/** Require one canonical spelling of each supported read. */
function parse(url: URL): { author: string; kind: number; limit: number } | undefined {
  const match = /^\?author=([0-9a-f]{64})&kind=([1-9][0-9]{0,4})&limit=([1-9][0-9]{0,2})$/.exec(url.search);
  if (!match) return;
  const kind = Number(match[2]), limit = Number(match[3]);
  if (!KINDS.has(kind) || limit > MAX_ROOM_EVENTS) return;
  return { author: match[1], kind, limit };
}

/**
 * Public reads of what the relay already gives any anonymous
 * socket: signed events, still encrypted. Callers must verify them as they
 * would the relay's own frames.
 *
 * This is for showing a room sooner, never for deciding what is allowed. A
 * snapshot can predate a ban, a key rotation or a closure, so permission
 * to send still has to come from the relay subscription.
 */
export function createRoomEvents(query: Query, now: () => number = Date.now, options: RoomEventsOptions = {}): (request: Request, server?: RoomEventsServer) => Promise<Response> {
  const maxPendingResponses = options.maxPendingResponses ?? MAX_PENDING_ROOM_RESPONSES;
  const responseIdleTimeoutSeconds = options.responseIdleTimeoutSeconds ?? ROOM_RESPONSE_IDLE_TIMEOUT_SECONDS;
  const isMemoryPressured = options.isMemoryPressured ?? readCgroupMemoryPressure;
  const reads = new Map<string, Promise<Uint8Array>>();
  let activeRequests = 0;
  const read = async (author: string, kind: number, limit: number): Promise<Uint8Array> => {
    // Stamped before the read: the reply is at least as fresh as it claims.
    const generatedAt = Math.floor(now() / 1000);
    const { events, truncated } = await query({ kinds: [kind], authors: [author], limit: limit + 1 });
    events.sort((a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id));
    // A short reply has to say so. A reader that takes a cut-off control
    // history for the whole of it can miss an old ban.
    return encoder.encode(JSON.stringify({ generatedAt, complete: !truncated && events.length <= limit, events: events.slice(0, limit) }));
  };
  return async (request, server) => {
    if (request.method !== "GET") return refuse("method_not_allowed", 405);
    const input = parse(new URL(request.url));
    if (!input) return refuse("invalid_query", 400);
    // Bun.serve buffers large response bodies in native memory until the TCP
    // socket drains (even for ReadableStreams), while smaller replies that fit
    // in the kernel send buffer drop server.pendingRequests immediately yet
    // stay charged to the container cgroup as kernel sock memory until the
    // peer reads. Gate on both server-wide pendingRequests (shedding anonymous
    // reads first under any server load) and cgroup memory pressure, and
    // shorten the idle timeout on accepted reads so stalled sockets clear.
    if (activeRequests >= maxPendingResponses || (server !== undefined && server.pendingRequests > maxPendingResponses) || isMemoryPressured()) {
      return refuse("busy", 503);
    }
    server?.timeout?.(request, responseIdleTimeoutSeconds);
    activeRequests++;
    try {
      const key = `${input.author}:${input.kind}:${input.limit}`;
      let pending = reads.get(key);
      if (!pending) {
        // This process also takes reports and staff decisions. Anonymous reads
        // are refused before they can queue up and crowd those out.
        if (reads.size >= MAX_CONCURRENT_READS) return refuse("busy", 503);
        pending = read(input.author, input.kind, input.limit).finally(() => reads.delete(key));
        reads.set(key, pending);
      }
      let body: Uint8Array;
      try { body = await pending; } catch { return refuse("unavailable", 503); }
      if (request.signal?.aborted) return refuse("unavailable", 503);
      if ((server !== undefined && server.pendingRequests > maxPendingResponses) || isMemoryPressured()) return refuse("busy", 503);
      return new Response(body, { status: 200, headers: RESPONSE_HEADERS });
    } finally {
      activeRequests--;
    }
  };
}
