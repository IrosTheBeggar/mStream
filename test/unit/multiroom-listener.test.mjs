/**
 * src/multiroom/listener.js: the playback engine's own WebSocket listener,
 * with real sockets on loopback and a real client
 * (test/helpers/multiroom-client.mjs).
 *
 * What these pin:
 *
 *   - it takes a connection only with the secret it made, on /sendspin, for a
 *     named account: everything else is refused before a WebSocket exists
 *   - a connection it takes goes all the way: handshake, activation, clock
 *     requests and state, for both cipher suites
 *   - it knows who is connected, as which account, and forgets who left
 *   - it tells the groups what happens to each speaker, with the group its
 *     address asked for, and a mistake in the groups costs a log line, not
 *     the engine
 *   - a controller's command is handed to the groups, and what the groups
 *     say of a group reaches the client as server/state
 *   - a message longer than a Noise message closes the connection
 *   - there is a limit on connections, and close() drops them all and frees
 *     the port, without waiting for a speaker that does not answer
 *   - when close() has resolved nobody is listed any more, whichever way
 *     round the port and the sockets report their end (the order differs
 *     between Windows and Linux or macOS)
 *   - refuseUpgrade: a refused upgrade is answered, and its socket destroyed
 *     once the answer is out, or after five seconds if it never gets out
 */

import { describe, test, afterEach } from 'node:test';
import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { WebSocket } from 'ws';
import { startListener, MAX_CONNECTIONS } from '../../src/multiroom/listener.js';
import { SENDSPIN_PATH, SECRET_HEADER, USER_HEADER, GROUP_HEADER, MAX_MESSAGE_BYTES, isSendspinPath, refuseUpgrade } from '../../src/multiroom/relay-protocol.js';
import { generateKeypair } from '../../src/multiroom/noise.js';
import { createClock } from '../../src/multiroom/clock.js';
import * as wire from '../../src/multiroom/wire.js';
import { connectClient, playerHello, playerState, SUITES, within } from '../helpers/multiroom-client.mjs';

const IDENTITY = generateKeypair();
// How long a whole describe block may take. A wait that never ends then fails
// the block, instead of holding the run until CI gives up on the job.
const BLOCK = { timeout: 120000 };
const closing = (client, what) => within(client.closed, 10000, what);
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

const open = [];
afterEach(async () => {
  for (const item of open.splice(0)) { await item.close(); }
});

async function listen(options = {}) {
  const logs = [];
  const changes = [];
  const listener = await startListener({
    identity: IDENTITY, serverName: 'Test server', clock: createClock(),
    log: (level, message) => logs.push(`${level}: ${message}`),
    onChange: () => changes.push(Date.now()),
    ...options,
  });
  open.push(listener);
  const url = `ws://127.0.0.1:${listener.port}${SENDSPIN_PATH}`;
  const headers = (user = 'paul', extra = {}) => ({ [SECRET_HEADER]: listener.secret, [USER_HEADER]: encodeURIComponent(user), ...extra });
  const connect = async (user, clientOptions = {}) => {
    const client = await connectClient(url, { headers: headers(user), ...clientOptions });
    open.push({ close: () => { client.ws.terminate(); } });
    return client;
  };
  return { listener, logs, changes, url, headers, connect };
}

const refused = (promise, status) => assert.rejects(promise, (err) => err.status === status, `expected the upgrade to be refused with ${status}`);

describe('multiroom listener: who gets in', BLOCK, () => {
  test('it listens on a port of the system\'s choosing and makes a secret of its own', async () => {
    const a = await listen();
    const b = await listen();
    assert.ok(Number.isInteger(a.listener.port) && a.listener.port > 0);
    assert.notEqual(a.listener.port, b.listener.port);
    assert.match(a.listener.secret, /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(a.listener.secret, b.listener.secret);
    assert.equal(a.listener.size, 0);
    assert.deepEqual(a.listener.snapshot(), []);
  });

  test('without the secret there is no WebSocket: 401, and the log says someone tried', async () => {
    const { url, logs, listener } = await listen();
    await refused(connectClient(url, { headers: { [USER_HEADER]: 'paul' } }), 401);
    await refused(connectClient(url, { headers: { [SECRET_HEADER]: 'a guess', [USER_HEADER]: 'paul' } }), 401);
    await refused(connectClient(url, { headers: { [SECRET_HEADER]: `${listener.secret}x`, [USER_HEADER]: 'paul' } }), 401);
    assert.equal(listener.size, 0);
    assert.equal(logs.filter((l) => /^warn: speaker listener: refused a connection: it did not come from this server's relay/.test(l)).length, 3);
    assert.ok(!logs.join('\n').includes('a guess'), 'what was tried is not logged');
  });

  test('with the secret it still needs an account and the right path', async () => {
    const { url, headers, listener } = await listen();
    await refused(connectClient(url, { headers: { [SECRET_HEADER]: listener.secret } }), 400);
    await refused(connectClient(url, { headers: headers('paul', { [USER_HEADER]: '%E0%A4%A' }) }), 400);
    await refused(connectClient(`ws://127.0.0.1:${listener.port}/remote`, { headers: headers() }), 404);
    await refused(connectClient(`ws://127.0.0.1:${listener.port}/sendspin/extra`, { headers: headers() }), 404);
    assert.equal(listener.size, 0);
  });

  test('a refused connection leaves no socket behind, even when the peer keeps its own end open', async () => {
    // A grace period this long would make close() wait a minute for any socket still held.
    const { listener } = await listen({ closeGraceMs: 60000 });
    const held = net.connect({ port: listener.port, host: '127.0.0.1', allowHalfOpen: true });
    open.push({ close: () => held.destroy() });
    const answer = await new Promise((resolve, reject) => {
      let text = '';
      held.on('error', reject);
      held.on('data', (chunk) => { text += chunk; if (text.includes('\r\n\r\n')) { resolve(text); } });
      held.on('connect', () => {
        held.write(['GET /sendspin HTTP/1.1', 'Host: localhost', 'Connection: Upgrade', 'Upgrade: websocket', 'Sec-WebSocket-Version: 13', 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', '', ''].join('\r\n'));
      });
    });
    assert.match(answer, /^HTTP\/1\.1 401 /, 'no secret, no WebSocket');
    const started = Date.now();
    await listener.close();   // the peer has closed nothing; the listener is not waiting for it
    assert.ok(Date.now() - started < 30000, 'close() did not sit out the grace period');
  });

  test('an ordinary HTTP request is answered 404: nothing else lives on this port', async () => {
    const { listener } = await listen();
    const status = await new Promise((resolve, reject) => {
      http.get(`http://127.0.0.1:${listener.port}/sendspin`, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject);
    });
    assert.equal(status, 404);
  });

  test('the relay and the listener agree on the endpoint and on the largest message', () => {
    assert.equal(SENDSPIN_PATH, '/sendspin');
    assert.equal(MAX_MESSAGE_BYTES, wire.MAX_WEBSOCKET_MESSAGE_BYTES);
    for (const yes of ['/sendspin', '/sendspin?token=abc', '/sendspin?', '/sendspin?a=/other']) { assert.equal(isSendspinPath(yes), true, yes); }
    for (const no of ['/', '/sendspin/', '/sendspin2', '/remote?x=/sendspin', '/api/sendspin', '', undefined, null]) { assert.equal(isSendspinPath(no), false, String(no)); }
  });
});

describe('multiroom listener: a connection it takes', BLOCK, () => {
  for (const suite of SUITES) {
    test(`${suite}: handshake, activation, clock requests and state, over a real socket`, async () => {
      const { listener, connect, changes } = await listen();
      const client = await connect('paul', { suite });
      const { activate, group } = await client.activate();
      assert.deepEqual(activate, { activities: [], active_roles: ['player@v1'] });
      assert.equal(group.playback_state, 'stopped');
      assert.match(group.group_id, /^[A-Za-z0-9_-]{43}$/);
      assert.equal(group.group_name, 'Test speaker', 'until groups exist a speaker is alone in a group named after it');

      const replies = await client.timeBurst(8);
      assert.equal(replies.length, 8);
      for (const [i, reply] of replies.entries()) {
        assert.equal(reply.client_transmitted, reply.sent);
        assert.ok(reply.server_received <= reply.server_transmitted, 'the answer left after the request arrived');
        assert.ok(reply.server_transmitted - reply.server_received < 500000, 'and promptly');
        if (i > 0) { assert.ok(reply.server_received > replies[i - 1].server_transmitted, 'the server\'s clock only goes forward'); }
      }

      client.send('client/state', playerState());
      await until(() => listener.snapshot()[0]?.ready.length === 1, 'the state to be applied');
      const [speaker] = listener.snapshot();
      assert.equal(speaker.user, 'paul');
      assert.equal(speaker.suite, suite);
      assert.equal(speaker.clientId, client.protocol.clientId);
      assert.equal(speaker.state, 'active');
      assert.equal(speaker.available, true);
      assert.equal(speaker.player.volume, 60);
      assert.equal(speaker.time.requests, 8);
      assert.equal(speaker.requestedGroup, null);
      // A real socket can say how much it has taken and not sent: the scheduler holds back on that.
      assert.equal(speaker.unsentBytes, 0, 'everything said so far has gone out');
      assert.equal(listener.size, 1);
      assert.ok(changes.length >= 2, 'the engine is told when a speaker becomes active and when its state changes');
    });
  }

  test('the account and the group it asked for arrive as the relay sent them, non-ASCII included', async () => {
    const { listener, url, headers } = await listen();
    const client = await connectClient(url, { headers: headers('Zoë Müller', { [GROUP_HEADER]: encodeURIComponent('kitchen/1') }) });
    open.push({ close: () => client.ws.terminate() });
    await client.activate();
    assert.equal(listener.snapshot()[0].user, 'Zoë Müller');
    assert.equal(listener.snapshot()[0].requestedGroup, 'kitchen/1');
  });

  test('two speakers are two connections, each alone in a group of its own', async () => {
    const { listener, connect } = await listen();
    const a = await connect('paul');
    const b = await connect('anna');
    const groupA = (await a.activate(playerHello({ name: 'Kitchen' }))).group;
    const groupB = (await b.activate(playerHello({ name: 'Bedroom' }))).group;
    assert.notEqual(groupA.group_id, groupB.group_id);
    assert.deepEqual([groupA.group_name, groupB.group_name], ['Kitchen', 'Bedroom']);
    assert.deepEqual(listener.snapshot().map((s) => s.user).sort(), ['anna', 'paul']);
    assert.equal(listener.size, 2);
  });

  test('a speaker that leaves is forgotten', async () => {
    const { listener, connect } = await listen();
    const client = await connect('paul');
    await client.activate();
    assert.equal(listener.size, 1);
    await client.close();
    await until(() => listener.size === 0, 'the listener to forget it');
  });

  test('a protocol error closes the socket, and the speaker is forgotten', async () => {
    const { listener, connect, logs } = await listen();
    const client = await connect('paul');
    await client.activate();
    client.sendRaw('{"type":"client/time","payload":{"client_transmitted":1}}', false);   // text after the handshake
    await closing(client, 'the client that broke the protocol to be closed');
    await until(() => listener.size === 0, 'the listener to forget it');
    assert.match(logs.join('\n'), /warn: speaker #\d+ dropped: a text message after the handshake/);
  });

  test('a message longer than a Noise message closes the connection', async () => {
    const { listener, connect } = await listen();
    const client = await connect('paul');
    await client.activate();
    client.sendRaw(Buffer.alloc(MAX_MESSAGE_BYTES + 1));
    assert.equal(await closing(client, 'the client that sent too long a message to be closed'), 1009, 'the WebSocket code for a message too big');
    await until(() => listener.size === 0, 'the listener to forget it');
  });

  test('a client that never gets as far as client/hello is dropped after the time limit', async () => {
    const { listener, connect, logs } = await listen({ handshakeTimeoutMs: 500 });
    const client = await connect('paul');
    assert.equal(listener.size, 1);
    await closing(client, 'the client that said nothing more to be dropped');
    await until(() => listener.size === 0, 'the listener to forget it');
    // Which step ran out is the handshake's own business (the connection suite
    // pins it, with no socket in the way). On a machine that is busy for a
    // moment an earlier step can be the one, and the speaker is dropped all the same.
    assert.match(logs.join('\n'), /no (client\/init|second handshake message|client\/hello) within 0\.5 s/);
  });
});

describe('multiroom listener: limits and closing', BLOCK, () => {
  test('there is a limit on connections, and room again when one leaves', async () => {
    assert.equal(MAX_CONNECTIONS, 256);
    const { listener, connect, url, headers, logs } = await listen({ maxConnections: 2 });
    const a = await connect('paul');
    await connect('paul');
    await refused(connectClient(url, { headers: headers() }), 503);
    assert.match(logs.join('\n'), /refused a connection: 2 speakers are connected already/);
    await a.close();
    await until(() => listener.size === 1, 'the first to be forgotten');
    const c = await connect('paul');
    assert.equal((await c.activate()).activate.active_roles.length, 1);
  });

  test('close() drops every speaker and frees the port', async () => {
    const { listener, connect, url, headers } = await listen();
    const a = await connect('paul');
    const b = await connect('anna');
    await a.activate();
    const port = listener.port;
    await listener.close();
    assert.deepEqual([await closing(a, 'the first speaker to be closed'), await closing(b, 'the second speaker to be closed')], [1001, 1001], 'told the engine is going away');
    assert.equal(listener.size, 0);
    await assert.rejects(connectClient(url, { headers: headers() }), (err) => err.code === 'ECONNREFUSED');
    // the port really is free: something else can take it
    const other = net.createServer();
    await new Promise((resolve, reject) => { other.once('error', reject); other.listen(port, '127.0.0.1', resolve); });
    await new Promise((resolve) => other.close(resolve));
    await listener.close();   // a second close is fine
  });

  test('when close() has resolved the speakers are gone, whichever way round the port and the sockets report their end', async () => {
    // On Linux and macOS the port reports closed before the WebSocket library
    // has said that each socket has; on Windows it is the other way round.
    // Holding the library's word back makes it the first order everywhere.
    const emitClose = WebSocket.prototype.emitClose;
    let heldBack = 0;
    WebSocket.prototype.emitClose = function later() { heldBack += 1; setTimeout(() => emitClose.call(this), 60); };
    try {
      const { listener, connect } = await listen();
      const a = await connect('paul');
      await connect('anna');
      await a.activate();
      await within(listener.close(), 10000, 'close()');
      assert.equal(listener.size, 0, 'nobody is still listed once close() has resolved');
      assert.deepEqual(listener.snapshot(), []);
      assert.ok(heldBack >= 2, 'both server-side sockets ended the slow way round: this test was about that order');
    } finally {
      WebSocket.prototype.emitClose = emitClose;
    }
  });

  test('close() does not wait for ever for a speaker that never answers the closing handshake', async () => {
    const { listener, connect } = await listen({ closeGraceMs: 300 });
    const deaf = await connect('paul');
    await deaf.activate();
    deaf.ws.pause();   // it reads nothing from here on, so it never sees the close and never answers it
    await within(listener.close(), 10000, 'close() with a speaker that does not answer');
    await until(() => listener.size === 0, 'the speaker to be cut off and forgotten');
    await assert.rejects(connectClient(`ws://127.0.0.1:${listener.port}${SENDSPIN_PATH}`), (err) => err.code === 'ECONNREFUSED');
  });

  test('the account and the group may be 512 characters and no longer', async () => {
    const { listener, url, headers } = await listen();
    const accept = async (extra) => {
      const client = await connectClient(url, { headers: headers('paul', extra) });
      open.push({ close: () => client.ws.terminate() });
      await client.activate();
      return listener.snapshot().at(-1);
    };
    assert.equal((await accept({ [USER_HEADER]: 'u'.repeat(512) })).user, 'u'.repeat(512));
    await refused(connectClient(url, { headers: headers('paul', { [USER_HEADER]: 'u'.repeat(513) }) }), 400);
    // three bytes each in a header, one character each once decoded
    await refused(connectClient(url, { headers: headers('paul', { [USER_HEADER]: '%41'.repeat(513) }) }), 400);
    assert.equal((await accept({ [GROUP_HEADER]: 'g'.repeat(512) })).requestedGroup, 'g'.repeat(512));
    assert.equal((await accept({ [GROUP_HEADER]: 'g'.repeat(513) })).requestedGroup, null, 'a group name that is too long is left out, not refused');
  });

  test('an upgrade that arrives while the listener is closing is refused: 503', async () => {
    const { listener } = await listen({ closeGraceMs: 2000 });
    // A connection that has begun its request is not idle, so close() leaves it be until the request is in.
    const socket = net.connect({ port: listener.port, host: '127.0.0.1', allowHalfOpen: true });
    open.push({ close: () => socket.destroy() });
    let answer = '';
    const answered = new Promise((resolve, reject) => {
      socket.on('error', reject);
      socket.on('data', (chunk) => { answer += chunk; if (answer.includes('\r\n\r\n')) { resolve(); } });
    });
    await new Promise((resolve) => socket.on('connect', resolve));
    socket.write(['GET /sendspin HTTP/1.1', 'Host: localhost', ''].join('\r\n'));
    await sleep(50);
    const closed = listener.close();
    socket.write([`${SECRET_HEADER}: ${listener.secret}`, `${USER_HEADER}: paul`, 'Connection: Upgrade', 'Upgrade: websocket', 'Sec-WebSocket-Version: 13', 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', '', ''].join('\r\n'));
    await within(answered, 10000, 'an answer to the late upgrade');
    assert.match(answer, /^HTTP\/1\.1 503 /);
    await within(closed, 10000, 'close() to finish');
    assert.equal(listener.size, 0);
  });
});

describe('refuseUpgrade: how an upgrade is refused', BLOCK, () => {
  // What the 'upgrade' event hands over, as far as refuseUpgrade uses it.
  function fakeSocket() {
    const socket = new EventEmitter();
    socket.written = [];
    socket.destroyed = 0;
    socket.end = (text) => { socket.written.push(text); };
    socket.destroy = () => { socket.destroyed += 1; };
    return socket;
  }

  test('the answer is a plain HTTP status, and the socket is destroyed as soon as it is out', () => {
    const socket = fakeSocket();
    refuseUpgrade(socket, 401, 'Unauthorized');
    assert.deepEqual(socket.written, ['HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n']);
    assert.equal(socket.destroyed, 0, 'not before the answer is out');
    socket.emit('finish');
    assert.equal(socket.destroyed, 1, 'and not left for the peer to close');
    socket.emit('close');
  });

  test('a socket whose answer never gets out is destroyed after five seconds', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const socket = fakeSocket();
    refuseUpgrade(socket, 404, 'Not Found');
    t.mock.timers.tick(4999);
    assert.equal(socket.destroyed, 0);
    t.mock.timers.tick(1);
    assert.equal(socket.destroyed, 1);
  });

  test('a socket that has closed is not touched again', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const socket = fakeSocket();
    refuseUpgrade(socket, 503, 'Service Unavailable');
    socket.emit('finish');
    socket.emit('close');
    t.mock.timers.tick(60000);
    assert.equal(socket.destroyed, 1, 'once, when the answer was out; the timer was cancelled');
  });

  test('an error on the socket, from a peer that hung up first, is not thrown', () => {
    const socket = fakeSocket();
    refuseUpgrade(socket, 401, 'Unauthorized');
    assert.doesNotThrow(() => socket.emit('error', new Error('read ECONNRESET')));
  });
});

describe('multiroom listener: telling the groups', BLOCK, () => {
  // The groups' side of a listener, writing down what it is told. `fail` names the calls that throw.
  function recorder({ group = null, fail = [] } = {}) {
    const calls = [];
    const hook = (what) => (connection, extra) => {
      calls.push(what === 'join' ? [what, connection.id, extra] : [what, connection.id]);
      if (fail.includes(what)) { throw new Error(`${what} went wrong`); }
      return what === 'join' ? group : undefined;
    };
    return { calls, speakers: { join: hook('join'), activated: hook('activated'), changed: hook('changed'), left: hook('left'), gone: hook('gone') } };
  }

  test('what happens to a speaker is told as it happens, with the group its address asked for', async () => {
    const group = { id: 'g'.repeat(43), name: 'Kitchen', playbackState: 'playing' };
    const { calls, speakers } = recorder({ group });
    const { url, headers, listener } = await listen({ speakers });
    const client = await connectClient(url, { headers: headers('paul', { [GROUP_HEADER]: encodeURIComponent('the group it wants') }) });
    open.push({ close: () => { client.ws.terminate(); } });
    const hello = await client.activate();
    assert.deepEqual(hello.group, { playback_state: 'playing', group_id: group.id, group_name: 'Kitchen' }, 'what join() answers is what the client is told');
    client.send('client/state', playerState());
    client.send('client/leave', {});
    await client.timeBurst(1);   // answered in order: the two before it have been handled
    await client.close();
    await until(() => listener.size === 0, 'the speaker to be forgotten');
    const id = calls[0][1];
    assert.deepEqual(calls, [['join', id, 'the group it wants'], ['activated', id], ['changed', id], ['left', id], ['gone', id]]);
  });

  test('an address that names no group says so, and a client that never said hello is only ever gone', async () => {
    const { calls, speakers } = recorder({ group: { id: 'g'.repeat(43), name: 'Kitchen', playbackState: 'stopped' } });
    const { connect, listener } = await listen({ speakers });
    const quiet = await connect('paul');
    await quiet.close();
    await until(() => listener.size === 0, 'the first to be forgotten');
    assert.deepEqual(calls.map(([what]) => what), ['gone']);
    const client = await connect('paul');
    await client.activate();
    assert.deepEqual(calls[1].slice(0, 1).concat(calls[1][2]), ['join', null]);
  });

  test('a mistake in the groups costs a log line, not the engine: the speaker sits alone and is still looked after', async () => {
    const { calls, speakers } = recorder({ fail: ['join', 'activated', 'changed', 'left', 'gone'] });
    const { connect, listener, logs } = await listen({ speakers });
    const client = await connect('paul');
    const hello = await client.activate();
    assert.match(hello.group.group_id, /^[A-Za-z0-9_-]{43}$/);
    assert.deepEqual([hello.group.group_name, hello.group.playback_state], ['Test speaker', 'stopped']);
    client.send('client/state', playerState());
    client.send('client/leave', {});
    assert.equal((await client.timeBurst(2)).length, 2, 'and it is still answered');
    await client.close();
    await until(() => listener.size === 0, 'the speaker to be forgotten');
    assert.deepEqual(calls.map(([what]) => what), ['join', 'activated', 'changed', 'left', 'gone']);
    const errors = logs.filter((line) => /^error: speaker #\d+: /.test(line));
    assert.equal(errors.length, 5, logs.join('\n'));
    assert.match(errors[0], /could not be given a group: Error: join went wrong/);
    assert.match(errors[4], /the groups could not be told it had gone: Error: gone went wrong/);
  });

  const remoteHello = () => playerHello({ supported_roles: ['player@v1', 'controller@v1', 'metadata@v1'] });
  const offering = (commands) => ({ commands, volume: 40, muted: false, repeat: 'off', shuffle: false, seekMaxMs: null });

  test('a controller\'s command is handed to the groups with what it holds, and one it was not offered is not', async () => {
    const { calls, speakers } = recorder({ group: { id: 'g'.repeat(43), name: 'Kitchen', playbackState: 'stopped' } });
    const activated = speakers.activated;
    speakers.activated = (connection) => {
      activated(connection);
      connection.setServerState({ controller: offering(['play', 'volume']), metadata: { now: { track: null }, later: null } });
    };
    speakers.command = (connection, asked) => { calls.push(['command', connection.id, asked]); };
    const { connect } = await listen({ speakers });
    const client = await connect('paul');
    const hello = await client.activate(remoteHello());
    assert.deepEqual(hello.activate.active_roles, ['player@v1', 'controller@v1', 'metadata@v1']);
    const state = await client.next('server/state');
    assert.deepEqual(state.controller.supported_commands, ['play', 'volume']);
    assert.deepEqual(Object.keys(state.metadata), ['timestamp']);

    client.send('client/command', { controller: { command: 'next' } });
    client.send('client/command', { controller: { command: 'volume', volume: 55 } });
    client.send('client/command', { controller: { command: 'play' } });
    await client.timeBurst(1);   // answered in order: the three before it have been handled
    const id = calls[0][1];
    assert.deepEqual(calls.filter(([what]) => what === 'command'), [['command', id, { command: 'volume', volume: 55 }], ['command', id, { command: 'play' }]]);
  });

  test('a mistake in carrying a command out costs a log line, and the speaker is still looked after', async () => {
    const { speakers } = recorder({ group: { id: 'g'.repeat(43), name: 'Kitchen', playbackState: 'stopped' } });
    speakers.activated = (connection) => { connection.setServerState({ controller: offering(['play']) }); };
    speakers.command = () => { throw new Error('the group could not do that'); };
    const { connect, logs, listener } = await listen({ speakers });
    const client = await connect('paul');
    await client.activate(remoteHello());
    await client.next('server/state');
    client.send('client/command', { controller: { command: 'play' } });
    assert.equal((await client.timeBurst(2)).length, 2, 'and it is still answered');
    assert.equal(listener.size, 1);
    const errors = logs.filter((line) => /^error: speaker #\d+: its play command failed: Error: the group could not do that/.test(line));
    assert.equal(errors.length, 1, logs.join('\n'));
  });

  test('with no groups to say anything, a client with the two roles is told what holds of none, and its commands go nowhere', async () => {
    const { connect, listener, logs } = await listen();
    const client = await connect('paul');
    await client.activate(remoteHello());
    const state = await client.next('server/state');
    assert.deepEqual(state.controller, { supported_commands: [], volume: 100, muted: false, repeat: 'off', shuffle: false });
    assert.deepEqual(Object.keys(state.metadata), ['timestamp']);
    client.send('client/command', { controller: { command: 'play' } });
    assert.equal((await client.timeBurst(1)).length, 1);
    assert.equal(listener.size, 1);
    assert.deepEqual(logs.filter((line) => line.startsWith('error')), []);
  });
});
