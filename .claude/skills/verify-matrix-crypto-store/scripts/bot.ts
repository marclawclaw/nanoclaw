/**
 * The real Matrix channel in its own process, so that replay.ts can SIGKILL it.
 * Real: matrix.ts, matrix-idb-persist.ts, channel-registry.ts,
 * chat-sdk-bridge.ts, the @beeper adapter, matrix-js-sdk and its Rust crypto.
 * Fake: the homeserver (homeserver.ts).
 *
 * replay.ts passes the checkout as argv[2] and a scratch directory as the
 * working directory, which is where DATA_DIR and .env are read from.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import fs from 'fs';
import { createRequire } from 'module';
import path from 'path';
import { pathToFileURL } from 'url';

import { ROOM } from './alice.js';

const repo = process.argv[2]!;
const src = (file: string) => pathToFileURL(path.join(repo, 'src', file)).href;

const { DATA_DIR } = await import(src('config.ts'));
if (!DATA_DIR.startsWith(fs.realpathSync(process.cwd()))) throw new Error(`refusing to run against ${DATA_DIR}`);
const { initDb } = await import(src('db/connection.ts'));
const { runMigrations } = await import(src('db/migrations/index.ts'));
await runMigrations(await initDb(path.join(DATA_DIR, 'v2.db')));

const snapshot = path.join(DATA_DIR, 'matrix-crypto-store', 'crypto-idb.sqlite');
const lastWrite = () => (fs.existsSync(snapshot) ? fs.statSync(snapshot, { bigint: true }).mtimeNs : 0n);

// Note the moment the client stops, to see on which side of it teardown saves.
const adapter = fs.realpathSync(path.join(repo, 'node_modules/@beeper/chat-adapter-matrix/package.json'));
const { MatrixClient } = await import(pathToFileURL(createRequire(adapter).resolve('matrix-js-sdk')).href);
let writeAtClientStop: bigint | null = null;
const stopClient = MatrixClient.prototype.stopClient;
MatrixClient.prototype.stopClient = function (...args: unknown[]) {
  writeAtClientStop ??= lastWrite();
  return stopClient.apply(this, args);
};

const registry = await import(src('channels/channel-registry.ts'));
await import(src('channels/matrix.ts'));

/**
 * Make the next persist wait 300 ms on a store it reads late (as a big store on
 * a slow machine would), and tell replay.ts once the account has been read.
 */
async function slowNextPersist(): Promise<void> {
  const idb = (globalThis as any).indexedDB;
  const { name } = (await idb.databases()).find((d: any) => d.name.endsWith('matrix-sdk-crypto'));
  const db: any = await new Promise((resolve, reject) => {
    const request = idb.open(name);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const stores = Array.from(db.objectStoreNames as string[]);
  const late = stores.find((s) => s.startsWith('secrets_inbox'))!; // read after "core", untouched by new keys
  if (!late || !stores.includes('core') || !stores.includes('session')) {
    throw new Error(`the crypto library's stores have changed: ${stores.join(', ')}`);
  }
  const proto = Object.getPrototypeOf(db);
  const { transaction } = proto;
  const until = Date.now() + 300;
  const hold = transaction.call(db, [late], 'readwrite').objectStore(late);
  const keepOpen = () => {
    if (Date.now() < until) hold.get('x').onsuccess = keepOpen;
    else db.close();
  };
  keepOpen();
  let seen = 0; // the first is for the schema, the second for the records
  proto.transaction = function (store: unknown, mode: unknown, ...rest: unknown[]) {
    if (store === late && mode === 'readonly' && ++seen === 2) process.send!({ accountRead: true });
    return transaction.call(this, store, mode, ...rest);
  };
}

process.on('message', async (m) => {
  if (typeof m === 'object' && m && 'say' in m) {
    const [bot] = registry.getActiveAdapters();
    await bot.deliver(`matrix:${encodeURIComponent(ROOM)}`, null, { kind: 'chat', content: { text: m.say } });
    return;
  }
  if (m === 'save') {
    const { persistCryptoStore } = await import(src('channels/matrix-idb-persist.ts'));
    await persistCryptoStore(path.dirname(snapshot));
    process.send!({ saved: true });
    return;
  }
  if (m !== 'stop' && m !== 'stop-slowly') return;
  if (m === 'stop-slowly') await slowNextPersist();
  const atRequest = lastWrite();
  await registry.teardownChannelAdapters(); // what shutdown() in src/index.ts awaits
  const end = lastWrite();
  const clientStopped = writeAtClientStop !== null;
  process.send!({
    stopped: true,
    clientStopped,
    savedWhileClientRuns: (writeAtClientStop ?? end) !== atRequest,
    savedAfterClientStop: clientStopped && end !== writeAtClientStop,
  });
});

await registry.initChannelAdapters(() => ({
  onInbound: (_platformId: string, _threadId: string | null, message: any) => {
    process.send!({ heard: JSON.stringify(message.content) });
  },
  onInboundEvent: () => {},
  onMetadata: () => {},
  onAction: () => {},
}));
process.send!({ setupDone: true, started: registry.getActiveAdapters().length > 0 });
