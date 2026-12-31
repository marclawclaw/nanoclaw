/**
 * Someone who talks to the bot in an encrypted room, with the real crypto
 * library. She takes one of the bot's one-time keys for her first message, and
 * from then on their Olm session moves forward with every message, as it does
 * between two real clients.
 */
import { createRequire } from 'module';
import { pathToFileURL } from 'url';

import type { Homeserver } from './homeserver.js';

export const ALICE = '@alice:localhost';
export const ROOM = '!room:localhost';
const DEVICE = 'ALICEDEVICE';

/* eslint-disable @typescript-eslint/no-explicit-any */
export class Alice {
  /** Text of the bot's messages she could read. */
  read: string[] = [];
  private lib: any;
  private machine: any;

  constructor(private hs: Homeserver) {}

  /** `sdk` is the path of the checkout's matrix-js-sdk, so she uses the same library as the bot. */
  async init(sdk: string): Promise<void> {
    const wasm = await import(pathToFileURL(createRequire(sdk).resolve('@matrix-org/matrix-sdk-crypto-wasm')).href);
    this.lib = wasm.OlmMachine ? wasm : wasm.default;
    await this.lib.initAsync();
    this.machine = await this.lib.OlmMachine.initialize(new this.lib.UserId(ALICE), new this.lib.DeviceId(DEVICE));
    await this.sendOutgoing();
    this.hs.onToDevice = (type, content) => this.fromBot(type, content);
    this.hs.onRoomMessage = (event) => this.readRoom(event);
  }

  private async sendOutgoing(): Promise<void> {
    for (const request of await this.machine.outgoingRequests()) await this.send(request);
  }

  private async send(request: any): Promise<void> {
    const { RequestType } = this.lib;
    const body = JSON.parse(request.body);
    let response: unknown = {};
    if (request.type === RequestType.KeysUpload) response = this.hs.uploadForAlice(ALICE, DEVICE, body);
    else if (request.type === RequestType.KeysQuery) response = this.hs.queryKeys();
    else if (request.type === RequestType.KeysClaim) response = this.hs.claimKeys(body);
    else if (request.type === RequestType.ToDevice) this.hs.toBot(ALICE, request.event_type, body);
    if (request.id) await this.machine.markRequestAsSent(request.id, request.type, JSON.stringify(response));
  }

  /** Give the bot a new room key, and return the message it opens. */
  async say(text: string): Promise<object> {
    const { UserId, RoomId, EncryptionSettings } = this.lib;
    const bot = () => [new UserId(this.hs.user)];
    await this.machine.updateTrackedUsers(bot());
    await this.sendOutgoing();
    const claim = await this.machine.getMissingSessions(bot());
    if (claim) await this.send(claim);
    const settings = new EncryptionSettings();
    settings.rotationPeriodMessages = 1n;
    for (const request of await this.machine.shareRoomKey(new RoomId(ROOM), bot(), settings)) await this.send(request);
    const content = JSON.stringify({ msgtype: 'm.text', body: text });
    const encrypted = await this.machine.encryptRoomEvent(new RoomId(ROOM), 'm.room.message', content);
    return this.hs.roomEvent(ALICE, 'm.room.encrypted', JSON.parse(encrypted));
  }

  private async fromBot(type: string, content: object): Promise<void> {
    const events = JSON.stringify([{ sender: this.hs.user, type, content }]);
    const count = new Map([['signed_curve25519', 50]]);
    await this.machine.receiveSyncChanges(events, new this.lib.DeviceLists(), count);
    await this.sendOutgoing();
  }

  private async readRoom(event: object): Promise<void> {
    const { RoomId, DecryptionSettings, TrustRequirement } = this.lib;
    const settings = new DecryptionSettings(TrustRequirement.Untrusted);
    const { event: clear } = await this.machine.decryptRoomEvent(JSON.stringify(event), new RoomId(ROOM), settings);
    this.read.push(JSON.parse(clear).content.body);
  }
}
