# armada-discord-bridge

Bridges a Discord channel and an [Armada](https://armada.buzz) (Concord
protocol) community channel in both directions, with per-user attribution on
both sides. Built to lower the barrier to entry into Armada: a Discord
community can talk with its Armada counterpart before anyone migrates.

Messages from Discord arrive in Armada signed by a puppet key derived
deterministically per Discord user, so each person keeps one stable identity
across every channel bridged between the same server and community. Messages
from Armada arrive in Discord through a webhook wearing the member's
`username.divine.video` handle, or their kind 0 name if they have none, and
their kind 0 avatar.

**Bridged messages leave end-to-end encryption.** Anything mirrored into
Discord is plaintext to Discord. The Armada side gates a link behind an
in-channel confirmation from someone holding Manage Channels, so a channel is
never bridged without its community's consent.

## What works

- **Text both ways**, including long-message splitting, replies, edits,
  deletes, reactions, and typing indicators.
- **Attachments**, re-hosted to a Blossom server when one is configured, with
  a CDN-link fallback.
- **Loop prevention** on three layers: proxy tags, puppet identity, and
  mapping rows.
- **Live control-plane folds** — role and ban changes on the Armada side take
  effect without a restart, and stream-key rotation re-subscribes.
- **Catch-up backfill** after downtime, from a per-channel cursor.
- **The portal** (`packages/portal`): Discord OAuth, a setup wizard, the
  in-channel confirmation, and a dashboard to pause, resume, and unlink.
- **Server import**: mint a whole Armada community from a Discord server —
  channels, roles, and grants, with genesis signed by the owner's own key in
  their browser — then backfill history.
- **Severance detection**: the bridge notices when its community is banned,
  refounded, or dissolved, stops forwarding, and says why on the dashboard.
  Each case is read from the protocol's own folds — the control-plane
  Banlist, the base-rekey window, and the owner-signed dissolution tombstone —
  never from a relay refusing a publish, which an outage can fake.
- **Slash commands**: Discord-side commands are registered as application
  commands and dispatched through the same handler the message-text path
  used. Message-text parsing stays as a fallback so commands are answered
  rather than mirrored into Armada as puppet messages.

## Layout

| Package | What it is |
| --- | --- |
| `packages/concord-core` | Headless Concord protocol core (CORD-01..07), no I/O. Extracted from the Armada client. |
| `packages/bridge` | The bridge itself: Discord adapter, router, puppets, transforms, Postgres mapping store. |
| `packages/portal` | Web setup flow and multi-tenant host, running bridges in-process. `web/` is its React SPA. |

The runtime is [Bun](https://bun.sh); Postgres is the only other dependency.

## Local development

```sh
npm install          # Bun's installer hangs on some resolvers; the runtime is still Bun
docker compose up -d postgres
```

Then the portal, which is the interesting path — it runs bridges in-process
and replaces the env-provisioned service below:

```sh
# API (terminal 1)
DATABASE_URL=postgres://bridge:bridge@localhost:5432/bridge \
PORTAL_SEAL_KEY=$(openssl rand -hex 32) \
PORTAL_DEV_LOGIN=1 \
bun run packages/portal/src/index.ts

# SPA with hot reload (terminal 2), proxying /api to :8787
./node_modules/.bin/vite packages/portal/web
# open http://localhost:5173
```

`PORTAL_DEV_LOGIN=1` gives you a login button that fabricates a session, so
you can click through the UI without Discord credentials. Going live needs a
real Discord application: a client id and secret for OAuth, and a bot token
with the MESSAGE_CONTENT intent enabled.

For production, `vite build packages/portal/web` once — the API then serves
`web/dist` itself. It expects a TLS-terminating proxy in front and binds
loopback by default.

### Tests

```sh
bun test                                          # unit + protocol suites
bunx tsc -b packages/concord-core                 # the repo's typecheck script
bunx tsc -p packages/portal/tsconfig.json --noEmit  # portal, separately
```

Suites that need Postgres skip themselves when `DATABASE_URL` is unreachable,
so a bare `bun test` is still meaningful.

`scripts/test-integration.sh` is the whole gate — typechecks, `vite build`,
the suites, and `scripts/assert-no-skipped-tests.sh`. Run that before you
trust a green `bun test`: two suites covering the built SPA skip themselves
when `web/dist` is absent, and the skip gate (correctly) refuses to pass on
them, so a bare `bun test` followed by the gate looks like a failure whose
message is nonetheless right.

`scripts/test-bridge-runtime.sh` runs the bridge container's own entrypoint
and needs GNU `timeout` (coreutils) on macOS.

Run one `bun test` at a time against a shared `DATABASE_URL` — concurrent
runs contend over `moderation.deliveries` and invent failures.

### Configuration

Portal:

| Variable | |
| --- | --- |
| `DATABASE_URL` | **Required.** Postgres connection string. |
| `PORTAL_SEAL_KEY` | **Required.** 64 lowercase hex chars. Seals secrets at rest — see below. |
| `PORTAL_PORT` | Default `8787`. |
| `PORTAL_HOST` | Interface to bind. Default `127.0.0.1`; the compose file sets `0.0.0.0`, where the container is the boundary. |
| `PORTAL_BASE_URL` | Public origin, used for OAuth redirects and to decide whether cookies are `Secure`. |
| `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET` | OAuth application credentials. |
| `DISCORD_TOKEN` | Bot token. Without it, bridges cannot go live. |
| `BRIDGE_MODE` | `legacy` by default; `public` explicitly enables the separately deployed public-room service. |
| `BRIDGE_PUBLIC_CHANNELS` | **Required in public mode.** JSON object with `guildId`, nonempty `channelIds`, and nonempty `excludedCategoryIds`, each containing Discord IDs. See the public-only compatibility note below. |
| `PORTAL_DEV_LOGIN` | `1` enables the fake-session login, which hands any anonymous caller a session. The portal refuses to boot with it set when `PORTAL_BASE_URL` is `https:` or `NODE_ENV=production`. |
| `BLOSSOM_SERVER` | Attachment re-hosting targets, comma-separated in preference order (e.g. `https://blossom.ditto.pub,https://blossom.primal.net`); each upload falls through to the next on failure. Empty leaves CDN links. |
| `KLIPY_API_KEY` | Resolves Klipy GIF-picker sends to their real GIF via the Items API. Without it they are transcoded from the embed's mp4 (needs ffmpeg). |
| `DIVINE_NAME_SERVER` | Where a member's `username.divine.video` handle is looked up by pubkey. Default `https://names.divine.video`; set it empty to use kind 0 names only. `docker-compose.public.yml` reads this and the next as `PUBLIC_…`. |
| `DIVINE_API_SERVER` | Where a member's avatar and display name are read when the community relays lack their profile, or hold an older one. Default `https://api.divine.video`; set it empty to read only the community relays. |
| `INVITE_BASE_URL` | Cosmetic base for minted invite URLs. |
| `IMPORT_DEFAULT_RELAYS` | Comma-separated relays for imported communities. |
| `PORTAL_ALLOWED_ORIGINS` | Comma-separated origins allowed to drive the API cross-origin with a bearer token. Empty means same-origin only. |

The standalone single-link bridge (`packages/bridge`) is provisioned entirely
from env instead — `BRIDGE_MASTER_SECRET`, `BRIDGE_PRIMARY_KEY`,
`BRIDGE_INVITE_URL`, `DISCORD_TOKEN`, `DISCORD_GUILD_ID`,
`DISCORD_CHANNEL_ID`, `CONCORD_CHANNEL_ID` — and runs with
`docker compose --profile bridge up`.

### Existing bridges and separate public rooms

The ordinary portal and standalone bridge retain their existing behavior:
private Concord channels, authorized Direct Invite key intake, and multiple
guild/community pairings. Existing deployments need no public-pilot variables.
Legacy private imports retain their independent keys, scoped access roles,
owner-only key delivery and explicit per-channel mirroring choices.

Public rooms are an explicit separate deployment using `BRIDGE_MODE=public`.
It requires `BRIDGE_PUBLIC_CHANNELS`, for example with synthetic Discord IDs:

```json
{"guildId":"111111111111111111","channelIds":["222222222222222222"],"excludedCategoryIds":["333333333333333333"]}
```

Public mode permits only configured public Discord text channels in that guild
and public Concord targets. Excluded categories and a category named `tickets`
(case-insensitive) stay excluded even when the bot can see them. Visibility is
checked again before effects and history reads. Both lists remain nonempty.
Missing/invalid public settings fail startup; they never select legacy behavior.
Public-pairing variables without explicit public mode are rejected.

The public Compose file is standalone. Choose a separate project, database,
bot/OAuth credentials, seal/session key, port and origin. Never give it legacy
sealed roots. Keep deployment inputs outside the checkout and Docker build
context. Use a clean checkout at the reviewed release and set
`PUBLIC_SOURCE_SHA` to its full commit SHA. Set `PUBLIC_COMMUNITY_ORGS` to
the approved JSON mapping and `PUBLIC_CAPACITY_CONTRACT_FILE` to an absolute
path readable by UID 10001 containing the reviewed contract for that source
and platform. Do not override the image's source identity.

For an authorized installation, supply all Compose variables (including a
separate URL-encoded `PUBLIC_PRODUCER_PASSWORD`) and start only the database
with `docker compose -p <separate-project> -f docker-compose.public.yml up -d public-postgres`.
Use an administrative connection to provision the unprivileged
`bridge_producer` login with the corresponding raw password. Apply both
migration sets, grant bridge table and sequence access, and register only its
approved producer scopes as described in the [capacity runbook](docs/moderation-runbook.md#durable-public-capacity).
Verify this login before starting the portal with
`docker compose -p <separate-project> -f docker-compose.public.yml up --build public-portal`.
Startup checks the bridge migration ledger only. The producer-login check
in the runbook verifies the moderation view, scope and capacity state. Follow
the same cutover procedure for upgrades. The Compose file does not provision
a worker, relay or capacity evidence.

The existing Armada popup integration continues using its existing portal;
OAuth/claim payloads are unchanged. Stopping the separate public deployment is
its rollback, without cutting over existing bridges.

Optional public `BRIDGE_MASTER_SECRET` and `BRIDGE_COMMUNITY_ID` must be supplied
together and match the moderation worker's provisioned community/guild pairing.
Existing legacy puppet identities are preserved; this is not a key rotation.
Actual deployment, credentials, enrollment and public pilot acceptance remain
separately authorized operations. See [the moderation runbook](docs/moderation-runbook.md).

## What the database holds

Everything sensitive in Postgres is either sealed under `PORTAL_SEAL_KEY`
(AES-256-GCM) or stored as a one-way digest, so a database-only leak — a
backup, a replica, a dump, a console someone over-shared — yields nothing
spendable.

- **Sealed:** per-bridge key material (invite, primary nsec, puppet master
  secret), an imported community's owner key, and the Discord OAuth bearer
  inside a session.
- **Digested:** session ids (SHA-256), a bearer credential that exists in full
  only in the browser holding it.
- **Never stored:** the Discord bot token, which comes from the environment,
  and webhook credentials, which are created at runtime and cached in memory.

This is defense in depth, not a boundary: the key lives in the same
environment as the process, so anything that executes code there gets both.
It bounds database exposure specifically. Rotating the key invalidates sealed
material — every bridge included — so treat it as permanent.

## Diagnostics

`scripts/probe-channel.ts` resolves a bridge's community from its sealed
invite, folds the control plane, and reads the bridged channel from each relay
separately — which is how a per-relay delivery gap becomes visible at all,
since the pool view merges them.

```sh
PORTAL_SEAL_KEY=… DATABASE_URL=… bun run scripts/probe-channel.ts <bridge-id-prefix>
```

## References

- Concord protocol specs: https://github.com/concord-protocol/concord
- Armada client: nostr://soapbox.pub/relay.ngit.dev/armada

## License

[AGPL-3.0](LICENSE)
