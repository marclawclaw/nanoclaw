/**
 * Tells a chat why nobody answers while the credential gateway is unavailable.
 *
 * Without this the message waits, retried on every sweep, and the person sees
 * only silence. Each session's chat hears one reason once per outage; a session
 * that starts again ends the outage. The message itself stays pending, so it is
 * answered when the gateway is back.
 */
import { getAgentGroup } from './db/agent-groups.js';
import { getMessagingGroup } from './db/messaging-groups.js';
import { getSession, isTaskThread } from './db/sessions.js';
import { getDeliveryAdapter } from './delivery.js';
import { GatewaySessionError } from './gateway-providers/gateway-provider-registry.js';
import { log } from './log.js';
import { withExistingMailboxSession } from './session-manager.js';

const DEFAULT_NOTICE =
  "⚠️ I can't answer right now: the gateway that holds my keys is not available. " +
  "Your message is saved, and I'll answer it when the gateway is back.";

/** What each session's chat has been told in the current outage. */
const told = new Map<string, Set<string>>();

/** The session has its gateway again: the next outage is a new one. */
export function clearGatewayNotice(sessionId: string): void {
  told.delete(sessionId);
}

/** The gateway refused or could not start a session that has a message to answer. */
export function noticeForGatewayError(sessionId: string, err: unknown): Promise<void> {
  return sendGatewayNotice(sessionId, err instanceof GatewaySessionError ? err.userMessage : undefined);
}

/** The gateway went away under a running agent. An idle agent owes nobody an answer, so its chat hears nothing. */
export async function noticeForStoppedSession(sessionId: string, userMessage?: string): Promise<void> {
  try {
    const session = await getSession(sessionId);
    const group = session && (await getAgentGroup(session.agent_group_id));
    if (!group) return;
    const busy = await withExistingMailboxSession(
      group.id,
      sessionId,
      (mailbox) => mailbox.getProcessingClaims().length > 0 || mailbox.countDueMessages() > 0,
    );
    if (!busy) return;
  } catch (err) {
    log.warn('Gateway notice skipped: the session could not be read', { sessionId, err });
    return;
  }
  await sendGatewayNotice(sessionId, userMessage);
}

/** Never throws: a chat that cannot be told must not break the wake that failed. */
async function sendGatewayNotice(sessionId: string, text = DEFAULT_NOTICE): Promise<void> {
  const already = told.get(sessionId) ?? new Set<string>();
  if (already.has(text)) return;
  already.add(text);
  told.set(sessionId, already);
  try {
    const session = await getSession(sessionId);
    if (!session?.messaging_group_id || isTaskThread(session.thread_id)) return;
    const chat = await getMessagingGroup(session.messaging_group_id);
    const adapter = getDeliveryAdapter();
    if (!chat || !adapter) throw new Error(chat ? 'no channel is ready yet' : 'its chat no longer exists');
    await adapter.deliver(
      chat.channel_type,
      chat.platform_id,
      session.thread_id,
      'chat',
      JSON.stringify({ text }),
      undefined,
      chat.instance,
    );
    log.info('Told the chat that the gateway is unavailable', { sessionId });
  } catch (err) {
    // Tried again with the next failed wake.
    already.delete(text);
    log.warn('Gateway notice could not be delivered', { sessionId, err });
  }
}
