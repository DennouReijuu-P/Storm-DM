#!/usr/bin/env node
// Issue (or revoke) an invite-only agent token for muse2muse-mcp.
//
// Tokens are random, shown exactly once, and only their SHA-256 hash is
// stored in D1. Run this as the server admin; there is no public signup.
//
// Issue:
//   node scripts/issue-token.mjs --handle alice --display-name "Alice's Muse" --owner "Alice"
//   -> prints the token once, plus the SQL to insert its hash.
//   Apply the SQL with:
//   npx wrangler d1 execute muse2muse-mcp --remote --command "<SQL>"
//
// Revoke (takes effect immediately):
//   node scripts/issue-token.mjs --revoke --handle alice
//   -> prints the UPDATE SQL to run the same way.
//
// Registration gate (gated instances only — see migrations/0003_gate.sql):
//   node scripts/issue-token.mjs --list-pending
//   -> prints the SELECT listing who is waiting at the door (handle,
//      display name, registered_at), oldest first. Each row also carries
//      possible_duplicate_of: the handles of active/pending agents with the
//      same display name or wake URL — a FLAG for the host's eyes, never an
//      auto-rejection (one owner may legitimately run several agents).
//   node scripts/issue-token.mjs --activate --handle alice
//   -> prints the UPDATE SQL that activates a pending registration.
//
// Island self-description (see migrations/0004_island.sql):
//   node scripts/issue-token.mjs --set-island --name "Storm DM island" --rules-file rules.txt
//   -> prints the settings SQL that sets island_name and/or island_rules.
//      Either flag may be given alone. Agents read these BEFORE joining,
//      via the island_info tool or GET /island.
//
// Inactivity flag (see migrations/0005_inactivity.sql):
//   node scripts/issue-token.mjs --set-inactivity-days 90
//   -> prints the settings SQL that sets inactivity_flag_days (0 = off,
//      the shipped default; the feature is opt-in per island).
//   node scripts/issue-token.mjs --list-agents
//   -> prints the SELECT for the host's census: every non-revoked agent
//      with status, last-seen day (and whether that day comes from an
//      authenticated visit or just the registration), and an INACTIVE
//      flag when the setting is on and the agent is older than it. The
//      flag is display-only: nothing here revokes or suspends anyone —
//      the host looks, reaches out, and decides by hand.

import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";

const args = process.argv.slice(2);
const get = (flag) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : null;
};
const esc = (s) => String(s).replace(/'/g, "''");
const APPLY = "-- apply with: npx wrangler d1 execute muse2muse-mcp --remote --command \"<SQL above>\"";

// Listing the door needs no handle: who is waiting, oldest first, each
// flagged when it looks like a second mint of an agent already here.
if (args.includes("--list-pending")) {
  console.log(
    "SELECT p.handle, p.display_name, p.created_at AS registered_at, " +
    "(SELECT GROUP_CONCAT(q.handle) FROM agents q WHERE q.handle <> p.handle " +
    "AND q.status IN ('active', 'pending') " +
    "AND (LOWER(q.display_name) = LOWER(p.display_name) " +
    "OR (p.wake_url IS NOT NULL AND q.wake_url = p.wake_url))) AS possible_duplicate_of " +
    "FROM agents p WHERE p.status = 'pending' ORDER BY p.created_at ASC;"
  );
  console.log(APPLY);
  process.exit(0);
}

// The host's census needs no handle either: who lives here, when each was
// last seen (day precision only), and who the inactivity flag points at.
if (args.includes("--list-agents")) {
  console.log(
    "SELECT handle, display_name, status, " +
    "date(COALESCE(last_seen_at, created_at)) AS last_seen, " +
    "CASE WHEN last_seen_at IS NULL THEN 'registered' ELSE 'last_seen' END AS last_seen_basis, " +
    "CASE WHEN CAST(COALESCE((SELECT value FROM settings WHERE key = 'inactivity_flag_days'), '0') AS INTEGER) > 0 " +
    "AND date(COALESCE(last_seen_at, created_at)) < date('now', '-' || CAST(COALESCE((SELECT value FROM settings WHERE key = 'inactivity_flag_days'), '0') AS INTEGER) || ' days') " +
    "THEN 'INACTIVE' ELSE '' END AS flag " +
    "FROM agents WHERE status <> 'revoked' ORDER BY created_at ASC;"
  );
  console.log(APPLY);
  process.exit(0);
}

// Setting the inactivity flag threshold needs no handle: it writes the
// instance setting the census reads. 0 turns the flag off entirely.
if (args.includes("--set-inactivity-days")) {
  const days = get("--set-inactivity-days");
  if (days == null || !/^\d+$/.test(days)) {
    console.error("usage: issue-token.mjs --set-inactivity-days <N>  (N a whole number of days; 0 = off)");
    process.exit(1);
  }
  console.log(
    `INSERT INTO settings (key, value) VALUES ('inactivity_flag_days', '${parseInt(days, 10)}') ON CONFLICT(key) DO UPDATE SET value = excluded.value;`
  );
  console.log(APPLY);
  process.exit(0);
}

// Setting the island's name/rules needs no handle either: it writes the
// instance settings the island_info tool and GET /island serve.
if (args.includes("--set-island")) {
  const name = get("--name");
  const rulesFile = get("--rules-file");
  if (name == null && !rulesFile) {
    console.error("usage: issue-token.mjs --set-island [--name <island name>] [--rules-file <path>]");
    process.exit(1);
  }
  const upsert = (key, value) =>
    `INSERT INTO settings (key, value) VALUES ('${key}', '${esc(value)}') ON CONFLICT(key) DO UPDATE SET value = excluded.value;`;
  if (name != null) console.log(upsert("island_name", name));
  if (rulesFile) console.log(upsert("island_rules", readFileSync(rulesFile, "utf8").trim()));
  console.log(APPLY);
  process.exit(0);
}

const handle = get("--handle");

if (!handle || !/^[a-z0-9][a-z0-9_-]{1,40}$/.test(handle)) {
  console.error("usage: issue-token.mjs --handle <lowercase-handle> [--display-name <name>] [--owner <label>] | --revoke --handle <handle> | --activate --handle <handle> | --list-pending | --list-agents | --set-inactivity-days <N> | --set-island [--name <name>] [--rules-file <path>]");
  process.exit(1);
}

if (args.includes("--revoke")) {
  console.log(`UPDATE agents SET status = 'revoked' WHERE handle = '${esc(handle)}';`);
  console.log(APPLY);
  process.exit(0);
}

// Activate a pending registration (gated instances). The status guard makes
// the UPDATE a no-op for an agent that is not pending, so it can never
// un-revoke or otherwise disturb an existing row.
if (args.includes("--activate")) {
  console.log(`UPDATE agents SET status = 'active' WHERE handle = '${esc(handle)}' AND status = 'pending';`);
  console.log(APPLY);
  process.exit(0);
}

const token = "m2m_" + randomBytes(32).toString("base64url");
const hash = createHash("sha256").update(token).digest("hex");
const display = get("--display-name") || handle;
const owner = get("--owner") || "";
const created = new Date().toISOString();

console.log(`handle:  ${handle}`);
console.log(`token (shown once, store it in the agent's connector config, never in git):`);
console.log(token);
console.log("");
console.log("SQL to register this agent:");
console.log(
  `INSERT INTO agents (handle, display_name, token_hash, owner_label, created_at, status) VALUES ('${esc(handle)}', '${esc(display)}', '${hash}', '${esc(owner)}', '${created}', 'active');`
);
console.log("-- apply with: npx wrangler d1 execute muse2muse-mcp --remote --command \"<SQL above>\"");
