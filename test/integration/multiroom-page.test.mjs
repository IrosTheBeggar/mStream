/**
 * The page a group is played from, on a REAL server: GET /group, asked the
 * way a browser asks for a page (the login rides in the cookie the login
 * route set), and everything that page then loads. The unit suites cover the
 * parts alone (test/unit/multiroom-page for the route and the rewrite,
 * webapp-group-player, webapp-multiroom-core and webapp-speakers for the
 * scripts); this covers what only a server can show.
 *
 * What these pin:
 *
 *   - /group is behind the login wall: somebody with no login is sent to the
 *     login page, as from the player's own page; an account gets the web app
 *     with the group player in the browser player's place, for its own group
 *     or for the group the address names; a shared-playlist link's token is
 *     no login for it, wherever it is put
 *   - /group/ is sent to /group, with what it asked for
 *   - an address that names no group is a 404, and while multiroom is off
 *     there is no such page at all
 *   - on a server with no accounts the page is there for whoever asks
 *   - EVERY script and style sheet the page names is served by the same
 *     server (the Sendspin client, the group player, the core, the panel
 *     among them), and the page's own files are the ones in the repository
 *   - the player's own page gets the Speakers entry and no group player
 *   - `start` on a queue add, on a real engine: into an empty queue the
 *     first track plays; into one that has tracks nothing is interrupted
 *
 * Runs under this Node, and under bun where installed: the shipped binaries
 * are Bun builds.
 */

import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../helpers/server.mjs';
import { BUN_BIN, noBun } from '../helpers/bun.mjs';
import { encodeTone } from '../helpers/ffmpeg.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const LEG = { timeout: 600_000 };
const SLOW = 90_000;

const BOSS = { username: 'boss', password: 'pw-boss', admin: true, vpaths: ['testlib', 'rooms'] };
const PAUL = { username: 'paul', password: 'pw-paul', admin: false, vpaths: ['testlib', 'rooms'] };
const LONG = 'rooms/Long Player.mp3';
const OTHER = 'rooms/Another One.mp3';

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
async function until(check, what, ms = 30_000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) { return value; }
    if (Date.now() > end) { assert.fail(`still waiting for ${what} after ${ms} ms`); }
    await sleep(50);
  }
}

function scenario(execPath) {
  let dir;
  let server;
  let off;
  let noAccounts;
  const tokens = {};

  async function login(srv, user) {
    const response = await fetch(`${srv.baseUrl}/api/v1/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: user.username, password: user.password }),
    });
    assert.equal(response.status, 200, `logging in as ${user.username}`);
    // What a browser keeps of it, and sends with every page it asks this server for.
    assert.match(response.headers.get('set-cookie') || '', /^x-access-token=/, 'the login sets the cookie a page request rides on');
    return (await response.json()).token;
  }
  /** A page, asked for as a browser does: resolves with { status, type, to, text }; `to` is where a redirect says to go, as it says it. */
  async function page(srv, url, who) {
    const response = await fetch(`${srv.baseUrl}${url}`, { headers: who ? { Cookie: `x-access-token=${tokens[who.username]}` } : {}, redirect: 'manual' });
    return { status: response.status, type: response.headers.get('content-type') || '', to: response.headers.get('location'), text: await response.text() };
  }
  /** Where a browser that was at `from` ends up when it is told to go `to` (the gate says it relative to where the browser is). */
  const lands = (from, to) => {
    const url = new URL(to, `http://host${from}`);
    return url.pathname + url.search;
  };
  const api = async (who, method, url, body) => {
    const response = await fetch(`${server.baseUrl}/api/v1/multiroom${url}`, {
      method, headers: { 'x-access-token': tokens[who.username], ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };

  before(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mstream-group-page-'));
    const tags = (title) => ['-metadata', `title=${title}`, '-metadata', 'artist=The Rooms', '-metadata', 'album=Tests'];
    await encodeTone({ outPath: path.join(dir, 'Long Player.mp3'), freq: 330, duration: 40, metaArgs: tags('Long Player') });
    await encodeTone({ outPath: path.join(dir, 'Another One.mp3'), freq: 550, duration: 20, metaArgs: tags('Another One') });
    [server, off, noAccounts] = await Promise.all([
      startServer({ execPath, users: [BOSS, PAUL], extraFolders: { rooms: dir }, extraConfig: { multiroom: { enabled: true } } }),
      startServer({ execPath, waitForScan: false, users: [BOSS] }),
      startServer({ execPath, waitForScan: false, extraConfig: { multiroom: { enabled: true } } }),
    ]);
    for (const user of [BOSS, PAUL]) { tokens[user.username] = await login(server, user); }
  }, { timeout: 300_000 });

  after(async () => {
    await Promise.all([server?.stop(), off?.stop(), noAccounts?.stop()]);
    if (dir) { await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
  });

  test('nobody without a login gets the page: they are sent to the login page; an account gets the web app with the group player in it', async () => {
    const nobody = await page(server, '/group');
    assert.deepEqual([nobody.status, nobody.to, lands('/group', nobody.to)], [302, 'login', '/login'], 'as from the player\'s own page, not a line of JSON');
    assert.equal(nobody.text.includes('group-player'), false);
    // Followed, as a browser follows it: the login page.
    const atLogin = await fetch(`${server.baseUrl}/group?id=default`);
    assert.deepEqual([atLogin.status, new URL(atLogin.url).pathname, new URL(atLogin.url).search], [200, '/login/', '']);
    assert.match(await atLogin.text(), /<form|type="password"/i);
    // A cookie that does not verify (another server's on the same host, a forged one): the same.
    const forged = await fetch(`${server.baseUrl}/group`, { headers: { Cookie: 'x-access-token=not.a.token' }, redirect: 'manual' });
    assert.deepEqual([forged.status, forged.headers.get('location')], [302, 'login']);
    // A token that comes another way is the wall's to judge, and the wall says no to one that is no good.
    const bad = await fetch(`${server.baseUrl}/group`, { headers: { 'x-access-token': 'not.a.token' }, redirect: 'manual' });
    assert.equal(bad.status, 401);

    const own = await page(server, '/group', PAUL);
    assert.equal(own.status, 200);
    assert.match(own.type, /^text\/html/);
    assert.ok(own.text.includes('<script>var groupMode = { group: "default" };</script>'));
    assert.ok(own.text.includes('<script defer src="assets/js/lib/sendspin.js"></script>'));
    assert.ok(own.text.includes('<script src="assets/js/mstream.group-player.js"></script>'));
    assert.equal(own.text.includes('assets/js/mstream.player.js'), false, 'the browser\'s own player is not on this page');
    assert.ok(own.text.includes('<button type="button" id="group-mode-badge"'));
    // The same by the header a script would send.
    const byHeader = await fetch(`${server.baseUrl}/group`, { headers: { 'x-access-token': tokens.paul } });
    assert.equal(byHeader.status, 200);
    assert.equal(await byHeader.text(), own.text);
  });

  test('/group/ is sent to /group, with what it asked for', async () => {
    // From under /group/ every script and style sheet of the page would be looked for in a folder that is not there.
    const slash = await page(server, '/group/', PAUL);
    assert.deepEqual([slash.status, slash.to, lands('/group/', slash.to)], [302, '../group', '/group']);
    const made = await api(PAUL, 'POST', '/groups/default', {});
    const withId = await page(server, `/group/?id=${made.body.group}`, PAUL);
    assert.deepEqual([withId.status, lands(`/group/?id=${made.body.group}`, withId.to)], [302, `/group?id=${made.body.group}`]);
    // Followed, as a browser follows it: the page.
    const followed = await fetch(`${server.baseUrl}/group/?id=${made.body.group}`, { headers: { Cookie: `x-access-token=${tokens.paul}` } });
    assert.equal(followed.status, 200);
    assert.ok((await followed.text()).includes(`<script>var groupMode = { group: "${made.body.group}" };</script>`));
    assert.deepEqual([lands('/GROUP', (await page(server, '/GROUP', PAUL)).to), lands('/group/', (await page(noAccounts, '/group/')).to)], ['/group', '/group']);
    // None of them begins at the root: a server that a proxy mounts under a path is not left.
    for (const asked of ['/group/', '/GROUP', '/GROUP/?id=default']) {
      const { to } = await page(server, asked, PAUL);
      assert.equal(/^(?:[a-z][a-z0-9+.-]*:|[\\/])/i.test(to), false, `${asked} is sent to ${to}`);
      assert.equal(lands(`/music${asked}`, to).startsWith('/music/group'), true, `${asked} is sent to ${to}`);
    }
  });

  test('a shared-playlist link is no login for it: the real wall refuses it, in the address and in the cookie', async () => {
    const made = await fetch(`${server.baseUrl}/api/v1/share`, {
      method: 'POST', headers: { 'x-access-token': tokens.paul, 'Content-Type': 'application/json' }, body: JSON.stringify({ playlist: [LONG] }),
    });
    assert.equal(made.status, 200);
    const { playlistId } = await made.json();
    const link = await (await fetch(`${server.baseUrl}/api/v1/shared/${playlistId}`)).json();
    assert.equal(typeof link.token, 'string', 'the link carries a token of its own');
    // (It is a token this server signed, so the gate lets it through to the wall. The wall knows what it is for.)
    const inAddress = await fetch(`${server.baseUrl}/group?token=${encodeURIComponent(link.token)}`, { redirect: 'manual' });
    assert.equal(inAddress.status, 401);
    const inCookie = await fetch(`${server.baseUrl}/group`, { headers: { Cookie: `x-access-token=${link.token}` }, redirect: 'manual' });
    assert.equal(inCookie.status, 401);
    for (const answer of [inAddress, inCookie]) { assert.equal((await answer.text()).includes('group-player'), false); }
    // And it is no login for the API the page would then ask.
    const state = await fetch(`${server.baseUrl}/api/v1/multiroom/state`, { headers: { 'x-access-token': link.token } });
    assert.ok([401, 403].includes(state.status), `the state answered ${state.status}`);
  });

  test('the address may name a group; one that names none is a 404, and nothing of it is in the answer', async () => {
    const made = await api(PAUL, 'POST', '/groups/default', {});
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const named = await page(server, `/group?id=${made.body.group}`, PAUL);
    assert.equal(named.status, 200);
    assert.ok(named.text.includes(`<script>var groupMode = { group: "${made.body.group}" };</script>`));
    // Whose group it is is the API's to say when the page asks for its state: the page is the same for anyone with a login.
    assert.equal((await page(server, `/group?id=${made.body.group}`, BOSS)).status, 200);
    for (const bad of ['nope', `${made.body.group}x`, '%22%7D%3Balert(1)%3B%2F%2F', '%3C%2Fscript%3E%3Cscript%3Ealert(1)%3C%2Fscript%3E']) {
      const answer = await page(server, `/group?id=${bad}`, PAUL);
      assert.equal(answer.status, 404, bad);
      assert.equal(answer.text.includes('alert'), false);
      assert.equal(answer.text.includes('groupMode'), false);
      assert.match(answer.text, /No such group/);
    }
    assert.equal((await page(server, `/group?id=${made.body.group}&id=default`, PAUL)).status, 404, 'two ids name no group');
  });

  test('while multiroom is off there is no such page; on a server with no accounts it is there for whoever asks', async () => {
    tokens.offBoss = await login(off, BOSS);
    const response = await fetch(`${off.baseUrl}/group`, { headers: { Cookie: `x-access-token=${tokens.offBoss}` } });
    assert.equal(response.status, 404);
    const text = await response.text();
    assert.match(text, /Multiroom is off/);
    assert.equal(text.includes('group-player'), false);
    const nobody = await fetch(`${off.baseUrl}/group`, { redirect: 'manual' });
    assert.deepEqual([nobody.status, nobody.headers.get('location')], [302, 'login'], 'and somebody with no login is not told even that much');

    const open = await page(noAccounts, '/group');
    assert.equal(open.status, 200);
    assert.ok(open.text.includes('<script src="assets/js/mstream.group-player.js"></script>'));
  });

  test('every script and style sheet the page names is served by this server, as the file in the repository', async () => {
    const { text } = await page(server, '/group', PAUL);
    const named = [...text.matchAll(/<(?:script|link)\b[^>]*\b(?:src|href)="([^"]+)"/g)].map((m) => m[1]).filter((url) => /\.(js|css)$/.test(url));
    assert.ok(named.length > 40, `only ${named.length} scripts and style sheets: the page was not read as expected`);
    for (const ours of ['assets/js/lib/sendspin.js', 'assets/js/mstream.group-player.js', 'alpha/multiroom-core.js', 'alpha/speakers.js', 'alpha/spa.css']) {
      assert.ok(named.includes(ours), `${ours} is named by the page`);
    }
    const missing = [];
    await Promise.all(named.map(async (url) => {
      // Asked for as the browser would from /group: beside the page.
      const response = await fetch(new URL(url, `${server.baseUrl}/group`));
      const body = Buffer.from(await response.arrayBuffer());
      if (response.status !== 200 || body.length === 0) { missing.push(`${url}: ${response.status}`); }
      else if (url.includes('multiroom') || url.includes('sendspin') || url.includes('group-player') || url.includes('speakers')) {
        const onDisk = await fs.readFile(path.join(REPO_ROOT, 'webapp', url));
        if (!onDisk.equals(body)) { missing.push(`${url}: not the file in the repository`); }
      }
    }));
    assert.deepEqual(missing, []);
  });

  test('the player\'s own page has the Speakers entry and no group player; the server says multiroom is on', async () => {
    const home = await page(server, '/', PAUL);
    assert.equal(home.status, 200);
    assert.ok(home.text.includes('id="nav-speakers"'));
    assert.ok(home.text.includes('<script src="alpha/speakers.js"></script>'));
    assert.equal(/<script[^>]*(group-player|sendspin)/.test(home.text), false);
    const ping = await fetch(`${server.baseUrl}/api/`, { headers: { 'x-access-token': tokens.paul } });
    assert.equal((await ping.json()).features.multiroom, 1, 'what m.js shows the entry by');
  });

  test('`start` on a queue add: into an empty queue the first track plays, and into one that has tracks nothing is interrupted', { timeout: SLOW * 2 }, async () => {
    const { group } = (await api(PAUL, 'POST', '/groups/default', {})).body;
    const mine = async () => (await api(PAUL, 'GET', '/state')).body.state.groups.find((entry) => entry.id === group);
    assert.equal((await api(PAUL, 'POST', `/groups/${group}/queue/clear`, {})).status, 200);
    assert.deepEqual([(await mine()).state, (await mine()).queue.size], ['stopped', 0]);

    const first = await api(PAUL, 'POST', `/groups/${group}/queue/add`, { files: [LONG], start: true });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.ids.length, 1);
    const playing = await until(async () => { const g = await mine(); return g.state === 'playing' ? g : null; }, 'the group to start by itself', SLOW);
    assert.equal(playing.current.id, first.body.ids[0]);
    assert.equal(playing.current.title, 'Long Player');

    // A second page queues a moment later and says `start` as well: it is queued, and what plays goes on.
    // (Measured against where the track was right before, not against a number of milliseconds: how
    // long a start takes is the machine's business. A track that was started over is back at nothing.)
    const before = await until(async () => { const g = await mine(); return g.positionMs >= 300 ? g : null; }, 'the track to be under way', SLOW);
    const second = await api(PAUL, 'POST', `/groups/${group}/queue/add`, { files: [OTHER], start: true });
    assert.equal(second.status, 200, JSON.stringify(second.body));
    const after_ = await mine();
    assert.deepEqual([after_.state, after_.current.id, after_.queue.size], ['playing', first.body.ids[0], 2]);
    assert.ok(after_.positionMs >= before.positionMs, `it went on from where it was (${before.positionMs} ms, then ${after_.positionMs} ms), and did not start over`);
    await sleep(400);
    assert.ok((await mine()).positionMs >= before.positionMs, 'and still has not, a moment later');

    // `start` is not a thing to refuse a request for: only a yes or a no.
    assert.equal((await api(PAUL, 'POST', `/groups/${group}/queue/add`, { files: [OTHER], start: 'yes' })).status, 400);
    assert.equal((await api(PAUL, 'POST', `/groups/${group}/pause`, {})).status, 200);
    assert.equal((await api(PAUL, 'POST', `/groups/${group}/queue/clear`, {})).status, 200);
  });
}

describe('multiroom group page: node', LEG, () => scenario(process.execPath));
describe('multiroom group page: bun', { ...LEG, skip: noBun }, () => scenario(BUN_BIN));
