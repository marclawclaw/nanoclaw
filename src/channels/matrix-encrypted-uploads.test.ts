import { createDecipheriv, createHash } from 'crypto';

import { createMatrixAdapter } from '@beeper/chat-adapter-matrix';
import { describe, expect, it, vi } from 'vitest';

import { wrapWithEncryptOrRefuse } from './matrix-encrypt-or-refuse.js';

vi.mock('../log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

/* eslint-disable @typescript-eslint/no-explicit-any -- adapter internals and event contents */

const SECRET = '!secret:example.org';
const PUBLIC = '!public:example.org';
const PLAINTEXT = Buffer.from('quarterly numbers '.repeat(40));
const tid = (roomID: string): string => `matrix:${encodeURIComponent(roomID)}`;

function bot(uploadContent?: () => Promise<never>) {
  const uploads: Array<{ data: any; opts: any }> = [];
  const events: Array<{ roomID: string; content: any }> = [];
  const room = (roomID: string) => ({
    roomId: roomID,
    hasEncryptionStateEvent: () => roomID === SECRET,
    getJoinedMemberCount: () => 2,
    getEncryptionTargetMembers: async () => [{ userId: '@bot:example.org' }, { userId: '@alice:example.org' }],
    loadMembersIfNeeded: async () => true,
    clearLoadedMembersIfNeeded: async () => undefined,
    findEventById: () => undefined,
  });
  const adapter = createMatrixAdapter({
    baseURL: 'https://hs.example.org',
    auth: { type: 'accessToken', accessToken: 'token', userID: '@bot:example.org' },
  }) as any;
  adapter.client = {
    getRoom: room,
    getUserId: () => '@bot:example.org',
    getCrypto: () => ({ isEncryptionEnabledInRoom: async () => false, roomEncryptors: { [SECRET]: {} } }),
    getStateEvent: async () => {
      throw Object.assign(new Error('not found'), { errcode: 'M_NOT_FOUND' });
    },
    uploadContent:
      uploadContent ??
      (async (data: unknown, opts: unknown) => {
        uploads.push({ data, opts });
        return { content_uri: `mxc://example.org/${uploads.length}` };
      }),
    sendEvent: async (roomID: string, _type: string, content: unknown) => {
      events.push({ roomID, content });
      return { event_id: `$${events.length}` };
    },
  };
  return { adapter, uploads, events };
}

function decrypt(ciphertext: Buffer, file: any): Buffer {
  const hash = createHash('sha256').update(ciphertext).digest('base64').replace(/=+$/, '');
  expect(file.hashes.sha256).toBe(hash);
  const d = createDecipheriv('aes-256-ctr', Buffer.from(file.key.k, 'base64url'), Buffer.from(file.iv, 'base64'));
  return Buffer.concat([d.update(ciphertext), d.final()]);
}

const report = { data: PLAINTEXT, filename: 'report.pdf', mimeType: 'application/pdf' };

describe('files sent to an encrypted room', () => {
  it('uploads ciphertext only, and puts the key, name and type in the event', async () => {
    const { adapter, uploads, events } = bot();
    await wrapWithEncryptOrRefuse(adapter).postMessage(tid(SECRET), { markdown: 'here you go', files: [report] });

    expect(uploads).toHaveLength(1);
    expect(Buffer.from(uploads[0].data).includes('quarterly')).toBe(false);
    expect(uploads[0].opts).toEqual({ type: 'application/octet-stream', includeFilename: false });

    expect(events.map((e) => e.roomID)).toEqual([SECRET, SECRET]);
    expect(events[0].content.body).toBe('here you go');
    const { content } = events[1];
    expect(content).toMatchObject({
      msgtype: 'm.file',
      body: 'report.pdf',
      info: { mimetype: 'application/pdf', size: PLAINTEXT.length },
      file: { v: 'v2', url: 'mxc://example.org/1', key: { kty: 'oct', alg: 'A256CTR' } },
    });
    expect(content).not.toHaveProperty('url');
    expect(decrypt(uploads[0].data, content.file)).toEqual(PLAINTEXT);
  });

  it('encrypts every file with its own key, whatever type its data has', async () => {
    const { adapter, uploads, events } = bot();
    const arrayBuffer = new Uint8Array(PLAINTEXT).buffer;
    await wrapWithEncryptOrRefuse(adapter).postMessage(tid(SECRET), {
      markdown: '',
      files: [
        { data: arrayBuffer, filename: 'a.bin' },
        { data: new Blob([arrayBuffer]), filename: 'b.bin' },
      ],
      attachments: [{ type: 'image', name: 'c.png', mimeType: 'image/png', fetchData: async () => PLAINTEXT }],
    });

    expect(events.map((e) => e.content.body)).toEqual(['a.bin', 'b.bin', 'c.png']);
    expect(events[2].content.msgtype).toBe('m.image');
    for (const { content } of events) {
      const upload = uploads[Number(content.file.url.split('/').pop()) - 1];
      expect(decrypt(upload.data, content.file)).toEqual(PLAINTEXT);
    }
    expect(new Set(events.map((e) => e.content.file.key.k)).size).toBe(3);
  });

  it('encrypts a message that has attachments but no files', async () => {
    const { adapter, uploads, events } = bot();
    await wrapWithEncryptOrRefuse(adapter).postMessage(tid(SECRET), {
      markdown: '',
      attachments: [{ type: 'file', name: 'a.txt', data: PLAINTEXT }],
    });
    expect(decrypt(uploads[0].data, events[0].content.file)).toEqual(PLAINTEXT);
  });

  it('sends nothing when the upload fails', async () => {
    const { adapter, events } = bot(async () => {
      throw new Error('M_TOO_LARGE');
    });
    const send = wrapWithEncryptOrRefuse(adapter).postMessage(tid(SECRET), { markdown: 'hi', files: [report] });
    await expect(send).rejects.toThrow('M_TOO_LARGE');
    expect(events).toEqual([]);
  });

  it('refuses files, but still sends text, when the adapter cannot be hooked', async () => {
    const { adapter, uploads, events } = bot();
    adapter.collectUploads = undefined;
    adapter.toRoomMessageContents = async (m: any) => [{ msgtype: 'm.text', body: m.markdown }];
    const guarded = wrapWithEncryptOrRefuse(adapter);
    await expect(guarded.postMessage(tid(SECRET), { markdown: 'hi', files: [report] })).rejects.toThrow(
      /refusing to send.*cannot encrypt its files/,
    );
    expect([uploads, events]).toEqual([[], []]);
    await guarded.postMessage(tid(SECRET), { markdown: 'hi' });
    expect(events).toHaveLength(1);
  });
});

describe('files sent to an unencrypted room', () => {
  it('go out as before, also while an encrypted send is running', async () => {
    const { adapter, uploads, events } = bot();
    const guarded = wrapWithEncryptOrRefuse(adapter);
    await Promise.all([
      guarded.postMessage(tid(SECRET), { markdown: '', files: [report] }),
      guarded.postMessage(tid(PUBLIC), { markdown: '', files: [report] }),
    ]);

    const publicEvent = events.find((e) => e.roomID === PUBLIC)!.content;
    expect(publicEvent.file).toBeUndefined();
    const upload = uploads[Number(publicEvent.url.split('/').pop()) - 1];
    expect(Buffer.from(await new Response(upload.data).arrayBuffer())).toEqual(PLAINTEXT);
    expect(upload.opts).toEqual({ name: 'report.pdf', type: 'application/pdf' });
    expect(events.find((e) => e.roomID === SECRET)!.content.file).toBeDefined();
  });
});
