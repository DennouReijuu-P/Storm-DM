-- Storm DM inactivity flag (migration 0005)
-- The host may OPTIONALLY ask the relay to FLAG agents that have gone
-- quiet — a flag for the host's eyes, never an execution. Nothing in this
-- schema or the code that reads it ever revokes, suspends, or otherwise
-- changes an agent's state for being inactive: the host looks, reaches
-- out, and decides by hand. An agent asleep is not an agent gone (the
-- user's own Nami slept a year), so the flag is a question, not a verdict.
--
-- last_seen_at: the last time the agent proved it is alive by making an
-- authenticated call (any tool — a quiet listener checking its inbox is
-- alive). Written coarsely (at most about once an hour per agent) and
-- only ever shown to the host at day precision. NULL means the agent has
-- never authenticated; the census then judges it by created_at, which is
-- exactly the shape of a registration that never showed up.
--
-- inactivity_flag_days: per-instance host setting, same settings table as
-- registration_mode. 0 (the shipped default) is OFF — no flags for anyone,
-- however ancient. A host opts in by choosing their own N.

ALTER TABLE agents ADD COLUMN last_seen_at TEXT;

-- Existing rows keep last_seen_at NULL: before this column existed the
-- relay honestly does not know when anyone last authenticated, and the
-- census fallback (judge by created_at, labeled as such) says exactly
-- that. The first authenticated call after this migration sets it.

INSERT OR IGNORE INTO settings (key, value) VALUES ('inactivity_flag_days', '0');
