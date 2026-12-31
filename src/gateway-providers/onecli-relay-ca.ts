/**
 * The relay's own certificate authority. To add a key to an HTTPS request the
 * relay must read it, so for the hosts of a group's services it answers with a
 * certificate this CA signs. The CA is made once per install, its key stays on
 * the host (data/onecli/, 0600), and only this install's agent containers trust
 * it. Certificates are written as DER by hand: Node reads X.509 but has no way
 * to make one, and this needs four shapes of it, not a dependency.
 */
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
  sign,
  X509Certificate,
} from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const DAY_MS = 24 * 60 * 60 * 1000;
const CA_DAYS = 3650;
const LEAF_DAYS = 90;

function der(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  if (body.length < 0x80) return Buffer.concat([Buffer.from([tag, body.length]), body]);
  const length: number[] = [];
  for (let n = body.length; n > 0; n >>= 8) length.unshift(n & 0xff);
  return Buffer.concat([Buffer.from([tag, 0x80 | length.length, ...length]), body]);
}
const seq = (...parts: Buffer[]) => der(0x30, ...parts);
const octets = (body: Buffer) => der(0x04, body);
const bits = (body: Buffer, unused = 0) => der(0x03, Buffer.from([unused]), body);
const TRUE = Buffer.from([0x01, 0x01, 0xff]);

function oid(dotted: string): Buffer {
  const [first, second, ...rest] = dotted.split('.').map(Number);
  const bytes = [first * 40 + second];
  for (const arc of rest) {
    const groups = [arc & 0x7f];
    for (let n = arc >> 7; n > 0; n >>= 7) groups.unshift((n & 0x7f) | 0x80);
    bytes.push(...groups);
  }
  return der(0x06, Buffer.from(bytes));
}

const ECDSA_SHA256 = seq(oid('1.2.840.10045.4.3.2'));
const name = (commonName: string) => seq(der(0x31, seq(oid('2.5.4.3'), der(0x0c, Buffer.from(commonName, 'utf8')))));
const extension = (id: string, critical: boolean, value: Buffer) =>
  seq(oid(id), ...(critical ? [TRUE] : []), octets(value));

/** GeneralizedTime with no fraction: valid from 2050 on too, where UTCTime is not. */
function time(at: Date): Buffer {
  const text = at
    .toISOString()
    .replace(/[-:T]/g, '')
    .replace(/\.\d+Z$/, 'Z');
  // RFC 5280 asks for UTCTime before 2050.
  return at.getUTCFullYear() < 2050 ? der(0x17, Buffer.from(text.slice(2))) : der(0x18, Buffer.from(text));
}

function serial(): Buffer {
  const bytes = randomBytes(16);
  // Positive, and never a needless leading zero.
  bytes[0] = (bytes[0] & 0x7f) | 0x40;
  return der(0x02, bytes);
}

const keyId = (key: KeyObject) =>
  createHash('sha1')
    .update(key.export({ type: 'spki', format: 'der' }))
    .digest();

function certificate(input: {
  subject: Buffer;
  issuer: Buffer;
  key: KeyObject;
  signer: KeyObject;
  days: number;
  extensions: Buffer[];
}): string {
  const now = Date.now();
  const body = seq(
    der(0xa0, der(0x02, Buffer.from([2]))),
    serial(),
    ECDSA_SHA256,
    input.issuer,
    seq(time(new Date(now - DAY_MS)), time(new Date(now + input.days * DAY_MS))),
    input.subject,
    input.key.export({ type: 'spki', format: 'der' }),
    der(0xa3, seq(...input.extensions)),
  );
  const signed = seq(body, ECDSA_SHA256, bits(sign('sha256', body, input.signer)));
  const lines = signed.toString('base64').match(/.{1,64}/g)!;
  return `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----\n`;
}

/** The address as a certificate names it: four or sixteen bytes. */
function ipBytes(address: string): Buffer {
  if (net.isIPv4(address)) return Buffer.from(address.split('.').map(Number));
  // The URL parser writes every IPv6 form, mapped IPv4 included, as plain groups.
  const [head, tail] = new URL(`http://[${address}]`).hostname.slice(1, -1).split('::');
  const groups = (part: string | undefined) => (part ? part.split(':') : []);
  const zeros = tail === undefined ? 0 : 8 - groups(head).length - groups(tail).length;
  const all = [...groups(head), ...Array<string>(zeros).fill('0'), ...groups(tail)];
  return Buffer.from(all.flatMap((group) => [parseInt(group, 16) >> 8, parseInt(group, 16) & 0xff]));
}

export interface Leaf {
  key: string;
  cert: string;
}

export class RelayCa {
  private readonly leafKey = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  private readonly leafKeyPem = this.leafKey.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
  private readonly leaves = new Map<string, { leaf: Leaf; until: number }>();

  private constructor(
    readonly certificate: string,
    private readonly key: KeyObject,
    private readonly subject: Buffer,
  ) {}

  /** This install's CA, made on first use. A pair that does not fit together is an error, never replaced: running containers trust it. */
  static open(dataDir: string, installName: string): RelayCa {
    const directory = path.join(dataDir, 'onecli');
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const file = path.join(directory, 'relay-ca.pem');
    const subject = name(`NanoClaw relay (${installName.slice(0, 40)})`);
    if (!fs.existsSync(file)) {
      const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
      const cert = certificate({
        subject,
        issuer: subject,
        key: publicKey,
        signer: privateKey,
        days: CA_DAYS,
        extensions: [
          extension('2.5.29.19', true, seq(TRUE, der(0x02, Buffer.from([0])))),
          extension('2.5.29.15', true, bits(Buffer.from([0x06]), 1)),
          extension('2.5.29.14', false, octets(keyId(publicKey))),
        ],
      });
      // Key and certificate in one file, so a crash never leaves half a pair.
      const temporary = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(temporary, `${privateKey.export({ type: 'pkcs8', format: 'pem' })}${cert}`, { mode: 0o600 });
      fs.renameSync(temporary, file);
    }
    const pem = fs.readFileSync(file, 'utf8');
    const cert = pem.slice(pem.indexOf('-----BEGIN CERTIFICATE-----'));
    const key = createPrivateKey(pem);
    const parsed = new X509Certificate(cert);
    if (!parsed.checkPrivateKey(key)) throw new Error(`${file}: the key and the certificate do not belong together`);
    return new RelayCa(cert, key, subjectOf(parsed));
  }

  /** A certificate for one host, kept for a third of its life. */
  leaf(host: string): Leaf {
    const kept = this.leaves.get(host);
    if (kept && kept.until > Date.now()) return kept.leaf;
    const altName = net.isIP(host) ? der(0x87, ipBytes(host)) : der(0x82, Buffer.from(host, 'ascii'));
    const cert = certificate({
      // The host is in the alternative name; a common name stops at 64 characters.
      subject: name('NanoClaw relay'),
      issuer: this.subject,
      key: this.leafKey.publicKey,
      signer: this.key,
      days: LEAF_DAYS,
      extensions: [
        extension('2.5.29.19', true, seq()),
        extension('2.5.29.15', true, bits(Buffer.from([0x80]), 7)),
        extension('2.5.29.37', false, seq(oid('1.3.6.1.5.5.7.3.1'))),
        extension('2.5.29.17', false, seq(altName)),
        extension('2.5.29.35', false, seq(der(0x80, keyId(createPublicKey(this.key))))),
      ],
    });
    const leaf = { key: this.leafKeyPem, cert };
    this.leaves.set(host, { leaf, until: Date.now() + (LEAF_DAYS / 3) * DAY_MS });
    return leaf;
  }
}

/** The certificate's subject as its own bytes, so a leaf's issuer matches it exactly. */
function subjectOf(cert: X509Certificate): Buffer {
  const read = (buffer: Buffer, at: number) => {
    let length = buffer[at + 1];
    let start = at + 2;
    if (length & 0x80) {
      const count = length & 0x7f;
      length = buffer.readUIntBE(start, count);
      start += count;
    }
    return { start, end: start + length };
  };
  const raw = cert.raw;
  let at = read(raw, read(raw, 0).start).start;
  // version, serial, algorithm, issuer, validity: the subject is the sixth.
  for (let field = 0; field < 5; field++) at = read(raw, at).end;
  return raw.subarray(at, read(raw, at).end);
}
