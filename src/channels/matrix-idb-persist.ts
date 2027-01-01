/**
 * Durable storage for the Matrix adapter's E2EE crypto store.
 *
 * matrix-js-sdk's Rust crypto (matrix-sdk-crypto-wasm) keeps the Olm account,
 * device keys, Megolm sessions and one-time-key bookkeeping in IndexedDB. Node
 * has no IndexedDB, so without help that state lives only in memory: after a
 * restart the bot forgets which one-time keys it uploaded (the homeserver
 * answers re-uploads with "One time key … already exists") and cannot decrypt
 * messages encrypted to its previous keys.
 *
 * matrix.ts loads `fake-indexeddb/auto`, an in-memory IndexedDB the WASM store
 * accepts. This module makes it durable:
 *   - restoreCryptoStore() loads a SQLite snapshot into IndexedDB. It must run
 *     before the adapter calls initRustCrypto.
 *   - persistCryptoStore() brings the snapshot up to date with IndexedDB and
 *     writes only what changed. matrix.ts calls it before each request to the
 *     homeserver, after setup, every minute, and once on teardown.
 *
 * The snapshot is a channel-private file (`<storePath>/crypto-idb.sqlite`), not
 * the central DB: tables `idb_meta(db, version, schema)` and
 * `idb_data(db, store, key, value)`, keys as strings and values as JSON. Every
 * key and value the Rust store writes is a string or JSON-safe, so the
 * encoding round-trips. Changing the file name, the tables or the encoding
 * orphans existing snapshots, which means a new device identity.
 *
 * Based on the approach of nanoclaw PR #1624 (bitcryptic-gw).
 */
import fs from 'fs';
import path from 'path';

import Database from 'better-sqlite3';

import { log } from '../log.js';

// Minimal IndexedDB typings: fake-indexeddb installs the globals at runtime,
// and the host tsconfig doesn't include the DOM lib.
/* eslint-disable @typescript-eslint/no-explicit-any */
interface IDBFactoryShim {
  open(name: string, version?: number): any;
  databases(): Promise<Array<{ name?: string; version?: number }>>;
}

function indexedDBFactory(): IDBFactoryShim | undefined {
  return (globalThis as unknown as { indexedDB?: IDBFactoryShim }).indexedDB;
}

export const CRYPTO_SNAPSHOT_FILE = 'crypto-idb.sqlite';

interface IndexInfo {
  name: string;
  keyPath: string | string[];
  unique: boolean;
  multiEntry: boolean;
}

interface StoreSchema {
  name: string;
  keyPath: string | string[] | null;
  autoIncrement: boolean;
  indexes: IndexInfo[];
}

interface DbSnapshot {
  name: string;
  version: number;
  schemas: StoreSchema[];
  records: Map<string, Array<{ key: string; value: string }>>;
}

// The Rust crypto store keeps the Olm account at core/account. If it is
// missing, initRustCrypto mints a NEW account under the SAME device ID: new
// identity keys replace ours on the server, the server keeps the old account's
// one-time keys (every later upload fails with "One time key … already
// exists"), senders encrypt to keys we no longer hold, and cross-signing stops
// matching.
const CRYPTO_DB_SUFFIX = 'matrix-sdk-crypto';
const ACCOUNT_STORE = 'core';
const ACCOUNT_KEY = 'account';

function hasOlmAccount(snapshots: DbSnapshot[]): boolean {
  const crypto = snapshots.find((s) => s.name.endsWith(CRYPTO_DB_SUFFIX));
  return Boolean(crypto?.records.get(ACCOUNT_STORE)?.some((r) => r.key === ACCOUNT_KEY));
}

// Writes to IndexedDB so far, to tell whether anything changed since the last
// persist. The Olm account is counted apart: every /sync writes it again, newly
// encrypted, even when nothing happened.
const writes = { account: 0, other: 0 };
let watchedPrototype: unknown;
let lastPersist: { idb: IDBFactoryShim; sqlitePath: string; account: number; other: number } | undefined;

function watchWrites(db: any): void {
  if (db.objectStoreNames.length === 0) return;
  const store = db.transaction([db.objectStoreNames[0]], 'readonly').objectStore(db.objectStoreNames[0]);
  const proto = Object.getPrototypeOf(store);
  if (proto === watchedPrototype) return;
  watchedPrototype = proto;
  // Cursors and indexes can write too. Count them when they could.
  for (const method of ['put', 'add', 'delete', 'clear', 'openCursor', 'index']) {
    const original = proto[method];
    proto[method] = function (...args: unknown[]) {
      if (this.transaction.mode !== 'readonly') {
        const isAccount = method === 'put' && this.name === ACCOUNT_STORE && args[1] === ACCOUNT_KEY;
        writes[isAccount ? 'account' : 'other']++;
      }
      return original.apply(this, args);
    };
  }
}

// Persists run one at a time: they must never interleave.
let persistChain: Promise<void> = Promise.resolve();

/**
 * Bring the snapshot file up to date with every IndexedDB database. Returns at
 * once if nothing was written to IndexedDB since the last persist, or, with
 * `skipAccountOnly`, if only the Olm account was. An account that changed alone
 * matters when it has new one-time keys to upload. A used key doesn't change
 * alone: its session is written too.
 *
 * Each database is read in ONE IndexedDB transaction, so the snapshot never
 * mixes two moments, such as an Olm session that has moved on without the room
 * key it carried. The rows that changed are then written in ONE SQLite
 * transaction. A process killed mid-persist (SIGTERM, OOM abort) leaves the
 * previous snapshot intact instead of a partial one without the Olm account.
 * A store that has no Olm account never overwrites the snapshot.
 */
export function persistCryptoStore(storePath: string, opts: { skipAccountOnly?: boolean } = {}): Promise<void> {
  const run = persistChain.then(() => persistCryptoStoreNow(storePath, opts.skipAccountOnly ?? false));
  persistChain = run.catch(() => {});
  return run;
}

async function persistCryptoStoreNow(storePath: string, skipAccountOnly: boolean): Promise<void> {
  const idb = indexedDBFactory();
  if (!idb || typeof idb.databases !== 'function') return;

  const sqlitePath = path.join(storePath, CRYPTO_SNAPSHOT_FILE);
  // Taken before reading: a write counted later may not be in what we read.
  const current = { idb, sqlitePath, ...writes };
  if (
    lastPersist?.idb === idb &&
    lastPersist.sqlitePath === sqlitePath &&
    lastPersist.other === writes.other &&
    (skipAccountOnly || lastPersist.account === writes.account) &&
    fs.existsSync(sqlitePath)
  ) {
    return;
  }

  const databases = await idb.databases();
  if (databases.length === 0) return;

  const snapshots: DbSnapshot[] = [];
  for (const dbInfo of databases) {
    if (!dbInfo.name) continue;
    const db = await openIDB(idb, dbInfo.name, dbInfo.version);
    watchWrites(db);
    try {
      const schemas = captureSchemas(db);
      const records = await readAllRecords(
        db,
        schemas.map((schema) => schema.name),
      );
      snapshots.push({ name: dbInfo.name, version: dbInfo.version ?? 1, schemas, records });
    } finally {
      db.close();
    }
  }

  if (!hasOlmAccount(snapshots)) {
    log.warn('Matrix crypto store has no Olm account yet; not overwriting the snapshot on disk');
    return;
  }

  // The snapshot holds the bot's E2EE keys: owner-only, like .env.
  fs.mkdirSync(storePath, { recursive: true, mode: 0o700 });
  const sqlDb = new Database(sqlitePath);
  try {
    fs.chmodSync(sqlitePath, 0o600);
    sqlDb.pragma('journal_mode = WAL');
    sqlDb.exec(`
      CREATE TABLE IF NOT EXISTS idb_meta (
        db      TEXT NOT NULL PRIMARY KEY,
        version INTEGER NOT NULL,
        schema  TEXT NOT NULL
      )
    `);
    sqlDb.exec(`
      CREATE TABLE IF NOT EXISTS idb_data (
        db    TEXT NOT NULL,
        store TEXT NOT NULL,
        key   TEXT NOT NULL,
        value TEXT NOT NULL,
        PRIMARY KEY (db, store, key)
      )
    `);

    // The WHERE clauses matter: SQLite writes nothing for a row that is the same.
    const putMeta = sqlDb.prepare(`
      INSERT INTO idb_meta (db, version, schema) VALUES (?, ?, ?)
      ON CONFLICT DO UPDATE SET version = excluded.version, schema = excluded.schema
      WHERE version <> excluded.version OR schema <> excluded.schema
    `);
    const putData = sqlDb.prepare(`
      INSERT INTO idb_data (db, store, key, value) VALUES (?, ?, ?, ?)
      ON CONFLICT DO UPDATE SET value = excluded.value WHERE value <> excluded.value
    `);
    const listKeys = sqlDb.prepare('SELECT key FROM idb_data WHERE db = ? AND store = ?').pluck();
    const listStores = sqlDb.prepare('SELECT DISTINCT store FROM idb_data WHERE db = ?').pluck();
    const deleteData = sqlDb.prepare('DELETE FROM idb_data WHERE db = ? AND store = ? AND key = ?');

    // Synchronous from here on: no await between the first write and the last.
    sqlDb.transaction(() => {
      for (const snap of snapshots) {
        putMeta.run(snap.name, snap.version, JSON.stringify(snap.schemas));
        for (const storeName of listStores.all(snap.name) as string[]) {
          const live = new Set(snap.records.get(storeName)?.map((r) => r.key));
          for (const key of listKeys.all(snap.name, storeName) as string[]) {
            if (!live.has(key)) deleteData.run(snap.name, storeName, key);
          }
        }
        for (const [storeName, records] of snap.records) {
          for (const { key, value } of records) {
            putData.run(snap.name, storeName, key, value);
          }
        }
      }
    })();
  } finally {
    sqlDb.close();
  }
  lastPersist = current;
  log.debug('Matrix crypto store persisted to disk', { sqlitePath, databases: snapshots.length });
}

/**
 * Load the snapshot file into IndexedDB. Call it after fake-indexeddb is
 * loaded and before initRustCrypto. Returns true if a snapshot was restored.
 *
 * Does nothing when IndexedDB already holds a database from the snapshot (a
 * setup retry in the same process): the live store is newer than the file.
 * Throws if the snapshot exists but can't be read.
 */
export async function restoreCryptoStore(storePath: string): Promise<boolean> {
  const sqlitePath = path.join(storePath, CRYPTO_SNAPSHOT_FILE);
  if (!fs.existsSync(sqlitePath)) return false;

  const idb = indexedDBFactory();
  if (!idb) return false;

  // A snapshot that exists but can't be read throws: starting without it
  // would mint a new Olm account under the stored device ID.
  const sqlDb = new Database(sqlitePath, { readonly: true });
  try {
    // A file without tables comes from a first persist killed before it
    // wrote anything: there is no snapshot yet.
    const hasTables = sqlDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'idb_meta'").get();
    if (!hasTables) return false;
    const metaRows = sqlDb.prepare('SELECT db, version, schema FROM idb_meta').all() as Array<{
      db: string;
      version: number;
      schema: string;
    }>;
    if (metaRows.length === 0) return false;

    const live = new Set((await idb.databases()).map((d) => d.name));
    if (metaRows.some((m) => live.has(m.db))) {
      log.info('Matrix crypto store already loaded in this process; not restoring the snapshot again', {
        sqlitePath,
      });
      return false;
    }

    const account = sqlDb
      .prepare('SELECT 1 FROM idb_data WHERE db LIKE ? AND store = ? AND key = ?')
      .get(`%${CRYPTO_DB_SUFFIX}`, ACCOUNT_STORE, ACCOUNT_KEY);
    if (!account) {
      log.error(
        'Matrix crypto snapshot has no Olm account: the SDK will create a new one under the same device ID, ' +
          'which breaks decryption ("One time key … already exists"). Log the device out and start with a new one.',
        { sqlitePath },
      );
    }

    const dataStmt = sqlDb.prepare('SELECT store, key, value FROM idb_data WHERE db = ?');
    for (const meta of metaRows) {
      const storeSchemas: StoreSchema[] = JSON.parse(meta.schema);
      const rows = dataStmt.all(meta.db) as Array<{ store: string; key: string; value: string }>;

      const byStore = new Map<string, Array<{ key: string; value: string }>>();
      for (const row of rows) {
        let arr = byStore.get(row.store);
        if (!arr) {
          arr = [];
          byStore.set(row.store, arr);
        }
        arr.push({ key: row.key, value: row.value });
      }

      // Recreate the database with its full schema (stores and indexes).
      const db: any = await new Promise((resolve, reject) => {
        const req = idb.open(meta.db, meta.version);
        req.onupgradeneeded = () => {
          const upgrading = req.result;
          for (const schema of storeSchemas) {
            if (upgrading.objectStoreNames.contains(schema.name)) continue;
            const storeOpts: any = {};
            if (schema.keyPath != null) storeOpts.keyPath = schema.keyPath;
            if (schema.autoIncrement) storeOpts.autoIncrement = true;
            const store = upgrading.createObjectStore(schema.name, storeOpts);
            for (const idx of schema.indexes) {
              store.createIndex(idx.name, idx.keyPath, { unique: idx.unique, multiEntry: idx.multiEntry });
            }
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });

      try {
        for (const [storeName, records] of byStore) {
          if (!db.objectStoreNames.contains(storeName)) continue;
          await new Promise<void>((resolve, reject) => {
            const tx = db.transaction(storeName, 'readwrite');
            const store = tx.objectStore(storeName);
            for (const { key, value } of records) {
              store.put(JSON.parse(value), key);
            }
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
          });
        }
      } finally {
        db.close();
      }
    }

    log.info('Matrix crypto store restored from disk', { sqlitePath, databases: metaRows.length });
    return true;
  } finally {
    sqlDb.close();
  }
}

/** Capture the full schema of a database: stores, key paths, indexes. */
function captureSchemas(db: any): StoreSchema[] {
  const storeSchemas: StoreSchema[] = [];
  for (const storeName of db.objectStoreNames) {
    const tx = db.transaction(storeName, 'readonly');
    const store = tx.objectStore(storeName);
    const indexes: IndexInfo[] = [];
    for (const idxName of store.indexNames) {
      const idx = store.index(idxName);
      indexes.push({ name: idxName, keyPath: idx.keyPath, unique: idx.unique, multiEntry: idx.multiEntry });
    }
    storeSchemas.push({ name: storeName, keyPath: store.keyPath, autoIncrement: store.autoIncrement, indexes });
  }
  return storeSchemas;
}

function openIDB(idb: IDBFactoryShim, name: string, version?: number): Promise<any> {
  return new Promise((resolve, reject) => {
    const req = idb.open(name, version);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** Read every record of the given stores in one transaction. */
function readAllRecords(db: any, storeNames: string[]): Promise<Map<string, Array<{ key: string; value: string }>>> {
  return new Promise((resolve, reject) => {
    const records = new Map<string, Array<{ key: string; value: string }>>();
    if (storeNames.length === 0) return resolve(records);
    const tx = db.transaction(storeNames, 'readonly');
    for (const storeName of storeNames) {
      const results: Array<{ key: string; value: string }> = [];
      records.set(storeName, results);
      const req = tx.objectStore(storeName).openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (cursor) {
          results.push({ key: String(cursor.key), value: JSON.stringify(cursor.value) });
          cursor.continue();
        }
      };
    }
    tx.oncomplete = () => resolve(records);
    tx.onerror = () => reject(tx.error);
  });
}
