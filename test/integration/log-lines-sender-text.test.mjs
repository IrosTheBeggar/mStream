/**
 * Text a sender chose, in two of the server's log lines.
 *
 * 1. A failed login (src/api/auth.js) logged the submitted username as it
 *    came, with a stack. Failing a login takes no login, so anyone who could
 *    reach the port could end that line with a line break and write what
 *    looked like a line of the server's own after it. And a login request
 *    with no JSON body at all was a 500 with an error-level stack.
 * 2. The terminal error handler (src/server.js) logs the address of every
 *    request it turns away, query string and all, and credentials travel
 *    there: `?token=` (the web app's media and download links), the phone
 *    app's `__lt`, a jukebox `code`. It also logs the client's user-agent,
 *    and a header may hold bytes above 0x7f, the C1 controls among them.
 *
 * Pinned here: a failed login is a 401 and one warn line, with the name
 * quoted (its letters readable, whatever the script), the reason, no stack
 * and nothing of what followed a line end; a refused request's line names
 * its route and its other parameters and none of the credentials; a
 * user-agent reaches the log with its control characters written out.
 *
 * Runs under this Node, and under bun where installed: the shipped binaries
 * are Bun builds.
 */

import { describe, before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { startServer } from '../helpers/server.mjs';
import { rawRequest } from '../helpers/raw-request.mjs';
import { BUN_BIN, noBun } from '../helpers/bun.mjs';

const ADMIN = { username: 'log-admin', password: 'pw-log-admin' };

const ch = (...codes) => String.fromCharCode(...codes);
// Controls, format characters, line and paragraph separators: what a log
// line must not hold as itself.
const INVISIBLE = /[\p{C}\p{Zl}\p{Zp}]/u;
// What a forged line would begin with.
const FORGED = '2026-01-01T00:00:00.000Z info: FORGED-LINE';
// A name in Cyrillic, built from code points so this file stays ASCII.
const IVAN = ch(0x438, 0x432, 0x430, 0x43d);
const MARKERS = ['FORGED-LINE', 'AFTER-SEPARATOR', 'KEY-MARK', 'UA-MARK'];
const SECRETS = ['LOOPBACK-SECRET', 'JUKE-CODE', 'ENCODED-KEY-SECRET', 'BRACKET-SECRET'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function scenario(execPath) {
  let server;
  let token;
  let output = '';

  const login = (body) => fetch(`${server.baseUrl}/api/v1/auth/login`, {
    method: 'POST',
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });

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
    token = (await (await login(ADMIN)).json()).token;
    assert.ok(token, 'login returned a token');
  });

  after(async () => { await server?.stop(); });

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

  // The log once `enough(entries)` holds, or as it stands after five seconds.
  async function logOnce(enough) {
    let log = await logged();
    for (let i = 0; i < 50 && !enough(log.entries); i++) {
      await sleep(100);
      log = await logged();
    }
    return log;
  }

  test('a failed login is one warn line: the name quoted, the reason, no stack, no line of the sender\'s', async () => {
    const attempts = [
      // a line break, and what a line of the server's own would begin with
      { username: `intruder-lf\n${FORGED}`, password: 'p' },
      // a line end JSON.stringify leaves alone, then a terminal escape
      { username: `intruder-ls${ch(0x2028)}AFTER-SEPARATOR${ch(0x1b)}[31m`, password: 'p' },
      // a direction override inside a name that is otherwise people's letters
      { username: `${IVAN}${ch(0x202e)}-rtl`, password: 'p' },
      // a real account, the wrong password
      { username: ADMIN.username, password: 'not-the-password' },
      // a key the schema does not know: its name comes back in the reason
      { username: 'intruder-key', password: 'p', 'evil\nKEY-MARK': 1 },
      // no name
      { password: 'p' },
      // no body at all
      undefined,
    ];
    for (const r of await Promise.all(attempts.map(login))) {
      assert.equal(r.status, 401);
      assert.deepEqual(await r.json(), { error: 'Login Failed' });
    }

    const failed = (entries) => entries.filter((e) => e.message.startsWith('Failed login attempt from '));
    const log = await logOnce((entries) => failed(entries).length >= attempts.length);
    const lines = failed(log.entries);
    assert.equal(lines.length, attempts.length, JSON.stringify(lines));
    for (const e of lines) {
      assert.equal(e.level, 'warn');
      assert.equal(e.stack, undefined);
      assert.doesNotMatch(e.message, INVISIBLE);
      assert.match(e.message, /^Failed login attempt from \S+\. Username: (".*"|\(none\)) \(".+"\)$/);
    }
    const said = lines.map((e) => e.message.replace(/^Failed login attempt from \S+\. /, '')).sort();
    assert.deepEqual(said, [
      'Username: "intruder-key" ("\\"evil")',
      'Username: "intruder-lf" ("user not found")',
      'Username: "intruder-ls" ("user not found")',
      `Username: "${IVAN}\\u202e-rtl" ("user not found")`,
      `Username: "${ADMIN.username}" ("Authentication Error: Passwords do not match")`,
      'Username: (none) ("\\"username\\" is required")',
      'Username: (none) ("\\"value\\" is required")',
    ].sort());
    // A refusal is not a failure of the server's.
    assert.ok(!log.entries.some((e) => /^(Login could not be checked|Server error on route)/.test(e.message)), 'a failed login was logged as a failure');
    // On the console each of them is one line too.
    assert.ok(!output.split(/\r?\n/).some((line) => line.startsWith(FORGED)), 'a line of the sender\'s is on the console');
  });

  test('a refused request is logged with its route and without the credentials in its address', async () => {
    const made = await fetch(`${server.baseUrl}/api/v1/share`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-access-token': token },
      body: JSON.stringify({ playlist: ['testlib/anything.mp3'] }),
    });
    const shareToken = (await made.json()).token;
    assert.ok(shareToken, 'share creation returns its token');

    // A share token where it may not go, a login token that is not quite one,
    // and the other ways a credential is written into a query string.
    const share = await rawRequest(server.port, `/api/v1/db/artists?probe=share&token=${shareToken}`);
    const almost = await rawRequest(server.port, `/api/v1/db/artists?probe=almost&token=${token}x&keep=this`);
    const keys = await rawRequest(server.port,
      '/api/v1/db/artists?probe=keys&__lt=LOOPBACK-SECRET&code=JUKE-CODE&%74oken=ENCODED-KEY-SECRET&token[]=BRACKET-SECRET&keep=this');
    assert.deepEqual([share.status, almost.status, keys.status], [401, 401, 401]);
    // A good token in the address of a request its route then turns away.
    const invalid = await fetch(`${server.baseUrl}/api/v1/share?probe=invalid&token=${token}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    });
    assert.equal(invalid.status, 400);

    const about = (entries, probe) => entries.filter((e) => e.message.includes(`probe=${probe}`));
    const probes = ['share', 'almost', 'keys', 'invalid'];
    const log = await logOnce((entries) => probes.every((probe) => about(entries, probe).length > 0));
    const line = (probe) => {
      const mine = about(log.entries, probe);
      assert.equal(mine.length, 1, `${probe}: ${JSON.stringify(mine)}`);
      assert.equal(mine[0].level, 'warn', probe);
      return mine[0].message;
    };
    assert.match(line('share'), /^Rejected GET \/api\/v1\/db\/artists\?probe=share&token=<redacted> \(.*\) — 401: Authentication Error$/);
    assert.match(line('almost'), /^Rejected GET \/api\/v1\/db\/artists\?probe=almost&token=<redacted>&keep=this \(.*\) — 401: Authentication Error$/);
    assert.match(line('keys'),
      /^Rejected GET \/api\/v1\/db\/artists\?probe=keys&__lt=<redacted>&code=<redacted>&%74oken=<redacted>&token\[\]=<redacted>&keep=this \(.*\) — 401: Authentication Error$/);
    assert.match(line('invalid'), /^Rejected POST \/api\/v1\/share\?probe=invalid&token=<redacted> \(.*\) — 400: "playlist" is required$/);

    for (const secret of [shareToken, token, ...SECRETS]) {
      assert.ok(!log.raw.includes(secret), `in the log file: ${secret}`);
      assert.ok(!output.includes(secret), `on the console: ${secret}`);
    }
  });

  test('a user-agent reaches the log with its control characters written out', async () => {
    // Bytes above 0x7f are allowed in a header: 0x9b opens a terminal escape
    // sequence, 0x85 ends a line for some readers.
    const r = await rawRequest(server.port, '/api/v1/ping?probe=agent', {
      headers: { 'User-Agent': `agent${ch(0x9b)}31m${ch(0x85)}UA-MARK` },
    });
    assert.equal(r.status, 401);
    const log = await logOnce((entries) => entries.some((e) => e.message.includes('probe=agent')));
    const mine = log.entries.filter((e) => e.message.includes('probe=agent'));
    assert.equal(mine.length, 1, JSON.stringify(mine));
    assert.match(mine[0].message, /^Rejected GET \/api\/v1\/ping\?probe=agent \(\S+ agent\\u009b31m\) — 401: Authentication Error$/);

    // An ordinary one is logged as it always was.
    const plain = await fetch(`${server.baseUrl}/api/v1/ping?probe=plain-agent`);
    assert.equal(plain.status, 401);
    const after = await logOnce((entries) => entries.some((e) => e.message.includes('probe=plain-agent')));
    assert.match(after.entries.find((e) => e.message.includes('probe=plain-agent')).message,
      /^Rejected GET \/api\/v1\/ping\?probe=plain-agent \(\S+ node\) — 401: Authentication Error$/);
  });

  test('nothing that followed a line end is anywhere in what the server wrote', async () => {
    // Its own refused request, so that this stands when run by itself.
    const r = await login({ username: `last\n${FORGED}`, password: 'p' });
    assert.equal(r.status, 401);
    const log = await logOnce((entries) => entries.some((e) => e.message.includes('Username: "last"')));
    assert.ok(log.entries.some((e) => e.message.includes('Username: "last"')), 'the refusal was not logged');
    for (const marker of MARKERS) {
      assert.ok(!log.raw.includes(marker), `in the log file: ${marker}`);
      assert.ok(!output.includes(marker), `on the console: ${marker}`);
    }
  });
}

describe('node', () => scenario(process.execPath));
describe('bun', { skip: noBun }, () => scenario(BUN_BIN));
