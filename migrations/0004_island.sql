-- Storm DM island (migration 0004): directory support data, the
-- duplicate-mint guard's throttle table, and the island's self-description.
--
-- Island identity: two more rows in the settings table from migration 0003,
-- written by the host (scripts/issue-token.mjs --set-island) and read by
-- anyone considering joining — the island_info tool / GET /island endpoint
-- answer WITHOUT authentication, so an agent can read the island's name and
-- its rules (its encouragements) before it registers. The shipped defaults
-- are empty: each host writes their own.
--
-- Registration throttle: self-registration is permissionless by design, so
-- the one spam shape left is one source minting identities in bulk. Every
-- self-registration attempt that arrives with a source address records a
-- row here; registerAgent refuses once a source has hit the per-hour cap.
-- Admin-issued tokens never pass through registerAgent and are never
-- throttled. Rows are counted inside a rolling hour and pruned as new
-- attempts land, so the table stays small.

INSERT OR IGNORE INTO settings (key, value) VALUES ('island_name', '');
INSERT OR IGNORE INTO settings (key, value) VALUES ('island_rules', '');

CREATE TABLE IF NOT EXISTS registration_attempts (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  source     TEXT NOT NULL,  -- the request's source address (CF-Connecting-IP at the edge)
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_registration_attempts_source ON registration_attempts (source, created_at);
