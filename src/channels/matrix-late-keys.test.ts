import { EventEmitter } from 'events';
import fs from 'fs';
import path from 'path';
import { describe, it, expect, vi, afterEach } from 'vitest';

import { DECRYPTED_EVENT, waitForLateRoomKey } from './matrix-late-keys.js';

class FakeEvent extends EventEmitter {
  constructor(public failed: boolean) {
    super();
  }
  isDecryptionFailure(): boolean {
    return this.failed;
  }
}

describe('waitForLateRoomKey', () => {
  afterEach(() => vi.useRealTimers());

  it('returns at once for an event that already decrypted', async () => {
    const ev = new FakeEvent(false);
    await expect(waitForLateRoomKey(ev, 1000)).resolves.toMatchObject({ waited: false, decrypted: true });
    expect(ev.listenerCount(DECRYPTED_EVENT)).toBe(0);
  });

  it('resolves decrypted when the room key arrives later', async () => {
    vi.useFakeTimers();
    const ev = new FakeEvent(true);
    const p = waitForLateRoomKey(ev, 60_000);
    vi.advanceTimersByTime(3000);
    ev.failed = false;
    ev.emit(DECRYPTED_EVENT, ev);
    await expect(p).resolves.toMatchObject({ waited: true, decrypted: true });
    expect(ev.listenerCount(DECRYPTED_EVENT)).toBe(0);
  });

  it('keeps waiting through a retry that fails again', async () => {
    vi.useFakeTimers();
    const ev = new FakeEvent(true);
    let settled = false;
    const p = waitForLateRoomKey(ev, 60_000).then((r) => ((settled = true), r));
    ev.emit(DECRYPTED_EVENT, ev, new Error('still no key'));
    await Promise.resolve();
    expect(settled).toBe(false);
    ev.failed = false;
    ev.emit(DECRYPTED_EVENT, ev);
    await expect(p).resolves.toMatchObject({ decrypted: true });
  });

  it('gives up after the timeout and reports the event as undecrypted', async () => {
    vi.useFakeTimers();
    const ev = new FakeEvent(true);
    const p = waitForLateRoomKey(ev, 60_000);
    vi.advanceTimersByTime(60_000);
    await expect(p).resolves.toMatchObject({ waited: true, decrypted: false });
    expect(ev.listenerCount(DECRYPTED_EVENT)).toBe(0);
  });

  it('matches matrix-js-sdk MatrixEventEvent.Decrypted', () => {
    const root = path.join(__dirname, '../../node_modules/.pnpm');
    const dirs = fs.readdirSync(root).filter((d) => d.startsWith('matrix-js-sdk@'));
    expect(dirs.length).toBeGreaterThan(0);
    for (const d of dirs) {
      const dts = fs.readFileSync(path.join(root, d, 'node_modules/matrix-js-sdk/lib/models/event.d.ts'), 'utf8');
      expect(dts).toContain(`Decrypted = "${DECRYPTED_EVENT}"`);
    }
  });
});
