/**
 * What a shared-playlist link's token reaches (the share block of the auth
 * wall, src/api/auth.js).
 *
 * The token goes to anyone who opens the link, and a request made with it
 * runs as the account that shared. It is meant to open one playlist: its
 * files, their metadata, the playlist as a download, cover art. The wall let
 * the whole metadata route through, so the token read the tags of any file
 * the account can see, with the account's own rating of it, for the asking
 * of a path.
 *
 * Pinned here: metadata is answered for the playlist's files, by the string
 * the playlist holds, and refused (401) for anything else; a refusal is one
 * warn line with the reason and neither the token nor the share's id; the
 * playlist's files still stream and download, the shared page still loads,
 * one share's token does not read another share's file, and a login is
 * unaffected.
 *
 * Runs under this Node, and under bun where installed: the shipped binaries
 * are Bun builds.
 */

import { describe, before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { startServer } from '../helpers/server.mjs';
import { BUN_BIN, noBun } from '../helpers/bun.mjs';

const OWNER = { username: 'share-owner', password: 'pw-share-owner' };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function scenario(execPath) {
  let server;
  let ownerToken;
  let shared;      // a file that is in the share
  let other;       // a file of the same library that is not
  let third;       // a file in a second share
  let share;       // { playlistId, token }
  let secondShare;
  let output = '';

  // A request with `token` in the header, or in the body when `inBody` says so.
  async function call(method, route, { token, body, inBody = false } = {}) {
    const headers = {};
    if (token && !inBody) { headers['x-access-token'] = token; }
    const payload = body === undefined ? undefined : (inBody ? { ...body, token } : body);
    if (payload !== undefined) { headers['Content-Type'] = 'application/json'; }
    const r = await fetch(`${server.baseUrl}${route}`, { method, headers, body: payload === undefined ? undefined : JSON.stringify(payload) });
    const text = await r.text();
    let json; try { json = JSON.parse(text); } catch { json = null; }
    return { status: r.status, json, text };
  }
  const metadata = (filepath, token, opts = {}) => call('POST', '/api/v1/db/metadata', { token, body: { filepath }, ...opts });

  before(async () => {
    server = await startServer({ execPath, dlnaMode: 'disabled', users: [OWNER], extraConfig: { writeLogs: true } });
    server.proc.stdout.on('data', (chunk) => { output += chunk; });
    server.proc.stderr.on('data', (chunk) => { output += chunk; });
    ownerToken = (await call('POST', '/api/v1/auth/login', { body: OWNER })).json.token;
    assert.ok(ownerToken, 'login returned a token');
    const files = (await call('POST', '/api/v1/file-explorer/recursive', { token: ownerToken, body: { directory: '/testlib' } })).json;
    assert.ok(Array.isArray(files) && files.length >= 3, `the test library has files: ${JSON.stringify(files)}`);
    [shared, third] = files;
    other = files[files.length - 1];
    // The account's own mark on a file it never shared.
    assert.equal((await call('POST', '/api/v1/db/rate-song', { token: ownerToken, body: { filepath: other, rating: 9 } })).status, 200);
    const make = async (playlist) => {
      const r = await call('POST', '/api/v1/share', { token: ownerToken, body: { playlist } });
      assert.equal(r.status, 200);
      return r.json;
    };
    share = await make([shared]);
    secondShare = await make([third]);
  });

  after(async () => { await server?.stop(); });

  test('the metadata of a file in the playlist is answered, as the shared page asks for it', async () => {
    // What anyone who opens the link is handed, with no login.
    const link = await call('GET', `/api/v1/shared/${share.playlistId}`);
    assert.equal(link.status, 200);
    assert.deepEqual(link.json.playlist, [shared]);
    // The page sends the token in the body, with the entry as the playlist has it.
    const inBody = await metadata(link.json.playlist[0], link.json.token, { inBody: true });
    assert.equal(inBody.status, 200, inBody.text);
    assert.equal(inBody.json.filepath, shared);
    assert.equal(typeof inBody.json.metadata.title, 'string');
    const inHeader = await metadata(shared, share.token);
    assert.equal(inHeader.status, 200, inHeader.text);
    assert.deepEqual(inHeader.json, inBody.json);
  });

  test('the metadata of any other file is refused, however it is asked for', async () => {
    // With a login the file is there, and so is the account's rating of it.
    const asOwner = await metadata(other, ownerToken);
    assert.equal(asOwner.status, 200);
    assert.equal(asOwner.json.metadata.rating, 9);

    const asked = {
      'a file of the same library': { filepath: other },
      'a file of another share': { filepath: third },
      'its own file written another way': { filepath: `./${shared}` },
      'its own file in another case': { filepath: shared.toUpperCase() },
      'its own file inside a list': { filepath: [shared] },
      'no file at all': {},
    };
    for (const [what, body] of Object.entries(asked)) {
      for (const inBody of [false, true]) {
        const r = await call('POST', '/api/v1/db/metadata', { token: share.token, body, inBody });
        assert.equal(r.status, 401, `${what}: ${r.text}`);
        assert.deepEqual(r.json, { error: 'Authentication Error' }, what);
      }
    }
    // No request body at all.
    const bare = await fetch(`${server.baseUrl}/api/v1/db/metadata`, { method: 'POST', headers: { 'x-access-token': share.token } });
    assert.equal(bare.status, 401);
  });

  test('one share\'s token does not read the other share\'s file', async () => {
    assert.equal((await metadata(third, secondShare.token)).status, 200);
    assert.equal((await metadata(shared, secondShare.token)).status, 401);
    assert.equal((await metadata(third, share.token)).status, 401);
  });

  test('the playlist still plays and downloads, and nothing else opened', async () => {
    const media = (file, token) => call('GET', `/media/${encodeURI(file)}`, { token });
    assert.equal((await media(shared, share.token)).status, 200);
    assert.equal((await media(other, share.token)).status, 401);
    assert.equal((await call('GET', '/api/v1/download/shared', { token: share.token })).status, 200);
    for (const [method, route, body] of [
      ['POST', '/api/v1/db/metadata/batch', [shared]],
      ['GET', '/api/v1/db/artists'],
      ['GET', '/api/v1/ping'],
      ['POST', '/api/v1/file-explorer', { directory: '/testlib' }],
    ]) {
      assert.equal((await call(method, route, { token: share.token, body })).status, 401, route);
    }
    // The page itself, which holds the playlist and the token for the browser.
    const page = await fetch(`${server.baseUrl}/shared/${share.playlistId}`);
    assert.equal(page.status, 200);
    assert.ok((await page.text()).includes(share.token), 'the shared page carries its token');
  });

  test('a login reads what it always did', async () => {
    for (const file of [shared, other, third]) {
      const r = await metadata(file, ownerToken);
      assert.equal(r.status, 200);
      assert.equal(typeof r.json.metadata.title, 'string', file);
    }
  });

  test('a refusal is one warn line with the reason, and neither the token nor the share\'s id', async () => {
    assert.equal((await metadata(other, share.token)).status, 401);
    assert.equal((await call('POST', '/api/v1/db/metadata', { token: share.token, body: {} })).status, 401);
    assert.equal((await call('GET', '/api/v1/db/artists', { token: share.token })).status, 401);

    const wanted = [
      `Refused a share link's POST /api/v1/db/metadata from \\S+: the metadata of a file that is not in its playlist \\(${JSON.stringify(other).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\)`,
      'Refused a share link\'s POST /api/v1/db/metadata from \\S+: metadata with no file named',
      'Refused a share link\'s GET /api/v1/db/artists from \\S+: not one of its playlist\'s files',
    ].map((source) => new RegExp(`^${source}$`));
    // The file transport writes one JSON object per line, and flushes
    // asynchronously: a last line that does not parse is one still being
    // written, and the loop reads again.
    const read = async () => {
      const dir = path.join(server.tmpDir, 'logs');
      let raw = '';
      for (const f of await fs.readdir(dir).catch(() => [])) { raw += await fs.readFile(path.join(dir, f), 'utf8'); }
      const lines = raw.split(/\r?\n/).filter(Boolean);
      const entries = [];
      lines.forEach((line, i) => {
        try { entries.push(JSON.parse(line)); } catch (err) { if (i !== lines.length - 1) { throw err; } }
      });
      return { raw, entries };
    };
    const missing = (entries) => wanted.filter((re) => !entries.some((e) => e.level === 'warn' && re.test(e.message)));
    let log = await read();
    for (let i = 0; i < 50 && missing(log.entries).length > 0; i++) {
      await sleep(100);
      log = await read();
    }
    assert.deepEqual(missing(log.entries).map(String), [], 'refusal lines missing from the log');
    for (const secret of [share.token, share.playlistId, secondShare.token, secondShare.playlistId]) {
      assert.ok(!log.raw.includes(secret), `in the log file: ${secret}`);
      assert.ok(!output.includes(secret), `on the console: ${secret}`);
    }
    assert.ok(!log.entries.some((e) => /^Server error on route/.test(e.message)), 'a refusal was logged as a crash');
  });
}

describe('node', () => scenario(process.execPath));
describe('bun', { skip: noBun }, () => scenario(BUN_BIN));
