/**
 * A homeserver small enough to read: only what the bot's client calls, one
 * encrypted room with Alice (alice.ts), and the rules that matter here. As on a
 * real homeserver,
 *   - while a one-time key is waiting for a sender, an upload with the same ID
 *     and a different key is refused with "One time key … already exists"
 *     (Synapse: _upload_one_time_keys_for_user in handlers/e2e_keys.py);
 *   - claiming a key hands it to a sender and lowers the count that /sync
 *     reports, which makes the bot generate and upload more;
 *   - a to-device message, which is how a room key travels, is delivered again
 *     until the bot syncs with a token from after it, and is then forgotten.
 */
import http from 'http';
import type { AddressInfo } from 'net';

import { ALICE, ROOM } from './alice.js';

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
  readonly user = USER;
  /** The bot's messages to Alice's device and to the room. They have left the bot when these are called. */
  onToDevice: (type: string, content: object) => void | Promise<void> = () => {};
  onRoomMessage: (event: object) => void | Promise<void> = () => {};
  /** Called when the bot confirms to-device messages, which the homeserver then forgets. */
  onForget: () => void = () => {};
  private deviceKeys: Record<string, Record<string, unknown>> = {};
  private aliceKeys: Array<[string, unknown]> = [];
  private oneTimeKeys = new Map<string, unknown>(); // the bot's, with signatures
  private mail: Array<{ batch: number; event: object }> = [];
  private timeline: Array<{ batch: number; event: object }> = [];
  private events = 0;
  /** Called after an upload is stored, before the bot gets its response. */
  onUpload: (newKeys: number) => void | Promise<void> = () => {};
  private batch = 0;
  private filter?: object; // the bot reads it back after a restart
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

  uploadForAlice(user: string, device: string, body: any): unknown {
    if (body.device_keys) this.deviceKeys[user] = { [device]: body.device_keys };
    this.aliceKeys.push(...Object.entries(body.one_time_keys ?? {}));
    return { one_time_key_counts: { signed_curve25519: this.aliceKeys.length } };
  }

  queryKeys(): unknown {
    return { device_keys: { [USER]: {}, ...this.deviceKeys }, failures: {} };
  }

  claimKeys(body: any): unknown {
    const claimed: Record<string, unknown> = {};
    for (const [user, devices] of Object.entries(body.one_time_keys as Record<string, object>)) {
      let key: [string, unknown] | undefined;
      if (user === USER) {
        const id = [...this.keys.keys()][0]!;
        key = [id, this.oneTimeKeys.get(id)];
        this.keys.delete(id);
      } else key = this.aliceKeys.shift();
      if (key) claimed[user] = { [Object.keys(devices)[0]!]: { [key[0]]: key[1] } };
    }
    return { one_time_keys: claimed, failures: {} };
  }

  toBot(sender: string, type: string, body: any): void {
    const content = Object.values((body.messages ?? body)[USER] as object)[0];
    this.mail.push({ batch: this.batch + 1, event: { sender, type, content } });
    this.wake();
  }

  roomEvent(sender: string, type: string, content: object): object {
    const event_id = `$event${++this.events}`;
    return { event_id, room_id: ROOM, sender, type, content, origin_server_ts: Date.now() };
  }

  toRoom(event: object): void {
    this.timeline.push({ batch: this.batch + 1, event });
    this.wake();
  }

  private room(): object {
    const state = (type: string, state_key: string, content: object) => ({
      event_id: `$${type}${state_key}`,
      sender: ALICE,
      origin_server_ts: 1,
      type,
      state_key,
      content,
    });
    return {
      state: {
        events: [
          state('m.room.create', '', { creator: ALICE, room_version: '10' }),
          state('m.room.member', ALICE, { membership: 'join' }),
          state('m.room.member', USER, { membership: 'join' }),
          // A new room key for every message, so each one moves the Olm session.
          state('m.room.encryption', '', { algorithm: 'm.megolm.v1.aes-sha2', rotation_period_msgs: 1 }),
        ],
      },
    };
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
    if (p.endsWith('/filter')) {
      this.filter = body;
      return send(200, { filter_id: '1' });
    }
    if (p.endsWith('/filter/1') && this.filter) return send(200, this.filter);
    if (p.includes('/account_data/')) {
      if (req.method === 'PUT') this.accountData.set(p, body);
      else if (!this.accountData.has(p)) return send(404, { errcode: 'M_NOT_FOUND', error: 'not found' });
      return send(200, req.method === 'PUT' ? {} : this.accountData.get(p));
    }
    if (p === '/keys/query') return send(200, this.queryKeys());
    if (p === '/keys/claim') return send(200, this.claimKeys(body));
    if (p.startsWith('/sendToDevice/')) {
      const content = Object.values((body.messages?.[ALICE] ?? {}) as object)[0];
      if (content) await this.onToDevice(p.split('/')[2]!, content);
      return send(200, {});
    }
    if (p.includes('/send/m.room.')) {
      const event = this.roomEvent(USER, p.split('/')[4]!, body);
      await this.onRoomMessage(event);
      return send(200, { event_id: (event as { event_id: string }).event_id });
    }
    if (p.endsWith('/members')) return send(200, { chunk: (this.room() as any).state.events.slice(1, 3) });
    if (p.endsWith('/joined_members')) return send(200, { joined: { [ALICE]: {}, [USER]: {} } });
    if (p.endsWith('/state/m.room.encryption') || p.endsWith('/state/m.room.encryption/')) {
      return send(200, (this.room() as any).state.events[3].content);
    }
    if (p === '/keys/upload') return this.upload(body, send);
    if (p === '/sync') {
      const since = Number(url.searchParams.get('since')?.slice(1) ?? -1);
      const kept = this.mail.filter((m) => m.batch > since);
      if (kept.length < this.mail.length) this.onForget();
      this.mail = kept;
      const news = () => [...this.mail, ...this.timeline].some((m) => m.batch > since);
      if (!news() && url.searchParams.has('since') && url.searchParams.get('timeout') !== '0') {
        await new Promise<void>((r) => {
          this.waiting.push(r);
          setTimeout(r, 1000);
        });
      }
      const events = this.timeline.filter((e) => e.batch > since && since >= 0).map((e) => e.event);
      const room = { ...(since < 0 ? this.room() : {}), timeline: { events, limited: false, prev_batch: 's0' } };
      return send(200, {
        next_batch: `s${++this.batch}`,
        to_device: { events: this.mail.map((m) => m.event) },
        ...(since < 0 || events.length > 0 ? { rooms: { join: { [ROOM]: room } } } : {}),
        device_one_time_keys_count: { signed_curve25519: this.keys.size },
        device_unused_fallback_key_types: ['signed_curve25519'],
      });
    }
    return send(404, { errcode: 'M_UNRECOGNIZED', error: `${req.method} ${p}` });
  }

  private async upload(body: any, send: (status: number, value: unknown) => void): Promise<void> {
    // Like Synapse: the device keys are stored first, even if the one-time keys are then refused.
    const identity = body.device_keys?.keys?.[`ed25519:${DEVICE}`];
    if (body.device_keys) this.deviceKeys[USER] = { [DEVICE]: body.device_keys };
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
      this.oneTimeKeys.set(id, body.one_time_keys[id]);
      this.keys.set(id, key);
      this.uploads++;
      added++;
    }
    await this.onUpload(added);
    send(200, { one_time_key_counts: { signed_curve25519: this.keys.size } });
  }
}
