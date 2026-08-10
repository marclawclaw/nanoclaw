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
echo "PATCH: m.direct authoritative DM check (src/channels/matrix.ts)"
node -e '
  const fs = require("fs");
  const f = "src/channels/matrix.ts";
  let s = fs.readFileSync(f, "utf8");
  if (s.includes("isRoomInMDirect")) { console.log("m.direct check already present"); process.exit(0); }
  const helper =
    "function isRoomInMDirect(client, roomID) {\n" +
    "  try {\n" +
    "    const ev = client?.getAccountData?.(\x27m.direct\x27);\n" +
    "    const content = ev?.getContent?.();\n" +
    "    if (!content || typeof content !== \x27object\x27) return null;\n" +
    "    for (const rooms of Object.values(content)) {\n" +
    "      if (Array.isArray(rooms) && rooms.includes(roomID)) return true;\n" +
    "    }\n" +
    "    return false;\n" +
    "  } catch { return null; }\n" +
    "}\n\n";
  let anchor = s.includes("export function wrapWithDmResolution") ? "export function wrapWithDmResolution" : "const origChannelIdFromThreadId";
  const idx = s.indexOf(anchor);
  if (idx < 0) { console.error("m.direct: anchor function not found"); process.exit(1); }
  const ls = s.lastIndexOf("\n", idx) + 1;
  s = s.slice(0, ls) + helper + s.slice(ls);
  const aIsdm = "      if (room.currentState?.getStateEvents?.(\x27m.room.name\x27, \x27\x27)) return false;\n      const members = room.getJoinedMemberCount();";
  const rIsdm = "      if (room.currentState?.getStateEvents?.(\x27m.room.name\x27, \x27\x27)) return false;\n      const direct = isRoomInMDirect(client, roomID);\n      if (direct !== null) return direct;\n      const members = room.getJoinedMemberCount();";
  const aCid = "      if (room.currentState?.getStateEvents?.(\x27m.room.name\x27, \x27\x27)) return origChannelIdFromThreadId(threadId);\n      if (room.getJoinedMemberCount() > 2) return origChannelIdFromThreadId(threadId);";
  const rCid = "      if (room.currentState?.getStateEvents?.(\x27m.room.name\x27, \x27\x27)) return origChannelIdFromThreadId(threadId);\n      const direct = isRoomInMDirect(client, roomID);\n      if (direct === false) return origChannelIdFromThreadId(threadId);\n      if (room.getJoinedMemberCount() > 2) return origChannelIdFromThreadId(threadId);";
  if (!s.includes(aIsdm) || !s.includes(aCid)) { console.error("m.direct: anchors not found — re-port"); process.exit(1); }
  s = s.replace(aIsdm, rIsdm).replace(aCid, rCid);
  fs.writeFileSync(f, s);
  console.log("matrix.ts m.direct check applied");
'

echo "PATCH: evicting timeline store (event-timeline.js)"
node -e '
  const fs = require("fs"), path = require("path");
  const root = "node_modules/.pnpm";
  const dir = fs.readdirSync(root).find(d => d.startsWith("matrix-js-sdk@"));
  if (!dir) { console.log("matrix-js-sdk not installed"); process.exit(0); }
  const f = path.join(root, dir, "node_modules/matrix-js-sdk/lib/models/event-timeline.js");
  let s = fs.readFileSync(f, "utf8");
  const marker = "local-patch: evicting-timeline";
  if (s.includes(marker)) { console.log("event-timeline.js already patched"); process.exit(0); }
  const anchor = "    this.events.splice(insertIndex, 0, event); // insert element\n    if (toStartOfTimeline) {\n      this.baseIndex++;\n    }\n  }";
  const repl = "    this.events.splice(insertIndex, 0, event); // insert element\n    if (toStartOfTimeline) {\n      this.baseIndex++;\n    }\n    // " + marker + ": cap live timeline to prevent heap leak\n    if (!toStartOfTimeline && this.events.length > 200) {\n      var _evictCount = this.events.length - 200;\n      this.events.splice(0, _evictCount);\n      this.baseIndex -= _evictCount;\n    }\n  }";
  if (!s.includes(anchor)) { console.error("event-timeline.js anchor not found \xe2\x80\x94 upstream changed, re-port the patch"); process.exit(1); }
  fs.writeFileSync(f, s.replace(anchor, repl));
  console.log("event-timeline.js patched:", f);
'

echo "PATCH: force-truncate sync accumulator (sync-accumulator.js)"
node -e '
  const fs = require("fs"), path = require("path");
  const root = "node_modules/.pnpm";
  const dir = fs.readdirSync(root).find(d => d.startsWith("matrix-js-sdk@"));
  if (!dir) { console.log("matrix-js-sdk not installed"); process.exit(0); }
  const f = path.join(root, dir, "node_modules/matrix-js-sdk/lib/sync-accumulator.js");
  let s = fs.readFileSync(f, "utf8");
  const marker = "local-patch: force-truncate";
  if (s.includes(marker)) { console.log("sync-accumulator.js already patched"); process.exit(0); }
  const old = "    if (currentData._timeline.length > this.opts.maxTimelineEntries) {\n      var startIndex = currentData._timeline.length - this.opts.maxTimelineEntries;\n      for (var i = startIndex; i < currentData._timeline.length; i++) {\n        if (currentData._timeline[i].token) {\n          // keep all events after this, including this one\n          currentData._timeline = currentData._timeline.slice(i, currentData._timeline.length);\n          break;\n        }\n      }\n    }";
  const repl = "    if (currentData._timeline.length > this.opts.maxTimelineEntries) {\n      // " + marker + ": force-truncate even without a token-bearing event\n      var startIndex = currentData._timeline.length - this.opts.maxTimelineEntries;\n      var cutIndex = startIndex;\n      for (var i = startIndex; i < currentData._timeline.length; i++) {\n        if (currentData._timeline[i].token) {\n          cutIndex = i;\n          break;\n        }\n      }\n      currentData._timeline = currentData._timeline.slice(cutIndex, currentData._timeline.length);\n    }";
  if (!s.includes(old)) { console.error("sync-accumulator.js anchor not found \xe2\x80\x94 upstream changed, re-port the patch"); process.exit(1); }
  fs.writeFileSync(f, s.replace(old, repl));
  console.log("sync-accumulator.js patched:", f);
'

echo "PATCH: done"
