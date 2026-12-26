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
const QUERY_TIMEOUT_MS = 3000;
/**
 * How long a shared cache may answer for the relay. A moderator's removal
 * deletes the carrier from the relay, and nothing purges the copies held by
 * caches, so this is also how long a removed message can still be handed out.
 */
export const ROOM_EVENTS_TTL_SECONDS = 5;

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

const json = (body: string, status: number, cache: Record<string, string>) =>
  new Response(body, { status, headers: { "content-type": "application/json", "access-control-allow-origin": "*", ...cache } });
const refuse = (error: string, status: number) => json(JSON.stringify({ error }), status, { "cache-control": "no-store" });

/** Exactly one spelling per read, so a shared cache holds one copy of it. */
function parse(url: URL): { author: string; kind: number; limit: number } | undefined {
  const match = /^\?author=([0-9a-f]{64})&kind=([1-9][0-9]{0,4})&limit=([1-9][0-9]{0,2})$/.exec(url.search);
  if (!match) return;
  const kind = Number(match[2]), limit = Number(match[3]);
  if (!KINDS.has(kind) || limit > MAX_ROOM_EVENTS) return;
  return { author: match[1], kind, limit };
}

/**
 * Public, cacheable reads of what the relay already gives any anonymous
 * socket: signed events, still encrypted. Callers must verify them as they
 * would the relay's own frames.
 *
 * This is for showing a room sooner, never for deciding what is allowed. A
 * cached reply can predate a ban, a key rotation or a closure, so permission
 * to send still has to come from the relay subscription.
 */
export function createRoomEvents(query: Query, now: () => number = Date.now): (request: Request) => Promise<Response> {
  const reads = new Map<string, Promise<string>>();
  const read = async (author: string, kind: number, limit: number): Promise<string> => {
    // Stamped before the read: the reply is at least as fresh as it claims.
    const generatedAt = Math.floor(now() / 1000);
    const { events, truncated } = await query({ kinds: [kind], authors: [author], limit: limit + 1 });
    events.sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1));
    // A short reply has to say so. A reader that takes a cut-off control
    // history for the whole of it can miss an old ban.
    return JSON.stringify({ generatedAt, complete: !truncated && events.length <= limit, events: events.slice(0, limit) });
  };
  return async (request) => {
    if (request.method !== "GET") return refuse("method_not_allowed", 405);
    const input = parse(new URL(request.url));
    if (!input) return refuse("invalid_query", 400);
    const key = `${input.author}:${input.kind}:${input.limit}`;
    let pending = reads.get(key);
    if (!pending) {
      // This process also takes reports and staff decisions. Anonymous reads
      // are refused before they can queue up and crowd those out.
      if (reads.size >= MAX_CONCURRENT_READS) return refuse("busy", 503);
      pending = read(input.author, input.kind, input.limit).finally(() => reads.delete(key));
      reads.set(key, pending);
    }
    let body: string;
    try { body = await pending; } catch { return refuse("unavailable", 503); }
    // Surrogate-Control is what Divine's edge router reads. Both headers rule
    // out stale reuse: a cache that outlived the relay would keep serving
    // messages a moderator has removed.
    return json(body, 200, {
      "cache-control": `public, max-age=0, must-revalidate, s-maxage=${ROOM_EVENTS_TTL_SECONDS}, stale-while-revalidate=0, stale-if-error=0`,
      "surrogate-control": `max-age=${ROOM_EVENTS_TTL_SECONDS}, stale-while-revalidate=0, stale-if-error=0`,
    });
  };
}
