/**
 * Settings and connections for a OneCLI this install shares with others, on
 * another machine: how to reach it on port 443 alone, and with what.
 *
 * ONECLI_IDENTITY_KEYS   machine identities' auth keys (`oc_auth_...`), one per
 *                        vault this install uses, comma-separated. They take
 *                        the place of ONECLI_API_KEY: each starts sessions on
 *                        its own vault and can do nothing else.
 * ONECLI_APPROVE_KEY     optional: an API key with only Approve, for approval
 *                        cards in chat. Unset: approvals are answered in the
 *                        OneCLI dashboard. It reaches every vault its owner can
 *                        use, so it is never needed and never assumed.
 * ONECLI_GATEWAY_URL     the gateway behind the web server, e.g.
 *                        `https://onecli.example.com/gw`. Set: agents use the
 *                        relay on this host (onecli-relay.ts).
 * ONECLI_RELAY_ADDRESS   where the relay listens; default the docker0 address.
 * ONECLI_RELAY_PORT      default 10257.
 * ONECLI_RELAY_PRIVATE_HOSTS  private destinations agents may reach directly.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SHARED_SETTINGS = [
  'ONECLI_IDENTITY_KEYS',
  'ONECLI_APPROVE_KEY',
  'ONECLI_GATEWAY_URL',
  'ONECLI_RELAY_ADDRESS',
  'ONECLI_RELAY_PORT',
  'ONECLI_RELAY_PRIVATE_HOSTS',
] as const;

export interface SharedSettings {
  identityKeys: string[];
  approveKey?: string;
  gatewayUrl?: string;
  relayAddress?: string;
  relayPort: number;
  privateHosts: string[];
}

const list = (value: string | undefined) =>
  (value ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);

/** Reads the settings; a wrong one throws a message that never holds a key. */
export function sharedSettings(values: Partial<Record<(typeof SHARED_SETTINGS)[number], string>>): SharedSettings {
  const identityKeys = list(values.ONECLI_IDENTITY_KEYS);
  if (!identityKeys.every((key) => /^oc_auth_[A-Za-z0-9_]+$/.test(key))) {
    throw new Error("ONECLI_IDENTITY_KEYS must hold machine identities' auth keys (oc_auth_...), comma-separated");
  }
  const gatewayUrl = values.ONECLI_GATEWAY_URL?.trim().replace(/\/+$/, '') || undefined;
  if (gatewayUrl) {
    const url = URL.canParse(gatewayUrl) ? new URL(gatewayUrl) : undefined;
    // The session token goes to this address, so it never crosses a network in clear text.
    const loopback = url?.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    if (!url || !(url.protocol === 'https:' || loopback) || url.username || url.password || url.search || url.hash) {
      throw new Error('ONECLI_GATEWAY_URL must be an https:// address such as https://onecli.example.com/gw');
    }
  }
  const relayPort = Number(values.ONECLI_RELAY_PORT || 10257);
  if (!Number.isInteger(relayPort) || relayPort < 1 || relayPort > 65535) {
    throw new Error('ONECLI_RELAY_PORT must be a port number');
  }
  return {
    identityKeys,
    approveKey: values.ONECLI_APPROVE_KEY?.trim() || undefined,
    gatewayUrl,
    relayAddress: values.ONECLI_RELAY_ADDRESS?.trim() || undefined,
    relayPort,
    privateHosts: list(values.ONECLI_RELAY_PRIVATE_HOSTS),
  };
}

/** What an identity's connection offers of the SDK, as this install uses it. */
export interface IdentityConnection {
  me(): Promise<{ identity: { kind: string; name: string; vaultId: string | null } }>;
}

/**
 * Each vault's connection. An identity says itself which vault it is of, so
 * nobody writes that down twice. One that is refused stops only its own vault.
 */
export class IdentityPool<T extends IdentityConnection> {
  private readonly byVault = new Map<string, T>();
  private readonly unread: Set<T>;

  constructor(connections: readonly T[]) {
    this.unread = new Set(connections);
  }

  async of(vaultId: string): Promise<T> {
    let failure: unknown;
    if (!this.byVault.has(vaultId)) {
      for (const connection of this.unread) {
        try {
          const { identity } = await connection.me();
          if (identity.kind !== 'machine' || !identity.vaultId) {
            throw new Error(`"${identity.name}" is a ${identity.kind}, not a machine identity of one vault`);
          }
          if (this.byVault.has(identity.vaultId)) {
            throw new Error(`"${identity.name}" is a second identity of vault ${identity.vaultId}`);
          }
          this.byVault.set(identity.vaultId, connection);
          this.unread.delete(connection);
          // eslint-disable-next-line no-catch-all/no-catch-all -- thrown below unless another key is the vault's
        } catch (err) {
          failure = err;
        }
      }
    }
    const connection = this.byVault.get(vaultId);
    if (connection) return connection;
    throw failure ?? new Error(`ONECLI_IDENTITY_KEYS holds no machine identity of vault ${vaultId}`);
  }
}

/** The address containers reach this host on: Docker's bridge on Linux, loopback where Docker runs in a VM. */
export function relayAddress(
  configured: string | undefined,
  platform: NodeJS.Platform = os.platform(),
  interfaces = os.networkInterfaces(),
): string {
  if (configured) return configured;
  if (platform !== 'linux') return '127.0.0.1';
  const bridge = interfaces.docker0?.find((entry) => entry.family === 'IPv4')?.address;
  if (!bridge) throw new Error('OneCLI relay: this host has no docker0 address; set ONECLI_RELAY_ADDRESS');
  return bridge;
}

/** Signs the containers' relay passwords. Kept, so containers that outlive a host restart still get in. */
export function relaySecret(dataDir: string): Buffer {
  const file = path.join(dataDir, 'onecli', 'relay-secret');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  if (!fs.existsSync(file)) {
    const temporary = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, randomBytes(32).toString('hex'), { mode: 0o600 });
    fs.renameSync(temporary, file);
  }
  const secret = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'hex');
  if (secret.length !== 32) throw new Error(`${file} must hold 32 bytes in hex; delete it to make a new one`);
  return secret;
}
