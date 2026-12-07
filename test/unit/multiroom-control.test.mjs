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
 *     nothing; a remote-control guest, a shared-playlist link, a federation
 *     peer and a request with no account are refused on every route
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
  createControl, visibleState, commands, owns, mayPlace, setup as serverSetup, stop as serverStop,
  PREFIX, API_GENERATION, MAX_GROUPS_PER_ACCOUNT, MAX_ADD_BYTES, ERROR_HOLD_MS,
} from '../../src/api/multiroom-control.js';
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
// nobody's (today's "server audio" flag). There are no such speakers yet: it gives nothing.
const DJ = { id: 4, username: 'dj', admin: false, allow_server_audio: 1, vpaths: ['Music'] };
const GUEST = { ...PAUL, jukebox: true };
const PEER = { username: 'federation:someone', federation: true, vpaths: ['Music'] };
const NOBODY = '0'.repeat(43);   // shaped like a group's id, and never one

const MUSIC = path.resolve('/srv/music');
const UNAVAILABLE = [503, 'The multiroom engine is not available right now; try again shortly'];

/**
 * `feed`: what the feed is made with, on top of the usual. `request`: stands between the routes and the
 * engine, `(cmd, params, ask) => answer`, for a test that has to hold an answer back.
 */
function setup({ feed = {}, request = null } = {}) {
  const engine = inProcessEngine();
  const app = fakeApp();
  const feedTimers = fakeTimers();
  const env = { engine, app, feedTimers, enabled: true, resolved: [] };
  env.control = createControl({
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
      return Promise.resolve({
        items: files.filter(ok).map((file) => ({ file: path.join(MUSIC, file.slice(6)), path: file, title: path.basename(file, '.flac'), artist: null, album: null, durationMs: 60_000, art: null, by: user.username })),
        skipped: files.filter((file) => !ok(file)).map((file) => ({ file, reason: 'not-found' })),
      });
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

  test('a remote-control guest, a shared-playlist link, a federation peer and a request with no account are refused on every route', async () => {
    const env = setup();
    for (const [method, url] of everyRoute(env.app)) {
      assert.deepEqual(await said(call(env.app, method, url, { user: GUEST, body: {} })), [403, 'not available in a jukebox session'], `${method} ${url}`);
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
      assert.equal(mayPlace({ username: 'x', admin: false, allow_server_audio: flag }, speaker), false, 'the server-audio flag places nobody\'s speaker');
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
    assert.equal(first.list().length, 25);
    // The feed hears all three; what counts plays hears the engine's events and its going.
    assert.deepEqual(listening(), [events + 2, ready + 1, exit + 2]);
    // A soft reboot: the routes of the old boot go, and the engine is stopped after them. It ends
    // every open play as it goes down, and whoever counts them has to be there still.
    serverStop();
    assert.deepEqual(listening(), [events + 1, ready, exit + 1], 'the feed is gone; what counts plays is not');
    const second = fakeApp();
    serverSetup(second);
    assert.equal(second.list().length, 25);
    assert.deepEqual(listening(), [events + 2, ready + 1, exit + 2], 'and it is not started a second time');
    // A boot that is set up over another takes the other down first.
    serverSetup(fakeApp());
    assert.deepEqual(listening(), [events + 2, ready + 1, exit + 2]);
    serverStop();
    serverStop();
    assert.deepEqual(listening(), [events + 1, ready, exit + 1]);
  });
});
