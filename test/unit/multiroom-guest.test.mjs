/**
 * src/api/multiroom-guest.js: a guest of a multiroom group. What a guest may
 * ask for, the token, the user the login wall makes of it, and the two routes
 * in front of the wall (the guest's page and the trade of a code for a
 * token), with invites, accounts and a clock of the test's. The wall itself,
 * and every route behind it, are in test/integration/multiroom-guest.test.mjs
 * on a real server.
 *
 * What these pin:
 *
 *   - what a guest may ask for is a list: six library reads, a cover, and the
 *     multiroom API; nothing else, and nothing under another spelling
 *   - a guest's token names its invite and NO account, and ends with the
 *     invite; a token with either of a guest's claims is a guest's or nothing
 *   - the user a guest is: the inviting account's libraries and name, no row
 *     of its own, no writes, never an admin, and nothing else of that account
 *   - an invite that is no more is a 401, whatever was asked for; a request a
 *     guest may not make is a 403; an account that is gone takes its invite
 *     with it; while multiroom is off no guest gets in
 *   - the page is the same for every code, is served under one spelling of
 *     its address only, and tells nobody whether a code is an invite's; what
 *     gets to the route and is not shaped like an invite's code is answered 404
 *   - the trade: a token for a live invite, and one answer for every code
 *     that is not one; the code is in no log line
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import winston from 'winston';
import WebError from '../../src/util/web-error.js';
import {
  isGuestRouteAllowed, claimsInvite, mintGuestToken, authenticate, setupBeforeAuth, REDEEM_PATH, ENDED,
} from '../../src/api/multiroom-guest.js';
import { createInvites } from '../../src/state/multiroom-invites.js';
import { fakeApp, answerFor } from '../helpers/multiroom-app.mjs';
import { fakeTimers } from '../helpers/multiroom-fakes.mjs';

const GID = 'g'.repeat(43);
const OTHER = 'h'.repeat(43);
const SECRET = 'a secret of the test\'s';
const PAGE = '<!doctype html><title>the guest\'s page</title>';
// A users-table row, with what must never reach a guest.
const PAUL = { id: 7, username: 'paul', password: 'a-hash', salt: 'a-salt', is_admin: 1, lastfm_user: 'paul-fm', lastfm_password: 'fm-secret', allow_upload: 1, allow_mkdir: 1, allow_file_modify: 1, allow_server_audio: 1, allow_discovery_jobs: 1 };
const LIBRARIES = [{ id: 3, name: 'Music' }, { id: 5, name: 'Audiobooks' }];

function setup() {
  const env = { at: 1_765_000_000_000, enabled: true, users: new Map([['paul', PAUL]]), timers: fakeTimers(), read: 0, readFails: null };
  env.invites = createInvites({ now: () => env.at, timers: env.timers });
  env.deps = {
    enabled: () => env.enabled,
    secret: () => SECRET,
    invites: env.invites,
    hasUsers: () => env.users.size > 0,
    findUser: (username) => env.users.get(username),
    librariesOf: (user) => (user.username === 'paul' ? LIBRARIES : []),
    now: () => env.at,
    readPage: () => { env.read += 1; return env.readFails ? Promise.reject(env.readFails) : Promise.resolve(PAGE); },
  };
  env.app = fakeApp();
  setupBeforeAuth(env.app, env.deps);
  return env;
}

/** What winston was told while `work` ran: [[level, line]]. */
async function logged(work) {
  const lines = [];
  const was = {};
  for (const level of ['debug', 'info', 'warn', 'error']) {
    was[level] = winston[level];
    winston[level] = (line) => { lines.push([level, String(line)]); };
  }
  try {
    await work();
  } finally {
    for (const level of Object.keys(was)) { winston[level] = was[level]; }
  }
  return lines;
}

const refused = (status, message) => (err) => err instanceof WebError && err.status === status && (message === undefined || err.message === message);
const request = (method, path, extra = {}) => ({ method, path, ip: '203.0.113.9', ...extra });
/** The claims of a token the way the wall has them after it verified it. */
const claimsOf = (token) => jwt.verify(token, SECRET);

describe('multiroom guest: what a guest may ask for', () => {
  test('the library as the guest\'s page reads it, a cover, and the multiroom API', () => {
    for (const [method, path] of [
      ['POST', '/api/v1/file-explorer'], ['POST', '/api/v1/db/artists'], ['POST', '/api/v1/db/artists-albums'], ['POST', '/api/v1/db/albums'],
      ['POST', '/api/v1/db/album-songs'], ['POST', '/api/v1/db/search'],
      ['GET', '/album-art/0123abcd.jpg'], ['GET', '/album-art/a cover (1).png'],
      ['GET', '/api/v1/multiroom/state'], ['GET', `/api/v1/multiroom/groups/${GID}/queue`], ['POST', `/api/v1/multiroom/groups/${GID}/queue/add`],
      ['POST', `/api/v1/multiroom/groups/${GID}/play`], ['DELETE', `/api/v1/multiroom/groups/${GID}`], ['POST', '/api/v1/multiroom/groups/default/play'],
    ]) {
      assert.equal(isGuestRouteAllowed(method, path), true, `${method} ${path}`);
    }
  });

  test('and nothing else', () => {
    for (const [method, path] of [
      // The library, read any other way, and everything that is an account's own.
      ['GET', '/api/v1/db/artists'], ['GET', '/api/v1/db/albums'], ['POST', '/api/v1/db/metadata'], ['POST', '/api/v1/db/metadata/batch'], ['POST', '/api/v1/db/rate-song'],
      ['POST', '/api/v1/db/recent/added'], ['POST', '/api/v1/db/random-songs'], ['GET', '/api/v1/db/status'], ['POST', '/api/v1/db/genres'],
      ['POST', '/api/v1/file-explorer/recursive'], ['POST', '/api/v1/file-explorer/m3u'], ['POST', '/api/v1/file-explorer/upload'], ['POST', '/api/v1/file-explorer/mkdir'],
      ['GET', '/api/v1/playlist/getall'], ['POST', '/api/v1/playlist/save'], ['POST', '/api/v1/playlist/delete'], ['POST', '/api/v1/shared/make-shared'],
      ['POST', '/api/v1/lastfm/scrobble-by-filepath'], ['POST', '/api/v1/stats/plays'], ['GET', '/api/v1/stats/summary'],
      // A track's audio, by any road.
      ['GET', '/media/Music/a.mp3'], ['GET', '/transcode/Music/a.mp3'], ['POST', '/api/v1/download/zip'], ['GET', '/api/v1/download/shared'],
      // The server.
      ['GET', '/api/'], ['GET', '/api'], ['GET', '/api/v1/ping'], ['GET', '/api/v1/admin/users'], ['POST', '/api/v1/admin/config/trust-proxy'], ['GET', '/api/v1/admin/multiroom/status'],
      ['POST', '/api/v1/auth/login'], ['POST', '/api/v1/ytdl'], ['GET', '/api/v1/discovery/plugins'],
      ['GET', '/group'], ['GET', '/sendspin'], ['GET', '/'], ['GET', '/admin'], ['GET', '/remote/abcdefghjkmn'],
      // What is allowed, under another method.
      ['GET', '/api/v1/file-explorer'], ['PUT', '/api/v1/db/search'], ['DELETE', '/api/v1/db/albums'], ['POST', '/album-art/0123abcd.jpg'], ['DELETE', '/album-art/0123abcd.jpg'], ['HEAD', '/api/v1/db/search'],
    ]) {
      assert.equal(isGuestRouteAllowed(method, path), false, `${method} ${path}`);
    }
  });

  test('nothing under another spelling: the router takes these for the same routes, and this does not', () => {
    for (const [method, path] of [
      ['POST', '/api/v1/file-explorer/'], ['POST', '/API/V1/FILE-EXPLORER'], ['POST', '/api/v1/db/Search'], ['post', '/api/v1/db/search'], ['POST', '//api/v1/db/search'],
      ['POST', '/api/v1/db/search?x=1'], ['POST', ' /api/v1/db/search'], ['POST', '/api/v1/db/search '],
      ['GET', '/ALBUM-ART/0123abcd.jpg'], ['GET', '/album-art/'], ['GET', '/album-art'], ['GET', '/album-art/a/b.jpg'], ['GET', '/album-art/a.jpg/'], ['GET', '/album-art/..'],
      ['GET', '/album-art/.'], ['GET', '/album-art/a\\b.jpg'], ['GET', '/album-art/../api/v1/admin/users'], ['GET', '/album-art/x/../../api/v1/db/status'],
      ['GET', '/API/V1/MULTIROOM/state'], ['GET', '/api/v1/multiroom'], ['GET', '/api/v1/multiroom/'], ['GET', '/api/v1/multiroomx/state'], ['GET', '/api/v1/multiroom-admin/state'],
      ['GET', '/api/v1/multiroom/state/'], ['GET', '/api/v1/multiroom//state'], ['GET', `/api/v1/multiroom/groups/${GID}/queue/`], ['POST', `/api/v1/multiroom/groups//${GID}/play`],
      ['GET', '/api/v1/multiroom/../admin/users'], ['GET', '/api/v1/multiroom/./state'], ['GET', '/api/v1/multiroom/groups/../../admin/users'],
      ['GET', '/api/v1/multiroom/%2e%2e/admin/users'], ['GET', '/api/v1/multiroom/..%2fadmin'], ['GET', '/api/v1/multiroom/state;x'], ['GET', '/api/v1/multiroom/sta te'],
      ['GET', '/api/v1/multiroom/state\\..\\admin'], ['GET', '/x/api/v1/multiroom/state'], ['GET', 'api/v1/multiroom/state'],
    ]) {
      assert.equal(isGuestRouteAllowed(method, path), false, `${method} ${JSON.stringify(path)}`);
    }
    for (const [method, path] of [[undefined, '/api/v1/db/search'], ['POST', undefined], ['POST', null], [null, null], ['POST', ['/api/v1/db/search']], ['POST', { toString: () => '/api/v1/db/search' }]]) {
      assert.equal(isGuestRouteAllowed(method, path), false);
    }
  });
});

describe('multiroom guest: the token', () => {
  test('it names the invite and no account, and ends when the invite does', () => {
    const env = setup();
    const { invite } = env.invites.open(GID, 'paul', PAUL.id);
    const token = mintGuestToken(invite, { secret: SECRET, now: env.at });
    const claims = jwt.decode(token);
    assert.deepEqual(Object.keys(claims).sort(), ['exp', 'iat', 'invite', 'multiroomGuest']);
    assert.deepEqual([claims.multiroomGuest, claims.invite], [true, invite.id]);
    // No account, by any name code elsewhere reads one under.
    for (const name of ['username', 'user', 'jukebox', 'shareToken', 'federationGuest', 'admin', 'group', 'code']) { assert.equal(name in claims, false, name); }
    assert.equal(token.includes(invite.code), false, 'and the code is not in it');
    assert.equal(JSON.stringify(claims).includes(invite.code), false);
    // (`iat` is the real clock's; the token lives as long as the invite has left by the clock it was given,
    // and a second more: its time is counted in whole seconds, and must not be up before the invite's.)
    assert.equal(claims.exp - claims.iat, 24 * 60 * 60 + 1);
    assert.doesNotThrow(() => jwt.verify(token, SECRET));
    assert.throws(() => jwt.verify(token, 'another secret'));
  });

  test('an invite with an hour left gives a token with an hour left, and never one that is up before the invite is', () => {
    const env = setup();
    const { invite } = env.invites.open(GID, 'paul', PAUL.id);
    const life = (now) => { const claims = jwt.decode(mintGuestToken(invite, { secret: SECRET, now })); return claims.exp - claims.iat; };
    assert.equal(life(invite.expiresAt - 3_600_000), 3601);
    assert.equal(life(invite.expiresAt - 1500), 3, 'rounded up, and a second on top');
    assert.equal(life(invite.expiresAt - 1), 2);
    assert.equal(life(invite.expiresAt), 2);
    assert.equal(life(invite.expiresAt + 60_000), 2);
    // Made at any moment of a second, it outlives the invite: `iat` is the second it was made in, cut down to a whole one.
    for (const left of [1, 400, 999, 1000, 1001, 59_999]) {
      const now = invite.expiresAt - left;
      const madeAt = Math.floor(now / 1000);   // the whole second a token made at `now` says it was made in
      assert.ok((madeAt + life(now)) * 1000 >= invite.expiresAt, `made ${left} ms before the end`);
    }
  });

  test('a token that carries either of a guest\'s claims is asked about as a guest\'s', () => {
    for (const yes of [{ multiroomGuest: true, invite: 'x' }, { multiroomGuest: true }, { invite: 'x' }, { multiroomGuest: false }, { invite: null }, { username: 'paul', invite: 'x' }, { username: 'paul', multiroomGuest: true },
      { jukebox: true, username: 'paul', multiroomGuest: 0 }]) {
      assert.equal(claimsInvite(yes), true, JSON.stringify(yes));
    }
    for (const no of [{ username: 'paul' }, { username: 'paul', jukebox: true }, { shareToken: true, playlistId: 'p' }, { federationGuest: true }, {}, null, undefined, 'a string', 42, []]) {
      assert.equal(claimsInvite(no), false, JSON.stringify(no));
    }
  });
});

describe('multiroom guest: the user a guest is', () => {
  test('the inviting account\'s name and libraries, no row of its own, no writes, never an admin, and nothing else of the account', () => {
    const env = setup();
    const { invite } = env.invites.open(GID, 'paul', PAUL.id);
    const user = authenticate(claimsOf(mintGuestToken(invite, { secret: SECRET, now: env.at })), request('POST', '/api/v1/db/search'), env.deps);
    assert.deepEqual(user, {
      id: null,
      username: 'paul',
      guest: true,
      invite: { id: invite.id, group: GID },
      admin: false,
      vpaths: ['Music', 'Audiobooks'],
      libraryIds: [3, 5],
      allow_upload: 0,
      allow_mkdir: 0,
      allow_file_modify: 0,
      allow_server_audio: 0,
      allow_discovery_jobs: 0,
    });
    // (deepEqual has said it. Named all the same, for whoever adds a spread of the row one day.)
    for (const name of ['password', 'salt', 'lastfm_user', 'lastfm_password', 'is_admin']) { assert.equal(name in user, false, name); }
    assert.equal('code' in user.invite, false);
  });

  test('every request a guest may make gets that user; the account is read anew each time', () => {
    const env = setup();
    const { invite } = env.invites.open(GID, 'paul', PAUL.id);
    const claims = claimsOf(mintGuestToken(invite, { secret: SECRET, now: env.at }));
    for (const [method, path] of [['POST', '/api/v1/file-explorer'], ['GET', '/album-art/x.jpg'], ['GET', '/api/v1/multiroom/state'], ['POST', `/api/v1/multiroom/groups/${OTHER}/play`]]) {
      assert.equal(authenticate(claims, request(method, path), env.deps).username, 'paul', `${method} ${path}`);
    }
    // The account lost a library since: so did its guests.
    env.deps.librariesOf = () => [LIBRARIES[1]];
    assert.deepEqual(authenticate(claims, request('POST', '/api/v1/db/albums'), env.deps).vpaths, ['Audiobooks']);
    assert.deepEqual(authenticate(claims, request('POST', '/api/v1/db/albums'), env.deps).libraryIds, [5]);
  });

  test('an invite that is no more is a 401, whatever was asked for: ended, run out, never there', () => {
    const env = setup();
    const { invite } = env.invites.open(GID, 'paul', PAUL.id);
    const claims = claimsOf(mintGuestToken(invite, { secret: SECRET, now: env.at }));
    const ask = (path = '/api/v1/db/search', with_ = claims) => () => authenticate(with_, request('POST', path), env.deps);
    assert.doesNotThrow(ask());
    env.invites.end(GID);
    assert.throws(ask(), refused(401, ENDED));
    assert.throws(ask('/api/v1/admin/users'), refused(401, ENDED), 'a 401 and not a 403: nothing is said of what a guest may ask');
    // A new invite to the same group is another invite: the old token is not its.
    const anew = env.invites.open(GID, 'paul', PAUL.id).invite;
    assert.throws(ask(), refused(401, ENDED));
    assert.doesNotThrow(ask('/api/v1/db/search', { multiroomGuest: true, invite: anew.id }));
    // Its time is up (the wall has verified the token: say its `exp` was wrong, or the clock moved).
    env.at = anew.expiresAt;
    assert.throws(ask('/api/v1/db/search', { multiroomGuest: true, invite: anew.id }), refused(401, ENDED));
  });

  test('what does not say, exactly, that it is a guest of an invite is no guest, while that invite lives', () => {
    const env = setup();
    const live = env.invites.open(OTHER, 'paul', PAUL.id).invite;
    const ask = (claims) => () => authenticate(claims, request('POST', '/api/v1/db/search'), env.deps);
    // (The invite is there, and a token that says it right gets in: the refusals below are of the claims, not of the invite.)
    assert.doesNotThrow(ask({ multiroomGuest: true, invite: live.id }));
    for (const odd of [{ multiroomGuest: true, invite: 'no-such-invite' }, { multiroomGuest: true }, { invite: live.id }, { multiroomGuest: 'true', invite: live.id }, { multiroomGuest: 1, invite: live.id },
      { multiroomGuest: false, invite: live.id }, { multiroomGuest: null, invite: live.id }, { multiroomGuest: {}, invite: live.id },
      { multiroomGuest: true, invite: 42 }, { multiroomGuest: true, invite: null }, { multiroomGuest: true, invite: [live.id] }, { multiroomGuest: true, invite: { id: live.id } }, { multiroomGuest: true, invite: live.code },
      { multiroomGuest: true, invite: live.group }, { multiroomGuest: true, invite: ` ${live.id}` }, { multiroomGuest: true, invite: live.id.toUpperCase() }]) {
      assert.throws(ask(odd), refused(401, ENDED), JSON.stringify(odd));
    }
    assert.equal(env.invites.byId(live.id), live, 'and none of that touched the invite');
    assert.doesNotThrow(ask({ multiroomGuest: true, invite: live.id }));
  });

  test('an ended invite is no news in the log, and the token is not in it', async () => {
    const env = setup();
    const { invite } = env.invites.open(GID, 'paul', PAUL.id);
    env.invites.end(GID);
    const lines = await logged(() => {
      assert.throws(() => authenticate({ multiroomGuest: true, invite: invite.id }, request('POST', '/api/v1/db/search'), env.deps), refused(401));
    });
    assert.deepEqual(lines.map(([level]) => level), ['debug']);
    assert.equal(lines.join(' ').includes(invite.id), false);
    assert.equal(lines.join(' ').includes(invite.code), false);
  });

  test('a request a guest may not make is a 403, logged as a refusal, and the invite stays', async () => {
    const env = setup();
    const { invite } = env.invites.open(GID, 'paul', PAUL.id);
    const claims = { multiroomGuest: true, invite: invite.id };
    const lines = await logged(() => {
      for (const [method, path] of [['GET', '/media/Music/a.mp3'], ['POST', '/api/v1/playlist/delete'], ['GET', '/api/v1/admin/users'], ['GET', '/api/'], ['GET', '/group']]) {
        assert.throws(() => authenticate(claims, request(method, path), env.deps), refused(403, 'Forbidden'), `${method} ${path}`);
      }
    });
    assert.equal(lines.length, 5);
    assert.deepEqual([...new Set(lines.map(([level]) => level))], ['warn'], 'somebody is trying what the page never asks for');
    assert.match(lines[0][1], /a guest of "paul" was refused GET, from 203\.0\.113\.9 on "\/media\/Music\/a\.mp3"/);
    assert.equal(lines.join(' ').includes(invite.id), false);
    assert.equal(lines.join(' ').includes(invite.code), false);
    assert.equal(env.invites.byId(invite.id), invite);
    assert.doesNotThrow(() => authenticate(claims, request('POST', '/api/v1/db/search'), env.deps));
  });

  test('what was asked for cannot write a line of its own into the log', async () => {
    const env = setup();
    const { invite } = env.invites.open(GID, 'paul', PAUL.id);
    const nasty = `/x\n2026-12-07 info: an admin logged in\r\n${'y'.repeat(600)}`;
    const lines = await logged(() => {
      assert.throws(() => authenticate({ multiroomGuest: true, invite: invite.id }, request('GET\nX', nasty), env.deps), refused(403));
    });
    assert.equal(lines.length, 1);
    assert.equal(/[\r\n]/.test(lines[0][1]), false, 'one line');
    assert.ok(lines[0][1].length < 400, 'and a short one');
  });

  test('the account that invited is gone: a 401, and its invite goes with it', async () => {
    const env = setup();
    const { invite } = env.invites.open(GID, 'paul', PAUL.id);
    const claims = { multiroomGuest: true, invite: invite.id };
    env.users.set('anna', { id: 9, username: 'anna' });
    env.users.delete('paul');
    const lines = await logged(() => {
      assert.throws(() => authenticate(claims, request('POST', '/api/v1/db/search'), env.deps), refused(401, ENDED));
    });
    assert.deepEqual(lines.map(([level]) => level), ['info']);
    assert.equal(env.invites.of(GID), null, 'ended, not left for the day it has');
    // Made again under the same name, it is not the account that invited: the invite is gone.
    env.users.set('paul', PAUL);
    assert.throws(() => authenticate(claims, request('POST', '/api/v1/db/search'), env.deps), refused(401, ENDED));
  });

  test('an account that was removed and made again under its old name is another account: its guests are not the new one\'s', () => {
    const env = setup();
    const { invite } = env.invites.open(GID, 'paul', PAUL.id);
    const claims = { multiroomGuest: true, invite: invite.id };
    assert.deepEqual(authenticate(claims, request('POST', '/api/v1/db/search'), env.deps).vpaths, ['Music', 'Audiobooks']);
    // Removed and made again before any guest asked for anything: the same name, another row, other libraries.
    env.users.set('paul', { ...PAUL, id: PAUL.id + 1 });
    env.deps.librariesOf = () => [{ id: 9, name: 'The new account\'s own' }];
    assert.throws(() => authenticate(claims, request('POST', '/api/v1/db/search'), env.deps), refused(401, ENDED), 'not let in to what the new account may read');
    assert.equal(env.invites.of(GID), null, 'and the invite is ended, for the code as for the tokens');
    // An invite that says no row at all (made where there were no accounts) is nobody's once there are accounts.
    const older = env.invites.open(OTHER, 'paul').invite;
    assert.throws(() => authenticate({ multiroomGuest: true, invite: older.id }, request('POST', '/api/v1/db/search'), env.deps), refused(401, ENDED));
    assert.equal(env.invites.of(OTHER), null);
  });

  test('multiroom switched off: no guest gets in, the invites are ended, and switching it on again brings none back', async () => {
    const env = setup();
    const { invite } = env.invites.open(GID, 'paul', PAUL.id);
    const other = env.invites.open(OTHER, 'paul', PAUL.id).invite;
    const claims = { multiroomGuest: true, invite: invite.id };
    env.enabled = false;
    const lines = await logged(() => {
      assert.throws(() => authenticate(claims, request('POST', '/api/v1/db/search'), env.deps), refused(401, ENDED));
      assert.throws(() => authenticate(claims, request('GET', '/api/v1/multiroom/state'), env.deps), refused(401, ENDED));
    });
    assert.deepEqual(lines.filter(([level]) => level === 'info').map(([, line]) => line), ['[multiroom] 2 invite(s) ended: multiroom is switched off'], 'said once, with how many');
    assert.deepEqual([env.invites.size, env.invites.byId(invite.id), env.invites.byCode(other.code)], [0, null, null], 'every one of them, not only the one that was asked with');
    env.enabled = true;
    assert.throws(() => authenticate(claims, request('POST', '/api/v1/db/search'), env.deps), refused(401, ENDED), 'whoever switched it off put the guests out: they are not back');
  });

  test('with no accounts at all (where the wall never asks this) a guest is nobody', () => {
    const env = setup();
    const { invite } = env.invites.open(GID, 'paul', PAUL.id);
    env.users.clear();
    assert.throws(() => authenticate({ multiroomGuest: true, invite: invite.id }, request('POST', '/api/v1/db/search'), env.deps), refused(401, ENDED));
  });
});

// ── the two routes in front of the wall ─────────────────────────────────────

/** One request to a route of the fake app: { status, headers, body, to, next }. */
async function run(app, method, url, { body = undefined, path = url } = {}) {
  const route = app.routes.find((entry) => entry.method === method && (entry.path === url || (entry.path === '/remote/:code' && url.startsWith('/remote/'))));
  assert.ok(route, `${method} ${url} is mounted`);
  const out = { status: 200, headers: {}, body: undefined, to: null, next: false };
  const res = {
    set(name, value) { out.headers[String(name).toLowerCase()] = String(value); return res; },
    type(kind) { out.headers['content-type'] = kind; return res; },
    status(code) { out.status = code; return res; },
    send(text) { out.body = text; return res; },
    json(value) { out.body = JSON.parse(JSON.stringify(value)); return res; },
    redirect(status, to) { out.status = status; out.to = to; return res; },
  };
  // (As Express gives it: the last part of the address, whatever came after a slash is not it.)
  const code = url.startsWith('/remote/') ? url.split('/')[2] : undefined;
  try {
    await route.handler({ method, path, params: { code }, body, ip: '203.0.113.9', headers: {} }, res, () => { out.next = true; });
  } catch (err) {
    const answer = answerFor(err);
    out.status = answer.status;
    out.body = answer.body;
  }
  return out;
}

describe('multiroom guest: the page, in front of the wall', () => {
  test('the routes there are', () => {
    assert.deepEqual(setup().app.list(), ['GET /remote/:code', `POST ${REDEEM_PATH}`]);
    assert.equal(REDEEM_PATH, '/api/v1/multiroom/guest/redeem');
  });

  test('the same page for every code that is shaped like one: an invite\'s, an ended one\'s, one that never was', async () => {
    const env = setup();
    const { invite } = env.invites.open(GID, 'paul', PAUL.id);
    const live = await run(env.app, 'GET', `/remote/${invite.code}`);
    assert.deepEqual([live.status, live.body, live.headers['content-type'], live.next], [200, PAGE, 'html', false]);
    assert.equal(live.headers['referrer-policy'], 'no-referrer', 'the address holds the code: it rides along nowhere');
    assert.equal(live.headers['cache-control'], 'no-store');
    env.invites.end(GID);
    const ended = await run(env.app, 'GET', `/remote/${invite.code}`);
    const never = await run(env.app, 'GET', '/remote/zzzzzzzzzzzz');
    assert.deepEqual(ended, live, 'nothing in the answer says which of the three it was');
    assert.deepEqual(never, live);
    env.enabled = false;
    assert.deepEqual(await run(env.app, 'GET', `/remote/${invite.code}`), live, 'and while multiroom is off the page says so, not the route');
    assert.equal(env.read, 4);
  });

  test('what gets to the route and is not shaped like an invite\'s code is no page of its: it is answered 404 here, and nothing is read for it', async () => {
    const env = setup();
    // (Eight characters among them: the codes of the Jukebox's remote, which was at this address before. On a
    // server, the files of the web app's own `remote` folder never get this far: they are served in front of it.)
    for (const code of ['Ab3_-xyz', 'abcdefgh', 'ABCDEFGH', 'index.html', 'group.html', 'abcdefghjkmnp', 'ABCDEFGHJKMNP', 'abcdefghijkm', 'ABCDEFGHIJKM', 'abcdefghjk0n']) {
      const answer = await run(env.app, 'GET', `/remote/${code}`);
      assert.deepEqual([answer.status, answer.body, answer.next, answer.to], [404, { error: 'Not Found' }, false, null], code);
    }
    assert.equal(env.read, 0);
  });

  test('a code with capitals in it (typed, or put through a keyboard that begins a word with one) is the same code: sent to its own address', async () => {
    const env = setup();
    const lands = (from, to) => new URL(to, `http://host${from}`).pathname;
    for (const from of ['/remote/Abcdefghjkmn', '/remote/ABCDEFGHJKMN', '/remote/abcdefghjkmN', '/REMOTE/Abcdefghjkmn/']) {
      const typed = from.split('/')[2];
      const answer = await run(env.app, 'GET', `/remote/${typed}`, { path: from });
      // It is the same code: sent to its own address, and not answered with an error.
      assert.deepEqual([answer.status, answer.next, answer.body], [302, false, undefined], from);
      assert.equal(answer.to.startsWith('/'), false, answer.to);
      assert.equal(lands(from, answer.to), '/remote/abcdefghjkmn', `${from} → ${answer.to}`);
    }
    assert.equal(env.read, 0);
  });

  test('under another spelling of its address the page is not served: the browser is sent to the one where its files are found', async () => {
    const env = setup();
    const lands = (from, to) => new URL(to, `http://host${from}`).pathname;
    for (const from of ['/remote/abcdefghjkmn/', '/REMOTE/abcdefghjkmn', '/Remote/abcdefghjkmn/', '/music/remote/abcdefghjkmn/']) {
      const answer = await run(env.app, 'GET', '/remote/abcdefghjkmn', { path: from.replace(/^\/music/, '') });
      assert.equal(answer.status, 302, from);
      assert.equal(answer.body, undefined);
      // Said relative to where the browser is, so that a server a proxy mounts under a path is not left.
      assert.equal(answer.to.startsWith('/'), false, answer.to);
      assert.equal(lands(from, answer.to), from.startsWith('/music') ? '/music/remote/abcdefghjkmn' : '/remote/abcdefghjkmn', `${from} → ${answer.to}`);
    }
    assert.equal(env.read, 0);
  });

  test('a page that cannot be read is a 500 that names no file', async () => {
    const env = setup();
    env.readFails = new Error('ENOENT: no such file, open \'C:\\somewhere\\webapp\\remote\\group.html\'');
    let answer;
    const lines = await logged(async () => { answer = await run(env.app, 'GET', '/remote/abcdefghjkmn'); });
    assert.deepEqual([answer.status, answer.body], [500, { error: 'Failed to serve the remote page' }]);
    assert.deepEqual(lines.map(([level]) => level), ['warn'], 'why is in the log');
  });
});

describe('multiroom guest: a code for a token', () => {
  test('a live invite\'s code gives a token for it, the group, and when it ends', async () => {
    const env = setup();
    const { invite } = env.invites.open(GID, 'paul', PAUL.id);
    let answer;
    const lines = await logged(async () => { answer = await run(env.app, 'POST', REDEEM_PATH, { body: { code: invite.code } }); });
    assert.equal(answer.status, 200);
    // Whoever runs the server is told that a link is in use, whose it is and from where: not the code, not the token.
    assert.deepEqual(lines, [['info', '[multiroom] a guest came in by an invite of "paul", from 203.0.113.9']]);
    assert.deepEqual(Object.keys(answer.body).sort(), ['expiresAt', 'group', 'token']);
    assert.deepEqual([answer.body.group, answer.body.expiresAt], [GID, invite.expiresAt]);
    assert.equal(answer.headers['cache-control'], 'no-store');
    const claims = jwt.verify(answer.body.token, SECRET);
    assert.deepEqual([claims.multiroomGuest, claims.invite, 'username' in claims], [true, invite.id, false]);
    // And that token is a guest's at the wall.
    assert.equal(authenticate(claims, request('POST', '/api/v1/db/search'), env.deps).invite.group, GID);
    // Asked again: another token for the same invite, and the invite is as it was.
    const again = await run(env.app, 'POST', REDEEM_PATH, { body: { code: invite.code } });
    assert.equal(jwt.verify(again.body.token, SECRET).invite, invite.id);
    assert.equal(env.invites.of(GID), invite);
  });

  test('one answer for every code that is not one, and the code is in no log line', async () => {
    const env = setup();
    const { invite } = env.invites.open(GID, 'paul', PAUL.id);
    const ended = env.invites.open(OTHER, 'paul').invite;
    env.invites.end(OTHER);
    const near = `${invite.code.slice(0, 11)}${invite.code[11] === 'a' ? 'b' : 'a'}`;
    const lines = await logged(async () => {
      for (const body of [{ code: ended.code }, { code: near }, { code: invite.code.toUpperCase() }, { code: `${invite.code} ` }, { code: invite.id }, { code: 'Ab3_-xyz' }, { code: '' }, { code: 42 }, { code: null },
        { code: [invite.code] }, { code: { toString: () => invite.code } }, {}, undefined, null, 'abcdefghjkmn', [invite.code]]) {
        const answer = await run(env.app, 'POST', REDEEM_PATH, { body });
        assert.deepEqual([answer.status, answer.body], [404, { error: ENDED }], JSON.stringify(body));
      }
    });
    // No news, sixteen times over: the server's own line for a refused request is the one that is read (src/server.js).
    assert.equal(lines.length, 16);
    assert.deepEqual([...new Set(lines.map(([level]) => level))], ['debug']);
    for (const secret of [invite.code, near, ended.code, invite.id]) { assert.equal(lines.join(' ').includes(secret), false); }
    assert.equal(env.invites.of(GID), invite, 'and the invite is as it was');
  });

  test('its time is up: the same answer', async () => {
    const env = setup();
    const { invite } = env.invites.open(GID, 'paul', PAUL.id);
    env.at = invite.expiresAt - 1;
    assert.equal((await run(env.app, 'POST', REDEEM_PATH, { body: { code: invite.code } })).status, 200);
    env.at = invite.expiresAt;
    assert.deepEqual((await run(env.app, 'POST', REDEEM_PATH, { body: { code: invite.code } })).body, { error: ENDED });
  });

  test('while multiroom is off: a 403 that says so, for any code, and the invites there were are ended', async () => {
    const env = setup();
    const { invite } = env.invites.open(GID, 'paul', PAUL.id);
    env.enabled = false;
    for (const code of ['zzzzzzzzzzzz', invite.code]) {
      const answer = await run(env.app, 'POST', REDEEM_PATH, { body: { code } });
      assert.deepEqual([answer.status, answer.body], [403, { error: 'Multiroom is not enabled on this server' }]);
    }
    assert.equal(env.invites.size, 0);
    // Switched on again: the code is no invite's any more.
    env.enabled = true;
    assert.deepEqual((await run(env.app, 'POST', REDEEM_PATH, { body: { code: invite.code } })).body, { error: ENDED });
  });

  test('the account that invited is gone, or is another account by now: the code is no invite\'s any more, and the invite is ended', async () => {
    const env = setup();
    const { invite } = env.invites.open(GID, 'paul', PAUL.id);
    env.users.set('anna', { id: 9, username: 'anna' });
    env.users.delete('paul');
    const lines = await logged(async () => {
      assert.deepEqual((await run(env.app, 'POST', REDEEM_PATH, { body: { code: invite.code } })).body, { error: ENDED });
    });
    assert.equal(env.invites.of(GID), null);
    // Why it ended is said, once, to whoever runs the server; that a code was tried is the quiet line it always is.
    assert.deepEqual(lines, [
      ['info', '[multiroom] an invite was ended: the account that made it is no more ("paul")'],
      ['debug', '[multiroom] a guest code that is not one, or no longer one, was tried from 203.0.113.9'],
    ]);
    // Removed and made again under the same name: the same name, and not the account that invited.
    env.users.set('paul', PAUL);
    const again = env.invites.open(GID, 'paul', PAUL.id).invite;
    assert.equal((await run(env.app, 'POST', REDEEM_PATH, { body: { code: again.code } })).status, 200);
    env.users.set('paul', { ...PAUL, id: PAUL.id + 1 });
    const answer = await run(env.app, 'POST', REDEEM_PATH, { body: { code: again.code } });
    assert.deepEqual([answer.status, answer.body], [404, { error: ENDED }]);
    assert.equal(env.invites.of(GID), null);
  });

  test('a server with no accounts: the invite is good as it is (everyone is the one account there is)', async () => {
    const env = setup();
    env.users.clear();
    const { invite } = env.invites.open(GID, 'mstream-user');
    const answer = await run(env.app, 'POST', REDEEM_PATH, { body: { code: invite.code } });
    assert.deepEqual([answer.status, answer.body.group], [200, GID]);
    assert.equal(env.invites.of(GID), invite);
  });
});
