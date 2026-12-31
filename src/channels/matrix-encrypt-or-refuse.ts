/**
 * Encrypt or refuse: the Matrix adapter never sends a message into an
 * end-to-end encrypted room unless it is going out encrypted, for every member.
 *
 * matrix-js-sdk decides at send time whether to encrypt, from local signals:
 * `room.hasEncryptionStateEvent()` and the crypto store's room settings. After a
 * restart those can be wrong, because an incremental /sync does not re-deliver
 * state the client already knew and the adapter lazy-loads members:
 *
 *   - Both signals can read false for a room whose server state has
 *     `m.room.encryption`. The SDK then sends `m.room.message` in plaintext.
 *   - The room can be missing from the client store (not synced yet). The SDK
 *     then skips encryption altogether (`encryptEventIfNeeded`: no room, no
 *     encryption) and sends plaintext.
 *   - The Rust crypto keeps its per-room encryptors in memory and builds them
 *     only when /sync delivers `m.room.encryption`. With none, every send fails
 *     with "Cannot encrypt event in unconfigured room".
 *   - Encryption targets come from `room.loadMembersIfNeeded()`, memoized for
 *     the process. It refetches from the server only when the store has no
 *     members or `hasEncryptionStateEvent()` is true. A stale lazy-loaded list
 *     is kept, so the Megolm key goes to the bot alone and everyone else sees
 *     "Unable to decrypt".
 *
 * So, before each message send:
 *   1. Ask the server whether the room is encrypted
 *      (GET /rooms/{id}/state/m.room.encryption), once per room per process.
 *      Local signals can only add "encrypted", never remove it. Caching is
 *      safe both ways: the spec forbids turning encryption off, and when a room
 *      turns it on later, /sync delivers that state event live, so the local
 *      signal sees it.
 *   2. Unencrypted: send as before.
 *   3. Encrypted: refuse (throw) unless crypto is on and the room is synced;
 *      refetch members once per process; build the room encryptor through the
 *      SDK's own `onCryptoEvent` if it is missing; refuse if it still is, or if
 *      the bot would encrypt for nobody but itself.
 *
 * A refusal throws before anything is sent or uploaded. Delivery retries a
 * failed send and then gives up on it, so a message is lost rather than leaked.
 * Typing notifications, reactions and redactions are not wrapped: the spec
 * sends them unencrypted in encrypted rooms too.
 *
 * Files are encrypted before they are uploaded (matrix-encrypted-uploads.ts).
 */
import { log } from '../log.js';
import { carriesFiles, encryptedUploads } from './matrix-encrypted-uploads.js';

const ENCRYPTION_EVENT = 'm.room.encryption';

/** The parts of matrix-js-sdk's Room this module uses. */
export interface EncryptionRoom {
  roomId: string;
  hasEncryptionStateEvent(): boolean;
  getJoinedMemberCount(): number;
  getEncryptionTargetMembers(): Promise<Array<{ userId: string }>>;
  loadMembersIfNeeded(): Promise<boolean>;
  clearLoadedMembersIfNeeded(): Promise<void>;
}

/** The parts of matrix-js-sdk's RustCrypto this module uses. */
export interface EncryptionCrypto {
  isEncryptionEnabledInRoom(roomId: string): Promise<boolean>;
  /** Not on the public CryptoApi: the sync loop's hook that builds a room encryptor. */
  onCryptoEvent?(room: EncryptionRoom, event: unknown): Promise<void>;
  /** Private in RustCrypto: the in-memory encryptors, keyed by room ID. */
  roomEncryptors?: Record<string, unknown>;
}

/** The parts of matrix-js-sdk's MatrixClient this module uses. */
export interface EncryptionClient {
  getRoom(roomId: string): EncryptionRoom | null;
  getCrypto(): EncryptionCrypto | undefined;
  getStateEvent(roomId: string, eventType: string, stateKey: string): Promise<Record<string, unknown>>;
  getEventMapper(): (raw: Record<string, unknown>) => unknown;
  getUserId(): string | null;
}

/** The parts of the Matrix adapter this module wraps or reads. */
export interface EncryptOrRefuseAdapter {
  postMessage(threadId: string, ...rest: never[]): Promise<unknown>;
  editMessage(threadId: string, ...rest: never[]): Promise<unknown>;
  decodeThreadId(threadId: string): { roomID: string };
}

function isNotFound(err: unknown): boolean {
  const e = err as { errcode?: unknown; httpStatus?: unknown } | null;
  return e?.errcode === 'M_NOT_FOUND' || e?.httpStatus === 404;
}

function refuse(roomID: string, reason: string): never {
  log.warn('Matrix: refusing to send into encrypted room', { roomID, reason });
  throw new Error(`Matrix: refusing to send into encrypted room ${roomID}: ${reason}`);
}

/**
 * Wrap the adapter's message sends (postMessage, editMessage; postChannelMessage
 * goes through postMessage) with the encrypt-or-refuse check. Apply it to the
 * raw adapter, inside the DM wrapper, so the check sees resolved room IDs.
 */
export function wrapWithEncryptOrRefuse<T extends EncryptOrRefuseAdapter>(adapter: T): T {
  const getClient = (): EncryptionClient | null =>
    ((adapter as unknown as { client?: EncryptionClient | null }).client ?? null) as EncryptionClient | null;

  // roomID → m.room.encryption content from the server; null = server says unencrypted.
  const serverEncryption = new Map<string, Record<string, unknown> | null>();
  // Rooms whose member list was refetched from the server in this process.
  const membersRefreshed = new Set<string>();

  async function fetchServerEncryption(
    client: EncryptionClient,
    roomID: string,
  ): Promise<Record<string, unknown> | null> {
    if (serverEncryption.has(roomID)) return serverEncryption.get(roomID) ?? null;
    let content: Record<string, unknown> | null;
    try {
      content = await client.getStateEvent(roomID, ENCRYPTION_EVENT, '');
    } catch (err) {
      // Any other error (network, 403) propagates: no answer means no send.
      if (!isNotFound(err)) throw err;
      content = null;
    }
    serverEncryption.set(roomID, content);
    return content;
  }

  async function isEncrypted(client: EncryptionClient, roomID: string): Promise<boolean> {
    const room = client.getRoom(roomID);
    if (room?.hasEncryptionStateEvent()) return true;
    if (await client.getCrypto()?.isEncryptionEnabledInRoom(roomID)) return true;
    // Any m.room.encryption state counts, even one whose algorithm we can't
    // use: the encryptor check below then refuses instead of sending plaintext.
    return (await fetchServerEncryption(client, roomID)) !== null;
  }

  /**
   * Refetch the member list from the server once per process. The SDK's own
   * calls: load (sets the memo), clear the lazy-loaded members from the store
   * and the room state, load again (store now empty, so it asks the server).
   * Members received through /sync are kept.
   */
  async function refreshMembers(room: EncryptionRoom, roomID: string): Promise<void> {
    if (membersRefreshed.has(roomID)) return;
    try {
      await room.loadMembersIfNeeded();
      await room.clearLoadedMembersIfNeeded();
      await room.loadMembersIfNeeded();
      membersRefreshed.add(roomID);
      // eslint-disable-next-line no-catch-all/no-catch-all -- a failed refresh is retried; the target check guards the send
    } catch (err) {
      // Not fatal by itself, and retried on the next send: the target check
      // below refuses a send that would reach nobody else.
      log.warn('Matrix: could not refresh members of encrypted room', { roomID, err });
    }
  }

  async function ensureEncryptor(
    client: EncryptionClient,
    crypto: EncryptionCrypto,
    room: EncryptionRoom,
    roomID: string,
  ): Promise<void> {
    if (typeof crypto.roomEncryptors !== 'object' || crypto.roomEncryptors === null) {
      refuse(roomID, 'cannot see the crypto backend’s room encryptors (matrix-js-sdk changed?)');
    }
    if (crypto.roomEncryptors[roomID]) return;
    if (typeof crypto.onCryptoEvent !== 'function') {
      refuse(roomID, 'no room encryptor, and the crypto backend cannot build one');
    }
    // A local signal may have said "encrypted" without the server being asked;
    // the content (algorithm, rotation) comes from the server either way.
    const content = await fetchServerEncryption(client, roomID);
    if (!content) refuse(roomID, 'no room encryptor, and no m.room.encryption state on the server');
    const event = client.getEventMapper()({ type: ENCRYPTION_EVENT, state_key: '', room_id: roomID, content });
    await crypto.onCryptoEvent(room, event);
    if (!crypto.roomEncryptors[roomID]) {
      refuse(roomID, `could not set up encryption (algorithm ${String(content.algorithm)})`);
    }
    log.info('Matrix: set up room encryption on demand', { roomID });
  }

  /** Resolves to whether the room is encrypted; throws to refuse the send. */
  async function check(threadId: string): Promise<boolean> {
    let roomID: string;
    try {
      ({ roomID } = adapter.decodeThreadId(threadId));
      // eslint-disable-next-line no-catch-all/no-catch-all -- the adapter's send rejects the same ID itself
    } catch (err) {
      // The adapter's own send rejects the same thread ID; let it say so.
      log.debug('Matrix: encrypt-or-refuse skipped an undecodable thread ID', { threadId, err });
      return false;
    }
    // Only room IDs can be sent to; anything else fails in the adapter.
    if (!roomID.startsWith('!')) return false;
    const client = getClient();
    if (!client) return false; // the adapter's send fails with "not initialized"

    if (!(await isEncrypted(client, roomID))) return false;

    const crypto = client.getCrypto();
    if (!crypto) refuse(roomID, 'end-to-end encryption is off for this bot (set MATRIX_RECOVERY_KEY)');
    const room = client.getRoom(roomID);
    // matrix-js-sdk sends plaintext to a room it doesn't know. Wait for /sync.
    if (!room) refuse(roomID, 'the room has not synced yet');

    await refreshMembers(room, roomID);
    await ensureEncryptor(client, crypto, room, roomID);

    const selfId = client.getUserId();
    const targets = await room.getEncryptionTargetMembers();
    const others = targets.filter((m) => m.userId !== selfId);
    if (others.length === 0 && room.getJoinedMemberCount() > 1) {
      refuse(roomID, `the room key would reach no other member (joined: ${room.getJoinedMemberCount()})`);
    }
    return true;
  }

  const sends: EncryptOrRefuseAdapter = adapter;
  const origPostMessage = sends.postMessage.bind(adapter);
  const withEncryptedUploads = encryptedUploads(adapter);
  const origEditMessage = sends.editMessage.bind(adapter);

  sends.postMessage = async (threadId, ...rest) => {
    if (!(await check(threadId)) || !carriesFiles(rest[0])) return origPostMessage(threadId, ...rest);
    if (!withEncryptedUploads) {
      refuse(adapter.decodeThreadId(threadId).roomID, 'cannot encrypt its files (Matrix adapter changed?)');
    }
    return withEncryptedUploads(() => origPostMessage(threadId, ...rest));
  };
  sends.editMessage = async (threadId, ...rest) => {
    await check(threadId);
    return origEditMessage(threadId, ...rest);
  };

  return adapter;
}
