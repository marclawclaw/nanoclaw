import fs from 'fs';
import path from 'path';
import { describe, it, expect } from 'vitest';

// Guards the two local fork patches applied by setup/patch-matrix-local.sh.
// If these fail, a pnpm install or channels-branch re-copy reverted them —
// re-run: bash setup/patch-matrix-local.sh
describe('local matrix patches', () => {
  it('matrix.ts keeps named 2-member rooms out of DM collapse', () => {
    const src = fs.readFileSync(path.join(__dirname, 'matrix.ts'), 'utf8');
    const hits = src.split("getStateEvents?.('m.room.name'").length - 1;
    expect(hits).toBeGreaterThanOrEqual(2);
  });

  it('adapter dist falls back to non-indexedDB crypto store in Node', () => {
    const root = path.join(__dirname, '../../node_modules/.pnpm');
    const dir = fs.readdirSync(root).find((d) => d.startsWith('@beeper+chat-adapter-matrix@'));
    expect(dir).toBeTruthy();
    const dist = fs.readFileSync(
      path.join(root, dir!, 'node_modules/@beeper/chat-adapter-matrix/dist/index.js'),
      'utf8',
    );
    expect(dist).toContain('const useIndexedDB = hasIndexedDB() ? requestedIndexedDB : false;');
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

  it('matrix.ts registers a room encryptor on demand and fails closed (cold-start gap)', () => {
    const src = fs.readFileSync(path.join(__dirname, 'matrix.ts'), 'utf8');
    // postMessage ensures encryption is configured before delivering, so a
    // restored-crypto-store cold start can't leave a group room "unconfigured".
    expect(src).toContain('ensureRoomEncryptionConfigured');
    // it triggers the SDK's own registration callback, not a reimplementation.
    expect(src).toContain('onCryptoEvent');
    // the encrypted? decision is the authoritative server /state, not the flaky
    // local crypto/room signals (which read false after a restart).
    expect(src).toContain('client.roomState');
    expect(src).toContain('isRoomEncryptedOnServer');
    // fail closed: never fall through to a plaintext send in an encrypted room.
    expect(src).toContain('failed to register encryptor for encrypted room');
  });

  it('matrix.ts refreshes encrypt targets from the server and fails closed on a self-only set', () => {
    const src = fs.readFileSync(path.join(__dirname, 'matrix.ts'), 'utf8');
    // the member list is refetched from the server for encrypted rooms; the
    // SDK's loadMembersIfNeeded memo would otherwise pin a stale cold-start
    // list and encrypt for the bot alone (recipients: "Unable to decrypt").
    expect(src).toContain('refreshEncryptionMembers');
    expect(src).toContain('loadMembersFromServer');
    expect(src).toContain('setOutOfBandMembers');
    // the memo must be cleared, or getEncryptionTargetMembers replays the stale list
    expect(src).toContain('room.membersPromise');
    // and it runs before the already-configured early return
    const refreshAt = src.indexOf('await refreshEncryptionMembers');
    const encryptorGateAt = src.indexOf('if (!crypto.roomEncryptors?.[roomID]) {');
    expect(refreshAt).toBeGreaterThan(-1);
    expect(refreshAt).toBeLessThan(encryptorGateAt);
    // fail closed: never send a message only we can read
    expect(src).toContain('getEncryptionTargetMembers');
    expect(src).toContain('exclude its other members');
  });

  it('matrix.ts wires durable (sqlite-backed) crypto persistence', () => {
    const src = fs.readFileSync(path.join(__dirname, 'matrix.ts'), 'utf8');
    // fake-indexeddb gives the Rust crypto store an IndexedDB on Node;
    // matrix-idb-persist makes it durable across restarts (fixes OTK loss).
    expect(src).toContain("import 'fake-indexeddb/auto';");
    expect(src).toContain('restoreCryptoStore('); // load before initRustCrypto
    expect(src).toContain('persistCryptoStore('); // flush on a timer
    // the self-heal that targeted the wrong signal is gone
    expect(src).not.toContain('otkSelfHeal');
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

  it('matrix.ts surfaces + decrypts encrypted attachments', () => {
    const src = fs.readFileSync(path.join(__dirname, 'matrix.ts'), 'utf8');
    // overrides the adapter's extractAttachments so encrypted content.file
    // (which the vendored adapter drops) becomes a decrypting attachment.
    expect(src).toContain('extractAttachments');
    expect(src).toContain('encryptedFileInfo');
    expect(src).toContain('decryptMatrixAttachment');
  });

  it('matrix.ts holds live undecryptable events for a late room key', () => {
    const src = fs.readFileSync(path.join(__dirname, 'matrix.ts'), 'utf8');
    expect(src).toContain('(adapter as any).onTimelineEvent = async');
    expect(src).toContain('waitForLateRoomKey(event, LATE_ROOM_KEY_WAIT_MS)');
    const dist = fs.readFileSync(
      path.join(
        __dirname,
        '../../node_modules/.pnpm',
        fs
          .readdirSync(path.join(__dirname, '../../node_modules/.pnpm'))
          .find((d) => d.startsWith('@beeper+chat-adapter-matrix@'))!,
        'node_modules/@beeper/chat-adapter-matrix/dist/index.js',
      ),
      'utf8',
    );
    // the override relies on these adapter internals
    expect(dist).toContain('async onTimelineEvent(event, room, toStartOfTimeline)');
    expect(dist).toContain('this.onTimelineEvent(event, room, toStartOfTimeline)');
    expect(dist).toContain('async tryDecryptEvent(event)');
  });

  it('matrix-attachments exports the parse/decrypt helpers', () => {
    const src = fs.readFileSync(path.join(__dirname, 'matrix-attachments.ts'), 'utf8');
    expect(src).toContain('export function encryptedFileInfo');
    expect(src).toContain('export function decryptMatrixAttachment');
    expect(src).toContain('aes-256-ctr');
  });

  it('matrix-idb-persist exports restore/persist', () => {
    const src = fs.readFileSync(path.join(__dirname, 'matrix-idb-persist.ts'), 'utf8');
    expect(src).toContain('export function persistCryptoStore');
    expect(src).toContain('export async function restoreCryptoStore');
  });

  it('matrix-idb-persist writes the snapshot atomically and never without an Olm account', () => {
    const src = fs.readFileSync(path.join(__dirname, 'matrix-idb-persist.ts'), 'utf8');
    // One transaction covers the DELETE and every INSERT (a kill mid-persist
    // used to leave a snapshot without core/account → new Olm account on boot).
    expect(src).toMatch(
      /const writeAll = sqlDb\.transaction\(\(\) => \{\s*for \(const snap of snapshots\) \{\s*clearData\.run/,
    );
    expect(src).not.toContain('const batchInsert');
    expect(src).toContain('if (!hasOlmAccount(snapshots))');
    expect(src).toContain('persistChain');
    const matrix = fs.readFileSync(path.join(__dirname, 'matrix.ts'), 'utf8');
    expect(matrix).toContain('onShutdown(() =>\n              persistCryptoStore(');
  });
  it('event-timeline.js caps live timeline at 200 events', () => {
    const root = path.join(__dirname, '../../node_modules/.pnpm');
    const dir = fs.readdirSync(root).find((d) => d.startsWith('matrix-js-sdk@'));
    expect(dir).toBeTruthy();
    const f = path.join(root, dir!, 'node_modules/matrix-js-sdk/lib/models/event-timeline.js');
    const src = fs.readFileSync(f, 'utf8');
    expect(src).toContain('local-patch: evicting-timeline');
    expect(src).toContain('this.events.length > 200');
    expect(src).toContain('this.events.splice(0, _evictCount)');
  });

  it('sync-accumulator.js force-truncates timeline without requiring a token', () => {
    const root = path.join(__dirname, '../../node_modules/.pnpm');
    const dir = fs.readdirSync(root).find((d) => d.startsWith('matrix-js-sdk@'));
    expect(dir).toBeTruthy();
    const f = path.join(root, dir!, 'node_modules/matrix-js-sdk/lib/sync-accumulator.js');
    const src = fs.readFileSync(f, 'utf8');
    expect(src).toContain('local-patch: force-truncate');
    expect(src).toContain('var cutIndex = startIndex');
  });
});
