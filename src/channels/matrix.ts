/**
 * Matrix channel adapter (v2) — uses Chat SDK bridge.
 * Self-registers on import.
 *
 * Supports two auth methods (resolved by the adapter from env):
 *   - Access token: MATRIX_ACCESS_TOKEN + MATRIX_USER_ID
 *   - Password:     MATRIX_USERNAME + MATRIX_PASSWORD (+ optional MATRIX_USER_ID)
 *
 * Optional env vars:
 *   MATRIX_BOT_USERNAME         — display name for the bot (default: "bot")
 *   MATRIX_INVITE_AUTOJOIN      — "true" to auto-accept room invites
 *   MATRIX_INVITE_AUTOJOIN_ALLOWLIST — comma-separated user IDs allowed to invite
 *   MATRIX_RECOVERY_KEY         — enable E2EE cross-signing
 *   MATRIX_DEVICE_ID            — stable device ID across restarts
 *
 * E2EE state is durable: the crypto store is snapshotted to
 * data/matrix-crypto-store/crypto-idb.sqlite (see matrix-idb-persist.ts).
 */
// An in-memory IndexedDB for matrix-sdk-crypto-wasm, which has no store on
// Node otherwise. Must load before the adapter initialises crypto;
// matrix-idb-persist.ts makes it durable across restarts.
import 'fake-indexeddb/auto';
import path from 'path';

import { createMatrixAdapter } from '@beeper/chat-adapter-matrix';

import { DATA_DIR } from '../config.js';
import { log } from '../log.js';
import { readEnvFile } from '../env.js';
import type { ChannelDefaults } from './adapter.js';
import { persistCryptoStore, restoreCryptoStore } from './matrix-idb-persist.js';
import { wrapWithEncryptOrRefuse } from './matrix-encrypt-or-refuse.js';
import { wrapWithKeyUploadLimit } from './matrix-key-upload.js';
import { createChatSdkBridge } from './chat-sdk-bridge.js';
import { registerChannelAdapter } from './channel-registry.js';
import { wrapWithLateRoomKeyHold } from './matrix-late-keys.js';
import { wrapWithEncryptedAttachments } from './matrix-attachments.js';
import { createEncryptedDms, DmRooms, learnOwnMembership, type DmClient } from './matrix-dm-rooms.js';
import { classifyRoom, RegisteredGroupRooms, type ClassifiableClient, type RoomKind } from './matrix-room-kind.js';
import { wrapWithHomeserverMediaOnly } from './matrix-media-token.js';

/**
 * Assumes a dedicated bot account on a homeserver (the common install).
 * Non-threaded at the bridge level, so group engagement is 'mention', never
 * sticky. Personal-account installs should edit their copy to dm 'strict' —
 * install-wide changes live in this declaration by design.
 */
const MATRIX_DEFAULTS: ChannelDefaults = {
  dm: { engageMode: 'pattern', engagePattern: '.', threads: false, unknownSenderPolicy: 'request_approval' },
  group: { engageMode: 'mention', threads: false, unknownSenderPolicy: 'request_approval' },
  mentions: 'platform',
};

/** Where the crypto store snapshot lives. Deleting it means a new device identity. */
const MATRIX_CRYPTO_STORE_PATH = path.join(DATA_DIR, 'matrix-crypto-store');
const CRYPTO_PERSIST_INTERVAL_MS = 60_000;

const ENV_KEYS = [
  'MATRIX_BASE_URL',
  'MATRIX_ACCESS_TOKEN',
  'MATRIX_USERNAME',
  'MATRIX_PASSWORD',
  'MATRIX_USER_ID',
  'MATRIX_BOT_USERNAME',
  'MATRIX_DEVICE_ID',
  'MATRIX_RECOVERY_KEY',
  'MATRIX_INVITE_AUTOJOIN',
  'MATRIX_INVITE_AUTOJOIN_ALLOWLIST',
] as const;

/**
 * Load the saved sync state before the client starts.
 *
 * The adapter's store needs `startup()` to take in what it saved, and the
 * adapter never calls it. The client still resumes from the saved sync, but the
 * store starts empty and its next save replaces the saved room state with only
 * what arrived since. After one more restart the client no longer knows the
 * rooms' names, members or encryption, and /sync doesn't repeat them.
 */
function loadSavedSyncAtStart(adapter: object): void {
  const internals = adapter as {
    maybeCreateMatrixStore?: (...args: unknown[]) => Promise<{ startup(): Promise<void> } | undefined>;
  };
  if (typeof internals.maybeCreateMatrixStore !== 'function') {
    log.warn('Matrix: adapter has no maybeCreateMatrixStore; room state can be lost over restarts');
    return;
  }
  const origCreateStore = internals.maybeCreateMatrixStore.bind(adapter);
  internals.maybeCreateMatrixStore = async (...args) => {
    const store = await origCreateStore(...args);
    await store?.startup();
    return store;
  };
}

/**
 * Wrap the Matrix adapter so DM conversations are identified by user handle
 * across the whole system, not by ephemeral room IDs.
 *
 * Matrix DMs live in rooms (e.g. "!abc:server"), but NanoClaw identifies
 * channels by platform_id. Using a user handle as platform_id means both
 * the user and the messaging group reference the same stable identifier.
 *
 * Two directions to bridge:
 *   - Outbound: delivery passes "matrix:@user:server" → the room that user last
 *     wrote in, or openDM for a user who hasn't written yet
 *   - Inbound: adapter emits "matrix:!room:server" → rewrite to user handle
 *     so the router finds the existing messaging group instead of creating
 *     a new one.
 *
 * The room a user last wrote in is kept across restarts (matrix-dm-rooms.ts).
 */
export function wrapWithDmResolution(
  adapter: ReturnType<typeof createMatrixAdapter>,
  groupRooms: RegisteredGroupRooms,
  dmRooms: DmRooms,
): typeof adapter {
  loadSavedSyncAtStart(adapter);
  const origInitialize = adapter.initialize.bind(adapter);
  const origPostMessage = adapter.postMessage.bind(adapter);
  const origStartTyping = adapter.startTyping.bind(adapter);
  const origChannelIdFromThreadId = adapter.channelIdFromThreadId.bind(adapter);

  // roomId → user handle for rooms nobody has written in yet (dmRooms has the
  // rest), used to rewrite inbound channel IDs.
  const roomToUserCache = new Map<string, string>();

  // Set when the bot has end-to-end encryption on.
  let createdDmSynced: ((roomID: string) => Promise<void>) | undefined;

  function roomKind(threadId: string): RoomKind {
    const { roomID } = adapter.decodeThreadId(threadId);
    const { client, userID } = adapter as unknown as { client?: ClassifiableClient | null; userID?: string };
    return classifyRoom({
      roomID,
      client,
      botUserID: userID,
      isRegisteredGroup: groupRooms.has(origChannelIdFromThreadId(threadId)),
      knownDmUser: dmRooms.userFor(roomID) ?? roomToUserCache.get(roomID),
    });
  }

  function isUserHandle(threadId: string): boolean {
    try {
      const { roomID } = adapter.decodeThreadId(threadId);
      return !roomID.startsWith('!');
    } catch {
      return true;
    }
  }

  /** The room the user last wrote in, unless it stopped being their DM or the bot left it. */
  async function usableLastRoom(userHandle: string): Promise<string | undefined> {
    const roomID = dmRooms.roomFor(userHandle);
    if (!roomID) return undefined;
    const { client, userID } = adapter as unknown as { client?: DmClient | null; userID?: string };
    await learnOwnMembership(client, roomID, userID);
    const threadId = adapter.encodeThreadId({ roomID });
    if (roomKind(threadId).kind !== 'dm') return undefined;
    const room = client?.getRoom(roomID);
    return !room || room.getMyMembership() === 'join' ? threadId : undefined;
  }

  /**
   * `openDM` skips a room the bot doesn't seem to be in, and then creates one.
   * Find out about the rooms it will consider before it looks.
   */
  async function learnOpenDmCandidates(userHandle: string): Promise<void> {
    const internals = adapter as unknown as {
      client?: DmClient | null;
      userID?: string;
      loadPersistedDMRoomID?(user: string): Promise<string | null>;
      loadDirectAccountData?(): Promise<Record<string, string[]>>;
    };
    const cached = await internals.loadPersistedDMRoomID?.(userHandle);
    const direct = (await internals.loadDirectAccountData?.())?.[userHandle] ?? [];
    for (const roomID of new Set(cached ? [cached, ...direct] : direct)) {
      await learnOwnMembership(internals.client, roomID, internals.userID);
    }
  }

  async function resolveThreadId(threadId: string): Promise<string> {
    if (!isUserHandle(threadId)) return threadId;

    const userHandle = threadId.startsWith('matrix:') ? threadId.slice('matrix:'.length) : threadId;
    const lastRoom = await usableLastRoom(userHandle);
    if (lastRoom) return lastRoom;

    log.info('Matrix: resolving DM room for user handle', { userHandle });
    await learnOpenDmCandidates(userHandle);
    const resolved = await adapter.openDM(userHandle);
    await createdDmSynced?.(adapter.decodeThreadId(resolved).roomID);

    try {
      const { roomID } = adapter.decodeThreadId(resolved);
      roomToUserCache.set(roomID, userHandle);
    } catch {
      // decode failure is non-fatal — outbound still works
    }

    return resolved;
  }

  // Rewrite inbound room-based channel IDs to user-handle form for DM rooms.
  // Non-DM rooms pass through unchanged.
  adapter.channelIdFromThreadId = (threadId: string): string => {
    try {
      const { roomID } = adapter.decodeThreadId(threadId);
      if (!roomID.startsWith('!')) return origChannelIdFromThreadId(threadId);

      const room = roomKind(threadId);
      if (room.kind !== 'dm' || !room.user) return origChannelIdFromThreadId(threadId);

      roomToUserCache.set(roomID, room.user);
      return `matrix:${room.user}`;
    } catch {
      return origChannelIdFromThreadId(threadId);
    }
  };

  // The Chat SDK calls adapter.isDM(threadId) synchronously to decide whether
  // to dispatch to onDirectMessage handlers. The Matrix adapter doesn't expose
  // this method — it only has an async isDirectRoom().
  (adapter as any).isDM = (threadId: string): boolean => {
    try {
      return roomKind(threadId).kind === 'dm';
    } catch {
      return false;
    }
  };

  // Before the adapter starts syncing, so the first message is classified right.
  adapter.initialize = async (chat) => {
    await dmRooms.load(chat.getState());
    await origInitialize(chat);
    const { client, e2eeEnabled } = adapter as unknown as { client?: DmClient | null; e2eeEnabled?: boolean };
    if (client && e2eeEnabled) createdDmSynced = createEncryptedDms(client);
  };

  adapter.postMessage = async (
    threadId: string,
    ...args: Parameters<typeof origPostMessage> extends [string, ...infer R] ? R : never
  ) => {
    const resolvedTid = await resolveThreadId(threadId);
    return origPostMessage(resolvedTid, ...args);
  };

  adapter.startTyping = async (threadId: string) => {
    const resolvedTid = await resolveThreadId(threadId);
    return origStartTyping(resolvedTid);
  };

  return adapter;
}

function withChannelPrefix(userId: string): string {
  return !userId || userId.startsWith('matrix:') ? userId : `matrix:${userId}`;
}

/**
 * Save the crypto store before each request to the homeserver leaves.
 *
 * After a kill the bot comes back with the last saved crypto state, so nobody
 * may have seen a later one. A key upload hands out one-time keys. A to-device
 * or room message moves a ratchet that the receiver follows. A /sync tells the
 * server to forget the room keys it delivered last time. The Rust crypto writes
 * its state to IndexedDB before it hands out a request, so saving here is
 * enough, and it costs nothing when nothing changed.
 *
 * One-time keys are in the Olm account, so an upload saves it even if nothing
 * else changed. Other requests don't: every /sync rewrites the account. Nor does
 * an upload that was saved before: matrix-js-sdk 41 repeats a refused one after
 * every /sync, and a bot at the server's one-time-key limit is always refused.
 *
 * If a save fails, keys are not uploaded; matrix-js-sdk logs it and tries
 * again. Other requests go ahead: a full disk shouldn't silence the bot.
 *
 * The adapter makes its client inside initialize(), and maybeInitE2EE() is its
 * last step before the client starts, so that is where the client is reached.
 */
function wrapWithSaveBeforeRequests<A extends object>(adapter: A, storePath: string): A {
  const internals = adapter as {
    client?: { http: { authedRequest(method: string, path: string, ...rest: unknown[]): Promise<unknown> } } | null;
    maybeInitE2EE?: () => Promise<void>;
  };
  if (typeof internals.maybeInitE2EE !== 'function') {
    log.warn('Matrix: adapter has no maybeInitE2EE; a kill can lose encryption keys and sessions');
    return adapter;
  }
  const origMaybeInitE2EE = internals.maybeInitE2EE.bind(adapter);

  internals.maybeInitE2EE = async () => {
    const http = internals.client?.http;
    if (http) {
      const origAuthedRequest = http.authedRequest.bind(http);
      let savedUpload: unknown;
      http.authedRequest = async (method, path, query, body, ...rest) => {
        const isUpload = path.endsWith('/keys/upload');
        const newKeys = isUpload && (body === undefined || body !== savedUpload);
        try {
          await persistCryptoStore(storePath, { skipAccountOnly: !newKeys });
          if (newKeys) savedUpload = body;
        } catch (err) {
          if (isUpload) throw err;
          log.warn('Matrix crypto store persist failed', { when: 'request', err });
        }
        return origAuthedRequest(method, path, query, body, ...rest);
      };
    }
    await origMaybeInitE2EE();
  };
  return adapter;
}

registerChannelAdapter('matrix', {
  factory: () => {
    const env = readEnvFile([...ENV_KEYS]);
    if (!env.MATRIX_BASE_URL) return null;
    if (!env.MATRIX_ACCESS_TOKEN && !(env.MATRIX_USERNAME && env.MATRIX_PASSWORD)) return null;

    for (const key of ENV_KEYS) {
      if (env[key]) process.env[key] = env[key];
    }

    // Default: auto-join room invites so DMs work without manual acceptance
    if (!process.env.MATRIX_INVITE_AUTOJOIN) {
      process.env.MATRIX_INVITE_AUTOJOIN = 'true';
    }

    const groupRooms = new RegisteredGroupRooms();
    const dmRooms = new DmRooms();
    const matrixAdapter = wrapWithLateRoomKeyHold(
      wrapWithDmResolution(
        wrapWithEncryptOrRefuse(
          wrapWithEncryptedAttachments(wrapWithHomeserverMediaOnly(wrapWithKeyUploadLimit(createMatrixAdapter()))),
        ),
        groupRooms,
        dmRooms,
      ),
    );
    wrapWithSaveBeforeRequests(matrixAdapter, MATRIX_CRYPTO_STORE_PATH);
    const bridge = createChatSdkBridge({
      adapter: matrixAdapter,
      concurrency: 'concurrent',
      supportsThreads: false,
      defaults: MATRIX_DEFAULTS,
    });

    const persistCrypto = (when: string): Promise<void> =>
      persistCryptoStore(MATRIX_CRYPTO_STORE_PATH).catch((err) =>
        log.warn('Matrix crypto store persist failed', { when, err }),
      );
    let persistTimer: ReturnType<typeof setInterval> | null = null;

    // Matrix user IDs contain ":" (e.g. "@user:matrix.org") which the shared
    // permissions module interprets as already-prefixed. Wrap onInbound and
    // onAction so the user ID always carries the "matrix:" channel prefix and
    // matches the user records init-first-agent and inbound routing create.
    const origSetup = bridge.setup.bind(bridge);
    bridge.setup = async (hostConfig) => {
      // Load the persisted crypto store BEFORE the adapter initialises crypto
      // (origSetup → initRustCrypto reads IndexedDB). A failed restore stops
      // setup: carrying on would mint a new Olm account under the stored
      // device ID and later overwrite the good snapshot with it.
      await restoreCryptoStore(MATRIX_CRYPTO_STORE_PATH);

      const origOnInbound = hostConfig.onInbound.bind(hostConfig);
      await groupRooms.refresh();
      await origSetup({
        ...hostConfig,
        onInbound: async (platformId, threadId, message) => {
          if (message.content && typeof message.content === 'object') {
            const content = message.content as Record<string, unknown>;
            if (typeof content.senderId === 'string') {
              content.senderId = withChannelPrefix(content.senderId);
            }
          }
          // Before routing, so the reply to this message already goes there.
          if (threadId && platformId.startsWith('matrix:@')) {
            await dmRooms.remember(platformId.slice('matrix:'.length), matrixAdapter.decodeThreadId(threadId).roomID);
          }
          await origOnInbound(platformId, threadId, message);
          // The host may have just registered this room. It must stay a group
          // even if members leave until only one is left.
          if (message.isGroup) await groupRooms.refresh();
        },
        onAction: (questionId, selectedOption, userId, address) =>
          hostConfig.onAction(questionId, selectedOption, withChannelPrefix(userId), address),
      });

      // Crypto is initialised now. Persist right away, then every minute.
      // wrapWithSaveBeforeRequests already saves whatever others can depend on;
      // this covers the rest, such as rooms the bot only reads.
      await persistCrypto('setup');
      if (!persistTimer) {
        persistTimer = setInterval(() => void persistCrypto('interval'), CRYPTO_PERSIST_INTERVAL_MS);
        persistTimer.unref?.();
      }

      // Wait for Matrix sync to reach PREPARED state before returning from setup.
      // Without this, the host's delivery poll and sweep timer start immediately
      // and can starve the SDK's sync generator microtask queue, blocking
      // incremental syncs so new inbound messages never get dispatched.
      await new Promise<void>((resolve) => {
        const check = setInterval(() => {
          if ((matrixAdapter as unknown as { liveSyncReady?: boolean }).liveSyncReady) {
            log.info('Matrix sync ready');
            clearInterval(check);
            void persistCrypto('sync-ready');
            resolve();
          }
        }, 500);
        setTimeout(() => {
          clearInterval(check);
          resolve();
        }, 30_000);
      });
    };

    // Final flush on shutdown, before the client stops, so keys uploaded since
    // the last tick are on disk. The host awaits teardown before exiting.
    const origTeardown = bridge.teardown.bind(bridge);
    bridge.teardown = async () => {
      if (persistTimer) clearInterval(persistTimer);
      persistTimer = null;
      await persistCrypto('teardown');
      await origTeardown();
    };

    return bridge;
  },
  defaults: MATRIX_DEFAULTS,
});
