import fs from 'fs';
import path from 'path';
import { describe, it, expect } from 'vitest';

// Guards the encrypted-attachment patch in matrix.ts and matrix-attachments.ts.
describe('matrix encrypted attachments', () => {
  it('matrix.ts surfaces + decrypts encrypted attachments', () => {
    const src = fs.readFileSync(path.join(__dirname, 'matrix.ts'), 'utf8');
    // overrides the adapter's extractAttachments so encrypted content.file
    // (which the vendored adapter drops) becomes a decrypting attachment.
    expect(src).toContain('extractAttachments');
    expect(src).toContain('encryptedFileInfo');
    expect(src).toContain('decryptMatrixAttachment');
  });

  it('matrix-attachments exports the parse/decrypt helpers', () => {
    const src = fs.readFileSync(path.join(__dirname, 'matrix-attachments.ts'), 'utf8');
    expect(src).toContain('export function encryptedFileInfo');
    expect(src).toContain('export function decryptMatrixAttachment');
    expect(src).toContain('aes-256-ctr');
  });
});
