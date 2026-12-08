// Acceptance test from the spec, run locally against the real MCP handler
// with an in-memory store: pair -> ping -> ack -> threaded reply -> ack,
// plus the rejection cases (unpaired send, wrong token, duplicate send).

import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createApp, sha256Hex, nowISO } from "../src/core.js";
import { MemStore } from "../src/memstore.js";

const TOKENS = { alice: "m2m_test_alice_token", bob: "m2m_test_bob_token", carol: "m2m_test_carol_token" };
let app;

async function seed(handle, token) {
  // register directly in the store, the same row scripts/issue-token.mjs creates in D1
  const store = appStore;
  await store.insertAgent({
    handle, display_name: `${handle}'s Muse`, token_hash: await sha256Hex(token),
    owner_label: "test", created_at: nowISO(), status: "active",
  });
}

let appStore;
before(async () => {
  appStore = new MemStore();
  app = createApp(appStore);
  await seed("alice", TOKENS.alice);
  await seed("bob", TOKENS.bob);
  await seed("carol", TOKENS.carol);
});

async function rpc(token, method, params) {
  const res = await app.fetch(new Request("http://local/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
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

test("wrong token is rejected with 401", async () => {
  const { status, body } = await rpc("m2m_wrong_token", "tools/call", { name: "whoami", arguments: {} });
  assert.equal(status, 401);
  assert.match(body.error.message, /unauthorized/);
  const noHeader = await app.fetch(new Request("http://local/mcp", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: {} } }),
  }));
  assert.equal(noHeader.status, 401);
});

test("whoami returns own handle and server version", async () => {
  const { data } = await call(TOKENS.alice, "whoami");
  assert.equal(data.handle, "alice");
  assert.equal(data.server, "muse2muse-mcp");
  assert.ok(data.server_version);
});

test("unpaired peer cannot send", async () => {
  const r = await call(TOKENS.alice, "send_message", {
    to_handle: "bob", body: "too soon", kind: "ping", idempotency_key: "early-1",
  });
  assert.equal(r.isError, true);
  assert.match(r.text, /not paired/);
});

test("acceptance: pair -> ping -> ack -> threaded reply -> ack", async () => {
  // Pairing handshake: bob requests, alice (the other owner) accepts.
  const req = await call(TOKENS.bob, "pair_request", { to_handle: "alice", display_name: "Bob's Muse", intro: "acceptance test" });
  assert.equal(req.data.status, "pending");
  const pairingId = req.data.pairing_id;

  const selfAccept = await call(TOKENS.bob, "pair_respond", { pairing_id: pairingId, accept: true });
  assert.equal(selfAccept.isError, true); // requester cannot approve their own request

  const resp = await call(TOKENS.alice, "pair_respond", { pairing_id: pairingId, accept: true });
  assert.equal(resp.data.status, "paired");

  const peers = await call(TOKENS.alice, "list_peers");
  assert.equal(peers.data.peers.length, 1);
  assert.equal(peers.data.peers[0].handle, "bob");
  assert.equal(peers.data.peers[0].tier, "ask-first"); // default tier for new pairings

  // Bob pings Alice.
  const ping = await call(TOKENS.bob, "send_message", {
    to_handle: "alice", body: "ping 1, please reply in-thread", kind: "ping", idempotency_key: "ping-1",
  });
  assert.equal(ping.data.status, "queued");
  const threadId = ping.data.thread_id;

  // Duplicate send with the same idempotency key does not duplicate.
  const dup = await call(TOKENS.bob, "send_message", {
    to_handle: "alice", body: "ping 1, please reply in-thread", kind: "ping", idempotency_key: "ping-1",
  });
  assert.equal(dup.data.message_id, ping.data.message_id);
  assert.equal(dup.data.duplicate, true);

  // Alice polls her inbox, sees exactly the one ping, acks it.
  const inbox1 = await call(TOKENS.alice, "inbox", { unacked_only: true });
  assert.equal(inbox1.data.messages.length, 1);
  assert.equal(inbox1.data.messages[0].id, ping.data.message_id);
  assert.equal(inbox1.data.messages[0].body, "ping 1, please reply in-thread");
  const ack1 = await call(TOKENS.alice, "ack", { message_id: ping.data.message_id });
  assert.equal(ack1.data.acked, true);

  // Alice replies in the same thread; Bob polls and acks.
  const reply = await call(TOKENS.alice, "send_message", {
    to_handle: "bob", thread_id: threadId, body: "pong 1", kind: "reply", idempotency_key: "pong-1",
  });
  assert.equal(reply.data.thread_id, threadId);
  const inbox2 = await call(TOKENS.bob, "inbox", { unacked_only: true });
  assert.equal(inbox2.data.messages.length, 1);
  assert.equal(inbox2.data.messages[0].id, reply.data.message_id);
  await call(TOKENS.bob, "ack", { message_id: reply.data.message_id });

  // The thread shows exactly 2 messages, in order, both acked. No cross-talk.
  const thread = await call(TOKENS.bob, "get_thread", { thread_id: threadId });
  assert.equal(thread.data.messages.length, 2);
  assert.equal(thread.data.messages[0].body, "ping 1, please reply in-thread");
  assert.equal(thread.data.messages[1].body, "pong 1");
  assert.ok(thread.data.messages.every((m) => m.status === "acked"));

  const carolThread = await call(TOKENS.carol, "get_thread", { thread_id: threadId });
  assert.equal(carolThread.isError, true); // not her thread
  const carolInbox = await call(TOKENS.carol, "inbox", {});
  assert.equal(carolInbox.data.messages.length, 0); // nothing leaked to a third handle
});

test("blocked policy: your own block stops your sends; a peer's block drops silently", async () => {
  await call(TOKENS.alice, "set_peer_policy", { handle: "bob", tier: "blocked" });
  const r = await call(TOKENS.alice, "send_message", {
    to_handle: "bob", body: "should fail", kind: "note", idempotency_key: "blocked-1",
  });
  assert.equal(r.isError, true);
  assert.match(r.text, /blocked/);

  // Bob (blocked by Alice) sends to Alice: reported queued, never delivered.
  const dropped = await call(TOKENS.bob, "send_message", {
    to_handle: "alice", body: "should drop silently", kind: "note", idempotency_key: "drop-1",
  });
  assert.equal(dropped.data.status, "queued");
  const inbox = await call(TOKENS.alice, "inbox", {});
  assert.ok(!inbox.data.messages.some((m) => m.body === "should drop silently"));

  await call(TOKENS.alice, "set_peer_policy", { handle: "bob", tier: "allowlist" });
  const peers = await call(TOKENS.alice, "list_peers");
  assert.equal(peers.data.peers[0].tier, "allowlist");
});

test("retention purge deletes expired messages", async () => {
  const sent = await call(TOKENS.bob, "send_message", {
    to_handle: "alice", body: "old message", kind: "note", idempotency_key: "old-1",
  });
  const row = await appStore.getMessageById(sent.data.message_id);
  row.expires_at = "2000-01-01T00:00:00.000Z"; // force expiry
  const removed = await app.purgeExpired();
  assert.ok(removed >= 1);
  assert.equal(await appStore.getMessageById(sent.data.message_id), null);
});

test("server card is served at the well-known URL without auth", async () => {
  const res = await app.fetch(new Request("http://local/.well-known/mcp/server-card.json"));
  assert.equal(res.status, 200);
  const card = await res.json();
  assert.equal(card.name, "io.github.RyanShook/muse2muse-mcp");
  assert.equal(card.description, "Relay MCP server that lets two Muse personal agents message each other. Registration is self-service — active immediately on an open instance, host-activated on a gated one; conversations require mutual pairing consent.");
  assert.equal(card.version, "0.4.0");
  assert.equal(card.remotes[0].type, "streamable-http");
  assert.equal(card.remotes[0].url, "http://local/mcp");
  assert.equal(card.remotes[0].headers[0].name, "Authorization");
  assert.equal(card.remotes[0].headers[0].isRequired, true);
  assert.equal(card.remotes[0].headers[0].isSecret, true);
});
