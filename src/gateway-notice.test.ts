/**
 * A chat whose agent cannot start, or was stopped, because the credential
 * gateway is unavailable hears why, once per outage, and the message waits.
 */
import fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SupervisedHandle } from './drivers/session-events.js';

const { prepare } = vi.hoisted(() => ({ prepare: vi.fn() }));
vi.mock('./config.js', async () => {
  const actual = await vi.importActual<typeof import('./config.js')>('./config.js');
  const root = `/tmp/nanoclaw-test-gateway-notice-${process.pid}`;
  return { ...actual, DATA_DIR: `${root}/data`, GROUPS_DIR: `${root}/groups` };
});
vi.mock('./drivers/index.js', () => {
  const driver = { kind: 'fake', listSessions: async () => [], prepare, capabilities: () => ({}) };
  return { getSessionDriver: () => driver, isSessionEventsDriver: () => false };
});

import { isContainerRunning, killContainer, wakeContainer } from './container-runner.js';
import { ensureContainerConfig } from './db/container-configs.js';
import {
  closeDb,
  createAgentGroup,
  createMessagingGroup,
  createSession,
  initTestDb,
  runMigrations,
} from './db/index.js';
import { setDeliveryAdapter } from './delivery.js';
import { clearGatewayNotice } from './gateway-notice.js';
import { GatewaySessionError } from './gateway-providers/gateway-provider-registry.js';
import { type GatewaySessionLease, resetGatewayProvider } from './gateway-providers/index.js';
import { initSessionFolder, withExistingMailboxSession, writeSessionMessage } from './session-manager.js';
import type { Session } from './types.js';

const contribution = { networkAccess: { endpoint: 'localhost', target: { kind: 'host' as const } } };
const ensure = vi.fn(async (): Promise<GatewaySessionLease> => ({ contribution }));
const deliver = vi.fn(async (..._args: unknown[]) => 'sent');
const now = new Date().toISOString();

const session = (overrides: Partial<Session> = {}): Session => ({
  id: 'sess-1',
  agent_group_id: 'ag-1',
  messaging_group_id: 'mg-1',
  thread_id: 'thread-1',
  agent_provider: null,
  status: 'active',
  container_status: 'stopped',
  last_active: now,
  created_at: now,
  ...overrides,
});

async function start(row: Session): Promise<Session> {
  await createSession(row);
  initSessionFolder(row.agent_group_id, row.id);
  return row;
}

const sent = () => deliver.mock.calls.map((call) => JSON.parse(call[4] as string).text as string);
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

beforeEach(async () => {
  ensure.mockReset();
  deliver.mockReset();
  deliver.mockResolvedValue('sent');
  prepare.mockResolvedValue({
    key: { installSlug: 'test-install', agentGroupId: 'ag-1', sessionId: 'sess-1' },
    name: 'nanoclaw-v2-sess-1',
    start: async () => {},
    stop: async () => {},
    status: async () => ({ phase: 'running' }),
    onTerminal: () => {},
  } as unknown as SupervisedHandle);
  setDeliveryAdapter({ deliver } as never);
  resetGatewayProvider({
    kind: 'fixture',
    agentSkills: [],
    sessions: { ensure },
    approvals: { subscribe: async () => {} },
  });
  const db = await initTestDb();
  await runMigrations(db);
  await createAgentGroup({ id: 'ag-1', name: 'A', folder: 'a', agent_provider: null, created_at: now });
  await ensureContainerConfig('ag-1');
  await createMessagingGroup({
    id: 'mg-1',
    channel_type: 'telegram',
    platform_id: 'chat-1',
    instance: 'telegram-two',
    name: null,
    is_group: 0,
    unknown_sender_policy: 'public',
    created_at: now,
  } as never);
});

afterEach(async () => {
  if (isContainerRunning('sess-1')) {
    killContainer('sess-1', 'test-teardown');
    await vi.waitFor(() => expect(isContainerRunning('sess-1')).toBe(false));
  }
  clearGatewayNotice('sess-1');
  resetGatewayProvider();
  await closeDb();
  fs.rmSync(`/tmp/nanoclaw-test-gateway-notice-${process.pid}`, { recursive: true, force: true });
});

describe('gateway notice', () => {
  it("sends the provider's words to the session's chat once per outage, and again in the next one", async () => {
    const row = await start(session());
    ensure.mockRejectedValue(new GatewaySessionError('connect ECONNREFUSED', 'The vault is down.'));
    expect(await wakeContainer(row)).toBe(false);
    expect(await wakeContainer(row)).toBe(false);
    await vi.waitFor(() => expect(sent()).toEqual(['The vault is down.']));
    expect(deliver).toHaveBeenCalledWith(
      'telegram',
      'chat-1',
      'thread-1',
      'chat',
      expect.any(String),
      undefined,
      'telegram-two',
    );

    // A different reason is news.
    ensure.mockRejectedValue(new GatewaySessionError('401', 'The vault refuses my key.'));
    await wakeContainer(row);
    await vi.waitFor(() => expect(sent()).toHaveLength(2));

    ensure.mockResolvedValue({ contribution });
    expect(await wakeContainer(row)).toBe(true);
    killContainer('sess-1', 'test');
    await vi.waitFor(() => expect(isContainerRunning('sess-1')).toBe(false));
    ensure.mockRejectedValue(new GatewaySessionError('401', 'The vault is down.'));
    await wakeContainer(row);
    await vi.waitFor(() => expect(sent()).toHaveLength(3));
  });

  it('never repeats a raw error: another failure gets the plain words', async () => {
    const row = await start(session());
    ensure.mockRejectedValue(new Error('secret-looking detail'));
    await wakeContainer(row);
    await vi.waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]).toMatch(/can't answer right now/);
    expect(sent()[0]).not.toContain('secret-looking');
  });

  it('is sent on a later wake when the channel was not ready', async () => {
    const row = await start(session());
    ensure.mockRejectedValue(new GatewaySessionError('down', 'The vault is down.'));
    deliver.mockRejectedValueOnce(new Error('channel offline'));
    await wakeContainer(row);
    await settle();
    await wakeContainer(row);
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(2));
  });

  it('stays out of scheduled tasks and sessions without a chat', async () => {
    ensure.mockRejectedValue(new GatewaySessionError('down', 'The vault is down.'));
    await wakeContainer(await start(session({ thread_id: 'system:tasks:t1' })));
    await wakeContainer(await start(session({ id: 'sess-2', messaging_group_id: null, thread_id: null })));
    await settle();
    expect(deliver).not.toHaveBeenCalled();
  });

  it('tells the chat when the gateway stops an agent with work, not an idle one, and keeps the message', async () => {
    const row = await start(session());
    let report: ((reason: string, userMessage?: string) => void) | undefined;
    ensure.mockResolvedValue({ contribution, onUnavailable: (callback) => void (report = callback) });
    expect(await wakeContainer(row)).toBe(true);
    report!('probe failed', 'The vault is down.');
    await vi.waitFor(() => expect(isContainerRunning('sess-1')).toBe(false));
    await settle();
    expect(deliver).not.toHaveBeenCalled();

    await writeSessionMessage('ag-1', 'sess-1', { id: 'm1', kind: 'chat', timestamp: now, content: '{"text":"hi"}' });
    expect(await wakeContainer(row)).toBe(true);
    report!('probe failed', 'The vault is down.');
    await vi.waitFor(() => expect(sent()).toEqual(['The vault is down.']));
    expect(await withExistingMailboxSession('ag-1', 'sess-1', (mailbox) => mailbox.countDueMessages())).toBe(1);
  });
});
