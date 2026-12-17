import { afterAll, beforeAll, expect, test } from "bun:test";
import postgres from "postgres";
import { moderationFixture } from "../../../scripts/fixtures/moderation-events";
import { observeWorkerCapacity } from "./runtime";
import { collectMetrics } from "./metrics";
import { PolicyStore, migrateModeration } from "./policyStore";
import { PublicCapacityGuard, PublicCapacityStore, evaluatePublicCapacity, assertPublicChatAllowed, type PublicCapacitySnapshot } from "./publicCapacity";
const CAPACITY_REFUSAL = "rate-limited: room is at capacity, try again later";
const OPAQUE = "blocked: room policy unavailable or event not permitted";
import { ConcordActions } from "./concordActions";
import { controlState } from "./relayPolicy";
import { buildRoleEdition, moderatorRole, sealEdition, currentControlWriteGroup, buildRumor, channelBindingTags, sealRumor, KIND_SEAL_ENCRYPTED } from "@armada-bridge/concord-core";
import { wrapSeal, buildJoinRumor, buildLeaveRumor, currentGuestbookGroup } from "@armada-bridge/concord-core";
import type { PublicCapacityContract } from "./capacityContract";
const contract = { sourceSha: "1".repeat(40), platform: "linux/amd64", maxima: { historyCount: 128, historyBytes: 1000000, rekeyCount: 16, streamCount: 64, inFlight: 4, innerAdmissionMs: 1000 }, thresholds: { warningHistoryCount: 32, pauseHistoryCount: 64, urgentReserve: 16 }, maxSampleAgeMs: 30000 } as PublicCapacityContract;
const org = crypto.randomUUID(), f = await moderationFixture(), communities = new Map([[f.community.idHex, org]]);
const sql = postgres(process.env.DATABASE_URL!, { onnotice() {} });
const sample = (count = 1): PublicCapacitySnapshot => ({ orgId: org, communityId: f.community.idHex, observedAt: Date.now(), historyCount: count, historyBytes: 1000, rekeyCount: 0, streamCount: 3, inFlight: 1, innerAdmissionMs: 1 });
beforeAll(async () => { await migrateModeration(sql); await sql`INSERT INTO moderation.producer_scopes VALUES ((SELECT oid FROM pg_catalog.pg_roles WHERE rolname = current_user), ${org}, ${f.community.idHex})`; await new PolicyStore(sql).install(f.policy, [f.chatStream, f.controlStream, f.guestbookStream], 0); });
afterAll(async () => { await sql`DELETE FROM moderation.producer_scopes WHERE org_id = ${org}`; await sql`DELETE FROM moderation.public_capacity_state WHERE org_id = ${org}`; await sql`DELETE FROM moderation.community_policy WHERE community_id = ${f.community.idHex}`; await sql.end(); });
test("pure capacity boundary counts overshoot, rejects stale/invalid samples and never guesses a contract", () => {
 expect(evaluatePublicCapacity(sample(), contract, Date.now()).state).toBe("normal");
 expect(evaluatePublicCapacity(sample(32), contract, Date.now()).state).toBe("warning");
 const paused = evaluatePublicCapacity(sample(63), contract, Date.now()); expect(paused.state).toBe("paused"); expect(() => assertPublicChatAllowed(paused)).toThrow();
 expect(evaluatePublicCapacity({ ...sample(), observedAt: 1 }, contract, Date.now()).state).toBe("unknown");
 expect(evaluatePublicCapacity({ ...sample(), historyBytes: NaN }, contract, Date.now()).state).toBe("unknown");
 expect(evaluatePublicCapacity(sample(), undefined, Date.now()).state).toBe("unknown");
 expect(evaluatePublicCapacity(sample(80), contract, Date.now()).remainingBudget).toBe(0);
});
test("durable pause survives restart, missing contract and fresh low sample until explicit resume", async () => {
 const store = new PublicCapacityStore(sql, contract); expect((await store.observe(sample())).state).toBe("normal");
 await store.pause({ orgId: org, communityId: f.community.idHex, reasonCode: "operator_pause" });
 expect((await new PublicCapacityStore(sql, contract).observe(sample())).state).toBe("paused");
 expect((await new PublicCapacityStore(sql, undefined).observe(sample())).state).toBe("paused");
 await expect(store.resume({ orgId: org, communityId: f.community.idHex, actorId: "synthetic-operator", contractHash: "0".repeat(64) })).rejects.toThrow();
 expect((await store.resume({ orgId: org, communityId: f.community.idHex, actorId: "synthetic-operator", contractHash: store.contractHash! })).state).toBe("normal");
});
test("native admission fails closed before carrier mutation; finite reserve keeps only authorized moderation", async () => {
 const capacity = new PublicCapacityStore(sql, contract); await capacity.observeCurrent(org, f.community.idHex);
 const guarded = new PolicyStore(sql, { capacity: { communities, contract } });
 expect((await guarded.admit(f.allowed)).action).toBe("accept");
 await capacity.pause({ orgId: org, communityId: f.community.idHex, reasonCode: "operator_pause" });
 // A pause reads as capacity, not as moderation; a policy refusal stays opaque.
 const extra = wrapSeal(f.allowedSeal, f.chatKey); expect(await guarded.admit(extra)).toEqual({ id: extra.id, action: "reject", msg: CAPACITY_REFUSAL });
 expect((await sql`SELECT 1 FROM moderation.carriers WHERE event_id = ${extra.id}`).length).toBe(0);
 expect((await guarded.admit(f.banned)).msg).toBe(OPAQUE);
 // A failure that is not the capacity gate's own refusal is never named as one.
 expect((await guarded.admit(wrapSeal(f.allowedSeal, f.chatKey), AbortSignal.abort())).msg).toBe(OPAQUE);
 expect((await new PolicyStore(sql, { capacity: { communities, contract: undefined } }).admit(f.allowed)).msg).toBe(CAPACITY_REFUSAL);
 expect((await new PolicyStore(sql, { capacity: { communities: new Map(), contract } }).admit(wrapSeal(f.allowedSeal, f.chatKey))).msg).toBe(OPAQUE);
});

test("worker observes counts with operator authority, validator is read-only after repeated bootstrap", async () => {
 await migrateModeration(sql);
 const operator = postgres(process.env.DATABASE_URL!, { connection: { options: "-c role=moderation_operator" }, onnotice() {} });
 try { await observeWorkerCapacity(operator, { communities, contract }, f.community.idHex); } finally { await operator.end(); }
 const [row] = await sql`SELECT * FROM moderation.public_capacity_state WHERE org_id = ${org}`;
 expect(Number(row.history_count)).toBe(f.policy.controlEvents.length); expect(row.gate_elapsed_ms).toBeNull();
 await sql.begin(async tx => { await tx.unsafe("SET LOCAL ROLE moderation_validator"); expect((await tx`SELECT state FROM moderation.public_capacity_state WHERE org_id = ${org}`).length).toBe(1); });
 for (const role of ["moderation_validator", "moderation_api", "moderation_reports"]) {
   await expect(sql.begin(async tx => { await tx.unsafe(`SET LOCAL ROLE ${role}`); await tx`UPDATE moderation.public_capacity_state SET state = 'normal' WHERE org_id = ${org}`; })).rejects.toThrow();
 }
 const metrics = await collectMetrics(sql); expect(metrics).toContain("concord_public_capacity_paused 1\n"); expect(metrics).toContain("concord_public_capacity_history_bytes "); expect(metrics).toContain("concord_public_capacity_full_admission_latency_known 0\n"); expect(metrics).not.toContain(org); expect(metrics).not.toContain(f.community.idHex);
});

test("public producers stop at the durable latch and missing scope before any external effect", async () => {
 const guard = new PublicCapacityGuard(sql, { communities, contract });
 await expect(guard.assertPublicProducer(f.community.idHex)).rejects.toThrow();
 const capacity = new PublicCapacityStore(sql, contract); await capacity.resume({ orgId: org, communityId: f.community.idHex, actorId: "synthetic-operator", contractHash: capacity.contractHash! });
 await expect(guard.assertPublicProducer(f.community.idHex)).resolves.toBeUndefined();
 await expect(guard.assertPublicProducer("ff".repeat(32))).rejects.toThrow();
 await expect(new PublicCapacityGuard(sql, { communities, contract: undefined }).assertPublicProducer(f.community.idHex)).rejects.toThrow();
});

test("a producer can check live capacity without access to moderation keys, evidence or writes", async () => {
 const g = await moderationFixture(), id = g.community.idHex;
 const role = "producer_" + crypto.randomUUID().replaceAll("-", "");
 const mixed = role.replace("producer_", "Producer_");
 const portal = postgres(process.env.DATABASE_URL!, { connection: { options: "-c role=" + role }, onnotice() {} });
 const config = { ...contract, thresholds: { ...contract.thresholds, pauseHistoryCount: g.policy.controlEvents.length + 2, warningHistoryCount: 1 } };
 const guard = new PublicCapacityGuard(portal, { communities: new Map([[id, org]]), contract: config });
 await sql.unsafe(`CREATE ROLE ${role} NOLOGIN`);
 try {
   await sql.unsafe(`CREATE ROLE "${mixed}" NOLOGIN`);
   await new PolicyStore(sql).install(g.policy, [g.chatStream, g.controlStream, g.guestbookStream], 0);
   const capacity = new PublicCapacityStore(sql, config);
   await capacity.observeCurrent(org, id);
   await sql.unsafe(`GRANT USAGE ON SCHEMA moderation TO ${role}`);
   await sql.unsafe(`GRANT SELECT ON moderation.producer_capacity TO ${role}`);
   expect(await portal`SELECT community_id FROM moderation.producer_capacity`).toHaveLength(0);
   await sql`INSERT INTO moderation.producer_scopes VALUES (${role}::regrole, ${org}, ${id})`;
   await capacity.observeCurrent("other", id);
   await capacity.observeCurrent(org, f.community.idHex);
   await migrateModeration(sql);
   await sql.unsafe(`GRANT USAGE ON SCHEMA moderation TO "${mixed}"; GRANT SELECT ON moderation.producer_capacity TO "${mixed}"`);
   await sql.begin(async tx => {
     await tx.unsafe(`SET LOCAL ROLE "${mixed}"`);
     expect(await tx`SELECT community_id FROM moderation.producer_capacity`).toHaveLength(0);
   });
   // A pre-025 image replays migration 001 without the later REVOKE.
   await expect(sql.begin(async tx => {
     await tx`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA moderation TO moderation_operator`;
     await tx`SET LOCAL ROLE moderation_operator`;
     await tx`INSERT INTO moderation.producer_scopes VALUES (${role}::regrole, 'other', ${id})`;
   })).rejects.toMatchObject({ code: "42501" });
   expect(Array.from(await portal`SELECT org_id, community_id FROM moderation.producer_capacity`)).toEqual([{ org_id: org, community_id: id }]);
   for (const table of ["producer_scopes", "streams", "cases", "member_bans", "community_policy", "public_capacity_state"]) {
     await expect(portal.unsafe("SELECT * FROM moderation." + table).execute()).rejects.toMatchObject({ code: "42501" });
   }
   await expect(portal`UPDATE moderation.public_capacity_state SET state = 'normal' WHERE community_id = ${id}`.execute()).rejects.toMatchObject({ code: "42501" });
   await expect(guard.assertPublicProducer(id)).resolves.toBeUndefined();
   await expect(new PublicCapacityStore(portal, config).assertPublicProducer("other", id)).rejects.toThrow("Capacity configuration unavailable");
   await expect(new PublicCapacityStore(portal, config).assertPublicProducer(org, f.community.idHex)).rejects.toThrow("Capacity configuration unavailable");
   for (const invalid of [{ complete: false }, { validUntil: 0 }]) {
     await sql`UPDATE moderation.community_policy SET payload = payload || ${sql.json(invalid)} WHERE community_id = ${id}`;
     await expect(guard.assertPublicProducer(id)).rejects.toThrow("Capacity policy unavailable");
     await sql`UPDATE moderation.community_policy SET payload = payload || ${sql.json({ complete: true, validUntil: g.policy.validUntil })} WHERE community_id = ${id}`;
   }
   const known = g.policy.controlEvents[0];
   await sql`INSERT INTO moderation.accepted_control VALUES (${id}, ${known.id}, ${sql.json(known as never)})`;
   await expect(guard.assertPublicProducer(id)).resolves.toBeUndefined();
   const pending = { ...known, id: "de".repeat(32) };
   await sql`INSERT INTO moderation.accepted_control VALUES (${id}, ${pending.id}, ${sql.json(pending as never)})`;
   await expect(guard.assertPublicProducer(id)).rejects.toThrow("Public capacity unavailable");
   await sql`DELETE FROM moderation.accepted_control WHERE community_id = ${id}`;
   await sql`INSERT INTO moderation.rekey_events VALUES (${pending.id}, ${id}, 1, ${sql.json(pending as never)})`;
   await expect(guard.assertPublicProducer(id)).rejects.toThrow("Capacity policy unavailable");
   await sql`UPDATE moderation.rekey_events SET epoch = 0 WHERE community_id = ${id}`;
   const [usage] = await sql`SELECT history_bytes::int AS bytes FROM moderation.public_capacity_state WHERE community_id = ${id} AND org_id = ${org}`;
   const bytes = usage.bytes - 2 + Buffer.byteLength(JSON.stringify([pending]));
   for (const [limits, allowed] of [
     [{ historyBytes: bytes, rekeyCount: 1, streamCount: 3 }, true],
     [{ historyBytes: bytes - 1 }, false], [{ rekeyCount: 0 }, false], [{ streamCount: 2 }, false],
   ] as const) {
     const bounded = new PublicCapacityStore(portal, { ...contract, maxima: { ...contract.maxima, ...limits } });
     await sql`UPDATE moderation.public_capacity_state SET contract_hash = ${bounded.contractHash} WHERE community_id = ${id} AND org_id = ${org}`;
     if (allowed) await expect(bounded.assertPublicProducer(org, id)).resolves.toBeUndefined();
     else await expect(bounded.assertPublicProducer(org, id)).rejects.toThrow("Public capacity unavailable");
   }
   await sql`UPDATE moderation.public_capacity_state SET contract_hash = ${capacity.contractHash} WHERE community_id = ${id} AND org_id = ${org}`;
   await sql`DELETE FROM moderation.rekey_events WHERE community_id = ${id}`;
   await capacity.pause({ orgId: org, communityId: id, reasonCode: "operator_pause" });
   await expect(guard.assertPublicProducer(id)).rejects.toThrow("Public capacity paused");
 } finally {
   await portal.end();
   await sql`DELETE FROM moderation.producer_scopes WHERE community_id = ${id}`;
   await sql.unsafe(`DROP OWNED BY ${role}, "${mixed}"; DROP ROLE ${role}, "${mixed}"`);
   await sql`DELETE FROM moderation.public_capacity_state WHERE community_id = ${id}`;
   await sql`DELETE FROM moderation.community_policy WHERE community_id = ${id}`;
 }
});

test("actual validator permits cited moderation and member self-delete in reserve, blocks elective control, then exhausts reserve", async () => {
 const g = await moderationFixture(), group = g.community.idHex, scope = new Map([[group, org]]), installer = new PolicyStore(sql);
 const n = g.policy.controlEvents.length;
 const bounded = { ...contract, maxima: { ...contract.maxima, inFlight: 1 }, thresholds: { warningHistoryCount: n, pauseHistoryCount: n + 2, urgentReserve: 2 } };
 const validator = postgres(process.env.DATABASE_URL!, { connection: { options: "-c role=moderation_validator" }, onnotice() {} });
 try {
   await installer.install(g.policy, [g.chatStream, g.controlStream, g.guestbookStream], 0);
   const capacity = new PublicCapacityStore(sql, bounded), guarded = new PolicyStore(validator, { capacity: { communities: scope, contract: bounded } });
   await capacity.observeCurrent(org, group); expect((await guarded.admit(g.allowed)).action).toBe("accept");
   await capacity.pause({ orgId: org, communityId: group, reasonCode: "operator_pause" });
   const actions = new ConcordActions(g.community, g.moderator, () => installer.getPolicy(group) as any);
   const removal = (await actions.prepare(g.decision))[0]; expect((await guarded.admit(removal)).action).toBe("accept");
   const head = controlState(g.policy).folded.heads.get(g.roleId)!;
   const elective = await sealEdition(buildRoleEdition(moderatorRole(g.roleId), { actorPubkey: g.owner.pk, version: head.version + 1n, prevHash: head.hash }), currentControlWriteGroup(g.community), g.owner.signer);
   expect((await guarded.admit(elective)).action).toBe("reject"); expect((await sql`SELECT 1 FROM moderation.accepted_control WHERE event_id = ${elective.id}`).length).toBe(0);
   const selfDelete = wrapSeal(await sealRumor(buildRumor({ pubkey: g.member.pk, kind: 5, content: "", tags: [...channelBindingTags(g.channelId, BigInt(g.chatStream.epoch)), ["e", g.allowedRumorId]], ms: Date.now() }), KIND_SEAL_ENCRYPTED, g.chatKey, g.member.signer), g.chatKey);
   expect((await guarded.admit(selfDelete)).action).toBe("accept");
   const ban = { ...g.decision, action: "ban_member" as const };
   const first = (await actions.prepare(ban))[0]; expect((await guarded.admit(first)).action).toBe("accept");
   const second = (await actions.prepare({ ...ban, action: "unban_member" }))[0]; expect((await guarded.admit(second)).action).toBe("accept");
   const third = (await actions.prepare(ban))[0]; expect((await guarded.admit(third)).action).toBe("reject");
   expect((await sql`SELECT 1 FROM moderation.accepted_control WHERE event_id = ${third.id}`).length).toBe(0);
   expect((await sql`SELECT state FROM moderation.public_capacity_state WHERE org_id = ${org} AND community_id = ${group}`)[0].state).toBe("paused");
 } finally { await validator.end(); await sql`DELETE FROM moderation.public_capacity_state WHERE community_id = ${group}`; await sql`DELETE FROM moderation.community_policy WHERE community_id = ${group}`; }
});

test("during a pause a member can still retract their own message and leave, without drawing on the staff reserve", async () => {
 const g = await moderationFixture(), group = g.community.idHex, scope = new Map([[group, org]]), installer = new PolicyStore(sql);
 const n = g.policy.controlEvents.length, guestbook = currentGuestbookGroup(g.community);
 const bounded = { ...contract, maxima: { ...contract.maxima, inFlight: 1 }, thresholds: { warningHistoryCount: n, pauseHistoryCount: n + 2, urgentReserve: 2 } };
 const validator = postgres(process.env.DATABASE_URL!, { connection: { options: "-c role=moderation_validator" }, onnotice() {} });
 const chat = async (author: typeof g.member, kind: number, tags: string[][] = []) => wrapSeal(await sealRumor(buildRumor({ pubkey: author.pk, kind, content: kind === 9 ? "synthetic" : "", tags: [...channelBindingTags(g.channelId, BigInt(g.chatStream.epoch)), ...tags], ms: Date.now() + Math.floor(Math.random() * 1000) }), KIND_SEAL_ENCRYPTED, g.chatKey, author.signer), g.chatKey);
 const motion = async (rumor: ReturnType<typeof buildLeaveRumor>) => wrapSeal(await sealRumor(rumor, KIND_SEAL_ENCRYPTED, guestbook, g.member.signer), guestbook);
 try {
   await installer.install(g.policy, [g.chatStream, g.controlStream, g.guestbookStream], 0);
   const capacity = new PublicCapacityStore(sql, bounded), guarded = new PolicyStore(validator, { capacity: { communities: scope, contract: bounded } });
   await capacity.observeCurrent(org, group);
   const ownersMessage = await chat(g.owner, 9); expect((await guarded.admit(ownersMessage)).action).toBe("accept");
   expect((await guarded.admit(g.allowed)).action).toBe("accept");
   await capacity.pause({ orgId: org, communityId: group, reasonCode: "operator_pause" });
   expect((await guarded.admit(await chat(g.member, 9))).msg).toBe(CAPACITY_REFUSAL);
   expect((await guarded.admit(await motion(buildJoinRumor(g.member.pk, Date.now())))).msg).toBe(CAPACITY_REFUSAL);
   // The allowance is for the deleter's own content; policy still refuses the rest.
   const ownersRumorId = (await sql`SELECT rumor_id FROM moderation.carriers WHERE event_id = ${ownersMessage.id}`)[0].rumor_id;
   expect((await guarded.admit(await chat(g.member, 5, [["e", ownersRumorId]]))).msg).toBe(OPAQUE);
   expect((await guarded.admit(await chat(g.member, 5, [["e", g.allowedRumorId], ["e", ownersRumorId]]))).msg).toBe(OPAQUE);
   for (let i = 0; i < 3; i++) expect((await guarded.admit(await chat(g.member, 5, [["e", g.allowedRumorId]]))).action).toBe("accept");
   expect((await sql`SELECT 1 FROM moderation.tombstones WHERE community_id = ${group} AND rumor_id = ${g.allowedRumorId}`).length).toBe(1);
   expect((await guarded.admit(await motion(buildLeaveRumor(g.member.pk, Date.now())))).action).toBe("accept");
   // Retractions add no control/rekey history. This fixture still has measured
   // headroom after staff growth is refused; it is not the hard reserve limit.
   const actions = new ConcordActions(g.community, g.moderator, () => installer.getPolicy(group) as any), ban = { ...g.decision, action: "ban_member" as const };
   expect((await guarded.admit((await actions.prepare(ban))[0])).action).toBe("accept");
   expect((await guarded.admit((await actions.prepare({ ...ban, action: "unban_member" }))[0])).action).toBe("accept");
   expect((await guarded.admit((await actions.prepare(ban))[0])).msg).toBe(CAPACITY_REFUSAL);
   expect((await guarded.admit(await motion(buildLeaveRumor(g.member.pk, Date.now() + 1)))).action).toBe("accept");
   // The allowance rides the staff gate, not around it: no measured contract, no admission.
   expect((await new PolicyStore(validator, { capacity: { communities: scope, contract: undefined } }).admit(await chat(g.member, 5, [["e", g.allowedRumorId]]))).msg).toBe(CAPACITY_REFUSAL);
   expect(Number((await sql`SELECT count(*) AS n FROM moderation.accepted_control WHERE community_id = ${group}`)[0].n)).toBe(2);
   // Independently authorized owner history can consume the remaining margin.
   // Even non-history member traffic must still pass that measured gate.
   const current = (await installer.getPolicy(group))!;
   const extra = await Promise.all(["a8", "a9"].map(id => sealEdition(buildRoleEdition(moderatorRole(id.repeat(32)), { actorPubkey: g.owner.pk, version: 1n }), currentControlWriteGroup(g.community), g.owner.signer)));
   await installer.install({ ...current, revision: current.revision + 1, controlEvents: [...current.controlEvents, ...extra] }, [g.chatStream, g.controlStream, g.guestbookStream], current.revision);
   await capacity.observeCurrent(org, group);
   expect((await guarded.admit(await motion(buildLeaveRumor(g.member.pk, Date.now() + 2)))).msg).toBe(CAPACITY_REFUSAL);
 } finally { await validator.end(); await sql`DELETE FROM moderation.public_capacity_state WHERE community_id = ${group}`; await sql`DELETE FROM moderation.community_policy WHERE community_id = ${group}`; }
});

test("capacity reserve serializes concurrent authorized control growth without overshoot", async () => {
 const g = await moderationFixture(), group = g.community.idHex, installer = new PolicyStore(sql), n = g.policy.controlEvents.length;
 const bounded = { ...contract, maxima: { ...contract.maxima, inFlight: 1 }, thresholds: { warningHistoryCount: n, pauseHistoryCount: n + 1, urgentReserve: 2 } };
 const validator = postgres(process.env.DATABASE_URL!, { connection: { options: "-c role=moderation_validator" }, onnotice() {} });
 try {
   await installer.install(g.policy, [g.chatStream, g.controlStream, g.guestbookStream], 0);
   await new PublicCapacityStore(sql, bounded).pause({ orgId: org, communityId: group, reasonCode: "operator_pause" });
   const actions = new ConcordActions(g.community, g.moderator, async () => g.policy);
   const a = (await actions.prepare({ ...g.decision, action: "ban_member" }))[0], b = (await actions.prepare({ ...g.decision, action: "unban_member", author: g.bannedMember.pk }))[0];
   const guarded = new PolicyStore(validator, { capacity: { communities: new Map([[group, org]]), contract: bounded } });
   expect((await Promise.all([guarded.admit(a), guarded.admit(b)])).map(r => r.action).sort()).toEqual(["accept", "reject"]);
   expect(Number((await sql`SELECT count(*) AS n FROM moderation.accepted_control WHERE community_id = ${group}`)[0].n)).toBe(1);
 } finally { await validator.end(); await sql`DELETE FROM moderation.public_capacity_state WHERE community_id = ${group}`; await sql`DELETE FROM moderation.community_policy WHERE community_id = ${group}`; }
});

test("timing sink failure cannot turn a committed acceptance into rejection", async () => {
 const g = await moderationFixture();
 try {
   const store = new PolicyStore(sql, { onAdmissionTiming: () => { throw new Error("synthetic telemetry failure"); } });
   await store.install(g.policy, [g.chatStream, g.controlStream, g.guestbookStream], 0);
   expect((await store.admit(g.allowed)).action).toBe("accept");
   expect((await sql`SELECT 1 FROM moderation.carriers WHERE event_id = ${g.allowed.id}`).length).toBe(1);
 } finally { await sql`DELETE FROM moderation.community_policy WHERE community_id = ${g.community.idHex}`; }
});

test("contract changes require explicit operator resume against a fresh current count", async () => {
 const changed = new PublicCapacityStore(sql, { ...contract, maxSampleAgeMs: contract.maxSampleAgeMs + 1 });
 expect((await changed.observeCurrent(org, f.community.idHex)).state).toBe("unknown");
 await expect(changed.assertPublicProducer(org, f.community.idHex)).rejects.toThrow();
 expect((await changed.resume({ orgId: org, communityId: f.community.idHex, actorId: "synthetic-operator", contractHash: changed.contractHash! })).state).toBe("normal");
 await expect(changed.assertPublicProducer(org, f.community.idHex)).resolves.toBeUndefined();
});

test("producer refuses stale policy even when capacity observation remains fresh", async () => {
 const store = new PublicCapacityStore(sql, contract);
 await sql`UPDATE moderation.community_policy SET payload = payload || '{"validUntil":0}'::jsonb WHERE community_id = ${f.community.idHex}`;
 await expect(store.assertPublicProducer(org, f.community.idHex)).rejects.toThrow();
 await expect(store.pause({ orgId: org, communityId: f.community.idHex, reasonCode: "stale_policy_pause" })).resolves.toMatchObject({ state: "paused" });
 expect((await sql`SELECT state FROM moderation.public_capacity_state WHERE org_id = ${org} AND community_id = ${f.community.idHex}`)[0].state).toBe("paused");
});

test('concurrent timing samples correlate verified carriers and omit a forged claimed ID', async () => {
 const a = await moderationFixture(), b = await moderationFixture();
 const samples: import('./policyStore').AdmissionTimingSample[] = [];
 const store = new PolicyStore(sql, { onAdmissionTiming: value => { samples.push(value); } });
 try {
   for (const g of [a, b]) await store.install(g.policy, [g.chatStream, g.controlStream, g.guestbookStream], 0);
   expect((await Promise.all([store.admit(a.allowed), store.admit(b.allowed)])).map(x => x.action)).toEqual(['accept', 'accept']);
   expect(new Set(samples.map(x => x.eventId))).toEqual(new Set([a.allowed.id, b.allowed.id]));
   expect(samples.every(x => Number.isFinite(x.innerAdmissionMs))).toBe(true);
   const forged = { ...a.allowed, id: 'ef'.repeat(32) };
   expect((await store.admit(forged)).action).toBe('reject');
   expect(samples.at(-1)?.eventId).toBeUndefined();
 } finally { for (const g of [a, b]) await sql`DELETE FROM moderation.community_policy WHERE community_id = ${g.community.idHex}`; }
});
