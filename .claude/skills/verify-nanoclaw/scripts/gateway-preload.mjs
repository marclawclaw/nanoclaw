/**
 * `node --import` preload: registers a credential gateway named "verify" through
 * NanoClaw's own gateway seam, so the target's source stays untouched. It holds
 * no secrets; it only points agent containers at the scripted model server.
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const registry = path.join(process.cwd(), 'dist/gateway-providers/gateway-provider-registry.js');
const { registerGatewayProvider } = await import(pathToFileURL(registry).href);
const endpoint = 'host.docker.internal';

registerGatewayProvider({
  kind: 'verify',
  agentSkills: [],
  sessions: {
    async ensure() {
      return {
        contribution: {
          env: {
            ANTHROPIC_BASE_URL: `http://${endpoint}:${process.env.NC_VERIFY_MODEL_PORT}`,
            ANTHROPIC_AUTH_TOKEN: 'verify-no-secret',
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          },
          networkAccess: { endpoint, target: { kind: 'host' } },
        },
      };
    },
  },
  approvals: {
    // No gateway approvals are emitted; stay subscribed until shutdown.
    subscribe: (_decide, signal) =>
      new Promise((resolve) => {
        if (signal.aborted) return resolve();
        const keepAlive = setInterval(() => {}, 60_000);
        signal.addEventListener('abort', () => (clearInterval(keepAlive), resolve()), { once: true });
      }),
  },
});
