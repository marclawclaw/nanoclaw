#!/usr/bin/env bash
# Local fork patches for the Matrix channel. Idempotent — safe to re-run.
# Re-run after ANY pnpm install touching @beeper/chat-adapter-matrix and
# after re-copying src/channels/matrix.ts from the channels branch.
# Guarded by src/channels/matrix-local-patches.test.ts.
set -euo pipefail
PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$PROJECT_ROOT"

echo "PATCH: esm-extensions + e2ee-indexeddb (adapter dist)"
node -e '
  const fs = require("fs"), path = require("path");
  const root = "node_modules/.pnpm";
  const dir = fs.readdirSync(root).find(d => d.startsWith("@beeper+chat-adapter-matrix@"));
  if (!dir) { console.log("Matrix adapter not installed"); process.exit(0); }
  const f = path.join(root, dir, "node_modules/@beeper/chat-adapter-matrix/dist/index.js");
  let s = fs.readFileSync(f, "utf8");
  s = s.replace(/from "(matrix-js-sdk\/lib\/[^"]+?)(?<!\.js)"/g, "from \"$1.js\"");
  const bad = "const useIndexedDB = requestedIndexedDB === true && !hasIndexedDB() ? false : requestedIndexedDB;";
  if (s.includes(bad)) s = s.replace(bad, "const useIndexedDB = hasIndexedDB() ? requestedIndexedDB : false;");
  fs.writeFileSync(f, s);
  console.log("dist patched:", f);
'

echo "PATCH: named-room DM exclusion (src/channels/matrix.ts)"
node -e '
  const fs = require("fs");
  const f = "src/channels/matrix.ts";
  let s = fs.readFileSync(f, "utf8");
  const guard = "getStateEvents?.(\x27m.room.name\x27";
  if (s.includes(guard)) { console.log("matrix.ts already patched"); process.exit(0); }
  const a1 = "      if (!room) return origChannelIdFromThreadId(threadId);\n      if (room.getJoinedMemberCount() > 2) return origChannelIdFromThreadId(threadId);";
  const r1 = "      if (!room) return origChannelIdFromThreadId(threadId);\n      // Named rooms (e.g. purpose rooms in a space) are never DMs, even with\n      // only two members — keep room-based identity so each room maps to its\n      // own messaging group. True Element DMs carry no m.room.name event.\n      if (room.currentState?.getStateEvents?.(\x27m.room.name\x27, \x27\x27)) return origChannelIdFromThreadId(threadId);\n      if (room.getJoinedMemberCount() > 2) return origChannelIdFromThreadId(threadId);";
  const a2 = "      if (!room) return false;\n      const members = room.getJoinedMemberCount();";
  const r2 = "      if (!room) return false;\n      if (room.currentState?.getStateEvents?.(\x27m.room.name\x27, \x27\x27)) return false;\n      const members = room.getJoinedMemberCount();";
  if (!s.includes(a1) || !s.includes(a2)) { console.error("anchors not found — upstream matrix.ts changed, re-port the patch"); process.exit(1); }
  fs.writeFileSync(f, s.replace(a1, r1).replace(a2, r2));
  console.log("matrix.ts patched");
'
echo "PATCH: done"
