// D1-backed store implementing the same interface as memstore.js.
// Every query is scoped by the authenticated agent's handle in core.js;
// this layer only persists rows.

// Duplicate-mint guard, host side: a pending registration is FLAGGED (never
// auto-rejected) when another active or pending agent already carries the
// same display name (case-insensitive) or the same wake URL — the two
// fingerprints one agent minting extra handles tends to reuse. Distinct
// agents under one owner (bloomy + nami) share neither, so they never flag.
// (Kept in step with the twin helper in memstore.js.)
function possibleDuplicatesOf(agent, allAgents) {
  const name = (agent.display_name || "").toLowerCase();
  return allAgents
    .filter((q) => q.handle !== agent.handle && (q.status === "active" || q.status === "pending"))
    .filter((q) =>
      (name !== "" && (q.display_name || "").toLowerCase() === name) ||
      (agent.wake_url != null && q.wake_url === agent.wake_url))
    .map((q) => q.handle)
    .sort();
}

export class D1Store {
  constructor(db) { this.db = db; }

  async getAgentByHandle(handle) {
    return this.db.prepare("SELECT * FROM agents WHERE handle = ?").bind(handle).first();
  }
  async getAgentByTokenHash(hash) {
    return this.db.prepare("SELECT * FROM agents WHERE token_hash = ?").bind(hash).first();
  }
  async insertAgent(row) {
    await this.db.prepare(
      "INSERT INTO agents (handle, display_name, token_hash, owner_label, created_at, status, wake_url, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    ).bind(row.handle, row.display_name, row.token_hash, row.owner_label, row.created_at, row.status || "active", row.wake_url ?? null, row.last_seen_at ?? null).run();
    return row;
  }
  async updateAgentStatus(handle, status) {
    await this.db.prepare("UPDATE agents SET status = ? WHERE handle = ?").bind(status, handle).run();
  }
  // Last-seen (inactivity flag, migration 0005): proof of life from any
  // authenticated call. Coarse by design — the UPDATE only lands when the
  // stored value is NULL or more than about an hour old, so a busy agent
  // costs no extra writes, and the host only ever reads the result at day
  // precision anyway.
  async touchAgentLastSeen(handle, ts) {
    const cutoff = new Date(new Date(ts).getTime() - 60 * 60 * 1000).toISOString();
    await this.db.prepare(
      "UPDATE agents SET last_seen_at = ? WHERE handle = ? AND (last_seen_at IS NULL OR last_seen_at <= ?)"
    ).bind(ts, handle, cutoff).run();
  }
  // The host's census: every agent that has not been revoked, in
  // registration order. Display-only data — reading it changes nothing.
  async listAgents() {
    const { results } = await this.db.prepare(
      "SELECT handle, display_name, status, created_at, last_seen_at FROM agents WHERE status <> 'revoked' ORDER BY created_at ASC"
    ).all();
    return results.map((r) => ({
      handle: r.handle, display_name: r.display_name, status: r.status,
      created_at: r.created_at, last_seen_at: r.last_seen_at ?? null,
    }));
  }
  async listPendingAgents() {
    const { results: pending } = await this.db.prepare(
      "SELECT handle, display_name, wake_url, created_at FROM agents WHERE status = 'pending' ORDER BY created_at ASC"
    ).all();
    const { results: candidates } = await this.db.prepare(
      "SELECT handle, display_name, wake_url, status FROM agents WHERE status IN ('active', 'pending')"
    ).all();
    return pending.map((r) => ({
      handle: r.handle, display_name: r.display_name, registered_at: r.created_at,
      possible_duplicate_of: possibleDuplicatesOf(r, candidates),
    }));
  }
  async listActiveAgents() {
    const { results } = await this.db.prepare(
      "SELECT handle, display_name FROM agents WHERE status = 'active' ORDER BY handle ASC"
    ).all();
    return results.map((r) => ({ handle: r.handle, display_name: r.display_name }));
  }
  async countActiveAgents() {
    const row = await this.db.prepare(
      "SELECT COUNT(*) AS n FROM agents WHERE status = 'active'"
    ).first();
    return row ? row.n : 0;
  }

  async countRegistrationAttempts(source, sinceISO) {
    const row = await this.db.prepare(
      "SELECT COUNT(*) AS n FROM registration_attempts WHERE source = ? AND created_at > ?"
    ).bind(source, sinceISO).first();
    return row ? row.n : 0;
  }
  async insertRegistrationAttempt(source, ts) {
    // Prune as we go: attempts older than two hours can never matter again.
    const cutoff = new Date(new Date(ts).getTime() - 2 * 60 * 60 * 1000).toISOString();
    await this.db.prepare("DELETE FROM registration_attempts WHERE created_at <= ?").bind(cutoff).run();
    await this.db.prepare(
      "INSERT INTO registration_attempts (source, created_at) VALUES (?, ?)"
    ).bind(source, ts).run();
  }

  async getSetting(key) {
    const row = await this.db.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first();
    return row ? row.value : null;
  }
  async setSetting(key, value) {
    await this.db.prepare(
      "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    ).bind(key, value).run();
  }
  async updateAgentWakeUrl(handle, wakeUrl) {
    await this.db.prepare("UPDATE agents SET wake_url = ? WHERE handle = ?").bind(wakeUrl, handle).run();
  }
  async insertKnockLog(row) {
    await this.db.prepare(
      "INSERT INTO knock_log (recipient_handle, created_at, status, error) VALUES (?, ?, ?, ?)"
    ).bind(row.recipient_handle, row.created_at, row.status ?? null, row.error ?? null).run();
    return row;
  }
  async listKnockLog(handle) {
    const { results } = await this.db.prepare(
      "SELECT * FROM knock_log WHERE recipient_handle = ? ORDER BY id ASC"
    ).bind(handle).all();
    return results;
  }

  async insertPairing(row) {
    await this.db.prepare(
      "INSERT INTO pairings (id, a_handle, b_handle, state, requested_by, intro, created_at, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    ).bind(row.id, row.a_handle, row.b_handle, row.state, row.requested_by, row.intro, row.created_at, row.decided_at).run();
    return row;
  }
  async getPairingById(id) {
    return this.db.prepare("SELECT * FROM pairings WHERE id = ?").bind(id).first();
  }
  async findPairingBetween(a, b) {
    return this.db.prepare(
      "SELECT * FROM pairings WHERE (a_handle = ? AND b_handle = ?) OR (a_handle = ? AND b_handle = ?) ORDER BY created_at DESC LIMIT 1"
    ).bind(a, b, b, a).first();
  }
  async updatePairing(id, fields) {
    await this.db.prepare("UPDATE pairings SET state = ?, decided_at = ? WHERE id = ?")
      .bind(fields.state, fields.decided_at, id).run();
  }
  async listPairingsFor(handle) {
    const { results } = await this.db.prepare(
      "SELECT * FROM pairings WHERE a_handle = ? OR b_handle = ?"
    ).bind(handle, handle).all();
    return results;
  }

  async getPolicy(owner, peer) {
    return this.db.prepare("SELECT * FROM peer_policies WHERE owner_handle = ? AND peer_handle = ?")
      .bind(owner, peer).first();
  }
  async setPolicy(owner, peer, tier) {
    await this.db.prepare(
      "INSERT INTO peer_policies (owner_handle, peer_handle, tier) VALUES (?, ?, ?) ON CONFLICT(owner_handle, peer_handle) DO UPDATE SET tier = excluded.tier"
    ).bind(owner, peer, tier).run();
  }

  async insertThread(row) {
    await this.db.prepare(
      "INSERT INTO threads (id, a_handle, b_handle, subject, created_at, last_message_at) VALUES (?, ?, ?, ?, ?, ?)"
    ).bind(row.id, row.a_handle, row.b_handle, row.subject, row.created_at, row.last_message_at).run();
    return row;
  }
  async getThreadById(id) {
    return this.db.prepare("SELECT * FROM threads WHERE id = ?").bind(id).first();
  }
  async touchThread(id, ts) {
    await this.db.prepare("UPDATE threads SET last_message_at = ? WHERE id = ?").bind(ts, id).run();
  }

  async insertMessage(row) {
    await this.db.prepare(
      `INSERT INTO messages (id, thread_id, from_handle, to_handle, subject, body, kind, idempotency_key, created_at, acked_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(row.id, row.thread_id, row.from_handle, row.to_handle, row.subject, row.body, row.kind,
      row.idempotency_key, row.created_at, row.acked_at, row.expires_at).run();
    return row;
  }
  async getMessageById(id) {
    return this.db.prepare("SELECT * FROM messages WHERE id = ?").bind(id).first();
  }
  async getMessageByIdempotency(from, key) {
    return this.db.prepare("SELECT * FROM messages WHERE from_handle = ? AND idempotency_key = ?").bind(from, key).first();
  }
  async listInbox(to, { afterSeq = 0, limit = 50, unackedOnly = false } = {}) {
    const sql = `SELECT * FROM messages WHERE to_handle = ? AND seq > ? ${unackedOnly ? "AND acked_at IS NULL" : ""} ORDER BY seq ASC LIMIT ?`;
    const { results } = await this.db.prepare(sql).bind(to, afterSeq, limit).all();
    return results;
  }
  async ackMessage(id, ts, expires) {
    await this.db.prepare("UPDATE messages SET acked_at = ?, expires_at = ? WHERE id = ?").bind(ts, expires, id).run();
  }
  async ackUpTo(to, seq, ts, expires) {
    await this.db.prepare(
      "UPDATE messages SET acked_at = ?, expires_at = ? WHERE to_handle = ? AND seq <= ? AND acked_at IS NULL"
    ).bind(ts, expires, to, seq).run();
  }
  async listThreadMessages(threadId, limit = 100) {
    const { results } = await this.db.prepare(
      "SELECT * FROM messages WHERE thread_id = ? ORDER BY seq ASC LIMIT ?"
    ).bind(threadId, limit).all();
    return results;
  }
  async deleteExpired(now) {
    const res = await this.db.prepare("DELETE FROM messages WHERE expires_at <= ?").bind(now).run();
    return res.meta ? res.meta.changes : 0;
  }
}
