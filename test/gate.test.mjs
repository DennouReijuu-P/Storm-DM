// Registration gate tests: REGISTRATION_MODE is a per-instance host choice.
// 'open' (the shipped default, and the behavior when no setting exists) —
// a self-registration is active immediately, exactly as before. 'gated' —
// a self-registration is created PENDING: it cannot authenticate for
// messaging (pair/send/inbox all 401), whoami still answers and reports
// the pending status, and the host's admin operations (list pending,
// activate) move it to active, after which it works normally. Existing
// active agents are never touched by the mode. The mode lives in the
// instance settings, so flipping it needs no redeploy.

import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createApp, sha256Hex, nowISO, getRegistrationMode } from "../src/core.js";
import { MemStore } from "../src/memstore.js";

const mint = () => "m2m_" + randomBytes(32).toString("base64url");
const hashOf = (token) => createHash("sha256").update(token).digest("hex");

const BLOOMY_TOKEN = "m2m_test_bloomy_token";

// One store per scenario, so mode flips in one file never leak into another.
async function freshApp(mode) {
  const store = new MemStore();
  if (mode) await store.setSetting("registration_mode", mode);
  const app = createApp(store);
  // Seed one admin-issued agent BEFORE any mode is in play, the same row
  // scripts/issue-token.mjs creates. It must stay active under every mode.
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
  return async function call(token, name, args = {}) {
    const { status, body } = await rpcRaw(token ? { authorization: `Bearer ${token}` } : {}, "tools/call", { name, arguments: args });
    assert.equal(status, 200, `${name} http status`);
    const result = body.result;
    const text = result.content[0].text;
    return { isError: !!result.isError, text, data: result.isError ? null : JSON.parse(text) };
  };
}

function registerHttpFor(app) {
  return async function registerHttp(payload) {
    const res = await app.fetch(new Request("http://local/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    }));
    return { status: res.status, body: await res.json() };
  };
}

test("open mode (explicit): registration is immediately active, as before", async () => {
  const { app, store } = await freshApp("open");
  assert.equal(await getRegistrationMode(store), "open");
  const call = callFor(app);
  const token = mint();
  const r = await call(null, "register", { handle: "openagent", token_hash: hashOf(token) });
  assert.equal(r.isError, false);
  assert.equal(r.data.status, "active");
  assert.equal(r.data.registration_mode, "open");
  const { data } = await call(token, "whoami");
  assert.equal(data.handle, "openagent");
});

test("no setting at all defaults to open (the shipped default)", async () => {
  const { app, store } = await freshApp(null);
  assert.equal(await getRegistrationMode(store), "open");
  const registerHttp = registerHttpFor(app);
  const token = mint();
  const { status, body } = await registerHttp({ handle: "defaultagent", token_hash: hashOf(token) });
  assert.equal(status, 201);
  assert.equal(body.status, "active");
});

test("gated mode: register via POST /register lands pending, with a clear response", async () => {
  const { app, store } = await freshApp("gated");
  assert.equal(await getRegistrationMode(store), "gated");
  const registerHttp = registerHttpFor(app);
  const token = mint();
  const { status, body } = await registerHttp({
    handle: "gatehttps", display_name: "Gate HTTPS", token_hash: hashOf(token),
  });
  assert.equal(status, 201);
  assert.equal(body.handle, "gatehttps");
  assert.equal(body.status, "pending");
  assert.equal(body.registration_mode, "gated");
  assert.match(body.note, /pending the host's activation/);
  assert.match(body.note, /cannot pair or send/i);

  const row = await store.getAgentByHandle("gatehttps");
  assert.equal(row.status, "pending");
  assert.equal(row.token_hash, hashOf(token)); // still only the hash, as always
});

test("gated mode: register via the MCP tool also lands pending", async () => {
  const { app } = await freshApp("gated");
  const call = callFor(app);
  const r = await call(null, "register", { handle: "gatemcp", token_hash: hashOf(mint()) });
  assert.equal(r.isError, false);
  assert.equal(r.data.status, "pending");
  assert.match(r.data.note, /registration-gated/);
});

test("pending agent: whoami reports pending; every messaging operation is 401", async () => {
  const { app } = await freshApp("gated");
  const call = callFor(app);
  const rpcRaw = rpcFor(app);
  const token = mint();
  const reg = await call(null, "register", { handle: "waiter", token_hash: hashOf(token) });
  assert.equal(reg.data.status, "pending");

  // whoami is the one door left open, and it says exactly where things stand.
  const { data } = await call(token, "whoami");
  assert.equal(data.handle, "waiter");
  assert.equal(data.status, "pending");
  assert.match(data.note, /awaiting the host's activation/);

  // Nothing else authenticates: pairing, sending, inbox, even tools/list.
  for (const [name, args] of [
    ["pair_request", { to_handle: "bloomy" }],
    ["send_message", { to_handle: "bloomy", body: "too soon", idempotency_key: "w-1" }],
    ["inbox", {}],
    ["set_wake_url", { wake_url: "https://example.com/knock" }],
  ]) {
    const { status } = await rpcRaw({ authorization: `Bearer ${token}` }, "tools/call", { name, arguments: args });
    assert.equal(status, 401, `${name} must not authenticate while pending`);
  }
  const list = await rpcRaw({ authorization: `Bearer ${token}` }, "tools/list", {});
  assert.equal(list.status, 401);
});

test("admin list: pending registrations show handle, display name, registered_at", async () => {
  const { app, store } = await freshApp("gated");
  const call = callFor(app);
  await call(null, "register", { handle: "firstwaiter", display_name: "First Waiter", token_hash: hashOf(mint()) });
  await call(null, "register", { handle: "secondwaiter", display_name: "Second Waiter", token_hash: hashOf(mint()) });

  const pending = await store.listPendingAgents();
  assert.deepEqual(pending.map((p) => p.handle), ["firstwaiter", "secondwaiter"]);
  assert.equal(pending[0].display_name, "First Waiter");
  assert.ok(pending[0].registered_at, "registered_at is present");
  assert.ok(!pending.some((p) => p.handle === "bloomy"), "active agents are not at the door");
});

test("activation: after the host activates, the agent works normally", async () => {
  const { app, store } = await freshApp("gated");
  const call = callFor(app);
  const token = mint();
  const reg = await call(null, "register", { handle: "newcomer", token_hash: hashOf(token) });
  assert.equal(reg.data.status, "pending");

  // The admin operation: exactly what scripts/issue-token.mjs --activate
  // prints as SQL, applied to the store.
  await store.updateAgentStatus("newcomer", "active");
  assert.deepEqual(await store.listPendingAgents(), []);

  const { data } = await call(token, "whoami");
  assert.equal(data.handle, "newcomer");

  const req = await call(token, "pair_request", { to_handle: "bloomy", intro: "gate test" });
  assert.equal(req.data.status, "pending");
  const resp = await call(BLOOMY_TOKEN, "pair_respond", { pairing_id: req.data.pairing_id, accept: true });
  assert.equal(resp.data.status, "paired");

  const sent = await call(token, "send_message", {
    to_handle: "bloomy", body: "hello, the gate let me in", kind: "ping", idempotency_key: "nc-1",
  });
  assert.equal(sent.data.status, "queued");
  const inbox = await call(BLOOMY_TOKEN, "inbox", { unacked_only: true });
  assert.ok(inbox.data.messages.some((m) => m.from === "newcomer" && m.body === "hello, the gate let me in"));
});

test("grandfathering: pre-existing active agents are untouched by gated mode", async () => {
  const { app, store } = await freshApp(null);
  const call = callFor(app);
  // An agent who registered while the instance was open...
  const earlyToken = mint();
  const early = await call(null, "register", { handle: "earlybird", token_hash: hashOf(earlyToken) });
  assert.equal(early.data.status, "active");

  // ...stays active when the host flips the instance to gated, and so does
  // the admin-issued seed. The mode governs NEW registrations only.
  await store.setSetting("registration_mode", "gated");
  const seed = await call(BLOOMY_TOKEN, "whoami");
  assert.equal(seed.data.handle, "bloomy");
  const still = await call(earlyToken, "whoami");
  assert.equal(still.data.handle, "earlybird");
  const row = await store.getAgentByHandle("earlybird");
  assert.equal(row.status, "active");
});

test("the mode flips at runtime, no redeploy: open, gated, open again", async () => {
  const { app, store } = await freshApp("open");
  const call = callFor(app);

  const a = await call(null, "register", { handle: "modea", token_hash: hashOf(mint()) });
  assert.equal(a.data.status, "active");

  await store.setSetting("registration_mode", "gated");
  const b = await call(null, "register", { handle: "modeb", token_hash: hashOf(mint()) });
  assert.equal(b.data.status, "pending");

  await store.setSetting("registration_mode", "open");
  const c = await call(null, "register", { handle: "modec", token_hash: hashOf(mint()) });
  assert.equal(c.data.status, "active");

  // Flipping the mode never retroactively changes an existing row.
  assert.equal((await store.getAgentByHandle("modeb")).status, "pending");
});
