/**
 * 1. Watch what the real code does (probe.ts, replay.ts) and turn it into the
 *    model's constants.
 * 2. Let TLC try every order of steps in model/MatrixCryptoStore.tla.
 * 3. Compare with the known findings. SKILL.md explains the output.
 *
 * Exit code: 0 as expected, 1 a promise broke, 2 the check itself failed.
 */
import { execFile, execFileSync } from 'child_process';
import fs from 'fs';
import { createRequire } from 'module';
import os from 'os';
import path from 'path';

import { probePersist } from './probe.js';
import * as replay from './replay.js';

const skill = path.resolve(import.meta.dirname, '..');
const repo = process.argv[2]!;
const selfTest = process.argv.includes('--self-test');

type Facts = Record<
  | 'RestoreBeforeCrypto'
  | 'FailedRestoreStops'
  | 'AtomicWrite'
  | 'ReadsAtOnce'
  | 'AccountReadFirst'
  | 'OnePersistAtATime'
  | 'FlushBeforeStop'
  | 'FlushAfterStop'
  | 'SaveBeforeUpload'
  | 'SaveBeforeSend'
  | 'SaveBeforeSync',
  boolean
>;

interface Check {
  id: string;
  says: string;
  promises: string[];
  firstStart: boolean;
  mayKill: boolean;
  /** Messages each way in a running conversation. Default 0: only the account and one-time keys. */
  talk?: number;
  /** The name of the known finding in SKILL.md, when today's code breaks this promise. */
  finding?: string;
}

const CHECKS: Check[] = [
  {
    id: 'first-install',
    says: 'From the first start on, through any kill: a saved account is never replaced, and the snapshot is always whole.',
    promises: ['SavedAccountKept', 'SnapshotWhole'],
    firstStart: true,
    mayKill: true,
  },
  {
    id: 'running-install',
    says: 'The same on an install that has run before, and the bot always runs with the account other people see.',
    promises: ['SavedAccountKept', 'SnapshotWhole', 'AccountMatchesServer'],
    firstStart: false,
    mayKill: true,
  },
  {
    id: 'clean-stop',
    says: 'A clean stop loses no key that was published before the stop began.',
    promises: ['CleanStopKeepsKeys'],
    firstStart: false,
    mayKill: false,
  },
  {
    id: 'keys-after-kill',
    says: 'After a kill, the bot still holds every key it published.',
    promises: ['PublishedKeysHeld'],
    firstStart: false,
    mayKill: true,
  },
  {
    id: 'keys-after-clean-stop',
    says: 'After a clean stop, the bot still holds every key it published, even during the stop.',
    promises: ['PublishedKeysHeld'],
    firstStart: false,
    mayKill: false,
  },
  {
    id: 'account-after-first-start',
    says: 'A kill during the very first start does not change the account other people see.',
    promises: ['AccountMatchesServer'],
    firstStart: true,
    mayKill: true,
  },
  {
    id: 'conversation-after-kill',
    says: 'After a kill in the middle of a conversation, the bot can still read what people send next.',
    promises: ['SessionNotBehind', 'RoomKeysHeld'],
    firstStart: false,
    mayKill: true,
    talk: 2,
  },
];

/** What each model step is in the code's terms. */
const STEPS: Record<string, string> = {
  StartHost: 'the host starts; IndexedDB is empty',
  Restore: 'restoreCryptoStore finishes',
  RestoreFails: 'restoreCryptoStore fails to read the snapshot',
  InitCrypto: 'initRustCrypto takes the account in IndexedDB, or makes a new one if there is none',
  GenerateKey: 'the Rust crypto makes a new one-time key in IndexedDB',
  UploadKeys: '/keys/upload: the homeserver now hands out the bot’s account and keys',
  SenderUsesKey: 'someone takes a one-time key from the homeserver and writes to the bot',
  ReceiveMessage: 'the bot receives that message and swaps the key for a session',
  ReadFirstStore: 'persistCryptoStore starts and reads its first store',
  ReadLastStore: 'persistCryptoStore reads its last store',
  WriteSnapshot: 'persistCryptoStore writes to SQLite',
  InsertRows: 'persistCryptoStore inserts the new rows',
  EncryptMessage: 'the bot encrypts a message, which steps the Olm session forward in IndexedDB',
  MessageLeaves: '/sendToDevice: the message reaches the other person',
  ReceiveRoomKey: 'a room key arrives; the session that carried it steps forward',
  ConfirmSync: 'the next /sync confirms it, and the homeserver forgets it',
  StopHost: 'SIGTERM: bridge.teardown starts',
  StopClient: 'the Matrix client stops',
  Exit: 'the process exits',
  Kill: 'the process is killed (SIGKILL, OOM, crash)',
};

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'matrix-crypto-verify-'));

interface Verdict {
  broken: string | null;
  trace: string[];
  states: string;
  dir: string;
}

function tlc(name: string, check: Check, facts: Facts): Promise<Verdict> {
  const dir = path.join(work, name);
  // TLC unpacks its standard modules into java.io.tmpdir; runs that share it break each other.
  fs.mkdirSync(path.join(dir, 'tmp'), { recursive: true });
  const spec = 'MatrixCryptoStore';
  fs.copyFileSync(path.join(skill, 'model', `${spec}.tla`), path.join(dir, `${spec}.tla`));
  const constants = {
    ...facts,
    FirstStart: check.firstStart,
    MayKill: check.mayKill,
    Talk: check.talk ?? 0,
    MaxTokens: check.talk ? 2 : 3,
    MaxStarts: 3,
  };
  fs.writeFileSync(
    path.join(dir, `${spec}.cfg`),
    [
      'SPECIFICATION Spec',
      'CHECK_DEADLOCK FALSE', // the model ends when it runs out of starts
      'CONSTANTS',
      ...Object.entries(constants).map(([k, v]) => `  ${k} = ${String(v).toUpperCase()}`),
      `INVARIANTS ${check.promises.join(' ')}`,
      '',
    ].join('\n'),
  );
  const args = ['-XX:+UseParallelGC', '-Xmx1g', `-Djava.io.tmpdir=${dir}/tmp`, '-cp', process.env.TLA2TOOLS!];
  return new Promise((resolve, reject) => {
    execFile(
      process.env.JAVA!,
      [...args, 'tlc2.TLC', '-workers', '1', '-metadir', `${dir}/tmp/states`, `${spec}.tla`],
      { cwd: dir, maxBuffer: 1 << 26 },
      (_err, out) => {
        fs.writeFileSync(path.join(dir, 'tlc.out'), out);
        const broken = /Invariant (\w+) is violated/.exec(out)?.[1] ?? null;
        if (!broken && !out.includes('No error has been found')) return reject(new Error(`TLC failed:\n${out}`));
        const trace = [...out.matchAll(/^State \d+: <(\w+)/gm)].map((m) => m[1]!).filter((s) => s !== 'Initial');
        resolve({ broken, trace, states: / (\d+) distinct states/.exec(out)?.[1] ?? '?', dir });
      },
    );
  });
}

const tell = (v: Verdict) => v.trace.map((s, i) => `      ${i + 1}. ${STEPS[s] ?? s}`).join('\n');

function reportDrift(): void {
  const { syncCommit, files, packages } = JSON.parse(fs.readFileSync(path.join(skill, 'coverage.json'), 'utf8'));
  const changed: string[] = [];
  for (const [file, blob] of Object.entries(files)) {
    const now = execFileSync('git', ['hash-object', path.join(repo, file)], { encoding: 'utf8' }).trim();
    if (now !== blob) changed.push(`${file} (compare: git diff ${syncCommit.slice(0, 8)} -- ${file})`);
  }
  const adapter = fs.realpathSync(path.join(repo, 'node_modules/@beeper/chat-adapter-matrix/package.json'));
  const sdk = createRequire(adapter).resolve('matrix-js-sdk');
  const versionOf: Record<string, string> = {
    '@beeper/chat-adapter-matrix': adapter,
    'matrix-js-sdk': path.join(path.dirname(sdk), '../package.json'),
    '@matrix-org/matrix-sdk-crypto-wasm': path.join(
      createRequire(sdk).resolve('@matrix-org/matrix-sdk-crypto-wasm').split('/matrix-sdk-crypto-wasm/')[0]!,
      'matrix-sdk-crypto-wasm/package.json',
    ),
    'fake-indexeddb': path.join(repo, 'node_modules/fake-indexeddb/package.json'),
  };
  for (const [name, version] of Object.entries(packages)) {
    const now = JSON.parse(fs.readFileSync(versionOf[name]!, 'utf8')).version;
    if (now !== version) changed.push(`${name} ${version} -> ${now}`);
  }
  if (!fs.readFileSync(path.join(repo, 'src/index.ts'), 'utf8').includes('await teardownChannelAdapters()')) {
    changed.push('src/index.ts no longer awaits teardownChannelAdapters() on shutdown');
  }
  if (changed.length === 0) return console.log(`Covered code: unchanged since ${syncCommit.slice(0, 8)}.\n`);
  console.log(`Covered code CHANGED since the model was last confirmed (${syncCommit.slice(0, 8)}):`);
  for (const c of changed) console.log(`  - ${c}`);
  console.log('Read the change against "How the model maps to the code" in SKILL.md before you trust a pass.\n');
}

async function watchTheCode(): Promise<Facts> {
  const persist = await probePersist(repo);
  const [saved, unreadable, clean, kill, during, send, sync] = await Promise.all([
    replay.killWhenSaved(repo),
    replay.unreadableSnapshot(repo),
    replay.cleanStop(repo),
    replay.killAfterUpload(repo),
    replay.cleanStopWhileUploading(repo),
    replay.killAfterSend(repo),
    replay.killAfterSync(repo),
  ]);
  const facts: Facts = {
    RestoreBeforeCrypto: saved.sameAccount,
    FailedRestoreStops: unreadable.sameAccount,
    ...persist,
    FlushBeforeStop: clean.savedWhileClientRuns === true,
    FlushAfterStop: clean.savedAfterClientStop === true,
    SaveBeforeUpload: kill.sameAccount && kill.lostKeys === 0,
    SaveBeforeSend: send,
    SaveBeforeSync: sync,
  };
  console.log('What the real code does (observed):');
  for (const [name, value] of Object.entries(facts)) console.log(`  ${name.padEnd(20)} ${value}`);
  const words = (o: replay.Outcome) =>
    !o.sameAccount
      ? 'the bot came back with a NEW account'
      : o.lostKeys > 0
        ? `${o.lostKeys} keys LOST that senders can still pick; new ones refused ("${o.refused}")`
        : 'fine';
  console.log('Real bot, stopped or killed and started again:');
  console.log(`  killed with everything saved     ${words(saved)}`);
  console.log(`  stopped cleanly                  ${words(clean)}`);
  console.log(`  killed just after a key upload   ${words(kill)}`);
  console.log(`  key upload during a clean stop   ${words(during)}`);
  const reads = (ok: boolean) => (ok ? 'fine' : 'the bot can NOT READ the next message');
  console.log(`  killed just after a reply        ${reads(send)}`);
  console.log(`  killed just after a room key     ${reads(sync)}\n`);
  if (saved.sameAccount && saved.lostKeys > 0) {
    throw new Error('the bot lost keys that were saved: the restore is incomplete, which the model has no step for');
  }
  return facts;
}

/** Break each fact in the model, and check that a promise fails. With all of them, every promise must hold. */
async function runSelfTest(): Promise<boolean> {
  const good: Facts = {
    RestoreBeforeCrypto: true,
    FailedRestoreStops: true,
    AtomicWrite: true,
    ReadsAtOnce: true,
    AccountReadFirst: true,
    OnePersistAtATime: true,
    FlushBeforeStop: true,
    FlushAfterStop: false,
    SaveBeforeUpload: true,
    SaveBeforeSend: true,
    SaveBeforeSync: true,
  };
  const check = (id: string) => CHECKS.find((c) => c.id === id)!;
  // The facts that are false, and the check that must notice.
  const breaks: Array<[Array<keyof Facts>, string]> = [
    [['RestoreBeforeCrypto'], 'running-install'],
    [['FailedRestoreStops'], 'running-install'],
    [['AtomicWrite'], 'running-install'],
    [['ReadsAtOnce', 'AccountReadFirst'], 'running-install'],
    [['OnePersistAtATime'], 'running-install'],
    [['FlushBeforeStop', 'SaveBeforeUpload'], 'clean-stop'],
    [['SaveBeforeUpload'], 'keys-after-kill'],
    [['SaveBeforeUpload'], 'keys-after-clean-stop'],
    [['SaveBeforeUpload'], 'account-after-first-start'],
    [['ReadsAtOnce'], 'conversation-after-kill'],
    [['SaveBeforeSend'], 'conversation-after-kill'],
    [['SaveBeforeSync'], 'conversation-after-kill'],
  ];
  let ok = true;
  for (let i = 0; i < breaks.length; i += 3) {
    await Promise.all(
      breaks.slice(i, i + 3).map(async ([facts, id]) => {
        const off = Object.fromEntries(facts.map((f) => [f, false]));
        const v = await tlc(`${id}-without-${facts.join('-')}`, check(id), { ...good, ...off });
        if (!v.broken) ok = false;
        const what = `without ${facts.join(' and ')} (${id})`;
        console.log(`${v.broken ? 'caught' : 'MISSED'}  ${what}: ${v.broken ?? 'nothing fails'}\n${tell(v)}`);
      }),
    );
  }
  for (let i = 0; i < CHECKS.length; i += 3) {
    await Promise.all(
      CHECKS.slice(i, i + 3).map(async (c) => {
        const v = await tlc(`good-${c.id}`, c, good);
        if (v.broken) ok = false;
        console.log(`${v.broken ? 'FAILS ' : 'holds '}  ${c.id}, with every fact as it should be`);
      }),
    );
  }
  return ok;
}

async function main(): Promise<number> {
  if (selfTest) return (await runSelfTest()) ? 0 : 1;
  reportDrift();
  const facts = await watchTheCode();

  const verdicts: Verdict[] = [];
  for (let i = 0; i < CHECKS.length; i += 3) {
    verdicts.push(...(await Promise.all(CHECKS.slice(i, i + 3).map((c) => tlc(c.id, c, facts)))));
  }

  let broken = 0;
  CHECKS.forEach((check, i) => {
    const v = verdicts[i]!;
    const label = !v.broken
      ? check.finding
        ? 'FIXED  '
        : 'HOLDS  '
      : check.finding
        ? `KNOWN ${check.finding}`
        : 'BROKEN  ';
    if (v.broken && !check.finding) broken++;
    console.log(`${label.padEnd(9)} ${check.id}: ${check.says}`);
    if (!v.broken) console.log(`      ${v.states} model states, every order of steps`);
    else console.log(`      fails ${v.broken}, in ${v.trace.length} steps:\n${tell(v)}`);
    if (!v.broken && check.finding)
      console.log(`      ${check.finding} no longer happens: update the findings in SKILL.md and verify.ts.`);
  });
  console.log(`\nModel runs (spec, config, TLC output) for /statechart: ${work}/<check>/`);
  console.log(
    broken ? `\nRESULT: ${broken} promise(s) BROKEN.` : '\nRESULT: nothing broken beyond the known findings.',
  );
  return broken ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(`\nThe check could not finish: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  },
);
