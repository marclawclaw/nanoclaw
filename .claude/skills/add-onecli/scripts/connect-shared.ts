/**
 * Move this install to a OneCLI it shares with others on another machine,
 * reached on port 443 alone, and back again.
 *
 *   connect-shared.ts connect --url https://onecli.example.com [options] < keys.txt
 *   connect-shared.ts rollback
 *   connect-shared.ts finish
 *
 * keys.txt holds one machine identity auth key (`oc_auth_...`) per line, one
 * per vault this install uses. The first line's vault is the one groups use
 * unless `--group` says otherwise. Keys are read from standard input only, so
 * none is in an argument or the shell history.
 *
 *   --gateway <url>                the gateway's address, when not <url>/gw
 *   --group <group>=<identity>     put an agent group (id or name) on the vault
 *                                  of the machine identity with this name
 *   --approvals-in-chat            the input also holds an API key with only
 *                                  Approve (`oc_key_...`), for approval cards
 *   --dry-run                      check everything and change nothing
 *
 * The services each group holds, and its model key, are matched by their exact
 * names in the new vault. Groups, chats and memory are not touched. The old
 * settings are kept in data/onecli/before-shared.json for `rollback`; `finish`
 * deletes that file, which holds the old OneCLI's key. Output is JSON.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { getInstallSlug } from '../../../../src/install-slug.js';
import { readEnvFile } from '../../../../src/env.js';
import {
  isSavedProviderCredential,
  providerCredentialFile,
  type ProviderCredentialRecord,
  readProviderCredentials,
} from '../payload/src/gateway-providers/onecli-provider-credentials.js';
import {
  readSessionRecord,
  type SessionRecord,
  sessionRecordFile,
} from '../payload/src/gateway-providers/onecli-sessions.js';
import { SHARED_SETTINGS, sharedSettings } from '../payload/src/gateway-providers/onecli-shared.js';
import {
  agentGroups,
  type AgentGroupRow,
  identityConnection,
  onecliConnection,
  type OneCLIConnection,
  sdk,
  serviceRows,
  type ServiceRow,
  vaultClient,
} from './onecli-api.js';

const SETTINGS = ['ONECLI_URL', 'ONECLI_API_KEY', 'ONECLI_VAULT_ID', 'ONECLI_CONSOLE_URL', ...SHARED_SETTINGS] as const;

interface Backup {
  env: Record<string, string | null>;
  sessions: string | null;
  credentials: string | null;
}

export interface ConnectArgs {
  url: string;
  gatewayUrl: string;
  groups: Array<{ group: string; identity: string }>;
  approvals: boolean;
  dryRun: boolean;
}

const USAGE =
  'usage: connect-shared.ts connect --url <https url> [--gateway <url>] [--group <group>=<identity name>]... [--approvals-in-chat] [--dry-run] < keys.txt | rollback | finish';

export function parseConnectArgs(argv: string[]): ConnectArgs {
  const args: ConnectArgs = { url: '', gatewayUrl: '', groups: [], approvals: false, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const value = () => {
      const next = argv[++i];
      if (!next) throw new Error(`${argv[i - 1]} needs a value`);
      return next;
    };
    if (argv[i] === '--url') args.url = value().replace(/\/+$/, '');
    else if (argv[i] === '--gateway') args.gatewayUrl = value().replace(/\/+$/, '');
    else if (argv[i] === '--group') {
      const pair = value();
      const at = pair.lastIndexOf('=');
      if (at < 1 || at === pair.length - 1) throw new Error('--group needs <group>=<identity name>');
      args.groups.push({ group: pair.slice(0, at), identity: pair.slice(at + 1) });
    } else if (argv[i] === '--approvals-in-chat') args.approvals = true;
    else if (argv[i] === '--dry-run') args.dryRun = true;
    // Never echoed: a key pasted here by mistake must not reach a log.
    else throw new Error(`Unexpected argument. ${USAGE}`);
  }
  const url = URL.canParse(args.url) ? new URL(args.url) : undefined;
  if (url?.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('--url must be the https:// address of the shared OneCLI, without a path');
  }
  args.gatewayUrl ||= `${args.url}/gw`;
  return args;
}

export function parseKeys(input: string, approvals: boolean): { identityKeys: string[]; approveKey?: string } {
  const lines = input
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const identityKeys = [...new Set(lines.filter((line) => line.startsWith('oc_auth_')))];
  const others = lines.filter((line) => !line.startsWith('oc_auth_'));
  if (!identityKeys.length) throw new Error('The input holds no machine identity auth key (oc_auth_...)');
  if (others.length > (approvals ? 1 : 0) || others.some((line) => !line.startsWith('oc_key_'))) {
    throw new Error(
      approvals
        ? 'The input may hold auth keys (oc_auth_...) and one API key (oc_key_...), one per line'
        : 'The input holds something that is not a machine identity auth key (oc_auth_...). Nothing was saved.',
    );
  }
  if (approvals && !others.length) throw new Error('--approvals-in-chat needs an API key with Approve (oc_key_...)');
  return { identityKeys, approveKey: others[0] };
}

/** The services of `held` by exact name among `target`; a name that is missing or not unique is reported, never guessed. */
export function matchByName(held: ServiceRow[], target: ServiceRow[]): { ids: string[]; missing: string[] } {
  const ids: string[] = [];
  const missing: string[] = [];
  for (const { name } of held) {
    const found = target.filter((service) => service.name === name);
    if (found.length === 1) ids.push(found[0].id);
    else missing.push(name);
  }
  return { ids, missing };
}

/** A provider's model key in one new vault: the ones held before, by name, else the ones its login saves, else the only one there is. */
function modelKeys(provider: string, before: ServiceRow[], target: ServiceRow[]): string[] {
  const same = matchByName(before, target).ids;
  if (same.length) return same;
  const saved = target.filter((service) => isSavedProviderCredential(provider, service));
  if (saved.length) return saved.map((service) => service.id);
  const only = target.filter((service) => provider === 'claude' && service.type === 'anthropic');
  return only.length === 1 ? [only[0].id] : [];
}

export interface Before {
  record: SessionRecord;
  credentials: ProviderCredentialRecord;
  /** Every service of the old vaults, or undefined when the old OneCLI did not answer. */
  services?: ServiceRow[];
}

export interface Identity {
  name: string;
  vaultId: string;
  services: ServiceRow[];
}

/** What the new records hold. Pure, so a dry run shows exactly what a real one writes. */
export function plan(before: Before, identities: Identity[], groups: AgentGroupRow[], wanted: ConnectArgs['groups']) {
  const vaultOf = new Map<string, Identity>();
  for (const { group, identity } of wanted) {
    const rows = groups.filter((row) => row.id === group || row.name === group);
    const matches = identities.filter((candidate) => candidate.name === identity);
    if (rows.length !== 1)
      throw new Error(`${rows.length ? 'Several agent groups are' : 'No agent group is'} named ${group}`);
    if (matches.length !== 1) {
      throw new Error(
        `No single machine identity is named ${identity} (given: ${identities.map((i) => i.name).join(', ')})`,
      );
    }
    vaultOf.set(rows[0].id, matches[0]);
  }
  const old = new Map((before.services ?? []).map((service) => [service.id, service]));
  const record: SessionRecord = { version: 1, groups: {} };
  const report = groups.map((group) => {
    const target = vaultOf.get(group.id) ?? identities[0];
    const grants = before.record.groups[group.id]?.grants ?? [];
    const { ids, missing } = matchByName(
      grants.flatMap((id) => old.get(id) ?? []),
      target.services,
    );
    record.groups[group.id] = { ...(target === identities[0] ? {} : { vaultId: target.vaultId }), grants: ids };
    return {
      id: group.id,
      name: group.name,
      vault: target.name,
      services: target.services.filter((service) => ids.includes(service.id)).map((service) => service.name),
      missing: [...missing, ...grants.filter((id) => !old.has(id))],
    };
  });
  const credentials: ProviderCredentialRecord = { providers: {}, matched: [] };
  const providers = new Set([
    'claude',
    ...Object.keys(before.credentials.providers),
    ...groups.flatMap((g) => g.provider ?? []),
  ]);
  const withoutModelKey: string[] = [];
  for (const provider of providers) {
    const held = (before.credentials.providers[provider] ?? []).flatMap((id) => old.get(id) ?? []);
    const ids = identities.flatMap((identity) => {
      const found = modelKeys(provider, held, identity.services);
      const used = groups.some(
        (g) => (g.provider ?? 'claude') === provider && (vaultOf.get(g.id) ?? identities[0]) === identity,
      );
      if (!found.length && used) withoutModelKey.push(`${provider} in ${identity.name}`);
      return found;
    });
    credentials.providers[provider] = ids;
    credentials.matched.push(provider);
  }
  return { record, credentials, report, withoutModelKey };
}

async function mustAnswer(url: string, what: string): Promise<Response> {
  try {
    return await fetch(url, { signal: AbortSignal.timeout(10_000), redirect: 'manual' });
  } catch (err) {
    const cause = (err as { cause?: { code?: string } }).cause?.code;
    throw new Error(`${what} at ${url} cannot be reached${cause ? ` (${cause})` : ''}`);
  }
}

/** The shared OneCLI as this machine sees it: both its API and its gateway, through the web server. */
async function checkShared(args: ConnectArgs): Promise<string> {
  const health = await mustAnswer(`${args.url}/v1/health`, 'The OneCLI API');
  const body = (await health.json().catch(() => ({}))) as { status?: string; version?: string };
  if (!health.ok || body.status !== 'ok')
    throw new Error(`${args.url}/v1/health is not a OneCLI API (status ${health.status})`);
  // The gateway's own refusal of a call without a token: proof that the path reaches the gateway, not the dashboard.
  const gateway = await mustAnswer(`${args.gatewayUrl}/r/example.com/`, 'The OneCLI gateway');
  if (gateway.status !== 401 || !gateway.headers.has('x-onecli-decision')) {
    throw new Error(
      `${args.gatewayUrl} does not reach the OneCLI gateway (status ${gateway.status}). The web server must pass /gw/ on to port 10255 without the /gw.`,
    );
  }
  return body.version ?? 'unknown';
}

async function readIdentities(url: string, authKeys: string[]): Promise<Identity[]> {
  const identities: Identity[] = [];
  for (const [index, authKey] of authKeys.entries()) {
    const { identity } = await sdk()
      .OneCLI.identity({ authKey, url })
      .me()
      .catch((err: Error) => {
        throw new Error(`OneCLI refused auth key ${index + 1} of the input: ${err.message}`);
      });
    if (identity.kind !== 'machine' || !identity.vaultId) throw new Error(`${identity.name} is not a machine identity`);
    if (identities.some((other) => other.vaultId === identity.vaultId)) {
      throw new Error(`${identity.name} is a second identity of one vault: give one per vault`);
    }
    const services = await serviceRows(identityConnection(url, identity.vaultId, [authKey]));
    identities.push({ name: identity.name, vaultId: identity.vaultId, services });
  }
  return identities;
}

/** An approval key that can do more than approve would undo the reason to use identities. */
async function checkApproveKey(url: string, key: string, vaultId: string): Promise<void> {
  const status = async (resource: string) =>
    (
      await fetch(`${url}${resource}`, {
        headers: { authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(10_000),
      })
    ).status;
  if ((await status(`/v2/approvals?vault=${encodeURIComponent(vaultId)}`)) !== 200) {
    throw new Error('The API key cannot answer approvals: make one with only Approve in the OneCLI dashboard');
  }
  if ((await status('/v2/vaults')) !== 403) {
    throw new Error('The API key can do more than approve. Make one with only Approve; this one was not saved.');
  }
}

/** Services by the names they had, read while the old OneCLI still answers. */
async function readBefore(root: string): Promise<Before> {
  const dataDir = path.join(root, 'data');
  const before: Before = { record: readSessionRecord(dataDir), credentials: readProviderCredentials(dataDir) };
  try {
    const connection: OneCLIConnection = onecliConnection(root);
    const vaults = new Set([
      connection.vaultId,
      ...Object.values(before.record.groups).flatMap((g) => g.vaultId ?? []),
    ]);
    before.services = (await Promise.all([...vaults].map((vault) => serviceRows(connection, vault)))).flat();
    // eslint-disable-next-line no-catch-all/no-catch-all -- the old OneCLI may be gone; the report says so
  } catch (err) {
    console.error(`The OneCLI used until now could not be read: ${(err as Error).message}`);
  }
  return before;
}

async function mustBeStopped(root: string): Promise<void> {
  const live = await new Promise<boolean>((resolve) => {
    const probe = net.createConnection(path.join(root, 'data', 'ncl.sock'));
    probe.once('connect', () => (probe.destroy(), resolve(true)));
    probe.once('error', () => resolve(false));
  });
  if (live)
    throw new Error('NanoClaw is running. Stop its service first: it reads these settings only when it starts.');
  const label = `label=nanoclaw-install=${getInstallSlug(root)}`;
  const listed = spawnSync('docker', ['ps', '-q', '--filter', label], { encoding: 'utf8' });
  if (listed.status !== 0) throw new Error('Docker does not answer, so running agents cannot be ruled out');
  if (listed.stdout.trim()) {
    throw new Error(
      `Agent containers still run with the old settings. Stop them first: docker stop $(docker ps -q --filter ${label})`,
    );
  }
}

const backupFile = (root: string) => path.join(root, 'data', 'onecli', 'before-shared.json');
const readIf = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null);

function writePrivate(file: string, content: string): void {
  const temporary = `${file}.${process.pid}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(temporary, content, { mode: 0o600 });
  fs.renameSync(temporary, file);
}

/** Sets the named settings, `null` for none, and leaves every other line as it is. */
export function withSettings(content: string, settings: Record<string, string | null>): string {
  const kept = content.split('\n').filter((line) => !Object.keys(settings).some((name) => line.startsWith(`${name}=`)));
  while (kept.at(-1) === '') kept.pop();
  const added = Object.entries(settings).flatMap(([name, value]) => (value === null ? [] : [`${name}=${value}`]));
  return `${[...kept, ...added].join('\n')}\n`;
}

function saveEnv(root: string, settings: Record<string, string | null>): void {
  const file = path.join(root, '.env');
  writePrivate(file, withSettings(readIf(file) ?? '', settings));
}

export async function connect(args: ConnectArgs, input: string, root = process.cwd()) {
  const dataDir = path.join(root, 'data');
  const { identityKeys, approveKey } = parseKeys(input, args.approvals);
  sharedSettings({ ONECLI_IDENTITY_KEYS: identityKeys.join(','), ONECLI_GATEWAY_URL: args.gatewayUrl });
  const version = await checkShared(args);
  const identities = await readIdentities(args.url, identityKeys);
  if (approveKey) await checkApproveKey(args.url, approveKey, identities[0].vaultId);
  const before = await readBefore(root);
  const { record, credentials, report, withoutModelKey } = plan(
    before,
    identities,
    await agentGroups(root),
    args.groups,
  );
  const result = {
    onecli: args.url,
    version,
    vaults: identities.map(({ name, vaultId, services }) => ({
      identity: name,
      vaultId,
      services: services.map((s) => s.name),
    })),
    approvals: approveKey ? 'in chat' : 'in the OneCLI dashboard',
    groups: report,
    ...(before.services
      ? {}
      : { warning: 'The old OneCLI did not answer, so no grants were carried over. Use grant.ts add.' }),
    ...(withoutModelKey.length ? { withoutModelKey } : {}),
  };
  if (args.dryRun) return { changed: false, ...result };

  await mustBeStopped(root);
  if (!fs.existsSync(backupFile(root))) {
    const saved = readEnvFile([...SETTINGS], root);
    const backup: Backup = {
      env: Object.fromEntries(SETTINGS.map((name) => [name, saved[name] ?? null])),
      sessions: readIf(sessionRecordFile(dataDir)),
      credentials: readIf(providerCredentialFile(dataDir)),
    };
    writePrivate(backupFile(root), JSON.stringify(backup, null, 2));
  }
  writePrivate(sessionRecordFile(dataDir), `${JSON.stringify(record, null, 2)}\n`);
  writePrivate(providerCredentialFile(dataDir), `${JSON.stringify(credentials, null, 2)}\n`);
  // Last: until this is written the install still uses the old OneCLI.
  saveEnv(root, {
    ONECLI_URL: args.url,
    ONECLI_CONSOLE_URL: args.url,
    ONECLI_GATEWAY_URL: args.gatewayUrl,
    ONECLI_VAULT_ID: identities[0].vaultId,
    ONECLI_IDENTITY_KEYS: identityKeys.join(','),
    ONECLI_APPROVE_KEY: approveKey ?? null,
    ONECLI_API_KEY: null,
  });
  return { changed: true, ...result };
}

/** Back to the OneCLI used before. Sessions started since are ended, as far as the shared OneCLI answers. */
export async function rollback(root = process.cwd()) {
  const raw = readIf(backupFile(root));
  if (!raw) throw new Error('Nothing to roll back to: data/onecli/before-shared.json is not there');
  const backup = JSON.parse(raw) as Backup;
  await mustBeStopped(root);
  const dataDir = path.join(root, 'data');
  const sessions = Object.values(readSessionRecord(dataDir).groups).flatMap((group) => group.session ?? []);
  let ended = 0;
  try {
    const connection = onecliConnection(root);
    for (const session of sessions) {
      await (await vaultClient(connection, session.vaultId)).agentSessions.end(session.id);
      ended += 1;
    }
    // eslint-disable-next-line no-catch-all/no-catch-all -- rolling back must work while the shared OneCLI is down
  } catch (err) {
    console.error(`Some sessions on the shared OneCLI were not ended: ${(err as Error).message}`);
  }
  for (const [file, content] of [
    [sessionRecordFile(dataDir), backup.sessions],
    [providerCredentialFile(dataDir), backup.credentials],
  ] as const) {
    if (content === null) fs.rmSync(file, { force: true });
    else writePrivate(file, content);
  }
  saveEnv(root, backup.env);
  fs.rmSync(backupFile(root));
  return {
    rolledBack: true,
    onecli: backup.env.ONECLI_URL,
    sessionsEnded: ended,
    sessionsLeft: sessions.length - ended,
  };
}

export function finish(root = process.cwd()) {
  const existed = fs.existsSync(backupFile(root));
  fs.rmSync(backupFile(root), { force: true });
  return { finished: true, deletedBackup: existed };
}

if (
  process.argv[1] &&
  fs.existsSync(process.argv[1]) &&
  import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href
) {
  void (async () => {
    const [action, ...rest] = process.argv.slice(2);
    let output: unknown;
    if (action === 'connect') {
      const args = parseConnectArgs(rest);
      if (process.stdin.isTTY) throw new Error(`Give the keys on standard input. ${USAGE}`);
      output = await connect(args, fs.readFileSync(0, 'utf8'));
    } else if (action === 'rollback' && !rest.length) output = await rollback();
    else if (action === 'finish' && !rest.length) output = finish();
    else throw new Error(USAGE);
    console.log(JSON.stringify(output, null, 2));
  })().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
