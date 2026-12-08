/**
 * /sendspin on a REAL server. A Sendspin client connects to the port
 * everything else uses; the relay (src/api/multiroom.js) checks the login and
 * passes its messages to the playback engine, a separate process the server
 * starts when the first speaker arrives. The unit suites cover each part with
 * fakes or on loopback; this one covers the parts together, and what only a
 * real server can show.
 *
 * What these pin:
 *
 *   - while multiroom is off, the endpoint does not exist
 *   - while the server has no accounts anyone may connect, as on every other
 *     route, and that first speaker starts the engine
 *   - with accounts, a logged-in browser gets all the way (handshake,
 *     activation, clock requests, state, a message as large as they come) for
 *     both cipher suites, and the engine is told whose speaker it is
 *   - no token, a token that does not verify and a token of the Jukebox this
 *     server used to have are refused before a WebSocket exists
 *   - /sendspin is the one WebSocket on the port: an upgrade for any other
 *     address is answered 404, with or without a login
 *   - a refused upgrade keeps no socket on the server, even when the peer
 *     holds on to its own end
 *   - the relay pings its speakers: one that answers stays, one that does not
 *     is dropped
 *   - a speaker does not outlive its login: one that came in before there were
 *     accounts, and one whose account is removed, are dropped at a heartbeat
 *   - a soft reboot drops the speakers and afterwards takes new ones, under
 *     the same server identity, with one upgrade handler per endpoint
 *
 * Runs under this Node, and under bun where installed: the shipped binaries
 * are Bun builds, where `ws` runs on Bun's own WebSocket implementation on
 * both legs of the relay, and the engine is a Bun process too. The bun leg
 * needs Bun 1.4.4 or later, which is what the binaries and CI use: before
 * that, a server could not answer on the socket of a WebSocket upgrade, so a
 * refusal reached the client as a bare close.
 */

import { describe, before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs/promises';
import path from 'node:path';
import jwt from 'jsonwebtoken';
import WebSocket from 'ws';
import { startServer } from '../helpers/server.mjs';
import { BUN_BIN, noBun, bunVersion } from '../helpers/bun.mjs';
import { connectClient, playerHello, playerState, SUITES, within } from '../helpers/multiroom-client.mjs';
import { quoted } from '../../src/multiroom/wire.js';
import { compareVersions } from '../../src/util/update-shared.js';

const OWNER = { username: 'speaker-owner', password: 'pw-speaker-owner' };
const LEAVER = { username: 'speaker-leaver', password: 'pw-speaker-leaver' };
// An account name no header can carry as it is (Cyrillic), with a percent
// sign that looks like an escape. It travels to the engine in a header, so
// it has to be encoded on the way and come out again as it went in: with
// no encoding the connection cannot be made, and "%41" must not arrive as "A".
const ZOE = { username: `${String.fromCharCode(0x417, 0x43e, 0x44f)} 100%41`, password: 'pw-zoya' };
// The relay's ping interval for these servers (30 s in production). Wide
// enough that a busy machine does not make a healthy speaker look dead.
const PING_MS = 2000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// How an attempt to connect ended: 'accepted', or the HTTP status of a refused upgrade.
async function outcome(connecting) {
  try {
    const client = await connecting;
    client.ws.terminate();
    return 'accepted';
  } catch (err) {
    return err.status ?? err.code ?? err.message;
  }
}

// A WebSocket upgrade from a peer that never closes its own end of the socket,
// whatever the server answers. Resolves with the status of the answer and
// whether the server let go of the socket: once the answer is in, the peer
// keeps writing, which a server still holding the socket takes in silence and
// one that has let go of it answers by resetting the connection.
function upgradeAndHoldOn(server, path) {
  return new Promise((resolve) => {
    const socket = net.connect({ port: server.port, host: '127.0.0.1', allowHalfOpen: true });
    let answer = '';
    let poke = null;
    let settled = false;
    const done = (released) => {
      if (settled) { return; }
      settled = true;
      clearInterval(poke);
      clearTimeout(limit);
      socket.destroy();
      const status = /^HTTP\/1\.1 (\d{3})/.exec(answer);
      resolve({ status: status ? Number(status[1]) : null, released });
    };
    const limit = setTimeout(() => done(false), 10000);
    socket.on('connect', () => {
      socket.write([`GET ${path} HTTP/1.1`, 'Host: localhost', 'Connection: Upgrade', 'Upgrade: websocket', 'Sec-WebSocket-Version: 13', 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', '', ''].join('\r\n'));
    });
    socket.on('data', (chunk) => { answer += chunk; });
    socket.on('end', () => { poke = setInterval(() => { socket.write('x', () => {}); }, 100); });
    socket.on('error', () => { /* the reset this is waiting for; 'close' follows it */ });
    socket.on('close', () => done(true));
  });
}

// What this server signs its tokens with, read back from the config it wrote.
async function secretOf(server) {
  return JSON.parse(await fs.readFile(path.join(server.tmpDir, 'config.json'), 'utf8')).secret;
}

// Addresses that are not /sendspin, as a WebSocket client might ask for them:
// the root (where the Jukebox's socket was), with and without a login; routes
// of the HTTP API; and what only looks like the speakers' address.
const elsewhere = (token) => ['/', `/?token=${token}`, '/remote', '/api/v1/ping', `/api/v1/multiroom/state?token=${token}`, '/sendspinx', '/x/sendspin'];

async function removeUser(server, user, adminToken) {
  const r = await fetch(`${server.baseUrl}/api/v1/admin/users`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json', 'x-access-token': adminToken },
    body: JSON.stringify({ username: user.username }),
  });
  assert.equal(r.status, 200, `removing ${user.username}: ${await r.text()}`);
}

async function addUser(server, user, adminToken = null) {
  const r = await fetch(`${server.baseUrl}/api/v1/admin/users`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', ...(adminToken === null ? {} : { 'x-access-token': adminToken }) },
    body: JSON.stringify({ username: user.username, password: user.password, admin: adminToken === null, vpaths: ['testlib'], allowMkdir: true, allowUpload: true }),
  });
  assert.equal(r.status, 200, `adding ${user.username}: ${await r.text()}`);
}

async function login(server, user) {
  const r = await fetch(`${server.baseUrl}/api/v1/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: user.username, password: user.password }),
  });
  assert.equal(r.status, 200, `logging in as ${user.username}`);
  return (await r.json()).token;
}

async function logText(server, token) {
  const r = await fetch(`${server.baseUrl}/api/v1/admin/logs/recent?since=0`, { headers: token === null ? {} : { 'x-access-token': token } });
  assert.equal(r.status, 200);
  return (await r.json()).entries.map((e) => e.message ?? JSON.stringify(e)).join('\n');
}

// The server's log, once it holds `wanted` (text, or a pattern). The engine's
// lines get there through a pipe, so they are a moment behind what a client sees.
async function untilLogged(server, token, wanted, ms = 10000) {
  const end = Date.now() + ms;
  for (;;) {
    let text = '';
    try { text = await logText(server, token); } catch (_err) { /* the server is mid-reboot; ask again */ }
    if (typeof wanted === 'string' ? text.includes(wanted) : wanted.test(text)) { return text; }
    if (Date.now() > end) {
      assert.fail(`the server never logged ${wanted} (waited ${ms} ms). Its multiroom lines:\n${text.split('\n').filter((l) => l.includes('[multiroom]')).join('\n')}`);
    }
    await sleep(100);
  }
}

// The API has answered for a second and a half without a gap: no reboot is in flight.
async function settled(server, token, ms = 25000) {
  const end = Date.now() + ms;
  let streak = 0;
  while (streak < 15) {
    let ok = false;
    try { ok = (await fetch(`${server.baseUrl}/api/v1/ping`, { headers: { 'x-access-token': token } })).status === 200; } catch (_err) { /* mid-reboot */ }
    streak = ok ? streak + 1 : 0;
    if (Date.now() > end) { throw new Error('the server never settled after its reboot'); }
    await sleep(100);
  }
}

function scenario(execPath, label) {
  let server;
  let off;
  let stderr = '';
  let anyone = null;   // the speaker that connects while the server has no accounts
  const open = [];

  const sendspin = (srv, query = '') => `${srv.baseUrl.replace(/^http/, 'ws')}/sendspin${query}`;
  const speaker = async (query = '', options = {}) => {
    const client = await connectClient(sendspin(server, query), options);
    open.push(client.ws);
    return client;
  };

  before(async () => {
    [server, off] = await Promise.all([
      startServer({ execPath, waitForScan: false, extraConfig: { multiroom: { enabled: true } }, env: { MSTREAM_TEST_SENDSPIN_PING_MS: String(PING_MS) } }),
      startServer({ execPath, waitForScan: false }),
    ]);
    server.proc.stderr.on('data', (chunk) => { stderr += chunk; });
  });

  after(async () => {
    for (const ws of open) { ws.terminate(); }
    await Promise.all([server?.stop(), off?.stop()]);
  });

  test('while multiroom is off the endpoint does not exist: 404, token or no token', async () => {
    assert.equal(await outcome(connectClient(sendspin(off))), 404);
    assert.equal(await outcome(connectClient(sendspin(off, '?token=anything'))), 404);
    assert.deepEqual(await upgradeAndHoldOn(off, '/sendspin'), { status: 404, released: true }, 'and the refused socket is not kept');
    // Nor does any other: this server has no WebSocket at all.
    for (const address of elsewhere('anything')) {
      assert.deepEqual(await upgradeAndHoldOn(off, address), { status: 404, released: true }, address);
    }
  });

  describe('a server without accounts', () => {
    test('anyone may connect, as on every other route, and the first speaker starts the engine', async () => {
      const name = `${label} open house`;
      anyone = await speaker();
      const { activate, group } = await anyone.activate(playerHello({ name }));
      assert.deepEqual(activate, { activities: [], active_roles: ['player@v1'] });
      assert.equal(group.group_name, name);

      const logs = await untilLogged(server, null, `"${name}" for "mstream-user"`);
      assert.match(logs, /\[multiroom\] engine ready \(pid \d+\)/);
      assert.equal((logs.match(/\[multiroom\] engine ready/g) || []).length, 1, 'one engine');
      // It stays connected: what becomes of it when the server gets accounts is the next test's.
    });
  });

  describe('a server with accounts', () => {
    let ownerToken;
    let zoeToken;

    before(async () => {
      await addUser(server, OWNER);
      ownerToken = await login(server, OWNER);
      await addUser(server, ZOE, ownerToken);
      zoeToken = await login(server, ZOE);
    });

    test('the speaker that came in before there were accounts is dropped: nobody logged it in', async () => {
      assert.equal(await within(anyone.closed, (PING_MS * 2) + 8000, 'the speaker of nobody to be dropped'), 1008);
      await untilLogged(server, ownerToken, 'is gone: this server has accounts now, and it never logged in to one');
    });

    for (const suite of SUITES) {
      test(`${suite}: a logged-in browser gets all the way to the engine`, async () => {
        const name = `${label} kitchen ${suite.includes('AESGCM') ? 'one' : 'two'}`;
        const client = await speaker(`?token=${ownerToken}`, { suite });
        const { activate, group } = await client.activate(playerHello({ name }));
        assert.deepEqual(activate, { activities: [], active_roles: ['player@v1'] });
        assert.equal(group.playback_state, 'stopped');
        assert.match(group.group_id, /^[A-Za-z0-9_-]{43}$/);
        assert.equal(group.group_name, name);
        assert.match(client.protocol.serverId, /^[A-Za-z0-9_-]{43}$/);

        const replies = await client.timeBurst(8);
        assert.equal(replies.length, 8);
        for (const [i, reply] of replies.entries()) {
          assert.equal(reply.client_transmitted, reply.sent);
          assert.ok(reply.server_received <= reply.server_transmitted, 'the answer left after the request arrived');
          if (i > 0) { assert.ok(reply.server_received > replies[i - 1].server_transmitted, 'the engine\'s clock only goes forward'); }
        }

        // Its state, then a message close to the largest one WebSocket message
        // can carry, of a type the engine does not know and so ignores. Had
        // either been damaged on the way, or refused, the connection would be
        // closed and the clock request after them would get no answer.
        client.send('client/state', playerState());
        client.send('client/test-filler', { filler: 'x'.repeat(60000) });
        const [last] = await client.timeBurst(1);
        assert.ok(last.server_received > replies[7].server_transmitted);

        await untilLogged(server, ownerToken, `"${name}" for "${OWNER.username}", ${suite}, roles [player@v1]`);
        await client.close();
      });
    }

    test('the engine is told whose speaker it is, and an account name in another script arrives as it was', async () => {
      const name = `${label} bedroom`;
      const client = await speaker(`?token=${zoeToken}`);
      await client.activate(playerHello({ name }));
      // The log spells what is not ASCII as escapes (quoted()); the "%41" is in it as it stands.
      assert.ok(quoted(ZOE.username).endsWith(' 100%41"'));
      await untilLogged(server, ownerToken, `"${name}" for ${quoted(ZOE.username)},`);
      await client.close();
    });

    test('no token, a token that does not verify and a token of the removed Jukebox are refused', async () => {
      assert.equal(await outcome(connectClient(sendspin(server))), 401);
      assert.equal(await outcome(connectClient(sendspin(server, '?token=not-a-jwt'))), 401);
      assert.deepEqual(await upgradeAndHoldOn(server, '/sendspin'), { status: 401, released: true }, 'and a refused socket is not kept');

      // A token of the Jukebox this server used to have named an account, and
      // was no login. One that is still out there was signed with the
      // server's own secret, as this one is.
      const old = jwt.sign({ username: OWNER.username, jukebox: true }, await secretOf(server));
      assert.equal(await outcome(connectClient(sendspin(server, `?token=${old}`))), 401);

      // (That line is how this test knows the token was refused for what it is, and not for a secret read wrongly.)
      const logs = await untilLogged(server, ownerToken, /\[multiroom\] relay: refused a speaker from \S+: a token of the removed Jukebox/);
      assert.match(logs, /\[multiroom\] relay: refused a speaker from \S+: no token/);
      assert.match(logs, /\[multiroom\] relay: refused a speaker from \S+: a token that does not verify/);
      assert.ok(!logs.includes(old) && !logs.includes('not-a-jwt'), 'what was tried is not logged');
    });

    test('/sendspin is the one WebSocket on the port: an upgrade for any other address is a 404, login or no login', async () => {
      for (const address of elsewhere(ownerToken)) {
        assert.deepEqual(await upgradeAndHoldOn(server, address), { status: 404, released: true }, address);
        // And as a WebSocket client is told: no connection, and the status.
        assert.equal(await outcome(connectClient(`${server.baseUrl.replace(/^http/, 'ws')}${address}`)), 404, address);
      }
      // Asked for without an upgrade, each is what it was: the port's HTTP side is not this listener's.
      assert.equal((await fetch(`${server.baseUrl}/api/v1/ping`, { headers: { 'x-access-token': ownerToken } })).status, 200);
    });

    test('the relay pings its speakers: one that answers stays, one that does not is dropped', async () => {
      const answering = await speaker(`?token=${ownerToken}`);
      await answering.activate(playerHello({ name: `${label} answers` }));
      let pings = 0;
      answering.ws.on('ping', () => { pings += 1; });
      const silent = await speaker(`?token=${ownerToken}`, { wsOptions: { autoPong: false } });
      await silent.activate(playerHello({ name: `${label} silent` }));

      // The silent one is given up on at its second ping. By then the other,
      // connected before it, has been through its second too: it is still
      // here only because the relay heard its answer to the first.
      assert.equal(await within(silent.closed, PING_MS * 6, 'the silent speaker to be dropped'), 1001);
      assert.ok(pings >= 1, 'the relay pinged the speaker that answers');
      assert.equal(answering.ws.readyState, WebSocket.OPEN);
      assert.equal((await answering.timeBurst(1)).length, 1, 'and its connection still reaches the engine');
      await answering.close();
    });

    test('a speaker does not outlive its account: removed by an admin, it is dropped at the next heartbeat', async () => {
      await addUser(server, LEAVER, ownerToken);
      const client = await speaker(`?token=${await login(server, LEAVER)}`);
      await client.activate(playerHello({ name: `${label} leaver` }));
      const staying = await speaker(`?token=${ownerToken}`);
      await staying.activate(playerHello({ name: `${label} stays` }));

      await removeUser(server, LEAVER, ownerToken);
      assert.equal(await within(client.closed, (PING_MS * 2) + 8000, 'the removed account\'s speaker to be dropped'), 1008);
      await untilLogged(server, ownerToken, `a speaker of "${LEAVER.username}" is gone: its account has been removed`);
      assert.equal((await staying.timeBurst(1)).length, 1, 'another account\'s speaker is not touched');
      await staying.close();
    });

    test('a soft reboot drops the speakers; afterwards it takes new ones, under the same identity', async () => {
      const client = await speaker(`?token=${ownerToken}`);
      await client.activate(playerHello({ name: `${label} before reboot` }));
      const serverId = client.protocol.serverId;

      const r = await fetch(`${server.baseUrl}/api/v1/admin/config/trust-proxy`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-access-token': ownerToken }, body: JSON.stringify({ trustProxy: true }),
      });
      assert.equal(r.status, 200);
      assert.equal(await within(client.closed, 15000, 'the reboot to drop the speaker'), 1001, 'told the server is going away');
      await settled(server, ownerToken);

      const name = `${label} after reboot`;
      const again = await speaker(`?token=${ownerToken}`);
      const { activate } = await again.activate(playerHello({ name }));
      assert.deepEqual(activate.active_roles, ['player@v1']);
      assert.equal(again.protocol.serverId, serverId, 'the engine that came up after the reboot has the key of the one before');

      // The endpoint has exactly one upgrade handler: with a second left over
      // from before the reboot, ws refuses to take the same socket twice and
      // the connection above does not open (the log would say that an upgrade
      // failed: it is read below). And what is not the endpoint's is refused
      // as it was before the reboot.
      assert.equal(await outcome(connectClient(sendspin(server))), 401);
      assert.deepEqual(await upgradeAndHoldOn(server, `/?token=${ownerToken}`), { status: 404, released: true });

      const logs = await untilLogged(server, ownerToken, `"${name}" for "${OWNER.username}"`);
      assert.doesNotMatch(logs, /an upgrade failed/);
      await again.close();
    });

    test('nothing went wrong on the way', async () => {
      assert.doesNotMatch(stderr, /DEP0169/);
      const logs = await logText(server, ownerToken);
      assert.doesNotMatch(logs, /an upgrade failed|internal error|unexpected engine output|engine exited/);
    });
  });
}

// Two server boots and a dozen tests; a wait that never ends fails the leg instead of holding the run.
const LEG = { timeout: 600000 };
describe('node', LEG, () => scenario(process.execPath, 'node'));
const bunTooOld = !noBun && compareVersions(bunVersion, '1.4.4') < 0
  ? `Bun ${bunVersion} cannot answer on the socket of a WebSocket upgrade (1.4.4 can, and is what ships)`
  : false;
// CI installs the Bun the binaries are built with. If that ever slipped back, this leg must fail, not turn into a silent green skip.
if (bunTooOld && process.env.GITHUB_ACTIONS) { throw new Error(`the bun leg of this suite cannot run in CI: ${bunTooOld}`); }
describe('bun', { ...LEG, skip: noBun || bunTooOld }, () => scenario(BUN_BIN, 'bun'));
