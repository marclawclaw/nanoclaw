/**
 * Encrypt the files the bot sends into end-to-end encrypted rooms.
 *
 * @beeper/chat-adapter-matrix uploads every file as it is and links it with
 * `content.url`. In an encrypted room only that link is encrypted, so the
 * homeserver stores the file itself, its name and its type in the clear. The
 * spec has clients encrypt the file first (AES-256-CTR, a new key per file) and
 * put the key, counter and hash in `content.file` of the encrypted event.
 *
 * The adapter builds a message's contents (toRoomMessageContents) without
 * knowing the room, so the send runs in an async scope that marks it as going to
 * an encrypted room.
 */
import { AsyncLocalStorage } from 'async_hooks';
import { createCipheriv, createHash, randomBytes } from 'crypto';

interface Upload {
  data: Blob | ArrayBuffer | Uint8Array;
  fileName: string;
  info?: Record<string, unknown>;
  msgtype: string;
}

type RoomMessageContent = Record<string, unknown>;

interface EncryptedFile {
  v: 'v2';
  url: string;
  key: { kty: 'oct'; alg: 'A256CTR'; ext: true; key_ops: string[]; k: string };
  iv: string;
  hashes: { sha256: string };
}

interface UploadAdapterInternals {
  toRoomMessageContents(message: unknown): Promise<RoomMessageContent[]>;
  collectUploads(message: unknown, attachments: unknown[]): Promise<Upload[]>;
  requireClient(): {
    uploadContent(data: Uint8Array, opts: { type: string; includeFilename: boolean }): Promise<{ content_uri: string }>;
  };
}

function base64(bytes: Buffer): string {
  return bytes.toString('base64').replace(/=+$/, '');
}

export function encryptMatrixFile(plaintext: Uint8Array): { ciphertext: Buffer; file: Omit<EncryptedFile, 'url'> } {
  const key = randomBytes(32);
  // The low 64 bits are the block counter: clients differ on whether it carries over.
  const iv = Buffer.concat([randomBytes(8), Buffer.alloc(8)]);
  const cipher = createCipheriv('aes-256-ctr', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return {
    ciphertext,
    file: {
      v: 'v2',
      key: { kty: 'oct', alg: 'A256CTR', ext: true, key_ops: ['encrypt', 'decrypt'], k: key.toString('base64url') },
      iv: base64(iv),
      hashes: { sha256: base64(createHash('sha256').update(ciphertext).digest()) },
    },
  };
}

async function toBytes(data: Upload['data']): Promise<Uint8Array> {
  if (data instanceof Uint8Array) return data;
  return new Uint8Array(data instanceof Blob ? await data.arrayBuffer() : data);
}

export function carriesFiles(message: unknown): boolean {
  if (typeof message !== 'object' || message === null) return false;
  const { files, attachments } = message as { files?: unknown; attachments?: unknown };
  return [files, attachments].some((list) => Array.isArray(list) && list.length > 0);
}

export function hookEncryptedUploads(adapter: object): (<T>(send: () => Promise<T>) => Promise<T>) | null {
  const internals = adapter as UploadAdapterInternals;
  if (
    typeof internals.toRoomMessageContents !== 'function' ||
    typeof internals.collectUploads !== 'function' ||
    typeof internals.requireClient !== 'function'
  ) {
    return null;
  }
  const origContents = internals.toRoomMessageContents.bind(adapter);
  const origCollect = internals.collectUploads.bind(adapter);
  const scope = new AsyncLocalStorage<Upload[]>();

  internals.collectUploads = async (message, attachments) => {
    const uploads = await origCollect(message, attachments);
    const held = scope.getStore();
    if (!held) return uploads;
    held.push(...uploads);
    return [];
  };

  internals.toRoomMessageContents = async (message) => {
    const contents = await origContents(message);
    const held = scope.getStore() ?? [];
    const encrypted = await Promise.all(
      held.map(async ({ data, fileName, info, msgtype }) => {
        const { ciphertext, file } = encryptMatrixFile(await toBytes(data));
        const { content_uri } = await internals
          .requireClient()
          .uploadContent(ciphertext, { type: 'application/octet-stream', includeFilename: false });
        return { body: fileName, msgtype, info, file: { ...file, url: content_uri } };
      }),
    );
    return [...contents, ...encrypted];
  };

  return (send) => scope.run([], send);
}
