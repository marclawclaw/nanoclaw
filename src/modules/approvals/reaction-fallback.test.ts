/**
 * Coverage for the reaction-fallback approval path (Feature C).
 *
 * Channels without interactive buttons (Matrix) render an approval card's
 * Approve/Reject buttons as inert text — onAction never fires, so an admin
 * cannot resolve an approval by clicking. The fallback lets an admin react to
 * the card (✅/👍 → approve, ❌/👎 → reject); the bridge maps the reacted-to
 * message id back to the pending approval and drives the same onAction path.
 *
 * Two halves are tested here:
 *   - the emoji → decision mapping (pure helper, exported from the bridge)
 *   - the message-id ⇆ approval round-trip in the DB layer that the bridge's
 *     reaction handler relies on for the reverse lookup.
 */
import * as fs from 'fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { initTestDb, closeDb, runMigrations } from '../../db/index.js';
import {
  createPendingApproval,
  setApprovalPlatformMessageId,
  getPendingApprovalByPlatformMessageId,
  getPendingApprovalsWithMessageId,
} from '../../db/sessions.js';
import { approvalReactionDecision } from '../../channels/chat-sdk-bridge.js';

const TEST_DIR = '/tmp/nanoclaw-test-reaction-fallback';

function now(): string {
  return new Date().toISOString();
}

describe('approvalReactionDecision', () => {
  it('maps approve emojis (raw unicode and shortcode) to "approve"', () => {
    expect(approvalReactionDecision(undefined, '✅')).toBe('approve');
    expect(approvalReactionDecision(undefined, '👍')).toBe('approve');
    expect(approvalReactionDecision('white_check_mark', undefined)).toBe('approve');
    expect(approvalReactionDecision('thumbsup', undefined)).toBe('approve');
  });

  it('maps reject emojis (raw unicode and shortcode) to "reject"', () => {
    expect(approvalReactionDecision(undefined, '❌')).toBe('reject');
    expect(approvalReactionDecision(undefined, '👎')).toBe('reject');
    expect(approvalReactionDecision('x', undefined)).toBe('reject');
    expect(approvalReactionDecision('thumbsdown', undefined)).toBe('reject');
  });

  it('returns null for unrelated emojis', () => {
    expect(approvalReactionDecision('eyes', '👀')).toBeNull();
    expect(approvalReactionDecision(undefined, '🎉')).toBeNull();
    expect(approvalReactionDecision(undefined, undefined)).toBeNull();
  });

  it('matches emojis carrying the U+FE0F/U+FE0E variation selector', () => {
    // Element sends "✅️"/"👍️" (glyph + U+FE0F) — must still resolve.
    expect(approvalReactionDecision(undefined, '✅️')).toBe('approve');
    expect(approvalReactionDecision(undefined, '\u{1F44D}️')).toBe('approve');
    expect(approvalReactionDecision(undefined, '❌️')).toBe('reject');
    expect(approvalReactionDecision(undefined, '\u{1F44E}️')).toBe('reject');
  });
});

describe('approval card message-id reverse lookup', () => {
  beforeEach(() => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true, force: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });
    const db = initTestDb();
    runMigrations(db);

    createPendingApproval({
      approval_id: 'appr-react-1',
      session_id: null,
      request_id: 'appr-react-1',
      action: 'install_packages',
      payload: JSON.stringify({ apt: ['ripgrep'] }),
      created_at: now(),
      title: 'Install packages',
      options_json: JSON.stringify([]),
    });
  });

  afterEach(() => {
    closeDb();
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it('resolves an approval from the delivered card message id', () => {
    setApprovalPlatformMessageId('appr-react-1', 'matrix', '$event-abc:matrix.org');
    const found = getPendingApprovalByPlatformMessageId('matrix', '$event-abc:matrix.org');
    expect(found?.approval_id).toBe('appr-react-1');
  });

  it('scopes the lookup by channel type so message ids never collide cross-platform', () => {
    setApprovalPlatformMessageId('appr-react-1', 'matrix', 'shared-id');
    expect(getPendingApprovalByPlatformMessageId('matrix', 'shared-id')?.approval_id).toBe('appr-react-1');
    expect(getPendingApprovalByPlatformMessageId('telegram', 'shared-id')).toBeUndefined();
  });

  it('returns undefined for a message id with no approval', () => {
    expect(getPendingApprovalByPlatformMessageId('matrix', 'no-such-event')).toBeUndefined();
  });

  it('lists pending approvals with a delivered card id (poll source)', () => {
    // no card id yet → not listed (nothing to poll a reaction on)
    expect(getPendingApprovalsWithMessageId('matrix')).toHaveLength(0);

    setApprovalPlatformMessageId('appr-react-1', 'matrix', '$card-1:matrix.org');
    const listed = getPendingApprovalsWithMessageId('matrix');
    expect(listed.map((a) => a.approval_id)).toEqual(['appr-react-1']);
    expect(listed[0].platform_message_id).toBe('$card-1:matrix.org');

    // scoped by channel type
    expect(getPendingApprovalsWithMessageId('telegram')).toHaveLength(0);
  });
});
