/**
 * Decrypt Matrix end-to-end encrypted attachments (m.image / m.file / m.video /
 * m.audio in encrypted rooms).
 *
 * An encrypted attachment's content has no plaintext `url`; instead it carries a
 * `file` object (the "EncryptedFile" schema, MSC / spec §"sending encrypted
 * attachments"):
 *
 *   content.file = {
 *     url: "mxc://...",                         // the ciphertext blob
 *     key: { kty:"oct", alg:"A256CTR", k:"<base64url>", ... },  // JWK
 *     iv:  "<base64>",                          // 16-byte AES-CTR initial counter
 *     hashes: { sha256: "<base64>" },           // over the CIPHERTEXT
 *     v: "v2"
 *   }
 *
 * The blob is AES-256-CTR encrypted. To recover the plaintext: download the
 * ciphertext, verify its unpadded-base64 SHA-256 matches `hashes.sha256`, then
 * AES-256-CTR-decrypt with key = base64url(k) and counter = base64(iv).
 *
 * This is what `matrix-encrypt-attachment` does; it isn't a dependency here, so
 * we implement it with Node's `crypto`. No decryption of the ROOM (megolm) is
 * involved — the file key travels in the (already-megolm-decrypted) event
 * content; we only undo the per-file AES layer.
 */
import { createDecipheriv, createHash } from 'crypto';

export interface EncryptedFile {
  url: string;
  /** raw AES-256 key bytes (32) */
  key: Buffer;
  /** AES-CTR initial counter block (16) */
  iv: Buffer;
  /** expected SHA-256 of the ciphertext, unpadded base64 */
  sha256: string | undefined;
}

/** Decode standard OR url-safe base64 (with or without padding). */
function decodeBase64(input: string): Buffer {
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(normalized, 'base64');
}

/**
 * Parse and validate an encrypted `content.file`. Returns null when the content
 * is not an A256CTR encrypted attachment we can handle (caller falls back).
 */
export function encryptedFileInfo(content: unknown): EncryptedFile | null {
  if (!content || typeof content !== 'object') return null;
  const file = (content as Record<string, unknown>).file;
  if (!file || typeof file !== 'object') return null;
  const f = file as Record<string, any>;

  if (typeof f.url !== 'string' || !f.url) return null;
  if (!f.key || typeof f.key !== 'object' || typeof f.key.k !== 'string') return null;
  // Only AES-256-CTR is defined by the spec; refuse anything else rather than
  // guess and hand back garbage.
  if (f.key.alg && f.key.alg !== 'A256CTR') return null;
  if (typeof f.iv !== 'string') return null;

  const key = decodeBase64(f.key.k);
  const iv = decodeBase64(f.iv);
  if (key.length !== 32 || iv.length !== 16) return null;

  const sha256 =
    f.hashes && typeof f.hashes === 'object' && typeof f.hashes.sha256 === 'string'
      ? (f.hashes.sha256 as string)
      : undefined;

  return { url: f.url, key, iv, sha256 };
}

/**
 * Verify (if a hash is present) and AES-256-CTR-decrypt an encrypted attachment
 * blob. Throws on a hash mismatch — a mismatch means the download is corrupt or
 * tampered, so we must not hand it to the agent.
 */
export function decryptMatrixAttachment(ciphertext: Buffer, file: EncryptedFile): Buffer {
  if (file.sha256) {
    const actual = createHash('sha256').update(ciphertext).digest('base64').replace(/=+$/, '');
    const expected = file.sha256.replace(/=+$/, '');
    if (actual !== expected) {
      throw new Error('Matrix: encrypted attachment SHA-256 mismatch — refusing to use it');
    }
  }
  const decipher = createDecipheriv('aes-256-ctr', file.key, file.iv);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}
