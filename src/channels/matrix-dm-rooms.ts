/**
 * Remembers which room each user last wrote a DM in, so replies go back there.
 *
 * NanoClaw addresses a Matrix DM by its user, and the adapter's `openDM` picks a
 * room for that user from its own cache or the bot's m.direct, or creates one.
 * Neither knows about a DM the user started, so a reply could land in a second,
 * often unencrypted, room.
 *
 * Stored as one entry in the Chat SDK state (`chat_sdk_kv`), next to the
 * adapter's own per-user DM entries.
 */
import { log } from '../log.js';

const STATE_KEY = 'matrix:dm-rooms';
const CREATED_DM_SYNC_TIMEOUT_MS = 10_000;

/** The parts of matrix-js-sdk's Room this module uses. */
export interface DmRoom {
  getMyMembership(): string;
  currentState: { getStateEvents(type: string, stateKey: string): unknown };
  loadMembersIfNeeded(): Promise<unknown>;
  clearLoadedMembersIfNeeded(): Promise<void>;
}

/** The parts of matrix-js-sdk's MatrixClient this module uses. */
export interface DmClient {
  getRoom(roomID: string): DmRoom | null;
  createRoom(options: Record<string, unknown>): Promise<{ room_id: string }>;
}

/**
 * Make `getMyMembership()` tell the truth for a room.
 *
 * It says 'leave' when the client has no member event for the bot, which /sync
 * doesn't repeat after a restart. The server's member list settles it: loading
 * it fills in the bot's own event, and a list without one means the bot left.
 *
 * Throws if the server can't be asked. The send then fails and is retried,
 * rather than going to a new room.
 */
export async function learnOwnMembership(
  client: DmClient | null | undefined,
  roomID: string,
  botUserID: string | undefined,
): Promise<void> {
  const room = client?.getRoom(roomID);
  if (!room || !botUserID) return;
  const known = () => Boolean(room.currentState.getStateEvents('m.room.member', botUserID));
  if (known()) return;
  try {
    await room.loadMembersIfNeeded();
    if (known()) return;
    // That can be a saved list, which leaves out members /sync had delivered.
    // With it cleared, the SDK asks the server.
    await room.clearLoadedMembersIfNeeded();
    await room.loadMembersIfNeeded();
  } catch (err) {
    const status = (err as { httpStatus?: unknown } | null)?.httpStatus;
    if (status !== 403 && status !== 404) throw err;
    // Not in the room: 'leave' was right.
  }
}

/**
 * Create DM rooms encrypted; the adapter's `openDM` doesn't ask for it.
 *
 * Returns a wait for a room created here to reach the client. matrix-js-sdk
 * doesn't encrypt for a room it doesn't know, so nothing may be sent before.
 */
export function createEncryptedDms(client: DmClient): (roomID: string) => Promise<void> {
  const notSynced = new Set<string>();
  const origCreateRoom = client.createRoom.bind(client);
  client.createRoom = async (options) => {
    if (!options.is_direct) return origCreateRoom(options);
    const created = await origCreateRoom({
      ...options,
      initial_state: [
        { type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } },
        ...((options.initial_state as unknown[] | undefined) ?? []),
      ],
    });
    notSynced.add(created.room_id);
    return created;
  };

  return async (roomID) => {
    if (!notSynced.has(roomID)) return;
    const deadline = Date.now() + CREATED_DM_SYNC_TIMEOUT_MS;
    while (!client.getRoom(roomID)) {
      if (Date.now() >= deadline) throw new Error(`Matrix: the new DM room ${roomID} has not synced yet`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    notSynced.delete(roomID);
  };
}

/** The parts of the Chat SDK's StateAdapter this module uses. */
export interface DmRoomState {
  get<T>(key: string): Promise<T | null>;
  set<T>(key: string, value: T): Promise<void>;
}

export class DmRooms {
  private roomByUser = new Map<string, string>();
  private userByRoom = new Map<string, string>();
  private state: DmRoomState | null = null;

  /** Load what earlier runs remembered. Must finish before the first sync. */
  async load(state: DmRoomState): Promise<void> {
    this.state = state;
    const saved = await state.get<Record<string, string>>(STATE_KEY);
    for (const [user, roomID] of Object.entries(saved ?? {})) this.index(user, roomID);
  }

  roomFor(user: string): string | undefined {
    return this.roomByUser.get(user);
  }

  userFor(roomID: string): string | undefined {
    return this.userByRoom.get(roomID);
  }

  /** The user just wrote in this room. A failed save only costs the memory after a restart. */
  async remember(user: string, roomID: string): Promise<void> {
    if (this.roomByUser.get(user) === roomID) return;
    this.index(user, roomID);
    try {
      await this.state?.set(STATE_KEY, Object.fromEntries(this.roomByUser));
    } catch (err) {
      log.warn('Matrix: could not save the DM room', { user, roomID, err });
    }
  }

  private index(user: string, roomID: string): void {
    this.roomByUser.set(user, roomID);
    this.userByRoom.set(roomID, user);
  }
}
