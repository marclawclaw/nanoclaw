/**
 * Encrypt-or-refuse: a message goes into an encrypted Matrix room encrypted,
 * for every member, or not at all.
 *
 * Three layers: the decisions against a scripted client; the same guard on
 * real matrix-js-sdk objects (a MatrixClient whose HTTP goes to a fake fetch,
 * and its Room), which shows the SDK behaviour the guard exists for; and the
 * wiring in matrix.ts (the guard sees the room a DM handle resolves to).
 */
// IndexedDB for the Rust crypto test, as matrix.ts provides it.
import 'fake-indexeddb/auto';
import fs from 'fs';
import { createRequire } from 'module';
import path from 'path';
import { pathToFileURL } from 'url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  type EncryptionClient,
  type EncryptionCrypto,
  type EncryptionRoom,
  wrapWithEncryptOrRefuse,
} from './matrix-encrypt-or-refuse.js';

vi.mock('../log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

// For the matrix.ts wiring test at the end. The unit tests don't import these.
let wiredAdapter: FakeAdapter | undefined;
let registration: { factory: () => unknown } | undefined;
vi.mock('../env.js', () => ({
  readEnvFile: () => ({ MATRIX_BASE_URL: 'https://matrix.example.org', MATRIX_ACCESS_TOKEN: 'token' }),
}));
vi.mock('./channel-registry.js', () => ({
  registerChannelAdapter: (_name: string, reg: { factory: () => unknown }) => {
    registration = reg;
  },
}));
vi.mock('./matrix-idb-persist.js', () => ({
  restoreCryptoStore: async () => true,
  persistCryptoStore: async () => undefined,
}));
vi.mock('./chat-sdk-bridge.js', () => ({
  createChatSdkBridge: (opts: { adapter: FakeAdapter }) => {
    wiredAdapter = opts.adapter;
    return { setup: async () => undefined, teardown: async () => undefined };
  },
}));
vi.mock('@beeper/chat-adapter-matrix', () => ({
  createMatrixAdapter: () => new FakeAdapter(scripted().client),
}));

const ROOM = '!room:example.org';
const BOT = '@bot:example.org';
const ALICE = '@alice:example.org';
const MEGOLM = { algorithm: 'm.megolm.v1.aes-sha2' };

function notFound(): Error {
  return Object.assign(new Error('Event not found.'), { errcode: 'M_NOT_FOUND', httpStatus: 404 });
}

/** The parts of the real adapter the guard touches, with its thread-ID encoding. */
class FakeAdapter {
  initialize = async (): Promise<void> => undefined;
  sent: Array<{ op: string; threadId: string }> = [];
  constructor(public client: unknown) {}
  decodeThreadId(threadId: string): { roomID: string } {
    const parts = threadId.split(':');
    if (parts.length < 2 || parts[0] !== 'matrix') throw new Error(`Invalid Matrix thread ID: ${threadId}`);
    return { roomID: decodeURIComponent(parts[1]) };
  }
  channelIdFromThreadId(threadId: string): string {
    return threadId;
  }
  async postMessage(threadId: string, _message?: unknown): Promise<{ id: string }> {
    this.sent.push({ op: 'post', threadId });
    return { id: '$sent' };
  }
  async editMessage(threadId: string, _id?: string, _message?: unknown): Promise<{ id: string }> {
    this.sent.push({ op: 'edit', threadId });
    return { id: '$edited' };
  }
  async startTyping(_threadId: string): Promise<void> {}
  async openDM(_userId: string): Promise<string> {
    return `matrix:${encodeURIComponent(ROOM)}`;
  }
}

const tid = (roomID: string): string => `matrix:${encodeURIComponent(roomID)}`;

interface Script {
  /** Server answer for m.room.encryption: content, or an error to throw. */
  serverState?: Record<string, unknown> | Error;
  localEncrypted?: boolean;
  cryptoEnabledInRoom?: boolean;
  hasRoom?: boolean;
  hasCrypto?: boolean;
  encryptorExists?: boolean;
  /** Whether onCryptoEvent builds the encryptor. */
  onCryptoEventRegisters?: boolean;
  targets?: string[];
  joined?: number;
  refreshFails?: boolean;
}

function scripted(s: Script = {}) {
  const calls: string[] = [];
  const room: EncryptionRoom = {
    roomId: ROOM,
    hasEncryptionStateEvent: () => s.localEncrypted ?? false,
    getJoinedMemberCount: () => s.joined ?? 2,
    getEncryptionTargetMembers: async () => (s.targets ?? [BOT, ALICE]).map((userId) => ({ userId })),
    loadMembersIfNeeded: async () => {
      calls.push('loadMembers');
      if (s.refreshFails) throw new Error('members request failed');
      return true;
    },
    clearLoadedMembersIfNeeded: async () => {
      calls.push('clearMembers');
    },
  };
  const crypto: EncryptionCrypto = {
    isEncryptionEnabledInRoom: async () => s.cryptoEnabledInRoom ?? false,
    roomEncryptors: s.encryptorExists ? { [ROOM]: {} } : {},
    onCryptoEvent: async (_room, event) => {
      calls.push(`onCryptoEvent ${JSON.stringify((event as { content: unknown }).content)}`);
      if (s.onCryptoEventRegisters ?? true) crypto.roomEncryptors![ROOM] = {};
    },
  };
  const client: EncryptionClient = {
    getRoom: (id) => ((s.hasRoom ?? true) && id === ROOM ? room : null),
    getCrypto: () => ((s.hasCrypto ?? true) ? crypto : undefined),
    getStateEvent: async (roomId, type, key) => {
      calls.push(`getStateEvent ${roomId} ${type} '${key}'`);
      const answer = s.serverState ?? notFound();
      if (answer instanceof Error) throw answer;
      return answer;
    },
    getEventMapper: () => (raw) => raw,
    getUserId: () => BOT,
  };
  return { calls, room, crypto, client };
}

function guarded(s: Script = {}) {
  const parts = scripted(s);
  const adapter = wrapWithEncryptOrRefuse(new FakeAdapter(parts.client));
  return { ...parts, adapter };
}

describe('wrapWithEncryptOrRefuse', () => {
  it('sends to a room the server says is unencrypted, and asks the server once', async () => {
    const { adapter, calls } = guarded({ serverState: notFound() });
    await adapter.postMessage(tid(ROOM), 'hi');
    await adapter.postMessage(tid(ROOM), 'again');
    expect(adapter.sent).toHaveLength(2);
    expect(calls).toEqual([`getStateEvent ${ROOM} m.room.encryption ''`]);
  });

  it('builds a missing room encryptor through onCryptoEvent, then sends', async () => {
    const { adapter, calls, crypto } = guarded({ serverState: MEGOLM });
    await adapter.postMessage(tid(ROOM), 'hi');
    expect(calls).toContain(`onCryptoEvent ${JSON.stringify(MEGOLM)}`);
    expect(crypto.roomEncryptors![ROOM]).toBeDefined();
    expect(adapter.sent).toEqual([{ op: 'post', threadId: tid(ROOM) }]);
  });

  it('refuses, and sends nothing, when the encryptor still is missing', async () => {
    const { adapter } = guarded({ serverState: MEGOLM, onCryptoEventRegisters: false });
    await expect(adapter.postMessage(tid(ROOM), 'hi')).rejects.toThrow(/refusing to send.*could not set up encryption/);
    expect(adapter.sent).toEqual([]);
  });

  it('refuses an algorithm the crypto backend ignores', async () => {
    const { adapter } = guarded({ serverState: { algorithm: 'm.unknown' }, onCryptoEventRegisters: false });
    await expect(adapter.postMessage(tid(ROOM), 'hi')).rejects.toThrow(/algorithm m\.unknown/);
    expect(adapter.sent).toEqual([]);
  });

  it('trusts the server over local signals that read unencrypted', async () => {
    const { adapter, calls } = guarded({
      serverState: MEGOLM,
      localEncrypted: false,
      cryptoEnabledInRoom: false,
      encryptorExists: true,
    });
    await adapter.postMessage(tid(ROOM), 'hi');
    expect(calls).toContain(`getStateEvent ${ROOM} m.room.encryption ''`);
    expect(calls).toContain('clearMembers'); // treated as encrypted
  });

  it('does not ask the server when a local signal already says encrypted', async () => {
    const { adapter, calls } = guarded({ localEncrypted: true, encryptorExists: true });
    await adapter.postMessage(tid(ROOM), 'hi');
    expect(calls.filter((c) => c.startsWith('getStateEvent'))).toEqual([]);
    expect(adapter.sent).toHaveLength(1);
  });

  it('refuses when the room is encrypted but not synced yet (the SDK would send plaintext)', async () => {
    const { adapter } = guarded({ serverState: MEGOLM, hasRoom: false });
    await expect(adapter.postMessage(tid(ROOM), 'hi')).rejects.toThrow(/not synced yet/);
    expect(adapter.sent).toEqual([]);
  });

  it('refuses when the room is encrypted and the bot runs without crypto', async () => {
    const { adapter } = guarded({ serverState: MEGOLM, hasCrypto: false });
    await expect(adapter.postMessage(tid(ROOM), 'hi')).rejects.toThrow(/MATRIX_RECOVERY_KEY/);
    expect(adapter.sent).toEqual([]);
  });

  it('refuses when the server cannot be asked, and asks again next time', async () => {
    const s: Script = { serverState: Object.assign(new Error('fetch failed'), { name: 'ConnectionError' }) };
    const { adapter, calls } = guarded(s);
    await expect(adapter.postMessage(tid(ROOM), 'hi')).rejects.toThrow(/fetch failed/);
    expect(adapter.sent).toEqual([]);
    s.serverState = notFound();
    await adapter.postMessage(tid(ROOM), 'hi');
    expect(adapter.sent).toHaveLength(1);
    expect(calls.filter((c) => c.startsWith('getStateEvent'))).toHaveLength(2);
  });

  it('refetches the member list once per room, before the encryptor check', async () => {
    const { adapter, calls } = guarded({ serverState: MEGOLM, encryptorExists: true });
    await adapter.postMessage(tid(ROOM), 'one');
    await adapter.postMessage(tid(ROOM), 'two');
    expect(calls.filter((c) => c.endsWith('Members'))).toEqual(['loadMembers', 'clearMembers', 'loadMembers']);
    expect(adapter.sent).toHaveLength(2);
  });

  it('retries a failed member refresh on the next send', async () => {
    const s: Script = { serverState: MEGOLM, encryptorExists: true, refreshFails: true };
    const { adapter, calls } = guarded(s);
    await adapter.postMessage(tid(ROOM), 'one');
    s.refreshFails = false;
    await adapter.postMessage(tid(ROOM), 'two');
    expect(calls.filter((c) => c.endsWith('Members'))).toEqual([
      'loadMembers',
      'loadMembers',
      'clearMembers',
      'loadMembers',
    ]);
  });

  it('refuses when the room key would reach only the bot in a room with others', async () => {
    const { adapter } = guarded({ serverState: MEGOLM, encryptorExists: true, targets: [BOT], joined: 3 });
    await expect(adapter.postMessage(tid(ROOM), 'hi')).rejects.toThrow(/no other member \(joined: 3\)/);
    expect(adapter.sent).toEqual([]);
  });

  it('sends when the bot is alone in the room', async () => {
    const { adapter } = guarded({ serverState: MEGOLM, encryptorExists: true, targets: [BOT], joined: 1 });
    await adapter.postMessage(tid(ROOM), 'hi');
    expect(adapter.sent).toHaveLength(1);
  });

  it('guards edits too', async () => {
    const { adapter } = guarded({ serverState: MEGOLM, hasRoom: false });
    await expect(adapter.editMessage(tid(ROOM), '$card', 'resolved')).rejects.toThrow(/refusing/);
    expect(adapter.sent).toEqual([]);
  });

  it('leaves thread IDs that are not room IDs to the adapter', async () => {
    const { adapter, calls } = guarded({ serverState: MEGOLM });
    await adapter.postMessage('matrix:@alice:example.org', 'hi');
    await adapter.postMessage('slack:C1', 'hi');
    expect(calls).toEqual([]);
    expect(adapter.sent).toHaveLength(2);
  });
});

// ── Real matrix-js-sdk ──────────────────────────────────────────────────────

/** The matrix-js-sdk copy that @beeper/chat-adapter-matrix resolves (a transitive dependency). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped dynamic import of a transitive dependency
async function loadSdk(): Promise<any> {
  const adapterDir = fs.realpathSync(path.join(__dirname, '../../node_modules/@beeper/chat-adapter-matrix'));
  const sdkPkg = createRequire(path.join(adapterDir, 'package.json')).resolve('matrix-js-sdk/package.json');
  return import(pathToFileURL(path.join(path.dirname(sdkPkg), 'lib/matrix.js')).href);
}

interface Request {
  method: string;
  path: string;
  body: unknown;
}

/** A MatrixClient whose HTTP goes to `routes` (matched on method + path prefix). */
async function realClient(routes: Record<string, (req: Request) => [number, unknown]>, deviceId = 'DEVICE') {
  const sdk = await loadSdk();
  const requests: Request[] = [];
  const fetchFn = async (url: string | URL, init: { method?: string; body?: string }) => {
    const u = new URL(url.toString());
    const req: Request = {
      method: init.method ?? 'GET',
      path: decodeURIComponent(u.pathname),
      body: init.body ? JSON.parse(init.body) : undefined,
    };
    requests.push(req);
    const route = Object.keys(routes).find((k) => `${req.method} ${req.path}`.startsWith(k));
    const [status, body] = route ? routes[route](req) : [404, { errcode: 'M_UNRECOGNIZED' }];
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  };
  const client = sdk.createClient({
    baseUrl: 'https://matrix.example.org',
    accessToken: 'token',
    userId: BOT,
    deviceId,
    fetchFn,
  });
  return { sdk, client, requests };
}

function memberEvent(userId: string): Record<string, unknown> {
  return {
    type: 'm.room.member',
    state_key: userId,
    sender: userId,
    content: { membership: 'join' },
    event_id: `$join-${userId}`,
    room_id: ROOM,
    origin_server_ts: 1,
  };
}

const sends = (requests: Request[]) => requests.filter((r) => r.method === 'PUT' && r.path.includes('/send/'));

describe('encrypt-or-refuse on real matrix-js-sdk objects', () => {
  afterEach(() => vi.restoreAllMocks());

  it('real Rust crypto, cold start: plaintext without the guard; with it, an encryptor is built and the send is encrypted', async () => {
    // matrix-js-sdk and the Rust crypto log every step to the console.
    for (const m of ['log', 'info', 'debug', 'warn'] as const) vi.spyOn(console, m).mockImplementation(() => {});
    const homeserver = {
      'POST /_matrix/client/v3/keys/upload': () => [200, { one_time_key_counts: { signed_curve25519: 50 } }],
      'POST /_matrix/client/v3/keys/query': () => [200, { device_keys: { [BOT]: {}, [ALICE]: {} }, failures: {} }],
      'GET /_matrix/client/v3/room_keys/version': () => [404, { errcode: 'M_NOT_FOUND' }],
      [`GET /_matrix/client/v3/rooms/${ROOM}/state/m.room.encryption/`]: () => [200, MEGOLM],
      [`GET /_matrix/client/v3/rooms/${ROOM}/members`]: () => [200, { chunk: [memberEvent(BOT), memberEvent(ALICE)] }],
      'PUT /_matrix/client/v3/rooms/': () => [200, { event_id: '$sent' }],
    } satisfies Record<string, (req: Request) => [number, unknown]>;

    // A restarted bot: crypto up, the room known, but no m.room.encryption in
    // the room state and no encryptor (an incremental /sync doesn't resend it).
    async function restartedBot(deviceId: string) {
      const { sdk, client, requests } = await realClient(homeserver, deviceId);
      await client.initRustCrypto({ cryptoDatabasePrefix: `test-${deviceId}` });
      const room = new sdk.Room(ROOM, client, BOT, { lazyLoadMembers: true });
      room.setSummary({ 'm.joined_member_count': 2 });
      client.store.storeRoom(room);
      expect(await client.getCrypto().isEncryptionEnabledInRoom(ROOM)).toBe(false);
      return { client, requests };
    }
    const send = (client: { sendEvent(...args: unknown[]): Promise<unknown> }) =>
      client.sendEvent(ROOM, 'm.room.message', { msgtype: 'm.text', body: 'secret' });

    const control = await restartedBot('CONTROL');
    await send(control.client);
    expect(sends(control.requests).map((r) => r.path)).toEqual([expect.stringContaining('/send/m.room.message/')]);
    control.client.stopClient();

    const bot = await restartedBot('GUARDED');
    const adapter = wrapWithEncryptOrRefuse(new FakeAdapter(bot.client));
    adapter.postMessage = ((guardedPost) => async (threadId: string, message?: unknown) => {
      await guardedPost(threadId, message);
      await send(bot.client); // what the adapter's own postMessage does
      return { id: '$sent' };
    })(adapter.postMessage.bind(adapter));
    await adapter.postMessage(tid(ROOM), 'secret');
    const sent = sends(bot.requests);
    expect(sent.map((r) => r.path)).toEqual([expect.stringContaining('/send/m.room.encrypted/')]);
    expect(JSON.stringify(sent[0].body)).not.toContain('secret');
    bot.client.stopClient();
  });

  it('without the guard, the SDK sends plaintext to a room it has not synced', async () => {
    const { client, requests } = await realClient({
      'PUT /_matrix/client/v3/rooms/': () => [200, { event_id: '$plain' }],
    });
    await client.sendEvent(ROOM, 'm.room.message', { msgtype: 'm.text', body: 'secret' });
    expect(sends(requests)).toEqual([
      expect.objectContaining({
        path: expect.stringContaining('/send/m.room.message/'),
        body: expect.objectContaining({ body: 'secret' }),
      }),
    ]);
  });

  it('with the guard, nothing is sent to that room once the server says it is encrypted', async () => {
    const { client, requests } = await realClient({
      [`GET /_matrix/client/v3/rooms/${ROOM}/state/m.room.encryption/`]: () => [200, MEGOLM],
      'PUT /_matrix/client/v3/rooms/': () => [200, { event_id: '$plain' }],
    });
    const crypto: EncryptionCrypto = { isEncryptionEnabledInRoom: async () => false, roomEncryptors: {} };
    client.getCrypto = () => crypto;
    const adapter = wrapWithEncryptOrRefuse(new FakeAdapter(client));
    adapter.postMessage = ((orig) => async (threadId: string, message?: unknown) => {
      await orig(threadId, message); // the guard ran; now what the adapter would do
      return client.sendEvent(ROOM, 'm.room.message', { msgtype: 'm.text', body: 'secret' });
    })(adapter.postMessage.bind(adapter));
    await expect(adapter.postMessage(tid(ROOM), 'secret')).rejects.toThrow(/not synced yet/);
    expect(sends(requests)).toEqual([]);
  });

  it('a stale lazy-loaded member list keeps the room key from the other members; the refresh fixes it', async () => {
    const serverMembers = [memberEvent(BOT), memberEvent(ALICE)];
    const { sdk, client, requests } = await realClient({
      [`GET /_matrix/client/v3/rooms/${ROOM}/state/m.room.encryption/`]: () => [200, MEGOLM],
      [`GET /_matrix/client/v3/rooms/${ROOM}/members`]: () => [200, { chunk: serverMembers }],
    });
    async function coldStartRoom() {
      // Cold start: the store holds an out-of-band member list from before the
      // restart (only the bot), the summary says two joined, and the room state
      // has no m.room.encryption (an incremental sync doesn't resend it).
      const room = new sdk.Room(ROOM, client, BOT, { lazyLoadMembers: true });
      room.setSummary({ 'm.joined_member_count': 2, 'm.heroes': [ALICE] });
      await client.store.setOutOfBandMembers(ROOM, [memberEvent(BOT)]);
      client.store.storeRoom(room);
      return room;
    }

    // Control: what the SDK encrypts for, left alone.
    const stale = await coldStartRoom();
    expect((await stale.getEncryptionTargetMembers()).map((m: { userId: string }) => m.userId)).toEqual([BOT]);
    expect(requests.some((r) => r.path.endsWith('/members'))).toBe(false);

    // With the guard: members come from the server, and the SDK's own target list includes Alice.
    const room = await coldStartRoom();
    const crypto: EncryptionCrypto = {
      isEncryptionEnabledInRoom: async () => false,
      roomEncryptors: { [ROOM]: {} },
    };
    client.getCrypto = () => crypto;
    const adapter = wrapWithEncryptOrRefuse(new FakeAdapter(client));
    await adapter.postMessage(tid(ROOM), 'hi');
    expect(adapter.sent).toHaveLength(1);
    expect(requests.some((r) => r.path.endsWith('/members'))).toBe(true);
    expect((await room.getEncryptionTargetMembers()).map((m: { userId: string }) => m.userId).sort()).toEqual([
      ALICE,
      BOT,
    ]);
  });

  it('refuses when the refreshed member list still has nobody else', async () => {
    const { sdk, client } = await realClient({
      [`GET /_matrix/client/v3/rooms/${ROOM}/state/m.room.encryption/`]: () => [200, MEGOLM],
      [`GET /_matrix/client/v3/rooms/${ROOM}/members`]: () => [200, { chunk: [memberEvent(BOT)] }],
    });
    const room = new sdk.Room(ROOM, client, BOT, { lazyLoadMembers: true });
    room.setSummary({ 'm.joined_member_count': 2 });
    client.store.storeRoom(room);
    client.getCrypto = () => ({ isEncryptionEnabledInRoom: async () => false, roomEncryptors: { [ROOM]: {} } });
    const adapter = wrapWithEncryptOrRefuse(new FakeAdapter(client));
    await expect(adapter.postMessage(tid(ROOM), 'hi')).rejects.toThrow(/no other member/);
    expect(adapter.sent).toEqual([]);
  });
});

// ── matrix.ts wiring ────────────────────────────────────────────────────────

describe('matrix.ts', () => {
  beforeEach(() => {
    vi.resetModules();
    wiredAdapter = undefined;
    registration = undefined;
  });

  it('checks the room a DM handle resolves to, and refuses before sending', async () => {
    await import('./matrix.js');
    registration!.factory();
    const adapter = wiredAdapter!;
    // scripted() default: server answers 404 (unencrypted). Make it encrypted and unsynced.
    const { client, calls } = scripted({ serverState: MEGOLM, hasRoom: false });
    adapter.client = client;
    await expect(adapter.postMessage('matrix:@alice:example.org', 'hi')).rejects.toThrow(/not synced yet/);
    expect(calls).toEqual([`getStateEvent ${ROOM} m.room.encryption ''`]);
    expect(adapter.sent).toEqual([]);
  });
});
