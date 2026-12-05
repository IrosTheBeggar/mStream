// What a Sendspin connection puts on the wire, as bytes in and bytes out
// (docs/multiroom-plan.md, section 4.4; the Sendspin spec, messaging.md and
// connection.md). Nothing here keeps a socket, a clock or a key: the
// connection (a later file) decides WHEN to send what, src/multiroom/noise.js
// does the cryptography, and this file is only the shapes.
//
// A connection has two phases.
//
//   1. Four cleartext WebSocket TEXT messages, each one JSON object:
//        client → server   client/init       the client's public key and cipher suite
//        server → client   server/init       the server's public key
//                          (or server/error, and the connection closes)
//        server → client   noise/handshake   Noise message 1
//        client → server   noise/handshake   Noise message 2
//      The exact bytes of client/init followed by the exact bytes of
//      server/init are the handshake's prologue, so both must be kept as they
//      crossed the wire, not re-encoded.
//
//   2. After that every WebSocket BINARY message is one Noise transport
//      message. Decrypted, its first byte is the message type:
//        0        a JSON message, {"type": ..., "payload": {...}}
//        1        a fragment of a message too large for one Noise message
//        4-7      the player role (4 is an audio chunk)
//        others   other roles, or reserved
//
// Text or binary is the WebSocket's own marking and not visible in the bytes,
// so it is the connection's to check: text only in phase 1, binary only in
// phase 2. To make the sending side hard to get wrong, what goes out as text
// is returned as a string and what goes out as binary as Buffers.
//
// Everything that parses what the other side sent is strict, and fails in one
// of two ways. A WireError means the peer broke the protocol and the
// connection must close. For client/init alone the spec wants the reason sent
// back first, so parseClientInit returns it instead of throwing.

import crypto from 'node:crypto';
import buffer from 'node:buffer';
import { SUITE_NAMES, KEY_BYTES, MAX_MESSAGE_BYTES, MAX_PLAINTEXT_BYTES } from './noise.js';

/** The peer sent something the protocol does not allow. The connection must close. */
export class WireError extends Error {
  constructor(message) {
    super(message);
    this.name = 'WireError';
    this.code = 'EWIRE';
  }
}

// No valid message of this protocol, text or binary, is larger than one Noise
// transport message. The WebSocket listener should refuse anything bigger
// before it is buffered; the checks in this file only see what it let through.
export const MAX_WEBSOCKET_MESSAGE_BYTES = MAX_MESSAGE_BYTES;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function asBuffer(value, name) {
  if (Buffer.isBuffer(value)) { return value; }
  if (value instanceof Uint8Array) { return Buffer.from(value.buffer, value.byteOffset, value.byteLength); }
  throw new TypeError(`wire: ${name} must be a Buffer or a Uint8Array`);
}

// A cleartext handshake message as its bytes. A WebSocket library hands a text
// message over either as its UTF-8 bytes or already decoded to a string; text
// frames are valid UTF-8, so encoding the string again gives the bytes back.
function textBytes(value, name) {
  return typeof value === 'string' ? Buffer.from(value, 'utf8') : asBuffer(value, name);
}

// Text from the peer on its way into an error message or a log line: cut
// short, quoted, and with everything but printable ASCII spelled as an escape,
// so it can neither forge a log line nor drive a terminal. What is not text is
// not converted to it: a parsed object decides for itself what String() does
// with it.
export function quoted(text) {
  if (typeof text !== 'string') { return 'something that is not text'; }
  return JSON.stringify(text.slice(0, 64)).replace(/[^\x20-\x7e]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

// ── JSON, strictly ───────────────────────────────────────────────────────────
// Buffer.toString('utf8') turns each invalid sequence into U+FFFD without a
// word. The spec asks for valid UTF-8, so check first. node:buffer's isUtf8
// does it without building a string; where a runtime lacks it, encoding the
// decoded text again and comparing gives the same answer.
const validUtf8 = typeof buffer.isUtf8 === 'function'
  ? (bytes) => buffer.isUtf8(bytes)
  : (bytes) => Buffer.from(bytes.toString('utf8'), 'utf8').equals(bytes);

// Far deeper than any message the protocol defines (its deepest are a handful
// of levels, and client/hello is limited to 10), and shallow enough that
// nothing done with a parsed message afterwards, such as JSON.stringify for a
// log line, can run out of stack on it.
export const MAX_JSON_DEPTH = 64;

// How deep the brackets of a JSON text nest, read off the bytes without
// parsing: 1 for an object or list with nothing nested in it, as the spec
// counts a message's levels. Brackets inside strings do not count. For text
// that is not JSON the answer means nothing, and JSON.parse refuses it next
// anyway.
export function nestingDepth(bytes) {
  let depth = 0;
  let deepest = 0;
  let inString = false;
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i];
    if (inString) {
      if (byte === 0x5c) { i += 1; } else if (byte === 0x22) { inString = false; }
    } else if (byte === 0x22) {
      inString = true;
    } else if (byte === 0x7b || byte === 0x5b) {
      depth += 1;
      if (depth > deepest) { deepest = depth; }
    } else if (byte === 0x7d || byte === 0x5d) {
      depth -= 1;
    }
  }
  return deepest;
}

const NOT_JSON = Symbol('not JSON');

// The value a JSON text stands for, or NOT_JSON: not valid UTF-8 (a byte-order
// mark counts, RFC 8259 forbids sending one), nested too deep, or not JSON.
function parseJson(bytes) {
  if (!validUtf8(bytes) || nestingDepth(bytes) > MAX_JSON_DEPTH) { return NOT_JSON; }
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch (_err) {
    return NOT_JSON;
  }
}

/**
 * The { type, payload } of a JSON message, or null when the bytes are not a
 * JSON object with a `type` string and a `payload` object.
 */
function parseMessage(bytes) {
  const message = parseJson(bytes);
  if (!isObject(message) || typeof message.type !== 'string' || !isObject(message.payload)) { return null; }
  return { type: message.type, payload: message.payload };
}

const messageText = (type, payload) => JSON.stringify({ type, payload });

// ── base64url, without padding ───────────────────────────────────────────────
export const encodeBase64Url = (bytes) => asBuffer(bytes, 'bytes').toString('base64url');

/**
 * The bytes a base64url string stands for, or null when it is not exactly the
 * unpadded base64url encoding of some bytes (of `length` bytes, when given).
 * Exactly: Buffer.from(text, 'base64url') skips what it does not understand
 * and accepts several spellings of the same bytes. A key that is also an
 * identity must have one spelling.
 */
export function decodeBase64Url(text, length = null) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/.test(text)) { return null; }
  const bytes = Buffer.from(text, 'base64url');
  if (bytes.toString('base64url') !== text) { return null; }
  if (length !== null && bytes.length !== length) { return null; }
  return bytes;
}

// ── pre-shared keys ──────────────────────────────────────────────────────────
// What a pre-shared key is being used as: long-term (a paired device),
// pairing (during a pairing attempt) or the Sentinel.
export const PSK_CATEGORIES = Object.freeze(['lt', 'pr', 'sn']);

/**
 * The Sentinel: a published constant, used when no other pre-shared key
 * applies. It keeps the handshake uniform and authenticates nobody.
 * A fresh copy each call, so no caller can change it for the others.
 */
export const sentinelPsk = () => crypto.createHash('sha256').update('sendspin-sentinel-psk-v1').digest();

/** How a pre-shared key is named on the wire without giving it away: base64url(SHA-256("sendspin-psk-id-v1" || psk)). */
export function pskId(psk) {
  const key = asBuffer(psk, 'psk');
  if (key.length !== KEY_BYTES) { throw new RangeError(`wire: a pre-shared key is ${KEY_BYTES} bytes, got ${key.length}`); }
  return crypto.createHash('sha256').update('sendspin-psk-id-v1').update(key).digest().toString('base64url');
}

export const SENTINEL_PSK_ID = pskId(sentinelPsk());

// ── phase 1: the cleartext handshake messages ────────────────────────────────
// The spec sets no size for these. A real client/init is about 150 bytes and a
// real noise/handshake about 200; this leaves room for fields a later revision
// may add and none for a megabyte of JSON from a stranger.
export const MAX_HANDSHAKE_TEXT_BYTES = 4096;

// client/init is read before anything is known about the sender, and the spec
// wants a later version's message answered with `unsupported_version` whatever
// else it holds. So a client/init is parsed up to this size to find its
// version, even though one of this version must fit the smaller limit above.
export const MAX_INIT_PARSE_BYTES = 65536;

export const INIT_ERRORS = Object.freeze(['unsupported_version', 'unsupported_suite', 'malformed']);

function publicKeyText(publicKey, name) {
  const key = asBuffer(publicKey, name);
  if (key.length !== KEY_BYTES) { throw new RangeError(`wire: ${name} is ${KEY_BYTES} bytes, got ${key.length}`); }
  return key.toString('base64url');
}

/**
 * Read a client/init. `raw` is the text message exactly as received: its
 * bytes, or the string they decode to. The caller also needs it for the
 * prologue, and must itself have checked that it arrived as text.
 *
 *   { ok: true, clientId, clientKey, suite }
 *       clientId   the 43-character id as sent: the client's identity
 *       clientKey  the same as 32 bytes: its static public key
 *   { ok: false, reason }
 *       reason     what server/error must say before the connection closes
 *
 * The order of the checks is the spec's (connection.md, "Failure Handling"):
 * an integer version other than 1 is `unsupported_version` whatever else the
 * payload holds, because a later version may have another shape; then the
 * suite; then the rest. Anything that is not a client/init at all is
 * `malformed`. JSON has one kind of number, so a version written 1.0 is 1.
 */
export function parseClientInit(raw) {
  const refuse = (reason) => ({ ok: false, reason });
  const bytes = textBytes(raw, 'raw');
  if (bytes.length > MAX_INIT_PARSE_BYTES) { return refuse('malformed'); }
  const message = parseMessage(bytes);
  if (message === null || message.type !== 'client/init') { return refuse('malformed'); }
  const { version, suite, client_id: clientId } = message.payload;
  if (Number.isInteger(version) && version !== 1) { return refuse('unsupported_version'); }
  if (version !== 1) { return refuse('malformed'); }
  if (bytes.length > MAX_HANDSHAKE_TEXT_BYTES) { return refuse('malformed'); }
  if (typeof suite !== 'string') { return refuse('malformed'); }
  if (!SUITE_NAMES.includes(suite)) { return refuse('unsupported_suite'); }
  const clientKey = decodeBase64Url(clientId, KEY_BYTES);
  if (clientKey === null) { return refuse('malformed'); }
  return { ok: true, clientId, clientKey, suite };
}

/** A client/init, as the text to send (the client's side; the server only reads one). */
export function encodeClientInit(clientPublicKey, suite) {
  if (!SUITE_NAMES.includes(suite)) { throw new TypeError(`wire: unknown suite ${suite}`); }
  return messageText('client/init', { client_id: publicKeyText(clientPublicKey, 'clientPublicKey'), version: 1, suite });
}

/** The server/init to send, as text. The same text is the second half of the prologue. */
export function encodeServerInit(serverPublicKey) {
  return messageText('server/init', { server_id: publicKeyText(serverPublicKey, 'serverPublicKey'), version: 1 });
}

/** The server/error sent in place of server/init, as text. */
export function encodeServerError(reason) {
  if (!INIT_ERRORS.includes(reason)) { throw new TypeError(`wire: ${reason} is not a server/error reason`); }
  return messageText('server/error', { reason });
}

/**
 * The client's side: read the answer to client/init. Returns { serverId,
 * serverKey }. Throws WireError otherwise. When the answer was a server/error
 * the error's `refused` is true and its `reason` is the reason the server
 * gave, or null when that was none of the three the spec defines.
 */
export function parseServerInit(raw) {
  const bytes = textBytes(raw, 'raw');
  if (bytes.length > MAX_HANDSHAKE_TEXT_BYTES) { throw new WireError('the answer to client/init is too large'); }
  const message = parseMessage(bytes);
  if (message === null) { throw new WireError('the answer to client/init is not a JSON message'); }
  if (message.type === 'server/error') {
    const { reason } = message.payload;
    const known = INIT_ERRORS.includes(reason);
    const err = new WireError(`the server refused client/init: ${known ? reason : (reason === undefined ? 'no reason given' : quoted(reason))}`);
    err.refused = true;
    err.reason = known ? reason : null;
    throw err;
  }
  if (message.type !== 'server/init') { throw new WireError(`expected server/init, got ${quoted(message.type)}`); }
  if (message.payload.version !== 1) { throw new WireError('server/init is not version 1'); }
  const serverKey = decodeBase64Url(message.payload.server_id, KEY_BYTES);
  if (serverKey === null) { throw new WireError('server/init has no valid server_id'); }
  return { serverId: message.payload.server_id, serverKey };
}

/**
 * The prologue of the first handshake: client/init and then server/init, byte
 * for byte as they crossed the wire. Pass each as received or as sent, bytes
 * or string, never as a re-encoding of what it parsed to.
 */
export function prologue(clientInit, serverInit) {
  return Buffer.concat([textBytes(clientInit, 'clientInit'), textBytes(serverInit, 'serverInit')]);
}

/** A noise/handshake message around one Noise handshake message, as the text to send. */
export function encodeNoiseHandshake(noiseMessage) {
  return messageText('noise/handshake', { data: encodeBase64Url(noiseMessage) });
}

/**
 * The Noise handshake message inside a noise/handshake payload. The same
 * payload arrives in cleartext during the first handshake and as an encrypted
 * JSON message during a re-handshake.
 */
export function noiseHandshakeData(payload) {
  const data = isObject(payload) ? decodeBase64Url(payload.data) : null;
  if (data === null) { throw new WireError('noise/handshake carries no valid data'); }
  return data;
}

/** Read a cleartext noise/handshake text message: the Noise handshake message inside it. */
export function parseNoiseHandshake(raw) {
  const bytes = textBytes(raw, 'raw');
  if (bytes.length > MAX_HANDSHAKE_TEXT_BYTES) { throw new WireError('noise/handshake is too large'); }
  const message = parseMessage(bytes);
  if (message === null || message.type !== 'noise/handshake') { throw new WireError('expected noise/handshake'); }
  return noiseHandshakeData(message.payload);
}

/**
 * The payload of Noise message 1 (server → client): which pre-shared key the
 * server will expect in message 2, named by its id, and what it uses it as.
 */
export function encodePskReference(psk, category) {
  if (!PSK_CATEGORIES.includes(category)) { throw new TypeError(`wire: ${category} is not a pre-shared key category`); }
  return Buffer.from(JSON.stringify({ psk_id: pskId(psk), psk_category: category }), 'utf8');
}

/** The client's side of the same: { pskId, category }. Throws WireError when the payload is not that. */
export function parsePskReference(payload) {
  const value = parseJson(asBuffer(payload, 'payload'));
  if (!isObject(value) || decodeBase64Url(value.psk_id, KEY_BYTES) === null || !PSK_CATEGORIES.includes(value.psk_category)) {
    throw new WireError('Noise message 1 carries no valid pre-shared key reference');
  }
  return { pskId: value.psk_id, category: value.psk_category };
}

/** The payload of Noise message 2 (client → server): the two bytes `{}`. */
export const encodeMessage2Payload = () => Buffer.from('{}', 'utf8');

/**
 * Check the payload of Noise message 2. It must be a JSON object, and a
 * conforming client sends exactly the two bytes `{}`. Returns { literal }:
 * false for an object spelled any other way, which the reference server also
 * lets through and reports. Throws WireError for anything that is not an
 * object, including a payload of no bytes.
 */
export function parseMessage2Payload(payload) {
  const bytes = asBuffer(payload, 'payload');
  if (!isObject(parseJson(bytes))) { throw new WireError('Noise message 2 does not carry a JSON object'); }
  return { literal: bytes.length === 2 && bytes[0] === 0x7b && bytes[1] === 0x7d };
}

// ── phase 2: what is inside each Noise transport message ─────────────────────
export const TYPE_JSON = 0;
export const TYPE_FRAGMENT = 1;
export const TYPE_PLAYER_AUDIO = 4;

// One Noise transport message holds 65535 bytes less its 16-byte tag, and the
// first of those is the type byte. So one message carries this much payload.
export const MAX_PAYLOAD_BYTES = MAX_PLAINTEXT_BYTES - 1;

// A receiver may give up on a fragmented message that grows past a limit of
// its own choosing, large enough for anything valid it can be sent. What a
// client sends a server is small: client/hello is capped at 16,384 bytes by
// the spec and the rest is smaller still.
export const DEFAULT_MAX_REASSEMBLY_BYTES = 1024 * 1024;

const FLAG_LAST = 0x01;
const FLAG_FIRST = 0x02;
const FLAGS_RESERVED = 0xfc;
const FIRST_FRAGMENT_DATA = MAX_PLAINTEXT_BYTES - 3;   // after [1][flags][type]
const NEXT_FRAGMENT_DATA = MAX_PLAINTEXT_BYTES - 2;    // after [1][flags]
const EMPTY = Buffer.alloc(0);

function messageType(type) {
  if (!Number.isInteger(type) || type < 0 || type > 255) { throw new TypeError(`wire: a message type is a byte, got ${type}`); }
  if (type === TYPE_FRAGMENT) { throw new TypeError('wire: type 1 is the fragment type and cannot be a message\'s own'); }
  return type;
}

/**
 * Turn one message into the plaintexts to encrypt and send, in order: one
 * when it fits in a single Noise message, otherwise its fragments. Nothing
 * else may be sent on that connection between the first fragment and the last.
 */
export function frame(type, body) {
  const kind = messageType(type);
  const data = asBuffer(body, 'body');
  if (data.length <= MAX_PAYLOAD_BYTES) {
    const plain = Buffer.allocUnsafe(1 + data.length);
    plain[0] = kind;
    data.copy(plain, 1);
    return [plain];
  }
  const frames = [];
  for (let start = 0; start < data.length;) {
    const first = start === 0;
    const end = Math.min(data.length, start + (first ? FIRST_FRAGMENT_DATA : NEXT_FRAGMENT_DATA));
    const header = first ? 3 : 2;
    const plain = Buffer.allocUnsafe(header + (end - start));
    plain[0] = TYPE_FRAGMENT;
    plain[1] = (first ? FLAG_FIRST : 0) | (end === data.length ? FLAG_LAST : 0);
    if (first) { plain[2] = kind; }
    data.copy(plain, header, start, end);
    frames.push(plain);
    start = end;
  }
  return frames;
}

/** A JSON message as the plaintexts to encrypt and send. */
export function encodeJson(type, payload) {
  if (typeof type !== 'string') { throw new TypeError('wire: a JSON message type is a string'); }
  if (!isObject(payload)) { throw new TypeError('wire: a JSON message payload is an object'); }
  return frame(TYPE_JSON, Buffer.from(messageText(type, payload), 'utf8'));
}

/**
 * The { type, payload } of a type 0 message body. Throws WireError when the
 * body is not a valid UTF-8 JSON object with a `type` string and a `payload`
 * object, which the spec makes a protocol error, and when it nests deeper
 * than MAX_JSON_DEPTH.
 */
export function decodeJson(body) {
  const message = parseMessage(asBuffer(body, 'body'));
  if (message === null) { throw new WireError('a type 0 message is not a JSON object with a type and a payload'); }
  return message;
}

/**
 * Put received messages back together. One per connection and direction:
 *
 *   const messages = createReassembler();
 *   const message = messages.push(session.decrypt(data));   // null, or { type, body }
 *
 * push() takes each decrypted transport message in the order it arrived and
 * returns a complete message when there is one: straight away for an ordinary
 * message, at its last fragment for a fragmented one. It throws WireError for
 * anything the spec calls a protocol error: an empty message, a fragment that
 * does not continue what is in flight, an ordinary message in the middle of a
 * fragmented one, a reserved flag, or more data than `maxBytes`. After that it
 * refuses everything: the connection has to close, and what the peer had
 * already sent behind the bad message must not be acted on.
 *
 * The body of an ordinary message is a view of what was pushed. Fragments are
 * copied as they arrive, into one buffer that never holds more than
 * `maxBytes`, however many fragments the data is spread over.
 *
 *   maxBytes   the most one fragmented message may hold
 *   wants      wants(type) says whether this side implements a message type.
 *              A fragmented message of a type it does not is still checked
 *              fragment by fragment, but nothing of it is kept and no message
 *              comes out, so its size does not matter either
 */
export function createReassembler({ maxBytes = DEFAULT_MAX_REASSEMBLY_BYTES, wants = () => true } = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) { throw new TypeError(`wire: maxBytes is a whole number of bytes, got ${maxBytes}`); }
  if (typeof wants !== 'function') { throw new TypeError('wire: wants is a function'); }

  let inFlight = null;   // { type, keep, data, size }: `data` holds the first `size` bytes of the message
  let failed = false;

  function append(more) {
    const size = inFlight.size + more.length;
    if (size > maxBytes) { throw new WireError(`a fragmented message larger than ${maxBytes} bytes`); }
    if (size > inFlight.data.length) {
      // Grow by doubling, so a message of n bytes is copied about twice over, not n times.
      const grown = Buffer.allocUnsafe(Math.min(maxBytes, Math.max(size, inFlight.data.length * 2, 1024)));
      inFlight.data.copy(grown, 0, 0, inFlight.size);
      inFlight.data = grown;
    }
    more.copy(inFlight.data, inFlight.size);
    inFlight.size = size;
  }

  function read(plain) {
    if (plain.length === 0) { throw new WireError('an empty message'); }
    if (plain[0] !== TYPE_FRAGMENT) {
      if (inFlight !== null) { throw new WireError('another message arrived inside a fragmented one'); }
      return { type: plain[0], body: plain.subarray(1) };
    }

    if (plain.length < 2) { throw new WireError('a fragment without its flags'); }
    const flags = plain[1];
    if (flags & FLAGS_RESERVED) { throw new WireError('a fragment with a reserved flag set'); }
    let more;
    if (flags & FLAG_FIRST) {
      if (inFlight !== null) { throw new WireError('a fragmented message started inside another'); }
      if (plain.length < 3) { throw new WireError('a first fragment without its message type'); }
      if (plain[2] === TYPE_FRAGMENT) { throw new WireError('a fragmented message of the fragment type'); }
      inFlight = { type: plain[2], keep: Boolean(wants(plain[2])), data: EMPTY, size: 0 };
      more = plain.subarray(3);
    } else {
      if (inFlight === null) { throw new WireError('a fragment with no message in flight'); }
      more = plain.subarray(2);
    }
    if (inFlight.keep) { append(more); }
    if (!(flags & FLAG_LAST)) { return null; }
    const { type, keep, data, size } = inFlight;
    inFlight = null;
    return keep ? { type, body: data.subarray(0, size) } : null;
  }

  function push(plaintext) {
    const plain = asBuffer(plaintext, 'plaintext');
    if (failed) { throw new WireError('a message after a protocol error'); }
    try {
      return read(plain);
    } catch (err) {
      failed = true;
      inFlight = null;
      throw err;
    }
  }

  return {
    push,
    /** True between a first fragment and its last. */
    get inFlight() { return inFlight !== null; },
    /** True once push() has thrown: nothing more will be accepted. */
    get failed() { return failed; },
  };
}

// ── the player role's audio chunk ────────────────────────────────────────────
//   [4] [time to play the first sample, µs on the server's clock, int64 BE]
//       [send_ahead: µs from sending this to that time, uint32 BE] [audio]
const AUDIO_HEADER_BYTES = 12;   // after the type byte
const MAX_UINT32 = 0xffffffff;

/**
 * One audio chunk as the plaintexts to encrypt and send.
 *
 *   timestampUs   when the chunk's first sample plays, on the server's clock
 *   sendAheadUs   how far ahead of that it is being sent. Take it as late as
 *                 possible. The field saturates: 0 when the time has already
 *                 passed, the largest value when it does not fit
 *   audio         whole codec units, as the codec in use frames them
 */
export function encodeAudioChunk(timestampUs, sendAheadUs, audio) {
  if (!Number.isSafeInteger(timestampUs)) { throw new TypeError(`wire: an audio timestamp is a whole number of microseconds, got ${timestampUs}`); }
  if (typeof sendAheadUs !== 'number' || Number.isNaN(sendAheadUs)) { throw new TypeError(`wire: send_ahead is a number of microseconds, got ${sendAheadUs}`); }
  const data = asBuffer(audio, 'audio');
  const ahead = sendAheadUs <= 0 ? 0 : Math.min(Math.floor(sendAheadUs), MAX_UINT32);

  if (AUDIO_HEADER_BYTES + data.length <= MAX_PAYLOAD_BYTES) {
    // The usual case, built in place: one allocation and one copy of the audio.
    const plain = Buffer.allocUnsafe(1 + AUDIO_HEADER_BYTES + data.length);
    plain[0] = TYPE_PLAYER_AUDIO;
    plain.writeBigInt64BE(BigInt(timestampUs), 1);
    plain.writeUInt32BE(ahead, 9);
    data.copy(plain, 1 + AUDIO_HEADER_BYTES);
    return [plain];
  }
  const body = Buffer.allocUnsafe(AUDIO_HEADER_BYTES + data.length);
  body.writeBigInt64BE(BigInt(timestampUs), 0);
  body.writeUInt32BE(ahead, 8);
  data.copy(body, AUDIO_HEADER_BYTES);
  return frame(TYPE_PLAYER_AUDIO, body);
}

/**
 * The client's side: { timestampUs, sendAheadUs, audio } from the body of a
 * type 4 message. Throws WireError for a body shorter than its header, which
 * the spec makes a protocol error. Also for a timestamp beyond what a
 * JavaScript number holds exactly (about 285 years of microseconds): the spec
 * allows the whole int64, and a client meant for other servers than ours would
 * read it as a BigInt instead.
 */
export function decodeAudioChunk(body) {
  const data = asBuffer(body, 'body');
  if (data.length < AUDIO_HEADER_BYTES) { throw new WireError('an audio chunk shorter than its header'); }
  const timestamp = data.readBigInt64BE(0);
  if (timestamp < BigInt(Number.MIN_SAFE_INTEGER) || timestamp > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new WireError('an audio chunk with a timestamp out of range');
  }
  return { timestampUs: Number(timestamp), sendAheadUs: data.readUInt32BE(8), audio: data.subarray(AUDIO_HEADER_BYTES) };
}
