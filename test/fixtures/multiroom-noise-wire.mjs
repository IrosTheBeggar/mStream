// Child-process fixture for test/unit/multiroom-noise.test.mjs. Runs under
// Node OR Bun and puts src/multiroom/noise.js and src/multiroom/wire.js
// through work whose outcome must not depend on the runtime:
//
//   vectors    the published Noise test vectors, with the runtime's own
//              ChaCha20-Poly1305 and with the JavaScript one
//   known      a whole Sendspin handshake and some traffic from fixed keys:
//              every byte on the wire, so two runtimes can be compared
//   refusals   what must be refused, and as which kind of error
//   wire       the strict parsing, which leans on UTF-8 and base64 handling
//              that runtimes implement themselves
//
// The shipped binaries are Bun builds, and Bun's node:crypto has no
// ChaCha20-Poly1305: there that suite runs on @noble/ciphers. This is where
// that path is proven against the published vectors and against Node.
//
// Prints ONE JSON line.

import crypto from 'node:crypto';
import { loadVectors, checkVector, suiteOf } from '../helpers/multiroom-noise-vectors.mjs';
import * as noise from '../../src/multiroom/noise.js';
import * as wire from '../../src/multiroom/wire.js';

const sha256 = (...parts) => { const h = crypto.createHash('sha256'); for (const p of parts) { h.update(p); } return h.digest(); };
const fixedPair = (label) => { const privateKey = sha256(label); return { privateKey, publicKey: noise.publicKeyOf(privateKey) }; };
const nameOf = (work) => { try { work(); return 'accepted'; } catch (err) { return err?.name ?? String(err); } };
const flip = (buf, at) => { const copy = Buffer.from(buf); copy[at] ^= 0x01; return copy; };

const out = {
  runtime: process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.version}`,
  chacha: noise.CHACHA_BACKEND,
  vectors: {},
  known: {},
  refusals: {},
  wire: {},
};

// ── the published vectors ────────────────────────────────────────────────────
for (const vector of loadVectors().vectors) {
  out.vectors[suiteOf(vector)] = { own: checkVector(vector), portable: checkVector(vector, { forcePortableChaCha: true }) };
}

// ── a whole connection from fixed keys ───────────────────────────────────────
function connection(suite, { portable = false } = {}) {
  const server = fixedPair('server static');
  const client = fixedPair('client static');
  const psk = sha256('a long-term key');
  const clientInit = wire.encodeClientInit(client.publicKey, suite);
  const serverInit = wire.encodeServerInit(server.publicKey);
  const prologue = wire.prologue(clientInit, serverInit);
  const initiator = noise.createHandshake({
    suite, role: 'initiator', s: server, rs: wire.parseClientInit(clientInit).clientKey, prologue,
    ephemeral: fixedPair('server ephemeral'), forcePortableChaCha: portable,
  });
  const responder = noise.createHandshake({
    suite, role: 'responder', s: client, rs: wire.parseServerInit(serverInit).serverKey, prologue,
    ephemeral: fixedPair('client ephemeral'), forcePortableChaCha: portable,
  });
  const m1 = initiator.writeMessage1(wire.encodePskReference(psk, 'lt'));
  const reference = wire.parsePskReference(responder.readMessage1(wire.parseNoiseHandshake(wire.encodeNoiseHandshake(m1))));
  const m2 = responder.writeMessage2(wire.encodeMessage2Payload(), psk);
  // the server named some other key; this client answers with the one it has
  const read = initiator.readMessage2OrFallback(wire.parseNoiseHandshake(wire.encodeNoiseHandshake(m2)), sha256('some other key'), psk);
  return { clientInit, serverInit, m1, m2, reference, read, initiator, responder, toClient: initiator.split(), fromServer: responder.split() };
}

for (const suite of noise.SUITE_NAMES) {
  const c = connection(suite);
  const sealed = crypto.createHash('sha256');
  const received = wire.createReassembler();
  let frames = 0;
  const deliver = (plaintexts) => {
    let message = null;
    for (const plain of plaintexts) {
      const bytes = c.toClient.encrypt(plain);
      sealed.update(bytes);
      frames += 1;
      message = received.push(c.fromServer.decrypt(bytes));
    }
    return message;
  };
  const hello = { name: 'Küche ♫' };
  const queue = { tracks: Array.from({ length: 4000 }, (_v, i) => `track number ${i}`) };
  const pcm = Buffer.alloc(9600, 7);
  const large = Buffer.alloc(172800, 9);
  const roundTrips = [
    JSON.stringify(wire.decodeJson(deliver(wire.encodeJson('server/hello', hello)).body).payload) === JSON.stringify(hello),
    JSON.stringify(wire.decodeJson(deliver(wire.encodeJson('server/state', queue)).body).payload) === JSON.stringify(queue),
    wire.decodeAudioChunk(deliver(wire.encodeAudioChunk(42000000, 1500000, pcm)).body).audio.equals(pcm),
    wire.decodeAudioChunk(deliver(wire.encodeAudioChunk(-5, 0, large)).body).audio.equals(large),
  ];
  // and the other direction
  const up = c.fromServer.encrypt(wire.encodeJson('client/time', { client_transmitted: 123 })[0]);
  sealed.update(up);
  roundTrips.push(wire.decodeJson(c.toClient.decrypt(up).subarray(1)).type === 'client/time');

  out.known[suite] = {
    clientInit: c.clientInit,
    serverInit: c.serverInit,
    message1: c.m1.toString('hex'),
    message2: c.m2.toString('hex'),
    reference: c.reference,
    fellBack: c.read.fellBack,
    hash: c.initiator.handshakeHash().toString('hex'),
    hashesAgree: c.initiator.handshakeHash().equals(c.responder.handshakeHash()),
    frames,
    sealedDigest: sealed.digest('hex'),
    roundTrips,
  };
}
// The JavaScript ChaCha20-Poly1305 must write the very same bytes as whatever
// the runtime calls its own.
{
  const suite = '25519_ChaChaPoly_SHA256';
  const own = connection(suite);
  const portable = connection(suite, { portable: true });
  const data = Buffer.alloc(9613, 3);
  out.known.portableChaChaWritesTheSameBytes = own.m1.equals(portable.m1) && own.m2.equals(portable.m2)
    && own.toClient.encrypt(data).equals(portable.toClient.encrypt(data));
}

// ── what must be refused ─────────────────────────────────────────────────────
for (const suite of noise.SUITE_NAMES) {
  const r = {};
  {
    const server = fixedPair('s'); const client = fixedPair('c');
    const initiator = noise.createHandshake({ suite, role: 'initiator', s: server, rs: client.publicKey });
    const responder = noise.createHandshake({ suite, role: 'responder', s: client, rs: server.publicKey });
    responder.readMessage1(initiator.writeMessage1(Buffer.from('{}')));
    const m2 = responder.writeMessage2(Buffer.from('{}'), sha256('one key'));
    r.wrongPreSharedKey = nameOf(() => initiator.readMessage2(m2, sha256('another key')));
  }
  {
    const c = connection(suite);
    const sealed = c.toClient.encrypt(Buffer.from('audio audio audio'));
    r.alteredMessage = nameOf(() => c.fromServer.decrypt(flip(sealed, 3)));
    r.afterAnAlteredMessage = nameOf(() => c.fromServer.decrypt(sealed));
  }
  {
    const c = connection(suite);
    const sealed = c.toClient.encrypt(Buffer.from('once'));
    c.fromServer.decrypt(sealed);
    r.replayedMessage = nameOf(() => c.fromServer.decrypt(sealed));
  }
  {
    const c = connection(suite);
    r.shortMessage = nameOf(() => c.fromServer.decrypt(Buffer.alloc(15)));
  }
  {
    const c = connection(suite);
    r.oversizedPlaintext = nameOf(() => c.toClient.encrypt(Buffer.alloc(noise.MAX_PLAINTEXT_BYTES + 1)));
    r.largestPlaintext = nameOf(() => c.fromServer.decrypt(c.toClient.encrypt(Buffer.alloc(noise.MAX_PLAINTEXT_BYTES))));
  }
  {
    const responder = noise.createHandshake({ suite, role: 'responder', s: fixedPair('c'), rs: fixedPair('s').publicKey });
    r.lowOrderEphemeralKey = nameOf(() => responder.readMessage1(Buffer.concat([Buffer.alloc(32), Buffer.alloc(48, 1)])));
    r.lowOrderStaticKey = nameOf(() => noise.createHandshake({ suite, role: 'initiator', s: fixedPair('s'), rs: Buffer.concat([Buffer.from([1]), Buffer.alloc(31)]) }));
  }
  out.refusals[suite] = r;
}

// ── strict parsing ───────────────────────────────────────────────────────────
{
  const key = fixedPair('c').publicKey;
  const id = key.toString('base64url');
  const text = (value) => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
  const init = (payload) => text({ type: 'client/init', payload });
  const good = { client_id: id, version: 1, suite: '25519_AESGCM_SHA256' };
  const reason = (raw) => { const r = wire.parseClientInit(raw); return r.ok ? 'ok' : r.reason; };
  const inString = (bytes) => Buffer.concat([text('{"type":"x","payload":{"a":"'), Buffer.from(bytes), text('"}}')]);
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const secondSpelling = id.slice(0, -1) + alphabet[alphabet.indexOf(id.at(-1)) | 1];

  out.wire.clientInit = {
    good: reason(init(good)),
    version2: reason(init({ ...good, version: 2 })),
    versionText: reason(init({ ...good, version: '1' })),
    otherSuite: reason(init({ ...good, suite: 'x' })),
    paddedId: reason(init({ ...good, client_id: `${id}=` })),
    secondSpelling: reason(init({ ...good, client_id: secondSpelling })),
    notUtf8: reason(Buffer.concat([init(good).subarray(0, 10), Buffer.from([0xff]), init(good).subarray(10)])),
    byteOrderMark: reason(Buffer.concat([bom, init(good)])),
    notJson: reason(text('hello')),
  };
  out.wire.json = {
    plain: nameOf(() => wire.decodeJson(inString(text('é ♫')))),
    replacementCharacter: nameOf(() => wire.decodeJson(inString([0xef, 0xbf, 0xbd]))),
    strayByte: nameOf(() => wire.decodeJson(inString([0xff]))),
    overlong: nameOf(() => wire.decodeJson(inString([0xc0, 0xaf]))),
    surrogateHalf: nameOf(() => wire.decodeJson(inString([0xed, 0xa0, 0x80]))),
    cutCharacter: nameOf(() => wire.decodeJson(inString([0xe2, 0x99]))),
    fourByteCharacter: nameOf(() => wire.decodeJson(inString([0xf0, 0x9f, 0x8e, 0xb5]))),
    beyondUnicode: nameOf(() => wire.decodeJson(inString([0xf4, 0x90, 0x80, 0x80]))),
    byteOrderMark: nameOf(() => wire.decodeJson(Buffer.concat([bom, inString([])]))),
    array: nameOf(() => wire.decodeJson(text('[]'))),
    // the message and its payload are two levels; the rest is arrays inside
    nestedToTheLimit: nameOf(() => wire.decodeJson(text(`{"type":"x","payload":{"a":${'['.repeat(wire.MAX_JSON_DEPTH - 2)}${']'.repeat(wire.MAX_JSON_DEPTH - 2)}}}`))),
    nestedPastTheLimit: nameOf(() => wire.decodeJson(text(`{"type":"x","payload":{"a":${'['.repeat(wire.MAX_JSON_DEPTH - 1)}${']'.repeat(wire.MAX_JSON_DEPTH - 1)}}}`))),
  };
  out.wire.base64url = {
    roundTrip: wire.decodeBase64Url(wire.encodeBase64Url(key), 32)?.equals(key) === true,
    secondSpelling: wire.decodeBase64Url(secondSpelling) === null,
    padded: wire.decodeBase64Url(`${id}=`) === null,
    otherAlphabet: wire.decodeBase64Url('ab+/') === null,
    impossibleLength: wire.decodeBase64Url('A') === null,
    empty: wire.decodeBase64Url('')?.length === 0,
  };
  const sequence = (...frames) => nameOf(() => { const r = wire.createReassembler(); for (const f of frames) { r.push(Buffer.from(f)); } });
  out.wire.fragments = {
    whole: sequence([1, 0x02, 0, 0x7b], [1, 0x00], [1, 0x01, 0x7d]),
    firstInsideAnother: sequence([1, 0x02, 0], [1, 0x02, 0]),
    noneInFlight: sequence([1, 0x01, 0x61]),
    ordinaryInside: sequence([1, 0x02, 0], [0, 0x7b, 0x7d]),
    reservedFlag: sequence([1, 0x06, 0]),
    fragmentOfFragments: sequence([1, 0x02, 1]),
    empty: sequence([]),
    afterAnError: nameOf(() => {
      const r = wire.createReassembler();
      try { r.push(Buffer.from([1, 0x04, 0])); } catch (_err) { /* the protocol error */ }
      r.push(Buffer.from([0, 0x7b, 0x7d]));   // a good message, but too late
    }),
  };
  out.wire.sentinel = { psk: wire.sentinelPsk().toString('hex'), id: wire.SENTINEL_PSK_ID };
  out.wire.audio = wire.encodeAudioChunk(1234567890123, 250000, Buffer.from([1, 2, 3]))[0].toString('hex');
}

process.stdout.write(`${JSON.stringify(out)}\n`);
