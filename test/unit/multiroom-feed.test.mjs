/**
 * src/state/multiroom-feed.js: the multiroom state as clients follow it, on
 * timers the test fires and a set of engine events the test sends. The same
 * feed behind the real route, a real server and a real engine is in
 * test/integration/multiroom-api.test.mjs.
 *
 * What these pin:
 *
 *   - the state is the engine's last `state` event; when there is none the
 *     engine is asked, once however many ask at the same moment, and what it
 *     answers is kept
 *   - the revision is this server's own: it begins at the clock, goes up by
 *     one with every change, and does not go back when the engine restarts
 *     and counts from zero again
 *   - a client that holds another revision than the current one is answered
 *     at once; one that holds the current one waits for a change, and no
 *     longer than the poll time
 *   - the same engine revision twice is the same state: nobody is woken
 *   - an engine that starts or goes is a change, and what was held of the old
 *     one is not shown as the new one's
 *   - there is a limit to how many wait the whole poll time, for one account
 *     and in all: one that comes on top waits a short time instead, and
 *     nobody is pushed out for it
 *   - a client that goes away is let go of, and a closed feed answers
 *     everyone and asks the engine nothing more
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createFeed, POLL_MS, CROWDED_POLL_MS, MAX_WAITING, MAX_WAITING_PER_USER } from '../../src/state/multiroom-feed.js';
import { fakeTimers, settle } from '../helpers/multiroom-fakes.mjs';

// A time limit on every suite here. These tests wait for answers, and an answer that never
// comes (the very thing some of them are about) would otherwise hold the run up for ever:
// Node's test runner does not give up on a promise that is never settled. With a limit, that
// is a test that fails.
const LIMIT = { timeout: 30_000 };

const START = 1_765_000_000_000;
const stateOf = (name) => ({ at: 1, groups: [{ id: name }], speakers: [] });

function setup(options = {}) {
  const events = new EventEmitter();
  const timers = fakeTimers();
  const asked = [];
  const env = { events, timers, asked, reply: { rev: 4, state: stateOf('asked') }, fails: null, held: null };
  env.feed = createFeed({
    events, timers,
    now: () => START,
    request: (cmd, params) => {
      asked.push([cmd, params]);
      if (env.fails !== null) { return Promise.reject(env.fails); }
      if (env.held !== null) { return new Promise((resolve) => { env.held.push(() => resolve(env.reply)); }); }
      return Promise.resolve(env.reply);
    },
    ...options,
  });
  env.says = (rev, name) => events.emit('engine-event', { event: 'state', rev, state: stateOf(name) });
  /** Has this wait been answered? */
  env.answered = async (waiting) => {
    let done = false;
    waiting.done.then(() => { done = true; });
    await settle(2);
    return done;
  };
  return env;
}

describe('multiroom feed: the state and its revision', LIMIT, () => {
  test('the numbers: a poll is under the half minute a proxy gives an idle request', () => {
    assert.deepEqual({ POLL_MS, CROWDED_POLL_MS, MAX_WAITING, MAX_WAITING_PER_USER }, { POLL_MS: 25_000, CROWDED_POLL_MS: 2000, MAX_WAITING: 256, MAX_WAITING_PER_USER: 16 });
  });

  test('with nothing held the engine is asked, once for everyone who asks at that moment, and its answer is kept', async () => {
    const env = setup();
    env.held = [];
    assert.equal(env.feed.rev, START, 'the revision begins at the clock');
    const both = [env.feed.current(), env.feed.current()];
    await settle(2);
    assert.deepEqual(env.asked, [['state.get', {}]], 'one question, however many are waiting for it');
    env.held.shift()();
    assert.deepEqual(await Promise.all(both), [{ rev: START + 1, state: stateOf('asked') }, { rev: START + 1, state: stateOf('asked') }]);
    assert.deepEqual(await env.feed.current(), { rev: START + 1, state: stateOf('asked') });
    assert.equal(env.asked.length, 1, 'and it is not asked again while its answer is held');
  });

  test('the engine\'s state events are the state from then on, each a revision of this server\'s own', async () => {
    const env = setup();
    env.says(1, 'first');
    assert.deepEqual(await env.feed.current(), { rev: START + 1, state: stateOf('first') });
    env.says(2, 'second');
    env.says(7, 'third');
    assert.deepEqual(await env.feed.current(), { rev: START + 3, state: stateOf('third') }, 'one up for each change, whatever the engine\'s own number did');
    assert.deepEqual(env.asked, [], 'the engine was never asked');
    // Other events are not the state's business, whatever they carry, and neither is a state event with no state in it.
    env.events.emit('engine-event', { event: 'track-started', group: 'g', item: {} });
    env.events.emit('engine-event', { event: 'track-finished', group: 'g', rev: 8, state: stateOf('not the state') });
    env.events.emit('engine-event', { rev: 8, state: stateOf('not an event at all') });
    env.events.emit('engine-event', null);
    env.events.emit('engine-event', { event: 'state', rev: 8, state: null });
    env.events.emit('engine-event', { event: 'state', rev: 9 });
    env.events.emit('engine-event', { event: 'state', rev: 10, state: 'playing' });
    assert.deepEqual(await env.feed.current(), { rev: START + 3, state: stateOf('third') });
  });

  test('the same engine revision again is the same state: it is kept, and nobody is woken', async () => {
    const env = setup();
    env.says(5, 'once');
    const waiting = env.feed.wait(START + 1, 'paul');
    env.says(5, 'the same again, a moment later');
    assert.equal(await env.answered(waiting), false);
    assert.equal(env.feed.rev, START + 1);
    assert.deepEqual((await env.feed.current()).state, stateOf('the same again, a moment later'), 'the later telling of it is the one that is held');
    env.says(6, 'news');
    assert.equal(await env.answered(waiting), true);
  });

  test('an answer that is older than what the engine has said meanwhile is not put in its place', async () => {
    const env = setup();
    env.held = [];
    env.reply = { rev: 3, state: stateOf('asked at three') };
    const asking = env.feed.current();
    await settle(2);
    env.says(4, 'said at four');
    env.held.shift()();
    assert.deepEqual(await asking, { rev: START + 1, state: stateOf('said at four') });

    // One that is as new, or newer, is.
    const again = setup();
    again.held = [];
    again.reply = { rev: 9, state: stateOf('asked at nine') };
    const second = again.feed.current();
    await settle(2);
    again.says(4, 'said at four');
    again.held.shift()();
    assert.deepEqual(await second, { rev: START + 2, state: stateOf('asked at nine') });
  });

  test('asked for afresh, the engine is asked whatever is held: what it answers is the state from then on', async () => {
    const env = setup();
    env.says(4, 'said at four');
    // The engine has changed since and has not said so yet: a client that asks plainly is shown it as it is.
    env.reply = { rev: 6, state: stateOf('asked at six') };
    assert.deepEqual(await env.feed.fresh(), { rev: START + 2, state: stateOf('asked at six') });
    assert.deepEqual(await env.feed.current(), { rev: START + 2, state: stateOf('asked at six') }, 'and so is everyone after it');
    // The event for that same change arrives a moment later: nobody's news.
    const waiting = env.feed.wait(START + 2, 'paul');
    env.says(6, 'asked at six');
    assert.equal(await env.answered(waiting), false);
    // Nothing has changed: the answer is the same revision, and nobody is woken for it.
    assert.deepEqual(await env.feed.fresh(), { rev: START + 2, state: stateOf('asked at six') });
    assert.equal(await env.answered(waiting), false);
    assert.equal(env.asked.length, 2, 'asked each time');
    // Something has: whoever waits is told without waiting for the engine's own word.
    env.reply = { rev: 7, state: stateOf('asked at seven') };
    assert.equal((await env.feed.fresh()).rev, START + 3);
    assert.equal(await env.answered(waiting), true);
    // Two that ask at the same moment share one question.
    env.held = [];
    const both = [env.feed.fresh(), env.feed.fresh()];
    await settle(2);
    assert.equal(env.asked.length, 4);
    env.held.shift()();
    assert.deepEqual((await Promise.all(both)).map((answer) => answer.rev), [START + 3, START + 3]);
  });

  test('an engine that starts, or goes, is a change, and what was held of the old one is asked for anew', async () => {
    for (const what of ['ready', 'exit']) {
      const env = setup();
      env.says(40, 'the old engine');
      const waiting = env.feed.wait(START + 1, 'paul');
      env.events.emit(what, { pid: 1 });
      assert.equal(await env.answered(waiting), true, `${what}: whoever waits is told`);
      assert.equal(env.feed.rev, START + 2, `${what}: the revision goes on, and never back`);
      env.reply = { rev: 0, state: stateOf('the new engine') };
      assert.deepEqual(await env.feed.current(), { rev: START + 3, state: stateOf('the new engine') }, `${what}: a new engine counts from zero, and that is no older than nothing`);
      assert.equal(env.asked.length, 1);
    }
  });

  test('an engine that cannot be asked: the question fails for whoever asked, and the next one asks again', async () => {
    const env = setup();
    env.fails = Object.assign(new Error('The multiroom engine is not running'), { status: 503 });
    await assert.rejects(env.feed.current(), /is not running/);
    await assert.rejects(env.feed.current(), /is not running/);
    assert.equal(env.asked.length, 2, 'a failure is not kept as an answer');
    env.fails = null;
    assert.deepEqual((await env.feed.current()).state, stateOf('asked'));
    // An answer with no state in it is no answer.
    const empty = setup();
    empty.reply = { rev: 1 };
    await assert.rejects(empty.feed.current(), /gave no state/);
    empty.reply = null;
    await assert.rejects(empty.feed.current(), /gave no state/);
  });
});

describe('multiroom feed: waiting for a change', LIMIT, () => {
  test('a client with no revision, or with any but the current one, is answered at once', async () => {
    const env = setup();
    env.says(1, 'now');
    for (const since of [undefined, null, START, START + 2, 0, 12.5, Number.NaN]) {
      const waiting = env.feed.wait(since, 'paul');
      assert.equal(await env.answered(waiting), true, `since ${since}`);
    }
    assert.equal(env.feed.waiting, 0);
    assert.equal(env.timers.timeouts.size, 0, 'and no timer is left behind for any of them');
  });

  test('a client that holds the current revision waits for the next change, and no longer than the poll time', async () => {
    const env = setup();
    env.says(1, 'now');
    const changed = env.feed.wait(START + 1, 'paul');
    const quiet = env.feed.wait(START + 1, 'anna');
    assert.equal(await env.answered(changed), false);
    assert.equal(env.feed.waiting, 2);
    assert.deepEqual([...env.timers.timeouts.values()].map((timer) => timer.ms), [POLL_MS, POLL_MS]);

    // Nothing changes for the whole poll time: it is answered all the same, as it stands.
    const [first] = env.timers.timeouts.keys();
    env.timers.timeouts.get(first).fn();
    assert.equal(await env.answered(changed), true);
    assert.equal(await env.answered(quiet), false, 'each has its own time');
    assert.equal(env.feed.rev, START + 1, 'no change was made up for it');

    env.says(2, 'changed');
    assert.equal(await env.answered(quiet), true);
    assert.equal(env.feed.waiting, 0);
  });

  test('one change answers everyone who was waiting, and their timers are gone', async () => {
    const env = setup();
    env.says(1, 'now');
    const all = ['paul', 'paul', 'anna'].map((who) => env.feed.wait(START + 1, who));
    env.says(2, 'changed');
    assert.deepEqual(await Promise.all(all.map((waiting) => env.answered(waiting))), [true, true, true]);
    assert.equal(env.timers.timeouts.size, 0);
  });

  test('a wait does not keep a server that is going from going: its timer is not one the process waits for', () => {
    let unreferenced = 0;
    const real = { setTimeout: (_fn, _ms) => ({ unref() { unreferenced += 1; } }), clearTimeout: () => {} };
    const env = setup({ timers: real });
    env.says(1, 'now');
    env.feed.wait(START + 1, 'paul');
    env.feed.wait(START + 1, 'anna');
    assert.equal(unreferenced, 2);
  });

  test('a client that goes away is let go of', async () => {
    const env = setup();
    env.says(1, 'now');
    const waiting = env.feed.wait(START + 1, 'paul');
    waiting.cancel();
    assert.equal(env.feed.waiting, 0);
    assert.equal(env.timers.timeouts.size, 0);
    assert.equal(await env.answered(waiting), true, 'its handler goes on, to find that nobody is there');
    waiting.cancel();   // a second time, as when the answer has been sent: nothing to let go of
    env.says(2, 'changed');
    assert.equal(env.feed.waiting, 0);
  });

  /** How long each pending wait is for, in the order they came. */
  const times = (env) => [...env.timers.timeouts.values()].map((timer) => timer.ms);

  test('past the limit for one account, one more waits a short time instead; nobody is pushed out, and other accounts are left alone', async () => {
    const env = setup({ maxWaitingPerUser: 2, maxWaiting: 10 });
    env.says(1, 'now');
    const first = env.feed.wait(START + 1, 'paul');
    const second = env.feed.wait(START + 1, 'paul');
    const other = env.feed.wait(START + 1, 'anna');
    const third = env.feed.wait(START + 1, 'paul');
    const fourth = env.feed.wait(START + 1, 'paul');
    // (Answering the one that had waited longest made the tabs of one account answer each other in a circle.)
    assert.deepEqual(await Promise.all([first, second, other, third, fourth].map((waiting) => env.answered(waiting))), [false, false, false, false, false]);
    assert.equal(env.feed.waiting, 5);
    assert.deepEqual(times(env), [POLL_MS, POLL_MS, POLL_MS, CROWDED_POLL_MS, CROWDED_POLL_MS]);
    // The short time passes: those are answered as things stand, and the rest wait on.
    assert.equal(env.timers.fire(CROWDED_POLL_MS), 2);
    assert.deepEqual(await Promise.all([first, second, other, third, fourth].map((waiting) => env.answered(waiting))), [false, false, false, true, true]);
    assert.equal(env.feed.rev, START + 1, 'no change was made up for them');
    // One of his goes away: there is room for one more of his that waits the whole time, and for no more than one.
    first.cancel();
    env.feed.wait(START + 1, 'paul');
    env.feed.wait(START + 1, 'paul');
    assert.deepEqual(times(env), [POLL_MS, POLL_MS, POLL_MS, CROWDED_POLL_MS]);
  });

  test('past the limit for everyone, one more waits a short time instead, whoever it is', async () => {
    const env = setup({ maxWaitingPerUser: 5, maxWaiting: 3 });
    env.says(1, 'now');
    const waits = ['a', 'b', 'c', 'd', 'a'].map((who) => env.feed.wait(START + 1, who));
    assert.deepEqual(times(env), [POLL_MS, POLL_MS, POLL_MS, CROWDED_POLL_MS, CROWDED_POLL_MS]);
    assert.equal(env.feed.waiting, 5, 'the short waits are waits too, and are counted as such');
    // A change answers every one of them alike.
    env.says(2, 'changed');
    assert.deepEqual(await Promise.all(waits.map((waiting) => env.answered(waiting))), [true, true, true, true, true]);
    assert.equal(env.timers.timeouts.size, 0);
  });

  test('only those that wait the whole time take up room: short waits keep nobody out', () => {
    const env = setup({ maxWaitingPerUser: 1, maxWaiting: 2 });
    env.says(1, 'now');
    env.feed.wait(START + 1, 'paul');
    for (let i = 0; i < 5; i++) { env.feed.wait(START + 1, 'paul'); }
    // Six of his are waiting, one of them the whole time: she is the second of two, not the seventh.
    env.feed.wait(START + 1, 'anna');
    env.feed.wait(START + 1, 'eve');
    assert.deepEqual(times(env), [POLL_MS, ...Array(5).fill(CROWDED_POLL_MS), POLL_MS, CROWDED_POLL_MS]);
    // The short time is never longer than the poll time itself.
    const quick = setup({ pollMs: 500, maxWaitingPerUser: 1 });
    quick.says(1, 'now');
    quick.feed.wait(START + 1, 'paul');
    quick.feed.wait(START + 1, 'paul');
    assert.deepEqual(times(quick), [500, 500]);
    const slow = setup({ pollMs: 5000, crowdedPollMs: 700, maxWaitingPerUser: 1 });
    slow.says(1, 'now');
    slow.feed.wait(START + 1, 'paul');
    slow.feed.wait(START + 1, 'paul');
    assert.deepEqual(times(slow), [5000, 700]);
  });
});

describe('multiroom feed: a change that is not the engine\'s', LIMIT, () => {
  test('touched, the feed has a new revision and everyone waiting is answered; what is held of the engine is kept', async () => {
    const env = setup();
    env.says(1, 'said');
    const rev = env.feed.rev;
    const waiting = [env.feed.wait(rev, 'paul'), env.feed.wait(rev, 'anna')];
    assert.equal(await env.answered(waiting[0]), false);
    env.feed.touch();
    assert.equal(env.feed.rev, rev + 1);
    assert.deepEqual([await env.answered(waiting[0]), await env.answered(waiting[1])], [true, true]);
    assert.equal(env.feed.waiting, 0);
    assert.equal(env.timers.timeouts.size, 0);
    // The engine has said nothing new, and is not asked: the state is the one that was held.
    assert.deepEqual(await env.feed.current(), { rev: rev + 1, state: stateOf('said') });
    assert.deepEqual(env.asked, []);
    // A client that holds the revision from before is behind, and is answered at once.
    assert.equal(await env.answered(env.feed.wait(rev, 'paul')), true);
    assert.equal(await env.answered(env.feed.wait(rev + 1, 'paul')), false);
  });

  test('a closed feed is not touched', () => {
    const env = setup();
    const rev = env.feed.rev;
    env.feed.close();
    env.feed.touch();
    assert.equal(env.feed.rev, rev);
  });

  test('whom the limit is counted for need not be a name: two invites are two, and neither is an account called the same', () => {
    const env = setup({ maxWaitingPerUser: 2 });
    const rev = env.feed.rev;
    const [one, two] = [{ id: 'one' }, { id: 'one' }];   // alike, and not the same invite
    for (const who of [one, one, two, two, 'one', 'one']) { env.feed.wait(rev, who); }
    assert.deepEqual([...env.timers.timeouts.values()].map((timer) => timer.ms), new Array(6).fill(POLL_MS), 'each of the three has its two');
    for (const who of [one, two, 'one']) { env.feed.wait(rev, who); }
    assert.deepEqual([...env.timers.timeouts.values()].map((timer) => timer.ms).slice(6), new Array(3).fill(CROWDED_POLL_MS), 'and the third of each waits the short time');
  });
});

describe('multiroom feed: the server stops or reboots', LIMIT, () => {
  test('a closed feed answers everyone, hears nothing more, and does not ask the engine again', async () => {
    const closedError = () => Object.assign(new Error('The server is restarting'), { status: 503 });
    const env = setup({ closedError });
    env.says(1, 'now');
    const waiting = env.feed.wait(START + 1, 'paul');
    env.feed.close();
    assert.equal(await env.answered(waiting), true);
    assert.equal(env.feed.closed, true);
    assert.equal(env.timers.timeouts.size, 0);
    await assert.rejects(env.feed.current(), (err) => err.message === 'The server is restarting' && err.status === 503, 'nobody is shown a state after that');
    await assert.rejects(env.feed.fresh(), /The server is restarting/);
    assert.deepEqual(env.asked, [], 'a request that woke up to a closing server would otherwise start the engine again');
    assert.equal(await env.answered(env.feed.wait(env.feed.rev, 'paul')), true, 'nobody waits on a closed feed');
    for (const name of ['engine-event', 'ready', 'exit']) { assert.equal(env.events.listenerCount(name), 0, name); }
    env.feed.close();   // twice is once
  });

  test('a question that was on its way when the feed closed fails like any other, and its answer is not kept', async () => {
    const env = setup({ closedError: () => new Error('The server is restarting') });
    env.held = [];
    const asking = env.feed.current();
    await settle(2);
    env.feed.close();
    env.held.shift()();
    await assert.rejects(asking, /The server is restarting/);
  });
});
