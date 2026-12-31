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
let uploadKeys: (body?: string) => Promise<unknown> = async () => undefined;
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
  persistCryptoStore: async () => {
    calls.push('persist');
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
      uploadKeys = (body = 'keys 1') => http.authedRequest('POST', '/_matrix/client/v3/keys/upload', undefined, body);
      await http.authedRequest('POST', '/_matrix/client/v3/keys/query');
    },
    async maybeInitE2EE() {},
    liveSyncReady: true,
    postMessage: async () => undefined,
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

  describe('key uploads', () => {
    const UPLOAD = 'request /_matrix/client/v3/keys/upload';

    async function running(): Promise<Bridge> {
      initializeAdapter = true;
      const bridge = await loadBridge();
      await bridge.setup({ onInbound: () => {} });
      return bridge;
    }

    it('saves the store before each upload leaves, and only for uploads', async () => {
      const bridge = await running();
      expect(calls.slice(0, 4)).toEqual([
        'restore',
        'adapter setup (initRustCrypto)',
        'request /_matrix/client/v3/keys/query',
        'persist',
      ]);
      await new Promise((r) => setTimeout(r)); // the sync-ready persist
      calls.length = 0;

      let saved!: () => void;
      persistImpl = () => new Promise((r) => (saved = r));
      const upload = uploadKeys();
      await new Promise((r) => setTimeout(r));
      expect(calls).toEqual(['persist']); // still saving: nothing has left
      saved();
      expect(await upload).toBe('response');
      expect(calls).toEqual(['persist', UPLOAD]);

      persistImpl = async () => {};
      await bridge.teardown();
    });

    it('saves once for an upload the SDK repeats, and again for new keys', async () => {
      const bridge = await running();
      calls.length = 0;
      await uploadKeys('keys 1');
      await uploadKeys('keys 1');
      await uploadKeys('keys 2');
      expect(calls.filter((c) => c === 'persist' || c === UPLOAD)).toEqual([
        'persist',
        UPLOAD,
        UPLOAD,
        'persist',
        UPLOAD,
      ]);
      await bridge.teardown();
    });

    it('does not upload keys it could not save', async () => {
      const bridge = await running();
      persistImpl = async () => {
        throw new Error('disk full');
      };
      await expect(uploadKeys()).rejects.toThrow('disk full');
      expect(calls).not.toContain(UPLOAD);

      persistImpl = async () => {};
      await uploadKeys();
      expect(calls.at(-1)).toBe(UPLOAD);
      await bridge.teardown();
    });
  });
});
