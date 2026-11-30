/**
 * Late megolm room keys.
 *
 * A sender shares the room key as a to-device message and then sends the
 * event, but the two travel on different sync streams, so the event can reach
 * us a sync or more before its key. matrix-js-sdk copes: the failed event sits
 * on rust-crypto's pending list and is decrypted again (emitting
 * `Event.decrypted` on the same MatrixEvent) as soon as the key lands. The
 * vendored @beeper adapter does not: onTimelineEvent decrypts once, dispatches
 * the `m.bad.encrypted` placeholder ("** Unable to decrypt … **") to the agent
 * and marks the event processed, so the real text is never delivered.
 *
 * waitForLateRoomKey holds an undecryptable event until the SDK's retry
 * succeeds or the timeout passes; matrix.ts runs it before the adapter's
 * onTimelineEvent. Guarded by matrix-late-keys.test.ts.
 */

// MatrixEventEvent.Decrypted in matrix-js-sdk (models/event).
export const DECRYPTED_EVENT = 'Event.decrypted';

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
    event.on(DECRYPTED_EVENT, onDecrypted);
  });
}
