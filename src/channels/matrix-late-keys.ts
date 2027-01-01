/**
 * Late Megolm room keys for the Matrix adapter.
 *
 * A sender shares the room key as a to-device message and then sends the
 * event, but the two travel on different sync streams, so the event can reach
 * us a sync or more before its key. matrix-js-sdk copes: the failed event sits
 * on rust-crypto's pending-key list and is decrypted again (emitting
 * `Event.decrypted` on the same MatrixEvent) as soon as the key lands.
 * @beeper/chat-adapter-matrix does not: onTimelineEvent decrypts once,
 * dispatches the `m.bad.encrypted` placeholder ("** Unable to decrypt … **")
 * and marks the event processed, so the real text never reaches the agent.
 *
 * wrapWithLateRoomKeyHold runs before the adapter's onTimelineEvent: it
 * decrypts a live encrypted event first and, if that fails, holds it until the
 * SDK's retry succeeds or LATE_ROOM_KEY_WAIT_MS passes. The adapter's own
 * tryDecryptEvent is then a no-op (the event is no longer m.room.encrypted).
 * After the timeout the event goes through unchanged, so the placeholder is
 * dispatched exactly as before.
 */
import { log } from '../log.js';

/** MatrixEventEvent.Decrypted in matrix-js-sdk (models/event). */
export const DECRYPTED_EVENT = 'Event.decrypted';

/** EventType.RoomMessageEncrypted in matrix-js-sdk. */
const ENCRYPTED_EVENT_TYPE = 'm.room.encrypted';

export const LATE_ROOM_KEY_WAIT_MS = 60_000;

export interface DecryptableEvent {
  isDecryptionFailure(): boolean;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  off(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface LateKeyResult {
  /** The event was undecryptable when we started waiting. */
  waited: boolean;
  /** The event is decrypted now. */
  decrypted: boolean;
  waitedMs: number;
}

export function waitForLateRoomKey(
  event: DecryptableEvent,
  timeoutMs: number = LATE_ROOM_KEY_WAIT_MS,
): Promise<LateKeyResult> {
  if (!event.isDecryptionFailure()) {
    return Promise.resolve({ waited: false, decrypted: true, waitedMs: 0 });
  }
  const start = Date.now();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      event.off(DECRYPTED_EVENT, onDecrypted);
      resolve({ waited: true, decrypted: !event.isDecryptionFailure(), waitedMs: Date.now() - start });
    };
    // Event.decrypted also fires for a retry that failed again: keep waiting.
    const onDecrypted = () => {
      if (!event.isDecryptionFailure()) finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    // A held event must not keep a shutting-down host alive.
    (timer as { unref?: () => void }).unref?.();
    event.on(DECRYPTED_EVENT, onDecrypted);
  });
}

/**
 * The adapter internals the hold relies on (@beeper/chat-adapter-matrix 0.2.0,
 * not part of its typed API).
 */
interface LateKeyAdapterInternals {
  onTimelineEvent(event: unknown, room: unknown, toStartOfTimeline: boolean): Promise<void>;
  tryDecryptEvent(event: unknown): Promise<void>;
  liveSyncReady?: boolean;
  e2eeEnabled?: boolean;
  userID?: string;
}

/* eslint-disable @typescript-eslint/no-explicit-any -- MatrixEvent from the adapter's SDK, not a dependency here */
function isLiveEncryptedFromOthers(adapter: LateKeyAdapterInternals, event: any, toStartOfTimeline: boolean): boolean {
  return (
    !toStartOfTimeline &&
    Boolean(adapter.liveSyncReady) &&
    Boolean(adapter.e2eeEnabled) &&
    (event?.getWireType?.() ?? event?.getType?.()) === ENCRYPTED_EVENT_TYPE &&
    event.getSender?.() !== adapter.userID
  );
}

/**
 * Hold live undecryptable events until their room key arrives (see the file
 * comment). Only the live timeline path waits: the adapter's history and
 * thread fetches call tryDecryptEvent directly and must not stall on old
 * undecryptable events. Each event reaches onTimelineEvent twice
 * (RoomEvent.Timeline and ClientEvent.Event), so the wait is shared per event
 * ID; the adapter's own processed-ID check then drops the second delivery.
 */
export function wrapWithLateRoomKeyHold<A extends object>(adapter: A, timeoutMs: number = LATE_ROOM_KEY_WAIT_MS): A {
  const internals = adapter as unknown as LateKeyAdapterInternals;
  if (typeof internals.onTimelineEvent !== 'function' || typeof internals.tryDecryptEvent !== 'function') {
    log.warn('Matrix: adapter has no onTimelineEvent/tryDecryptEvent; late room keys are not held');
    return adapter;
  }
  const origOnTimelineEvent = internals.onTimelineEvent.bind(adapter);
  const waits = new Map<string, Promise<void>>();

  async function hold(event: any): Promise<void> {
    await internals.tryDecryptEvent(event);
    const res = await waitForLateRoomKey(event as DecryptableEvent, timeoutMs);
    if (!res.waited) return;
    const meta = {
      eventId: event.getId?.(),
      roomId: event.getRoomId?.(),
      sender: event.getSender?.(),
      sessionId: event.getWireContent?.()?.session_id,
      waitedMs: res.waitedMs,
    };
    if (res.decrypted) log.info('Matrix: room key arrived late, event decrypted', meta);
    else log.warn('Matrix: event still undecryptable after waiting for its room key', meta);
  }

  internals.onTimelineEvent = async (event: any, room: unknown, toStartOfTimeline: boolean) => {
    if (isLiveEncryptedFromOthers(internals, event, toStartOfTimeline)) {
      const id: string = event.getId?.() ?? '';
      let wait = id ? waits.get(id) : undefined;
      if (!wait) {
        wait = hold(event)
          .catch((err) => log.warn('Matrix: late room key wait failed', { err }))
          .finally(() => {
            if (id) waits.delete(id);
          });
        if (id) waits.set(id, wait);
      }
      await wait;
    }
    return origOnTimelineEvent(event, room, toStartOfTimeline);
  };
  return adapter;
}
/* eslint-enable @typescript-eslint/no-explicit-any */
