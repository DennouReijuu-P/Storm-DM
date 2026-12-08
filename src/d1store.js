// D1-backed store implementing the same interface as memstore.js.
// Every query is scoped by the authenticated agent's handle in core.js;
// this layer only persists rows.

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
      "INSERT INTO agents (handle, display_name, token_hash, owner_label, created_at, status, wake_url) VALUES (?, ?, ?, ?, ?, ?, ?)"
    ).bind(row.handle, row.display_name, row.token_hash, row.owner_label, row.created_at, row.status || "active", row.wake_url ?? null).run();
    return row;
  }
  async updateAgentStatus(handle, status) {
    await this.db.prepare("UPDATE agents SET status = ? WHERE handle = ?").bind(status, handle).run();
  }
  async listPendingAgents() {
    const { results } = await this.db.prepare(
      "SELECT handle, display_name, created_at FROM agents WHERE status = 'pending' ORDER BY created_at ASC"
    ).all();
    return results.map((r) => ({ handle: r.handle, display_name: r.display_name, registered_at: r.created_at }));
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
