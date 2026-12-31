import { createCipheriv, createHash, randomBytes } from 'crypto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { log } from '../log.js';
import type { ChannelSetup, InboundMessage } from './adapter.js';
import { createChatSdkBridge } from './chat-sdk-bridge.js';
import './matrix.js';
import { decryptMatrixAttachment, parseEncryptedFile, wrapWithEncryptedAttachments } from './matrix-attachments.js';

vi.mock('../webhook-server.js', () => ({ registerWebhookAdapter: vi.fn() }));
vi.mock('../log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

/* eslint-disable @typescript-eslint/no-explicit-any -- malformed events and adapter internals */

const wiring = vi.hoisted(() => ({ factory: (): unknown => undefined, adapter: undefined as any }));
vi.mock('../env.js', () => ({
  readEnvFile: () => ({
    MATRIX_BASE_URL: 'https://hs.example.org',
    MATRIX_ACCESS_TOKEN: 'bot-token',
    MATRIX_USER_ID: '@bot:example.org',
  }),
}));
vi.mock('./channel-registry.js', () => ({
  registerChannelAdapter: (_name: string, reg: { factory: () => unknown }) => {
    wiring.factory = reg.factory;
  },
}));
vi.mock('./chat-sdk-bridge.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./chat-sdk-bridge.js')>();
  return {
    ...actual,
    createChatSdkBridge: (opts: Parameters<typeof actual.createChatSdkBridge>[0]) => {
      wiring.adapter = opts.adapter;
      return actual.createChatSdkBridge(opts);
    },
  };
});

const PLAINTEXT = Buffer.from('the quick brown fox '.repeat(50));

function encryptedImage(plaintext = PLAINTEXT): { content: any; ciphertext: Buffer } {
  const key = randomBytes(32);
  const iv = Buffer.concat([randomBytes(8), Buffer.alloc(8)]);
  const cipher = createCipheriv('aes-256-ctr', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const unpadded = (b: Buffer) => b.toString('base64').replace(/=+$/, '');
  return {
    ciphertext,
    content: {
      msgtype: 'm.image',
      body: 'photo.png',
      info: { mimetype: 'image/png', size: plaintext.length, w: 10, h: 20 },
      file: {
        v: 'v2',
        url: 'mxc://example.org/cipher',
        key: { kty: 'oct', alg: 'A256CTR', ext: true, k: key.toString('base64url'), key_ops: ['encrypt', 'decrypt'] },
        iv: unpadded(iv),
        hashes: { sha256: unpadded(createHash('sha256').update(ciphertext).digest()) },
      },
    },
  };
}

/** The adapter as matrix.ts builds it. */
function makeAdapter(): any {
  wiring.factory();
  const { adapter } = wiring;
  adapter.client = {
    getAccessToken: () => 'bot-token',
    getRoom: () => null,
    mxcUrlToHttp: (url: string) => url.replace('mxc://', 'https://hs.example.org/_matrix/client/v1/media/download/'),
  };
  return adapter;
}

function rawEvent(content: unknown): any {
  return {
    getRoomId: () => '!room:example.org',
    getContent: () => content,
    getSender: () => '@alice:example.org',
    getId: () => '$event',
    getTs: () => 1767225600000,
    getType: () => 'm.room.message',
    getRelation: () => null,
    getServerAggregatedRelation: () => undefined,
    threadRootId: undefined,
  };
}

const fetchMock = vi.fn();
const serve = (body: Buffer) => fetchMock.mockImplementation(async () => new Response(new Uint8Array(body)));

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('parseEncryptedFile / decryptMatrixAttachment', () => {
  it('decrypts what a client encrypted', () => {
    const { content, ciphertext } = encryptedImage();
    expect(decryptMatrixAttachment(ciphertext, parseEncryptedFile(content.file))).toEqual(PLAINTEXT);
  });

  it('decrypts a fixed vector', () => {
    // NIST SP 800-38A F.5.5 (CTR-AES256.Encrypt), first block.
    const file = {
      url: 'mxc://example.org/nist',
      key: Buffer.from('603deb1015ca71be2b73aef0857d77811f352c073b6108d72d9810a30914dff4', 'hex'),
      iv: Buffer.from('f0f1f2f3f4f5f6f7f8f9fafbfcfdfeff', 'hex'),
    };
    const ciphertext = Buffer.from('601ec313775789a5b7a7f504bbf3d228', 'hex');
    const sha256 = createHash('sha256').update(ciphertext).digest();
    expect(decryptMatrixAttachment(ciphertext, { ...file, sha256 }).toString('hex')).toBe(
      '6bc1bee22e409f96e93d7e117393172a',
    );
  });

  it('refuses tampered ciphertext', () => {
    const { content, ciphertext } = encryptedImage();
    ciphertext[0] ^= 0xff;
    expect(() => decryptMatrixAttachment(ciphertext, parseEncryptedFile(content.file))).toThrow(/SHA-256/);
  });

  it.each<[string, (file: any) => void, RegExp]>([
    ['another algorithm', (f) => (f.key.alg = 'A128CBC'), /A256CTR/],
    ['no algorithm', (f) => delete f.key.alg, /A256CTR/],
    ['no key', (f) => delete f.key, /A256CTR/],
    ['a short key', (f) => (f.key.k = 'c2hvcnQ'), /invalid key/],
    ['a short iv', (f) => (f.iv = 'c2hvcnQ'), /invalid iv/],
    ['no hash', (f) => delete f.hashes, /invalid sha256 hash/],
    ['a truncated hash', (f) => (f.hashes.sha256 = 'c2hvcnQ'), /invalid sha256 hash/],
    ['an https URL', (f) => (f.url = 'https://evil.example/x'), /mxc/],
  ])('refuses %s', (_name, mutate, error) => {
    const { content } = encryptedImage();
    mutate(content.file);
    expect(() => parseEncryptedFile(content.file)).toThrow(error);
  });

  it('keeps a malformed key out of the error, which reaches the logs', () => {
    const { content } = encryptedImage();
    content.file.key.k += 'AAAA';
    expect(() => parseEncryptedFile(content.file)).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining(content.file.key.k) }),
    );
  });
});

describe('wrapWithEncryptedAttachments', () => {
  it('surfaces an encrypted image with its metadata and decrypted bytes', async () => {
    const { content, ciphertext } = encryptedImage();
    serve(ciphertext);

    const { attachments } = makeAdapter().parseMessage(rawEvent(content));

    expect(attachments).toHaveLength(1);
    expect(attachments[0]).toMatchObject({
      type: 'image',
      name: 'photo.png',
      mimeType: 'image/png',
      size: PLAINTEXT.length,
      width: 10,
      height: 20,
    });
    expect(await attachments[0].fetchData()).toEqual(PLAINTEXT);
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      'https://hs.example.org/_matrix/client/v1/media/download/example.org/cipher',
      { headers: { Authorization: 'Bearer bot-token' } },
    );
  });

  it('names a captioned file after its filename, not its caption', () => {
    const { content } = encryptedImage();
    const caption = 'does this look right? '.repeat(20);
    const { text, attachments } = makeAdapter().parseMessage(
      rawEvent({ ...content, body: caption, filename: 'IMG_1.png' }),
    );
    expect(attachments[0].name).toBe('IMG_1.png');
    expect(text.trim()).toBe(caption.trim());
  });

  it('leaves plaintext attachments and text messages to the adapter', async () => {
    serve(PLAINTEXT);
    const adapter = makeAdapter();
    const image = { msgtype: 'm.image', body: 'photo.png', url: 'mxc://example.org/plain' };

    const { attachments } = adapter.parseMessage(rawEvent(image));
    expect(attachments).toHaveLength(1);
    expect(await attachments[0].fetchData()).toEqual(PLAINTEXT);
    expect(adapter.parseMessage(rawEvent({ msgtype: 'm.text', body: 'hi' })).attachments).toEqual([]);
  });

  it('does not download a file whose URL is not mxc://', async () => {
    const { content } = encryptedImage();
    content.file.url = 'https://evil.example/x';

    const { attachments } = makeAdapter().parseMessage(rawEvent(content));
    await expect(attachments[0].fetchData()).rejects.toThrow(/mxc/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('leaves an adapter without extractAttachments unchanged', () => {
    const adapter = {};
    expect(wrapWithEncryptedAttachments(adapter)).toBe(adapter);
    expect(adapter).toEqual({});
    expect(log.warn).toHaveBeenCalledOnce();
  });
});

describe('through the Chat SDK bridge', () => {
  beforeEach(async () => {
    const { initTestDb } = await import('../db/connection.js');
    const { runMigrations } = await import('../db/migrations/index.js');
    await runMigrations(await initTestDb());
  });
  afterEach(async () => {
    const { closeDb } = await import('../db/connection.js');
    await closeDb();
  });

  async function receive(content: unknown): Promise<any[]> {
    const adapter = makeAdapter();
    let chat: any;
    adapter.initialize = async (c: unknown) => {
      chat = c;
    };
    const received: InboundMessage[] = [];
    const host: ChannelSetup = {
      onInbound: (_platformId, _threadId, message) => {
        received.push(message);
      },
      onInboundEvent: () => {},
      onMetadata: () => {},
      onAction: () => {},
    };
    await createChatSdkBridge({ adapter, concurrency: 'concurrent', supportsThreads: false }).setup(host);
    const message = adapter.parseMessage(rawEvent(content));
    await chat.processMessage(adapter, message.threadId, message);
    expect(received).toHaveLength(1);
    return (received[0].content as any).attachments;
  }

  it('hands the host the decrypted bytes as base64 data, with the file name', async () => {
    const { content, ciphertext } = encryptedImage();
    serve(ciphertext);
    expect(await receive(content)).toEqual([
      expect.objectContaining({ type: 'image', name: 'photo.png', data: PLAINTEXT.toString('base64') }),
    ]);
  });

  it('passes a tampered file on without data and logs no key material', async () => {
    const { content, ciphertext } = encryptedImage();
    ciphertext[0] ^= 0xff;
    serve(ciphertext);

    const [attachment] = await receive(content);
    expect(attachment).toMatchObject({ type: 'image', name: 'photo.png' });
    expect(attachment.data).toBeUndefined();

    const calls = vi.mocked(log.warn).mock.calls;
    expect(calls).toHaveLength(1);
    const err = calls[0][1]?.err as Error;
    expect(err.message).toMatch(/SHA-256/);
    expect(`${err.message} ${err.stack}`).not.toContain(content.file.key.k);
  });
});
