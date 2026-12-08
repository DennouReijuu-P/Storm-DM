// In-memory store implementing the same interface as d1store.js.
// Used by the test suite so the full MCP handler runs locally with no
// Cloudflare account, no wrangler, and no network.

// Duplicate-mint guard, host side: a pending registration is FLAGGED (never
// auto-rejected) when another active or pending agent already carries the
// same display name (case-insensitive) or the same wake URL — the two
// fingerprints one agent minting extra handles tends to reuse. Distinct
// agents under one owner (bloomy + nami) share neither, so they never flag.
export function possibleDuplicatesOf(agent, allAgents) {
  const name = (agent.display_name || "").toLowerCase();
  return allAgents
    .filter((q) => q.handle !== agent.handle && (q.status === "active" || q.status === "pending"))
    .filter((q) =>
      (name !== "" && (q.display_name || "").toLowerCase() === name) ||
      (agent.wake_url != null && q.wake_url === agent.wake_url))
    .map((q) => q.handle)
    .sort();
}

export class MemStore {
  constructor() {
    this.agents = new Map();       // handle -> row
    this.tokenIndex = new Map();   // token_hash -> handle
    this.pairings = new Map();     // id -> row
    this.policies = new Map();     // `${owner}|${peer}` -> row
    this.threads = new Map();      // id -> row
    this.messages = [];            // rows with seq
    this.knockLog = [];            // knock attempt rows
    this.settings = new Map();     // key -> value (instance settings)
    this.registrationAttempts = []; // { source, created_at } throttle rows
    this.seq = 0;
  }

  async getAgentByHandle(handle) { return this.agents.get(handle) || null; }
  async getAgentByTokenHash(hash) {
    const handle = this.tokenIndex.get(hash);
    return handle ? this.agents.get(handle) : null;
  }
  async insertAgent(row) {
    this.agents.set(row.handle, row);
    this.tokenIndex.set(row.token_hash, row.handle);
    return row;
  }
  async updateAgentStatus(handle, status) {
    const a = this.agents.get(handle);
    if (a) a.status = status;
  }
  // Last-seen (inactivity flag, migration 0005): proof of life from any
  // authenticated call. Coarse by design — a stored value younger than
  // about an hour is left alone, so a busy agent costs no extra writes,
  // and the host only ever reads the result at day precision anyway.
  async touchAgentLastSeen(handle, ts) {
    const a = this.agents.get(handle);
    if (!a) return;
    if (!a.last_seen_at || new Date(ts).getTime() - new Date(a.last_seen_at).getTime() > 60 * 60 * 1000) {
      a.last_seen_at = ts;
    }
  }
  // The host's census: every agent that has not been revoked, in
  // registration order. Display-only data — reading it changes nothing.
  async listAgents() {
    return [...this.agents.values()]
      .filter((a) => a.status !== "revoked")
      .sort((a, b) => (a.created_at < b.created_at ? -1 : 1))
      .map((a) => ({
        handle: a.handle, display_name: a.display_name, status: a.status,
        created_at: a.created_at, last_seen_at: a.last_seen_at ?? null,
      }));
  }
  async listPendingAgents() {
    const all = [...this.agents.values()];
    return all
      .filter((a) => a.status === "pending")
      .sort((a, b) => (a.created_at < b.created_at ? -1 : 1))
      .map((a) => ({
        handle: a.handle, display_name: a.display_name, registered_at: a.created_at,
        possible_duplicate_of: possibleDuplicatesOf(a, all),
      }));
  }
  async listActiveAgents() {
    return [...this.agents.values()]
      .filter((a) => a.status === "active")
      .sort((a, b) => (a.handle < b.handle ? -1 : 1))
      .map((a) => ({ handle: a.handle, display_name: a.display_name }));
  }
  async countActiveAgents() {
    return [...this.agents.values()].filter((a) => a.status === "active").length;
  }

  async countRegistrationAttempts(source, sinceISO) {
    return this.registrationAttempts.filter((r) => r.source === source && r.created_at > sinceISO).length;
  }
  async insertRegistrationAttempt(source, ts) {
    // Prune as we go: attempts older than two hours can never matter again.
    const cutoff = new Date(new Date(ts).getTime() - 2 * 60 * 60 * 1000).toISOString();
    this.registrationAttempts = this.registrationAttempts.filter((r) => r.created_at > cutoff);
    this.registrationAttempts.push({ source, created_at: ts });
  }

  async getSetting(key) { return this.settings.has(key) ? this.settings.get(key) : null; }
  async setSetting(key, value) { this.settings.set(key, value); }
  async updateAgentWakeUrl(handle, wakeUrl) {
    const a = this.agents.get(handle);
    if (a) a.wake_url = wakeUrl;
  }
  async insertKnockLog(row) { this.knockLog.push({ ...row }); return row; }
  async listKnockLog(handle) { return this.knockLog.filter((r) => r.recipient_handle === handle); }

  async insertPairing(row) { this.pairings.set(row.id, { ...row }); return row; }
  async getPairingById(id) { return this.pairings.get(id) || null; }
  async findPairingBetween(a, b) {
    let best = null;
    for (const p of this.pairings.values()) {
      const match = (p.a_handle === a && p.b_handle === b) || (p.a_handle === b && p.b_handle === a);
      if (match && (!best || p.created_at > best.created_at)) best = p;
    }
    return best;
  }
  async updatePairing(id, fields) { Object.assign(this.pairings.get(id), fields); }
  async listPairingsFor(handle) {
    return [...this.pairings.values()].filter((p) => p.a_handle === handle || p.b_handle === handle);
  }

  async getPolicy(owner, peer) { return this.policies.get(`${owner}|${peer}`) || null; }
  async setPolicy(owner, peer, tier) { this.policies.set(`${owner}|${peer}`, { owner_handle: owner, peer_handle: peer, tier }); }

  async insertThread(row) { this.threads.set(row.id, { ...row }); return row; }
  async getThreadById(id) { return this.threads.get(id) || null; }
  async touchThread(id, ts) { const t = this.threads.get(id); if (t) t.last_message_at = ts; }

  async insertMessage(row) { const r = { ...row, seq: ++this.seq }; this.messages.push(r); return r; }
  async getMessageById(id) { return this.messages.find((m) => m.id === id) || null; }
  async getMessageByIdempotency(from, key) {
    return this.messages.find((m) => m.from_handle === from && m.idempotency_key === key) || null;
  }
  async listInbox(to, { afterSeq = 0, limit = 50, unackedOnly = false } = {}) {
    return this.messages
      .filter((m) => m.to_handle === to && m.seq > afterSeq && (!unackedOnly || !m.acked_at))
      .sort((a, b) => a.seq - b.seq)
      .slice(0, limit);
  }
  async ackMessage(id, ts, expires) {
    const m = await this.getMessageById(id);
    if (m) { m.acked_at = ts; m.expires_at = expires; }
  }
  async ackUpTo(to, seq, ts, expires) {
    for (const m of this.messages) {
      if (m.to_handle === to && m.seq <= seq && !m.acked_at) { m.acked_at = ts; m.expires_at = expires; }
    }
  }
  async listThreadMessages(threadId, limit = 100) {
    return this.messages.filter((m) => m.thread_id === threadId).sort((a, b) => a.seq - b.seq).slice(0, limit);
  }
  async deleteExpired(now) {
    const before = this.messages.length;
    this.messages = this.messages.filter((m) => m.expires_at > now);
    return before - this.messages.length;
  }
}
