/**
 * The bot's access token goes to its homeserver only. Real adapter, as
 * matrix.ts builds it, and a real MatrixClient; only fetch is a stub.
 */
import fs from 'fs';
import { createRequire } from 'module';
import path from 'path';
import { pathToFileURL } from 'url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { log } from '../log.js';
import { wrapWithHomeserverMediaOnly } from './matrix-media-token.js';

vi.mock('../log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));
vi.mock('../env.js', () => ({
  readEnvFile: () => ({
    MATRIX_BASE_URL: 'https://hs.example.org',
    MATRIX_ACCESS_TOKEN: 'bot-token',
    MATRIX_USER_ID: '@bot:example.org',
  }),
}));

/* eslint-disable @typescript-eslint/no-explicit-any -- adapter internals and an untyped transitive dependency */
let wired: any;
let registration: { factory: () => unknown };
vi.mock('./channel-registry.js', () => ({
  registerChannelAdapter: (_name: string, reg: { factory: () => unknown }) => {
    registration = reg;
  },
}));
vi.mock('./chat-sdk-bridge.js', () => ({
  createChatSdkBridge: (opts: { adapter: unknown }) => {
    wired = opts.adapter;
    return { setup: async () => undefined, teardown: async () => undefined };
  },
}));

/** The matrix-js-sdk copy that @beeper/chat-adapter-matrix resolves (a transitive dependency). */
async function loadSdk(): Promise<any> {
  const adapterDir = fs.realpathSync(path.join(__dirname, '../../node_modules/@beeper/chat-adapter-matrix'));
  const sdkPkg = createRequire(path.join(adapterDir, 'package.json')).resolve('matrix-js-sdk/package.json');
  return import(pathToFileURL(path.join(path.dirname(sdkPkg), 'lib/matrix.js')).href);
}

const fetchMock = vi.fn(async (_url: string | URL, _init?: RequestInit) => new Response('bytes'));

/** Download an attachment with this `url` through the adapter matrix.ts hands to the bridge. */
async function download(url: string): Promise<Buffer> {
  await import('./matrix.js');
  registration.factory();
  const sdk = await loadSdk();
  wired.client = sdk.createClient({ baseUrl: 'https://hs.example.org', accessToken: 'bot-token' });
  const content = { msgtype: 'm.image', body: 'x.png', url };
  const { attachments } = wired.parseMessage({
    getRoomId: () => '!room:example.org',
    getContent: () => content,
    getSender: () => '@mallory:example.org',
    getId: () => '$event',
    getTs: () => 0,
    getType: () => 'm.room.message',
    getRelation: () => null,
    getServerAggregatedRelation: () => undefined,
  });
  return attachments[0].fetchData();
}

beforeEach(() => {
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Matrix attachment downloads', () => {
  it.each([
    'https://evil.example/x',
    'http://127.0.0.1:10254/',
    'https://hs.example.org/_matrix/client/v3/account/whoami',
    'MXC://evil.example/x',
    '//evil.example/x',
    'mxc://evil.example/../../x',
    'mxc://evil.example@other.example/x',
  ])('requests nothing for %s', async (url) => {
    await expect(download(url)).rejects.toThrow(/Unable to resolve Matrix attachment download URL/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('still downloads mxc:// media, from the homeserver, with the token', async () => {
    expect((await download('mxc://other.example/abc')).toString()).toBe('bytes');
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toMatch(
      /^https:\/\/hs\.example\.org\/_matrix\/client\/v1\/media\/download\/other\.example\/abc/,
    );
    expect(init?.headers).toEqual({ Authorization: 'Bearer bot-token' });
  });

  it('reports an adapter it cannot protect', () => {
    const adapter = {};
    expect(wrapWithHomeserverMediaOnly(adapter)).toBe(adapter);
    expect(log.error).toHaveBeenCalledOnce();
  });
});
