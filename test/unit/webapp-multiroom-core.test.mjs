/**
 * webapp/alpha/multiroom-core.js: multiroom as the web app talks to it. The
 * real file, on node, against a server of this test's own (a fetch that
 * answers as the API under /api/v1/multiroom does, long-poll included) and
 * timers that are turned by hand.
 *
 * What is pinned:
 *   - the API: who asks and what, as strict JSON; an answer told apart by
 *     what it is (done, refused with the server's sentence, no answer at
 *     all), and never a rejection;
 *   - the follower: one long-poll at a time, from the revision it was last
 *     given; trouble said once and waited out further and further apart;
 *     an answer that was overtaken on its way is not put over a newer one
 *     (of the long-poll's own, one in a row; a plain ask's never is, so the
 *     state does not go back a step); stop() lets go of the request that
 *     is out;
 *   - the queue mirrored: read a page at a time, read again when it was
 *     edited meanwhile, put into the page's list in place with the song
 *     objects it already had; one drag told as one move;
 *   - a group as a page holds it: the account's own found (and asked for
 *     again while the server is not there), tracks queued in one turn sent
 *     as one request in their order, every request after the one before it,
 *     `start` left to the server and said only until something of a long
 *     add has been queued, a refusal said with the server's sentence, a
 *     track that could not be played said once and shown on its row;
 *   - a seek is a place in a track: it says which, one that arrives when
 *     the group is on another is refused, and nobody is told of that;
 *   - whose login a token is, read from the token (which of this browser's
 *     kept speakers is this account's);
 *   - what the Speakers panel may offer, by the server's own rules.
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { GID, OTHER, settle, fakeTimers, fakeServer, json, refuse } from '../helpers/multiroom-web-fakes.mjs';

const require = createRequire(import.meta.url);
const core = require('../../webapp/alpha/multiroom-core.js');
const jwt = require('jsonwebtoken');

const LIMIT = { timeout: 30_000 };

/** A group as the page holds it, on a server and timers of the test's. */
function boot({ server = fakeServer(), group = 'default', onAdded = undefined } = {}) {
  const timers = fakeTimers();
  const playlist = [];
  const notices = [];
  const added = [];   // what the page was told became of each request to queue tracks
  let changes = 0;
  const shown = [];   // at each change the page was told of: the status of the trouble it could see then, or null
  const api = core.createApi({ fetch: server.fetch, base: () => '', token: () => 'tok' });
  const held = core.createGroup({
    api, timers, clock: timers.clock, group, playlist,
    makeSong: (item) => core.songFromItem(item, { base: '', token: 'tok' }),
    onChange: () => {
      changes += 1;
      shown.push(held.trouble === null ? null : held.trouble.status);
    },
    onNotice: (label, detail) => { notices.push([label.key, label.params || null, detail.error]); },
    onAdded: onAdded === undefined ? (what) => { added.push(what); } : onAdded,
  });
  return {
    server, timers, playlist, notices, added, api, group: held, shown,
    changes: () => changes,
    titles: () => playlist.map((song) => song.metadata.title),
  };
}

/** paul's group with tracks in it, the first of them current, and a page that holds it. */
async function open(names = ['a', 'b', 'c'], overrides = {}, page = {}) {
  const server = fakeServer();
  const g = server.addGroup(overrides);
  server.edit(g, () => {
    g.items.push(...names.map((name) => server.item(`Music/${name}.flac`)));
    g.currentId = g.items.length > 0 ? g.items[0].id : null;
  });
  const c = boot({ server, ...page });
  assert.equal(await c.group.start(), true);
  await settle();
  server.calls.length = 0;
  return { ...c, g };
}

describe('multiroom core: the API', LIMIT, () => {
  const reply = (status, body, headers = {}) => () => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => (Object.hasOwn(headers, name) ? headers[name] : null) },
    json: () => (body === undefined ? Promise.reject(new SyntaxError('Unexpected token < in JSON')) : Promise.resolve(body)),
  });
  function setup({ base = '', token = 'secret' } = {}) {
    const seen = [];
    const answers = [];
    const api = core.createApi({ fetch: (url, init) => new Promise((resolve) => { seen.push([url, init]); resolve(answers.shift()()); }), base: () => base, token: () => token });
    return { api, seen, answers };
  }

  test('a request says who asks and what, as JSON, to the address under the page\'s own', async () => {
    const { api, seen, answers } = setup({ base: '/mstream/' });
    answers.push(reply(200, { fine: true }), reply(200, { rev: 1 }));
    assert.deepEqual(await api.call('POST', '/groups/abc/volume', { volume: 40 }), { ok: true, status: 200, body: { fine: true }, error: null, aborted: false, retryAfterMs: null });
    assert.equal(seen[0][0], '/mstream/api/v1/multiroom/groups/abc/volume');
    // A number goes as a number: the server takes no "40" for one.
    assert.deepEqual(seen[0][1], { method: 'POST', headers: { 'x-access-token': 'secret', 'Content-Type': 'application/json' }, body: '{"volume":40}' });
    // Nothing to say: no body, and no word about one.
    await api.call('GET', '/state');
    assert.deepEqual(seen[1], ['/mstream/api/v1/multiroom/state', { method: 'GET', headers: { 'x-access-token': 'secret' } }]);
    assert.equal(core.PREFIX, 'api/v1/multiroom');
  });

  test('a server with no accounts is asked with no token; a signal goes with the request', async () => {
    const { api, seen, answers } = setup({ token: '' });
    answers.push(reply(200, {}), reply(200, {}));
    await api.call('POST', '/groups/default', {});
    assert.deepEqual(seen[0], ['api/v1/multiroom/groups/default', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }]);
    const controller = new AbortController();
    await api.call('GET', '/state?since=4', undefined, { signal: controller.signal });
    assert.equal(seen[1][1].signal, controller.signal);
  });

  test('an answer is told apart by what it is, and call() never rejects', async () => {
    const { api, answers } = setup();
    const said = (answer) => { answers.push(answer); return api.call('POST', '/x', {}); };
    // Refused, in the server's own words, and when to ask again.
    assert.deepEqual(await said(reply(409, { error: '16 groups are playing already' }, { 'Retry-After': '1' })),
      { ok: false, status: 409, body: { error: '16 groups are playing already' }, error: '16 groups are playing already', aborted: false, retryAfterMs: 1000 });
    // A wait is a number of seconds above none, and a minute at most.
    assert.equal((await said(reply(503, { error: 'x' }, { 'Retry-After': '7' }))).retryAfterMs, 7000);
    assert.equal((await said(reply(503, { error: 'x' }, { 'Retry-After': '86400' }))).retryAfterMs, 60000);
    for (const header of ['0', '-3', 'soon', '']) { assert.equal((await said(reply(503, { error: 'x' }, { 'Retry-After': header }))).retryAfterMs, null, header); }
    // Not JSON (a proxy's error page): the status is what there is.
    assert.deepEqual(await said(reply(502, undefined)), { ok: false, status: 502, body: null, error: null, aborted: false, retryAfterMs: null });
    // An `error` that is no sentence is not shown as one.
    assert.equal((await said(reply(400, { error: { nested: true } }))).error, null);
    assert.equal((await said(reply(400, ['error']))).error, null);
    assert.equal((await said(reply(400, null))).error, null);
    // No answer at all: status 0. Let go of on purpose: `aborted`.
    assert.deepEqual(await said(() => { throw new TypeError('Failed to fetch'); }), { ok: false, status: 0, body: null, error: null, aborted: false, retryAfterMs: null });
    assert.deepEqual(await said(() => { throw Object.assign(new Error('aborted'), { name: 'AbortError' }); }), { ok: false, status: 0, body: null, error: null, aborted: true, retryAfterMs: null });
    // (Something that is no error at all, as a rejection: still an answer, and not one that was let go of.)
    const nothing = null;
    assert.equal((await said(() => { throw nothing; })).aborted, false);
  });
});

describe('multiroom core: the state, followed', LIMIT, () => {
  function setup(server = fakeServer()) {
    const timers = fakeTimers();
    const states = [];
    const trouble = [];
    const api = core.createApi({ fetch: server.fetch, base: () => '', token: () => '' });
    const follower = core.createFollower({
      api, timers, clock: timers.clock,
      onState: (answer, at) => { states.push([answer.rev, at]); },
      onTrouble: (answer) => { trouble.push(answer === null ? null : answer.status); },
    });
    return { server, timers, states, trouble, follower };
  }

  test('asks, is answered when the state has changed, and asks again from there', async () => {
    const c = setup();
    c.server.addGroup();
    assert.equal(c.follower.running, false);
    c.follower.start();
    c.follower.start();
    await settle();
    assert.equal(c.follower.running, true);
    assert.deepEqual(c.states, [[2, 0]]);
    assert.deepEqual(c.server.stateAsks(), ['/state', '/state?since=2'], 'one loop, however often it is started: the second ask waits');
    await c.timers.advance(40);
    c.server.bump();
    await settle();
    assert.deepEqual(c.states, [[2, 0], [3, 40]], 'each state with the page\'s clock as it came');
    assert.deepEqual(c.server.stateAsks(), ['/state', '/state?since=2', '/state?since=3']);
    assert.deepEqual(c.trouble, []);
    c.follower.stop();
  });

  test('a server that is not there is asked again further and further apart, and said once to be back', async () => {
    const c = setup();
    c.follower.start();
    await settle();
    c.server.down = true;
    c.server.bump();   // the request that was out is answered; the next one finds nobody
    await settle();
    assert.deepEqual(c.trouble, [0]);
    assert.equal(c.follower.failures, 1);
    const waits = [];
    for (let i = 0; i < 6; i++) {
      assert.equal(c.timers.pending().length, 1);
      waits.push(c.timers.pending()[0]);
      await c.timers.advance(c.timers.pending()[0]);
    }
    assert.deepEqual(waits, [1000, 2000, 4000, 8000, 15000, 15000]);
    assert.deepEqual(c.trouble, [0, 0, 0, 0, 0, 0, 0], 'every answer that is not a state is told');
    assert.deepEqual([core.ERROR_WAIT_MS, core.ERROR_WAIT_MAX_MS], [1000, 15000]);
    // While it was away it was asked plainly, not "since": a server that is
    // back answers that at once, whether or not anything has changed on it.
    assert.deepEqual(c.server.stateAsks(), ['/state', '/state?since=1', '/state?since=2', '/state', '/state', '/state', '/state', '/state', '/state']);
    c.server.down = false;
    await c.timers.advance(15000);
    assert.deepEqual(c.trouble.slice(-1), [null], 'nothing changed on the server meanwhile, and it is known to be back all the same');
    assert.equal(c.follower.failures, 0);
    assert.deepEqual(c.server.stateAsks().slice(-2), ['/state', '/state?since=2'], 'and from there it waits for a change again');
    c.server.bump();
    await settle();
    assert.deepEqual(c.trouble.filter((entry) => entry === null).length, 1, 'said once to be back, and not again with every state');
    assert.deepEqual(c.timers.pending(), []);
    c.follower.stop();
  });

  test('the server\'s own wait is kept when it is the longer; an answer that is no state is trouble as well', async () => {
    const c = setup();
    c.server.plan.push((call) => (call.path === '/state' ? refuse(503, 'The multiroom engine is not available right now; try again shortly', { 'Retry-After': '7' }) : undefined));
    c.follower.start();
    await settle();
    assert.deepEqual([c.trouble, c.timers.pending()], [[503], [7000]]);
    // Fine by its status, and not a state: nothing is made of it.
    for (const body of [null, [], { rev: '5', state: { groups: [], speakers: [] } }, { rev: 5 }, { rev: 5, state: null }, { rev: 5, state: { groups: [] } }, { rev: 5, state: { groups: {}, speakers: [] } }]) {
      c.server.plan.push((call) => (call.path === '/state' ? json(200, body) : undefined));
    }
    for (let i = 0; i < 7; i++) { await c.timers.advance(c.timers.pending()[0]); }
    assert.deepEqual(c.trouble, [503, 200, 200, 200, 200, 200, 200, 200]);
    assert.deepEqual(c.states, []);
    await c.timers.advance(c.timers.pending()[0]);
    assert.deepEqual([c.states.length, c.trouble.at(-1)], [1, null]);
    c.follower.stop();
  });

  test('an answer that was overtaken on its way is not put over a newer one', async () => {
    const c = setup();
    c.server.addGroup();
    let release;
    // The long-poll that is out will be answered late, with what was true before.
    c.server.plan.push((call) => (call.path === '/state' && call.query.since !== undefined
      ? new Promise((resolve) => { release = () => resolve(json(200, { rev: 2, now: c.server.now, state: c.server.snapshot() })); }) : undefined));
    c.follower.start();
    await settle();
    assert.deepEqual(c.states.map(([rev]) => rev), [2]);
    c.server.now += 500;
    c.server.bump();
    const asked = await c.follower.refresh();
    assert.equal(asked.body.rev, 3);
    assert.deepEqual(c.states.map(([rev]) => rev), [2, 3], 'asked for plainly, the state is taken as it comes');
    c.server.now -= 400;   // (the late answer's clock: after the first state's, before the newest)
    release();
    await settle();
    assert.deepEqual(c.states.map(([rev]) => rev), [2, 3], 'the older answer is dropped');
    assert.deepEqual(c.trouble, [], 'and is no trouble');
    assert.equal(c.server.stateAsks().at(-1), '/state?since=3', 'the next ask is from the newest revision taken');
    c.follower.stop();
  });

  test('a server whose clock was set back is not asked over and over: one answer is passed over, the next is taken', async () => {
    const c = setup();
    c.server.addGroup();
    c.follower.start();
    await settle();
    assert.deepEqual(c.states.map(([rev]) => rev), [2]);
    // NTP corrects a clock that ran fast, by an hour (or the server came back with a corrected one).
    // Every answer from now on says an earlier time than the last one that was taken. With each of
    // them passed over as "overtaken", the loop asked again at once, thousands of times a second,
    // for as long as the clock took to catch up.
    c.server.now -= 3_600_000;
    c.server.bump();
    await settle();
    assert.deepEqual(c.states.map(([rev]) => rev), [2, 3], 'the state after the step is taken');
    assert.deepEqual(c.server.stateAsks(), ['/state', '/state?since=2', '/state?since=2', '/state?since=3'], 'one answer passed over, one more ask, and then it waits');
    assert.equal(c.server.held.length, 1, 'on the server, for the next change');
    // And it goes on by the new clock.
    c.server.bump();
    await settle();
    assert.deepEqual(c.states.map(([rev]) => rev), [2, 3, 4]);
    assert.equal(c.server.stateAsks().length, 5);
    assert.deepEqual(c.trouble, []);
    c.follower.stop();
  });

  test('two plain asks that come back in the wrong order, and the long-poll behind them: the state never goes back a step', async () => {
    // A key that is held down, or two commands in quick succession: each asks for the state plainly
    // when it is done, and the answers need not come back in the order they were made.
    const c = setup();
    c.server.addGroup();
    const t0 = c.server.now;
    const answerAt = (now, rev) => json(200, { rev, now, state: c.server.snapshot() });
    /** An answer this test gives when it chooses. */
    const later = () => {
      let give;
      const answer = new Promise((resolve) => { give = resolve; });
      return { answer, give };
    };
    const [poll, one, two] = [later(), later(), later()];
    const plain = (call) => call.path === '/state' && call.query.since === undefined;
    // The long-poll that is out will be answered late.
    c.server.plan.push((call) => (call.path === '/state' && call.query.since !== undefined ? poll.answer : undefined));
    c.follower.start();
    await settle();
    assert.deepEqual(c.states.map(([rev]) => rev), [2]);
    c.server.plan.push((call) => (plain(call) ? one.answer : undefined), (call) => (plain(call) ? two.answer : undefined));
    const first = c.follower.refresh();
    const second = c.follower.refresh();
    await settle();
    // The second one's answer comes back first: it is the newest there is.
    two.give(answerAt(t0 + 300, 5));
    await second;
    assert.deepEqual(c.states.map(([rev]) => rev), [2, 5]);
    // Then the first one's, which is older: dropped.
    one.give(answerAt(t0 + 100, 3));
    await first;
    assert.deepEqual(c.states.map(([rev]) => rev), [2, 5], 'a plain answer that was overtaken is not taken');
    // And then the long-poll's, sent between the two: older than what the page shows. It is the
    // first of the loop's own to be overtaken, and is dropped as well. (When any overtaken answer
    // used up the one pass, this one was taken, and the page went back a step.)
    c.server.now = t0 + 400;
    c.server.rev = 5;
    poll.give(answerAt(t0 + 200, 4));
    await settle();
    assert.deepEqual(c.states.map(([rev]) => rev), [2, 5], 'the state the page has is still the newest');
    assert.equal(c.server.stateAsks().at(-1), '/state?since=5', 'and the loop goes on from there');
    assert.equal(c.server.held.length, 1, 'waiting for the next change');
    // One more straggler, a plain one, right behind the loop's: the pass that the loop's next
    // answer has is the loop's, and a plain answer does not use it.
    c.server.plan.push((call) => (plain(call) ? answerAt(t0 + 250, 4) : undefined));
    await c.follower.refresh();
    assert.deepEqual(c.states.map(([rev]) => rev), [2, 5]);
    assert.deepEqual(c.trouble, []);
    // The pass is for the answer right after one that was passed over, and is used up by an answer
    // that is taken: a straggler of the loop's own, later on, is passed over like the first.
    const late = later();
    c.server.now = t0 + 600;
    c.server.bump();
    await settle();
    assert.deepEqual(c.states.map(([rev]) => rev), [2, 5, 6], 'the next change is taken, in its turn');
    c.server.held.length = 0;
    await c.follower.stop();
    c.server.plan.push((call) => (call.path === '/state' ? late.answer : undefined));
    c.follower.start();
    await settle();
    c.server.now = t0 + 700;
    late.give(answerAt(t0 + 550, 7));
    await settle();
    assert.deepEqual(c.states.map(([rev]) => rev), [2, 5, 6], 'older than what the page has: passed over');
    // A plain answer never gets the pass that the loop's second one does: after a clock that was set
    // back, it is the loop that finds its way (the test above), and a plain ask is dropped until then.
    const d = setup();
    d.server.addGroup();
    d.follower.start();
    await settle();
    d.server.now -= 3_600_000;
    d.server.rev += 1;   // (changed, and nobody told: the long-poll still waits)
    await d.follower.refresh();
    await d.follower.refresh();
    await d.follower.refresh();
    assert.deepEqual(d.states.map(([rev]) => rev), [2], 'three plain answers by the earlier clock: none is taken');
    d.server.bump();
    await settle();
    assert.deepEqual(d.states.map(([rev]) => rev).slice(1).length, 1, 'the loop takes its second, as before');
    c.follower.stop();
    d.follower.stop();
  });

  test('a mistake in what is done with a state does not end the following of it', async () => {
    const logged = [];
    const realError = console.error;
    console.error = (...args) => { logged.push(args); };
    try {
      const server = fakeServer();
      server.addGroup();
      const timers = fakeTimers();
      const api = core.createApi({ fetch: server.fetch, base: () => '', token: () => '' });
      let seen = 0;
      let troubles = 0;
      // (One exception out of either used to end the loop for good, with `running` still true: the
      // page stood still on its last state, and nothing said so.)
      const follower = core.createFollower({
        api, timers, clock: timers.clock,
        onState: () => { seen += 1; throw new Error('the page broke'); },
        onTrouble: () => { troubles += 1; throw new Error('and so did this'); },
      });
      follower.start();
      await settle();
      server.bump();
      await settle();
      server.bump();
      await settle();
      assert.deepEqual([seen, follower.running, server.held.length], [3, true, 1]);
      assert.equal((await follower.refresh()).ok, true, 'a state asked for plainly is answered, not thrown');
      assert.equal(seen, 4);
      server.down = true;
      server.bump();
      await settle();
      assert.deepEqual([seen, troubles], [5, 1]);
      server.down = false;
      await timers.advance(1000);
      assert.deepEqual([seen, troubles, follower.running, follower.failures], [6, 2, true, 0]);
      assert.equal(logged.length, 8);
      assert.ok(logged.every((args) => args[0] === 'multiroom: a listener threw' && args[1] instanceof Error));
      follower.stop();
    } finally {
      console.error = realError;
    }
  });

  test('stop() lets go of the request that is out, and of the wait after a failure; nothing is taken after it', async () => {
    const c = setup();
    c.follower.start();
    await settle();
    assert.equal(c.server.held.length, 1);
    c.follower.stop();
    await settle();
    assert.equal(c.follower.running, false);
    assert.equal(c.server.held.length, 0, 'the long-poll was aborted, not left to run out');
    const asks = c.server.stateAsks().length;
    c.server.bump();
    await settle();
    assert.equal(c.server.stateAsks().length, asks);
    // A state asked for plainly after it is answered, and not taken.
    assert.equal((await c.follower.refresh()).ok, true);
    assert.deepEqual(c.states.length, 1);
    assert.deepEqual(c.trouble, [], 'being let go of is not trouble');

    // In the wait after a failure: the timer is taken back, and nothing more is asked.
    const d = setup();
    d.server.down = true;
    d.follower.start();
    await settle();
    assert.deepEqual(d.timers.pending(), [1000]);
    d.follower.stop();
    await settle();
    assert.deepEqual(d.timers.pending(), []);
    await d.timers.advance(60000);
    assert.equal(d.server.stateAsks().length, 1);
    // Started again, it asks from where it was.
    d.server.down = false;
    d.follower.start();
    await settle();
    assert.equal(d.states.length, 1);
    d.follower.stop();

    // Stopped and started again in one breath, while its request is out (a panel that is closed and opened):
    // the loop that was is over when its request comes back, and one loop goes on, not two.
    const e = setup();
    e.follower.start();
    await settle();
    assert.equal(e.server.held.length, 1);
    e.follower.stop();
    e.follower.start();
    await settle();
    assert.equal(e.server.held.length, 1, 'one long-poll waits on the server');
    const before = e.server.stateAsks().length;
    e.server.bump();
    await settle();
    assert.deepEqual([e.server.stateAsks().length - before, e.server.held.length], [1, 1], 'and a change is asked after once');
    assert.equal(e.states.length, 2, 'the state it had, and the change: each once');
    e.follower.stop();
  });
});

describe('multiroom core: where a group is in its track', () => {
  test('a playing group has moved on since its state was taken; one at rest has not', () => {
    const answer = { now: 10_300, state: { at: 10_000 } };
    const group = (state, extra = {}) => ({ state, positionMs: 60_000, current: { durationMs: 180_000 }, ...extra });
    assert.equal(core.positionMs(group('paused'), answer, 500, 9000), 60_000);
    assert.equal(core.positionMs(group('stopped'), answer, 500, 9000), 60_000);
    // By what the server's clock says passed before it answered (300), and by what this page's says since (700).
    assert.equal(core.positionMs(group('playing'), answer, 500, 1200), 61_000);
    assert.equal(core.positionMs(group('playing'), answer, 500, 500), 60_300);
    // Clocks that disagree do not move it backwards.
    assert.equal(core.positionMs(group('playing'), { now: 9_000, state: { at: 10_000 } }, 500, 400), 60_000);
    // Never past the end of the track; a track of unknown length has no end to stop at.
    assert.equal(core.positionMs(group('playing'), answer, 0, 10_000_000), 180_000);
    assert.equal(core.positionMs(group('playing', { current: { durationMs: null } }), answer, 0, 1_000_000), 1_060_300);
    assert.equal(core.positionMs(group('playing', { current: null }), answer, 0, 1000), 61_300);
    assert.equal(core.positionMs(group('playing', { positionMs: undefined }), answer, 0, 0), 300);
    assert.equal(core.positionMs(null, answer, 0, 1000), 0);
    assert.equal(core.positionMs(group('playing'), null, 0, 1000), 60_000);
  });
});

describe('multiroom core: the queue, read and mirrored', LIMIT, () => {
  function withQueue(count) {
    const server = fakeServer();
    const g = server.addGroup();
    for (let i = 0; i < count; i++) { g.items.push(server.item(`Music/${i}.flac`)); }
    const api = core.createApi({ fetch: server.fetch, base: () => '', token: () => '' });
    return { server, g, api };
  }
  const pages = (server) => server.calls.map((call) => `${call.query.from}+${call.query.limit}`);

  test('read a page at a time, to the end', async () => {
    const { server, g, api } = withQueue(1203);
    g.currentId = g.items[7].id;
    Object.assign(g, { repeat: 'all', shuffle: true });
    const read = await core.fetchQueue(api, GID);
    assert.deepEqual([read.ok, read.rev, read.items.length, read.current, read.repeat, read.shuffle], [true, g.queueRev, 1203, g.items[7].id, 'all', true]);
    assert.deepEqual(read.items.map((item) => item.id), g.items.map((item) => item.id));
    assert.deepEqual(pages(server), ['0+500', '500+500', '1000+500']);
    assert.equal(core.QUEUE_PAGE, 500);

    const empty = withQueue(0);
    const none = await core.fetchQueue(empty.api, GID);
    assert.deepEqual([none.ok, none.items, none.current], [true, [], null]);
    assert.equal(empty.server.calls.length, 1);
    const exact = withQueue(500);
    assert.equal((await core.fetchQueue(exact.api, GID)).items.length, 500);
    assert.equal(exact.server.calls.length, 1, 'a queue of exactly one page is one request');
  });

  test('edited between two pages, it is read again from the start, and given up after four tries', async () => {
    const { server, g, api } = withQueue(700);
    let edits = 1;
    server.gate = (call) => {
      if (call.query.from === '500' && edits > 0) {
        edits -= 1;
        server.edit(g, () => { g.items.unshift(server.item('Music/new.flac')); });
      }
    };
    const read = await core.fetchQueue(api, GID);
    assert.deepEqual([read.ok, read.rev, read.items.length, read.items[0].title], [true, g.queueRev, 701, 'new']);
    assert.deepEqual(pages(server), ['0+500', '500+500', '0+500', '500+500'], 'what was read of the older queue is thrown away');

    // A queue that will not hold still: not read for ever.
    server.calls.length = 0;
    edits = Infinity;
    assert.deepEqual(await core.fetchQueue(api, GID), { ok: false, answer: null });
    assert.equal(server.calls.length, 8);
  });

  test('a page that is no page ends the read with that answer; a page that says nothing ends it too', async () => {
    const { server, api } = withQueue(700);
    server.plan.push((call) => (call.query.from === '500' ? refuse(503, 'try again shortly') : undefined));
    const read = await core.fetchQueue(api, GID);
    assert.deepEqual([read.ok, read.answer.status, read.answer.error], [false, 503, 'try again shortly']);
    for (const body of [null, {}, { items: 'none' }]) {
      server.plan.push(() => json(200, body));
      assert.equal((await core.fetchQueue(api, GID)).ok, false);
    }
    assert.deepEqual((await core.fetchQueue(api, 'x'.repeat(43))).answer.status, 404);
    // (A size the items never reach: an empty page ends it, so it cannot go round for ever.)
    server.plan.push(() => json(200, { rev: 9, size: 10, current: null, repeat: 'off', shuffle: false, items: [] }));
    assert.deepEqual((await core.fetchQueue(api, GID)).items, []);
  });

  test('a library path as the web app keeps it, and as the server takes it', () => {
    assert.equal(core.escapePath('Music/100% #1?.flac'), 'Music/100%25 %231%3F.flac');
    assert.equal(core.escapePath('Music/plain name.flac'), 'Music/plain name.flac');
    assert.equal(core.pathOfSong({ rawFilePath: 'Music/100% #1?.flac', filepath: 'Music/100%25 %231%3F.flac' }), 'Music/100% #1?.flac');
    assert.equal(core.pathOfSong({ rawFilePath: '/Music/a.flac' }), 'Music/a.flac', 'the file browser\'s paths start with a slash; the server\'s do not');
    assert.equal(core.pathOfSong({ rawFilePath: '//Music/a.flac' }), '/Music/a.flac', 'one slash, not every one');
    assert.equal(core.pathOfSong({ filepath: 'Music/b.flac' }), 'Music/b.flac');
    for (const nothing of [null, undefined, {}, { rawFilePath: '' }, { rawFilePath: 7 }, { filepath: '' }]) { assert.equal(core.pathOfSong(nothing), null); }
  });

  test('a queue item of the server\'s as a song of the web app\'s list', () => {
    const item = { id: 'item-1', path: 'Music/100% #1?.flac', title: 'One', artist: 'Someone', album: 'Something', durationMs: 61000, art: 'abc.jpg', by: 'anna' };
    assert.deepEqual(core.songFromItem(item, { base: '/mstream/', token: 'tok' }), {
      url: '/mstream/media/Music/100%25 %231%3F.flac?token=tok',
      rawFilePath: 'Music/100% #1?.flac',
      filepath: 'Music/100%25 %231%3F.flac',
      metadata: { title: 'One', artist: 'Someone', album: 'Something', 'album-art': 'abc.jpg' },
      authToken: 'tok',
      error: false,
      groupItem: 'item-1',
      queuedBy: 'anna',
      durationMs: 61000,
    });
    const bare = core.songFromItem({ id: 'item-2', path: 'Music/x.flac', title: null, artist: null, album: null, durationMs: null, art: null, by: null }, { base: '', token: '' });
    assert.deepEqual([bare.url, bare.metadata, bare.queuedBy, bare.durationMs], ['media/Music/x.flac?', { title: null, artist: null, album: null, 'album-art': null }, null, null]);
  });

  test('the page\'s list is made the server\'s in place, and a song that is already there is kept as the object it is', () => {
    const make = (item) => ({ groupItem: item.id, made: true });
    const a = { groupItem: 'a', looked: 'up' };
    const b = { groupItem: 'b' };
    const stray = { url: 'something of the page\'s own' };
    const playlist = [a, stray, b];
    const same = playlist;
    assert.deepEqual(core.reconcile(playlist, [{ id: 'c' }, { id: 'b' }, { id: 'a' }], make), ['c', 'b', 'a']);
    assert.equal(playlist, same);
    assert.deepEqual(playlist, [{ groupItem: 'c', made: true }, b, a]);
    assert.equal(playlist[1], b);
    assert.equal(playlist[2], a, 'what the page looked up about it since is still on it');
    assert.deepEqual(core.reconcile(playlist, [], make), []);
    assert.deepEqual(playlist, []);
    // (One splice: a list that Vue watches is told once.)
    let splices = 0;
    const watched = [a];
    watched.splice = function (...args) { splices += 1; return Array.prototype.splice.apply(this, args); };
    core.reconcile(watched, [{ id: 'x' }, { id: 'a' }, { id: 'y' }], make);
    assert.equal(splices, 1);
  });

  test('what one drag did to the list is one move; anything else is not', () => {
    const ids = ['a', 'b', 'c', 'd', 'e'];
    assert.equal(core.movedItem(ids, ['a', 'b', 'c', 'd', 'e']), null);
    assert.equal(core.movedItem([], []), null);
    assert.deepEqual(core.movedItem(ids, ['a', 'e', 'b', 'c', 'd']), { id: 'e', to: 1 }, 'it came up');
    assert.deepEqual(core.movedItem(ids, ['b', 'c', 'd', 'a', 'e']), { id: 'a', to: 3 }, 'it went down');
    assert.deepEqual(core.movedItem(ids, ['e', 'a', 'b', 'c', 'd']), { id: 'e', to: 0 });
    assert.deepEqual(core.movedItem(ids, ['b', 'c', 'd', 'e', 'a']), { id: 'a', to: 4 });
    for (const not of [['b', 'a', 'c', 'e', 'd'], ['e', 'd', 'c', 'b', 'a'], ['c', 'b', 'a', 'd', 'e'], ['a', 'b', 'c', 'd'], ['a', 'b', 'c', 'd', 'x'], ['a', 'b', 'c', 'd', 'e', 'f']]) {
      assert.equal(core.movedItem(ids, not), undefined, not.join(''));
    }
    // Every single move of every list up to seven long: told, and told so that
    // doing it to the server's order gives the page's.
    const apply = (order, move) => {
      const next = order.filter((id) => id !== move.id);
      next.splice(move.to, 0, move.id);
      return next;
    };
    let checked = 0;
    for (let length = 2; length <= 7; length++) {
      const server = Array.from({ length }, (_unused, i) => `id-${i}`);
      for (let from = 0; from < length; from++) {
        for (let to = 0; to < length; to++) {
          if (from === to) { continue; }
          const local = apply(server, { id: server[from], to });
          const move = core.movedItem(server, local);
          assert.ok(move, `${length}: ${from} to ${to}`);
          assert.deepEqual(apply(server, move), local, `${length}: ${from} to ${to}`);
          checked += 1;
        }
      }
    }
    assert.equal(checked, 2 + 6 + 12 + 20 + 30 + 42);
  });
});

describe('multiroom core: one value that changes fast', LIMIT, () => {
  test('one request at a time, the last value after it, and not more often than it says', async () => {
    const timers = fakeTimers();
    const sent = [];
    const answer = [];
    const latest = core.createLatest({ send: (value) => { sent.push(value); return new Promise((resolve) => { answer.push(resolve); }); }, timers, everyMs: 100 });
    let idle = 0;
    await latest.idle;
    latest.set(1);
    latest.set(2);
    latest.set(3);
    latest.idle.then(() => { idle += 1; });
    await settle();
    assert.deepEqual(sent, [1], 'the first goes at once');
    answer.shift()();
    await settle();
    assert.deepEqual(sent, [1], 'the next waits its time');
    await timers.advance(99);
    assert.deepEqual(sent, [1]);
    await timers.advance(1);
    assert.deepEqual(sent, [1, 3], 'of what was set meanwhile only the last goes');
    latest.set(4);
    answer.shift()();
    await timers.advance(100);
    assert.deepEqual(sent, [1, 3, 4]);
    assert.equal(idle, 0);
    answer.shift()();
    await timers.advance(100);
    assert.equal(idle, 1, 'idle when nothing waits and nothing is on its way');
    assert.equal(core.VOLUME_EVERY_MS, 120);
  });

  test('a send that fails does not stop the ones after it', async () => {
    const timers = fakeTimers();
    const sent = [];
    const latest = core.createLatest({
      send: (value) => {
        sent.push(value);
        if (value === 1) { throw new Error('sync'); }
        return value === 2 ? Promise.reject(new Error('async')) : Promise.resolve();
      },
      timers,
    });
    latest.set(1);
    await timers.advance(120);
    latest.set(2);
    await timers.advance(120);
    latest.set(3);
    await timers.advance(120);
    assert.deepEqual(sent, [1, 2, 3]);
    await latest.idle;
  });
});

describe('multiroom core: a group, as the page that plays it holds it', LIMIT, () => {
  test('the account\'s own group is found, followed, and its queue is in the page\'s list', async () => {
    const server = fakeServer();
    const g = server.addGroup();
    server.edit(g, () => {
      g.items.push(server.item('Music/a.flac'), server.item('Music/b.flac'));
      g.currentId = g.items[1].id;
    });
    const c = boot({ server });
    const list = c.playlist;
    assert.deepEqual([c.group.id, c.group.group, c.group.current, c.group.state, c.group.gone, c.group.trouble], [null, null, -1, null, false, null]);
    const started = c.group.start();
    assert.equal(c.group.start(), started, 'started once: asked again, it is the same start');
    assert.equal(await started, true);
    await settle();
    assert.equal(c.group.id, GID);
    assert.deepEqual(server.sent(), ['POST /groups/default', `GET /groups/${GID}/queue`]);
    assert.deepEqual(c.titles(), ['a', 'b']);
    assert.equal(c.playlist, list, 'the list the page gave is the list that is filled');
    assert.deepEqual([c.group.current, c.group.gone, c.group.group.name, c.group.state.rev], [1, false, 'paul', server.rev]);
    assert.ok(c.changes() >= 2, 'the page is told of the state and of the queue');
    assert.deepEqual(c.notices, []);
    // A subscriber is told as the page is, until it lets go.
    let told = 0;
    const off = c.group.subscribe(() => { told += 1; });
    server.bump();
    await settle();
    assert.equal(told, 1);
    off();
    server.bump();
    await settle();
    assert.equal(told, 1);
    c.group.stop();
  });

  test('a group that is named is not asked for; it is followed as it is', async () => {
    const server = fakeServer();
    server.addGroup({ id: OTHER, name: 'Kitchen', kind: 'user' });
    const c = boot({ server, group: OTHER });
    assert.equal(c.group.id, OTHER);
    assert.equal(await c.group.start(), true);
    await settle();
    assert.deepEqual(server.sent(), [`GET /groups/${OTHER}/queue`]);
    assert.equal(c.group.group.name, 'Kitchen');
    c.group.stop();
  });

  test('edited by another page, the queue is read again, and the songs that were there are the same objects', async () => {
    const c = await open(['a', 'b']);
    const [a, b] = c.playlist;
    a.metadata.year = 1999;   // what this page looked up about it
    c.server.edit(c.g, () => {
      c.g.items.push(c.server.item('Music/c.flac'));
      c.g.items.reverse();
    });
    await settle();
    assert.deepEqual(c.titles(), ['c', 'b', 'a']);
    assert.deepEqual([c.playlist[1], c.playlist[2]], [b, a]);
    assert.equal(c.playlist[2].metadata.year, 1999);
    assert.equal(c.group.current, 2, 'the track it is on is found where it now is');
    assert.deepEqual(c.server.sent(), [`GET /groups/${GID}/queue`], 'one read for one edit');
    // A state that leaves the queue as it was reads nothing.
    c.server.calls.length = 0;
    c.g.positionMs = 5000;
    c.server.bump();
    await settle();
    assert.deepEqual(c.server.sent(), []);
    c.group.stop();
  });

  test('edited again while it was being read, it is read once more', async () => {
    const c = await open(['a']);
    const stale = json(200, { rev: c.g.queueRev + 1, size: 2, from: 0, current: c.g.currentId, repeat: 'off', shuffle: false, items: [...c.g.items, c.server.item('Music/b.flac')] });
    let release;
    c.server.plan.push((call) => (call.path.endsWith('/queue') ? new Promise((resolve) => { release = () => resolve(stale); }) : undefined));
    c.server.edit(c.g, () => { c.g.items.push(c.server.item('Music/b.flac')); });
    await settle();
    assert.equal(typeof release, 'function', 'the read is on its way');
    c.server.edit(c.g, () => { c.g.items.push(c.server.item('Music/c.flac')); });
    await settle();
    assert.deepEqual(c.titles(), ['a'], 'nothing is shown of a read that has not come back');
    release();
    await settle();
    assert.deepEqual(c.titles(), ['a', 'b', 'c']);
    assert.equal(c.server.sent().filter((line) => line.endsWith('/queue')).length, 2, 'the state had said so already, and nothing else would');
    c.group.stop();
  });

  test('tracks queued in one turn of the page leave as one request, in their order; `start` is left to the server', async () => {
    const c = await open([]);
    c.group.add('Music/a.flac', { start: true });
    c.group.add('Music/b.flac', { start: true });
    c.group.add('Music/c.flac');
    assert.deepEqual(c.server.sent(), [], 'nothing leaves until the turn is over');
    await c.timers.advance(0);
    assert.deepEqual(c.server.bodies('/queue/add'), [{ files: ['Music/a.flac', 'Music/b.flac', 'Music/c.flac'], start: true }]);
    assert.deepEqual(c.titles(), ['a', 'b', 'c']);
    assert.deepEqual([c.g.state, c.group.group.state, c.group.current], ['playing', 'playing', 0], 'into an empty queue the first starts, because the server says so');
    // Added without it (the web app's "do not start"): nothing is said of starting.
    c.server.calls.length = 0;
    c.group.add('Music/d.flac');
    await c.timers.advance(0);
    assert.deepEqual(c.server.bodies('/queue/add'), [{ files: ['Music/d.flac'] }]);
    // More than a request takes: lots of a thousand. `start` is said until something of the add has
    // been queued, which here is the first lot; the rest is a plain add.
    c.server.calls.length = 0;
    for (let i = 0; i < 2300; i++) { c.group.add(`Music/many-${i}.flac`, { start: true }); }
    await c.timers.advance(0);
    const lots = c.server.bodies('/queue/add');
    assert.deepEqual(lots.map((body) => [body.files.length, body.start, body.files[0]]), [[1000, true, 'Music/many-0.flac'], [1000, undefined, 'Music/many-1000.flac'], [300, undefined, 'Music/many-2000.flac']]);
    assert.equal(core.ADD_AT_ONCE, 1000);
    assert.equal(c.playlist.length, 2304);
    assert.equal(c.group.current, 0, 'what plays was not interrupted by any of them');
    assert.deepEqual(c.notices, []);
    c.group.stop();

    // A first lot of which nothing could be queued leaves the queue empty: the next lot is the one that
    // starts it. (With `start` on the first lot only, the queue filled up and stayed silent.)
    const d = await open([]);
    for (let i = 0; i < 1000; i++) { d.group.add(`missing/${i}.flac`, { start: true }); }
    for (let i = 0; i < 1000; i++) { d.group.add(i === 0 ? 'Music/real.flac' : `Music/more-${i}.flac`, { start: true }); }
    d.group.add('Music/last.flac', { start: true });
    await d.timers.advance(0);
    assert.deepEqual(d.server.bodies('/queue/add').map((body) => [body.files.length, body.start]), [[1000, true], [1000, true], [1, undefined]]);
    assert.deepEqual([d.g.state, d.titles().length, d.titles()[0], d.group.current], ['playing', 1001, 'real', 0]);
    assert.deepEqual(d.notices, [['speakers.noticeSkipped', { n: 1000 }, null]]);
    d.group.stop();

    // The same when the first lot was refused whole, or never answered.
    for (const fail of [() => refuse(503, 'try again shortly'), () => { throw new TypeError('Failed to fetch'); }]) {
      const e = await open([]);
      let first = true;
      e.server.plan.push((call) => {
        if (!call.path.endsWith('/queue/add') || !first) { return undefined; }
        first = false;
        return fail();
      });
      for (let i = 0; i < 1001; i++) { e.group.add(`Music/x-${i}.flac`, { start: true }); }
      await e.timers.advance(0);
      assert.deepEqual(e.server.bodies('/queue/add').map((body) => [body.files.length, body.start]), [[1000, true], [1, true]]);
      assert.deepEqual([e.g.state, e.titles()], ['playing', ['x-1000']]);
      e.group.stop();
    }
  });

  test('a queue that is cleared while a long add is on its way does not start to play again with the lot that follows', async () => {
    // 2,300 tracks into an empty queue: the first lot starts it. Somebody (another page) then stops
    // the music and clears the queue, on purpose, while the second lot is still on its way.
    const c = await open([]);
    let lot = 0;
    c.server.gate = (call) => {
      if (!call.path.endsWith('/queue/add')) { return undefined; }
      lot += 1;
      if (lot === 2) { Object.assign(c.g, { items: [], currentId: null, state: 'stopped', positionMs: 0, queueRev: c.g.queueRev + 1 }); }
      return undefined;
    };
    for (let i = 0; i < 2300; i++) { c.group.add(`Music/many-${i}.flac`, { start: true }); }
    await c.timers.advance(0);
    assert.deepEqual(c.server.bodies('/queue/add').map((body) => [body.files.length, body.start]), [[1000, true], [1000, undefined], [300, undefined]]);
    assert.equal(c.g.state, 'stopped', 'what came after the clear is queued, and is silent');
    assert.equal(c.g.items.length, 1300);
    c.group.stop();
  });

  test('a track with a place of its own, or one to play, goes at once, after what was queued before it', async () => {
    const c = await open(['a', 'b']);
    c.group.add('Music/x.flac');
    c.group.add('Music/next.flac', { at: 'next' });
    c.group.add('Music/now.flac', { at: 0, play: true });
    c.group.add('Music/y.flac', { play: true, start: true });
    await settle();
    assert.deepEqual(c.server.bodies('/queue/add'), [
      { files: ['Music/x.flac'] },
      { files: ['Music/next.flac'], at: 'next' },
      { files: ['Music/now.flac'], at: 0, play: true },
      { files: ['Music/y.flac'], play: true },
    ], 'in the order they were asked for; `play` needs no `start`');
    await c.timers.advance(0);
    assert.equal(c.server.bodies('/queue/add').length, 4, 'what the turn\'s end finds already sent is not sent again');
    assert.deepEqual(c.titles(), ['now', 'a', 'next', 'b', 'x', 'y']);
    c.group.stop();
  });

  test('whatever is asked for after a track was queued is sent after it, and what was asked before, before', async () => {
    const c = await open(['a']);
    c.group.add('Music/b.flac');
    c.group.clear();
    c.group.add('Music/c.flac', { start: true });
    c.group.next();
    await c.timers.advance(0);
    assert.deepEqual(c.server.sent().filter((line) => line.startsWith('POST')), [
      `POST /groups/${GID}/queue/add`, `POST /groups/${GID}/queue/clear`, `POST /groups/${GID}/queue/add`, `POST /groups/${GID}/next`,
    ]);
    assert.deepEqual(c.server.bodies('/queue/add'), [{ files: ['Music/b.flac'] }, { files: ['Music/c.flac'], start: true }]);
    assert.deepEqual(c.titles(), ['c']);
    assert.equal(c.g.state, 'playing', 'cleared and then queued to with `start`: it plays');
    c.group.stop();
  });

  test('a request waits for the one before it', async () => {
    const c = await open(['a', 'b']);
    let release;
    c.server.gate = (call) => (call.path.endsWith('/next') ? new Promise((resolve) => { release = resolve; }) : undefined);
    const first = c.group.next();
    const second = c.group.pause();
    await settle();
    assert.deepEqual(c.server.sent(), [`POST /groups/${GID}/next`], 'the second is not sent while the first is out');
    release();
    assert.equal((await first).ok, true);
    assert.equal((await second).ok, true);
    assert.deepEqual(c.server.sent(), [`POST /groups/${GID}/next`, `POST /groups/${GID}/pause`]);
    await c.group.settled();
    c.group.stop();
  });

  test('tracks that could not be queued are counted to the user', async () => {
    const c = await open([]);
    c.group.add('missing/x.flac');
    c.group.add('Music/a.flac');
    c.group.add('missing/y.flac');
    await c.timers.advance(0);
    assert.deepEqual(c.notices, [['speakers.noticeSkipped', { n: 2 }, null]]);
    assert.deepEqual(c.titles(), ['a']);
    // None of them could: said the same way, and nothing else is.
    c.group.add('missing/z.flac');
    await c.timers.advance(0);
    assert.deepEqual(c.notices.slice(1), [['speakers.noticeSkipped', { n: 1 }, null]]);
    c.group.stop();
  });

  test('what became of each request to queue tracks is told to the page, when the server has answered it', async () => {
    // (A page that says "added" says it of what the server took, and not at the press: a guest's
    // page said so of a track the server then refused.)
    const c = await open([]);
    let release;
    c.server.gate = (call) => (call.path.endsWith('/queue/add') && release === undefined ? new Promise((resolve) => { release = resolve; }) : undefined);
    c.group.add('Music/a.flac');
    c.group.add('missing/x.flac');
    await c.timers.advance(0);
    assert.deepEqual(c.added, [], 'not before the answer');
    release();
    await settle();
    assert.equal(c.added.length, 1);
    assert.deepEqual(c.added[0], { files: ['Music/a.flac', 'missing/x.flac'], ok: true, ids: [c.playlist[0].groupItem], skipped: [{ file: 'missing/x.flac', reason: 'not-found' }] });
    // Of which nothing was queued: an answer all the same, with no ids in it.
    c.group.add('missing/y.flac');
    await c.timers.advance(0);
    assert.deepEqual(c.added[1], { files: ['missing/y.flac'], ok: true, ids: [], skipped: [{ file: 'missing/y.flac', reason: 'not-found' }] });
    // Refused, or never answered: not ok, and nothing of it.
    c.server.plan.push((call) => (call.path.endsWith('/queue/add') ? refuse(409, 'the queue is full') : undefined));
    c.group.add('Music/b.flac', { at: 'next' });
    await settle();
    assert.deepEqual(c.added[2], { files: ['Music/b.flac'], ok: false, ids: [], skipped: [] });
    c.server.plan.length = 0;
    // An answer that is not what the server's is (an older server, a proxy's page): no ids, nothing skipped.
    for (const body of [null, 'ok', {}, { ids: 'all', skipped: 3 }]) {
      c.server.plan.push((call) => (call.path.endsWith('/queue/add') ? json(200, body) : undefined));
      c.group.add('Music/c.flac', { play: true });
      await settle();
      assert.deepEqual(c.added.at(-1), { files: ['Music/c.flac'], ok: true, ids: [], skipped: [] }, JSON.stringify(body));
      c.server.plan.length = 0;
    }
    // More than a request takes: each lot is told as it is answered.
    const before = c.added.length;
    for (let i = 0; i < 1001; i++) { c.group.add(`Music/many-${i}.flac`); }
    await c.timers.advance(0);
    assert.deepEqual(c.added.slice(before).map((what) => [what.files.length, what.ids.length, what.ok]), [[1000, 1000, true], [1, 1, true]]);
    // A page that is over is told nothing more.
    const told = c.added.length;
    c.group.add('Music/late.flac');
    c.group.stop();
    await c.timers.advance(0);
    assert.equal(c.added.length, told);

    // A mistake in what the page does with it is the page's own: the next request is sent all the same.
    const logged = [];
    const realError = console.error;
    console.error = (...args) => { logged.push(args); };
    try {
      let calls = 0;
      const d = await open([], {}, { onAdded: () => { calls += 1; throw new Error('the page fell over'); } });
      d.group.add('Music/a.flac', { play: true });
      d.group.add('Music/b.flac', { play: true });
      await settle();
      assert.deepEqual([calls, d.titles().sort()], [2, ['a', 'b']]);
      assert.deepEqual(logged.map((args) => args[0]), ['multiroom: a listener threw', 'multiroom: a listener threw'], 'said in the console, where a developer looks');
      d.group.stop();
    } finally {
      console.error = realError;
    }
    // And a page that asked to be told nothing is told nothing (the web app's own group page).
    const e = await open([], {}, { onAdded: null });
    e.group.add('Music/a.flac', { play: true });
    await settle();
    assert.deepEqual(e.titles(), ['a']);
    e.group.stop();
  });

  test('a row is removed and played by the id of its item, wherever it is by now', async () => {
    const c = await open(['a', 'b', 'c']);
    const ids = c.playlist.map((song) => song.groupItem);
    assert.equal(c.group.remove(1), true);
    assert.equal(c.group.playAt(2), true);
    await settle();
    assert.deepEqual(c.server.bodies('/queue/remove'), [{ ids: [ids[1]] }]);
    assert.deepEqual(c.server.bodies('/queue/play'), [{ id: ids[2] }]);
    assert.deepEqual([c.titles(), c.group.current, c.g.state], [['a', 'c'], 1, 'playing']);
    c.server.calls.length = 0;
    for (const nowhere of [-1, 2, 99, 1.5, NaN, undefined, null, 'first']) {
      assert.equal(c.group.remove(nowhere), false, String(nowhere));
      assert.equal(c.group.playAt(nowhere), false, String(nowhere));
    }
    await settle();
    assert.deepEqual(c.server.sent(), []);
    c.group.stop();
  });

  test('the list dragged into another order: one move is told, and anything else puts the server\'s order back', async () => {
    const c = await open(['a', 'b', 'c', 'd']);
    const drag = (from, to) => { c.playlist.splice(to, 0, c.playlist.splice(from, 1)[0]); };
    c.group.reordered();
    await settle();
    assert.deepEqual(c.server.sent(), [], 'as it was: nothing to tell');
    drag(3, 1);
    const moved = c.playlist[1].groupItem;
    c.group.reordered();
    assert.equal(c.group.current, 0);
    await settle();
    assert.deepEqual(c.server.bodies('/queue/move'), [{ id: moved, to: 1 }]);
    assert.deepEqual([c.titles(), c.g.items.map((item) => item.title)], [['a', 'd', 'b', 'c'], ['a', 'd', 'b', 'c']]);
    // The track it is on, dragged: the row that is lit moves with it, at once.
    drag(0, 3);
    c.group.reordered();
    assert.equal(c.group.current, 3);
    await settle();
    assert.deepEqual(c.titles(), ['d', 'b', 'c', 'a']);

    // Not one move (two rows changed places far apart): nothing is told, and the list is the server's again.
    c.server.calls.length = 0;
    c.playlist.reverse();
    c.group.reordered();
    await settle();
    assert.deepEqual(c.server.sent(), [`GET /groups/${GID}/queue`]);
    assert.deepEqual(c.titles(), ['d', 'b', 'c', 'a']);

    // A move the server refuses (the track is gone by now): said, and the list is the server's again.
    c.server.plan.push((call) => (call.path.endsWith('/queue/move') ? refuse(404, 'no such track in the queue') : undefined));
    drag(0, 1);
    c.group.reordered();
    await settle();
    assert.deepEqual(c.notices, [['speakers.noticeRefused', null, 'no such track in the queue']]);
    assert.deepEqual(c.titles(), ['d', 'b', 'c', 'a']);
    c.group.stop();
  });

  test('play, pause, skip, seek, repeat and shuffle are asked for, and what became of them is looked at right away', async () => {
    const c = await open(['a', 'b']);
    const plain = () => c.server.stateAsks().filter((ask) => ask === '/state').length;
    assert.equal((await c.group.play()).ok, true);
    await settle();
    assert.equal(plain(), 1, 'not when the long-poll gets round to it');
    assert.equal(c.group.group.state, 'playing');
    await c.group.pause();
    await c.group.next();
    await c.group.previous();
    await settle();
    const item = c.g.items[0].id;
    assert.equal(c.group.group.current.id, item);
    for (const place of [61234.6, 999_999_999, -5]) {
      const done = c.group.seekTo(place);
      await c.timers.advance(core.SEEK_EVERY_MS);
      await done;
    }
    await c.group.setRepeat('one');
    await c.group.setShuffle(true);
    await c.group.setShuffle('yes');
    await c.group.clear();
    await settle();
    assert.deepEqual(c.server.sent(), ['play', 'pause', 'next', 'previous', 'seek', 'seek', 'seek', 'repeat', 'shuffle', 'shuffle', 'queue/clear', 'queue'].map((name) => `${name === 'queue' ? 'GET' : 'POST'} /groups/${GID}/${name}`));
    assert.deepEqual(c.server.bodies('/play'), [{}], 'a request with nothing to say says so as JSON');
    assert.deepEqual(c.server.bodies('/seek'), [61235, 180000, 0].map((positionMs) => ({ positionMs, item })), 'a whole number, inside the track, with the track it is a place in');
    assert.deepEqual(c.server.bodies('/repeat'), [{ mode: 'one' }]);
    assert.deepEqual(c.server.bodies('/shuffle'), [{ on: true }, { on: false }]);
    assert.deepEqual(core.REPEAT_AFTER, { off: 'all', all: 'one', one: 'off' });
    assert.deepEqual(c.notices, []);
    c.group.stop();
  });

  test('a seek key that is held down: one seek at a time, and of what was asked for meanwhile only the last place', async () => {
    // Every seek makes the engine prepare audio anew for every speaker of the group. A key held down
    // asks for thirty a second.
    const c = await open(['a']);
    const item = c.g.items[0].id;
    for (let i = 1; i <= 30; i++) { c.group.seekTo(i * 1000); }
    await settle();
    assert.deepEqual(c.server.bodies('/seek'), [{ positionMs: 1000, item }], 'the first goes at once');
    await c.timers.advance(core.SEEK_EVERY_MS - 1);
    assert.equal(c.server.bodies('/seek').length, 1);
    let idle = false;
    c.group.seekTo(30_000).then(() => { idle = true; });
    await c.timers.advance(1);
    assert.deepEqual(c.server.bodies('/seek'), [{ positionMs: 1000, item }, { positionMs: 30000, item }], 'then the last, and none of the twenty-eight between');
    assert.equal(idle, false);
    await c.timers.advance(core.SEEK_EVERY_MS);
    assert.equal(idle, true, 'seekTo resolves when no seek is waiting or on its way');
    assert.equal(c.group.group.positionMs, 30000);
    assert.equal(core.SEEK_EVERY_MS, 150);
    // In its place in the line: a pause asked for after a seek is sent after it.
    c.server.calls.length = 0;
    c.group.seekTo(5000);
    c.group.pause();
    await c.timers.advance(core.SEEK_EVERY_MS);
    assert.deepEqual(c.server.sent().filter((line) => line.startsWith('POST')), [`POST /groups/${GID}/seek`, `POST /groups/${GID}/pause`]);
    c.group.stop();
  });

  test('a seek is a place in a track: one that arrives when the group is on another is refused, and nobody is told', async () => {
    const c = await open(['a', 'b']);
    const [a, b] = c.g.items.map((entry) => entry.id);
    /** A seek, and the time it takes until none is waiting or on its way. */
    const seek = async (ms, on = c) => {
      const done = on.group.seekTo(ms);
      await on.timers.advance(core.SEEK_EVERY_MS);
      await done;
    };
    // The track ends on the server while a seek for it is on its way: the page still shows the first.
    Object.assign(c.g, { currentId: b, positionMs: 0 });
    await seek(170_000);
    assert.deepEqual(c.server.bodies('/seek'), [{ positionMs: 170_000, item: a }]);
    assert.deepEqual([c.g.currentId, c.g.positionMs], [b, 0], 'the next track is not moved to a place that was meant for the one before');
    assert.deepEqual(c.notices, [], 'the track was over: there is nothing to say');
    // Once the page knows which track it is, a seek is for that one.
    c.server.bump();
    await settle();
    await seek(20_000);
    assert.deepEqual(c.server.bodies('/seek').at(-1), { positionMs: 20_000, item: b });
    assert.equal(c.g.positionMs, 20_000);
    // Any other refusal of a seek is said, like every refusal; and so is a server that does not answer.
    c.server.plan.push((call) => (call.path.endsWith('/seek') ? refuse(503, 'ffmpeg is not available on this server yet') : undefined));
    await seek(30_000);
    c.server.down = true;
    await seek(40_000);
    c.server.down = false;
    assert.deepEqual(c.notices.map(([label, , error]) => [label, error]), [['speakers.noticeRefused', 'ffmpeg is not available on this server yet'], ['speakers.noticeOffline', null]]);
    // With nothing queued there is no track to name, and the server's own refusal is said.
    const empty = await open([]);
    await seek(5000, empty);
    assert.deepEqual(empty.server.bodies('/seek'), [{ positionMs: 5000 }]);
    assert.deepEqual(empty.notices.map(([label, , error]) => [label, error]), [['speakers.noticeRefused', 'the queue is empty']]);
    c.group.stop();
    empty.group.stop();
  });

  test('a mistake in what the page does with a change is the page\'s own: the group is followed all the same', async () => {
    const logged = [];
    const realError = console.error;
    console.error = (...args) => { logged.push(args); };
    try {
      const server = fakeServer();
      const g = server.addGroup();
      server.edit(g, () => { g.items.push(server.item('Music/a.flac')); });
      const timers = fakeTimers();
      const playlist = [];
      const api = core.createApi({ fetch: server.fetch, base: () => '', token: () => '' });
      let changes = 0;
      let notices = 0;
      const held = core.createGroup({
        api, timers, clock: timers.clock, group: 'default', playlist,
        makeSong: (item) => core.songFromItem(item, { base: '', token: '' }),
        // (A render that breaks on some state, a translation that throws: anything.)
        onChange: () => { changes += 1; throw new Error('the page broke'); },
        onNotice: () => { notices += 1; throw new Error('the toast broke'); },
      });
      let told = 0;
      held.subscribe(() => { throw new Error('the panel broke'); });
      held.subscribe(() => { told += 1; });
      assert.equal(await held.start(), true);
      await settle();
      assert.deepEqual(playlist.map((song) => song.metadata.title), ['a'], 'the queue was read although the first change threw');
      const before = changes;
      for (let i = 0; i < 3; i++) {
        server.edit(g, () => { g.items.push(server.item(`Music/more-${i}.flac`)); });
        await settle();
      }
      assert.equal(playlist.length, 4, 'and it goes on being followed: three more edits, three more reads');
      assert.ok(changes > before && told >= changes - 1, 'every listener is told, also after one before it threw');
      // A refusal is still an answer for whoever asked, though saying it threw.
      server.plan.push((call) => (call.path.endsWith('/play') ? refuse(409, 'no') : undefined));
      assert.equal((await held.play()).status, 409);
      assert.equal(notices, 1);
      assert.ok(logged.length > 0 && logged.every((args) => args[0] === 'multiroom: a listener threw'), 'said in the console, where a developer looks');
      held.stop();
    } finally {
      console.error = realError;
    }
  });

  test('a group\'s id goes into the address as text', async () => {
    // (The server makes them of letters, digits, - and _. One that was not would otherwise name another address.)
    const odd = 'we?ird/../id#1';
    const server = fakeServer();
    server.addGroup({ id: odd, kind: 'user', name: 'Odd' });
    const c = boot({ server, group: odd });
    assert.equal(await c.group.start(), true);
    await settle();
    assert.equal(c.group.group.name, 'Odd');
    await c.group.play();
    assert.deepEqual(server.sent(), ['GET /groups/we%3Fird%2F..%2Fid%231/queue', 'POST /groups/we%3Fird%2F..%2Fid%231/play']);
    const read = await core.fetchQueue(c.api, odd);
    assert.equal(read.ok, true);
    c.group.stop();
  });

  test('where it is in its track moves on with the page\'s clock while it plays', async () => {
    const c = await open(['a']);
    assert.equal(c.group.ms(), 0);
    // (Some time into the page's life: what has passed since an answer came is counted from that answer, not from the first.)
    await c.timers.advance(5000);
    c.server.now += 250;                       // the server's clock when it answers ...
    c.g.state = 'playing';
    c.g.positionMs = 30_000;
    const at = c.server.now - 250;             // ... a quarter of a second after the state was taken
    c.server.snapshot = ((snapshot) => () => ({ ...snapshot(), at }))(c.server.snapshot);
    c.server.bump();
    await settle();
    assert.equal(c.group.ms(), 30_250);
    await c.timers.advance(1000);
    assert.equal(c.group.ms(), 31_250);
    await c.timers.advance(10_000_000);
    assert.equal(c.group.ms(), 180_000);
    c.group.stop();
  });

  test('a request that was not done is said, with the server\'s own sentence; one that got no answer is said to be that', async () => {
    const c = await open(['a']);
    c.server.plan.push((call) => (call.path.endsWith('/play') ? refuse(409, '16 groups are playing already') : undefined));
    const asks = c.server.stateAsks().length;
    assert.equal((await c.group.play()).ok, false);
    await settle();
    assert.deepEqual(c.notices, [['speakers.noticeRefused', null, '16 groups are playing already']]);
    assert.equal(c.server.stateAsks().length, asks, 'nothing changed: nothing to look at');
    c.server.plan.push((call) => (call.path.endsWith('/play') ? json(500, 'oops') : undefined));
    await c.group.play();
    assert.deepEqual(c.notices.at(-1), ['speakers.noticeRefused', null, null]);
    c.server.down = true;
    assert.deepEqual([(await c.group.pause()).status, c.notices.at(-1)], [0, ['speakers.noticeOffline', null, null]]);
    c.group.stop();
  });

  test('the volume slider: one request at a time and the last value, rounded; a failure is not said for every step of a drag', async () => {
    const c = await open(['a']);
    c.group.setVolume(10.4);
    c.group.setVolume(20);
    c.group.setVolume(30.6);
    await settle();
    assert.deepEqual(c.server.bodies('/volume'), [{ volume: 10 }]);
    await c.timers.advance(core.VOLUME_EVERY_MS);
    assert.deepEqual(c.server.bodies('/volume'), [{ volume: 10 }, { volume: 31 }]);
    await settle();
    assert.equal(c.group.group.volume, 31, 'the state that follows says it');
    c.server.down = true;
    c.group.setVolume(50);
    await c.timers.advance(core.VOLUME_EVERY_MS);
    assert.deepEqual(c.notices, []);
    c.group.stop();
  });

  test('a group that is no longer there: said once, and seen when it is back', async () => {
    const c = await open(['a']);
    const kept = c.server.groups;
    c.server.groups = [];
    c.server.bump();
    await settle();
    assert.deepEqual([c.group.gone, c.group.group, c.group.current], [true, null, -1]);
    assert.deepEqual(c.notices, [['speakers.noticeGone', null, null]]);
    c.server.bump();
    await settle();
    assert.equal(c.notices.length, 1, 'once, not with every state');
    // What is asked of it then is refused by the server, and said as that.
    await c.group.play();
    assert.deepEqual(c.notices.at(-1), ['speakers.noticeRefused', null, 'no such group']);
    c.server.groups = kept;
    c.server.bump();
    await settle();
    assert.deepEqual([c.group.gone, c.group.group.id, c.group.current], [false, GID, 0]);
    c.group.stop();
  });

  test('a track that could not be played is said once, when it happens, and shown on its row', async () => {
    const c = await open(['a', 'b']);
    const [a, b] = c.playlist;
    c.g.error = { item: b.groupItem, message: 'the file could not be decoded' };
    c.server.bump();
    await settle();
    assert.deepEqual(c.notices, [['speakers.noticeTrack', null, 'the file could not be decoded']]);
    assert.deepEqual([a.error, b.error], [false, true]);
    c.server.bump();
    await settle();
    assert.equal(c.notices.length, 1, 'the same failure is not said with every state');
    // The same track fails another way: that is news.
    c.g.error = { item: b.groupItem, message: 'ffmpeg did not answer in time' };
    c.server.bump();
    await settle();
    assert.deepEqual(c.notices.at(-1), ['speakers.noticeTrack', null, 'ffmpeg did not answer in time']);
    // It plays again: the row is as any other.
    c.g.error = null;
    c.server.bump();
    await settle();
    assert.deepEqual([a.error, b.error, c.notices.length], [false, false, 2]);
    c.group.stop();

    // A page that comes to a group whose last failure is old news: shown on the row, not said.
    const server = fakeServer();
    const g = server.addGroup();
    server.edit(g, () => { g.items.push(server.item('Music/a.flac')); });
    g.error = { item: g.items[0].id, message: 'the file could not be decoded' };
    const late = boot({ server });
    await late.group.start();
    await settle();
    assert.deepEqual([late.notices, late.playlist[0].error], [[], true]);
    late.group.stop();
  });

  test('the server not there when the page comes: said once, asked again further and further apart, and followed when it is back', async () => {
    const server = fakeServer();
    server.addGroup();
    server.down = true;
    const c = boot({ server });
    const started = c.group.start();
    const early = c.group.play();   // a click in the page's first moment waits for the group to be found
    await settle();
    assert.equal((await early).status, 0);
    assert.deepEqual(c.notices, [['speakers.noticeOffline', null, null], ['speakers.noticeOffline', null, null]], 'once for the page, once for the click');
    assert.deepEqual([c.group.id, c.group.trouble.status], [null, 0]);
    assert.deepEqual(server.sent(), ['POST /groups/default'], 'the click was not sent anywhere: there is no group to send it to');
    // Asked of it now, a request is answered at once: it does not wait for a server that may be long in coming.
    assert.equal((await c.group.next()).status, 0);
    const waits = [];
    for (let i = 0; i < 5; i++) {
      waits.push(c.timers.pending()[0]);
      await c.timers.advance(c.timers.pending()[0]);
    }
    assert.deepEqual(waits, [1000, 2000, 4000, 8000, 15000]);
    assert.equal(c.notices.filter(([key]) => key === 'speakers.noticeOffline').length, 3, 'the page said it once; the rest were clicks');
    server.down = false;
    await c.timers.advance(15000);
    assert.equal(await started, true);
    await settle();
    assert.deepEqual([c.group.id, c.group.trouble, c.group.group.id], [GID, null, GID]);
    assert.equal((await c.group.play()).status, 409, 'and what is asked now is asked of the server');
    c.group.stop();
  });

  test('a server that refuses the account its group says why, and is asked again', async () => {
    const server = fakeServer();
    server.plan.push((call) => (call.path === '/groups/default' ? refuse(409, 'there are 1024 default groups already') : undefined));
    server.plan.push((call) => (call.path === '/groups/default' ? json(200, { group: 7 }) : undefined));
    // (And a server that says how long to wait is given that long, when it is the longer.)
    server.plan.push((call) => (call.path === '/groups/default' ? refuse(503, 'try again shortly', { 'Retry-After': '9' }) : undefined));
    const c = boot({ server });
    c.group.start();
    await settle();
    assert.deepEqual(c.notices, [['speakers.noticeRefused', null, 'there are 1024 default groups already']]);
    await c.timers.advance(1000);
    assert.equal(c.group.id, null, 'an answer that names no group is not taken for one');
    assert.equal(c.notices.length, 1);
    await c.timers.advance(2000);
    assert.deepEqual([c.group.id, c.timers.pending()], [null, [9000]]);
    await c.timers.advance(9000);
    assert.equal(c.group.id, GID);
    c.group.stop();
  });

  test('a click in the page\'s first moment is sent once the group has been found, and is not lost', async () => {
    const server = fakeServer();
    const g = server.addGroup();
    server.edit(g, () => {
      g.items.push(server.item('Music/a.flac'));
      g.currentId = g.items[0].id;
    });
    let found;
    server.gate = (call) => (call.path === '/groups/default' ? new Promise((resolve) => { found = resolve; }) : undefined);
    const c = boot({ server });
    const started = c.group.start();
    const early = c.group.play();
    await settle();
    assert.deepEqual(server.sent(), ['POST /groups/default'], 'there is no group to ask it of yet');
    server.gate = null;
    found();
    assert.deepEqual([(await early).ok, await started], [true, true]);
    assert.ok(server.sent().includes(`POST /groups/${GID}/play`), server.sent().join(', '));
    assert.deepEqual(c.notices, []);
    c.group.stop();
  });

  test('let go of while the group was still being found: the start says so, and nothing is followed', async () => {
    // While the first answer is out.
    const slow = fakeServer();
    slow.addGroup();
    let answer;
    slow.gate = (call) => (call.path === '/groups/default' ? new Promise((resolve) => { answer = resolve; }) : undefined);
    const a = boot({ server: slow });
    const first = a.group.start();
    await settle();
    a.group.stop();
    slow.gate = null;
    answer();
    assert.equal(await first, false);
    await a.timers.advance(60_000);
    assert.deepEqual([slow.stateAsks(), slow.sent()], [[], ['POST /groups/default']]);
    // While it waits to ask again after a failure.
    const down = fakeServer();
    down.addGroup();
    down.down = true;
    const b = boot({ server: down });
    const second = b.group.start();
    await settle();
    assert.deepEqual(b.timers.pending(), [1000]);
    b.group.stop();
    down.down = false;
    await b.timers.advance(60_000);
    assert.equal(await second, false);
    assert.deepEqual([down.stateAsks(), down.sent()], [[], ['POST /groups/default']], 'not asked again, and not followed');
    // A group that is named needs no finding: let go of before it was started, it is not followed either.
    const named = fakeServer();
    named.addGroup();
    const c = boot({ server: named, group: GID });
    c.group.stop();
    assert.equal(await c.group.start(), false);
    await settle();
    assert.deepEqual(named.calls.length, 0);
  });

  test('a server that goes away while the group is followed: the page can see that, and when it is back', async () => {
    const c = await open(['a']);
    assert.equal(c.group.trouble, null);
    c.shown.length = 0;
    c.server.down = true;
    c.server.bump();
    await settle();
    assert.equal(c.group.trouble.status, 0);
    assert.equal(c.shown.at(-1), 0, 'and is told then, with the trouble to be seen, so that it can show it');
    c.server.down = false;
    await c.timers.advance(1000);
    assert.equal(c.group.trouble, null);
    assert.equal(c.shown.at(-1), null, 'and told again when it is over');
    c.group.stop();
  });

  test('a queue that cannot be read: said once, and read again by itself', async () => {
    const server = fakeServer();
    const g = server.addGroup();
    server.edit(g, () => { g.items.push(server.item('Music/a.flac')); });
    for (let i = 0; i < 2; i++) { server.plan.push((call) => (call.path.endsWith('/queue') ? refuse(503, 'try again shortly') : undefined)); }
    const c = boot({ server });
    await c.group.start();
    await settle();
    assert.deepEqual(c.notices, [['speakers.noticeQueue', null, 'try again shortly']]);
    assert.deepEqual([c.titles(), c.timers.pending()], [[], [1000]]);
    await c.timers.advance(1000);
    assert.deepEqual([c.titles(), c.timers.pending(), c.notices.length], [[], [2000], 1], 'not said again while it goes on');
    await c.timers.advance(2000);
    assert.deepEqual([c.titles(), c.timers.pending()], [['a'], []]);
    // The next time it fails is said again: that is another failure.
    server.plan.push((call) => (call.path.endsWith('/queue') ? refuse(503, 'try again shortly') : undefined));
    server.edit(g, () => { g.items.push(server.item('Music/b.flac')); });
    await settle();
    assert.equal(c.notices.length, 2);
    await c.timers.advance(1000);
    assert.deepEqual(c.titles(), ['a', 'b']);
    // A group that is gone has no queue to read: the state says that, and nothing is said of the queue.
    server.plan.push((call) => (call.path.endsWith('/queue') ? refuse(404, 'no such group') : undefined));
    server.edit(g, () => { g.items.pop(); });
    await settle();
    assert.deepEqual([c.notices.length, c.timers.pending()], [2, []]);
    // Let go of while it waits to read again: it does not.
    server.plan.push((call) => (call.path.endsWith('/queue') ? refuse(503, 'try again shortly') : undefined));
    server.edit(g, () => { g.items.push(server.item('Music/c.flac')); });
    await settle();
    assert.deepEqual(c.timers.pending(), [1000]);
    c.group.stop();
    const asked = server.calls.length;
    await c.timers.advance(60_000);
    assert.equal(server.calls.length, asked);
  });

  test('after stop() nothing is sent, nothing is said, and nothing is put into the list', async () => {
    const c = await open(['a']);
    let release;
    c.server.gate = (call) => (call.path.endsWith('/queue') ? new Promise((resolve) => { release = resolve; }) : undefined);
    c.server.edit(c.g, () => { c.g.items.push(c.server.item('Music/b.flac')); });
    await settle();
    c.group.stop();
    c.server.gate = null;
    release();
    await settle();
    assert.deepEqual(c.titles(), ['a'], 'a read that comes back after it is not used');
    c.server.calls.length = 0;
    c.group.add('Music/x.flac');
    assert.deepEqual([(await c.group.play()).status, (await c.group.clear()).ok], [0, false]);
    assert.equal(c.group.remove(0), true);
    await c.timers.advance(5000);
    assert.deepEqual([c.server.calls.length, c.notices], [0, []]);
    assert.equal(await c.group.start(), true, 'the start that was is the start there is');
    c.server.bump();
    await settle();
    assert.equal(c.server.calls.length, 0);
  });
});

describe('multiroom core: this device as a speaker', () => {
  test('where it connects: /sendspin on the page\'s own server, with the login and the group', () => {
    assert.equal(core.speakerUrl('http://music.test:3000/group?id=abc#now', '', 'tok', GID), `ws://music.test:3000/sendspin?token=tok&group=${GID}`);
    assert.equal(core.speakerUrl('https://music.test/group', '', 'tok', GID), `wss://music.test/sendspin?token=tok&group=${GID}`);
    assert.equal(core.speakerUrl('https://example.org/mstream/group?id=abc', '', 'tok', GID), `wss://example.org/mstream/sendspin?token=tok&group=${GID}`, 'under a mount point, beside the page');
    assert.equal(core.speakerUrl('https://example.org/app/group', 'https://other.test/music/', 'tok', GID), `wss://other.test/music/sendspin?token=tok&group=${GID}`);
    assert.equal(core.speakerUrl('http://localhost:3000/group', '', '', GID), `ws://localhost:3000/sendspin?group=${GID}`, 'a server with no accounts has no token to send');
    assert.equal(core.speakerUrl('http://localhost:3000/group', '', 'tok', null), 'ws://localhost:3000/sendspin?token=tok');
    assert.equal(core.speakerUrl('http://localhost:3000/group', '', 'a b&c=d', GID), `ws://localhost:3000/sendspin?token=a+b%26c%3Dd&group=${GID}`);
  });

  test('whose login a token is, is read from the token itself', () => {
    // As the server signs one (src/api/auth.js): the account's name is in its payload.
    assert.equal(core.userOfToken(jwt.sign({ username: 'paul' }, 'a secret')), 'paul');
    assert.equal(core.userOfToken(jwt.sign({ username: 'Jürgen 山田' }, 'a secret')), 'Jürgen 山田', 'a name that is not ASCII is read as it was written');
    assert.equal(core.userOfToken(jwt.sign({ username: 'a:b/c d' }, 'a secret', { expiresIn: '1h' })), 'a:b/c d');
    // No token (a server with no accounts), and whatever is not one: no account is named, and nothing is thrown.
    const made = (payload) => `h.${Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload)).toString('base64url')}.s`;
    for (const none of ['', null, undefined, 5, 'tok', 'a.b', 'a..c', 'a.!!!.c', made({}), made({ username: 5 }), made({ username: null }), made('null'), made('"paul"'), made('not json'), made('[1]')]) {
      assert.equal(core.userOfToken(none), '', String(none));
    }
  });

  test('a name for this browser, from what it says of itself', () => {
    const name = (userAgent, userAgentData) => core.deviceName({ userAgent, userAgentData });
    assert.equal(name('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'), 'Chrome (Windows)');
    assert.equal(name('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0'), 'Edge (Windows)');
    assert.equal(name('Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0'), 'Firefox (Linux)');
    assert.equal(name('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15'), 'Safari (macOS)');
    assert.equal(name('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'), 'Safari (iOS)');
    assert.equal(name('Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36'), 'Chrome (Android)');
    assert.equal(name('Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'), 'Chrome (ChromeOS)');
    assert.equal(name('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 OPR/120.0.0.0'), 'Opera (Windows)');
    assert.equal(name('', { brands: [{ brand: 'Chromium', version: '140' }] }), 'Chrome');
    assert.equal(name('something of its own'), 'Browser');
    assert.equal(core.deviceName(undefined), 'Browser');
    assert.equal(core.deviceName({}), 'Browser');
  });
});

describe('multiroom core: this device\'s own controls, while it is a speaker', () => {
  // What the engine sends a client with the two roles (src/multiroom/roles/), as the Sendspin client holds it.
  const metadata = (extra = {}) => ({ timestamp: 5_000_000, title: 'One', artist: 'Someone', album: 'Something', progress: { track_progress: 61000, track_duration: 200000, playback_speed: 1000 }, ...extra });
  const controller = (commands = ['play', 'pause', 'stop', 'next', 'previous', 'volume', 'mute', 'repeat_off', 'repeat_one', 'repeat_all', 'shuffle', 'unshuffle', 'seek', 'seek_relative']) => ({
    supported_commands: commands, volume: 40, muted: false, repeat: 'off', shuffle: false, seek_max_ms: 200000,
  });
  const ALL_ACTIONS = { play: true, pause: true, previoustrack: true, nexttrack: true, seekto: true };
  const NO_ACTIONS = { play: false, pause: false, previoustrack: false, nexttrack: false, seekto: false };

  test('a track that plays: its texts, that it plays, every key the group offers, and where in it playback is', () => {
    assert.deepEqual(core.mediaView({ metadata: metadata(), controller: controller() }, { positionMs: 61500, durationMs: 200000, playbackSpeed: 1 }), {
      title: 'One', artist: 'Someone', album: 'Something',
      playing: true,
      actions: ALL_ACTIONS,
      position: { duration: 200, position: 61.5, playbackRate: 1 },
    });
  });

  test('nothing is on, or nothing has been said yet: nothing to show', () => {
    for (const state of [undefined, null, {}, { controller: controller() }, { metadata: null }, { metadata: { timestamp: 1 } }, { metadata: 'One' }]) {
      assert.equal(core.mediaView(state, null), null, JSON.stringify(state));
    }
  });

  test('a track with no tags is still a track: the texts are empty', () => {
    const view = core.mediaView({ metadata: { timestamp: 1, progress: { track_progress: 0, track_duration: 0, playback_speed: 0 } } }, null);
    assert.deepEqual([view.title, view.artist, view.album], ['', '', '']);
    assert.deepEqual(core.mediaView({ metadata: metadata({ title: 5, artist: null }) }, null).title, '', 'and what is not text is not shown as text');
  });

  test('it plays when the group says the track moves, and rests when it says it stands: also while a seek is being prepared', () => {
    const speed = (playback_speed) => core.mediaView({ metadata: metadata({ progress: { track_progress: 0, track_duration: 200000, playback_speed } }) }, null).playing;
    assert.equal(speed(1000), true);
    assert.equal(speed(1500), true);
    assert.equal(speed(0), false);
    for (const none of [undefined, null, 'fast', Number.NaN, -1000]) { assert.equal(speed(none), false, String(none)); }
  });

  test('a key is offered only when the group offers its command', () => {
    const keys = (commands) => core.mediaView({ metadata: metadata(), controller: controller(commands) }, null).actions;
    assert.deepEqual(keys([]), NO_ACTIONS, 'a speaker of another account in the group: it shows the track and has no keys');
    assert.deepEqual(keys(['play', 'pause']), { ...NO_ACTIONS, play: true, pause: true });
    assert.deepEqual(keys(['next', 'previous']), { ...NO_ACTIONS, nexttrack: true, previoustrack: true });
    assert.deepEqual(keys(['seek']), { ...NO_ACTIONS, seekto: true });
    assert.deepEqual(keys(['volume', 'mute', 'shuffle', 'switch', 'stop', 'seek_relative']), NO_ACTIONS, 'what there is no key for here');
    assert.deepEqual(core.mediaView({ metadata: metadata() }, null).actions, NO_ACTIONS, 'no controller state at all');
    assert.deepEqual(core.mediaView({ metadata: metadata(), controller: { supported_commands: 'play' } }, null).actions, NO_ACTIONS);
  });

  test('the keys that seek by a step are left to the browser: an iPhone given those shows them where previous and next would be', () => {
    assert.deepEqual(Object.keys(core.MEDIA_ACTIONS), ['play', 'pause', 'previoustrack', 'nexttrack', 'seekto']);
    for (const action of ['seekbackward', 'seekforward']) {
      assert.equal(action in core.mediaView({ metadata: metadata(), controller: controller() }, null).actions, false);
      assert.equal(core.mediaCommand(action, { seekOffset: 10 }), null);
    }
  });

  test('where playback is: seconds, never past the end or before the start, and nothing when the length is not known', () => {
    const at = (progress) => core.mediaView({ metadata: metadata() }, progress).position;
    assert.deepEqual(at({ positionMs: 0, durationMs: 180000 }), { duration: 180, position: 0, playbackRate: 1 });
    assert.deepEqual(at({ positionMs: 181000, durationMs: 180000 }), { duration: 180, position: 180, playbackRate: 1 }, 'a Media Session refuses a place past the end');
    assert.deepEqual(at({ positionMs: -40, durationMs: 180000 }), { duration: 180, position: 0, playbackRate: 1 });
    assert.equal(at({ positionMs: 5000, durationMs: 180000, playbackSpeed: 0 }).playbackRate, 1, 'a speed of nothing is refused too: that it rests is said apart');
    for (const none of [null, undefined, {}, { positionMs: 5000, durationMs: 0 }, { positionMs: 5000 }, { positionMs: Number.NaN, durationMs: 180000 }, { positionMs: 5000, durationMs: Infinity }]) {
      assert.equal(at(none), null, JSON.stringify(none));
    }
  });

  test('a key becomes the command it stands for, as the Sendspin client takes it', () => {
    assert.deepEqual(core.mediaCommand('play'), ['play']);
    assert.deepEqual(core.mediaCommand('pause', {}), ['pause']);
    assert.deepEqual(core.mediaCommand('previoustrack'), ['previous']);
    assert.deepEqual(core.mediaCommand('nexttrack', { action: 'nexttrack' }), ['next']);
    assert.deepEqual(core.mediaCommand('seekto', { seekTime: 61.5 }), ['seek', { position_ms: 61500 }]);
    assert.deepEqual(core.mediaCommand('seekto', { seekTime: 0 }), ['seek', { position_ms: 0 }]);
    assert.deepEqual(core.mediaCommand('seekto', { seekTime: 1.23456 }), ['seek', { position_ms: 1235 }], 'whole milliseconds');
    assert.deepEqual(core.mediaCommand('play', { seekTime: 5 }), ['play'], 'what comes with a key that needs nothing is not looked at');
  });

  test('a key that is none of ours, or a seek to no place, is no command', () => {
    for (const action of ['stop', 'skipad', 'togglemicrophone', 'toString', 'constructor', '', undefined, null]) { assert.equal(core.mediaCommand(action, {}), null, String(action)); }
    for (const details of [undefined, null, {}, 5, 'there', { seekTime: Number.NaN }, { seekTime: '5' }, { seekTime: -1 }, { seekTime: Infinity }]) {
      assert.equal(core.mediaCommand('seekto', details), null, JSON.stringify(details));
    }
  });

  test('every key has a command the engine knows, and every one of them is one the spec has', () => {
    const { COMMANDS } = require('../../src/multiroom/roles/controller.js');
    assert.deepEqual(Object.keys(core.MEDIA_ACTIONS), Object.keys(ALL_ACTIONS));
    for (const command of Object.values(core.MEDIA_ACTIONS)) { assert.ok(COMMANDS.includes(command), command); }
    assert.throws(() => { core.MEDIA_ACTIONS.stop = 'stop'; }, TypeError, 'the list cannot be added to');
  });
});

describe('multiroom core: what the Speakers panel draws', () => {
  const state = {
    groups: [
      { id: GID, name: 'paul', owner: 'paul', kind: 'default', state: 'playing', current: { id: 'i1', path: 'Music/a.flac', title: 'A Song' }, speakers: ['s1', 's3'], listening: 2 },
      { id: OTHER, name: 'Kitchen', owner: 'paul', kind: 'user', state: 'stopped', current: null, speakers: [], listening: 0 },
      { id: 'a'.repeat(43), name: 'anna', owner: 'anna', kind: 'default', state: 'paused', current: { id: 'i2', path: 'Music/untitled.flac', title: null }, speakers: ['s4'], listening: 0 },
    ],
    speakers: [
      { id: 's1', name: 'Hall', user: 'paul', group: GID, connected: true, away: false, playing: true, volume: 40, muted: false, settable: ['volume', 'mute'] },
      { id: 's2', name: 'Old phone', user: 'paul', group: OTHER, connected: false, away: false, playing: false, volume: null, muted: null, settable: [] },
      { id: 's3', name: 'Anna\'s room', user: 'anna', group: GID, connected: true, away: true, playing: false, volume: 70, muted: true, settable: ['volume'] },
      { id: 's4', name: 'Anna\'s phone', user: 'anna', group: 'a'.repeat(43), connected: true, away: false, playing: false, volume: 10, muted: false, settable: [] },
      { id: 's5', name: 'Spare', user: 'paul', group: null, connected: true, away: false, playing: false, volume: 55, muted: false, settable: ['mute'] },
    ],
  };
  const speaker = (view, id) => view.speakers.find((row) => row.id === id);

  test('groups: whose they are, what they are doing, and which one this page plays', () => {
    const view = core.panelView(state, { me: 'paul', gid: GID });
    const noGuests = { invited: false, canEndInvite: false };
    assert.deepEqual(view.groups, [
      { id: GID, name: 'paul', owner: 'paul', mine: true, kind: 'default', state: 'playing', track: 'A Song', speakers: 2, listening: 2, open: true, canDelete: false, canRename: true, ...noGuests, canInvite: true },
      { id: OTHER, name: 'Kitchen', owner: 'paul', mine: true, kind: 'user', state: 'stopped', track: null, speakers: 0, listening: 0, open: false, canDelete: true, canRename: true, ...noGuests, canInvite: true },
      { id: 'a'.repeat(43), name: 'anna', owner: 'anna', mine: false, kind: 'default', state: 'paused', track: 'Music/untitled.flac', speakers: 1, listening: 0, open: false, canDelete: false, canRename: true, ...noGuests, canInvite: false },
    ]);
    assert.deepEqual(core.panelView(state, { me: 'paul' }).groups.map((row) => row.open), [false, false, false], 'on the player\'s own page no group is open');
  });

  test('guests: an invite is its group\'s owner\'s to give, and the owner\'s or an admin\'s to end', () => {
    const invited = { ...state, groups: state.groups.map((group) => ({ ...group, invited: true })) };
    const rows = (view) => view.groups.map((row) => [row.owner, row.invited, row.canInvite, row.canEndInvite]);
    // As the server has it (src/api/multiroom-control.js): the owner invites; an admin does not, for anybody else.
    assert.deepEqual(rows(core.panelView(invited, { me: 'paul' })), [['paul', true, true, true], ['paul', true, true, true], ['anna', true, false, false]]);
    assert.deepEqual(rows(core.panelView(invited, { me: 'boss', admin: true })), [['paul', true, false, true], ['paul', true, false, true], ['anna', true, false, true]]);
    assert.deepEqual(rows(core.panelView(invited, { me: 'anna', admin: true })), [['paul', true, false, true], ['paul', true, false, true], ['anna', true, true, true]]);
    // With no guests invited there is nothing to end, for anyone.
    assert.deepEqual(rows(core.panelView(state, { me: 'boss', admin: true })), [['paul', false, false, false], ['paul', false, false, false], ['anna', false, false, false]]);
    // Only a yes is a yes: a server that says nothing of guests (an older one) has none invited.
    for (const odd of [undefined, null, 'true', 1, {}]) {
      const view = core.panelView({ ...state, groups: state.groups.map((group) => ({ ...group, invited: odd })) }, { me: 'paul' });
      assert.deepEqual(view.groups.map((row) => [row.invited, row.canEndInvite]), [[false, false], [false, false], [false, false]], JSON.stringify(odd));
    }
  });

  test('the link a guest opens is /remote/<code> on the page\'s own server, wherever that is mounted', () => {
    const code = 'abcdefghjkmn';
    assert.equal(core.inviteLink('http://music.test:3000/', '', code), 'http://music.test:3000/remote/abcdefghjkmn');
    assert.equal(core.inviteLink('http://music.test:3000/group?id=abc#now', '', code), 'http://music.test:3000/remote/abcdefghjkmn', 'from a group\'s page: beside it, and without what the page\'s address carried');
    assert.equal(core.inviteLink('https://example.org/mstream/group?id=abc', '', code), 'https://example.org/mstream/remote/abcdefghjkmn', 'under a mount point');
    assert.equal(core.inviteLink('https://example.org/mstream/', undefined, code), 'https://example.org/mstream/remote/abcdefghjkmn');
    assert.equal(core.inviteLink('https://example.org/app/', 'https://other.test/music/', code), 'https://other.test/music/remote/abcdefghjkmn', 'the server the page is logged in to, when that is another');
    // A code is letters and digits. Whatever else is given is one part of the address and no more.
    assert.equal(core.inviteLink('http://music.test/', '', '../admin?x=1#y'), 'http://music.test/remote/..%2Fadmin%3Fx%3D1%23y');
    // The server the page is logged in to, given without its last slash, or with what an address may carry.
    assert.equal(core.inviteLink('https://example.org/app/', 'https://other.test/music/?a=1#b', code), 'https://other.test/music/remote/abcdefghjkmn');
    assert.equal(core.inviteLink('https://example.org/app/', 'http://other.test:3000', code), 'http://other.test:3000/remote/abcdefghjkmn');
    // A web address and nothing else. Should the server the page is logged in to ever be something a
    // browser runs, the link is made from the page's own address, which is one...
    for (const base of ['javascript:alert(1)//', 'data:text/html,<script>alert(1)</script>', 'file:///etc/', 'ftp://other.test/music/', 'blob:https://example.org/x', 'http://', 'https://exa mple.org/']) {
      assert.equal(core.inviteLink('https://example.org/app/', base, code), 'https://example.org/app/remote/abcdefghjkmn', base);
    }
    // ...and where even that is none (a page opened from a file), there is no link. It is asked for
    // while the panel is drawn: it says so, and does not throw.
    for (const page of ['file:///C:/music/index.html', 'about:blank', 'not an address', '']) {
      assert.equal(core.inviteLink(page, 'javascript:alert(1)//', code), '', page);
      assert.equal(core.inviteLink(page, '', code), '', page);
    }
    assert.equal(core.inviteLink('file:///C:/music/index.html', 'https://other.test/', code), 'https://other.test/remote/abcdefghjkmn', 'a page from a file that is logged in to a server has that server\'s');
  });

  test('a link that only the machine it was made on can open is told apart', () => {
    // (Made on the server's own machine, "localhost" is what the page's address says: a guest's phone gets nothing from it.)
    for (const address of ['http://localhost:3000/remote/abcdefghjkmn', 'http://LOCALHOST/remote/x', 'https://music.localhost/remote/x', 'http://127.0.0.1:3000/remote/x', 'http://127.4.5.6/remote/x',
      'http://[::1]:3000/remote/x',
      // "This machine", as a server's own address is sometimes typed: a browser on it opens it, and no other does.
      'http://0.0.0.0:3000/remote/x', 'http://[::]:3000/remote/x',
      // And the same addresses written another way, which a browser reads as the same.
      'http://127.1/remote/x', 'http://0/remote/x', 'http://[0:0:0:0:0:0:0:1]/remote/x']) {
      assert.equal(core.isLoopback(address), true, address);
    }
    for (const address of ['http://192.168.1.20:3000/remote/x', 'https://music.example/remote/x', 'http://localhost.example/remote/x', 'http://notlocalhost/remote/x', 'http://1127.0.0.1/remote/x',
      'http://127.0.0.1.example/remote/x', 'http://[::2]/remote/x', 'http://0.0.0.1/remote/x', 'http://10.0.0.0/remote/x', 'remote/abcdefghjkmn', '', null, undefined]) {
      assert.equal(core.isLoopback(address), false, String(address));
    }
  });

  test('speakers: what a row may do follows the server\'s rules', () => {
    const view = core.panelView(state, { me: 'paul', gid: GID, here: 's1' });
    assert.deepEqual(speaker(view, 's1'), {
      id: 's1', name: 'Hall', user: 'paul', mine: true, here: true, connected: true, away: false, playing: true, group: GID, groupName: 'paul', inGroup: true,
      volume: 40, muted: false, canVolume: true, canMute: true, canAdd: false, canRemove: false, canForget: false,
    }, 'this device is not taken out of the group: it is stopped');
    // Another account's speaker in this page's group: whoever commands the group may take it out, and no more.
    assert.deepEqual([speaker(view, 's3').mine, speaker(view, 's3').canRemove, speaker(view, 's3').canAdd, speaker(view, 's3').canVolume, speaker(view, 's3').canMute, speaker(view, 's3').away, speaker(view, 's3').muted],
      [false, true, false, true, false, true, true]);
    // One that is offline: nothing to set, and its own account may forget it.
    assert.deepEqual([speaker(view, 's2').canVolume, speaker(view, 's2').canMute, speaker(view, 's2').canForget, speaker(view, 's2').volume, speaker(view, 's2').muted, speaker(view, 's2').groupName, speaker(view, 's2').canAdd],
      [false, false, true, null, false, 'Kitchen', true]);
    // Into this page's group: its own account's, not another's.
    assert.deepEqual([speaker(view, 's5').canAdd, speaker(view, 's5').canForget, speaker(view, 's5').groupName, speaker(view, 's5').canVolume, speaker(view, 's5').canMute], [true, false, null, false, true]);
    assert.deepEqual([speaker(view, 's4').canAdd, speaker(view, 's4').canRemove, speaker(view, 's4').inGroup], [false, false, false]);
    // An admin may place any speaker, and forget any that is offline.
    const boss = core.panelView(state, { me: 'boss', admin: true, gid: GID });
    assert.deepEqual([speaker(boss, 's4').canAdd, speaker(boss, 's5').canAdd, speaker(boss, 's2').canForget, speaker(boss, 's1').canRemove, speaker(boss, 's1').mine], [true, true, true, true, false]);
    // On the player's own page there is no group to put a speaker into or take it out of.
    const plain = core.panelView(state, { me: 'paul' });
    assert.deepEqual(plain.speakers.map((row) => [row.canAdd, row.canRemove, row.inGroup, row.here]), Array.from({ length: 5 }, () => [false, false, false, false]));
    assert.equal(speaker(plain, 's2').canForget, true);
  });

  test('a state with nothing in it, or none at all, is a panel with nothing in it', () => {
    assert.deepEqual(core.panelView({ groups: [], speakers: [] }, { me: 'paul' }), { groups: [], speakers: [] });
    assert.deepEqual(core.panelView(null, { me: 'paul' }), { groups: [], speakers: [] });
    assert.deepEqual(core.panelView({}, { me: 'paul' }), { groups: [], speakers: [] });
  });

  test('a label is a key, with its params when it has any', () => {
    assert.deepEqual(core.label('speakers.noticeGone'), { key: 'speakers.noticeGone' });
    assert.deepEqual(core.label('speakers.badge', { name: 'x' }), { key: 'speakers.badge', params: { name: 'x' } });
  });
});
