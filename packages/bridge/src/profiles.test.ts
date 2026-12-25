import { describe, expect, it } from "bun:test";

import type { RelayLike } from "./concord/pool";
import { DivineDirectory, Kind0ProfileResolver } from "./profiles";

const PK = "d95aa8fc0eff8e488952495b8064991d27fb96ed8652f12cdedc5a4e8b5ae540";
const PICTURE = "https://media.example/me.jpg";
const OTHER_PICTURE = "https://media.example/other.jpg";
const SERVERS = { nameServer: "https://names.example", apiServer: "https://api.example" };

type Answer = () => Response | Promise<Response>;

const found = (canonical: string, pubkey = PK) => Response.json({ ok: true, found: true, canonical, pubkey });
const missing = () => Response.json({ ok: true, found: false });
const user = (profile: Record<string, unknown> | null, over: Record<string, unknown> = {}) =>
  Response.json({ pubkey: PK, has_vanish_request: false, profile, ...over });
const noProfile = () => user(null);
const at = (seconds: number) => new Date(seconds * 1000).toISOString();

/** Divine's servers, whose answers, and the clock they are cached against, can change. */
function divine(name: Answer, api: Answer = noProfile, servers = SERVERS) {
  const state = { name, api, now: 0, urls: [] as string[] };
  const directory = new DivineDirectory(
    servers,
    async (url) => {
      state.urls.push(url);
      return url.startsWith(SERVERS.nameServer) ? state.name() : state.api();
    },
    () => state.now,
  );
  return { state, directory };
}

/** Community relays that hold this kind 0 content for PK, or nothing at all. */
const relays = (content?: Record<string, unknown>, created_at = 1000) =>
  ({
    query: async () => (content ? [{ kind: 0, pubkey: PK, created_at, content: JSON.stringify(content) }] : []),
  }) as unknown as RelayLike;

describe("DivineDirectory", () => {
  it("asks by pubkey and renders the hostname handle", async () => {
    const { state, directory } = divine(() => found("rabble"));
    expect(await directory.handle(PK)).toBe("rabble.divine.video");
    expect(state.urls).toEqual([`${SERVERS.nameServer}/api/username/by-pubkey/${PK}`]);
  });

  it("refuses an answer about somebody else, or one that is not a hostname label", async () => {
    for (const bad of [found("rabble", "1".repeat(64)), found("evil.example/"), found("a b"), found(""), Response.json(null)]) {
      expect(await divine(() => bad).directory.handle(PK)).toBeUndefined();
    }
  });

  it("caches a hit and a miss, but asks again soon after a failure", async () => {
    for (const answer of [() => found("rabble"), missing]) {
      const { state, directory } = divine(answer);
      await directory.handle(PK);
      state.now = 5 * 60_000;
      await directory.handle(PK);
      expect(state.urls).toHaveLength(1);
    }
    const { state, directory } = divine(() => new Response("down", { status: 500 }));
    expect(await directory.handle(PK)).toBeUndefined();
    state.name = () => found("rabble");
    state.now = 60_000;
    expect(await directory.handle(PK)).toBe("rabble.divine.video");
  });

  it("keeps the last known handle through an outage, and drops it once the name is released", async () => {
    const { state, directory } = divine(() => found("rabble"));
    await directory.handle(PK);
    state.name = () => Promise.reject(new Error("unreachable"));
    state.now = 60 * 60_000;
    expect(await directory.handle(PK)).toBe("rabble.divine.video");
    state.name = missing;
    state.now += 60_000;
    expect(await directory.handle(PK)).toBeUndefined();
  });

  it("stops waiting on a server that hangs, for every member and not just the one who found out", async () => {
    const { state, directory } = divine(() => found("rabble"));
    await directory.handle(PK);
    state.name = () => Promise.reject(new DOMException("timed out", "TimeoutError"));
    state.now = 60 * 60_000;
    expect(await directory.handle(PK)).toBe("rabble.divine.video");
    expect(await directory.handle("1".repeat(64))).toBeUndefined();
    expect(state.urls).toHaveLength(2);
    state.now += 60_000;
    await directory.handle("1".repeat(64));
    expect(state.urls).toHaveLength(3);
  });

  it("keeps asking about others when one member's answer is an error", async () => {
    const { state, directory } = divine(() => new Response("bad row", { status: 500 }));
    await directory.handle("1".repeat(64));
    state.name = () => found("rabble");
    expect(await directory.handle(PK)).toBe("rabble.divine.video");
  });

  it("asks once for a member several bridges want at the same moment", async () => {
    const { state, directory } = divine(() => found("rabble"));
    expect(await Promise.all([directory.handle(PK), directory.handle(PK)])).toEqual(["rabble.divine.video", "rabble.divine.video"]);
    expect(state.urls).toHaveLength(1);
  });

  it("reads a profile by pubkey, and refuses one that belongs to somebody else", async () => {
    const profile = { display_name: "rabble", picture: PICTURE, profile_updated: at(5) };
    const { state, directory } = divine(missing, () => user(profile));
    expect(await directory.profile(PK)).toEqual({ name: "rabble", avatarUrl: PICTURE, updatedAt: 5 });
    expect(state.urls).toEqual([`${SERVERS.apiServer}/api/users/${PK}`]);
    expect(await divine(missing, () => user(profile, { pubkey: "1".repeat(64) })).directory.profile(PK)).toBeUndefined();
  });

  it("asks nobody when both servers are off", async () => {
    const { state, directory } = divine(() => found("rabble"), noProfile, { nameServer: "", apiServer: "" });
    expect(await directory.handle(PK)).toBeUndefined();
    expect(await directory.profile(PK)).toBeUndefined();
    expect(state.urls).toEqual([]);
  });
});

describe("Kind0ProfileResolver", () => {
  const resolve = (name: Answer, content?: Record<string, unknown>, api?: Answer) =>
    new Kind0ProfileResolver(relays(content), divine(name, api).directory).resolve(PK);

  it("gives a Divine member their handle and avatar when the community relays hold neither", async () => {
    const api = () => user({ display_name: "rabble", picture: PICTURE, profile_updated: at(5) });
    expect(await resolve(() => found("rabble"), undefined, api)).toEqual({ name: "rabble.divine.video", avatarUrl: PICTURE });
    expect(await resolve(missing, undefined, api)).toEqual({ name: "rabble", avatarUrl: PICTURE });
  });

  it("uses whichever copy of the profile is newer", async () => {
    const api = (seconds: number) => () => user({ display_name: "Main", picture: OTHER_PICTURE, profile_updated: at(seconds) });
    const community = { display_name: "Community", picture: PICTURE };
    expect(await resolve(missing, community, api(2000))).toEqual({ name: "Main", avatarUrl: OTHER_PICTURE });
    expect(await resolve(missing, community, api(500))).toEqual({ name: "Community", avatarUrl: PICTURE });
  });

  it("prefers the Divine handle over the display name and keeps the avatar", async () => {
    expect(await resolve(() => found("rabble"), { display_name: "Rabble!", picture: PICTURE })).toEqual({
      name: "rabble.divine.video",
      avatarUrl: PICTURE,
    });
  });

  it("falls back to the kind 0 name, then the key, when Divine is unreachable", async () => {
    const down = () => Promise.reject(new Error("unreachable"));
    expect((await resolve(down, { display_name: "Alice" }, down)).name).toBe("Alice");
    expect((await resolve(down, undefined, down)).name).toBe("nostr:d95aa8fc");
  });

  it("sends the normalized form of a sloppy picture URL", async () => {
    expect((await resolve(missing, { picture: " https:media.example/a b.jpg" })).avatarUrl).toBe("https://media.example/a%20b.jpg");
  });

  it("drops a picture Discord would refuse the whole message over", async () => {
    for (const picture of ["0x9b59b6", "", "data:image/png;base64,AAAA", "javascript:alert(1)", `https://x.example/${"a".repeat(2048)}`, 7]) {
      expect(await resolve(missing, { name: "Alice", picture })).toEqual({ name: "Alice", avatarUrl: undefined });
    }
  });

  it("does not revive an erased profile from a community copy, but shows one published since", async () => {
    const community = { display_name: "Old", picture: PICTURE };
    const erased = () => user(null, { has_vanish_request: true });
    expect(await resolve(missing, community, erased)).toEqual({ name: "nostr:d95aa8fc", avatarUrl: undefined });
    // The flag is history and stays set for good; a live profile outranks it.
    const returned = () => user({ display_name: "New", picture: OTHER_PICTURE, profile_updated: at(2000) }, { has_vanish_request: true });
    expect(await resolve(missing, community, returned)).toEqual({ name: "New", avatarUrl: OTHER_PICTURE });
  });

  it("does not let a self-chosen name pass for a verified handle", async () => {
    const lookalikes = [
      "rabble\u3002divine\u3002video", // ideographic full stop
      "rabble.divine\u00b7video", // middle dot
      "rabble.d\u00edvine.video", // precomposed accent
      "rabble.divine\u0307.video", // combining dot above
      "rabble.d\u0456vine.video", // Cyrillic i
      "rabble.d\u0131vine.video", // dotless i
      "rabble.divine.vide\u043e", // Cyrillic o
      "rabble.d1vine.vide0",
    ];
    for (const fake of ["rabble.divine.video", "@rabble.divine.video", "rabble.DIVINE.video", "@rabble.divine\u200b.video", "@rabble．divine．video", ...lookalikes]) {
      expect((await resolve(missing, { display_name: fake })).name).toBe("nostr:d95aa8fc");
      expect((await resolve(missing, { display_name: fake, name: "Mallory" })).name).toBe("Mallory");
      expect((await resolve(missing, undefined, () => user({ display_name: fake }))).name).toBe("nostr:d95aa8fc");
    }
    for (const name of ["Divine", "Video Vince", "Zoë", "Алиса"]) {
      expect((await resolve(missing, { display_name: name })).name).toBe(name);
    }
  });

  it("takes the dots out of a handle-shaped name spelled with letters no list has", async () => {
    const fakes = [
      "rabble.di\u1d20ine.video", // small capital v
      "rabble.div\u13a5ne.video", // Cherokee i
      "rabble.\u0257ivine.video", // hooked d
      "@rabble.\u0257ivine.video.",
      "rabble\uFF0E\u0257ivine\uFF0Evideo", // fullwidth stops
      "rabble\uA4F8\u0257ivine\uA4F8video", // Lisu letters drawn as a full stop
      "rabble\u0660\u0257ivine\u0660video", // Arabic-Indic zeros, likewise
      "rabble\u30FB\u0257ivine\u30FBvideo", // katakana middle dot
      "rabble\uFF65\u0257ivine\uFF65video", // halfwidth katakana middle dot
      "rabble\u2027\u0257ivine\u2027video", // hyphenation point
      "rabble\u16EB\u0257ivine\u16EBvideo", // runic single punctuation
      "rabble\u1427\u0257ivine\u1427video", // Canadian syllabics final middle dot
      "rabble\u2E31\u0257ivine\u2E31video", // word separator middle dot
      "rabble.\u0257ivine\u034f.video", // combining grapheme joiner
      "rabble\u200a.\u0257ivine\u200a.video", // hair spaces
    ];
    for (const fake of fakes) {
      for (const persona of [await resolve(missing, { display_name: fake }), await resolve(missing, undefined, () => user({ display_name: fake }))]) {
        expect(persona.name).toMatch(/^@?rabble \S+ video$/);
      }
    }
  });

  it("is not talked out of it by anything added to the name", async () => {
    const fake = "rabble.\u0257ivine.video";
    // One-letter labels, a braille blank, a lone combining dot: what it takes
    // to look like initials, or like nothing at all.
    for (const extra of [".x", ".\u2800", ".\u0323", ".x.y.z", "\u2800"]) {
      expect((await resolve(missing, { display_name: fake + extra })).name).toMatch(/^rabble \S+ video/);
      expect((await resolve(missing, { display_name: "x." + fake + extra })).name).toMatch(/^x rabble \S+ video/);
    }
  });

  it("counts any script's point as a dot", async () => {
    for (const dot of ["\u06d4", "\u2e3c", "\u0f0b", "\u{10101}", "\ua78f", "\u2981", "\u02d9", "\u00b8"]) {
      expect((await resolve(missing, { display_name: `rabble${dot}\u0257ivine${dot}video` })).name).toMatch(/^rabble \S+ video$/);
    }
  });

  it("leaves names that only happen to have dots or invisible characters alone", async () => {
    for (const name of ["J.R.R. Tolkien", "alice.smith", "wait...what", "Dr. A. Jones", "👨\u200d👩\u200d👧 fam", "می\u200cخواهم", "علي ١٠٢٠٣٤", "レオナルド・ダ・ヴィンチ", "ﾚｵﾅﾙﾄﾞ･ﾀﾞ･ｳﾞｨﾝﾁ", "Rock'n'Roll", "Rock´n´Roll", "👩🏽👨🏽👧🏽", "AC/DC/XY", "Anne-Marie-Lou"]) {
      expect((await resolve(missing, { display_name: name })).name).toBe(name);
    }
  });
});
