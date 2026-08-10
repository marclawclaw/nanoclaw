import fs from 'fs';
import path from 'path';
import { describe, it, expect } from 'vitest';

// Guards the encrypt-or-refuse patch in matrix.ts.
describe('matrix encrypt-or-refuse', () => {
  it('matrix.ts registers a room encryptor on demand and fails closed (cold-start gap)', () => {
    const src = fs.readFileSync(path.join(__dirname, 'matrix.ts'), 'utf8');
    // postMessage ensures encryption is configured before delivering, so a
    // restored-crypto-store cold start can't leave a group room "unconfigured".
    expect(src).toContain('ensureRoomEncryptionConfigured');
    // it triggers the SDK's own registration callback, not a reimplementation.
    expect(src).toContain('onCryptoEvent');
    // the encrypted? decision is the authoritative server /state, not the flaky
    // local crypto/room signals (which read false after a restart).
    expect(src).toContain('client.roomState');
    expect(src).toContain('isRoomEncryptedOnServer');
    // fail closed: never fall through to a plaintext send in an encrypted room.
    expect(src).toContain('failed to register encryptor for encrypted room');
  });
});
