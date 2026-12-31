/**
 * Receive Matrix end-to-end encrypted attachments.
 *
 * In an encrypted room a file is uploaded as an AES-256-CTR blob. The event has
 * no `content.url`; it carries `content.file` (EncryptedFile in the client-server
 * spec) with the blob's mxc:// URL, the key (JWK), the counter block and the
 * SHA-256 of the ciphertext. @beeper/chat-adapter-matrix reads `content.url`
 * only, so these attachments never reached the agent.
 *
 * The room's own encryption is not involved: the file key sits in the event
 * content, which matrix-js-sdk has already decrypted.
 */
import { createDecipheriv, createHash } from 'crypto';

import { log } from '../log.js';

export interface EncryptedFile {
  /** mxc:// URL of the ciphertext */
  url: string;
  /** AES-256 key (32 bytes) */
  key: Buffer;
  /** AES-CTR initial counter block (16 bytes) */
  iv: Buffer;
  /** SHA-256 of the ciphertext (32 bytes) */
  sha256: Buffer;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Decode standard or URL-safe base64, padded or not, to exactly `length` bytes. */
function decodeBase64(value: unknown, length: number, field: string): Buffer {
  const bytes = typeof value === 'string' ? Buffer.from(value, 'base64') : null;
  if (bytes?.length !== length) throw new Error(`Matrix: encrypted attachment has an invalid ${field}`);
  return bytes;
}

/**
 * Validate an event's `content.file`. Throws on anything the spec doesn't
 * allow. Messages name the bad field, never its value: they end up in the logs.
 */
export function parseEncryptedFile(file: unknown): EncryptedFile {
  if (!isRecord(file)) throw new Error('Matrix: encrypted attachment has no file info');
  // The spec allows only mxc:// here.
  if (typeof file.url !== 'string' || !file.url.startsWith('mxc://')) {
    throw new Error('Matrix: encrypted attachment URL is not an mxc:// URL');
  }
  const jwk = isRecord(file.key) ? file.key : {};
  if (jwk.alg !== 'A256CTR') throw new Error('Matrix: encrypted attachment algorithm is not A256CTR');
  const hashes = isRecord(file.hashes) ? file.hashes : {};
  return {
    url: file.url,
    key: decodeBase64(jwk.k, 32, 'key'),
    iv: decodeBase64(file.iv, 16, 'iv'),
    // Required: AES-CTR has no integrity of its own, so without the hash the
    // homeserver could alter the file unnoticed.
    sha256: decodeBase64(hashes.sha256, 32, 'sha256 hash'),
  };
}

/** Check the ciphertext against its hash, then decrypt it. Throws on a mismatch. */
export function decryptMatrixAttachment(ciphertext: Buffer, file: EncryptedFile): Buffer {
  if (!createHash('sha256').update(ciphertext).digest().equals(file.sha256)) {
    throw new Error('Matrix: encrypted attachment does not match its SHA-256 hash');
  }
  const decipher = createDecipheriv('aes-256-ctr', file.key, file.iv);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

interface AdapterAttachment {
  fetchData?: () => Promise<Buffer>;
}

/** The private adapter method this module overrides. */
interface AttachmentAdapterInternals {
  extractAttachments(content: Record<string, unknown>): AdapterAttachment[];
}

/**
 * Make the adapter surface encrypted attachments. The adapter's own
 * extractAttachments runs on the blob's URL, so type, name, size and the
 * authenticated download stay its job; only the bytes are decrypted here.
 * Content without `file` goes through unchanged.
 *
 * An invalid or tampered file makes fetchData throw. The bridge logs that and
 * passes the attachment on without data, so the agent still sees that a file
 * was sent.
 */
export function wrapWithEncryptedAttachments<A extends object>(adapter: A): A {
  const internals = adapter as unknown as AttachmentAdapterInternals;
  if (typeof internals.extractAttachments !== 'function') {
    log.warn('Matrix: adapter has no extractAttachments; encrypted attachments are not received');
    return adapter;
  }
  const origExtractAttachments = internals.extractAttachments.bind(adapter);

  internals.extractAttachments = (content) => {
    const { file } = content;
    if (!isRecord(file)) return origExtractAttachments(content);
    return origExtractAttachments({ ...content, url: file.url }).map((attachment) => {
      const download = attachment.fetchData;
      if (!download) return attachment;
      return {
        ...attachment,
        fetchData: async () => {
          const encrypted = parseEncryptedFile(file); // validate before downloading
          return decryptMatrixAttachment(await download(), encrypted);
        },
      };
    });
  };
  return adapter;
}
