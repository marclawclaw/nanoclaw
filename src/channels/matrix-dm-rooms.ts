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
