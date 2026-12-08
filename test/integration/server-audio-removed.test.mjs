/**
 * Where Server Audio was, on a REAL server. It played on the machine the
 * server runs on: an engine the server started, the routes under
 * /api/v1/server-playback, the /server-remote page, three admin routes and
 * two settings. It is gone (docs/multiroom-plan.md, section 6).
 *
 * What these pin:
 *
 *   - a config file that still has its two settings boots, and loses them:
 *     they are taken out of the file, with one line in the log, a warning
 *     for an operator who had it switched on
 *   - its routes, its page and its script are what any address that names
 *     nothing is, to an admin as to anybody; the admin API neither reports
 *     its settings nor takes them
 *   - what the terminal player still asks, and is still answered. Its setup
 *     wizard (in the release this server ships with, 0.16, and those before
 *     it) sends its "server audio" choice with its other choices, whichever
 *     way the choice went, and stops at the first the server does not take:
 *     "off" is answered as done and changes nothing, "on" is refused in
 *     words the wizard shows. Its user screens send the per-user flag with
 *     every user they save: it is taken, kept and given back as it was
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

const LEG = { timeout: 300_000 };
const BOSS = { username: 'boss', password: 'pw-boss', admin: true };
const PLEB = { username: 'pleb', password: 'pw-pleb', admin: false };
// What the wizard shows its user, who gets on only by switching the choice off: the words say so.
const GONE = 'Server Audio is no longer part of mStream. Turn it off to continue.';
const SWITCH = '/api/v1/admin/config/auto-boot-server-audio';

function scenario(execPath) {
  let server;
  const tokens = {};

  /** One request: { status, body, text }. As the admin unless `token` says otherwise (null: no login). */
  async function ask(method, url, { token = tokens.boss, body = undefined } = {}) {
    const response = await fetch(`${server.baseUrl}${url}`, {
      method,
      headers: { ...(token ? { 'x-access-token': token } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'manual',
    });
    const text = await response.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch (_err) { /* not JSON: `text` has it */ }
    return { status: response.status, body: parsed, text };
  }
  const configFile = async () => JSON.parse(await fs.readFile(path.join(server.tmpDir, 'config.json'), 'utf8'));
  const users = async () => (await ask('GET', '/api/v1/admin/users')).body;

  before(async () => {
    server = await startServer({
      execPath, waitForScan: false, users: [BOSS, PLEB],
      // As an upgrade brings them: the feature switched on, and its port changed.
      extraConfig: { autoBootServerAudio: true, rustPlayerPort: 4444 },
    });
    for (const who of [BOSS, PLEB]) {
      const answer = await ask('POST', '/api/v1/auth/login', { token: null, body: { username: who.username, password: who.password } });
      assert.equal(answer.status, 200, `logging in as ${who.username}`);
      tokens[who.username] = answer.body.token;
    }
  });
  after(async () => { await server?.stop(); });

  test('a config file that still has its two settings boots, and loses them, with one line in the log', async () => {
    const cfg = await configFile();
    assert.ok(!('autoBootServerAudio' in cfg) && !('rustPlayerPort' in cfg), JSON.stringify(Object.keys(cfg)));
    assert.ok('storage' in cfg && 'secret' in cfg, 'the rest of the file is intact');
    const log = (await ask('GET', '/api/v1/admin/logs/recent?since=0')).body.entries;
    const lines = log.filter((entry) => String(entry.message).includes('Server Audio was removed'));
    assert.equal(lines.length, 1, JSON.stringify(lines));
    assert.equal(lines[0].message, '[config] Server Audio was removed from mStream; dropping autoBootServerAudio=true, rustPlayerPort from the config file. '
      + 'The /server-remote page and /api/v1/server-playback are gone with it.');
    assert.equal(lines[0].level, 'warn', 'it was switched on: whoever runs the server has lost a page they used');
    // Nothing was started for it, and nothing says it tried to.
    assert.deepEqual(log.filter((entry) => /\[server-audio\]|mstream-player/i.test(String(entry.message))).map((entry) => entry.message), []);
  });

  test('its routes, its page and its script are gone: to an admin they are what any address that names nothing is', async () => {
    const nothing = await ask('GET', '/api/v1/no-such-route');
    assert.equal(nothing.status, 404);
    for (const [method, url, body] of [
      ['GET', '/api/v1/server-playback/status'], ['GET', '/api/v1/server-playback/queue'], ['POST', '/api/v1/server-playback/pause', {}],
      ['POST', '/api/v1/server-playback/play', { file: 'testlib/x.mp3' }], ['POST', '/api/v1/server-playback/queue/add', { file: 'testlib/x.mp3' }],
      ['POST', '/api/v1/server-playback/seek', { position: 1 }], ['POST', '/api/v1/server-playback/volume', { volume: 0.5 }],
      ['GET', '/server-remote'], ['GET', '/assets/js/mstream.server-audio.js'],
      ['GET', '/api/v1/admin/server-audio/info'], ['POST', '/api/v1/admin/config/rust-player-port', { rustPlayerPort: 4444 }],
    ]) {
      const answer = await ask(method, url, { body });
      assert.equal(answer.status, 404, `${method} ${url}: ${answer.text.slice(0, 120)}`);
      // (And to whoever has no login, what every address behind the wall is: nothing is said of it.)
      if (url.startsWith('/api/')) { assert.equal((await ask(method, url, { token: null, body })).status, 401, `${method} ${url} with no login`); }
    }
    const settings = (await ask('GET', '/api/v1/admin/config')).body;
    assert.ok(!('autoBootServerAudio' in settings) && !('rustPlayerPort' in settings), 'the admin API reports neither setting');
    assert.equal(typeof settings.port, 'number', 'and still reports the rest');
    // The web app's page names nothing of it. (The page is asked for with the login as a cookie, as a browser has it.)
    const page = await fetch(`${server.baseUrl}/`, { headers: { Cookie: `x-access-token=${tokens.boss}` } });
    const html = await page.text();
    assert.equal(page.status, 200);
    assert.ok(html.includes('alpha/m.js'), 'the web app\'s page');
    assert.ok(!/server-audio|server-remote|setupServerAudioPanel|serverAudio/i.test(html), 'and nothing of Server Audio in it');
  });

  test('the setup wizard\'s question: "off" is done and changes nothing, "on" is refused in words it can show', async () => {
    const before = JSON.stringify(await configFile());
    const off = await ask('POST', SWITCH, { body: { autoBootServerAudio: false } });
    assert.deepEqual([off.status, off.body], [200, {}]);
    const on = await ask('POST', SWITCH, { body: { autoBootServerAudio: true } });
    assert.deepEqual([on.status, on.body], [400, { error: GONE }]);
    // What is no answer to the question is refused as a body the route cannot read, as before.
    for (const body of [{}, { autoBootServerAudio: 'maybe' }, { autoBootServerAudio: false, more: 1 }, { enabled: true }]) {
      const answer = await ask('POST', SWITCH, { body });
      assert.equal(answer.status, 400, `${JSON.stringify(body)}: ${answer.text.slice(0, 120)}`);
      assert.notEqual(answer.body.error, GONE, JSON.stringify(body));
    }
    // A request with no body at all is refused as an empty one is, word for word.
    const empty = await ask('POST', SWITCH, { body: {} });
    const none = await ask('POST', SWITCH);
    assert.deepEqual([none.status, none.body], [400, empty.body], none.text.slice(0, 120));
    assert.match(String(empty.body.error), /autoBootServerAudio/, 'and the refusal names what it wanted');
    // It is an admin's route, as it was.
    assert.equal((await ask('POST', SWITCH, { token: tokens.pleb, body: { autoBootServerAudio: false } })).status, 403);
    assert.equal((await ask('POST', SWITCH, { token: null, body: { autoBootServerAudio: false } })).status, 401);
    assert.equal(JSON.stringify(await configFile()), before, 'none of it wrote to the config file');
  });

  test('the user screens\' flag is taken, kept and given back as it was', async () => {
    // A new user, as the terminal player's user screen sends one: every flag named.
    const made = await ask('PUT', '/api/v1/admin/users', { body: { username: 'dj', password: 'pw-dj', vpaths: ['testlib'], admin: false, allowMkdir: true, allowUpload: true, allowServerAudio: true } });
    assert.equal(made.status, 200, made.text);
    assert.equal((await users()).dj.allowServerAudio, true);
    assert.equal((await users()).pleb.allowServerAudio, false, 'opt-in: an account made without it does not have it');
    // The five flags its access screen sets as one.
    const access = (flags) => ask('POST', '/api/v1/admin/users/access', { body: { username: 'dj', admin: false, allowMkdir: true, allowUpload: true, allowFileModify: true, ...flags } });
    assert.equal((await access({ allowServerAudio: false })).status, 200);
    assert.equal((await users()).dj.allowServerAudio, false);
    assert.equal((await access({ allowServerAudio: true })).status, 200);
    assert.equal((await users()).dj.allowServerAudio, true);
    // A request that does not name it leaves the user without it, as before: whoever saves one flag echoes them all.
    assert.equal((await access({})).status, 200);
    assert.deepEqual((await users()).dj, { ...(await users()).dj, allowServerAudio: false, allowMkdir: true, allowUpload: true, admin: false });
    // It opens nothing: the account that has it gets what any account gets where Server Audio was.
    await access({ allowServerAudio: true });
    const login = await ask('POST', '/api/v1/auth/login', { token: null, body: { username: 'dj', password: 'pw-dj' } });
    assert.equal(login.status, 200);
    assert.equal((await ask('GET', '/api/v1/server-playback/status', { token: login.body.token })).status, 404);
    assert.equal((await ask('DELETE', '/api/v1/admin/users', { body: { username: 'dj' } })).status, 200);
  });
}

describe('where Server Audio was: node', LEG, () => scenario(process.execPath));
describe('where Server Audio was: bun', { ...LEG, skip: noBun }, () => scenario(BUN_BIN));
