/**
 * The order matrix.ts runs the crypto store snapshot in, relative to the
 * adapter's own lifecycle: restore BEFORE the bridge sets the adapter up (that
 * is where initRustCrypto reads IndexedDB), persist once crypto is up, and
 * flush BEFORE the bridge tears the client down. The snapshot itself is
 * covered by matrix-idb-persist.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const calls: string[] = [];
let persistImpl: () => Promise<void> = async () => {};
let request: (path: string, body?: string) => Promise<unknown> = async () => undefined;
let initializeAdapter = false;
let restoreImpl: () => Promise<boolean> = async () => true;
let registration: { factory: () => unknown } | undefined;

vi.mock('../log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));
vi.mock('../env.js', () => ({
  readEnvFile: () => ({ MATRIX_BASE_URL: 'https://matrix.example.org', MATRIX_ACCESS_TOKEN: 'token' }),
}));
vi.mock('./channel-registry.js', () => ({
  registerChannelAdapter: (_name: string, reg: { factory: () => unknown }) => {
    registration = reg;
  },
}));
vi.mock('./matrix-idb-persist.js', () => ({
  restoreCryptoStore: async () => {
    calls.push('restore');
    return restoreImpl();
  },
  persistCryptoStore: async (_path: string, opts?: { skipAccountOnly?: boolean }) => {
    calls.push(opts?.skipAccountOnly ? 'persist unless only the account changed' : 'persist');
    await persistImpl();
  },
}));
vi.mock('@beeper/chat-adapter-matrix', () => ({
  createMatrixAdapter: () => ({
    client: null as unknown,
    // Like the real adapter: a new client, crypto on it, then it can upload.
    async initialize() {
      const http = {
        authedRequest: async (_method: string, path: string, _query?: unknown, _body?: string) => {
          calls.push(`request ${path}`);
          return 'response';
        },
      };
      this.client = { http };
      await this.maybeInitE2EE();
      request = (path, body) => http.authedRequest('POST', path, undefined, body);
      await http.authedRequest('POST', '/_matrix/client/v3/keys/query');
    },
    async maybeInitE2EE() {},
    liveSyncReady: true,
    postMessage: async () => undefined,
    editMessage: async () => undefined,
    startTyping: async () => undefined,
    channelIdFromThreadId: (t: string) => t,
    decodeThreadId: () => ({ roomID: '!room:example.org' }),
  }),
}));
vi.mock('./chat-sdk-bridge.js', () => ({
  createChatSdkBridge: ({ adapter }: { adapter: { initialize(chat: unknown): Promise<void> } }) => ({
    setup: async () => {
      calls.push('adapter setup (initRustCrypto)');
      if (initializeAdapter) await adapter.initialize({ getState: () => ({ get: async () => null }) });
    },
    teardown: async () => {
      calls.push('adapter teardown (client stops)');
    },
  }),
}));

interface Bridge {
  setup(hostConfig: { onInbound: () => void }): Promise<void>;
  teardown(): Promise<void>;
}

async function loadBridge(): Promise<Bridge> {
  await import('./matrix.js');
  return registration!.factory() as Bridge;
}

beforeEach(() => {
  calls.length = 0;
  restoreImpl = async () => true;
  persistImpl = async () => {};
  initializeAdapter = false;
});

afterEach(() => {
  vi.useRealTimers();
});

describe('matrix crypto store lifecycle', () => {
  it('restores before the adapter initialises crypto, then persists', async () => {
    const bridge = await loadBridge();
    await bridge.setup({ onInbound: () => {} });

    expect(calls.slice(0, 3)).toEqual(['restore', 'adapter setup (initRustCrypto)', 'persist']);
    await bridge.teardown();
  });

  it('does not start the adapter when the snapshot cannot be restored', async () => {
    restoreImpl = async () => {
      throw new Error('snapshot unreadable');
    };
    const bridge = await loadBridge();

    await expect(bridge.setup({ onInbound: () => {} })).rejects.toThrow('snapshot unreadable');
    expect(calls).toEqual(['restore']);
  });

  it('persists every minute while running', async () => {
    vi.useFakeTimers();
    const bridge = await loadBridge();
    const setup = bridge.setup({ onInbound: () => {} });
    await vi.advanceTimersByTimeAsync(500); // sync-ready check
    await setup;
    const before = calls.filter((c) => c === 'persist').length;

    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(calls.filter((c) => c === 'persist').length).toBe(before + 2);
    await bridge.teardown();
  });

  it('flushes the store before the client stops, and stops the timer', async () => {
    vi.useFakeTimers();
    const bridge = await loadBridge();
    const setup = bridge.setup({ onInbound: () => {} });
    await vi.advanceTimersByTimeAsync(500);
    await setup;
    calls.length = 0;

    await bridge.teardown();
    expect(calls).toEqual(['persist', 'adapter teardown (client stops)']);

    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(calls).toEqual(['persist', 'adapter teardown (client stops)']);
  });

  describe('requests to the homeserver', () => {
    const UPLOAD = '/_matrix/client/v3/keys/upload';
    // Each of these shows the server or a recipient state that a kill must not take back.
    const REQUESTS = [
      UPLOAD,
      '/_matrix/client/v3/sync',
      '/_matrix/client/v3/sendToDevice/m.room.encrypted/txn1',
      '/_matrix/client/v3/rooms/!r:example.org/send/m.room.encrypted/txn2',
    ];

    async function running(): Promise<Bridge> {
      initializeAdapter = true;
      const bridge = await loadBridge();
      await bridge.setup({ onInbound: () => {} });
      await new Promise((r) => setTimeout(r)); // the sync-ready persist
      calls.length = 0;
      return bridge;
    }

    it.each(REQUESTS)('saves the store before %s leaves', async (path) => {
      const bridge = await running();
      let saved!: () => void;
      persistImpl = () => new Promise((r) => (saved = r));
      const response = request(path);
      await new Promise((r) => setTimeout(r));
      const persist = path === UPLOAD ? 'persist' : 'persist unless only the account changed';
      expect(calls).toEqual([persist]); // still saving: nothing has left
      saved();
      expect(await response).toBe('response');
      expect(calls).toEqual([persist, `request ${path}`]);

      persistImpl = async () => {};
      await bridge.teardown();
    });

    it('saves the account once for an upload the SDK repeats, and again for new keys', async () => {
      const bridge = await running();
      for (const body of ['keys 1', 'keys 1', 'keys 2']) await request(UPLOAD, body);
      expect(calls.filter((c) => c.startsWith('persist'))).toEqual([
        'persist',
        'persist unless only the account changed',
        'persist',
      ]);
      await bridge.teardown();
    });

    it('does not upload keys it could not save, but keeps syncing and sending', async () => {
      const bridge = await running();
      persistImpl = async () => {
        throw new Error('disk full');
      };
      for (const path of REQUESTS) {
        if (path === UPLOAD) await expect(request(path)).rejects.toThrow('disk full');
        else expect(await request(path)).toBe('response');
      }
      expect(calls).not.toContain(`request ${UPLOAD}`);

      persistImpl = async () => {};
      await request(UPLOAD);
      expect(calls.at(-1)).toBe(`request ${UPLOAD}`);
      await bridge.teardown();
    });
  });
});
