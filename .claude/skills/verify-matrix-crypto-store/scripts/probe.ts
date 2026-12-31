/**
 * Watches the real persistCryptoStore / restoreCryptoStore
 * (src/channels/matrix-idb-persist.ts) do their work on a small store shaped
 * like the Rust one, and reports four facts the model needs:
 *
 *   AtomicWrite        a kill between any two SQLite statements leaves the old
 *                      or the new snapshot, never something in between
 *   ReadsAtOnce        a persist sees every store at the same moment
 *   AccountReadFirst   a key that moves from the account to a session while a
 *                      persist is reading is in the snapshot at least once
 *   OnePersistAtATime  a second persist starts only after the first is done
 */
import fs from 'fs';
import { createRequire } from 'module';
import os from 'os';
import path from 'path';
import { isDeepStrictEqual } from 'util';
import { pathToFileURL } from 'url';

/* eslint-disable @typescript-eslint/no-explicit-any */
const CRYPTO_DB = 'matrix-js-sdk::matrix-sdk-crypto';
const STORES = ['core', 'inbound_group_sessions3', 'olm_hashes', 'session', 'tracked_users'];

export interface PersistFacts {
  AtomicWrite: boolean;
  ReadsAtOnce: boolean;
  AccountReadFirst: boolean;
  OnePersistAtATime: boolean;
}

const done = (r: any) =>
  new Promise<any>((resolve, reject) => {
    r.onsuccess = r.oncomplete = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });

export async function probePersist(repo: string): Promise<PersistFacts> {
  const require = createRequire(path.join(repo, 'package.json'));
  await import(pathToFileURL(require.resolve('fake-indexeddb/auto')).href);
  const Database = require('better-sqlite3');
  const { persistCryptoStore, restoreCryptoStore } = await import(
    pathToFileURL(path.join(repo, 'src/channels/matrix-idb-persist.ts')).href
  );
  const g = globalThis as any;
  const IDBFactory = g.IDBFactory;
  const restart = () => (g.indexedDB = new IDBFactory());
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'matrix-crypto-probe-'));
  const newDir = () => fs.mkdtempSync(path.join(scratch, 's-'));

  async function open(): Promise<any> {
    const r = g.indexedDB.open(CRYPTO_DB, 1);
    r.onupgradeneeded = () => STORES.forEach((s) => r.result.createObjectStore(s));
    return done(r);
  }
  async function put(rows: Array<[store: string, key: string, value: unknown]>): Promise<void> {
    const db = await open();
    const tx = db.transaction(STORES, 'readwrite');
    for (const [store, key, value] of rows) tx.objectStore(store).put(value, key);
    await done(tx);
    db.close();
  }
  async function dump(): Promise<Record<string, Record<string, any>>> {
    if ((await g.indexedDB.databases()).length === 0) return {};
    const db = await open();
    const out: Record<string, Record<string, any>> = {};
    for (const s of STORES) {
      const store = db.transaction(s).objectStore(s);
      const [keys, values] = [await done(store.getAllKeys()), await done(store.getAll())];
      out[s] = Object.fromEntries(keys.map((k: string, i: number) => [k, values[i]]));
    }
    db.close();
    return out;
  }
  async function onDisk(dir: string): Promise<Record<string, Record<string, any>>> {
    restart();
    await restoreCryptoStore(dir);
    return dump();
  }
  const seed = (version: number) =>
    put([
      ['core', 'account', { version, keys: ['k0'] }],
      ['session', 's', { version }],
      ['tracked_users', 'u', { version }],
    ]);

  /** Persist into `dir`; copy the directory around every SQLite statement, which is what a kill there leaves. */
  async function killPoints(dir: string): Promise<string[]> {
    const copies: string[] = [];
    const copy = () => {
      const to = newDir();
      if (fs.existsSync(dir)) fs.cpSync(dir, to, { recursive: true });
      copies.push(to);
    };
    const { prepare, exec } = Database.prototype;
    Database.prototype.prepare = function (sql: string) {
      const stmt = prepare.call(this, sql);
      return new Proxy(stmt, {
        get(target, prop) {
          const value = Reflect.get(target, prop);
          if (typeof value !== 'function') return value;
          if (prop !== 'run') return value.bind(target);
          return (...args: unknown[]) => {
            copy();
            const result = target.run(...args);
            copy();
            return result;
          };
        },
      });
    };
    Database.prototype.exec = function (sql: string) {
      copy();
      const result = exec.call(this, sql);
      copy();
      return result;
    };
    try {
      await persistCryptoStore(dir);
    } finally {
      Object.assign(Database.prototype, { prepare, exec });
    }
    copy();
    return copies;
  }

  try {
    // AtomicWrite: the first persist ever, and one over an older snapshot.
    let AtomicWrite = true;
    const dir = newDir();
    let before: Record<string, Record<string, any>> = {};
    for (const version of [1, 2]) {
      restart();
      await seed(version);
      const after = await dump();
      const copies = await killPoints(dir);
      if (copies.length < 5) throw new Error('probe: saw too few SQLite statements; update killPoints()');
      for (const copy of copies) {
        const found = await onDisk(copy);
        if (!isDeepStrictEqual(found, before) && !isDeepStrictEqual(found, after)) AtomicWrite = false;
      }
      before = after;
      if (!isDeepStrictEqual(await onDisk(dir), after)) throw new Error('probe: the snapshot differs from the store');
    }

    // Move a key from the account to a session, and bring in a room key, in one
    // transaction just before the persist's nth read.
    let ReadsAtOnce = true;
    let AccountReadFirst = true;
    const DB = g.IDBDatabase.prototype;
    const { transaction } = DB;
    for (let nth = 1, reads = nth; reads >= nth; nth++) {
      restart();
      await seed(1);
      const mover = await open();
      const target = newDir();
      reads = 0;
      DB.transaction = function (...args: unknown[]) {
        if (this !== mover && ++reads === nth) {
          const tx = transaction.call(mover, ['core', 'inbound_group_sessions3', 'session'], 'readwrite');
          tx.objectStore('core').put({ version: 1, keys: [] }, 'account');
          tx.objectStore('inbound_group_sessions3').put({ from: 'k0' }, 'k0');
          tx.objectStore('session').put({ from: 'k0' }, 'k0');
        }
        return transaction.apply(this, args);
      };
      try {
        await persistCryptoStore(target);
      } finally {
        DB.transaction = transaction;
        mover.close();
      }
      const found = await onDisk(target);
      const [account, room, session] = [
        found.core!.account.keys.length === 0,
        !!found.inbound_group_sessions3!.k0,
        !!found.session!.k0,
      ];
      if (account !== room || room !== session) ReadsAtOnce = false;
      if (account && !session) AccountReadFirst = false;
    }

    // OnePersistAtATime: hold up the first persist and see if the second starts.
    restart();
    await seed(1);
    const target = newDir();
    const databases = g.indexedDB.databases.bind(g.indexedDB);
    let started = 0;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    g.indexedDB.databases = async () => {
      if (++started === 1) await held;
      return databases();
    };
    const both = [persistCryptoStore(target), persistCryptoStore(target)];
    await new Promise((r) => setTimeout(r, 50));
    const OnePersistAtATime = started === 1;
    release();
    await Promise.all(both);

    return { AtomicWrite, ReadsAtOnce, AccountReadFirst, OnePersistAtATime };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
