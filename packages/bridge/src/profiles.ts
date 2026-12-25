/**
 * Concord member personas for the Discord side: the member's Divine handle
 * when they have one, else the name in their kind 0, else a shortened key,
 * over the avatar from their newest kind 0.
 */

import type { RelayLike } from "./concord/pool";
import { fallbackProfile } from "./router";
import type { ProfileResolver } from "./router";

const TTL_MS = 10 * 60 * 1000;
/** How long a failed Divine lookup stands before it is tried again. */
const FAILURE_TTL_MS = 30 * 1000;
/** Every mirrored message waits on these lookups, so they get a short budget. */
const LOOKUP_TIMEOUT_MS = 3_000;
const CACHE_MAX = 4096;
/** Discord's limit on a URL it is handed. */
const AVATAR_URL_MAX = 2048;

export const DEFAULT_NAME_SERVER = "https://names.divine.video";
export const DEFAULT_API_SERVER = "https://api.divine.video";
const HANDLE_DOMAIN = "divine.video";
const HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

interface Profile {
  name?: string;
  avatarUrl?: string;
  /** Unix seconds; the kind 0's created_at. */
  updatedAt: number;
}

type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

/** One pubkey-keyed GET, cached. `parse` returns undefined for "has none" and throws for a bad answer. */
class CachedLookup<T> {
  private readonly cache = new Map<string, { value?: T; expiresAt: number }>();

  constructor(
    private readonly baseUrl: string,
    private readonly parse: (body: unknown, pubkeyHex: string) => T | undefined,
    private readonly fetcher: Fetcher,
    private readonly now: () => number,
  ) {}

  /** Never rejects. */
  async get(pubkeyHex: string): Promise<T | undefined> {
    const hit = this.cache.get(pubkeyHex);
    if (hit && this.now() < hit.expiresAt) return hit.value;

    let value: T | undefined;
    let ttl = TTL_MS;
    try {
      const res = await this.fetcher(this.baseUrl + pubkeyHex, { signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      value = this.parse(await res.json(), pubkeyHex);
    } catch (error) {
      // An outage is not a released name or a deleted profile: keep what we
      // last knew, and ask again soon rather than pinning a key handle on
      // somebody for the whole TTL.
      console.warn(`bridge: Divine lookup failed at ${this.baseUrl}`, error);
      value = hit?.value;
      ttl = FAILURE_TTL_MS;
    }
    if (this.cache.size >= CACHE_MAX) this.cache.clear();
    this.cache.set(pubkeyHex, { value, expiresAt: this.now() + ttl });
    return value;
  }
}

/**
 * What Divine's own servers know about a pubkey.
 *
 * The community relays, the only ones a bridge reads, need not carry a
 * member's kind 0 at all: the profile is published to Divine's main relay, and
 * the chat relay never sees it. That is how members with perfectly good names
 * and avatars arrived in Discord as a faceless `nostr:d95aa8fc`.
 *
 * Read over HTTP rather than by adding the main relay to a pool. The community
 * pool is also where wraps are published, and every open pool counts toward
 * the relays-down metric, which is about communities and not avatars.
 *
 * One instance serves every bridge in the process, so a member talking in ten
 * channels costs one lookup.
 */
export class DivineDirectory {
  private readonly handles?: CachedLookup<string>;
  private readonly profiles?: CachedLookup<Profile>;

  /** An empty server turns its lookup off. */
  constructor(
    servers: { nameServer: string; apiServer: string },
    fetcher: Fetcher = fetch,
    now: () => number = Date.now,
  ) {
    const at = (server: string, path: string) => server.replace(/\/+$/, "") + path;
    if (servers.nameServer) {
      this.handles = new CachedLookup(at(servers.nameServer, "/api/username/by-pubkey/"), parseHandle, fetcher, now);
    }
    if (servers.apiServer) {
      this.profiles = new CachedLookup(at(servers.apiServer, "/api/users/"), parseUser, fetcher, now);
    }
  }

  /**
   * The member's `username.divine.video`, or undefined if they have none.
   * Asked of the name server and not read from the kind 0 `nip05`, which is
   * self-asserted: anyone can claim anyone's.
   */
  async handle(pubkeyHex: string): Promise<string | undefined> {
    return this.handles?.get(pubkeyHex);
  }

  /** The member's kind 0 as Divine's main relay has it. */
  async profile(pubkeyHex: string): Promise<Profile | undefined> {
    return this.profiles?.get(pubkeyHex);
  }
}

function parseHandle(raw: unknown, pubkeyHex: string): string | undefined {
  const body = raw as { found?: unknown; canonical?: unknown; pubkey?: unknown };
  if (body.found === false) return undefined;
  if (body.pubkey !== pubkeyHex || typeof body.canonical !== "string" || !HOST_LABEL_RE.test(body.canonical)) {
    throw new Error("malformed name server answer");
  }
  return `${body.canonical}.${HANDLE_DOMAIN}`;
}

function parseUser(raw: unknown, pubkeyHex: string): Profile | undefined {
  const body = raw as { pubkey?: unknown; has_vanish_request?: unknown; profile?: Record<string, unknown> | null };
  if (body.pubkey !== pubkeyHex) throw new Error("malformed profile answer");
  // Somebody who asked to be forgotten does not get their face posted.
  if (!body.profile || body.has_vanish_request === true) return undefined;
  return toProfile(body.profile, Date.parse(String(body.profile.profile_updated)) / 1000 || 0);
}

const HANDLE_SKELETON = HANDLE_DOMAIN.replace(/[^a-z]/g, "");
/** Characters drawn like a letter of `divine video`, from scripts and digits NFKD leaves alone. */
const LOOKALIKES: Record<string, string> = {
  "0": "o", "1": "i", l: "i", "|": "i",
  "\u0131": "i", "\u0269": "i", "\u03b9": "i", "\u0456": "i", "\u04cf": "i",
  "\u0501": "d",
  "\u03bd": "v", "\u0475": "v",
  "\u0578": "n", "\u03b7": "n", "\u043f": "n",
  "\u0435": "e", "\u0454": "e", "\u04bd": "e",
  "\u03bf": "o", "\u043e": "o", "\u0585": "o",
};

/**
 * Whether a self-chosen name reads as a Divine handle.
 *
 * Discord shows a persona's name and nothing about where it came from, so a
 * `display_name` of `rabble.divine.video` would be indistinguishable from the
 * handle the name server vouches for.
 *
 * Compared as a skeleton of bare Latin letters, because the eye reads past
 * everything else. Matching the literal domain after NFKC let through an
 * ideographic full stop (`rabble。divine。video`), a middle dot, a combining
 * accent (`dívine`), and a Cyrillic `і` or dotless `ı` standing in for `i`:
 * none of those fold to ASCII under NFKC. So accents are stripped, the
 * lookalikes of the letters in `divine video` are mapped onto them, and every
 * separator is dropped. A name that merely mentions Divine Video is lost with
 * them, which costs a display name and not a message.
 */
const claimsHandle = (name: string): boolean =>
  Array.from(name.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase(), (c) => LOOKALIKES[c] ?? c)
    .join("")
    .replace(/[^a-z]/g, "")
    .includes(HANDLE_SKELETON);

/**
 * A `picture` Discord will take, or undefined. It is free text, and Discord
 * answers a malformed avatar_url by refusing the whole message, so a typo in
 * somebody's profile would silence them.
 */
function avatarUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.length > AVATAR_URL_MAX || !URL.canParse(raw)) return undefined;
  return /^https?:$/.test(new URL(raw).protocol) ? raw : undefined;
}

const toProfile = (meta: Record<string, unknown>, updatedAt: number): Profile => ({
  name: [meta.display_name, meta.name]
    .map((name) => (typeof name === "string" ? name.trim() : ""))
    .find((name) => name && !claimsHandle(name)),
  avatarUrl: avatarUrl(meta.picture),
  updatedAt,
});

export class Kind0ProfileResolver implements ProfileResolver {
  private readonly cache = new Map<string, { value?: Profile; fetchedAt: number }>();

  constructor(
    private readonly pool: RelayLike,
    private readonly divine: DivineDirectory,
  ) {}

  async resolve(pubkeyHex: string): Promise<{ name: string; avatarUrl?: string }> {
    const [handle, main, community] = await Promise.all([
      this.divine.handle(pubkeyHex),
      this.divine.profile(pubkeyHex),
      this.kind0(pubkeyHex),
    ]);
    // Newest wins whole, as for any replaceable event. Filling its gaps from
    // the older copy would bring back a picture its owner removed.
    const profile = main && community ? (main.updatedAt > community.updatedAt ? main : community) : (main ?? community);
    return { name: handle ?? profile?.name ?? fallbackProfile(pubkeyHex).name, avatarUrl: profile?.avatarUrl };
  }

  /** The member's kind 0 as the community relays have it. */
  private async kind0(pubkeyHex: string): Promise<Profile | undefined> {
    const hit = this.cache.get(pubkeyHex);
    if (hit && Date.now() - hit.fetchedAt < TTL_MS) return hit.value;

    let value: Profile | undefined;
    try {
      const events = await this.pool.query([{ kinds: [0], authors: [pubkeyHex], limit: 1 }]);
      const newest = events.sort((a, b) => b.created_at - a.created_at)[0];
      if (newest) value = toProfile(JSON.parse(newest.content), newest.created_at);
    } catch {
      // relay or JSON failure: fall back, retry after TTL
    }
    if (this.cache.size >= CACHE_MAX) this.cache.clear();
    this.cache.set(pubkeyHex, { value, fetchedAt: Date.now() });
    return value;
  }
}
