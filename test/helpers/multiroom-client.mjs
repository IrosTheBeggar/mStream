// A Sendspin client for the tests, built from the same noise.js and wire.js
// the server uses, in the client's role (docs/multiroom-plan.md, section 8).
// It is not a player: it speaks the protocol as far as the server implements
// it, and lets a test say exactly what goes on the wire, including what a
// real client never would.
//
//   createClientProtocol()   the protocol with no socket: what to send, and
//                            what the server's bytes mean. The connection unit
//                            tests drive src/multiroom/connection.js with it
//                            in the same process.
//   connectClient(url)       the same over a real WebSocket, with the
//                            handshake done. The listener, relay and
//                            integration tests use it.

import { WebSocket } from 'ws';
import { createHandshake, generateKeypair } from '../../src/multiroom/noise.js';
import * as wire from '../../src/multiroom/wire.js';

export const SUITES = ['25519_AESGCM_SHA256', '25519_ChaChaPoly_SHA256'];

/**
 * `promise`, or a rejection that says what was being waited for when it has
 * not settled in `ms`. For everything a test waits on that a regression could
 * keep from ever happening: a socket closing, most of all. A wait with no
 * limit turns such a regression into a run that never ends.
 */
export function within(promise, ms, what) {
  let timer;
  const late = new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`still waiting for ${what} after ${ms} ms`)), ms); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** A client/hello payload for a speaker, as sendspin-js would send one. */
export const playerHello = (extra = {}) => ({
  name: 'Test speaker',
  supported_roles: ['player@v1'],
  'player@v1_support': {
    supported_formats: [
      { codec: 'flac', channels: 2, sample_rate: 44100, bit_depth: 16 },
      { codec: 'pcm', channels: 2, sample_rate: 44100, bit_depth: 16 },
    ],
    buffer_capacity: 1048576,
  },
  supported_pair_methods: { pairing_psk: {} },
  unpaired_access: { enabled: true },
  ...extra,
});

/** A client/state payload for the same speaker. `player` overrides fields of its player object. */
export const playerState = (player = {}, extra = {}) => ({
  available: true,
  player: { volume: 60, muted: false, output_delay_ms: 0, required_lead_time_ms: 200, min_buffer_ms: 500, supported_commands: ['volume', 'mute'], ...player },
  ...extra,
});

/**
 * The client's side of the protocol.
 *   suite     which cipher suite to ask for
 *   keypair   its identity (a new one by default)
 *   psks      [{ key, category }]: the pre-shared keys it holds, as a paired
 *             device would. It answers under the one the server names, and
 *             under the published Sentinel key when it holds none that fits
 */
export function createClientProtocol({ suite = SUITES[0], keypair = generateKeypair(), psks = [], clientInit = null } = {}) {
  const init = clientInit ?? wire.encodeClientInit(keypair.publicKey, suite);
  let handshake = null;
  let session = null;
  let serverId = null;
  let fellBack = false;
  const reassembler = wire.createReassembler();

  return {
    clientId: keypair.publicKey.toString('base64url'),
    /** The client/init text: the first thing a client sends. */
    clientInit: init,
    get serverId() { return serverId; },
    get fellBack() { return fellBack; },
    get encrypted() { return session !== null; },

    /** Take server/init, exactly as received. Throws what wire.parseServerInit throws for a server/error. */
    onServerInit(text) {
      const { serverId: id, serverKey } = wire.parseServerInit(text);
      serverId = id;
      handshake = createHandshake({ suite, role: 'responder', s: keypair, rs: serverKey, prologue: wire.prologue(init, text) });
    },

    /**
     * Take the server's noise/handshake (message 1); returns the noise/handshake
     * text to answer with. `psk` answers under a key of the test's choosing, and
     * `payload` puts those bytes inside the answer in place of the `{}` a client sends.
     */
    onNoise1(text, { psk = null, payload = null } = {}) {
      const named = wire.parsePskReference(handshake.readMessage1(wire.parseNoiseHandshake(text)));
      const held = psks.find((p) => p.category === named.category && wire.pskId(p.key) === named.pskId);
      const sentinel = named.category === 'sn' && named.pskId === wire.SENTINEL_PSK_ID;
      fellBack = !held && !sentinel;
      const message2 = handshake.writeMessage2(payload ?? wire.encodeMessage2Payload(), psk ?? (held ? held.key : wire.sentinelPsk()));
      session = handshake.split();
      handshake = null;
      return wire.encodeNoiseHandshake(message2);
    },

    /** A JSON message as the encrypted binary messages to send, in order. */
    seal(type, payload) {
      return wire.encodeJson(type, payload).map((plain) => session.encrypt(plain));
    },
    /** One plaintext of the test's own making, encrypted: for what no encoder would produce. */
    sealPlain(plain) {
      return session.encrypt(Buffer.from(plain));
    },
    /**
     * What one binary message from the server holds: null while a fragmented
     * message is still arriving, { type, payload } for a JSON message, or
     * { binary, body } for anything else.
     */
    open(bytes) {
      const message = reassembler.push(session.decrypt(bytes));
      if (message === null) { return null; }
      if (message.type !== wire.TYPE_JSON) { return { binary: message.type, body: message.body }; }
      return wire.decodeJson(message.body);
    },
  };
}

/**
 * Connect to a Sendspin endpoint and run the handshake. Resolves with
 *   {
 *     ws, protocol
 *     send(type, payload)      send a JSON message
 *     sendRaw(bytes, binary)   send one WebSocket message as given
 *     next(type, ms)           the payload of the next message of that type
 *                              (one already received counts), or a rejection
 *     messages                 every JSON message received, in order
 *     audio                    every audio chunk received, in order:
 *                              { timestampUs, sendAheadUs, audio, receivedUs,
 *                              after }, where `after` is how many JSON
 *                              messages had arrived before it (so a chunk can
 *                              be placed after a stream/start or a clear)
 *     closed                   resolves with the close code when the socket closes
 *     activate(hello)          client/hello → { activate, group }: the payloads of
 *                              server/activate and group/update
 *     timeBurst(n)             n client/time requests, each sent when the reply
 *                              to the one before has arrived → the replies,
 *                              each with `sent` and `received` on this clock
 *     close()
 *   }
 * Rejects when the socket closes before the handshake is done: the error has
 * `status` for a refused upgrade, `code` for a WebSocket close, and is the
 * WireError itself when the server answered server/error.
 */
export function connectClient(url, { headers = {}, wsOptions = {}, ...protocolOptions } = {}) {
  const protocol = createClientProtocol(protocolOptions);
  const ws = new WebSocket(url, { headers, perMessageDeflate: false, ...wsOptions });
  const messages = [];
  const audio = [];
  const waiters = [];
  let step = 'server/init';
  let resolveClosed;
  const closed = new Promise((resolve) => { resolveClosed = resolve; });
  const nowUs = () => Number(process.hrtime.bigint() / 1000n);

  let closeCode = null;
  const received = () => messages.map((m) => m.type).join(', ') || 'nothing';

  // Each message goes to the oldest wait for its type, or stays in `messages`
  // untaken for the next call of next().
  const deliver = (message) => {
    message.receivedUs = nowUs();
    messages.push(message);
    const i = waiters.findIndex((w) => w.type === message.type);
    if (i === -1) { return; }
    const [w] = waiters.splice(i, 1);
    clearTimeout(w.timer);
    message.taken = true;
    w.resolve(message.payload);
  };

  function next(type, ms = 5000) {
    const seen = messages.find((m) => m.type === type && !m.taken);
    if (seen) { seen.taken = true; return Promise.resolve(seen.payload); }
    if (closeCode !== null) { return Promise.reject(new Error(`no ${type}: the socket has closed (${closeCode}); received: ${received()}`)); }
    return new Promise((resolve, reject) => {
      const w = { type, resolve, reject };
      w.timer = setTimeout(() => {
        waiters.splice(waiters.indexOf(w), 1);
        reject(new Error(`no ${type} within ${ms} ms; received: ${received()}`));
      }, ms);
      waiters.push(w);
    });
  }

  const client = {
    ws, protocol, messages, audio, closed, next,
    send(type, payload) { for (const bytes of protocol.seal(type, payload)) { ws.send(bytes, { binary: true }); } },
    sendRaw(bytes, binary = true) { ws.send(bytes, { binary }); },
    async activate(hello = playerHello()) {
      await next('server/hello');
      client.send('client/hello', hello);
      return { activate: await next('server/activate'), group: await next('group/update') };
    },
    async timeBurst(count = 8) {
      const replies = [];
      for (let i = 0; i < count; i++) {
        const sent = nowUs();
        client.send('client/time', { client_transmitted: sent });
        const reply = await next('server/time');
        replies.push({ ...reply, sent, received: messages.findLast((m) => m.type === 'server/time').receivedUs });
      }
      return replies;
    },
    close() { ws.close(); return closed; },
  };

  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err) => { if (!settled) { settled = true; reject(err); } };
    ws.on('open', () => ws.send(protocol.clientInit));
    ws.on('unexpected-response', (_req, res) => {
      const err = new Error(`the upgrade was refused with ${res.statusCode}`);
      err.status = res.statusCode;
      res.resume();
      fail(err);
    });
    ws.on('error', (err) => fail(err));
    ws.on('close', (code) => {
      const err = new Error(`the socket closed (${code}) at ${step}`);
      err.code = code;
      fail(err);
      closeCode = code;
      for (const w of waiters.splice(0)) {
        clearTimeout(w.timer);
        w.reject(new Error(`no ${w.type}: the socket closed (${code}); received: ${received()}`));
      }
      resolveClosed(code);
    });
    ws.on('message', (data, isBinary) => {
      try {
        if (step === 'server/init') {
          if (isBinary) { throw new Error('the server answered client/init with a binary message'); }
          protocol.onServerInit(data.toString('utf8'));
          step = 'noise/handshake';
        } else if (step === 'noise/handshake') {
          if (isBinary) { throw new Error('the server sent its handshake message as binary'); }
          ws.send(protocol.onNoise1(data.toString('utf8'), { psk: protocolOptions.answerWith ?? null }));
          step = 'encrypted';
          settled = true;
          resolve(client);
        } else {
          if (!isBinary) { throw new Error('the server sent text after the handshake'); }
          const message = protocol.open(data);
          if (message === null) { return; }
          if (message.type !== undefined) {
            deliver(message);
          } else if (message.binary === wire.TYPE_PLAYER_AUDIO) {
            audio.push({ ...wire.decodeAudioChunk(message.body), receivedUs: nowUs(), after: messages.length });
          }
        }
      } catch (err) {
        fail(err);
        ws.terminate();
      }
    });
  });
}
