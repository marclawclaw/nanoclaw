/**
 * How many one-time keys the bot leaves on the homeserver. Synapse holds at most
 * 500 per device and refuses an upload that would go over.
 *
 * Runs the real adapter, matrix-js-sdk and Rust crypto against a fake homeserver
 * with Synapse's rules. The first test is red if patches/matrix-js-sdk@41.9.0.patch
 * isn't applied.
 */
import 'fake-indexeddb/auto';

import { createMatrixAdapter } from '@beeper/chat-adapter-matrix';
import { afterEach, expect, it, vi } from 'vitest';

import { wrapWithKeyUploadLimit } from './matrix-key-upload.js';

const BOT = '@bot:example.org';
const LIMIT = 500;
const SYNCS = 6;

interface Upload {
  device_keys?: unknown;
  one_time_keys?: Record<string, unknown>;
  fallback_keys?: Record<string, unknown>;
}

class Homeserver {
  refused = 0;
  deviceKeys: unknown;
  fallbackKeys: unknown;
  private syncs = 0;
  private target = 0;
  private reached = () => {};
  private resume = () => {};

  constructor(public keys: number) {}

  /** Answer `n` more syncs, then hold the next one until the next call. */
  async run(n: number): Promise<void> {
    this.target = this.syncs + n;
    const done = new Promise<void>((r) => (this.reached = r));
    this.resume();
    await done;
  }

  async handle(pathname: string, init?: RequestInit): Promise<Response> {
    const reply = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

    if (pathname.endsWith('/versions')) return reply({ versions: ['v1.11'] });
    if (pathname.endsWith('/whoami')) return reply({ user_id: BOT, device_id: 'DEVICE' });
    if (pathname.includes('/pushrules')) return reply({ global: {} });
    if (pathname.endsWith('/filter')) return reply({ filter_id: '1' });
    if (pathname.endsWith('/keys/query')) return reply({ device_keys: {}, failures: {} });
    if (pathname.endsWith('/keys/upload')) return this.upload(JSON.parse(String(init?.body)) as Upload, reply);
    if (pathname.endsWith('/sync')) {
      if (this.syncs >= this.target) {
        this.reached();
        await new Promise<void>((r) => (this.resume = r));
      }
      // As in a long poll: an upload that follows the last sync arrives before this one is answered.
      await new Promise((r) => setTimeout(r, 50));
      this.syncs++;
      return reply({
        next_batch: `s${this.syncs}`,
        // matrix-js-sdk gives each of these to the crypto library in a call of its own.
        device_lists: { changed: ['@user:example.org'] },
        to_device: { events: [{ type: 'm.dummy', sender: '@user:example.org', content: {} }] },
        device_one_time_keys_count: { signed_curve25519: this.keys },
        device_unused_fallback_key_types: ['signed_curve25519'],
      });
    }
    return reply({ errcode: 'M_NOT_FOUND', error: 'not found' }, 404);
  }

  // Synapse's order: a refusal comes after the device keys are stored, and before the fallback key is.
  private upload(body: Upload, reply: (body: unknown, status?: number) => Response): Response {
    this.deviceKeys = body.device_keys ?? this.deviceKeys;
    const added = Object.keys(body.one_time_keys ?? {}).length;
    if (this.keys + added > LIMIT) {
      this.refused++;
      const error = `Uploading ${added} more signed_curve25519 one-time keys would leave the device holding ${this.keys + added}, over the limit of ${LIMIT}`;
      return reply({ errcode: 'M_TOO_LARGE', error }, 400);
    }
    this.keys += added;
    this.fallbackKeys = body.fallback_keys ?? this.fallbackKeys;
    return reply({ one_time_key_counts: { signed_curve25519: this.keys } });
  }
}

interface Adapter {
  initialize(chat: unknown): Promise<void>;
  shutdown(): Promise<void>;
}
let adapter: Adapter | undefined;

afterEach(async () => {
  await adapter?.shutdown();
  adapter = undefined;
  vi.unstubAllGlobals();
});

async function startBot(homeserver: Homeserver, name: string): Promise<void> {
  vi.stubGlobal('fetch', (input: string | URL, init?: RequestInit) =>
    homeserver.handle(new URL(input.toString()).pathname, init),
  );
  const kv = new Map<string, unknown>();
  const state = {
    get: async (key: string) => kv.get(key) ?? null,
    set: async (key: string, value: unknown) => void kv.set(key, value),
    delete: async (key: string) => void kv.delete(key),
  };
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => logger };
  const create = createMatrixAdapter as unknown as (config: unknown) => Adapter;
  adapter = wrapWithKeyUploadLimit(
    create({
      baseURL: 'https://matrix.example.org',
      auth: { type: 'accessToken', accessToken: 'token', userID: BOT },
      deviceID: 'DEVICE',
      e2ee: { enabled: true, cryptoDatabasePrefix: name },
      logger,
      matrixSDKLogLevel: 'silent',
    }),
  );
  await adapter.initialize({ getState: () => state, getLogger: () => logger, getUserName: () => 'bot' });
}

it('uploads one batch of one-time keys, not one per sync', async () => {
  const homeserver = new Homeserver(0);
  await startBot(homeserver, 'fresh');
  await homeserver.run(SYNCS);

  expect(homeserver.keys).toBe(50);
});

it('gets past a refused upload with the same device, and tops up again once keys are used', async () => {
  const homeserver = new Homeserver(451);
  await startBot(homeserver, 'at-limit');
  await homeserver.run(SYNCS);

  expect(homeserver.refused).toBe(1);
  expect(homeserver.keys).toBe(451);
  expect(homeserver.deviceKeys).toBeDefined();
  expect(homeserver.fallbackKeys).toBeDefined(); // the refusal had held it back

  homeserver.keys = 30;
  await homeserver.run(SYNCS);
  expect(homeserver.keys).toBe(50);
  expect(homeserver.refused).toBe(1);
});
