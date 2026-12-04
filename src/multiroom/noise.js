// Noise_KKpsk2_25519_{ChaChaPoly,AESGCM}_SHA256: the handshake and the
// transport encryption of every Sendspin connection (docs/multiroom-plan.md,
// section 4.4; the Sendspin spec, connection.md "Encryption"; the Noise
// Protocol Framework, revision 34).
//
//   known beforehand   -> s    the initiator's static key
//                      <- s    the responder's static key
//   message 1          -> e, es, ss        + a payload
//   message 2          <- e, ee, se, psk   + a payload
//
// In Sendspin the SERVER is the initiator, whichever side opened the
// WebSocket, and both static keys are known before the first Noise byte: they
// are the client_id and server_id of the cleartext init messages. A 32-byte
// pre-shared key is mixed in at the end of message 2, so the transport keys
// depend on it and message 1's payload does not. That payload is how the
// server tells the client WHICH key to mix in.
//
// This file is the cryptography and its state machine and nothing else: no
// JSON, no WebSocket, no Sendspin message names (those are in
// src/multiroom/wire.js). Both roles are here. The server only ever initiates;
// the responder exists for the tests, which check the two against each other,
// against published test vectors and against another implementation
// (test/unit/multiroom-noise.test.mjs).
//
// The primitives are node:crypto's: X25519, SHA-256, HMAC, AES-256-GCM, and
// ChaCha20-Poly1305 where the runtime has one. Bun's node:crypto does not
// (still true in the pinned 1.4.4), so there ChaCha20-Poly1305 is
// @noble/ciphers: pure JavaScript, correct, and several times slower. That is
// why mStream's own clients ask for the AES-GCM suite.
//
// Secrets and memory. A small Buffer normally comes out of a pool that it
// shares with whatever else was allocated around the same time, outgoing
// messages included, and one careless `.buffer` elsewhere in the process then
// shows its neighbours. So nothing secret is put there: private keys live in
// node:crypto key objects, the few byte copies this file needs are allocated
// outside the pool, and each is zeroed when it has done its work. JavaScript
// gives no promise about what the runtime copies behind that; this is the part
// that is ours to keep tidy.

import crypto from 'node:crypto';
import { chacha20poly1305 } from '@noble/ciphers/chacha.js';

// X25519 keys, the pre-shared key, both ciphers' keys and a SHA-256 output.
export const KEY_BYTES = 32;
// Both ciphers' authentication tag.
export const TAG_BYTES = 16;
// The Noise spec's limit on any one message, handshake or transport.
export const MAX_MESSAGE_BYTES = 65535;
// So this is the most one transport message can carry.
export const MAX_PLAINTEXT_BYTES = MAX_MESSAGE_BYTES - TAG_BYTES;

// The <DH>_<cipher>_<hash> part of the Noise protocol name, as Sendspin's
// client/init spells it. A server must support both.
export const SUITES = Object.freeze({
  '25519_ChaChaPoly_SHA256': Object.freeze({ cipher: 'ChaChaPoly' }),
  '25519_AESGCM_SHA256': Object.freeze({ cipher: 'AESGCM' }),
});
export const SUITE_NAMES = Object.freeze(Object.keys(SUITES));

/**
 * The other side sent something that cannot be right, or the two sides do not
 * hold the same keys. Either way the connection is over. Anything else thrown
 * from this file (TypeError, RangeError, plain Error) is a mistake in the
 * calling code, not in what arrived.
 */
export class NoiseError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'NoiseError';
    this.code = 'ENOISE';
  }
}

const EMPTY = Buffer.alloc(0);

// One of our own arguments, as a Buffer over the same bytes.
function bytes(value, name, length = null) {
  let buf;
  if (Buffer.isBuffer(value)) {
    buf = value;
  } else if (value instanceof Uint8Array) {
    buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  } else {
    throw new TypeError(`noise: ${name} must be a Buffer or a Uint8Array`);
  }
  if (length !== null && buf.length !== length) {
    throw new RangeError(`noise: ${name} must be ${length} bytes, got ${buf.length}`);
  }
  return buf;
}

// ── X25519 on raw 32-byte keys ───────────────────────────────────────────────
// node:crypto works on key objects. A raw X25519 key is the last 32 bytes of
// its DER form, behind a fixed prefix.
const PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');
const SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');

// A private key object from raw bytes. The DER form is built outside the
// Buffer pool and zeroed as soon as the key object holds the key.
function privateKeyObject(raw) {
  const der = Buffer.allocUnsafeSlow(PKCS8_PREFIX.length + KEY_BYTES);
  PKCS8_PREFIX.copy(der, 0);
  raw.copy(der, PKCS8_PREFIX.length);
  try {
    return crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  } finally {
    der.fill(0);
  }
}
const publicKeyObject = (raw) => crypto.createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw]), format: 'der', type: 'spki' });

// A public key object as its raw 32 bytes.
function rawPublic(publicKey) {
  const der = publicKey.export({ format: 'der', type: 'spki' });
  return Buffer.from(der.subarray(der.length - KEY_BYTES));
}
// The raw public key a private key object belongs to.
const publicBytes = (privateKey) => rawPublic(crypto.createPublicKey(privateKey));

/**
 * A new X25519 key pair from the system's random source: { publicKey,
 * privateKey }, 32 bytes each. For an identity that has to be saved. The
 * private key comes in a Buffer of its own, outside the shared pool, for the
 * caller to keep or to zero.
 */
export function generateKeypair() {
  const pair = crypto.generateKeyPairSync('x25519');
  const der = pair.privateKey.export({ format: 'der', type: 'pkcs8' });
  const privateKey = Buffer.allocUnsafeSlow(KEY_BYTES);
  der.copy(privateKey, 0, der.length - KEY_BYTES);
  der.fill(0);
  return { publicKey: rawPublic(pair.publicKey), privateKey };
}

/** The public key that belongs to a raw private key. */
export function publicKeyOf(privateKey) {
  return publicBytes(privateKeyObject(bytes(privateKey, 'privateKey', KEY_BYTES)));
}

// privateKey is a key object, publicKey raw bytes. The caller zeroes the result.
function dh(privateKey, publicKey) {
  let secret;
  try {
    secret = crypto.diffieHellman({ privateKey, publicKey: publicKeyObject(publicKey) });
  } catch (err) {
    throw new NoiseError('key agreement failed', { cause: err });
  }
  // A public key of low order gives everybody the same all-zero secret. Some
  // runtimes refuse such a key themselves; this makes it true on all of them.
  if (secret.length !== KEY_BYTES || secret.every((byte) => byte === 0)) {
    throw new NoiseError('key agreement failed: the public key has low order');
  }
  return secret;
}

function keypair(value, name) {
  if (value === null || typeof value !== 'object') { throw new TypeError(`noise: ${name} must be { publicKey, privateKey }`); }
  return {
    publicKey: bytes(value.publicKey, `${name}.publicKey`, KEY_BYTES),
    privateKey: bytes(value.privateKey, `${name}.privateKey`, KEY_BYTES),
  };
}

// ── the two ciphers ──────────────────────────────────────────────────────────
// encrypt(key, nonce, ad, plaintext) → ciphertext followed by its 16-byte tag
// decrypt(key, nonce, ad, ciphertext) → plaintext, or throws when the tag does not verify
function nodeAead(algorithm) {
  return {
    encrypt(key, nonce, ad, plaintext) {
      const cipher = crypto.createCipheriv(algorithm, key, nonce, { authTagLength: TAG_BYTES });
      if (ad.length > 0) { cipher.setAAD(ad, { plaintextLength: plaintext.length }); }
      const body = cipher.update(plaintext);
      const rest = cipher.final();
      return Buffer.concat([body, rest, cipher.getAuthTag()], body.length + rest.length + TAG_BYTES);
    },
    decrypt(key, nonce, ad, ciphertext) {
      const end = ciphertext.length - TAG_BYTES;
      // authTagLength pins the tag to 16 bytes: a shortened tag is refused, not accepted.
      const decipher = crypto.createDecipheriv(algorithm, key, nonce, { authTagLength: TAG_BYTES });
      if (ad.length > 0) { decipher.setAAD(ad, { plaintextLength: end }); }
      decipher.setAuthTag(ciphertext.subarray(end));
      const body = decipher.update(ciphertext.subarray(0, end));
      const rest = decipher.final();   // throws when the tag does not verify; nothing is returned before this
      return rest.length === 0 ? body : Buffer.concat([body, rest]);
    },
  };
}

const view = (u8) => Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength);
const PORTABLE_CHACHA = {
  encrypt: (key, nonce, ad, plaintext) => view(chacha20poly1305(key, nonce, ad).encrypt(plaintext)),
  decrypt: (key, nonce, ad, ciphertext) => view(chacha20poly1305(key, nonce, ad).decrypt(ciphertext)),
};

const NATIVE_CHACHA = crypto.getCiphers().includes('chacha20-poly1305');
/** Where ChaCha20-Poly1305 comes from on this runtime: 'node:crypto' or '@noble/ciphers'. */
export const CHACHA_BACKEND = NATIVE_CHACHA ? 'node:crypto' : '@noble/ciphers';

const AES_GCM = nodeAead('aes-256-gcm');
const CHACHA = NATIVE_CHACHA ? nodeAead('chacha20-poly1305') : PORTABLE_CHACHA;

// ── Noise's building blocks (spec sections 5.1 and 5.2) ──────────────────────
// 2^64 - 1 is reserved: a counter that has reached it must not be used.
const NONCE_LIMIT = 2n ** 64n - 1n;

class CipherState {
  constructor(aead, bigEndianNonce) {
    this.aead = aead;
    this.bigEndianNonce = bigEndianNonce;
    this.key = null;
    this.n = 0n;
    // 96 bits: 32 zero bits, then the counter. Reused: both ciphers read it before they return.
    this.nonce = Buffer.alloc(12);
  }

  setKey(key) {
    if (this.key !== null) { this.key.fill(0); }
    this.key = key;
    this.n = 0n;
  }

  #nonce() {
    // KKpsk2 has a key from its first token on. Sending or accepting anything
    // without one would mean a handshake payload in the clear.
    if (this.key === null) { throw new Error('noise: no cipher key yet'); }
    if (this.n >= NONCE_LIMIT) { throw new NoiseError('the message counter is used up'); }
    if (this.bigEndianNonce) { this.nonce.writeBigUInt64BE(this.n, 4); } else { this.nonce.writeBigUInt64LE(this.n, 4); }
    return this.nonce;
  }

  encryptWithAd(ad, plaintext) {
    const out = this.aead.encrypt(this.key, this.#nonce(), ad, plaintext);
    this.n += 1n;
    return out;
  }

  decryptWithAd(ad, ciphertext) {
    const nonce = this.#nonce();
    let out;
    try {
      out = this.aead.decrypt(this.key, nonce, ad, ciphertext);
    } catch (err) {
      // A cipher says "the tag does not verify" with a plain Error. A
      // TypeError or RangeError is the cipher refusing its arguments, which
      // would be a mistake in this file and must not pass for a forgery.
      if (err instanceof TypeError || err instanceof RangeError) { throw err; }
      // The counter stays where it was, as the Noise spec has it.
      throw new NoiseError('the message did not authenticate', { cause: err });
    }
    this.n += 1n;
    return out;
  }
}

const sha256 = (...parts) => {
  const hash = crypto.createHash('sha256');
  for (const part of parts) { hash.update(part); }
  return hash.digest();
};
const hmac = (key, ...parts) => {
  const mac = crypto.createHmac('sha256', key);
  for (const part of parts) { mac.update(part); }
  return mac.digest();
};
const ONE = Buffer.from([1]);
const TWO = Buffer.from([2]);
const THREE = Buffer.from([3]);

// Noise's HKDF: two or three 32-byte outputs from the chaining key and some input.
function hkdf(chainingKey, input, outputs) {
  const temp = hmac(chainingKey, input);
  try {
    const first = hmac(temp, ONE);
    const second = hmac(temp, first, TWO);
    if (outputs === 2) { return [first, second]; }
    return [first, second, hmac(temp, second, THREE)];
  } finally {
    temp.fill(0);
  }
}

class SymmetricState {
  constructor(aead, bigEndianNonce, protocolName) {
    const name = Buffer.from(protocolName, 'utf8');
    // A name of up to 32 bytes is used as it is, padded with zeros; a longer one is hashed.
    this.h = name.length <= KEY_BYTES ? Buffer.concat([name, Buffer.alloc(KEY_BYTES - name.length)]) : sha256(name);
    // The chaining key starts equal to h and is secret from the first key agreement on.
    this.ck = Buffer.allocUnsafeSlow(KEY_BYTES);
    this.h.copy(this.ck);
    this.cipher = new CipherState(aead, bigEndianNonce);
  }

  mixHash(data) { this.h = sha256(this.h, data); }

  #setChainingKey(ck) {
    this.ck.fill(0);
    this.ck = ck;
  }

  mixKey(input) {
    const [ck, key] = hkdf(this.ck, input, 2);
    this.#setChainingKey(ck);
    this.cipher.setKey(key);
  }

  encryptAndHash(plaintext) {
    const ciphertext = this.cipher.encryptWithAd(this.h, plaintext);
    this.mixHash(ciphertext);
    return ciphertext;
  }

  decryptAndHash(ciphertext) {
    const plaintext = this.cipher.decryptWithAd(this.h, ciphertext);
    this.mixHash(ciphertext);
    return plaintext;
  }

  /** MixKeyAndHash(psk), then EncryptAndHash(plaintext): the end of the responder's message 2. */
  mixPskAndEncrypt(psk, plaintext) {
    const [ck, forHash, key] = hkdf(this.ck, psk, 3);
    this.#setChainingKey(ck);
    this.mixHash(forHash);
    this.cipher.setKey(key);
    return this.encryptAndHash(plaintext);
  }

  /**
   * MixKeyAndHash(psk), then DecryptAndHash(ciphertext): the end of the
   * initiator's reading of message 2. All of it or none: when the ciphertext
   * does not authenticate under this pre-shared key, null comes back and this
   * state is exactly as it was, ready for another key to be tried.
   */
  mixPskAndDecrypt(psk, ciphertext) {
    const [ck, forHash, key] = hkdf(this.ck, psk, 3);
    const h = sha256(this.h, forHash);
    const attempt = new CipherState(this.cipher.aead, this.cipher.bigEndianNonce);
    attempt.setKey(key);
    let plaintext;
    try {
      plaintext = attempt.decryptWithAd(h, ciphertext);
    } catch (err) {
      ck.fill(0);
      key.fill(0);
      if (err instanceof NoiseError) { return { plaintext: null, why: err }; }
      throw err;
    }
    this.#setChainingKey(ck);
    this.h = sha256(h, ciphertext);
    this.cipher.setKey(null);
    this.cipher = attempt;
    return { plaintext, why: null };
  }

  /** The two transport ciphers: [initiator → responder, responder → initiator]. */
  split() {
    const [k1, k2] = hkdf(this.ck, EMPTY, 2);
    const c1 = new CipherState(this.cipher.aead, this.cipher.bigEndianNonce);
    const c2 = new CipherState(this.cipher.aead, this.cipher.bigEndianNonce);
    c1.setKey(k1);
    c2.setKey(k2);
    return [c1, c2];
  }

  /** Zero what is secret and no longer needed. The handshake hash stays. */
  wipe() {
    this.ck.fill(0);
    this.cipher.setKey(null);
  }
}

// ── transport mode ───────────────────────────────────────────────────────────
function createSession(send, receive) {
  let failed = false;
  const refuse = () => { if (failed) { throw new NoiseError('this session has failed'); } };
  return {
    /** One transport message: at most MAX_PLAINTEXT_BYTES in, 16 bytes more out. */
    encrypt(plaintext) {
      const data = bytes(plaintext, 'plaintext');
      if (data.length > MAX_PLAINTEXT_BYTES) {
        throw new RangeError(`noise: one message carries at most ${MAX_PLAINTEXT_BYTES} bytes, got ${data.length}`);
      }
      refuse();
      return send.encryptWithAd(EMPTY, data);
    },
    /**
     * Throws NoiseError for a message that is not the next one this session
     * expects: forged, replayed, out of order or cut short. After that the
     * session refuses everything, because the connection has to close.
     */
    decrypt(ciphertext) {
      const data = bytes(ciphertext, 'ciphertext');
      refuse();
      try {
        if (data.length > MAX_MESSAGE_BYTES) { throw new NoiseError(`a message of ${data.length} bytes is longer than Noise allows`); }
        if (data.length < TAG_BYTES) { throw new NoiseError('a message shorter than its authentication tag'); }
        return receive.decryptWithAd(EMPTY, data);
      } catch (err) {
        failed = true;
        throw err;
      }
    },
  };
}

// ── the handshake ────────────────────────────────────────────────────────────
/**
 * One KKpsk2 handshake.
 *
 *   suite      '25519_ChaChaPoly_SHA256' | '25519_AESGCM_SHA256'
 *   role       'initiator' (in Sendspin: the server) | 'responder' (the client)
 *   s          { publicKey, privateKey }: this side's static key. Not kept:
 *              the caller may zero its copy once this returns
 *   rs         the other side's static public key, as it claimed it
 *   prologue   bytes both sides must agree on; a difference fails the handshake.
 *              In Sendspin: client/init followed by server/init, exactly as sent
 *   ephemeral  a fixed ephemeral key pair, for the published test vectors only
 *   forcePortableChaCha
 *              use the JavaScript ChaCha20-Poly1305 even where node:crypto has
 *              one. For the tests, which check on Node the code Bun runs
 *
 * Throws NoiseError straight away when `rs` is a key no handshake can be made
 * with (one of low order). `rs` arrives from the other side in the clear, so
 * the caller has to expect that here; the steps that WRITE a message then have
 * nothing left that the other side could make fail.
 *
 * The initiator calls writeMessage1, readMessage2 (or readMessage2OrFallback),
 * split. The responder calls readMessage1, writeMessage2, split. A step out of
 * turn throws, and so does any step after one has failed: a handshake cannot
 * be resumed.
 */
export function createHandshake({ suite, role, s, rs, prologue = EMPTY, ephemeral = null, forcePortableChaCha = false } = {}) {
  if (!Object.hasOwn(SUITES, suite)) { throw new TypeError(`noise: unknown suite ${suite}`); }
  if (role !== 'initiator' && role !== 'responder') { throw new TypeError(`noise: role must be 'initiator' or 'responder', got ${role}`); }
  const initiator = role === 'initiator';
  const own = keypair(s, 's');
  const ownPublic = Buffer.from(own.publicKey);
  const ownKey = privateKeyObject(own.privateKey);
  const theirs = Buffer.from(bytes(rs, 'rs', KEY_BYTES));
  if (!publicBytes(ownKey).equals(ownPublic)) {
    // The pre-messages hash the public key and the key agreements use the
    // private one. A pair that does not match fails every handshake, later
    // and with a far less useful message than this one.
    throw new Error('noise: the static public key does not belong to the static private key');
  }
  const fixed = ephemeral === null ? null : keypair(ephemeral, 'ephemeral');
  const fixedEphemeral = fixed === null ? null : { publicKey: Buffer.from(fixed.publicKey), key: privateKeyObject(fixed.privateKey) };

  const aes = SUITES[suite].cipher === 'AESGCM';
  const aead = aes ? AES_GCM : (forcePortableChaCha ? PORTABLE_CHACHA : CHACHA);
  const sym = new SymmetricState(aead, aes, `Noise_KKpsk2_25519_${SUITES[suite].cipher}_SHA256`);
  sym.mixHash(bytes(prologue, 'prologue'));
  // The pre-messages: the initiator's static key, then the responder's.
  sym.mixHash(initiator ? ownPublic : theirs);
  sym.mixHash(initiator ? theirs : ownPublic);

  // The `ss` of message 1, taken now: it needs nothing but the two static
  // keys, and it is where a useless `rs` shows.
  let ss = dh(ownKey, theirs);

  let e = null;    // our ephemeral key: { publicKey, key }
  let re = null;   // their ephemeral public key
  let next = initiator ? 'writeMessage1' : 'readMessage1';
  const FAILED = 'nothing: it failed';
  const COMPLETE = 'nothing: it is complete';

  function discard() {
    sym.wipe();
    if (ss !== null) { ss.fill(0); ss = null; }
  }

  function step(name, after, work) {
    if (next !== name) { throw new Error(`noise: ${name} is not this handshake's next step (${next})`); }
    try {
      const result = work();
      next = after;
      return result;
    } catch (err) {
      next = FAILED;
      discard();
      throw err;
    }
  }

  // Mix one key agreement into the cipher key, and zero the shared secret.
  function mixDh(privateKey, publicKey) {
    const secret = dh(privateKey, publicKey);
    try { sym.mixKey(secret); } finally { secret.fill(0); }
  }
  function mixSs() {
    try { sym.mixKey(ss); } finally { ss.fill(0); ss = null; }
  }

  // In a handshake with a pre-shared key an ephemeral key is mixed into the
  // cipher key as well as the hash (Noise spec, section 9.2).
  function writeE() {
    if (fixedEphemeral !== null) {
      e = fixedEphemeral;
    } else {
      // The private half never leaves its key object.
      const pair = crypto.generateKeyPairSync('x25519');
      e = { publicKey: rawPublic(pair.publicKey), key: pair.privateKey };
    }
    sym.mixHash(e.publicKey);
    sym.mixKey(e.publicKey);
    return e.publicKey;
  }
  function readE(message) {
    const data = bytes(message, 'message');
    if (data.length > MAX_MESSAGE_BYTES) { throw new NoiseError(`a handshake message of ${data.length} bytes is longer than Noise allows`); }
    if (data.length < KEY_BYTES + TAG_BYTES) { throw new NoiseError(`a handshake message of ${data.length} bytes is too short to be one`); }
    re = Buffer.from(data.subarray(0, KEY_BYTES));
    sym.mixHash(re);
    sym.mixKey(re);
    return data.subarray(KEY_BYTES);
  }
  function payloadBytes(payload) {
    const data = bytes(payload, 'payload');
    if (KEY_BYTES + data.length + TAG_BYTES > MAX_MESSAGE_BYTES) { throw new RangeError(`noise: a handshake payload of ${data.length} bytes does not fit in one message`); }
    return data;
  }
  const preSharedKey = (psk, name = 'psk') => bytes(psk, name, KEY_BYTES);

  // The initiator's reading of message 2, against each key in turn.
  function readSecond(message, keys) {
    const rest = readE(message);
    mixDh(e.key, re);         // ee
    mixDh(ownKey, re);        // se
    // Everything up to here is the same whichever pre-shared key it is.
    let why = null;
    for (let i = 0; i < keys.length; i++) {
      const attempt = sym.mixPskAndDecrypt(keys[i], rest);   // psk
      if (attempt.plaintext !== null) { return { payload: attempt.plaintext, index: i }; }
      why = attempt.why;
    }
    throw new NoiseError('message 2 did not authenticate', { cause: why });
  }

  return {
    role,
    suite,

    /** Initiator: build message 1 around `payload`. */
    writeMessage1(payload) {
      return step('writeMessage1', 'readMessage2', () => {
        const data = payloadBytes(payload);
        const ephemeralKey = writeE();
        mixDh(e.key, theirs);     // es
        mixSs();                  // ss
        return Buffer.concat([ephemeralKey, sym.encryptAndHash(data)]);
      });
    },

    /** Responder: read message 1 and return its payload. */
    readMessage1(message) {
      return step('readMessage1', 'writeMessage2', () => {
        const rest = readE(message);
        mixDh(ownKey, re);        // es
        mixSs();                  // ss
        return sym.decryptAndHash(rest);
      });
    },

    /** Responder: build message 2 around `payload`, mixing in the pre-shared key. */
    writeMessage2(payload, psk) {
      return step('writeMessage2', 'split', () => {
        const data = payloadBytes(payload);
        const key = preSharedKey(psk);
        const ephemeralKey = writeE();
        mixDh(e.key, re);         // ee
        mixDh(e.key, theirs);     // se
        return Buffer.concat([ephemeralKey, sym.mixPskAndEncrypt(key, data)]);   // psk
      });
    },

    /**
     * Initiator: read message 2 under the pre-shared key the handshake was to
     * use, and return its payload. Throws NoiseError when the message does not
     * authenticate: another pre-shared key, other static keys, a different
     * prologue, or a message changed on the way.
     */
    readMessage2(message, psk) {
      return step('readMessage2', 'split', () => readSecond(message, [preSharedKey(psk)]).payload);
    },

    /**
     * Initiator: read message 2 under `psk`, and when that fails under
     * `fallbackPsk`. Returns { payload, fellBack }.
     *
     * This is Sendspin's Sentinel fallback (connection.md): a client that no
     * longer holds the key the server named answers with the published
     * Sentinel key, and the server has to check for that before it gives up.
     * LOOK AT `fellBack`. When it is true the other side has shown that it
     * holds its static key and that it does NOT hold `psk`: the session that
     * follows is an unpaired one, whatever `psk` would have meant. A
     * re-handshake has no fallback and uses readMessage2.
     */
    readMessage2OrFallback(message, psk, fallbackPsk) {
      return step('readMessage2', 'split', () => {
        const read = readSecond(message, [preSharedKey(psk), preSharedKey(fallbackPsk, 'fallbackPsk')]);
        return { payload: read.payload, fellBack: read.index === 1 };
      });
    },

    /**
     * After both messages: the transport session, { encrypt(plaintext),
     * decrypt(ciphertext) }, each direction with its own key and counter.
     */
    split() {
      return step('split', COMPLETE, () => {
        const [c1, c2] = sym.split();
        discard();
        return initiator ? createSession(c1, c2) : createSession(c2, c1);
      });
    },

    /**
     * The handshake hash: a value both sides hold when, and only when, they
     * ran the same handshake. There is one once both messages are through,
     * and it stays after split(). Sendspin uses it as the prologue of a
     * re-handshake.
     */
    handshakeHash() {
      if (next !== 'split' && next !== COMPLETE) {
        throw new Error('noise: the handshake hash exists once both messages are through');
      }
      return Buffer.from(sym.h);
    },
  };
}
