/**
 * A guest of a multiroom group, on a REAL server: the invite, the guest's
 * page, the trade of a code for a token, and what that token is to the login
 * wall and to every route behind it. The unit suites cover the parts alone
 * (test/unit/multiroom-invites, multiroom-guest, multiroom-control,
 * webapp-remote); only a server has the wall, the routes behind it, the
 * speakers' socket and a clock that runs.
 *
 * What these pin:
 *
 *   - a group's owner makes an invite, an admin does not make one for him;
 *     the link opens the guest's page with no login, and every file that page
 *     names is served; a code that is no invite's gets the same page
 *   - the code is traded for a token that names an invite and no account; with
 *     it a guest reads the libraries of the account that invited it, and
 *     nothing of anybody else's; sees its group and no speaker; queues, plays,
 *     pauses, seeks, skips, jumps and removes; and what it queues is counted
 *     for its host
 *   - EVERYTHING else is refused, by the wall, before a route is reached: a
 *     track's audio, a download, a playlist, a rating, a share link, the
 *     server's settings, the page a group is played from, and what is allowed
 *     under another spelling; and of the multiroom API, every route that is
 *     not a guest's, and every group that is not the one it was invited to
 *   - a guest is no speaker: the speakers' socket refuses its token
 *   - ending the invite puts every guest out at once, the one that is waiting
 *     on the state included; so does deleting the group, the end of the
 *     invite's time, and the removal of the account that invited (an account
 *     made anew under the same name is another: its guests stay out)
 *   - who queued a track is not a guest's to read; a code typed in capitals
 *     is sent to its own address; and no guest's token is in any line of the
 *     server's log, the lines about requests it refused included
 *   - a soft reboot keeps the invite; a server with multiroom off has no
 *     guests; on a server with no accounts a guest is everybody, as everybody is
 *
 * Runs under this Node, and under bun where installed: the shipped binaries
 * are Bun builds.
 */

import { describe, test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import jwt from 'jsonwebtoken';
import WebSocket from 'ws';
import { startServer } from '../helpers/server.mjs';
import { BUN_BIN, noBun } from '../helpers/bun.mjs';
import { encodeTone } from '../helpers/ffmpeg.mjs';

const LEG = { timeout: 600_000 };
const SLOW = 90_000;
const ENDED = 'This invite has ended';
// How long an invite of the short-lived server lasts.
const SHORT_MS = 8000;

const BOSS = { username: 'boss', password: 'pw-boss', admin: true, vpaths: ['testlib', 'rooms'] };
// paul reads one library of the two: his guests read that one and no more.
const PAUL = { username: 'paul', password: 'pw-paul', admin: false, vpaths: ['rooms'] };
const TEMP = { username: 'temp', password: 'pw-temp', admin: false, vpaths: ['rooms'] };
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

/** One request: { status, body, headers }. `token` rides in the header, as the guest's page sends it. */
async function ask(srv, method, url, { token = null, body = undefined, headers = {} } = {}) {
  const response = await fetch(`${srv.baseUrl}${url}`, {
    method,
    headers: { ...(token ? { 'x-access-token': token } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual',
  });
  const text = await response.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch (_err) { /* not JSON: `text` has it */ }
  return { status: response.status, body: parsed, text, headers: response.headers };
}
const mr = (url) => `/api/v1/multiroom${url}`;

/** Try to open a WebSocket: { ws } when it opens, { status } when the upgrade is refused. */
function socket(srv, pathAndQuery) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${srv.baseUrl.replace(/^http/, 'ws')}${pathAndQuery}`);
    const timer = setTimeout(() => { ws.terminate(); reject(new Error(`no answer to the upgrade of ${pathAndQuery.split('?')[0]}`)); }, 20_000);
    ws.on('unexpected-response', (_req, res) => { clearTimeout(timer); res.resume(); resolve({ status: res.statusCode }); });
    ws.on('error', (err) => { clearTimeout(timer); reject(err); });
    ws.on('open', () => { clearTimeout(timer); resolve({ ws }); });
  });
}

function scenario(execPath) {
  let dir;
  let server;
  let short;
  let off;
  let noAccounts;
  const tokens = {};

  async function login(srv, user) {
    const answer = await ask(srv, 'POST', '/api/v1/auth/login', { body: { username: user.username, password: user.password } });
    assert.equal(answer.status, 200, `logging in as ${user.username}`);
    return answer.body.token;
  }
  // The groups a test made, taken away after it: an account makes eight at most.
  const groupsMade = [];
  async function newGroup(srv, who, name) {
    const answer = await ask(srv, 'POST', mr('/groups'), { token: who, body: { name } });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    groupsMade.push([srv, answer.body.group]);
    return answer.body.group;
  }
  afterEach(async () => {
    for (const [srv, gid] of groupsMade.splice(0)) {
      // (As the admin: whoever made it may be gone by now, and so may the group.)
      try {
        const boss = srv === server ? tokens.boss : await login(srv, BOSS);
        await ask(srv, 'DELETE', mr(`/groups/${gid}`), { token: boss, body: {} });
      } catch (_err) {
        // The server is on its way down, or was rebooting: its groups go with the test's folder.
      }
    }
  });
  // Every token a guest was handed by the server whose log is read at the end, and every invite's code.
  const handed = [];
  const codes = [];
  /** A code traded for a token: the answer, as the guest's page gets it. */
  async function redeem(srv, code) {
    const traded = await ask(srv, 'POST', mr('/guest/redeem'), { body: { code } });
    if (srv === server && traded.status === 200) { handed.push(traded.body.token); }
    return traded;
  }
  /** A group of `who`'s with guests invited: { gid, code, token } (the token a guest got for the code). */
  async function party(srv, who, name) {
    const gid = await newGroup(srv, who, name);
    const invite = await ask(srv, 'POST', mr(`/groups/${gid}/invite`), { token: who, body: {} });
    assert.equal(invite.status, 200, JSON.stringify(invite.body));
    if (srv === server) { codes.push(invite.body.code); }
    const traded = await redeem(srv, invite.body.code);
    assert.equal(traded.status, 200, JSON.stringify(traded.body));
    return { gid, code: invite.body.code, token: traded.body.token, expiresAt: invite.body.expiresAt };
  }
  /**
   * A request that waits on the state, once the server holds it:
   * { answered }, the promise of its answer. (Sent and not yet held, it would
   * be answered by whatever the test does next as any plain request is, and
   * the test would pass without anything having waited. In an object: an
   * async function that returned the promise itself would wait for it.)
   */
  async function waitOnState(srv, token, admin) {
    const { rev } = (await ask(srv, 'GET', mr('/state'), { token })).body;
    const held = async () => (await ask(srv, 'GET', '/api/v1/admin/multiroom/status', { token: admin })).body.waiting;
    const before = await held();
    const answered = ask(srv, 'GET', `${mr('/state')}?since=${rev}`, { token });
    await until(async () => (await held()) > before, 'the server to hold the request that waits on the state');
    return { answered };
  }
  /** The server's log, as much of it as is on disk. */
  async function readLog(srv) {
    const logDir = path.join(srv.tmpDir, 'logs');
    let log = '';
    for (const file of await fs.readdir(logDir).catch(() => [])) { log += await fs.readFile(path.join(logDir, file), 'utf8'); }
    return log;
  }

  before(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mstream-guest-'));
    const tags = (title) => ['-metadata', `title=${title}`, '-metadata', 'artist=The Rooms', '-metadata', 'album=Tests'];
    await encodeTone({ outPath: path.join(dir, 'Long Player.mp3'), freq: 330, duration: 40, metaArgs: tags('Long Player') });
    await encodeTone({ outPath: path.join(dir, 'Another One.mp3'), freq: 550, duration: 20, metaArgs: tags('Another One') });
    // A track of the same artist that is on no album.
    await encodeTone({ outPath: path.join(dir, 'Loose One.mp3'), freq: 440, duration: 5, metaArgs: ['-metadata', 'title=Loose One', '-metadata', 'artist=The Rooms'] });
    [server, short, off, noAccounts] = await Promise.all([
      // (writeLogs: what is written of a guest's requests is read, in the last test of this server.)
      startServer({ execPath, users: [BOSS, PAUL], extraFolders: { rooms: dir }, extraConfig: { multiroom: { enabled: true }, writeLogs: true } }),
      // An invite that lives eight seconds: long enough to be used on a machine that is busy, short enough to be waited for.
      startServer({ execPath, waitForScan: false, users: [BOSS], extraConfig: { multiroom: { enabled: true }, writeLogs: true }, env: { MSTREAM_TEST_MULTIROOM_INVITE_MS: String(SHORT_MS) } }),
      startServer({ execPath, waitForScan: false, users: [BOSS] }),
      startServer({ execPath, waitForScan: false, extraConfig: { multiroom: { enabled: true } } }),
    ]);
    for (const user of [BOSS, PAUL]) { tokens[user.username] = await login(server, user); }
  }, { timeout: 300_000 });

  after(async () => {
    await Promise.all([server?.stop(), short?.stop(), off?.stop(), noAccounts?.stop()]);
    if (dir) { await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
  });

  test('the owner invites, and nobody does it for him; the link opens the guest\'s page with no login, and every file it names is served', async () => {
    const gid = await newGroup(server, tokens.paul, 'Party');
    const invite = await ask(server, 'POST', mr(`/groups/${gid}/invite`), { token: tokens.paul, body: {} });
    assert.equal(invite.status, 200, JSON.stringify(invite.body));
    assert.match(invite.body.code, /^[abcdefghjkmnpqrstuvwxyz23456789]{12}$/);
    codes.push(invite.body.code);
    assert.ok(Math.abs(invite.body.expiresAt - (Date.now() + 24 * 3600 * 1000)) < 120_000, 'a day from now');
    assert.deepEqual((await ask(server, 'POST', mr(`/groups/${gid}/invite`), { token: tokens.paul, body: {} })).body, invite.body, 'asked for again, the same one');
    const admins = await ask(server, 'POST', mr(`/groups/${gid}/invite`), { token: tokens.boss, body: {} });
    assert.deepEqual([admins.status, admins.body.error], [403, 'only the account a group belongs to can invite guests to it']);
    assert.equal((await ask(server, 'POST', mr(`/groups/${gid}/invite`), { body: {} })).status, 401, 'and nobody with no login at all');
    const state = (await ask(server, 'GET', mr('/state'), { token: tokens.paul })).body.state;
    assert.equal(state.groups.find((group) => group.id === gid).invited, true);
    assert.equal(JSON.stringify(state).includes(invite.body.code), false, 'the code is in no state');

    // The page: no login, the same for a code that is an invite's and for one that is not.
    const page = await ask(server, 'GET', `/remote/${invite.body.code}`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type') || '', /^text\/html/);
    assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(page.headers.get('cache-control'), 'no-store');
    assert.equal(page.headers.get('set-cookie'), null);
    assert.equal(page.text.includes(invite.body.code), false, 'the page is the file as it is: nothing of the invite is written into it');
    const never = await ask(server, 'GET', '/remote/zzzzzzzzzzzz');
    assert.deepEqual([never.status, never.text], [200, page.text]);
    // Under another spelling of its address it would not find its files: the browser is sent to the one where it does.
    const slash = await ask(server, 'GET', `/remote/${invite.body.code}/`);
    assert.equal(slash.status, 302);
    assert.equal(new URL(slash.headers.get('location'), `http://host/remote/${invite.body.code}/`).pathname, `/remote/${invite.body.code}`);
    // Typed in capitals, or through a keyboard that begins a word with one: the same code, sent to its own
    // address. (Not answered with an error: that would put the code in the log.)
    for (const typed of [invite.body.code.toUpperCase(), `${invite.body.code[0].toUpperCase()}${invite.body.code.slice(1)}`, 'ZZZZZZZZZZZZ']) {
      const sent = await ask(server, 'GET', `/remote/${typed}`);
      assert.equal(sent.status, typed === typed.toLowerCase() ? 200 : 302, typed);
      if (sent.status === 302) { assert.equal(new URL(sent.headers.get('location'), `http://host/remote/${typed}`).pathname, `/remote/${typed.toLowerCase()}`, typed); }
    }
    // What is not shaped like an invite's code, and is no file of the page's own folder, names no page: too short,
    // too long, a letter no code has, the page that used to be here. (With no login either: the wall is never
    // asked, so nobody is sent to the login page for one.)
    for (const not of ['Ab3_-xyz', 'abcdefgh', 'zzzzzzzzzzz', 'zzzzzzzzzzzzz', 'zzzzzzzzzzzl', 'index.html']) {
      const none = await ask(server, 'GET', `/remote/${not}`);
      assert.deepEqual([none.status, none.body], [404, { error: 'Not Found' }], not);
      assert.deepEqual((await ask(server, 'GET', `/remote/${not}`, { token: tokens.paul })).status, 404, `${not}, asked for with a login`);
    }

    // Every script and style sheet the page names is there, asked for as a browser would from where the page is.
    const named = [...page.text.matchAll(/<(?:script|link)\b[^>]*?\b(?:src|href)="([^"]+)"/g)].map((match) => match[1]).filter((ref) => !/^(?:[a-z]+:|\/\/|#)/i.test(ref));
    assert.ok(named.length >= 6, `the page names its files: ${named.join(', ')}`);
    for (const wanted of ['group.js', 'multiroom-core.js', 'i18n.js', 'vue2.js']) { assert.ok(named.some((ref) => ref.endsWith(wanted)), `${wanted} is one of them`); }
    for (const ref of named) {
      const url = new URL(ref, `http://host/remote/${invite.body.code}`);
      const file = await ask(server, 'GET', url.pathname);
      assert.equal(file.status, 200, `${ref} → ${url.pathname}`);
    }
    // And the words: the dictionary the page asks for is served to somebody with no login.
    assert.equal((await ask(server, 'GET', '/locales/en.json')).status, 200);
  });

  test('a code is traded for a token that names an invite and no account, and no cookie is set', async () => {
    const { gid, code, token, expiresAt } = await party(server, tokens.paul, 'Trade');
    const claims = jwt.decode(token);
    assert.deepEqual([claims.multiroomGuest, typeof claims.invite, 'username' in claims], [true, 'string', false]);
    assert.ok(Math.abs(claims.exp * 1000 - expiresAt) < 5000, 'it ends when the invite does');
    assert.equal(token.includes(code), false);
    const again = await redeem(server, code);
    assert.deepEqual([again.status, again.body.group, again.body.expiresAt], [200, gid, expiresAt]);
    assert.equal(again.headers.get('set-cookie'), null);
    assert.equal(again.headers.get('cache-control'), 'no-store');
    // What is not an invite's code: one answer.
    const near = `${code.slice(0, 11)}${code[11] === 'a' ? 'b' : 'a'}`;
    for (const body of [{ code: near }, { code: code.toUpperCase() }, { code: 'Ab3_-xyz' }, { code: 42 }, {}, { code: [code] }]) {
      const answer = await ask(server, 'POST', mr('/guest/redeem'), { body });
      assert.deepEqual([answer.status, answer.body], [404, { error: ENDED }], JSON.stringify(body));
    }
    // A login is no help and no hindrance: the route is in front of the wall.
    const walled = await ask(server, 'POST', mr('/guest/redeem'), { token: 'not-a-token', body: { code } });
    assert.equal(walled.status, 200);
    handed.push(walled.body.token);
    // A token that only SAYS it is a guest's (the same claims, signed by somebody else) is no token of
    // this server's. It is refused as that, not answered as an invite that has ended: whoever tries one
    // is not told that the invite it names is, or was, a real one.
    for (const forged of [
      jwt.sign({ multiroomGuest: true, invite: claims.invite }, 'not-this-servers-secret'),
      jwt.sign({ multiroomGuest: true, invite: claims.invite }, 'not-this-servers-secret', { expiresIn: -60 }),
      `${token.slice(0, token.lastIndexOf('.'))}.${'A'.repeat(43)}`,
    ]) {
      for (const [method, url, body] of [['GET', mr('/state')], ['POST', '/api/v1/db/albums', {}], ['POST', mr(`/groups/${gid}/pause`), {}]]) {
        const answer = await ask(server, method, url, { token: forged, body });
        assert.deepEqual([answer.status, answer.body], [401, { error: 'Authentication Error' }], `${method} ${url}`);
      }
    }
    assert.equal((await ask(server, 'GET', mr('/guest/redeem'))).status, 401, 'only the trade itself is in front of the wall');
  });

  test('a guest reads the libraries of the account that invited it, sees its group and no speaker, and plays it', async () => {
    const { gid, token } = await party(server, tokens.paul, 'Guests');
    const guest = (method, url, body) => ask(server, method, url, { token, body });

    // The library, as the guest's page reads it. paul reads "rooms" and not "testlib": so does his guest.
    const root = await guest('POST', '/api/v1/file-explorer', { directory: '' });
    assert.deepEqual([root.status, root.body.directories.map((entry) => entry.name)], [200, ['rooms']]);
    const folder = await guest('POST', '/api/v1/file-explorer', { directory: 'rooms/' });
    assert.deepEqual(folder.body.files.map((entry) => entry.name).sort(), ['Another One.mp3', 'Long Player.mp3', 'Loose One.mp3']);
    const albums = await guest('POST', '/api/v1/db/albums', {});
    assert.deepEqual([albums.status, albums.body.albums.map((album) => album.name)], [200, ['Tests']]);
    const bossAlbums = (await ask(server, 'POST', '/api/v1/db/albums', { token: tokens.boss, body: {} })).body.albums.map((album) => album.name);
    assert.ok(bossAlbums.length > 1 && bossAlbums.includes('Tests'), `the other library has albums of its own: ${bossAlbums.join(', ')}`);
    assert.deepEqual((await guest('POST', '/api/v1/db/artists', {})).body.artists, ['The Rooms']);
    // An artist's albums, and last among them, with no name, the artist's tracks that are on no album:
    // the guest's page asks for those as "no album" of that artist (webapp/remote/group.js).
    assert.deepEqual((await guest('POST', '/api/v1/db/artists-albums', { artist: 'The Rooms' })).body.albums.map((album) => album.name), ['Tests', null]);
    const loose = await guest('POST', '/api/v1/db/album-songs', { album: null, artist: 'The Rooms' });
    assert.deepEqual([loose.status, loose.body.map((song) => song.filepath)], [200, ['rooms/Loose One.mp3']]);
    const songs = await guest('POST', '/api/v1/db/album-songs', { album: 'Tests' });
    assert.deepEqual(songs.body.map((song) => song.filepath).sort(), [OTHER, LONG]);
    const found = await guest('POST', '/api/v1/db/search', { search: 'Long' });
    assert.equal(found.status, 200);
    assert.ok(JSON.stringify(found.body).includes('Long Player'));
    // The other library is not there for it, as it is not for paul: by listing, by search, by path.
    const hidden = await guest('POST', '/api/v1/file-explorer', { directory: 'testlib/' });
    const pauls = await ask(server, 'POST', '/api/v1/file-explorer', { token: tokens.paul, body: { directory: 'testlib/' } });
    assert.ok(hidden.status >= 400, `a library the host cannot read answered a guest ${hidden.status}`);
    assert.equal(hidden.status, pauls.status, 'exactly as it answers the host');
    assert.equal((await ask(server, 'POST', '/api/v1/file-explorer', { token: tokens.boss, body: { directory: 'testlib/' } })).status, 200);
    // A cover: the route is a guest's (none of these tracks has one, so there is none to find).
    assert.equal((await ask(server, 'GET', `/album-art/no-such-cover.jpg?token=${encodeURIComponent(token)}`)).status, 404);
    // The token rides where a login's does: in the header, in the address, in the body.
    assert.equal((await ask(server, 'GET', `${mr('/state')}?token=${encodeURIComponent(token)}`)).status, 200);
    assert.equal((await ask(server, 'POST', '/api/v1/db/artists', { body: { token } })).status, 200);

    // The group: its own, and nothing else.
    await ask(server, 'POST', mr('/groups/default'), { token: tokens.paul, body: {} });
    const state = await guest('GET', mr('/state'));
    assert.equal(state.status, 200);
    assert.deepEqual(state.body.state.groups.map((group) => [group.id, group.name, group.owner]), [[gid, 'Guests', 'paul']]);
    assert.deepEqual([state.body.state.speakers, state.body.state.groups[0].speakers, 'invited' in state.body.state.groups[0]], [[], [], false]);

    // It queues, and what it queues starts by itself in an empty queue, and is its host's.
    const added = await guest('POST', mr(`/groups/${gid}/queue/add`), { files: [LONG, OTHER, 'testlib/nothing.mp3'], start: true });
    assert.equal(added.status, 200, JSON.stringify(added.body));
    assert.equal(added.body.ids.length, 2);
    assert.deepEqual(added.body.skipped.map((entry) => entry.file), ['testlib/nothing.mp3'], 'a path in a library its host cannot read is not queued');
    const mine = async () => (await guest('GET', mr('/state'))).body.state.groups[0];
    await until(async () => (await mine()).state === 'playing', 'the group to play what a guest queued', SLOW);
    // Who queued a track is said to an account, and is its host's name for what a guest queued. A guest
    // is not told: in a group that others queue to, those would be the names of the server's accounts.
    const hosts = await ask(server, 'GET', mr(`/groups/${gid}/queue`), { token: tokens.paul });
    assert.deepEqual(hosts.body.items.map((item) => [item.path, item.by]), [[LONG, 'paul'], [OTHER, 'paul']]);
    const queue = await guest('GET', mr(`/groups/${gid}/queue`));
    assert.deepEqual(queue.body.items.map((item) => [item.path, item.by]), [[LONG, null], [OTHER, null]]);
    assert.deepEqual([(await mine()).current.by, (await ask(server, 'GET', mr('/state'), { token: tokens.paul })).body.state.groups.find((group) => group.id === gid).current.by], [null, 'paul'],
      'nor of the track the group is on');
    assert.equal(JSON.stringify(queue.body).includes(dir), false, 'where a file is on disk is in no answer');
    const [first, second] = added.body.ids;
    assert.equal((await guest('POST', mr(`/groups/${gid}/pause`), {})).status, 200);
    await until(async () => (await mine()).state !== 'playing', 'the pause');
    assert.equal((await guest('POST', mr(`/groups/${gid}/seek`), { positionMs: 12_000, item: first })).status, 200);
    assert.ok(Math.abs((await mine()).positionMs - 12_000) < 1500);
    assert.equal((await guest('POST', mr(`/groups/${gid}/seek`), { positionMs: 1000, item: second })).status, 409, 'a seek that names another track than the group is on');
    assert.equal((await guest('POST', mr(`/groups/${gid}/next`), {})).status, 200);
    assert.equal((await mine()).current.id, second);
    assert.equal((await guest('POST', mr(`/groups/${gid}/previous`), {})).status, 200);
    assert.equal((await guest('POST', mr(`/groups/${gid}/queue/play`), { id: second })).status, 200);
    await until(async () => { const group = await mine(); return group.state === 'playing' && group.current.id === second; }, 'the jump to play', SLOW);
    assert.equal((await guest('POST', mr(`/groups/${gid}/play`), {})).status, 200);
    // (No speaker is in the group, so there is no volume to set: the engine says so. It was asked: that is the point.)
    assert.equal([401, 403, 404].includes((await guest('POST', mr(`/groups/${gid}/volume`), { volume: 30 })).status), false);
    assert.deepEqual((await guest('POST', mr(`/groups/${gid}/queue/remove`), { ids: [first] })).status, 200);
    assert.deepEqual((await guest('GET', mr(`/groups/${gid}/queue`))).body.items.map((item) => item.path), [OTHER]);
    assert.equal((await guest('POST', mr(`/groups/${gid}/pause`), {})).status, 200);
  });

  test('everything else is refused: a track\'s audio, a download, what is an account\'s own, the server, and other spellings of what is allowed', async () => {
    const { gid, token } = await party(server, tokens.paul, 'Refusals');
    const media = `/media/${LONG.split('/').map(encodeURIComponent).join('/')}`;
    // (The addresses are real: the host itself gets an answer from each that is not the wall's.)
    for (const [method, url, body] of [['GET', media], ['GET', '/api/'], ['GET', '/api/v1/playlist/getall'], ['GET', '/group']]) {
      const hosts = await ask(server, method, url, { token: tokens.paul, body });
      assert.equal(hosts.status, 200, `${method} ${url} as the host`);
    }
    // (And so are discovery's and the downloader's, whatever this server has switched on of them: none is unknown to the host.)
    for (const url of ['/api/v1/discovery/plugins', '/api/v1/discovery/plugin-jobs', '/api/v1/discovery/downloads', '/api/v1/discovery/collection/destination', '/api/v1/discovery/p2p/peers', '/api/v1/ytdl/downloads']) {
      const hosts = await ask(server, 'GET', url, { token: tokens.paul });
      assert.ok(hosts.status !== 404 && hosts.status !== 401 && hosts.body?.error !== 'Forbidden', `GET ${url} as the host: ${hosts.status} ${hosts.text.slice(0, 200)}`);
    }
    // What a guest might ask discovery to fetch.
    const PICK = { artist: 'Somebody', title: 'A Guest\'s Pick', album: 'Not Here' };
    const before = JSON.stringify((await ask(server, 'GET', '/api/v1/playlist/getall', { token: tokens.paul })).body);
    for (const [method, url, body] of [
      // A track's audio.
      ['GET', media], ['GET', `${media}?token=${encodeURIComponent(token)}`], ['POST', '/api/v1/download/zip', { fileArray: JSON.stringify([LONG]) }],
      ['POST', '/api/v1/download/directory', { directory: 'rooms' }], ['POST', '/api/v1/download/m3u', { path: 'rooms/x.m3u' }],
      // What is the account's own.
      ['GET', '/api/v1/playlist/getall'], ['POST', '/api/v1/playlist/save', { title: 'by a guest', songs: [LONG] }], ['POST', '/api/v1/playlist/delete', { playlistname: 'x' }],
      ['POST', '/api/v1/playlist/load', { playlistname: 'x' }], ['POST', '/api/v1/db/rate-song', { filepath: LONG, rating: 10 }], ['POST', '/api/v1/share', { playlist: [LONG] }],
      ['POST', '/api/v1/stats/plays', { plays: [] }], ['GET', '/api/v1/stats/history'], ['GET', '/api/v1/lastfm/status'], ['POST', '/api/v1/lastfm/scrobble-by-filepath', { filePath: LONG }],
      // The library, read any other way than the guest's page reads it.
      ['GET', '/api/v1/db/artists'], ['GET', '/api/v1/db/albums'], ['POST', '/api/v1/db/metadata', { filepath: LONG }], ['POST', '/api/v1/db/metadata/batch', [LONG]],
      ['POST', '/api/v1/db/recent/added', { limit: 5 }], ['POST', '/api/v1/db/random-songs', {}], ['GET', '/api/v1/db/status'],
      ['POST', '/api/v1/file-explorer/recursive', { directory: 'rooms/' }], ['POST', '/api/v1/file-explorer/m3u', { path: 'rooms/x.m3u' }], ['POST', '/api/v1/file-explorer/mkdir', { directory: 'rooms/new' }],
      ['POST', '/api/v1/file-explorer/upload'],
      // The server.
      ['GET', '/api/'], ['GET', '/api'], ['GET', '/api/v1/ping'], ['GET', '/api/v1/admin/users'], ['POST', '/api/v1/admin/config/trust-proxy', { trustProxy: true }], ['GET', '/api/v1/admin/multiroom/status'],
      ['GET', '/group'], ['GET', `/group?id=${gid}`],
      // Discovery and the downloader, which act for an account and keep what they keep by account: a guest is none.
      // (Where one of these keeps something of the account's own, the route refuses a guest itself as well,
      // should this list ever let one through: test/unit/discovery-refuse-guest.test.mjs.)
      ['POST', '/api/v1/discovery/owned', { artists: [{ name: 'x' }] }], ['POST', '/api/v1/discovery/taste', {}], ['GET', '/api/v1/discovery/p2p/peers'], ['POST', '/api/v1/discovery/p2p/similar', { filePath: LONG }],
      ['GET', '/api/v1/discovery/plugins'], ['POST', '/api/v1/discovery/plugins/x/jobs', { recommendation: PICK }], ['POST', '/api/v1/discovery/plugins/x/resolve', { recommendation: PICK }],
      ['GET', '/api/v1/discovery/plugin-jobs'], ['POST', '/api/v1/discovery/plugin-jobs/clear', {}], ['POST', '/api/v1/discovery/plugin-jobs/lookup', { recommendation: PICK }],
      ['POST', '/api/v1/discovery/plugin-jobs/lookup/batch', { recommendations: [PICK] }], ['GET', '/api/v1/discovery/downloads'], ['DELETE', '/api/v1/discovery/downloads/1'],
      ['GET', '/api/v1/discovery/collection/destination'], ['PUT', '/api/v1/discovery/collection/destination', { destination: null }],
      ['POST', '/api/v1/ytdl/', { directory: 'rooms', url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa' }], ['GET', '/api/v1/ytdl/downloads'], ['GET', '/api/v1/ytdl/metadata?url=https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3Daaaaaaaaaaa'],
      // What is allowed, under a spelling the router takes for the same route, or by another method.
      ['POST', '/API/V1/DB/SEARCH', { search: 'Long' }], ['POST', '/api/v1/db/search/', { search: 'Long' }], ['POST', '/api/v1/file-explorer/', { directory: '' }], ['PUT', '/api/v1/db/search', { search: 'Long' }],
      ['GET', '/API/V1/MULTIROOM/state'], ['GET', '/api/v1/multiroom/state/'], ['GET', '/ALBUM-ART/x.jpg'], ['POST', '/album-art/x.jpg'], ['GET', '/album-art/a/b.jpg'],
    ]) {
      const answer = await ask(server, method, url, { token, body });
      assert.deepEqual([answer.status, answer.body], [403, { error: 'Forbidden' }], `${method} ${url}`);
    }
    assert.equal(JSON.stringify((await ask(server, 'GET', '/api/v1/playlist/getall', { token: tokens.paul })).body), before, 'and nothing was written');
    // As a cookie it is no login either: the pages that ask for one send it to the login page, or are refused.
    const cookie = { Cookie: `x-access-token=${token}` };
    assert.equal((await ask(server, 'GET', '/group', { headers: cookie })).status, 403);
    const admin = await ask(server, 'GET', '/admin', { headers: cookie });
    assert.ok(admin.status === 302 || !/users/i.test(admin.text), 'the admin panel is not a guest\'s');
    assert.equal((await ask(server, 'GET', '/api/v1/admin/users', { headers: cookie })).status, 403);
  });

  test('of the multiroom API a guest has a guest\'s routes, in the group it was invited to and in no other', async () => {
    const { gid, token } = await party(server, tokens.paul, 'Mine');
    const other = await newGroup(server, tokens.paul, 'Not for guests');
    const bosses = await newGroup(server, tokens.boss, 'Office');
    const before = JSON.stringify((await ask(server, 'GET', mr('/state'), { token: tokens.boss })).body.state.groups.map((group) => [group.id, group.name, group.queue.size, group.state]));
    const guest = (method, url, body) => ask(server, method, url, { token, body });
    for (const [method, url, body] of [
      ['POST', '/groups', { name: 'A guest\'s' }], ['POST', '/groups/default', {}], ['DELETE', `/groups/${gid}`, {}], ['POST', `/groups/${gid}/rename`, { name: 'Taken' }],
      ['POST', `/groups/${gid}/invite`, {}], ['DELETE', `/groups/${gid}/invite`, {}], ['POST', `/groups/${gid}/speakers`, { add: ['x'] }], ['POST', `/groups/${gid}/stop`, {}],
      ['POST', `/groups/${gid}/repeat`, { mode: 'one' }], ['POST', `/groups/${gid}/shuffle`, { on: true }], ['POST', `/groups/${gid}/queue/move`, { id: 'x', to: 0 }], ['POST', `/groups/${gid}/queue/clear`, {}],
      ['POST', '/speakers/x/volume', { volume: 1 }], ['POST', '/speakers/x/mute', { muted: true }], ['POST', '/speakers/x/forget', {}],
    ]) {
      const answer = await guest(method, mr(url), body);
      assert.deepEqual([answer.status, answer.body], [403, { error: 'not available to a guest' }], `${method} ${url}`);
    }
    for (const group of [other, bosses, 'default', '0'.repeat(43)]) {
      for (const [method, url, body] of [
        ['GET', '/queue'], ['POST', '/queue/add', { files: [LONG], start: true }], ['POST', '/queue/remove', { ids: ['x'] }], ['POST', '/queue/play', { id: 'x' }],
        ['POST', '/play', {}], ['POST', '/pause', {}], ['POST', '/next', {}], ['POST', '/previous', {}], ['POST', '/seek', { positionMs: 1 }], ['POST', '/volume', { volume: 5 }],
      ]) {
        const answer = await guest(method, mr(`/groups/${group}${url}`), body);
        assert.deepEqual([answer.status, answer.body], [404, { error: 'no such group' }], `${method} /groups/${group}${url}`);
      }
    }
    assert.equal(JSON.stringify((await ask(server, 'GET', mr('/state'), { token: tokens.boss })).body.state.groups.map((group) => [group.id, group.name, group.queue.size, group.state])), before, 'nothing was made, renamed, queued or started');
  });

  test('a guest is no speaker: the speakers\' socket refuses its token', async () => {
    const { gid, token } = await party(server, tokens.paul, 'Sockets');
    const speaker = await socket(server, `/sendspin?token=${encodeURIComponent(token)}&group=${gid}`);
    speaker.ws?.terminate();
    assert.deepEqual(speaker, { status: 401 }, 'the speaker endpoint refuses a guest');
  });

  test('ending the invite puts every guest out at once, the one that waits on the state included; the next invite is another', async () => {
    const { gid, code, token } = await party(server, tokens.paul, 'Ends');
    const second = (await redeem(server, code)).body.token;
    const waiting = await waitOnState(server, token, tokens.boss);
    const at = Date.now();
    assert.equal((await ask(server, 'DELETE', mr(`/groups/${gid}/invite`), { token: tokens.paul, body: {} })).status, 200);
    const answered = await waiting.answered;
    assert.deepEqual([answered.status, answered.body], [401, { error: ENDED }]);
    assert.ok(Date.now() - at < 5000, 'at once, not when the poll runs out');
    for (const guest of [token, second]) {
      for (const [method, url, body] of [['GET', mr('/state')], ['POST', mr(`/groups/${gid}/pause`), {}], ['POST', '/api/v1/db/albums', {}], ['GET', '/album-art/x.jpg'], ['GET', '/media/rooms/Long%20Player.mp3']]) {
        const answer = await ask(server, method, url, { token: guest, body });
        assert.deepEqual([answer.status, answer.body], [401, { error: ENDED }], `${method} ${url}`);
      }
    }
    assert.deepEqual((await ask(server, 'POST', mr('/guest/redeem'), { body: { code } })).body, { error: ENDED });
    assert.equal((await ask(server, 'GET', mr('/state'), { token: tokens.paul })).body.state.groups.find((group) => group.id === gid).invited, false);
    // Invited anew: another code, and the old tokens are not the new invite's.
    const anew = (await ask(server, 'POST', mr(`/groups/${gid}/invite`), { token: tokens.paul, body: {} })).body;
    assert.notEqual(anew.code, code);
    codes.push(anew.code);
    assert.equal((await ask(server, 'GET', mr('/state'), { token })).status, 401);
    const fresh = (await redeem(server, anew.code)).body.token;
    assert.equal((await ask(server, 'GET', mr('/state'), { token: fresh })).status, 200);
    // An admin ends anyone's.
    assert.equal((await ask(server, 'DELETE', mr(`/groups/${gid}/invite`), { token: tokens.boss, body: {} })).status, 200);
    assert.equal((await ask(server, 'GET', mr('/state'), { token: fresh })).status, 401);
  });

  test('a group that is deleted takes its guests with it', async () => {
    const { gid, code, token } = await party(server, tokens.paul, 'Gone');
    assert.equal((await ask(server, 'GET', mr('/state'), { token })).status, 200);
    assert.equal((await ask(server, 'DELETE', mr(`/groups/${gid}`), { token: tokens.paul, body: {} })).status, 200);
    assert.deepEqual((await ask(server, 'GET', mr('/state'), { token })).body, { error: ENDED });
    assert.equal((await ask(server, 'POST', '/api/v1/db/albums', { token, body: {} })).status, 401);
    assert.equal((await ask(server, 'POST', mr('/guest/redeem'), { body: { code } })).status, 404);
  });

  test('the account that invited is removed: its guests are out at once, and stay out when an account of that name is made again', async () => {
    const account = () => ask(server, 'PUT', '/api/v1/admin/users', { token: tokens.boss, body: { username: TEMP.username, password: TEMP.password, vpaths: TEMP.vpaths, admin: false } });
    const made = await account();
    assert.equal(made.status, 200, JSON.stringify(made.body));
    try {
      const temp = await login(server, TEMP);
      const { code, token } = await party(server, temp, 'Temporary');
      assert.equal((await ask(server, 'POST', '/api/v1/db/albums', { token, body: {} })).status, 200);
      // A guest that waits on the state is told when the account goes, not when its poll runs out.
      const waiting = await waitOnState(server, token, tokens.boss);
      const at = Date.now();
      const removed = await ask(server, 'DELETE', '/api/v1/admin/users', { token: tokens.boss, body: { username: TEMP.username } });
      assert.equal(removed.status, 200, JSON.stringify(removed.body));
      const answered = await waiting.answered;
      assert.deepEqual([answered.status, answered.body], [401, { error: ENDED }]);
      assert.ok(Date.now() - at < 5000, 'at once');
      const out = async (when) => {
        assert.deepEqual((await ask(server, 'POST', '/api/v1/db/albums', { token, body: {} })).body, { error: ENDED }, when);
        assert.equal((await ask(server, 'GET', mr('/state'), { token })).status, 401, when);
        assert.equal((await redeem(server, code)).status, 404, when);
      };
      await out('the account is gone');
      // An account of the same name, made anew, is another account. What its namesake's guests were
      // let in to read is not theirs again by the name alone.
      assert.equal((await account()).status, 200);
      await out('an account of that name is there again');
      assert.equal((await ask(server, 'POST', '/api/v1/db/albums', { token: await login(server, TEMP), body: {} })).status, 200, 'the new account itself reads its libraries');
    } finally {
      await ask(server, 'DELETE', '/api/v1/admin/users', { token: tokens.boss, body: { username: TEMP.username } });
    }
  });

  test('a soft reboot keeps the invite: the guest is still a guest of the server that came back', async () => {
    const { gid, token } = await party(server, tokens.paul, 'Rebooted');
    assert.equal((await ask(server, 'POST', '/api/v1/admin/config/trust-proxy', { token: tokens.boss, body: { trustProxy: true } })).status, 200);
    const back = await until(async () => {
      try {
        const answer = await ask(server, 'GET', mr('/state'), { token });
        return answer.status === 200 ? answer.body.state.groups : null;
      } catch (_err) {
        return null;   // the server is mid-reboot: ask again
      }
    }, 'the API to be back after the reboot', SLOW);
    assert.deepEqual(back.map((group) => [group.id, group.name]), [[gid, 'Rebooted']]);
    assert.equal((await ask(server, 'POST', '/api/v1/db/albums', { token, body: {} })).status, 200);
    assert.equal((await ask(server, 'GET', mr('/state'), { token: tokens.paul })).body.state.groups.find((group) => group.id === gid).invited, true);
  });

  test('no guest\'s token is in any line of the server\'s log, the lines about what it was refused included', async () => {
    const { gid, token } = await party(server, tokens.paul, 'Logged');
    const inAddress = `token=${encodeURIComponent(token)}`;
    // Refused by the wall with the token in the address, which is where a cover's and a track's is.
    assert.equal((await ask(server, 'GET', `/media/rooms/Long%20Player.mp3?${inAddress}&mark=refused-audio`)).status, 403);
    assert.equal((await ask(server, 'GET', `/album-art/a/b.jpg?mark=refused-cover&${inAddress}`)).status, 403);
    // A request that is a guest's to make, and is not one the route takes: refused by the route's own
    // check of what it was sent, which is written down by another line of the server's.
    assert.equal((await ask(server, 'POST', `/api/v1/db/album-songs?${inAddress}&mark=refused-request`, { body: { album: 'Tests', album_artist: 5 } })).status, 400);
    // And once more after the invite has ended: a page left open asks for its covers again.
    assert.equal((await ask(server, 'DELETE', mr(`/groups/${gid}/invite`), { token: tokens.paul, body: {} })).status, 200);
    assert.equal((await ask(server, 'GET', `/album-art/x.jpg?${inAddress}&mark=ended-cover`)).status, 401);
    const log = await until(async () => {
      const text = await readLog(server);
      return ['refused-audio', 'refused-cover', 'refused-request', 'ended-cover'].every((mark) => text.includes(mark)) ? text : null;
    }, 'the four refusals to be in the log');
    // (What stands in a token's place is what the server writes for every credential of a query
    // string: util/log-text.js.)
    assert.match(log, /Rejected GET \/media\/rooms\/Long%20Player\.mp3\?token=<redacted>&mark=refused-audio \(.*403: Forbidden/);
    assert.match(log, /Rejected GET \/album-art\/a\/b\.jpg\?mark=refused-cover&token=<redacted> \(.*403: Forbidden/);
    assert.match(log, /Rejected POST \/api\/v1\/db\/album-songs\?token=<redacted>&mark=refused-request \(.*400: /);
    assert.match(log, /Rejected GET \/album-art\/x\.jpg\?token=<redacted>&mark=ended-cover \(.*401: This invite has ended/);
    // What became of the guests of an account that was removed is said, once, to whoever runs the server.
    assert.equal((log.match(/deleting user temp: ended 1 guest invite\(s\)/g) || []).length, 1);
    // Every token a guest was handed in this run, wherever it rode: a header, an address, a body, a socket's.
    assert.ok(handed.length >= 10, `${handed.length} tokens were handed out`);
    for (const one of handed) {
      assert.equal(log.includes(one), false, 'a guest\'s token is in the log');
      assert.equal(log.includes(one.split('.')[2]), false, 'the signature of a guest\'s token is in the log');
    }
    // An invite's code lets in whoever has it, and it is in the address of the guest's page. A code
    // that was mistyped (a character that is in no code) is not the page's to answer: the request is
    // refused, and what is written of it is not the code but for one character.
    const code = codes.at(-1);
    const near = `${code.slice(0, 11)}1`;
    assert.equal((await ask(server, 'GET', `/remote/${near}?mark=near-code`)).status, 404);
    const later = await until(async () => {
      const text = await readLog(server);
      return text.includes('near-code') ? text : null;
    }, 'the refusal of a mistyped code to be in the log');
    assert.match(later, /Rejected GET \/remote\/\(hidden\)\?mark=near-code \(.*404/);
    assert.ok(codes.length >= 10, `${codes.length} invites were made`);
    for (const one of [...codes, near]) { assert.equal(later.includes(one), false, 'an invite\'s code, or one that is nearly it, is in the log'); }
  });

  test('an invite ends when its time is up, with nobody ending it', async () => {
    const boss = await login(short, BOSS);
    const { gid, code, token, expiresAt } = await party(short, boss, 'Short');
    // (The two clocks are two processes': each is compared with a second to spare.)
    assert.ok(expiresAt - Date.now() <= SHORT_MS + 1000, `it ends ${expiresAt - Date.now()} ms from now`);
    const first = await ask(short, 'GET', mr('/state'), { token });
    assert.equal(first.status, 200, `${Date.now() - expiresAt} ms after the invite's time`);
    // One that waits is told when the time is up, not when its poll runs out half a minute later.
    const answered = await ask(short, 'GET', `${mr('/state')}?since=${first.body.rev}`, { token });
    assert.deepEqual([answered.status, answered.body], [401, { error: ENDED }]);
    assert.ok(Date.now() >= expiresAt - 1500, 'and not before');
    assert.ok(Date.now() - expiresAt < 6000, `told ${Date.now() - expiresAt} ms after the invite's time`);
    assert.equal((await ask(short, 'POST', '/api/v1/db/albums', { token, body: {} })).status, 401);
    assert.equal((await ask(short, 'POST', mr('/guest/redeem'), { body: { code } })).status, 404);
    assert.equal((await ask(short, 'GET', mr('/state'), { token: boss })).body.state.groups.find((group) => group.id === gid).invited, false);
    // Later still the token's own time is up as well. It is told the same, in the same words: to a
    // guest's page that was left open, an invite that ended is one thing however the server knows it.
    await until(() => Date.now() > jwt.decode(token).exp * 1000 + 1500, 'the token\'s own time to be up', 30_000);
    for (const [method, url, body] of [['GET', mr('/state')], ['POST', '/api/v1/db/albums', {}], ['GET', '/media/x.mp3?mark=token-expired']]) {
      const late = await ask(short, method, url, { token, body });
      assert.deepEqual([late.status, late.body], [401, { error: ENDED }], `${method} ${url}`);
    }
    // That is no news to whoever runs the server, and is not written down as somebody trying a token
    // that is none: a page that was left open overnight asks once more, and is told.
    const log = await until(async () => {
      const text = await readLog(short);
      return text.includes('token-expired') ? text : null;
    }, 'the last refusal to be in the log');
    assert.match(log, /Rejected GET \/media\/x\.mp3\?mark=token-expired \(.*401: This invite has ended/);
    assert.equal(/Rejected invalid token/.test(log), false, log.split('\n').filter((line) => line.includes('invalid token')).join('\n'));
    assert.equal(log.includes(token), false);
  });

  test('while multiroom is off there are no guests: the page says so, the trade is refused', async () => {
    assert.equal((await ask(off, 'GET', '/remote/abcdefghjkmn')).status, 200, 'the page is served: it is the page that says why');
    const answer = await ask(off, 'POST', mr('/guest/redeem'), { body: { code: 'abcdefghjkmn' } });
    assert.deepEqual([answer.status, answer.body], [403, { error: 'Multiroom is not enabled on this server' }]);
    const boss = await login(off, BOSS);
    assert.equal((await ask(off, 'POST', mr('/groups/default/invite'), { token: boss, body: {} })).status, 403);
  });

  test('a server with no accounts: a guest is everybody, as everybody is', async () => {
    const mine = (await ask(noAccounts, 'POST', mr('/groups/default'), { body: {} })).body.group;
    const invite = await ask(noAccounts, 'POST', mr(`/groups/${mine}/invite`), { body: {} });
    assert.equal(invite.status, 200, JSON.stringify(invite.body));
    const traded = await ask(noAccounts, 'POST', mr('/guest/redeem'), { body: { code: invite.body.code } });
    assert.deepEqual([traded.status, traded.body.group], [200, mine]);
    // The token is not needed there, and not looked at: with it and without it the answer is the one everybody gets.
    const withIt = await ask(noAccounts, 'GET', mr('/state'), { token: traded.body.token });
    const without = await ask(noAccounts, 'GET', mr('/state'));
    assert.deepEqual([withIt.status, without.status], [200, 200]);
    assert.deepEqual(withIt.body.state.groups.map((group) => [group.id, group.invited]), [[mine, true]]);
    assert.deepEqual(without.body.state.groups.map((group) => [group.id, group.invited]), [[mine, true]]);
    assert.equal((await ask(noAccounts, 'POST', mr(`/groups/${mine}/pause`), { token: traded.body.token, body: {} })).status, 200);
  });
}

describe('multiroom guest: node', LEG, () => scenario(process.execPath));
describe('multiroom guest: bun', { ...LEG, skip: noBun }, () => scenario(BUN_BIN));
