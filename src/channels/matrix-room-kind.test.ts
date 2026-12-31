/**
 * Which Matrix rooms count as DMs, seen through what the Chat SDK bridge asks
 * the wrapped adapter: `isDM` (how to dispatch) and `channelIdFromThreadId`
 * (which messaging group the message belongs to). The two must agree, or a
 * group's messages land in a user's DM.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

import { closeDb, initTestDb, runMigrations } from '../db/index.js';
import { createMessagingGroup, updateMessagingGroup } from '../db/messaging-groups.js';
import { DmRooms } from './matrix-dm-rooms.js';
import { RegisteredGroupRooms } from './matrix-room-kind.js';
import { wrapWithDmResolution } from './matrix.js';

const BOT = '@bot:example.org';
const ALICE = '@alice:example.org';
const BOB = '@bob:example.org';
const ROOM = '!room:example.org';
const ROOM_THREAD = `matrix:${encodeURIComponent(ROOM)}`;

interface FakeRoom {
  members: string[];
  name?: string;
}

function setup(rooms: Record<string, FakeRoom>, direct?: Record<string, string[]>) {
  const client = {
    getRoom: (id: string) => {
      const room = rooms[id];
      if (!room) return null;
      return {
        getJoinedMemberCount: () => room.members.length,
        getJoinedMembers: () => room.members.map((userId) => ({ userId })),
        currentState: {
          getStateEvents: (type: string) => (type === 'm.room.name' && room.name ? { name: room.name } : null),
        },
      };
    },
    getAccountData: () => (direct ? { getContent: () => direct } : undefined),
  };
  const decodeThreadId = (threadId: string) => {
    const parts = threadId.split(':');
    return { roomID: decodeURIComponent(parts[1]), rootEventID: parts[2] };
  };
  const adapter = {
    client,
    userID: BOT,
    postMessage: vi.fn(async () => undefined),
    startTyping: vi.fn(async () => undefined),
    openDM: vi.fn(async () => ROOM_THREAD),
    decodeThreadId,
    initialize: vi.fn(async () => undefined),
    channelIdFromThreadId: (threadId: string) => `matrix:${encodeURIComponent(decodeThreadId(threadId).roomID)}`,
  };
  const groupRooms = new RegisteredGroupRooms();
  const wrapped = wrapWithDmResolution(adapter as never, groupRooms, new DmRooms()) as unknown as {
    isDM(threadId: string): boolean;
    channelIdFromThreadId(threadId: string): string;
    postMessage(threadId: string, message: string): Promise<unknown>;
  };
  return { wrapped, groupRooms };
}

async function registerRoom(isGroup: 0 | 1): Promise<void> {
  await createMessagingGroup({
    id: 'mg-room',
    channel_type: 'matrix',
    platform_id: ROOM_THREAD,
    name: null,
    is_group: isGroup,
    unknown_sender_policy: 'strict',
    created_at: new Date().toISOString(),
  });
}

function expectDmWith(user: string, wrapped: ReturnType<typeof setup>['wrapped']): void {
  expect(wrapped.isDM(ROOM_THREAD)).toBe(true);
  expect(wrapped.channelIdFromThreadId(ROOM_THREAD)).toBe(`matrix:${user}`);
}

function expectGroup(wrapped: ReturnType<typeof setup>['wrapped']): void {
  expect(wrapped.isDM(ROOM_THREAD)).toBe(false);
  expect(wrapped.channelIdFromThreadId(ROOM_THREAD)).toBe(ROOM_THREAD);
}

beforeEach(async () => {
  await runMigrations(await initTestDb());
});

afterEach(async () => {
  await closeDb();
});

describe('Matrix room classification', () => {
  it('treats an unnamed two-member room as a DM with the other member', () => {
    expectDmWith(ALICE, setup({ [ROOM]: { members: [BOT, ALICE] } }).wrapped);
  });

  it('treats a user-started DM as a DM even when the bot has other direct rooms', () => {
    const { wrapped } = setup({ [ROOM]: { members: [BOT, ALICE] } }, { [BOB]: ['!other:example.org'] });
    expectDmWith(ALICE, wrapped);
  });

  it('treats a named two-member room as a group', () => {
    expectGroup(setup({ [ROOM]: { members: [BOT, ALICE], name: 'Research' } }).wrapped);
  });

  it('treats a named room as a DM when the bot opened it as one', () => {
    const { wrapped } = setup({ [ROOM]: { members: [BOT, ALICE], name: 'Alice' } }, { [ALICE]: [ROOM] });
    expectDmWith(ALICE, wrapped);
  });

  it('knows who a direct room is with before the members have loaded', () => {
    expectDmWith(ALICE, setup({ [ROOM]: { members: [BOT] } }, { [ALICE]: [ROOM] }).wrapped);
  });

  it('treats a room with more than two members as a group, even a direct one', () => {
    expectGroup(setup({ [ROOM]: { members: [BOT, ALICE, BOB] } }, { [ALICE]: [ROOM] }).wrapped);
  });

  it('stops treating a DM as one when a third member joins', () => {
    const room: FakeRoom = { members: [BOT, ALICE] };
    const { wrapped } = setup({ [ROOM]: room });
    expectDmWith(ALICE, wrapped);
    room.members.push(BOB);
    expectGroup(wrapped);
  });

  it('keeps a registered group room a group when its name has not synced', async () => {
    await registerRoom(1);
    const { wrapped, groupRooms } = setup({ [ROOM]: { members: [BOT, ALICE] } });
    await groupRooms.refresh();
    expectGroup(wrapped);
  });

  it('does not treat a room registered as a DM as a group', async () => {
    await registerRoom(0);
    const { wrapped, groupRooms } = setup({ [ROOM]: { members: [BOT, ALICE] } });
    await groupRooms.refresh();
    expectDmWith(ALICE, wrapped);
  });

  it('follows a registration that changes', async () => {
    await registerRoom(1);
    const { wrapped, groupRooms } = setup({ [ROOM]: { members: [BOT, ALICE] } });
    await groupRooms.refresh();
    await updateMessagingGroup('mg-room', { is_group: 0 });
    await groupRooms.refresh();
    expectDmWith(ALICE, wrapped);
  });

  it('keeps the known group rooms when the DB cannot be read', async () => {
    await registerRoom(1);
    const { wrapped, groupRooms } = setup({ [ROOM]: { members: [BOT, ALICE] } });
    await groupRooms.refresh();
    await closeDb();
    await groupRooms.refresh();
    expectGroup(wrapped);
  });

  it('leaves a room the client has not synced as it is', () => {
    expectGroup(setup({}).wrapped);
  });
});
