/**
 * Concord member personas for the Discord side: the member's Divine handle
 * when they have one, else the name in their kind 0, else a shortened key.
 */

import type { RelayLike } from "./concord/pool";
import { fallbackProfile } from "./router";
import type { ProfileResolver } from "./router";

const TTL_MS = 10 * 60 * 1000;
/** How long a failed name lookup stands before it is tried again. */
const FAILURE_TTL_MS = 30 * 1000;
/** Every mirrored message waits on this lookup, so it gets a short budget. */
const NAME_TIMEOUT_MS = 3_000;
const CACHE_MAX = 4096;

export const DEFAULT_NAME_SERVER = "https://names.divine.video";
const HANDLE_DOMAIN = "divine.video";
const HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Pubkey -> `username.divine.video`, asked of the Divine name server.
 *
 * The server and not the member's kind 0 `nip05`, for two reasons. The nip05
 * is self-asserted, so anyone can claim anyone's. And the community relays,
 * the only ones a bridge reads, need not carry a member's kind 0 at all: the
 * profile is published to Divine's main relay, and the chat relay never sees
 * it. That is how members with perfectly good names arrived in Discord as
 * `nostr:d95aa8fc`.
 *
 * One instance serves every bridge in the process, so a member talking in ten
 * channels costs one lookup.
 */
export class DivineNames {
  private readonly cache = new Map<string, { handle?: string; expiresAt: number }>();

  /** An empty `server` turns the lookup off. */
  constructor(
    private readonly server: string,
    private readonly fetcher: (url: string, init: RequestInit) => Promise<Response> = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  /** The member's handle, or undefined if they have none. Never rejects. */
  async handle(pubkeyHex: string): Promise<string | undefined> {
    if (!this.server) return undefined;
    const hit = this.cache.get(pubkeyHex);
    if (hit && this.now() < hit.expiresAt) return hit.handle;

    let handle: string | undefined;
    let ttl = TTL_MS;
    try {
      handle = await this.lookup(pubkeyHex);
    } catch (error) {
      // An outage is not a released name: keep what we last knew, and ask
      // again soon rather than pinning a key handle on somebody for the TTL.
      console.warn("bridge: Divine name lookup failed", error);
      handle = hit?.handle;
      ttl = FAILURE_TTL_MS;
    }
    if (this.cache.size >= CACHE_MAX) this.cache.clear();
    this.cache.set(pubkeyHex, { handle, expiresAt: this.now() + ttl });
    return handle;
  }

  private async lookup(pubkeyHex: string): Promise<string | undefined> {
    const res = await this.fetcher(`${this.server.replace(/\/+$/, "")}/api/username/by-pubkey/${pubkeyHex}`, {
      signal: AbortSignal.timeout(NAME_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`name server answered HTTP ${res.status}`);
    const body = (await res.json()) as { found?: unknown; canonical?: unknown; pubkey?: unknown };
    if (body.found === false) return undefined;
    if (body.pubkey !== pubkeyHex || typeof body.canonical !== "string" || !HOST_LABEL_RE.test(body.canonical)) {
      throw new Error("name server answer was malformed");
    }
    return `${body.canonical}.${HANDLE_DOMAIN}`;
  }
}

/**
 * Whether a self-chosen name reads as a Divine handle.
 *
 * Discord shows a persona's name and nothing about where it came from, so a
 * `display_name` of `rabble.divine.video` would be indistinguishable from the
 * handle the name server vouches for. Compared after NFKC and without format
 * characters, or a fullwidth dot or a zero-width space gets it through.
 */
const claimsHandle = (name: string): boolean =>
  name.normalize("NFKC").replace(/[\p{Cf}\s]/gu, "").toLowerCase().includes(HANDLE_DOMAIN);

interface Kind0Profile {
  name?: string;
  avatarUrl?: string;
}

export class Kind0ProfileResolver implements ProfileResolver {
  private readonly cache = new Map<string, { value: Kind0Profile; fetchedAt: number }>();

  constructor(
    private readonly pool: RelayLike,
    private readonly names: DivineNames,
  ) {}

  async resolve(pubkeyHex: string): Promise<{ name: string; avatarUrl?: string }> {
    // Cached apart, not as one persona: a name-server blip must not be
    // remembered for as long as a profile is.
    const [handle, profile] = await Promise.all([this.names.handle(pubkeyHex), this.kind0(pubkeyHex)]);
    return { name: handle ?? profile.name ?? fallbackProfile(pubkeyHex).name, avatarUrl: profile.avatarUrl };
  }

  private async kind0(pubkeyHex: string): Promise<Kind0Profile> {
    const hit = this.cache.get(pubkeyHex);
    if (hit && Date.now() - hit.fetchedAt < TTL_MS) return hit.value;

    let value: Kind0Profile = {};
    try {
      const events = await this.pool.query([{ kinds: [0], authors: [pubkeyHex], limit: 1 }]);
      const newest = events.sort((a, b) => b.created_at - a.created_at)[0];
      if (newest) {
        const meta = JSON.parse(newest.content) as { name?: unknown; display_name?: unknown; picture?: unknown };
        value = {
          name: [meta.display_name, meta.name]
            .map((name) => (typeof name === "string" ? name.trim() : ""))
            .find((name) => name && !claimsHandle(name)),
          avatarUrl: typeof meta.picture === "string" ? meta.picture : undefined,
        };
      }
    } catch {
      // relay or JSON failure: fall back, retry after TTL
    }
    if (this.cache.size >= CACHE_MAX) this.cache.clear();
    this.cache.set(pubkeyHex, { value, fetchedAt: Date.now() });
    return value;
  }
}
