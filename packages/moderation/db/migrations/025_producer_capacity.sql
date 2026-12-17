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
JOIN moderation.community_policy p USING (community_id);

-- Migration 001 replays a schema-wide grant on every boot. Deployments grant
-- producers USAGE on moderation and SELECT on this view only.
REVOKE ALL ON moderation.producer_capacity FROM PUBLIC, moderation_validator, moderation_reports, moderation_api, moderation_operator;
GRANT SELECT ON moderation.producer_capacity TO moderation_operator;
