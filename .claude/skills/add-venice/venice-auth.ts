import path from 'node:path';
import { pathToFileURL } from 'node:url';

import * as p from '@clack/prompts';

import { getCredentialStore } from '../setup/gateways/credential-store.js';
import { removeEnvVar, upsertEnvVars } from '../setup/set-env.js';
import { readEnvFile } from '../src/env.js';
import { discoverRuntimeModels, validateModel } from './opencode-model-config.js';
import { createOpenCodeVault } from './opencode-vault.js';

const PROVIDER = 'venice';
const HOST = 'api.venice.ai';
const BASE_URL = `https://${HOST}/api/v1`;

const CATALOG_OVERRIDE_VARS = [
  'OPENCODE_MODEL_CONTEXT_LIMIT',
  'OPENCODE_MODEL_OUTPUT_LIMIT',
  'OPENCODE_MODEL_INPUT_MODALITIES',
];
const MANUAL_MODEL = 'Enter a model id manually';

function answer<T>(value: T): Exclude<T, symbol> {
  if (p.isCancel(value)) throw new Error('Venice setup cancelled; saved defaults are unchanged.');
  return value as Exclude<T, symbol>;
}

function rejectConflictingExports(defaults: Record<string, string>): void {
  for (const [name, value] of Object.entries(defaults)) {
    if (process.env[name] !== undefined && process.env[name] !== value) {
      throw new Error(`An exported ${name} overrides this setup. Unset it and run this again.`);
    }
  }
}

async function chooseModel(known: string[], current?: string): Promise<string> {
  if (known.length) {
    const choice = answer(
      await p.autocomplete<string>({
        message: 'Which Venice model should OpenCode use? Type to search.',
        options: [...known, MANUAL_MODEL].map((value) => ({ value, label: value })),
        initialValue: current && known.includes(current) ? current : undefined,
        maxItems: 10,
        filter: (search, { value }) => value === MANUAL_MODEL || value.includes(search.trim().toLowerCase()),
      }),
    );
    if (choice !== MANUAL_MODEL) return choice;
  }
  return answer(
    await p.text({
      message: 'Venice model id',
      placeholder: `${PROVIDER}/<model-id>`,
      validate: (value) => validateModel(String(value ?? '').trim(), PROVIDER),
    }),
  ).trim();
}

export async function runVeniceSetup(): Promise<void> {
  const backend = { OPENCODE_PROVIDER: PROVIDER, OPENCODE_BASE_URL: BASE_URL };
  rejectConflictingExports({ ...backend, OPENCODE_AUTH_MODE: '' });

  const saved = readEnvFile(['OPENCODE_PROVIDER', 'OPENCODE_MODEL', ...CATALOG_OVERRIDE_VARS]);
  if (saved.OPENCODE_PROVIDER && saved.OPENCODE_PROVIDER !== PROVIDER) {
    const move = answer(
      await p.confirm({
        message: `Every OpenCode group on this install shares one backend, now ${saved.OPENCODE_PROVIDER}. Move them all to Venice?`,
        initialValue: false,
      }),
    );
    if (!move) throw new Error('Venice setup cancelled; saved defaults are unchanged.');
  }

  const endpoint = (await getCredentialStore()).modelEndpoint?.(BASE_URL);
  const vault = createOpenCodeVault({
    name: 'OpenCode venice',
    kind: 'api-key',
    host: HOST,
    injection: { headerName: 'Authorization', valueFormat: 'Bearer {value}' },
  });
  const canKeep = Boolean((await vault.find())?.reusable);

  // The image's own catalog, not a refreshed one: a model the agent container
  // does not know has no context window there, and OpenCode never compacts it.
  let known: string[] = [];
  try {
    known = discoverRuntimeModels(PROVIDER);
  } catch {
    p.log.warn('Could not list Venice models from the agent image. Enter a model id manually.');
  }
  const model = await chooseModel(known, saved.OPENCODE_MODEL);
  const defaults = { ...backend, OPENCODE_MODEL: model, OPENCODE_SMALL_MODEL: model };
  rejectConflictingExports(defaults);

  const key = String(
    answer(
      await p.password({
        message: canKeep ? 'Venice API key (leave blank to keep the stored one)' : 'Venice API key',
        validate: (value) => (canKeep || String(value ?? '').trim() ? undefined : 'Required.'),
      }),
    ) ?? '',
  ).trim();
  if (key) await vault.save(key);
  else await vault.keep();
  await endpoint?.configure();

  upsertEnvVars(defaults);
  removeEnvVar('OPENCODE_AUTH_MODE');

  if (known.length && !known.includes(model)) {
    p.log.warn(
      `${model} is not in the agent image's catalog. Set OPENCODE_MODEL_CONTEXT_LIMIT in .env, or long sessions will not compact.`,
    );
  }
  const overrides = CATALOG_OVERRIDE_VARS.filter((name) => process.env[name] ?? saved[name]);
  if (overrides.length) {
    p.log.warn(`${overrides.join(', ')} still set. They override the catalog, so check they match ${model}.`);
  }
  p.log.success(`OpenCode now uses ${model}. Restart the NanoClaw host to apply it.`);
}

export async function runVeniceCli(args: string[]): Promise<void> {
  if (!args.length) return runVeniceSetup();
  if (args.length !== 1 || args[0] !== '--list') throw new Error('Usage: venice-auth.ts [--list]');
  console.log(discoverRuntimeModels(PROVIDER).join('\n'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runVeniceCli(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'Venice setup failed');
    process.exitCode = 1;
  });
}
