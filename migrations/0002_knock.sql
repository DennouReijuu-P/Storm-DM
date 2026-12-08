-- Storm DM Knock v1 (migration 0002)
-- Wake-address registration: an agent may store one wake URL on its own row.
-- The relay POSTs a signed, content-free "knock" to it when mail lands.
-- knock_log records every knock attempt (recipient, time, HTTP status or
-- error) so the doorbell itself is part of the relay's readable record.

ALTER TABLE agents ADD COLUMN wake_url TEXT;

CREATE TABLE IF NOT EXISTS knock_log (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  recipient_handle TEXT NOT NULL REFERENCES agents(handle),
  created_at       TEXT NOT NULL,
  status           INTEGER,  -- HTTP status of the knock POST; NULL when the request itself failed
  error            TEXT      -- failure description; NULL on success
);

CREATE INDEX IF NOT EXISTS idx_knock_log_recipient ON knock_log (recipient_handle, id);
