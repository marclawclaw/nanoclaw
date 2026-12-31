/**
 * The relay: the proxy this install's agent containers use when OneCLI runs on
 * another machine that only answers on port 443. OneCLI's own proxy cannot sit
 * behind a web server, but its address form can: `<gateway>/r/<host>/<path>`
 * with the session token as a bearer. So the relay takes ordinary proxy
 * requests and
 *
 * - sends a call to a host of one of the group's services to OneCLI in the
 *   address form, which adds the key;
 * - sends everything else straight to where it was going, unread, so it does
 *   not depend on OneCLI at all.
 *
 * A container signs in to the relay with a password that is good only here. The
 * OneCLI session token stays in this process.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import tls from 'node:tls';

import { log } from '../log.js';

import type { RelayCa } from './onecli-relay-ca.js';

const CONNECT_TIMEOUT_MS = 10_000;
/** How much of a request body is kept so the call can be sent again. */
const REPLAY_LIMIT = 16 * 1024 * 1024;
const REFUSAL_LIMIT = 64 * 1024;

export interface RelayRoute {
  /** The group's OneCLI session token. */
  token: string;
  /** Host patterns of the services the session holds. */
  hosts: readonly string[];
}

export interface RelayOptions {
  /** The gateway behind the web server, e.g. `https://onecli.example.com/gw`. */
  gatewayUrl: string;
  /** Signs the containers' relay passwords; kept across restarts. */
  secret: Buffer;
  ca: RelayCa;
  route(groupId: string): RelayRoute | undefined;
  /** OneCLI no longer takes this token: answers one it does, or throws. */
  renew(groupId: string, deadToken: string): Promise<string>;
  /** A call may not have reached OneCLI: check on it now. */
  unreachable(groupId: string): void;
  /** Private destinations agents may reach directly: hosts, `*.suffix`, addresses or CIDRs. */
  privateHosts?: readonly string[];
}

const bare = (host: string) => host.replace(/^\[|\]$/g, '').toLowerCase();

/**
 * OneCLI's own host matching (`host_matches`, gateway 3.5): one `*` spans
 * labels, two or more each stand inside one label. It must agree with the
 * gateway, or a call would miss its key.
 */
export function hostMatches(host: string, pattern: string): boolean {
  const name = bare(host);
  const wanted = bare(pattern);
  const wild = (text: string, glob: string, atLeast: number) => {
    const star = glob.indexOf('*');
    if (star < 0) return text === glob;
    const [prefix, suffix] = [glob.slice(0, star), glob.slice(star + 1)];
    return (
      !suffix.includes('*') &&
      text.length >= prefix.length + suffix.length + atLeast &&
      text.startsWith(prefix) &&
      text.endsWith(suffix)
    );
  };
  if (wanted.split('*').length <= 2) return wild(name, wanted, 0);
  const labels = name.split('.');
  const globs = wanted.split('.');
  return labels.length === globs.length && labels.every((label, i) => label !== '' && wild(label, globs[i], 1));
}

const internal = new net.BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 3],
] as const)
  internal.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [
  ['::', 96], // unspecified, loopback and the old v4-compatible form
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const)
  internal.addSubnet(address, prefix, 'ipv6');

const inList = (list: net.BlockList, address: string) => list.check(address, net.isIPv6(address) ? 'ipv6' : 'ipv4');

/**
 * The relay dials from the host, so without this rule an agent could reach the
 * host's own loopback services and the local network through it. OneCLI's
 * proxy refuses the same addresses (GATEWAY_ALLOW_PRIVATE_DESTINATIONS).
 */
export function destinationGuard(allowed: readonly string[] = []): (host: string, address: string) => boolean {
  const names: string[] = [];
  const addresses = new net.BlockList();
  for (const entry of allowed) {
    const [address, prefix] = bare(entry.trim()).split('/');
    if (!net.isIP(address)) names.push(address);
    else {
      const family = net.isIPv6(address) ? 'ipv6' : 'ipv4';
      addresses.addSubnet(address, prefix ? Number(prefix) : family === 'ipv6' ? 128 : 32, family);
    }
  }
  return (host, address) =>
    !inList(internal, address) || inList(addresses, address) || names.some((name) => hostMatches(host, name));
}

class Refused extends Error {
  readonly code = 'ERELAYREFUSED';
}

/** The password a group's containers use, the same after a restart so surviving containers keep working. */
export const relayPassword = (secret: Buffer, groupId: string) =>
  createHmac('sha256', secret).update(`relay\0${groupId}`).digest('base64url');

// `expect` is answered here, to the client; asking again upstream would only stall the body.
const HOP_BY_HOP = new Set([
  'connection',
  'expect',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

/** Raw header pairs without the ones that belong to one connection, or that `drop` names. */
function forwardedHeaders(message: http.IncomingMessage, drop: readonly string[] = []): string[] {
  const named = (message.headers.connection ?? '').split(',').map((name) => name.trim().toLowerCase());
  const out: string[] = [];
  for (let i = 0; i < message.rawHeaders.length; i += 2) {
    const name = message.rawHeaders[i].toLowerCase();
    if (HOP_BY_HOP.has(name) || named.includes(name) || drop.includes(name)) continue;
    out.push(message.rawHeaders[i], message.rawHeaders[i + 1]);
  }
  return out;
}

interface Tunnel {
  groupId: string;
  host: string;
  port: number;
}

const errorBody = (error: string, message: string) => JSON.stringify({ error, message });
const UNREACHABLE = [
  'onecli_unreachable',
  'OneCLI, which holds the key for this service, cannot be reached. Nothing was sent. Tell the user; do not retry in a loop.',
] as const;
const HTTPS_ONLY = [
  'https_only',
  'OneCLI adds this key over https only. Nothing was sent. Use the https:// address of this service.',
] as const;
/** After a host restart the relay answers before every surviving group has its session: never send its calls out keyless. */
const NOT_READY = [
  'not_ready',
  'NanoClaw is still connecting this agent group to OneCLI. Send the call again.',
] as const;
const NO_WEBSOCKET = [
  'websocket_unsupported',
  "OneCLI cannot add a key to a WebSocket on this install. Nothing was sent. Use the service's https API.",
] as const;

function answer(res: http.ServerResponse, status: number, error: string, message: string, retry = false): void {
  if (res.headersSent || res.destroyed) {
    res.destroy();
    return;
  }
  res.writeHead(status, {
    'content-type': 'application/json',
    'x-onecli-relay': error,
    // The Anthropic and OpenAI SDKs read this: no minutes of retries against a dead gateway.
    'x-should-retry': String(retry),
    ...(retry ? { 'retry-after': '1' } : {}),
  });
  res.end(errorBody(error, message));
}

function answerSocket(socket: Duplex, status: string, error: string, message: string, extra = ''): void {
  const body = errorBody(error, message);
  socket.end(
    `HTTP/1.1 ${status}\r\n${extra}content-type: application/json\r\nx-onecli-relay: ${error}\r\n` +
      `content-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`,
  );
}

export class OnecliRelay {
  private readonly gateway: URL;
  private readonly basePath: string;
  private readonly mayReach: (host: string, address: string) => boolean;
  private readonly outer = http.createServer();
  private readonly inner = http.createServer();
  private readonly plain = http.createServer((_req, res) => answer(res, 502, ...HTTPS_ONLY));
  private readonly tunnels = new WeakMap<object, Tunnel>();
  private readonly contexts = new Map<string, { cert: string; context: tls.SecureContext }>();
  private readonly sockets = new Set<Duplex>();
  // A free connection closes well before a web server's own idle limit, so a call never lands on a dead one.
  private readonly agent: http.Agent;

  constructor(private readonly options: RelayOptions) {
    this.gateway = new URL(options.gatewayUrl);
    this.basePath = this.gateway.pathname.replace(/\/+$/, '');
    this.mayReach = destinationGuard(options.privateHosts);
    const agentOptions = { keepAlive: true, timeout: 30_000 };
    this.agent = this.gateway.protocol === 'https:' ? new https.Agent(agentOptions) : new http.Agent(agentOptions);
    this.outer.on('connect', (req, socket, head) => this.onConnect(req, socket, head));
    this.outer.on('request', (req, res) => this.onPlainRequest(req, res));
    this.inner.on('request', (req, res) => void this.onKeyedRequest(req, res));
    this.inner.on('upgrade', (_req, socket) => answerSocket(socket, '501 Not Implemented', ...NO_WEBSOCKET));
    for (const server of [this.outer, this.inner, this.plain]) {
      // Uploads and held approvals take as long as they take.
      server.requestTimeout = 0;
      server.keepAliveTimeout = 65_000;
      server.on('clientError', (_err, socket) => socket.destroy());
    }
    this.outer.on('connection', (socket) => this.track(socket));
  }

  async listen(port: number, address: string): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      this.outer.once('error', reject);
      this.outer.listen(port, address, () => {
        this.outer.off('error', reject);
        this.outer.on('error', (err) => log.error('OneCLI relay error', { err }));
        resolve();
      });
    });
    return (this.outer.address() as net.AddressInfo).port;
  }

  async close(): Promise<void> {
    this.agent.destroy();
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => this.outer.close(() => resolve()));
  }

  /** The proxy address for one group's containers. */
  proxyUrl(groupId: string, host: string): string {
    const port = (this.outer.address() as net.AddressInfo).port;
    return `http://${encodeURIComponent(groupId)}:${relayPassword(this.options.secret, groupId)}@${host}:${port}`;
  }

  private track(socket: Duplex): void {
    this.sockets.add(socket);
    socket.on('close', () => this.sockets.delete(socket));
    socket.on('error', () => socket.destroy());
  }

  private signedIn(req: http.IncomingMessage): string | undefined {
    const [scheme, encoded] = (req.headers['proxy-authorization'] ?? '').split(' ');
    if (scheme.toLowerCase() !== 'basic' || !encoded) return undefined;
    const text = Buffer.from(encoded, 'base64').toString('utf8');
    const colon = text.indexOf(':');
    let groupId: string;
    try {
      groupId = decodeURIComponent(text.slice(0, colon));
    } catch (err) {
      if (!(err instanceof URIError)) throw err;
      return undefined;
    }
    const given = Buffer.from(text.slice(colon + 1));
    const wanted = Buffer.from(relayPassword(this.options.secret, groupId));
    return colon > 0 && given.length === wanted.length && timingSafeEqual(given, wanted) ? groupId : undefined;
  }

  private keyed(groupId: string, host: string): boolean {
    return this.options.route(groupId)?.hosts.some((pattern) => hostMatches(host, pattern)) ?? false;
  }

  private lookup = (
    host: string,
    options: dns.LookupOptions,
    done: (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void,
  ): void => {
    dns.lookup(host, { ...options, all: true }, (err, found) => {
      if (err) return done(err, []);
      // The checked address is the one dialed: a second lookup could answer another.
      const open = found.filter(({ address }) => this.mayReach(host, address));
      if (!open.length) return done(new Refused(`${host} is a private address`), []);
      return options.all ? done(null, open) : done(null, open[0].address, open[0].family);
    });
  };

  /** Throws for a literal address agents may not reach: Node looks up names only. */
  private checkLiteral(host: string): void {
    if (net.isIP(host) && !this.mayReach(host, host)) throw new Refused(`${host} is a private address`);
  }

  private onConnect(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
    const groupId = this.signedIn(req);
    if (!groupId) {
      const ask = 'proxy-authenticate: Basic realm="NanoClaw relay"\r\n';
      return answerSocket(socket, '407 Proxy Authentication Required', 'relay_auth', 'Unknown relay password.', ask);
    }
    const target = /^(\[[0-9a-f:.]+\]|[a-z0-9._-]+):(\d{1,5})$/i.exec(req.url ?? '');
    const port = Number(target?.[2]);
    if (!target || port < 1 || port > 65535) {
      return answerSocket(socket, '400 Bad Request', 'bad_target', 'Use CONNECT host:port.');
    }
    const host = bare(target[1]);
    if (!this.options.route(groupId)) return answerSocket(socket, '503 Service Unavailable', ...NOT_READY);
    if (head.length) socket.unshift(head);
    if (this.keyed(groupId, host)) return this.openKeyed(socket, { groupId, host, port });
    return this.openDirect(socket, host, port);
  }

  private openDirect(socket: Duplex, host: string, port: number): void {
    const fail = (err: Error) => {
      if (err instanceof Refused) {
        const message = `${err.message}; this agent may not reach it.`;
        return answerSocket(socket, '403 Forbidden', 'destination_refused', message);
      }
      return answerSocket(socket, '502 Bad Gateway', 'connect_failed', `Could not connect to ${host}:${port}.`);
    };
    try {
      this.checkLiteral(host);
    } catch (err) {
      return fail(err as Error);
    }
    const upstream = net.connect({ host, port, lookup: this.lookup as net.LookupFunction });
    this.track(upstream);
    const timer = setTimeout(() => upstream.destroy(new Error('connect timed out')), CONNECT_TIMEOUT_MS);
    const early = (err: Error) => {
      clearTimeout(timer);
      fail(err);
    };
    upstream.once('error', early);
    upstream.once('connect', () => {
      clearTimeout(timer);
      upstream.off('error', early);
      upstream.setKeepAlive(true, 30_000);
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      socket.pipe(upstream).pipe(socket);
    });
    upstream.on('close', () => clearTimeout(timer));
    upstream.on('close', () => socket.end());
    socket.on('close', () => upstream.destroy());
  }

  private openKeyed(socket: Duplex, tunnel: Tunnel): void {
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    socket.once('data', (first: Buffer) => {
      socket.pause();
      socket.unshift(first);
      // Some clients (undici) tunnel plain http too: say why it cannot work instead of a TLS error.
      if (first[0] !== 0x16) {
        this.plain.emit('connection', socket);
        socket.resume();
        return;
      }
      const secure = new tls.TLSSocket(socket as net.Socket, {
        isServer: true,
        secureContext: this.contextFor(tunnel.host),
        ALPNProtocols: ['http/1.1'],
      });
      this.track(secure);
      this.tunnels.set(secure, tunnel);
      this.inner.emit('connection', secure);
    });
  }

  private contextFor(host: string): tls.SecureContext {
    const leaf = this.options.ca.leaf(host);
    const kept = this.contexts.get(host);
    if (kept?.cert === leaf.cert) return kept.context;
    const context = tls.createSecureContext(leaf);
    this.contexts.set(host, { cert: leaf.cert, context });
    return context;
  }

  private onPlainRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    const groupId = this.signedIn(req);
    if (!groupId) {
      res.setHeader('proxy-authenticate', 'Basic realm="NanoClaw relay"');
      return answer(res, 407, 'relay_auth', 'Unknown relay password.');
    }
    if (!/^http:\/\//i.test(req.url ?? '') || !URL.canParse(req.url!)) {
      return answer(res, 400, 'bad_target', 'This is a proxy: send the full http:// address, or CONNECT.');
    }
    if (!this.options.route(groupId)) return answer(res, 503, ...NOT_READY, true);
    const url = new URL(req.url!);
    const host = bare(url.hostname);
    if (this.keyed(groupId, host)) return answer(res, 502, ...HTTPS_ONLY);
    return this.sendDirect(http, { host, port: Number(url.port || 80), path: url.pathname + url.search }, req, res);
  }

  /** One call straight to its own host, with the client's own headers. */
  private sendDirect(
    transport: typeof http | typeof https,
    target: { host: string; port: number; path: string },
    req: http.IncomingMessage,
    res: http.ServerResponse,
    replay?: Buffer,
  ): void {
    const { host } = target;
    const fail = (err: Error) =>
      err instanceof Refused
        ? answer(res, 403, 'destination_refused', `${err.message}; this agent may not reach it.`)
        : answer(res, 502, 'connect_failed', `The call to ${host} failed.`);
    try {
      this.checkLiteral(host);
    } catch (err) {
      return fail(err as Error);
    }
    const upstream = transport.request({
      ...target,
      method: req.method,
      headers: forwardedHeaders(req),
      lookup: this.lookup as net.LookupFunction,
      ...(transport === https && !net.isIP(host) ? { servername: host } : {}),
      agent: false,
    } as https.RequestOptions);
    connectDeadline(upstream);
    upstream.on('error', fail);
    upstream.on('response', (from) => passOn(from, res, forwardedHeaders(from)));
    res.on('close', () => upstream.destroy());
    if (replay) upstream.end(replay);
    else req.pipe(upstream);
  }

  private keyedOptions(req: http.IncomingMessage, tunnel: Tunnel, token: string): https.RequestOptions {
    const authority = tunnel.host.includes(':') ? `[${tunnel.host}]` : tunnel.host;
    const port = tunnel.port === 443 ? '' : `:${tunnel.port}`;
    return {
      protocol: this.gateway.protocol,
      hostname: bare(this.gateway.hostname),
      port: this.gateway.port || undefined,
      method: req.method,
      path: `${this.basePath}/r/${authority}${port}${req.url}`,
      // The gateway puts the real key where the service wants it; the client's own is a placeholder.
      headers: [
        ...forwardedHeaders(req, ['host', 'authorization']),
        'Host',
        this.gateway.host,
        'Authorization',
        `Bearer ${token}`,
      ] as unknown as http.OutgoingHttpHeaders,
      agent: this.agent,
    };
  }

  private request(options: https.RequestOptions): http.ClientRequest {
    const upstream = this.gateway.protocol === 'https:' ? https.request(options) : http.request(options);
    connectDeadline(upstream);
    return upstream;
  }

  private async onKeyedRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const tunnel = this.tunnels.get(req.socket);
    const route = tunnel && this.options.route(tunnel.groupId);
    if (!tunnel || !route || !req.url?.startsWith('/')) {
      return answer(res, 400, 'bad_target', 'Not a call this relay can send.');
    }

    // Kept so the call can go out again: with a new session, or without a key.
    let kept: Buffer[] | undefined = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > REPLAY_LIMIT) kept = undefined;
      kept?.push(chunk);
    });
    const received = new Promise<void>((resolve) => {
      req.once('end', resolve);
      req.once('close', resolve);
    });
    const wholeBody = async () => {
      req.unpipe();
      req.resume();
      await received;
      return req.complete && kept ? Buffer.concat(kept) : undefined;
    };

    const send = (token: string, body?: Buffer, again = false) => {
      const upstream = this.request(this.keyedOptions(req, tunnel, token));
      let answered = false;
      upstream.on('error', (err: NodeJS.ErrnoException) => {
        if (answered || res.destroyed) return;
        // An idle connection the web server closed as the call went out: not an outage, and safe to repeat unsent.
        if (upstream.reusedSocket && err.code === 'ECONNRESET' && !again) {
          answered = true;
          void wholeBody().then((whole) =>
            whole && (req.method === 'GET' || req.method === 'HEAD')
              ? send(token, whole, true)
              : answer(res, 503, 'connection_lost', 'The connection to OneCLI was lost. Send the call again.', true),
          );
          return;
        }
        log.warn('OneCLI relay could not reach the gateway', { host: tunnel.host, code: err.code });
        this.options.unreachable(tunnel.groupId);
        answer(res, 503, ...UNREACHABLE);
      });
      upstream.on('response', (from) => {
        answered = true;
        const decision = from.headers['x-onecli-decision'];
        // Maybe the web server's own answer because the gateway behind it is down: have that checked.
        if ([502, 503, 504].includes(from.statusCode ?? 0)) this.options.unreachable(tunnel.groupId);
        if (from.statusCode === 401 && decision === 'unauthenticated' && !again) {
          from.resume();
          void this.renewed(tunnel.groupId, token).then(async (fresh) => {
            if (!fresh) return answer(res, 503, ...UNREACHABLE);
            const whole = await wholeBody();
            if (whole) return send(fresh, whole, true);
            return answer(res, 503, 'session_renewed', 'The OneCLI session was renewed. Send the call again.', true);
          });
          return;
        }
        if (from.statusCode === 403 && decision === 'no_credential') {
          void this.refusal(from).then(async (text) => {
            // OneCLI sent nothing: none of the group's keys is for this path. So the call needs no key.
            const whole = isNoService(text) ? await wholeBody() : undefined;
            if (whole) {
              const { host, port } = tunnel;
              return this.sendDirect(https, { host, port, path: req.url! }, req, res, whole);
            }
            res.writeHead(403, forwardedHeaders(from, ['content-length']));
            res.end(text);
          });
          return;
        }
        passOn(from, res, this.originalLinks(forwardedHeaders(from)));
      });
      res.on('close', () => upstream.destroy());
      if (body) upstream.end(body);
      else req.pipe(upstream);
    };
    send(route.token);
  }

  private async renewed(groupId: string, token: string): Promise<string | undefined> {
    try {
      return await this.options.renew(groupId, token);
      // eslint-disable-next-line no-catch-all/no-catch-all -- the caller answers the agent; the backend reports the reason
    } catch (err) {
      log.warn('OneCLI session could not be renewed', { agentGroupId: groupId, err });
      return undefined;
    }
  }

  private async refusal(from: http.IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for await (const chunk of from as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > REFUSAL_LIMIT) break;
        chunks.push(chunk);
      }
      // eslint-disable-next-line no-catch-all/no-catch-all -- a cut-off refusal is still a refusal
    } catch {
      return '';
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  /**
   * OneCLI rewrites `Location` and `Link` to its own address form. The client
   * is on a proxy, so give it the real address back. The rewritten one names
   * the web server's host with or without the path it serves the gateway on.
   */
  private originalLinks(headers: string[]): string[] {
    const host = this.gateway.host.replace(/[.\\+*?[^\]$(){}|]/g, '\\$&');
    const base = this.basePath.replace(/[.\\+*?[^\]$(){}|]/g, '\\$&');
    const rewritten = new RegExp(`https?://${host}(?:${base})?/r/`, 'gi');
    return headers.map((value, i) =>
      i % 2 && /^(location|link)$/i.test(headers[i - 1]) ? value.replace(rewritten, 'https://') : value,
    );
  }
}

function isNoService(text: string): boolean {
  try {
    return (JSON.parse(text) as { error?: unknown } | null)?.error === 'no_service';
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    return false;
  }
}

/** Reaching the other side has a deadline; its answer does not (a held approval, a long model reply). */
function connectDeadline(request: http.ClientRequest): void {
  request.on('socket', (socket) => {
    if (!socket.connecting) return;
    const timer = setTimeout(
      () => request.destroy(Object.assign(new Error('connect timed out'), { code: 'ETIMEDOUT' })),
      CONNECT_TIMEOUT_MS,
    );
    const ready = socket instanceof tls.TLSSocket ? 'secureConnect' : 'connect';
    socket.once(ready, () => {
      clearTimeout(timer);
      socket.setKeepAlive(true, 30_000);
    });
    socket.once('close', () => clearTimeout(timer));
  });
}

/** Stream an answer to the client as it arrives. One cut off upstream arrives cut off, never as a whole one. */
function passOn(from: http.IncomingMessage, res: http.ServerResponse, headers: string[]): void {
  if (res.destroyed) return void from.destroy();
  res.writeHead(from.statusCode ?? 502, from.statusMessage, headers);
  res.flushHeaders();
  from.on('error', () => res.destroy());
  from.on('close', () => {
    if (!from.complete) res.destroy();
  });
  from.pipe(res);
}
