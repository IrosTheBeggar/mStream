/**
 * src/api/multiroom.js: the /sendspin relay of the main server, between a
 * real client on one side and the real engine listener on the other
 * (src/multiroom/listener.js), all on loopback. Where a test has to see what
 * the relay sends the engine, the engine is a stand-in of the test's own.
 *
 * What these pin:
 *
 *   - who gets in: a logged-in account, or anyone when the server has no
 *     accounts. A group's guest, a shared-playlist link, a federation guest
 *     and a federation key are refused, as are tokens that do not verify, and
 *     a token of the Jukebox this server used to have
 *   - the engine is told the account by the relay, whatever script its name is
 *     in; nothing a client puts in its own headers reaches the engine
 *   - whole messages pass both ways as the kind they were sent as: a client
 *     gets through the handshake, activation, clock requests and state
 *   - what a client says before the engine leg is open is held, in order, up
 *     to a limit in messages and in bytes
 *   - when either side goes, the other is closed; when the engine cannot be
 *     had, the client is told to come back
 *   - limits per account and overall, on the size of a message on both legs,
 *     and on how long the engine may take to answer
 *   - the heartbeat: only an answer to the relay's own ping counts, and the
 *     login is looked at again at every beat
 *   - what a speaker can cost the server: a refused upgrade keeps no socket, a
 *     speaker may send only so much, one that stops reading is cut off, and
 *     nothing that goes wrong on the way is left unhandled
 *   - while multiroom is off the endpoint does not exist; the relay touches
 *     no upgrade for another address, and on the server's listener, where
 *     it is the only one there is, such an upgrade is answered 404
 *
 * The heartbeat is driven by the tests (`beat()`), not by a timer: a test that
 * waits for a timer to fire fails on a machine that is busy for a moment.
 */

import { describe, test, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { Writable } from 'node:stream';
import jwt from 'jsonwebtoken';
import winston from 'winston';
import { WebSocket, WebSocketServer } from 'ws';
import { createRelay, setup, stop, status, MAX_PER_USER, MAX_CONNECTIONS, MAX_PENDING_MESSAGES, MAX_PENDING_BYTES, PING_INTERVAL_MS } from '../../src/api/multiroom.js';
import { startListener } from '../../src/multiroom/listener.js';
import { MAX_MESSAGE_BYTES } from '../../src/multiroom/relay-protocol.js';
import { generateKeypair } from '../../src/multiroom/noise.js';
import { createClock } from '../../src/multiroom/clock.js';
import { connectClient, playerState, within } from '../helpers/multiroom-client.mjs';

const SECRET = 'the-server-secret';
const IDENTITY = generateKeypair();
// How long a whole describe block may take. A wait that never ends then fails
// the block, instead of holding the run until CI gives up on the job.
const BLOCK = { timeout: 120000 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, what, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) { return value; }
    if (Date.now() > end) { assert.fail(`${what}: still waiting after ${ms} ms`); }
    await sleep(10);
  }
}

// What the relay logs, for the tests that read it.
const logs = [];
before(() => {
  winston.configure({
    transports: [new winston.transports.Stream({
      stream: new Writable({ write(chunk, _encoding, done) { logs.push(String(chunk).trim()); done(); } }),
      level: 'debug',
      format: winston.format.printf((info) => `${info.level}: ${info.message}`),
    })],
  });
});

const open = [];
afterEach(async () => {
  for (const item of open.splice(0).reverse()) { await item.close(); }
  logs.length = 0;
});

const listenOn = (server) => new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve(server.address().port)); });

/**
 * A server with the relay on it, and behind the relay the engine's listener.
 *   users        the accounts the server has ([] is a server with none)
 *   relay        options for createRelay, over the defaults below
 *   manualBeat   the heartbeat happens when the test calls beat(), and only then
 */
async function rig({ users = ['paul', 'anna'], relay: relayOptions = {}, enabled = true, manualBeat = false } = {}) {
  const state = { users, enabled };
  const listener = await startListener({ identity: IDENTITY, serverName: 'Test server', clock: createClock() });
  let heartbeat = null;
  const relay = createRelay({
    enabled: () => state.enabled,
    target: () => Promise.resolve({ host: '127.0.0.1', port: listener.port, secret: listener.secret }),
    secret: () => SECRET,
    hasUsers: () => state.users.length > 0,
    findUser: (username) => (state.users.includes(username) ? { username } : undefined),
    looksLikeGuestToken: (token_) => jwt.decode(token_)?.federationGuest === true,
    ...(manualBeat ? { every: (fn) => { heartbeat = fn; return () => { heartbeat = null; }; } } : {}),
    ...relayOptions,
  });
  const untouched = [];
  const server = http.createServer((req, res) => { res.writeHead(200); res.end('the web app'); });
  server.on('upgrade', (req, socket, head) => {
    if (!relay.handleUpgrade(req, socket, head)) { untouched.push(req.url); socket.destroy(); }
  });
  const port = await listenOn(server);
  open.push({ close: async () => { relay.closeAll(); await listener.close(); server.closeAllConnections(); await new Promise((r) => server.close(r)); } });

  const url = (query = '') => `ws://127.0.0.1:${port}/sendspin${query}`;
  const connect = async (query, clientOptions = {}) => {
    const client = await connectClient(url(query), clientOptions);
    open.push({ close: () => client.ws.terminate() });
    return client;
  };
  // One heartbeat, now. The relay starts its heartbeat with its first speaker.
  const beat = () => { assert.ok(heartbeat, 'the relay has a heartbeat running'); heartbeat(); };
  return { relay, listener, state, url, connect, untouched, port, server, beat };
}

/**
 * An engine of the test's own, for the tests that have to see what the relay
 * sends it: it takes every connection and notes the upgrade request and each
 * message. `answer: false` is an engine that never answers an upgrade at all;
 * `greet` is something to send each connection the moment it opens.
 */
async function stubEngine({ answer = true, greet = null } = {}) {
  const seen = { upgrades: [], messages: [], closes: 0 };
  const held = [];
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    seen.upgrades.push({ url: req.url, headers: req.headers });
    if (!answer) { held.push(socket); socket.on('error', () => {}); return; }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('message', (data, isBinary) => seen.messages.push({ text: data.toString(), isBinary }));
      ws.on('close', () => { seen.closes += 1; });
      ws.on('error', () => {});
      if (greet !== null) { ws.send(greet, { binary: true }); }
    });
  });
  const port = await listenOn(server);
  open.push({
    close: async () => {
      for (const ws of wss.clients) { ws.terminate(); }
      for (const socket of held) { socket.destroy(); }
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    },
  });
  const secret = 'the-secret-of-a-stand-in-engine';
  return { seen, secret, target: () => Promise.resolve({ host: '127.0.0.1', port, secret }) };
}

/** A plain WebSocket to the relay, open, with its close code as a promise. For what the Sendspin client would not do. */
async function rawSocket(address, options = {}) {
  const ws = new WebSocket(address, { perMessageDeflate: false, ...options });
  open.push({ close: () => ws.terminate() });
  const closed = new Promise((resolve) => ws.on('close', resolve));
  ws.on('error', () => { /* the close that follows is what the test looks at */ });
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('close', () => reject(new Error('the socket closed before it opened'))); });
  return { ws, closed };
}

const token = (claims = { username: 'paul' }, key = SECRET) => jwt.sign(claims, key);
const refused = (promise, status_) => assert.rejects(promise, (err) => err.status === status_, `expected the upgrade to be refused with ${status_}`);
const closedWith = (promise, code) => assert.rejects(promise, (err) => err.code === code, `expected the socket to close with ${code}`);
const closing = (client, what) => within(client.closed, 10000, what);
const connectionsOf = (server) => new Promise((resolve, reject) => { server.getConnections((err, count) => (err ? reject(err) : resolve(count))); });
// An upgrade request on a socket the test keeps open whatever the answer: resolves with { socket, status }.
// (`made` is handed the socket at once, for a test that has to close it even when no answer comes.)
function rawUpgrade(port, path, made = () => {}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ port, host: '127.0.0.1', allowHalfOpen: true });
    made(socket);
    let answer = '';
    socket.on('error', reject);
    socket.on('data', (chunk) => {
      answer += chunk;
      const status_ = /^HTTP\/1\.1 (\d{3})/.exec(answer);
      if (status_ && answer.includes('\r\n\r\n')) { resolve({ socket, status: Number(status_[1]) }); }
    });
    socket.on('connect', () => {
      socket.write([`GET ${path} HTTP/1.1`, 'Host: localhost', 'Connection: Upgrade', 'Upgrade: websocket', 'Sec-WebSocket-Version: 13', 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', '', ''].join('\r\n'));
    });
  });
}

describe('multiroom relay: who gets in', BLOCK, () => {
  test('a logged-in account gets through to the engine, which knows who it is', async () => {
    const { connect, listener, relay } = await rig();
    const client = await connect(`?token=${token()}`);
    const { activate } = await client.activate();
    assert.deepEqual(activate.active_roles, ['player@v1'], 'coming through the relay is the approval to play to it');
    assert.equal(listener.snapshot()[0].user, 'paul');
    assert.deepEqual(relay.status(), { open: 1, byUser: { paul: 1 }, unanswered: 0 });
  });

  test('an account name in any script reaches the engine as it is, and nothing in it is taken for an escape', async () => {
    // Cyrillic, a percent sign followed by two hex digits, and two CJK characters:
    // none of it fits in a header as it is, and "%41" must not arrive as "A".
    const name = `${String.fromCharCode(0x417, 0x43e, 0x44f)} 100%41 ${String.fromCharCode(0x65e5, 0x672c)}`;
    const { connect, listener } = await rig({ users: [name] });
    const client = await connect(`?token=${token({ username: name })}&group=${encodeURIComponent(`${name}/1`)}`);
    await client.activate();
    const [speaker] = listener.snapshot();
    assert.equal(speaker.user, name);
    assert.equal(speaker.requestedGroup, `${name}/1`);
  });

  for (const [what, query] of [
    ['no token', ''],
    ['a token that is not one', '?token=not-a-jwt'],
    ['a token signed with another key', `?token=${token({ username: 'paul' }, 'some other secret')}`],
    ['an expired token', `?token=${jwt.sign({ username: 'paul' }, SECRET, { expiresIn: -10 })}`],
    // What the Jukebox handed whoever had a session's code. It names an account, and is nobody's login.
    ['a token of the removed Jukebox', `?token=${token({ username: 'paul', jukebox: true })}`],
    ['a token that carries the Jukebox\'s mark in any form', `?token=${token({ username: 'paul', jukebox: false })}`],
    // A guest of a group controls it and is no speaker in it. Its token names no account; one that
    // carried a guest's claim AND an account's name would be a guest's all the same.
    ['a multiroom guest', `?token=${token({ multiroomGuest: true, invite: 'an-invite' })}`],
    ['a multiroom guest whose token names an account as well', `?token=${token({ username: 'paul', multiroomGuest: true, invite: 'an-invite' })}`],
    ['a token that names an invite and an account', `?token=${token({ username: 'paul', invite: 'an-invite' })}`],
    ['a shared-playlist link', `?token=${token({ username: 'paul', shareToken: true, playlistId: 'abc' })}`],
    ['a federation guest', `?token=${token({ federationGuest: true, federationKeyId: 3 })}`],
    ['an account that does not exist', `?token=${token({ username: 'nobody' })}`],
    ['a token that names nobody', `?token=${token({ sub: 'paul' })}`],
  ]) {
    test(`${what} is refused with 401, and the engine never hears of it`, async () => {
      const { url, listener } = await rig();
      await refused(connectClient(url(query)), 401);
      assert.equal(listener.size, 0);
      assert.equal(logs.filter((l) => l.startsWith('warn: [multiroom] relay: refused a speaker from')).length, 1, 'a refused login is logged, as the auth wall logs one');
      if (query.includes('=')) { assert.ok(!logs.join('\n').includes(query.split('=')[1]), 'the token itself is never logged'); }
    });
  }

  test('a token that verifies is still refused when it is a federation guest\'s, whatever the first look at it said', async () => {
    // The check before the no-accounts rule only decodes. This is the one after the signature has been verified.
    const { url, listener } = await rig({ relay: { looksLikeGuestToken: () => false } });
    await refused(connectClient(url(`?token=${token({ username: 'paul', federationGuest: true })}`)), 401);
    assert.equal(listener.size, 0);
    assert.ok(logs.some((l) => /refused a speaker from \S+: a federation guest token/.test(l)));
  });

  test('a server with no accounts takes anyone, as the rest of the server does', async () => {
    const { connect, listener } = await rig({ users: [] });
    const client = await connect('');
    await client.activate();
    assert.equal(listener.snapshot()[0].user, 'mstream-user');
  });

  test('a federation credential is refused even on a server with no accounts', async () => {
    const { url, listener } = await rig({ users: [] });
    await refused(connectClient(url(`?token=${token({ federationGuest: true, federationKeyId: 3 })}`)), 401);
    await refused(connectClient(url(''), { headers: { 'x-federation-key': 'fedk_something' } }), 401);
    assert.equal(listener.size, 0);
  });

  test('the engine is sent the relay\'s own headers and none of the client\'s', async () => {
    const engine = await stubEngine();
    const { url } = await rig({ relay: { target: engine.target } });
    const mine = {
      'x-mstream-user': 'admin', 'x-mstream-relay-secret': 'a guess', 'x-mstream-group': 'elsewhere',
      'x-anything': '1', cookie: 'session=abc', authorization: 'Bearer something', origin: 'http://elsewhere.example',
    };
    await rawSocket(url(`?token=${token({ username: 'anna' })}&group=kitchen`), { headers: mine });
    await until(() => engine.seen.upgrades.length === 1, 'the first connection to reach the engine');
    await rawSocket(url(`?token=${token({ username: 'anna' })}`), { headers: mine });
    await until(() => engine.seen.upgrades.length === 2, 'the second connection to reach the engine');

    const [named, unnamed] = engine.seen.upgrades.map((u) => u.headers);
    assert.equal(named['x-mstream-user'], 'anna', 'the account is the token\'s');
    assert.equal(named['x-mstream-relay-secret'], engine.secret);
    assert.equal(named['x-mstream-group'], 'kitchen', 'the group is the one in the address');
    assert.equal(unnamed['x-mstream-group'], undefined, 'with none in the address there is none, whatever the client\'s own header said');
    for (const headers of [named, unnamed]) {
      for (const name of ['x-anything', 'cookie', 'authorization', 'origin']) { assert.equal(headers[name], undefined, `the client's ${name} stays behind`); }
    }
    assert.deepEqual(engine.seen.upgrades.map((u) => u.url), ['/sendspin', '/sendspin'], 'and so does its address, token included');
  });

  test('a group name longer than 128 characters is not passed on', async () => {
    const { connect, listener } = await rig();
    const fits = await connect(`?token=${token()}&group=${'g'.repeat(128)}`);
    await fits.activate();
    const tooLong = await connect(`?token=${token()}&group=${'g'.repeat(129)}`);
    await tooLong.activate();
    const groups = listener.snapshot().map((s) => s.requestedGroup);
    assert.deepEqual(groups, ['g'.repeat(128), null]);
  });

  test('while multiroom is off the endpoint does not exist', async () => {
    const { url, state, listener } = await rig({ enabled: false });
    await refused(connectClient(url(`?token=${token()}`)), 404);
    state.enabled = true;
    const client = await connectClient(url(`?token=${token()}`));
    open.push({ close: () => client.ws.terminate() });
    assert.equal(listener.size, 1);
  });

  test('an upgrade for any other path is left alone', async () => {
    const { relay, port, untouched } = await rig();
    for (const path of ['/', '/remote?token=x', '/sendspin/x', '/api/v1/sendspin']) {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
      await new Promise((resolve) => { ws.on('error', resolve); ws.on('close', resolve); });
    }
    assert.deepEqual(untouched, ['/', '/remote?token=x', '/sendspin/x', '/api/v1/sendspin']);
    assert.equal(relay.status().open, 0);
  });
});

describe('multiroom relay: passing messages', BLOCK, () => {
  test('a client gets through the handshake, activation, clock requests and state', async () => {
    const { connect, listener } = await rig();
    const client = await connect(`?token=${token()}`);
    await client.activate();
    const replies = await client.timeBurst(8);
    assert.equal(replies.length, 8);
    for (const reply of replies) {
      assert.equal(reply.client_transmitted, reply.sent);
      assert.ok(reply.server_received <= reply.server_transmitted);
    }
    client.send('client/state', playerState({ volume: 35 }));
    await until(() => listener.snapshot()[0]?.player?.volume === 35, 'the state to reach the engine');
    assert.equal(listener.snapshot()[0].time.requests, 8);
  });

  test('what a client says before the engine leg is open is held, and delivered in order as the kind it was sent as', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const engine = await stubEngine();
    const { url, relay } = await rig({ relay: { target: async () => { await gate; return engine.target(); } } });
    const { ws } = await rawSocket(url(`?token=${token()}`));
    ws.send('one');
    ws.send(Buffer.from('two'), { binary: true });
    ws.send('three');
    await until(() => relay.status().open === 1, 'the relay to have the speaker');
    await sleep(50);
    assert.deepEqual(engine.seen.upgrades, [], 'the engine has not been reached yet');
    release();
    await until(() => engine.seen.messages.length === 3, 'the three messages to reach the engine');
    assert.deepEqual(engine.seen.messages, [{ text: 'one', isBinary: false }, { text: 'two', isBinary: true }, { text: 'three', isBinary: false }]);
    ws.send('four');
    await until(() => engine.seen.messages.length === 4, 'a message sent once the leg is open');
    assert.deepEqual(engine.seen.messages[3], { text: 'four', isBinary: false });
  });

  test('a client that says too much before the engine can take it is dropped: too many messages, or too many bytes', async () => {
    assert.equal(MAX_PENDING_MESSAGES, 8);
    assert.equal(MAX_PENDING_BYTES, 65536);
    const { url, relay } = await rig({ relay: { target: () => new Promise(() => {}) } });   // an engine that never comes
    const many = await rawSocket(url(`?token=${token()}`));
    for (let i = 0; i < MAX_PENDING_MESSAGES + 1; i++) { many.ws.send('x'); }
    assert.equal(await within(many.closed, 10000, 'the client with too many messages to be dropped'), 1008);

    const large = await rawSocket(url(`?token=${token()}`));
    large.ws.send(Buffer.alloc(40000));
    large.ws.send(Buffer.alloc(40000));   // two messages, each allowed alone, 80,000 bytes together
    assert.equal(await within(large.closed, 10000, 'the client with too many bytes to be dropped'), 1008);
    assert.equal(relay.status().open, 0);
  });

  test('a speaker that leaves before the engine has been reached is not connected to it afterwards', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const engine = await stubEngine();
    const { url, relay } = await rig({ relay: { target: async () => { await gate; return engine.target(); } } });
    const { ws, closed } = await rawSocket(url(`?token=${token()}`));
    await until(() => relay.status().open === 1, 'the relay to have the speaker');
    ws.terminate();
    await within(closed, 10000, 'the client\'s own socket to close');
    await until(() => relay.status().open === 0, 'the relay to notice it left');
    release();
    await sleep(150);
    assert.deepEqual(engine.seen.upgrades, [], 'no connection to the engine is opened for a speaker that is gone');
  });

  test('a client that leaves is gone from the engine too', async () => {
    const { connect, listener, relay } = await rig();
    const client = await connect(`?token=${token()}`);
    await client.activate();
    await within(client.close(), 10000, 'the client\'s socket to close');
    await until(() => listener.size === 0 && relay.status().open === 0, 'both sides to forget it');
  });

  test('a client whose socket fails is gone from the engine too, and the log says what failed', async () => {
    const { connect, listener, relay } = await rig();
    const client = await connect(`?token=${token()}`);
    await client.activate();
    client.ws._socket.write(Buffer.from([0xff, 0xff, 0xff, 0xff]));   // not a WebSocket frame
    await closing(client, 'the client whose socket failed to be closed');
    await until(() => listener.size === 0 && relay.status().open === 0, 'both sides to forget it');
    assert.ok(logs.some((l) => /^debug: \[multiroom\] relay: a speaker of "paul" is gone: its socket failed: /.test(l)), logs.join(' | '));
  });

  test('when the engine drops a client for breaking the protocol, the client\'s socket closes', async () => {
    const { connect, listener, relay } = await rig();
    const client = await connect(`?token=${token()}`);
    await client.activate();
    client.sendRaw('text after the handshake', false);
    assert.equal(await closing(client, 'the client that broke the protocol to be closed'), 1000, 'a plain close: the reason stays in the server\'s log');
    await until(() => listener.size === 0 && relay.status().open === 0, 'both sides to forget it');
  });

  test('when the engine stops, its clients are told the service is restarting', async () => {
    const { connect, listener, relay } = await rig();
    const client = await connect(`?token=${token()}`);
    await client.activate();
    await listener.close();
    assert.equal(await closing(client, 'the client of an engine that stopped to be closed'), 1012);
    await until(() => relay.status().open === 0, 'the relay to forget it');
  });

  test('an engine that cannot be had sends the client away with "try again later"', async () => {
    const { url, relay } = await rig({ relay: { target: () => Promise.reject(new Error('Multiroom is turned off on this server')) } });
    await closedWith(connectClient(url(`?token=${token()}`)), 1013);
    assert.equal(relay.status().open, 0);
    assert.ok(logs.some((l) => /^warn: \[multiroom\] relay: a speaker of "paul" is gone: the engine is not available: Multiroom is turned off/.test(l)));
  });

  test('an engine that will not take the relay closes the client as a restart', async () => {
    const { url, relay, listener } = await rig({ relay: { target: () => Promise.resolve({ host: '127.0.0.1', port: 9, secret: 'x' }) } });
    await closedWith(connectClient(url(`?token=${token()}`)), 1012);
    const wrongSecret = await rig();
    wrongSecret.relay.closeAll();
    const relay2 = await rig({ relay: { target: () => Promise.resolve({ host: '127.0.0.1', port: wrongSecret.listener.port, secret: 'not the secret' }) } });
    await closedWith(connectClient(relay2.url(`?token=${token()}`)), 1012);
    assert.equal(relay.status().open, 0);
    assert.equal(listener.size, 0);
  });

  test('an engine that does not answer in time closes the client as a restart, and the log says it could not be reached', async () => {
    const engine = await stubEngine({ answer: false });
    const { url, relay } = await rig({ relay: { target: engine.target, engineConnectTimeoutMs: 200 } });
    const { closed } = await rawSocket(url(`?token=${token()}`));
    assert.equal(await within(closed, 10000, 'the client of an engine that never answered to be closed'), 1012);
    assert.equal(engine.seen.upgrades.length, 1, 'the engine was asked');
    assert.equal(relay.status().open, 0);
    assert.ok(logs.some((l) => /^warn: \[multiroom\] relay: a speaker of "paul" is gone: the engine could not be reached: /.test(l)), logs.join(' | '));
  });
});

describe('multiroom relay: limits', BLOCK, () => {
  test('there is a limit per account and a limit overall', async () => {
    assert.equal(MAX_PER_USER, 32);
    assert.equal(MAX_CONNECTIONS, 200);
    const { connect, url, relay } = await rig({ relay: { maxPerUser: 2, maxConnections: 3 } });
    await connect(`?token=${token({ username: 'paul' })}`);
    await connect(`?token=${token({ username: 'paul' })}`);
    await refused(connectClient(url(`?token=${token({ username: 'paul' })}`)), 503);
    await connect(`?token=${token({ username: 'anna' })}`);
    await refused(connectClient(url(`?token=${token({ username: 'anna' })}`)), 503);
    assert.deepEqual(relay.status(), { open: 3, byUser: { paul: 2, anna: 1 }, unanswered: 0 });
  });

  test('a message longer than a Noise message can be is refused on the client\'s leg', async () => {
    assert.equal(MAX_MESSAGE_BYTES, 65535);
    const engine = await stubEngine();
    const { url, relay } = await rig({ relay: { target: engine.target } });
    const fits = await rawSocket(url(`?token=${token()}`));
    fits.ws.send(Buffer.alloc(MAX_MESSAGE_BYTES));
    await until(() => engine.seen.messages.length === 1, 'a message of the largest size to pass');

    const tooLong = await rawSocket(url(`?token=${token()}`));
    tooLong.ws.send(Buffer.alloc(MAX_MESSAGE_BYTES + 1));
    assert.equal(await within(tooLong.closed, 10000, 'the client that sent too long a message to be closed'), 1009, 'the WebSocket code for a message too big');
    await until(() => relay.status().open === 1, 'the relay to forget it');
    assert.equal(engine.seen.messages.length, 1, 'and none of it reached the engine');
  });

  test('and on the engine\'s leg: what is too long to be a Sendspin message never reaches the client', async () => {
    const engine = await stubEngine({ greet: Buffer.alloc(MAX_MESSAGE_BYTES + 1) });
    const { url, relay } = await rig({ relay: { target: engine.target } });
    const { ws, closed } = await rawSocket(url(`?token=${token()}`));
    let received = 0;
    ws.on('message', () => { received += 1; });
    assert.equal(await within(closed, 10000, 'the client of an engine that sent too much to be closed'), 1012);
    assert.equal(received, 0);
    assert.equal(relay.status().open, 0);
  });

  test('closeAll() sends every client away: the server is stopping', async () => {
    const { connect, relay, listener } = await rig();
    const a = await connect(`?token=${token({ username: 'paul' })}`);
    const b = await connect(`?token=${token({ username: 'anna' })}`);
    await a.activate();
    relay.closeAll();
    assert.deepEqual([await closing(a, 'the first client to be sent away'), await closing(b, 'the second client to be sent away')], [1001, 1001]);
    assert.deepEqual(relay.status(), { open: 0, byUser: {}, unanswered: 0 });
    await until(() => listener.size === 0, 'the engine to forget them');
  });

  test('a client that stops reading while the engine keeps sending is cut off, not buffered without end', async () => {
    // An engine of the test's own, which sends 15 MB the moment the relay connects.
    const flood = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise((resolve) => flood.on('listening', resolve));
    let engineSideClosed = false;
    flood.on('connection', (ws) => {
      ws.on('close', () => { engineSideClosed = true; });
      ws.on('error', () => {});
      const chunk = Buffer.alloc(60000, 1);
      for (let i = 0; i < 250; i++) { ws.send(chunk, { binary: true }); }
    });
    open.push({ close: () => new Promise((resolve) => { for (const ws of flood.clients) { ws.terminate(); } flood.close(resolve); }) });

    const { url, relay } = await rig({ relay: { maxBufferedBytes: 256 * 1024, target: () => Promise.resolve({ host: '127.0.0.1', port: flood.address().port, secret: 'x' }) } });
    const ws = new WebSocket(url(`?token=${token()}`));
    open.push({ close: () => ws.terminate() });
    await new Promise((resolve) => ws.on('open', resolve));
    ws.pause();   // a tab that stopped reading
    ws.send('hello');
    await until(() => relay.status().open === 0, 'the relay to give up on it');
    await until(() => engineSideClosed, 'the engine leg to be closed');
    assert.ok(logs.some((l) => /^warn: \[multiroom\] relay: a speaker of "paul" is gone: the speaker stopped reading with \d+ bytes waiting/.test(l)));
  });
});

describe('multiroom relay: the heartbeat', BLOCK, () => {
  test('a client that answers pings stays; one that stops answering is dropped at the second it leaves unanswered', async () => {
    assert.equal(PING_INTERVAL_MS, 30000);
    const { connect, relay, beat } = await rig({ manualBeat: true });
    const alive = await connect(`?token=${token({ username: 'paul' })}`);
    const dead = await connect(`?token=${token({ username: 'anna' })}`, { wsOptions: { autoPong: false } });
    await alive.activate();
    await dead.activate();
    let pings = 0;
    alive.ws.on('ping', () => { pings += 1; });

    beat();   // both are pinged; one answers
    await until(() => relay.status().unanswered === 1, 'the answer of the one that answers');
    assert.equal(relay.status().open, 2);
    beat();   // the one that did not answer is given up on; the other is pinged again
    assert.equal(await closing(dead, 'the silent client to be dropped'), 1001);
    await until(() => relay.status().unanswered === 0, 'the second answer');
    beat();
    await until(() => pings === 3 && relay.status().unanswered === 0, 'the third answer');
    assert.deepEqual(relay.status(), { open: 1, byUser: { paul: 1 }, unanswered: 0 });
    assert.equal((await alive.timeBurst(1)).length, 1, 'and it still works');
  });

  test('only an answer to the relay\'s own ping keeps a speaker: pongs nobody asked for do not', async () => {
    const { connect, relay, beat } = await rig({ manualBeat: true });
    const faker = await connect(`?token=${token()}`, { wsOptions: { autoPong: false } });
    await faker.activate();
    beat();   // the relay's ping goes out, and the faker will not answer it
    assert.equal(relay.status().unanswered, 1);
    faker.ws.pong();
    faker.ws.pong(Buffer.from('still here'));
    faker.ws.pong(Buffer.alloc(8));
    // One round trip on the same socket: by the time it is back, the relay has read the pongs sent before it.
    await faker.timeBurst(1);
    assert.equal(relay.status().unanswered, 1, 'none of them counted as the answer');
    beat();
    assert.equal(await closing(faker, 'the speaker that only pretends to answer to be dropped'), 1001);
    await until(() => relay.status().open === 0, 'the relay to forget it');
  });

  test('a speaker does not outlive its login: when its account is removed it is dropped at the next heartbeat', async () => {
    const { connect, relay, listener, state, beat } = await rig({ manualBeat: true });
    const paul = await connect(`?token=${token({ username: 'paul' })}`);
    const anna = await connect(`?token=${token({ username: 'anna' })}`);
    await paul.activate();
    await anna.activate();
    beat();
    await until(() => relay.status().unanswered === 0, 'both to answer');
    assert.equal(relay.status().open, 2, 'while the accounts are there, a heartbeat drops nobody');

    state.users = ['anna'];   // an admin removes paul's account
    beat();
    assert.equal(await closing(paul, 'the removed account\'s speaker to be dropped'), 1008);
    await until(() => listener.size === 1, 'the engine to forget it');
    await until(() => relay.status().unanswered === 0, 'the other to answer');
    assert.deepEqual(relay.status(), { open: 1, byUser: { anna: 1 }, unanswered: 0 });
    assert.equal((await anna.timeBurst(1)).length, 1, 'the other account is not touched');
    assert.ok(logs.some((l) => /^info: \[multiroom\] relay: a speaker of "paul" is gone: its account has been removed/.test(l)));
  });

  test('a speaker that came in while the server had no accounts is dropped once it has one', async () => {
    const { connect, relay, state, beat } = await rig({ users: [], manualBeat: true });
    const anyone = await connect('');
    await anyone.activate();
    for (let i = 0; i < 3; i++) {   // while nothing changes it stays, beat after beat
      beat();
      await until(() => relay.status().unanswered === 0, 'its answer');
    }
    assert.equal(relay.status().open, 1);
    state.users = ['paul'];
    beat();
    assert.equal(await closing(anyone, 'the speaker nobody logged in to be dropped'), 1008);
    assert.ok(logs.some((l) => /is gone: this server has accounts now, and it never logged in to one/.test(l)));
  });

  test('a heartbeat at which the accounts cannot be read drops nobody', async () => {
    let broken = false;
    const { connect, relay, beat } = await rig({ manualBeat: true, relay: { findUser: (username) => { if (broken) { throw new Error('database is closed'); } return { username }; } } });
    const client = await connect(`?token=${token()}`);
    await client.activate();
    broken = true;
    beat();
    assert.ok(logs.some((l) => /^warn: \[multiroom\] relay: could not check a speaker's login again: database is closed/.test(l)), 'the log says the accounts could not be read');
    await until(() => relay.status().unanswered === 0, 'its answer: it was pinged all the same');
    broken = false;
    beat();
    await until(() => relay.status().unanswered === 0, 'its next answer');
    assert.equal(relay.status().open, 1);
    assert.equal((await client.timeBurst(1)).length, 1);
  });

  test('the heartbeat stops when the last speaker has gone, and starts again with the next', async () => {
    let running = 0;
    const { connect, relay } = await rig({ relay: { every: () => { running += 1; return () => { running -= 1; }; } } });
    assert.equal(running, 0, 'no speakers, no timer');
    const a = await connect(`?token=${token()}`);
    const b = await connect(`?token=${token()}`);
    assert.equal(running, 1, 'one timer for all of them');
    await within(a.close(), 10000, 'the first to leave');
    await until(() => relay.status().open === 1, 'the relay to forget the first');
    assert.equal(running, 1);
    await within(b.close(), 10000, 'the second to leave');
    await until(() => running === 0, 'the timer to stop');
    await connect(`?token=${token()}`);
    assert.equal(running, 1);
  });
});

describe('multiroom relay: what a speaker can cost the server', BLOCK, () => {
  test('a refused upgrade is answered and its socket let go at once, even when the peer keeps its own end open', async () => {
    for (const [what, options, query, expected] of [
      ['no login', {}, '', 401],
      ['multiroom off', { enabled: false }, '', 404],
      ['no room', { relay: { maxConnections: 0 } }, `?token=${token()}`, 503],
    ]) {
      const { server, port } = await rig(options);
      const held = [];
      for (let i = 0; i < 5; i++) { held.push(await rawUpgrade(port, `/sendspin${query}`)); }
      open.push({ close: () => { for (const h of held) { h.socket.destroy(); } } });
      assert.deepEqual(held.map((h) => h.status), [expected, expected, expected, expected, expected], what);
      // None of the five peers has closed anything. The server holds none of
      // them all the same, and not only once some time limit has run out.
      await until(async () => (await connectionsOf(server)) === 0, `${what}: the server to let the refused sockets go`, 2000);
    }
  });

  test('a speaker may send only so much: within it nothing changes, beyond it the speaker is cut off', async () => {
    let now = 0;
    const { connect, relay, listener } = await rig({ relay: { clientBurstMessages: 40, clientMessagesPerSecond: 10, now: () => now } });
    const client = await connect(`?token=${token()}`);
    await client.activate();                                  // 3 messages so far: two for the handshake, client/hello
    assert.equal((await client.timeBurst(8)).length, 8);      // 11 of 40
    now += 60000;                                             // a minute on: the allowance is whole again, and no more than whole
    assert.equal((await client.timeBurst(30)).length, 30);    // 30 of 40
    for (let i = 0; i < 20; i++) { client.send('client/time', { client_transmitted: i }); }   // ten more fit; the eleventh does not
    assert.equal(await closing(client, 'the flooding speaker to be cut off'), 1006, 'cut off, not asked to leave');
    await until(() => relay.status().open === 0 && listener.size === 0, 'both sides to forget it');
    assert.ok(logs.some((l) => /^warn: \[multiroom\] relay: a speaker of "paul" is gone: it sent more than a speaker has any reason to/.test(l)));
  });

  test('the allowance is in bytes as well as in messages', async () => {
    const { connect, relay } = await rig({ relay: { clientBurstBytes: 100000, clientBytesPerSecond: 1, now: () => 0 } });
    const client = await connect(`?token=${token()}`);
    await client.activate();
    client.send('client/test-filler', { filler: 'x'.repeat(60000) });
    assert.equal((await client.timeBurst(1)).length, 1, 'one large message is within it');
    client.send('client/test-filler', { filler: 'x'.repeat(60000) });
    assert.equal(await closing(client, 'the speaker to be cut off'), 1006);
    await until(() => relay.status().open === 0, 'the relay to forget it');
  });

  test('a speaker that was given up on still counts until its socket has closed, and is cut off if it never does', async () => {
    const { connect, url, relay, beat } = await rig({ manualBeat: true, relay: { maxPerUser: 1, closeTimeoutMs: 2500 } });
    const stuck = await connect(`?token=${token()}`, { wsOptions: { autoPong: false } });
    stuck.ws.pause();   // it reads nothing from here on: not the pings, and not the close that follows them
    beat();
    beat();             // two pings unanswered: the relay gives up on it and asks it to close
    assert.equal(relay.status().open, 0);
    // Its socket is still on the server, so the account's one place is still taken ...
    await refused(connectClient(url(`?token=${token()}`)), 503);
    // ... until the relay stops waiting for it to answer the close.
    const next = await until(async () => {
      try { return await connectClient(url(`?token=${token()}`)); } catch (_err) { return null; }   // 503 while the old socket is held
    }, 'room for the next speaker of that account', 10000);
    open.push({ close: () => next.ws.terminate() });
    assert.deepEqual(relay.status(), { open: 1, byUser: { paul: 1 }, unanswered: 0 });
  });

  test('an engine leg that cannot even be attempted closes the speaker, and leaves no rejection unhandled', async () => {
    const unhandled = [];
    const note = (err) => unhandled.push(err);
    process.on('unhandledRejection', note);
    try {
      // a secret no header can carry: making the request throws, it does not fail later
      const bad = await rig({ relay: { target: () => Promise.resolve({ host: '127.0.0.1', port: 9, secret: ['line', 'break'].join(String.fromCharCode(10)) }) } });
      await closedWith(connectClient(bad.url(`?token=${token()}`)), 1011);
      const thrower = await rig({ relay: { target: () => { throw new Error('no controller'); } } });
      await closedWith(connectClient(thrower.url(`?token=${token()}`)), 1013);
      await sleep(50);
      assert.deepEqual(unhandled, []);
      assert.equal(bad.relay.status().open + thrower.relay.status().open, 0);
      assert.ok(logs.some((l) => /^error: \[multiroom\] relay: a speaker of "paul" is gone: the engine leg could not be opened/.test(l)));
    } finally {
      process.off('unhandledRejection', note);
    }
  });

  test('a token that cannot even be decoded is refused like any other bad token: 401, and one line in the log', async () => {
    const part = (text) => Buffer.from(text).toString('base64url');
    // A header that says JWT and a payload that is not JSON: decoding it throws, with the payload in the message.
    const nasty = `${part('{"typ":"JWT","alg":"HS256"}')}.${part(['x', 'error: a forged line'].join(String.fromCharCode(10)))}.sig`;
    assert.throws(() => jwt.decode(nasty), 'the token that makes the plain decode throw');
    const { url, listener } = await rig();
    await refused(connectClient(url(`?token=${nasty}`)), 401);
    assert.equal(listener.size, 0);
    const about = logs.filter((l) => l.includes('[multiroom] relay'));
    assert.equal(about.length, 1, about.join(' | '));
    assert.match(about[0], /^warn: \[multiroom\] relay: refused a speaker from \S+: a token that does not verify/);
    assert.ok(!about[0].includes(String.fromCharCode(10)) && !about[0].includes('forged'), 'what the peer sent cannot start a log line of its own');
  });

  test('when the accounts cannot be read nobody gets in: 500, and the log says why in one line', async () => {
    const { url, listener } = await rig({ relay: { hasUsers: () => { throw new Error(['database is closed', 'second line'].join(String.fromCharCode(10))); } } });
    await refused(connectClient(url(`?token=${token()}`)), 500);
    assert.equal(listener.size, 0);
    const about = logs.filter((l) => l.includes('[multiroom] relay'));
    assert.equal(about.length, 1, about.join(' | '));
    assert.match(about[0], /^error: \[multiroom\] relay: could not check a speaker's login: "database is closed/);
    assert.ok(!about[0].includes(String.fromCharCode(10)));
  });
});

describe('multiroom relay: on the server\'s listener', BLOCK, () => {
  test('setup() puts one handler on the listener however often it is called, and stop() takes it off', () => {
    const server = http.createServer();
    assert.equal(server.listenerCount('upgrade'), 0);
    setup(server);
    setup(server);
    assert.equal(server.listenerCount('upgrade'), 1);
    assert.deepEqual(status(), { open: 0, byUser: {}, unanswered: 0 });
    stop();
    assert.equal(server.listenerCount('upgrade'), 0);
    stop();   // a second stop is fine
    const other = http.createServer();
    setup(server);
    setup(other);
    assert.equal(server.listenerCount('upgrade'), 0, 'a new listener replaces the old one');
    assert.equal(other.listenerCount('upgrade'), 1);
    stop();
  });

  test('an upgrade for any address but /sendspin is answered 404 and its socket let go: there is nothing else here to upgrade to', async () => {
    const server = http.createServer((req, res) => { res.writeHead(200); res.end('the web app'); });
    const port = await listenOn(server);
    // Every socket the test opens, closed at the end whatever became of it: one that got no answer would
    // otherwise keep the server, and with it the run, from ending.
    const sockets = [];
    open.push({ close: async () => { stop(); for (const socket of sockets) { socket.destroy(); } server.closeAllConnections(); await new Promise((r) => server.close(r)); } });
    setup(server);
    // Node hands an upgrade's socket to whoever listens for them and closes
    // nothing itself: left alone, each of these would stay open for as long
    // as its sender liked. (Had one not been answered, the wait is what fails.)
    for (const address of ['/', '/?token=anything', '/remote', '/api/v1/ping', '/sendspinx', '/sendspin/', '/x/sendspin']) {
      const answer = await within(rawUpgrade(port, address, (socket) => { sockets.push(socket); }), 5000, `an answer to the upgrade of ${address}`);
      assert.equal(answer.status, 404, address);
    }
    // None of the peers has closed anything; the server holds none of them all the same.
    await until(async () => (await connectionsOf(server)) === 0, 'the server to let the refused sockets go', 2000);
    // What asks for no upgrade is not this listener's.
    assert.equal(await (await fetch(`http://127.0.0.1:${port}/`, { headers: { Connection: 'close' } })).text(), 'the web app');
    assert.deepEqual(status(), { open: 0, byUser: {}, unanswered: 0 });
    assert.deepEqual(logs.filter((l) => l.includes('[multiroom]')), [], 'and none of it is worth a line in the log');
  });
});
