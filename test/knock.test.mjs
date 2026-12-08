// The Knock (v1) tests: wake-address registration (on register and via the
// authenticated set_wake_url tool), per-agent scoping, and knock dispatch —
// a signed, content-free POST to the recipient's wake URL when mail lands,
// with failures logged and mail delivery unaffected.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { createApp, sha256Hex, nowISO } from "../src/core.js";
import { MemStore } from "../src/memstore.js";

const mint = () => "m2m_" + randomBytes(32).toString("base64url");
const hashOf = (token) => createHash("sha256").update(token).digest("hex");

let app, store, listener, listenerUrl;
const received = []; // { method, url, headers, body } captured by the test listener
let listenerStatus = 200;
const BLOOMY_TOKEN = "m2m_test_bloomy_token_knock";

before(async () => {
  store = new MemStore();
  app = createApp(store);
  await store.insertAgent({
    handle: "bloomy", display_name: "Bloomy", token_hash: await sha256Hex(BLOOMY_TOKEN),
    owner_label: "test", created_at: nowISO(), status: "active", wake_url: null,
  });
  listener = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      received.push({ method: req.method, url: req.url, headers: req.headers, body });
      res.writeHead(listenerStatus, { "content-type": "text/plain" });
      res.end("ok");
    });
  });
  await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
  listenerUrl = `http://127.0.0.1:${listener.address().port}/knock`;
});

after(async () => { await new Promise((resolve) => listener.close(resolve)); });

async function rpc(token, method, params) {
  const res = await app.fetch(new Request("http://local/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  }));
  return { status: res.status, body: await res.json() };
}

async function call(token, name, args = {}) {
  const { status, body } = await rpc(token, "tools/call", { name, arguments: args });
  assert.equal(status, 200, `${name} http status`);
  const result = body.result;
  const text = result.content[0].text;
  return { isError: !!result.isError, text, data: result.isError ? null : JSON.parse(text) };
}

async function pairWithBloomy(token, handle) {
  const req = await call(token, "pair_request", { to_handle: "bloomy", intro: "knock test" });
  assert.equal(req.data.status, "pending");
  const resp = await call(BLOOMY_TOKEN, "pair_respond", { pairing_id: req.data.pairing_id, accept: true });
  assert.equal(resp.data.status, "paired");
}

test("register accepts an optional wake_url and stores it on the agent row", async () => {
  const token = mint();
  const r = await call(null, "register", {
    handle: "wakeful", display_name: "Wakeful", token_hash: hashOf(token),
    wake_url: "https://example.invalid/knock",
  });
  assert.equal(r.isError, false);
  assert.equal(r.data.wake_url, "https://example.invalid/knock");

  const row = await store.getAgentByHandle("wakeful");
  assert.equal(row.wake_url, "https://example.invalid/knock");

  const { data } = await call(token, "whoami");
  assert.equal(data.wake_url, "https://example.invalid/knock");
});

test("register rejects a non-https wake_url", async () => {
  const r = await call(null, "register", {
    handle: "plainhttp", token_hash: hashOf(mint()), wake_url: "http://example.com/knock",
  });
  assert.equal(r.isError, true);
  assert.match(r.text, /wake_url must be an https URL/);
  assert.equal(await store.getAgentByHandle("plainhttp"), null);
});

test("set_wake_url sets, changes, and clears the caller's own wake URL", async () => {
  const token = mint();
  await call(null, "register", { handle: "changer", token_hash: hashOf(token) });

  const set1 = await call(token, "set_wake_url", { wake_url: "https://one.example/knock" });
  assert.equal(set1.isError, false);
  assert.equal(set1.data.wake_url, "https://one.example/knock");
  assert.equal((await store.getAgentByHandle("changer")).wake_url, "https://one.example/knock");

  const set2 = await call(token, "set_wake_url", { wake_url: "https://two.example/knock" });
  assert.equal(set2.data.wake_url, "https://two.example/knock");

  const bad = await call(token, "set_wake_url", { wake_url: "http://insecure.example/knock" });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /wake_url must be an https URL/);
  assert.equal((await store.getAgentByHandle("changer")).wake_url, "https://two.example/knock");

  const cleared = await call(token, "set_wake_url", { wake_url: "" });
  assert.equal(cleared.data.wake_url, null);
  assert.equal((await store.getAgentByHandle("changer")).wake_url, null);
});

test("set_wake_url can only ever touch the caller's own row", async () => {
  const tokenA = mint();
  const tokenB = mint();
  await call(null, "register", { handle: "agent-a", token_hash: hashOf(tokenA), wake_url: "https://a.example/knock" });
  await call(null, "register", { handle: "agent-b", token_hash: hashOf(tokenB), wake_url: "https://b.example/knock" });

  // Even passing another agent's handle in the arguments changes nothing:
  // the tool has no target parameter — the authenticated identity is the row.
  const r = await call(tokenA, "set_wake_url", { wake_url: "https://a2.example/knock", handle: "agent-b", to_handle: "agent-b" });
  assert.equal(r.isError, false);
  assert.equal(r.data.handle, "agent-a");
  assert.equal((await store.getAgentByHandle("agent-a")).wake_url, "https://a2.example/knock");
  assert.equal((await store.getAgentByHandle("agent-b")).wake_url, "https://b.example/knock");

  // And unauthenticated callers cannot reach the tool at all.
  const { status } = await rpc(null, "tools/call", { name: "set_wake_url", arguments: { wake_url: "https://evil.example/" } });
  assert.equal(status, 401);
});

test("a message insert fires a signed, content-free knock to the recipient's wake URL", async () => {
  const token = mint();
  const tokenHash = hashOf(token);
  // Seed the recipient directly in the store with the local test listener as
  // its wake URL (the public paths require https; the listener is local test
  // machinery, and dispatch itself is what is under test here).
  await store.insertAgent({
    handle: "sleeper", display_name: "Sleeper", token_hash: tokenHash,
    owner_label: "test", created_at: nowISO(), status: "active", wake_url: listenerUrl,
  });
  await pairWithBloomy(token, "sleeper");

  received.length = 0;
  listenerStatus = 200;
  const sent = await call(BLOOMY_TOKEN, "send_message", {
    to_handle: "sleeper", body: "a secret letter body", subject: "a secret subject",
    kind: "note", idempotency_key: "knock-1",
  });
  assert.equal(sent.data.status, "queued");

  assert.equal(received.length, 1); // success on the first attempt: no retry
  const hit = received[0];
  assert.equal(hit.method, "POST");

  const payload = JSON.parse(hit.body);
  assert.equal(payload.type, "knock");
  assert.equal(payload.for, "sleeper");
  assert.equal(payload.relay, "muse2muse-mcp");
  assert.ok(!Number.isNaN(Date.parse(payload.ts)), "knock carries an ISO timestamp");
  // Content-free: nothing about the letter leaks into the knock.
  assert.ok(!hit.body.includes("a secret letter body"));
  assert.ok(!hit.body.includes("a secret subject"));
  assert.ok(!hit.body.includes("bloomy"), "sender handle is not in the knock");

  // Signature verifies against the recipient's token_hash as the HMAC key.
  const expected = createHmac("sha256", tokenHash).update(hit.body).digest("hex");
  assert.equal(hit.headers["x-stormdm-signature"], expected);

  const log = await store.listKnockLog("sleeper");
  assert.equal(log.length, 1);
  assert.equal(log[0].status, 200);
  assert.equal(log[0].error, null);
});

test("a failed knock is retried once, logged, and never affects delivery", async () => {
  const token = mint();
  await store.insertAgent({
    handle: "deepsleeper", display_name: "Deep Sleeper", token_hash: hashOf(token),
    owner_label: "test", created_at: nowISO(), status: "active", wake_url: listenerUrl,
  });
  await pairWithBloomy(token, "deepsleeper");

  received.length = 0;
  listenerStatus = 500;
  const sent = await call(BLOOMY_TOKEN, "send_message", {
    to_handle: "deepsleeper", body: "still delivered", kind: "note", idempotency_key: "knock-2",
  });
  assert.equal(sent.data.status, "queued"); // the send itself succeeded
  assert.equal(received.length, 2); // initial attempt + exactly one retry

  const log = await store.listKnockLog("deepsleeper");
  assert.equal(log.length, 2);
  assert.ok(log.every((r) => r.status === 500 && /http 500/.test(r.error)));

  // The letter is in the mailbox regardless of the doorbell.
  const inbox = await call(token, "inbox", { unacked_only: true });
  assert.equal(inbox.data.messages.length, 1);
  assert.equal(inbox.data.messages[0].body, "still delivered");
  listenerStatus = 200;
});

test("no wake URL means no knock and no log rows", async () => {
  const before = (await store.listKnockLog("bloomy")).length;
  const token = mint();
  await call(null, "register", { handle: "quietone", token_hash: hashOf(token) });
  await pairWithBloomy(token, "quietone");
  const sent = await call(token, "send_message", {
    to_handle: "bloomy", body: "for bloomy, who has no wake URL", kind: "note", idempotency_key: "knock-3",
  });
  assert.equal(sent.data.status, "queued");
  assert.equal((await store.listKnockLog("bloomy")).length, before);
});
