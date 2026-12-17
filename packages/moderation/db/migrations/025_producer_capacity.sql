-- Bind grants to role identity. A new login reusing an old name must not
-- inherit scope, and a worker must not be able to add a producer grant.
CREATE TABLE IF NOT EXISTS moderation.producer_scopes (
  producer regrole NOT NULL,
  org_id text NOT NULL CHECK (org_id <> ''),
  community_id text NOT NULL CHECK (community_id ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY (producer, org_id, community_id)
);
-- Older migrators replay 001's blanket DML grant without this REVOKE.
-- Default-deny RLS keeps scopes owner-only through that rollback. The view
-- reads as the table owner and filters by the caller's exact role OID.
ALTER TABLE moderation.producer_scopes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON moderation.producer_scopes FROM PUBLIC, moderation_validator, moderation_reports, moderation_api, moderation_operator;

-- A bridge producer needs a current count, including events accepted since
-- the last observation. Keep read keys, policy membership and reports out of
-- its login. Return only encrypted wrappers for byte-exact JSON.stringify
-- accounting: jsonb::text adds whitespace and would change the limit.
CREATE OR REPLACE VIEW moderation.producer_capacity WITH (security_barrier = true) AS
SELECT c.org_id, c.community_id, c.state, c.contract_hash, c.observed_at,
       p.payload->'complete' AS complete, p.payload->'validUntil' AS valid_until,
       p.payload->'controlEvents' AS controls,
       (SELECT jsonb_agg(a.event) FROM (
          SELECT event FROM moderation.accepted_control WHERE community_id = c.community_id LIMIT 4097
       ) a) AS accepted,
       (SELECT jsonb_agg(r.event) FROM (
          SELECT event FROM moderation.rekey_events WHERE community_id = c.community_id LIMIT 4097
       ) r) AS rekeys,
       EXISTS (SELECT FROM moderation.rekey_events WHERE community_id = c.community_id
               AND epoch > COALESCE(p.payload->>'rootEpoch', '0')::numeric) AS rekey_pending,
       (SELECT count(*)::int FROM moderation.streams WHERE community_id = c.community_id) AS stream_count
FROM moderation.public_capacity_state c
JOIN moderation.community_policy p USING (community_id)
JOIN moderation.producer_scopes s USING (org_id, community_id)
WHERE s.producer = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = current_user);

-- Migration 001 replays a schema-wide grant on every boot. Deployments grant
-- producers USAGE on moderation and SELECT on this view only.
REVOKE ALL ON moderation.producer_capacity FROM PUBLIC, moderation_validator, moderation_reports, moderation_api, moderation_operator;
