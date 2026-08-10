import fs from 'fs';
import path from 'path';
import { describe, it, expect } from 'vitest';

// Guards the durable crypto store patch in matrix.ts and matrix-idb-persist.ts.
describe('matrix durable crypto store', () => {
  it('matrix.ts wires durable (sqlite-backed) crypto persistence', () => {
    const src = fs.readFileSync(path.join(__dirname, 'matrix.ts'), 'utf8');
    // fake-indexeddb gives the Rust crypto store an IndexedDB on Node;
    // matrix-idb-persist makes it durable across restarts (fixes OTK loss).
    expect(src).toContain("import 'fake-indexeddb/auto';");
    expect(src).toContain('restoreCryptoStore('); // load before initRustCrypto
    expect(src).toContain('persistCryptoStore('); // flush on a timer
  });

  it('matrix-idb-persist exports restore/persist', () => {
    const src = fs.readFileSync(path.join(__dirname, 'matrix-idb-persist.ts'), 'utf8');
    expect(src).toContain('export async function persistCryptoStore');
    expect(src).toContain('export async function restoreCryptoStore');
  });
});
