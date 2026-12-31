// The whole setup step against a OneCLI another person runs (`--remote-url`):
// nothing is installed, and the home folder and project are temporary.
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { readSessionRecord } from '../payload/src/gateway-providers/onecli-sessions.js';
import { recordProviderCredentials } from '../payload/src/gateway-providers/onecli-provider-credentials.js';
import { service } from './fake-onecli.js';
import { saveLegacyGrants } from './legacy-grants.js';

// setup.ts reads the home folder once, when it loads.
const home = vi.hoisted(() => {
  const dir = `${process.env.TMPDIR || '/tmp'}/onecli-run-home-${process.pid}-${Date.now()}`;
  process.env.HOME = dir;
  return dir;
});

async function* each<T>(rows: T[]): AsyncGenerator<T> {
  for (const row of rows) yield row;
}

const vault = { id: 'vault-moved', name: 'Home' };
const services = [service({ id: 'svc-claude', name: 'Anthropic' }), service({ id: 'svc-t', name: 'Tavily' })];
const client = {
  vaults: { list: vi.fn(async () => ({ data: [vault] })), iterate: vi.fn(() => each([vault])), create: vi.fn() },
  approvals: { list: vi.fn(async () => ({ data: [] })) },
  services: { iterate: vi.fn(() => each(services)) },
  agentSessions: { iterate: vi.fn(() => each<unknown>([])) },
};
vi.mock('./onecli-api.js', async (original) => ({
  ...(await original<typeof import('./onecli-api.js')>()),
  sdk: () => ({
    OneCLI: function OneCLI() {
      return client;
    },
  }),
  agentGroups: async () => [{ id: 'g1', name: 'Main', provider: 'claude' }],
}));

const { run } = await import('./setup.js');

let server: http.Server;
let url: string;
let project: string;
beforeAll(async () => {
  const bin = path.join(home, '.local', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(
    path.join(bin, 'onecli'),
    `#!/bin/sh\necho "$* skill=$ONECLI_SKILL update=$ONECLI_UPDATE" >> "${home}/calls.log"\necho '{"version":"3.25.0"}'\n`,
    { mode: 0o755 },
  );
  server = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(req.url === '/v1/health' ? { status: 'ok', version: '3.5.1' } : {}));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(project, { recursive: true, force: true });
});
beforeEach(() => {
  project = fs.mkdtempSync(path.join(os.tmpdir(), 'onecli-run-'));
  vi.spyOn(process, 'cwd').mockReturnValue(project);
  vi.stubEnv('NANOCLAW_ONECLI_API_TOKEN', 'oc_key_test');
  vi.stubEnv('NANOCLAW_ONECLI_API_HOST', '');
});

const env = () => fs.readFileSync(path.join(project, '.env'), 'utf8');

it('a run that stops while giving groups their 1.x keys back does it on the next run', async () => {
  const data = path.join(project, 'data');
  fs.writeFileSync(path.join(project, '.env'), 'ONECLI_URL=http://127.0.0.1:10254\n');
  await recordProviderCredentials(data, 'claude', ['svc-claude']);
  saveLegacyGrants(data, {
    groups: { g1: { name: 'Main', serviceIds: ['svc-claude', 'svc-t'] } },
    services: { 'svc-claude': { name: 'Anthropic' }, 'svc-t': { name: 'Tavily' } },
  });

  client.agentSessions.iterate.mockImplementationOnce(() => {
    throw new Error('connection reset');
  });
  await expect(run(['--remote-url', url])).rejects.toThrow('connection reset');
  expect(env()).not.toContain('ONECLI_VAULT_ID');

  await run(['--remote-url', url]);
  expect(readSessionRecord(data).groups.g1.grants).toEqual(['svc-t']);
  expect(env()).toContain('ONECLI_VAULT_ID=vault-moved');
  expect(env()).toContain(`ONECLI_URL=${url}`);
  // The CLI would otherwise update itself, and add its skill to the operator's coding agents.
  expect(fs.readFileSync(path.join(home, 'calls.log'), 'utf8')).toBe('version skill=off update=off\n');
});
