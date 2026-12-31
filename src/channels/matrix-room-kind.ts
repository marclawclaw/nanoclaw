/**
 * Decides whether a Matrix room is a DM.
 *
 * Matrix has no per-room "this is a DM" flag, so the answer comes from several
 * signals, and the ones in the client's room state can be missing right after a
 * restart: an incremental /sync does not repeat state the client already had.
 * A group room with one other member then looks like a DM, and the agent's reply
 * goes to that member's private chat instead of the room.
 *
 * The order below puts signals that survive a restart first.
 */
import { getMessagingGroupsByChannel } from '../db/messaging-groups.js';
import { log } from '../log.js';

/** The parts of matrix-js-sdk's Room this module reads. */
export interface ClassifiableRoom {
  getJoinedMemberCount(): number;
  getJoinedMembers(): Array<{ userId: string }>;
  currentState?: { getStateEvents(type: string, stateKey: string): unknown };
}

/** The parts of matrix-js-sdk's MatrixClient this module reads. */
export interface ClassifiableClient {
  getRoom(roomID: string): ClassifiableRoom | null;
  getAccountData?(type: string): { getContent(): Record<string, unknown> } | undefined;
}

export type RoomKind =
  /** `user` is null while the other member is not known yet. */
  { kind: 'dm'; user: string | null } | { kind: 'group' } | { kind: 'unknown' };

/** The user whose m.direct entry (the bot's own list of DM rooms) holds the room. */
function directUser(client: ClassifiableClient, roomID: string): string | null {
  const content = client.getAccountData?.('m.direct')?.getContent() ?? {};
  for (const [user, rooms] of Object.entries(content)) {
    if (Array.isArray(rooms) && rooms.includes(roomID)) return user;
  }
  return null;
}

export function classifyRoom(args: {
  roomID: string;
  client: ClassifiableClient | null | undefined;
  botUserID: string | undefined;
  /** The room is wired as a group in the central DB. */
  isRegisteredGroup: boolean;
  /** The user this room was already resolved to as a DM, if any. */
  knownDmUser: string | undefined;
}): RoomKind {
  const { roomID, client, botUserID, isRegisteredGroup, knownDmUser } = args;
  if (isRegisteredGroup) return { kind: 'group' };

  const room = client?.getRoom(roomID);
  // Members load lazily, so the count can be too low but not too high.
  if (room && room.getJoinedMemberCount() > 2) return { kind: 'group' };
  if (knownDmUser) return { kind: 'dm', user: knownDmUser };
  if (!client || !room) return { kind: 'unknown' };

  // Being listed proves a DM. Being absent proves nothing: when a user starts
  // the DM, the room goes into their m.direct, not the bot's.
  const direct = directUser(client, roomID);
  if (direct) return { kind: 'dm', user: direct };

  // Clients leave a DM unnamed; a name means someone set up a room.
  if (room.currentState?.getStateEvents('m.room.name', '')) return { kind: 'group' };

  const other = room.getJoinedMembers().find((m) => m.userId !== botUserID);
  return { kind: 'dm', user: other?.userId ?? null };
}

/**
 * Rooms registered as groups in the central DB, by platform id. Held in memory
 * because the Chat SDK asks `isDM` synchronously and the DB is async.
 */
export class RegisteredGroupRooms {
  private platformIds = new Set<string>();

  has(platformId: string): boolean {
    return this.platformIds.has(platformId);
  }

  /** Reload from the DB. On failure the previous set stays in use. */
  async refresh(): Promise<void> {
    try {
      const groups = await getMessagingGroupsByChannel('matrix');
      this.platformIds = new Set(groups.filter((g) => g.is_group === 1).map((g) => g.platform_id));
    } catch (err) {
      log.warn('Matrix: could not load registered group rooms', { err });
    }
  }
}
