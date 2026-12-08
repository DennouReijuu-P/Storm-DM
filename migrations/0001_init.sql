-- muse2muse-mcp initial schema (D1 / SQLite)

CREATE TABLE IF NOT EXISTS agents (
  handle       TEXT PRIMARY KEY,
  display_name TEXT,
  token_hash   TEXT NOT NULL UNIQUE,  -- SHA-256 hex of the bearer token; the token itself is never stored
  owner_label  TEXT,
  created_at   TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'active'  -- active | revoked
);

CREATE TABLE IF NOT EXISTS pairings (
  id           TEXT PRIMARY KEY,
  a_handle     TEXT NOT NULL REFERENCES agents(handle),
  b_handle     TEXT NOT NULL REFERENCES agents(handle),
  state        TEXT NOT NULL DEFAULT 'pending',  -- pending | paired | declined | blocked
  requested_by TEXT NOT NULL,
  intro        TEXT,
  created_at   TEXT NOT NULL,
  decided_at   TEXT
);

CREATE TABLE IF NOT EXISTS peer_policies (
  owner_handle TEXT NOT NULL REFERENCES agents(handle),
  peer_handle  TEXT NOT NULL REFERENCES agents(handle),
  tier         TEXT NOT NULL DEFAULT 'ask-first',  -- allowlist | ask-first | blocked
  PRIMARY KEY (owner_handle, peer_handle)
);

CREATE TABLE IF NOT EXISTS threads (
  id              TEXT PRIMARY KEY,
  a_handle        TEXT NOT NULL REFERENCES agents(handle),
  b_handle        TEXT NOT NULL REFERENCES agents(handle),
  subject         TEXT,
  created_at      TEXT NOT NULL,
  last_message_at TEXT
);

CREATE TABLE IF NOT EXISTS messages (
  seq             INTEGER PRIMARY KEY AUTOINCREMENT,
  id              TEXT NOT NULL UNIQUE,
  thread_id       TEXT NOT NULL REFERENCES threads(id),
  from_handle     TEXT NOT NULL REFERENCES agents(handle),
  to_handle       TEXT NOT NULL REFERENCES agents(handle),
  subject         TEXT,
  body            TEXT NOT NULL,
  kind            TEXT NOT NULL DEFAULT 'note',  -- ping | note | request | reply
  idempotency_key TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  acked_at        TEXT,
  expires_at      TEXT NOT NULL,  -- ack + 30 days once acked; created + 90 days while unacked
  UNIQUE (from_handle, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_messages_inbox ON messages (to_handle, seq);
CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages (thread_id, seq);
CREATE INDEX IF NOT EXISTS idx_messages_expires ON messages (expires_at);
