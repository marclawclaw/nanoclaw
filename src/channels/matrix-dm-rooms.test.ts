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
}

interface MatrixAdapter {
  isDM(threadId: string): boolean;
  channelIdFromThreadId(threadId: string): string;
  postMessage(threadId: string, message: string): Promise<unknown>;
}

/** Start the channel, as a fresh process would. The central DB carries over. */
async function start(rooms: Record<string, FakeRoom>) {
  const postMessage = vi.fn(async (_threadId: string, _message: string) => undefined);
  const openDM = vi.fn(async () => thread(OPENED));
  const decodeThreadId = (threadId: string) => ({ roomID: decodeURIComponent(threadId.split(':')[1]) });
  fake.adapter = {
    client: {
      getCrypto: () => undefined,
      getStateEvent: async () => {
        throw Object.assign(new Error('Event not found.'), { errcode: 'M_NOT_FOUND', httpStatus: 404 });
      },
      getRoom: (id: string) => {
        const room = rooms[id];
        if (!room) return null;
        return {
          hasEncryptionStateEvent: () => false,
          getJoinedMemberCount: () => room.members.length,
          getJoinedMembers: () => room.members.map((userId) => ({ userId })),
          getMyMembership: () => room.membership ?? 'join',
        };
      },
    },
    userID: BOT,
    liveSyncReady: true,
    initialize: async () => undefined,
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
});
