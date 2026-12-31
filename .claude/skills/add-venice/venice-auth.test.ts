// Drives Venice setup through the real gateway lookup, `.env` writer and
// installed OpenCode provider. Only the prompts, the container runtime and the
// gateway's own storage are faked, so a change to what OpenCode reads or
// declares turns this red.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ui = vi.hoisted(() => ({ key: 'fixture-key', move: true, model: 'venice/fixture', warnings: [] as string[] }));
vi.mock('../setup/lib/bright-select.js', () => ({ brightSelect: async () => ui.model }));
vi.mock('@clack/prompts', () => ({
  isCancel: () => false,
  confirm: async () => ui.move,
  password: async () => ui.key,
  log: { success: vi.fn(), warn: (message: string) => ui.warnings.push(message) },
}));
const catalog = vi.hoisted(() => ({ args: [] as string[] }));
vi.mock('child_process', async (original) => ({
  ...(await original<typeof import('child_process')>()),
  execFileSync: (_bin: string, args: string[]) => {
    catalog.args = args;
    const entry = (id: string, toolcall: boolean) =>
      `venice/${id}\n${JSON.stringify({
        providerID: 'venice',
        status: 'active',
        capabilities: { toolcall, input: { text: true }, output: { text: true } },
      })}\n`;
    return entry('fixture', true) + entry('no-tools', false);
  },
}));

import '../src/providers/index.js';
import { openCodeModelDomains } from '../src/provider-contracts/opencode.js';
import { getProviderContainerConfig } from '../src/providers/provider-container-registry.js';
import { runVeniceCli, runVeniceSetup } from './venice-auth.js';

type State = { calls: unknown[][]; found: { reusable: boolean } | null; fail: boolean };
const store = globalThis as unknown as { __veniceGateway: State };
const cwd = process.cwd();
let root: string;

beforeEach(() => {
  store.__veniceGateway = { calls: [], found: null, fail: false };
  Object.assign(ui, { key: 'fixture-key', move: true, model: 'venice/fixture', warnings: [] });
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'venice-setup-'));
  const skill = path.join(root, '.claude/skills/add-fixture');
  fs.mkdirSync(path.join(skill, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(skill, 'SKILL.md'), '# fixture\n');
  fs.writeFileSync(
    path.join(skill, 'gateway.json'),
    JSON.stringify({ kind: 'fixture', label: 'Fixture', description: 'test gateway', default: true }),
  );
  fs.writeFileSync(
    path.join(skill, 'scripts/credential-store.ts'),
    `const state = globalThis.__veniceGateway;
     export const createCredentialStore = () => ({
       has: async () => false,
       save: async () => {},
       modelEndpoint: (url) => ({ configure: async () => { state.calls.push(['endpoint', url]); } }),
       connection: (target) => ({
         find: async () => { state.calls.push(['find', target]); return state.found; },
         save: async (value) => { if (state.fail) throw new Error('vault down'); state.calls.push(['save', value]); },
         keep: async () => { state.calls.push(['keep']); },
       }),
     });`,
  );
  for (const name of Object.keys(process.env)) if (name.startsWith('OPENCODE_')) vi.stubEnv(name, undefined);
  vi.stubEnv('ANTHROPIC_BASE_URL', undefined);
  vi.stubEnv('NANOCLAW_GATEWAY_PROVIDER', 'fixture');
  process.chdir(root);
});
afterEach(() => {
  process.chdir(cwd);
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

const envFile = () => (fs.existsSync('.env') ? fs.readFileSync('.env', 'utf8') : '');
const containerEnv = () =>
  getProviderContainerConfig('opencode')!({
    sessionDir: root,
    agentGroupId: 'fixture',
    hostEnv: {},
  } as never).env;

describe('Venice setup', () => {
  it('scopes the key to Venice and reaches the container through the installed provider', async () => {
    fs.writeFileSync('.env', 'OPENCODE_AUTH_MODE=chatgpt\nKEEP=1\n');
    await runVeniceSetup();

    const { calls } = store.__veniceGateway;
    expect(calls.map(([name]) => name)).toEqual(['find', 'save', 'endpoint']);
    expect(calls[0][1]).toMatchObject({
      kind: 'api-key',
      host: 'api.venice.ai',
      provider: 'opencode',
      injection: { headerName: 'Authorization', valueFormat: 'Bearer {value}' },
    });
    expect(calls[1]).toEqual(['save', 'fixture-key']);

    expect(containerEnv()).toMatchObject({
      OPENCODE_PROVIDER: 'venice',
      OPENCODE_BASE_URL: 'https://api.venice.ai/api/v1',
      OPENCODE_MODEL: 'venice/fixture',
      // Unset, OpenCode picks its own small model from the catalog.
      OPENCODE_SMALL_MODEL: 'venice/fixture',
      OPENCODE_AUTH_MODE: 'api-key',
    });
    // The gateway approves model traffic only to the domains OpenCode declares.
    expect(openCodeModelDomains()).toContain('api.venice.ai');
    expect(envFile()).toContain('KEEP=1');
    expect(envFile()).not.toContain('fixture-key');
    expect(ui.warnings).toEqual([]);
  });

  it('keeps a stored key on a blank answer', async () => {
    store.__veniceGateway.found = { reusable: true };
    ui.key = '';
    await runVeniceSetup();
    expect(store.__veniceGateway.calls.map(([name]) => name)).toEqual(['find', 'keep', 'endpoint']);
  });

  it('leaves the saved backend alone when the operator declines or the vault fails', async () => {
    const before = 'OPENCODE_PROVIDER=openrouter\nOPENCODE_MODEL=openrouter/x\n';
    fs.writeFileSync('.env', before);
    ui.move = false;
    await expect(runVeniceSetup()).rejects.toThrow('cancelled');
    ui.move = true;
    store.__veniceGateway.fail = true;
    await expect(runVeniceSetup()).rejects.toThrow('vault down');
    expect(envFile()).toBe(before);
  });

  it('refuses an exported value that would override the saved one', async () => {
    vi.stubEnv('OPENCODE_PROVIDER', 'openai');
    await expect(runVeniceSetup()).rejects.toThrow('exported OPENCODE_PROVIDER');
    expect(store.__veniceGateway.calls).toEqual([]);
  });

  it('warns about a model the image does not know and about leftover model overrides', async () => {
    fs.writeFileSync('.env', 'OPENCODE_MODEL_CONTEXT_LIMIT=8000\n');
    ui.model = 'venice/newer';
    await runVeniceSetup();
    expect(ui.warnings).toEqual([
      expect.stringContaining('not in the agent image'),
      expect.stringContaining('OPENCODE_MODEL_CONTEXT_LIMIT still set'),
    ]);
  });

  it('lists only the models that can call tools, from the image as built', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await runVeniceCli(['--list']);
    expect(log).toHaveBeenCalledWith('venice/fixture');
    expect(catalog.args).not.toContain('--refresh');
    log.mockRestore();
  });
});
