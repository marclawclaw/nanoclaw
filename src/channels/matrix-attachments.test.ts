import { describe, it, expect } from 'vitest';
import { createCipheriv, createHash, randomBytes } from 'crypto';

import { encryptedFileInfo, decryptMatrixAttachment } from './matrix-attachments.js';

// Build an encrypted m.image content the way a Matrix client does: AES-256-CTR
// over the plaintext, key as a JWK (base64url, unpadded), iv as base64, and the
// hash over the CIPHERTEXT.
function makeEncryptedContent(plaintext: Buffer) {
  const key = randomBytes(32);
  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-256-ctr', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const sha256 = createHash('sha256').update(ciphertext).digest('base64').replace(/=+$/, '');
  const content = {
    msgtype: 'm.image',
    body: 'image.png',
    info: { mimetype: 'image/png', size: plaintext.length, w: 10, h: 10 },
    file: {
      v: 'v2',
      url: 'mxc://matrix.org/abc123',
      key: {
        kty: 'oct',
        alg: 'A256CTR',
        ext: true,
        k: key.toString('base64url').replace(/=+$/, ''),
        key_ops: ['encrypt', 'decrypt'],
      },
      iv: iv.toString('base64'),
      hashes: { sha256 },
    },
  };
  return { content, ciphertext };
}

describe('matrix-attachments', () => {
  it('round-trips an encrypted attachment (parse + decrypt)', () => {
    const plaintext = Buffer.from('the quick brown fox '.repeat(50));
    const { content, ciphertext } = makeEncryptedContent(plaintext);

    const info = encryptedFileInfo(content);
    expect(info).not.toBeNull();
    expect(info!.url).toBe('mxc://matrix.org/abc123');
    expect(info!.key).toHaveLength(32);
    expect(info!.iv).toHaveLength(16);

    const decrypted = decryptMatrixAttachment(ciphertext, info!);
    expect(decrypted.equals(plaintext)).toBe(true);
  });

  it('throws on a ciphertext hash mismatch (tampered/corrupt download)', () => {
    const { content, ciphertext } = makeEncryptedContent(Buffer.from('secret'));
    const info = encryptedFileInfo(content)!;
    const tampered = Buffer.from(ciphertext);
    tampered[0] ^= 0xff;
    expect(() => decryptMatrixAttachment(tampered, info)).toThrow(/SHA-256 mismatch/);
  });

  it('returns null for a plaintext (unencrypted) attachment', () => {
    const content = { msgtype: 'm.image', url: 'mxc://matrix.org/plain', info: {} };
    expect(encryptedFileInfo(content)).toBeNull();
  });

  it('returns null for a non-A256CTR algorithm', () => {
    const { content } = makeEncryptedContent(Buffer.from('x'));
    (content.file.key as any).alg = 'A128CBC';
    expect(encryptedFileInfo(content)).toBeNull();
  });

  it('returns null when key/iv are the wrong size', () => {
    const { content } = makeEncryptedContent(Buffer.from('x'));
    content.file.key.k = Buffer.from('short').toString('base64url');
    expect(encryptedFileInfo(content)).toBeNull();
  });

  it('decrypts even when hashes are absent (hash is optional)', () => {
    const plaintext = Buffer.from('no-hash payload');
    const { content, ciphertext } = makeEncryptedContent(plaintext);
    delete (content.file as any).hashes;
    const info = encryptedFileInfo(content)!;
    expect(info.sha256).toBeUndefined();
    expect(decryptMatrixAttachment(ciphertext, info).equals(plaintext)).toBe(true);
  });
});
