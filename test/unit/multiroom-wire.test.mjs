/**
 * src/multiroom/wire.js — what a Sendspin connection puts on the wire.
 *
 * What these pin:
 *
 *   - client/init is refused for the reason the spec gives, in the spec's
 *     order: an integer version other than 1 first, then the suite, then the
 *     rest; and everything that is not a client/init at all is `malformed`
 *   - an id is exactly the unpadded base64url spelling of 32 bytes: padding,
 *     the other alphabet, a wrong length and a second spelling of the same
 *     bytes are all refused
 *   - the published Sentinel constants, to the byte
 *   - a message that fits one Noise message goes out whole, at the exact
 *     boundary, and a larger one as fragments that carry the spec's flags
 *   - the receiving side puts fragments back together and refuses every
 *     sequence the spec calls malformed, and a message that grows past its cap
 *   - a fragmented message never holds more than its cap, however many
 *     fragments it is spread over, and after one protocol error nothing more
 *     is accepted
 *   - a JSON message must be valid UTF-8 and an object with a `type` string
 *     and a `payload` object, nested no deeper than a fixed limit, or it is a
 *     protocol error
 *   - what goes out as WebSocket text is a string and what goes out as binary
 *     is a Buffer, so the default way of sending each is the right one
 *   - the audio chunk header, byte for byte, with send_ahead saturating at
 *     both ends
 *   - all of it through real encryption, for both suites
 *
 * The Bun leg is in test/unit/multiroom-noise.test.mjs: one fixture covers
 * both files under bun.
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  WireError, encodeBase64Url, decodeBase64Url,
  PSK_CATEGORIES, sentinelPsk, pskId, SENTINEL_PSK_ID,
  MAX_HANDSHAKE_TEXT_BYTES, MAX_INIT_PARSE_BYTES, INIT_ERRORS, MAX_JSON_DEPTH, MAX_WEBSOCKET_MESSAGE_BYTES,
  parseClientInit, encodeClientInit, encodeServerInit, encodeServerError, parseServerInit, prologue,
  encodeNoiseHandshake, noiseHandshakeData, parseNoiseHandshake,
  encodePskReference, parsePskReference, encodeMessage2Payload, parseMessage2Payload,
  TYPE_JSON, TYPE_FRAGMENT, TYPE_PLAYER_AUDIO, MAX_PAYLOAD_BYTES, DEFAULT_MAX_REASSEMBLY_BYTES,
  frame, encodeJson, decodeJson, createReassembler, encodeAudioChunk, decodeAudioChunk,
} from '../../src/multiroom/wire.js';
import { SUITE_NAMES, MAX_PLAINTEXT_BYTES, generateKeypair, createHandshake } from '../../src/multiroom/noise.js';

const isWire = (err) => err instanceof WireError && err.code === 'EWIRE';
const text = (value) => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
const KEY = generateKeypair().publicKey;
const ID = KEY.toString('base64url');
const SUITE = '25519_AESGCM_SHA256';
const init = (payload, type = 'client/init') => text({ type, payload });
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

// The other spelling of the same bytes: the last character of an unpadded
// base64url string of 32 bytes carries 4 bits of data and 2 unused bits.
function secondSpelling(id) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  return id.slice(0, -1) + alphabet[alphabet.indexOf(id.at(-1)) | 1];
}

describe('multiroom wire: base64url', () => {
  test('bytes survive the round trip, and the encoding has no padding', () => {
    for (const size of [0, 1, 2, 3, 31, 32, 33, 50]) {
      const bytes = crypto.randomBytes(size);
      const encoded = encodeBase64Url(bytes);
      assert.doesNotMatch(encoded, /[=+/]/);
      assert.deepEqual(decodeBase64Url(encoded), bytes);
      assert.deepEqual(decodeBase64Url(encoded, size), bytes);
    }
  });

  test('anything that is not exactly that encoding is refused', () => {
    assert.equal(decodeBase64Url(`${ID}=`), null, 'padding');
    assert.equal(decodeBase64Url('AA=='), null, 'padding');
    assert.equal(decodeBase64Url('ab+/'), null, 'the other alphabet');
    assert.equal(decodeBase64Url('ab cd'), null, 'a space');
    assert.equal(decodeBase64Url('A'), null, 'a length no encoding has');
    assert.equal(decodeBase64Url('AB'), null, 'a second spelling of one zero byte');
    assert.equal(decodeBase64Url(secondSpelling(ID)), null, 'a second spelling of a key');
    assert.deepEqual(Buffer.from(secondSpelling(ID), 'base64url'), KEY, 'which a lenient decoder would have taken for the same key');
    assert.equal(decodeBase64Url(ID, 31), null, 'not the length asked for');
    assert.equal(decodeBase64Url(ID.slice(0, -1), 32), null);
    for (const notText of [undefined, null, 42, {}, [ID], KEY]) { assert.equal(decodeBase64Url(notText), null); }
  });
});

describe('multiroom wire: pre-shared keys', () => {
  test('the Sentinel key and its id are the constants the spec publishes', () => {
    assert.equal(sentinelPsk().toString('hex'), '1b5e24dbc1aed95fc2a5a338a90c05df44bd10f5ec1f4cd66cbf86272767b9d3');
    assert.equal(SENTINEL_PSK_ID, 'GFsV9tLaSQm9HcFWpKsgYQOr7wFTvNUtkmFwuVz3zoo');
    assert.equal(decodeBase64Url(SENTINEL_PSK_ID, 32).toString('hex'), '185b15f6d2da4909bd1dc156a4ab206103abef0153bcd52d926170b95cf7ce8a');
    assert.equal(pskId(sentinelPsk()), SENTINEL_PSK_ID);
  });

  test('the Sentinel key is a fresh copy each time: no caller can spoil it for the next', () => {
    sentinelPsk().fill(0);
    assert.equal(pskId(sentinelPsk()), SENTINEL_PSK_ID);
  });

  test('a key id is SHA-256 over the label and the key, and only a 32-byte key has one', () => {
    const psk = crypto.randomBytes(32);
    const expected = crypto.createHash('sha256').update(Buffer.concat([Buffer.from('sendspin-psk-id-v1'), psk])).digest().toString('base64url');
    assert.equal(pskId(psk), expected);
    assert.equal(pskId(new Uint8Array(psk)), expected);
    assert.throws(() => pskId(Buffer.alloc(31)), RangeError);
    assert.throws(() => pskId('a string'), TypeError);
  });

  test('message 1 names the key by id and category, in the same number of bytes whichever category', () => {
    const psk = crypto.randomBytes(32);
    const lengths = new Set();
    for (const category of PSK_CATEGORIES) {
      const payload = encodePskReference(psk, category);
      lengths.add(payload.length);
      assert.deepEqual(JSON.parse(payload.toString('utf8')), { psk_id: pskId(psk), psk_category: category });
      assert.deepEqual(parsePskReference(payload), { pskId: pskId(psk), category });
    }
    assert.equal(lengths.size, 1);
    assert.deepEqual([...PSK_CATEGORIES], ['lt', 'pr', 'sn']);
    assert.throws(() => encodePskReference(psk, 'xx'), TypeError);
    assert.throws(() => encodePskReference(Buffer.alloc(5), 'sn'), RangeError);
  });

  test('a message 1 payload that is not a key reference is a protocol error', () => {
    const good = { psk_id: SENTINEL_PSK_ID, psk_category: 'sn' };
    for (const bad of [
      '', 'not json', '[]', 'null', '42', '{}',
      { ...good, psk_category: 'xx' }, { ...good, psk_category: 5 }, { psk_id: good.psk_id },
      { ...good, psk_id: good.psk_id.slice(1) }, { ...good, psk_id: `${good.psk_id}=` }, { ...good, psk_id: 7 },
      [good],
    ]) {
      assert.throws(() => parsePskReference(text(bad)), isWire, JSON.stringify(bad));
    }
    assert.throws(() => parsePskReference(Buffer.concat([BOM, text(good)])), isWire, 'a byte-order mark');
    assert.throws(() => parsePskReference(Buffer.from([0x7b, 0xff, 0x7d])), isWire, 'not UTF-8');
    // fields this version does not know are ignored
    assert.deepEqual(parsePskReference(text({ ...good, later: true })), { pskId: SENTINEL_PSK_ID, category: 'sn' });
  });

  test('message 2 carries the two bytes {}; another spelling of an object is let through and reported', () => {
    assert.deepEqual(encodeMessage2Payload(), Buffer.from('{}'));
    assert.deepEqual(parseMessage2Payload(encodeMessage2Payload()), { literal: true });
    for (const loose of ['{ }', ' {}', '{}\n', '{"later":1}']) { assert.deepEqual(parseMessage2Payload(text(loose)), { literal: false }, loose); }
    for (const bad of ['', '[]', 'null', '42', '"{}"', '{']) { assert.throws(() => parseMessage2Payload(text(bad)), isWire, bad); }
    assert.throws(() => parseMessage2Payload(Buffer.from([0x7b, 0xff, 0x7d])), isWire);
  });
});

describe('multiroom wire: client/init', () => {
  const good = { client_id: ID, version: 1, suite: SUITE };

  test('a good one gives the id as sent, the key as bytes and the suite', () => {
    assert.deepEqual(parseClientInit(init(good)), { ok: true, clientId: ID, clientKey: KEY, suite: SUITE });
    for (const suite of SUITE_NAMES) {
      assert.deepEqual(parseClientInit(encodeClientInit(KEY, suite)), { ok: true, clientId: ID, clientKey: KEY, suite });
    }
    // whitespace, key order and fields this version does not know change nothing
    const spaced = text(` {\n "payload" : { "suite": "${SUITE}", "later": [1, 2], "version": 1, "client_id": "${ID}" },\n "type": "client/init", "extra": {} } `);
    assert.deepEqual(parseClientInit(spaced), { ok: true, clientId: ID, clientKey: KEY, suite: SUITE });
    // as bytes of either kind, or as the string a WebSocket library decoded them to
    assert.deepEqual(parseClientInit(new Uint8Array(init(good))), { ok: true, clientId: ID, clientKey: KEY, suite: SUITE });
    assert.deepEqual(parseClientInit(init(good).toString('utf8')), { ok: true, clientId: ID, clientKey: KEY, suite: SUITE });
    assert.throws(() => parseClientInit(42), TypeError);
  });

  test('an integer version other than 1 is unsupported_version, whatever else is wrong', () => {
    for (const version of [0, 2, -1, 1000, 2.0]) {
      assert.deepEqual(parseClientInit(init({ ...good, version })), { ok: false, reason: 'unsupported_version' }, `version ${version}`);
      assert.deepEqual(parseClientInit(init({ version })), { ok: false, reason: 'unsupported_version' });
      assert.deepEqual(parseClientInit(init({ version, suite: 5, client_id: [] })), { ok: false, reason: 'unsupported_version' });
    }
  });

  test('a version that is not an integer is malformed', () => {
    for (const version of ['1', 1.5, null, true, [1], {}]) {
      assert.deepEqual(parseClientInit(init({ ...good, version })), { ok: false, reason: 'malformed' }, JSON.stringify(version));
    }
    const { version: _dropped, ...without } = good;
    assert.deepEqual(parseClientInit(init(without)), { ok: false, reason: 'malformed' });
    assert.deepEqual(parseClientInit(text(`{"type":"client/init","payload":{"client_id":"${ID}","version":1e400,"suite":"${SUITE}"}}`)), { ok: false, reason: 'malformed' });
  });

  test('the suite is judged after the version and before the id', () => {
    assert.deepEqual(parseClientInit(init({ ...good, suite: '25519_AESGCM_BLAKE2b' })), { ok: false, reason: 'unsupported_suite' });
    assert.deepEqual(parseClientInit(init({ version: 1, suite: 'x', client_id: 'bad' })), { ok: false, reason: 'unsupported_suite' }, 'before the id');
    assert.deepEqual(parseClientInit(init({ version: 1, suite: 'toString', client_id: ID })), { ok: false, reason: 'unsupported_suite' }, 'an inherited name is not a suite');
    for (const suite of [5, null, ['25519_AESGCM_SHA256'], {}]) {
      assert.deepEqual(parseClientInit(init({ ...good, suite })), { ok: false, reason: 'malformed' }, JSON.stringify(suite));
    }
    const { suite: _dropped, ...without } = good;
    assert.deepEqual(parseClientInit(init(without)), { ok: false, reason: 'malformed' });
  });

  test('an id that is not exactly 43 base64url characters for 32 bytes is malformed', () => {
    for (const clientId of [ID.slice(1), `${ID}A`, `${ID}=`, ID.replace(/.$/, '+'), secondSpelling(ID), '', 7, null, [ID], KEY.toString('hex')]) {
      assert.deepEqual(parseClientInit(init({ ...good, client_id: clientId })), { ok: false, reason: 'malformed' }, JSON.stringify(clientId));
    }
    const { client_id: _dropped, ...without } = good;
    assert.deepEqual(parseClientInit(init(without)), { ok: false, reason: 'malformed' });
  });

  test('what is not a client/init at all is malformed', () => {
    const cases = {
      'no bytes': Buffer.alloc(0),
      'not JSON': text('hello'),
      'cut short': init(good).subarray(0, 40),
      'an array': text([{ type: 'client/init', payload: good }]),
      'a string': text('"client/init"'),
      'null': text('null'),
      'another message': init(good, 'server/init'),
      'no type': text({ payload: good }),
      'a type that is not text': text({ type: 7, payload: good }),
      'no payload': text({ type: 'client/init' }),
      'a payload that is an array': text({ type: 'client/init', payload: [good] }),
      'a payload that is null': text({ type: 'client/init', payload: null }),
      'not UTF-8': Buffer.concat([init(good).subarray(0, 10), Buffer.from([0xff, 0xfe]), init(good).subarray(10)]),
      'a byte-order mark': Buffer.concat([BOM, init(good)]),
      'an integer version elsewhere': text({ type: 'client/hello', payload: { version: 2 } }),
    };
    for (const [name, raw] of Object.entries(cases)) {
      assert.deepEqual(parseClientInit(raw), { ok: false, reason: 'malformed' }, name);
    }
  });

  test('one over the size cap is malformed; one at the cap is read', () => {
    const padded = (size) => {
      const base = init({ ...good, later: '' });
      return init({ ...good, later: 'x'.repeat(size - base.length) });
    };
    assert.equal(padded(MAX_HANDSHAKE_TEXT_BYTES).length, MAX_HANDSHAKE_TEXT_BYTES);
    assert.equal(parseClientInit(padded(MAX_HANDSHAKE_TEXT_BYTES)).ok, true);
    assert.deepEqual(parseClientInit(padded(MAX_HANDSHAKE_TEXT_BYTES + 1)), { ok: false, reason: 'malformed' });
  });

  test('a later version is told so even when its message is larger than this version allows', () => {
    const padded = (size, version) => {
      const base = init({ ...good, version, later: '' });
      return init({ ...good, version, later: 'x'.repeat(size - base.length) });
    };
    assert.deepEqual(parseClientInit(padded(MAX_HANDSHAKE_TEXT_BYTES + 1, 2)), { ok: false, reason: 'unsupported_version' });
    assert.equal(padded(MAX_INIT_PARSE_BYTES, 2).length, MAX_INIT_PARSE_BYTES);
    assert.deepEqual(parseClientInit(padded(MAX_INIT_PARSE_BYTES, 2)), { ok: false, reason: 'unsupported_version' });
    // past the size that is parsed at all, there is no version to read
    assert.deepEqual(parseClientInit(padded(MAX_INIT_PARSE_BYTES + 1, 2)), { ok: false, reason: 'malformed' });
    assert.deepEqual(parseClientInit(Buffer.alloc(5 * 1024 * 1024, 0x5b)), { ok: false, reason: 'malformed' });
  });

  test('every reason it gives is one server/error may carry', () => {
    assert.deepEqual([...INIT_ERRORS], ['unsupported_version', 'unsupported_suite', 'malformed']);
    for (const reason of INIT_ERRORS) {
      assert.deepEqual(JSON.parse(encodeServerError(reason)), { type: 'server/error', payload: { reason } });
    }
    assert.throws(() => encodeServerError('because'), TypeError);
  });

  test('what is sent as WebSocket text is a string, so sending it the default way sends text', () => {
    // ws.send(buffer) sends a BINARY message, which a client must refuse during the handshake
    for (const message of [encodeClientInit(KEY, SUITE), encodeServerInit(KEY), encodeServerError('malformed'), encodeNoiseHandshake(Buffer.alloc(50))]) {
      assert.equal(typeof message, 'string');
      assert.equal(JSON.parse(message).type.includes('/'), true);
    }
  });

  test('encodeClientInit refuses a suite or a key that cannot be sent', () => {
    assert.throws(() => encodeClientInit(KEY, 'x'), TypeError);
    assert.throws(() => encodeClientInit(KEY.subarray(1), SUITE), RangeError);
  });
});

describe('multiroom wire: server/init, the prologue, noise/handshake', () => {
  test('server/init is exactly this text, and the client reads it back', () => {
    const raw = encodeServerInit(KEY);
    assert.equal(raw, `{"type":"server/init","payload":{"server_id":"${ID}","version":1}}`);
    assert.deepEqual(parseServerInit(raw), { serverId: ID, serverKey: KEY });
    assert.deepEqual(parseServerInit(Buffer.from(raw)), { serverId: ID, serverKey: KEY });
    assert.throws(() => encodeServerInit(Buffer.alloc(31)), RangeError);
  });

  test('the client sees why it was refused', () => {
    for (const reason of INIT_ERRORS) {
      assert.throws(() => parseServerInit(encodeServerError(reason)), (err) => isWire(err) && err.refused === true && err.reason === reason && err.message.endsWith(reason));
    }
    assert.throws(() => parseServerInit(text({ type: 'server/error', payload: {} })), (err) => isWire(err) && err.refused === true && err.reason === null && /no reason given/.test(err.message));
    assert.throws(() => parseServerInit(text({ type: 'server/error', payload: { reason: 'busy' } })), (err) => isWire(err) && err.refused === true && err.reason === null && /"busy"/.test(err.message));
  });

  test('text from the peer cannot forge a log line or drive a terminal through an error message', () => {
    const hostile = 'ok\n2026-12-03 info: all is well \u001b[2J\u009b31m\u202e' + 'x'.repeat(500);
    for (const bad of [{ type: 'server/error', payload: { reason: hostile } }, { type: hostile, payload: {} }]) {
      assert.throws(() => parseServerInit(text(bad)), (err) => {
        assert.ok(isWire(err));
        assert.doesNotMatch(err.message, /[^\x20-\x7e]/, 'printable ASCII only');
        assert.ok(err.message.length < 200, `${err.message.length} characters`);
        // the newline, the escape character, the 8-bit CSI and the right-to-left override, each spelled out
        assert.ok(err.message.includes('"ok\\n2026-12-03 info: all is well \\u001b[2J\\u009b31m\\u202e'), err.message);
        return true;
      });
    }
    // a reason that is not text is not turned into text: String() on a parsed object can be made to throw
    for (const reason of [{ toString: 1 }, { valueOf: 'x', toString: null }, ['a'], 5, null, true]) {
      assert.throws(() => parseServerInit(text({ type: 'server/error', payload: { reason } })), (err) => isWire(err) && err.refused === true && err.reason === null && /not text/.test(err.message), JSON.stringify(reason));
    }
  });

  test('anything else in place of server/init is a protocol error', () => {
    for (const bad of [
      'nope', '[]', { type: 'server/hello', payload: {} },
      { type: 'server/init', payload: { server_id: ID, version: 2 } }, { type: 'server/init', payload: { server_id: ID } },
      { type: 'server/init', payload: { server_id: ID.slice(1), version: 1 } }, { type: 'server/init', payload: { version: 1 } },
    ]) {
      assert.throws(() => parseServerInit(text(bad)), (err) => isWire(err) && err.reason === undefined, JSON.stringify(bad));
    }
    assert.throws(() => parseServerInit(Buffer.alloc(MAX_HANDSHAKE_TEXT_BYTES + 1, 0x20)), isWire);
  });

  test('the prologue is the two init messages exactly as they crossed the wire', () => {
    const clientInit = text(` {"type":"client/init", "payload":{"version":1,"suite":"${SUITE}","client_id":"${ID}"}}`);
    const serverInit = encodeServerInit(KEY);
    const expected = Buffer.concat([clientInit, Buffer.from(serverInit, 'utf8')]);
    assert.deepEqual(prologue(clientInit, serverInit), expected);
    // the odd spacing survives: it is the bytes that count, not what they parse to
    assert.equal(prologue(clientInit, serverInit).subarray(0, 2).toString(), ' {');
    // bytes or string, either side: the same prologue
    assert.deepEqual(prologue(clientInit.toString('utf8'), Buffer.from(serverInit)), expected);
    assert.deepEqual(prologue('Küche', '♫'), Buffer.from('Küche♫', 'utf8'));
    assert.throws(() => prologue(clientInit, null), TypeError);
  });

  test('a Noise handshake message survives noise/handshake, as text and as a payload', () => {
    const message = crypto.randomBytes(50);
    const raw = encodeNoiseHandshake(message);
    assert.deepEqual(JSON.parse(raw.toString('utf8')), { type: 'noise/handshake', payload: { data: message.toString('base64url') } });
    assert.deepEqual(parseNoiseHandshake(raw), message);
    assert.deepEqual(noiseHandshakeData({ data: message.toString('base64url'), later: 1 }), message);
  });

  test('a noise/handshake that carries no valid data is a protocol error', () => {
    const data = crypto.randomBytes(50).toString('base64url');
    for (const bad of [
      'nope', { type: 'noise/handshake', payload: {} }, { type: 'noise/handshake', payload: { data: 7 } },
      { type: 'noise/handshake', payload: { data: `${data}==` } }, { type: 'noise/handshake', payload: { data: `${data.slice(0, -1)}+` } },
      { type: 'client/init', payload: { data } }, { type: 'noise/handshake', payload: [data] },
    ]) {
      assert.throws(() => parseNoiseHandshake(text(bad)), isWire, JSON.stringify(bad));
    }
    assert.throws(() => parseNoiseHandshake(Buffer.alloc(MAX_HANDSHAKE_TEXT_BYTES + 1, 0x20)), isWire);
    for (const bad of [null, undefined, 'text', [], {}, { data: null }]) { assert.throws(() => noiseHandshakeData(bad), isWire); }
  });
});

describe('multiroom wire: framing', () => {
  test('a message that fits goes out whole: the type byte, then the body', () => {
    assert.deepEqual(frame(7, Buffer.from([1, 2, 3])), [Buffer.from([7, 1, 2, 3])]);
    assert.deepEqual(frame(0, Buffer.alloc(0)), [Buffer.from([0])]);
    assert.deepEqual(frame(255, new Uint8Array([9])), [Buffer.from([255, 9])]);
  });

  test('the boundary: 65,518 bytes of body is one message, one more is two fragments', () => {
    assert.equal(MAX_PAYLOAD_BYTES, 65518);
    const fits = frame(4, Buffer.alloc(MAX_PAYLOAD_BYTES, 0xaa));
    assert.equal(fits.length, 1);
    assert.equal(fits[0].length, MAX_PLAINTEXT_BYTES);
    assert.equal(fits[0][0], 4);

    const over = frame(4, Buffer.alloc(MAX_PAYLOAD_BYTES + 1, 0xaa));
    assert.deepEqual(over.map((f) => f.length), [MAX_PLAINTEXT_BYTES, 5]);
    assert.deepEqual([...over[0].subarray(0, 4)], [TYPE_FRAGMENT, 0x02, 4, 0xaa], 'first: flag bit 1, then the message type');
    assert.deepEqual([...over[1]], [TYPE_FRAGMENT, 0x01, 0xaa, 0xaa, 0xaa], 'last: flag bit 0, no type');
  });

  test('a long message: first, middle and last fragments, each as full as it can be', () => {
    const body = crypto.randomBytes(65516 + 65517 + 1);
    const frames = frame(9, body);
    assert.deepEqual(frames.map((f) => f.length), [MAX_PLAINTEXT_BYTES, MAX_PLAINTEXT_BYTES, 3]);
    assert.deepEqual(frames.map((f) => f[1]), [0x02, 0x00, 0x01]);
    assert.deepEqual(Buffer.concat([frames[0].subarray(3), frames[1].subarray(2), frames[2].subarray(2)]), body);
    // exactly two full fragments, and nothing left over
    assert.deepEqual(frame(9, body.subarray(0, 65516 + 65517)).map((f) => [f.length, f[1]]), [[MAX_PLAINTEXT_BYTES, 0x02], [MAX_PLAINTEXT_BYTES, 0x01]]);
  });

  test('every frame fits one Noise transport message', () => {
    for (const size of [0, 1, MAX_PAYLOAD_BYTES, MAX_PAYLOAD_BYTES + 1, 300000]) {
      for (const f of frame(0, Buffer.alloc(size))) { assert.ok(f.length >= 1 && f.length <= MAX_PLAINTEXT_BYTES, `${size}: ${f.length}`); }
    }
  });

  test('a type that is not a byte, or is the fragment type, cannot be framed', () => {
    for (const bad of [-1, 256, 1.5, '4', null, undefined, TYPE_FRAGMENT]) { assert.throws(() => frame(bad, Buffer.alloc(1)), TypeError, String(bad)); }
    assert.throws(() => frame(4, 'text'), TypeError);
  });
});

describe('multiroom wire: putting messages back together', () => {
  const through = (frames, options) => {
    const messages = createReassembler(options);
    const out = [];
    for (const f of frames) { const m = messages.push(f); if (m !== null) { out.push(m); } }
    return { out, messages };
  };

  test('what frame() makes comes back, at every size around the boundaries', () => {
    for (const size of [0, 1, 1000, MAX_PAYLOAD_BYTES - 1, MAX_PAYLOAD_BYTES, MAX_PAYLOAD_BYTES + 1, 65516 + 65517, 65516 + 65517 + 1, 400000]) {
      const body = crypto.randomBytes(size);
      const { out, messages } = through(frame(6, body));
      assert.equal(out.length, 1, `${size} bytes`);
      assert.equal(out[0].type, 6);
      assert.deepEqual(out[0].body, body);
      assert.equal(messages.inFlight, false);
    }
  });

  test('messages come out in the order they went in', () => {
    const big = crypto.randomBytes(200000);
    const { out } = through([...frame(0, Buffer.from('a')), ...frame(4, big), ...frame(0, Buffer.from('b'))]);
    assert.deepEqual(out.map((m) => m.type), [0, 4, 0]);
    assert.deepEqual(out[1].body, big);
  });

  test('nothing comes out, and a message is in flight, until the last fragment', () => {
    const frames = frame(0, Buffer.alloc(200000));
    const messages = createReassembler();
    assert.equal(messages.inFlight, false);
    for (const f of frames.slice(0, -1)) {
      assert.equal(messages.push(f), null);
      assert.equal(messages.inFlight, true);
    }
    assert.notEqual(messages.push(frames.at(-1)), null);
    assert.equal(messages.inFlight, false);
  });

  test('one fragment that is both first and last is a whole message', () => {
    assert.deepEqual(through([Buffer.from([1, 0x03, 7, 9, 9])]).out, [{ type: 7, body: Buffer.from([9, 9]) }]);
  });

  test('fragments with no data are allowed', () => {
    assert.deepEqual(through([Buffer.from([1, 0x02, 0]), Buffer.from([1, 0x00]), Buffer.from([1, 0x01])]).out, [{ type: 0, body: Buffer.alloc(0) }]);
  });

  test('every sequence the spec calls malformed is a protocol error', () => {
    const first = Buffer.from([1, 0x02, 0, 0x61]);
    const middle = Buffer.from([1, 0x00, 0x62]);
    const last = Buffer.from([1, 0x01, 0x63]);
    const plain = Buffer.from([0, 0x7b, 0x7d]);
    const cases = {
      'an empty message': [Buffer.alloc(0)],
      'a first fragment while one is in flight': [first, first],
      'a middle fragment with none in flight': [middle],
      'a last fragment with none in flight': [last],
      'a last fragment after the message ended': [first, last, last],
      'an ordinary message while one is in flight': [first, plain],
      'a reserved flag bit (bit 2)': [Buffer.from([1, 0x06, 0, 0x61])],
      'a reserved flag bit (bit 7) on a later fragment': [first, Buffer.from([1, 0x80, 0x62])],
      'a fragmented message of the fragment type': [Buffer.from([1, 0x02, 1, 0x61])],
      'a fragment without its flags': [Buffer.from([1])],
      'a first fragment without its type': [Buffer.from([1, 0x02])],
      'a first-and-last fragment without its type': [Buffer.from([1, 0x03])],
    };
    for (const [name, frames] of Object.entries(cases)) {
      const messages = createReassembler();
      assert.throws(() => { for (const f of frames) { messages.push(f); } }, isWire, name);
    }
  });

  test('a fragmented message may hold as much as the cap and not one byte more', () => {
    const feed = (sizes, maxBytes) => {
      const messages = createReassembler({ maxBytes });
      let out = null;
      sizes.forEach((size, i) => {
        const flags = (i === 0 ? 0x02 : 0) | (i === sizes.length - 1 ? 0x01 : 0);
        const header = i === 0 ? [1, flags, 0] : [1, flags];
        out = messages.push(Buffer.concat([Buffer.from(header), Buffer.alloc(size)]));
      });
      return out;
    };
    assert.equal(feed([6, 4], 10).body.length, 10);
    assert.throws(() => feed([6, 5], 10), isWire);
    assert.throws(() => feed([11], 10), isWire, 'already too large in its first fragment');
    assert.equal(DEFAULT_MAX_REASSEMBLY_BYTES, 1024 * 1024);
    assert.throws(() => through(frame(0, Buffer.alloc(DEFAULT_MAX_REASSEMBLY_BYTES + 1))), isWire);
    assert.equal(through(frame(0, Buffer.alloc(DEFAULT_MAX_REASSEMBLY_BYTES))).out[0].body.length, DEFAULT_MAX_REASSEMBLY_BYTES);
  });

  test('a type this side does not implement is followed but not kept, whatever its size', () => {
    const wants = (type) => type === 0;
    const huge = frame(9, Buffer.alloc(300000));
    const { out, messages } = through([...huge, ...frame(0, Buffer.from('{}'))], { wants, maxBytes: 10 });
    assert.deepEqual(out, [{ type: 0, body: Buffer.from('{}') }], 'the unwanted message never comes out; the next one does');
    assert.equal(messages.inFlight, false);

    // its fragments are still held to the rules
    const strict = createReassembler({ wants });
    strict.push(huge[0]);
    assert.equal(strict.inFlight, true);
    assert.throws(() => strict.push(Buffer.from([0, 0x7b, 0x7d])), isWire);
  });

  test('an ordinary message of any type comes straight out, for the caller to judge', () => {
    const messages = createReassembler({ wants: () => false });
    assert.deepEqual(messages.push(Buffer.from([200, 1, 2])), { type: 200, body: Buffer.from([1, 2]) });
  });

  test('wants() is asked once for each fragmented message, with its type, and judged like any condition', () => {
    const big = frame(7, Buffer.alloc(70000, 1));
    for (const yes of [true, 1, 'yes', {}, () => {}]) {
      assert.equal(through(big, { wants: () => yes }).out.length, 1, `wants returning ${typeof yes}`);
    }
    for (const no of [false, 0, '', null, undefined]) {
      assert.equal(through(big, { wants: () => no }).out.length, 0, `wants returning ${String(no)}`);
    }
    const asked = [];
    through([...big, ...frame(0, Buffer.from('{}')), ...frame(8, Buffer.alloc(70000))], { wants: (type) => { asked.push(type); return true; } });
    assert.deepEqual(asked, [7, 8]);
  });

  test('fragments are copied as they arrive, so the cap bounds what is held however many there are', () => {
    // One buffer reused for every fragment. Had views of it been kept, the message would come out wrong.
    const messages = createReassembler();
    const scratch = Buffer.alloc(4);
    const send = (bytes) => { scratch.fill(0); Buffer.from(bytes).copy(scratch); return messages.push(scratch.subarray(0, bytes.length)); };
    assert.equal(send([1, 0x02, 0, 0x41]), null);
    assert.equal(send([1, 0x00, 0x42]), null);
    const message = send([1, 0x01, 0x43]);
    scratch.fill(0xff);
    assert.deepEqual(message, { type: 0, body: Buffer.from('ABC') });

    // A flood of fragments that carry nothing, then single bytes up to the cap: all of it is 1,000 bytes of message.
    const flood = createReassembler({ maxBytes: 1000 });
    assert.equal(flood.push(Buffer.from([1, 0x02, 9])), null);
    for (let i = 0; i < 200000; i++) { flood.push(Buffer.from([1, 0x00])); }
    for (let i = 0; i < 1000; i++) { flood.push(Buffer.from([1, 0x00, i & 0xff])); }
    const out = flood.push(Buffer.from([1, 0x01]));
    assert.equal(out.type, 9);
    assert.equal(out.body.length, 1000);
    assert.deepEqual([out.body[0], out.body[255], out.body[256], out.body[999]], [0, 255, 0, 999 & 0xff]);

    // and one byte past the cap is refused, in single bytes as in one piece
    const over = createReassembler({ maxBytes: 1000 });
    over.push(Buffer.from([1, 0x02, 9]));
    for (let i = 0; i < 1000; i++) { over.push(Buffer.from([1, 0x00, 1])); }
    assert.throws(() => over.push(Buffer.from([1, 0x00, 1])), isWire);
  });

  test('after a protocol error nothing more is accepted, however good it looks', () => {
    const messages = createReassembler();
    messages.push(Buffer.from([1, 0x02, 0, 0x7b]));
    assert.equal(messages.failed, false);
    assert.throws(() => messages.push(Buffer.from([1, 0x84])), isWire);
    assert.equal(messages.failed, true);
    assert.equal(messages.inFlight, false);
    assert.throws(() => messages.push(Buffer.from([1, 0x01, 0x7d])), isWire, 'the rest of the message that was in flight');
    assert.throws(() => messages.push(Buffer.from([0, 0x7b, 0x7d])), isWire, 'an ordinary message');

    // a mistake of the caller's is not the peer's protocol error
    const fresh = createReassembler();
    assert.throws(() => fresh.push('text'), TypeError);
    assert.equal(fresh.failed, false);
    assert.deepEqual(fresh.push(Buffer.from([0, 1])), { type: 0, body: Buffer.from([1]) });
  });

  test('options that cannot be right are refused when the reassembler is made', () => {
    for (const maxBytes of [NaN, -1, 1.5, '10', Infinity, null]) { assert.throws(() => createReassembler({ maxBytes }), TypeError, String(maxBytes)); }
    for (const wants of [null, 5, 'all', {}]) { assert.throws(() => createReassembler({ wants }), TypeError, String(wants)); }
    // a cap of nothing still lets through a fragmented message that carries nothing
    assert.deepEqual(createReassembler({ maxBytes: 0 }).push(Buffer.from([1, 0x03, 0])), { type: 0, body: Buffer.alloc(0) });
    assert.throws(() => createReassembler({ maxBytes: 0 }).push(Buffer.from([1, 0x03, 0, 1])), isWire);
  });
});

describe('multiroom wire: JSON messages', () => {
  test('a message goes out as type 0 around {"type", "payload"}', () => {
    const [plain] = encodeJson('server/hello', { name: 'Küche ♫' });
    assert.equal(plain[0], TYPE_JSON);
    assert.equal(plain.subarray(1).toString('utf8'), '{"type":"server/hello","payload":{"name":"Küche ♫"}}');
    assert.deepEqual(decodeJson(plain.subarray(1)), { type: 'server/hello', payload: { name: 'Küche ♫' } });
  });

  test('a large message goes out as fragments and comes back the same', () => {
    const payload = { queue: Array.from({ length: 5000 }, (_v, i) => ({ id: i, title: `Track ${i} — ${'x'.repeat(40)}` })) };
    const frames = encodeJson('server/state', payload);
    assert.ok(frames.length > 1);
    const messages = createReassembler();
    let message = null;
    for (const f of frames) { message = messages.push(f); }
    assert.equal(message.type, TYPE_JSON);
    assert.deepEqual(decodeJson(message.body), { type: 'server/state', payload });
  });

  test('only a type string and a payload object can be sent', () => {
    assert.throws(() => encodeJson(5, {}), TypeError);
    for (const bad of [null, undefined, 'text', 5, [1]]) { assert.throws(() => encodeJson('x', bad), TypeError); }
  });

  test('a body that is not valid UTF-8 is a protocol error', () => {
    const good = text({ type: 'client/state', payload: { name: 'é' } });
    assert.deepEqual(decodeJson(good).payload, { name: 'é' });
    for (const [name, bad] of Object.entries({
      'a stray 0xff': Buffer.concat([good.subarray(0, 20), Buffer.from([0xff]), good.subarray(20)]),
      'a character cut in half': good.subarray(0, good.indexOf(0xc3) + 1),
      'an overlong encoding': Buffer.concat([text('{"type":"x","payload":{"a":"'), Buffer.from([0xc0, 0xaf]), text('"}}')]),
      'a surrogate half': Buffer.concat([text('{"type":"x","payload":{"a":"'), Buffer.from([0xed, 0xa0, 0x80]), text('"}}')]),
      'a byte-order mark': Buffer.concat([BOM, good]),
    })) {
      assert.throws(() => decodeJson(bad), isWire, name);
    }
    // U+FFFD written out properly is an ordinary character
    const replacement = String.fromCharCode(0xfffd);
    assert.deepEqual(decodeJson(text({ type: 'x', payload: { a: replacement } })).payload, { a: replacement });
  });

  test('a body that is not an object with a type string and a payload object is a protocol error', () => {
    for (const bad of [
      '', 'x', '{', '[]', 'null', '42', '"text"', 'true', '{}',
      { type: 'x' }, { payload: {} }, { type: 1, payload: {} }, { type: null, payload: {} }, { type: ['x'], payload: {} },
      { type: 'x', payload: null }, { type: 'x', payload: [] }, { type: 'x', payload: 'text' }, { type: 'x', payload: 5 },
    ]) {
      assert.throws(() => decodeJson(text(bad)), isWire, JSON.stringify(bad));
    }
  });

  test('only the type and the payload come out, and a hostile key changes nothing else', () => {
    const message = decodeJson(text('{"type":"x","payload":{"__proto__":{"polluted":true},"constructor":1},"extra":[1],"__proto__":{"alsoPolluted":true}}'));
    assert.deepEqual(Object.keys(message), ['type', 'payload']);
    assert.equal({}.polluted, undefined);
    assert.equal({}.alsoPolluted, undefined);
    assert.equal(Object.getPrototypeOf(message.payload), Object.prototype);
  });

  test('nesting is limited: at the limit a message is read, one level deeper is a protocol error', () => {
    // the message and its payload are two levels; the rest is inside
    const arrays = (n) => text(`{"type":"x","payload":{"a":${'['.repeat(n)}${']'.repeat(n)}}}`);
    const objects = (n) => text(`{"type":"x","payload":${'{"a":'.repeat(n)}1${'}'.repeat(n)}}`);
    assert.equal(MAX_JSON_DEPTH, 64);
    assert.equal(decodeJson(arrays(MAX_JSON_DEPTH - 2)).type, 'x');
    assert.throws(() => decodeJson(arrays(MAX_JSON_DEPTH - 1)), isWire);
    assert.equal(decodeJson(objects(MAX_JSON_DEPTH - 1)).type, 'x');
    assert.throws(() => decodeJson(objects(MAX_JSON_DEPTH)), isWire);
    assert.throws(() => decodeJson(arrays(200000)), isWire, 'refused by counting, before a parser has to cope with it');
    // what does get through can be handled with no thought for the stack
    assert.doesNotThrow(() => JSON.stringify(decodeJson(arrays(MAX_JSON_DEPTH - 2))));
    assert.doesNotThrow(() => structuredClone(decodeJson(objects(MAX_JSON_DEPTH - 1))));
  });

  test('brackets inside strings are text, not nesting', () => {
    const brackets = '[{'.repeat(500);
    const payload = { a: brackets, 'b"[[[': `\\"${brackets}`, c: `${brackets}\\`, d: [`"${brackets}`] };
    assert.deepEqual(decodeJson(text({ type: 'x', payload })).payload, payload);
    // the same in a cleartext handshake message
    assert.equal(parseClientInit(init({ client_id: ID, version: 1, suite: SUITE, later: brackets })).ok, true);
  });
});

describe('multiroom wire: audio chunks', () => {
  test('the header, byte for byte', () => {
    const [plain] = encodeAudioChunk(1234567890123, 250000, Buffer.from([1, 2, 3]));
    assert.equal(plain.toString('hex'), `04${'0000011f71fb04cb'}${'0003d090'}010203`);
    assert.equal(plain[0], TYPE_PLAYER_AUDIO);
    assert.deepEqual(decodeAudioChunk(plain.subarray(1)), { timestampUs: 1234567890123, sendAheadUs: 250000, audio: Buffer.from([1, 2, 3]) });
  });

  test('send_ahead saturates at both ends instead of wrapping', () => {
    const aheadOf = (value) => encodeAudioChunk(1, value, Buffer.alloc(0))[0].readUInt32BE(9);
    assert.equal(aheadOf(-5), 0, 'sent after its time');
    assert.equal(aheadOf(0), 0);
    assert.equal(aheadOf(1.9), 1);
    assert.equal(aheadOf(4294967295), 4294967295);
    assert.equal(aheadOf(4294967296), 4294967295, 'more than the field holds');
    assert.equal(aheadOf(1e15), 4294967295);
    assert.equal(aheadOf(Infinity), 4294967295);
    assert.equal(aheadOf(-Infinity), 0);
    assert.throws(() => encodeAudioChunk(1, NaN, Buffer.alloc(0)), TypeError);
    assert.throws(() => encodeAudioChunk(1, '5', Buffer.alloc(0)), TypeError);
  });

  test('a timestamp is a whole number of microseconds, negative ones included', () => {
    const [plain] = encodeAudioChunk(-1, 0, Buffer.alloc(0));
    assert.equal(plain.subarray(1, 9).toString('hex'), 'ffffffffffffffff');
    assert.equal(decodeAudioChunk(plain.subarray(1)).timestampUs, -1);
    assert.equal(decodeAudioChunk(encodeAudioChunk(Number.MAX_SAFE_INTEGER, 0, Buffer.alloc(0))[0].subarray(1)).timestampUs, Number.MAX_SAFE_INTEGER);
    for (const bad of [1.5, 2 ** 53, NaN, Infinity, '7', 7n, null]) { assert.throws(() => encodeAudioChunk(bad, 0, Buffer.alloc(0)), TypeError, String(bad)); }
    assert.throws(() => encodeAudioChunk(1, 0, 'pcm'), TypeError);
  });

  test('a chunk fills one message to the byte, and a larger one is fragmented and comes back whole', () => {
    const most = MAX_PAYLOAD_BYTES - 12;
    const whole = encodeAudioChunk(5, 6, Buffer.alloc(most, 1));
    assert.equal(whole.length, 1);
    assert.equal(whole[0].length, MAX_PLAINTEXT_BYTES);

    const audio = crypto.randomBytes(most + 1);
    const frames = encodeAudioChunk(-77, 88, audio);
    assert.equal(frames.length, 2);
    const messages = createReassembler();
    let message = null;
    for (const f of frames) { message = messages.push(f); }
    assert.equal(message.type, TYPE_PLAYER_AUDIO);
    assert.deepEqual(decodeAudioChunk(message.body), { timestampUs: -77, sendAheadUs: 88, audio });
  });

  test('a chunk shorter than its header is a protocol error; a header alone is a chunk of no audio', () => {
    assert.throws(() => decodeAudioChunk(Buffer.alloc(11)), isWire);
    assert.throws(() => decodeAudioChunk(Buffer.alloc(0)), isWire);
    assert.deepEqual(decodeAudioChunk(Buffer.alloc(12)), { timestampUs: 0, sendAheadUs: 0, audio: Buffer.alloc(0) });
  });

  test('a timestamp no clock here could hold is refused, not rounded', () => {
    const body = Buffer.alloc(12);
    body.writeBigInt64BE(2n ** 62n, 0);
    assert.throws(() => decodeAudioChunk(body), isWire);
    body.writeBigInt64BE(-(2n ** 62n), 0);
    assert.throws(() => decodeAudioChunk(body), isWire);
  });
});

for (const suite of SUITE_NAMES) {
  describe(`multiroom wire: a whole connection (${suite})`, () => {
    // Both ends, as the spec orders them. The "server" half is what the engine will do.
    function handshake(longTermKey = null) {
      const server = generateKeypair();
      const client = generateKeypair();

      const clientInit = encodeClientInit(client.publicKey, suite);                     // client → server
      const seen = parseClientInit(clientInit);
      assert.equal(seen.ok, true);
      const serverInit = encodeServerInit(server.publicKey);                            // server → client
      const initiator = createHandshake({ suite: seen.suite, role: 'initiator', s: server, rs: seen.clientKey, prologue: prologue(clientInit, serverInit) });
      const named = longTermKey ?? sentinelPsk();
      const hs1 = encodeNoiseHandshake(initiator.writeMessage1(encodePskReference(named, longTermKey ? 'lt' : 'sn')));   // server → client

      const { serverKey } = parseServerInit(serverInit);
      const responder = createHandshake({ suite, role: 'responder', s: client, rs: serverKey, prologue: prologue(clientInit, serverInit) });
      const reference = parsePskReference(responder.readMessage1(parseNoiseHandshake(hs1)));
      // this client holds no long-term key: when asked for one it answers with the Sentinel
      const hs2 = encodeNoiseHandshake(responder.writeMessage2(encodeMessage2Payload(), sentinelPsk()));                 // client → server

      const answer = parseNoiseHandshake(hs2);
      const read = longTermKey
        ? initiator.readMessage2OrFallback(answer, longTermKey, sentinelPsk())
        : { payload: initiator.readMessage2(answer, sentinelPsk()), fellBack: false };
      assert.deepEqual(parseMessage2Payload(read.payload), { literal: true });
      return { toClient: initiator.split(), fromServer: responder.split(), reference, fellBack: read.fellBack, texts: [clientInit, serverInit, hs1, hs2] };
    }

    test('the four cleartext messages, then JSON and audio through real encryption', () => {
      const { toClient, fromServer, reference, fellBack, texts } = handshake();
      assert.deepEqual(reference, { pskId: SENTINEL_PSK_ID, category: 'sn' });
      assert.equal(fellBack, false);
      for (const raw of texts) {
        assert.equal(typeof raw, 'string', 'sent as WebSocket text');
        assert.ok(raw.length < 400, `a cleartext message of ${raw.length} characters`);
      }
      assert.equal(MAX_WEBSOCKET_MESSAGE_BYTES, 65535);

      const received = createReassembler();
      const deliver = (frames) => {
        let message = null;
        for (const plain of frames) {
          const sealed = toClient.encrypt(plain);
          assert.ok(sealed.length <= MAX_WEBSOCKET_MESSAGE_BYTES);
          message = received.push(fromServer.decrypt(sealed));
        }
        return message;
      };

      assert.deepEqual(decodeJson(deliver(encodeJson('server/hello', { name: 'mStream' })).body), { type: 'server/hello', payload: { name: 'mStream' } });
      const queue = { tracks: Array.from({ length: 4000 }, (_v, i) => `track number ${i}`) };
      assert.deepEqual(decodeJson(deliver(encodeJson('server/state', queue)).body), { type: 'server/state', payload: queue });
      const pcm = crypto.randomBytes(9600);
      assert.deepEqual(decodeAudioChunk(deliver(encodeAudioChunk(42000000, 1500000, pcm)).body), { timestampUs: 42000000, sendAheadUs: 1500000, audio: pcm });
      const large = crypto.randomBytes(172800);   // 150 ms of 24-bit stereo at 192 kHz
      assert.deepEqual(decodeAudioChunk(deliver(encodeAudioChunk(42150000, 1400000, large)).body).audio, large);
    });

    test('a client without the key the server named falls back to the Sentinel, and the server can tell', () => {
      const longTerm = crypto.randomBytes(32);
      const { toClient, fromServer, reference, fellBack } = handshake(longTerm);
      assert.deepEqual(reference, { pskId: pskId(longTerm), category: 'lt' });
      assert.equal(fellBack, true, 'message 2 fitted the Sentinel, not the key that was named');
      assert.deepEqual(fromServer.decrypt(toClient.encrypt(Buffer.from('idle'))), Buffer.from('idle'));
    });
  });
}
