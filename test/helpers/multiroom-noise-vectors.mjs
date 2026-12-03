// Shared by test/unit/multiroom-noise.test.mjs and the fixture its Bun leg
// runs (test/fixtures/multiroom-noise-wire.mjs): run one published Noise test
// vector through src/multiroom/noise.js, as both roles, and say what differed.
//
// The vectors are test/fixtures/noise-kkpsk2-vectors.json, copied unchanged
// from the cacophony project's vector file (that file names its source).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHandshake, publicKeyOf } from '../../src/multiroom/noise.js';

const FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'noise-kkpsk2-vectors.json');
const hex = (text) => Buffer.from(text, 'hex');

export const loadVectors = () => JSON.parse(fs.readFileSync(FILE, 'utf8'));

/** 'Noise_KKpsk2_25519_AESGCM_SHA256' → '25519_AESGCM_SHA256', the name Sendspin uses. */
export const suiteOf = (vector) => vector.protocol_name.replace(/^Noise_KKpsk2_/, '');

/**
 * Returns the list of differences from the vector: empty when every byte
 * agrees. Each side WRITES from the vector's keys and payloads and its output
 * is compared with the vector's; each side READS the vector's own bytes, so a
 * mistake in writing cannot hide a mistake in reading.
 * `options` are passed to createHandshake (forcePortableChaCha).
 */
export function checkVector(vector, options = {}) {
  const differences = [];
  const same = (what, actual, expected) => {
    if (!Buffer.from(actual).equals(expected)) {
      differences.push(`${what}: got ${Buffer.from(actual).toString('hex')}, the vector has ${expected.toString('hex')}`);
    }
  };
  const pair = (privateHex) => ({ privateKey: hex(privateHex), publicKey: publicKeyOf(hex(privateHex)) });

  try {
    const suite = suiteOf(vector);
    const initiatorStatic = pair(vector.init_static);
    const responderStatic = pair(vector.resp_static);
    // The vector gives each side's static public key as the other's "remote static".
    same('the initiator public key derived from its private key', initiatorStatic.publicKey, hex(vector.resp_remote_static));
    same('the responder public key derived from its private key', responderStatic.publicKey, hex(vector.init_remote_static));

    const initiator = createHandshake({
      suite, role: 'initiator', s: initiatorStatic, rs: hex(vector.init_remote_static),
      prologue: hex(vector.init_prologue), ephemeral: pair(vector.init_ephemeral), ...options,
    });
    const responder = createHandshake({
      suite, role: 'responder', s: responderStatic, rs: hex(vector.resp_remote_static),
      prologue: hex(vector.resp_prologue), ephemeral: pair(vector.resp_ephemeral), ...options,
    });

    const [first, second, ...transport] = vector.messages;
    same('message 1', initiator.writeMessage1(hex(first.payload)), hex(first.ciphertext));
    same('the payload of message 1, read', responder.readMessage1(hex(first.ciphertext)), hex(first.payload));
    same('message 2', responder.writeMessage2(hex(second.payload), hex(vector.resp_psks[0])), hex(second.ciphertext));
    same('the payload of message 2, read', initiator.readMessage2(hex(second.ciphertext), hex(vector.init_psks[0])), hex(second.payload));
    same('the initiator handshake hash', initiator.handshakeHash(), hex(vector.handshake_hash));
    same('the responder handshake hash', responder.handshakeHash(), hex(vector.handshake_hash));

    // Then transport messages, the two sides taking turns, the initiator first.
    const sessions = [initiator.split(), responder.split()];
    transport.forEach((message, i) => {
      const sender = sessions[i % 2];
      const receiver = sessions[(i + 1) % 2];
      same(`transport message ${i + 1}`, sender.encrypt(hex(message.payload)), hex(message.ciphertext));
      same(`transport message ${i + 1}, read`, receiver.decrypt(hex(message.ciphertext)), hex(message.payload));
    });
    same('the handshake hash, still there after split', initiator.handshakeHash(), hex(vector.handshake_hash));
  } catch (err) {
    differences.push(`threw ${err?.name}: ${err?.message}`);
  }
  return differences;
}
