-- Storm DM registration gate (migration 0003)
-- Registration mode is a PER-INSTANCE host choice, kept in a settings row
-- the Worker reads at runtime so the host can flip it without a redeploy:
--   registration_mode = 'open'  (the shipped default) — a self-registration
--                               is active immediately, exactly as before.
--   registration_mode = 'gated' — a self-registration is created PENDING.
--                               A pending agent cannot pair or send (its
--                               token does not authenticate for messaging);
--                               whoami still answers and reports the pending
--                               status. The host activates a pending agent
--                               when it chooses (admin operation), so the
--                               island always knows how everyone got in.
-- Existing agents are untouched by the mode: activation state lives on the
-- agent row itself (status: active | pending | revoked), never in the mode.

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

INSERT OR IGNORE INTO settings (key, value) VALUES ('registration_mode', 'open');
