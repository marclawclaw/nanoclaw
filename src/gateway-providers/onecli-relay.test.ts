import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../log.js', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { destinationGuard, hostMatches, OnecliRelay, type RelayRoute } from './onecli-relay.js';
import { RelayCa } from './onecli-relay-ca.js';

interface Call {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

let dir: string;
let relay: OnecliRelay;
let gateway: http.Server;
let direct: http.Server;
let directPort: number;
let calls: Call[];
let routes: Map<string, RelayRoute>;
let onCall: (call: Call, res: http.ServerResponse) => void;
const renew = vi.fn();
const unreachable = vi.fn();
let ca: RelayCa;

const listen = (server: net.Server) =>
  new Promise<number>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port)),
  );

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-relay-'));
  calls = [];
  renew.mockReset();
  unreachable.mockReset();
  onCall = (_call, res) => res.end('from gateway');
  gateway = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const call = { method: req.method!, url: req.url!, headers: req.headers, body };
      calls.push(call);
      onCall(call, res);
    });
  });
  direct = http.createServer((req, res) => res.end(`direct ${req.url} ${req.headers.authorization ?? 'no key'}`));
  directPort = await listen(direct);
  const port = await listen(gateway);
  routes = new Map([
    ['g1', { token: 'oc_agent_one', hosts: ['api.todoist.com', '*.brave.com'] }],
    ['g2', { token: 'oc_agent_two', hosts: ['radarr.example.com'] }],
  ]);
  ca = RelayCa.open(dir, 'test');
  relay = new OnecliRelay({
    gatewayUrl: `http://127.0.0.1:${port}/gw`,
    secret: Buffer.from('fixture'),
    ca,
    route: (group) => routes.get(group),
    renew,
    unreachable,
    privateHosts: ['127.0.0.1'],
  });
  await relay.listen(0, '127.0.0.1');
});

afterEach(async () => {
  await relay.close();
  gateway.closeAllConnections();
  await Promise.all([gateway, direct].map((server) => new Promise((resolve) => server.close(resolve))));
  fs.rmSync(dir, { recursive: true, force: true });
});

const proxyAuth = (group: string) => {
  const url = new URL(relay.proxyUrl(group, '127.0.0.1'));
  return { port: Number(url.port), auth: `Basic ${Buffer.from(`${url.username}:${url.password}`).toString('base64')}` };
};

/** CONNECT as a proxy client does. */
function connect(group: string, target: string, auth = proxyAuth(group).auth) {
  return new Promise<{ status: number; socket: net.Socket; body: string }>((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: proxyAuth(group).port,
      method: 'CONNECT',
      path: target,
      headers: { 'proxy-authorization': auth },
    });
    req.on('connect', (res, socket, head) => {
      if (res.statusCode === 200) return resolve({ status: 200, socket, body: '' });
      let body = head.toString();
      socket.on('data', (chunk) => (body += chunk));
      socket.on('end', () => resolve({ status: res.statusCode!, socket, body }));
      socket.resume();
    });
    req.on('error', reject);
    req.end();
  });
}

/** One https call through the relay, trusting only the relay's own certificate. */
async function call(group: string, url: string, init: { method?: string; headers?: object; body?: string } = {}) {
  const { hostname, port, pathname, search } = new URL(url);
  const { socket } = await connect(group, `${hostname}:${port || 443}`);
  const secure = tls.connect({ socket, servername: hostname, ca: ca.certificate });
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string; chunks: number }>(
    (resolve, reject) => {
      const req = http.request({
        createConnection: () => secure,
        method: init.method ?? 'GET',
        path: pathname + search,
        headers: { host: hostname, connection: 'close', ...init.headers },
      });
      req.on('error', reject);
      req.on('response', (res) => {
        let text = '';
        let chunks = 0;
        res.on('data', (chunk) => {
          text += chunk;
          chunks += 1;
        });
        res.on('error', reject);
        res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, text, chunks }));
      });
      req.end(init.body);
    },
  );
}

const refuse = (res: http.ServerResponse, status: number, decision: string, error: string) => {
  res.writeHead(status, { 'x-onecli-decision': decision, 'content-type': 'application/json' });
  res.end(JSON.stringify({ error }));
};

describe('OneCLI relay', () => {
  it("sends a service's call to OneCLI in the address form, with the session token in place of the client's key", async () => {
    const answer = await call('g1', 'https://api.todoist.com/api/v1/tasks?limit=1', {
      method: 'POST',
      headers: { authorization: 'Bearer placeholder', 'x-api-key': 'placeholder' },
      body: '{"content":"milk"}',
    });
    expect(answer).toMatchObject({ status: 200, text: 'from gateway' });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      method: 'POST',
      url: '/gw/r/api.todoist.com/api/v1/tasks?limit=1',
      body: '{"content":"milk"}',
      headers: { authorization: 'Bearer oc_agent_one', 'x-api-key': 'placeholder' },
    });
    expect(calls[0].headers['proxy-authorization']).toBeUndefined();
  });

  it("sends a host of another group's service direct: the group gets no key and OneCLI never hears of it", async () => {
    routes.get('g2')!.hosts = ['127.0.0.1'];
    const { status, socket } = await connect('g1', `127.0.0.1:${directPort}`);
    expect(status).toBe(200);
    socket.write('GET /plain HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
    let text = '';
    for await (const chunk of socket) text += chunk;
    expect(text).toContain('direct /plain no key');
    expect(calls).toEqual([]);
  });

  it('refuses a wrong password, and one group cannot sign in as another', async () => {
    const { hostname, port, username } = new URL(relay.proxyUrl('g2', '127.0.0.1'));
    const own = new URL(relay.proxyUrl('g1', '127.0.0.1')).password;
    const forged = `Basic ${Buffer.from(`${username}:${own}`).toString('base64')}`;
    expect(hostname && port).toBeTruthy();
    expect((await connect('g1', 'radarr.example.com:443', forged)).status).toBe(407);
    expect((await connect('g1', 'radarr.example.com:443', 'Basic !!')).status).toBe(407);
    expect(calls).toEqual([]);
  });

  it('sends nothing out for a group whose session is not ready yet', async () => {
    routes.delete('g1');
    expect(await connect('g1', `127.0.0.1:${directPort}`)).toMatchObject({ status: 503 });
  });

  it('streams a reply as it arrives', async () => {
    onCall = (_call, res) => {
      res.write('one');
      setTimeout(() => res.end('two'), 60);
    };
    expect(await call('g1', 'https://api.todoist.com/')).toMatchObject({ text: 'onetwo', chunks: 2 });
  });

  it('renews an ended session and repeats the call with its body', async () => {
    onCall = (request, res) =>
      request.headers.authorization === 'Bearer oc_agent_new'
        ? res.end(`ok ${request.body}`)
        : refuse(res, 401, 'unauthenticated', 'unauthenticated');
    renew.mockResolvedValue('oc_agent_new');
    const answer = await call('g1', 'https://api.todoist.com/', { method: 'POST', body: 'milk' });
    expect(answer).toMatchObject({ status: 200, text: 'ok milk' });
    expect(renew).toHaveBeenCalledExactlyOnceWith('g1', 'oc_agent_one');
  });

  it('renews for many calls at once, on connections the first refusals left open', async () => {
    onCall = (request, res) =>
      request.headers.authorization === 'Bearer oc_agent_new'
        ? res.end(`ok ${request.body}`)
        : refuse(res, 401, 'unauthenticated', 'unauthenticated');
    renew.mockImplementation(() => new Promise((resolve) => setTimeout(resolve, 80, 'oc_agent_new')));
    const answers = await Promise.all(
      Array.from({ length: 12 }, () => call('g1', 'https://api.todoist.com/', { method: 'POST', body: 'z' })),
    );
    expect(answers.map(({ text }) => text)).toEqual(Array(12).fill('ok z'));
  });

  it("passes a service's own 401 on without renewing", async () => {
    onCall = (_call, res) => refuse(res, 401, 'injected', 'bad key');
    expect((await call('g1', 'https://api.todoist.com/')).status).toBe(401);
    expect(renew).not.toHaveBeenCalled();
  });

  it('says so at once when the session cannot be renewed, and repeats a refused renewal only once', async () => {
    onCall = (_call, res) => refuse(res, 401, 'unauthenticated', 'unauthenticated');
    renew.mockRejectedValueOnce(new Error('paused'));
    const answer = await call('g1', 'https://api.todoist.com/');
    expect(answer).toMatchObject({ status: 503, headers: { 'x-should-retry': 'false' } });
    expect(JSON.parse(answer.text).error).toBe('onecli_unreachable');

    calls = [];
    renew.mockResolvedValueOnce('oc_agent_new');
    expect((await call('g1', 'https://api.todoist.com/')).status).toBe(401);
    expect(calls).toHaveLength(2);
  });

  it('answers at once when OneCLI cannot be reached, and asks for a health check', async () => {
    gateway.closeAllConnections();
    await new Promise((resolve) => gateway.close(resolve));
    const answer = await call('g1', 'https://api.todoist.com/');
    expect(answer).toMatchObject({ status: 503, headers: { 'x-should-retry': 'false' } });
    expect(JSON.parse(answer.text).error).toBe('onecli_unreachable');
    expect(unreachable).toHaveBeenCalledWith('g1');
    // Everything else still works.
    expect((await connect('g1', `127.0.0.1:${directPort}`)).status).toBe(200);
  });

  it('gives redirects their real address back', async () => {
    onCall = (_call, res) => {
      const { host } = new URL(relay['options'].gatewayUrl);
      res.writeHead(302, {
        location: `http://${host}/r/api.todoist.com/next?a=1`,
        link: `<https://${host}/gw/r/api.todoist.com/p2>; rel="next"`,
      });
      res.end();
    };
    const { headers } = await call('g1', 'https://api.todoist.com/');
    expect(headers.location).toBe('https://api.todoist.com/next?a=1');
    expect(headers.link).toBe('<https://api.todoist.com/p2>; rel="next"');
  });

  it("keeps OneCLI's other refusals for the agent to read", async () => {
    onCall = (_call, res) => refuse(res, 403, 'denied', 'blocked_by_rule');
    const answer = await call('g1', 'https://api.todoist.com/');
    expect(answer).toMatchObject({ status: 403, text: '{"error":"blocked_by_rule"}' });
  });

  it('refuses plain http to a host whose key OneCLI adds over https only', async () => {
    const { port, auth } = proxyAuth('g2');
    const status = await new Promise((resolve) =>
      http.get(
        { host: '127.0.0.1', port, path: 'http://radarr.example.com/api', headers: { 'proxy-authorization': auth } },
        (res) => resolve([res.statusCode, res.headers['x-onecli-relay']]),
      ),
    );
    expect(status).toEqual([502, 'https_only']);
  });

  it('refuses private destinations that nobody allowed', async () => {
    for (const host of ['169.254.169.254', '10.0.0.5', '[::1]', '[::ffff:127.0.0.2]']) {
      const refused = await connect('g1', `${host}:80`);
      expect([host, refused.status]).toEqual([host, 403]);
    }
  });
});

describe('destinationGuard', () => {
  it('allows names, addresses and ranges that are listed, and nothing else private', () => {
    const may = destinationGuard(['radarr.lan', '*.home.arpa', '192.168.1.0/24', 'fd00::5']);
    expect(may('radarr.lan', '10.0.0.5')).toBe(true);
    expect(may('tv.home.arpa', '10.0.0.5')).toBe(true);
    expect(may('x.example', '192.168.1.9')).toBe(true);
    expect(may('x.example', 'fd00::5')).toBe(true);
    expect(may('x.example', '192.168.2.9')).toBe(false);
    expect(may('x.example', 'fd00::6')).toBe(false);
    expect(may('x.example', '1.1.1.1')).toBe(true);
    expect(may('x.example', '2606:4700::1111')).toBe(true);
  });
});

describe('hostMatches', () => {
  it.each([
    ['api.example.com', 'api.example.com', true],
    ['API.example.com', 'api.example.com', true],
    ['a.b.example.com', '*.example.com', true],
    ['example.com', '*.example.com', false],
    ['evil-example.com', '*.example.com', false],
    ['a.example.com', '*.*.com', true],
    ['a.b.example.com', '*.*.com', false],
  ])('%s against %s: %s', (host, pattern, expected) => {
    expect(hostMatches(host, pattern)).toBe(expected);
  });
});
