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
 */
// Load a stable in-memory IndexedDB so matrix-sdk-crypto-wasm has a crypto
// store on Node; matrix-idb-persist makes it durable across restarts.
import 'fake-indexeddb/auto';
import { createMatrixAdapter } from '@beeper/chat-adapter-matrix';

import { log } from '../log.js';
import { readEnvFile } from '../env.js';
import { createChatSdkBridge } from './chat-sdk-bridge.js';
import { registerChannelAdapter } from './channel-registry.js';
import { DATA_DIR } from '../config.js';
import { getDb } from '../db/connection.js';
import { persistCryptoStore, restoreCryptoStore } from './matrix-idb-persist.js';
import { getRememberedDmRoom, getHandleForDmRoom, rememberDmRoom } from './matrix-dm-rooms.js';
import { decryptMatrixAttachment, encryptedFileInfo } from './matrix-attachments.js';
import { getPendingApprovalsWithMessageId } from '../db/sessions.js';
import { approvalReactionDecision } from './chat-sdk-bridge.js';
import path from 'path';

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
 * Wrap the Matrix adapter so DM conversations are identified by user handle
 * across the whole system, not by ephemeral room IDs.
 *
 * Matrix DMs live in rooms (e.g. "!abc:server"), but NanoClaw identifies
 * channels by platform_id. Using a user handle as platform_id means both
 * the user and the messaging group reference the same stable identifier.
 *
 * Two directions to bridge:
 *   - Outbound: delivery passes "matrix:@user:server" → resolve to room via openDM
 *   - Inbound: adapter emits "matrix:!room:server" → rewrite to user handle
 *     so the router finds the existing messaging group instead of creating
 *     a new one.
 *
 * Both resolutions are cached for the process lifetime.
 */
const MATRIX_CRYPTO_STORE_PATH = path.join(DATA_DIR, 'matrix-crypto-store');
const CRYPTO_PERSIST_INTERVAL_MS = 60_000; // flush IndexedDB→sqlite every 60s

function wrapWithDmResolution(adapter: ReturnType<typeof createMatrixAdapter>): typeof adapter {
  const origPostMessage = adapter.postMessage.bind(adapter);
  const origStartTyping = adapter.startTyping.bind(adapter);
  // Authoritative DM check: a room is a DM iff it appears in the bot's
  // m.direct account data. This does not depend on m.room.name having synced
  // into room.currentState (which races at dispatch time), so named space
  // rooms with 2 members are reliably NOT treated as DMs. Returns:
  //   true  = room is a known direct chat
  //   false = room is explicitly NOT in m.direct
  //   null  = m.direct unavailable; caller falls back to the heuristic.
  function isRoomInMDirect(client: any, roomID: string): boolean | null {
    try {
      const ev = client?.getAccountData?.('m.direct');
      const content = ev?.getContent?.();
      if (!content || typeof content !== 'object') return null;
      for (const rooms of Object.values(content)) {
        if (Array.isArray(rooms) && rooms.includes(roomID)) return true;
      }
      return false;
    } catch {
      return null;
    }
  }

  const origChannelIdFromThreadId = adapter.channelIdFromThreadId.bind(adapter);

  // Authoritative non-DM check: a Matrix room registered in messaging_groups
  // with is_group=1 is a known group room and must NEVER be treated as a DM,
  // regardless of sync timing. This closes the restart race where a named
  // room's m.room.name state hasn't yet synced into room.currentState at
  // dispatch time (and m.direct is unavailable), which otherwise collapsed a
  // 2-member named room into the "<=2 members => DM" heuristic and misrouted
  // replies to the user's 1:1 DM. messaging_groups stores the platform_id as
  // "matrix:" + encodeURIComponent(roomID). Cached for the process lifetime.
  const registeredGroupRoomCache = new Map<string, boolean>();
  function isRegisteredGroupRoom(roomID: string): boolean {
    const cached = registeredGroupRoomCache.get(roomID);
    if (cached !== undefined) return cached;
    let result = false;
    try {
      const platformId = `matrix:${encodeURIComponent(roomID)}`;
      const row = getDb()
        .prepare(
          `SELECT 1 FROM messaging_groups WHERE channel_type = 'matrix' AND is_group = 1 AND platform_id = ? LIMIT 1`,
        )
        .get(platformId);
      result = row !== undefined;
    } catch {
      // DB unavailable (e.g. early startup) — fall through to heuristics.
      return false;
    }
    registeredGroupRoomCache.set(roomID, result);
    return result;
  }

  // roomId → user handle, used to rewrite inbound channel IDs.
  const roomToUserCache = new Map<string, string>();
  // handle → roomId, the reverse: the room a user last DM'd us from, used to
  // route outbound replies back into that same (E2EE) room instead of letting
  // openDM pick an arbitrary one. Mirrored to matrix_dm_rooms so it survives a
  // restart (a restart otherwise empties the cache and the first reply before
  // the next inbound would openDM the wrong room again).
  const userToRoomCache = new Map<string, string>();

  // Record both directions when we learn that `roomID` is `userHandle`'s DM
  // room. Persist the reverse mapping so outbound survives restarts.
  function learnDmRoom(roomID: string, userHandle: string): void {
    roomToUserCache.set(roomID, userHandle);
    userToRoomCache.set(userHandle, roomID);
    rememberDmRoom(userHandle, roomID, new Date().toISOString());
  }

  function isUserHandle(threadId: string): boolean {
    try {
      const { roomID } = adapter.decodeThreadId(threadId);
      return !roomID.startsWith('!');
    } catch {
      return true;
    }
  }

  async function resolveThreadId(threadId: string): Promise<string> {
    if (!isUserHandle(threadId)) return threadId;

    const userHandle = threadId.startsWith('matrix:') ? threadId.slice('matrix:'.length) : threadId;

    // Prefer the room this user last DM'd us from (in-memory, then persisted).
    // This is the room they actually wrote in — replying there keeps the
    // conversation in the same (E2EE) room. openDM is only a fallback for a
    // user we have never received a DM from, because on a bot with empty
    // m.direct it resolves to an arbitrary, often fresh/unencrypted room.
    const remembered = userToRoomCache.get(userHandle) ?? getRememberedDmRoom(userHandle);
    if (remembered) {
      userToRoomCache.set(userHandle, remembered);
      roomToUserCache.set(remembered, userHandle);
      log.info('Matrix: reusing known DM room for user handle', { userHandle, roomID: remembered });
      // Room IDs contain ":" so they must be encoded via the adapter, not
      // interpolated raw (encodeThreadId URI-encodes the roomID).
      return adapter.encodeThreadId({ roomID: remembered });
    }

    log.info('Matrix: resolving DM room for user handle via openDM', { userHandle });
    const resolved = await adapter.openDM(userHandle);

    try {
      const { roomID } = adapter.decodeThreadId(resolved);
      // Do NOT persist the openDM result as authoritative: it may be the wrong
      // room. Only seed the in-memory reverse cache so repeated sends in this
      // process are consistent; the next genuine inbound will correct it.
      roomToUserCache.set(roomID, userHandle);
      userToRoomCache.set(userHandle, roomID);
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

      // Registered group rooms keep their room-based identity, always.
      if (isRegisteredGroupRoom(roomID)) return origChannelIdFromThreadId(threadId);

      const cached = roomToUserCache.get(roomID);
      if (cached) {
        userToRoomCache.set(cached, roomID);
        return `matrix:${cached}`;
      }

      // Persisted DM room? Survives restarts: a room we've previously learned as
      // a user's DM stays a DM even when the in-memory cache is cold and the
      // live heuristics below are inconclusive (empty m.direct / unsynced
      // state). Without this, a known DM room can be misclassified as a group on
      // the first message after a restart and auto-registered as is_group=1,
      // which then permanently locks it out of the DM path.
      const persistedHandle = getHandleForDmRoom(roomID);
      if (persistedHandle) {
        learnDmRoom(roomID, persistedHandle);
        return `matrix:${persistedHandle}`;
      }

      // Not cached — check if this is a DM by membership count
      const client = (adapter as any).client;
      const room = client?.getRoom(roomID);
      if (!room) return origChannelIdFromThreadId(threadId);
      // Named rooms (e.g. purpose rooms in a space) are never DMs, even with
      // only two members — keep room-based identity so each room maps to its
      // own messaging group. True Element DMs carry no m.room.name event.
      if (room.currentState?.getStateEvents?.('m.room.name', '')) return origChannelIdFromThreadId(threadId);
      const direct = isRoomInMDirect(client, roomID);
      if (direct === false) return origChannelIdFromThreadId(threadId);
      if (room.getJoinedMemberCount() > 2) return origChannelIdFromThreadId(threadId);

      const botId = (adapter as any).userID;
      const otherMember = room.getJoinedMembers().find((m: { userId: string }) => m.userId !== botId);
      if (!otherMember) return origChannelIdFromThreadId(threadId);

      // Genuine inbound DM: learn (and persist) that this user's DM room is
      // `roomID`, so outbound replies go back to this same room.
      learnDmRoom(roomID, otherMember.userId);
      return `matrix:${otherMember.userId}`;
    } catch {
      return origChannelIdFromThreadId(threadId);
    }
  };

  // The Chat SDK calls adapter.isDM(threadId) synchronously to decide whether
  // to dispatch to onDirectMessage handlers. The Matrix adapter doesn't expose
  // this method — it only has an async isDirectRoom(). We add a synchronous
  // isDM that checks room membership count: 2 members = DM.
  (adapter as any).isDM = (threadId: string): boolean => {
    try {
      const { roomID } = adapter.decodeThreadId(threadId);
      // Registered group rooms are never DMs, regardless of sync timing.
      if (isRegisteredGroupRoom(roomID)) return false;
      // A room we've previously learned as a user's DM stays a DM even at cold
      // start (empty m.direct / unsynced state) — so the message dispatches as a
      // DM (isGroup=false) and isn't auto-registered as a group room.
      if (getHandleForDmRoom(roomID)) return true;
      const client = (adapter as any).client;
      if (!client) return false;
      const room = client.getRoom(roomID);
      if (!room) return false;
      if (room.currentState?.getStateEvents?.('m.room.name', '')) return false;
      const direct = isRoomInMDirect(client, roomID);
      if (direct !== null) return direct;
      const members = room.getJoinedMemberCount();
      return members <= 2;
    } catch {
      return false;
    }
  };

  // Guarantee that a message sent into an encrypted room is actually encrypted,
  // and register the room's encryptor on demand when the SDK's cold-start state
  // is missing it.
  //
  // Two restart-induced defects this closes (both observed on this device after
  // a fresh-device password login with a restored rust crypto store):
  //
  //   A. "Cannot encrypt event in unconfigured room": rust-crypto's in-memory
  //      roomEncryptors map is rebuilt each process ONLY by the sync loop
  //      calling onCryptoEvent when it sees an m.room.encryption state event
  //      forming the room's final state (sync.js). After a restart, an
  //      incremental /sync does not re-deliver already-known state, the JS room
  //      state stays minimally loaded (observed memberCount=1,
  //      stateTypes=["m.room.member"], no m.room.encryption), so onCryptoEvent
  //      never fires and encryptEvent throws — delivery retries 3× and gives up.
  //
  //   B. Plaintext sent into an encrypted room: the bot's LOCAL "is this room
  //      encrypted?" signals are unreliable across restarts —
  //      crypto.isEncryptionEnabledInRoom(roomId) and room.hasEncryptionStateEvent()
  //      were both observed reading FALSE on a boot where the server's
  //      /state/m.room.encryption clearly returns m.megolm.v1.aes-sha2. The SDK
  //      then decides the room is unencrypted and sends an m.room.message in the
  //      clear. That is a security regression, worse than failing to send.
  //
  // The only authoritative, restart-stable signal is the server's room state.
  // So: fetch client.roomState(roomID) (the full /state endpoint, unaffected by
  // lazy-loading) once per room and cache the verdict.
  //   - Not encrypted server-side  -> allow the normal send.
  //   - Encrypted server-side      -> drive the SDK's own registration path
  //       (map the m.room.encryption event, load members, call
  //       crypto.onCryptoEvent) to build the RoomEncryptor; then FAIL CLOSED —
  //       if we cannot confirm an encryptor exists, THROW so delivery fails
  //       loudly and retries instead of leaking plaintext.
  //
  // Not a reimplementation of encryption: it drives the SDK's existing
  // machinery and otherwise refuses to send. Cached per room once configured.
  const encryptorEnsured = new Set<string>();
  // roomID -> server-confirmed encrypted? (undefined = not yet checked)
  const serverEncryptedVerdict = new Map<string, boolean>();

  async function isRoomEncryptedOnServer(client: any, roomID: string): Promise<boolean> {
    const cached = serverEncryptedVerdict.get(roomID);
    if (cached !== undefined) return cached;
    const rawState: any[] = await client.roomState(roomID);
    const rawEnc = rawState.find((e) => e?.type === 'm.room.encryption' && (e?.state_key ?? '') === '');
    const encrypted = !!rawEnc?.content?.algorithm;
    serverEncryptedVerdict.set(roomID, encrypted);
    return encrypted;
  }

  // Throws if the room is encrypted but we cannot get an encryptor registered —
  // the caller must NOT fall through to a plaintext send in that case.
  async function ensureRoomEncryptionConfigured(threadId: string): Promise<void> {
    let roomID: string;
    try {
      ({ roomID } = adapter.decodeThreadId(threadId));
    } catch {
      return;
    }
    if (!roomID.startsWith('!') || encryptorEnsured.has(roomID)) return;

    const client = (adapter as any).client;
    const crypto = client?.getCrypto?.();
    const room = client?.getRoom?.(roomID);
    if (!client || !crypto || !room || typeof crypto.onCryptoEvent !== 'function') return;

    // Already configured (encryptor present) — nothing to do.
    if (crypto.roomEncryptors?.[roomID]) {
      encryptorEnsured.add(roomID);
      return;
    }

    // Authoritative check: ask the server. Unencrypted rooms: no-op.
    if (!(await isRoomEncryptedOnServer(client, roomID))) return;

    // Encrypted server-side but no encryptor yet — register it from /state.
    const rawState: any[] = await client.roomState(roomID);
    const rawEnc = rawState.find((e) => e?.type === 'm.room.encryption' && (e?.state_key ?? '') === '');
    if (!rawEnc) {
      // Verdict said encrypted but the event vanished — refuse to risk plaintext.
      throw new Error(`Matrix: encrypted room ${roomID} has no m.room.encryption in /state`);
    }
    const encEvent = client.getEventMapper()(rawEnc);

    // Member list must be real before encrypt-targeting (lazy-load gave only 1).
    await room.loadMembersIfNeeded?.().catch(() => {});

    await crypto.onCryptoEvent(room, encEvent);

    // FAIL CLOSED: only proceed if the encryptor is actually registered now.
    if (!crypto.roomEncryptors?.[roomID]) {
      throw new Error(`Matrix: failed to register encryptor for encrypted room ${roomID}`);
    }
    encryptorEnsured.add(roomID);
    log.info('Matrix: registered room encryptor on demand (cold-start gap)', { roomID });
  }

  adapter.postMessage = async (
    threadId: string,
    ...args: Parameters<typeof origPostMessage> extends [string, ...infer R] ? R : never
  ) => {
    const resolvedTid = await resolveThreadId(threadId);
    // If this throws (encrypted room we couldn't configure), we deliberately do
    // NOT send — delivery fails loudly and retries, never leaking plaintext.
    await ensureRoomEncryptionConfigured(resolvedTid);
    return origPostMessage(resolvedTid, ...args);
  };

  adapter.startTyping = async (threadId: string) => {
    const resolvedTid = await resolveThreadId(threadId);
    return origStartTyping(resolvedTid);
  };

  // Encrypted-attachment support. The vendored adapter's extractAttachments only
  // reads the plaintext `content.url`; for an E2EE image/file the mxc lives at
  // `content.file.url` with the AES-256-CTR key/iv/hashes, so extractAttachments
  // returns [] and the agent never sees the attachment. Override it: keep the
  // plaintext path, and when it comes back empty but an encrypted `content.file`
  // is present, surface an attachment whose fetchData downloads the blob and
  // decrypts it (verifying the ciphertext sha256). extractAttachments is called
  // via `this.` in the adapter, so this override is what the message path uses.
  // extractAttachments is a private method on the adapter class; the fork reaches
  // adapter internals via `as any` throughout (client, userID, …). Same here.
  const origExtractAttachments = (adapter as any).extractAttachments.bind(adapter);
  (adapter as any).extractAttachments = (content: any): any[] => {
    const plain = origExtractAttachments(content);
    if (plain && plain.length > 0) return plain;

    const enc = encryptedFileInfo(content);
    if (!enc) return plain ?? [];

    const info = content?.info && typeof content.info === 'object' ? content.info : undefined;
    const mimeType = typeof info?.mimetype === 'string' ? info.mimetype : undefined;
    const client = (adapter as any).client;

    return [
      {
        type: (adapter as any).attachmentTypeForContent
          ? (adapter as any).attachmentTypeForContent(content, mimeType)
          : 'file',
        url: enc.url,
        name: typeof content?.body === 'string' ? content.body : undefined,
        mimeType,
        size: typeof info?.size === 'number' ? info.size : undefined,
        width: typeof info?.w === 'number' ? info.w : undefined,
        height: typeof info?.h === 'number' ? info.h : undefined,
        fetchData: async (): Promise<Buffer> => {
          const downloadURL = (adapter as any).resolveAttachmentDownloadURL?.(enc.url, client) ?? enc.url;
          if (!downloadURL) {
            throw new Error(`Matrix: cannot resolve download URL for encrypted attachment ${enc.url}`);
          }
          const accessToken = typeof client?.getAccessToken === 'function' ? client.getAccessToken() : undefined;
          const response = await fetch(downloadURL, {
            headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : undefined,
          });
          if (!response.ok) {
            throw new Error(`Matrix: failed to fetch encrypted attachment (${response.status} ${response.statusText})`);
          }
          const ciphertext = Buffer.from(await response.arrayBuffer());
          return decryptMatrixAttachment(ciphertext, enc);
        },
      },
    ];
  };

  return adapter;
}

/**
 * Reaction-approval poll (Matrix only).
 *
 * Feature C lets an admin resolve an approval by reacting ✅/❌ on the card,
 * because Matrix has no interactive buttons. The generic path (chat.onReaction
 * in the bridge) relies on the adapter emitting a reaction from the sync
 * timeline — but matrix-js-sdk does NOT reliably surface a `RoomEvent.Timeline`
 * event for a reaction to an ENCRYPTED message (reactions to encrypted events
 * arrive as bundled relations/aggregations, not standalone timeline events), so
 * onReaction never fires in E2EE DMs and the approval sits unresolved.
 *
 * This poll closes that gap authoritatively: for each pending approval that has
 * a delivered card message id, ask the server for the card's reaction relations
 * (client.relations → m.annotation / m.reaction) and drive the same onAction a
 * button click / onReaction would. Independent of the timeline callback quirk.
 * Authorization (is the reactor an admin) is enforced downstream in onAction's
 * approvals handler, exactly as for the button/onReaction paths.
 */
const REACTION_POLL_INTERVAL_MS = 4_000;

function startApprovalReactionPoll(
  adapter: ReturnType<typeof createMatrixAdapter>,
  onAction: (approvalId: string, decision: string, userId: string) => void,
): void {
  const client = (adapter as any).client;
  if (!client || typeof client.relations !== 'function') return;
  const botId: string | undefined = (adapter as any).userID;
  // Reaction event ids already dispatched, so we act once per reaction.
  const handled = new Set<string>();
  // Cache the resolved room per card message id so we don't rescan every tick.
  const roomForEvent = new Map<string, string>();

  function findRoomForEvent(platformId: string | undefined, messageId: string): string | undefined {
    const cached = roomForEvent.get(messageId);
    if (cached) return cached;
    // Prefer the DM room of the stored approver handle (when present).
    const handle = platformId?.startsWith('matrix:') ? platformId.slice('matrix:'.length) : platformId;
    const viaHandle = handle ? getRememberedDmRoom(handle) : undefined;
    if (viaHandle) {
      roomForEvent.set(messageId, viaHandle);
      return viaHandle;
    }
    // Otherwise find the joined room whose timeline actually holds the event.
    try {
      const rooms = typeof client.getRooms === 'function' ? client.getRooms() : [];
      for (const room of rooms) {
        if (room?.findEventById?.(messageId)) {
          roomForEvent.set(messageId, room.roomId);
          return room.roomId;
        }
      }
    } catch {
      // ignore — retried next tick
    }
    return undefined;
  }

  async function poll(): Promise<void> {
    let approvals: ReturnType<typeof getPendingApprovalsWithMessageId>;
    try {
      approvals = getPendingApprovalsWithMessageId('matrix');
    } catch {
      return;
    }
    for (const appr of approvals) {
      const messageId = appr.platform_message_id;
      if (!messageId) continue;
      // Resolve the room the card was delivered to. The approval's platform_id
      // is often null (delivery stores only the message id), so we locate the
      // room that actually contains the card event: try the stored handle's DM
      // room first, then scan the bot's joined rooms for one holding the event.
      const roomID = findRoomForEvent(appr.platform_id ?? undefined, messageId);
      if (!roomID) {
        log.info('Approval reaction poll: no room for card', { messageId, platformId: appr.platform_id });
        continue;
      }
      try {
        const res: any = await client.relations(roomID, messageId, 'm.annotation', 'm.reaction');
        log.info('Approval reaction poll: relations fetched', {
          roomID,
          messageId,
          count: (res?.events ?? []).length,
        });
        for (const ev of res?.events ?? []) {
          const evId = typeof ev.getId === 'function' ? ev.getId() : undefined;
          if (!evId || handled.has(evId)) continue;
          const sender = typeof ev.getSender === 'function' ? ev.getSender() : undefined;
          if (!sender || sender === botId) {
            handled.add(evId);
            continue;
          }
          const key = ev.getContent?.()?.['m.relates_to']?.key;
          const decision = approvalReactionDecision(undefined, key);
          if (!decision) {
            handled.add(evId);
            continue;
          }
          handled.add(evId);
          log.info('Approval reaction received (poll)', {
            approvalId: appr.approval_id,
            decision,
            channelType: 'matrix',
          });
          onAction(appr.approval_id, decision, `matrix:${sender}`);
        }
      } catch (err) {
        log.debug?.('Matrix approval reaction poll: relations fetch failed', { roomID, messageId, err });
      }
    }
  }

  const timer = setInterval(() => void poll().catch(() => {}), REACTION_POLL_INTERVAL_MS);
  timer.unref?.();
  log.info('Matrix approval reaction poll started', { intervalMs: REACTION_POLL_INTERVAL_MS });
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

    // fake-indexeddb/auto (imported above) makes hasIndexedDB() true, so the
    // adapter's initRustCrypto uses the (now-durable) IndexedDB crypto store.
    const matrixAdapter = wrapWithDmResolution(createMatrixAdapter());
    const bridge = createChatSdkBridge({ adapter: matrixAdapter, concurrency: 'concurrent', supportsThreads: false });

    // Matrix user IDs contain ":" (e.g. "@user:matrix.org") which the shared
    // permissions module interprets as already-prefixed. Wrap onInbound to
    // ensure senderId always carries the "matrix:" channel prefix so user
    // records match between init-first-agent and inbound routing.
    const origSetup = bridge.setup.bind(bridge);
    bridge.setup = async (hostConfig) => {
      // Restore the persisted crypto store into IndexedDB BEFORE the adapter
      // initialises (origSetup calls initRustCrypto, which reads IndexedDB).
      await restoreCryptoStore(MATRIX_CRYPTO_STORE_PATH).catch((err) =>
        log.warn('Matrix crypto restore failed (continuing)', { err }),
      );
      const origOnInbound = hostConfig.onInbound.bind(hostConfig);
      await origSetup({
        ...hostConfig,
        onInbound: (platformId, threadId, message) => {
          if (message.content && typeof message.content === 'object') {
            const content = message.content as Record<string, unknown>;
            if (typeof content.senderId === 'string' && !content.senderId.startsWith('matrix:')) {
              content.senderId = `matrix:${content.senderId}`;
            }
          }
          return origOnInbound(platformId, threadId, message);
        },
      });

      // Wait for Matrix sync to reach PREPARED state before returning from setup.
      // Without this, the host's delivery poll and sweep timer start immediately
      // and can starve the SDK's sync generator microtask queue, blocking
      // incremental syncs so new inbound messages never get dispatched.
      await new Promise<void>((resolve) => {
        const check = setInterval(() => {
          if ((matrixAdapter as unknown as { liveSyncReady?: boolean }).liveSyncReady) {
            log.info('Matrix sync ready');
            clearInterval(check);
            // Persist crypto state now and on a steady interval so uploaded
            // one-time keys survive restarts (fixes the in-memory OTK loss).
            void persistCryptoStore(MATRIX_CRYPTO_STORE_PATH).catch(() => {});
            setInterval(() => {
              void persistCryptoStore(MATRIX_CRYPTO_STORE_PATH).catch((err) =>
                log.warn('Matrix crypto persist failed', { err }),
              );
            }, CRYPTO_PERSIST_INTERVAL_MS).unref?.();
            // Reaction-approval poll: resolves ✅/❌ reactions on approval cards
            // that the sync timeline doesn't surface in E2EE rooms.
            startApprovalReactionPoll(matrixAdapter, hostConfig.onAction.bind(hostConfig));
            resolve();
          }
        }, 500);
        setTimeout(() => {
          clearInterval(check);
          resolve();
        }, 30_000);
      });
    };

    return bridge;
  },
});
