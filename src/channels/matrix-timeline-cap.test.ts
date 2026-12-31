/**
 * matrix-js-sdk never drops events from a room's live timeline, so a bot that
 * runs for weeks holds every message it ever saw.
 * patches/matrix-js-sdk@41.9.0.patch keeps the newest 200 per room.
 *
 * Runs the real adapter on the matrix-js-sdk it resolves, against a fake
 * homeserver that sends one message per sync. Red if the patch isn't applied.
 */
import { createMatrixAdapter } from '@beeper/chat-adapter-matrix';
import { afterEach, expect, it, vi } from 'vitest';

const MESSAGES = 450;
const CAP = 200;
const ROOM = '!room:example.org';
const BOT = '@bot:example.org';
const USER = '@user:example.org';

interface Timeline {
  getEvents(): { getId(): string }[];
  getBaseIndex(): number;
}
interface TimelineSet {
  compareEventOrdering(a: string, b: string): number | null;
  getTimelineForEvent(id: string): Timeline | null;
}
interface AdapterInternals {
  client: {
    getRoom(id: string): {
      getLiveTimeline(): Timeline;
      getUnfilteredTimelineSet(): TimelineSet;
      findEventById(id: string): unknown;
      getMember(id: string): { membership: string } | null;
    };
    store: { getSavedSync(): Promise<{ roomsData: { join: Record<string, { timeline: { events: unknown[] } }> } }> };
  };
  initialize(chat: unknown): Promise<void>;
  shutdown(): Promise<void>;
  onTimelineEvent(event: { getId(): string }, room: unknown, toStart: boolean): Promise<void>;
}

afterEach(() => vi.unstubAllGlobals());

const member = (userId: string) => ({
  type: 'm.room.member',
  state_key: userId,
  sender: userId,
  event_id: `$join-${userId}`,
  origin_server_ts: 1,
  content: { membership: 'join' },
});

function syncResponse(n: number): unknown {
  // Homeservers send prev_batch with every timeline, not only the first.
  const timeline = {
    limited: false,
    prev_batch: `p${n}`,
    events:
      n === 0
        ? []
        : [
            {
              type: 'm.room.message',
              sender: USER,
              event_id: `$msg-${n}`,
              origin_server_ts: 1000 + n,
              content: { msgtype: 'm.text', body: `message ${n}` },
            },
          ],
  };
  const state = n === 0 ? { events: [member(USER), member(BOT)] } : { events: [] };
  return { next_batch: `s${n}`, rooms: { join: { [ROOM]: { state, timeline } } } };
}

/** Homeserver stub; resolves `drained` once the client asks for more than MESSAGES. */
function stubHomeserver(): Promise<void> {
  return new Promise((drained) => {
    let next = 0;
    vi.stubGlobal('fetch', async (input: string | URL) => {
      const { pathname } = new URL(input.toString());
      let body: unknown = {};
      if (pathname.endsWith('/versions')) body = { versions: ['v1.11'] };
      else if (pathname.endsWith('/whoami')) body = { user_id: BOT, device_id: 'DEVICE' };
      else if (pathname.includes('/pushrules')) body = { global: {} };
      else if (pathname.endsWith('/filter')) body = { filter_id: '1' };
      else if (pathname.endsWith('/sync')) {
        if (next > MESSAGES) {
          drained();
          return new Promise<Response>(() => {}); // long poll with nothing new
        }
        body = syncResponse(next++);
      }
      return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
    });
  });
}

it('keeps the newest 200 events of a room and forgets the rest cleanly', async () => {
  const drained = stubHomeserver();
  const kv = new Map<string, unknown>();
  const state = {
    get: async (key: string) => kv.get(key) ?? null,
    set: async (key: string, value: unknown) => void kv.set(key, value),
    delete: async (key: string) => void kv.delete(key),
  };
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => logger };
  const create = createMatrixAdapter as unknown as (config: unknown) => AdapterInternals;
  const adapter = create({
    baseURL: 'https://matrix.example.org',
    auth: { type: 'accessToken', accessToken: 'token', userID: BOT },
    logger,
    matrixSDKLogLevel: 'error',
  });

  // Every event the SDK hands the adapter, before the adapter's own dedup.
  const dispatched = new Map<string, number>();
  const onTimelineEvent = adapter.onTimelineEvent.bind(adapter);
  adapter.onTimelineEvent = async (event, room, toStart) => {
    dispatched.set(event.getId(), (dispatched.get(event.getId()) ?? 0) + 1);
    return onTimelineEvent(event, room, toStart);
  };
  const processMessage = vi.fn();
  await adapter.initialize({
    getState: () => state,
    getLogger: () => logger,
    getUserName: () => 'bot',
    processMessage,
    handleIncomingMessage: processMessage,
  });
  await drained;

  try {
    const room = adapter.client.getRoom(ROOM);
    const live = room.getLiveTimeline();
    const set = room.getUnfilteredTimelineSet();
    const ids = live.getEvents().map((e) => e.getId());

    expect(ids).toEqual(Array.from({ length: CAP }, (_, i) => `$msg-${MESSAGES - CAP + 1 + i}`));

    // An event's index relative to baseIndex must not move when older ones go:
    // the first event was at 0, so the newest is at MESSAGES - 1.
    expect(ids.length - 1 - live.getBaseIndex()).toBe(MESSAGES - 1);

    // Evicted events look like events that were never loaded, not half-known.
    expect(set.getTimelineForEvent('$msg-1')).toBeFalsy();
    expect(room.findEventById('$msg-1')).toBeUndefined();
    expect(set.compareEventOrdering('$msg-1', '$msg-2')).toBeNull();
    expect(set.compareEventOrdering(ids[0], ids[1])).toBe(-1);

    // Room state is kept apart from the timeline.
    expect(room.getMember(USER)?.membership).toBe('join');

    // Eviction must not reach the adapter as another event. Two dispatches per
    // message is the adapter's normal count (Room.timeline and event).
    await vi.waitFor(() => expect(processMessage).toHaveBeenCalledTimes(MESSAGES));
    expect(dispatched.get('$msg-1')).toBe(2);
    expect(dispatched.get(`$msg-${MESSAGES}`)).toBe(2);

    // The sync snapshot prunes itself (50 events) given prev_batch, so the
    // patch leaves SyncAccumulator alone.
    const saved = await adapter.client.store.getSavedSync();
    expect(saved.roomsData.join[ROOM].timeline.events.length).toBeLessThanOrEqual(50);
  } finally {
    await adapter.shutdown();
  }
});
