import { describe, expect, it } from 'vitest';

import { matchByName, parseConnectArgs, parseKeys, plan, withSettings } from './connect-shared.js';
import { changeGrant, parseGrantArgs, serviceLevel } from './grant.js';
import { fakeConnection, service } from './fake-onecli.js';
import { IDENTITY_ONLY, type OneCLIConnection } from './onecli-api.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const row = (id: string, name: string, type = 'generic') => ({ id, name, type, kind: 'api_key' as const });
const groups = [
  { id: 'ag-1', name: 'main', provider: null },
  { id: 'ag-2', name: 'media', provider: null },
];
const identities = [
  { name: 'main-id', vaultId: 'v1', services: [row('n-todoist', 'Todoist'), row('n-claude', 'Claude X', 'anthropic')] },
  {
    name: 'media-id',
    vaultId: 'v2',
    services: [row('n-radarr', 'Radarr'), row('n-anthropic', 'Anthropic', 'anthropic')],
  },
];
const before = {
  record: {
    version: 1 as const,
    groups: { 'ag-1': { grants: ['o-todoist', 'o-brave'] }, 'ag-2': { grants: ['o-radarr'] } },
  },
  credentials: { providers: { claude: ['o-claude'] }, matched: ['claude'] },
  services: [
    row('o-todoist', 'Todoist'),
    row('o-brave', 'Brave'),
    row('o-radarr', 'Radarr'),
    row('o-claude', 'Anthropic'),
  ],
};

describe('connect-shared', () => {
  it('carries grants over by name into the vault of each group, and reports what is missing', () => {
    const { record, credentials, report, withoutModelKey } = plan(before, identities, groups, [
      { group: 'media', identity: 'media-id' },
    ]);
    expect(record.groups).toEqual({
      'ag-1': { grants: ['n-todoist'] },
      'ag-2': { vaultId: 'v2', grants: ['n-radarr'] },
    });
    expect(report.map(({ missing }) => missing)).toEqual([['Brave'], []]);
    expect(credentials.providers.claude).toEqual(['n-claude', 'n-anthropic']);
    expect(withoutModelKey).toEqual([]);
  });

  it('gives a group nothing from a vault it is not on', () => {
    const { record, report } = plan(before, identities, groups, []);
    expect(record.groups['ag-2']).toEqual({ grants: [] });
    expect(report[1].missing).toEqual(['Radarr']);
  });

  it('refuses a group or an identity it cannot tell apart', () => {
    expect(() => plan(before, identities, groups, [{ group: 'nobody', identity: 'media-id' }])).toThrow(/nobody/);
    expect(() => plan(before, identities, groups, [{ group: 'media', identity: 'x' }])).toThrow(/named x/);
    expect(matchByName([row('a', 'Dup')], [row('b', 'Dup'), row('c', 'Dup')])).toEqual({ ids: [], missing: ['Dup'] });
  });

  it('takes identity keys only, unless approvals in chat were asked for', () => {
    expect(parseKeys('oc_auth_a\n\noc_auth_b\n', false)).toEqual({ identityKeys: ['oc_auth_a', 'oc_auth_b'] });
    expect(() => parseKeys('oc_auth_a\noc_key_secret', false)).toThrow(/^(?!.*secret)/);
    expect(parseKeys('oc_auth_a\noc_key_b', true).approveKey).toBe('oc_key_b');
    expect(() => parseKeys('oc_key_b', true)).toThrow(/no machine identity/);
  });

  it('reads its arguments', () => {
    expect(parseConnectArgs(['--url', 'https://o.example.com/', '--group', 'a=b=c'])).toMatchObject({
      url: 'https://o.example.com',
      gatewayUrl: 'https://o.example.com/gw',
      groups: [{ group: 'a=b', identity: 'c' }],
    });
    expect(() => parseConnectArgs(['--url', 'http://o.example.com'])).toThrow(/https/);
    expect(() => parseConnectArgs(['oc_auth_secret'])).toThrow(/^(?!.*secret)/);
  });

  it('changes only its own lines of .env', () => {
    expect(withSettings('A=1\nONECLI_API_KEY=old\n# note\n\n', { ONECLI_API_KEY: null, ONECLI_URL: 'u' })).toBe(
      'A=1\n# note\nONECLI_URL=u\n',
    );
  });
});

describe('grants with machine identities', () => {
  it("uses the identity of the group's own vault, and leaves levels to the dashboard", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecli-identity-grant-'));
    try {
      const main = fakeConnection({ v1: [service({ id: 's1', name: 'Todoist' })] });
      const media = fakeConnection({ v2: [service({ id: 's2', name: 'Radarr' })] });
      const connection: OneCLIConnection = {
        url: 'https://o.example.com',
        vaultId: 'v1',
        get client(): never {
          throw new Error(IDENTITY_ONLY);
        },
        identityOf: async (vault) => (vault === 'v1' ? main : media).connection.client,
      };
      fs.mkdirSync(path.join(root, 'data', 'onecli'), { recursive: true });
      const session = { id: 'live', token: 'oc_agent_x', vaultId: 'v2' };
      fs.writeFileSync(
        path.join(root, 'data', 'onecli', 'sessions.json'),
        JSON.stringify({ version: 1, groups: { 'ag-2': { vaultId: 'v2', grants: [], session } } }),
      );
      const add = (name: string) =>
        changeGrant(connection, parseGrantArgs(['add', name, '--group', 'ag-2']), groups, root);
      await add('Radarr');
      expect(media.agentSessions.addService).toHaveBeenCalledWith('live', 's2');
      expect(main.agentSessions.addService).not.toHaveBeenCalled();
      await expect(add('Todoist')).rejects.toThrow(/No service Todoist in vault v2/);
      await expect(serviceLevel(connection, parseGrantArgs(['level', 'Todoist', 'ask']))).rejects.toThrow(/dashboard/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
