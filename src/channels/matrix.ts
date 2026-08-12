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
import { createMatrixAdapter } from '@beeper/chat-adapter-matrix';

import { log } from '../log.js';
import { readEnvFile } from '../env.js';
import type { ChannelDefaults } from './adapter.js';
import { createChatSdkBridge } from './chat-sdk-bridge.js';
import { registerChannelAdapter } from './channel-registry.js';
import { getDb } from '../db/connection.js';
import { getPendingApprovalsWithMessageId } from '../db/sessions.js';
import { getRememberedDmRoom, getHandleForDmRoom, getAllDmRoomIds, rememberDmRoom } from './matrix-dm-rooms.js';
import { approvalReactionDecision } from './chat-sdk-bridge.js';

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
function wrapWithDmResolution(adapter: ReturnType<typeof createMatrixAdapter>): typeof adapter {
  const origPostMessage = adapter.postMessage.bind(adapter);
  const origStartTyping = adapter.startTyping.bind(adapter);
  const origChannelIdFromThreadId = adapter.channelIdFromThreadId.bind(adapter);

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

  // Candidate rooms to probe for a card's reactions, best-first: the stored
  // approver handle's DM room, then every known DM room. We probe with the
  // server-side relations API (works for events not in the local timeline),
  // rather than findEventById (which misses old/unloaded card events).
  function candidateRooms(platformId: string | undefined): string[] {
    const rooms: string[] = [];
    const handle = platformId?.startsWith('matrix:') ? platformId.slice('matrix:'.length) : platformId;
    const viaHandle = handle ? getRememberedDmRoom(handle) : undefined;
    if (viaHandle) rooms.push(viaHandle);
    for (const r of getAllDmRoomIds()) if (!rooms.includes(r)) rooms.push(r);
    return rooms;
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
      const rooms = roomForEvent.has(messageId)
        ? [roomForEvent.get(messageId)!]
        : candidateRooms(appr.platform_id ?? undefined);
      for (const roomID of rooms) {
        let events: any[];
        try {
          const res: any = await client.relations(roomID, messageId, 'm.annotation', 'm.reaction');
          events = res?.events ?? [];
        } catch {
          continue; // wrong room / not found — try the next candidate
        }
        if (events.length === 0) continue;
        roomForEvent.set(messageId, roomID); // lock in the room for this card
        for (const ev of events) {
          const evId = typeof ev.getId === 'function' ? ev.getId() : undefined;
          if (!evId || handled.has(evId)) continue;
          const sender = typeof ev.getSender === 'function' ? ev.getSender() : undefined;
          const key = ev.getContent?.()?.['m.relates_to']?.key;
          if (!sender || sender === botId) {
            handled.add(evId);
            continue;
          }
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
        break; // found the card's room; done with this approval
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

    const matrixAdapter = wrapWithDmResolution(createMatrixAdapter());
    const bridge = createChatSdkBridge({
      adapter: matrixAdapter,
      concurrency: 'concurrent',
      supportsThreads: false,
      defaults: MATRIX_DEFAULTS,
    });

    // Matrix user IDs contain ":" (e.g. "@user:matrix.org") which the shared
    // permissions module interprets as already-prefixed. Wrap onInbound to
    // ensure senderId always carries the "matrix:" channel prefix so user
    // records match between init-first-agent and inbound routing.
    const origSetup = bridge.setup.bind(bridge);
    bridge.setup = async (hostConfig) => {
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
  defaults: MATRIX_DEFAULTS,
});
