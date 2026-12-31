#!/usr/bin/env node
/**
 * Drive a disposable NanoClaw through a real Matrix homeserver.
 *
 *   nc-verify.mjs launch [--checkout <dir>] [--run <id>] [--image <ref>]
 *   nc-verify.mjs doctor
 *   nc-verify.mjs init-agent               wire Alice's DM to a new agent, as owner
 *   nc-verify.mjs journey <all|name...>    scripted feature journeys, PASS/FAIL each
 *   nc-verify.mjs user <alice|bob|mallory> <verb> [--key value ...]
 *   nc-verify.mjs ncl <args...>            the target's admin CLI
 *   nc-verify.mjs db "<sql>"               read data/v2.db
 *   nc-verify.mjs session-db <inbound|outbound> "<sql>"   every session's DB
 *   nc-verify.mjs restart-host [--hard]
 *   nc-verify.mjs evidence <label>
 *   nc-verify.mjs down
 *
 * Commands after launch act on the newest run; pick another with NC_VERIFY_RUN=<id>.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.NC_VERIFY_HOME || path.join(os.tmpdir(), 'nanoclaw-verify');
const CACHE = path.join(os.homedir(), '.cache/nanoclaw-verify');
const SYNAPSE = 'matrix-synapse==1.167.1';
const BUN_VERSION = '1.4.4';
const DOMAIN = 'verify.local';
const BOT = `@andy:${DOMAIN}`;
const HUMANS = ['alice', 'bob', 'mallory'];

// NanoClaw does not work as root: the agent container stays uid 1000 and cannot
// write root-owned session DBs. Cloud sandboxes run as root, so there the target's
// own processes drop to uid 1000, with the Docker socket's group.
const ROOT_USER = process.getuid?.() === 0;
function asTarget(cmd, args) {
  if (!ROOT_USER) return [cmd, args];
  const gid = fs.statSync('/var/run/docker.sock').gid;
  return ['setpriv', ['--reuid', '1000', '--regid', '1000', '--groups', String(gid), cmd, ...args]];
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const die = (msg) => {
  console.error(`nc-verify: ${msg}`);
  process.exit(1);
};
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], ...opts });

function flags(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) out._.push(argv[i]);
    else if (argv[i + 1] === undefined || argv[i + 1].startsWith('--')) out[argv[i].slice(2)] = true;
    else out[argv[i].slice(2)] = argv[++i];
  }
  return out;
}

/** Commit plus a hash of uncommitted work, so an edit after launch is noticed. */
function fingerprint(src) {
  const git = (...args) => run('git', args, { cwd: src, maxBuffer: 1 << 28 });
  const hash = createHash('sha256').update(git('diff', 'HEAD', '--binary'));
  for (const f of git('ls-files', '-oz', '--exclude-standard').split('\0').filter(Boolean)) hash.update(f).update(fs.readFileSync(path.join(src, f)));
  return `${git('rev-parse', '--short=12', 'HEAD').trim()}+${hash.digest('hex').slice(0, 8)}`;
}

const statePath = (id) => path.join(ROOT, id, 'state.json');
const save = (s) => fs.writeFileSync(statePath(s.id), JSON.stringify(s, null, 2));
function load() {
  const id =
    process.env.NC_VERIFY_RUN ||
    (fs.existsSync(ROOT) ? fs.readdirSync(ROOT) : [])
      .filter((d) => fs.existsSync(statePath(d)))
      .sort((a, b) => fs.statSync(path.join(ROOT, b)).birthtimeMs - fs.statSync(path.join(ROOT, a)).birthtimeMs)[0];
  if (!id || !fs.existsSync(statePath(id))) die('no run found; start one with `launch`');
  return JSON.parse(fs.readFileSync(statePath(id), 'utf8'));
}

const freePort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer().once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

async function until(what, fn, timeoutMs, log) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await Promise.resolve()
      .then(fn)
      .catch(() => null);
    if (v) return v;
    if (Date.now() > deadline) {
      const tail = log && fs.existsSync(log) ? `\n--- tail of ${log}\n${fs.readFileSync(log, 'utf8').slice(-3000)}` : '';
      throw new Error(`${what}: not ready after ${timeoutMs / 1000}s${tail}`);
    }
    await sleep(250);
  }
}

/** Start a detached process (its own group) and record it, so `down` kills only what we started. */
function start(s, name, cmd, args, { cwd, env }) {
  const log = path.join(s.dir, `${name}.log`);
  const fd = fs.openSync(log, 'a');
  const child = spawn(cmd, args, { cwd, env, detached: true, stdio: ['ignore', fd, fd] });
  child.unref();
  // ps identifies the process by its start time, so a reused pid is never signalled.
  s.procs[name] = { pid: child.pid, started: startedAt(child.pid), log };
  save(s);
  return log;
}
const startedAt = (pid) => spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim();
const alive = (p) => Boolean(p) && Boolean(p.started) && startedAt(p.pid) === p.started;
async function stop(s, name, signal = 'SIGTERM') {
  const p = s.procs[name];
  if (alive(p)) {
    process.kill(-p.pid, signal);
    for (let i = 0; i < 80 && alive(p); i++) await sleep(250);
    if (alive(p)) process.kill(-p.pid, 'SIGKILL');
  }
  delete s.procs[name];
  save(s);
}

const docker = (...args) => run('docker', args, { stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const containers = (s) => docker('ps', '-aq', '--filter', `label=nanoclaw-install=${s.id}`).split('\n').filter(Boolean);

// ---- launch -----------------------------------------------------------------

function preflight(src) {
  const need = (ok, msg) => ok || die(msg);
  need(fs.existsSync(path.join(src, 'src/channels/matrix.ts')), `${src} has no Matrix adapter; apply /add-matrix there first`);
  need(fs.existsSync(path.join(src, 'src/gateway-providers/gateway-provider-registry.ts')), `${src} predates the gateway seam (needs NanoClaw 2.4.0 or later)`);
  need(sdkDir(src), `${src} has no installed dependencies; run \`pnpm install --frozen-lockfile\` there first`);
  need(spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0, 'the Docker daemon is not reachable');
}
function sdkDir(src) {
  const store = path.join(src, 'node_modules/.pnpm');
  const hit = fs.existsSync(store) && fs.readdirSync(store).find((d) => d.startsWith('matrix-js-sdk@'));
  return hit && path.join(store, hit, 'node_modules/matrix-js-sdk');
}

/** Copy the working tree (tracked + untracked, uncommitted edits included; never .env, data/ or groups state). */
function copyCheckout(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  const files = run('git', ['ls-files', '-coz', '--exclude-standard'], { cwd: src, maxBuffer: 1 << 28 })
    .split('\0')
    .filter((f) => f && f !== '.env' && fs.lstatSync(path.join(src, f), { throwIfNoEntry: false })?.isDirectory() === false);
  for (const f of new Set(files)) {
    fs.mkdirSync(path.dirname(path.join(dest, f)), { recursive: true });
    const [from, to] = [path.join(src, f), path.join(dest, f)];
    if (fs.lstatSync(from).isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(from), to);
    else fs.copyFileSync(from, to);
  }
  fs.symlinkSync(path.join(src, 'node_modules'), path.join(dest, 'node_modules'));
}

function ensureSynapse() {
  const venv = path.join(CACHE, SYNAPSE.replace(/\W+/g, '-'));
  const python = path.join(venv, 'bin/python');
  if (spawnSync(python, ['-c', 'import synapse'], { stdio: 'ignore' }).status !== 0) {
    console.log(`installing ${SYNAPSE} into ${venv}`);
    fs.rmSync(venv, { recursive: true, force: true });
    run('python3', ['-m', 'venv', venv]);
    run(python, ['-m', 'pip', 'install', '-q', '--disable-pip-version-check', '--only-binary=:all:', SYNAPSE]);
  }
  return python;
}

function ensureImage(checkout) {
  const container = path.join(checkout, 'container');
  const lock = createHash('sha256')
    .update(fs.readFileSync(path.join(container, 'agent-runner/bun.lock')))
    .digest('hex');
  const claude = JSON.parse(fs.readFileSync(path.join(container, 'cli-tools.json'), 'utf8')).find((t) => t.name === '@anthropic-ai/claude-code').version;
  const dockerfile = path.join(HERE, 'agent.Dockerfile');
  const recipe = createHash('sha256')
    .update(lock + claude + BUN_VERSION)
    .update(fs.readFileSync(dockerfile))
    .digest('hex')
    .slice(0, 12);
  const ref = `nanoclaw-verify-agent:${recipe}`;
  if (spawnSync('docker', ['image', 'inspect', ref], { stdio: 'ignore' }).status === 0) return ref;
  console.log(`building ${ref} (about a minute; cached afterwards)`);
  const args = ['build', '-q', '--network', 'host', '-f', dockerfile, '-t', ref];
  args.push('--build-arg', `BUN_VERSION=${BUN_VERSION}`, '--build-arg', `CLAUDE_CODE_VERSION=${claude}`, '--build-arg', `AGENT_RUNNER_LOCK_SHA256=${lock}`);
  if (process.env.NODE_EXTRA_CA_CERTS) args.push('--secret', `id=ca,src=${process.env.NODE_EXTRA_CA_CERTS}`);
  run('docker', [...args, container], { env: { ...process.env, DOCKER_BUILDKIT: '1' } });
  return ref;
}

async function startSynapse(s, python) {
  const dir = path.join(s.dir, 'synapse');
  fs.mkdirSync(dir);
  const generous = { per_second: 1000, burst_count: 1000 };
  // JSON is valid YAML.
  fs.writeFileSync(
    path.join(dir, 'homeserver.yaml'),
    JSON.stringify({
      server_name: DOMAIN,
      public_baseurl: s.hs,
      listeners: [{ port: Number(new URL(s.hs).port), bind_addresses: ['127.0.0.1'], type: 'http', tls: false, resources: [{ names: ['client'] }] }],
      database: { name: 'sqlite3', args: { database: path.join(dir, 'homeserver.db') } },
      media_store_path: path.join(dir, 'media'),
      signing_key_path: path.join(dir, 'signing.key'),
      pid_file: path.join(dir, 'pid'),
      macaroon_secret_key: randomBytes(24).toString('hex'),
      form_secret: randomBytes(24).toString('hex'),
      trusted_key_servers: [],
      report_stats: false,
      enable_registration: true,
      enable_registration_without_verification: true,
      rc_message: generous,
      rc_registration: generous,
      rc_login: { address: generous, account: generous, failed_attempts: generous },
      rc_invites: { per_room: generous, per_user: generous, per_issuer: generous },
      rc_joins: { local: generous, remote: generous },
      rc_room_creation: generous,
    }),
  );
  const conf = ['-m', 'synapse.app.homeserver', '-c', path.join(dir, 'homeserver.yaml')];
  run(python, [...conf, '--generate-keys'], { cwd: dir });
  const log = start(s, 'synapse', python, conf, { cwd: dir, env: process.env });
  await until('Synapse', async () => (await fetch(`${s.hs}/_matrix/client/versions`)).ok, 60_000, log);
}

async function register(s, username, displayname) {
  const post = (body, auth) =>
    fetch(`${s.hs}/_matrix/client/v3/register`, {
      method: 'POST',
      body: JSON.stringify({ username, password: s.password, ...body, ...(auth ? { auth } : {}) }),
    });
  const { session } = await (await post({})).json();
  const res = await post({ device_id: `VERIFY${username.toUpperCase()}` }, { type: 'm.login.dummy', session });
  if (!res.ok) throw new Error(`register ${username}: ${await res.text()}`);
  const { access_token, user_id } = await res.json();
  await fetch(`${s.hs}/_matrix/client/v3/profile/${encodeURIComponent(user_id)}/displayname`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${access_token}` },
    body: JSON.stringify({ displayname }),
  });
}

async function startHost(s) {
  const mark = fs.existsSync(s.hostLog) ? fs.statSync(s.hostLog).size : 0;
  const log = start(s, 'host', ...asTarget(process.execPath, ['--import', path.join(HERE, 'gateway-preload.mjs'), 'dist/index.js']), {
    cwd: s.checkout,
    env: hostEnv(s),
  });
  await until(
    'NanoClaw host',
    () => {
      const fresh = fs.readFileSync(log, 'utf8').slice(mark);
      // "running" alone is too early: Matrix setup may have failed or still be syncing.
      return fresh.includes('NanoClaw running') && fresh.includes('Matrix sync ready');
    },
    90_000,
    log,
  );
}
const hostEnv = (s) => ({
  ...process.env,
  NANOCLAW_INSTALL_ID: s.id,
  NANOCLAW_GATEWAY_PROVIDER: 'verify',
  NC_VERIFY_MODEL_PORT: String(s.modelPort),
  CONTAINER_IMAGE: s.image,
  WEBHOOK_PORT: String(s.webhookPort),
  LOG_LEVEL: 'debug',
  ...(ROOT_USER ? { HOME: s.checkout } : {}),
});

async function launch(argv) {
  const f = flags(argv);
  const src = path.resolve(typeof f.checkout === 'string' ? f.checkout : run('git', ['rev-parse', '--show-toplevel'], { cwd: HERE }).trim());
  preflight(src);
  const id = typeof f.run === 'string' ? f.run : `vfy-${randomBytes(3).toString('hex')}`;
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(id)) die('--run must match [a-z0-9][a-z0-9_-]{0,31}');
  const dir = path.join(ROOT, id);
  if (fs.existsSync(dir)) die(`${dir} already exists; run \`NC_VERIFY_RUN=${id} nc-verify.mjs down\` or pick another --run`);
  const checkout = path.join(dir, 'checkout');
  fs.mkdirSync(dir, { recursive: true });

  const s = {
    id,
    dir,
    checkout,
    source: src,
    sourceCommit: fingerprint(src),
    evidence: path.join(process.env.NC_VERIFY_EVIDENCE || path.join(os.tmpdir(), 'nanoclaw-verify-evidence'), id),
    hs: `http://127.0.0.1:${await freePort()}`,
    modelPort: await freePort(),
    webhookPort: await freePort(),
    password: randomBytes(12).toString('hex'),
    socket: path.join(dir, 'users.sock'),
    hostLog: path.join(dir, 'host.log'),
    procs: {},
  };
  fs.mkdirSync(s.evidence, { recursive: true });
  save(s);
  try {
    copyCheckout(src, checkout);
    const python = ensureSynapse();
    s.image = typeof f.image === 'string' ? f.image : ensureImage(checkout);
    save(s);
    run(path.join(checkout, 'node_modules/.bin/tsc'), [], { cwd: checkout });

    await startSynapse(s, python);
    await register(s, 'andy', 'Andy');
    for (const h of HUMANS) await register(s, h, h[0].toUpperCase() + h.slice(1));

    const sdk = sdkDir(src);
    const { encodeRecoveryKey } = await import(path.join(sdk, 'lib/crypto-api/recovery-key.js'));
    fs.writeFileSync(
      path.join(checkout, '.env'),
      Object.entries({
        MATRIX_BASE_URL: s.hs,
        MATRIX_USERNAME: 'andy',
        MATRIX_PASSWORD: s.password,
        MATRIX_USER_ID: BOT,
        MATRIX_BOT_USERNAME: 'Andy',
        MATRIX_DEVICE_ID: 'VERIFYANDY',
        // Without a recovery key the adapter leaves encryption off entirely.
        MATRIX_RECOVERY_KEY: `"${encodeRecoveryKey(randomBytes(32))}"`,
        NANOCLAW_GATEWAY_PROVIDER: 'verify',
      })
        .map(([k, v]) => `${k}=${v}\n`)
        .join(''),
      { mode: 0o600 },
    );

    const bridge = spawnSync('docker', ['network', 'inspect', 'bridge', '-f', '{{(index .IPAM.Config 0).Gateway}}'], { encoding: 'utf8' }).stdout.trim();
    const local = Object.values(os.networkInterfaces())
      .flat()
      .some((i) => i.address === bridge);
    s.modelHost = local ? bridge : '0.0.0.0';
    const modelLog = path.join(s.evidence, 'model-requests.jsonl');
    start(s, 'model', process.execPath, [path.join(HERE, 'scripted-model.mjs')], {
      cwd: dir,
      env: { ...process.env, NC_VERIFY_MODEL_PORT: String(s.modelPort), NC_VERIFY_MODEL_HOST: s.modelHost, NC_VERIFY_MODEL_LOG: modelLog },
    });
    await until('scripted model', () => modelUp(s), 10_000, s.procs.model.log);

    start(s, 'users', process.execPath, [path.join(HERE, 'matrix-users.mjs')], {
      cwd: dir,
      env: {
        ...process.env,
        NC_VERIFY_SDK: sdk,
        NC_VERIFY_HS: s.hs,
        NC_VERIFY_SOCKET: s.socket,
        NC_VERIFY_TRANSCRIPT: path.join(s.evidence, 'matrix-transcript.jsonl'),
        NC_VERIFY_USERS: HUMANS.join(','),
        NC_VERIFY_PASSWORD: s.password,
      },
    });
    await until('Matrix users', () => fs.existsSync(s.socket), 30_000, s.procs.users.log);

    if (ROOT_USER) run('chown', ['-R', '-h', '1000:1000', checkout]);
    // The sanctioned stamp for a tree that did not arrive via /update-nanoclaw.
    tsx(s, ['scripts/upgrade-state.ts', 'set']);
    await startHost(s);
  } catch (err) {
    await teardown(s);
    die(`launch failed and was torn down: ${err.message}`);
  }
  console.log(
    JSON.stringify({ run: id, checkout, source: src, commit: s.sourceCommit, homeserver: s.hs, bot: BOT, image: s.image, evidence: s.evidence }, null, 2),
  );
}

const modelUp = async (s) => (await fetch(`http://${s.modelHost === '0.0.0.0' ? '127.0.0.1' : s.modelHost}:${s.modelPort}/healthz`)).ok;

// ---- everything after launch --------------------------------------------------

function ask(s, user, verb, args) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(s.socket);
    let raw = '';
    sock.on('error', reject);
    sock.on('connect', () => sock.write(JSON.stringify({ user, verb, args }) + '\n'));
    sock.on('data', (c) => (raw += c));
    sock.on('end', () => {
      const { ok, result, error } = JSON.parse(raw);
      ok ? resolve(result) : reject(new Error(error));
    });
  });
}

const tsx = (s, args, opts) => run(...asTarget(path.join(s.checkout, 'node_modules/.bin/tsx'), args), { cwd: s.checkout, env: hostEnv(s), ...opts });
const initAgent = (s) =>
  tsx(s, [
    'scripts/init-first-agent.ts',
    '--channel',
    'matrix',
    '--user-id',
    `matrix:@alice:${DOMAIN}`,
    '--platform-id',
    `matrix:@alice:${DOMAIN}`,
    '--display-name',
    'Alice',
    '--agent-name',
    'Andy',
  ]);
const query = (s, db, sql) => tsx(s, ['scripts/q.ts', db, sql]);
function sessionDbs(s, which) {
  const root = path.join(s.checkout, 'data/v2-sessions');
  if (!fs.existsSync(root)) return [];
  return fs.globSync(`*/*/${which}.db`, { cwd: root }).map((p) => path.join(root, p));
}

async function doctor(s) {
  const checks = {
    'synapse process is ours and answering': async () => alive(s.procs.synapse) && (await fetch(`${s.hs}/_matrix/client/versions`)).ok,
    'scripted model is ours and answering': async () => alive(s.procs.model) && modelUp(s),
    'alice is logged in': async () => alive(s.procs.users) && Array.isArray(await ask(s, 'alice', 'rooms', {})),
    'host process is ours': () => alive(s.procs.host),
    'host reached Matrix sync': () => fs.readFileSync(s.hostLog, 'utf8').includes('Matrix sync ready'),
    'host has encryption on': () => fs.readFileSync(s.hostLog, 'utf8').includes('Matrix E2EE initialized'),
    'agent image exists': () => Boolean(docker('image', 'inspect', '-f', '{{.Id}}', s.image)),
    'copy matches the source checkout': () => s.sourceCommit === fingerprint(s.source),
  };
  let bad = 0;
  for (const [name, fn] of Object.entries(checks)) {
    const ok = await Promise.resolve()
      .then(fn)
      .catch(() => false);
    if (!ok) bad++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`);
  }
  console.log(`run ${s.id}, source ${s.source} @ ${s.sourceCommit}`);
  process.exit(bad ? 1 : 0);
}

function evidence(s, label) {
  if (!label) die('usage: evidence <label>');
  const out = path.join(s.evidence, label);
  fs.mkdirSync(out, { recursive: true });
  const strip = (t) => t.replace(/\x1b\[[0-9;]*m/g, '');
  fs.writeFileSync(path.join(out, 'host.log'), strip(fs.readFileSync(s.hostLog, 'utf8')));
  const dump = (file, db, tables) =>
    fs.writeFileSync(
      path.join(out, file),
      tables
        .map((t) => {
          try {
            return `## ${t}\n${query(s, db, `SELECT * FROM ${t}`)}`;
          } catch (err) {
            return `## ${t}\nunavailable: ${err.message.split('\n')[0]}\n`;
          }
        })
        .join('\n'),
    );
  dump('central-db.txt', path.join(s.checkout, 'data/v2.db'), [
    'users',
    'user_roles',
    'agent_groups',
    'messaging_groups',
    'messaging_group_agents',
    'sessions',
    'pending_approvals',
  ]);
  for (const which of ['inbound', 'outbound'])
    sessionDbs(s, which).forEach((db) => dump(`${which}-${path.basename(path.dirname(db))}.txt`, db, [which === 'inbound' ? 'messages_in' : 'messages_out']));
  fs.writeFileSync(path.join(out, 'run.json'), JSON.stringify({ ...s, password: undefined }, null, 2));
  console.log(out);
}

async function teardown(s) {
  await stop(s, 'host');
  const ids = containers(s);
  if (ids.length) docker('rm', '-f', ...ids);
  for (const name of ['users', 'model', 'synapse']) await stop(s, name);
  const derived = docker('images', '-q', `nanoclaw-agent-v2-${s.id}`).split('\n').filter(Boolean);
  if (derived.length) docker('rmi', '-f', ...new Set(derived));
  fs.rmSync(s.dir, { recursive: true, force: true });
}

const [cmd, ...rest] = process.argv.slice(2);
const commands = {
  launch: () => launch(rest),
  doctor: () => doctor(load()),
  async user() {
    const [who, verb, ...args] = rest;
    const { _, ...f } = flags(args);
    for (const k of ['timeout', 'seconds']) if (f[k] !== undefined) f[k] = Number(f[k]);
    console.log(JSON.stringify(await ask(load(), who, verb, f), null, 2));
  },
  ncl() {
    const s = load();
    process.stdout.write(tsx(s, ['src/cli/client.ts', ...rest]));
  },
  'init-agent': () => void process.stdout.write(initAgent(load())),
  async journey() {
    const { journeys } = await import('./journeys.mjs');
    const s = load();
    const names = rest[0] === 'all' ? Object.keys(journeys) : rest;
    const unknown = names.filter((n) => !journeys[n]);
    if (!names.length || unknown.length) die(`usage: journey <all|name...>; have ${Object.keys(journeys).join(', ')}`);
    const kit = {
      bot: BOT,
      dir: s.dir,
      as: (user, verb, args = {}) => ask(s, user, verb, args),
      mxid: (user) => `@${user}:${DOMAIN}`,
      ncl: (...args) => tsx(s, ['src/cli/client.ts', ...args]),
      db: (sql) => query(s, path.join(s.checkout, 'data/v2.db'), sql).trim(),
      initAgent: () => initAgent(s),
      restartHost: () => stop(s, 'host', 'SIGKILL').then(() => startHost(s)),
    };
    const results = [];
    for (const name of names) {
      const began = Date.now();
      const steps = [];
      const outcome = await journeys[name](kit, (msg) => steps.push(msg)).then(
        () => 'PASS',
        (err) => `FAIL ${err.message}`,
      );
      results.push({ name, outcome, steps });
      console.log(`${outcome.startsWith('PASS') ? 'PASS' : 'FAIL'} ${name} (${((Date.now() - began) / 1000).toFixed(1)}s)${outcome.slice(4)}`);
    }
    fs.appendFileSync(
      path.join(s.evidence, 'journeys.jsonl'),
      results.map((r) => JSON.stringify({ at: new Date().toISOString(), commit: s.sourceCommit, ...r }) + '\n').join(''),
    );
    evidence(s, `journeys-${Date.now()}`);
    process.exitCode = results.every((r) => r.outcome === 'PASS') ? 0 : 1;
  },
  db() {
    const s = load();
    process.stdout.write(query(s, path.join(s.checkout, 'data/v2.db'), rest[0]));
  },
  'session-db'() {
    const s = load();
    for (const db of sessionDbs(s, rest[0])) process.stdout.write(`# ${path.relative(s.checkout, db)}\n${query(s, db, rest[1])}`);
  },
  async 'restart-host'() {
    const s = load();
    await stop(s, 'host', rest.includes('--hard') ? 'SIGKILL' : 'SIGTERM');
    await startHost(s);
    console.log('host is back');
  },
  evidence: () => evidence(load(), rest[0]),
  async down() {
    const s = load();
    await teardown(s);
    const left = containers(s);
    if (left.length || fs.existsSync(s.dir)) die(`leftovers: containers ${left} dir ${s.dir}`);
    console.log(`run ${s.id} is gone; evidence kept in ${s.evidence}`);
  },
};
if (!commands[cmd]) die(`unknown command ${cmd ?? '(none)'}; have ${Object.keys(commands).join(', ')}`);
try {
  await commands[cmd]();
} catch (err) {
  die([err.message, err.stdout].filter(Boolean).join('\n'));
}
