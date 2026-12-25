import { describe, expect, it } from "bun:test";

import type { RelayLike } from "./concord/pool";
import { DivineNames, Kind0ProfileResolver } from "./profiles";

const PK = "d95aa8fc0eff8e488952495b8064991d27fb96ed8652f12cdedc5a4e8b5ae540";
const PICTURE = "https://media.example/me.jpg";
const SERVER = "https://names.example";

const found = (canonical: string, pubkey = PK) => Response.json({ ok: true, found: true, canonical, pubkey });
const missing = () => Response.json({ ok: true, found: false });

/** A name server whose answer, and the clock it is cached against, can change. */
function names(answer: () => Response | Promise<Response>) {
  const state = { answer, now: 0, urls: [] as string[] };
  const lookup = new DivineNames(
    SERVER,
    async (url) => {
      state.urls.push(url);
      return state.answer();
    },
    () => state.now,
  );
  return { state, lookup };
}

/** Community relays that hold this kind 0 content for PK, or nothing at all. */
const relays = (content?: Record<string, unknown>) =>
  ({
    query: async () => (content ? [{ kind: 0, pubkey: PK, created_at: 1, content: JSON.stringify(content) }] : []),
  }) as unknown as RelayLike;

describe("DivineNames", () => {
  it("asks by pubkey and renders the host-style handle", async () => {
    const { state, lookup } = names(() => found("rabble"));
    expect(await lookup.handle(PK)).toBe("rabble.divine.video");
    expect(state.urls).toEqual([`${SERVER}/api/username/by-pubkey/${PK}`]);
  });

  it("refuses an answer about somebody else, or one that is not a hostname label", async () => {
    for (const bad of [found("rabble", "1".repeat(64)), found("evil.example/"), found("a b"), found(""), Response.json(null)]) {
      expect(await names(() => bad).lookup.handle(PK)).toBeUndefined();
    }
  });

  it("caches a hit and a miss, but asks again soon after a failure", async () => {
    for (const answer of [() => found("rabble"), missing]) {
      const { state, lookup } = names(answer);
      await lookup.handle(PK);
      state.now = 5 * 60_000;
      await lookup.handle(PK);
      expect(state.urls).toHaveLength(1);
    }
    const { state, lookup } = names(() => new Response("down", { status: 500 }));
    expect(await lookup.handle(PK)).toBeUndefined();
    state.answer = () => found("rabble");
    state.now = 60_000;
    expect(await lookup.handle(PK)).toBe("rabble.divine.video");
  });

  it("keeps the last known handle through an outage, and drops it once the name is released", async () => {
    const { state, lookup } = names(() => found("rabble"));
    await lookup.handle(PK);
    state.answer = () => Promise.reject(new Error("unreachable"));
    state.now = 60 * 60_000;
    expect(await lookup.handle(PK)).toBe("rabble.divine.video");
    state.answer = missing;
    state.now += 60_000;
    expect(await lookup.handle(PK)).toBeUndefined();
  });

  it("is off without a server", async () => {
    let asked = false;
    const lookup = new DivineNames("", async () => {
      asked = true;
      return missing();
    });
    expect(await lookup.handle(PK)).toBeUndefined();
    expect(asked).toBe(false);
  });
});

describe("Kind0ProfileResolver", () => {
  const resolve = (answer: () => Response, content?: Record<string, unknown>) =>
    new Kind0ProfileResolver(relays(content), names(answer).lookup).resolve(PK);

  it("names a Divine member whose profile the community relays do not hold", async () => {
    expect(await resolve(() => found("rabble"))).toEqual({ name: "rabble.divine.video", avatarUrl: undefined });
  });

  it("prefers the Divine handle over the display name and keeps the avatar", async () => {
    expect(await resolve(() => found("rabble"), { display_name: "Rabble!", picture: PICTURE })).toEqual({
      name: "rabble.divine.video",
      avatarUrl: PICTURE,
    });
  });

  it("falls back to the kind 0 name, then the key", async () => {
    expect((await resolve(missing, { display_name: "Alice" })).name).toBe("Alice");
    expect((await resolve(missing)).name).toBe("nostr:d95aa8fc");
  });

  it("does not let a self-chosen name pass for a verified handle", async () => {
    for (const fake of ["rabble.divine.video", "@rabble.divine.video", "rabble.DIVINE.video", "@rabble.divine\u200b.video", "@rabble．divine．video"]) {
      expect((await resolve(missing, { display_name: fake })).name).toBe("nostr:d95aa8fc");
      expect((await resolve(missing, { display_name: fake, name: "Mallory" })).name).toBe("Mallory");
    }
  });
});
