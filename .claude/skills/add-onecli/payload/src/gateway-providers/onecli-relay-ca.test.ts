import { X509Certificate } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { RelayCa } from './onecli-relay-ca.js';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-relay-ca-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('RelayCa', () => {
  it('signs a certificate for one host only, and is itself an authority', () => {
    const ca = RelayCa.open(dir, 'test');
    const root = new X509Certificate(ca.certificate);
    expect(root.ca).toBe(true);
    for (const [host, san] of [
      ['api.example.com', 'DNS:api.example.com'],
      ['192.0.2.7', 'IP Address:192.0.2.7'],
    ]) {
      const leaf = new X509Certificate(ca.leaf(host).cert);
      expect(leaf.verify(root.publicKey)).toBe(true);
      expect(leaf.ca).toBe(false);
      expect(leaf.subjectAltName).toBe(san);
      expect(Date.parse(leaf.validTo)).toBeGreaterThan(Date.now());
    }
  });

  it('is the same after a restart, so surviving containers still trust it, and its key is private', () => {
    const first = RelayCa.open(dir, 'test').certificate;
    expect(RelayCa.open(dir, 'test').certificate).toBe(first);
    expect(fs.statSync(path.join(dir, 'onecli', 'relay-ca.pem')).mode & 0o777).toBe(0o600);
  });
});
