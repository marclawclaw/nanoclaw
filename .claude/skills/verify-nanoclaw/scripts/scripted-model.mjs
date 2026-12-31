/**
 * Scripted stand-in for the Anthropic Messages API, the one external system the
 * verification stack replaces. The Matrix message picks the behaviour:
 *
 *   !say <text>           reply with <text>
 *   !tool <name> <json>   call the nanoclaw MCP tool <name>, then reply with its result
 *   !bash <command>       run <command> in the agent container, then reply with its output
 *   !history              reply with every chat message in the model's context
 *   !slow <seconds> <text>  wait, then reply with <text>
 *   anything else         reply "echo: <message>"
 *
 * Every request's turns and the scripted decision are appended to $NC_VERIFY_MODEL_LOG.
 */
import fs from 'node:fs';
import http from 'node:http';

const LOG = process.env.NC_VERIFY_MODEL_LOG;
const unescape = (s) =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&');
const blocks = (m) => (typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : (m.content ?? []));
const textOf = (m) =>
  blocks(m)
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('\n');
const resultText = (b) => (typeof b.content === 'string' ? b.content : (b.content ?? []).map((c) => c.text ?? `[${c.type}]`).join('\n'));

/** Inbound chat blocks as formatter.ts writes them; only those carry `sender`, instruction examples do not. */
function chats(text) {
  return [...text.matchAll(/<message\b([^>]*\bsender="[^>]*)>([\s\S]*?)<\/message>/g)].map(([, attrs, body]) => ({
    from: attrs.match(/\bfrom="([^"]*)"/)?.[1],
    body: unescape(body).trim(),
  }));
}

function decide(req) {
  const system = typeof req.system === 'string' ? req.system : (req.system ?? []).map((b) => b.text).join('\n');
  const messages = req.messages ?? [];
  const everything = system + messages.map(textOf).join('\n');
  // Side requests (titles, probes) carry no NanoClaw destinations section.
  if (!everything.includes('## Sending messages')) return { text: 'ok' };

  const users = messages.filter((m) => m.role === 'user');
  const allChats = users.flatMap((m) => chats(textOf(m)));
  const chat = allChats.at(-1);
  const to = chat?.from ?? everything.match(/Your destination is `([^`]+)`/)?.[1] ?? everything.match(/^- `([^`]+)`/m)?.[1];
  const reply = (body) => ({ text: `<message to="${to}">${body}</message>` });

  const result = blocks(messages.findLast((m) => m.role !== 'system') ?? {}).find((b) => b.type === 'tool_result');
  if (result) return reply(`${result.is_error ? 'tool error' : 'tool result'}: ${resultText(result).slice(0, 1500)}`);
  if (!chat) return reply('hello from the scripted model');

  const [, verb, rest = ''] = chat.body.match(/!(say|tool|bash|history|slow)\b\s*([\s\S]*)/) ?? [];
  if (verb === 'say') return reply(rest);
  if (verb === 'slow') {
    const [, seconds, text] = rest.match(/^(\d+)\s*([\s\S]*)/) ?? [null, '5', rest];
    return { ...reply(text), delayMs: Number(seconds) * 1000 };
  }
  if (verb === 'history') return reply(`history: ${allChats.map((c) => c.body).join(' | ')}`);
  if (verb === 'bash') return { tool: 'Bash', input: { command: rest, description: 'verification command' } };
  if (verb === 'tool') {
    const [, name, json] = rest.match(/^(\S+)\s*([\s\S]*)/) ?? [];
    try {
      return { tool: `mcp__nanoclaw__${name}`, input: JSON.parse(json || '{}') };
    } catch (err) {
      return reply(`bad !tool JSON: ${err.message}`);
    }
  }
  return reply(`echo: ${chat.body}`);
}

let n = 0;
http
  .createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', async () => {
      if (req.method !== 'POST' || !req.url.startsWith('/v1/messages')) {
        res.writeHead(req.url === '/healthz' ? 200 : 404, { 'content-type': 'application/json' });
        return res.end('{}');
      }
      const body = JSON.parse(raw);
      if (req.url.includes('count_tokens')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end('{"input_tokens":100}');
      }
      const out = decide(body);
      if (LOG) {
        const turns = (body.messages ?? []).map((m) => ({ role: m.role, text: textOf(m) || JSON.stringify(m.content) }));
        const entry = { at: new Date().toISOString(), model: body.model, turns, decision: out };
        fs.appendFileSync(LOG, JSON.stringify(entry) + '\n');
      }
      if (out.delayMs) await new Promise((r) => setTimeout(r, out.delayMs));
      const id = ++n;
      const block = out.tool ? { type: 'tool_use', id: `toolu_verify_${id}`, name: out.tool, input: out.input } : { type: 'text', text: out.text };
      const stop_reason = out.tool ? 'tool_use' : 'end_turn';
      const message = { id: `msg_verify_${id}`, type: 'message', role: 'assistant', model: body.model, usage: { input_tokens: 100, output_tokens: 10 } };
      if (!body.stream) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ...message, content: [block], stop_reason, stop_sequence: null }));
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      send('message_start', { message: { ...message, content: [], stop_reason: null, stop_sequence: null } });
      send('content_block_start', { index: 0, content_block: out.tool ? { ...block, input: {} } : { type: 'text', text: '' } });
      send('content_block_delta', {
        index: 0,
        delta: out.tool ? { type: 'input_json_delta', partial_json: JSON.stringify(out.input) } : { type: 'text_delta', text: out.text },
      });
      send('content_block_stop', { index: 0 });
      send('message_delta', { delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 10 } });
      send('message_stop', {});
      res.end();
    });
  })
  .listen(Number(process.env.NC_VERIFY_MODEL_PORT), process.env.NC_VERIFY_MODEL_HOST);
