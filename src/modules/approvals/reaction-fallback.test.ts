/**
 * Resolving an approval by reacting to its card, for channels that show the
 * card without buttons (Matrix).
 *
 * Drives the real Chat SDK dispatcher, bridge, response dispatch, approvals
 * handler and central DB; only the platform adapter is fake.
 */
import { getEmoji, type Adapter, type Chat } from 'chat';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ChannelAdapter, ChannelSetup } from '../../channels/adapter.js';
import { approvalReactionDecision, createChatSdkBridge } from '../../channels/chat-sdk-bridge.js';
import { createAgentGroup } from '../../db/agent-groups.js';
import { closeDb, initTestDb, runMigrations } from '../../db/index.js';
import { createPendingApproval, createSession, getPendingApproval } from '../../db/sessions.js';
import { dispatchResponse } from '../../response-registry.js';
import type { PendingApproval } from '../../types.js';
import { grantRole } from '../permissions/db/user-roles.js';
import { upsertUser } from '../permissions/db/users.js';
import { registerApprovalHandler } from './index.js';

vi.mock('../../container-runner.js', () => ({ wakeContainer: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../request-wake.js', () => ({ requestWake: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../webhook-server.js', () => ({ registerWebhookAdapter: vi.fn() }));
vi.mock('../../session-manager.js', async () => ({
  ...(await vi.importActual<typeof import('../../session-manager.js')>('../../session-manager.js')),
  writeSessionMessage: vi.fn(),
}));

const ROOM = 'fake:room-1';
const USER_CHAT = 'fake:@owner';
const CARD = 'card-1';
const now = () => new Date().toISOString();

const apply = vi.fn().mockResolvedValue(undefined);
registerApprovalHandler('reaction_test', apply);
const editMessage = vi.fn();
const postEphemeral = vi.fn();
let bridge: ChannelAdapter;
let onAction: ReturnType<typeof vi.fn<ChannelSetup['onAction']>>;

async function startBridge(): Promise<void> {
  const adapter = {
    name: 'fake',
    initialize: async () => {},
    // As the Matrix adapter: a DM room's chat is keyed by its user.
    channelIdFromThreadId: (threadId: string) => (threadId === ROOM ? USER_CHAT : threadId),
    isDM: () => true,
    editMessage,
    postEphemeral,
  } as unknown as Adapter;
  bridge = createChatSdkBridge({ adapter, supportsThreads: false });
  // As src/index.ts wires it.
  onAction = vi.fn<ChannelSetup['onAction']>((questionId, value, userId, address) =>
    dispatchResponse({
      questionId,
      value,
      userId,
      channelType: 'fake',
      instance: address?.instance ?? 'fake',
      messageId: address?.messageId,
      platformId: address?.platformId ?? '',
      threadId: null,
    }),
  );
  await bridge.setup({ onInbound: () => {}, onInboundEvent: () => {}, onMetadata: () => {}, onAction });
}

async function react(
  rawEmoji: string,
  over: { userId?: string; added?: boolean; isMe?: boolean; threadId?: string } = {},
): Promise<void> {
  const chat = (bridge as unknown as { _chat: Chat })._chat;
  await chat.processReaction({
    adapter: chat.getAdapter('fake'),
    threadId: over.threadId ?? ROOM,
    messageId: CARD,
    emoji: getEmoji(rawEmoji),
    rawEmoji,
    added: over.added ?? true,
    user: {
      userId: over.userId ?? 'owner',
      userName: over.userId ?? 'owner',
      fullName: '',
      isBot: false,
      isMe: over.isMe ?? false,
    },
    raw: {},
  });
  await Promise.all(onAction.mock.results.map((r) => r.value));
}

const createCard = (over: Partial<PendingApproval> = {}) =>
  createPendingApproval({
    approval_id: 'appr-1',
    session_id: 'sess-1',
    request_id: 'appr-1',
    action: 'reaction_test',
    payload: '{}',
    created_at: now(),
    title: 'Install packages',
    question: 'Install ripgrep?',
    options_json: JSON.stringify([
      { label: 'Approve', selectedLabel: '✅ Approved', value: 'approve' },
      { label: 'Reject', selectedLabel: '❌ Rejected', value: 'reject' },
    ]),
    channel_type: 'fake',
    platform_id: USER_CHAT,
    instance: 'fake',
    platform_message_id: CARD,
    ...over,
  });

beforeEach(async () => {
  vi.clearAllMocks();
  await runMigrations(await initTestDb());
  await createAgentGroup({ id: 'ag-1', name: 'Agent', folder: 'agent', agent_provider: null, created_at: now() });
  await createSession({
    id: 'sess-1',
    agent_group_id: 'ag-1',
    messaging_group_id: null,
    thread_id: null,
    agent_provider: null,
    status: 'active',
    container_status: 'stopped',
    last_active: now(),
    created_at: now(),
  });
  await upsertUser({ id: 'fake:owner', kind: 'fake', display_name: 'Owner', created_at: now() });
  await grantRole({
    user_id: 'fake:owner',
    role: 'owner',
    agent_group_id: null,
    granted_by: null,
    granted_at: now(),
  });
});

afterEach(async () => {
  await bridge?.teardown();
  await closeDb();
});

describe('approvalReactionDecision', () => {
  it.each(['✅', '👍', '✅\uFE0F', '👍\uFE0F', '👍\uFE0E', '👍🏽', '+1', '+1::skin-tone-3', 'white_check_mark'])(
    '%s approves',
    (raw) => expect(approvalReactionDecision(undefined, raw)).toBe('approve'),
  );
  it.each(['❌', '👎', '❌\uFE0F', '👎\uFE0F', '-1', 'x'])('%s rejects', (raw) =>
    expect(approvalReactionDecision(undefined, raw)).toBe('reject'),
  );
  it("reads the Chat SDK's emoji name when the raw key is unknown", () => {
    expect(approvalReactionDecision('thumbs_up', 'like')).toBe('approve');
    expect(approvalReactionDecision('thumbs_down', undefined)).toBe('reject');
  });
  it.each(['👀', '🎉', '', undefined])('%s decides nothing', (raw) =>
    expect(approvalReactionDecision(undefined, raw)).toBeNull(),
  );
});

describe('a reaction on an approval card', () => {
  it('approves: runs the action and shows the decision on the card', async () => {
    await startBridge();
    await createCard();
    await react('👍\uFE0F');

    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledWith(expect.objectContaining({ userId: 'fake:owner' }));
    expect(await getPendingApproval('appr-1')).toBeUndefined();
    await vi.waitFor(() => expect(editMessage).toHaveBeenCalledWith(ROOM, CARD, expect.anything()));
    expect(JSON.stringify(editMessage.mock.calls[0][2])).toContain('✅ Approved by owner');
  });

  it('rejects: drops the request without running it', async () => {
    await startBridge();
    await createCard();
    await react('❌');

    expect(apply).not.toHaveBeenCalled();
    expect(await getPendingApproval('appr-1')).toBeUndefined();
    await vi.waitFor(() => expect(editMessage).toHaveBeenCalled());
    expect(JSON.stringify(editMessage.mock.calls[0][2])).toContain('❌ Rejected by owner');
  });

  it('from a non-admin is refused by the approvals handler', async () => {
    await startBridge();
    await createCard();
    await react('✅', { userId: 'stranger' });

    expect(await onAction.mock.results[0].value).toBe('refused');
    expect(apply).not.toHaveBeenCalled();
    expect((await getPendingApproval('appr-1'))?.status).toBe('pending');
    expect(editMessage).not.toHaveBeenCalled();
  });

  it('finds a card whose chat is keyed by its room', async () => {
    await startBridge();
    await createCard({ platform_id: ROOM });
    await react('✅');
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it('finds a card stored without an instance', async () => {
    await startBridge();
    await createCard({ instance: null });
    await react('✅');
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['an unrelated emoji', '👀', {}],
    ['a removed reaction', '✅', { added: false }],
    ["the bot's own reaction", '✅', { isMe: true }],
    ['the same message id in another chat', '✅', { threadId: 'fake:room-2' }],
  ])('%s decides nothing', async (_name, emoji, over) => {
    await startBridge();
    await createCard();
    await react(emoji, over);
    expect(onAction).not.toHaveBeenCalled();
    expect((await getPendingApproval('appr-1'))?.status).toBe('pending');
  });

  it.each([
    ['channel type', { channel_type: 'other', instance: 'fake' }],
    ['adapter instance', { instance: 'fake-two' }],
  ])("a card on another %s isn't matched", async (_name, over) => {
    await startBridge();
    await createCard(over);
    await react('✅');
    expect(onAction).not.toHaveBeenCalled();
    expect((await getPendingApproval('appr-1'))?.status).toBe('pending');
  });
});
