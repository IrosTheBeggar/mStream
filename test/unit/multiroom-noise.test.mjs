/**
 * src/multiroom/noise.js — the Noise KKpsk2 handshake and transport
 * encryption every Sendspin connection runs on.
 *
 * What these pin:
 *
 *   - the published test vectors for both suites, byte for byte and in both
 *     roles: the two handshake messages, the handshake hash and transport
 *     messages in each direction. Once with the runtime's own
 *     ChaCha20-Poly1305 and once with the JavaScript one Bun falls back to
 *   - two fresh sides agree with each other, payloads and all
 *   - what must fail, fails: another pre-shared key, another static key, a
 *     different prologue, the other suite, and one changed, missing or extra
 *     byte anywhere in either handshake message
 *   - the fallback pre-shared key (Sendspin's Sentinel fallback): an answer
 *     under it is accepted and reported as a fallback, a key that was tried
 *     and did not fit leaves no trace, and where no fallback was asked for an
 *     answer under another key is refused
 *   - transport: a replayed, reordered, skipped, altered, shortened or
 *     oversized message is refused, and the session refuses everything after
 *   - a public key of low order is refused instead of giving a known secret,
 *     and as a static key it is refused when the handshake is made
 *   - a step out of turn throws, a failed handshake stays failed
 *   - the handshake keeps nothing of the caller's key buffers, and leaves no
 *     copy of a private key in the buffer pool its messages are cut from
 *
 * The Bun leg runs test/fixtures/multiroom-noise-wire.mjs under bun, where
 * the ChaCha suite is the JavaScript implementation in earnest.
 */

import { describe, test, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { BUN_BIN, noBun } from '../helpers/bun.mjs';
import {
  KEY_BYTES, TAG_BYTES, MAX_MESSAGE_BYTES, MAX_PLAINTEXT_BYTES, SUITES, SUITE_NAMES, CHACHA_BACKEND,
  NoiseError, generateKeypair, publicKeyOf, createHandshake,
} from '../../src/multiroom/noise.js';
import { loadVectors, checkVector, suiteOf } from '../helpers/multiroom-noise-vectors.mjs';

const PSK = crypto.randomBytes(32);
const PROLOGUE = Buffer.from('{"type":"client/init"}{"type":"server/init"}');
const PAYLOAD_1 = Buffer.from('{"psk_id":"x","psk_category":"sn"}');
const PAYLOAD_2 = Buffer.from('{}');

// Two sides ready to shake hands. `change` adjusts either side's options.
function sides(suite, change = {}) {
  const server = generateKeypair();
  const client = generateKeypair();
  const initiator = createHandshake({ suite, role: 'initiator', s: server, rs: client.publicKey, prologue: PROLOGUE, ...change.initiator });
  const responder = createHandshake({ suite, role: 'responder', s: client, rs: server.publicKey, prologue: PROLOGUE, ...change.responder });
  return { server, client, initiator, responder };
}

// The whole handshake; returns the two transport sessions.
function connect(suite) {
  const { initiator, responder } = sides(suite);
  responder.readMessage1(initiator.writeMessage1(PAYLOAD_1));
  initiator.readMessage2(responder.writeMessage2(PAYLOAD_2, PSK), PSK);
  return { a: initiator.split(), b: responder.split(), initiator, responder };
}

const flip = (buf, at) => { const copy = Buffer.from(buf); copy[at] ^= 0x01; return copy; };
const isNoise = (err) => err instanceof NoiseError && err.code === 'ENOISE';
const isMisuse = (err) => !(err instanceof NoiseError);

describe('multiroom noise: published test vectors', () => {
  const { vectors, source } = loadVectors();

  test('the fixture holds the two suites Sendspin defines, and says where it came from', () => {
    assert.deepEqual(vectors.map(suiteOf).sort(), [...SUITE_NAMES].sort());
    assert.match(source.repository, /cacophony/);
    assert.match(source.sha256, /^[0-9a-f]{64}$/);
  });

  for (const vector of vectors) {
    test(`${vector.protocol_name}: every byte, both roles`, () => {
      assert.deepEqual(checkVector(vector), []);
    });
    test(`${vector.protocol_name}: the same with the JavaScript ChaCha20-Poly1305`, () => {
      assert.deepEqual(checkVector(vector, { forcePortableChaCha: true }), []);
    });
  }

  test('a vector that is off by one bit is noticed (the check can fail)', () => {
    const broken = structuredClone(vectors[0]);
    const text = broken.messages[0].ciphertext;
    broken.messages[0].ciphertext = text.slice(0, -1) + (text.endsWith('0') ? '1' : '0');
    assert.notDeepEqual(checkVector(broken), []);
  });

  test('ChaCha20-Poly1305 comes from node:crypto on Node', { skip: process.versions.bun ? 'this is the Node leg' : false }, () => {
    assert.equal(CHACHA_BACKEND, 'node:crypto');
  });
});

for (const suite of SUITE_NAMES) {
  describe(`multiroom noise: handshake (${suite})`, () => {
    test('two fresh sides agree: payloads arrive, hashes match, sessions talk both ways', () => {
      const { initiator, responder } = sides(suite);
      const m1 = initiator.writeMessage1(PAYLOAD_1);
      assert.equal(m1.length, KEY_BYTES + PAYLOAD_1.length + TAG_BYTES);
      assert.deepEqual(responder.readMessage1(m1), PAYLOAD_1);
      const m2 = responder.writeMessage2(PAYLOAD_2, PSK);
      assert.equal(m2.length, KEY_BYTES + PAYLOAD_2.length + TAG_BYTES);
      assert.deepEqual(initiator.readMessage2(m2, PSK), PAYLOAD_2);
      assert.deepEqual(initiator.handshakeHash(), responder.handshakeHash());
      assert.equal(initiator.handshakeHash().length, 32);

      const a = initiator.split();
      const b = responder.split();
      assert.deepEqual(b.decrypt(a.encrypt(Buffer.from('to the client'))), Buffer.from('to the client'));
      assert.deepEqual(a.decrypt(b.encrypt(Buffer.from('to the server'))), Buffer.from('to the server'));
      // the hash is still there afterwards, for a re-handshake's prologue
      assert.deepEqual(initiator.handshakeHash(), responder.handshakeHash());
      // and it is a copy: changing what was handed out changes nothing
      initiator.handshakeHash().fill(0);
      assert.deepEqual(initiator.handshakeHash(), responder.handshakeHash());
    });

    test('two handshakes between the same two sides have different hashes', () => {
      const one = sides(suite);
      const run = (initiator, responder) => {
        responder.readMessage1(initiator.writeMessage1(PAYLOAD_1));
        initiator.readMessage2(responder.writeMessage2(PAYLOAD_2, PSK), PSK);
        return initiator.handshakeHash();
      };
      const again = {
        initiator: createHandshake({ suite, role: 'initiator', s: one.server, rs: one.client.publicKey, prologue: PROLOGUE }),
        responder: createHandshake({ suite, role: 'responder', s: one.client, rs: one.server.publicKey, prologue: PROLOGUE }),
      };
      assert.notDeepEqual(run(one.initiator, one.responder), run(again.initiator, again.responder));
    });

    test('the payload of message 1 does not show on the wire', () => {
      const { initiator } = sides(suite);
      const m1 = initiator.writeMessage1(PAYLOAD_1);
      assert.equal(m1.includes(PAYLOAD_1), false);
      assert.equal(m1.includes(Buffer.from('psk_id')), false);
    });

    test('each handshake has its own ephemeral key, so two runs share no bytes', () => {
      const one = sides(suite);
      const two = createHandshake({ suite, role: 'initiator', s: one.server, rs: one.client.publicKey, prologue: PROLOGUE });
      const first = one.initiator.writeMessage1(PAYLOAD_1);
      const second = two.writeMessage1(PAYLOAD_1);
      assert.notDeepEqual(first.subarray(0, 32), second.subarray(0, 32));
      assert.notDeepEqual(first.subarray(32), second.subarray(32));
    });

    test('another pre-shared key fails at message 2, and the handshake stays failed', () => {
      const { initiator, responder } = sides(suite);
      responder.readMessage1(initiator.writeMessage1(PAYLOAD_1));
      const m2 = responder.writeMessage2(PAYLOAD_2, crypto.randomBytes(32));
      assert.throws(() => initiator.readMessage2(m2, PSK), isNoise);
      assert.throws(() => initiator.readMessage2(m2, PSK), isMisuse, 'no second try on the same handshake');
      assert.throws(() => initiator.split(), isMisuse);
      assert.throws(() => initiator.handshakeHash(), isMisuse);
    });

    test('the fallback key: an answer under it is accepted, and reported as a fallback', () => {
      const sentinel = crypto.randomBytes(32);
      const { initiator, responder } = sides(suite);
      responder.readMessage1(initiator.writeMessage1(PAYLOAD_1));
      // the client could not use the key the server named and answered with the fallback
      const m2 = responder.writeMessage2(PAYLOAD_2, sentinel);
      assert.deepEqual(initiator.readMessage2OrFallback(m2, PSK, sentinel), { payload: PAYLOAD_2, fellBack: true });
      assert.deepEqual(initiator.handshakeHash(), responder.handshakeHash());
      const a = initiator.split();
      const b = responder.split();
      assert.deepEqual(b.decrypt(a.encrypt(Buffer.from('hello'))), Buffer.from('hello'));
      assert.deepEqual(a.decrypt(b.encrypt(Buffer.from('hello back'))), Buffer.from('hello back'));
    });

    test('the fallback key: an answer under the key that was named is not a fallback', () => {
      const { initiator, responder } = sides(suite);
      responder.readMessage1(initiator.writeMessage1(PAYLOAD_1));
      const m2 = responder.writeMessage2(PAYLOAD_2, PSK);
      assert.deepEqual(initiator.readMessage2OrFallback(m2, PSK, crypto.randomBytes(32)), { payload: PAYLOAD_2, fellBack: false });
      assert.deepEqual(responder.split().decrypt(initiator.split().encrypt(Buffer.from('hello'))), Buffer.from('hello'));
    });

    test('the fallback key: an answer under neither is a failure', () => {
      const { initiator, responder } = sides(suite);
      responder.readMessage1(initiator.writeMessage1(PAYLOAD_1));
      const m2 = responder.writeMessage2(PAYLOAD_2, crypto.randomBytes(32));
      assert.throws(() => initiator.readMessage2OrFallback(m2, PSK, crypto.randomBytes(32)), (err) => isNoise(err) && isNoise(err.cause));
      assert.throws(() => initiator.split(), isMisuse);
    });

    test('without the fallback asked for, an answer under another key is refused', () => {
      const sentinel = crypto.randomBytes(32);
      const { initiator, responder } = sides(suite);
      responder.readMessage1(initiator.writeMessage1(PAYLOAD_1));
      assert.throws(() => initiator.readMessage2(responder.writeMessage2(PAYLOAD_2, sentinel), PSK), isNoise);
    });

    test('a key that was tried and did not fit leaves no trace: the result is that of trying the right key alone', () => {
      const server = generateKeypair();
      const client = generateKeypair();
      const serverEphemeral = generateKeypair();
      const right = crypto.randomBytes(32);
      const make = () => createHandshake({ suite, role: 'initiator', s: server, rs: client.publicKey, prologue: PROLOGUE, ephemeral: serverEphemeral });
      const direct = make();
      const afterATry = make();
      const responder = createHandshake({ suite, role: 'responder', s: client, rs: server.publicKey, prologue: PROLOGUE });
      const m1 = direct.writeMessage1(PAYLOAD_1);
      assert.deepEqual(afterATry.writeMessage1(PAYLOAD_1), m1, 'same keys, same ephemeral: the same message 1');
      responder.readMessage1(m1);
      const m2 = responder.writeMessage2(PAYLOAD_2, right);

      assert.deepEqual(direct.readMessage2(m2, right), PAYLOAD_2);
      assert.deepEqual(afterATry.readMessage2OrFallback(m2, crypto.randomBytes(32), right), { payload: PAYLOAD_2, fellBack: true });
      assert.deepEqual(afterATry.handshakeHash(), direct.handshakeHash());
      const data = crypto.randomBytes(100);
      assert.deepEqual(afterATry.split().encrypt(data), direct.split().encrypt(data), 'the same transport key and counter');
    });

    test('a server that is not the one the client expects fails at message 1', () => {
      const { client, initiator } = sides(suite);
      const responder = createHandshake({ suite, role: 'responder', s: client, rs: generateKeypair().publicKey, prologue: PROLOGUE });
      assert.throws(() => responder.readMessage1(initiator.writeMessage1(PAYLOAD_1)), isNoise);
    });

    test('a client that does not hold the key it claimed fails at message 2', () => {
      const { server, client } = sides(suite);
      const initiator = createHandshake({ suite, role: 'initiator', s: server, rs: client.publicKey, prologue: PROLOGUE });
      // an impostor: says it is `client` (so the server uses that public key) but holds another private key
      const impostor = generateKeypair();
      const responder = createHandshake({ suite, role: 'responder', s: impostor, rs: server.publicKey, prologue: PROLOGUE });
      const m1 = initiator.writeMessage1(PAYLOAD_1);
      // it cannot even read message 1 ...
      assert.throws(() => responder.readMessage1(m1), isNoise);
      // ... and whatever it sends back is not message 2
      assert.throws(() => initiator.readMessage2(crypto.randomBytes(50), PSK), isNoise);
    });

    test('a different prologue fails at message 1', () => {
      const { initiator, responder } = sides(suite, { responder: { prologue: Buffer.concat([PROLOGUE, Buffer.from(' ')]) } });
      assert.throws(() => responder.readMessage1(initiator.writeMessage1(PAYLOAD_1)), isNoise);
    });

    test('the other suite fails at message 1', () => {
      const other = SUITE_NAMES.find((name) => name !== suite);
      const { initiator, responder } = sides(suite, { responder: { suite: other } });
      assert.throws(() => responder.readMessage1(initiator.writeMessage1(PAYLOAD_1)), isNoise);
    });

    test('message 1 with any one byte changed, missing or added is refused', () => {
      const probe = sides(suite);
      const length = probe.initiator.writeMessage1(PAYLOAD_1).length;
      // a byte of the ephemeral key, of the encrypted payload, and of the tag; then the two lengths
      const damage = [
        (m) => flip(m, 0), (m) => flip(m, 31), (m) => flip(m, 32), (m) => flip(m, length - 17), (m) => flip(m, length - 1),
        (m) => m.subarray(0, length - 1), (m) => Buffer.concat([m, Buffer.from([0])]),
      ];
      for (const [i, spoil] of damage.entries()) {
        const { initiator, responder } = sides(suite);
        assert.throws(() => responder.readMessage1(spoil(initiator.writeMessage1(PAYLOAD_1))), isNoise, `damage ${i}`);
        assert.throws(() => responder.writeMessage2(PAYLOAD_2, PSK), isMisuse, 'and the handshake is over');
      }
    });

    test('message 2 with any one byte changed, missing or added is refused', () => {
      const damage = [
        (m) => flip(m, 0), (m) => flip(m, 31), (m) => flip(m, 32), (m) => flip(m, m.length - 1),
        (m) => m.subarray(0, m.length - 1), (m) => Buffer.concat([m, Buffer.from([0])]),
      ];
      for (const [i, spoil] of damage.entries()) {
        const { initiator, responder } = sides(suite);
        responder.readMessage1(initiator.writeMessage1(PAYLOAD_1));
        const m2 = spoil(responder.writeMessage2(PAYLOAD_2, PSK));
        assert.throws(() => initiator.readMessage2OrFallback(m2, PSK, crypto.randomBytes(32)), isNoise, `damage ${i}`);
        assert.throws(() => initiator.split(), isMisuse, 'and the handshake is over');
      }
    });

    test('a handshake message too short or too long to be one is refused before any work', () => {
      for (const size of [0, 1, 47, MAX_MESSAGE_BYTES + 1]) {
        const { responder } = sides(suite);
        assert.throws(() => responder.readMessage1(Buffer.alloc(size)), isNoise, `${size} bytes`);
      }
    });

    test('a public key of low order is refused, as an ephemeral key and as a static key', () => {
      const zero = Buffer.alloc(32);                       // the point of order 1
      const one = Buffer.concat([Buffer.from([1]), Buffer.alloc(31)]);   // a point of order 4
      for (const point of [zero, one]) {
        // as the ephemeral key at the start of a message
        const { responder } = sides(suite);
        assert.throws(() => responder.readMessage1(Buffer.concat([point, crypto.randomBytes(48)])), isNoise);
        // as the other side's static key: known when the handshake is made, and refused there,
        // so that no step that WRITES a message can fail on what the other side sent
        for (const role of ['initiator', 'responder']) {
          assert.throws(() => createHandshake({ suite, role, s: generateKeypair(), rs: point, prologue: PROLOGUE }), isNoise, role);
        }
      }
    });

    test('a step out of turn throws and is not a peer error', () => {
      const { initiator, responder } = sides(suite);
      assert.throws(() => initiator.readMessage2(Buffer.alloc(50), PSK), isMisuse);
      assert.throws(() => responder.writeMessage1(PAYLOAD_1), isMisuse);
      assert.throws(() => responder.writeMessage2(PAYLOAD_2, PSK), isMisuse);
      assert.throws(() => initiator.split(), isMisuse);
      assert.throws(() => initiator.handshakeHash(), isMisuse, 'no handshake hash before both messages are through');
      assert.throws(() => responder.readMessage2OrFallback(Buffer.alloc(50), PSK, PSK), isMisuse);

      const done = connect(suite);
      assert.throws(() => done.initiator.split(), isMisuse, 'split is once');
      assert.throws(() => done.initiator.writeMessage1(PAYLOAD_1), isMisuse);
    });

    test('a handshake can be logged or copied at any point without throwing or showing a key', () => {
      const { initiator } = sides(suite);
      assert.equal(JSON.stringify(initiator), JSON.stringify({ role: 'initiator', suite }));
      assert.deepEqual(Object.keys({ ...initiator }).filter((key) => typeof initiator[key] !== 'function'), ['role', 'suite']);
      initiator.writeMessage1(PAYLOAD_1);
      assert.equal(JSON.stringify(initiator), JSON.stringify({ role: 'initiator', suite }));
    });

    test('a payload too large for one handshake message is refused when writing', () => {
      const { initiator } = sides(suite);
      const fits = MAX_MESSAGE_BYTES - KEY_BYTES - TAG_BYTES;
      assert.throws(() => initiator.writeMessage1(Buffer.alloc(fits + 1)), RangeError);
      const again = sides(suite);
      assert.equal(again.initiator.writeMessage1(Buffer.alloc(fits)).length, MAX_MESSAGE_BYTES);
    });
  });

  describe(`multiroom noise: transport (${suite})`, () => {
    test('every size from nothing to the largest fits, and costs 16 bytes', () => {
      const { a, b } = connect(suite);
      for (const size of [0, 1, 13, 4096, MAX_PLAINTEXT_BYTES]) {
        const down = crypto.randomBytes(size);
        const up = crypto.randomBytes(size);
        const sent = a.encrypt(down);
        assert.equal(sent.length, size + TAG_BYTES);
        assert.deepEqual(b.decrypt(sent), down);
        assert.deepEqual(a.decrypt(b.encrypt(up)), up);
      }
    });

    test('one byte too many is a mistake of ours, not a message', () => {
      const { a } = connect(suite);
      assert.throws(() => a.encrypt(Buffer.alloc(MAX_PLAINTEXT_BYTES + 1)), RangeError);
      // and the session is still good
      assert.equal(a.encrypt(Buffer.alloc(1)).length, 17);
    });

    test('the same plaintext never encrypts to the same bytes twice', () => {
      const { a } = connect(suite);
      assert.notDeepEqual(a.encrypt(Buffer.from('same')), a.encrypt(Buffer.from('same')));
    });

    test('a replayed message is refused, and so is everything after it', () => {
      const { a, b } = connect(suite);
      const first = a.encrypt(Buffer.from('one'));
      const second = a.encrypt(Buffer.from('two'));
      assert.deepEqual(b.decrypt(first), Buffer.from('one'));
      assert.throws(() => b.decrypt(first), isNoise);
      assert.throws(() => b.decrypt(second), isNoise, 'a good message after a bad one: the session is over');
      assert.throws(() => b.encrypt(Buffer.from('reply')), isNoise, 'and nothing more is sent on it');
    });

    test('a message out of order, or after a skipped one, is refused', () => {
      const { a, b } = connect(suite);
      a.encrypt(Buffer.from('lost on the way'));
      assert.throws(() => b.decrypt(a.encrypt(Buffer.from('next'))), isNoise);
    });

    test('a changed, shortened or lengthened message is refused', () => {
      for (const spoil of [(m) => flip(m, 0), (m) => flip(m, m.length - 1), (m) => m.subarray(0, m.length - 1), (m) => Buffer.concat([m, Buffer.from([0])])]) {
        const { a, b } = connect(suite);
        assert.throws(() => b.decrypt(spoil(a.encrypt(Buffer.from('audio audio audio')))), isNoise);
      }
    });

    test('a message shorter than a tag, or longer than Noise allows, is refused', () => {
      for (const size of [0, 15, MAX_MESSAGE_BYTES + 1]) {
        const { b } = connect(suite);
        assert.throws(() => b.decrypt(Buffer.alloc(size)), isNoise, `${size} bytes`);
      }
    });

    test('the two directions have separate keys and separate counters', () => {
      const { a, b } = connect(suite);
      const down = a.encrypt(Buffer.from('x'));
      // the initiator cannot read its own message back: the other direction's key
      const fresh = connect(suite);
      assert.throws(() => fresh.a.decrypt(fresh.a.encrypt(Buffer.from('x'))), isNoise);
      // three one way and then one the other: each side counts only what it received
      b.decrypt(down);
      b.decrypt(a.encrypt(Buffer.from('y')));
      b.decrypt(a.encrypt(Buffer.from('z')));
      assert.deepEqual(a.decrypt(b.encrypt(Buffer.from('first the other way'))), Buffer.from('first the other way'));
    });

    test('a session from another handshake cannot read this one', () => {
      const one = connect(suite);
      const two = connect(suite);
      assert.throws(() => two.b.decrypt(one.a.encrypt(Buffer.from('x'))), isNoise);
    });

    test('Uint8Array in, Buffer out', () => {
      const { a, b } = connect(suite);
      const sent = a.encrypt(new Uint8Array([1, 2, 3]));
      assert.ok(Buffer.isBuffer(sent));
      assert.deepEqual(b.decrypt(new Uint8Array(sent)), Buffer.from([1, 2, 3]));
    });
  });
}

describe('multiroom noise: mixed ChaCha20-Poly1305 implementations', () => {
  const suite = '25519_ChaChaPoly_SHA256';

  test('the JavaScript one and the runtime\'s own understand each other, either way round', () => {
    for (const [initiatorPortable, responderPortable] of [[true, false], [false, true], [true, true]]) {
      const { initiator, responder } = sides(suite, {
        initiator: { forcePortableChaCha: initiatorPortable }, responder: { forcePortableChaCha: responderPortable },
      });
      assert.deepEqual(responder.readMessage1(initiator.writeMessage1(PAYLOAD_1)), PAYLOAD_1);
      assert.deepEqual(initiator.readMessage2(responder.writeMessage2(PAYLOAD_2, PSK), PSK), PAYLOAD_2);
      const a = initiator.split();
      const b = responder.split();
      for (const size of [0, 1, 9613, MAX_PLAINTEXT_BYTES]) {
        const data = crypto.randomBytes(size);
        assert.deepEqual(b.decrypt(a.encrypt(data)), data);
        assert.deepEqual(a.decrypt(b.encrypt(data)), data);
      }
    }
  });

  test('the JavaScript one refuses a forged message too', () => {
    const { initiator, responder } = sides(suite, { initiator: { forcePortableChaCha: true }, responder: { forcePortableChaCha: true } });
    responder.readMessage1(initiator.writeMessage1(PAYLOAD_1));
    initiator.readMessage2(responder.writeMessage2(PAYLOAD_2, PSK), PSK);
    const a = initiator.split();
    const b = responder.split();
    assert.throws(() => b.decrypt(flip(a.encrypt(Buffer.from('audio')), 2)), isNoise);
  });
});

describe('multiroom noise: keys and arguments', () => {
  test('a generated key pair is 32 bytes each, different every time, and the public key follows from the private one', () => {
    const one = generateKeypair();
    const two = generateKeypair();
    assert.equal(one.publicKey.length, 32);
    assert.equal(one.privateKey.length, 32);
    assert.notDeepEqual(one.privateKey, two.privateKey);
    assert.deepEqual(publicKeyOf(one.privateKey), one.publicKey);
    assert.deepEqual(publicKeyOf(new Uint8Array(one.privateKey)), one.publicKey);
  });

  test('the suite table is the two names Sendspin uses, and cannot be changed', () => {
    assert.deepEqual([...SUITE_NAMES], ['25519_ChaChaPoly_SHA256', '25519_AESGCM_SHA256']);
    assert.throws(() => { SUITES.extra = {}; }, TypeError);
    assert.throws(() => { SUITE_NAMES.push('x'); }, TypeError);
  });

  test('arguments that cannot be right are refused when the handshake is made', () => {
    const s = generateKeypair();
    const rs = generateKeypair().publicKey;
    const good = { suite: SUITE_NAMES[0], role: 'initiator', s, rs, prologue: PROLOGUE };
    assert.throws(() => createHandshake({ ...good, suite: '25519_AESGCM_BLAKE2b' }), TypeError);
    assert.throws(() => createHandshake({ ...good, suite: 'toString' }), TypeError, 'an inherited name is not a suite');
    assert.throws(() => createHandshake({ ...good, role: 'server' }), TypeError);
    assert.throws(() => createHandshake({ ...good, rs: rs.subarray(1) }), RangeError);
    assert.throws(() => createHandshake({ ...good, rs: rs.toString('base64url') }), TypeError);
    assert.throws(() => createHandshake({ ...good, s: { publicKey: s.publicKey } }), TypeError);
    assert.throws(() => createHandshake({ ...good, s: null }), TypeError);
    assert.throws(() => createHandshake({ ...good, prologue: 'text' }), TypeError);
    assert.throws(() => createHandshake(), TypeError);
  });

  test('a static key pair whose halves do not belong together is refused up front', () => {
    const s = { privateKey: generateKeypair().privateKey, publicKey: generateKeypair().publicKey };
    assert.throws(
      () => createHandshake({ suite: SUITE_NAMES[0], role: 'initiator', s, rs: generateKeypair().publicKey }),
      /does not belong/,
    );
  });

  test('a pre-shared key must be 32 bytes', () => {
    for (const bad of [Buffer.alloc(31), Buffer.alloc(33), 'a string', undefined]) {
      const { initiator, responder } = sides(SUITE_NAMES[0]);
      responder.readMessage1(initiator.writeMessage1(PAYLOAD_1));
      assert.throws(() => responder.writeMessage2(PAYLOAD_2, bad), isMisuse);
    }
    for (const read of [(hs, m2) => hs.readMessage2(m2, [PSK]), (hs, m2) => hs.readMessage2(m2, PSK.subarray(1)), (hs, m2) => hs.readMessage2OrFallback(m2, PSK, undefined)]) {
      const { initiator, responder } = sides(SUITE_NAMES[0]);
      responder.readMessage1(initiator.writeMessage1(PAYLOAD_1));
      assert.throws(() => read(initiator, responder.writeMessage2(PAYLOAD_2, PSK)), isMisuse);
    }
  });

  test('the handshake keeps nothing of the caller\'s: its key buffers may be zeroed once it is made', () => {
    const server = generateKeypair();
    const client = generateKeypair();
    const lent = { publicKey: Buffer.from(server.publicKey), privateKey: Buffer.from(server.privateKey) };
    const theirKey = Buffer.from(client.publicKey);
    const prologue = Buffer.from(PROLOGUE);
    const initiator = createHandshake({ suite: SUITE_NAMES[1], role: 'initiator', s: lent, rs: theirKey, prologue });
    lent.privateKey.fill(0);
    lent.publicKey.fill(0);
    theirKey.fill(0);
    prologue.fill(0);
    const responder = createHandshake({ suite: SUITE_NAMES[1], role: 'responder', s: client, rs: server.publicKey, prologue: PROLOGUE });
    assert.deepEqual(responder.readMessage1(initiator.writeMessage1(PAYLOAD_1)), PAYLOAD_1);
    assert.deepEqual(initiator.readMessage2(responder.writeMessage2(PAYLOAD_2, PSK), PSK), PAYLOAD_2);
    assert.deepEqual(responder.split().decrypt(initiator.split().encrypt(Buffer.from('x'))), Buffer.from('x'));
  });

  test('a generated private key has a buffer to itself, not a slice of the shared pool', () => {
    const { privateKey, publicKey } = generateKeypair();
    assert.equal(privateKey.buffer.byteLength, 32);
    assert.equal(privateKey.byteOffset, 0);
    assert.equal(publicKey.length, 32);
  });

  test('no copy of a static private key is left in the buffer pool the messages are cut from', () => {
    // A small Buffer shares its ArrayBuffer with others allocated around the
    // same time. Whatever a message's neighbours are, a private key is not one.
    for (const suite of SUITE_NAMES) {
      for (let run = 0; run < 25; run++) {
        const { server, client, initiator, responder } = sides(suite);
        const m1 = initiator.writeMessage1(PAYLOAD_1);
        responder.readMessage1(m1);
        const m2 = responder.writeMessage2(PAYLOAD_2, PSK);
        initiator.readMessage2OrFallback(m2, crypto.randomBytes(32), PSK);
        const down = initiator.split().encrypt(Buffer.from('audio'));
        const up = responder.split().encrypt(Buffer.from('state'));
        for (const [name, message] of Object.entries({ 'message 1': m1, 'message 2': m2, 'a message down': down, 'a message up': up })) {
          const neighbours = Buffer.from(message.buffer);
          assert.equal(neighbours.includes(server.privateKey), false, `${suite}, run ${run}: the server's private key next to ${name}`);
          assert.equal(neighbours.includes(client.privateKey), false, `${suite}, run ${run}: the client's private key next to ${name}`);
        }
      }
    }
  });

  test('the prologue defaults to empty, and an empty one matches an empty one', () => {
    const server = generateKeypair();
    const client = generateKeypair();
    const initiator = createHandshake({ suite: SUITE_NAMES[1], role: 'initiator', s: server, rs: client.publicKey });
    const responder = createHandshake({ suite: SUITE_NAMES[1], role: 'responder', s: client, rs: server.publicKey, prologue: Buffer.alloc(0) });
    assert.deepEqual(responder.readMessage1(initiator.writeMessage1(PAYLOAD_1)), PAYLOAD_1);
  });
});

// ── the same under another runtime ───────────────────────────────────────────
// The fixture runs in a child process under Node and under bun. The Node run
// is held to fixed expectations; the bun run is held to the same ones and
// then compared with Node's, byte for byte where bytes are produced.
const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'multiroom-noise-wire.mjs');

function runFixture(execPath, label) {
  const r = spawnSync(execPath, [FIXTURE], { encoding: 'utf8', timeout: 120_000, windowsHide: true });
  assert.equal(r.status, 0, `${label} fixture exited ${r.status} (${r.error?.message ?? r.signal ?? ''}):\n${r.stderr}`);
  return JSON.parse(r.stdout.trim().split('\n').pop());
}

const REFUSALS = {
  wrongPreSharedKey: 'NoiseError', alteredMessage: 'NoiseError', afterAnAlteredMessage: 'NoiseError',
  replayedMessage: 'NoiseError', shortMessage: 'NoiseError',
  oversizedPlaintext: 'RangeError', largestPlaintext: 'accepted',
  lowOrderEphemeralKey: 'NoiseError', lowOrderStaticKey: 'NoiseError',
};

function assertSound(out) {
  for (const suite of SUITE_NAMES) {
    assert.deepEqual(out.vectors[suite], { own: [], portable: [] }, `${suite}: the published vector`);
    assert.equal(out.known[suite].hashesAgree, true);
    assert.equal(out.known[suite].fellBack, true);
    assert.deepEqual(out.known[suite].roundTrips, [true, true, true, true, true]);
    assert.deepEqual(out.refusals[suite], REFUSALS, suite);
  }
  assert.equal(out.known.portableChaChaWritesTheSameBytes, true);
  assert.deepEqual(out.wire.clientInit, {
    good: 'ok', version2: 'unsupported_version', versionText: 'malformed', otherSuite: 'unsupported_suite',
    paddedId: 'malformed', secondSpelling: 'malformed', notUtf8: 'malformed', byteOrderMark: 'malformed', notJson: 'malformed',
  });
  assert.deepEqual(out.wire.json, {
    plain: 'accepted', replacementCharacter: 'accepted', strayByte: 'WireError', overlong: 'WireError',
    surrogateHalf: 'WireError', cutCharacter: 'WireError', fourByteCharacter: 'accepted', beyondUnicode: 'WireError',
    byteOrderMark: 'WireError', array: 'WireError', nestedToTheLimit: 'accepted', nestedPastTheLimit: 'WireError',
  });
  assert.deepEqual(out.wire.base64url, { roundTrip: true, secondSpelling: true, padded: true, otherAlphabet: true, impossibleLength: true, empty: true });
  assert.deepEqual(out.wire.fragments, {
    whole: 'accepted', firstInsideAnother: 'WireError', noneInFlight: 'WireError', ordinaryInside: 'WireError',
    reservedFlag: 'WireError', fragmentOfFragments: 'WireError', empty: 'WireError', afterAnError: 'WireError',
  });
  assert.deepEqual(out.wire.sentinel, { psk: '1b5e24dbc1aed95fc2a5a338a90c05df44bd10f5ec1f4cd66cbf86272767b9d3', id: 'GFsV9tLaSQm9HcFWpKsgYQOr7wFTvNUtkmFwuVz3zoo' });
  assert.equal(out.wire.audio, '040000011f71fb04cb0003d090010203');
}

describe('multiroom noise and wire: the same on every runtime', () => {
  let nodeOut;
  before(() => { nodeOut = runFixture(process.execPath, 'node'); });

  test('node: the vectors hold, what must be refused is, and parsing is strict', () => {
    assertSound(nodeOut);
    assert.equal(nodeOut.chacha, 'node:crypto');
  });

  describe('bun', { skip: noBun }, () => {
    let bunOut;
    before(() => { bunOut = runFixture(BUN_BIN, 'bun'); });

    test('the vectors hold, what must be refused is, and parsing is strict', (t) => {
      t.diagnostic(`${bunOut.runtime}: ChaCha20-Poly1305 from ${bunOut.chacha}`);
      assert.ok(['node:crypto', '@noble/ciphers'].includes(bunOut.chacha));
      assertSound(bunOut);
    });

    test('from the same keys, bun puts the same bytes on the wire as node', () => {
      assert.deepEqual(bunOut.known, nodeOut.known);
    });

    test('bun refuses what node refuses, as the same kind of error', () => {
      assert.deepEqual(bunOut.refusals, nodeOut.refusals);
      assert.deepEqual(bunOut.wire, nodeOut.wire);
    });
  });
});
