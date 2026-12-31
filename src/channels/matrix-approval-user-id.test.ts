/**
 * An owner's answer to an approval card on Matrix counts as the owner's.
 * Runs the real channel factory, approvals handler and central DB; the platform
 * adapter and the bridge's dispatch are fake.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { ChannelAdapter, ChannelRegistration, ChannelSetup } from './adapter.js';

const { fake } = vi.hoisted(() => ({
  fake: { registration: undefined as unknown, host: undefined as unknown },
}));

vi.mock('../log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));
vi.mock('../env.js', () => ({
  readEnvFile: () => ({ MATRIX_BASE_URL: 'https://matrix.example.org', MATRIX_ACCESS_TOKEN: 'token' }),
}));
vi.mock('./channel-registry.js', async (original) => ({
  ...(await original<typeof import('./channel-registry.js')>()),
  registerChannelAdapter: (_name: string, registration: unknown) => {
    fake.registration = registration;
  },
}));
vi.mock('@beeper/chat-adapter-matrix', () => ({
  createMatrixAdapter: () => ({
    liveSyncReady: true,
    isDM: () => true,
    channelIdFromThreadId: (id: string) => id,
    initialize: vi.fn(),
    postMessage: vi.fn(),
    editMessage: vi.fn(),
    extractAttachments: vi.fn(),
    startTyping: vi.fn(),
    openDM: vi.fn(),
  }),
}));
vi.mock('./chat-sdk-bridge.js', () => ({
  createChatSdkBridge: () => ({
    setup: async (hostConfig: ChannelSetup) => {
      fake.host = hostConfig;
    },
    teardown: async () => undefined,
  }),
}));

import { closeDb, createAgentGroup, initTestDb, runMigrations } from '../db/index.js';
import { createPendingApproval, createSession } from '../db/sessions.js';
import { registerApprovalHandler } from '../modules/approvals/index.js';
import { grantRole } from '../modules/permissions/db/user-roles.js';
import { upsertUser } from '../modules/permissions/db/users.js';
import { dispatchResponse } from '../response-registry.js';
import './matrix.js';

const OWNER = '@owner:example.org';
const approved = vi.fn(async () => {});
registerApprovalHandler('matrix_test', approved);

beforeEach(async () => {
  approved.mockClear();
  await runMigrations(await initTestDb());
  const now = new Date().toISOString();
  await upsertUser({ id: `matrix:${OWNER}`, kind: 'matrix', display_name: 'Owner', created_at: now });
  await grantRole({
    user_id: `matrix:${OWNER}`,
    role: 'owner',
    agent_group_id: null,
    granted_by: null,
    granted_at: now,
  });
  await createAgentGroup({ id: 'ag-1', name: 'Agent', folder: 'agent', agent_provider: null, created_at: now });
  await createSession({
    id: 'sess-1',
    agent_group_id: 'ag-1',
    messaging_group_id: null,
    thread_id: null,
    agent_provider: null,
    status: 'active',
    container_status: 'stopped',
    last_active: now,
    created_at: now,
  });
  await createPendingApproval({
    approval_id: 'appr-1',
    session_id: 'sess-1',
    request_id: 'appr-1',
    action: 'matrix_test',
    payload: '{}',
    created_at: now,
    title: 'Install',
    question: 'Install ripgrep?',
    options_json: '[]',
    channel_type: 'matrix',
    platform_id: `matrix:${OWNER}`,
    instance: 'matrix',
    platform_message_id: '$card',
  });
  const adapter = (await (fake.registration as ChannelRegistration).factory()) as ChannelAdapter;
  await adapter.setup({
    onInbound: vi.fn(),
    onInboundEvent: vi.fn(),
    onMetadata: vi.fn(),
    onAction: (questionId, value, userId, address) =>
      dispatchResponse({
        questionId,
        value,
        userId,
        channelType: 'matrix',
        instance: 'matrix',
        messageId: address?.messageId,
        platformId: `matrix:${OWNER}`,
        threadId: null,
      }),
  });
});

afterEach(async () => {
  await closeDb();
});

it.each([
  ['the owner', 1, OWNER],
  ['someone else', 0, '@stranger:example.org'],
])('an approval by %s runs the action %i time(s)', async (_who, runs, userId) => {
  await (fake.host as ChannelSetup).onAction('appr-1', 'approve', userId, undefined as never);

  expect(approved).toHaveBeenCalledTimes(runs);
});
