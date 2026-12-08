/**
 * src/multiroom/connection.js: one Sendspin client on the server's side, from
 * its first message to a known, clock-synced speaker, and what it is told
 * while it is one. Driven here by a client in the same process
 * (test/helpers/multiroom-client.mjs), with no socket.
 *
 * What these pin:
 *
 *   - the handshake: two text messages each way, in the spec's order, for both
 *     cipher suites, and a server/hello once everything is encrypted
 *   - an unusable client/init is answered with server/error and the reason;
 *     every other failure closes the connection without a word to the peer
 *   - text during the encrypted phase and binary during the handshake are
 *     both failures, and each step has a time limit
 *   - client/hello is checked field by field and against the spec's size and
 *     depth limits, and decides which roles are activated
 *   - a client that does not admit an unpaired server, one that is not
 *     approved, and one that fell back to the Sentinel key are all left idle
 *   - client/time is answered with the time it arrived and the time the
 *     answer left, both on the server's clock
 *   - client/state is applied whole or not at all
 *   - messages the server does not know are ignored; messages that are known
 *     but out of place close the connection
 *   - what its group and its scheduler tell it: playback declared and dropped,
 *     group/update on change, stream/start, audio chunks, stream/clear and
 *     stream/end, and commands for its player role, each only where the spec
 *     allows it
 *   - the controller and metadata roles: a client that lists them has them;
 *     it is told its group's state promptly, once, and then only what has
 *     changed; a command is passed on only when the state it was last sent
 *     offers it, and what a command holds is checked either way
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createConnection, MAX_HELLO_BYTES, MAX_HELLO_DEPTH, MAX_CLIENT_MESSAGE_BYTES, GOODBYE_REASONS, HANDSHAKE_TIMEOUT_MS } from '../../src/multiroom/connection.js';
import { generateKeypair } from '../../src/multiroom/noise.js';
import * as wire from '../../src/multiroom/wire.js';
import { createClientProtocol, playerHello, playerState, SUITES } from '../helpers/multiroom-client.mjs';
import { SETTLE_US } from '../../src/multiroom/roles/metadata.js';

const SERVER = generateKeypair();
const SERVER_ID = SERVER.publicKey.toString('base64url');
const GROUP = { id: crypto.randomBytes(32).toString('base64url'), name: 'Kitchen', playbackState: 'stopped' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A connection and a client in one process. Everything the server sends lands
// in `sent`; the helpers hand the client's messages straight to receive().
function open({ client: clientOptions = {}, buffered = undefined, ...connectionOptions } = {}) {
  const sent = [];       // { text } or { binary }, in the order the server sent them
  const logs = [];
  const events = [];
  const closeCodes = [];   // what each close of the socket was given as its WebSocket close code
  let now = 1_000_000;
  // Every reading is one microsecond after the last, so the order in which
  // the connection reads the clock shows in the numbers.
  const clock = { now: () => { now += 1; return now; } };
  const client = createClientProtocol(clientOptions);
  const connection = createConnection({
    transport: {
      sendText: (text) => sent.push({ text }),
      sendBinary: (bytes) => sent.push({ binary: bytes }),
      close: (code) => { events.push('socket closed by the server'); closeCodes.push(code); },
      ...(buffered === undefined ? {} : { buffered }),
    },
    identity: SERVER, serverName: 'Test server', clock,
    log: (level, message) => logs.push(`${level}: ${message}`),
    user: 'paul', approved: true, joinGroup: () => GROUP,
    onActive: () => events.push('active'), onState: () => events.push('state'), onLeave: () => events.push('leave'), onClosed: () => events.push('closed'),
    ...connectionOptions,
  });
  const h = {
    connection, client, sent, logs, events, closeCodes,
    peek: () => now,
    get dropped() { return events.includes('socket closed by the server'); },
    /** What the server has sent since the last call, decoded. */
    take() { return sent.splice(0).map((m) => (m.text !== undefined ? { text: m.text } : client.open(m.binary))); },
    text(string) { connection.receive(Buffer.from(string, 'utf8'), false); },
    binary(bytes) { connection.receive(bytes, true); },
    send(type, payload) { for (const bytes of client.seal(type, payload)) { connection.receive(bytes, true); } },
    plain(bytes) { connection.receive(client.sealPlain(bytes), true); },
    /** client/init, the server's two answers, message 2: returns the server/hello that follows. */
    handshake() {
      h.text(client.clientInit);
      const [serverInit, noise1] = sent.splice(0);
      client.onServerInit(serverInit.text);
      h.text(client.onNoise1(noise1.text));
      return h.take()[0];
    },
    /** As far as an active connection: returns what answered client/hello. */
    activate(hello = playerHello()) {
      h.handshake();
      h.send('client/hello', hello);
      const [activate, group] = h.take();
      return { activate, group };
    },
  };
  return h;
}

const messageBody = (type, payload) => Buffer.from(JSON.stringify({ type, payload }), 'utf8');
// `levels` lists inside each other: [[[...]]]
const nested = (levels) => { let v = []; for (let i = 1; i < levels; i++) { v = [v]; } return v; };

describe('multiroom connection: the handshake', () => {
  for (const suite of SUITES) {
    test(`${suite}: two text messages each way, then server/hello encrypted`, () => {
      const h = open({ client: { suite } });
      h.text(h.client.clientInit);
      assert.equal(h.sent.length, 2, 'server/init and the first handshake message, sent together');
      assert.equal(h.sent[0].text, `{"type":"server/init","payload":{"server_id":"${SERVER_ID}","version":1}}`);
      assert.equal(JSON.parse(h.sent[1].text).type, 'noise/handshake');
      assert.equal(typeof h.sent[1].text, 'string', 'a string is what a WebSocket library sends as a text message');

      const [serverInit, noise1] = h.sent.splice(0);
      h.client.onServerInit(serverInit.text);
      h.text(h.client.onNoise1(noise1.text));
      assert.equal(h.sent.length, 1);
      assert.ok(Buffer.isBuffer(h.sent[0].binary), 'everything after the handshake is binary');
      assert.deepEqual(h.take(), [{ type: 'server/hello', payload: { name: 'Test server' } }]);
      assert.equal(h.client.serverId, SERVER_ID);
      assert.equal(h.connection.snapshot().suite, suite);
      assert.equal(h.connection.snapshot().state, 'await_hello');
      assert.equal(h.dropped, false);
    });
  }

  test('the handshake is bound to client/init exactly as it was sent, whatever its spelling', () => {
    const keypair = generateKeypair();
    // Valid, and nothing an encoder would write: spaces, another key order, a field of its own.
    const clientInit = `{ "payload": { "suite": "${SUITES[0]}", "version": 1, "client_id": "${keypair.publicKey.toString('base64url')}", "extra": [1, 2] }, "type": "client/init" }`;
    const h = open({ client: { keypair, clientInit } });
    assert.deepEqual(h.handshake(), { type: 'server/hello', payload: { name: 'Test server' } });
  });

  for (const [what, clientInit, reason] of [
    ['not JSON', 'hello', 'malformed'],
    ['another message', '{"type":"client/hello","payload":{}}', 'malformed'],
    ['a later version', `{"type":"client/init","payload":{"client_id":"x","version":2,"suite":"future"}}`, 'unsupported_version'],
    ['a suite this server does not have', `{"type":"client/init","payload":{"client_id":"${SERVER_ID}","version":1,"suite":"448_ChaChaPoly_SHA512"}}`, 'unsupported_suite'],
    ['an id that is not a key', `{"type":"client/init","payload":{"client_id":"short","version":1,"suite":"${SUITES[0]}"}}`, 'malformed'],
    // 32 zero bytes: a well-formed id that no handshake can be made with
    ['a key that cannot be used', `{"type":"client/init","payload":{"client_id":"${'A'.repeat(43)}","version":1,"suite":"${SUITES[0]}"}}`, 'malformed'],
  ]) {
    test(`a client/init that is ${what} is answered with server/error ${reason}, then the connection closes`, () => {
      const h = open();
      h.text(clientInit);
      assert.deepEqual(h.sent, [{ text: `{"type":"server/error","payload":{"reason":"${reason}"}}` }]);
      assert.equal(h.dropped, true);
      assert.match(h.logs.join('\n'), new RegExp(`warn: speaker #\\d+ refused: its client/init is ${reason}`));
    });
  }

  test('a first message that arrives as a binary message is answered like any other unusable client/init', () => {
    const h = open();
    h.binary(Buffer.from(h.client.clientInit));   // the right bytes, sent the wrong way
    assert.deepEqual(h.sent, [{ text: '{"type":"server/error","payload":{"reason":"malformed"}}' }]);
    assert.equal(h.dropped, true);
    assert.match(h.logs.join('\n'), /warn: speaker #\d+ refused: its client\/init is malformed/);
  });

  test('a binary message in place of the second handshake message closes the connection without a word', () => {
    const h = open();
    h.text(h.client.clientInit);
    const [serverInit, noise1] = h.sent.splice(0);
    h.client.onServerInit(serverInit.text);
    h.binary(Buffer.from(h.client.onNoise1(noise1.text)));
    assert.equal(h.dropped, true);
    assert.deepEqual(h.sent, [], 'nothing is sent: server/error is for client/init only');
    assert.match(h.logs.join('\n'), /a binary message during the handshake/);
  });

  test('a second handshake message that is wrong in any way closes the connection without a word', () => {
    const attempts = {
      'not JSON': () => 'nonsense',
      'another message': () => '{"type":"client/hello","payload":{}}',
      'not base64url': () => '{"type":"noise/handshake","payload":{"data":"***"}}',
      'changed in transit': (answer) => {
        const message = JSON.parse(answer);
        const data = Buffer.from(message.payload.data, 'base64url');
        data[data.length - 1] ^= 1;
        return JSON.stringify({ type: 'noise/handshake', payload: { data: data.toString('base64url') } });
      },
    };
    for (const [what, spoil] of Object.entries(attempts)) {
      const h = open();
      h.text(h.client.clientInit);
      const [serverInit, noise1] = h.sent.splice(0);
      h.client.onServerInit(serverInit.text);
      h.text(spoil(h.client.onNoise1(noise1.text)));
      assert.equal(h.dropped, true, what);
      assert.deepEqual(h.sent, [], what);
    }
  });

  test('a second handshake message whose payload is not a JSON object closes the connection without a word', () => {
    for (const [what, payload] of [
      ['no bytes at all', Buffer.alloc(0)],
      ['a list', Buffer.from('[]')],
      ['text', Buffer.from('"{}"')],
      ['half an object', Buffer.from('{')],
    ]) {
      const h = open();
      h.text(h.client.clientInit);
      const [serverInit, noise1] = h.sent.splice(0);
      h.client.onServerInit(serverInit.text);
      h.text(h.client.onNoise1(noise1.text, { payload }));   // a valid Noise message, under the right key
      assert.equal(h.dropped, true, what);
      assert.deepEqual(h.sent, [], what);
      assert.equal(h.connection.snapshot().state, 'await_noise2', what);
    }

    // An object spelled any other way than the two bytes {} is let through, with a note, as the reference server does.
    const h = open();
    h.text(h.client.clientInit);
    const [serverInit, noise1] = h.sent.splice(0);
    h.client.onServerInit(serverInit.text);
    h.text(h.client.onNoise1(noise1.text, { payload: Buffer.from('{ }') }));
    assert.equal(h.dropped, false);
    assert.equal(h.take()[0].type, 'server/hello');
    assert.match(h.logs.join('\n'), /debug: speaker #\d+: its second handshake message carries an empty object that is not the two bytes \{\}/);
  });

  test('a client that answers under a key the server did not name is dropped', () => {
    const h = open();
    h.text(h.client.clientInit);
    const [serverInit, noise1] = h.sent.splice(0);
    h.client.onServerInit(serverInit.text);
    h.text(h.client.onNoise1(noise1.text, { psk: crypto.randomBytes(32) }));
    assert.equal(h.dropped, true);
    assert.deepEqual(h.sent, []);
    assert.match(h.logs.join('\n'), /did not authenticate/);
  });

  test('each step has a time limit, and the log says which step ran out', async () => {
    assert.equal(HANDSHAKE_TIMEOUT_MS, 30000, 'the spec suggests 30 seconds');
    const silent = open({ handshakeTimeoutMs: 30 });
    const halfway = open({ handshakeTimeoutMs: 30 });
    halfway.text(halfway.client.clientInit);
    const encrypted = open({ handshakeTimeoutMs: 30 });
    encrypted.handshake();
    const active = open({ handshakeTimeoutMs: 30 });
    active.activate();
    await sleep(120);
    assert.equal(silent.dropped, true);
    assert.match(silent.logs.join('\n'), /no client\/init within 0\.03 s/);
    assert.equal(halfway.dropped, true);
    assert.match(halfway.logs.join('\n'), /no second handshake message within/);
    assert.equal(encrypted.dropped, true);
    assert.match(encrypted.logs.join('\n'), /no client\/hello within/);
    assert.equal(active.dropped, false, 'an active connection may stay silent for as long as it likes');
  });
});

describe('multiroom connection: client/hello and activation', () => {
  test('a speaker is activated and told its group, in that order', () => {
    const h = open();
    const { activate, group } = h.activate();
    assert.deepEqual(activate, { type: 'server/activate', payload: { activities: [], active_roles: ['player@v1'] } });
    assert.deepEqual(group, { type: 'group/update', payload: { playback_state: 'stopped', group_id: GROUP.id, group_name: 'Kitchen' } });
    assert.match(group.payload.group_id, /^[A-Za-z0-9_-]{43}$/);
    assert.deepEqual(h.events, ['active']);
    const snapshot = h.connection.snapshot();
    assert.equal(snapshot.state, 'active');
    assert.equal(snapshot.name, 'Test speaker');
    assert.equal(snapshot.user, 'paul');
    assert.equal(snapshot.clientId, h.client.clientId);
    assert.deepEqual(snapshot.roles, ['player@v1']);
    assert.deepEqual(snapshot.ready, [], 'no role is ready before the client has sent its state');
    assert.equal(snapshot.bufferCapacity, 1048576);
    assert.equal(snapshot.available, null);
    assert.match(h.logs.join('\n'), /info: speaker #\d+: "Test speaker" for "paul", 25519_AESGCM_SHA256, roles \[player@v1\]/);
  });

  test('a client that does not admit a server it is not paired with is left idle', () => {
    const h = open();
    const { activate, group } = h.activate(playerHello({ unpaired_access: { enabled: false } }));
    assert.deepEqual(activate.payload, { activities: [], active_roles: [] });
    assert.equal(group.type, 'group/update', 'it is still told its group');
    assert.match(h.logs.join('\n'), /does not admit a server it is not paired with, so it is left idle/);
  });

  test('a client nobody approved is left idle, whatever it admits', () => {
    const h = open({ approved: false });
    assert.deepEqual(h.activate().activate.payload, { activities: [], active_roles: [] });
    assert.match(h.logs.join('\n'), /it is not approved, so it is left idle/);
  });

  test('roles: the first version it lists that this server has; the rest are noted, not errors', () => {
    const h = open();
    const { activate } = h.activate(playerHello({ supported_roles: ['player@v2', 'artwork@v1', 'player@v1', 'visualizer@v1', '_acme_light@v1'] }));
    assert.deepEqual(activate.payload.active_roles, ['player@v1']);
    const asked = h.logs.find((l) => l.includes('asks for roles this server does not have'));
    assert.match(asked, /"player@v2", "artwork@v1", "visualizer@v1"$/, 'a role of its own (leading underscore) says nothing about this server being behind');
    assert.deepEqual(h.connection.snapshot().listedRoles, ['player@v2', 'artwork@v1', 'player@v1', 'visualizer@v1', '_acme_light@v1']);
  });

  test('roles this server lacks are noted once each: later versions too, an application\'s own versions never', () => {
    const h = open();
    const { activate } = h.activate(playerHello({ supported_roles: ['player@_experimental', 'player@v1', 'player@v2', 'player@v2', 'player@v1'] }));
    assert.deepEqual(activate.payload.active_roles, ['player@v1'], 'one version of a role, however often it is listed');
    const asked = h.logs.filter((l) => l.includes('asks for roles this server does not have'));
    assert.equal(asked.length, 1);
    assert.match(asked[0], /does not have: "player@v2"$/, 'a version listed after the one that was taken still says the server is behind');

    // a client that is left idle is still a client asking for something newer
    const idle = open({ approved: false });
    assert.deepEqual(idle.activate(playerHello({ supported_roles: ['player@v9', 'player@v1'] })).activate.payload.active_roles, []);
    assert.match(idle.logs.join('\n'), /asks for roles this server does not have: "player@v9"$/m);
  });

  test('a support object is checked even when its role will not be activated', () => {
    const nineChannels = { supported_formats: [{ codec: 'pcm', channels: 9, sample_rate: 44100, bit_depth: 16 }], buffer_capacity: 1000 };
    const longTerm = crypto.randomBytes(32);
    for (const [what, options, hello] of [
      ['a client that does not admit an unpaired server', {}, playerHello({ unpaired_access: { enabled: false }, 'player@v1_support': nineChannels })],
      ['a client nobody approved', { approved: false }, playerHello({ 'player@v1_support': nineChannels })],
      ['a client that fell back to the Sentinel key', { psk: { key: longTerm, category: 'lt' }, client: { psks: [] } }, playerHello({ 'player@v1_support': { supported_formats: [], buffer_capacity: 1000 } })],
    ]) {
      const h = open(options);
      h.handshake();
      h.send('client/hello', hello);
      assert.equal(h.dropped, true, what);
      assert.deepEqual(h.sent, [], `${what}: nothing is sent in answer`);
    }
  });

  test('a speaker is not activated without its support object, or without a format this server can send', () => {
    const noSupport = playerHello();
    delete noSupport['player@v1_support'];
    assert.deepEqual(open().activate(noSupport).activate.payload.active_roles, []);

    const opusOnly = playerHello({ 'player@v1_support': { supported_formats: [{ codec: 'opus', channels: 2, sample_rate: 48000, bit_depth: 16 }], buffer_capacity: 1000 } });
    const h = open();
    assert.deepEqual(h.activate(opusOnly).activate.payload.active_roles, []);
    assert.match(h.logs.join('\n'), /player@v1 is not activated, because it lists no format this server can send/);

    // a support object for a role it does not list is not looked at
    const stray = playerHello({ supported_roles: [], 'player@v1_support': 'nonsense' });
    assert.deepEqual(open().activate(stray).activate.payload.active_roles, []);
  });

  test('a client with no roles at all is activated with none', () => {
    const h = open();
    const { activate } = h.activate({ name: 'Remote', supported_roles: [], unpaired_access: { enabled: true } });
    assert.deepEqual(activate.payload, { activities: [], active_roles: [] });
    assert.equal(h.dropped, false);
    assert.deepEqual(h.connection.snapshot().pairMethods, [], 'pairing methods it does not name are none, not an error');
  });

  for (const [what, hello] of [
    ['no name', { ...playerHello(), name: undefined }],
    ['a name that is not text', playerHello({ name: 5 })],
    ['a name longer than 64 bytes', playerHello({ name: '€'.repeat(22) })],   // 22 characters, 66 bytes
    ['roles that are not a list', playerHello({ supported_roles: 'player@v1' })],
    ['a role that is not text', playerHello({ supported_roles: [5] })],
    ['a role with a space in it', playerHello({ supported_roles: ['player @v1'] })],
    ['a role with a quote in it', playerHello({ supported_roles: ['player"@v1'] })],
    ['a role with a backslash in it', playerHello({ supported_roles: [`player${String.fromCharCode(92)}@v1`] })],
    ['a role that is empty', playerHello({ supported_roles: [''] })],
    ['a role longer than 64 bytes', playerHello({ supported_roles: [`player@v${'1'.repeat(64)}`] })],
    ['no unpaired_access', { ...playerHello(), unpaired_access: undefined }],
    ['an unpaired_access that does not say', playerHello({ unpaired_access: { enabled: 'yes' } })],
    ['pairing methods that are not an object', playerHello({ supported_pair_methods: ['pairing_psk'] })],
    ['a device name longer than 64 bytes', playerHello({ device_info: { product_name: 'x'.repeat(65) } })],
    ['device information that is not an object', playerHello({ device_info: 'a phone' })],
    ['a speaker with no formats', playerHello({ 'player@v1_support': { supported_formats: [], buffer_capacity: 1000 } })],
    ['a speaker that can hold nothing', playerHello({ 'player@v1_support': { supported_formats: [{ codec: 'pcm', channels: 2, sample_rate: 44100, bit_depth: 16 }], buffer_capacity: 0 } })],
    ['a format with nine channels', playerHello({ 'player@v1_support': { supported_formats: [{ codec: 'pcm', channels: 9, sample_rate: 44100, bit_depth: 16 }], buffer_capacity: 1000 } })],
  ]) {
    test(`a client/hello with ${what} closes the connection`, () => {
      const h = open();
      h.handshake();
      h.send('client/hello', hello);
      assert.equal(h.dropped, true);
      assert.deepEqual(h.sent, [], 'nothing is sent in answer');
      assert.equal(h.connection.snapshot().state, 'await_hello');
    });
  }

  test('a name of exactly 64 bytes and device information are kept', () => {
    const h = open();
    const name = `${'€'.repeat(21)}x`;   // 21 × 3 bytes + 1
    h.activate(playerHello({ name, device_info: { product_name: 'Speaker One', manufacturer: 'Acme', software_version: '1.2.3', mac_address: 'aa:bb:cc:dd:ee:ff', made_up: true } }));
    assert.equal(h.dropped, false);
    assert.equal(h.connection.snapshot().name, name);
    assert.deepEqual(h.connection.snapshot().device, { productName: 'Speaker One', manufacturer: 'Acme', softwareVersion: '1.2.3', macAddress: 'aa:bb:cc:dd:ee:ff' });
  });

  test('client/hello may be 16,384 bytes and no more', () => {
    const size = (pad) => messageBody('client/hello', playerHello({ _pad: 'x'.repeat(pad) })).length;
    const pad = MAX_HELLO_BYTES - size(0);
    assert.equal(size(pad), MAX_HELLO_BYTES);

    const fits = open();
    assert.equal(fits.activate(playerHello({ _pad: 'x'.repeat(pad) })).activate.type, 'server/activate');

    const over = open();
    over.handshake();
    over.send('client/hello', playerHello({ _pad: 'x'.repeat(pad + 1) }));
    assert.equal(over.dropped, true);
    assert.match(over.logs.join('\n'), /client\/hello is 16385 bytes; the limit is 16384/);
  });

  test('client/hello may nest 10 levels deep and no deeper, counting the message itself as the first', () => {
    assert.equal(MAX_HELLO_DEPTH, 10);
    // the message is level 1, its payload level 2, so a field's value starts at level 3
    const fits = open();
    assert.equal(fits.activate(playerHello({ _deep: nested(8) })).activate.type, 'server/activate');

    const over = open();
    over.handshake();
    over.send('client/hello', playerHello({ _deep: nested(9) }));
    assert.equal(over.dropped, true);
    assert.match(over.logs.join('\n'), /nests deeper than 10 levels/);
  });

  test('before client/hello a client may say goodbye and nothing else', () => {
    const leaving = open();
    leaving.handshake();
    leaving.send('client/goodbye', { reason: 'shutdown' });
    assert.equal(leaving.dropped, true);
    assert.deepEqual(leaving.sent, []);
    assert.match(leaving.logs.join('\n'), /info: speaker #\d+: goodbye, shutdown/);

    const early = open();
    early.handshake();
    early.send('client/time', { client_transmitted: 1 });
    assert.equal(early.dropped, true);
    assert.match(early.logs.join('\n'), /expected client\/hello, got "client\/time"/);

    const binary = open();
    binary.handshake();
    binary.plain([12, 1, 2, 3]);
    assert.equal(binary.dropped, true);
    assert.match(binary.logs.join('\n'), /a binary role message before client\/hello/);
  });

  test('a second client/hello closes the connection', () => {
    const h = open();
    h.activate();
    h.send('client/hello', playerHello());
    assert.equal(h.dropped, true);
    assert.match(h.logs.join('\n'), /a second client\/hello/);
  });
});

describe('multiroom connection: which key the session ended on', () => {
  const longTerm = crypto.randomBytes(32);

  test('a paired client is played to whether or not it admits unpaired servers', () => {
    const h = open({ psk: { key: longTerm, category: 'lt' }, approved: false, client: { psks: [{ key: longTerm, category: 'lt' }] } });
    const { activate } = h.activate(playerHello({ unpaired_access: { enabled: false } }));
    assert.deepEqual(activate.payload.active_roles, ['player@v1']);
    assert.equal(h.connection.snapshot().fellBack, false);
  });

  test('a client that lost its pairing answers under the Sentinel key: the session holds, with no roles', () => {
    const h = open({ psk: { key: longTerm, category: 'lt' }, client: { psks: [] } });
    const { activate, group } = h.activate();
    assert.equal(h.client.fellBack, true, 'the client fell back');
    assert.equal(h.connection.snapshot().fellBack, true, 'and the server noticed');
    assert.deepEqual(activate.payload, { activities: [], active_roles: [] }, 'no roles and no playback while the pairing record exists');
    assert.equal(group.type, 'group/update');
    assert.equal(h.dropped, false);
    assert.match(h.logs.join('\n'), /it answered under the Sentinel key, not the key of its pairing record, so it is left idle until it is paired again/);
  });

  test('a pairing key is not a pairing: the client still has to admit an unpaired server', () => {
    const pairing = crypto.randomBytes(32);
    const admits = open({ psk: { key: pairing, category: 'pr' }, client: { psks: [{ key: pairing, category: 'pr' }] } });
    assert.deepEqual(admits.activate().activate.payload.active_roles, ['player@v1']);
    const refuses = open({ psk: { key: pairing, category: 'pr' }, client: { psks: [{ key: pairing, category: 'pr' }] } });
    assert.deepEqual(refuses.activate(playerHello({ unpaired_access: { enabled: false } })).activate.payload.active_roles, []);
  });

  test('the options are checked', () => {
    const base = { transport: {}, identity: SERVER, serverName: 'x', clock: { now: () => 0 }, joinGroup: () => GROUP };
    assert.throws(() => createConnection({ ...base, serverName: 'x'.repeat(65) }), TypeError);
    assert.throws(() => createConnection({ ...base, joinGroup: undefined }), TypeError);
    assert.throws(() => createConnection({ ...base, psk: { key: wire.sentinelPsk(), category: 'sn' } }), TypeError, 'the Sentinel key is asked for by passing none');
    assert.throws(() => createConnection({ ...base, psk: { key: 'not bytes', category: 'lt' } }), TypeError);
    assert.throws(() => createConnection({ ...base, psk: { key: crypto.randomBytes(31), category: 'lt' } }), TypeError);
    assert.throws(() => createConnection({ ...base, psk: { key: crypto.randomBytes(32), category: 'xx' } }), TypeError);
  });

  test('a pairing record whose key is the Sentinel key is refused: a client without the record would pass as paired', () => {
    const base = { transport: {}, identity: SERVER, serverName: 'x', clock: { now: () => 0 }, joinGroup: () => GROUP };
    for (const category of ['lt', 'pr']) {
      assert.throws(() => createConnection({ ...base, psk: { key: Buffer.from(wire.sentinelPsk()), category } }), /not the Sentinel key/, category);
    }
  });
});

describe('multiroom connection: clock requests', () => {
  test('server/time carries the client\'s time back, when the request arrived and when the answer left', () => {
    const h = open();
    h.activate();
    const before = h.peek();
    h.send('client/time', { client_transmitted: 987654321 });
    const [reply] = h.take();
    assert.equal(reply.type, 'server/time');
    assert.deepEqual(Object.keys(reply.payload).sort(), ['client_transmitted', 'server_received', 'server_transmitted']);
    assert.equal(reply.payload.client_transmitted, 987654321);
    assert.equal(reply.payload.server_received, before + 1, 'the clock is read first thing when a message arrives, before it is even decrypted');
    assert.ok(reply.payload.server_transmitted > reply.payload.server_received, 'and again when the answer is built');
    assert.equal(h.connection.snapshot().time.requests, 1);
  });

  test('a burst is answered request by request', () => {
    const h = open();
    h.activate();
    let last = 0;
    for (let i = 0; i < 9; i++) {
      h.send('client/time', { client_transmitted: i });
      const [reply] = h.take();
      assert.equal(reply.payload.client_transmitted, i);
      assert.ok(reply.payload.server_received > last);
      last = reply.payload.server_transmitted;
    }
    assert.equal(h.connection.snapshot().time.requests, 9);
  });

  test('a time that is not a whole number closes the connection', () => {
    for (const value of ['12', 1.5, null, undefined, 2 ** 53, {}]) {
      const h = open();
      h.activate();
      h.send('client/time', { client_transmitted: value });
      assert.equal(h.dropped, true, String(value));
      assert.deepEqual(h.sent, []);
    }
  });

  test('a negative time and a very large one are both fine: it is the client\'s clock', () => {
    const h = open();
    h.activate();
    for (const value of [-5, 0, Number.MAX_SAFE_INTEGER]) {
      h.send('client/time', { client_transmitted: value });
      assert.equal(h.take()[0].payload.client_transmitted, value);
    }
  });
});

describe('multiroom connection: client/state', () => {
  test('the first state makes the speaker ready, and says what it is', () => {
    const h = open();
    h.activate();
    h.send('client/state', playerState());
    assert.equal(h.dropped, false);
    assert.deepEqual(h.events, ['active', 'state']);
    const snapshot = h.connection.snapshot();
    assert.equal(snapshot.available, true);
    assert.deepEqual(snapshot.ready, ['player@v1']);
    assert.deepEqual(snapshot.player, {
      volume: 60, muted: false, outputDelayMs: 0, requiredLeadTimeMs: 200, minBufferMs: 500,
      commands: ['volume', 'mute'], format: null, formatUnlisted: false, multichannelGroup: null,
    });
    assert.deepEqual(h.sent, [], 'a state needs no answer');
  });

  test('an object that is left out is left as it was', () => {
    const h = open();
    h.activate();
    h.send('client/state', playerState({ volume: 30 }));
    h.send('client/state', { available: false });
    assert.equal(h.connection.snapshot().available, false);
    assert.equal(h.connection.snapshot().player.volume, 30);
    assert.equal(h.connection.snapshot().messages.states, 2);
  });

  test('a state that is wrong anywhere changes nothing, and closes the connection', () => {
    const h = open();
    h.activate();
    h.send('client/state', playerState({ volume: 30 }, { client: { supported_commands: ['set_name'], name: 'Hallway' } }));
    assert.equal(h.connection.snapshot().name, 'Hallway');
    // every part is good except the volume, which comes last in the checks
    h.send('client/state', playerState({ volume: 101 }, { available: false, client: { supported_commands: [], name: 'Cellar' } }));
    assert.equal(h.dropped, true);
    const snapshot = h.connection.snapshot();
    assert.equal(snapshot.available, true);
    assert.equal(snapshot.name, 'Hallway');
    assert.deepEqual(snapshot.commands, ['set_name']);
    assert.equal(snapshot.player.volume, 30);
    assert.match(h.logs.join('\n'), /player volume is 101; it takes 0 to 100/);
  });

  for (const [what, state] of [
    ['no "available"', { player: playerState().player }],
    ['an "available" that is not true or false', { ...playerState(), available: 'yes' }],
    ['a client object without a name', playerState({}, { client: { supported_commands: [] } })],
    ['client commands that are not a list', playerState({}, { client: { supported_commands: 'set_name', name: 'Hallway' } })],
    ['a client object without its commands', playerState({}, { client: { name: 'Hallway' } })],
    ['a client name longer than 64 bytes', playerState({}, { client: { supported_commands: [], name: 'x'.repeat(65) } })],
    ['a player object that is not an object', { available: true, player: 'loud' }],
  ]) {
    test(`a client/state with ${what} closes the connection`, () => {
      const h = open();
      h.activate();
      h.send('client/state', state);
      assert.equal(h.dropped, true);
    });
  }

  test('of the client-level commands it lists, only those this server knows are kept', () => {
    const h = open();
    h.activate();
    h.send('client/state', playerState({}, { client: { supported_commands: ['dance', 'set_name', 'x'.repeat(20000)], name: 'Hallway' } }));
    assert.equal(h.dropped, false);
    assert.deepEqual(h.connection.snapshot().commands, ['set_name']);
    h.send('client/state', playerState({}, { client: { supported_commands: ['set_name', 7], name: 'Hallway' } }));
    assert.equal(h.dropped, true, 'an entry that is not text is not a list of commands');
  });

  test('the object of a role that is not active is not even read', () => {
    const h = open();
    h.activate(playerHello({ unpaired_access: { enabled: false } }));   // idle: no roles
    h.send('client/state', { available: true, player: 'nonsense', source: 7, _acme: [] });
    assert.equal(h.dropped, false);
    assert.equal(h.connection.snapshot().available, true);
    assert.equal(h.connection.snapshot().player, null);
  });

  test('a format it prefers but never listed is dropped, with a note', () => {
    const h = open();
    h.activate();
    h.send('client/state', playerState({ format: { codec: 'flac', channels: 2, sample_rate: 96000, bit_depth: 24 } }));
    assert.equal(h.dropped, false);
    assert.equal(h.connection.snapshot().player.format, null);
    assert.match(h.logs.join('\n'), /prefers a format it did not list in client\/hello; ignoring the preference/);
  });
});

describe('multiroom connection: everything else a client can send', () => {
  test('what the server does not know is ignored; the connection carries on', () => {
    const h = open();
    h.activate();
    h.send('client/dance', { style: 'waltz' });
    h.send('client-stream/start', { source: {} });
    h.send('client/pair-init', {});         // pairing: not here yet
    h.send('server/dance', {});             // unknown is unknown, whatever its prefix
    h.send('client/command', { controller: { command: 'next' } });
    h.send('client/leave', {});
    h.plain([12, 1, 2, 3]);                 // audio from a source: a role this server has not activated
    h.plain([200, 9]);                      // a type of some application's own
    assert.equal(h.dropped, false);
    assert.deepEqual(h.sent, []);
    h.send('client/time', { client_transmitted: 1 });
    assert.equal(h.take()[0].type, 'server/time', 'still answering');
    assert.equal(h.connection.snapshot().messages.ignored, 6);
  });

  for (const [what, type] of [
    ['server/hello, which only a server sends', 'server/hello'],
    ['server/time, which only a server sends', 'server/time'],
    ['group/update, which only a server sends', 'group/update'],
    ['stream/start, which only a server sends', 'stream/start'],
    ['server/pair-init, which only a server sends', 'server/pair-init'],
    ['a handshake message the server did not ask for', 'noise/handshake'],
    ['client/init', 'client/init'],
  ]) {
    test(`${what}, encrypted or not, closes an active connection`, () => {
      const h = open();
      h.activate();
      h.send(type, {});
      assert.equal(h.dropped, true);
    });
  }

  test('a text message after the handshake closes the connection', () => {
    const h = open();
    h.activate();
    h.text('{"type":"client/time","payload":{"client_transmitted":1}}');
    assert.equal(h.dropped, true);
    assert.deepEqual(h.sent, []);
    assert.match(h.logs.join('\n'), /a text message after the handshake/);
  });

  test('bytes that do not decrypt close the connection: nonsense, nothing at all, and a message sent twice', () => {
    for (const attack of ['nonsense', 'empty', 'replay']) {
      const h = open();
      h.activate();
      if (attack === 'nonsense') { h.binary(crypto.randomBytes(64)); }
      if (attack === 'empty') { h.binary(Buffer.alloc(0)); }
      if (attack === 'replay') {
        const [sealed] = h.client.seal('client/time', { client_transmitted: 1 });
        h.binary(sealed);
        assert.equal(h.take()[0].type, 'server/time');
        h.binary(sealed);
      }
      assert.equal(h.dropped, true, attack);
      assert.deepEqual(h.sent, [], attack);
    }
  });

  test('a message that decrypts to nothing, or to JSON that is not a message, closes the connection', () => {
    for (const plain of [[], [0], [0, 0x7b, 0x7d], Buffer.concat([Buffer.from([0]), Buffer.from('{"type":"client/time"}')])]) {
      const h = open();
      h.activate();
      h.plain(plain);
      assert.equal(h.dropped, true, JSON.stringify([...plain]));
    }
  });

  test('a message longer than a Noise message can be closes the connection', () => {
    const h = open();
    h.activate();
    h.binary(Buffer.alloc(wire.MAX_WEBSOCKET_MESSAGE_BYTES + 1));
    assert.equal(h.dropped, true);
    assert.match(h.logs.join('\n'), /a message of 65536 bytes; none may be longer than 65535/);
  });

  test('a client may cut a message into fragments, and the message arrives whole', () => {
    const h = open();
    h.activate();
    const body = messageBody('client/state', playerState({ volume: 44 }));
    const half = Math.floor(body.length / 2);
    h.plain(Buffer.concat([Buffer.from([1, 0x02, 0]), body.subarray(0, half)]));
    assert.equal(h.connection.snapshot().player, null, 'nothing yet');
    h.plain(Buffer.concat([Buffer.from([1, 0x01]), body.subarray(half)]));
    assert.equal(h.connection.snapshot().player.volume, 44);
    assert.equal(h.dropped, false);
  });

  test('fragments of a kind this server does not take are checked and thrown away; too many of its own close the connection', () => {
    const big = Buffer.alloc(60000, 7);
    const other = open();
    other.activate();
    other.plain(Buffer.concat([Buffer.from([1, 0x02, 12]), big]));
    other.plain(Buffer.concat([Buffer.from([1, 0x00]), big]));
    other.plain(Buffer.concat([Buffer.from([1, 0x01]), big]));
    assert.equal(other.dropped, false, 'any amount of a message that is not kept');

    const own = open();
    own.activate();
    assert.ok(2 * big.length > MAX_CLIENT_MESSAGE_BYTES);
    own.plain(Buffer.concat([Buffer.from([1, 0x02, 0]), big]));
    assert.equal(own.dropped, false);
    own.plain(Buffer.concat([Buffer.from([1, 0x00]), big]));
    assert.equal(own.dropped, true);
    assert.match(own.logs.join('\n'), /a fragmented message larger than 65536 bytes/);

    const broken = open();
    broken.activate();
    broken.plain(Buffer.concat([Buffer.from([1, 0x00]), big]));
    assert.equal(broken.dropped, true, 'a fragment with no message in flight');
  });

  test('goodbye closes the connection, whatever the reason', () => {
    for (const reason of [...GOODBYE_REASONS, 'bored\nwarn: forged line']) {
      const h = open();
      h.activate();
      h.send('client/goodbye', { reason });
      assert.equal(h.dropped, true, reason);
      assert.deepEqual(h.sent, []);
    }
    const forged = open();
    forged.activate();
    forged.send('client/goodbye', { reason: 'bored\nwarn: forged line' });
    assert.equal(forged.logs.filter((l) => l.includes('goodbye')).length, 1);
    assert.match(forged.logs.find((l) => l.includes('goodbye')), /goodbye, "bored\\nwarn: forged line"$/, 'a reason of its own making is quoted, so it cannot start a log line');

    const none = open();
    none.activate();
    none.send('client/goodbye', {});
    assert.equal(none.dropped, true);
    assert.match(none.logs.join('\n'), /client\/goodbye reason is not text/);
  });
});

describe('multiroom connection: what one client can make the server keep', () => {
  test('a client that lists hundreds of roles and methods and repeats its commands is reported small', () => {
    const h = open();
    const roles = ['player@v1'];
    for (let i = 0; i < 900; i++) { roles.push(`role${i}@v1`); }   // about 12 kB of role names: most of what a client/hello may hold
    const methods = {};
    for (let i = 0; i < 100; i++) { methods[`method_${i}`] = {}; }
    methods['m'.repeat(200)] = {};
    const { activate } = h.activate(playerHello({ supported_roles: roles, supported_pair_methods: methods }));
    assert.deepEqual(activate.payload.active_roles, ['player@v1']);
    // The state is nearly as large as a client message gets (about 54 kB): the same commands, thousands of times.
    const many = (command, count) => Array.from({ length: count }, () => command);
    h.send('client/state', playerState(
      { supported_commands: [...many('volume', 2000), ...many('mute', 2000)] },
      { client: { supported_commands: many('set_name', 2000), name: 'Hallway' } },
    ));
    assert.equal(h.dropped, false);

    const snapshot = h.connection.snapshot();
    assert.equal(snapshot.listedRoles.length, 32, 'the first of what it listed, not all of it');
    assert.equal(snapshot.listedRoles[0], 'player@v1');
    assert.equal(snapshot.pairMethods.length, 32);
    assert.ok(snapshot.pairMethods.every((m) => m.length <= 64));
    assert.deepEqual(snapshot.commands, ['set_name']);
    assert.deepEqual(snapshot.player.commands, ['volume', 'mute']);
    assert.ok(JSON.stringify(snapshot).length < 4096, `one speaker's entry is ${JSON.stringify(snapshot).length} bytes`);

    const asked = h.logs.filter((l) => l.includes('asks for roles this server does not have'));
    assert.equal(asked.length, 1);
    assert.match(asked[0], /"role0@v1", "role1@v1", .*"role7@v1", and 892 more$/);
    assert.ok(asked[0].length < 400, 'and the log line stays a line');
  });
});

describe('multiroom connection: closing and faults of our own', () => {
  test('messages after the server has decided to close are ignored', () => {
    const h = open();
    h.activate();
    h.send('server/hello', {});
    assert.equal(h.dropped, true);
    h.send('client/time', { client_transmitted: 1 });
    assert.deepEqual(h.sent, []);
    assert.equal(h.events.filter((e) => e === 'socket closed by the server').length, 1, 'the socket is closed once');
  });

  test('closed() reports the end once, and what arrives after it is ignored', () => {
    const h = open();
    h.activate();
    h.connection.closed();
    h.connection.closed();
    assert.deepEqual(h.events, ['active', 'closed']);
    assert.equal(h.connection.snapshot().state, 'closed');
    h.send('client/time', { client_transmitted: 1 });
    assert.deepEqual(h.sent, []);
    assert.match(h.logs.at(-1), /info: speaker #\d+: gone after \d+\.\d s$/);
  });

  test('close(why) closes the socket once and remembers why', () => {
    const h = open();
    h.activate();
    h.connection.close('the engine is stopping', 1001);
    h.connection.close('again', 4000);
    assert.equal(h.events.filter((e) => e === 'socket closed by the server').length, 1);
    assert.deepEqual(h.closeCodes, [1001], 'with the code the first close named');
    h.connection.closed();
    assert.match(h.logs.at(-1), /gone after .* \(the engine is stopping\)$/);
  });

  test('a fault of the server\'s own drops that one connection and is logged as an error, not thrown', () => {
    const h = open({ onActive: () => { throw new Error('boom'); } });
    h.handshake();
    assert.doesNotThrow(() => h.send('client/hello', playerHello()));
    assert.equal(h.dropped, true);
    const error = h.logs.find((l) => l.startsWith('error: '));
    assert.match(error, /internal error while handling a message; dropping the connection: Error: boom/);
  });

  test('a socket that will not take a message drops the connection instead of throwing', () => {
    let closes = 0;
    const h = open({ transport: { sendText: () => { throw new Error('socket is closing'); }, sendBinary: () => {}, close: () => { closes += 1; } } });
    assert.doesNotThrow(() => h.text(h.client.clientInit));
    assert.match(h.logs.join('\n'), /its socket would not take a message: socket is closing/);
    assert.equal(closes, 1, 'the socket is closed, once');
    h.text(h.client.clientInit);
    assert.equal(closes, 1, 'and nothing more is done with what arrives afterwards');
  });
});

describe('multiroom connection: what its group and its scheduler tell it', () => {
  const FLAC_STREAM = { codec: 'flac', sample_rate: 44100, channels: 2, bit_depth: 16, codec_header: 'ZkxhQw==' };

  /** An active speaker that has reported its state, with everything so far taken off the wire. */
  function speaker(options = {}, state = playerState()) {
    const h = open(options);
    h.activate();
    if (state !== null) { h.send('client/state', state); }
    return h;
  }

  test('it is a speaker, with what a scheduler needs to know of it', () => {
    const h = open();
    assert.deepEqual([h.connection.open, h.connection.isPlayer, h.connection.playbackCapable], [false, false, false], 'not before it is active');
    h.activate();
    const c = h.connection;
    assert.deepEqual([c.open, c.isPlayer, c.playbackCapable, c.available, c.streaming], [true, true, true, false, false]);
    assert.deepEqual([c.clientId, c.name, c.user], [h.client.clientId, 'Test speaker', 'paul']);
    assert.equal(c.player(), null, 'its player role has said nothing yet');
    assert.equal(c.ready(), false);

    h.send('client/state', playerState({ output_delay_ms: 40 }));
    assert.equal(c.available, true);
    assert.deepEqual(c.player().support, {
      formats: [{ codec: 'flac', channels: 2, sampleRate: 44100, bitDepth: 16 }, { codec: 'pcm', channels: 2, sampleRate: 44100, bitDepth: 16 }],
      bufferCapacity: 1048576,
    });
    assert.deepEqual([c.player().state.outputDelayMs, c.player().state.requiredLeadTimeMs, c.player().state.minBufferMs, c.player().state.format], [40, 200, 500, null]);
    assert.equal(c.ready(), false, 'playback has not been declared on it');
    assert.deepEqual([c.snapshot().playback, c.snapshot().streaming], [false, false]);
  });

  test('playback is declared and dropped with server/activate, when it changes, and the roles stay as they were', () => {
    const h = speaker();
    assert.equal(h.connection.setPlayback(true), true);
    assert.deepEqual(h.take(), [{ type: 'server/activate', payload: { activities: ['playback'] } }], 'active_roles is left out: it persists');
    assert.equal(h.connection.ready(), true);
    assert.equal(h.connection.setPlayback(true), true);
    assert.deepEqual(h.take(), [], 'said once');
    assert.equal(h.connection.setPlayback(false), true);
    assert.deepEqual(h.take(), [{ type: 'server/activate', payload: { activities: [] } }]);
    assert.equal(h.connection.ready(), false);
    assert.equal(h.connection.setPlayback(false), true);
    assert.deepEqual(h.take(), []);
    assert.equal(h.connection.snapshot().playback, false);
  });

  test('a client that lands in a group that is playing has playback declared in its first server/activate', () => {
    const playing = { ...GROUP, playbackState: 'playing' };
    const h = open({ joinGroup: () => playing });
    const hello = h.activate();
    assert.deepEqual(hello.activate, { type: 'server/activate', payload: { activities: ['playback'], active_roles: ['player@v1'] } });
    assert.deepEqual(hello.group, { type: 'group/update', payload: { playback_state: 'playing', group_id: GROUP.id, group_name: 'Kitchen' } });
    assert.equal(h.connection.snapshot().playback, true);
    assert.equal(h.connection.setPlayback(true), true);
    h.connection.setGroup(playing);
    assert.deepEqual(h.take(), [], 'so there is nothing left to tell it');
    assert.equal(h.connection.ready(), false, 'it is not sent a stream before it has reported its state');
    h.send('client/state', playerState());
    assert.equal(h.connection.ready(), true);

    // One that may not be played to is not told playback is on, whatever its group does.
    const idle = open({ joinGroup: () => playing, approved: false });
    assert.deepEqual(idle.activate().activate.payload, { activities: [], active_roles: [] });
    assert.equal(idle.connection.snapshot().playback, false);
  });

  test('the group is settled before anything is said: joinGroup is asked first, with the client known', () => {
    const order = [];
    const h = open({ joinGroup: (connection) => { order.push(['join', connection.name, connection.isPlayer, connection.clientId === h.client.clientId, h.sent.length]); return GROUP; } });
    h.handshake();
    h.send('client/hello', playerHello());
    assert.deepEqual(order, [['join', 'Test speaker', true, true, 0]], 'nothing had been sent when it was asked');
    assert.deepEqual(h.take().map((m) => m.type), ['server/activate', 'group/update']);
  });

  test('a client that may not be played to cannot have playback declared, and is no speaker', () => {
    for (const options of [{ approved: false }, {}]) {
      const h = open(options);
      h.activate(options.approved === false ? playerHello() : playerHello({ unpaired_access: { enabled: false } }));
      h.send('client/state', { available: true });
      assert.deepEqual([h.connection.isPlayer, h.connection.playbackCapable], [false, false]);
      assert.equal(h.connection.setPlayback(true), false);
      assert.equal(h.connection.ready(), false);
      assert.equal(h.connection.streamStart(FLAC_STREAM), false);
      assert.deepEqual(h.take(), [], 'and nothing was sent');
    }
  });

  test('group/update is sent when the group, its name or whether it plays has changed', () => {
    const h = speaker();
    h.connection.setGroup({ ...GROUP });
    assert.deepEqual(h.take(), [], 'what it was told when it said hello is not said again');
    h.connection.setGroup({ ...GROUP, playbackState: 'playing' });
    h.connection.setGroup({ ...GROUP, playbackState: 'playing' });
    h.connection.setGroup({ ...GROUP, playbackState: 'playing', name: 'Kitchen and hall' });
    const other = crypto.randomBytes(32).toString('base64url');
    h.connection.setGroup({ id: other, name: 'Alone', playbackState: 'stopped', somethingElse: 1 });
    assert.deepEqual(h.take(), [
      { type: 'group/update', payload: { playback_state: 'playing', group_id: GROUP.id, group_name: 'Kitchen' } },
      { type: 'group/update', payload: { playback_state: 'playing', group_id: GROUP.id, group_name: 'Kitchen and hall' } },
      { type: 'group/update', payload: { playback_state: 'stopped', group_id: other, group_name: 'Alone' } },
    ]);
    assert.equal(h.connection.snapshot().group, other);
  });

  test('a stream: stream/start, chunks stamped with the lead in hand, stream/clear, stream/end', () => {
    const h = speaker();
    h.connection.setPlayback(true);
    h.take();
    assert.equal(h.connection.streamStart(FLAC_STREAM), true);
    const [start] = h.take();
    assert.deepEqual(start, { type: 'stream/start', payload: { server_transmitted: h.peek(), player: FLAC_STREAM } });
    assert.equal(h.connection.streaming, true);

    const audio = crypto.randomBytes(4096);
    const timestamp = h.peek() + 250_000;
    assert.equal(h.connection.sendAudio(timestamp, audio), true);
    const [chunk] = h.take();
    assert.equal(chunk.binary, wire.TYPE_PLAYER_AUDIO);
    const decoded = wire.decodeAudioChunk(chunk.body);
    assert.equal(decoded.timestampUs, timestamp);
    assert.equal(decoded.sendAheadUs, 250_000 - 1, 'the clock was read once more, right before the chunk was encrypted');
    assert.ok(decoded.audio.equals(audio));
    assert.equal(h.sent.length, 0);

    // A chunk whose time has passed says so: send_ahead is zero, never negative.
    h.connection.sendAudio(h.peek() - 5000, audio);
    assert.equal(wire.decodeAudioChunk(h.take()[0].body).sendAheadUs, 0);

    assert.equal(h.connection.streamClear(), true);
    assert.deepEqual(h.take(), [{ type: 'stream/clear', payload: { server_transmitted: h.peek(), roles: ['player'] } }]);
    assert.equal(h.connection.streaming, true, 'a clear does not end the stream');
    assert.equal(h.connection.streamStart({ codec: 'pcm', sample_rate: 44100, channels: 2, bit_depth: 16 }), true, 'another format on the same stream');
    assert.equal(h.take()[0].payload.player.codec, 'pcm');
    assert.equal(h.connection.streamEnd(), true);
    assert.deepEqual(h.take(), [{ type: 'stream/end', payload: { roles: ['player'] } }]);
    assert.equal(h.connection.streaming, false);
    assert.equal(h.connection.snapshot().messages.audioOut, 2);
    assert.equal(h.dropped, false);
  });

  test('a chunk too large for one message goes out in fragments and arrives whole', () => {
    const h = speaker();
    h.connection.setPlayback(true);
    h.connection.streamStart(FLAC_STREAM);
    h.take();
    const audio = crypto.randomBytes(150_000);
    assert.equal(h.connection.sendAudio(5_000_000, audio), true);
    assert.ok(h.sent.length > 1);
    const whole = h.take().filter((message) => message !== null);
    assert.equal(whole.length, 1);
    assert.ok(wire.decodeAudioChunk(whole[0].body).audio.equals(audio));
  });

  test('nothing of a stream is sent out of place', () => {
    // Before its state, before playback is declared, and while it is in use by something else: no stream/start.
    const silent = speaker({}, null);
    silent.connection.setPlayback(true);
    silent.take();
    assert.equal(silent.connection.streamStart(FLAC_STREAM), false, 'its player role has not reported its state');
    const undeclared = speaker();
    assert.equal(undeclared.connection.streamStart(FLAC_STREAM), false, 'playback is not declared');
    const busy = speaker({}, playerState({}, { available: false }));
    busy.connection.setPlayback(true);
    busy.take();
    assert.equal(busy.connection.streamStart(FLAC_STREAM), false, 'its latest state says it is not available');
    for (const h of [silent, undeclared, busy]) {
      // And with no stream there is nothing to clear, to end, or to send audio in.
      assert.equal(h.connection.sendAudio(5_000_000, Buffer.alloc(16)), false);
      assert.equal(h.connection.streamClear(), false);
      assert.equal(h.connection.streamEnd(), false);
      assert.deepEqual(h.take(), []);
      assert.equal(h.connection.streaming, false);
    }
  });

  test('dropping playback ends a stream that is still running, first', () => {
    const h = speaker();
    h.connection.setPlayback(true);
    h.connection.streamStart(FLAC_STREAM);
    h.take();
    h.connection.setPlayback(false);
    assert.deepEqual(h.take(), [
      { type: 'stream/end', payload: { roles: ['player'] } },
      { type: 'server/activate', payload: { activities: [] } },
    ]);
    assert.equal(h.connection.streaming, false);
  });

  test('a command for its player role is sent only if its latest state lists it', () => {
    const h = speaker({}, null);
    assert.equal(h.connection.setVolume(30), false, 'never before its first state');
    h.send('client/state', playerState());
    assert.equal(h.connection.setVolume(30), true);
    assert.equal(h.connection.setMute(true), true);
    assert.deepEqual(h.take(), [
      { type: 'server/command', payload: { player: { command: 'volume', volume: 30 } } },
      { type: 'server/command', payload: { player: { command: 'mute', mute: true } } },
    ]);
    h.send('client/state', playerState({ supported_commands: ['mute'] }));
    assert.equal(h.connection.setVolume(40), false, 'a volume it reports but does not let us set');
    assert.equal(h.connection.setMute(false), true);
    assert.deepEqual(h.take(), [{ type: 'server/command', payload: { player: { command: 'mute', mute: false } } }]);
  });

  test('client/leave is passed on, each time it is sent', () => {
    const h = speaker();
    h.send('client/leave', {});
    h.send('client/leave', {});
    assert.deepEqual(h.events.filter((event) => event === 'leave'), ['leave', 'leave']);
    assert.equal(h.dropped, false);
  });

  test('once it is closing nothing more is said to it', () => {
    for (const end of [(h) => h.connection.close('the test says so', 1001), (h) => h.connection.closed()]) {
      const h = speaker();
      h.connection.setPlayback(true);
      h.connection.streamStart(FLAC_STREAM);
      h.take();
      end(h);
      assert.equal(h.connection.open, false);
      assert.equal(h.connection.ready(), false);
      assert.equal(h.connection.sendAudio(5_000_000, Buffer.alloc(16)), false);
      assert.equal(h.connection.streamClear(), false);
      assert.equal(h.connection.setPlayback(false), false);
      assert.equal(h.connection.setVolume(10), false);
      h.connection.setGroup({ ...GROUP, playbackState: 'playing' });
      h.connection.streamEnd();
      assert.equal(h.connection.streaming, false);
      assert.deepEqual(h.sent, [], 'not even the end of its stream: the socket is going');
    }
    // When its socket has closed, nothing is declared on it and no stream runs on it, whoever asks and whenever.
    const gone = speaker();
    gone.connection.setPlayback(true);
    gone.connection.streamStart(FLAC_STREAM);
    assert.deepEqual([gone.connection.streaming, gone.connection.snapshot().playback, gone.connection.snapshot().streaming], [true, true, true]);
    gone.connection.closed();
    assert.deepEqual([gone.connection.streaming, gone.connection.snapshot().playback, gone.connection.snapshot().streaming], [false, false, false]);
  });

  test('a client that is available but whose player has reported nothing is not ready for a stream', () => {
    const h = speaker({}, null);
    h.send('client/state', { available: true });
    assert.equal(h.connection.available, true);
    assert.equal(h.connection.player(), null);
    assert.equal(h.connection.setPlayback(true), true);
    h.take();
    assert.equal(h.connection.ready(), false, 'the spec\'s third condition: its role has to have said what state it is in');
    assert.equal(h.connection.streamStart(FLAC_STREAM), false);
    assert.deepEqual(h.take(), [], 'no stream/start');
    h.send('client/state', playerState());
    assert.equal(h.connection.ready(), true);
    assert.equal(h.connection.streamStart(FLAC_STREAM), true);
  });

  test('how much its socket holds unsent is what the socket says, and nothing when it cannot say', () => {
    const mute = speaker();
    assert.equal(mute.connection.buffered(), 0);
    assert.equal(mute.connection.snapshot().unsentBytes, null, 'shown as not known, which is not the same as nothing');
    let waiting = 4096;
    const h = speaker({ buffered: () => waiting });
    assert.equal(h.connection.buffered(), 4096);
    assert.equal(h.connection.snapshot().unsentBytes, 4096);
    waiting = 0;
    assert.equal(h.connection.buffered(), 0);
    assert.equal(h.connection.snapshot().unsentBytes, 0);
  });
});

describe('multiroom connection: the controller and metadata roles', () => {
  const ALL = ['player@v1', 'controller@v1', 'metadata@v1'];
  const hello = (roles = ALL, extra = {}) => playerHello({ supported_roles: roles, ...extra });
  /** A remote: it commands and shows, and plays nothing. */
  const remoteHello = (roles = ['controller@v1', 'metadata@v1']) => {
    const { 'player@v1_support': _support, ...rest } = playerHello({ supported_roles: roles });
    return rest;
  };
  // What a client is told when nobody has said anything of its group runs once the work in hand is done.
  const settled = () => new Promise((resolve) => { setImmediate(resolve); });
  const controls = (extra = {}) => ({ commands: ['play', 'pause', 'next', 'volume', 'mute', 'seek'], volume: 40, muted: false, repeat: 'off', shuffle: false, seekMaxMs: 200000, ...extra });
  const track = (title = 'One') => ({ title, artist: 'Someone', album: 'Something', durationMs: 200000 });
  const resting = (title, positionMs = 0) => ({ now: { track: track(title), positionMs, playing: false }, later: null });
  /** Active, with both roles, and told what its group's state is. Returns the harness, and the commands that were passed on. */
  function commander(state = controls()) {
    const commands = [];
    const h = open({ onCommand: (connection, command) => commands.push([connection.id, command]) });
    h.activate(hello());
    h.connection.setServerState({ controller: state });
    h.take();
    return { h, commands };
  }

  test('a client that lists them has them, in its own order, and nothing is noted as missing', () => {
    const h = open();
    const { activate } = h.activate(hello(['metadata@v1', 'player@v1', 'controller@v1']));
    assert.deepEqual(activate.payload.active_roles, ['metadata@v1', 'player@v1', 'controller@v1']);
    assert.deepEqual(h.connection.snapshot().roles, ['metadata@v1', 'player@v1', 'controller@v1']);
    assert.equal(h.logs.some((l) => l.includes('asks for roles this server does not have')), false);
    assert.equal(h.connection.isController, true);
    assert.equal(h.connection.showsMetadata, true);
    assert.equal(h.connection.isPlayer, true);
  });

  test('a speaker that lists neither has neither', () => {
    const h = open();
    h.activate();
    assert.equal(h.connection.isController, false);
    assert.equal(h.connection.showsMetadata, false);
  });

  test('one version of each: a later one is noted, and the one this server has is taken', () => {
    const h = open();
    const { activate } = h.activate(hello(['controller@v2', 'controller@v1', 'metadata@v1', 'metadata@v1', 'player@v1']));
    assert.deepEqual(activate.payload.active_roles, ['controller@v1', 'metadata@v1', 'player@v1']);
    assert.match(h.logs.join('\n'), /asks for roles this server does not have: "controller@v2"$/m);
  });

  test('a remote: a client with no player role can command and show all the same', () => {
    const h = open();
    const { activate } = h.activate(remoteHello());
    assert.deepEqual(activate.payload, { activities: [], active_roles: ['controller@v1', 'metadata@v1'] });
    assert.equal(h.connection.isPlayer, false);
    assert.equal(h.connection.isController, true);
    assert.equal(h.connection.setPlayback(true), true, 'the connection may play, though this client has nothing to play with');
  });

  test('a client that is left idle has no roles, these two included, and is told nothing', async () => {
    const h = open({ approved: false });
    assert.deepEqual(h.activate(hello()).activate.payload.active_roles, []);
    assert.equal(h.connection.isController, false);
    assert.equal(h.connection.setServerState({ controller: controls(), metadata: resting('One') }), true);
    await settled();
    assert.deepEqual(h.take(), []);
  });

  test('nobody having said anything of its group, it is told promptly what holds of none: nothing to command, nothing on', async () => {
    const h = open();
    h.activate(hello());
    assert.deepEqual(h.sent, [], 'not before whoever knows its group has had the chance to say');
    await settled();
    const before = h.peek();
    const told = h.take();
    assert.equal(told.length, 1, 'one message for both roles');
    assert.equal(told[0].type, 'server/state');
    assert.deepEqual(told[0].payload.controller, { supported_commands: [], volume: 100, muted: false, repeat: 'off', shuffle: false });
    assert.deepEqual(Object.keys(told[0].payload.metadata), ['timestamp']);
    assert.ok(told[0].payload.metadata.timestamp <= before, 'stamped with a moment that has passed');
    await settled();
    assert.deepEqual(h.take(), [], 'once');
  });

  test('whoever knows its group says so first, and that is all it is told', async () => {
    const h = open();
    h.activate(hello());
    const at = h.peek();
    assert.equal(h.connection.setServerState({ controller: controls(), metadata: resting('One', 3000), at }), true);
    assert.deepEqual(h.take(), [{
      type: 'server/state',
      payload: {
        controller: { supported_commands: ['play', 'pause', 'next', 'volume', 'mute', 'seek'], volume: 40, muted: false, repeat: 'off', shuffle: false, seek_max_ms: 200000 },
        // (A state that rests is stamped a moment before the moment it was told for: roles/metadata.js.)
        metadata: { timestamp: at - SETTLE_US, title: 'One', artist: 'Someone', album: 'Something', progress: { track_progress: 3000, track_duration: 200000, playback_speed: 0 } },
      },
    }]);
    await settled();
    assert.deepEqual(h.take(), [], 'what holds of no group is not said after what holds of its own');
  });

  test('told of one role only, it is told what holds of none for the other', async () => {
    const h = open();
    h.activate(hello());
    h.connection.setServerState({ controller: controls() });
    assert.deepEqual(Object.keys(h.take()[0].payload), ['controller']);
    await settled();
    const [rest, ...more] = h.take();
    assert.deepEqual(more, []);
    assert.deepEqual(Object.keys(rest.payload), ['metadata']);
    assert.deepEqual(Object.keys(rest.payload.metadata), ['timestamp']);
  });

  test('each role is told what is its own, and a client with neither is told nothing', async () => {
    const onlyController = open();
    onlyController.activate(hello(['player@v1', 'controller@v1']));
    onlyController.connection.setServerState({ controller: controls(), metadata: resting('One') });
    assert.deepEqual(Object.keys(onlyController.take()[0].payload), ['controller']);

    const onlyMetadata = open();
    onlyMetadata.activate(hello(['player@v1', 'metadata@v1']));
    onlyMetadata.connection.setServerState({ controller: controls(), metadata: resting('One') });
    assert.deepEqual(Object.keys(onlyMetadata.take()[0].payload), ['metadata']);

    const neither = open();
    neither.activate();
    assert.equal(neither.connection.setServerState({ controller: controls(), metadata: resting('One') }), true);
    await settled();
    assert.deepEqual(neither.take(), []);
    for (const h of [onlyController, onlyMetadata]) {
      await settled();
      assert.deepEqual(h.take(), [], 'and nothing of a role it does not have afterwards either');
    }
  });

  test('it is sent only what it does not hold already', () => {
    const h = open();
    h.activate(hello());
    h.connection.setServerState({ controller: controls(), metadata: resting('One') });
    h.take();
    h.connection.setServerState({ controller: controls(), metadata: resting('One') });
    h.connection.setServerState({ controller: controls({ commands: ['seek', 'mute', 'volume', 'next', 'pause', 'play'] }), metadata: resting('One') });
    assert.deepEqual(h.take(), [], 'the same again, and the same in another order');

    h.connection.setServerState({ controller: controls({ volume: 41 }), metadata: resting('One') });
    const [volume] = h.take();
    assert.deepEqual(Object.keys(volume.payload), ['controller'], 'the role whose state changed, whole, and not the other');
    assert.equal(volume.payload.controller.volume, 41);
    assert.equal(volume.payload.controller.seek_max_ms, 200000);

    h.connection.setServerState({ controller: controls({ volume: 41 }), metadata: resting('Two') });
    const [title] = h.take();
    assert.deepEqual(Object.keys(title.payload), ['metadata']);
    assert.equal(title.payload.metadata.title, 'Two');

    h.connection.setServerState({ controller: null, metadata: null });
    h.connection.setServerState({});
    h.connection.setServerState();
    assert.deepEqual(h.take(), [], 'null leaves a role as it was');
  });

  test('what holds now and what is to follow are two messages, in that order', () => {
    const h = open();
    h.activate(hello(['player@v1', 'metadata@v1']));
    const at = h.peek();
    h.connection.setServerState({
      metadata: { now: { track: track('One'), positionMs: 0, playing: false }, later: { track: track('One'), positionMs: 0, playing: true, timestampUs: at + 400000 } },
      at,
    });
    const sent = h.take();
    assert.deepEqual(sent.map((m) => m.type), ['server/state', 'server/state']);
    assert.deepEqual(sent.map((m) => Object.keys(m.payload)), [['metadata'], ['metadata']]);
    assert.deepEqual(sent.map((m) => m.payload.metadata.timestamp), [at - SETTLE_US, at + 400000]);
    assert.deepEqual(sent.map((m) => m.payload.metadata.progress.playback_speed), [0, 1000]);
  });

  test('with no moment given, "now" is the moment it is told', () => {
    const h = open();
    h.activate(hello(['player@v1', 'metadata@v1']));
    const before = h.peek();
    h.connection.setServerState({ metadata: resting('One') });
    const stamp = h.take()[0].payload.metadata.timestamp;
    assert.ok(stamp > before - SETTLE_US && stamp <= h.peek() - SETTLE_US, 'the moment it was told, less the moment a state that rests is stamped back by');
  });

  test('nothing is said before the first server/activate, whoever asks', () => {
    let early = null;
    let connection = null;
    const h = open({
      joinGroup: (joining) => {
        connection = joining;
        early = joining.setServerState({ controller: controls(), metadata: resting('One') });
        return GROUP;
      },
    });
    const { activate, group } = h.activate(hello());
    assert.equal(early, false);
    assert.equal(activate.type, 'server/activate');
    assert.equal(group.type, 'group/update');
    assert.deepEqual(h.sent, [], 'and what was asked too early was not kept for later');
    assert.equal(connection.setServerState({ controller: controls() }), true, 'from then on it may be');
  });

  test('nothing is said to a connection that is closing or has closed', async () => {
    const closing = open();
    closing.activate(hello());
    closing.connection.close('the engine is stopping', 1001);
    assert.equal(closing.connection.setServerState({ controller: controls(), metadata: resting('One') }), false);
    await settled();
    assert.deepEqual(closing.take(), []);

    const gone = open();
    gone.activate(hello());
    gone.connection.closed();
    assert.equal(gone.connection.setServerState({ controller: controls() }), false);
    await settled();
    assert.deepEqual(gone.take(), [], 'not what holds of no group either: it went before that could be said');
  });

  test('a state that cannot be one is a mistake of whoever made it: it is thrown back, and nothing is sent', () => {
    const h = open();
    h.activate(hello());
    assert.throws(() => h.connection.setServerState({ controller: controls({ repeat: 'twice' }) }), TypeError);
    assert.throws(() => h.connection.setServerState({ metadata: { now: { track: track(), positionMs: 0, playing: true, timestampUs: h.peek() + 5_000_000 }, later: null } }), TypeError);
    assert.deepEqual(h.take(), []);
    assert.equal(h.dropped, false);
  });

  test('nothing is counted as sent that was not: one role\'s state that cannot be made takes the other\'s with it, and both are said the next time', async () => {
    const commands = [];
    const h = open({ onCommand: (_connection, command) => commands.push(command) });
    h.activate(hello());
    const future = { now: { track: track(), positionMs: 0, playing: true, timestampUs: h.peek() + 5_000_000 }, later: null };
    // A good controller state together with a metadata state that cannot be one: neither goes out.
    assert.throws(() => h.connection.setServerState({ controller: controls(), metadata: future }), TypeError);
    assert.deepEqual(h.take(), []);
    // So the commands of that controller state were never offered: one of them is not passed on.
    h.send('client/command', { controller: { command: 'play' } });
    assert.deepEqual(commands, []);
    // And the same controller state, said again, is sent: it was not counted as held.
    h.connection.setServerState({ controller: controls() });
    assert.deepEqual(h.take().map((m) => Object.keys(m.payload)), [['controller']]);
    h.send('client/command', { controller: { command: 'play' } });
    assert.deepEqual(commands, [{ command: 'play' }]);
    // The other way round: a controller state that cannot be one keeps a good metadata state back with it.
    assert.throws(() => h.connection.setServerState({ controller: controls({ volume: 150 }), metadata: resting('One') }), TypeError);
    assert.deepEqual(h.take(), []);
    h.connection.setServerState({ metadata: resting('One') });
    assert.deepEqual(h.take().map((m) => Object.keys(m.payload)), [['metadata']], 'the metadata state was not counted as held either');
    await settled();
    assert.deepEqual(h.take(), [], 'and nothing of no group is said over what was said');
  });

  test('a client\'s state may hold what it likes for a role that has nothing to say there: it is not read', () => {
    const h = open();
    h.activate(hello());
    // (A field named for nothing at all, too: the two roles have no name for an object in client/state.)
    h.send('client/state', playerState({}, { controller: { command: 'play' }, metadata: 'what?', null: { volume: 300 }, undefined: 5 }));
    assert.equal(h.dropped, false);
    assert.deepEqual(h.events.filter((event) => event === 'state'), ['state']);
    assert.equal(h.connection.player().state.volume, 60, 'and what its player says of itself is taken as ever');
    assert.equal(h.logs.some((line) => line.startsWith('error')), false);
  });

  test('a command it was offered is passed on, with what it holds', () => {
    const { h, commands } = commander();
    h.send('client/command', { controller: { command: 'play' } });
    h.send('client/command', { controller: { command: 'volume', volume: 55 } });
    h.send('client/command', { controller: { command: 'mute', mute: true } });
    h.send('client/command', { controller: { command: 'seek', position_ms: 61000 } });
    assert.deepEqual(commands, [
      [h.connection.id, { command: 'play' }],
      [h.connection.id, { command: 'volume', volume: 55 }],
      [h.connection.id, { command: 'mute', mute: true }],
      [h.connection.id, { command: 'seek', positionMs: 61000 }],
    ]);
    assert.equal(h.connection.snapshot().messages.commands, 4);
    assert.deepEqual(h.take(), [], 'a command has no answer');
    assert.equal(h.dropped, false);
  });

  test('a command it was not offered is ignored, and the connection carries on', () => {
    const { h, commands } = commander();
    h.send('client/command', { controller: { command: 'stop' } });            // the spec's, and not offered here
    h.send('client/command', { controller: { command: 'switch' } });
    h.send('client/command', { controller: { command: 'seek_relative', offset_ms: 5000 } });
    h.send('client/command', { controller: { command: 'dance' } });           // not the spec's at all
    h.send('client/command', {});                                            // nothing for any role
    h.send('client/command', { _acme_light: { command: 'on' } });             // an application's own
    assert.deepEqual(commands, []);
    assert.equal(h.connection.snapshot().messages.commands, 0);
    assert.equal(h.dropped, false);
    h.send('client/command', { controller: { command: 'next' } });
    assert.equal(commands.length, 1, 'still listening');
    assert.match(h.logs.join('\n'), /debug: speaker #\d+: a controller command it was not offered \(stop\); ignored/);
  });

  test('before it has been told any state it has been offered nothing', () => {
    const commands = [];
    const h = open({ onCommand: (_connection, command) => commands.push(command) });
    h.activate(hello());
    h.send('client/command', { controller: { command: 'play' } });
    assert.deepEqual(commands, []);
    assert.equal(h.dropped, false);
  });

  test('a command that was taken back while it was on its way is ignored; one that was added is taken', () => {
    const { h, commands } = commander();
    h.connection.setServerState({ controller: controls({ commands: ['pause', 'stop'] }) });
    h.send('client/command', { controller: { command: 'play' } });
    h.send('client/command', { controller: { command: 'seek', position_ms: 5 } });
    assert.deepEqual(commands, []);
    h.send('client/command', { controller: { command: 'stop' } });
    assert.deepEqual(commands.map(([, command]) => command), [{ command: 'stop' }]);
  });

  test('a volume and a mute nobody can set, and a seek with nowhere to go, are not offered whatever the state listed', () => {
    const { h, commands } = commander(controls({ volume: null, muted: null, seekMaxMs: null }));
    h.send('client/command', { controller: { command: 'volume', volume: 50 } });
    h.send('client/command', { controller: { command: 'mute', mute: true } });
    h.send('client/command', { controller: { command: 'seek', position_ms: 0 } });
    assert.deepEqual(commands, []);
    h.send('client/command', { controller: { command: 'pause' } });
    assert.equal(commands.length, 1);
  });

  for (const [what, controller] of [
    ['a volume of 300', { command: 'volume', volume: 300 }],
    ['a volume command with no volume', { command: 'volume' }],
    ['a mute that is not yes or no', { command: 'mute', mute: 'yes' }],
    ['a seek to no place', { command: 'seek' }],
    ['a relative seek of half a millisecond', { command: 'seek_relative', offset_ms: 0.5 }],
    ['a command that is not a word', { command: 7 }],
    ['a controller object that is not one', 'play'],
    ['a controller object that is a list', [{ command: 'play' }]],
    ['a controller object that is null', null],
  ]) {
    test(`${what} is a protocol error, whether or not the command is offered: the connection closes without a word`, () => {
      const offeredAll = commander(controls({ commands: ['play', 'volume', 'mute', 'seek', 'seek_relative'] }));
      offeredAll.h.send('client/command', { controller });
      assert.equal(offeredAll.h.dropped, true);
      assert.deepEqual(offeredAll.h.take(), []);
      assert.deepEqual(offeredAll.commands, []);

      const offeredNone = commander(controls({ commands: [] }));
      offeredNone.h.send('client/command', { controller });
      assert.equal(offeredNone.h.dropped, true);
      assert.deepEqual(offeredNone.commands, []);
    });
  }

  test('a client without the controller role may put what it likes in client/command: it is not read', () => {
    const commands = [];
    const h = open({ onCommand: (_connection, command) => commands.push(command) });
    h.activate(hello(['player@v1', 'metadata@v1']));
    h.connection.setServerState({ controller: controls() });   // offered to nobody: it has no such role
    h.take();
    h.send('client/command', { controller: { command: 'play' } });
    h.send('client/command', { controller: { command: 'volume', volume: 300 } });
    h.send('client/command', { controller: 'nonsense' });
    assert.equal(h.dropped, false);
    assert.deepEqual(commands, []);
    h.send('client/time', { client_transmitted: 1 });
    assert.equal(h.take()[0].type, 'server/time', 'still answering');
  });

  test('a command before client/hello is out of place, like anything else there', () => {
    const h = open();
    h.handshake();
    h.send('client/command', { controller: { command: 'play' } });
    assert.equal(h.dropped, true);
  });

  test('the roles and the count of commands are in what the engine reports of a speaker', () => {
    const { h } = commander();
    h.send('client/command', { controller: { command: 'play' } });
    const snapshot = h.connection.snapshot();
    assert.deepEqual(snapshot.roles, ALL);
    assert.equal(snapshot.messages.commands, 1);
    assert.deepEqual(snapshot.ready, [], 'ready is about what a client has reported of itself: these two roles report nothing');
  });
});
