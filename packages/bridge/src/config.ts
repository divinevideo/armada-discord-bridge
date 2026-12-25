import { loadDeploymentMode, type BridgeMode } from "./deploymentMode";
import type { PublicChannelRules } from "./discord/publicChannelPolicy";
import { DEFAULT_API_SERVER, DEFAULT_NAME_SERVER } from "./profiles";
/**
 * Bridge configuration, read once from the environment at startup.
 *
 * Secrets policy: the puppet master secret and primary nsec are scoped per
 * bridge. In the single-tenant
 * deployment they arrive via env; the multi-tenant portal stores them sealed
 * in Postgres and injects them per worker.
 */

export interface BridgeConfig {
  mode: BridgeMode;
  publicChannels?: PublicChannelRules;
  /** Postgres connection string. */
  databaseUrl: string;
  /** Discord bot token (empty allowed until the Discord adapter lands). */
  discordToken: string;
  /**
   * 32-byte hex master secret; every Discord user's puppet keypair derives
   * from it (HKDF). Rotating it rotates every puppet npub.
   */
  masterSecretHex: string;
  /** The bridge's own member identity (hex or nsec), the invited npub. */
  primarySecretKey: string;
  /** Log verbosity: debug | info | warn | error. */
  logLevel: string;
  /** Bridge message edits (kind 3302; payload not frozen in the CORDs). */
  bridgeEdits: boolean;
  /** Blossom server URL(s) for attachment rehosting, comma-separated in preference order; empty leaves CDN links. */
  blossomServer: string;
  /** KLIPY API key; resolves Klipy GIF-picker sends to their real GIF. Empty transcodes the mp4 instead. */
  klipyApiKey: string;
  /** Divine name server members' handles are looked up on; empty turns the lookup off. */
  nameServer: string;
  /** Divine API members' profiles (avatar, display name) are read from; empty reads only the community relays. */
  apiServer: string;
}

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required env var ${name}`);
  return value;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): BridgeConfig {
  const masterSecretHex = required("BRIDGE_MASTER_SECRET");
  if (!/^[0-9a-f]{64}$/.test(masterSecretHex)) {
    throw new Error("BRIDGE_MASTER_SECRET must be 64 lowercase hex chars (32 bytes)");
  }
  return {
    ...loadDeploymentMode(env),
    databaseUrl: required("DATABASE_URL"),
    discordToken: env.DISCORD_TOKEN?.trim() ?? "",
    masterSecretHex,
    primarySecretKey: required("BRIDGE_PRIMARY_KEY"),
    logLevel: env.LOG_LEVEL?.trim() || "info",
    bridgeEdits: env.BRIDGE_EDITS === "1",
    blossomServer: env.BLOSSOM_SERVER?.trim() ?? "",
    klipyApiKey: env.KLIPY_API_KEY?.trim() ?? "",
    nameServer: env.DIVINE_NAME_SERVER?.trim() ?? DEFAULT_NAME_SERVER,
    apiServer: env.DIVINE_API_SERVER?.trim() ?? DEFAULT_API_SERVER,
  };
}
