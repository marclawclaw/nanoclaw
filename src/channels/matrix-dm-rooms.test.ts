import { beforeEach, afterEach, describe, expect, it } from 'vitest';

import { initTestDb, closeDb } from '../db/index.js';
import { getRememberedDmRoom, rememberDmRoom } from './matrix-dm-rooms.js';

// matrix_dm_rooms remembers the room a user last DM'd the bot from, so outbound
// replies return to that same (E2EE) room instead of an openDM-chosen one.
describe('matrix-dm-rooms', () => {
  beforeEach(() => {
    initTestDb();
  });
  afterEach(() => {
    closeDb();
  });

  const HANDLE = '@franck.royer:matrix.org';
  const ROOM = '!zbxxVYEhEhTpfSrMWZ:matrix.org';

  it('returns undefined before anything is remembered', () => {
    expect(getRememberedDmRoom(HANDLE)).toBeUndefined();
  });

  it('remembers and returns a DM room for a handle', () => {
    rememberDmRoom(HANDLE, ROOM, '2026-07-03T00:00:00.000Z');
    expect(getRememberedDmRoom(HANDLE)).toBe(ROOM);
  });

  it('updates to the latest room when the user moves DM rooms', () => {
    rememberDmRoom(HANDLE, ROOM, '2026-07-03T00:00:00.000Z');
    const NEW_ROOM = '!RLKoWpdQnOUvFOimrP:matrix.org';
    rememberDmRoom(HANDLE, NEW_ROOM, '2026-07-03T01:00:00.000Z');
    expect(getRememberedDmRoom(HANDLE)).toBe(NEW_ROOM);
  });

  it('keeps separate rooms per handle', () => {
    rememberDmRoom(HANDLE, ROOM, '2026-07-03T00:00:00.000Z');
    const OTHER = '@someone.else:matrix.org';
    const OTHER_ROOM = '!aaaaaaaaaaaaaaaaaa:matrix.org';
    rememberDmRoom(OTHER, OTHER_ROOM, '2026-07-03T00:00:00.000Z');
    expect(getRememberedDmRoom(HANDLE)).toBe(ROOM);
    expect(getRememberedDmRoom(OTHER)).toBe(OTHER_ROOM);
  });
});
