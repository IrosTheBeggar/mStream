/**
 * src/multiroom/connection.js: one Sendspin client on the server's side, from
 * its first message to a known, clock-synced speaker. Driven here by a client
 * in the same process (test/helpers/multiroom-client.mjs), with no socket.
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
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createConnection, MAX_HELLO_BYTES, MAX_HELLO_DEPTH, MAX_CLIENT_MESSAGE_BYTES, GOODBYE_REASONS, HANDSHAKE_TIMEOUT_MS } from '../../src/multiroom/connection.js';
import { generateKeypair } from '../../src/multiroom/noise.js';
import * as wire from '../../src/multiroom/wire.js';
import { createClientProtocol, playerHello, playerState, SUITES } from '../helpers/multiroom-client.mjs';

const SERVER = generateKeypair();
const SERVER_ID = SERVER.publicKey.toString('base64url');
const GROUP = { id: crypto.randomBytes(32).toString('base64url'), name: 'Kitchen', playbackState: 'stopped' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A connection and a client in one process. Everything the server sends lands
// in `sent`; the helpers hand the client's messages straight to receive().
function open({ client: clientOptions = {}, ...connectionOptions } = {}) {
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
    },
    identity: SERVER, serverName: 'Test server', clock,
    log: (level, message) => logs.push(`${level}: ${message}`),
    user: 'paul', approved: true, joinGroup: () => GROUP,
    onActive: () => events.push('active'), onState: () => events.push('state'), onClosed: () => events.push('closed'),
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
    const { activate } = h.activate(playerHello({ supported_roles: ['player@v2', 'metadata@v1', 'player@v1', 'controller@v1', '_acme_light@v1'] }));
    assert.deepEqual(activate.payload.active_roles, ['player@v1']);
    const asked = h.logs.find((l) => l.includes('asks for roles this server does not have'));
    assert.match(asked, /"player@v2", "metadata@v1", "controller@v1"$/, 'a role of its own (leading underscore) says nothing about this server being behind');
    assert.deepEqual(h.connection.snapshot().listedRoles, ['player@v2', 'metadata@v1', 'player@v1', 'controller@v1', '_acme_light@v1']);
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
