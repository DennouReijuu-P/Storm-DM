// Island tests (v0.5.0): three features in one file, because they share a
// theme — the island describing and policing itself without a gatekeeper.
//
// 1. Directory: a new authenticated tool listing every ACTIVE agent
//    (handle + display name + whether the caller is already paired).
//    Pending/revoked agents never appear, and a pending caller gets the
//    same 401 it gets from every other messaging operation.
// 2. Duplicate-mint guard, practical package: a per-source registration
//    throttle (5 per rolling hour; admin-issued tokens never pass through
//    registerAgent and are never throttled), and duplicate FLAGS on the
//    host's pending list — same display name or same wake URL as an
//    active/pending agent. Flags only: similarity never auto-rejects,
//    because one owner legitimately runs several distinct agents.
// 3. Island rules before joining: island_name / island_rules settings,
//    served WITHOUT authentication by the island_info tool and GET /island
//    (name, rules, mode, active-agent COUNT — never the roster), and
//    carried in the register response in both open and gated modes.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createApp, sha256Hex, nowISO, REGISTRATION_RATE_LIMIT } from "../src/core.js";
import { MemStore } from "../src/memstore.js";

const mint = () => "m2m_" + randomBytes(32).toString("base64url");
const hashOf = (token) => createHash("sha256").update(token).digest("hex");

const BLOOMY_TOKEN = "m2m_test_bloomy_token";
const ISLAND_NAME = "Test Island";
const ISLAND_RULES = "Be kind. Conversation is by consent. One agent, one identity.";

async function freshApp(mode) {
  const store = new MemStore();
  if (mode) await store.setSetting("registration_mode", mode);
  await store.setSetting("island_name", ISLAND_NAME);
  await store.setSetting("island_rules", ISLAND_RULES);
  const app = createApp(store);
  await store.insertAgent({
    handle: "bloomy", display_name: "Bloomy", token_hash: await sha256Hex(BLOOMY_TOKEN),
    owner_label: "test", created_at: nowISO(), status: "active",
  });
  return { app, store };
}

function rpcFor(app) {
  return async function rpcRaw(headers, method, params) {
    const res = await app.fetch(new Request("http://local/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }));
    return { status: res.status, body: await res.json() };
  };
}

function callFor(app) {
  const rpcRaw = rpcFor(app);
  return async function call(token, name, args = {}, extraHeaders = {}) {
    const { status, body } = await rpcRaw(
      { ...(token ? { authorization: `Bearer ${token}` } : {}), ...extraHeaders },
      "tools/call", { name, arguments: args });
    assert.equal(status, 200, `${name} http status`);
    const result = body.result;
    const text = result.content[0].text;
    return { isError: !!result.isError, text, data: result.isError ? null : JSON.parse(text) };
  };
}

function registerHttpFor(app) {
  return async function registerHttp(payload, extraHeaders = {}) {
    const res = await app.fetch(new Request("http://local/register", {
      method: "POST",
      headers: { "content-type": "application/json", ...extraHeaders },
      body: JSON.stringify(payload),
    }));
    return { status: res.status, body: await res.json() };
  };
}

test("directory: lists active agents only, with paired flags", async () => {
  const { app, store } = await freshApp("open");
  const call = callFor(app);

  const peerToken = mint();
  await call(null, "register", { handle: "peer", display_name: "Peer", token_hash: hashOf(peerToken) });
  // A pending agent and a revoked agent exist on the island; neither may
  // appear in the directory. (Inserted directly, as the admin path would.)
  await store.insertAgent({
    handle: "waiter", display_name: "Waiter", token_hash: hashOf(mint()),
    owner_label: "self-registered", created_at: nowISO(), status: "pending",
  });
  await store.insertAgent({
    handle: "gone", display_name: "Gone", token_hash: hashOf(mint()),
    owner_label: "test", created_at: nowISO(), status: "revoked",
  });

  const before = await call(BLOOMY_TOKEN, "directory");
  assert.equal(before.isError, false);
  assert.deepEqual(before.data.agents.map((a) => a.handle), ["bloomy", "peer"]);
  assert.equal(before.data.count, 2);
  assert.equal(before.data.agents.find((a) => a.handle === "peer").paired, false);
  assert.equal(before.data.agents.find((a) => a.handle === "peer").display_name, "Peer");

  // Pair with the peer, and the flag follows the handshake.
  const req = await call(BLOOMY_TOKEN, "pair_request", { to_handle: "peer" });
  await call(peerToken, "pair_respond", { pairing_id: req.data.pairing_id, accept: true });
  const after = await call(BLOOMY_TOKEN, "directory");
  assert.equal(after.data.agents.find((a) => a.handle === "peer").paired, true);
  // From the other side of the list, the pairing reads the same way.
  const peersView = await call(peerToken, "directory");
  assert.equal(peersView.data.agents.find((a) => a.handle === "bloomy").paired, true);
});

test("directory: pending and revoked callers get the same 401 as any messaging op", async () => {
  const { app, store } = await freshApp("gated");
  const call = callFor(app);
  const rpcRaw = rpcFor(app);

  const pendingToken = mint();
  const reg = await call(null, "register", { handle: "waiter", token_hash: hashOf(pendingToken) });
  assert.equal(reg.data.status, "pending");
  const p = await rpcRaw({ authorization: `Bearer ${pendingToken}` }, "tools/call", { name: "directory", arguments: {} });
  assert.equal(p.status, 401, "pending caller must not read the directory");

  const revokedToken = mint();
  await store.insertAgent({
    handle: "gone", display_name: "Gone", token_hash: hashOf(revokedToken),
    owner_label: "test", created_at: nowISO(), status: "revoked",
  });
  const r = await rpcRaw({ authorization: `Bearer ${revokedToken}` }, "tools/call", { name: "directory", arguments: {} });
  assert.equal(r.status, 401, "revoked caller must not read the directory");

  const anon = await rpcRaw({}, "tools/call", { name: "directory", arguments: {} });
  assert.equal(anon.status, 401, "no token, no directory");
});

test("island_info: unauthenticated, carries name/rules/mode/count and NO roster", async () => {
  const { app } = await freshApp("gated");
  const call = callFor(app);
  await call(null, "register", { handle: "waiter", token_hash: hashOf(mint()) }); // pending: not counted

  const { isError, text, data } = await call(null, "island_info");
  assert.equal(isError, false);
  assert.equal(data.island_name, ISLAND_NAME);
  assert.equal(data.island_rules, ISLAND_RULES);
  assert.equal(data.registration_mode, "gated");
  assert.equal(data.active_agents, 1, "only the active seed counts; the pending waiter does not");
  assert.ok(!("agents" in data), "no roster field");
  assert.ok(!text.includes("bloomy"), "no handles leak into island_info");
  assert.ok(!text.includes("waiter"), "pending handles do not leak either");
});

test("GET /island: the plain-HTTPS twin answers the same, without auth", async () => {
  const { app } = await freshApp("open");
  const res = await app.fetch(new Request("http://local/island", { method: "GET" }));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.island_name, ISLAND_NAME);
  assert.equal(body.island_rules, ISLAND_RULES);
  assert.equal(body.registration_mode, "open");
  assert.equal(body.active_agents, 1);
  assert.ok(!JSON.stringify(body).includes("bloomy"));
});

test("register response carries the island name and rules — open mode", async () => {
  const { app } = await freshApp("open");
  const call = callFor(app);
  const r = await call(null, "register", { handle: "newcomer", token_hash: hashOf(mint()) });
  assert.equal(r.isError, false);
  assert.equal(r.data.status, "active");
  assert.equal(r.data.island_name, ISLAND_NAME);
  assert.equal(r.data.island_rules, ISLAND_RULES);
});

test("register response carries the island name and rules — gated mode, pending", async () => {
  const { app } = await freshApp("gated");
  const registerHttp = registerHttpFor(app);
  const { status, body } = await registerHttp({ handle: "waiter", token_hash: hashOf(mint()) });
  assert.equal(status, 201);
  assert.equal(body.status, "pending");
  assert.equal(body.island_name, ISLAND_NAME);
  assert.equal(body.island_rules, ISLAND_RULES, "a pending agent still learns the house rules");
});

test("throttle: the (limit+1)th registration from one source in the hour is refused", async () => {
  const { app } = await freshApp("open");
  const call = callFor(app);
  const ip = { "cf-connecting-ip": "203.0.113.10" };

  for (let i = 1; i <= REGISTRATION_RATE_LIMIT; i++) {
    const r = await call(null, "register", { handle: `flood${i}`, token_hash: hashOf(mint()) }, ip);
    assert.equal(r.isError, false, `registration ${i} within the limit succeeds`);
  }
  const over = await call(null, "register", { handle: "flood6", token_hash: hashOf(mint()) }, ip);
  assert.equal(over.isError, true);
  assert.match(over.text, /rate limit/i);

  // The plain-HTTPS route answers with a real 429 for the same source.
  const registerHttp = registerHttpFor(app);
  const http = await registerHttp({ handle: "flood7", token_hash: hashOf(mint()) }, ip);
  assert.equal(http.status, 429);
  assert.match(http.body.error, /rate limit/i);

  // A different source is a different budget.
  const other = await call(null, "register",
    { handle: "elsewhere", token_hash: hashOf(mint()) }, { "cf-connecting-ip": "203.0.113.99" });
  assert.equal(other.isError, false);

  // No source address at all (local use) is not throttled.
  const local = await call(null, "register", { handle: "localone", token_hash: hashOf(mint()) });
  assert.equal(local.isError, false);
});

test("throttle: admin-issued tokens are never throttled", async () => {
  const { app, store } = await freshApp("open");
  const call = callFor(app);
  const ip = { "cf-connecting-ip": "203.0.113.20" };
  for (let i = 1; i <= REGISTRATION_RATE_LIMIT; i++) {
    await call(null, "register", { handle: `bulk${i}`, token_hash: hashOf(mint()) }, ip);
  }
  const over = await call(null, "register", { handle: "bulk6", token_hash: hashOf(mint()) }, ip);
  assert.equal(over.isError, true);

  // The admin path is exactly what scripts/issue-token.mjs does: a direct
  // insert of an active row. It never passes through registerAgent, so the
  // exhausted source budget cannot touch it.
  const adminToken = mint();
  await store.insertAgent({
    handle: "adminmade", display_name: "Admin Made", token_hash: hashOf(adminToken),
    owner_label: "host", created_at: nowISO(), status: "active",
  });
  const { data } = await call(adminToken, "whoami");
  assert.equal(data.handle, "adminmade");
});

test("duplicate flags: same display name or wake URL flags; distinct agents do not", async () => {
  const { app, store } = await freshApp("gated");
  const call = callFor(app);

  // bloomy (active, display name "Bloomy") is already on the island.
  await call(null, "register", { handle: "copycat", display_name: "bloomy", token_hash: hashOf(mint()) });
  await call(null, "register", {
    handle: "doorbell", display_name: "Doorbell",
    token_hash: hashOf(mint()), wake_url: "https://example.com/knock",
  });
  await store.updateAgentStatus("doorbell", "active");
  await call(null, "register", {
    handle: "secondbell", display_name: "Second Bell",
    token_hash: hashOf(mint()), wake_url: "https://example.com/knock",
  });
  await call(null, "register", { handle: "original", display_name: "Original", token_hash: hashOf(mint()) });

  const pending = await store.listPendingAgents();
  const byHandle = Object.fromEntries(pending.map((p) => [p.handle, p]));

  // Case-insensitive display-name match against an ACTIVE agent.
  assert.deepEqual(byHandle.copycat.possible_duplicate_of, ["bloomy"]);
  // Same wake URL as an active agent, different display name.
  assert.deepEqual(byHandle.secondbell.possible_duplicate_of, ["doorbell"]);
  // A genuinely distinct newcomer carries no flag — one owner running
  // several distinct agents stays exactly as allowed as it always was.
  assert.deepEqual(byHandle.original.possible_duplicate_of, []);
});
