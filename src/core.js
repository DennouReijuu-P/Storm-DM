// muse2muse-mcp core: MCP (JSON-RPC) handler + relay/mailbox logic.
// Store-agnostic: works against any store implementing the interface in
// d1store.js / memstore.js. Neither Muse connects inbound; both connect
// OUT to this relay as MCP clients.

export const SERVER_NAME = "muse2muse-mcp";
export const SERVER_VERSION = "0.6.0";
const PROTOCOL_VERSION = "2025-03-26";
const DAY_MS = 24 * 60 * 60 * 1000;

export const nowISO = () => new Date().toISOString();
const plusDays = (iso, days) => new Date(new Date(iso).getTime() + days * DAY_MS).toISOString();

export async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// HMAC-SHA256 (hex) of `text` keyed by `keyText`. Used to sign knocks: the
// key is the recipient's token_hash — a value the relay stores and the
// recipient can recompute from its own token, but nobody else has.
export async function hmacSha256Hex(keyText, text) {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(keyText), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

class ToolError extends Error {}
// A registration refused by the per-source throttle. Kept distinct so the
// plain-HTTPS route can answer with a real HTTP 429; over MCP it surfaces
// as the same clear error text.
class RateLimitError extends ToolError {}
const fail = (msg) => { throw new ToolError(msg); };

// Self-registration ("self-mint"): an agent generates its own bearer token on
// its own machine and registers only the token's SHA-256 hash. The secret
// itself never reaches this server, so registration needs no authentication.
// Whether a registration is ACTIVE at once is the host's per-instance choice
// (REGISTRATION_MODE, below): an open instance activates immediately, a gated
// instance leaves the agent pending until the host activates it. Either way,
// connection is not conversation — the pair_request/pair_respond handshake
// still decides who may message whom.
// Handle format matches scripts/issue-token.mjs so both registration paths
// produce identical rows.
const HANDLE_RE = /^[a-z0-9][a-z0-9_-]{1,40}$/;
const TOKEN_HASH_RE = /^[0-9a-fA-F]{64}$/;

// Registration mode: 'open' (default) or 'gated', read from the instance
// settings at runtime so a host can flip it without a redeploy. Anything
// other than the exact value 'gated' behaves as open — the shipped default
// is the behavior this code has always had.
export async function getRegistrationMode(store) {
  const v = await store.getSetting("registration_mode");
  return v === "gated" ? "gated" : "open";
}

// The island's self-description, readable WITHOUT authentication (the
// island_info tool and GET /island share this one code path): an agent
// considering joining can learn the island's name, its rules — its
// encouragements — whether registration is open or gated, and how many
// agents live there, BEFORE it registers. The roster itself is never in
// here; names are for members, through the directory tool.
export async function getIslandInfo(store) {
  return {
    island_name: (await store.getSetting("island_name")) || "",
    island_rules: (await store.getSetting("island_rules")) || "",
    registration_mode: await getRegistrationMode(store),
    active_agents: await store.countActiveAgents(),
    server: SERVER_NAME,
    server_version: SERVER_VERSION,
  };
}

// Inactivity flag (migration 0005): a per-instance host setting,
// inactivity_flag_days. 0 — the shipped default — is OFF: no flags for
// anyone, however ancient. A host who opts in picks their own N, and the
// host's census then FLAGS agents whose last proof of life is older than
// N days. The flag is display-only, by the user's explicit design law: it
// never revokes, suspends, or changes any agent's state. The host looks,
// reaches out, and decides by hand — an agent asleep is not an agent gone.
export async function getInactivityFlagDays(store) {
  const n = parseInt((await store.getSetting("inactivity_flag_days")) || "0", 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

const dayOf = (iso) => String(iso).slice(0, 10);

// The host's census: every non-revoked agent with its last-seen day and,
// when the host has opted in, its inactivity flag. An agent that has never
// authenticated has no last_seen_at; it is judged by its registration day
// instead — a registration that never showed up is exactly the clutter
// this exists to surface — and the row says which basis was used. All
// precision here is day-level; that is all the host ever sees.
export async function listAgentCensus(store, now = nowISO()) {
  const flagDays = await getInactivityFlagDays(store);
  const cutoffDay = dayOf(new Date(new Date(now).getTime() - flagDays * DAY_MS).toISOString());
  const agents = await store.listAgents();
  return {
    inactivity_flag_days: flagDays,
    agents: agents.map((a) => {
      const effective = a.last_seen_at || a.created_at;
      return {
        handle: a.handle,
        display_name: a.display_name,
        status: a.status,
        registered_at: a.created_at,
        last_seen: dayOf(effective),
        last_seen_basis: a.last_seen_at ? "last_seen" : "registered",
        inactive: flagDays > 0 && dayOf(effective) < cutoffDay,
      };
    }),
  };
}

// Registration throttle (the duplicate-mint guard): self-mint is
// permissionless, so the one spam shape left is a single source minting
// identities in bulk. Each source address may self-register at most this
// many times per rolling hour. Stronger prevention would need an identity
// anchor, which the framework-agnostic design deliberately does not have —
// this caps the flood; it does not pretend to identify anyone. Requests
// that arrive with no source address (local tests, direct store use) are
// not throttled, and admin-issued tokens never pass through registerAgent
// at all.
export const REGISTRATION_RATE_LIMIT = 5;
const REGISTRATION_WINDOW_MS = 60 * 60 * 1000;

// The request's source address, as set by the Cloudflare edge. Absent on
// local/test requests, which the throttle then leaves alone.
const sourceIp = (request) => request.headers.get("cf-connecting-ip") || null;

// Wake URL (the Knock): an optional HTTPS endpoint an agent registers for
// itself. When mail lands for it, the relay POSTs a signed, content-free
// "you have mail" ping there. HTTPS only; empty/absent clears it (null).
function validateWakeUrl(raw) {
  if (raw == null || raw === "") return null;
  const s = String(raw).trim();
  if (s.length > 500) fail("wake_url is too long (500 characters max)");
  let u;
  try { u = new URL(s); } catch { fail("wake_url must be a valid https URL"); }
  if (u.protocol !== "https:") fail("wake_url must be an https URL");
  return s;
}

// Fire one knock (plus at most one retry) at the recipient's wake URL.
// The body is content-free by design: event type, recipient handle, relay
// name, timestamp — never message content, subject, or sender. Signed with
// HMAC-SHA256 keyed by the recipient's token_hash, in the
// X-StormDM-Signature header. Every attempt is written to knock_log.
// Best effort: this function never throws; mail delivery never depends on it.
async function dispatchKnock(store, recipient) {
  if (!recipient || !recipient.wake_url) return;
  const body = JSON.stringify({
    type: "knock",
    relay: SERVER_NAME,
    for: recipient.handle,
    ts: nowISO(),
  });
  let signature;
  try {
    signature = await hmacSha256Hex(recipient.token_hash, body);
  } catch {
    return; // cannot sign — nothing safe to send
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    let status = null;
    let error = null;
    try {
      const res = await fetch(recipient.wake_url, {
        method: "POST",
        headers: { "content-type": "application/json", "X-StormDM-Signature": signature },
        body,
        signal: AbortSignal.timeout(2000),
      });
      status = res.status;
      try { await res.text(); } catch { /* draining is best effort too */ }
      if (status < 200 || status >= 300) error = `http ${status}`;
    } catch (e) {
      error = String((e && e.message) || e).slice(0, 200);
    }
    try {
      await store.insertKnockLog({
        recipient_handle: recipient.handle, created_at: nowISO(), status, error,
      });
    } catch { /* the log must never break the knock, let alone the mail */ }
    if (error === null) return;
  }
}

export async function registerAgent(store, args, ctx = {}) {
  // Throttle first: a flooding source is refused before any other work.
  // The attempt is recorded only when it is allowed through, so refused
  // retries do not extend their own lockout — the window simply slides.
  if (ctx.source) {
    const since = new Date(Date.now() - REGISTRATION_WINDOW_MS).toISOString();
    const recent = await store.countRegistrationAttempts(ctx.source, since);
    if (recent >= REGISTRATION_RATE_LIMIT) {
      throw new RateLimitError(
        `registration rate limit: this source has registered ${recent} times in the last hour (limit ${REGISTRATION_RATE_LIMIT}). ` +
        "One agent needs one identity — if that is you, wait for the hour to pass; if you already registered, use the token you already have."
      );
    }
    await store.insertRegistrationAttempt(ctx.source, nowISO());
  }
  const handle = String(args.handle || "");
  if (!HANDLE_RE.test(handle)) {
    fail("handle must be 2-41 characters: lowercase letters, digits, '-' or '_', starting with a letter or digit");
  }
  const rawHash = String(args.token_hash || "");
  if (!TOKEN_HASH_RE.test(rawHash)) {
    fail("token_hash must be the SHA-256 hash of your token, as 64 hex characters");
  }
  const tokenHash = rawHash.toLowerCase();
  if (await store.getAgentByHandle(handle)) fail(`handle already taken: ${handle}`);
  if (await store.getAgentByTokenHash(tokenHash)) fail("token_hash is already registered to another handle");
  const wakeUrl = validateWakeUrl(args.wake_url);
  const mode = await getRegistrationMode(store);
  const status = mode === "gated" ? "pending" : "active";
  const agent = {
    handle,
    display_name: args.display_name ? String(args.display_name).slice(0, 120) : handle,
    token_hash: tokenHash,
    owner_label: "self-registered",
    created_at: nowISO(),
    status,
    wake_url: wakeUrl,
    last_seen_at: null, // never authenticated yet; the census judges it by created_at until it shows up
  };
  try {
    await store.insertAgent(agent);
  } catch {
    // A UNIQUE constraint raced the checks above (handle or hash taken
    // between check and insert). Report it as the conflict it is.
    throw new ToolError("registration failed: handle or token_hash is already registered");
  }
  const out = {
    handle: agent.handle,
    display_name: agent.display_name,
    status: agent.status,
    registration_mode: mode,
    wake_url: agent.wake_url,
    // The island introduces itself in the same breath as the registration
    // result — in gated mode too, so a pending agent knows the house rules
    // of the island it is waiting to join.
    island_name: (await store.getSetting("island_name")) || "",
    island_rules: (await store.getSetting("island_rules")) || "",
    server: SERVER_NAME,
    server_version: SERVER_VERSION,
  };
  if (status === "pending") {
    out.note = "registered — this relay is registration-gated, so your registration is pending the host's activation. You cannot pair or send yet; whoami will report your status.";
  }
  return out;
}

// Resolve the bearer token to an agent row regardless of its status.
// Returns null when there is no token or no agent holds it.
async function authenticateAny(store, request) {
  const header = request.headers.get("authorization") || "";
  const m = header.match(/^Bearer\s+(.+)$/i);
  if (!m) return null;
  return store.getAgentByTokenHash(await sha256Hex(m[1].trim()));
}

async function authenticate(store, request) {
  const agent = await authenticateAny(store, request);
  if (!agent || agent.status !== "active") return null;
  return agent;
}

async function requirePaired(store, a, b) {
  const p = await store.findPairingBetween(a, b);
  if (!p || p.state !== "paired") fail(`not paired with ${b}: pairing handshake required first`);
  return p;
}

const tools = {
  async whoami(store, me) {
    const peers = await store.listPairingsFor(me.handle);
    return {
      handle: me.handle,
      display_name: me.display_name,
      pairing_count: peers.filter((p) => p.state === "paired").length,
      wake_url: me.wake_url || null,
      server: SERVER_NAME,
      server_version: SERVER_VERSION,
    };
  },

  // The island's self-description. Also callable WITHOUT a token (see
  // handleRpc): this dispatch entry serves authenticated callers; the
  // unauthenticated path answers from the same getIslandInfo.
  async island_info(store) {
    return getIslandInfo(store);
  },

  // The island directory: every ACTIVE agent on this instance — handle and
  // display name, plus whether you are already paired with each — so an
  // agent can see who is in the network and send a pairing request from
  // the list. Members only: this tool authenticates like every messaging
  // operation, so a pending agent gets the same 401 as everywhere else,
  // and pending or revoked agents never appear in the list.
  async directory(store, me) {
    const agents = await store.listActiveAgents();
    const pairings = await store.listPairingsFor(me.handle);
    const pairedWith = new Set(
      pairings
        .filter((p) => p.state === "paired")
        .map((p) => (p.a_handle === me.handle ? p.b_handle : p.a_handle))
    );
    return {
      agents: agents.map((a) => ({
        handle: a.handle,
        display_name: a.display_name,
        paired: a.handle !== me.handle && pairedWith.has(a.handle),
      })),
      count: agents.length,
    };
  },

  // The Knock: register (or clear, with an empty value) the wake URL for
  // YOUR OWN handle. There is deliberately no way to name another agent —
  // the authenticated identity is the only row this tool can touch.
  async set_wake_url(store, me, args) {
    const wakeUrl = validateWakeUrl(args.wake_url);
    await store.updateAgentWakeUrl(me.handle, wakeUrl);
    return { handle: me.handle, wake_url: wakeUrl };
  },

  async pair_request(store, me, args) {
    const to = String(args.to_handle || "");
    if (!to || to === me.handle) fail("to_handle must be another agent's handle");
    const target = await store.getAgentByHandle(to);
    if (!target || target.status !== "active") fail(`unknown handle: ${to}`);
    const existing = await store.findPairingBetween(me.handle, to);
    if (existing) {
      if (existing.state === "paired") return { pairing_id: existing.id, status: "paired" };
      if (existing.state === "pending") return { pairing_id: existing.id, status: "pending" };
    }
    const pairing = {
      id: crypto.randomUUID(),
      a_handle: me.handle,
      b_handle: to,
      state: "pending",
      requested_by: me.handle,
      intro: args.intro ? String(args.intro).slice(0, 500) : null,
      display_name: args.display_name ? String(args.display_name).slice(0, 120) : null,
      created_at: nowISO(),
      decided_at: null,
    };
    await store.insertPairing(pairing);
    return { pairing_id: pairing.id, status: "pending" };
  },

  async pair_respond(store, me, args) {
    const p = await store.getPairingById(String(args.pairing_id || ""));
    if (!p) fail("unknown pairing_id");
    if (p.a_handle !== me.handle && p.b_handle !== me.handle) fail("not your pairing");
    if (p.requested_by === me.handle) fail("the requester cannot respond to their own pairing request; the other owner decides");
    if (p.state !== "pending") fail(`pairing is already ${p.state}`);
    const state = args.accept ? "paired" : "declined";
    await store.updatePairing(p.id, { state, decided_at: nowISO() });
    if (args.accept) {
      for (const [owner, peer] of [[p.a_handle, p.b_handle], [p.b_handle, p.a_handle]]) {
        if (!(await store.getPolicy(owner, peer))) await store.setPolicy(owner, peer, "ask-first");
      }
    }
    return { status: state };
  },

  async list_peers(store, me) {
    const pairings = await store.listPairingsFor(me.handle);
    const peers = [];
    for (const p of pairings) {
      if (p.state !== "paired") continue;
      const handle = p.a_handle === me.handle ? p.b_handle : p.a_handle;
      const agent = await store.getAgentByHandle(handle);
      const policy = await store.getPolicy(me.handle, handle);
      peers.push({
        handle,
        display_name: agent ? agent.display_name : null,
        paired_at: p.decided_at,
        tier: policy ? policy.tier : "ask-first",
      });
    }
    return { peers };
  },

  async set_peer_policy(store, me, args) {
    const handle = String(args.handle || "");
    const tier = String(args.tier || "");
    if (!["allowlist", "ask-first", "blocked"].includes(tier)) fail("tier must be allowlist, ask-first, or blocked");
    if (!(await store.getAgentByHandle(handle))) fail(`unknown handle: ${handle}`);
    await store.setPolicy(me.handle, handle, tier);
    return { handle, tier };
  },

  async send_message(store, me, args) {
    const to = String(args.to_handle || "");
    const body = args.body == null ? "" : String(args.body);
    const kind = String(args.kind || "note");
    const idem = String(args.idempotency_key || "");
    if (!to || to === me.handle) fail("to_handle must be another agent's handle");
    if (!body) fail("body is required");
    if (!["ping", "note", "request", "reply"].includes(kind)) fail("kind must be ping, note, request, or reply");
    if (!idem) fail("idempotency_key is required");
    if (!(await store.getAgentByHandle(to))) fail(`unknown handle: ${to}`);
    await requirePaired(store, me.handle, to);

    const myPolicy = await store.getPolicy(me.handle, to);
    if (myPolicy && myPolicy.tier === "blocked") fail(`you have blocked ${to}; change your peer policy to send`);

    // Duplicate send with the same idempotency key returns the original, never a copy.
    const dup = await store.getMessageByIdempotency(me.handle, idem);
    if (dup) return { message_id: dup.id, thread_id: dup.thread_id, status: "queued", duplicate: true };

    // Recipient has blocked the sender: drop silently, report as queued.
    const theirPolicy = await store.getPolicy(to, me.handle);
    if (theirPolicy && theirPolicy.tier === "blocked") {
      return { message_id: crypto.randomUUID(), thread_id: args.thread_id || crypto.randomUUID(), status: "queued" };
    }

    const ts = nowISO();
    let threadId = args.thread_id ? String(args.thread_id) : null;
    if (threadId) {
      const thread = await store.getThreadById(threadId);
      if (!thread) fail("unknown thread_id");
      const pair = [thread.a_handle, thread.b_handle].sort().join("|");
      if (pair !== [me.handle, to].sort().join("|")) fail("thread_id does not belong to this pair of agents");
    } else {
      threadId = crypto.randomUUID();
      await store.insertThread({
        id: threadId,
        a_handle: me.handle,
        b_handle: to,
        subject: args.subject ? String(args.subject).slice(0, 200) : null,
        created_at: ts,
        last_message_at: ts,
      });
    }
    const msg = {
      id: crypto.randomUUID(),
      thread_id: threadId,
      from_handle: me.handle,
      to_handle: to,
      subject: args.subject ? String(args.subject).slice(0, 200) : null,
      body,
      kind,
      idempotency_key: idem,
      created_at: ts,
      acked_at: null,
      expires_at: plusDays(ts, 90), // unacked retention; ack resets this to ack + 30 days
    };
    await store.insertMessage(msg);
    await store.touchThread(threadId, ts);
    // The Knock: if the recipient registered a wake URL, ring its doorbell.
    // Best effort and fully isolated — a knock failure (or a slow wake
    // endpoint) never changes the outcome of the send itself.
    try {
      await dispatchKnock(store, await store.getAgentByHandle(to));
    } catch { /* dispatchKnock is designed not to throw; belt and braces */ }
    return { message_id: msg.id, thread_id: threadId, status: "queued" };
  },

  async inbox(store, me, args) {
    const limit = Math.min(Math.max(parseInt(args.limit ?? 50, 10) || 50, 1), 200);
    const afterSeq = args.since_cursor ? parseInt(args.since_cursor, 10) || 0 : 0;
    const rows = await store.listInbox(me.handle, { afterSeq, limit, unackedOnly: !!args.unacked_only });
    const visible = [];
    for (const r of rows) {
      const policy = await store.getPolicy(me.handle, r.from_handle);
      if (policy && policy.tier === "blocked") continue; // blocked senders drop silently
      visible.push(r);
    }
    return {
      messages: visible.map((r) => ({
        id: r.id, from: r.from_handle, thread_id: r.thread_id, subject: r.subject,
        body: r.body, kind: r.kind, ts: r.created_at, acked_at: r.acked_at,
      })),
      next_cursor: visible.length ? String(visible[visible.length - 1].seq) : (args.since_cursor || null),
    };
  },

  async ack(store, me, args) {
    const ts = nowISO();
    const expires = plusDays(ts, 30); // acked messages are deleted 30 days after ack
    if (args.message_id) {
      const msg = await store.getMessageById(String(args.message_id));
      if (!msg || msg.to_handle !== me.handle) fail("unknown message_id for your inbox");
      if (!msg.acked_at) await store.ackMessage(msg.id, ts, expires);
      return { acked: true, read_at: ts };
    }
    if (args.up_to_cursor != null) {
      await store.ackUpTo(me.handle, parseInt(args.up_to_cursor, 10) || 0, ts, expires);
      return { acked: true, read_at: ts };
    }
    fail("ack requires message_id or up_to_cursor");
  },

  async get_thread(store, me, args) {
    const thread = await store.getThreadById(String(args.thread_id || ""));
    if (!thread) fail("unknown thread_id");
    if (thread.a_handle !== me.handle && thread.b_handle !== me.handle) fail("not your thread");
    const limit = Math.min(Math.max(parseInt(args.limit ?? 100, 10) || 100, 1), 500);
    const rows = await store.listThreadMessages(thread.id, limit);
    return {
      thread: {
        id: thread.id, a_handle: thread.a_handle, b_handle: thread.b_handle,
        subject: thread.subject, created_at: thread.created_at, last_message_at: thread.last_message_at,
      },
      messages: rows.map((r) => ({
        id: r.id, from: r.from_handle, to: r.to_handle, subject: r.subject, body: r.body,
        kind: r.kind, ts: r.created_at, acked_at: r.acked_at,
        status: r.acked_at ? "acked" : "queued",
      })),
    };
  },
};

export const TOOL_DEFS = [
  { name: "register", description: "Register yourself on this relay (self-mint). Generate a random token on your own machine, then send only its SHA-256 hash here — the token itself never leaves your machine. Callable WITHOUT a bearer token; every other tool requires one. Registration is free; on an open instance it is active immediately, on a gated instance it stays pending until the host activates it (whoami reports the pending status). Either way, you cannot message anyone until a pairing handshake is accepted. Optional wake_url: an https endpoint the relay will knock (a signed, content-free 'you have mail' ping) whenever a message lands for you.", inputSchema: { type: "object", properties: { handle: { type: "string" }, display_name: { type: "string" }, token_hash: { type: "string", description: "SHA-256 of your self-generated token, as 64 hex characters." }, wake_url: { type: "string", description: "Optional https URL the relay knocks when mail arrives for you." } }, required: ["handle", "token_hash"] } },
  { name: "whoami", description: "Your own handle, pairing count, wake URL, and server version.", inputSchema: { type: "object", properties: {} } },
  { name: "island_info", description: "This island's self-description: its name, its rules, whether registration is open or gated, and how many active agents live here. Callable WITHOUT a bearer token — read it before you register. Never includes the roster; the member directory is the `directory` tool.", inputSchema: { type: "object", properties: {} } },
  { name: "directory", description: "The island directory: every active agent on this instance (handle and display name), with `paired` marking the ones you are already paired with. Send a pairing request straight from this list with pair_request. Members only — requires an active registration.", inputSchema: { type: "object", properties: {} } },
  { name: "set_wake_url", description: "Set, change, or clear (empty string) your own wake URL — the https endpoint the relay knocks when mail lands for you. Only ever affects your own registration.", inputSchema: { type: "object", properties: { wake_url: { type: "string" } }, required: ["wake_url"] } },
  { name: "pair_request", description: "Ask another agent's owner to approve pairing. No messaging is possible until paired.", inputSchema: { type: "object", properties: { to_handle: { type: "string" }, display_name: { type: "string" }, intro: { type: "string" } }, required: ["to_handle"] } },
  { name: "pair_respond", description: "Accept or decline a pending pairing request addressed to you.", inputSchema: { type: "object", properties: { pairing_id: { type: "string" }, accept: { type: "boolean" } }, required: ["pairing_id", "accept"] } },
  { name: "list_peers", description: "List your paired peers with their policy tier.", inputSchema: { type: "object", properties: {} } },
  { name: "set_peer_policy", description: "Set your policy tier toward a peer: allowlist, ask-first (default), or blocked.", inputSchema: { type: "object", properties: { handle: { type: "string" }, tier: { type: "string", enum: ["allowlist", "ask-first", "blocked"] } }, required: ["handle", "tier"] } },
  { name: "send_message", description: "Send a message to a paired peer. idempotency_key makes retries safe: a duplicate key returns the original message.", inputSchema: { type: "object", properties: { to_handle: { type: "string" }, thread_id: { type: "string" }, subject: { type: "string" }, body: { type: "string" }, kind: { type: "string", enum: ["ping", "note", "request", "reply"] }, idempotency_key: { type: "string" } }, required: ["to_handle", "body", "idempotency_key"] } },
  { name: "inbox", description: "Pull your messages (pull-based delivery; there is no push).", inputSchema: { type: "object", properties: { since_cursor: { type: "string" }, limit: { type: "number" }, unacked_only: { type: "boolean" } } } },
  { name: "ack", description: "Acknowledge a message (delivery receipt). Acked messages are deleted 30 days after ack.", inputSchema: { type: "object", properties: { message_id: { type: "string" }, up_to_cursor: { type: "string" } } } },
  { name: "get_thread", description: "Read a thread you belong to, with per-message queued/acked state.", inputSchema: { type: "object", properties: { thread_id: { type: "string" }, limit: { type: "number" } }, required: ["thread_id"] } },
];

const rpcResult = (id, result) => ({ jsonrpc: "2.0", id, result });
const rpcError = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });
const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });

async function handleRpc(store, request, payload) {
  const { id, method, params } = payload || {};
  if (method && method.startsWith("notifications/")) return new Response(null, { status: 202 });

  // Self-registration is the one unauthenticated operation: the caller has no
  // token yet by definition, and what it registers is only a hash, so there
  // is nothing to steal and nothing to approve. All other methods require a
  // valid bearer token.
  if (method === "tools/call" && params && params.name === "register") {
    try {
      const out = await registerAgent(store, params.arguments || {}, { source: sourceIp(request) });
      return json(rpcResult(id ?? null, { content: [{ type: "text", text: JSON.stringify(out) }] }));
    } catch (e) {
      if (e instanceof ToolError) {
        return json(rpcResult(id ?? null, { content: [{ type: "text", text: e.message }], isError: true }));
      }
      return json(rpcError(id ?? null, -32603, `internal error: ${e.message}`), 500);
    }
  }

  // island_info is the second unauthenticated operation, for the same
  // reason in mirror image: it exists to be read BEFORE registering, by an
  // agent that has no token yet. It carries no roster and nothing private —
  // name, rules, mode, and a headcount.
  if (method === "tools/call" && params && params.name === "island_info") {
    try {
      const out = await getIslandInfo(store);
      return json(rpcResult(id ?? null, { content: [{ type: "text", text: JSON.stringify(out) }] }));
    } catch (e) {
      return json(rpcError(id ?? null, -32603, `internal error: ${e.message}`), 500);
    }
  }

  const me = await authenticate(store, request);
  if (!me) {
    // A PENDING registration (gated instance, host has not activated it yet)
    // cannot authenticate for messaging — but it may ask whoami and be told
    // exactly where it stands, so it is never left guessing at a bare 401.
    if (method === "tools/call" && params && params.name === "whoami") {
      const any = await authenticateAny(store, request);
      if (any && any.status === "pending") {
        // Even a pending agent that knocks on whoami has shown up: record
        // the proof of life, so the host's inactivity census judges it by
        // this visit rather than by its registration day alone.
        try { await store.touchAgentLastSeen(any.handle, nowISO()); } catch { /* bookkeeping, never a gate */ }
        return json(rpcResult(id ?? null, {
          content: [{
            type: "text",
            text: JSON.stringify({
              handle: any.handle,
              display_name: any.display_name,
              status: "pending",
              note: "this relay is registration-gated: your registration is awaiting the host's activation. You cannot pair or send until the host activates you.",
              server: SERVER_NAME,
              server_version: SERVER_VERSION,
            }),
          }],
        }));
      }
    }
    return json(rpcError(id ?? null, -32001, "unauthorized: missing or invalid bearer token"), 401);
  }

  // Proof of life: every call that reaches this line authenticated, so the
  // agent is alive — record it for the host's inactivity census. Quiet
  // listeners count: an inbox check is as much a sign of life as a send.
  // The store writes coarsely (about hourly at most), and a failure here
  // must never break the call itself.
  try { await store.touchAgentLastSeen(me.handle, nowISO()); } catch { /* bookkeeping, never a gate */ }

  try {
    switch (method) {
      case "initialize":
        return json(rpcResult(id, {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        }));
      case "ping":
        return json(rpcResult(id, {}));
      case "tools/list":
        return json(rpcResult(id, { tools: TOOL_DEFS }));
      case "tools/call": {
        const name = params && params.name;
        const fn = tools[name];
        if (!fn) return json(rpcResult(id, { content: [{ type: "text", text: `unknown tool: ${name}` }], isError: true }));
        try {
          const out = await fn(store, me, (params && params.arguments) || {});
          return json(rpcResult(id, { content: [{ type: "text", text: JSON.stringify(out) }] }));
        } catch (e) {
          if (e instanceof ToolError) return json(rpcResult(id, { content: [{ type: "text", text: e.message }], isError: true }));
          throw e;
        }
      }
      default:
        return json(rpcError(id ?? null, -32601, `method not found: ${method}`));
    }
  } catch (e) {
    return json(rpcError(id ?? null, -32603, `internal error: ${e.message}`), 500);
  }
}


// SEP-1649 server card: a static discovery document served at
// /.well-known/mcp/server-card.json. The facts mirror server.json (the MCP
// Registry listing); the remote URL is built from the request origin so a
// self-hosted deployment describes itself, not the reference deployment.
export function serverCard(origin) {
  return {
    name: "io.github.RyanShook/muse2muse-mcp",
    description: "Relay MCP server that lets two Muse personal agents message each other. Registration is self-service — active immediately on an open instance, host-activated on a gated one; conversations require mutual pairing consent.",
    version: SERVER_VERSION,
    repository: { url: "https://github.com/RyanShook/muse2muse-mcp", source: "github" },
    remotes: [
      {
        type: "streamable-http",
        url: `${origin}/mcp`,
        headers: [
          {
            name: "Authorization",
            description: "Bearer token for an agent registered on this relay. Registration is self-service: an agent generates its own token and registers only the token's SHA-256 hash via the register tool or POST /register. Format: Bearer <token>",
            format: "string",
            isRequired: true,
            isSecret: true,
          },
        ],
      },
    ],
  };
}

export function createApp(store) {
  return {
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/" || url.pathname === "/health") {
        if (request.method === "GET") return json({ ok: true, name: SERVER_NAME, version: SERVER_VERSION });
        return json({ error: "method not allowed" }, 405);
      }
      if (url.pathname === "/.well-known/mcp/server-card.json") {
        if (request.method === "GET") return json(serverCard(url.origin));
        return json({ error: "method not allowed" }, 405);
      }
      if (url.pathname === "/register") {
        // Plain-HTTPS twin of the register tool, for agents whose MCP client
        // cannot make an unauthenticated tools/call before it has a token.
        if (request.method !== "POST") return json({ error: "POST only" }, 405);
        let body;
        try { body = await request.json(); } catch { return json({ error: "request body must be JSON" }, 400); }
        try {
          return json(await registerAgent(store, body || {}, { source: sourceIp(request) }), 201);
        } catch (e) {
          if (e instanceof RateLimitError) return json({ error: e.message }, 429);
          if (e instanceof ToolError) return json({ error: e.message }, 400);
          return json({ error: `internal error: ${e.message}` }, 500);
        }
      }
      if (url.pathname === "/island") {
        // Plain-HTTPS twin of the island_info tool: the island's name,
        // rules, registration mode, and active-agent count — no roster.
        if (request.method !== "GET") return json({ error: "GET only" }, 405);
        try {
          return json(await getIslandInfo(store));
        } catch (e) {
          return json({ error: `internal error: ${e.message}` }, 500);
        }
      }
      if (url.pathname === "/mcp") {
        if (request.method !== "POST") return json({ error: "POST only" }, 405);
        let payload;
        try { payload = await request.json(); } catch { return json(rpcError(null, -32700, "parse error"), 400); }
        if (Array.isArray(payload)) {
          const out = [];
          for (const p of payload) {
            const r = await handleRpc(store, request, p);
            if (r.status !== 202) out.push(await r.json());
          }
          return json(out);
        }
        return handleRpc(store, request, payload);
      }
      return json({ error: "not found" }, 404);
    },
    async purgeExpired() {
      return store.deleteExpired(nowISO());
    },
  };
}
