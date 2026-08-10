import fs from 'fs';
import path from 'path';
import { describe, it, expect } from 'vitest';

// Guards the DM room routing + classification patches in matrix.ts and
// matrix-dm-rooms.ts.
describe('matrix DM room routing', () => {
  it('matrix.ts keeps named 2-member rooms out of DM collapse', () => {
    const src = fs.readFileSync(path.join(__dirname, 'matrix.ts'), 'utf8');
    const hits = src.split("getStateEvents?.('m.room.name'").length - 1;
    expect(hits).toBeGreaterThanOrEqual(2);
  });

  it('matrix.ts uses m.direct as the authoritative DM check', () => {
    const src = fs.readFileSync(path.join(__dirname, 'matrix.ts'), 'utf8');
    // helper defined once + consulted in both isDM and channelIdFromThreadId
    expect(src.split('isRoomInMDirect').length - 1).toBeGreaterThanOrEqual(3);
    expect(src).toContain("getAccountData?.('m.direct')");
  });

  it('matrix.ts treats registered group rooms as non-DM (restart-race fix)', () => {
    const src = fs.readFileSync(path.join(__dirname, 'matrix.ts'), 'utf8');
    // helper defined once + consulted in both isDM and channelIdFromThreadId
    expect(src.split('isRegisteredGroupRoom').length - 1).toBeGreaterThanOrEqual(3);
    // the authoritative check reads messaging_groups (is_group=1), not sync state
    expect(src).toContain('is_group = 1');
  });

  it('matrix.ts replies into the last-known DM room, not an openDM-picked one', () => {
    const src = fs.readFileSync(path.join(__dirname, 'matrix.ts'), 'utf8');
    // outbound prefers the remembered room (in-memory or persisted) and only
    // falls back to openDM when the user has never DM'd us — fixes replies
    // landing in a fresh/unencrypted room on a bot with empty m.direct.
    expect(src).toContain('getRememberedDmRoom');
    expect(src).toContain('reusing known DM room');
    // the reverse map is persisted when a genuine inbound DM is learned
    expect(src).toContain('learnDmRoom');
    expect(src).toContain('rememberDmRoom');
  });

  it('matrix-dm-rooms exports the remember/get helpers', () => {
    const src = fs.readFileSync(path.join(__dirname, 'matrix-dm-rooms.ts'), 'utf8');
    expect(src).toContain('export function rememberDmRoom');
    expect(src).toContain('export function getRememberedDmRoom');
    expect(src).toContain('export function getHandleForDmRoom');
    // channel-local table, created lazily — no core migration
    expect(src).toContain('CREATE TABLE IF NOT EXISTS matrix_dm_rooms');
  });

  it('matrix.ts recognises a persisted DM room at cold start (anti-mis-registration)', () => {
    const src = fs.readFileSync(path.join(__dirname, 'matrix.ts'), 'utf8');
    // both classifiers (channelIdFromThreadId + isDM) consult the persisted DM
    // map so a known DM room isn't misclassified as a group and auto-registered
    // as is_group=1 on the first message after a restart.
    expect(src.split('getHandleForDmRoom').length - 1).toBeGreaterThanOrEqual(2);
  });
});
