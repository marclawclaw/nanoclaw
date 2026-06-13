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
});
