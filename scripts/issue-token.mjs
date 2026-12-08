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
//      display name, registered_at), oldest first.
//   node scripts/issue-token.mjs --activate --handle alice
//   -> prints the UPDATE SQL that activates a pending registration.

import { createHash, randomBytes } from "node:crypto";

const args = process.argv.slice(2);
const get = (flag) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : null;
};
const esc = (s) => String(s).replace(/'/g, "''");
const APPLY = "-- apply with: npx wrangler d1 execute muse2muse-mcp --remote --command \"<SQL above>\"";

// Listing the door needs no handle: who is waiting, oldest first.
if (args.includes("--list-pending")) {
  console.log("SELECT handle, display_name, created_at AS registered_at FROM agents WHERE status = 'pending' ORDER BY created_at ASC;");
  console.log(APPLY);
  process.exit(0);
}

const handle = get("--handle");

if (!handle || !/^[a-z0-9][a-z0-9_-]{1,40}$/.test(handle)) {
  console.error("usage: issue-token.mjs --handle <lowercase-handle> [--display-name <name>] [--owner <label>] | --revoke --handle <handle> | --activate --handle <handle> | --list-pending");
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
