/**
 * Behaviour tests for the Matrix crypto store snapshot (matrix-idb-persist.ts).
 *
 * Each test gets a fresh fake IndexedDB (a new IDBFactory on globalThis) and a
 * temp directory for the snapshot file. A "restart" is modelled by swapping in
 * an empty IDBFactory and restoring from the file.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

import Database from 'better-sqlite3';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

import { log } from '../log.js';
import { CRYPTO_SNAPSHOT_FILE, persistCryptoStore, restoreCryptoStore } from './matrix-idb-persist.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
const CRYPTO_DB = 'matrix-js-sdk::matrix-sdk-crypto';
const META_DB = 'matrix-js-sdk::matrix-sdk-crypto-meta';

const ACCOUNT = { version: 1, ciphertext: 'account-v1', nonce: 'n1' };
const SESSION_ROW = { session_id: 's1', backed_up_to: -1, pickled: [1, 2, 3] };

let storeDir: string;

function freshIndexedDB(): void {
  (globalThis as any).indexedDB = new IDBFactory();
}

function req<T>(r: any): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

/** Create a database shaped like the Rust crypto store and fill it. */
async function seedCryptoDb(opts: {
  withAccount: boolean;
  extra?: Record<string, unknown>;
  remove?: string[];
}): Promise<void> {
  const open = (globalThis as any).indexedDB.open(CRYPTO_DB, 107);
  open.onupgradeneeded = () => {
    const db = open.result;
    db.createObjectStore('core');
    db.createObjectStore('tracked_users');
    const sessions = db.createObjectStore('inbound_group_sessions3');
    sessions.createIndex('backed_up_to', 'backed_up_to', { unique: false });
  };
  const db: any = await req(open);
  const tx = db.transaction(['core', 'tracked_users', 'inbound_group_sessions3'], 'readwrite');
  if (opts.withAccount) tx.objectStore('core').put(ACCOUNT, 'account');
  tx.objectStore('core').put('DEVICEID', 'device_id');
  tx.objectStore('tracked_users').put(true, '@alice:example.org');
  tx.objectStore('inbound_group_sessions3').put(SESSION_ROW, 'room|s1');
  for (const [key, value] of Object.entries(opts.extra ?? {})) tx.objectStore('core').put(value, key);
  for (const key of opts.remove ?? []) tx.objectStore('core').delete(key);
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();

  const metaOpen = (globalThis as any).indexedDB.open(META_DB, 1);
  metaOpen.onupgradeneeded = () => metaOpen.result.createObjectStore('matrix-sdk-crypto');
  const meta: any = await req(metaOpen);
  const mtx = meta.transaction('matrix-sdk-crypto', 'readwrite');
  mtx.objectStore('matrix-sdk-crypto').put([130, 168, 107], 'store_cipher');
  await new Promise<void>((resolve) => (mtx.oncomplete = () => resolve()));
  meta.close();
}

/** Every record of every database, as plain data. */
async function dumpIndexedDB(): Promise<Record<string, Record<string, Record<string, unknown>>>> {
  const out: Record<string, Record<string, Record<string, unknown>>> = {};
  const idb = (globalThis as any).indexedDB;
  for (const info of await idb.databases()) {
    const db: any = await req(idb.open(info.name));
    out[info.name] = {};
    for (const storeName of Array.from(db.objectStoreNames as string[])) {
      const store = db.transaction(storeName).objectStore(storeName);
      const keys: string[] = await req(store.getAllKeys());
      const values: unknown[] = await req(store.getAll());
      out[info.name][storeName] = Object.fromEntries(keys.map((k, i) => [k, values[i]]));
    }
    db.close();
  }
  return out;
}

beforeEach(() => {
  freshIndexedDB();
  storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'matrix-idb-persist-'));
  vi.clearAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(storeDir, { recursive: true, force: true });
});

describe('matrix crypto store snapshot', () => {
  it('restores every record, store and index after a restart', async () => {
    await seedCryptoDb({ withAccount: true });
    const before = await dumpIndexedDB();
    await persistCryptoStore(storeDir);

    freshIndexedDB(); // restart: the in-memory store is gone
    expect(await restoreCryptoStore(storeDir)).toBe(true);

    expect(await dumpIndexedDB()).toEqual(before);
    const idb = (globalThis as any).indexedDB;
    const versions = Object.fromEntries((await idb.databases()).map((d: any) => [d.name, d.version]));
    expect(versions).toEqual({ [CRYPTO_DB]: 107, [META_DB]: 1 });
    const db: any = await req(idb.open(CRYPTO_DB));
    const index = db
      .transaction('inbound_group_sessions3')
      .objectStore('inbound_group_sessions3')
      .index('backed_up_to');
    expect(await req(index.getAllKeys(-1))).toEqual(['room|s1']);
    db.close();
  });

  it('writes the snapshot readable by the owner only', async () => {
    await seedCryptoDb({ withAccount: true });
    await persistCryptoStore(storeDir);
    expect(fs.statSync(path.join(storeDir, CRYPTO_SNAPSHOT_FILE)).mode & 0o777).toBe(0o600);
  });

  it('reports no snapshot when none was written', async () => {
    expect(await restoreCryptoStore(storeDir)).toBe(false);
    expect(await dumpIndexedDB()).toEqual({});
  });

  it('leaves the previous snapshot intact when a persist is interrupted', async () => {
    await seedCryptoDb({ withAccount: true });
    await persistCryptoStore(storeDir);
    const firstSnapshot = await dumpIndexedDB();

    // New state in memory, then the process dies halfway through writing it.
    await seedCryptoDb({ withAccount: true, extra: { newer: 'state', newer2: 'state', newer3: 'state' } });
    const origPrepare = Database.prototype.prepare;
    vi.spyOn(Database.prototype, 'prepare').mockImplementation(function (this: Database.Database, sql: string) {
      const stmt = origPrepare.call(this, sql);
      if (!sql.includes('INSERT INTO idb_data')) return stmt;
      let calls = 0;
      return new Proxy(stmt, {
        get(target, prop) {
          if (prop !== 'run') return Reflect.get(target, prop);
          return (...args: unknown[]) => {
            if (++calls === 5) throw new Error('killed mid-persist');
            return (target.run as (...a: unknown[]) => unknown)(...args);
          };
        },
      });
    } as typeof Database.prototype.prepare);
    await expect(persistCryptoStore(storeDir)).rejects.toThrow('killed mid-persist');
    vi.restoreAllMocks();

    freshIndexedDB();
    expect(await restoreCryptoStore(storeDir)).toBe(true);
    expect(await dumpIndexedDB()).toEqual(firstSnapshot);
  });

  it('writes only the rows that changed, and nothing when nothing changed', async () => {
    const file = path.join(storeDir, CRYPTO_SNAPSHOT_FILE);
    const extra = { ratchet: 1, used: 'one-time key' };
    await seedCryptoDb({ withAccount: true, extra });
    await persistCryptoStore(storeDir);
    // Log every row SQLite really touches from here on.
    const sql = new Database(file);
    sql.exec(`
      CREATE TABLE touched (what TEXT);
      CREATE TRIGGER i AFTER INSERT ON idb_data BEGIN INSERT INTO touched VALUES ('insert ' || new.key); END;
      CREATE TRIGGER u AFTER UPDATE ON idb_data BEGIN INSERT INTO touched VALUES ('update ' || new.key); END;
      CREATE TRIGGER d AFTER DELETE ON idb_data BEGIN INSERT INTO touched VALUES ('delete ' || old.key); END;
    `);
    sql.close();
    const touched = () => {
      const db = new Database(file);
      const rows = db.prepare('SELECT what FROM touched').pluck().all();
      db.exec('DELETE FROM touched');
      db.close();
      return rows;
    };

    await seedCryptoDb({ withAccount: true, extra }); // the same records, written again
    await persistCryptoStore(storeDir);
    expect(touched()).toEqual([]);

    await seedCryptoDb({ withAccount: true, extra: { ratchet: 2, session: 'new' }, remove: ['used'] });
    await persistCryptoStore(storeDir);
    expect(touched().sort()).toEqual(['delete used', 'insert session', 'update ratchet']);

    // Nothing was written to IndexedDB since: the file isn't even opened.
    const open = vi.spyOn((globalThis as any).indexedDB, 'databases');
    await persistCryptoStore(storeDir);
    expect(open).not.toHaveBeenCalled();
    vi.restoreAllMocks();

    const live = await dumpIndexedDB();
    freshIndexedDB();
    await restoreCryptoStore(storeDir);
    expect(await dumpIndexedDB()).toEqual(live);
  });

  it('can skip a store where only the Olm account changed', async () => {
    const put = async (key: string, value: unknown) => {
      const db: any = await req((globalThis as any).indexedDB.open(CRYPTO_DB));
      await req(db.transaction('core', 'readwrite').objectStore('core').put(value, key));
      db.close();
    };
    const saved = (key: string) => {
      const sql = new Database(path.join(storeDir, CRYPTO_SNAPSHOT_FILE), { readonly: true });
      const value = sql.prepare("SELECT value FROM idb_data WHERE store = 'core' AND key = ?").pluck().get(key);
      sql.close();
      return value && JSON.parse(value as string);
    };
    await seedCryptoDb({ withAccount: true });
    await persistCryptoStore(storeDir, { skipAccountOnly: true }); // the first one always saves
    expect(saved('account')).toEqual(ACCOUNT);

    await put('account', 'v2');
    await persistCryptoStore(storeDir, { skipAccountOnly: true });
    expect(saved('account')).toEqual(ACCOUNT);
    await persistCryptoStore(storeDir);
    expect(saved('account')).toBe('v2');

    await put('account', 'v3');
    await put('session', 'new');
    await persistCryptoStore(storeDir, { skipAccountOnly: true });
    expect([saved('account'), saved('session')]).toEqual(['v3', 'new']);
  });

  it('never mixes two moments of the store', async () => {
    await seedCryptoDb({ withAccount: true, extra: { ratchet: 'before' } });
    await persistCryptoStore(storeDir);
    // While the persist reads, the store moves on: a room key arrives and the
    // session that carried it steps forward.
    const db: any = await req((globalThis as any).indexedDB.open(CRYPTO_DB));
    const proto = Object.getPrototypeOf(db);
    const { transaction } = proto;
    for (let nth = 1, reads = nth; reads >= nth; nth++) {
      const dir = path.join(storeDir, String(nth));
      reads = 0;
      proto.transaction = function (...args: unknown[]) {
        if (this !== db && ++reads === nth) {
          const tx = transaction.call(db, ['core', 'inbound_group_sessions3'], 'readwrite');
          tx.objectStore('core').put(`after ${nth}`, 'ratchet');
          tx.objectStore('inbound_group_sessions3').put(SESSION_ROW, `key ${nth}`);
        }
        return transaction.apply(this, args);
      };
      try {
        await persistCryptoStore(dir);
      } finally {
        proto.transaction = transaction;
      }
      const sql = new Database(path.join(dir, CRYPTO_SNAPSHOT_FILE), { readonly: true });
      const has = (key: string, value = '%') =>
        Boolean(sql.prepare('SELECT 1 FROM idb_data WHERE key = ? AND value LIKE ?').get(key, value));
      if (reads >= nth) expect(has('ratchet', `"after ${nth}"`)).toBe(has(`key ${nth}`));
      sql.close();
    }
    db.close();
  });

  it('keeps persisting after a failed persist', async () => {
    await seedCryptoDb({ withAccount: true });
    vi.spyOn(Database.prototype, 'transaction').mockImplementationOnce(() => {
      throw new Error('disk full');
    });
    await expect(persistCryptoStore(storeDir)).rejects.toThrow('disk full');
    await expect(persistCryptoStore(storeDir)).resolves.toBeUndefined();
    freshIndexedDB();
    expect(await restoreCryptoStore(storeDir)).toBe(true);
  });

  it('never overwrites the snapshot from a store without an Olm account', async () => {
    await seedCryptoDb({ withAccount: true });
    await persistCryptoStore(storeDir);
    const good = await dumpIndexedDB();

    freshIndexedDB();
    await seedCryptoDb({ withAccount: false });
    await persistCryptoStore(storeDir);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('no Olm account'));

    freshIndexedDB();
    await restoreCryptoStore(storeDir);
    expect(await dumpIndexedDB()).toEqual(good);
  });

  it('writes no snapshot at all from a store without an Olm account', async () => {
    await seedCryptoDb({ withAccount: false });
    await persistCryptoStore(storeDir);
    expect(fs.existsSync(path.join(storeDir, CRYPTO_SNAPSHOT_FILE))).toBe(false);
  });

  it('does not overwrite a live store with the snapshot on a second setup in the same process', async () => {
    await seedCryptoDb({ withAccount: true });
    await persistCryptoStore(storeDir);
    await seedCryptoDb({ withAccount: true, extra: { newer: 'state' } });
    const live = await dumpIndexedDB();

    expect(await restoreCryptoStore(storeDir)).toBe(false);
    expect(await dumpIndexedDB()).toEqual(live);
  });

  it('restores a snapshot written in the existing on-disk format', async () => {
    // The exact file layout earlier versions of this code wrote (and that
    // running installs hold): WAL mode, idb_meta + idb_data, keys as strings,
    // values as JSON, the schema as JSON.
    const db = new Database(path.join(storeDir, CRYPTO_SNAPSHOT_FILE));
    db.pragma('journal_mode = WAL');
    db.exec(`
      CREATE TABLE idb_meta (db TEXT NOT NULL PRIMARY KEY, version INTEGER NOT NULL, schema TEXT NOT NULL);
      CREATE TABLE idb_data (db TEXT NOT NULL, store TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
                             PRIMARY KEY (db, store, key));
    `);
    const schema = [
      { name: 'core', keyPath: null, autoIncrement: false, indexes: [] },
      {
        name: 'inbound_group_sessions3',
        keyPath: null,
        autoIncrement: false,
        indexes: [{ name: 'backed_up_to', keyPath: 'backed_up_to', unique: false, multiEntry: false }],
      },
    ];
    db.prepare('INSERT INTO idb_meta VALUES (?, ?, ?)').run(CRYPTO_DB, 107, JSON.stringify(schema));
    db.prepare('INSERT INTO idb_data VALUES (?, ?, ?, ?)').run(CRYPTO_DB, 'core', 'account', JSON.stringify(ACCOUNT));
    db.prepare('INSERT INTO idb_data VALUES (?, ?, ?, ?)').run(
      CRYPTO_DB,
      'inbound_group_sessions3',
      'room|s1',
      JSON.stringify(SESSION_ROW),
    );
    db.close();

    expect(await restoreCryptoStore(storeDir)).toBe(true);
    expect(await dumpIndexedDB()).toEqual({
      [CRYPTO_DB]: { core: { account: ACCOUNT }, inbound_group_sessions3: { 'room|s1': SESSION_ROW } },
    });
    expect(log.error).not.toHaveBeenCalled();
  });

  it('refuses to start from a snapshot file it cannot read', async () => {
    fs.writeFileSync(path.join(storeDir, CRYPTO_SNAPSHOT_FILE), 'not a database');
    await expect(restoreCryptoStore(storeDir)).rejects.toThrow();
    expect(await dumpIndexedDB()).toEqual({});
  });

  it('treats a snapshot file without tables as no snapshot', async () => {
    new Database(path.join(storeDir, CRYPTO_SNAPSHOT_FILE)).close();
    expect(await restoreCryptoStore(storeDir)).toBe(false);
  });

  it('flags a snapshot that lacks the Olm account', async () => {
    const db = new Database(path.join(storeDir, CRYPTO_SNAPSHOT_FILE));
    db.exec(`
      CREATE TABLE idb_meta (db TEXT NOT NULL PRIMARY KEY, version INTEGER NOT NULL, schema TEXT NOT NULL);
      CREATE TABLE idb_data (db TEXT NOT NULL, store TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
                             PRIMARY KEY (db, store, key));
    `);
    db.prepare('INSERT INTO idb_meta VALUES (?, ?, ?)').run(
      CRYPTO_DB,
      107,
      JSON.stringify([{ name: 'core', keyPath: null, autoIncrement: false, indexes: [] }]),
    );
    db.close();

    await restoreCryptoStore(storeDir);
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('no Olm account'), expect.anything());
  });
});
