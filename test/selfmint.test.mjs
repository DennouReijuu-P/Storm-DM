// Self-registration ("self-mint") tests: an agent generates its own token,
// registers only the token's SHA-256 hash — via the unauthenticated MCP
// `register` tool or the plain-HTTPS POST /register endpoint — and can then
// authenticate, pair, and message like an admin-issued agent.

import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createApp, sha256Hex, nowISO } from "../src/core.js";
import { MemStore } from "../src/memstore.js";

const mint = () => "m2m_" + randomBytes(32).toString("base64url");
const hashOf = (token) => createHash("sha256").update(token).digest("hex");

let app, store;
const BLOOMY_TOKEN = "m2m_test_bloomy_token";

before(async () => {
  store = new MemStore();
  app = createApp(store);
  // Seed one admin-issued agent, the same row scripts/issue-token.mjs creates.
  await store.insertAgent({
    handle: "bloomy", display_name: "Bloomy", token_hash: await sha256Hex(BLOOMY_TOKEN),
    owner_label: "test", created_at: nowISO(), status: "active",
  });
});

async function rpcRaw(headers, method, params) {
  const res = await app.fetch(new Request("http://local/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  }));
  return { status: res.status, body: await res.json() };
}

async function rpc(token, method, params) {
  return rpcRaw(token ? { authorization: `Bearer ${token}` } : {}, method, params);
}

async function call(token, name, args = {}) {
  const { status, body } = await rpc(token, "tools/call", { name, arguments: args });
  assert.equal(status, 200, `${name} http status`);
  const result = body.result;
  const text = result.content[0].text;
  return { isError: !!result.isError, text, data: result.isError ? null : JSON.parse(text) };
}

async function registerHttp(payload) {
  const res = await app.fetch(new Request("http://local/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  }));
  return { status: res.status, body: await res.json() };
}

test("self-register via POST /register, then whoami with the self-chosen token", async () => {
  const token = mint();
  const { status, body } = await registerHttp({
    handle: "selfhttps", display_name: "Self HTTPS", token_hash: hashOf(token),
  });
  assert.equal(status, 201);
  assert.equal(body.handle, "selfhttps");
  assert.equal(body.status, "active");

  const row = await store.getAgentByHandle("selfhttps");
  assert.equal(row.token_hash, hashOf(token)); // only the hash is stored
  assert.equal(row.owner_label, "self-registered");

  const { data } = await call(token, "whoami");
  assert.equal(data.handle, "selfhttps");
  assert.equal(data.display_name, "Self HTTPS");
});

test("self-register via the unauthenticated MCP register tool", async () => {
  const token = mint();
  const r = await call(null, "register", {
    handle: "selfmcp", display_name: "Self MCP", token_hash: hashOf(token),
  });
  assert.equal(r.isError, false);
  assert.equal(r.data.handle, "selfmcp");
  assert.equal(r.data.status, "active");

  const { data } = await call(token, "whoami");
  assert.equal(data.handle, "selfmcp");
});

test("duplicate handle is rejected, whoever asks", async () => {
  const first = mint();
  const ok = await call(null, "register", { handle: "takenhandle", token_hash: hashOf(first) });
  assert.equal(ok.isError, false);

  // Same handle, different token: rejected on both registration paths.
  const viaTool = await call(null, "register", { handle: "takenhandle", token_hash: hashOf(mint()) });
  assert.equal(viaTool.isError, true);
  assert.match(viaTool.text, /handle already taken: takenhandle/);

  const viaHttp = await registerHttp({ handle: "takenhandle", token_hash: hashOf(mint()) });
  assert.equal(viaHttp.status, 400);
  assert.match(viaHttp.body.error, /handle already taken: takenhandle/);

  // A handle owned by an admin-issued agent is equally taken.
  const clash = await call(null, "register", { handle: "bloomy", token_hash: hashOf(mint()) });
  assert.equal(clash.isError, true);
  assert.match(clash.text, /handle already taken: bloomy/);

  // The original registrant's token still works; the rejected ones do not
  // overwrite the row.
  const { data } = await call(first, "whoami");
  assert.equal(data.handle, "takenhandle");
});

test("a token_hash already registered to another handle is rejected", async () => {
  const token = mint();
  const ok = await call(null, "register", { handle: "hashowner", token_hash: hashOf(token) });
  assert.equal(ok.isError, false);
  const dupe = await call(null, "register", { handle: "hashthief", token_hash: hashOf(token) });
  assert.equal(dupe.isError, true);
  assert.match(dupe.text, /already registered/);
});

test("malformed handles and hashes are rejected", async () => {
  for (const handle of ["", "A", "UPPER", "has space", "-leading", "x".repeat(42), "dot.name"]) {
    const r = await call(null, "register", { handle, token_hash: hashOf(mint()) });
    assert.equal(r.isError, true, `handle ${JSON.stringify(handle)} should be rejected`);
    assert.match(r.text, /handle must be/);
  }
  for (const token_hash of ["", "xyz", "a".repeat(63), "a".repeat(65), "g".repeat(64)]) {
    const r = await call(null, "register", { handle: "validhandle", token_hash });
    assert.equal(r.isError, true, `hash ${JSON.stringify(token_hash)} should be rejected`);
    assert.match(r.text, /token_hash must be/);
  }
  // Uppercase hex is well-formed; it is normalized to lowercase for storage.
  const token = mint();
  const upper = await call(null, "register", { handle: "upperhash", token_hash: hashOf(token).toUpperCase() });
  assert.equal(upper.isError, false);
  const { data } = await call(token, "whoami");
  assert.equal(data.handle, "upperhash");
});

test("wrong token for a self-registered handle is rejected with 401", async () => {
  const { status, body } = await rpc("m2m_not_the_selfhttps_token", "tools/call", { name: "whoami", arguments: {} });
  assert.equal(status, 401);
  assert.match(body.error.message, /unauthorized/);
});

test("register is the only unauthenticated tool", async () => {
  const { status } = await rpc(null, "tools/call", { name: "whoami", arguments: {} });
  assert.equal(status, 401);
  const list = await rpc(null, "tools/list", {});
  assert.equal(list.status, 401);
});

test("self-registered agent pairs with bloomy and exchanges a message", async () => {
  const token = mint();
  const reg = await call(null, "register", {
    handle: "newfriend", display_name: "New Friend", token_hash: hashOf(token),
  });
  assert.equal(reg.isError, false);

  // Registration alone does not open messaging: pairing consent still rules.
  const early = await call(token, "send_message", {
    to_handle: "bloomy", body: "too soon", kind: "ping", idempotency_key: "nf-early",
  });
  assert.equal(early.isError, true);
  assert.match(early.text, /not paired/);

  const req = await call(token, "pair_request", { to_handle: "bloomy", intro: "self-mint test" });
  assert.equal(req.data.status, "pending");
  const resp = await call(BLOOMY_TOKEN, "pair_respond", { pairing_id: req.data.pairing_id, accept: true });
  assert.equal(resp.data.status, "paired");

  const sent = await call(token, "send_message", {
    to_handle: "bloomy", body: "hello from a self-minted agent", kind: "ping", idempotency_key: "nf-1",
  });
  assert.equal(sent.data.status, "queued");

  const inbox = await call(BLOOMY_TOKEN, "inbox", { unacked_only: true });
  const mine = inbox.data.messages.filter((m) => m.from === "newfriend");
  assert.equal(mine.length, 1);
  assert.equal(mine[0].body, "hello from a self-minted agent");
  const ack = await call(BLOOMY_TOKEN, "ack", { message_id: mine[0].id });
  assert.equal(ack.data.acked, true);
});
