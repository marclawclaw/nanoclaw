/**
 * A homeserver small enough to read: only what the bot's client calls, and
 * the two rules about keys that matter here. As on a real homeserver,
 *   - while a one-time key is waiting for a sender, an upload with the same ID
 *     and a different key is refused with "One time key … already exists"
 *     (Synapse: _upload_one_time_keys_for_user in handlers/e2e_keys.py);
 *   - claiming a key hands it to a sender and lowers the count that /sync
 *     reports, which makes the bot generate and upload more.
 */
import http from 'http';
import type { AddressInfo } from 'net';

export const USER = '@bot:localhost';
export const DEVICE = 'VERIFYBOT';

/* eslint-disable @typescript-eslint/no-explicit-any */
export class Homeserver {
  identities: string[] = []; // every distinct ed25519 device key uploaded
  keys = new Map<string, string>(); // one-time key ID -> public key, unclaimed
  uploads = 0; // one-time keys accepted so far
  refused: string[] = []; // error text of refused uploads
  /** Unclaimed key IDs for which the bot now offers a different key: it no longer holds the ones here. */
  lostKeys = new Set<string>();
  baseUrl = '';
  /** Called after an upload is stored, before the bot gets its response. */
  onUpload: (newKeys: number) => void | Promise<void> = () => {};
  private batch = 0;
  private accountData = new Map<string, unknown>();
  private waiting: Array<() => void> = [];
  private server = http.createServer((req, res) => void this.handle(req, res));

  async start(): Promise<void> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.baseUrl = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  stop(): void {
    this.server.closeAllConnections();
    this.server.close();
  }

  /** A sender claims `n` keys: they leave the server and the bot hears the new count. */
  claim(n: number): void {
    for (const id of [...this.keys.keys()].slice(0, n)) this.keys.delete(id);
    this.wake();
  }

  /** Answer any /sync that is being held open. */
  wake(): void {
    for (const go of this.waiting.splice(0)) go();
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    const url = new URL(req.url!, this.baseUrl);
    const p = url.pathname.replace(/^\/_matrix\/client\/(v3|r0|v1|unstable)/, '');
    const send = (status: number, value: unknown) => {
      if (res.destroyed) return;
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(value));
    };

    if (url.pathname.endsWith('/versions')) return send(200, { versions: ['v1.1', 'v1.11'], unstable_features: {} });
    if (p === '/account/whoami') return send(200, { user_id: USER, device_id: DEVICE });
    if (p.startsWith('/pushrules')) return send(200, { global: {} });
    if (p.endsWith('/filter')) return send(200, { filter_id: '1' });
    if (p.includes('/account_data/')) {
      if (req.method === 'PUT') this.accountData.set(p, body);
      else if (!this.accountData.has(p)) return send(404, { errcode: 'M_NOT_FOUND', error: 'not found' });
      return send(200, req.method === 'PUT' ? {} : this.accountData.get(p));
    }
    if (p === '/keys/query') return send(200, { device_keys: { [USER]: {} }, failures: {} });
    if (p === '/keys/upload') return this.upload(body, send);
    if (p === '/sync') {
      if (url.searchParams.has('since') && url.searchParams.get('timeout') !== '0') {
        await new Promise<void>((r) => {
          this.waiting.push(r);
          setTimeout(r, 1000);
        });
      }
      return send(200, {
        next_batch: `s${++this.batch}`,
        device_one_time_keys_count: { signed_curve25519: this.keys.size },
        device_unused_fallback_key_types: ['signed_curve25519'],
      });
    }
    return send(404, { errcode: 'M_UNRECOGNIZED', error: `${req.method} ${p}` });
  }

  private async upload(body: any, send: (status: number, value: unknown) => void): Promise<void> {
    // Like Synapse: the device keys are stored first, even if the one-time keys are then refused.
    const identity = body.device_keys?.keys?.[`ed25519:${DEVICE}`];
    if (identity && !this.identities.includes(identity)) this.identities.push(identity);
    const offered = Object.entries((body.one_time_keys ?? {}) as Record<string, { key: string }>);
    const clashes = offered.filter(([id, { key }]) => (this.keys.get(id) ?? key) !== key).map(([id]) => id);
    if (clashes.length > 0) {
      clashes.forEach((id) => this.lostKeys.add(id));
      const error = `One time key ${clashes[0]} already exists`;
      this.refused.push(error);
      return send(400, { errcode: 'M_UNKNOWN', error });
    }
    let added = 0;
    for (const [id, { key }] of offered) {
      if (this.keys.has(id)) continue;
      this.keys.set(id, key);
      this.uploads++;
      added++;
    }
    await this.onUpload(added);
    send(200, { one_time_key_counts: { signed_curve25519: this.keys.size } });
  }
}
