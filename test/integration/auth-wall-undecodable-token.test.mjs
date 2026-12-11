/**
 * A token the JWT library cannot decode, at the auth wall (src/api/auth.js).
 *
 * jwt.decode() returns null for most text that is no token, but it throws
 * for a header that says `"typ":"JWT"` over a payload that is not JSON. The
 * wall asks looksLikeGuestToken() (src/state/federation-guest.js) about
 * every token it is shown, before it has checked anything, and that helper
 * decoded without a guard. So anyone who could reach the port got a 500 out
 * of it, and an error-level "Server error on route" with a stack in the log,
 * where an invalid token is a 401. The error's text is the JSON parser's
 * own, and under Node that quotes the payload back: a line break in the
 * payload was a line break in the log.
 *
 * Pinned here, for each slot the wall reads a token from: the 401; that the
 * log records an invalid token at warn, on lines of its own, with no error
 * line, no stack and nothing of what the sender put after a line end; that
 * a login still works; and that a server with no accounts ignores such a
 * token as it ignores any other text that is no token.
 *
 * Runs under this Node, and under bun where installed: the shipped binaries
 * are Bun builds. Bun's parser does not quote the payload in its error, so
 * what is checked about the text after a line end can only fail under Node;
 * the 401 and the shape of the log are checked under both.
 */

import { describe, before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { startServer } from '../helpers/server.mjs';
import { BUN_BIN, noBun } from '../helpers/bun.mjs';

const ADMIN = { username: 'wall-admin', password: 'pw-wall-admin' };

const b64u = (text) => Buffer.from(text).toString('base64url');
const HEADER = b64u('{"typ":"JWT","alg":"HS256"}');
// A JWT header over a payload that is not JSON: what the decode throws on.
const UNDECODABLE = `${HEADER}.${b64u('x')}.sig`;
// The same with a line end in the payload and a marker after it, for the
// parser's error to quote back: one for each character that ends a line for
// some reader of a log. JSON.stringify escapes the first two and leaves the
// other three as they are.
const MARKER = 'FORGED-LINE';
const LINE_ENDS = {
  'line-feed': '\n',
  'carriage-return': '\r',
  'next-line': String.fromCharCode(0x85),
  'line-separator': String.fromCharCode(0x2028),
  'paragraph-separator': String.fromCharCode(0x2029),
};
const withLineEnd = (end) => `${HEADER}.${b64u(`x${end}${MARKER}`)}.sig`;

// Where the wall reads a token from (api/auth.js readToken).
const SLOTS = ['header', 'query', 'cookie', 'body'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function scenario(execPath) {
  let server;
  let output = '';
  // The name of every request sent with a token that cannot be decoded.
  const sent = [];

  before(async () => {
    server = await startServer({
      execPath,
      dlnaMode: 'disabled',
      waitForScan: false,
      users: [ADMIN],
      extraConfig: { writeLogs: true },   // writeLogs: to assert HOW these are logged
    });
    server.proc.stdout.on('data', (chunk) => { output += chunk; });
    server.proc.stderr.on('data', (chunk) => { output += chunk; });
  });

  after(async () => { await server?.stop(); });

  // POST to a route behind the wall with `token` in one of its slots.
  // `probe` names the request in the log.
  async function ask(slot, token, probe) {
    const headers = { 'Content-Type': 'application/json' };
    const body = { filepath: 'testlib/nope.mp3' };
    let url = `${server.baseUrl}/api/v1/db/metadata?probe=${probe}`;
    if (slot === 'header') { headers['x-access-token'] = token; }
    if (slot === 'query') { url += `&token=${token}`; }
    if (slot === 'cookie') { headers.cookie = `x-access-token=${token}`; }
    if (slot === 'body') { body.token = token; }
    const r = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => null) };
  }

  // The same, for a token that cannot be decoded: remembered for the log.
  function askUndecodable(slot, token, probe) {
    sent.push(probe);
    return ask(slot, token, probe);
  }

  // The file transport writes one JSON object per line, and flushes
  // asynchronously: a last line that does not parse is one still being
  // written, and whoever is waiting reads again.
  async function logged() {
    const dir = path.join(server.tmpDir, 'logs');
    let raw = '';
    for (const f of await fs.readdir(dir).catch(() => [])) { raw += await fs.readFile(path.join(dir, f), 'utf8'); }
    const lines = raw.split(/\r?\n/).filter(Boolean);
    const entries = [];
    lines.forEach((line, i) => {
      try {
        entries.push(JSON.parse(line));
      } catch (err) {
        if (i !== lines.length - 1) { throw err; }
      }
    });
    return { raw, entries };
  }

  test('it is refused with 401 in every slot the wall reads', async () => {
    for (const slot of SLOTS) {
      const r = await askUndecodable(slot, UNDECODABLE, `${slot}-plain`);
      assert.equal(r.status, 401, `${slot}: ${JSON.stringify(r.body)}`);
      assert.deepEqual(r.body, { error: 'Authentication Error' }, slot);
    }
  });

  test('and so is one with a line end in its payload, of any kind', async () => {
    for (const slot of SLOTS) {
      const r = await askUndecodable(slot, withLineEnd('\n'), `${slot}-break`);
      assert.equal(r.status, 401, `${slot}: ${JSON.stringify(r.body)}`);
      assert.deepEqual(r.body, { error: 'Authentication Error' }, slot);
    }
    for (const [name, end] of Object.entries(LINE_ENDS)) {
      const r = await askUndecodable('header', withLineEnd(end), `end-${name}`);
      assert.equal(r.status, 401, `${name}: ${JSON.stringify(r.body)}`);
    }
  });

  test('a login still gets through', async () => {
    const login = await fetch(`${server.baseUrl}/api/v1/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(ADMIN),
    });
    assert.equal(login.status, 200);
    const r = await ask('header', (await login.json()).token, 'signed-in');
    assert.equal(r.status, 200, JSON.stringify(r.body));
  });

  test('the log records an invalid token at warn: no error line, no stack, no line of the sender\'s', async () => {
    const r = await askUndecodable('header', withLineEnd('\n'), 'for-the-log');
    assert.equal(r.status, 401);

    // Each refused request leaves two lines: the wall's, with the reason,
    // and the terminal handler's, with the request.
    const refusals = (entries) => entries.filter((e) => e.message.startsWith('Rejected invalid token from '));
    const about = (entries, probe) => entries.filter((e) => e.message.includes(`probe=${probe}`));
    let log = await logged();
    for (let i = 0; i < 50; i++) {
      if (refusals(log.entries).length >= sent.length && sent.every((probe) => about(log.entries, probe).length > 0)) { break; }
      await sleep(100);
      log = await logged();
    }

    for (const probe of sent) {
      const mine = about(log.entries, probe);
      assert.equal(mine.length, 1, `${probe}: ${JSON.stringify(mine)}`);
      assert.equal(mine[0].level, 'warn', probe);
      assert.equal(mine[0].stack, undefined, probe);
      assert.match(mine[0].message, /^Rejected POST \/api\/v1\/db\/metadata\?probe=\S+ \(.*\) — 401: Authentication Error$/, probe);
    }
    const reasons = refusals(log.entries);
    assert.equal(reasons.length, sent.length, JSON.stringify(reasons));
    for (const e of reasons) {
      assert.equal(e.level, 'warn');
      assert.equal(e.stack, undefined);
      // The reason is quoted, the whole of it is on the one line, and the
      // line holds nothing a terminal or a log viewer would act on.
      assert.match(e.message, /^Rejected invalid token from \S+ on \/api\/v1\/db\/metadata: ".+"$/);
      assert.match(e.message, /^[\x20-\x7e]*$/);
    }
    // Nothing the sender put after a line end, in the file or on the console.
    assert.ok(!log.raw.includes(MARKER), 'what followed a line end in the payload is in the log file');
    assert.ok(!output.includes(MARKER), 'what followed a line end in the payload is in the console output');
    assert.ok(!/Server error on route/.test(log.raw + output), 'a request was logged as a crash');
  });

  test('a server with no accounts ignores it, like any other text that is no token', async () => {
    const anyone = await startServer({ execPath, dlnaMode: 'disabled', waitForScan: false });
    try {
      for (const token of ['not-a-jwt', UNDECODABLE, withLineEnd('\n')]) {
        const r = await fetch(`${anyone.baseUrl}/api/`, { headers: { 'x-access-token': token } });
        assert.equal(r.status, 200, token);
        assert.equal((await r.json()).user.username, 'mstream-user', token);
      }
    } finally {
      await anyone.stop();
    }
  });
}

describe('node', () => scenario(process.execPath));
describe('bun', { skip: noBun }, () => scenario(BUN_BIN));
