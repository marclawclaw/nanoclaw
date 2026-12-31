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

const MANUAL_MODEL = 'Enter a model id manually';

interface VeniceModel {
  id: string;
  privacy?: string;
  context?: number;
  output?: number;
  inputs: string[];
}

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

/** Venice's public model list, so no key is sent. Keeps the models an agent can run on. */
async function fetchVeniceModels(): Promise<VeniceModel[]> {
  const response = await fetch(`${BASE_URL}/models?type=text`, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const { data } = (await response.json()) as { data: { id: string; model_spec?: Record<string, any> }[] };
  const models = data.flatMap(({ id, model_spec: spec }) => {
    const can = spec?.capabilities;
    if (!can?.supportsFunctionCalling || spec?.offline || validateModel(`${PROVIDER}/${id}`, PROVIDER)) return [];
    return {
      id: `${PROVIDER}/${id}`,
      privacy: spec?.privacy,
      context: spec?.availableContextTokens,
      output: spec?.maxCompletionTokens,
      inputs: [
        can.supportsVision && 'image',
        can.supportsAudioInput && 'audio',
        can.supportsVideoInput && 'video',
      ].filter(Boolean),
    };
  });
  if (!models.length) throw new Error('no usable models in the response');
  return models.sort((a, b) => a.id.localeCompare(b.id));
}

/** Models described by the catalog inside the agent image, which only changes when the image is rebuilt. */
function imageModels(): string[] {
  try {
    return discoverRuntimeModels(PROVIDER);
  } catch {
    return [];
  }
}

async function listModels(inImage: () => string[]): Promise<VeniceModel[]> {
  try {
    return await fetchVeniceModels();
  } catch (error) {
    console.error(
      `Could not read Venice's live model list (${(error as Error).message}). Using the agent image's list.`,
    );
    return inImage().map((id) => ({ id, inputs: [] }));
  }
}

/** OpenCode's description of a model its catalog lacks. An empty value leaves the setting out. */
function modelSettings(model?: VeniceModel): Record<string, string> {
  return {
    OPENCODE_MODEL_CONTEXT_LIMIT: String(model?.context ?? ''),
    OPENCODE_MODEL_OUTPUT_LIMIT: String((model?.context && model.output) || ''),
    OPENCODE_MODEL_INPUT_MODALITIES: model?.inputs.length ? ['text', ...model.inputs].join(',') : '',
  };
}

async function chooseModel(models: VeniceModel[], current?: string): Promise<string> {
  if (models.length) {
    const choice = answer(
      await p.autocomplete<string>({
        message: 'Which Venice model should OpenCode use? Type to search.',
        options: [
          ...models.map(({ id, privacy }) => ({ value: id, label: privacy ? `${id} (${privacy})` : id })),
          { value: MANUAL_MODEL, label: MANUAL_MODEL },
        ],
        initialValue: models.find(({ id }) => id === current)?.id,
        maxItems: 10,
        filter: (search, { value, label }) =>
          value === MANUAL_MODEL || (label ?? '').toLowerCase().includes(search.trim().toLowerCase()),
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

  const saved = readEnvFile(['OPENCODE_PROVIDER', 'OPENCODE_MODEL']);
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

  const inImage = imageModels();
  const models = await listModels(() => inImage);
  const model = await chooseModel(models, saved.OPENCODE_MODEL);
  const defaults = { ...backend, OPENCODE_MODEL: model, OPENCODE_SMALL_MODEL: model };

  // These settings also reach groups that name their own model, so they are
  // written only for a model the image cannot describe itself.
  const known = inImage.includes(model);
  const described = models.find(({ id }) => id === model);
  const settings = known && model === saved.OPENCODE_MODEL ? {} : modelSettings(known ? undefined : described);
  rejectConflictingExports({ ...defaults, ...settings });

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

  upsertEnvVars({ ...defaults, ...Object.fromEntries(Object.entries(settings).filter(([, value]) => value)) });
  removeEnvVar('OPENCODE_AUTH_MODE');
  for (const [name, value] of Object.entries(settings)) if (!value) removeEnvVar(name);

  if (!known && !described?.context) {
    p.log.warn(
      `The context window of ${model} is unknown. Set OPENCODE_MODEL_CONTEXT_LIMIT in .env, or long sessions will not compact.`,
    );
  }
  p.log.success(`OpenCode now uses ${model}. Restart the NanoClaw host to apply it.`);
}

export async function runVeniceCli(args: string[]): Promise<void> {
  if (!args.length) return runVeniceSetup();
  if (args.length !== 1 || args[0] !== '--list') throw new Error('Usage: venice-auth.ts [--list]');
  const models = await listModels(imageModels);
  if (!models.length) throw new Error('No Venice models found. Check the network, or build the agent image.');
  console.log(models.map(({ id, privacy, context }) => [id, privacy, context].filter(Boolean).join('\t')).join('\n'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runVeniceCli(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'Venice setup failed');
    process.exitCode = 1;
  });
}
