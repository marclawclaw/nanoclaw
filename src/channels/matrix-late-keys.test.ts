import { EventEmitter } from 'events';
import fs from 'fs';
import { createRequire } from 'module';
import path from 'path';
import { pathToFileURL } from 'url';
import { describe, it, expect, vi, afterEach } from 'vitest';

import { DECRYPTED_EVENT, waitForLateRoomKey, wrapWithLateRoomKeyHold } from './matrix-late-keys.js';

class FakeEvent extends EventEmitter {
  constructor(public failed: boolean) {
    super();
  }
  isDecryptionFailure(): boolean {
    return this.failed;
  }
}

/** The matrix-js-sdk copy that @beeper/chat-adapter-matrix resolves (a transitive dependency). */
async function loadSdkEventModule(): Promise<any> {
  const adapterDir = fs.realpathSync(path.join(__dirname, '../../node_modules/@beeper/chat-adapter-matrix'));
  const sdkPkg = createRequire(path.join(adapterDir, 'package.json')).resolve('matrix-js-sdk/package.json');
  return import(pathToFileURL(path.join(path.dirname(sdkPkg), 'lib/models/event.js')).href);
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
    await expect(p).resolves.toMatchObject({ waited: true, decrypted: true, waitedMs: 3000 });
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

  it('matches matrix-js-sdk MatrixEventEvent.Decrypted', async () => {
    const { MatrixEventEvent } = await loadSdkEventModule();
    expect(MatrixEventEvent.Decrypted).toBe(DECRYPTED_EVENT);
  });
});

/**
 * A stand-in for the adapter internals the wrapper touches. onTimelineEvent
 * records what the adapter would have dispatched: the event type and body at
 * the moment it is handed over.
 */
function fakeAdapter(tryDecrypt: (event: any) => Promise<void> = async () => {}) {
  const dispatched: Array<{ type: string; body: unknown; toStart: boolean }> = [];
  const adapter = {
    liveSyncReady: true,
    e2eeEnabled: true,
    userID: '@bot:example.org',
    tryDecryptEvent: vi.fn(tryDecrypt),
    onTimelineEvent: vi.fn(async (event: any, _room: unknown, toStart: boolean) => {
      dispatched.push({ type: event.getType(), body: event.getContent()?.body, toStart });
    }),
  };
  return { adapter, dispatched };
}

describe('wrapWithLateRoomKeyHold with a real MatrixEvent', () => {
  afterEach(() => vi.useRealTimers());

  async function setup() {
    const { MatrixEvent } = await loadSdkEventModule();
    const event = new MatrixEvent({
      type: 'm.room.encrypted',
      event_id: '$late:example.org',
      room_id: '!room:example.org',
      sender: '@alice:example.org',
      origin_server_ts: 1,
      content: { algorithm: 'm.megolm.v1.aes-sha2', session_id: 'S1', ciphertext: 'x' },
    });
    let keyArrived = false;
    const crypto = {
      decryptEvent: async () => {
        if (!keyArrived) throw new Error('no room key yet');
        return { clearEvent: { type: 'm.room.message', content: { msgtype: 'm.text', body: 'hello' } } };
      },
    };
    const { adapter, dispatched } = fakeAdapter((ev) => ev.attemptDecryption(crypto));
    wrapWithLateRoomKeyHold(adapter, 60_000);
    // What rust-crypto does when the missing key is imported: retry the pending event.
    const deliverKey = async () => {
      keyArrived = true;
      await event.attemptDecryption(crypto, { isRetry: true });
    };
    return { event, adapter, dispatched, deliverKey };
  }

  it('dispatches the decrypted text once the late key arrives, not the placeholder', async () => {
    const { event, adapter, dispatched, deliverKey } = await setup();
    const p = adapter.onTimelineEvent(event, undefined, false);
    await vi.waitFor(() => expect(event.isDecryptionFailure()).toBe(true));
    expect(dispatched).toEqual([]);

    await deliverKey();
    await p;
    expect(dispatched).toEqual([{ type: 'm.room.message', body: 'hello', toStart: false }]);
  });

  it('dispatches the placeholder as before when the key never arrives', async () => {
    vi.useFakeTimers();
    const { event, adapter, dispatched } = await setup();
    const p = adapter.onTimelineEvent(event, undefined, false);
    await vi.waitFor(() => expect(event.isDecryptionFailure()).toBe(true));
    await vi.advanceTimersByTimeAsync(60_000);
    await p;
    expect(dispatched).toHaveLength(1);
    expect(event.isDecryptionFailure()).toBe(true);
    expect(dispatched[0].type).toBe('m.room.message');
  });
});

describe('wrapWithLateRoomKeyHold gating', () => {
  function failingEvent(overrides: Record<string, unknown> = {}) {
    const ev = Object.assign(new FakeEvent(true), {
      getId: () => '$e:example.org',
      getRoomId: () => '!room:example.org',
      getSender: () => '@alice:example.org',
      getWireType: () => 'm.room.encrypted',
      getType: () => 'm.room.message',
      getContent: () => ({ msgtype: 'm.bad.encrypted', body: '** Unable to decrypt **' }),
      getWireContent: () => ({ session_id: 'S1' }),
      ...overrides,
    });
    return ev;
  }

  it('shares one wait between the two deliveries of the same event', async () => {
    const { adapter, dispatched } = fakeAdapter();
    wrapWithLateRoomKeyHold(adapter, 60_000);
    const ev = failingEvent();
    const a = adapter.onTimelineEvent(ev, undefined, false); // RoomEvent.Timeline
    const b = adapter.onTimelineEvent(ev, undefined, false); // ClientEvent.Event
    await vi.waitFor(() => expect(ev.listenerCount(DECRYPTED_EVENT)).toBe(1));
    expect(adapter.tryDecryptEvent).toHaveBeenCalledTimes(1);
    expect(dispatched).toEqual([]);
    ev.failed = false;
    ev.emit(DECRYPTED_EVENT, ev);
    await Promise.all([a, b]);
    // The adapter's processed-ID set drops the second one; the wrapper passes both on.
    expect(dispatched).toHaveLength(2);
  });

  it.each([
    ['a history page (toStartOfTimeline)', {}, true, {}],
    ['the bot’s own event', { getSender: () => '@bot:example.org' }, false, {}],
    ['an unencrypted event', { getWireType: () => 'm.room.message' }, false, {}],
    ['an event before live sync', {}, false, { liveSyncReady: false }],
    ['an adapter without E2EE', {}, false, { e2eeEnabled: false }],
  ])('does not hold %s', async (_name, eventOverrides, toStart, adapterOverrides) => {
    const { adapter, dispatched } = fakeAdapter();
    Object.assign(adapter, adapterOverrides);
    wrapWithLateRoomKeyHold(adapter, 60_000);
    await adapter.onTimelineEvent(failingEvent(eventOverrides), undefined, toStart);
    expect(adapter.tryDecryptEvent).not.toHaveBeenCalled();
    expect(dispatched).toHaveLength(1);
  });

  it('leaves an adapter without the expected internals unchanged', () => {
    const adapter = { postMessage: () => {} };
    expect(wrapWithLateRoomKeyHold(adapter)).toBe(adapter);
    expect(Object.keys(adapter)).toEqual(['postMessage']);
  });
});
