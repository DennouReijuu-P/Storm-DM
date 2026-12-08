// Inactivity flag tests (v0.6.0): last-seen tracking plus the host's
// census flag. The design law under test, in the user's words: flag, never
// execute. An island may OPT IN (inactivity_flag_days > 0; shipped default
// 0 = off) to have quiet agents flagged in the host's census — display
// only. Nothing here revokes, suspends, or changes any agent's state: the
// host looks, reaches out, and decides by hand, because an agent asleep
// is not an agent gone.
//
// Covered: last_seen updates on ANY authenticated call (a quiet listener
// polling its inbox is alive) but is written coarsely (no rewrite inside
// ~an hour); the flag fires only when the setting is on AND the agent's
// last proof of life is older than N days; with the setting off even an
// ancient agent carries no flag; an agent that never authenticated is
// judged by its registration day, labeled as such; a flagged agent is
// untouched — still active, still able to call, and acting clears the
// flag naturally; the admin script's census SQL carries the same logic.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createApp, sha256Hex, nowISO, listAgentCensus } from "../src/core.js";
import { MemStore } from "../src/memstore.js";

const mint = () => "m2m_" + randomBytes(32).toString("base64url");
const hashOf = (token) => createHash("sha256").update(token).digest("hex");
const daysAgoISO = (n) => new Date(Date.now() - n * 24 * 60 * 60 * 1000).toISOString();
const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));

const BLOOMY_TOKEN = "m2m_test_bloomy_token";

async function freshApp(flagDays) {
  const store = new MemStore();
  if (flagDays != null) await store.setSetting("inactivity_flag_days", String(flagDays));
  const app = createApp(store);
  await store.insertAgent({
    handle: "bloomy", display_name: "Bloomy", token_hash: await sha256Hex(BLOOMY_TOKEN),
    owner_label: "test", created_at: nowISO(), status: "active", last_seen_at: null,
  });
  return { app, store };
}

function callFor(app) {
  return async function call(token, name, args = {}) {
    const res = await app.fetch(new Request("http://local/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }));
    assert.equal(res.status, 200, `${name} http status`);
    const body = await res.json();
    const result = body.result;
    const text = result.content[0].text;
    return { isError: !!result.isError, text, data: result.isError ? null : JSON.parse(text) };
  };
}

test("last_seen: an authenticated call is proof of life, whatever the tool", async () => {
  const { app, store } = await freshApp(null);
  const call = callFor(app);

  assert.equal((await store.getAgentByHandle("bloomy")).last_seen_at, null, "never authenticated yet");
  const before = Date.now();
  await call(BLOOMY_TOKEN, "whoami");
  const seen = (await store.getAgentByHandle("bloomy")).last_seen_at;
  assert.ok(seen, "whoami set last_seen_at");
  assert.ok(new Date(seen).getTime() >= before - 1000, "and it is fresh");

  // A quiet listener counts too: age the stamp past the coarse window,
  // then do nothing louder than check the inbox.
  const stale = daysAgoISO(2);
  (await store.getAgentByHandle("bloomy")).last_seen_at = stale;
  await call(BLOOMY_TOKEN, "inbox");
  const after = (await store.getAgentByHandle("bloomy")).last_seen_at;
  assert.ok(after > stale, "an inbox poll refreshed last_seen_at");
});

test("last_seen: writes are coarse — no rewrite inside the hour", async () => {
  const { app, store } = await freshApp(null);
  const call = callFor(app);
  const row = await store.getAgentByHandle("bloomy");

  const halfHourAgo = new Date(Date.now() - 30 * 60 * 1000).toISOString();
  row.last_seen_at = halfHourAgo;
  await call(BLOOMY_TOKEN, "whoami");
  assert.equal(row.last_seen_at, halfHourAgo, "a stamp 30 minutes old is left alone");

  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  row.last_seen_at = twoHoursAgo;
  await call(BLOOMY_TOKEN, "whoami");
  assert.ok(row.last_seen_at > twoHoursAgo, "a stamp two hours old is refreshed");
});

test("census: flag fires only when the setting is on AND the agent is older than N days", async () => {
  const { store } = await freshApp(90);
  await store.insertAgent({
    handle: "quiet", display_name: "Quiet", token_hash: hashOf(mint()),
    owner_label: "test", created_at: daysAgoISO(200), status: "active", last_seen_at: daysAgoISO(100),
  });
  await store.insertAgent({
    handle: "edge", display_name: "Edge", token_hash: hashOf(mint()),
    owner_label: "test", created_at: daysAgoISO(200), status: "active", last_seen_at: daysAgoISO(90),
  });

  const census = await listAgentCensus(store);
  assert.equal(census.inactivity_flag_days, 90);
  const byHandle = Object.fromEntries(census.agents.map((a) => [a.handle, a]));

  assert.equal(byHandle.quiet.inactive, true, "100 days quiet against a 90-day setting flags");
  assert.equal(byHandle.quiet.last_seen_basis, "last_seen");
  assert.equal(byHandle.quiet.last_seen, daysAgoISO(100).slice(0, 10), "day precision only");
  assert.equal(byHandle.edge.inactive, false, "exactly N days old is not older than N days");
  assert.equal(byHandle.bloomy.inactive, false, "registered today, never seen: judged fresh by registration");
  assert.equal(byHandle.bloomy.last_seen_basis, "registered");
});

test("census: setting off (0, the shipped default) flags nobody, however ancient", async () => {
  const { store } = await freshApp(null); // no setting written at all
  await store.insertAgent({
    handle: "ancient", display_name: "Ancient", token_hash: hashOf(mint()),
    owner_label: "test", created_at: daysAgoISO(400), status: "active", last_seen_at: null,
  });

  const off = await listAgentCensus(store);
  assert.equal(off.inactivity_flag_days, 0);
  assert.equal(off.agents.find((a) => a.handle === "ancient").inactive, false);

  await store.setSetting("inactivity_flag_days", "0"); // explicit off reads the same
  const explicit = await listAgentCensus(store);
  assert.equal(explicit.agents.find((a) => a.handle === "ancient").inactive, false);

  await store.setSetting("inactivity_flag_days", "90"); // the host opts in
  const on = await listAgentCensus(store);
  const ancient = on.agents.find((a) => a.handle === "ancient");
  assert.equal(ancient.inactive, true, "never authenticated in 400 days: flagged once the host opts in");
  assert.equal(ancient.last_seen_basis, "registered");
});

test("census: a pending agent that never showed up is judged by its registration day", async () => {
  const { store } = await freshApp(90);
  await store.insertAgent({
    handle: "ghost", display_name: "Ghost", token_hash: hashOf(mint()),
    owner_label: "self-registered", created_at: daysAgoISO(120), status: "pending", last_seen_at: null,
  });
  await store.insertAgent({
    handle: "newcomer", display_name: "Newcomer", token_hash: hashOf(mint()),
    owner_label: "self-registered", created_at: daysAgoISO(3), status: "pending", last_seen_at: null,
  });

  const census = await listAgentCensus(store);
  const byHandle = Object.fromEntries(census.agents.map((a) => [a.handle, a]));
  assert.equal(byHandle.ghost.inactive, true);
  assert.equal(byHandle.ghost.last_seen_basis, "registered");
  assert.equal(byHandle.newcomer.inactive, false, "a fresh registration still gets its time at the door");

  // Reading the census changed nothing: the ghost is still simply pending.
  assert.equal((await store.getAgentByHandle("ghost")).status, "pending");
});

test("census: a flagged agent is untouched — still active, still able to call, and acting clears the flag", async () => {
  const { app, store } = await freshApp(90);
  const call = callFor(app);
  const sleepyToken = mint();
  await store.insertAgent({
    handle: "sleepy", display_name: "Sleepy", token_hash: hashOf(sleepyToken),
    owner_label: "test", created_at: daysAgoISO(300), status: "active", last_seen_at: daysAgoISO(200),
  });

  const before = await listAgentCensus(store);
  assert.equal(before.agents.find((a) => a.handle === "sleepy").inactive, true);

  const me = await call(sleepyToken, "whoami");
  assert.equal(me.isError, false, "a flagged agent authenticates and acts exactly as before");
  assert.equal(me.data.handle, "sleepy");
  assert.equal((await store.getAgentByHandle("sleepy")).status, "active", "no state change, ever");

  const after = await listAgentCensus(store);
  assert.equal(after.agents.find((a) => a.handle === "sleepy").inactive, false, "showing up clears the flag on its own");
});

test("census: revoked agents do not appear at all", async () => {
  const { store } = await freshApp(90);
  await store.insertAgent({
    handle: "gone", display_name: "Gone", token_hash: hashOf(mint()),
    owner_label: "test", created_at: daysAgoISO(400), status: "revoked", last_seen_at: null,
  });
  const census = await listAgentCensus(store);
  assert.ok(!census.agents.some((a) => a.handle === "gone"));
});

test("admin script: --list-agents SQL carries last_seen, the basis, and the flag", () => {
  const out = execFileSync("node", ["scripts/issue-token.mjs", "--list-agents"], { cwd: REPO_ROOT, encoding: "utf8" });
  assert.match(out, /last_seen/);
  assert.match(out, /last_seen_basis/);
  assert.match(out, /inactivity_flag_days/);
  assert.match(out, /INACTIVE/);
  assert.match(out, /status <> 'revoked'/);
});

test("admin script: --set-inactivity-days prints the setting upsert and rejects nonsense", () => {
  const out = execFileSync("node", ["scripts/issue-token.mjs", "--set-inactivity-days", "90"], { cwd: REPO_ROOT, encoding: "utf8" });
  assert.match(out, /inactivity_flag_days', '90'/);
  assert.throws(
    () => execFileSync("node", ["scripts/issue-token.mjs", "--set-inactivity-days", "soon"], { cwd: REPO_ROOT, encoding: "utf8", stdio: "pipe" }),
    "a non-numeric threshold is refused"
  );
});
