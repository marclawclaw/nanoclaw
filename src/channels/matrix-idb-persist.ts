/**
 * Persistence layer for the fake-indexeddb-backed Matrix crypto store.
 *
 * matrix-js-sdk's Rust crypto (matrix-sdk-crypto-wasm) stores E2EE keys in
 * IndexedDB. On Node there is no native IndexedDB, so the @beeper adapter falls
 * back to an in-memory store — which forgets which one-time keys it uploaded and
 * causes "One time key ... already exists" 400s and undecryptable messages.
 *
 * We instead load `fake-indexeddb/auto` (a stable in-memory IndexedDB) and make
 * it durable: restoreCryptoStore() loads a SQLite snapshot into IndexedDB BEFORE
 * initRustCrypto runs, and persistCryptoStore() dumps IndexedDB back to SQLite
 * (`<storePath>/crypto-idb.sqlite`) periodically and on shutdown. Olm account,
 * device keys, and Megolm sessions then survive restarts.
 *
 * Adapted from upstream nanoclaw PR #1624 (bitcryptic-gw); logger calls fit this
 * repo's log API. Guarded by matrix-local-patches.test.ts; re-applied by
 * setup/patch-matrix-local.sh.
 */
import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import { log } from '../log.js';

// Minimal IDB type declarations — fake-indexeddb populates globalThis at
// runtime but the project doesn't include DOM lib types.
/* eslint-disable @typescript-eslint/no-explicit-any */
interface IDBFactoryShim {
  open(name: string, version?: number): any;
  databases(): Promise<Array<{ name?: string; version?: number }>>;
}

const idbGlobal = globalThis as unknown as {
  indexedDB?: IDBFactoryShim;
};

const SQLITE_FILE = 'crypto-idb.sqlite';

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

// The rust-crypto store's Olm account lives at core/account. Losing it makes
// initRustCrypto mint a NEW account under the SAME device ID: new identity keys
// replace ours on the server, the server keeps the dead account's one-time keys
// (every later upload 400s "One time key … already exists"), senders encrypt to
// keys we no longer hold, and the cross-signing signature stops matching.
const CRYPTO_DB_SUFFIX = 'matrix-sdk-crypto';
const ACCOUNT_STORE = 'core';
const ACCOUNT_KEY = 'account';

function hasOlmAccount(snapshots: DbSnapshot[]): boolean {
  const crypto = snapshots.find((s) => s.name.endsWith(CRYPTO_DB_SUFFIX));
  return Boolean(crypto?.records.get(ACCOUNT_STORE)?.some((r) => r.key === ACCOUNT_KEY));
}

// Persists are serialized: the 60s timer and the shutdown flush must never
// interleave.
let persistChain: Promise<void> = Promise.resolve();

/**
 * Dump all IndexedDB databases to a SQLite file on disk.
 *
 * Everything is read first, then cleared + written in ONE SQLite transaction,
 * so a process killed mid-persist (SIGTERM from RuntimeMaxSec, OOM abort)
 * leaves the previous snapshot intact. The old code deleted all rows, then
 * re-inserted store by store across awaits — a kill in between left a snapshot
 * without core/account, and the next start silently created a new Olm account.
 */
export function persistCryptoStore(storePath: string): Promise<void> {
  const run = persistChain.then(() => persistCryptoStoreNow(storePath));
  persistChain = run.catch(() => {});
  return run;
}

async function persistCryptoStoreNow(storePath: string): Promise<void> {
  const idb = idbGlobal.indexedDB;
  if (!idb || typeof idb.databases !== 'function') return;

  const databases = await idb.databases();
  if (databases.length === 0) return;

  const snapshots: DbSnapshot[] = [];
  for (const dbInfo of databases) {
    if (!dbInfo.name) continue;
    const db = await openIDB(dbInfo.name, dbInfo.version);
    try {
      const schemas = captureSchemas(db);
      const records = new Map<string, Array<{ key: string; value: string }>>();
      for (const schema of schemas) {
        records.set(schema.name, await readAllRecords(db, schema.name));
      }
      snapshots.push({ name: dbInfo.name, version: dbInfo.version ?? 1, schemas, records });
    } finally {
      db.close();
    }
  }

  if (!hasOlmAccount(snapshots)) {
    log.warn('Matrix crypto store has no Olm account yet — not overwriting the on-disk snapshot');
    return;
  }

  fs.mkdirSync(storePath, { recursive: true });
  const sqlitePath = path.join(storePath, SQLITE_FILE);
  const sqlDb = new Database(sqlitePath);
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

  const insertMeta = sqlDb.prepare('INSERT OR REPLACE INTO idb_meta (db, version, schema) VALUES (?, ?, ?)');
  const insertData = sqlDb.prepare('INSERT OR REPLACE INTO idb_data (db, store, key, value) VALUES (?, ?, ?, ?)');
  const clearData = sqlDb.prepare('DELETE FROM idb_data WHERE db = ?');

  // Synchronous from here on: no await between the DELETE and the last INSERT.
  const writeAll = sqlDb.transaction(() => {
    for (const snap of snapshots) {
      clearData.run(snap.name);
      insertMeta.run(snap.name, snap.version, JSON.stringify(snap.schemas));
      for (const [storeName, records] of snap.records) {
        for (const { key, value } of records) {
          insertData.run(snap.name, storeName, key, value);
        }
      }
    }
  });
  try {
    writeAll();
  } finally {
    sqlDb.close();
  }
  log.debug('Matrix crypto store persisted to disk', {
    sqlitePath,
    databases: databases.length,
  });
}

/**
 * Restore IndexedDB databases from the SQLite file on disk.
 * Must be called before initRustCrypto, after fake-indexeddb is loaded.
 * Returns true if a snapshot was found and restored.
 */
export async function restoreCryptoStore(storePath: string): Promise<boolean> {
  const sqlitePath = path.join(storePath, SQLITE_FILE);
  if (!fs.existsSync(sqlitePath)) return false;

  const idb = idbGlobal.indexedDB;
  if (!idb) return false;

  let sqlDb: InstanceType<typeof Database>;
  try {
    sqlDb = new Database(sqlitePath, { readonly: true });
  } catch (err) {
    log.warn('Failed to open crypto store SQLite file', { err, sqlitePath });
    return false;
  }

  let metaRows: Array<{ db: string; version: number; schema: string }>;
  try {
    metaRows = sqlDb.prepare('SELECT db, version, schema FROM idb_meta').all() as typeof metaRows;
  } catch {
    sqlDb.close();
    return false;
  }

  if (metaRows.length === 0) {
    sqlDb.close();
    return false;
  }

  const account = sqlDb
    .prepare('SELECT 1 FROM idb_data WHERE db LIKE ? AND store = ? AND key = ?')
    .get(`%${CRYPTO_DB_SUFFIX}`, ACCOUNT_STORE, ACCOUNT_KEY);
  if (!account) {
    log.error(
      'Matrix crypto snapshot has NO Olm account — rust-crypto will create a new one under the same device ID; ' +
        'expect "One time key … already exists" and undecryptable messages. Rotate the device.',
      { sqlitePath },
    );
  }

  const dataStmt = sqlDb.prepare('SELECT store, key, value FROM idb_data WHERE db = ?');

  for (const meta of metaRows) {
    const storeSchemas: StoreSchema[] = JSON.parse(meta.schema);
    const rows = dataStmt.all(meta.db) as Array<{
      store: string;
      key: string;
      value: string;
    }>;

    // Group records by store name
    const byStore = new Map<string, Array<{ key: string; value: string }>>();
    for (const row of rows) {
      let arr = byStore.get(row.store);
      if (!arr) {
        arr = [];
        byStore.set(row.store, arr);
      }
      arr.push({ key: row.key, value: row.value });
    }

    // Recreate the database with full schema (stores + indexes)
    const db: any = await new Promise((resolve, reject) => {
      const req = idb.open(meta.db, meta.version);
      req.onupgradeneeded = () => {
        const db = req.result;
        for (const schema of storeSchemas) {
          if (db.objectStoreNames.contains(schema.name)) continue;
          const storeOpts: any = {};
          if (schema.keyPath != null) storeOpts.keyPath = schema.keyPath;
          if (schema.autoIncrement) storeOpts.autoIncrement = true;
          const store = db.createObjectStore(schema.name, storeOpts);
          for (const idx of schema.indexes) {
            store.createIndex(idx.name, idx.keyPath, {
              unique: idx.unique,
              multiEntry: idx.multiEntry,
            });
          }
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });

    // Write records back into each object store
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
    db.close();
  }

  sqlDb.close();
  log.info('Matrix crypto store restored from disk', {
    sqlitePath,
    databases: metaRows.length,
  });
  return true;
}

// --- Helpers ---

/** Capture full schema: stores, keyPaths, indexes. */
function captureSchemas(db: any): StoreSchema[] {
  const storeSchemas: StoreSchema[] = [];
  for (const storeName of db.objectStoreNames) {
    const tx = db.transaction(storeName, 'readonly');
    const store = tx.objectStore(storeName);
    const indexes: IndexInfo[] = [];
    for (const idxName of store.indexNames) {
      const idx = store.index(idxName);
      indexes.push({
        name: idxName,
        keyPath: idx.keyPath,
        unique: idx.unique,
        multiEntry: idx.multiEntry,
      });
    }
    storeSchemas.push({
      name: storeName,
      keyPath: store.keyPath,
      autoIncrement: store.autoIncrement,
      indexes,
    });
  }
  return storeSchemas;
}

function openIDB(name: string, version?: number): Promise<any> {
  return new Promise((resolve, reject) => {
    const req = idbGlobal.indexedDB!.open(name, version);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function readAllRecords(db: any, storeName: string): Promise<Array<{ key: string; value: string }>> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const store = tx.objectStore(storeName);
    const results: Array<{ key: string; value: string }> = [];

    const req = store.openCursor();
    req.onsuccess = () => {
      const cursor = req.result;
      if (cursor) {
        results.push({
          key: String(cursor.key),
          value: JSON.stringify(cursor.value),
        });
        cursor.continue();
      }
    };
    tx.oncomplete = () => resolve(results);
    tx.onerror = () => reject(tx.error);
  });
}
