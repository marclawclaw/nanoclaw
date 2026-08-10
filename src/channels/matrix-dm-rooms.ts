/**
 * Persist the "which Matrix room did this user last DM us from" map.
 *
 * Matrix DMs are collapsed to a per-user logical channel keyed by user handle
 * (see wrapWithDmResolution in matrix.ts). Inbound learns roomID -> handle;
 * outbound must go the other way, handle -> roomID. Without a remembered room,
 * outbound falls back to adapter.openDM(handle), which — on a bot whose
 * m.direct account data is empty — resolves to an arbitrary (often fresh,
 * unencrypted) room rather than the E2EE room the user actually wrote from.
 * Replies then land in the wrong room and can leak plaintext.
 *
 * This table remembers, per user handle, the last DM room we received a message
 * in, so resolveThreadId can reply into that same room. Updated on every inbound
 * DM, so it always reflects where the user is now.
 *
 * Channel-local, owned entirely by the Matrix fork: created lazily with
 * CREATE TABLE IF NOT EXISTS (same pattern as matrix-idb-persist's idb_* tables)
 * so it needs no core migration and does not touch the cross-channel user_dms
 * table.
 */
import { getDb } from '../db/connection.js';
import { log } from '../log.js';

function ensureTable(): void {
  // Idempotent and cheap; run every time rather than caching a module-level
  // "ensured" flag, which would go stale if the underlying DB is swapped (e.g.
  // initTestDb between tests, or a reconnect).
  getDb().exec(`
    CREATE TABLE IF NOT EXISTS matrix_dm_rooms (
      user_handle TEXT NOT NULL PRIMARY KEY,
      room_id     TEXT NOT NULL,
      updated_at  TEXT NOT NULL
    )
  `);
}

/**
 * Record the room a user last DM'd us from. `nowIso` is passed in (rather than
 * read here) so callers control the clock in tests. Best-effort: a DB error is
 * logged and swallowed — losing the persisted hint only degrades to openDM.
 */
export function rememberDmRoom(userHandle: string, roomID: string, nowIso: string): void {
  try {
    ensureTable();
    getDb()
      .prepare(
        `INSERT INTO matrix_dm_rooms (user_handle, room_id, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(user_handle) DO UPDATE SET
           room_id = excluded.room_id,
           updated_at = excluded.updated_at`,
      )
      .run(userHandle, roomID, nowIso);
  } catch (err) {
    log.warn('Matrix: failed to persist DM room', { userHandle, roomID, err });
  }
}

/** The room a user last DM'd us from, or undefined if none is remembered. */
export function getRememberedDmRoom(userHandle: string): string | undefined {
  try {
    ensureTable();
    const row = getDb().prepare('SELECT room_id FROM matrix_dm_rooms WHERE user_handle = ?').get(userHandle) as
      | { room_id: string }
      | undefined;
    return row?.room_id;
  } catch (err) {
    log.warn('Matrix: failed to read remembered DM room', { userHandle, err });
    return undefined;
  }
}

/** Every known DM room id (deduped). Used to probe for approval-card reactions. */
export function getAllDmRoomIds(): string[] {
  try {
    ensureTable();
    const rows = getDb().prepare('SELECT DISTINCT room_id FROM matrix_dm_rooms').all() as { room_id: string }[];
    return rows.map((r) => r.room_id);
  } catch (err) {
    log.warn('Matrix: failed to list DM rooms', { err });
    return [];
  }
}

/**
 * Reverse lookup: the user handle whose DM room is `roomID`, or undefined if
 * this room isn't a known DM room. Lets inbound classification recognise a
 * known DM room as a DM even at cold start (empty m.direct / unsynced state),
 * so it isn't misclassified as a group and mis-registered.
 */
export function getHandleForDmRoom(roomID: string): string | undefined {
  try {
    ensureTable();
    const row = getDb().prepare('SELECT user_handle FROM matrix_dm_rooms WHERE room_id = ?').get(roomID) as
      | { user_handle: string }
      | undefined;
    return row?.user_handle;
  } catch (err) {
    log.warn('Matrix: failed to reverse-lookup DM room', { roomID, err });
    return undefined;
  }
}
