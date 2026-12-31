/**
 * Runs the real bot (bot.ts) against a small homeserver, stops or SIGKILLs it
 * at one point of the model, starts it again and looks at what the homeserver
 * sees. Everything happens in scratch directories.
 */
import { fork, type ChildProcess } from 'child_process';
import fs from 'fs';
import { createRequire } from 'module';
import net, { type AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';

import { Alice } from './alice.js';
import { DEVICE, Homeserver, USER } from './homeserver.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(what: string, test: () => boolean, ms = 20_000): Promise<void> {
  for (const end = Date.now() + ms; !test(); await sleep(5)) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
  }
}

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  await new Promise((r) => server.close(r));
  return port;
}

interface Message {
  setupDone?: boolean;
  started?: boolean;
  accountRead?: boolean;
  stopped?: boolean;
  clientStopped?: boolean;
  savedWhileClientRuns?: boolean;
  savedAfterClientStop?: boolean;
  saved?: boolean;
  heard?: string;
}

class Rig {
  readonly dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'matrix-crypto-replay-')));
  readonly hs = new Homeserver();
  readonly snapshot = path.join(this.dir, 'data/matrix-crypto-store/crypto-idb.sqlite');
  said: Message = {};
  readonly alice = new Alice(this.hs);
  private heard: string[] = [];
  private bot?: ChildProcess;
  private webhookPort = 0;
  private logFd = fs.openSync(path.join(this.dir, 'bot.log'), 'a');

  constructor(private repo: string) {}

  async init(): Promise<void> {
    await this.hs.start();
    this.webhookPort = await freePort();
    const adapter = fs.realpathSync(path.join(this.repo, 'node_modules/@beeper/chat-adapter-matrix/package.json'));
    const sdk = createRequire(adapter).resolve('matrix-js-sdk/lib/crypto-api/recovery-key.js');
    await this.alice.init(createRequire(adapter).resolve('matrix-js-sdk'));
    const { encodeRecoveryKey } = await import(pathToFileURL(sdk).href);
    fs.writeFileSync(
      path.join(this.dir, '.env'),
      [
        `MATRIX_BASE_URL=${this.hs.baseUrl}`,
        'MATRIX_ACCESS_TOKEN=token',
        `MATRIX_USER_ID=${USER}`,
        `MATRIX_DEVICE_ID=${DEVICE}`,
        `MATRIX_RECOVERY_KEY="${encodeRecoveryKey(new Uint8Array(32).fill(7))}"`,
      ].join('\n'),
    );
  }

  async start(): Promise<void> {
    this.said = {};
    const tsx = createRequire(path.join(this.repo, 'package.json')).resolve('tsx');
    this.bot = fork(path.join(import.meta.dirname, 'bot.ts'), [this.repo], {
      cwd: this.dir,
      execArgv: ['--import', pathToFileURL(tsx).href],
      stdio: ['ignore', this.logFd, this.logFd, 'ipc'],
      env: { PATH: process.env.PATH, HOME: this.dir, WEBHOOK_PORT: String(this.webhookPort) },
    });
    this.bot.on('message', (m: Message) => {
      Object.assign(this.said, m);
      if (m.heard) this.heard.push(m.heard);
    });
    await until('the bot to finish setup', () => this.said.setupDone === true || this.gone());
    if (this.gone()) throw new Error('the bot died during setup');
  }

  /** First run: the bot makes its account, uploads 50 keys and saves. */
  async firstRun(): Promise<void> {
    await this.start();
    if (!this.said.started) throw new Error('the Matrix channel did not start');
    await until('the first keys to be uploaded', () => this.hs.keys.size > 0);
    await sleep(500); // for the sync-ready persist, which nothing awaits
  }

  /** Resolves when the homeserver has stored the bot's next new keys. */
  nextUpload(): Promise<void> {
    return new Promise((resolve) => {
      this.hs.onUpload = (added) => {
        if (added === 0) return;
        this.hs.onUpload = () => {};
        resolve();
      };
    });
  }

  /** Can the bot read this message from Alice? Waits long enough for a room key that comes late. */
  async hears(event: object, text: string): Promise<boolean> {
    this.hs.toRoom(event);
    return until('the bot to read it', () => this.heard.some((h) => h.includes(text)), 6000).then(
      () => true,
      () => false,
    );
  }

  say(text: string): void {
    this.bot!.send({ say: text });
  }

  /** Save now, as the timer does every minute, so that a kill has something older to go back to. */
  async save(): Promise<void> {
    this.bot!.send('save');
    await until('the save', () => this.said.saved === true);
  }

  /** Alice and the bot have each sent a message, and all of it is saved. */
  async conversation(): Promise<void> {
    await this.firstRun();
    if (!(await this.hears(await this.alice.say('hello bot'), 'hello bot'))) throw new Error('the bot heard nothing');
    this.say('hello alice');
    await until('Alice to read the reply', () => this.alice.read.some((t) => t.includes('hello alice')));
    await sleep(300);
    await this.save();
  }

  requestStop(how: 'stop' | 'stop-slowly' = 'stop'): void {
    this.bot!.send(how);
  }

  /** Wait for teardown, then end the process as shutdown() does. */
  async finishStop(): Promise<Message> {
    await until('teardown', () => this.said.stopped === true);
    const said = this.said;
    await this.kill();
    return said;
  }

  private gone(): boolean {
    return this.bot!.exitCode !== null || this.bot!.signalCode !== null;
  }

  async kill(): Promise<void> {
    if (!this.bot || this.gone()) return;
    const exited = new Promise((r) => this.bot!.once('exit', r));
    this.bot.kill('SIGKILL');
    await exited;
  }

  /** Start again, let senders use keys, and report how the homeserver sees it. */
  async restartAndLook(): Promise<Outcome> {
    const before = this.hs.uploads;
    await this.start();
    this.hs.claim(10);
    await sleep(700);
    return {
      sameAccount: this.hs.identities.length === 1,
      lostKeys: this.hs.lostKeys.size,
      refused: this.hs.refused[0] ?? null,
      newKeysAccepted: this.hs.uploads > before,
    };
  }

  async close(): Promise<void> {
    await this.kill();
    this.hs.stop();
    fs.closeSync(this.logFd);
    fs.rmSync(this.dir, { recursive: true, force: true });
  }
}

export interface Outcome {
  sameAccount: boolean;
  lostKeys: number;
  refused: string | null;
  newKeysAccepted: boolean;
}

async function withRig<T>(repo: string, name: string, run: (rig: Rig) => Promise<T>): Promise<T> {
  const rig = new Rig(repo);
  try {
    await rig.init();
    return await run(rig);
  } catch (err) {
    const log = fs.readFileSync(path.join(rig.dir, 'bot.log'), 'utf8').split('\n').slice(-25).join('\n');
    throw new Error(`replay "${name}": ${(err as Error).message}\n--- end of the bot's log ---\n${log}`, {
      cause: err,
    });
  } finally {
    await rig.close();
  }
}

/** SIGKILL when everything is on disk. */
export const killWhenSaved = (repo: string) =>
  withRig(repo, 'killWhenSaved', async (rig) => {
    await rig.firstRun();
    await rig.kill();
    return rig.restartAndLook();
  });

/** The snapshot can't be read at the next start. */
export const unreadableSnapshot = (repo: string) =>
  withRig(repo, 'unreadableSnapshot', async (rig) => {
    await rig.firstRun();
    await rig.kill();
    for (const suffix of ['-wal', '-shm']) fs.rmSync(rig.snapshot + suffix, { force: true });
    fs.writeFileSync(rig.snapshot, 'not a database');
    return rig.restartAndLook();
  });

/** New keys go out, then a clean stop with nothing else going on. */
export const cleanStop = (repo: string) =>
  withRig(repo, 'cleanStop', async (rig) => {
    await rig.firstRun();
    const uploaded = rig.nextUpload();
    rig.hs.claim(10);
    await uploaded;
    await sleep(300);
    rig.requestStop();
    const { clientStopped, savedWhileClientRuns, savedAfterClientStop } = await rig.finishStop();
    return { ...(await rig.restartAndLook()), clientStopped, savedWhileClientRuns, savedAfterClientStop };
  });

/** SIGKILL right after new keys go out, before the next minute's persist. */
export const killAfterUpload = (repo: string) =>
  withRig(repo, 'killAfterUpload', async (rig) => {
    await rig.firstRun();
    const uploaded = rig.nextUpload();
    rig.hs.claim(10);
    await uploaded;
    await rig.kill();
    return rig.restartAndLook();
  });

/** New keys go out during a clean stop, after teardown's persist has read the account. */
export const cleanStopWhileUploading = (repo: string) =>
  withRig(repo, 'cleanStopWhileUploading', async (rig) => {
    await rig.firstRun();
    rig.requestStop('stop-slowly');
    await until('teardown to read the account', () => rig.said.accountRead === true || rig.said.stopped === true);
    rig.hs.claim(10);
    await rig.finishStop();
    return rig.restartAndLook();
  });

/** SIGKILL just after the bot's next message to Alice's device has left. Can it still read her afterwards? */
export const killAfterSend = (repo: string) =>
  withRig(repo, 'killAfterSend', async (rig) => {
    await rig.conversation();
    if (!(await rig.hears(await rig.alice.say('second'), 'second'))) throw new Error('the bot did not hear Alice');
    const deliver = rig.hs.onToDevice;
    const sent = new Promise<void>((resolve) => {
      rig.hs.onToDevice = async (type, content) => {
        await deliver(type, content);
        await rig.kill();
        resolve();
      };
    });
    rig.say('reply');
    await sent;
    rig.hs.onToDevice = deliver;
    await rig.start();
    return rig.hears(await rig.alice.say('third'), 'third');
  });

/** SIGKILL just after a /sync made the homeserver forget a room key. Can the bot read the message it opens? */
export const killAfterSync = (repo: string) =>
  withRig(repo, 'killAfterSync', async (rig) => {
    await rig.conversation();
    const forgotten = new Promise<void>((resolve) => {
      rig.hs.onForget = () => void rig.kill().then(resolve);
    });
    const message = await rig.alice.say('second');
    await forgotten;
    rig.hs.onForget = () => {};
    await rig.start();
    return rig.hears(message, 'second');
  });
