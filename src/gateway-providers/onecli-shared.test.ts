/** The adapter on a shared OneCLI: one machine identity per vault, and agents behind the relay. */
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { GatewaySessionError, GatewaySessionInput } from './gateway-provider-registry.js';

const { DATA, settings, api } = vi.hoisted(() => ({
  DATA: `/tmp/nanoclaw-onecli-shared-${process.pid}-${Date.now()}`,
  settings: {} as Record<string, string>,
  api: {
    next: 0,
    refused: new Set<string>(),
    ended: new Set<string>(),
    sessions: new Map<string, { vault: string; services: string[] }>(),
    created: [] as string[],
  },
}));

const VAULTS: Record<string, { vault: string; services: Array<Record<string, unknown>> }> = {
  oc_auth_main: {
    vault: 'v-main',
    services: [
      { id: 'todoist', name: 'Todoist', app: null, kind: 'api_key', hosts: ['api.todoist.com'] },
      { id: 'claude', name: 'Claude account (a)', app: 'anthropic', kind: 'llm_key', hosts: ['api.anthropic.com'] },
    ],
  },
  oc_auth_media: {
    vault: 'v-media',
    services: [{ id: 'radarr', name: 'Radarr', app: null, kind: 'api_key', hosts: ['radarr.example.com'] }],
  },
};

vi.mock('@onecli-sh/sdk', () => {
  class OneCLIError extends Error {}
  class OneCLIApiError extends OneCLIError {
    constructor(
      readonly statusCode: number,
      readonly code: string,
    ) {
      super(`OneCLI ${statusCode} ${code}`);
    }
  }
  const envOf = (id: string) => {
    const proxy = `http://x:oc_agent_${id}@onecli.example.com:10255`;
    return {
      HTTPS_PROXY: proxy,
      HTTP_PROXY: proxy,
      ONECLI_AGENT_TOKEN: `oc_agent_${id}`,
      ONECLI_VAULT_ID: 'v',
      ONECLI_AGENT_SESSION_ID: id,
      ONECLI_API_HOST: 'x',
      GH_TOKEN: 'placeholder',
      NODE_EXTRA_CA_CERTS: '/tmp/onecli/gateway-ca.pem',
      SSL_CERT_FILE: '/tmp/onecli/ca-bundle.pem',
    };
  };
  const all = () => Object.values(VAULTS).flatMap(({ services }) => services);
  class OneCLI {
    constructor() {
      throw new Error('a managing client was made');
    }
    static identity({ authKey }: { authKey: string }) {
      const own = VAULTS[authKey];
      const check = () => {
        if (api.refused.has(authKey)) throw new OneCLIApiError(401, 'unauthenticated');
      };
      return {
        me: async () => (check(), { identity: { kind: 'machine', name: authKey, vaultId: own.vault } }),
        services: {
          iterate: async function* () {
            check();
            yield* own.services;
          },
        },
        agentSessions: {
          create: async ({ vaultId, services }: { vaultId: string; services: string[] }) => {
            check();
            const id = `s${++api.next}`;
            api.sessions.set(id, { vault: vaultId, services: [...services] });
            api.created.push(id);
            return { id, token: `oc_agent_${id}`, env: envOf(id) };
          },
          get: async (id: string) => ({ services: api.sessions.get(id)!.services.map((service) => ({ id: service })) }),
          addService: async (id: string, service: string) => void api.sessions.get(id)!.services.push(service),
        },
      };
    }
    static agentSession({ token }: { token: string }) {
      const id = token.replace('oc_agent_', '');
      const check = () => {
        if (api.ended.has(id)) throw new OneCLIApiError(410, 'session_over');
      };
      return {
        sandbox: async () => {
          check();
          return { env: envOf(id) };
        },
        iterateServices: async function* () {
          check();
          const held = api.sessions.get(id)!.services;
          yield* all().filter((service) => held.includes(service.id as string));
        },
      };
    }
  }
  return { OneCLI, OneCLIApiError, OneCLIError };
});
vi.mock('../config.js', async (original) => ({
  ...(await original<typeof import('../config.js')>()),
  DATA_DIR: DATA,
}));
vi.mock('../log.js', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../env.js', () => ({ readEnvFile: () => settings }));

let gateway: http.Server;
let healthy = true;
let provider: ReturnType<typeof import('./gateway-provider-registry.js').getGatewayProviderRegistration> & object;
let observers: AbortController[] = [];

const input = (group: string, extra: Partial<GatewaySessionInput> = {}): GatewaySessionInput => ({
  key: { installSlug: 'i', agentGroupId: group, sessionId: `s-${group}` },
  runtimeIdentity: 'r',
  groupName: group,
  provider: 'claude',
  containerName: 'c',
  capabilities: {} as never,
  ...extra,
});
const ensure = (group: string, extra?: Partial<GatewaySessionInput>) => {
  const observer = new AbortController();
  observers.push(observer);
  return provider.sessions.ensure(input(group, extra), observer.signal);
};
const refusal = (promise: Promise<unknown>) =>
  promise.then(
    () => Promise.reject(new Error('it did not fail')),
    (err: GatewaySessionError) => err.userMessage,
  );
const groups = () => JSON.parse(fs.readFileSync(path.join(DATA, 'onecli', 'sessions.json'), 'utf8')).groups;

beforeAll(async () => {
  vi.stubEnv('ANTHROPIC_BASE_URL', '');
  gateway = http.createServer((req, res) => {
    const ok = healthy && (req.url === '/v1/health' || req.url === '/gw/healthz');
    res.writeHead(ok ? 200 : 502).end();
  });
  await new Promise<void>((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  const port = (gateway.address() as AddressInfo).port;
  const spare = http.createServer();
  await new Promise<void>((resolve) => spare.listen(0, '127.0.0.1', resolve));
  const relayPort = (spare.address() as AddressInfo).port;
  await new Promise((resolve) => spare.close(resolve));
  Object.assign(settings, {
    ONECLI_URL: `http://127.0.0.1:${port}`,
    ONECLI_GATEWAY_URL: `http://127.0.0.1:${port}/gw`,
    ONECLI_VAULT_ID: 'v-main',
    ONECLI_API_KEY: 'oc_key_leftover',
    ONECLI_IDENTITY_KEYS: 'oc_auth_main, oc_auth_media',
    ONECLI_RELAY_ADDRESS: '127.0.0.1',
    ONECLI_RELAY_PORT: String(relayPort),
  });
  await import('./onecli.js');
  const { getGatewayProviderRegistration } = await import('./gateway-provider-registry.js');
  provider = getGatewayProviderRegistration('onecli')!;
});
beforeEach(() => {
  healthy = true;
  api.refused.clear();
  api.created = [];
  fs.rmSync(path.join(DATA, 'onecli', 'sessions.json'), { force: true });
  fs.mkdirSync(path.join(DATA, 'onecli'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(DATA, 'onecli', 'sessions.json'),
    JSON.stringify({
      version: 1,
      groups: { main: { grants: ['todoist'] }, media: { vaultId: 'v-media', grants: ['radarr'] } },
    }),
    { mode: 0o600 },
  );
});
afterEach(() => {
  for (const observer of observers) observer.abort();
  observers = [];
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await new Promise((resolve) => gateway.close(resolve));
  fs.rmSync(DATA, { recursive: true, force: true });
});

describe('a shared OneCLI', () => {
  it("starts each group's session with its own vault's identity, with that vault's services only", async () => {
    await ensure('main');
    await ensure('media');
    const { main, media } = groups();
    expect(api.sessions.get(main.session.id)).toEqual({ vault: 'v-main', services: ['todoist', 'claude'] });
    expect(api.sessions.get(media.session.id)).toEqual({ vault: 'v-media', services: ['radarr'] });
  });

  it('gives a container the relay, and nothing of OneCLI', async () => {
    const { contribution } = await ensure('main');
    const { env } = contribution as unknown as { env: Record<string, string> };
    expect(env.HTTPS_PROXY).toMatch(/^http:\/\/main:[\w-]{40,}@host\.docker\.internal:\d+$/);
    expect(env.ANTHROPIC_API_KEY).toBe('placeholder');
    expect(env.GH_TOKEN).toBeUndefined();
    expect(JSON.stringify(contribution)).not.toMatch(/oc_agent|oc_auth|oc_key|ONECLI_(AGENT|VAULT|API)/);
    expect(contribution.networkAccess).toEqual({ endpoint: 'host.docker.internal', target: { kind: 'host' } });
  });

  it('replaces an ended session under a surviving container, which keeps its password and its model key', async () => {
    const first = await ensure('main');
    const { id } = groups().main.session;
    api.ended.add(id);
    const adopted = await ensure('main', { disposition: 'adopt', provider: undefined });
    const replaced = groups().main.session.id;
    expect(replaced).not.toBe(id);
    expect(api.sessions.get(replaced)!.services).toEqual(['todoist', 'claude']);
    const proxy = (lease: typeof first) =>
      (lease.contribution as unknown as { env: Record<string, string> }).env.HTTPS_PROXY;
    expect(proxy(adopted)).toBe(proxy(first));
  });

  it('says what is wrong, in words for the chat: OneCLI down, identity refused, Codex', async () => {
    healthy = false;
    expect(await refusal(ensure('main'))).toMatch(/not responding.*Your message is saved/);
    healthy = true;
    api.refused.add('oc_auth_main');
    expect(await refusal(ensure('main'))).toMatch(/refuses my machine identity/);
    // The other vault's identity still works.
    await ensure('media');
    expect(await refusal(ensure('media', { provider: 'codex' }))).toMatch(/Codex/);
  });

  it('refuses a group on a vault it holds no identity for', async () => {
    const file = path.join(DATA, 'onecli', 'sessions.json');
    fs.writeFileSync(file, JSON.stringify({ version: 1, groups: { main: { vaultId: 'v-other', grants: [] } } }));
    await expect(ensure('main')).rejects.toThrow(/no machine identity of vault v-other/);
    expect(api.created).toEqual([]);
  });

  it('leaves approvals to the dashboard without failing the subscription', async () => {
    const stop = new AbortController();
    const done = vi.fn();
    const subscription = provider.approvals
      .subscribe(async () => 'approve', stop.signal, undefined, { ownsAgentGroup: async () => true })
      .then(done);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(done).not.toHaveBeenCalled();
    stop.abort();
    await subscription;
  });
});

describe('sharedSettings', () => {
  it('refuses what would send a token in clear text, and never repeats a key', async () => {
    const { sharedSettings } = await import('./onecli-shared.js');
    expect(() => sharedSettings({ ONECLI_GATEWAY_URL: 'http://onecli.example.com/gw' })).toThrow(/https/);
    expect(() => sharedSettings({ ONECLI_IDENTITY_KEYS: 'oc_key_secret' })).toThrow(/^(?!.*secret)/);
    expect(sharedSettings({ ONECLI_GATEWAY_URL: 'https://onecli.example.com/gw/' }).gatewayUrl).toBe(
      'https://onecli.example.com/gw',
    );
  });
});
