/**
 * The jukebox WebSocket handshake (src/api/remote.js verifyClient).
 *
 * With users configured a connection must carry, in `?token=`, the login
 * token of an account that exists, and `?code=` may not name a session that
 * is already connected; an accepted connection's first message hands out a
 * jukebox session token minted for the token's user.
 *
 * That session token reads everything its account can, so "this server
 * signed it" is not enough to get one. The token in a shared-playlist link,
 * a federation guest's and a jukebox session token itself all carry the
 * server's signature, and each is refused; so is a token that names no
 * account, or an account that is gone. Until this was checked, anyone
 * holding a share link could trade its token in for a session in the
 * sharer's name. A refusal is a 401, logged on one line with its reason and
 * never with the token. A server with no accounts takes anyone.
 *
 * Both parameters are read with the WHATWG URL API: under Bun 1.4.4,
 * url.parse() there printed Node's DEP0169 deprecation warning on the first
 * connection, so the server's stderr must stay free of it. (Node 24 stays
 * quiet for this call only because node_modules/ws is on the stack, which
 * its DEP0169 check exempts — the bun leg is the one that would catch a
 * regression.)
 *
 * Runs under this Node, and under bun where installed: the shipped binaries
 * are Bun builds, and since Bun 1.4.4 `ws` runs on Bun's native WebSocket.
 */

import { describe, before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import jwt from 'jsonwebtoken';
import WebSocket from 'ws';
import { startServer } from '../helpers/server.mjs';
import { BUN_BIN, noBun } from '../helpers/bun.mjs';

const OWNER = { username: 'juke-owner', password: 'pw-juke-owner' };
// An account that is removed again part of the way through.
const LEAVER = { username: 'juke-leaver', password: 'pw-juke-leaver' };

// The server's console lines are coloured.
const ANSI_COLOURS = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');

// A token the JWT library cannot even decode: a JWT header over a payload
// that is not JSON. The JSON parser's error for it quotes the payload back
// (under Node), and this payload has a line break in it, with a marker after.
const MARKER = 'FORGED-LINE';
const b64u = (text) => Buffer.from(text).toString('base64url');
const UNDECODABLE = `${b64u('{"typ":"JWT","alg":"HS256"}')}.${b64u(`x\n${MARKER}`)}.sig`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Resolves with the first message of an accepted connection, or with the
// HTTP status a refused handshake answered.
function connect(baseUrl, query = '') {
  return new Promise((resolve) => {
    const ws = new WebSocket(`${baseUrl.replace(/^http/, 'ws')}/${query}`);
    ws.once('message', (m) => resolve({ ws, first: JSON.parse(String(m)) }));
    ws.once('error', (err) => {
      const m = /Unexpected server response: (\d+)/.exec(err.message);
      resolve({ status: m ? Number(m[1]) : err.message });
    });
  });
}

async function login(baseUrl, user) {
  const r = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(user),
  });
  return (await r.json()).token;
}

function scenario(execPath) {
  let server;
  let token;
  let secret;
  let stdout = '';
  let stderr = '';
  const open = [];
  // Why each handshake refused so far was refused, in order: what the
  // server's log is expected to say (the words, or a pattern where the words
  // are the JavaScript engine's). And the tokens those handshakes carried,
  // which it must not.
  const reasons = [];
  const carried = [];

  // A handshake that should be refused, for `why`. Resolves with the HTTP
  // status it was refused with (undefined if it was let in).
  async function refused(query, why) {
    const c = await connect(server.baseUrl, query);
    if (c.ws) { open.push(c.ws); return undefined; }
    reasons.push(why);
    const sent = new URLSearchParams(query.replace(/^\?/, '')).get('token');
    if (sent) { carried.push(sent); }
    return c.status;
  }

  before(async () => {
    server = await startServer({ execPath, users: [OWNER, LEAVER], waitForScan: false });
    server.proc.stdout.on('data', (chunk) => { stdout += chunk; });
    server.proc.stderr.on('data', (chunk) => { stderr += chunk; });
    token = await login(server.baseUrl, OWNER);
    assert.ok(token, 'login returned a token');
    // The server's own signing secret: what it takes to make a token that
    // only the server itself could have signed.
    ({ secret } = JSON.parse(await fs.readFile(path.join(server.tmpDir, 'config.json'), 'utf8')));
    assert.ok(secret, 'the server wrote its secret to its config');
  });

  after(async () => {
    for (const ws of open) { ws.terminate(); }
    await server?.stop();
  });

  test('a connection without a token is refused', async () => {
    assert.equal(await refused('', 'no token'), 401);
  });

  test('a connection with a bad token is refused', async () => {
    assert.equal(await refused('?token=not-a-jwt', 'a token that does not verify ("jwt malformed")'), 401);
  });

  test('so is one whose token cannot even be decoded', async () => {
    assert.equal(await refused(`?token=${UNDECODABLE}`, /^a token that does not verify \(".+"\)$/), 401);
  });

  test('a valid token is accepted and gets a jukebox session token for its user', async () => {
    const a = await connect(server.baseUrl, `?token=${token}`);
    assert.ok(a.ws, `refused: ${a.status}`);
    open.push(a.ws);
    assert.match(a.first.code, /^[\w-]{8}$/);
    const session = jwt.decode(a.first.token);
    assert.equal(session.username, OWNER.username);
    assert.equal(session.jukebox, true);
  });

  test('?code= naming a connected session is refused; an unused code is not', async () => {
    const a = await connect(server.baseUrl, `?token=${token}`);
    assert.ok(a.ws, `refused: ${a.status}`);
    open.push(a.ws);
    assert.equal(await refused(`?token=${token}&code=${a.first.code}`, 'a code that is in use'), 401);
    const b = await connect(server.baseUrl, `?token=${token}&code=unused-code`);
    assert.ok(b.ws, `refused: ${b.status}`);
    open.push(b.ws);
  });

  test('the token of a shared-playlist link is refused', async () => {
    const made = await fetch(`${server.baseUrl}/api/v1/share`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-access-token': token },
      body: JSON.stringify({ playlist: ['testlib/anything.mp3'] }),
    });
    assert.equal(made.status, 200);
    const { playlistId } = await made.json();
    // What anyone who opens the link is handed, with no login.
    const link = await fetch(`${server.baseUrl}/api/v1/shared/${playlistId}`);
    assert.equal(link.status, 200);
    const shareToken = (await link.json()).token;
    // The server signed it, in the sharer's name: only its kind is wrong.
    const claims = jwt.verify(shareToken, secret);
    assert.equal(claims.shareToken, true);
    assert.equal(claims.username, OWNER.username);
    assert.equal(await refused(`?token=${shareToken}`, 'a shared-playlist token'), 401);
  });

  test('the session token of an accepted connection does not open another', async () => {
    const a = await connect(server.baseUrl, `?token=${token}`);
    assert.ok(a.ws, `refused: ${a.status}`);
    open.push(a.ws);
    assert.equal(await refused(`?token=${a.first.token}`, 'a remote-control guest token'), 401);
    // Not because its session is over: at the auth wall the token is good.
    const ping = await fetch(`${server.baseUrl}/api/v1/ping`, { headers: { 'x-access-token': a.first.token } });
    assert.equal(ping.status, 200);
  });

  test('the token of an account that has been removed is refused', async () => {
    const leaver = await login(server.baseUrl, LEAVER);
    const a = await connect(server.baseUrl, `?token=${leaver}`);
    assert.ok(a.ws, `refused while the account was there: ${a.status}`);
    a.ws.terminate();
    const removed = await fetch(`${server.baseUrl}/api/v1/admin/users`, {
      method: 'DELETE', headers: { 'Content-Type': 'application/json', 'x-access-token': token },
      body: JSON.stringify({ username: LEAVER.username }),
    });
    assert.equal(removed.status, 200);
    assert.equal(await refused(`?token=${leaver}`, 'a token for an account that does not exist'), 401);
  });

  test('a token the server signed is refused unless it is an account\'s login, whatever it carries', async () => {
    const sign = (claims) => jwt.sign(claims, secret);
    // The signing is good: a token made here that holds nothing but an
    // account's name is let in.
    const plain = await connect(server.baseUrl, `?token=${sign({ username: OWNER.username })}`);
    assert.ok(plain.ws, `refused: ${plain.status}`);
    open.push(plain.ws);

    // What the token says, and why that is turned away.
    const cases = [
      [{ username: OWNER.username, jukebox: true }, 'a remote-control guest token'],
      [{ username: OWNER.username, shareToken: true, playlistId: 'x' }, 'a shared-playlist token'],
      // As the server makes them (no name), and with an account's name added.
      [{ federationGuest: true, federationKeyId: 1 }, 'a federation guest token'],
      [{ username: OWNER.username, federationGuest: true, federationKeyId: 1 }, 'a federation guest token'],
      [{}, 'a token that names nobody'],
      [{ username: '' }, 'a token that names nobody'],
      [{ username: 42 }, 'a token that names nobody'],
      [{ username: 'nobody-by-this-name' }, 'a token for an account that does not exist'],
    ];
    for (const [claims, why] of cases) {
      assert.equal(await refused(`?token=${sign(claims)}`, why), 401, JSON.stringify(claims));
    }
  });

  test('a server with no accounts takes anyone, and does not look at a token', async () => {
    const anyone = await startServer({ execPath, waitForScan: false });
    const sockets = [];
    try {
      for (const query of ['', '?token=not-a-jwt']) {
        const a = await connect(anyone.baseUrl, query);
        assert.ok(a.ws, `refused (${query || 'no token'}): ${a.status}`);
        sockets.push(a.ws);
        const session = jwt.decode(a.first.token);
        assert.equal(session.username, 'mstream-user');
        assert.equal(session.jukebox, true);
      }
    } finally {
      for (const ws of sockets) { ws.terminate(); }
      await anyone.stop();
    }
  });

  test('each refusal is logged on one line with its reason, and never with the token', async () => {
    const guest = jwt.sign({ username: OWNER.username, jukebox: true }, secret);
    assert.equal(await refused(`?token=${guest}`, 'a remote-control guest token'), 401);
    // One warning for each handshake refused above, in the order they came.
    const logged = () => stdout.replace(ANSI_COLOURS, '').split(/\r?\n/)
      .map((line) => / warn: Jukebox connection refused from \S+: (.*)$/.exec(line)?.[1])
      .filter((why) => why !== undefined);
    for (let i = 0; i < 200 && logged().length < reasons.length; i++) { await sleep(25); }
    const seen = logged();
    assert.equal(seen.length, reasons.length, `${JSON.stringify(seen)} for ${reasons.map(String).join(' | ')}`);
    seen.forEach((why, i) => {
      if (reasons[i] instanceof RegExp) { assert.match(why, reasons[i]); } else { assert.equal(why, reasons[i]); }
    });
    const output = stdout + stderr;
    for (const sent of carried) {
      assert.ok(!output.includes(sent), `a token is in the server's output: ${sent}`);
    }
    // Nor what a token said once decoded: the text after its line break.
    assert.ok(!output.includes(MARKER), 'part of a token\'s payload is in the server\'s output');
    // Turning someone away is not a failure of the server's: no error line, no stack.
    assert.doesNotMatch(output, /WS Connection Failed/);
  });

  test('the handshake prints no DEP0169 url.parse() warning', () => {
    assert.doesNotMatch(stderr, /DEP0169/);
  });
}

describe('node', () => scenario(process.execPath));
describe('bun', { skip: noBun }, () => scenario(BUN_BIN));
