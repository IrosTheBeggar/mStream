/**
 * src/api/multiroom-control.js: the multiroom HTTP API, with the engine's real
 * groups behind the real line protocol in this process
 * (test/helpers/multiroom-app.mjs) and no ffmpeg: who may see and do what, and
 * what each route asks of the engine and answers. The same routes on a real
 * server, with a real engine that plays, are in
 * test/integration/multiroom-api.test.mjs.
 *
 * What these pin:
 *
 *   - while multiroom is off every route answers 403 and the engine is asked
 *     nothing; a guest that carries no invite, a shared-playlist link, a
 *     federation peer and a request with no account are refused on every
 *     route
 *   - a group is its owner's and an admin's. To everyone else it answers "no
 *     such group", word for word what an id that never was one answers
 *   - an account makes only so many groups, counted where two requests at once
 *     cannot both be the last one allowed
 *   - an account puts its own speakers into its own groups; another account's
 *     is an admin's to place and nobody else's; nobody is kept in a group: an
 *     account can always take its own speaker out, and is told nothing of who
 *     else is in there
 *   - what an account sees of the state is its own groups, its own speakers
 *     and the speakers in its groups; an admin sees all of it
 *   - a queue is filled from library paths, resolved before the engine hears
 *     of them; what cannot be played is left out and named; a request is done
 *     whole or not at all
 *   - a refusal of the engine's is passed on as it was said, with a status to
 *     match; a mistake of the engine's is answered with a sentence that says
 *     nothing, whatever the engine said; an engine that cannot be asked is one
 *     fixed sentence, and why is in the log
 *   - what is not a request is refused before the engine or the library is
 *     asked anything
 *   - the state is a long-poll: a client that holds the current revision
 *     waits for the next change and no longer than the poll time, one that
 *     goes away is let go of, and an error to one that waits is held back a
 *     moment
 *   - a control that is closed answers whoever waits, and asks the engine
 *     nothing more; what counts plays outlives it
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import winston from 'winston';
import WebError from '../../src/util/web-error.js';
import {
  createControl, visibleState, commands, owns, mayPlace, isGuest, inviteOf, accountOf, callerOf, unsigned, setup as serverSetup, stop as serverStop,
  PREFIX, API_GENERATION, MAX_GROUPS_PER_ACCOUNT, MAX_ADD_BYTES, MAX_GUEST_FILES, ERROR_HOLD_MS,
} from '../../src/api/multiroom-control.js';
import { createInvites, invites as serverInvites, INVITE_MS } from '../../src/state/multiroom-invites.js';
import { ENDED } from '../../src/api/multiroom-guest.js';
import * as controller from '../../src/state/multiroom.js';
import { POLL_MS, CROWDED_POLL_MS } from '../../src/state/multiroom-feed.js';
import { MAX_FILES } from '../../src/api/multiroom-items.js';
import { fakeApp, call, inProcessEngine } from '../helpers/multiroom-app.mjs';
import { fakeTimers, settle } from '../helpers/multiroom-fakes.mjs';

// A time limit on every suite here. These tests wait for answers, and an answer that never
// comes (the very thing some of them are about) would otherwise hold the run up for ever:
// Node's test runner does not give up on a promise that is never settled. With a limit, that
// is a test that fails.
const LIMIT = { timeout: 30_000 };

const PAUL = { id: 1, username: 'paul', admin: false, vpaths: ['Music'] };
const ANNA = { id: 2, username: 'anna', admin: false, vpaths: ['Music'] };
const ROOT = { id: 3, username: 'root', admin: true, vpaths: ['Music'] };
// An account that holds the per-user permission the plan names for speakers that are
// nobody's (the flag that was Server Audio's). There are no such speakers yet: it gives nothing.
const DJ = { id: 4, username: 'dj', admin: false, allow_server_audio: 1, vpaths: ['Music'] };
// A guest with no invite to any group. Nothing makes one (a guest is made by the wall from an
// invite: src/api/multiroom-guest.js); should one ever arrive, it is a guest of no group.
const STRAY_GUEST = { ...PAUL, guest: true };
const PEER = { username: 'federation:someone', federation: true, vpaths: ['Music'] };
/**
 * A guest of the group `gid`, as the wall makes one of its token (src/api/multiroom-guest.js): the
 * name and the libraries of the account that invited it, no row of its own, and the invite it came by.
 */
const guestOf = (env, gid, owner = PAUL) => ({
  id: null, username: owner.username, guest: true, invite: { id: env.invites.of(gid).id, group: gid }, admin: false, vpaths: owner.vpaths, libraryIds: [1],
  allow_upload: 0, allow_mkdir: 0, allow_file_modify: 0, allow_server_audio: 0, allow_discovery_jobs: 0,
});
// The routes a guest may call. Every other one answers a guest 403.
const GUEST_ROUTES = [
  'GET /api/v1/multiroom/state',
  'POST /api/v1/multiroom/groups/:gid/play',
  'POST /api/v1/multiroom/groups/:gid/pause',
  'POST /api/v1/multiroom/groups/:gid/next',
  'POST /api/v1/multiroom/groups/:gid/previous',
  'POST /api/v1/multiroom/groups/:gid/seek',
  'POST /api/v1/multiroom/groups/:gid/volume',
  'GET /api/v1/multiroom/groups/:gid/queue',
  'POST /api/v1/multiroom/groups/:gid/queue/add',
  'POST /api/v1/multiroom/groups/:gid/queue/remove',
  'POST /api/v1/multiroom/groups/:gid/queue/play',
];
const NOT_A_GUESTS = [403, 'not available to a guest'];
const NOBODY = '0'.repeat(43);   // shaped like a group's id, and never one

const MUSIC = path.resolve('/srv/music');
const UNAVAILABLE = [503, 'The multiroom engine is not available right now; try again shortly'];

/**
 * `feed`: what the feed is made with, on top of the usual. `request`: stands between the routes and the
 * engine, `(cmd, params, ask) => answer`, for a test that has to hold an answer back.
 */
function setup({ feed = {}, request = null, invites = null } = {}) {
  const engine = inProcessEngine();
  const app = fakeApp();
  const feedTimers = fakeTimers();
  const inviteTimers = fakeTimers();
  const env = { engine, app, feedTimers, inviteTimers, enabled: true, resolved: [] };
  // Its own invites, on the engine's clock: the server's are one list for the whole process.
  env.invites = invites === null ? createInvites({ now: () => engine.wall, timers: inviteTimers }) : invites(engine, inviteTimers);
  env.control = createControl({
    invites: env.invites,
    enabled: () => env.enabled,
    request: request === null ? engine.request : (cmd, params) => request(cmd, params, engine.request),
    events: engine.events,
    engineStatus: () => ({ enabled: env.enabled, running: true, pid: 4242 }),
    relayStatus: () => ({ open: 2, byUser: { paul: 2 }, unanswered: 0 }),
    now: () => engine.wall,
    timers: feedTimers,
    // Library paths under "Music/" are there; anything else is not.
    resolve: (files, user) => {
      env.resolved.push([files, user.username]);
      const ok = (file) => file.startsWith('Music/');
      // (`resolveGate`: a promise a test sets, to hold the lookup back as a slow disk would.)
      return Promise.resolve(env.resolveGate).then(() => ({
        items: files.filter(ok).map((file) => ({ file: path.join(MUSIC, file.slice(6)), path: file, title: path.basename(file, '.flac'), artist: null, album: null, durationMs: 60_000, art: null, by: user.username })),
        skipped: files.filter((file) => !ok(file)).map((file) => ({ file, reason: 'not-found' })),
      }));
    },
    feed,
  });
  env.control.mount(app);
  env.as = (user) => ({
    get: (url, query) => call(app, 'GET', `${PREFIX}${url}`, { user, query }),
    post: (url, body) => call(app, 'POST', `${PREFIX}${url}`, { user, body }),
    delete: (url, body) => call(app, 'DELETE', `${PREFIX}${url}`, { user, body }),
  });
  /** The state as this account's client sees it now. */
  env.state = async (user) => (await env.as(user).get('/state')).body.state;
  env.group = async (user, gid) => (await env.state(user)).groups.find((group) => group.id === gid);
  /** What the engine was asked since `from` (a length of `engine.sent`), by name. */
  env.askedSince = (from) => env.engine.sent.slice(from).map(([name]) => name);
  return env;
}

/** An answer's status and what it said. */
const said = async (answer) => { const { status, body } = await answer; return [status, body?.error ?? body]; };
const NO_GROUP = [404, 'no such group'];
const NO_SPEAKER = [404, 'no such speaker'];

/** Every route under the prefix, each with a path a request could really have. */
function everyRoute(app, gid = NOBODY) {
  return app.routes.filter((route) => route.path.startsWith(PREFIX))
    .map((route) => [route.method, route.path.replace(':gid', gid).replace(':sid', 'some-speaker')]);
}

describe('multiroom control: the routes there are', LIMIT, () => {
  test('one list, so that a new one is added on purpose (and to docs/openapi.yaml)', () => {
    const env = setup();
    assert.deepEqual(env.app.list(), [
      'GET /api/v1/multiroom/state',
      'POST /api/v1/multiroom/groups',
      'POST /api/v1/multiroom/groups/default',
      'DELETE /api/v1/multiroom/groups/:gid',
      'POST /api/v1/multiroom/groups/:gid/rename',
      'POST /api/v1/multiroom/groups/:gid/invite',
      'DELETE /api/v1/multiroom/groups/:gid/invite',
      'POST /api/v1/multiroom/groups/:gid/speakers',
      'POST /api/v1/multiroom/groups/:gid/play',
      'POST /api/v1/multiroom/groups/:gid/pause',
      'POST /api/v1/multiroom/groups/:gid/stop',
      'POST /api/v1/multiroom/groups/:gid/next',
      'POST /api/v1/multiroom/groups/:gid/previous',
      'POST /api/v1/multiroom/groups/:gid/seek',
      'POST /api/v1/multiroom/groups/:gid/repeat',
      'POST /api/v1/multiroom/groups/:gid/shuffle',
      'POST /api/v1/multiroom/groups/:gid/volume',
      'GET /api/v1/multiroom/groups/:gid/queue',
      'POST /api/v1/multiroom/groups/:gid/queue/add',
      'POST /api/v1/multiroom/groups/:gid/queue/remove',
      'POST /api/v1/multiroom/groups/:gid/queue/move',
      'POST /api/v1/multiroom/groups/:gid/queue/play',
      'POST /api/v1/multiroom/groups/:gid/queue/clear',
      'POST /api/v1/multiroom/speakers/:sid/volume',
      'POST /api/v1/multiroom/speakers/:sid/mute',
      'POST /api/v1/multiroom/speakers/:sid/forget',
      'GET /api/v1/admin/multiroom/status',
    ]);
    assert.deepEqual(env.app.middleware.map((entry) => entry.prefix), [PREFIX]);
    assert.equal(PREFIX, '/api/v1/multiroom');
    assert.equal(API_GENERATION, 1, 'what clients gate on: raised when an older client would trip over a change');
    assert.deepEqual({ MAX_GROUPS_PER_ACCOUNT, MAX_ADD_BYTES, ERROR_HOLD_MS }, { MAX_GROUPS_PER_ACCOUNT: 8, MAX_ADD_BYTES: 6 * 1024 * 1024, ERROR_HOLD_MS: 1000 });
  });
});

describe('multiroom control: who gets in at all', LIMIT, () => {
  test('while multiroom is off every route answers 403, and the engine is asked nothing', async () => {
    const env = setup();
    env.enabled = false;
    for (const [method, url] of everyRoute(env.app)) {
      assert.deepEqual(await said(call(env.app, method, url, { user: ROOT, body: {} })), [403, 'Multiroom is not enabled on this server'], `${method} ${url}`);
    }
    assert.deepEqual(env.engine.sent, [], 'an engine that is off is not started by a request for it');
  });

  test('a guest with no invite to show, a shared-playlist link, a federation peer and a request with no account are refused on every route', async () => {
    const env = setup();
    for (const [method, url] of everyRoute(env.app)) {
      assert.deepEqual(await said(call(env.app, method, url, { user: STRAY_GUEST, body: {} })), [403, 'not available to a guest'], `${method} ${url}`);
      // A guest whose invite says nothing a group could be found by is no guest of any group: the same.
      for (const invite of [null, undefined, {}, { id: 'x' }, { group: NOBODY }, { id: 7, group: NOBODY }, { id: 'x', group: 7 }, 'an invite', []]) {
        assert.deepEqual(await said(call(env.app, method, url, { user: { ...PAUL, guest: true, invite }, body: {} })), [403, 'not available to a guest'], `${method} ${url} ${JSON.stringify(invite)}`);
      }
      // A guest of a group, and anything else at once: not that either.
      assert.deepEqual(await said(call(env.app, method, url, { user: { ...PAUL, guest: true, invite: { id: 'x', group: NOBODY }, federation: true }, body: {} })), [403, 'Forbidden'], `${method} ${url}`);
      assert.deepEqual(await said(call(env.app, method, url, { user: { id: null, username: '', guest: true, invite: { id: 'x', group: NOBODY } }, body: {} })), [403, 'Forbidden'], `${method} ${url}`);
      assert.deepEqual((await said(call(env.app, method, url, { user: { ...PAUL, guest: true, invite: { id: 'x', group: NOBODY } }, body: {}, wall: { sharedPlaylistId: 'p1' } })))[0], 403, `${method} ${url}`);
      assert.deepEqual(await said(call(env.app, method, url, { user: PEER, body: {} })), [403, 'Forbidden'], `${method} ${url}`);
      assert.deepEqual(await said(call(env.app, method, url, { user: undefined, body: {} })), [403, 'Forbidden'], `${method} ${url}`);
      assert.deepEqual(await said(call(env.app, method, url, { user: { id: 9, username: '' }, body: {} })), [403, 'Forbidden'], `${method} ${url}`);
      assert.deepEqual(await said(call(env.app, method, url, { user: { id: 9, username: 5 }, body: {} })), [403, 'Forbidden'], `${method} ${url}`);
      // A shared-playlist link carries the account that made it: it is refused here, whatever the wall made of it.
      assert.deepEqual(await said(call(env.app, method, url, { user: PAUL, body: {}, wall: { sharedPlaylistId: 'p1' } })), [403, 'Forbidden'], `${method} ${url}`);
    }
    assert.deepEqual(env.engine.sent, []);
  });
});

describe('multiroom control: groups', LIMIT, () => {
  test('an account gets a default group the first time it asks, and makes more by name', async () => {
    const env = setup();
    const first = (await env.as(PAUL).post('/groups/default', {})).body;
    assert.equal(first.created, true);
    assert.match(first.group, /^[A-Za-z0-9_-]{43}$/);
    assert.deepEqual((await env.as(PAUL).post('/groups/default')).body, { group: first.group, created: false });
    const made = (await env.as(PAUL).post('/groups', { name: 'Kitchen' })).body;
    assert.deepEqual(Object.keys(made), ['group']);
    assert.deepEqual((await env.state(PAUL)).groups.map((group) => [group.id, group.name, group.owner, group.kind]), [
      [first.group, 'paul', 'paul', 'default'], [made.group, 'Kitchen', 'paul', 'user'],
    ]);
    assert.deepEqual(env.engine.asked('group.create'), [{ owner: 'paul', name: 'Kitchen', max: MAX_GROUPS_PER_ACCOUNT }], 'the owner is whoever asked: a request cannot name another');
    // A name the engine does not take is refused in the engine's words.
    assert.deepEqual(await said(env.as(PAUL).post('/groups', { name: 'two\nlines' })), [400, 'a group\'s name is plain text of at most 64 bytes']);
    // What is not a request at all never gets that far.
    const before = env.engine.sent.length;
    assert.deepEqual((await said(env.as(PAUL).post('/groups', {})))[0], 400);
    assert.deepEqual((await said(env.as(PAUL).post('/groups', { name: 'Hall', owner: 'anna' })))[0], 400, 'and it cannot be sent along');
    assert.deepEqual((await said(env.as(PAUL).post('/groups', { name: 'Hall', max: 100 })))[0], 400, 'nor can how many it may make');
    assert.deepEqual((await said(env.as(PAUL).post('/groups/default', { name: 'Mine' })))[0], 400, 'the group an account has is not given a name as it is made');
    assert.deepEqual(env.askedSince(before), [], 'the engine heard of none of them');
  });

  test('an account makes only so many groups; the one it has without making it is not one of them, and an admin is not counted', async () => {
    const env = setup();
    await env.as(PAUL).post('/groups/default');
    for (let i = 0; i < MAX_GROUPS_PER_ACCOUNT; i++) { assert.equal((await env.as(PAUL).post('/groups', { name: `Room ${i}` })).status, 200, `Room ${i}`); }
    assert.deepEqual(await said(env.as(PAUL).post('/groups', { name: 'One more' })), [409, 'an account makes at most 8 groups']);
    assert.equal((await env.as(ANNA).post('/groups', { name: 'Hers' })).status, 200, 'which is nobody else\'s limit');
    // Asked for at the same moment, they are still counted one after the other.
    const racing = await Promise.all(Array.from({ length: 20 }, (_unused, i) => env.as(DJ).post('/groups', { name: `Booth ${i}` })));
    assert.deepEqual(racing.map((answer) => answer.status).sort(), [...Array(MAX_GROUPS_PER_ACCOUNT).fill(200), ...Array(20 - MAX_GROUPS_PER_ACCOUNT).fill(409)]);
    // One that is deleted makes room again.
    const [gone] = (await env.state(PAUL)).groups.filter((group) => group.kind === 'user');
    assert.equal((await env.as(PAUL).delete(`/groups/${gone.id}`)).status, 200);
    assert.equal((await env.as(PAUL).post('/groups', { name: 'One more' })).status, 200);
    // An admin can delete anyone's, and is not counted.
    for (let i = 0; i <= MAX_GROUPS_PER_ACCOUNT; i++) { assert.equal((await env.as(ROOT).post('/groups', { name: `Admin ${i}` })).status, 200, `Admin ${i}`); }
    assert.deepEqual(env.engine.asked('group.create').at(-1), { owner: 'root', name: `Admin ${MAX_GROUPS_PER_ACCOUNT}` });
  });

  test('"default" in a group\'s place is the account\'s own default group, made the first time', async () => {
    const env = setup();
    const { body } = await env.as(ANNA).get('/groups/default/queue');
    assert.deepEqual([body.size, body.items], [0, []]);
    const [group] = (await env.state(ANNA)).groups;
    assert.deepEqual([group.owner, group.kind], ['anna', 'default']);
    assert.deepEqual((await env.as(ANNA).post('/groups/default/repeat', { mode: 'all' })).status, 200);
    assert.equal((await env.group(ANNA, group.id)).repeat, 'all');
    assert.deepEqual((await env.state(PAUL)).groups, [], 'and it is hers alone');
    // On every route that names a group: who is in it, and deleting it.
    env.engine.connect('anna-tablet', { user: 'anna' });
    assert.deepEqual((await env.as(ANNA).post('/groups/default/speakers', { add: ['anna-tablet'] })).body, { speakers: ['anna-tablet'] });
    assert.deepEqual((await env.group(ANNA, group.id)).speakers, ['anna-tablet']);
    assert.equal((await env.as(ANNA).delete('/groups/default')).status, 200);
    assert.deepEqual((await env.state(ANNA)).groups, [], 'gone, until it is asked for again');
  });

  test('a group is its owner\'s and an admin\'s; to anyone else it answers what an id that never was one answers', async () => {
    const env = setup();
    const { group } = (await env.as(PAUL).post('/groups', { name: 'Kitchen' })).body;
    for (const [method, url] of everyRoute(env.app, group).filter(([, url_]) => url_.includes('/groups/') && !url_.endsWith('/groups/default'))) {
      const body = { name: 'Mine now', add: ['x'], positionMs: 0, mode: 'all', on: true, volume: 5, files: ['Music/a.flac'], ids: ['x'], id: 'x', to: 0 };
      // Each route is sent only what it takes: the rest of the body would be refused before the group is looked at.
      const keys = { rename: ['name'], speakers: ['add'], play: ['positionMs'], seek: ['positionMs'], repeat: ['mode'], shuffle: ['on'], volume: ['volume'], add: ['files'], remove: ['ids'], move: ['id', 'to'] };
      const last = url.split('/').at(-1);
      const wanted = last === 'play' && url.includes('/queue/') ? ['id'] : (keys[last] ?? []);
      const sent = Object.fromEntries(wanted.map((key) => [key, body[key]]));
      const hers = await said(call(env.app, method, url, { user: ANNA, body: sent }));
      const never = await said(call(env.app, method, url.replace(group, NOBODY), { user: ANNA, body: sent }));
      assert.deepEqual(hers, NO_GROUP, `${method} ${url}`);
      assert.deepEqual(never, hers, `${method} ${url}: and an id that never was one answers the same`);
    }
    // What cannot be a group's id is not looked for: it would start an engine to be told no.
    const before = env.engine.sent.length;
    for (const bad of ['short', `${'a'.repeat(43)}!`, 'a'.repeat(44), 'a'.repeat(42), '..']) {
      assert.deepEqual(await said(env.as(PAUL).post(`/groups/${encodeURIComponent(bad)}/pause`)), NO_GROUP, bad);
    }
    assert.deepEqual(env.askedSince(before), []);
    assert.equal((await env.group(PAUL, group)).name, 'Kitchen', 'nothing was done to it');
    // Its owner and an admin do command it.
    assert.equal((await env.as(PAUL).post(`/groups/${group}/rename`, { name: 'Kitchen 2' })).status, 200);
    assert.equal((await env.as(ROOT).post(`/groups/${group}/shuffle`, { on: true })).status, 200);
    assert.deepEqual([(await env.group(ROOT, group)).name, (await env.group(ROOT, group)).shuffle], ['Kitchen 2', true]);
    assert.equal((await env.as(ROOT).delete(`/groups/${group}`)).status, 200);
    assert.deepEqual((await env.state(PAUL)).groups, []);
    assert.deepEqual(await said(env.as(PAUL).delete(`/groups/${group}`)), NO_GROUP, 'gone is gone, for its owner too');
  });

  test('what an account sees of the state: its own groups, its own speakers, and the speakers in its groups', async () => {
    const env = setup();
    const kitchen = (await env.as(PAUL).post('/groups', { name: 'Kitchen' })).body.group;
    const study = (await env.as(ANNA).post('/groups', { name: 'Study' })).body.group;
    env.engine.connect('paul-phone', { user: 'paul', requested: kitchen });
    env.engine.connect('anna-tablet', { user: 'anna', requested: study });
    env.engine.connect('anna-laptop', { user: 'anna' });
    const seen = async (user) => { const state = await env.state(user); return [state.groups.map((g) => g.name), state.speakers.map((s) => s.id)]; };
    assert.deepEqual(await seen(PAUL), [['Kitchen'], ['paul-phone']]);
    assert.deepEqual(await seen(ANNA), [['Study'], ['anna-tablet', 'anna-laptop']]);
    assert.deepEqual(await seen(ROOT), [['Kitchen', 'Study'], ['paul-phone', 'anna-tablet', 'anna-laptop']]);
    assert.deepEqual(await seen(DJ), [[], []], 'the permission for speakers that are nobody\'s shows it nobody\'s speakers: there are none yet');
    // A speaker of hers that an admin put in his group: he sees it there, and she still sees it as hers.
    assert.equal((await env.as(ROOT).post(`/groups/${kitchen}/speakers`, { add: ['anna-laptop'] })).status, 200);
    assert.deepEqual(await seen(PAUL), [['Kitchen'], ['paul-phone', 'anna-laptop']]);
    assert.deepEqual((await env.state(ANNA)).speakers.map((s) => [s.id, s.group === kitchen]), [['anna-tablet', false], ['anna-laptop', true]]);
    assert.deepEqual((await env.state(ANNA)).groups.map((g) => g.name), ['Study'], 'which does not make his group hers to see');
  });

  test('visibleState, by itself', () => {
    const state = {
      at: 5,
      groups: [{ id: 'g1', owner: 'paul' }, { id: 'g2', owner: 'anna' }],
      speakers: [{ id: 's1', user: 'paul', group: null }, { id: 's2', user: 'anna', group: 'g1' }, { id: 's3', user: 'anna', group: 'g2' }, { id: 's4', user: 'eve', group: null }],
    };
    const ids = (user) => { const seen = visibleState(state, user); return [seen.at, seen.groups.map((g) => g.id), seen.speakers.map((s) => s.id)]; };
    assert.deepEqual(ids(PAUL), [5, ['g1'], ['s1', 's2']]);
    assert.deepEqual(ids(ANNA), [5, ['g2'], ['s2', 's3']]);
    assert.deepEqual(ids({ username: 'eve', admin: false }), [5, [], ['s4']]);
    assert.deepEqual(ids(DJ), [5, [], []]);
    assert.deepEqual(ids({ username: 'x', admin: 1 }), [5, [], []], 'an admin is one that the wall says is: `true`');
    assert.equal(visibleState(state, ROOT), state, 'an admin sees it as it is');
    assert.deepEqual([state.groups.length, state.speakers.length], [2, 4], 'and what is shown to one account is not cut out of what is shown to the next');
  });

  test('who may do what, as a table', () => {
    const group = { owner: 'paul' };
    const speaker = { user: 'paul' };
    assert.deepEqual([PAUL, ANNA, ROOT, DJ].map((user) => commands(user, group)), [true, false, true, false]);
    assert.deepEqual([PAUL, ANNA, ROOT, DJ].map((user) => owns(user, speaker)), [true, false, false, false], 'an admin does not own what it may set');
    assert.deepEqual([PAUL, ANNA, ROOT, DJ].map((user) => mayPlace(user, speaker)), [true, false, true, false], 'another account\'s speaker is an admin\'s to place, and nobody else\'s');
    // An admin is one that the wall says is: `true`, and nothing that only looks like it.
    for (const admin of [1, 'true', {}, undefined]) {
      assert.deepEqual([commands({ username: 'x', admin }, group), mayPlace({ username: 'x', admin }, speaker)], [false, false], JSON.stringify(admin));
    }
    for (const flag of [1, true]) {
      assert.equal(mayPlace({ username: 'x', admin: false, allow_server_audio: flag }, speaker), false, 'the flag that was Server Audio\'s places nobody\'s speaker');
    }
  });
});

describe('multiroom control: speakers', LIMIT, () => {
  async function house() {
    const env = setup();
    env.kitchen = (await env.as(PAUL).post('/groups', { name: 'Kitchen' })).body.group;
    env.hall = (await env.as(PAUL).post('/groups', { name: 'Hall' })).body.group;
    env.study = (await env.as(ANNA).post('/groups', { name: 'Study' })).body.group;
    env.phone = env.engine.connect('paul-phone', { user: 'paul' });
    env.tablet = env.engine.connect('anna-tablet', { user: 'anna' });
    env.members = async (gid) => (await env.group(ROOT, gid)).speakers;
    return env;
  }

  test('an account puts its own speakers into its own groups, and takes them out', async () => {
    const env = await house();
    assert.deepEqual((await env.as(PAUL).post(`/groups/${env.kitchen}/speakers`, { add: ['paul-phone'] })).body, { speakers: ['paul-phone'] });
    assert.deepEqual(env.phone.group.id, env.kitchen, 'and the speaker was told');
    assert.deepEqual((await env.as(PAUL).post(`/groups/${env.hall}/speakers`, { add: ['paul-phone'] })).body, { speakers: ['paul-phone'] });
    assert.deepEqual(await env.members(env.kitchen), [], 'a speaker is in one group at a time');
    assert.deepEqual((await env.as(PAUL).post(`/groups/${env.hall}/speakers`, { remove: ['paul-phone'] })).body, { speakers: [] });
    assert.deepEqual(await said(env.as(PAUL).post(`/groups/${env.hall}/speakers`, {})), [400, 'nothing to add or remove']);
    assert.deepEqual(await said(env.as(PAUL).post(`/groups/${env.hall}/speakers`, { add: [], remove: [] })), [400, 'nothing to add or remove']);
    assert.equal((await said(env.as(PAUL).post(`/groups/${env.hall}/speakers`, { add: 'paul-phone' })))[0], 400);
    assert.equal((await said(env.as(PAUL).post(`/groups/${env.hall}/speakers`, { add: ['paul-phone', 'paul-phone'] })))[0], 400, 'the same one twice');
    assert.equal((await said(env.as(PAUL).post(`/groups/${env.hall}/speakers`, { add: [''] })))[0], 400);
    assert.equal((await said(env.as(PAUL).post(`/groups/${env.hall}/speakers`, { add: ['x'.repeat(129)] })))[0], 400, 'longer than a speaker\'s id is');
  });

  test('another account\'s speaker is an admin\'s to place and nobody else\'s: the others cannot even find it', async () => {
    const env = await house();
    assert.deepEqual(await said(env.as(PAUL).post(`/groups/${env.kitchen}/speakers`, { add: ['anna-tablet'] })), NO_SPEAKER);
    assert.deepEqual(await said(env.as(PAUL).post(`/groups/${env.kitchen}/speakers`, { add: ['no-such-speaker'] })), NO_SPEAKER, 'and one that does not exist answers the same');
    assert.deepEqual(await said(env.as(PAUL).post(`/groups/${env.kitchen}/speakers`, { add: ['paul-phone', 'anna-tablet'] })), NO_SPEAKER);
    assert.deepEqual(await env.members(env.kitchen), [], 'all of a request or none of it');
    // The permission the plan names for speakers that are nobody's gives nothing yet: there are none.
    const booth = (await env.as(DJ).post('/groups', { name: 'Booth' })).body.group;
    assert.deepEqual(await said(env.as(DJ).post(`/groups/${booth}/speakers`, { add: ['anna-tablet'] })), NO_SPEAKER);
    assert.deepEqual(await said(env.as(DJ).post(`/groups/${env.kitchen}/speakers`, { add: ['anna-tablet'] })), NO_GROUP);
    assert.deepEqual(env.engine.asked('group.speakers'), [], 'the engine never heard of any of it');

    // An admin can: any speaker, into any group.
    assert.deepEqual((await env.as(ROOT).post(`/groups/${env.kitchen}/speakers`, { add: ['anna-tablet'] })).body, { speakers: ['anna-tablet'] });
    assert.deepEqual((await env.as(ROOT).post(`/groups/${booth}/speakers`, { add: ['paul-phone'] })).body, { speakers: ['paul-phone'] });

    // In his group now, he sees it, may take it out, and may still not move it about.
    assert.deepEqual(await said(env.as(PAUL).post(`/groups/${env.hall}/speakers`, { add: ['anna-tablet'] })), [403, 'that speaker belongs to another account']);
    assert.deepEqual(await env.members(env.kitchen), ['anna-tablet']);
    assert.deepEqual((await env.as(PAUL).post(`/groups/${env.kitchen}/speakers`, { remove: ['anna-tablet'] })).body, { speakers: [] });
  });

  test('nobody is kept in a group: an account takes its own speaker out of a group it does not command, and nothing else', async () => {
    const env = await house();
    env.engine.connect('anna-laptop', { user: 'anna' });
    await env.as(ROOT).post(`/groups/${env.kitchen}/speakers`, { add: ['anna-tablet', 'anna-laptop', 'paul-phone'] });
    assert.deepEqual(await said(env.as(ANNA).post(`/groups/${env.kitchen}/speakers`, { remove: ['paul-phone'] })), NO_GROUP, 'not his');
    assert.deepEqual(await said(env.as(ANNA).post(`/groups/${env.kitchen}/speakers`, { remove: ['anna-tablet', 'paul-phone'] })), NO_GROUP, 'not hers and his together');
    assert.deepEqual(await said(env.as(ANNA).post(`/groups/${env.kitchen}/speakers`, { remove: ['anna-tablet'], add: ['anna-tablet'] })), NO_GROUP, 'and nothing is put in on the way');
    assert.deepEqual(await said(env.as(ANNA).post(`/groups/${env.hall}/speakers`, { remove: ['anna-tablet'] })), NO_GROUP, 'not out of a group it is not in: that would say whether the group is there');
    assert.deepEqual(await said(env.as(ANNA).post(`/groups/${NOBODY}/speakers`, { remove: ['anna-tablet'] })), NO_GROUP);
    assert.deepEqual(await said(env.as(ANNA).post(`/groups/${env.kitchen}/speakers`, { remove: ['nobody'] })), NO_GROUP, 'nor one that there is not: the same answer, and no mistake of the server\'s');
    assert.deepEqual(await env.members(env.kitchen), ['paul-phone', 'anna-tablet', 'anna-laptop']);

    // She is told which of her own are still in there, and nothing of who else is.
    assert.deepEqual((await env.as(ANNA).post(`/groups/${env.kitchen}/speakers`, { remove: ['anna-tablet'] })).body, { speakers: ['anna-laptop'] });
    assert.deepEqual(await env.members(env.kitchen), ['paul-phone', 'anna-laptop']);
    assert.notEqual(env.tablet.group.id, env.kitchen, 'and the speaker was told it is on its own');
    assert.deepEqual((await env.as(ANNA).post(`/groups/${env.kitchen}/speakers`, { remove: ['anna-laptop'] })).body, { speakers: [] });
    assert.deepEqual(await env.members(env.kitchen), ['paul-phone']);
    // Whoever commands the group is told all of it.
    await env.as(ROOT).post(`/groups/${env.kitchen}/speakers`, { add: ['anna-tablet'] });
    assert.deepEqual((await env.as(PAUL).post(`/groups/${env.kitchen}/speakers`, { remove: ['paul-phone'] })).body, { speakers: ['anna-tablet'] });
  });

  test('a speaker\'s volume and mute: its own account, whoever commands the group it is in, and an admin', async () => {
    const env = await house();
    await env.as(ROOT).post(`/groups/${env.kitchen}/speakers`, { add: ['anna-tablet'] });
    assert.deepEqual((await env.as(ANNA).post('/speakers/anna-tablet/volume', { volume: 40 })).body, { sent: 1 });
    assert.deepEqual((await env.as(PAUL).post('/speakers/anna-tablet/mute', { muted: true })).body, { sent: 1 }, 'it is in his group');
    assert.deepEqual((await env.as(ROOT).post('/speakers/anna-tablet/volume', { volume: 12.4 })).body, { sent: 1 });
    assert.deepEqual((await env.as(ANNA).post('/speakers/anna-tablet/mute', { muted: false })).body, { sent: 1 });
    assert.deepEqual(env.tablet.commands, [['volume', 40], ['mute', true], ['volume', 12], ['mute', false]]);
    // An admin sets any speaker, also one that is in no group at all.
    const laptop = env.engine.connect('anna-laptop', { user: 'anna' });
    assert.equal((await env.state(ROOT)).speakers.find((s) => s.id === 'anna-laptop').group, null);
    assert.deepEqual((await env.as(ROOT).post('/speakers/anna-laptop/volume', { volume: 5 })).body, { sent: 1 });
    assert.deepEqual(laptop.commands, [['volume', 5]]);

    assert.deepEqual(await said(env.as(ANNA).post('/speakers/paul-phone/volume', { volume: 100 })), NO_SPEAKER, 'not hers, and not in a group of hers');
    assert.deepEqual(await said(env.as(DJ).post('/speakers/paul-phone/volume', { volume: 100 })), NO_SPEAKER);
    assert.deepEqual(await said(env.as(ANNA).post('/speakers/nobody/volume', { volume: 100 })), NO_SPEAKER);
    assert.deepEqual(env.phone.commands, []);
    // An id as long as an id gets is looked for; a longer one is not, and answers the same.
    const longest = 's'.repeat(128);
    const other = env.engine.connect(longest, { user: 'anna' });
    assert.deepEqual((await env.as(ANNA).post(`/speakers/${longest}/mute`, { muted: true })).body, { sent: 1 });
    assert.deepEqual(other.commands, [['mute', true]]);
    const before = env.engine.sent.length;
    assert.deepEqual(await said(env.as(ANNA).post(`/speakers/${'s'.repeat(129)}/mute`, { muted: true })), NO_SPEAKER);
    assert.deepEqual(env.askedSince(before), [], 'what cannot be a speaker\'s id is not looked for');
    // What is not a volume, or not a yes or a no, is refused before any speaker is looked for.
    for (const body of [{}, { volume: 101 }, { volume: -1 }, { volume: '40' }, { volume: null }, { volume: 40, speaker: 'paul-phone' }]) {
      assert.equal((await said(env.as(ANNA).post('/speakers/anna-tablet/volume', body)))[0], 400, JSON.stringify(body));
    }
    for (const body of [{}, { muted: 'true' }, { muted: 1 }, { muted: true, speaker: 'paul-phone' }]) {
      assert.equal((await said(env.as(ANNA).post('/speakers/anna-tablet/mute', body)))[0], 400, JSON.stringify(body));
    }
    assert.deepEqual(env.askedSince(before), []);
    // What the speaker itself cannot do is the engine's to say.
    env.tablet.playerState.commands = [];
    assert.deepEqual(await said(env.as(ANNA).post('/speakers/anna-tablet/volume', { volume: 40 })), [409, 'that speaker does not take a volume']);
  });

  test('forgetting a speaker is its own account\'s to ask, and an admin\'s; not its group\'s', async () => {
    const env = await house();
    await env.as(ROOT).post(`/groups/${env.kitchen}/speakers`, { add: ['anna-tablet', 'paul-phone'] });
    assert.deepEqual(await said(env.as(ANNA).post('/speakers/anna-tablet/forget')), [409, 'that speaker is connected']);
    env.engine.gone(env.tablet);
    assert.deepEqual(await said(env.as(PAUL).post('/speakers/anna-tablet/forget')), NO_SPEAKER, 'in his group, and still not his to forget');
    const before = env.engine.sent.length;
    assert.equal((await said(env.as(ANNA).post('/speakers/anna-tablet/forget', { all: true })))[0], 400);
    assert.deepEqual(env.askedSince(before), []);
    assert.deepEqual((await env.state(ROOT)).speakers.map((s) => [s.id, s.connected]), [['paul-phone', true], ['anna-tablet', false]]);
    assert.equal((await env.as(ANNA).post('/speakers/anna-tablet/forget', {})).status, 200);
    assert.deepEqual((await env.state(ROOT)).speakers.map((s) => s.id), ['paul-phone']);
    assert.deepEqual(await env.members(env.kitchen), ['paul-phone']);
    assert.deepEqual(await said(env.as(ANNA).post('/speakers/anna-tablet/forget')), NO_SPEAKER);
    // An admin forgets anyone's.
    env.engine.gone(env.phone);
    assert.equal((await env.as(ROOT).post('/speakers/paul-phone/forget')).status, 200);
    assert.deepEqual((await env.state(ROOT)).speakers, []);
  });
});

describe('multiroom control: the queue', LIMIT, () => {
  test('library paths are resolved before the engine hears of them, and what cannot be played is named', async () => {
    const env = setup();
    const { group } = (await env.as(PAUL).post('/groups/default')).body;
    const added = (await env.as(PAUL).post(`/groups/${group}/queue/add`, { files: ['Music/a.flac', 'Elsewhere/x.flac', 'Music/b.flac'] })).body;
    assert.equal(added.ids.length, 2);
    assert.deepEqual(added.skipped, [{ file: 'Elsewhere/x.flac', reason: 'not-found' }]);
    assert.deepEqual(env.resolved, [[['Music/a.flac', 'Elsewhere/x.flac', 'Music/b.flac'], 'paul']], 'resolved as the account that asked');
    const [sent] = env.engine.asked('queue.add');
    assert.deepEqual(sent.items.map((item) => [item.file, item.path, item.by]), [[path.join(MUSIC, 'a.flac'), 'Music/a.flac', 'paul'], [path.join(MUSIC, 'b.flac'), 'Music/b.flac', 'paul']]);

    const queue = (await env.as(PAUL).get(`/groups/${group}/queue`)).body;
    assert.deepEqual(queue.items.map((item) => [item.id, item.path, item.title, item.by]), [[added.ids[0], 'Music/a.flac', 'a', 'paul'], [added.ids[1], 'Music/b.flac', 'b', 'paul']]);
    assert.deepEqual([queue.size, queue.current, queue.repeat, queue.shuffle], [2, added.ids[0], 'off', false]);
    // Where the files are is in no answer.
    assert.equal(JSON.stringify([added, queue, await env.state(PAUL)]).includes('srv'), false);
  });

  test('nothing that can be played: the queue is as it was, the answer says why, and the engine is not asked', async () => {
    const env = setup();
    const { group } = (await env.as(PAUL).post('/groups/default')).body;
    const answer = await env.as(PAUL).post(`/groups/${group}/queue/add`, { files: ['Elsewhere/x.flac', 'Elsewhere/y.flac'], play: true });
    assert.deepEqual([answer.status, answer.body], [200, { ids: [], skipped: [{ file: 'Elsewhere/x.flac', reason: 'not-found' }, { file: 'Elsewhere/y.flac', reason: 'not-found' }] }]);
    assert.deepEqual(env.engine.asked('queue.add'), []);
  });

  test('where it goes, and playing it: said to the engine as it was asked', async () => {
    const env = setup();
    const { group } = (await env.as(PAUL).post('/groups/default')).body;
    const first = (await env.as(PAUL).post(`/groups/${group}/queue/add`, { files: ['Music/a.flac', 'Music/b.flac'] })).body.ids;
    const next = (await env.as(PAUL).post(`/groups/${group}/queue/add`, { files: ['Music/c.flac'], at: 'next' })).body.ids;
    const top = (await env.as(PAUL).post(`/groups/${group}/queue/add`, { files: ['Music/d.flac'], at: 0 })).body.ids;
    const order = async () => (await env.as(PAUL).get(`/groups/${group}/queue`)).body.items.map((item) => item.title);
    assert.deepEqual(await order(), ['d', 'a', 'c', 'b']);
    assert.deepEqual(env.engine.asked('queue.add').map((params) => [params.at, params.play, params.start]), [[undefined, false, false], ['next', false, false], [0, false, false]]);

    // Asked to play them as well, on a server with no ffmpeg yet: nothing can be played, so nothing is queued.
    assert.deepEqual(await said(env.as(PAUL).post(`/groups/${group}/queue/add`, { files: ['Music/e.flac'], play: true })), [503, 'ffmpeg is not available on this server yet']);
    assert.equal(env.engine.asked('queue.add').at(-1).play, true);
    assert.deepEqual(await order(), ['d', 'a', 'c', 'b'], 'all of a request or none of it: asked again, they would otherwise be there twice');

    // By id, not by index: move, play, remove, clear.
    assert.equal((await env.as(PAUL).post(`/groups/${group}/queue/move`, { id: first[1], to: 0 })).status, 200);
    assert.deepEqual(await order(), ['b', 'd', 'a', 'c']);
    assert.deepEqual(await said(env.as(PAUL).post(`/groups/${group}/queue/move`, { id: 'nope', to: 0 })), [404, 'no such track in the queue']);
    assert.deepEqual(await said(env.as(PAUL).post(`/groups/${group}/queue/move`, { id: first[1], to: 99 })), [400, 'to is an index in the queue']);
    assert.deepEqual(await said(env.as(PAUL).post(`/groups/${group}/queue/play`, { id: 'nope' })), [404, 'no such track in the queue']);
    assert.deepEqual(await said(env.as(PAUL).post(`/groups/${group}/queue/play`, { id: next[0] })), [503, 'ffmpeg is not available on this server yet']);
    assert.deepEqual((await env.as(PAUL).post(`/groups/${group}/queue/remove`, { ids: [top[0], 'nope'] })).body, { removed: 1 });
    assert.deepEqual(await order(), ['b', 'a', 'c']);
    assert.deepEqual((await env.as(PAUL).get(`/groups/${group}/queue`, { from: 1, limit: 2 })).body.items.map((item) => item.title), ['a', 'c']);
    assert.deepEqual((await env.as(PAUL).get(`/groups/${group}/queue`, { from: '2', limit: '500' })).body.items.map((item) => item.title), ['c'], 'what rides in the address is text');
    assert.equal((await env.as(PAUL).post(`/groups/${group}/queue/clear`, {})).status, 200);
    assert.deepEqual(await order(), []);

    // Asked to start them if nothing was queued: that is the engine's to decide, and it is said to it as
    // it was asked. Unlike `play` it refuses nothing: what cannot be played now (no ffmpeg here) is queued.
    const started = await env.as(PAUL).post(`/groups/${group}/queue/add`, { files: ['Music/a.flac'], start: true });
    assert.deepEqual([started.status, started.body.ids.length], [200, 1]);
    assert.deepEqual([env.engine.asked('queue.add').at(-1).start, env.engine.asked('queue.add').at(-1).play], [true, false]);
    assert.deepEqual(await order(), ['a']);
  });

  test('more than the engine takes in one request is refused before the engine hears of it', async () => {
    const env = setup();
    const { group } = (await env.as(PAUL).post('/groups/default')).body;
    // A name of a thousand characters of three bytes each: a track of it is nine thousand bytes on its way to the engine.
    const long = (count) => Array.from({ length: count }, (_unused, i) => `Music/${'€'.repeat(1000)}${i}.flac`);
    assert.deepEqual(await said(env.as(PAUL).post(`/groups/${group}/queue/add`, { files: long(MAX_FILES) })), [400, 'that is more than one request can queue: send fewer tracks at a time']);
    assert.deepEqual(env.engine.asked('queue.add'), []);
    // Fewer of them are under it, and are the engine's to judge.
    assert.deepEqual(await said(env.as(PAUL).post(`/groups/${group}/queue/add`, { files: long(600) })), [400, 'a queue item\'s title is text of at most 512 bytes']);
    assert.equal(env.engine.asked('queue.add').length, 1);
  });

  test('a request that is not one is refused before anything is looked up', async () => {
    const env = setup();
    const { group } = (await env.as(PAUL).post('/groups/default')).body;
    const before = env.engine.sent.length;
    const many = (count) => Array.from({ length: count }, (_unused, i) => `id-${i}`);
    const bad = [
      ['queue/add', {}], ['queue/add', { files: [] }], ['queue/add', { files: 'Music/a.flac' }], ['queue/add', { files: [5] }], ['queue/add', { files: [''] }],
      ['queue/add', { files: Array.from({ length: MAX_FILES + 1 }, (_unused, i) => `Music/${i}.flac`) }],
      ['queue/add', { files: ['x'.repeat(1025)] }],
      ['queue/add', { files: ['Music/a.flac'], at: 'soon' }], ['queue/add', { files: ['Music/a.flac'], at: -1 }], ['queue/add', { files: ['Music/a.flac'], at: 1.5 }],
      ['queue/add', { files: ['Music/a.flac'], at: '0' }],
      ['queue/add', { files: ['Music/a.flac'], play: 'yes' }], ['queue/add', { files: ['Music/a.flac'], play: 'true' }],
      ['queue/add', { files: ['Music/a.flac'], start: 'yes' }], ['queue/add', { files: ['Music/a.flac'], start: 1 }],
      ['queue/add', { files: ['Music/a.flac'], items: [{ file: '/etc/passwd', path: 'x' }] }],
      ['queue/remove', {}], ['queue/remove', { ids: [] }], ['queue/remove', { ids: 'x' }], ['queue/remove', { ids: ['a', 'a'] }], ['queue/remove', { ids: [''] }],
      ['queue/remove', { ids: many(1001) }], ['queue/remove', { ids: ['x'.repeat(129)] }],
      ['queue/move', { id: 'x' }], ['queue/move', { id: 'x', to: -1 }], ['queue/move', { to: 0 }], ['queue/move', { id: 'x', to: '0' }], ['queue/move', { id: 'x'.repeat(129), to: 0 }],
      ['queue/play', {}], ['queue/play', { id: '' }], ['queue/play', { id: 'x'.repeat(129) }], ['queue/clear', { all: true }],
      ['play', { positionMs: -1 }], ['play', { positionMs: 'soon' }], ['play', { positionMs: '5' }],
      ['seek', {}], ['seek', { positionMs: '5' }], ['seek', { positionMs: 12 * 3600 * 1000 + 1 }],
      ['seek', { positionMs: 5, item: '' }], ['seek', { positionMs: 5, item: 7 }], ['seek', { positionMs: 5, item: 'x'.repeat(129) }], ['seek', { item: 'x' }],
      ['repeat', { mode: 'twice' }], ['repeat', {}], ['shuffle', { on: 1 }], ['shuffle', { on: 'true' }], ['shuffle', {}],
      ['volume', { volume: 101 }], ['volume', { volume: -1 }], ['volume', { volume: '30' }], ['volume', {}],
      ['pause', { now: true }], ['stop', { now: true }], ['next', { by: 2 }], ['previous', { by: 2 }],
      ['rename', {}], ['rename', { name: '' }], ['rename', { name: 'x'.repeat(257) }], ['rename', { name: 5 }],
    ];
    for (const [route, body] of bad) {
      assert.equal((await said(env.as(PAUL).post(`/groups/${group}/${route}`, body)))[0], 400, `${route} ${JSON.stringify(body).slice(0, 80)}`);
    }
    for (const query of [{ from: -1 }, { limit: 501 }, { limit: 0 }, { from: 1.5 }, { limit: 'all' }]) {
      assert.equal((await said(env.as(PAUL).get(`/groups/${group}/queue`, query)))[0], 400, JSON.stringify(query));
    }
    assert.equal((await said(call(env.app, 'DELETE', `${PREFIX}/groups/${group}`, { user: PAUL, body: { now: true } })))[0], 400);
    assert.deepEqual(env.askedSince(before), [], 'the engine was asked nothing');
    assert.deepEqual(env.resolved, [], 'and the library was not looked at');
    // The token may ride in the body, as on every route: it is not part of what was asked.
    assert.equal((await env.as(PAUL).post(`/groups/${group}/rename`, { name: 'Den', token: 'a.b.c' })).status, 200);
    assert.equal((await env.as(PAUL).get(`/groups/${group}/queue`, { token: 'a.b.c', from: '0' })).status, 200);
    // And at the edge of each limit it is a request: the longest track there can be, as many ids as a request may name.
    assert.equal((await env.as(PAUL).post(`/groups/${group}/queue/add`, { files: ['Music/a.flac'] })).status, 200);
    assert.equal((await env.as(PAUL).post(`/groups/${group}/seek`, { positionMs: 12 * 3600 * 1000 })).status, 200);
    assert.deepEqual((await env.as(PAUL).post(`/groups/${group}/queue/remove`, { ids: many(1000) })).body, { removed: 0 });
    assert.deepEqual(await said(env.as(PAUL).post(`/groups/${group}/queue/move`, { id: 'x'.repeat(128), to: 0 })), [404, 'no such track in the queue']);
  });
});

describe('multiroom control: transport, modes and what the engine says back', LIMIT, () => {
  test('each route is one command to the engine, with the group it is for', async () => {
    const env = setup();
    const { group } = (await env.as(PAUL).post('/groups/default')).body;
    await env.as(PAUL).post(`/groups/${group}/queue/add`, { files: ['Music/a.flac', 'Music/b.flac'] });
    const sent = async (route, body, cmd) => {
      const before = env.engine.sent.length;
      const answer = await env.as(PAUL).post(`/groups/${group}/${route}`, body);
      // Each looks at the engine's state as it is at that moment, not at what was true before, and then says its one thing.
      assert.deepEqual(env.askedSince(before), ['state.get', cmd], route);
      return [answer.status, env.engine.asked(cmd).at(-1)];
    };
    assert.deepEqual(await sent('pause', {}, 'pause'), [200, { group }]);
    assert.deepEqual(await sent('stop', undefined, 'stop'), [200, { group }]);
    assert.deepEqual(await sent('seek', { positionMs: 30_000 }, 'seek'), [200, { group, positionMs: 30_000 }]);
    assert.deepEqual([(await env.group(PAUL, group)).state, (await env.group(PAUL, group)).positionMs], ['paused', 30_000], 'a place in a track that is not playing is where it will start');
    // A seek may say which track it means. It is passed on as it is, and the engine's "it is on another by now" is a 409.
    const current = (await env.group(PAUL, group)).current.id;
    assert.deepEqual(await sent('seek', { positionMs: 20_000, item: current }, 'seek'), [200, { group, positionMs: 20_000, item: current }]);
    assert.deepEqual(await said(env.as(PAUL).post(`/groups/${group}/seek`, { positionMs: 1000, item: 'another-track' })), [409, 'the group is on another track by now']);
    assert.equal((await env.group(PAUL, group)).positionMs, 20_000, 'and nothing was moved');
    assert.deepEqual(await sent('next', {}, 'next'), [200, { group }]);
    assert.equal((await env.group(PAUL, group)).current.title, 'b');
    assert.deepEqual(await sent('previous', {}, 'previous'), [200, { group }]);
    assert.deepEqual(await sent('repeat', { mode: 'one' }, 'repeat'), [200, { group, mode: 'one' }]);
    assert.deepEqual(await sent('shuffle', { on: true }, 'shuffle'), [200, { group, on: true }]);
    assert.deepEqual(await sent('volume', { volume: 30 }, 'group.volume'), [200, { group, volume: 30 }]);
    assert.deepEqual([(await env.group(PAUL, group)).repeat, (await env.group(PAUL, group)).shuffle], ['one', true]);
    // By the name every account has for its own: one question more, for which group that is.
    const before = env.engine.sent.length;
    assert.equal((await env.as(PAUL).post('/groups/default/shuffle', { on: false })).status, 200);
    assert.deepEqual(env.askedSince(before), ['group.default', 'state.get', 'shuffle']);
  });

  test('a refusal is passed on as the engine said it, with a status to match', async () => {
    const env = setup();
    const { group } = (await env.as(PAUL).post('/groups/default')).body;
    assert.deepEqual(await said(env.as(PAUL).post(`/groups/${group}/play`)), [409, 'the queue is empty']);
    assert.deepEqual(await said(env.as(PAUL).post(`/groups/${group}/next`)), [409, 'the queue is empty']);
    await env.as(PAUL).post(`/groups/${group}/queue/add`, { files: ['Music/a.flac'] });
    assert.deepEqual(await said(env.as(PAUL).post(`/groups/${group}/play`, { positionMs: 1000 })), [503, 'ffmpeg is not available on this server yet']);
    assert.deepEqual(await said(env.as(PAUL).post(`/groups/${group}/rename`, { name: 'bell\u0007' })), [400, 'a group\'s name is plain text of at most 64 bytes']);
    // A kind of refusal this server does not know yet is still the request's fault.
    env.engine.fails = Object.assign(new Error('not on a Sunday'), { code: 'EREMOTE', refused: true, reason: 'closed' });
    assert.deepEqual(await said(env.as(PAUL).post('/groups', { name: 'Kitchen' })), [400, 'not on a Sunday']);
    env.engine.fails = Object.assign(new Error('no reason given'), { code: 'EREMOTE', refused: true, reason: null });
    assert.deepEqual(await said(env.as(PAUL).post('/groups', { name: 'Kitchen' })), [400, 'no reason given']);
  });

  test('a mistake of the engine\'s is answered with a sentence that says nothing, whatever the engine said', async (t) => {
    const env = setup();
    const errors = t.mock.method(winston, 'error', () => {});
    const secret = 'ENOENT: no such file or directory, open \'/srv/music/Private/secret.flac\'';
    const mistakes = [
      Object.assign(new Error(secret), { code: 'EREMOTE', refused: false, reason: null }),
      Object.assign(new Error(secret), { code: 'EREMOTE' }),
      Object.assign(new Error(secret), { code: 'EREMOTE', refused: 'true', reason: 'not-found' }),
      new TypeError(secret),
    ];
    for (const err of mistakes) {
      env.engine.fails = err;
      assert.deepEqual(await said(env.as(PAUL).post('/groups', { name: 'Kitchen' })), [500, 'The multiroom engine could not do that']);
    }
    // What it said is the log's, with what was asked of it.
    assert.deepEqual(errors.mock.calls.map((entry) => entry.arguments[0]), mistakes.map(() => `[multiroom] the engine failed at group.create: ${secret}`));
    assert.deepEqual((await env.state(ROOT)).groups, [], 'and none of those made a group');
  });

  test('an engine that cannot be asked is one sentence to the client, whatever the reason; the reason is the log\'s', async (t) => {
    const env = setup();
    const { group } = (await env.as(PAUL).post('/groups/default')).body;
    const lines = [];
    t.mock.method(winston, 'warn', (line) => { lines.push(['warn', line]); });
    t.mock.method(winston, 'debug', (line) => { lines.push(['debug', line]); });
    const mine = () => lines.filter(([, line]) => line.includes('could not be asked'));
    // The controller's own 503 can say where a program is on disk.
    const reason = 'The multiroom engine could not be started: spawn /opt/mstream/bin/engine ENOENT';
    const routes = [
      () => env.as(PAUL).post('/groups', { name: 'Kitchen' }),
      () => env.as(PAUL).post(`/groups/${group}/play`),
      () => env.as(PAUL).get(`/groups/${group}/queue`),
      () => env.as(PAUL).post('/speakers/some-speaker/volume', { volume: 5 }),
      () => env.as(PAUL).get('/state'),
    ];
    for (const route of routes) {
      env.engine.fails = new WebError(reason, 503);
      const answer = await route();
      assert.deepEqual(await said(answer), UNAVAILABLE);
      assert.equal(JSON.stringify(answer.body).includes('/opt'), false);
    }
    // Said once where an admin reads it, not once for every request that ran into it...
    assert.deepEqual(mine().map(([level]) => level), ['warn', 'debug', 'debug', 'debug', 'debug']);
    assert.equal(mine()[0][1], `[multiroom] the engine could not be asked (group.create): ${reason}`);
    assert.equal(mine()[1][1], `[multiroom] the engine could not be asked (state.get): ${reason}`, 'with what was asked, each time');
    // ...again when it has lasted a minute...
    env.engine.wall += 59_999;
    env.engine.fails = new WebError(reason, 503);
    await routes[0]();
    env.engine.wall += 1;
    env.engine.fails = new WebError(reason, 503);
    await routes[0]();
    assert.deepEqual(mine().slice(5).map(([level]) => level), ['debug', 'warn']);
    // ...and at once when it is another reason.
    env.engine.fails = new WebError('The multiroom engine did not answer (group.create)', 503);
    assert.deepEqual(await said(routes[0]()), UNAVAILABLE);
    assert.deepEqual(mine().at(-1), ['warn', '[multiroom] the engine could not be asked (group.create): The multiroom engine did not answer (group.create)']);
    assert.deepEqual((await env.state(ROOT)).groups.map((g) => g.kind), ['default'], 'and none of those made a group');
  });
});

describe('multiroom control: the state, as a long-poll', LIMIT, () => {
  test('asked plainly it is answered at once: the revision, the time, and what this account may see', async () => {
    const env = setup();
    const { group } = (await env.as(PAUL).post('/groups', { name: 'Kitchen' })).body;
    const { status, body } = await env.as(PAUL).get('/state');
    assert.equal(status, 200);
    assert.deepEqual(Object.keys(body), ['rev', 'now', 'state']);
    assert.equal(body.now, env.engine.wall);
    assert.equal(body.rev, env.control.feed.rev);
    assert.deepEqual(Object.keys(body.state), ['at', 'groups', 'speakers']);
    assert.deepEqual(body.state.groups.map((g) => [g.id, g.state, g.queue.size, g.positionMs]), [[group, 'stopped', 0, 0]]);
    assert.deepEqual((await env.as(ANNA).get('/state')).body.state.groups, []);
    for (const since of ['x', '-1', '1.5']) { assert.equal((await said(env.as(PAUL).get('/state', { since })))[0], 400, since); }
    // Asked of the engine each time: a request made right after a command sees what the command did.
    const before = env.engine.sent.length;
    await env.as(PAUL).get('/state');
    await env.as(PAUL).get('/state', { token: 'a.b.c' });
    assert.deepEqual(env.askedSince(before), ['state.get', 'state.get']);
  });

  test('a client that holds the current revision waits for the next change, and is then shown it', async () => {
    const env = setup();
    await env.as(PAUL).post('/groups', { name: 'Kitchen' });
    const { rev } = (await env.as(PAUL).get('/state')).body;
    let answer = null;
    const waiting = env.as(PAUL).get('/state', { since: String(rev), token: 'a.b.c' });
    waiting.then((value) => { answer = value; });
    await settle();
    assert.equal(answer, null);
    assert.equal(env.control.feed.waiting, 1);

    // Something changes, in a group that is not even his: the engine says so a moment later.
    await env.as(ANNA).post('/groups', { name: 'Study' });
    await settle();
    assert.equal(answer, null, 'not before the engine has said it');
    const before = env.engine.sent.length;
    env.engine.wall += 1234;
    assert.equal(env.engine.tell(), 1);
    await settle();
    assert.equal(answer.status, 200);
    assert.ok(answer.body.rev !== rev);
    assert.deepEqual(Object.keys(answer.body), ['rev', 'now', 'state']);
    assert.equal(answer.body.now, env.engine.wall, 'the server\'s time as the answer is made, beside the state\'s own');
    assert.deepEqual(answer.body.state.groups.map((g) => g.name), ['Kitchen'], 'and what he is shown is still his own');
    assert.deepEqual(env.askedSince(before), [], 'shown what the engine has just said: it is not asked again for everyone who waits');
    assert.equal(env.control.feed.waiting, 0);
    // With the revision he was just given he waits again.
    const again = env.as(PAUL).get('/state', { since: answer.body.rev });
    await settle();
    assert.equal(env.control.feed.waiting, 1);
    again.res.hangUp();
    await again;
  });

  test('it waits no longer than the poll time, and is then answered as things stand', async () => {
    const env = setup();
    const { rev } = (await env.as(PAUL).get('/state')).body;
    const waiting = env.as(PAUL).get('/state', { since: rev });
    await settle();
    assert.deepEqual([...env.feedTimers.timeouts.values()].map((timer) => timer.ms), [POLL_MS]);
    assert.equal(env.feedTimers.fire(POLL_MS), 1);
    const { status, body } = await waiting;
    assert.deepEqual([status, body.rev], [200, rev], 'the same revision: nothing happened, and the client asks again');
  });

  test('how many wait the whole poll time is counted for each account by itself', async () => {
    const env = setup({ feed: { maxWaitingPerUser: 1 } });
    const { rev } = (await env.as(PAUL).get('/state')).body;
    const waits = [env.as(PAUL).get('/state', { since: rev }), env.as(ANNA).get('/state', { since: rev }), env.as(PAUL).get('/state', { since: rev })];
    await settle();
    assert.equal(env.control.feed.waiting, 3);
    assert.deepEqual([...env.feedTimers.timeouts.values()].map((timer) => timer.ms), [POLL_MS, POLL_MS, CROWDED_POLL_MS], 'his second waits the short time; hers is not one of his');
    for (const waiting of waits) {
      waiting.res.hangUp();
      await waiting;
    }
  });

  test('a client that goes away while it waits is let go of, and nothing is asked of the engine for it', async () => {
    const env = setup();
    const { rev } = (await env.as(PAUL).get('/state')).body;
    const waiting = env.as(PAUL).get('/state', { since: rev });
    await settle();
    const asked = env.engine.sent.length;
    waiting.res.hangUp();
    assert.deepEqual(await waiting, { status: null, body: undefined }, 'no answer goes to a socket that has closed');
    assert.equal(env.control.feed.waiting, 0);
    assert.equal(env.feedTimers.timeouts.size, 0);
    assert.equal(env.engine.sent.length, asked);
    // One that had gone before its request was looked at is not waited for at all: nothing would ever let go of it.
    assert.deepEqual(await call(env.app, 'GET', `${PREFIX}/state`, { user: PAUL, query: { since: rev }, gone: true }), { status: null, body: undefined });
    assert.equal(env.control.feed.waiting, 0);
    assert.equal(env.feedTimers.timeouts.size, 0);
  });

  test('an engine that restarts is a change, and the revision goes on from where it was', async () => {
    const env = setup();
    await env.as(PAUL).post('/groups', { name: 'Kitchen' });
    const { rev } = (await env.as(PAUL).get('/state')).body;
    const waiting = env.as(PAUL).get('/state', { since: rev });
    await settle();
    env.engine.events.emit('exit', { code: 1, signal: null, expected: false });
    env.engine.events.emit('ready', { pid: 4243 });
    const { status, body } = await waiting;
    assert.equal(status, 200);
    assert.ok(body.rev > rev, 'not back to a small number, though the new engine counts from zero');
    assert.deepEqual(body.state.groups.map((g) => g.name), ['Kitchen'], 'asked of the engine anew, not remembered from the one that went');
  });

  test('an error to a client that follows the state is held back a moment, and says when to ask again', async (t) => {
    const env = setup();
    const errors = t.mock.method(winston, 'error', () => {});
    t.mock.method(winston, 'warn', () => {});
    const down = () => {
      env.engine.fails = new WebError('The multiroom engine stopped unexpectedly and is being restarted; try again shortly', 503);
      env.engine.events.emit('exit', { code: 1, signal: null, expected: false });
    };
    const { rev } = (await env.as(PAUL).get('/state')).body;
    let answer = null;
    const waiting = env.as(PAUL).get('/state', { since: rev });
    waiting.then((value) => { answer = value; });
    await settle();
    // The engine goes, and cannot be asked for now.
    down();
    await settle();
    assert.equal(answer, null, 'not at once: a client that asks again as soon as it is answered would ask as fast as the network lets it');
    assert.deepEqual([...env.feedTimers.timeouts.values()].map((timer) => timer.ms), [ERROR_HOLD_MS]);
    assert.equal(env.feedTimers.fire(ERROR_HOLD_MS), 1);
    assert.deepEqual(await said(waiting), UNAVAILABLE);
    assert.equal(waiting.res.headers['retry-after'], '1');

    // One that holds an older revision is not waited for, and its error is held back all the same.
    env.engine.fails = new WebError('The multiroom engine is not running', 503);
    const stale = env.as(PAUL).get('/state', { since: rev });
    await settle();
    assert.deepEqual([...env.feedTimers.timeouts.values()].map((timer) => timer.ms), [ERROR_HOLD_MS]);
    // Its client hangs up meanwhile: the hold is over, and nothing is sent to nobody.
    stale.res.hangUp();
    assert.deepEqual(await stale, { status: null, body: undefined });
    assert.equal(env.feedTimers.timeouts.size, 0);

    // A mistake of the engine's is held back as well: a client that asks again on any answer would ask in a
    // loop for as long as the mistake lasts. Then it is said as on any route, with the sentence that says nothing.
    const mistaken = env.as(PAUL).get('/state', { since: env.control.feed.rev });
    await settle();
    env.engine.fails = new TypeError('cannot read properties of undefined (reading \'/srv/music\')');
    env.engine.events.emit('exit', { code: 1, signal: null, expected: false });
    await settle();
    assert.deepEqual([...env.feedTimers.timeouts.values()].map((timer) => timer.ms), [ERROR_HOLD_MS]);
    assert.equal(env.feedTimers.fire(ERROR_HOLD_MS), 1);
    assert.deepEqual(await said(mistaken), [500, 'The multiroom engine could not do that']);
    assert.equal(mistaken.res.headers['retry-after'], '1');

    // And a server that stops or reboots meanwhile does not sit out the hold.
    const third = env.as(PAUL).get('/state', { since: env.control.feed.rev });
    await settle();
    down();
    await settle();
    assert.deepEqual([...env.feedTimers.timeouts.values()].map((timer) => timer.ms), [ERROR_HOLD_MS]);
    env.control.close();
    assert.deepEqual(await said(third), UNAVAILABLE);
    assert.equal(env.feedTimers.timeouts.size, 0);
    // Each 503 was sent by the route itself and not thrown to the server's error handler, which logs every 503
    // as an error: that would be one a second for every tab, for as long as an engine is away.
    assert.deepEqual([waiting.res.sent, third.res.sent, mistaken.res.sent], [true, true, false]);
    assert.deepEqual(errors.mock.calls.map((entry) => entry.arguments[0]), ['[multiroom] the engine failed at state.get: cannot read properties of undefined (reading \'/srv/music\')'], 'the engine\'s mistake is the one thing here that is logged as an error');

    // One that hangs up while the engine is still being asked, which can take seconds: when the answer comes,
    // and is that the engine is not there, no second is counted down for a client that has gone.
    const asking = { held: false, fail: null };
    const slow = setup({ request: (cmd, params, ask) => (asking.held ? new Promise((_resolve, reject) => { asking.fail = reject; }) : ask(cmd, params)) });
    const before = (await slow.as(PAUL).get('/state')).body.rev;
    slow.engine.events.emit('exit', { code: 1, signal: null, expected: false });   // nothing is held of an engine that went: the next client is asked for
    asking.held = true;
    const leaving = slow.as(PAUL).get('/state', { since: before });
    await settle();
    assert.equal(typeof asking.fail, 'function', 'the engine is being asked');
    leaving.res.hangUp();
    asking.fail(new WebError('The multiroom engine did not answer (state.get)', 503));
    assert.deepEqual(await leaving, { status: null, body: undefined });
    assert.equal(slow.feedTimers.timeouts.size, 0);
  });

  test('a control that is closed answers whoever waits with a 503, hears the engine no more, and asks it nothing', async () => {
    const env = setup();
    const { rev } = (await env.as(PAUL).get('/state')).body;
    const waiting = env.as(PAUL).get('/state', { since: rev });
    await settle();
    const asked = env.engine.sent.length;
    env.control.close();
    assert.deepEqual(await said(waiting), [503, 'The server is restarting']);
    assert.equal(waiting.res.headers['retry-after'], '1');
    assert.equal(env.feedTimers.timeouts.size, 0, 'said at once: nothing is held back on a server that is going');
    assert.deepEqual(await said(env.as(PAUL).get('/state')), [503, 'The server is restarting']);
    assert.deepEqual(await said(env.as(PAUL).get('/state', { since: rev })), [503, 'The server is restarting']);
    assert.equal(env.engine.sent.length, asked, 'a request that woke up to a server that is stopping would otherwise start the engine again');
    for (const name of ['engine-event', 'ready', 'exit']) { assert.equal(env.engine.events.listenerCount(name), 0, name); }
    env.control.close();   // twice is once
  });
});

/** paul's group "Party", with guests invited: { gid, code, guest }. */
async function party(env, owner = PAUL, name = 'Party') {
  const gid = (await env.as(owner).post('/groups', { name })).body.group;
  const invite = (await env.as(owner).post(`/groups/${gid}/invite`, {})).body;
  return { gid, code: invite.code, guest: guestOf(env, gid, owner) };
}

describe('multiroom control: an invite', LIMIT, () => {
  test('a group\'s owner gets its invite; asked for again it is the same one; the state says which groups have guests', async () => {
    const env = setup();
    const kitchen = (await env.as(PAUL).post('/groups', { name: 'Kitchen' })).body.group;
    const den = (await env.as(PAUL).post('/groups', { name: 'Den' })).body.group;
    const first = await env.as(PAUL).post(`/groups/${kitchen}/invite`, {});
    assert.equal(first.status, 200);
    assert.deepEqual(Object.keys(first.body), ['code', 'expiresAt']);
    assert.match(first.body.code, /^[abcdefghjkmnpqrstuvwxyz23456789]{12}$/);
    assert.equal(first.body.expiresAt, env.engine.wall + INVITE_MS);
    env.engine.wall += 60_000;
    assert.deepEqual((await env.as(PAUL).post(`/groups/${kitchen}/invite`)).body, first.body, 'the same code, and no later an end: nobody is put out by a second look');
    assert.equal(env.invites.size, 1);
    // It is the account's by its row as well as by its name: a name can be given to another account one day.
    assert.deepEqual([env.invites.of(kitchen).owner, env.invites.of(kitchen).ownerId, env.invites.of(kitchen).group], ['paul', PAUL.id, kitchen]);
    assert.deepEqual((await env.state(PAUL)).groups.map((group) => [group.name, group.invited]), [['Kitchen', true], ['Den', false]]);
    assert.deepEqual((await env.state(ROOT)).groups.map((group) => [group.name, group.invited]), [['Kitchen', true], ['Den', false]], 'an admin sees it of every group');
    assert.deepEqual((await env.state(ANNA)).groups, [], 'and to another account there is still no such group');
    // The code is in no state, for anyone.
    for (const user of [PAUL, ROOT, ANNA]) { assert.equal(JSON.stringify(await env.state(user)).includes(first.body.code), false); }
    assert.equal(JSON.stringify(await env.state(ROOT)).includes(env.invites.of(kitchen).id), false);
    // The group every account has without making it can have guests as well, by its id or by the word.
    const mine = (await env.as(PAUL).post('/groups/default', {})).body.group;
    const byWord = (await env.as(PAUL).post('/groups/default/invite', {})).body;
    assert.deepEqual((await env.as(PAUL).post(`/groups/${mine}/invite`, {})).body, byWord);
    assert.notEqual(byWord.code, first.body.code);
    assert.equal(den.length, 43);
  });

  test('an invite is its group\'s owner\'s to give: not an admin\'s, not another account\'s, not a guest\'s', async () => {
    const env = setup();
    const { gid, guest } = await party(env);
    const before = env.invites.of(gid);
    assert.deepEqual(await said(env.as(ROOT).post(`/groups/${gid}/invite`, {})), [403, 'only the account a group belongs to can invite guests to it']);
    assert.deepEqual(await said(env.as(ANNA).post(`/groups/${gid}/invite`, {})), NO_GROUP);
    assert.deepEqual(await said(env.as(DJ).post(`/groups/${gid}/invite`, {})), NO_GROUP);
    assert.deepEqual(await said(env.as(guest).post(`/groups/${gid}/invite`, {})), NOT_A_GUESTS);
    assert.deepEqual(await said(env.as(PAUL).post(`/groups/${NOBODY}/invite`, {})), NO_GROUP);
    assert.deepEqual((await said(env.as(PAUL).post(`/groups/${gid}/invite`, { hours: 100 })))[0], 400, 'how long it lives is not the request\'s to say');
    assert.equal(env.invites.of(gid), before, 'and none of that touched the invite there is');
    assert.equal(env.invites.size, 1);
    // An admin's own group is the admin's to invite to.
    const office = (await env.as(ROOT).post('/groups', { name: 'Office' })).body.group;
    assert.equal((await env.as(ROOT).post(`/groups/${office}/invite`, {})).status, 200);
    assert.equal(env.invites.of(office).owner, 'root');
  });

  test('ended by its owner or by an admin: nothing finds it, the state says so, and the next one is another', async () => {
    const env = setup();
    const { gid, code } = await party(env);
    const id = env.invites.of(gid).id;
    assert.deepEqual(await said(env.as(ANNA).delete(`/groups/${gid}/invite`, {})), NO_GROUP);
    assert.equal(env.invites.byId(id) !== null, true);
    assert.deepEqual(await said(env.as(PAUL).delete(`/groups/${gid}/invite`, {})), [200, {}]);
    assert.deepEqual([env.invites.of(gid), env.invites.byCode(code), env.invites.byId(id)], [null, null, null]);
    assert.equal((await env.group(PAUL, gid)).invited, false);
    assert.deepEqual(await said(env.as(PAUL).delete(`/groups/${gid}/invite`, {})), [200, {}], 'with none to end, the same answer');
    const anew = (await env.as(PAUL).post(`/groups/${gid}/invite`, {})).body;
    assert.notEqual(anew.code, code);
    assert.deepEqual(await said(env.as(ROOT).delete(`/groups/${gid}/invite`, {})), [200, {}], 'an admin ends anyone\'s');
    assert.equal(env.invites.of(gid), null);
    assert.deepEqual((await said(env.as(PAUL).delete(`/groups/${gid}/invite`, { why: 'x' })))[0], 400);
  });

  test('a group that is deleted takes its invite with it, whoever deletes it', async () => {
    const env = setup();
    const mine = await party(env);
    const hers = await party(env, ANNA, 'Den');
    assert.equal(env.invites.size, 2);
    assert.deepEqual(await said(env.as(PAUL).delete(`/groups/${mine.gid}`)), [200, {}]);
    assert.deepEqual([env.invites.of(mine.gid), env.invites.byCode(mine.code)], [null, null]);
    assert.equal(env.invites.byCode(hers.code).group, hers.gid);
    assert.deepEqual(await said(env.as(ROOT).delete(`/groups/${hers.gid}`)), [200, {}]);
    assert.equal(env.invites.size, 0);
    // A delete that is refused ends nothing.
    const kept = await party(env, PAUL, 'Kept');
    assert.deepEqual(await said(env.as(ANNA).delete(`/groups/${kept.gid}`)), NO_GROUP);
    assert.equal(env.invites.byCode(kept.code).group, kept.gid);
  });

  test('a group that went any other way: when the engine says the groups there are, an invite to none of them ends', async () => {
    const env = setup();
    const gone = await party(env);
    const stays = await party(env, ANNA, 'Den');
    env.engine.tell();
    await settle();
    assert.equal(env.invites.size, 2, 'the engine has said both groups are there');
    // Not by the route: the engine comes back without it (a state file that was lost).
    await env.engine.request('group.delete', { group: gone.gid });
    assert.equal(env.invites.byCode(gone.code) !== null, true, 'nothing has been said yet');
    const lines = [];
    const was = winston.info;
    winston.info = (line) => { lines.push(String(line)); };
    try {
      assert.equal(env.engine.tell(), 1);
    } finally {
      winston.info = was;
    }
    assert.equal(env.invites.byCode(gone.code), null);
    assert.equal(env.invites.byCode(stays.code).group, stays.gid);
    assert.equal(lines.filter((line) => /invite\(s\) ended/.test(line)).length, 1);
    assert.equal(lines.join(' ').includes(gone.code), false);
    // What is not a state, or holds no list of groups, ends nothing.
    for (const odd of [{ event: 'state', rev: 99 }, { event: 'state', rev: 99, state: null }, { event: 'state', rev: 99, state: { groups: 'none' } }, { event: 'log', state: { groups: [] } }, null, undefined]) {
      env.engine.events.emit('engine-event', odd);
    }
    assert.equal(env.invites.byCode(stays.code).group, stays.gid);
  });

  test('an invite that is made or ends answers whoever waits on the state', async () => {
    const env = setup();
    const gid = (await env.as(PAUL).post('/groups', { name: 'Party' })).body.group;
    env.engine.tell();
    await settle();
    const wait = async (user) => {
      const { rev } = (await env.as(user).get('/state')).body;
      let answer = null;
      const waiting = env.as(user).get('/state', { since: String(rev) });
      waiting.then((value) => { answer = value; });
      await settle();
      assert.equal(answer, null);
      return () => answer;
    };
    let other = await wait(PAUL);   // his other tab
    await env.as(PAUL).post(`/groups/${gid}/invite`, {});
    await settle();
    assert.deepEqual(other().body.state.groups.map((group) => group.invited), [true], 'it shows the group as one with guests, without being asked to look');
    other = await wait(PAUL);
    await env.as(PAUL).post(`/groups/${gid}/invite`, {});
    await settle();
    assert.equal(other(), null, 'asked for again, nothing has changed');
    await env.as(PAUL).delete(`/groups/${gid}/invite`, {});
    await settle();
    assert.deepEqual(other().body.state.groups.map((group) => group.invited), [false]);
    // Its time runs out: said then, by the invite's own timer.
    await env.as(PAUL).post(`/groups/${gid}/invite`, {});
    other = await wait(PAUL);
    env.engine.wall += INVITE_MS;
    assert.equal(env.inviteTimers.fire(INVITE_MS), 1);
    await settle();
    assert.deepEqual(other().body.state.groups.map((group) => group.invited), [false]);
    assert.equal(env.control.feed.waiting, 0);
  });

  test('a control that is closed follows the invites no more', async () => {
    // (The invites are the whole process's, and outlive every boot of the app: a control that stayed
    // on them after it was closed would be one more follower with every soft reboot, each holding
    // the control and the feed of a boot that is gone.)
    let following = 0;
    const env = setup({
      invites: (engine, timers) => {
        const real = createInvites({ now: () => engine.wall, timers });
        const onChange = (fn) => {
          following += 1;
          const off = real.onChange(fn);
          return () => { following -= 1; off(); };
        };
        return new Proxy(real, { get: (target, name) => (name === 'onChange' ? onChange : target[name]) });
      },
    });
    assert.equal(following, 1, 'while it is up, it follows them');
    const gid = (await env.as(PAUL).post('/groups', { name: 'Party' })).body.group;
    await env.as(PAUL).post(`/groups/${gid}/invite`, {});
    const rev = env.control.feed.rev;
    env.control.close();
    assert.equal(following, 0, 'closed, it has let go of them');
    env.invites.end(gid);
    env.invites.open(gid, 'paul');
    assert.equal(env.control.feed.rev, rev, 'its feed is not touched');
    await env.engine.request('group.delete', { group: gid });
    env.engine.tell();
    assert.equal(env.invites.of(gid) !== null, true, 'and it ends no invite: the next boot\'s control does that');
  });

  test('more invites than there is room for: a 409, in words', async () => {
    const env = setup({ invites: (engine, timers) => createInvites({ now: () => engine.wall, timers, max: 1 }) });
    await party(env);
    const second = (await env.as(PAUL).post('/groups', { name: 'Second' })).body.group;
    assert.deepEqual(await said(env.as(PAUL).post(`/groups/${second}/invite`, {})), [409, 'there are too many invites on this server']);
    // Anything else that goes wrong there is a mistake, and is not answered as "too many".
    const broken = setup({ invites: (engine, timers) => ({ ...createInvites({ now: () => engine.wall, timers }), open: () => { throw new TypeError('not what was expected'); } }) });
    const gid = (await broken.as(PAUL).post('/groups', { name: 'Party' })).body.group;
    const mistake = await broken.as(PAUL).post(`/groups/${gid}/invite`, {});
    assert.deepEqual([mistake.status, mistake.body, mistake.thrown instanceof TypeError, mistake.thrown?.message], [500, { error: 'Server Error' }, true, 'not what was expected'], 'thrown on, for the server\'s error handler to answer and to log');
  });
});

describe('multiroom control: a guest', LIMIT, () => {
  test('which routes a guest may call is one list; every other route answers 403 before the engine is asked anything', async () => {
    const env = setup();
    const { gid, guest } = await party(env);
    const before = env.engine.sent.length;
    const open = [];
    for (const route of env.app.routes.filter((entry) => entry.path.startsWith(PREFIX))) {
      const url = route.path.replace(':gid', gid).replace(':sid', 'some-speaker');
      const asked = env.engine.sent.length;
      const answer = await said(call(env.app, route.method, url, { user: guest, body: {} }));
      if (answer[0] === 403) {
        assert.deepEqual(answer, NOT_A_GUESTS, `${route.method} ${route.path}`);
        assert.equal(env.engine.sent.length, asked, `${route.method} ${route.path}: refused before the engine heard of it`);
      } else {
        open.push(`${route.method} ${route.path}`);
      }
    }
    assert.deepEqual(open, GUEST_ROUTES);
    assert.ok(env.engine.sent.length > before, 'the open ones did reach the engine');
    // And with a body that would do something, the closed ones still do nothing.
    const state = JSON.stringify(await env.state(PAUL));
    for (const [method, url, body] of [
      ['POST', '/groups', { name: 'Mine now' }], ['POST', '/groups/default', {}], ['DELETE', `/groups/${gid}`, {}], ['POST', `/groups/${gid}/rename`, { name: 'Taken' }],
      ['POST', `/groups/${gid}/invite`, {}], ['DELETE', `/groups/${gid}/invite`, {}], ['POST', `/groups/${gid}/speakers`, { add: ['x'] }], ['POST', `/groups/${gid}/stop`, {}],
      ['POST', `/groups/${gid}/repeat`, { mode: 'one' }], ['POST', `/groups/${gid}/shuffle`, { on: true }], ['POST', `/groups/${gid}/queue/move`, { id: 'x', to: 0 }], ['POST', `/groups/${gid}/queue/clear`, {}],
      ['POST', '/speakers/x/volume', { volume: 1 }], ['POST', '/speakers/x/mute', { muted: true }], ['POST', '/speakers/x/forget', {}],
    ]) {
      assert.deepEqual(await said(call(env.app, method, `${PREFIX}${url}`, { user: guest, body })), NOT_A_GUESTS, `${method} ${url}`);
    }
    assert.equal(JSON.stringify(await env.state(PAUL)), state);
    assert.equal(env.invites.of(gid) !== null, true);
  });

  test('a guest does a guest\'s part in the group it was invited to, and what it queues is its host\'s', async () => {
    const env = setup();
    const { gid, guest } = await party(env);
    const as = env.as(guest);
    const added = await as.post(`/groups/${gid}/queue/add`, { files: ['Music/one.flac', 'Music/two.flac', 'Other/three.flac'], start: true });
    assert.equal(added.status, 200);
    assert.equal(added.body.ids.length, 2);
    assert.deepEqual(added.body.skipped, [{ file: 'Other/three.flac', reason: 'not-found' }]);
    assert.deepEqual(env.resolved.at(-1), [['Music/one.flac', 'Music/two.flac', 'Other/three.flac'], 'paul'], 'looked up as the account that invited it');
    // What a guest queued is its host's: his plays (plan, decision 12). The guest itself is shown what is
    // queued and not which account queued it.
    const hosts = (await env.as(PAUL).get(`/groups/${gid}/queue`)).body;
    assert.deepEqual(hosts.items.map((item) => [item.path, item.by]), [['Music/one.flac', 'paul'], ['Music/two.flac', 'paul']]);
    const queue = (await as.get(`/groups/${gid}/queue`)).body;
    assert.deepEqual(queue.items.map((item) => [item.path, item.by]), [['Music/one.flac', null], ['Music/two.flac', null]]);
    assert.deepEqual(queue.items.map(({ by: _by, ...rest }) => rest), hosts.items.map(({ by: _by, ...rest }) => rest), 'and nothing else of it is changed');
    assert.deepEqual(Object.keys(queue), Object.keys(hosts));
    assert.equal(JSON.stringify(queue).includes(MUSIC), false);
    const [one, two] = added.body.ids;
    const from = env.engine.sent.length;
    // (Nothing plays here, there is no ffmpeg: what matters is that the engine was asked, and that
    // what it said is passed on. A 403 or a 404 would be this module's refusal, not the engine's.)
    assert.deepEqual(await said(as.post(`/groups/${gid}/queue/play`, { id: two })), [503, 'ffmpeg is not available on this server yet'], 'jumping is a guest\'s: the engine was asked, and says why not here');
    for (const [url, body] of [['play', {}], ['pause', {}], ['next', {}], ['previous', {}], ['seek', { positionMs: 1000, item: one }], ['volume', { volume: 30 }]]) {
      const answer = await said(as.post(`/groups/${gid}/${url}`, body));
      assert.equal([403, 404, 500].includes(answer[0]), false, `${url}: ${JSON.stringify(answer)}`);
    }
    assert.deepEqual(await said(as.post(`/groups/${gid}/queue/remove`, { ids: [one] })), [200, { removed: 1 }]);
    assert.deepEqual((await as.get(`/groups/${gid}/queue`)).body.items.map((item) => item.path), ['Music/two.flac']);
    const asked = env.askedSince(from).filter((name) => name !== 'state.get');
    assert.deepEqual(asked, ['queue.play', 'play', 'pause', 'next', 'previous', 'seek', 'group.volume', 'queue.remove', 'queue.get']);
    for (const [name, params] of env.engine.sent.slice(from)) {
      if (name !== 'state.get') { assert.equal(params.group, gid, `${name} was asked of the guest's group`); }
    }
  });

  test('the same checks an account gets: what is not a request is refused before the engine is asked', async () => {
    const env = setup();
    const { gid, guest } = await party(env);
    const from = env.engine.sent.length;
    for (const [url, body] of [[`/groups/${gid}/queue/add`, { files: [] }], [`/groups/${gid}/queue/add`, { files: ['Music/a.flac'], by: 'anna' }], [`/groups/${gid}/seek`, { positionMs: '5' }],
      [`/groups/${gid}/volume`, { volume: 101 }], [`/groups/${gid}/queue/remove`, { ids: [] }], [`/groups/${gid}/queue/play`, {}], [`/groups/${gid}/play`, { positionMs: -1 }], [`/groups/${gid}/pause`, { x: 1 }]]) {
      assert.equal((await said(env.as(guest).post(url, body)))[0], 400, `${url} ${JSON.stringify(body)}`);
    }
    assert.deepEqual(env.askedSince(from), []);
  });

  test('a guest queues an album at a time, not a library: more than that is refused before anything is looked up', async () => {
    const env = setup();
    const { gid, guest } = await party(env);
    const files = (n) => Array.from({ length: n }, (_unused, i) => `Music/${i}.flac`);
    const from = env.engine.sent.length;
    const looked = env.resolved.length;
    assert.deepEqual(await said(env.as(guest).post(`/groups/${gid}/queue/add`, { files: files(MAX_GUEST_FILES + 1) })), [400, 'a guest queues at most 100 tracks at a time']);
    assert.deepEqual([env.askedSince(from), env.resolved.length], [[], looked], 'neither the engine nor the library heard of it');
    assert.equal((await env.as(guest).post(`/groups/${gid}/queue/add`, { files: files(MAX_GUEST_FILES) })).body.ids.length, 100);
    // Its host queues as many as any account.
    assert.equal((await env.as(PAUL).post(`/groups/${gid}/queue/add`, { files: files(MAX_GUEST_FILES + 1) })).body.ids.length, 101);
    assert.equal(MAX_GUEST_FILES, 100);
    assert.ok(MAX_GUEST_FILES < MAX_FILES);
  });

  test('a guest of one group is nobody in any other: not in its host\'s other groups, not through the word "default", not in a stranger\'s', async () => {
    const env = setup();
    // anna has made no group of her own but the one she invites to: the word "default" would make hers.
    const { gid, guest } = await party(env, ANNA, 'Den');
    const kitchen = (await env.as(ANNA).post('/groups', { name: 'Kitchen' })).body.group;
    const stranger = (await env.as(PAUL).post('/groups', { name: 'Study' })).body.group;
    await env.as(ANNA).post(`/groups/${kitchen}/queue/add`, { files: ['Music/hers.flac'] });
    const before = JSON.stringify(await env.state(ROOT));
    const from = env.engine.sent.length;
    for (const other of [kitchen, stranger, 'default', NOBODY, gid.toUpperCase(), `${gid}x`, gid.slice(1), '']) {
      for (const route of GUEST_ROUTES.filter((entry) => entry.includes(':gid'))) {
        const [method, path] = route.split(' ');
        if (other === '' && !path.endsWith(':gid')) { continue; }
        const body = path.endsWith('/add') ? { files: ['Music/x.flac'], start: true } : path.endsWith('/seek') ? { positionMs: 1 } : path.endsWith('/volume') ? { volume: 5 }
          : path.endsWith('/remove') ? { ids: ['x'] } : path.endsWith('/queue/play') ? { id: 'x' } : {};
        assert.deepEqual(await said(call(env.app, method, path.replace(':gid', encodeURIComponent(other)), { user: guest, body })), NO_GROUP, `${route} for ${JSON.stringify(other)}`);
      }
    }
    assert.deepEqual(env.askedSince(from), [], 'refused before the engine was asked anything: no group was looked for, and none was made');
    assert.equal(JSON.stringify(await env.state(ROOT)), before);
    assert.deepEqual(env.engine.asked('group.default'), [], '"default" made nobody a group');
    // And the invite is to the group, not to whoever holds it: one whose invite names another group is nobody in this one.
    const elsewhere = { ...guest, invite: { id: guest.invite.id, group: kitchen } };
    assert.deepEqual(await said(env.as(elsewhere).post(`/groups/${gid}/pause`, {})), NO_GROUP);
  });

  test('what a guest is shown: the group it was invited to, no speaker, and nothing of who else is invited where', async () => {
    const env = setup();
    const { gid, guest } = await party(env);
    const kitchen = (await env.as(PAUL).post('/groups', { name: 'Kitchen' })).body.group;
    await env.as(PAUL).post(`/groups/${kitchen}/invite`, {});
    await env.as(ANNA).post('/groups', { name: 'Den' });
    env.engine.connect('paul-phone', { user: 'paul', requested: gid });
    env.engine.connect('anna-tablet', { user: 'anna' });
    // An admin queued the track the group is on: whose track it is, is that account's name.
    await env.as(ROOT).post(`/groups/${gid}/queue/add`, { files: ['Music/an admin queued this.flac'] });
    assert.equal((await env.group(PAUL, gid)).current.by, 'root');
    const answer = (await env.as(guest).get('/state')).body;
    assert.deepEqual(Object.keys(answer), ['rev', 'now', 'state']);
    assert.deepEqual(answer.state.groups.map((group) => [group.id, group.name, group.owner]), [[gid, 'Party', 'paul']]);
    assert.deepEqual([answer.state.groups[0].current.title, answer.state.groups[0].current.by], ['an admin queued this', null], 'the track is shown, and not which account queued it');
    assert.equal(JSON.stringify(answer).includes('root'), false);
    assert.deepEqual(answer.state.speakers, [], 'whose phone is where is not a guest\'s to know');
    assert.deepEqual(answer.state.groups[0].speakers, [], 'not by its id either');
    assert.equal('invited' in answer.state.groups[0], false);
    assert.equal(answer.state.groups[0].listening, 1, 'how many are listening is in the group');
    for (const secret of ['Kitchen', 'Den', 'anna', 'paul-phone', 'anna-tablet', env.invites.of(gid).code, env.invites.of(kitchen).code, env.invites.of(gid).id]) {
      assert.equal(JSON.stringify(answer).includes(secret), false, secret);
    }
    // The pure rules, which is where a guest that carries its host's name must not be taken for the host.
    const state = (await env.as(ROOT).get('/state')).body.state;
    const [partyGroup, kitchenGroup] = [state.groups.find((g) => g.id === gid), state.groups.find((g) => g.id === kitchen)];
    const phone = state.speakers.find((speaker) => speaker.id === 'paul-phone');
    assert.deepEqual([isGuest(guest), isGuest(PAUL), isGuest(STRAY_GUEST), isGuest(undefined), isGuest(null)], [true, false, true, false, false]);
    assert.deepEqual([inviteOf(guest), inviteOf(PAUL), inviteOf(STRAY_GUEST), inviteOf(undefined)], [guest.invite, null, null, null]);
    assert.deepEqual([commands(guest, partyGroup), commands(guest, kitchenGroup), commands(PAUL, kitchenGroup)], [true, false, true]);
    assert.deepEqual([commands(STRAY_GUEST, partyGroup), commands({ ...guest, admin: true }, kitchenGroup), commands({ ...guest, username: 'anna' }, partyGroup)], [false, false, false]);
    assert.deepEqual([owns(guest, phone), owns(PAUL, phone), mayPlace(guest, phone), mayPlace({ ...guest, admin: true }, phone), mayPlace(PAUL, phone)], [false, true, false, false, true]);
    assert.deepEqual(visibleState(state, { ...guest, admin: true }).groups.map((group) => group.id), [gid], 'a guest is a guest whatever else it says of itself');
    assert.deepEqual(visibleState(state, STRAY_GUEST), { ...state, groups: [], speakers: [] });
    // Who may ask what, as the routes and the group's page ask it.
    assert.equal(callerOf({ user: guest }), guest);
    assert.equal(callerOf({ user: PAUL }), PAUL);
    assert.throws(() => accountOf({ user: guest }), (err) => err instanceof WebError && err.status === 403 && err.message === 'not available to a guest');
    assert.throws(() => accountOf({ user: STRAY_GUEST }), (err) => err instanceof WebError && err.status === 403 && err.message === 'not available to a guest');
    assert.throws(() => callerOf({ user: STRAY_GUEST }), (err) => err instanceof WebError && err.status === 403);
    assert.throws(() => callerOf({ user: guest, sharedPlaylistId: 'p' }), (err) => err instanceof WebError && err.status === 403);
  });

  test('a group that is gone: its guest is told there is no such group, like anybody', async () => {
    const env = setup();
    const { gid, guest } = await party(env);
    await env.engine.request('group.delete', { group: gid });
    assert.deepEqual(await said(env.as(guest).post(`/groups/${gid}/pause`, {})), NO_GROUP);
    assert.deepEqual((await env.as(guest).get('/state')).body.state.groups, []);
  });

  test('a guest waits on the state like a page of its host\'s, counted for its invite and not for its host', async () => {
    const env = setup();
    const { gid, guest } = await party(env);
    env.engine.tell();
    await settle();
    const { rev } = (await env.as(guest).get('/state')).body;
    const waits = [];
    const wait = (user) => { const waiting = env.as(user).get('/state', { since: String(rev) }); waits.push(waiting); return waiting; };
    // Each guest's request is a guest of its own, as the wall makes one for every request: its own user,
    // with its own copy of which invite it came by. What they share is the invite itself.
    const another = (of) => ({ ...of, invite: { ...of.invite } });
    // Sixteen guests of the one invite wait the whole time, and the seventeenth the short one.
    for (let i = 0; i < 17; i++) { wait(another(guest)); }
    await settle();
    const lengths = () => [...env.feedTimers.timeouts.values()].map((timer) => timer.ms);
    assert.deepEqual(lengths(), [...new Array(16).fill(POLL_MS), CROWDED_POLL_MS]);
    // Their host's own pages have all of theirs still: a room full of guests does not use them up.
    for (let i = 0; i < 16; i++) { wait(PAUL); }
    await settle();
    assert.deepEqual(lengths().slice(17), new Array(16).fill(POLL_MS));
    // And the guests of another invite, of the same host, have theirs.
    const other = await party(env, PAUL, 'Other');
    await settle();
    for (const waiting of waits) { await waiting; }   // (making it answered them all: an invite is a change)
    const now = (await env.as(other.guest).get('/state')).body.rev;
    const more = [];
    for (let i = 0; i < 16; i++) { more.push(env.as(another(other.guest)).get('/state', { since: String(now) })); }
    more.push(env.as(another(guest)).get('/state', { since: String(now) }));
    await settle();
    assert.deepEqual(lengths(), new Array(17).fill(POLL_MS), 'sixteen of the one invite and one of the other, all on the long wait');
    assert.equal(env.control.feed.waiting, 17);
    for (const waiting of more) { waiting.res.hangUp(); await waiting; }
    assert.equal(env.control.feed.waiting, 0);
    assert.equal(gid.length, 43);
  });

  test('its invite ends while a guest waits: it is answered at once, with a 401 and not with the state', async () => {
    const env = setup();
    const { gid, guest } = await party(env);
    env.engine.tell();
    await settle();
    const { rev } = (await env.as(guest).get('/state')).body;
    let answer = null;
    env.as(guest).get('/state', { since: String(rev) }).then((value) => { answer = value; });
    let hosts = null;
    env.as(PAUL).get('/state', { since: String(rev) }).then((value) => { hosts = value; });
    await settle();
    assert.deepEqual([answer, hosts], [null, null]);
    await env.as(PAUL).delete(`/groups/${gid}/invite`, {});
    await settle();
    assert.deepEqual([answer.status, answer.body], [401, { error: ENDED }]);
    assert.equal(hosts.status, 200, 'its host\'s page is shown the state, with the group as one without guests');
    assert.deepEqual(hosts.body.state.groups.map((group) => group.invited), [false]);
    // And from then on, asked plainly or to wait: the same, and nothing waits.
    assert.deepEqual(await said(env.as(guest).get('/state')), [401, ENDED]);
    assert.deepEqual(await said(env.as(guest).get('/state', { since: String(hosts.body.rev) })), [401, ENDED]);
    assert.equal(env.control.feed.waiting, 0);
  });

  test('its invite runs out while a guest waits: the same, when the time is up', async () => {
    const env = setup();
    const { guest } = await party(env);
    env.engine.tell();
    await settle();
    const { rev } = (await env.as(guest).get('/state')).body;
    let answer = null;
    env.as(guest).get('/state', { since: String(rev) }).then((value) => { answer = value; });
    await settle();
    env.engine.wall += INVITE_MS;
    assert.equal(env.inviteTimers.fire(INVITE_MS), 1);
    await settle();
    assert.deepEqual([answer.status, answer.body], [401, { error: ENDED }]);
  });

  test('its invite ends while a command of a guest\'s is under way: the command goes no further', async () => {
    // The wall let the request in. Between the wall and the engine there are two waits: the engine is
    // asked what groups there are, and (for tracks to queue) the library is asked about each of them.
    let hold = null;
    const env = setup({ request: (cmd, params, ask) => (cmd === 'state.get' && hold !== null ? hold.then(() => ask(cmd, params)) : ask(cmd, params)) });
    const { gid, guest } = await party(env);
    const paused = (work) => {
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      return { gate, release, answer: null, start() { work().then((value) => { this.answer = value; }); return this; } };
    };
    // While the engine is asked for the groups.
    const first = paused(() => env.as(guest).post(`/groups/${gid}/pause`, {}));
    hold = first.gate;
    first.start();
    await settle();
    assert.equal(first.answer, null);
    env.invites.end(gid);
    hold = null;
    const from = env.engine.sent.length;
    first.release();
    await settle();
    assert.deepEqual([first.answer.status, first.answer.body], [401, { error: ENDED }]);
    assert.equal(env.askedSince(from).includes('pause'), false, 'the engine is not asked to pause');
    // While the library is asked about the tracks.
    await env.as(PAUL).post(`/groups/${gid}/invite`, {});
    const again = guestOf(env, gid);
    const second = paused(() => env.as(again).post(`/groups/${gid}/queue/add`, { files: ['Music/late.flac'], start: true }));
    env.resolveGate = second.gate;
    second.start();
    await settle();
    assert.equal(second.answer, null);
    assert.deepEqual(env.resolved.at(-1), [['Music/late.flac'], 'paul'], 'the lookup is under way');
    env.invites.end(gid);
    env.resolveGate = undefined;
    const before = env.engine.sent.length;
    second.release();
    await settle();
    assert.deepEqual([second.answer.status, second.answer.body], [401, { error: ENDED }]);
    assert.equal(env.askedSince(before).includes('queue.add'), false, 'nothing is queued');
    assert.deepEqual((await env.as(PAUL).get(`/groups/${gid}/queue`)).body.items, []);
    // An account's own request is not looked at this way: it has no invite to end.
    assert.equal((await env.as(PAUL).post(`/groups/${gid}/queue/add`, { files: ['Music/his.flac'] })).status, 200);
  });

  test('its invite ends while the engine is being asked for the state: the answer is not shown', async () => {
    let hold = null;
    const env = setup({ request: (cmd, params, ask) => (cmd === 'state.get' && hold !== null ? hold.then(() => ask(cmd, params)) : ask(cmd, params)) });
    const { gid, guest } = await party(env);
    let release;
    hold = new Promise((resolve) => { release = resolve; });
    let answer = null;
    env.as(guest).get('/state').then((value) => { answer = value; });
    await settle();
    assert.equal(answer, null);
    env.invites.end(gid);
    hold = null;
    release();
    await settle();
    assert.deepEqual([answer.status, answer.body], [401, { error: ENDED }]);
  });

  test('its invite ends while a guest that waited is being shown the state: an engine that came back has to be asked, and the answer is not shown', async () => {
    // What the feed holds it gives at once. After the engine has come back it holds nothing: whoever
    // waited is woken, and the state is asked for, which takes a moment.
    let hold = null;
    const env = setup({ request: (cmd, params, ask) => (cmd === 'state.get' && hold !== null ? hold.then(() => ask(cmd, params)) : ask(cmd, params)) });
    const { gid, guest } = await party(env);
    env.engine.tell();
    await settle();
    const { rev } = (await env.as(guest).get('/state')).body;
    let answer = null;
    env.as(guest).get('/state', { since: String(rev) }).then((value) => { answer = value; });
    let hosts = null;
    env.as(PAUL).get('/state', { since: String(rev) }).then((value) => { hosts = value; });
    await settle();
    let release;
    hold = new Promise((resolve) => { release = resolve; });
    env.engine.events.emit('ready', { pid: 4243 });
    await settle();
    assert.deepEqual([answer, hosts], [null, null], 'woken, and waiting for the engine\'s answer');
    env.invites.end(gid);
    hold = null;
    release();
    await settle();
    assert.deepEqual([answer.status, answer.body], [401, { error: ENDED }]);
    assert.deepEqual([hosts.status, hosts.body.state.groups.map((group) => group.invited)], [200, [false]], 'its host\'s page is shown it');
  });

  test('its invite ended and the engine went, in one moment: a guest that waited is told the invite has ended, at once', async (t) => {
    t.mock.method(winston, 'warn', () => {});
    t.mock.method(winston, 'error', () => {});
    const env = setup();
    const { gid, guest } = await party(env);
    env.engine.tell();
    await settle();
    const { rev } = (await env.as(guest).get('/state')).body;
    let answer = null;
    const waiting = env.as(guest).get('/state', { since: String(rev) });
    waiting.then((value) => { answer = value; });
    await settle();
    const from = env.engine.sent.length;
    env.invites.end(gid);
    env.engine.fails = new WebError('The multiroom engine stopped unexpectedly and is being restarted; try again shortly', 503);
    env.engine.events.emit('exit', { code: 1, signal: null, expected: false });
    await settle();
    // (Asked for the state first, it would have been held back a second, and then told that the engine is away.)
    assert.deepEqual([answer?.status, answer?.body], [401, { error: ENDED }]);
    assert.deepEqual([env.askedSince(from), env.feedTimers.timeouts.size, waiting.res.headers['retry-after']], [[], 0, undefined], 'and the engine is asked nothing for it');
  });

  test('its invite ends while the engine is being asked for the queue: the queue is not shown', async () => {
    let hold = null;
    const env = setup({ request: (cmd, params, ask) => (cmd === 'queue.get' && hold !== null ? hold.then(() => ask(cmd, params)) : ask(cmd, params)) });
    const { gid, guest } = await party(env);
    await env.as(PAUL).post(`/groups/${gid}/queue/add`, { files: ['Music/one.flac'] });
    assert.deepEqual((await env.as(guest).get(`/groups/${gid}/queue`)).body.items.map((item) => item.title), ['one']);
    let release;
    hold = new Promise((resolve) => { release = resolve; });
    let answer = null;
    env.as(guest).get(`/groups/${gid}/queue`).then((value) => { answer = value; });
    let hosts = null;
    env.as(PAUL).get(`/groups/${gid}/queue`).then((value) => { hosts = value; });
    await settle();
    assert.deepEqual([answer, hosts], [null, null]);
    env.invites.end(gid);
    hold = null;
    release();
    await settle();
    assert.deepEqual([answer.status, answer.body], [401, { error: ENDED }]);
    assert.deepEqual([hosts.status, hosts.body.items.map((item) => item.title)], [200, ['one']]);
  });

  test('a group that plays nothing is shown to a guest as playing nothing', async () => {
    // (Who queued a track is taken out of what a guest is shown. Of no track there is nothing to take out.)
    const env = setup();
    const { gid, guest } = await party(env);
    assert.equal((await env.group(PAUL, gid)).current, null);
    assert.equal((await env.as(guest).get('/state')).body.state.groups[0].current, null);
    assert.deepEqual([unsigned(null), unsigned(undefined), unsigned('a track'), unsigned({ id: 'x', by: 'root' })], [null, undefined, 'a track', { id: 'x', by: null }]);
  });
});

describe('multiroom control: for an admin', LIMIT, () => {
  test('the status route says how the engine and the relay are, and how many are waiting', async () => {
    const env = setup();
    const { rev } = (await env.as(PAUL).get('/state')).body;
    const waiting = env.as(PAUL).get('/state', { since: rev });
    await settle();
    // (Who may call it is the admin API's own gate, which every route under /api/v1/admin sits behind.)
    const { status, body } = await call(env.app, 'GET', '/api/v1/admin/multiroom/status', { user: ROOT });
    assert.deepEqual([status, body], [200, { enabled: true, running: true, pid: 4242, relay: { open: 2, byUser: { paul: 2 }, unanswered: 0 }, waiting: 1 }]);
    waiting.res.hangUp();
    await waiting;
    env.enabled = false;
    assert.equal((await call(env.app, 'GET', '/api/v1/admin/multiroom/status', { user: ROOT })).body.enabled, false, 'it answers while multiroom is off too: that is one of the things it says');
  });
});

describe('multiroom control: the server\'s own, over every boot of the app', LIMIT, () => {
  test('each boot has its own routes and its own waiting clients; what counts plays is started once and outlives them all', () => {
    // On the server's real controller, which starts no engine until it is asked something.
    const listening = () => ['engine-event', 'ready', 'exit'].map((name) => controller.events.listenerCount(name));
    const [events, ready, exit] = listening();
    serverStop();   // safe before anything was set up
    const first = fakeApp();
    serverSetup(first);
    assert.equal(first.list().length, 27);
    // The feed hears all three; what counts plays hears the engine's events and its going; and the
    // control itself hears the engine's events, for the groups that are no more (their invites go with them).
    assert.deepEqual(listening(), [events + 3, ready + 1, exit + 2]);
    // A soft reboot: the routes of the old boot go, and the engine is stopped after them. It ends
    // every open play as it goes down, and whoever counts them has to be there still.
    serverStop();
    assert.deepEqual(listening(), [events + 1, ready, exit + 1], 'the feed and the control are gone; what counts plays is not');
    const second = fakeApp();
    serverSetup(second);
    assert.equal(second.list().length, 27);
    assert.deepEqual(listening(), [events + 3, ready + 1, exit + 2], 'and it is not started a second time');
    // A boot that is set up over another takes the other down first.
    serverSetup(fakeApp());
    assert.deepEqual(listening(), [events + 3, ready + 1, exit + 2]);
    serverStop();
    serverStop();
    assert.deepEqual(listening(), [events + 1, ready, exit + 1]);
  });

  test('a boot that finds multiroom switched off ends every invite there is: switching it on again brings none back', () => {
    // (No configuration is loaded in this process, which is multiroom switched off. The invites are
    // the server's own, one list for the life of the process.)
    const lines = [];
    const was = winston.info;
    winston.info = (line) => { lines.push(String(line)); };
    try {
      serverInvites.endAll();
      const one = serverInvites.open('a'.repeat(43), 'paul', 1).invite;
      serverInvites.open('b'.repeat(43), 'anna', 2);
      serverSetup(fakeApp());
      assert.equal(serverInvites.size, 0);
      assert.deepEqual([serverInvites.byId(one.id), serverInvites.byCode(one.code)], [null, null]);
      assert.deepEqual(lines.filter((line) => line.includes('invite')), ['[multiroom] 2 invite(s) ended: multiroom is switched off']);
      // With none to end, nothing is said.
      serverSetup(fakeApp());
      assert.equal(lines.filter((line) => line.includes('invite')).length, 1);
    } finally {
      winston.info = was;
      serverStop();
      serverInvites.endAll();
    }
  });
});
