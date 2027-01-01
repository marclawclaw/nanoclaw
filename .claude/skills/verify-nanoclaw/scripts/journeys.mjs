/**
 * One journey per user-facing behaviour, driven only through Matrix clients
 * (`as`) and the operator's `ncl`. A journey throws when what the user sees is
 * wrong. Do not relax an expectation to get a PASS: a behaviour the target
 * lacks is a FAIL, explained in ../features/<file>.md under Gotchas.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const expect = (ok, msg) => {
  if (!ok) throw new Error(msg);
};
const agentId = (k) => k.db('SELECT id FROM agent_groups ORDER BY created_at LIMIT 1');

/** Alice's first DM with her agent, set up on first use. Returns the room. */
async function aliceDm(k) {
  if (!agentId(k)) {
    k.initAgent();
    const { room } = await k.as('alice', 'accept', { from: k.bot, timeout: 30 });
    await k.as('alice', 'wait', { room, from: k.bot, timeout: 60 });
  }
  const first = (await k.as('alice', 'timeline')).find((e) => e.from === k.bot && e.type === 'm.room.message');
  return first.room;
}

/** Send, then wait for the bot's reply wherever Alice (or `who`) sees it. */
async function exchange(k, who, room, text, match, opts = {}) {
  const sent = await k.as(who, 'send', { room, text, ...opts.send });
  const reply = await k.as(who, 'wait', { from: k.bot, after: sent.id, match, timeout: opts.timeout ?? 45, attachment: opts.attachment });
  return { sent, reply };
}

/** The reply must be in the room that was written to, encrypted on the wire, and readable. */
async function expectSealedIn(k, who, room, reply) {
  expect(reply.room === room, `reply landed in ${reply.room} (${reply.encrypted ? 'encrypted' : 'PLAINTEXT'}), not in ${room} where ${who} wrote`);
  const wire = await k.as(who, 'wire', { room, event: reply.id });
  expect(wire.type === 'm.room.encrypted', `reply is stored as ${wire.type}, not m.room.encrypted`);
  expect(!reply.undecryptable, `${who} cannot decrypt the reply`);
}

async function botRoom(k, who, args) {
  const { room } = await k.as(who, 'create-room', { invite: k.bot, ...args });
  await k.as(who, 'wait-joined', { room, who: k.bot, timeout: 20 });
  return room;
}

/** An encrypted group wired to Alice's agent the way an operator does it. */
let ops;
async function opsRoom(k) {
  if (ops) return ops;
  await aliceDm(k);
  const room = await botRoom(k, 'alice', { name: `Ops ${Date.now()}`, encrypted: true });
  await k.as('alice', 'invite', { room, who: k.mxid('mallory') });
  await k.as('mallory', 'accept', {});
  await k.as('alice', 'wait-joined', { room, who: k.mxid('mallory') });
  // The first mention registers the room and asks the owner what to do with it.
  const { reply } = await exchange(k, 'alice', room, 'hello', 'mentioned in new channel', { send: { mention: k.bot } });
  expect(reply.room !== room, 'the registration card was posted in the group itself');
  k.ncl(
    'wirings',
    'create',
    '--messaging-group-id',
    k.db(`SELECT id FROM messaging_groups WHERE platform_id='matrix:${room}'`),
    '--agent-group-id',
    agentId(k),
  );
  return (ops = room);
}

export const journeys = {
  async 'first-contact'(k, step) {
    const room = await aliceDm(k);
    step(`Alice was invited to ${room} and greeted`);
    const { reply } = await exchange(k, 'alice', room, 'marker one', 'echo: marker one');
    await expectSealedIn(k, 'alice', room, reply);
    const next = await exchange(k, 'alice', room, '!history', '^history:');
    expect(next.reply.body.includes('marker one'), `the agent forgot the earlier message: ${next.reply.body}`);
    step('second turn still had the first in context');
  },

  /** Alice already has a DM with the bot, then opens an encrypted one, as Element does by default. */
  async 'encrypted-dm-second'(k, step) {
    await aliceDm(k);
    const room = await botRoom(k, 'alice', { dm: true, encrypted: true });
    const { reply } = await exchange(k, 'alice', room, '!say sealed-second', 'sealed-second');
    step(`reply seen in ${reply.room}, encrypted=${reply.encrypted}`);
    await expectSealedIn(k, 'alice', room, reply);
  },

  /** Bob's encrypted DM is the only room he shares with the bot. */
  async 'encrypted-dm-only'(k, step) {
    await aliceDm(k);
    const room = await botRoom(k, 'bob', { dm: true, encrypted: true });
    const first = await k.as('bob', 'send', { room, text: 'hi' });
    await k.as('alice', 'wait', { from: k.bot, match: 'New direct message', timeout: 30 });
    step(`Alice was asked about Bob's DM (${first.id})`);
    k.ncl('users', 'create', '--id', `matrix:${k.mxid('bob')}`, '--kind', 'matrix', '--display-name', 'Bob');
    k.ncl('members', 'add', '--user', `matrix:${k.mxid('bob')}`, '--group', agentId(k));
    k.ncl(
      'wirings',
      'create',
      '--messaging-group-id',
      k.db(`SELECT id FROM messaging_groups WHERE platform_id='matrix:${k.mxid('bob')}'`),
      '--agent-group-id',
      agentId(k),
      '--engage-mode',
      'pattern',
      '--engage-pattern',
      '.',
    );
    const sent = await k.as('bob', 'send', { room, text: '!say sealed-only' });
    const reply = await k.as('bob', 'wait', { room, from: k.bot, after: sent.id, match: 'sealed-only', timeout: 20 }).catch(async (err) => {
      const strays = (await k.as('bob', 'rooms')).filter((r) => r.id !== room && r.members.some((m) => m.startsWith(k.bot)));
      throw new Error(strays.length ? `the bot opened another room for its reply: ${JSON.stringify(strays)}` : err.message);
    });
    await expectSealedIn(k, 'bob', room, reply);
  },

  async 'encrypted-group'(k, step) {
    const room = await opsRoom(k);
    const { sent, reply } = await exchange(k, 'alice', room, '!say sealed-group', 'sealed-group', { send: { mention: k.bot } });
    await expectSealedIn(k, 'alice', room, reply);
    const other = await k.as('mallory', 'wait', { room, from: k.bot, match: 'sealed-group', timeout: 15 });
    expect(!other.undecryptable, 'the third member cannot decrypt the reply');
    step(`reply to ${sent.id} readable by both members`);
    const chatter = await k.as('alice', 'send', { room, text: 'not for the bot' });
    await k.as('alice', 'wait-silent', { room, from: k.bot, after: chatter.id, seconds: 6 });
    step('no reply without a mention');
  },

  async strangers(k, step) {
    const room = await opsRoom(k);
    const sent = await k.as('mallory', 'send', { room, text: '!say leaked', mention: k.bot });
    const card = await k.as('alice', 'wait', { from: k.bot, match: 'Mallory.*wants to talk', timeout: 20 });
    expect(card.room !== room, 'the approval card was posted in the group');
    step('owner was asked about Mallory');
    await k.as('mallory', 'wait-silent', { room, from: k.bot, after: sent.id, seconds: 6 });
    step('Mallory got nothing');
  },

  async 'approve-by-reaction'(k, step) {
    const room = await aliceDm(k);
    const name = `probe${Date.now()}`;
    const { reply: card } = await exchange(k, 'alice', room, `!tool add_mcp_server ${JSON.stringify({ name, command: 'true', args: [] })}`, 'Options:');
    step(`card ${card.id}`);
    await k.as('alice', 'react', { room: card.room, event: card.id, emoji: '👍' });
    const applied = () => k.db('SELECT mcp_servers FROM container_configs').includes(name);
    for (let i = 0; i < 20 && !applied(); i++) await new Promise((r) => setTimeout(r, 1000));
    expect(applied(), 'the 👍 reaction did not approve the request');
  },

  async 'files-in'(k, step) {
    const room = await opsRoom(k);
    const [left, right] = [randomBytes(6).toString('hex'), randomBytes(6).toString('hex')];
    const file = path.join(k.dir, `note-${left}.txt`);
    fs.writeFileSync(file, left + right);
    const share = await k.as('alice', 'send-file', { room, path: file, text: 'please read this', mention: k.bot });
    const seen = await k.as('alice', 'wait', { room, from: k.bot, after: share.id, timeout: 45 });
    step(`shared ${share.id}; the model saw: ${seen.body}`);
    // Split the needle, or grep finds this very command in the session's inbound.db.
    const { reply } = await exchange(k, 'alice', room, `!bash grep -rl '${left}''${right}' /workspace | head -1`, '^tool (result|error)', {
      send: { mention: k.bot },
    });
    expect(/\/workspace\/\S+/.test(reply.body), `the agent has no readable copy of the file: ${reply.body}`);
    step(reply.body);
  },

  async 'files-out'(k, step) {
    const room = await opsRoom(k);
    const body = `out-${Date.now()}`;
    await exchange(k, 'alice', room, `!bash echo ${body} > /workspace/agent/report.txt && echo written`, 'written', { send: { mention: k.bot } });
    const to = k.db(`SELECT local_name FROM agent_destinations d JOIN messaging_groups m ON m.id=d.target_id WHERE m.platform_id='matrix:${room}'`);
    const { reply } = await exchange(k, 'alice', room, `!tool send_file ${JSON.stringify({ path: '/workspace/agent/report.txt', to })}`, '.', {
      send: { mention: k.bot },
      attachment: true,
    });
    const out = path.join(k.dir, 'received.txt');
    const got = await k.as('alice', 'download', { room: reply.room, event: reply.id, out });
    step(JSON.stringify(got));
    expect(fs.readFileSync(out, 'utf8').trim() === body, 'the received file differs from what the agent wrote');
    expect(reply.room === room, 'the file went to another room');
    expect(got.encrypted, 'the file was uploaded UNENCRYPTED to an encrypted room');
  },

  /** kill -9 while a reply is being generated; the user must still get it, readable, and history must survive. */
  async restart(k, step) {
    const room = await opsRoom(k);
    const sent = await k.as('alice', 'send', { room, text: '!slow 6 survived', mention: k.bot });
    await new Promise((r) => setTimeout(r, 2500));
    await k.restartHost();
    const reply = await k.as('alice', 'wait', { room, from: k.bot, after: sent.id, match: 'survived', timeout: 45 });
    await expectSealedIn(k, 'alice', room, reply);
    step('reply delivered after kill -9');
    const after = await exchange(k, 'alice', room, '!history', '^history:', { send: { mention: k.bot } });
    expect(after.reply.body.includes('survived'), `history lost: ${after.reply.body}`);
  },

  /** The same for a DM: the first message after a restart is answered in its own room, not in a new one. */
  async 'restart-dm'(k, step) {
    await aliceDm(k);
    const room = await botRoom(k, 'alice', { dm: true, encrypted: true });
    const before = await exchange(k, 'alice', room, '!say before-restart', 'before-restart');
    await expectSealedIn(k, 'alice', room, before.reply);
    // The sync snapshot is saved at most every 30 s. Let one that has the room reach disk.
    await new Promise((r) => setTimeout(r, 31_000));
    await exchange(k, 'alice', room, '!say saved', 'saved');
    for (const text of ['after-restart', 'after-second-restart']) {
      await k.restartHost();
      const { reply } = await exchange(k, 'alice', room, `!say ${text}`, text);
      step(`${text}: reply seen in ${reply.room}, encrypted=${reply.encrypted}`);
      await expectSealedIn(k, 'alice', room, reply);
    }
  },
};
