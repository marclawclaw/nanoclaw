/**
 * The people on the other end of the bridge: one logged-in Matrix client with
 * end-to-end encryption per human account, held open so device keys survive
 * between commands. Reads one JSON request per connection on a Unix socket,
 * answers with one JSON line. Driven by `nc-verify.mjs user ...`.
 *
 * Every timeline event a user sees is appended to $NC_VERIFY_TRANSCRIPT.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const { NC_VERIFY_SDK, NC_VERIFY_HS, NC_VERIFY_SOCKET, NC_VERIFY_TRANSCRIPT, NC_VERIFY_USERS, NC_VERIFY_PASSWORD } = process.env;
const sdk = await import(pathToFileURL(path.join(NC_VERIFY_SDK, 'lib/index.js')).href);
const { logger } = await import(pathToFileURL(path.join(NC_VERIFY_SDK, 'lib/logger.js')).href);
logger.setLevel?.('error');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const users = new Map();

/** What this user's client would render for an event. */
function view(ev) {
  const c = ev.getContent();
  return {
    id: ev.getId(),
    ts: new Date(ev.getTs()).toISOString(),
    room: ev.getRoomId(),
    from: ev.getSender(),
    type: ev.getType(),
    msgtype: c.msgtype,
    body: c.body ?? c['m.relates_to']?.key ?? c.membership,
    encrypted: ev.isEncrypted(),
    undecryptable: ev.isDecryptionFailure(),
    ...(ev.isState() ? { stateKey: ev.getStateKey() } : {}),
    ...(c['m.relates_to'] ? { relatesTo: c['m.relates_to'] } : {}),
    ...(c.file || c.url ? { attachment: { name: c.filename ?? c.body, encrypted: Boolean(c.file) } } : {}),
  };
}

async function login(name) {
  const res = await fetch(`${NC_VERIFY_HS}/_matrix/client/v3/login`, {
    method: 'POST',
    body: JSON.stringify({
      type: 'm.login.password',
      identifier: { type: 'm.id.user', user: name },
      password: NC_VERIFY_PASSWORD,
      initial_device_display_name: `verify-${name}`,
    }),
  });
  if (!res.ok) throw new Error(`login ${name}: ${res.status} ${await res.text()}`);
  const auth = await res.json();
  const client = sdk.createClient({
    baseUrl: NC_VERIFY_HS,
    userId: auth.user_id,
    accessToken: auth.access_token,
    deviceId: auth.device_id,
    timelineSupport: true,
  });
  await client.initRustCrypto({ useIndexedDB: false });
  const u = { name, client, token: auth.access_token, events: [] };
  const record = (ev) => {
    const v = view(ev);
    const i = u.events.findIndex((e) => e.id === v.id);
    if (i >= 0) u.events[i] = v;
    else u.events.push(v);
    fs.appendFileSync(NC_VERIFY_TRANSCRIPT, JSON.stringify({ seenBy: name, ...v }) + '\n');
  };
  client.on('Room.timeline', async (ev, _room, toStart) => {
    // A message we send shows up first as a local echo with a temporary id.
    if (toStart || !ev.getId().startsWith('$')) return;
    if (ev.isEncrypted()) await client.decryptEventIfNeeded(ev).catch(() => {});
    record(ev);
  });
  client.on('Room.localEchoUpdated', (ev) => ev.getId().startsWith('$') && record(ev));
  client.on('Event.decrypted', (ev) => u.events.some((e) => e.id === ev.getId()) && record(ev));
  await client.startClient({ initialSyncLimit: 50 });
  await new Promise((resolve) => client.on('sync', (s) => s === 'PREPARED' && resolve()));
  users.set(name, u);
}

const rooms = (u) =>
  u.client.getRooms().map((r) => ({
    id: r.roomId,
    name: r.name,
    membership: r.getMyMembership(),
    encrypted: r.hasEncryptionStateEvent(),
    members: r.currentState
      .getMembers()
      .filter((m) => ['join', 'invite'].includes(m.membership))
      .map((m) => `${m.userId} (${m.membership})`),
  }));

async function until(fn, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs / 1000}s waiting for ${what}`);
    await sleep(200);
  }
}

const verbs = {
  rooms: async (u) => rooms(u),

  async 'create-room'(u, { name, invite, encrypted, dm }) {
    const { room_id } = await u.client.createRoom({
      ...(name ? { name } : {}),
      preset: dm ? 'trusted_private_chat' : 'private_chat',
      is_direct: Boolean(dm),
      invite: invite ? invite.split(',') : [],
      initial_state: encrypted ? [{ type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } }] : [],
    });
    if (dm) await u.client.setAccountData('m.direct', { ...u.client.getAccountData('m.direct')?.getContent(), [invite]: [room_id] });
    await until(() => u.client.getRoom(room_id), 10_000, 'the new room to sync');
    return { room: room_id };
  },

  async invite(u, { room, who }) {
    await u.client.invite(room, who);
    return { ok: true };
  },

  /** Wait for an invite (optionally from one sender) and accept it. */
  async accept(u, { from, timeout = 60 }) {
    const room = await until(
      () =>
        u.client
          .getRooms()
          .find(
            (r) =>
              r.getMyMembership() === 'invite' &&
              (!from || r.getDMInviter() === from || r.getMember(u.client.getUserId())?.events.member?.getSender() === from),
          ),
      timeout * 1000,
      'an invite',
    );
    await u.client.joinRoom(room.roomId);
    await until(() => u.client.getRoom(room.roomId)?.getMyMembership() === 'join', 10_000, 'the join to sync');
    return { room: room.roomId };
  },

  /** Block until every listed member has joined, as a person would before typing. */
  async 'wait-joined'(u, { room, who, timeout = 60 }) {
    await until(() => u.client.getRoom(room)?.getMember(who)?.membership === 'join', timeout * 1000, `${who} to join`);
    return { ok: true };
  },

  async send(u, { room, text, mention, replyTo }) {
    const content = { msgtype: 'm.text', body: text, 'm.mentions': mention ? { user_ids: [mention] } : {} };
    if (mention) {
      const name = u.client.getRoom(room)?.getMember(mention)?.name ?? mention;
      content.body = `${name}: ${text}`;
      content.format = 'org.matrix.custom.html';
      content.formatted_body = `<a href="https://matrix.to/#/${mention}">${name}</a>: ${text.replace(/&/g, '&amp;').replace(/</g, '&lt;')}`;
    }
    if (replyTo) content['m.relates_to'] = { 'm.in_reply_to': { event_id: replyTo } };
    const { event_id } = await u.client.sendMessage(room, content);
    return { id: event_id, room };
  },

  async react(u, { room, event, emoji }) {
    const { event_id } = await u.client.sendEvent(room, 'm.reaction', {
      'm.relates_to': { rel_type: 'm.annotation', event_id: event, key: emoji },
    });
    return { id: event_id, room };
  },

  /** Share a file as Element does: encrypted before upload when the room is encrypted. */
  async 'send-file'(u, { room, path: file, text, mention }) {
    const plain = fs.readFileSync(file);
    const name = path.basename(file);
    const content = {
      msgtype: 'm.file',
      filename: name,
      body: text ?? name,
      info: { size: plain.length, mimetype: 'text/plain' },
      'm.mentions': mention ? { user_ids: [mention] } : {},
    };
    const upload = async (bytes) => (await u.client.uploadContent(bytes, { type: 'application/octet-stream', includeFilename: false })).content_uri;
    if (u.client.getRoom(room).hasEncryptionStateEvent()) {
      const key = randomBytes(32);
      const iv = Buffer.concat([randomBytes(8), Buffer.alloc(8)]);
      const cipher = createCipheriv('aes-256-ctr', key, iv);
      const sealed = Buffer.concat([cipher.update(plain), cipher.final()]);
      content.file = {
        v: 'v2',
        url: await upload(sealed),
        key: { kty: 'oct', alg: 'A256CTR', ext: true, key_ops: ['encrypt', 'decrypt'], k: key.toString('base64url') },
        iv: iv.toString('base64').replace(/=+$/, ''),
        hashes: { sha256: createHash('sha256').update(sealed).digest('base64').replace(/=+$/, '') },
      };
    } else content.url = await upload(plain);
    const { event_id } = await u.client.sendMessage(room, content);
    return { id: event_id, room };
  },

  /** Save an attachment the user received, decrypting it if needed. */
  async download(u, { room, event, out }) {
    const c = u.client.getRoom(room).findEventById(event).getContent();
    const uri = c.file?.url ?? c.url;
    if (!uri) throw new Error('that event has no attachment');
    const res = await fetch(`${NC_VERIFY_HS}/_matrix/client/v1/media/download/${uri.slice('mxc://'.length)}`, {
      headers: { authorization: `Bearer ${u.token}` },
    });
    if (!res.ok) throw new Error(`download: ${res.status}`);
    let bytes = Buffer.from(await res.arrayBuffer());
    if (c.file) {
      const d = createDecipheriv('aes-256-ctr', Buffer.from(c.file.key.k, 'base64url'), Buffer.from(c.file.iv, 'base64'));
      bytes = Buffer.concat([d.update(bytes), d.final()]);
    }
    fs.writeFileSync(out, bytes);
    return { out, size: bytes.length, encrypted: Boolean(c.file) };
  },

  timeline: async (u, { room }) => u.events.filter((e) => !room || e.room === room),

  /** First message matching `match` from `from`, later than event `after`, in `room` or any room. */
  async wait(u, { room, from, match = '.', after, timeout = 60, attachment }) {
    const re = new RegExp(match, 's');
    if (after) await until(() => u.events.some((e) => e.id === after), 10_000, `reference event ${after} in this user's timeline`);
    return until(
      () => {
        const start = after ? u.events.findIndex((e) => e.id === after) + 1 : 0;
        return u.events
          .slice(start)
          .find((e) => e.type === 'm.room.message' && (!room || e.room === room) && (!from || e.from === from) && re.test(e.body ?? ''));
      },
      timeout * 1000,
      `a message matching /${match}/`,
    );
  },

  /** Assert silence: fails if `from` posts a message after `after` within `seconds`. */
  async 'wait-silent'(u, { room, from, after, seconds = 20 }) {
    await until(() => u.events.some((e) => e.id === after), 10_000, 'the reference event');
    await sleep(seconds * 1000);
    const start = u.events.findIndex((e) => e.id === after) + 1;
    const heard = u.events.slice(start).filter((e) => e.type.startsWith('m.room.') && !e.stateKey && (!room || e.room === room) && e.from === from);
    if (heard.length) throw new Error(`expected silence, got: ${JSON.stringify(heard)}`);
    return { silentFor: seconds };
  },

  /** The event as the homeserver stores it: proves whether plaintext ever left the client. */
  async wire(u, { room, event }) {
    const res = await fetch(`${NC_VERIFY_HS}/_matrix/client/v3/rooms/${encodeURIComponent(room)}/event/${encodeURIComponent(event)}`, {
      headers: { authorization: `Bearer ${u.token}` },
    });
    return res.json();
  },
};

for (const name of NC_VERIFY_USERS.split(',')) await login(name);

net
  .createServer((socket) => {
    let raw = '';
    socket.on('error', () => {});
    socket.on('data', async (chunk) => {
      raw += chunk;
      if (!raw.endsWith('\n')) return;
      let answer;
      try {
        const { user, verb, args } = JSON.parse(raw);
        if (!users.has(user)) throw new Error(`unknown user ${user}; have ${[...users.keys()]}`);
        if (!verbs[verb]) throw new Error(`unknown verb ${verb}; have ${Object.keys(verbs)}`);
        answer = { ok: true, result: await verbs[verb](users.get(user), args) };
      } catch (err) {
        answer = { ok: false, error: err.message };
      }
      socket.end(JSON.stringify(answer) + '\n');
    });
  })
  .listen(NC_VERIFY_SOCKET, () => console.log('users ready'));
