/**
 * A reply to a Matrix DM goes to the room the user wrote in, also after a
 * restart. Runs the real channel factory, Chat SDK state and central DB; the
 * platform adapter and the bridge's dispatch are fake.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ChannelAdapter, ChannelRegistration, ChannelSetup, InboundMessage } from './adapter.js';

const { fake } = vi.hoisted(() => ({
  fake: {
    registration: undefined as unknown,
    adapter: undefined as unknown,
    onInbound: undefined as unknown,
  },
}));

vi.mock('../log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));
vi.mock('../env.js', () => ({
  readEnvFile: () => ({ MATRIX_BASE_URL: 'https://matrix.example.org', MATRIX_ACCESS_TOKEN: 'token' }),
}));
vi.mock('./channel-registry.js', () => ({
  registerChannelAdapter: (_name: string, registration: unknown) => {
    fake.registration = registration;
  },
}));
vi.mock('@beeper/chat-adapter-matrix', () => ({ createMatrixAdapter: () => fake.adapter }));
vi.mock('./chat-sdk-bridge.js', () => ({
  createChatSdkBridge: ({ adapter }: { adapter: { initialize(chat: unknown): Promise<void> } }) => ({
    setup: async (hostConfig: ChannelSetup) => {
      const state = new SqliteStateAdapter();
      await state.connect();
      await adapter.initialize({ getState: () => state });
      fake.onInbound = hostConfig.onInbound;
    },
    teardown: async () => undefined,
  }),
}));

import { closeDb, initTestDb, runMigrations } from '../db/index.js';
import { SqliteStateAdapter } from '../state-sqlite.js';
import './matrix.js';

const BOT = '@bot:example.org';
const ALICE = '@alice:example.org';
const ALICE_ID = `matrix:${ALICE}`;
const WROTE_IN = '!wrote-in:example.org';
const MOVED_TO = '!moved-to:example.org';
const OPENED = '!opened:example.org';
const thread = (roomID: string) => `matrix:${encodeURIComponent(roomID)}`;

interface FakeRoom {
  members: string[];
  membership?: string;
  /** What /sync gave the client about the bot itself. Default: its member event. */
  botMember?: 'synced' | 'unknown';
  /** The member list the SDK saved earlier, which it uses before asking the server. */
  savedMembers?: string[];
  /** The error the server answers a member list request with. */
  membersError?: unknown;
}

interface MatrixAdapter {
  maybeCreateMatrixStore(): Promise<unknown>;
  isDM(threadId: string): boolean;
  channelIdFromThreadId(threadId: string): string;
  postMessage(threadId: string, message: string): Promise<unknown>;
}

/** Like matrix-js-sdk's Room: 'leave' until the state has the bot's own member event. */
function fakeRoom(room: FakeRoom) {
  let known = room.botMember !== 'unknown';
  let saved = room.savedMembers;
  let loaded: Promise<void> | undefined;
  return {
    hasEncryptionStateEvent: () => false,
    getJoinedMemberCount: () => room.members.length,
    getJoinedMembers: () => room.members.map((userId) => ({ userId })),
    getMyMembership: () => (known ? (room.membership ?? 'join') : 'leave'),
    currentState: {
      getStateEvents: (type: string, key: string) => (type === 'm.room.member' && key === BOT && known ? {} : null),
    },
    loadMembersIfNeeded: () =>
      (loaded ??= (async () => {
        if (!saved && room.membersError) {
          loaded = undefined;
          throw room.membersError;
        }
        if ((saved ?? room.members).includes(BOT)) known = true;
      })()),
    clearLoadedMembersIfNeeded: async () => {
      saved = undefined;
      loaded = undefined;
    },
  };
}

/** Start the channel, as a fresh process would. The central DB carries over. */
async function start(
  rooms: Record<string, FakeRoom>,
  { direct = [], e2ee = false }: { direct?: string[]; e2ee?: boolean } = {},
) {
  const synced = new Map(Object.entries(rooms).map(([id, room]) => [id, fakeRoom(room)]));
  const createRoom = vi.fn(async (_options: Record<string, unknown>) => ({ room_id: OPENED }));
  const storeStartup = vi.fn(async () => undefined);
  const client = {
    getRoom: (id: string) => synced.get(id) ?? null,
    createRoom,
    getCrypto: () => undefined,
    getStateEvent: async () => {
      throw Object.assign(new Error('Event not found.'), { errcode: 'M_NOT_FOUND', httpStatus: 404 });
    },
  };
  const postMessage = vi.fn(async (_threadId: string, _message: string) => undefined);
  // As in the adapter: a listed room the bot seems to be in, else a new one.
  const openDM = vi.fn(async (user: string) => {
    const usable = direct.find((id) => !synced.has(id) || synced.get(id)!.getMyMembership() === 'join');
    return thread(usable ?? (await client.createRoom({ invite: [user], is_direct: true })).room_id);
  });
  const decodeThreadId = (threadId: string) => ({ roomID: decodeURIComponent(threadId.split(':')[1]) });
  fake.adapter = {
    client,
    userID: BOT,
    liveSyncReady: true,
    e2eeEnabled: e2ee,
    maybeCreateMatrixStore: async () => ({ startup: storeStartup }),
    initialize: async () => void (await (fake.adapter as MatrixAdapter).maybeCreateMatrixStore()),
    loadPersistedDMRoomID: async () => null,
    loadDirectAccountData: async () => ({ [ALICE]: direct }),
    postMessage,
    editMessage: async () => undefined,
    extractAttachments: () => [],
    startTyping: async () => undefined,
    openDM,
    decodeThreadId,
    encodeThreadId: ({ roomID }: { roomID: string }) => thread(roomID),
    channelIdFromThreadId: (threadId: string) => thread(decodeThreadId(threadId).roomID),
  };
  const bridge = (await (fake.registration as ChannelRegistration).factory()) as ChannelAdapter;
  await bridge.setup({ onInbound: async () => undefined } as unknown as ChannelSetup);

  const adapter = fake.adapter as MatrixAdapter;
  return {
    adapter,
    openDM,
    createRoom,
    postMessage,
    storeStartup,
    sync: (roomID: string, room: FakeRoom) => synced.set(roomID, fakeRoom(room)),
    receive: (roomID: string) =>
      (fake.onInbound as ChannelSetup['onInbound'])(adapter.channelIdFromThreadId(thread(roomID)), thread(roomID), {
        id: 'm1',
        kind: 'chat',
        content: {},
        timestamp: '',
        isGroup: !adapter.isDM(thread(roomID)),
      } as InboundMessage),
    /** Send to Alice; returns the room it went to. */
    replyToAlice: async () => {
      postMessage.mockClear();
      await adapter.postMessage(ALICE_ID, 'hi');
      return decodeThreadId(postMessage.mock.calls[0][0]).roomID;
    },
  };
}

beforeEach(async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 100 });
  await runMigrations(await initTestDb());
});

afterEach(async () => {
  vi.useRealTimers();
  await closeDb();
});

const dm = (): FakeRoom => ({ members: [BOT, ALICE] });

describe('Matrix DM reply room', () => {
  it('replies in the room the user wrote in', async () => {
    const matrix = await start({ [WROTE_IN]: dm() });
    await matrix.receive(WROTE_IN);
    expect(await matrix.replyToAlice()).toBe(WROTE_IN);
    expect(matrix.openDM).not.toHaveBeenCalled();
  });

  it('opens a DM for a user who has not written yet', async () => {
    const matrix = await start({});
    expect(await matrix.replyToAlice()).toBe(OPENED);
  });

  it('follows the user to another DM room', async () => {
    const matrix = await start({ [WROTE_IN]: dm(), [MOVED_TO]: dm() });
    await matrix.receive(WROTE_IN);
    await matrix.receive(MOVED_TO);
    expect(await matrix.replyToAlice()).toBe(MOVED_TO);
  });

  it('still replies there after a restart, before the room has synced', async () => {
    await (await start({ [WROTE_IN]: dm() })).receive(WROTE_IN);
    expect(await (await start({})).replyToAlice()).toBe(WROTE_IN);
  });

  it('still recognises the room as the user’s DM after a restart, before it has synced', async () => {
    await (await start({ [WROTE_IN]: dm() })).receive(WROTE_IN);
    const { adapter } = await start({});
    expect(adapter.isDM(thread(WROTE_IN))).toBe(true);
    expect(adapter.channelIdFromThreadId(thread(WROTE_IN))).toBe(ALICE_ID);
  });

  it('does not send a DM into the room once a third person has joined it', async () => {
    const room = dm();
    const matrix = await start({ [WROTE_IN]: room });
    await matrix.receive(WROTE_IN);
    room.members.push('@bob:example.org');
    expect(await matrix.replyToAlice()).toBe(OPENED);
  });

  it('opens a DM when the bot is no longer in the room', async () => {
    const room = dm();
    const matrix = await start({ [WROTE_IN]: room });
    await matrix.receive(WROTE_IN);
    room.membership = 'leave';
    expect(await matrix.replyToAlice()).toBe(OPENED);
  });

  it('does not take a group room as anyone’s DM', async () => {
    const matrix = await start({ [WROTE_IN]: { members: [BOT, ALICE, '@bob:example.org'] } });
    await matrix.receive(WROTE_IN);
    expect(await matrix.replyToAlice()).toBe(OPENED);
  });

  describe('when the client does not know the bot’s own membership', () => {
    const unknown = (extra: Partial<FakeRoom> = {}): FakeRoom => ({ ...dm(), botMember: 'unknown', ...extra });

    it('still replies in the room the user writes in after a restart', async () => {
      await (await start({ [WROTE_IN]: dm() })).receive(WROTE_IN);
      const matrix = await start({ [WROTE_IN]: unknown() });
      await matrix.receive(WROTE_IN);
      expect(await matrix.replyToAlice()).toBe(WROTE_IN);
      expect(matrix.createRoom).not.toHaveBeenCalled();
    });

    it('asks the server when the saved member list leaves the bot out', async () => {
      const matrix = await start({ [WROTE_IN]: unknown({ savedMembers: [] }) });
      await matrix.receive(WROTE_IN);
      expect(await matrix.replyToAlice()).toBe(WROTE_IN);
    });

    it('opens a DM when the server says the bot is not in the room', async () => {
      const matrix = await start({ [WROTE_IN]: unknown({ membersError: { httpStatus: 403 } }) });
      await matrix.receive(WROTE_IN);
      expect(await matrix.replyToAlice()).toBe(OPENED);
    });

    it('fails the send, without a new room, when the server cannot be asked', async () => {
      const matrix = await start({ [WROTE_IN]: unknown({ membersError: new Error('fetch failed') }) });
      await matrix.receive(WROTE_IN);
      await expect(matrix.adapter.postMessage(ALICE_ID, 'hi')).rejects.toThrow('fetch failed');
      expect(matrix.createRoom).not.toHaveBeenCalled();
    });

    it('reuses a DM the bot opened earlier', async () => {
      const matrix = await start({ [MOVED_TO]: unknown() }, { direct: [MOVED_TO] });
      expect(await matrix.replyToAlice()).toBe(MOVED_TO);
      expect(matrix.createRoom).not.toHaveBeenCalled();
    });
  });

  it('creates a DM encrypted, and sends only once the client knows the room', async () => {
    const matrix = await start({}, { e2ee: true });
    const sent = matrix.adapter.postMessage(ALICE_ID, 'hi');
    await vi.waitFor(() => expect(matrix.createRoom).toHaveBeenCalled());
    expect(matrix.createRoom.mock.calls[0][0]).toMatchObject({
      invite: [ALICE],
      initial_state: [{ type: 'm.room.encryption', content: { algorithm: 'm.megolm.v1.aes-sha2' } }],
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(matrix.postMessage).not.toHaveBeenCalled();
    matrix.sync(OPENED, dm());
    await sent;
    expect(matrix.postMessage).toHaveBeenCalledOnce();
  });

  it('creates a DM unencrypted when the bot has encryption off', async () => {
    const matrix = await start({});
    await matrix.replyToAlice();
    expect(matrix.createRoom.mock.calls[0][0]).not.toHaveProperty('initial_state');
  });

  it('loads the saved sync state at start', async () => {
    expect((await start({})).storeStartup).toHaveBeenCalledOnce();
  });
});
