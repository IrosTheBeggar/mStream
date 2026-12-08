/**
 * src/multiroom/groups.js: who plays what, and with whom. The real queue and
 * the real scheduler are underneath, on a clock the test moves, with stand-ins
 * for ffmpeg, for the connections and for the saved state
 * (test/helpers/multiroom-fakes.mjs). The same thing over real sockets, with
 * the real ffmpeg, is test/integration/multiroom-playback.test.mjs.
 *
 * What these pin:
 *
 *   - the group volume rule
 *   - every client is in exactly one group: alone in a stopped one until it is
 *     put in a group, which its address can ask for (its own account's only)
 *     and which is remembered for when it reconnects
 *   - play, pause, stop, seek, next and previous, and what each one tells the
 *     speakers, in the order the spec wants it: playback declared before a
 *     group is said to play, a stream ended before playback is dropped
 *   - track-started and track-finished are about plays: a pause and a seek go
 *     on with the same play, a skip ends it, a track that plays out completes
 *   - a speaker that becomes unavailable, or leaves, sits alone until the next
 *     start of playback; one that connects or is added while a group plays
 *     joins it; one whose connection closes is simply gone
 *   - the state says a speaker plays from the moment it is sent audio: that
 *     moment is a change of its own, told and not saved
 *   - a group nobody listens to is paused after a while, where its last
 *     listener left, and what played to nobody is not reported as played
 *   - the only listener stepping out pauses the group at once
 *   - where a file is on disk never leaves the engine, in an error either
 *   - a queue edit while playing is not heard, unless it changes what the
 *     scheduler has already taken: then the audio is prepared again
 *   - what is saved, and that a group that was playing comes back paused
 *   - the limits, and what each command refuses
 */

import { describe, test as nodeTest } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  createGroups, spreadVolume, publicItem, publicReason, refusal,
  MAX_GROUPS, MAX_DEFAULT_GROUPS, MAX_PLAYING, MAX_NAME_BYTES, STATE_EVENT_DELAY_MS, CHECKPOINT_MS, EMPTY_GRACE_MS, PREVIOUS_RESTARTS_AFTER_MS, MAX_QUEUE_PAGE,
  MAX_SPEAKERS_PER_ACCOUNT, MAX_KNOWN_SPEAKERS,
} from '../../src/multiroom/groups.js';
import { MAX_ITEMS, MAX_DURATION_MS } from '../../src/multiroom/queue.js';
import { createScheduler, TICK_MS, MIN_LEAD_MS, COMMIT_MS, SOCKET_HIGH_WATER_BYTES } from '../../src/multiroom/scheduler.js';
import { fakeClock, fakeTimers, fakeLibrary, fakeEncoders, fakeConnection, fakeStore, settle, readFrame, violations, FLAC } from '../helpers/multiroom-fakes.mjs';
import { SETTLE_US } from '../../src/multiroom/roles/metadata.js';

/**
 * Every test ends with the same check: nothing was asked of a connection that
 * a real one refuses (audio outside a stream, a stream/start it is not ready
 * for, anything after its socket closed). A real connection answers those with
 * `false` and sends nothing, so neither the groups nor a scheduler would notice.
 */
function test(name, fn) {
  return nodeTest(name, async (t) => {
    violations.length = 0;
    await fn(t);
    assert.deepEqual(violations, [], 'a connection was sent something a real one would have refused');
  });
}

const SECOND = 44100;
const file = (name) => path.resolve('/music', `${name}.flac`);
const SECONDS = { a: 10, b: 6, c: 4, long: 300 };
const MARKER = { a: 1, b: 2, c: 3, long: 9 };
const item = (name, extra = {}) => ({ file: file(name), path: `Library/${name}.flac`, title: name, artist: 'Someone', album: 'Something', durationMs: SECONDS[name] * 1000, art: `${name}.jpg`, by: 'paul', ...extra });
const WALL = 1_700_000_000_000;

function setup({ saved = undefined, broken = [] } = {}) {
  const clock = fakeClock();
  const timers = fakeTimers();
  const tracks = Object.fromEntries(Object.keys(SECONDS).map((name) => [file(name), broken.includes(name) ? { fail: 'start' } : { frames: SECONDS[name] * SECOND, marker: MARKER[name] }]));
  const library = fakeLibrary(tracks);
  const encoders = fakeEncoders();
  const store = fakeStore(saved);
  const events = [];
  const logs = [];
  // `wall` is the time of day, which a test may move on; `brokenStart` makes a scheduler's start() throw, and
  // `mistake` makes the next event the groups send throw, once: a mistake somewhere in what a hook does.
  // `tracks` is what the library can decode, by file: a test may break one that played a moment ago.
  // `schedulers` is every scheduler a group has made, with the hooks it was given: [{ scheduler, hooks }].
  const env = { clock, timers, tracks, library, encoders, store, events, logs, ffmpeg: '/the/ffmpeg', wall: WALL, brokenStart: false, mistake: false, schedulers: [] };
  env.groups = createGroups({
    clock, store, timers,
    wallClock: () => env.wall,
    log: (level, message) => logs.push([level, message]),
    emit: (event) => {
      if (env.mistake) {
        env.mistake = false;
        throw new TypeError('something in here is broken');
      }
      events.push(event);
    },
    ffmpegPath: () => env.ffmpeg,
    scheduler: (options) => {
      const scheduler = createScheduler({ ...options, timers, createDecoder: library.createDecoder, createEncoder: encoders.createEncoder });
      env.schedulers.push({ scheduler, hooks: options.hooks });
      const start = scheduler.start;
      scheduler.start = (first) => {
        if (env.brokenStart) { throw new Error('the scheduler could not start'); }
        return start(first);
      };
      return scheduler;
    },
  });
  env.ask = (command, params = {}) => env.groups.commands[command](params);
  /** A connection's socket closes, and the listener says so. */
  env.gone = (connection) => {
    connection.close();
    env.groups.speakers.gone(connection);
  };
  /** A speaker does what it was told (a volume, a mute) and reports its new state. */
  env.obeyed = (...connections) => {
    for (const connection of connections) {
      connection.obey();
      env.groups.speakers.changed(connection);
    }
  };
  env.group = (id) => env.groups.snapshot().groups.find((g) => g.id === id);
  env.speaker = (id) => env.groups.snapshot().speakers.find((s) => s.id === id);
  env.happened = (kind) => events.filter((event) => event.event === kind);
  return env;
}

/** A client connects, as the listener would report it: it says hello, is told its group, and is active. */
function connect(env, id, { requested = null, ...options } = {}) {
  const connection = fakeConnection(id, options);
  connection.setGroup(env.groups.speakers.join(connection, requested));
  env.groups.speakers.activated(connection);
  return connection;
}

/**
 * A client that has connected and been activated and has not yet said what
 * state it is in, as every real one is for a moment: not available, and its
 * player unknown.
 */
function connectSilent(env, id, { requested = null, ...options } = {}) {
  const connection = fakeConnection(id, options);
  connection.hasState = false;
  connection.available = false;
  connection.setGroup(env.groups.speakers.join(connection, requested));
  env.groups.speakers.activated(connection);
  return connection;
}

/** Its first client/state arrives: it is free, or in use by something else. */
function reports(env, connection, { available = true } = {}) {
  connection.hasState = true;
  connection.available = available;
  env.groups.speakers.changed(connection);
}

/** The play events so far, in order: [event, title, completed, playedMs or positionMs]. */
const plays = (env) => env.events.filter((e) => e.event === 'track-started' || e.event === 'track-finished')
  .map((e) => (e.event === 'track-started' ? ['started', e.item.title, e.positionMs] : ['finished', e.item.title, e.completed, e.playedMs]));

/** Let exactly `ms` pass, a tick of the schedulers at a time. */
async function run(env, ms) {
  for (let left = ms; left > 0; left -= TICK_MS) {
    env.clock.advanceMs(Math.min(TICK_MS, left));
    env.timers.turn(TICK_MS);
    await settle(2);
  }
}

/** paul's group with speakers in it and tracks in its queue, playing. */
async function playing(env, { speakers = ['kitchen', 'hall'], tracks = ['a', 'b', 'c'] } = {}) {
  const { group } = env.ask('group.default', { user: 'paul' });
  const connections = speakers.map((id) => connect(env, id, { requested: group }));
  const { ids } = env.ask('queue.add', { group, items: tracks.map((name) => item(name)) });
  env.ask('play', { group });
  await settle();
  return { group, connections, ids };
}

const lastAudio = (connection) => readFrame(connection.audio.at(-1).data);
const firstAudioAfter = (connection, kind) => {
  const at = connection.log.findLastIndex(([k]) => k === kind);
  const next = connection.log.slice(at + 1).find(([k]) => k === 'audio');
  return readFrame(connection.audio.find((chunk) => chunk.ts === next[1] && connection.audio.indexOf(chunk) >= connection.log.slice(0, at).filter(([k]) => k === 'audio').length).data);
};

describe('multiroom groups: the group volume rule', () => {
  test('every speaker moves by the same amount, and the mean lands on what was asked for', () => {
    assert.deepEqual(spreadVolume([50, 50], 70), [70, 70]);
    assert.deepEqual(spreadVolume([20, 80], 60), [30, 90]);
    assert.deepEqual(spreadVolume([33, 34, 35], 50), [49, 50, 51]);
    assert.deepEqual(spreadVolume([60], 25), [25]);
    assert.deepEqual(spreadVolume([40, 60], 50), [40, 60], 'already there: nothing moves');
    assert.deepEqual(spreadVolume([10, 20, 31], 50), [40, 50, 61], 'each to the nearest whole number: 29.67 more');
  });

  test('what a speaker at its limit cannot take is shared out among the others', () => {
    assert.deepEqual(spreadVolume([90, 50], 90), [100, 80]);
    assert.deepEqual(spreadVolume([10, 50], 10), [0, 20]);
    assert.deepEqual(spreadVolume([95, 90, 10], 85), [100, 100, 55]);
    assert.deepEqual(spreadVolume([10, 90], 0), [0, 0]);
    assert.deepEqual(spreadVolume([10, 90], 100), [100, 100]);
    assert.deepEqual(spreadVolume([100, 100], 100), [100, 100]);
  });

  test('a target outside 0 to 100 is the nearest end, and no speakers is no work', () => {
    assert.deepEqual(spreadVolume([30, 60], 150), [100, 100]);
    assert.deepEqual(spreadVolume([30, 60], -5), [0, 0]);
    assert.deepEqual(spreadVolume([], 50), []);
  });
});

describe('multiroom groups: where a client sits', { timeout: 60_000 }, () => {
  test('a client nobody has grouped sits alone, in a stopped group that is its own and is not listed', () => {
    const env = setup();
    const one = connect(env, 'one', { name: 'Kitchen' });
    const two = connect(env, 'two');
    assert.match(one.group.id, /^[A-Za-z0-9_-]{43}$/);
    assert.deepEqual({ name: one.group.name, playbackState: one.group.playbackState }, { name: 'Kitchen', playbackState: 'stopped' });
    assert.notEqual(one.group.id, two.group.id);
    assert.deepEqual(one.kinds(), ['group'], 'told its group once, and nothing else');
    // Of the commands a speaker takes, the two that are for anyone to use are shown.
    const amp = connect(env, 'amp', { state: { commands: ['mute', 'set_output_delay', 'set_multichannel_group'] } });
    assert.deepEqual(env.speaker('amp').settable, ['mute']);
    env.gone(amp);
    const state = env.groups.snapshot();
    assert.deepEqual(state.groups, []);
    assert.deepEqual(state.speakers, [
      { id: 'one', name: 'Kitchen', user: 'paul', group: null, connected: true, away: false, playing: false, volume: 100, muted: false, settable: ['volume', 'mute'] },
      { id: 'two', name: 'two', user: 'paul', group: null, connected: true, away: false, playing: false, volume: 100, muted: false, settable: ['volume', 'mute'] },
    ]);
    assert.equal(state.at, WALL);
  });

  test('a client that is not a speaker sits alone too, and is not remembered', () => {
    const env = setup();
    const { group } = env.ask('group.default', { user: 'paul' });
    const remote = connect(env, 'remote', { player: false, requested: group });
    assert.notEqual(remote.group.id, group, 'not even in a group it asked for');
    assert.deepEqual(env.groups.snapshot().speakers, []);
    env.groups.speakers.changed(remote);
    env.groups.speakers.left(remote);
    env.gone(remote);
    assert.deepEqual(env.store.saved().speakers, []);
  });

  test('each account has a group that is made the first time it is asked for', () => {
    const env = setup();
    const first = env.ask('group.default', { user: 'paul' });
    assert.equal(first.created, true);
    assert.match(first.group, /^[A-Za-z0-9_-]{43}$/);
    assert.deepEqual(env.ask('group.default', { user: 'paul' }), { group: first.group, created: false });
    const other = env.ask('group.default', { user: 'anna' });
    assert.notEqual(other.group, first.group);
    assert.deepEqual(env.groups.snapshot().groups.map((g) => [g.name, g.owner, g.kind, g.state]), [['paul', 'paul', 'default', 'stopped'], ['anna', 'anna', 'default', 'stopped']]);
    // An account's name can be longer than a group's name may be, and hold what a name may not.
    const long = env.ask('group.default', { user: `${'é'.repeat(40)}\n` });
    assert.equal(env.group(long.group).name, 'é'.repeat(32), 'cut to 64 bytes, between characters');
    assert.equal(env.group(env.ask('group.default', { user: '\t\n' }).group).name, 'Music');
    assert.equal(env.group(env.ask('group.default', { user: ' spaced\u007f ' }).group).name, 'spaced', 'without what is not text, and without the space around it');
    for (const user of [undefined, '', 5, 'x'.repeat(513)]) { assert.throws(() => env.ask('group.default', { user }), /user is the name of an account/); }
  });

  test('groups are made, renamed and deleted by hand as well', () => {
    const env = setup();
    const { group } = env.ask('group.create', { owner: 'paul', name: 'Downstairs' });
    assert.deepEqual([env.group(group).name, env.group(group).kind], ['Downstairs', 'user']);
    const speaker = connect(env, 'kitchen', { requested: group });
    env.ask('group.rename', { group, name: 'Ground floor' });
    assert.deepEqual(speaker.group, { id: group, name: 'Ground floor', playbackState: 'stopped' }, 'its speakers are told the new name');
    for (const name of [undefined, '', '   ', 7, 'x'.repeat(MAX_NAME_BYTES + 1), 'two\nlines', 'rub\u007fout', 'é'.repeat(33)]) {
      assert.throws(() => env.ask('group.create', { owner: 'paul', name }), /a group's name is plain text of at most 64 bytes/, JSON.stringify(name));
      assert.throws(() => env.ask('group.rename', { group, name }), /a group's name/);
    }
    assert.throws(() => env.ask('group.create', { name: 'Nobody\'s' }), /owner is the name of an account/);
    assert.throws(() => env.ask('group.rename', { group: 'nope', name: 'x' }), /no such group/);
    assert.throws(() => env.ask('group.delete', {}), /no such group/);

    env.ask('group.delete', { group });
    assert.equal(env.group(group), undefined);
    assert.notEqual(speaker.group.id, group, 'its speaker sits alone again');
    assert.equal(speaker.group.playbackState, 'stopped');
    assert.equal(env.speaker('kitchen').group, null);
  });

  test('a speaker gets the group its address asks for only when that group is its own account\'s', () => {
    const env = setup();
    const mine = env.ask('group.default', { user: 'paul' }).group;
    const hers = env.ask('group.default', { user: 'anna' }).group;
    const ok = connect(env, 'kitchen', { requested: mine });
    assert.deepEqual(ok.group, { id: mine, name: 'paul', playbackState: 'stopped' });
    assert.deepEqual(env.group(mine).speakers, ['kitchen']);
    const no = connect(env, 'intruder', { requested: hers });
    assert.notEqual(no.group.id, hers);
    assert.deepEqual(env.group(hers).speakers, []);
    assert.ok(env.logs.some(([level, message]) => level === 'info' && /asked for a group that is not one of that account's/.test(message)));
    const nowhere = connect(env, 'lost', { requested: 'no-such-group' });
    assert.equal(env.speaker('lost').group, null);
    assert.equal(nowhere.group.playbackState, 'stopped');
  });

  test('where a speaker belongs is remembered: it is back in its group when it reconnects', () => {
    const env = setup();
    const { group } = env.ask('group.default', { user: 'paul' });
    const first = connect(env, 'kitchen', { requested: group });
    env.gone(first);
    assert.deepEqual(env.speaker('kitchen'), { id: 'kitchen', name: 'kitchen', user: 'paul', group, connected: false, away: false, playing: false, volume: null, muted: null, settable: [] });
    assert.equal(env.group(group).listening, 0);

    const again = connect(env, 'kitchen');
    assert.equal(again.group.id, group, 'with no group in its address this time');
    assert.equal(env.group(group).listening, 1);
    // An address that asks for a group it may not have changes nothing about where it belongs.
    env.gone(again);
    assert.equal(connect(env, 'kitchen', { requested: 'no-such-group' }).group.id, group);
    // The same key under another account is another account's speaker: it does not inherit the place.
    const other = connect(env, 'kitchen', { user: 'anna' });
    assert.notEqual(other.group.id, group);
    assert.equal(env.speaker('kitchen').user, 'anna');
  });

  test('speakers are put in a group and taken out of it by hand; a speaker belongs to one group at most', () => {
    const env = setup();
    const downstairs = env.ask('group.create', { owner: 'paul', name: 'Downstairs' }).group;
    const upstairs = env.ask('group.create', { owner: 'paul', name: 'Upstairs' }).group;
    const kitchen = connect(env, 'kitchen');
    const hall = connect(env, 'hall');
    assert.deepEqual(env.ask('group.speakers', { group: downstairs, add: ['kitchen', 'hall'] }), { speakers: ['kitchen', 'hall'] });
    assert.equal(kitchen.group.id, downstairs);
    assert.deepEqual(env.ask('group.speakers', { group: upstairs, add: ['hall'] }), { speakers: ['hall'] });
    assert.equal(hall.group.id, upstairs);
    assert.deepEqual(env.group(downstairs).speakers, ['kitchen']);
    assert.deepEqual(env.ask('group.speakers', { group: downstairs, remove: ['kitchen', 'hall', 'nobody'] }), { speakers: [] }, 'one that is not in this group is not taken out of its own');
    assert.equal(hall.group.id, upstairs);
    assert.notEqual(kitchen.group.id, downstairs);
    assert.equal(env.speaker('kitchen').group, null);

    // One that has not said yet what state it is in is not one that is in use: it gets its seat.
    const silent = connectSilent(env, 'attic');
    env.ask('group.speakers', { group: downstairs, add: ['attic'] });
    assert.deepEqual([silent.group.id, env.speaker('attic').away], [downstairs, false]);
    env.ask('group.speakers', { group: downstairs, remove: ['attic'] });
    env.gone(silent);

    assert.throws(() => env.ask('group.speakers', { group: downstairs, add: ['nobody'] }), /no such speaker/);
    assert.throws(() => env.ask('group.speakers', { group: downstairs, add: 'kitchen' }), /add is a list of speaker ids/);
    assert.throws(() => env.ask('group.speakers', { group: downstairs, remove: [5] }), /remove is a list of speaker ids/);
    // A speaker that belongs to no group is known only while it is connected: there is nothing to remember about it.
    env.gone(kitchen);
    assert.equal(env.speaker('kitchen'), undefined);
    assert.throws(() => env.ask('group.speakers', { group: upstairs, add: ['kitchen'] }), /no such speaker/);
    // One that belongs to a group is remembered when it goes, and can be forgotten then.
    assert.throws(() => env.ask('speaker.forget', { speaker: 'hall' }), /that speaker is connected/);
    env.gone(hall);
    assert.deepEqual([env.speaker('hall').connected, env.speaker('hall').group], [false, upstairs]);
    env.ask('speaker.forget', { speaker: 'hall' });
    assert.equal(env.speaker('hall'), undefined);
    assert.deepEqual(env.group(upstairs).speakers, []);
    assert.throws(() => env.ask('speaker.forget', { speaker: 'hall' }), /no such speaker/);
    // Taken out of its group while it is gone, or its group deleted: nothing is left to remember.
    env.gone(connect(env, 'hall', { requested: upstairs }));
    env.gone(connect(env, 'attic', { requested: downstairs }));
    assert.deepEqual(env.groups.snapshot().speakers.map((s) => s.id), ['hall', 'attic']);
    env.ask('group.speakers', { group: upstairs, remove: ['hall'] });
    env.ask('group.delete', { group: downstairs });
    assert.deepEqual(env.groups.snapshot().speakers, []);
    assert.deepEqual(env.store.saved().speakers, []);
  });

  test('a speaker belongs to one group: its other connection follows when one of them asks for another group', () => {
    const env = setup();
    const a = env.ask('group.default', { user: 'paul' }).group;
    const b = env.ask('group.create', { owner: 'paul', name: 'Upstairs' }).group;
    // Two tabs of one browser have the same key.
    const one = connect(env, 'phone', { requested: a });
    const two = connect(env, 'phone', { requested: b });
    assert.equal(two.group.id, b);
    assert.equal(one.group.id, b, 'the tab that was there already is told it has moved');
    assert.deepEqual([env.group(a).speakers, env.group(a).listening, env.group(b).speakers, env.group(b).listening], [[], 0, ['phone'], 2]);
    assert.deepEqual(env.ask('group.speakers', { group: b, remove: ['phone'] }), { speakers: [] });
    assert.notEqual(one.group.id, b);
    assert.notEqual(two.group.id, b);
    assert.equal(env.group(b).listening, 0);
  });

  test('remembered speakers: so many for one account, and one account cannot crowd out another\'s', () => {
    const env = setup();
    const mine = env.ask('group.default', { user: 'paul' }).group;
    const hers = env.ask('group.default', { user: 'anna' }).group;
    /** A speaker connects and goes again, a second after the one before it. */
    const visit = (id, options) => {
      env.wall += 1000;
      env.gone(connect(env, id, options));
    };
    visit('her speaker', { user: 'anna', requested: hers });
    // One account connects with key after key (a key costs nothing to make), each into its own group.
    for (let i = 0; i < MAX_SPEAKERS_PER_ACCOUNT + 40; i++) { visit(`key ${i}`, { requested: mine }); }
    assert.equal(env.groups.snapshot().speakers.filter((s) => s.user === 'paul').length, MAX_SPEAKERS_PER_ACCOUNT);
    assert.equal(env.speaker('her speaker').group, hers, 'the other account\'s speaker is still remembered');
    assert.equal(env.speaker('key 0'), undefined, 'of its own, the longest gone went first');
    assert.equal(env.speaker('key 39'), undefined);
    assert.equal(env.speaker('key 40').group, mine);
    assert.equal(env.group(mine).speakers.length, MAX_SPEAKERS_PER_ACCOUNT);
    // Keys that belong to no group leave nothing behind at all.
    for (let i = 0; i < 100; i++) { visit(`stray ${i}`); }
    assert.equal(env.groups.snapshot().speakers.length, MAX_SPEAKERS_PER_ACCOUNT + 1);
    // It is the longest gone that goes, not the first that was ever seen: key 40 comes by again, and then a new key.
    visit('key 40');
    visit('one more', { requested: mine });
    assert.equal(env.speaker('key 40').group, mine);
    assert.equal(env.speaker('key 41'), undefined, 'that one has been gone longest now');
    assert.equal(env.speaker('one more').group, mine);
    // One that is connected is not counted and is never the one that goes, however long ago it came.
    const live = connect(env, 'key 42');
    for (let i = 0; i < MAX_SPEAKERS_PER_ACCOUNT + 5; i++) { visit(`more ${i}`, { requested: mine }); }
    assert.deepEqual([env.speaker('key 42').connected, env.speaker('key 42').group], [true, mine]);
    assert.equal(live.group.id, mine);
    assert.equal(env.speaker('key 43'), undefined);
    assert.equal(env.speaker('more 4'), undefined);
    assert.equal(env.speaker('more 5').group, mine);
    assert.equal(env.groups.snapshot().speakers.filter((s) => s.user === 'paul').length, MAX_SPEAKERS_PER_ACCOUNT + 1, 'as many as may be remembered, and the one that is here');
    // When it goes at last, it is the one that was seen most recently: it is not the next to be forgotten.
    env.wall += 1000;
    env.gone(live);
    visit('last one', { requested: mine });
    assert.equal(env.speaker('key 42').group, mine);
    assert.equal(env.speaker('more 6'), undefined);
    assert.equal(env.groups.snapshot().speakers.filter((s) => s.user === 'paul').length, MAX_SPEAKERS_PER_ACCOUNT);
  });

  test('and so many in all: with many accounts it is still the longest gone that are forgotten', () => {
    const env = setup();
    const accounts = MAX_KNOWN_SPEAKERS / MAX_SPEAKERS_PER_ACCOUNT + 1;
    for (let a = 0; a < accounts; a++) {
      const user = `user ${a}`;
      const group = env.ask('group.default', { user }).group;
      for (let i = 0; i < MAX_SPEAKERS_PER_ACCOUNT; i++) {
        env.wall += 1000;
        env.gone(connect(env, `${user}, key ${i}`, { user, requested: group }));
      }
    }
    const speakers = env.groups.snapshot().speakers;
    assert.equal(speakers.length, MAX_KNOWN_SPEAKERS);
    assert.equal(speakers.some((s) => s.user === 'user 0'), false, 'the first account\'s have been gone longest');
    assert.equal(speakers.filter((s) => s.user === 'user 1').length, MAX_SPEAKERS_PER_ACCOUNT);
    assert.equal(env.store.saved().speakers.length, MAX_KNOWN_SPEAKERS);
  });

  test('there are only so many groups made by hand, and the group every account has is not one of them', () => {
    const env = setup();
    for (let i = 0; i < MAX_GROUPS; i++) { env.ask('group.create', { owner: 'paul', name: `Room ${i}` }); }
    assert.throws(() => env.ask('group.create', { owner: 'paul', name: 'One more' }), /there are 64 groups already/);
    assert.throws(() => env.ask('group.create', { owner: 'anna', name: 'Hers' }), /there are 64 groups already/);
    // An account that has made every group there may be has not taken anyone's own group from them.
    assert.equal(env.ask('group.default', { user: 'anna' }).created, true);
    assert.equal(env.ask('group.default', { user: 'paul' }).created, true);
    assert.equal(env.groups.snapshot().groups.length, MAX_GROUPS + 2);
    // Those have a limit of their own, far above the number of accounts a server has.
    assert.equal(MAX_DEFAULT_GROUPS, 1024);
    for (let i = 2; i < MAX_DEFAULT_GROUPS; i++) { env.ask('group.default', { user: `account ${i}` }); }
    assert.throws(() => env.ask('group.default', { user: 'one too many' }), (err) => err.refused === true && err.reason === 'conflict' && err.message === 'there are 1024 default groups already');
    assert.equal(env.ask('group.default', { user: 'anna' }).created, false, 'an account that has one is still told which');
    // And a default group that is deleted makes room for a default group, not for one made by hand.
    env.ask('group.delete', { group: env.ask('group.default', { user: 'anna' }).group });
    assert.throws(() => env.ask('group.create', { owner: 'anna', name: 'Hers' }), /there are 64 groups already/);
    assert.equal(env.ask('group.default', { user: 'one too many' }).created, true);
  });

  test('an account makes as many groups as whoever asks allows it, counted where nothing comes in between', () => {
    const env = setup();
    const refused = (params) => {
      try {
        env.ask('group.create', params);
      } catch (err) {
        return [err.refused === true, err.reason ?? null, err.message];
      }
      return 'made';
    };
    for (let i = 0; i < 3; i++) { assert.equal(refused({ owner: 'paul', name: `Room ${i}`, max: 3 }), 'made'); }
    assert.deepEqual(refused({ owner: 'paul', name: 'One more', max: 3 }), [true, 'conflict', 'an account makes at most 3 groups']);
    assert.equal(refused({ owner: 'anna', name: 'Hers', max: 1 }), 'made', 'counted for each owner by itself');
    assert.deepEqual(refused({ owner: 'anna', name: 'Hers too', max: 1 }), [true, 'conflict', 'an account makes at most 1 groups']);
    // The group an account has without making it is not one it made.
    env.ask('group.default', { user: 'eve' });
    assert.equal(refused({ owner: 'eve', name: 'Hers', max: 1 }), 'made');
    // With no limit named there is none but the server's own.
    assert.equal(refused({ owner: 'paul', name: 'A fourth' }), 'made');
    assert.equal(refused({ owner: 'paul', name: 'A fifth', max: null }), 'made');
    assert.deepEqual(refused({ owner: 'paul', name: 'None at all', max: 0 }), [true, 'conflict', 'an account makes at most 0 groups']);
    for (const max of [-1, 1.5, '3', true]) {
      assert.deepEqual(refused({ owner: 'paul', name: 'Odd', max }), [true, 'invalid', 'max is a number of groups'], JSON.stringify(max));
    }
    // One that is deleted makes room again.
    const [mine] = env.groups.snapshot().groups.filter((g) => g.owner === 'anna');
    env.ask('group.delete', { group: mine.id });
    assert.equal(refused({ owner: 'anna', name: 'Hers again', max: 1 }), 'made');
    assert.equal(env.groups.snapshot().groups.filter((g) => g.owner === 'paul' && g.kind === 'user').length, 5);
  });
});

describe('multiroom groups: play, pause, stop', { timeout: 60_000 }, () => {
  test('play: playback is declared, the group is said to play, and then the stream begins', async () => {
    const env = setup();
    const { group, connections: [kitchen, hall], ids } = await playing(env);
    for (const speaker of [kitchen, hall]) {
      assert.deepEqual(speaker.kinds(), ['group', 'playback', 'group', 'start']);
      assert.deepEqual(speaker.log[1], ['playback', true]);
      assert.deepEqual(speaker.log[2], ['group', { id: group, name: 'paul', playbackState: 'playing' }]);
      assert.deepEqual(readFrame(speaker.audio[0].data), { marker: MARKER.a, index: 0 });
    }
    assert.equal(kitchen.audio[0].ts, hall.audio[0].ts, 'both start on the same instant');
    assert.equal(kitchen.audio[0].ts, env.clock.us + MIN_LEAD_MS * 1000);

    const shown = env.group(group);
    assert.deepEqual(shown, {
      id: group, name: 'paul', owner: 'paul', kind: 'default', state: 'playing',
      current: { id: ids[0], path: 'Library/a.flac', title: 'a', artist: 'Someone', album: 'Something', durationMs: 10000, art: 'a.jpg', by: 'paul' },
      positionMs: 0, repeat: 'off', shuffle: false, queue: { rev: 2, size: 3 }, speakers: ['kitchen', 'hall'], listening: 2, volume: 100, error: null,
    });
    assert.equal(JSON.stringify(env.groups.snapshot()).includes(path.resolve('/music')), false, 'where a file is on disk is never shown');
    assert.equal(env.groups.playing(), true);
    assert.deepEqual(env.speaker('kitchen').playing, true);

    await run(env, 1250);
    assert.equal(env.group(group).positionMs, 1000);
    env.ask('play', { group });
    assert.deepEqual(kitchen.kinds(), ['group', 'playback', 'group', 'start'], 'play while it plays changes nothing');
  });

  test('play needs something to play and something to play it with', async () => {
    const env = setup();
    const { group } = env.ask('group.default', { user: 'paul' });
    const speaker = connect(env, 'kitchen', { requested: group });
    assert.throws(() => env.ask('play', { group }), /the queue is empty/);
    assert.throws(() => env.ask('play', { group: 'nope' }), /no such group/);
    env.ask('queue.add', { group, items: [item('a')] });
    env.ffmpeg = null;
    assert.throws(() => env.ask('play', { group }), /ffmpeg is not available on this server yet/);
    assert.equal(env.group(group).state, 'stopped');
    assert.deepEqual(speaker.kinds(), ['group'], 'and nobody was told anything');
    assert.equal(env.groups.playing(), false);
    env.ffmpeg = '/the/ffmpeg';
    env.ask('play', { group });
    await settle();
    assert.equal(env.group(group).state, 'playing');
  });

  test('pause: the stream ends, then playback is dropped, then the group is said to have stopped; play goes on from there', async () => {
    const env = setup();
    const { group, connections: [kitchen] } = await playing(env);
    await run(env, 2250);
    env.ask('pause', { group });
    assert.deepEqual(kitchen.kinds().slice(4), ['end', 'playback', 'group']);
    assert.deepEqual(kitchen.log.at(-2), ['playback', false]);
    assert.deepEqual(kitchen.group, { id: group, name: 'paul', playbackState: 'stopped' }, 'a paused group reports stopped');
    assert.deepEqual([env.group(group).state, env.group(group).positionMs], ['paused', 2000]);
    assert.equal(env.groups.playing(), false);
    assert.equal(env.timers.intervals.size, 0, 'nothing ticks any more, and nothing is written down every ten seconds');
    env.ask('pause', { group });
    assert.equal(kitchen.kinds().length, 7, 'pause while paused changes nothing');

    const sent = kitchen.audio.length;
    await run(env, 1000);
    assert.equal(kitchen.audio.length, sent, 'and nothing more is sent');
    assert.equal(env.group(group).positionMs, 2000);

    env.ask('play', { group });
    await settle();
    assert.deepEqual(kitchen.kinds().slice(7), ['playback', 'group', 'start'], 'a new stream/start, as the spec asks after a pause');
    assert.deepEqual(env.library.opened.map((d) => d.startFrame), [0, 2 * SECOND]);
    assert.deepEqual(readFrame(kitchen.audio[sent].data), { marker: MARKER.a, index: 2 * SECOND });
  });

  test('stop goes back to the start of the track, from playing and from paused', async () => {
    const env = setup();
    const { group, connections: [kitchen] } = await playing(env);
    await run(env, 1250);
    env.ask('stop', { group });
    assert.deepEqual([env.group(group).state, env.group(group).positionMs, env.group(group).current.title], ['stopped', 0, 'a']);
    assert.deepEqual(kitchen.kinds().slice(4), ['end', 'playback', 'group']);
    env.ask('play', { group });
    await settle();
    await run(env, 1250);
    env.ask('pause', { group });
    env.ask('stop', { group });
    assert.deepEqual([env.group(group).state, env.group(group).positionMs], ['stopped', 0]);
    env.ask('stop', { group });
    assert.equal(env.group(group).state, 'stopped');
  });

  test('play from a position, and seek: while playing the speakers drop what they hold; at rest only the place changes', async () => {
    const env = setup();
    const { group, connections: [kitchen] } = await playing(env);
    await run(env, 1000);
    env.ask('seek', { group, positionMs: 7000 });
    await settle();
    assert.deepEqual(kitchen.kinds().slice(4), ['clear']);
    assert.deepEqual(firstAudioAfter(kitchen, 'clear'), { marker: MARKER.a, index: 7 * SECOND });
    assert.equal(env.group(group).positionMs, 7000);
    env.ask('play', { group, positionMs: 3000 });
    await settle();
    assert.deepEqual(kitchen.kinds().slice(4), ['clear', 'clear'], 'play with a position while playing is a seek');
    assert.deepEqual(firstAudioAfter(kitchen, 'clear'), { marker: MARKER.a, index: 3 * SECOND });

    env.ask('pause', { group });
    const told = kitchen.log.length;
    env.ask('seek', { group, positionMs: 5000 });
    assert.equal(kitchen.log.length, told);
    assert.deepEqual([env.group(group).state, env.group(group).positionMs], ['paused', 5000]);
    env.ask('seek', { group, positionMs: 60_000 });
    assert.equal(env.group(group).positionMs, 10_000, 'not past the end of the track');
    env.ask('stop', { group });
    env.ask('seek', { group, positionMs: 2500 });
    assert.deepEqual([env.group(group).state, env.group(group).positionMs], ['paused', 2500], 'a place in a stopped group is a paused one');
    env.ask('play', { group, positionMs: 4000 });
    await settle();
    assert.equal(env.library.opened.at(-1).startFrame, 4 * SECOND);

    for (const positionMs of [undefined, -1, '5', NaN, Infinity, 1e308, 12 * 3600 * 1000 + 1]) { assert.throws(() => env.ask('seek', { group, positionMs }), /positionMs is a number of milliseconds/); }
    // A track whose length is not known can be sought into as far as the longest track there can be, and no further.
    const blind = env.ask('group.create', { owner: 'paul', name: 'No lengths' }).group;
    env.ask('queue.add', { group: blind, items: [item('a', { durationMs: null })] });
    env.ask('seek', { group: blind, positionMs: 12 * 3600 * 1000 });
    assert.equal(env.group(blind).positionMs, 12 * 3600 * 1000);
    assert.equal(Number.isSafeInteger(env.store.saved().groups.find((g) => g.id === blind).frame), true);
    assert.throws(() => env.ask('play', { group, positionMs: -5 }), /positionMs/);
    const empty = env.ask('group.create', { owner: 'paul', name: 'Empty' }).group;
    assert.throws(() => env.ask('seek', { group: empty, positionMs: 0 }), /the queue is empty/);
  });

  test('a seek that says which track it means is refused once the group is on another: it does not land in the next', async () => {
    const env = setup();
    const { group, connections: [kitchen], ids: [a, b] } = await playing(env);
    await run(env, 1000);
    env.ask('seek', { group, positionMs: 4000, item: a });
    await settle();
    assert.equal(env.group(group).positionMs, 4000);
    // The group goes on to the next track (a skip, here; a track that ends by itself is the same). What was
    // meant for the one before is not done to this one: a request that was on its way is too late, and says so.
    env.ask('next', { group });
    await settle();
    assert.equal(env.group(group).current.id, b);
    const told = kitchen.log.length;
    const rev = env.groups.rev;
    assert.throws(() => env.ask('seek', { group, positionMs: 9000, item: a }), (err) => err.message === 'the group is on another track by now' && err.reason === 'conflict');
    assert.deepEqual([env.group(group).current.id, kitchen.log.length, env.groups.rev], [b, told, rev], 'nothing was done, and nothing said');
    assert.ok(env.group(group).positionMs < 1000, 'the next track plays on from its start');
    // For the track it is on: done. With no track named: whichever is current, as before.
    env.ask('seek', { group, positionMs: 3000, item: b });
    env.ask('seek', { group, positionMs: 2000 });
    await settle();
    assert.equal(env.group(group).positionMs, 2000);
    // At rest the same.
    env.ask('pause', { group });
    assert.throws(() => env.ask('seek', { group, positionMs: 1000, item: a }), /another track/);
    env.ask('seek', { group, positionMs: 1000, item: b });
    assert.deepEqual([env.group(group).state, env.group(group).positionMs], ['paused', 1000]);
    // Something that is no id is not the track the group is on.
    for (const item of [null, 5, '', {}]) { assert.throws(() => env.ask('seek', { group, positionMs: 0, item }), /another track/); }
  });

  test('next and previous: a skip while playing, and only the place at rest', async () => {
    const env = setup();
    const { group, connections: [kitchen], ids } = await playing(env);
    await run(env, 1000);
    assert.deepEqual(env.ask('next', { group }), { ended: false });
    await settle();
    assert.deepEqual(kitchen.kinds().slice(4), ['clear'], 'a skip clears; it does not end the stream');
    assert.deepEqual(firstAudioAfter(kitchen, 'clear'), { marker: MARKER.b, index: 0 });
    assert.equal(env.group(group).current.id, ids[1]);

    // More than three seconds into a track "previous" is the start of that track; within them, the track before.
    await run(env, PREVIOUS_RESTARTS_AFTER_MS + MIN_LEAD_MS + 500);
    env.ask('previous', { group });
    await settle();
    assert.equal(env.group(group).current.id, ids[1], 'still the second track');
    assert.equal(env.group(group).positionMs, 0);
    assert.deepEqual(firstAudioAfter(kitchen, 'clear'), { marker: MARKER.b, index: 0 });
    await run(env, 1000);
    env.ask('previous', { group });
    await settle();
    assert.equal(env.group(group).current.id, ids[0]);
    assert.deepEqual(firstAudioAfter(kitchen, 'clear'), { marker: MARKER.a, index: 0 });
    env.ask('previous', { group });
    await settle();
    assert.equal(env.group(group).current.id, ids[0], 'at the first track there is nothing before it');
    assert.deepEqual(kitchen.kinds().slice(4), ['clear', 'clear', 'clear', 'clear'], 'each of them a skip or a seek, on the stream it has');

    env.ask('pause', { group });
    const told = kitchen.log.length;
    assert.deepEqual(env.ask('next', { group }), { ended: false });
    assert.deepEqual([env.group(group).state, env.group(group).current.id, env.group(group).positionMs], ['stopped', ids[1], 0]);
    // At rest the place is exact: three seconds in is not yet "further in", a millisecond more is.
    env.ask('seek', { group, positionMs: PREVIOUS_RESTARTS_AFTER_MS + 1 });
    env.ask('previous', { group });
    assert.deepEqual([env.group(group).current.id, env.group(group).positionMs], [ids[1], 0], 'further in: back to its start');
    env.ask('seek', { group, positionMs: PREVIOUS_RESTARTS_AFTER_MS });
    env.ask('previous', { group });
    assert.deepEqual([env.group(group).current.id, env.group(group).positionMs], [ids[0], 0], 'within the first three seconds: the track before');
    assert.equal(kitchen.log.length, told, 'none of it reaches a speaker');
  });

  test('next at the end of the queue stops, on the first track; with repeat it goes round', async () => {
    const env = setup();
    const { group, connections: [kitchen], ids } = await playing(env);
    env.ask('queue.play', { group, id: ids[2] });
    await settle();
    await run(env, 1000);
    assert.deepEqual(env.ask('next', { group }), { ended: true });
    assert.deepEqual([env.group(group).state, env.group(group).current.id, env.group(group).positionMs], ['stopped', ids[0], 0]);
    assert.deepEqual(kitchen.kinds().slice(-3), ['end', 'playback', 'group']);

    env.ask('repeat', { group, mode: 'all' });
    env.ask('queue.play', { group, id: ids[2] });
    await settle();
    assert.deepEqual(env.ask('next', { group }), { ended: false });
    assert.equal(env.group(group).current.id, ids[0]);
    assert.equal(env.group(group).repeat, 'all');
    assert.throws(() => env.ask('repeat', { group, mode: 'thrice' }), /repeat is "off", "one" or "all"/);
    assert.throws(() => env.ask('shuffle', { group, on: 'yes' }), /shuffle is true or false/);
    env.ask('shuffle', { group, on: true });
    assert.equal(env.group(group).shuffle, true);
  });

  test('the queue plays through by itself, the group follows, and at its end it stops on the first track', async () => {
    const env = setup();
    const { group, connections: [kitchen], ids } = await playing(env);
    await run(env, 10_500);
    assert.equal(env.group(group).current.id, ids[1]);
    assert.equal(env.group(group).positionMs, 250);
    assert.equal(env.ask('queue.get', { group }).current, ids[1], 'the queue is on the track that plays');
    await run(env, 6000);
    assert.equal(env.group(group).current.id, ids[2]);
    assert.deepEqual(kitchen.kinds(), ['group', 'playback', 'group', 'start'], 'a track change tells a speaker nothing');
    await run(env, 4000);
    assert.deepEqual([env.group(group).state, env.group(group).current.id, env.group(group).positionMs], ['stopped', ids[0], 0]);
    assert.deepEqual(kitchen.kinds().slice(4), ['end', 'playback', 'group']);
    assert.deepEqual(kitchen.group.playbackState, 'stopped');
    assert.equal(kitchen.audio.reduce((n, chunk) => n + chunk.data.length / 4, 0), 20 * SECOND, 'every frame of the three tracks was sent');
    assert.equal(env.groups.playing(), false);
    assert.equal(env.timers.intervals.size, 0, 'nothing ticks any more, and nothing is written down every ten seconds');
    // "Next" from there is the second track: the queue has gone back to its first with the group.
    assert.deepEqual(env.ask('next', { group }), { ended: false });
    assert.equal(env.group(group).current.id, ids[1]);

    // Played out from the middle of its last track, it rests at the start of the first: no place in a track is left over.
    env.ask('queue.play', { group, id: ids[2] });
    await settle();
    env.ask('pause', { group });
    env.ask('seek', { group, positionMs: 2000 });
    env.ask('play', { group });
    await settle();
    await run(env, MIN_LEAD_MS + 2000);
    assert.deepEqual([env.group(group).state, env.group(group).current.id, env.group(group).positionMs], ['stopped', ids[0], 0]);
  });

  test('a track that cannot be played is skipped and said; a queue of them stops with the reason', async () => {
    const env = setup({ broken: ['b'] });
    const { group, ids } = await playing(env, { tracks: ['a', 'b', 'c'] });
    await run(env, 10_500);
    assert.equal(env.group(group).current.id, ids[2], 'the third track follows the first');
    // What is shown is which kind of failure it was. ffmpeg's own words name the file: they go to the log, and nowhere else.
    assert.deepEqual(env.group(group).error, { item: ids[1], message: 'the file could not be decoded' });
    env.timers.fire(STATE_EVENT_DELAY_MS);
    const said = JSON.stringify([env.groups.snapshot(), env.events, env.ask('queue.get', { group }), env.ask('state.get')]);
    assert.equal(said.includes(path.resolve('/music')), false, 'where the file is appears in no state, event or answer');
    assert.ok(env.logs.some(([level, message]) => level === 'warn' && message.includes(file('b'))), 'the log has what ffmpeg said');
    // It is shown until playback is started again.
    env.ask('seek', { group, positionMs: 1000 });
    await settle();
    assert.notEqual(env.group(group).error, null, 'a seek is not a start');
    env.ask('pause', { group });
    env.ask('play', { group });
    assert.equal(env.group(group).error, null);

    const none = setup({ broken: ['a', 'b', 'c'] });
    const stuck = await playing(none);
    assert.equal(none.group(stuck.group).state, 'stopped');
    assert.deepEqual(none.group(stuck.group).error, { item: stuck.ids[2], message: 'the file could not be decoded' });
    assert.equal(JSON.stringify(none.groups.snapshot()).includes(path.resolve('/music')), false);
    assert.deepEqual(stuck.connections[0].kinds(), ['group', 'playback', 'group', 'playback', 'group'], 'its speakers are told it plays, and then that it does not');
    assert.ok(none.logs.some(([level, message]) => level === 'warn' && /playback stopped/.test(message)));
  });

  test('an error is shown as one of a few fixed reasons, never in its own words', () => {
    const named = (name, message) => Object.assign(new Error(message), { name });
    const secret = `ffmpeg said: file:${file('a')}: No such file or directory (spawn C:\\secret\\ffmpeg.exe)`;
    assert.equal(publicReason(named('DecodeError', secret)), 'the file could not be decoded');
    assert.equal(publicReason(named('EncodeError', secret)), 'the audio could not be encoded');
    assert.equal(publicReason(Object.assign(new Error(secret), { reason: 'no-audio' })), 'there is no audio in this file');
    assert.equal(publicReason(Object.assign(new Error(secret), { reason: 'stalled' })), 'ffmpeg did not answer in time');
    assert.equal(publicReason(Object.assign(new Error(secret), { reason: 'unplayable' })), 'nothing in the queue could be played');
    assert.equal(publicReason(new TypeError(secret)), 'the track could not be played');
    assert.equal(publicReason(Object.assign(new Error(secret), { reason: 'toString' })), 'the track could not be played', 'a reason it does not know is no reason');
    assert.equal(publicReason(null, 'playback stopped unexpectedly'), 'playback stopped unexpectedly');
    assert.equal(publicReason('just text'), 'the track could not be played');
  });

  test('deleting a group that plays stops what it plays: its ffmpeg, its timers, and the play that was open', async () => {
    const env = setup();
    const { group, connections: [kitchen], ids } = await playing(env, { speakers: ['kitchen'], tracks: ['long'] });
    await run(env, 1250);
    env.ask('group.delete', { group });
    assert.equal(env.group(group), undefined);
    assert.deepEqual(kitchen.kinds().slice(4), ['end', 'playback', 'group']);
    assert.notEqual(kitchen.group.id, group);
    assert.equal(env.library.opened[0].stopped, true, 'its decoder is ended');
    assert.equal(env.groups.playing(), false);
    assert.equal(env.timers.intervals.size, 0, 'no tick is left running, and no checkpoint');
    assert.equal(env.timers.fire(EMPTY_GRACE_MS), 0, 'nor a wait for a listener that could never come');
    assert.deepEqual(env.happened('track-finished').map((e) => [e.item.id, e.completed, e.playedMs]), [[ids[0], false, 1000]]);
    const sent = kitchen.audio.length;
    await run(env, 500);
    assert.equal(kitchen.audio.length, sent);
    assert.equal(env.store.saved().groups.length, 0);

    // A paused group has a play open as well: deleting it ends that.
    const other = setup();
    const paused = await playing(other, { speakers: ['kitchen'] });
    await run(other, MIN_LEAD_MS + 2000);
    other.ask('pause', { group: paused.group });
    assert.deepEqual(other.happened('track-finished'), []);
    other.ask('group.delete', { group: paused.group });
    assert.deepEqual(other.happened('track-finished').map((e) => [e.item.id, e.completed, e.playedMs]), [[paused.ids[0], false, 2000]]);
  });

  test('a start that fails after the speakers were told leaves them told the truth: it is not playing', async () => {
    const env = setup();
    const { group } = env.ask('group.default', { user: 'paul' });
    const kitchen = connect(env, 'kitchen', { requested: group });
    env.ask('queue.add', { group, items: [item('a')] });
    env.brokenStart = true;
    assert.throws(() => env.ask('play', { group }), /the scheduler could not start/);
    assert.deepEqual(kitchen.kinds(), ['group', 'playback', 'group', 'playback', 'group']);
    assert.deepEqual([kitchen.playback, kitchen.group.playbackState], [false, 'stopped']);
    assert.deepEqual([env.group(group).state, env.groups.playing()], ['stopped', false]);
    assert.equal(env.timers.intervals.size, 0);
    env.brokenStart = false;
    env.ask('play', { group });
    await settle();
    assert.equal(env.group(group).state, 'playing');
    assert.equal(kitchen.kinds().at(-1), 'start');
  });

  test('only so many groups play at once', () => {
    const env = setup();
    const made = [];
    for (let i = 0; i < MAX_PLAYING + 1; i++) {
      const { group } = env.ask('group.create', { owner: 'paul', name: `Room ${i}` });
      env.ask('queue.add', { group, items: [item('long')] });
      made.push(group);
    }
    for (const group of made.slice(0, MAX_PLAYING)) { env.ask('play', { group }); }
    // (Not a request that makes no sense, one that cannot be met now: a conflict.)
    const full = (err) => err.refused === true && err.reason === 'conflict' && err.message === '16 groups are playing already';
    assert.throws(() => env.ask('play', { group: made.at(-1) }), full);
    // Tracks that were to be played as they are queued are not queued either: all of a request or none of it.
    assert.throws(() => env.ask('queue.add', { group: made.at(-1), items: [item('a')], play: true }), full);
    assert.equal(env.group(made.at(-1)).queue.size, 1);
    // A group that is playing already is not one more: its queue takes them, and goes on to the first of them.
    assert.equal(env.ask('queue.add', { group: made[1], items: [item('a')], play: true }).ids.length, 1);
    assert.deepEqual([env.group(made[1]).queue.size, env.group(made[1]).state], [2, 'playing']);
    env.ask('pause', { group: made[0] });
    env.ask('play', { group: made.at(-1) });
    assert.equal(env.group(made.at(-1)).state, 'playing');
    env.groups.stopAll();
  });
});

describe('multiroom groups: track-started and track-finished', { timeout: 60_000 }, () => {
  test('a play begins when its first frame leaves the speakers and ends when the track is left for good', async () => {
    const env = setup();
    const { group, ids } = await playing(env);
    assert.deepEqual(env.happened('track-started'), [], 'not while its first chunk is still on its way');
    await run(env, 250);
    assert.deepEqual(env.happened('track-started'), [{ event: 'track-started', group, item: publicItem({ id: ids[0], ...item('a') }), positionMs: 0, at: WALL }]);
    assert.equal(env.happened('track-started')[0].item.file, undefined);

    // A pause, a resume and a seek are all the same play.
    await run(env, 1000);
    env.ask('pause', { group });
    env.ask('play', { group });
    await settle();
    await run(env, 1250);
    env.ask('seek', { group, positionMs: 8000 });
    await settle();
    await run(env, 750);
    assert.equal(env.happened('track-started').length, 1);
    assert.deepEqual(env.happened('track-finished'), []);

    // A skip ends it, with what was heard of it: 1 s before the pause, 1 s after, half a second after the seek.
    env.ask('next', { group });
    await settle();
    assert.deepEqual(env.happened('track-finished'), [{ event: 'track-finished', group, item: publicItem({ id: ids[0], ...item('a') }), playedMs: 2500, completed: false, outcome: 'skipped', at: WALL }]);
    await run(env, 250);
    assert.deepEqual(env.happened('track-started').map((e) => e.item.id), [ids[0], ids[1]]);

    // A track that plays out is completed, and the next play begins.
    await run(env, 6000);
    assert.deepEqual(env.happened('track-finished')[1], { event: 'track-finished', group, item: publicItem({ id: ids[1], ...item('b') }), playedMs: 6000, completed: true, outcome: 'completed', at: WALL });
    assert.deepEqual(env.happened('track-started').map((e) => e.item.id), [ids[0], ids[1], ids[2]]);
    await run(env, 4000);
    assert.deepEqual(env.happened('track-finished').map((e) => [e.item.id, e.completed, e.playedMs]), [[ids[0], false, 2500], [ids[1], true, 6000], [ids[2], true, 4000]]);
  });

  test('stop ends a play; so does leaving a paused track for another', async () => {
    const env = setup();
    const { group, ids } = await playing(env);
    await run(env, 1250);
    env.ask('stop', { group });
    assert.deepEqual(env.happened('track-finished').map((e) => [e.item.id, e.completed, e.playedMs]), [[ids[0], false, 1000]]);

    env.ask('play', { group });
    await settle();
    await run(env, 750);
    env.ask('pause', { group });
    assert.equal(env.happened('track-finished').length, 1, 'paused: the play is still open');
    env.ask('queue.play', { group, id: ids[2] });
    await settle();
    await run(env, 250);
    assert.deepEqual(env.happened('track-finished').map((e) => [e.item.id, e.completed, e.playedMs]), [[ids[0], false, 1000], [ids[0], false, 500]]);
    assert.deepEqual(env.happened('track-started').map((e) => e.item.id), [ids[0], ids[0], ids[2]]);

    // Stopped while paused, and a paused track taken out of the queue: both end the play that was open.
    env.ask('pause', { group });
    env.ask('stop', { group });
    assert.equal(env.happened('track-finished').length, 3);
    env.ask('play', { group });
    await settle();
    await run(env, 500);
    env.ask('pause', { group });
    env.ask('queue.remove', { group, ids: [ids[2]] });
    assert.equal(env.happened('track-finished').length, 4);
  });

  test('how a play ended is said with it: played out, left for another track, or stopped', async () => {
    const ended = (env) => env.happened('track-finished').map((e) => [e.item.title, e.outcome, e.completed]);

    // Left for another track: by a skip, by a jump to another, by its own removal, by "next" on the last one.
    let env = setup();
    const first = await playing(env);
    let group = first.group;
    const ids = first.ids;
    await run(env, 1250);
    env.ask('next', { group });
    await settle();
    await run(env, 1250);
    env.ask('queue.play', { group, id: ids[2] });
    await settle();
    await run(env, 1250);
    env.ask('queue.remove', { group, ids: [ids[2]] });   // the last track, while it plays: nothing follows it
    assert.deepEqual(ended(env), [['a', 'skipped', false], ['b', 'skipped', false], ['c', 'skipped', false]]);
    assert.equal(env.group(group).state, 'stopped');
    env.ask('play', { group });
    await settle();
    await run(env, 1250);
    env.ask('queue.play', { group, id: ids[1] });
    await settle();
    await run(env, 1250);
    assert.deepEqual(env.ask('next', { group }), { ended: true }, 'the last track, skipped: the queue is over');
    assert.deepEqual(ended(env).slice(3), [['a', 'skipped', false], ['b', 'skipped', false]]);

    // From rest as well: a paused track that is left for another was skipped, and one that is stopped was stopped.
    env = setup();
    ({ group } = await playing(env));
    await run(env, 1250);
    env.ask('pause', { group });
    env.ask('next', { group });
    assert.deepEqual(ended(env), [['a', 'skipped', false]]);
    env.ask('play', { group });
    await settle();
    await run(env, 1250);
    env.ask('pause', { group });
    env.ask('stop', { group });
    assert.deepEqual(ended(env).at(-1), ['b', 'stopped', false]);
    env.ask('play', { group });
    await settle();
    await run(env, 1250);
    env.ask('stop', { group });
    assert.deepEqual(ended(env).at(-1), ['b', 'stopped', false]);
    env.ask('play', { group });
    await settle();
    await run(env, 1250);
    env.ask('queue.clear', { group });
    assert.deepEqual(ended(env).at(-1), ['b', 'stopped', false]);
    assert.equal(ended(env).length, 4);

    // A track that plays out is completed, and a group that goes takes its play with it.
    env = setup();
    ({ group } = await playing(env, { tracks: ['c', 'a'] }));
    await run(env, 250 + 4000 + 1000);
    env.ask('group.delete', { group });
    assert.deepEqual(ended(env), [['c', 'completed', true], ['a', 'stopped', false]]);
    // Every one of them says the same thing twice, for whoever only reads the older word.
    assert.ok(env.happened('track-finished').every((e) => e.completed === (e.outcome === 'completed')));
  });

  test('a play that is open while its group is paused: how it ends says how it was left', async () => {
    const ended = (env) => env.happened('track-finished').map((e) => [e.item.title, e.outcome, e.playedMs]);
    /** A second into a track and paused there, with that play open. `skipFirst`: on the second track, not the first. */
    const paused = async ({ tracks = ['a', 'b', 'c'], skipFirst = false } = {}) => {
      const env = setup();
      const made = await playing(env, { tracks });
      if (skipFirst) {
        env.ask('next', { group: made.group });   // before anything of the first was heard: that was no play
        await settle();
      }
      await run(env, 1250);
      env.ask('pause', { group: made.group });
      assert.deepEqual(ended(env), [], 'paused: the play is still open');
      return { env, ...made };
    };

    // Left for another track: it was skipped.
    let at = await paused();
    at.env.ask('queue.remove', { group: at.group, ids: [at.ids[0]] });
    assert.deepEqual(ended(at.env), [['a', 'skipped', 1000]], 'its own removal from the queue');
    at = await paused();
    at.env.ask('queue.play', { group: at.group, id: at.ids[1] });
    await settle();
    await run(at.env, 500);
    assert.deepEqual(ended(at.env), [['a', 'skipped', 1000]], 'another track of the queue is played instead: it ends when that one is heard');
    at = await paused({ tracks: ['a'] });
    assert.deepEqual(at.env.ask('next', { group: at.group }), { ended: true });
    assert.deepEqual(ended(at.env), [['a', 'skipped', 1000]], '"next" on the last track');
    at = await paused({ skipFirst: true });
    at.env.ask('previous', { group: at.group });
    assert.deepEqual([ended(at.env), at.env.group(at.group).current.title], [[['b', 'skipped', 1000]], 'a'], '"previous", a second into a track: the one before it');

    // Left for good: it was stopped.
    at = await paused();
    at.env.ask('group.delete', { group: at.group });
    assert.deepEqual(ended(at.env), [['a', 'stopped', 1000]], 'its group is deleted');
    at = await paused();
    at.env.groups.stopAll();
    assert.deepEqual(ended(at.env), [['a', 'stopped', 1000]], 'the engine stops');
    // And a track that can no longer be played when it is asked to go on: nothing more of it is heard.
    at = await paused({ tracks: ['a'] });
    at.env.tracks[file('a')] = { fail: 'start' };
    at.env.ask('play', { group: at.group });
    await settle();
    await run(at.env, 500);
    assert.deepEqual([ended(at.env), at.env.group(at.group).state], [[['a', 'stopped', 1000]], 'stopped'], 'the file has gone since');
    assert.notEqual(at.env.group(at.group).error, null);
  });

  test('what is refused says so, and of which kind; a mistake of the engine\'s own does not', () => {
    const env = setup();
    const refused = (work) => {
      try {
        work();
      } catch (err) {
        return [err.refused === true, err.reason ?? null, err.message];
      }
      return 'done';
    };
    const { group } = env.ask('group.default', { user: 'paul' });
    const kitchen = connect(env, 'kitchen', { requested: group });

    // What is not there.
    assert.deepEqual(refused(() => env.ask('play', { group: 'nope' })), [true, 'not-found', 'no such group']);
    assert.deepEqual(refused(() => env.ask('speaker.volume', { speaker: 'nobody', volume: 10 })), [true, 'not-found', 'no such speaker']);
    assert.deepEqual(refused(() => env.ask('group.speakers', { group, add: ['nobody'] })), [true, 'not-found', 'no such speaker']);
    assert.deepEqual(refused(() => env.ask('queue.play', { group, id: 'nope' })), [true, 'not-found', 'no such track in the queue']);
    assert.deepEqual(refused(() => env.ask('queue.move', { group, id: 'nope', to: 0 })), [true, 'not-found', 'no such track in the queue']);

    // What makes sense, but not now.
    for (const command of ['play', 'seek', 'next', 'previous']) {
      assert.deepEqual(refused(() => env.ask(command, { group, positionMs: 0 })), [true, 'conflict', 'the queue is empty'], command);
    }
    assert.deepEqual(refused(() => env.ask('speaker.forget', { speaker: 'kitchen' })), [true, 'conflict', 'that speaker is connected']);
    kitchen.playerState.commands = [];
    assert.deepEqual(refused(() => env.ask('speaker.volume', { speaker: 'kitchen', volume: 10 })), [true, 'conflict', 'that speaker does not take a volume']);
    assert.deepEqual(refused(() => env.ask('speaker.mute', { speaker: 'kitchen', muted: true })), [true, 'conflict', 'that speaker cannot be muted from here']);
    env.gone(kitchen);
    assert.deepEqual(refused(() => env.ask('speaker.volume', { speaker: 'kitchen', volume: 10 })), [true, 'conflict', 'that speaker is not connected']);
    assert.deepEqual(refused(() => env.ask('queue.add', { group, items: Array.from({ length: MAX_ITEMS + 1 }, () => item('a')) })), [true, 'conflict', `a queue holds at most ${MAX_ITEMS} tracks`]);
    for (let i = 0; i < MAX_GROUPS; i++) { env.ask('group.create', { owner: 'paul', name: `Room ${i}` }); }
    assert.deepEqual(refused(() => env.ask('group.create', { owner: 'paul', name: 'One more' })), [true, 'conflict', `there are ${MAX_GROUPS} groups already`]);
    assert.deepEqual(refused(() => env.ask('group.create', { owner: 'anna', name: 'Hers', max: 2 })), [true, 'conflict', `there are ${MAX_GROUPS} groups already`]);
    assert.deepEqual(refused(() => env.ask('group.create', { owner: 'paul', name: 'One more', max: 2 })), [true, 'conflict', 'an account makes at most 2 groups']);
    assert.equal(refused(() => env.ask('group.default', { user: 'anna' })), 'done', 'the group every account has is outside that limit');

    // What the server cannot do yet.
    const [id] = env.ask('queue.add', { group, items: [item('a'), item('b')] }).ids;
    env.ffmpeg = null;
    assert.deepEqual(refused(() => env.ask('play', { group })), [true, 'unavailable', 'ffmpeg is not available on this server yet']);
    env.ffmpeg = '/the/ffmpeg';
    // The same while it plays: said before anything is moved, and as what it is.
    env.ask('play', { group });
    env.ffmpeg = null;
    for (const [command, params] of [['seek', { positionMs: 1000 }], ['next', {}], ['queue.play', { id }]]) {
      assert.deepEqual(refused(() => env.ask(command, { group, ...params })), [true, 'unavailable', 'ffmpeg is not available on this server yet'], command);
    }
    env.ffmpeg = '/the/ffmpeg';
    env.ask('stop', { group });

    // A RangeError the queue did not make on purpose is a mistake like any other, not the request's fault:
    // only what the queue itself refuses is passed on as a refusal.
    const odd = [item('a')];
    Object.defineProperty(odd, 0, { get() { throw new RangeError('Invalid array length'); } });
    assert.deepEqual(refused(() => env.ask('queue.add', { group, items: odd })), [false, null, 'Invalid array length']);

    // What does not make sense as it was asked, the queue's own refusals among them.
    const invalid = {
      'group.rename': { group, name: '' },
      'group.create': { owner: '', name: 'Kitchen' },
      'group.speakers': { group, add: 'kitchen' },
      'group.volume': { group, volume: 101 },
      'speaker.mute': { speaker: 'kitchen', muted: 'yes' },
      seek: { group, positionMs: -1 },
      play: { group, positionMs: 'soon' },
      repeat: { group, mode: 'twice' },
      shuffle: { group, on: 'yes' },
      'queue.add': { group, items: [] },
      'queue.move': { group, id, to: 5 },
    };
    for (const [command, params] of Object.entries(invalid)) {
      const [was, reason, message] = refused(() => env.ask(command, params));
      assert.deepEqual([was, reason], [true, 'invalid'], `${command}: ${message}`);
    }
    assert.deepEqual(refused(() => env.ask('queue.add', { group, items: [{ file: 'relative.flac', path: 'x' }] })), [true, 'invalid', 'a queue item\'s file is an absolute path']);

    // And what is nobody's request at all: a mistake stays one, whatever it is called.
    assert.deepEqual(refused(() => env.groups.commands.play(undefined)).slice(0, 2), [false, null]);
    assert.deepEqual(refusal('no'), Object.assign(new Error('no'), { refused: true, reason: 'invalid' }), 'a refusal with no kind given is of the request-makes-no-sense kind');
  });

  test('repeat one: the track comes round by itself, every time a play of its own, and "next" still moves on', async () => {
    const env = setup();
    const { group, connections: [kitchen], ids } = await playing(env, { tracks: ['b', 'a'] });
    env.ask('repeat', { group, mode: 'one' });
    await run(env, 250 + 13_000);
    assert.deepEqual(env.happened('track-started').map((e) => e.item.id), [ids[0], ids[0], ids[0]]);
    assert.deepEqual(env.happened('track-finished').map((e) => [e.completed, e.playedMs]), [[true, 6000], [true, 6000]]);
    assert.equal(env.group(group).state, 'playing');
    assert.deepEqual(kitchen.kinds(), ['group', 'playback', 'group', 'start'], 'coming round is not heard as a seek');
    assert.deepEqual(env.ask('next', { group }), { ended: false });
    await settle();
    assert.equal(env.group(group).current.id, ids[1], 'asked for, the next track is the next track');
    assert.deepEqual(firstAudioAfter(kitchen, 'clear'), { marker: MARKER.a, index: 0 });
  });

  test('another place in the playing track is the same play, however it is asked for', async () => {
    const env = setup();
    const { group, ids } = await playing(env, { tracks: ['long', 'b'] });
    await run(env, MIN_LEAD_MS + 1000);
    env.ask('play', { group, positionMs: 100_000 });   // play, with a place, while it plays
    await settle();
    await run(env, MIN_LEAD_MS + 4000);
    env.ask('previous', { group });                    // more than three seconds in: back to its start
    await settle();
    await run(env, MIN_LEAD_MS + 500);
    assert.deepEqual(env.happened('track-finished'), []);
    assert.equal(env.happened('track-started').length, 1);
    env.ask('next', { group });
    await settle();
    assert.deepEqual(env.happened('track-finished').map((e) => [e.item.id, e.completed, e.playedMs]), [[ids[0], false, 5500]], 'a second, four seconds and half a second of it were heard');
  });

  test('a play that begins in the middle of a track says so; one that was paused and is stopped before it is heard again ends where it was', async () => {
    const env = setup();
    const { group, ids } = await playing(env);
    await run(env, MIN_LEAD_MS + 1000);
    env.ask('stop', { group });
    env.ask('play', { group, positionMs: 4000 });
    await settle();
    await run(env, MIN_LEAD_MS + 500);
    assert.deepEqual(env.happened('track-started').map((e) => [e.item.id, e.positionMs]), [[ids[0], 0], [ids[0], 4000]]);
    env.ask('pause', { group });
    env.ask('play', { group });
    await settle();
    // Its first chunk is still on its way: nothing more of it has been heard.
    env.ask('stop', { group });
    assert.deepEqual(env.happened('track-finished').map((e) => [e.item.id, e.completed, e.playedMs]), [[ids[0], false, 1000], [ids[0], false, 500]]);
    assert.equal(env.happened('track-started').length, 2);
  });

  test('the main server hears of every change, a moment later, with the state as it is then', () => {
    const env = setup();
    const { group } = env.ask('group.default', { user: 'paul' });
    connect(env, 'kitchen', { requested: group });
    env.ask('queue.add', { group, items: [item('a')] });
    assert.deepEqual(env.happened('state'), [], 'not at once');
    assert.equal(env.timers.fire(STATE_EVENT_DELAY_MS), 1, 'three changes, one event');
    const [first] = env.happened('state');
    assert.equal(first.rev, env.groups.rev);
    assert.deepEqual(first.state, env.groups.snapshot());
    assert.equal(first.state.groups[0].queue.size, 1);
    assert.equal(env.timers.fire(STATE_EVENT_DELAY_MS), 0);

    env.ask('play', { group });
    assert.equal(env.timers.fire(STATE_EVENT_DELAY_MS), 1);
    assert.equal(env.happened('state')[1].state.groups[0].state, 'playing');
    assert.ok(env.happened('state')[1].rev > first.rev);
    assert.deepEqual(env.ask('state.get'), { rev: env.groups.rev, state: env.groups.snapshot() });
  });
});

describe('multiroom groups: speakers that come, go and step out', { timeout: 60_000 }, () => {
  test('a speaker that connects while its group plays joins in, with audio that is still ahead', async () => {
    const env = setup();
    const { group, connections: [kitchen] } = await playing(env, { speakers: ['kitchen'] });
    await run(env, 2000);
    const late = connect(env, 'hall', { requested: group, formats: [FLAC] });
    assert.deepEqual(late.kinds(), ['group', 'playback'], 'told the group plays and what its connection is for; its stream starts with its first chunk');
    assert.equal(late.group.playbackState, 'playing');
    await run(env, 1000);
    assert.equal(late.kinds().at(-1), 'start');
    assert.ok(late.audio[0].ts > env.clock.us - 1_000_000);
    const frame = readFrame(late.audio[0].data);
    assert.equal(frame.marker, MARKER.a);
    assert.equal(late.audio[0].ts, kitchen.audio[0].ts + Math.round(frame.index * 1e6 / SECOND), 'on the same timeline as the one who was there');
    assert.equal(env.group(group).listening, 2);

    // And when its connection closes it is out of the playback: the encoder that ran for it alone is stopped.
    assert.equal(env.encoders.made.length, 1);
    assert.equal(env.encoders.made[0].state, 'open');
    const told = late.log.length;
    env.gone(late);
    assert.equal(env.encoders.made[0].state, 'stopped');
    assert.equal(late.log.length, told, 'nothing is said to a socket that has closed');
    assert.equal(env.group(group).listening, 1);
    // The one that stays has all of the first track by now; the second is taken from the queue five seconds before it begins.
    const sent = kitchen.audio.length;
    await run(env, 2500);
    assert.ok(kitchen.audio.length > sent, 'the other one plays on');
    assert.equal(lastAudio(kitchen).marker, MARKER.b);
  });

  test('the state says a speaker plays from the moment it is sent audio, not from when something next changes', async () => {
    const env = setup();
    const { group } = await playing(env, { speakers: ['kitchen'] });
    await run(env, 1000);
    const of = (event, id) => event.state.speakers.find((speaker) => speaker.id === id);
    // One that joins while the group plays, and whose first chunk is a while in coming: its socket is busy.
    // (For a real one it is an encoder's start, or a tick: later, either way, than the state that tells of its coming.)
    const hall = connect(env, 'hall', { requested: group });
    hall.backlog = SOCKET_HIGH_WATER_BYTES + 1;
    await run(env, 500);
    assert.equal(env.timers.fire(STATE_EVENT_DELAY_MS), 1);
    const coming = env.happened('state').at(-1);
    assert.deepEqual([of(coming, 'hall').connected, of(coming, 'hall').playing, of(coming, 'kitchen').playing], [true, false, true], 'the state that told of its coming: connected, and sent nothing yet');
    assert.equal(coming.rev, env.groups.rev, 'and nothing has changed since');
    assert.equal(env.timers.fire(STATE_EVENT_DELAY_MS), 0);
    hall.backlog = 0;
    await run(env, 300);
    assert.equal(hall.kinds().at(-1), 'start');
    assert.equal(env.timers.fire(STATE_EVENT_DELAY_MS), 1, 'its audio began: that is a change, and whoever follows the state hears of it');
    const begun = env.happened('state').at(-1);
    assert.ok(begun.rev > coming.rev);
    assert.equal(of(begun, 'hall').playing, true, 'a page that shows the speakers no longer says "ready" of one that plays');
    // It is said, not saved: nothing that is kept has changed.
    const study = connect(env, 'study', { requested: group });
    study.backlog = SOCKET_HIGH_WATER_BYTES + 1;
    await run(env, 300);
    env.timers.fire(STATE_EVENT_DELAY_MS);
    const saves = env.store.saves;
    study.backlog = 0;
    await run(env, 300);
    assert.equal(env.timers.fire(STATE_EVENT_DELAY_MS), 1);
    assert.equal(of(env.happened('state').at(-1), 'study').playing, true);
    assert.equal(env.store.saves, saves, 'the moment a stream begins is not written down');
  });

  test('a scheduler the group has let go of is not heard when it tells of a stream', async () => {
    const env = setup();
    const { group } = await playing(env, { speakers: ['kitchen'] });
    await run(env, 500);
    env.timers.fire(STATE_EVENT_DELAY_MS);
    const [{ hooks }] = env.schedulers;
    // While it is the group's, what it tells is a change.
    const rev = env.groups.rev;
    hooks.streaming();
    assert.equal(env.groups.rev, rev + 1);
    assert.equal(env.timers.fire(STATE_EVENT_DELAY_MS), 1);
    // Paused: the group has no scheduler, and the one it had is nobody's.
    env.ask('pause', { group });
    env.timers.fire(STATE_EVENT_DELAY_MS);
    const paused = env.groups.rev;
    hooks.streaming();
    assert.equal(env.groups.rev, paused, 'nothing has changed');
    assert.equal(env.timers.fire(STATE_EVENT_DELAY_MS), 0, 'and nobody is told that something has');
    // Played again, with a scheduler of its own: the first one is still nobody's.
    env.ask('play', { group });
    await settle();
    env.timers.fire(STATE_EVENT_DELAY_MS);
    assert.equal(env.schedulers.length, 2);
    const again = env.groups.rev;
    hooks.streaming();
    assert.equal(env.groups.rev, again);
    env.schedulers[1].hooks.streaming();
    assert.equal(env.groups.rev, again + 1);
  });

  test('one that reports its state later is not sent a stream before', async () => {
    const env = setup();
    const { group } = env.ask('group.default', { user: 'paul' });
    const speaker = fakeConnection('kitchen');
    speaker.hasState = false;
    speaker.setGroup(env.groups.speakers.join(speaker, group));
    env.groups.speakers.activated(speaker);
    env.ask('queue.add', { group, items: [item('a')], play: true });
    await settle();
    await run(env, 500);
    assert.deepEqual(speaker.kinds(), ['group', 'playback', 'group']);
    assert.equal(env.group(group).volume, null);
    speaker.hasState = true;
    env.groups.speakers.changed(speaker);
    await run(env, 500);
    assert.equal(speaker.kinds().at(-1), 'start');
    assert.ok(speaker.audio.length > 0);
  });

  test('a speaker that is in use by something else sits alone, and is back only at the next start of playback', async () => {
    const env = setup();
    const { group, connections: [kitchen, tv] } = await playing(env, { speakers: ['kitchen', 'tv'] });
    await run(env, 1000);
    tv.available = false;
    env.groups.speakers.changed(tv);
    assert.deepEqual(tv.kinds().slice(4), ['end', 'playback', 'group'], 'its stream ends, then playback is dropped, then it is told it is alone');
    assert.notEqual(tv.group.id, group);
    assert.equal(tv.group.playbackState, 'stopped');
    assert.deepEqual([env.speaker('tv').away, env.speaker('tv').group], [true, group], 'it still belongs to the group');
    assert.equal(env.group(group).listening, 1);
    const sent = kitchen.audio.length;
    const tvSent = tv.audio.length;
    await run(env, 1000);
    assert.ok(kitchen.audio.length > sent, 'the other one plays on');
    assert.equal(tv.audio.length, tvSent, 'and nothing more is sent to the one that stepped out');
    assert.deepEqual(kitchen.kinds(), ['group', 'playback', 'group', 'start'], 'which is told nothing: its group still plays');
    assert.equal(env.group(group).state, 'playing');

    // Free again: it is not put back by that, as the spec forbids.
    tv.available = true;
    env.groups.speakers.changed(tv);
    await run(env, 500);
    assert.notEqual(tv.group.id, group);
    assert.equal(tv.kinds().length, 7);

    // A seek is not a start of playback. A pause and a play is.
    env.ask('seek', { group, positionMs: 5000 });
    await settle();
    assert.notEqual(tv.group.id, group);
    env.ask('pause', { group });
    env.ask('play', { group });
    await settle();
    assert.deepEqual(tv.kinds().slice(7), ['playback', 'group', 'start']);
    assert.equal(tv.group.id, group);
    assert.equal(env.speaker('tv').away, false);
  });

  test('client/leave is the same thing; one that is still in use at the next start stays out; putting it in by hand brings it back', async () => {
    const env = setup();
    const { group, connections: [kitchen, phone] } = await playing(env, { speakers: ['kitchen', 'phone'] });
    const saves = env.store.saves;
    env.groups.speakers.left(phone);
    assert.deepEqual(phone.kinds().slice(4), ['end', 'playback', 'group']);
    assert.equal(env.speaker('phone').away, true);
    env.groups.speakers.left(phone);
    assert.equal(phone.kinds().length, 7, 'leaving twice is leaving once');
    assert.equal(env.store.saves, saves, 'sitting out is not something that is saved: it still belongs where it did');
    // Put back by hand while the group plays: it joins in.
    env.ask('group.speakers', { group, add: ['phone'] });
    assert.deepEqual(phone.kinds().slice(7), ['playback', 'group']);
    assert.equal(phone.group.id, group);
    assert.equal(env.speaker('phone').away, false);

    // In use by something else when the group starts: it sits that one out.
    phone.available = false;
    env.groups.speakers.changed(phone);
    env.ask('pause', { group });
    env.ask('play', { group });
    await settle();
    assert.notEqual(phone.group.id, group);
    assert.equal(kitchen.group.playbackState, 'playing');
    // And by hand it is given its place, but not a seat in the playback, while it is in use.
    env.ask('group.speakers', { group, add: ['phone'] });
    assert.notEqual(phone.group.id, group);
    assert.deepEqual([env.speaker('phone').group, env.speaker('phone').away], [group, true]);
  });

  test('a start of playback brings back the speakers that belong to that group, and no others', async () => {
    const env = setup();
    const { group, connections: [, tv] } = await playing(env, { speakers: ['kitchen', 'tv'] });
    tv.available = false;
    env.groups.speakers.changed(tv);
    tv.available = true;
    env.groups.speakers.changed(tv);
    assert.deepEqual([env.speaker('tv').group, env.speaker('tv').away], [group, true], 'free again, and still sitting out');
    const told = tv.log.length;
    const other = env.ask('group.create', { owner: 'paul', name: 'Upstairs' }).group;
    env.ask('queue.add', { group: other, items: [item('b')], play: true });
    await settle();
    await run(env, 500);
    assert.equal(tv.log.length, told, 'another group starting is nothing to it');
    assert.equal(env.group(other).listening, 0);
    assert.deepEqual([env.speaker('tv').group, env.speaker('tv').away], [group, true]);
  });

  test('the last listener is taken out by hand, or one is put in by hand: the wait for a listener starts and ends with that as well', async () => {
    const env = setup();
    const { group } = await playing(env, { speakers: ['kitchen'], tracks: ['long'] });
    await run(env, MIN_LEAD_MS + 1000);
    env.ask('group.speakers', { group, remove: ['kitchen'] });
    assert.deepEqual([env.group(group).state, env.group(group).listening], ['playing', 0]);
    env.ask('group.speakers', { group, add: ['kitchen'] });
    assert.equal(env.timers.fire(EMPTY_GRACE_MS), 0, 'someone is listening again: nothing waits to pause it');
    await run(env, 500);
    env.ask('group.speakers', { group, remove: ['kitchen'] });
    await run(env, 2000);
    assert.equal(env.timers.fire(EMPTY_GRACE_MS), 1);
    assert.deepEqual([env.group(group).state, env.group(group).positionMs], ['paused', 1500], 'paused where it was when the last one was taken out');
  });

  test('what it plays runs out while nobody is listening: it rests where its last listener left, and the rest is not reported as played', async () => {
    const env = setup();
    const { group, connections: [kitchen], ids } = await playing(env, { speakers: ['kitchen'], tracks: ['c'] });   // four seconds
    await run(env, MIN_LEAD_MS + 3000);
    env.gone(kitchen);
    await run(env, 2000);   // its last second plays to nobody, and the queue is over
    assert.deepEqual([env.group(group).state, env.group(group).current.id, env.group(group).positionMs], ['paused', ids[0], 3000]);
    assert.deepEqual(env.happened('track-finished'), [], 'the play is still open, at the three seconds that were heard');
    assert.ok(env.logs.some(([level, message]) => level === 'info' && /ran out with nobody listening; paused where the last listener left/.test(message)));
    assert.equal(env.timers.fire(EMPTY_GRACE_MS), 0, 'nothing is left waiting');
    assert.equal(env.timers.intervals.size, 0);
    assert.deepEqual([env.store.saved().groups[0].state, env.store.saved().groups[0].frame], ['paused', 3 * SECOND]);

    // Someone comes back and plays on: the last second, and now the track has been heard to its end.
    connect(env, 'kitchen');
    env.ask('play', { group });
    await settle();
    await run(env, MIN_LEAD_MS + 1250);
    assert.deepEqual(env.happened('track-finished').map((e) => [e.item.id, e.completed, e.playedMs]), [[ids[0], true, 4000]]);
    assert.equal(env.happened('track-started').length, 1, 'one play of it');
    assert.deepEqual([env.group(group).state, env.group(group).positionMs], ['stopped', 0], 'played out to someone, it stops as a queue does');

    // What follows cannot be played, and it gives up while nobody listens: that is shown, it is stopped, and the
    // play ends at what was heard of it.
    const none = setup({ broken: ['b', 'c', 'long'] });
    const lone = await playing(none, { speakers: ['kitchen'], tracks: ['a', 'b', 'c', 'long'] });
    await run(none, MIN_LEAD_MS + 2000);
    none.gone(lone.connections[0]);
    await run(none, 9000);   // the first track plays out to nobody; three after it cannot be played
    assert.equal(none.group(lone.group).state, 'stopped');
    assert.equal(none.group(lone.group).error.message, 'the file could not be decoded');
    assert.deepEqual(none.happened('track-finished').map((e) => [e.item.id, e.completed, e.playedMs]), [[lone.ids[0], false, 2000]]);
    assert.equal(none.timers.fire(EMPTY_GRACE_MS), 0);
    assert.equal(none.timers.intervals.size, 0);
  });

  test('a speaker taken out of a playing group is told its stream is over; one moved to another playing group keeps playback declared', async () => {
    const env = setup();
    const { group, connections: [kitchen, hall] } = await playing(env);
    const other = env.ask('group.create', { owner: 'paul', name: 'Upstairs' }).group;
    env.ask('queue.add', { group: other, items: [item('b')], play: true });
    await settle();
    env.ask('group.speakers', { group: other, add: ['hall'] });
    assert.deepEqual(hall.kinds().slice(4), ['end', 'group'], 'playback is not dropped between two groups that both play');
    assert.equal(hall.group.id, other);
    await run(env, 1000);
    assert.equal(hall.kinds().at(-1), 'start');
    assert.equal(lastAudio(hall).marker, MARKER.b);
    assert.equal(lastAudio(kitchen).marker, MARKER.a);

    env.ask('group.speakers', { group: other, remove: ['hall'] });
    assert.deepEqual(hall.kinds().slice(-3), ['end', 'playback', 'group']);
    assert.equal(hall.group.playbackState, 'stopped');
    env.ask('group.delete', { group });
    assert.deepEqual(kitchen.kinds().slice(4), ['end', 'playback', 'group']);
    assert.equal(env.groups.playing(), true, 'the other group plays on');
  });

  test('a renamed speaker is known by its new name, and the group it sits alone in carries it', () => {
    const env = setup();
    const speaker = connect(env, 'kitchen', { name: 'Kitchen' });
    speaker.name = 'Kitchen (new)';
    env.groups.speakers.changed(speaker);
    assert.equal(env.speaker('kitchen').name, 'Kitchen (new)');
    assert.equal(speaker.group.name, 'Kitchen (new)');
    assert.equal(env.store.saved().speakers[0].name, 'Kitchen (new)');
  });

  test('a group nobody listens to is paused after a while, where its last listener left', async () => {
    const env = setup();
    const { group, connections: [kitchen] } = await playing(env, { speakers: ['kitchen'] });
    await run(env, 3250);
    env.gone(kitchen);
    assert.equal(env.group(group).listening, 0);
    assert.equal(env.group(group).state, 'playing', 'not at once: a page reload is back in a moment');
    await run(env, 5000);
    assert.equal(env.group(group).positionMs, 8000);
    assert.equal(env.timers.fire(EMPTY_GRACE_MS), 1);
    assert.deepEqual([env.group(group).state, env.group(group).positionMs], ['paused', 3000]);
    assert.ok(env.logs.some(([level, message]) => level === 'info' && /nobody has been listening/.test(message)));
    assert.equal(env.timers.timeouts.size, 1, 'only the state event is still pending');
    // The play is what it was when the listener left: the five seconds after that are not in it.
    env.ask('stop', { group });
    assert.deepEqual(plays(env), [['started', 'a', 0], ['finished', 'a', false, 3000]]);
  });

  test('what plays to nobody is not reported as played', async () => {
    const env = setup();
    const { group, connections: [kitchen], ids } = await playing(env, { speakers: ['kitchen'], tracks: ['a', 'long'] });
    await run(env, MIN_LEAD_MS + 4750);   // 4.75 s of the first track have been heard
    env.gone(kitchen);
    await run(env, 20_000);               // it plays on to nobody: the first track ends, the second begins
    assert.equal(env.group(group).current.id, ids[1]);
    assert.deepEqual(env.happened('track-started').map((e) => e.item.id), [ids[0]], 'nothing is said yet of plays nobody is hearing');
    assert.deepEqual(env.happened('track-finished'), []);
    // What is written down meanwhile is the place its last listener heard: an engine that dies now comes back there.
    assert.equal(env.timers.turn(CHECKPOINT_MS), 1);
    const saved = env.store.saved().groups[0];
    assert.deepEqual([saved.queue.current, saved.frame], [ids[0], 4.75 * SECOND]);

    assert.equal(env.timers.fire(EMPTY_GRACE_MS), 1);
    assert.deepEqual([env.group(group).state, env.group(group).current.id, env.group(group).positionMs], ['paused', ids[0], 4750]);
    assert.deepEqual(env.happened('track-started').map((e) => e.item.id), [ids[0]]);
    assert.deepEqual(env.happened('track-finished'), [], 'the play of the first track is still open, at what was heard of it');

    // Someone comes back and plays on: it is the same play, and when it is skipped it has been heard for 4.75 s and then 1 s.
    const back = connect(env, 'kitchen');
    env.ask('play', { group });
    await settle();
    await run(env, MIN_LEAD_MS + 1000);
    assert.deepEqual(env.happened('track-started').map((e) => e.item.id), [ids[0]], 'no second start of the same play');
    env.ask('next', { group });
    await settle();
    assert.deepEqual(env.happened('track-finished').map((e) => [e.item.id, e.completed, e.playedMs]), [[ids[0], false, 5750]]);
    assert.deepEqual(readFrame(back.audio[0].data), { marker: MARKER.a, index: 4.75 * SECOND });
  });

  test('someone who is back in time: the plays in between are reported after all, in the order they happened', async () => {
    const env = setup();
    const { group, connections: [kitchen], ids } = await playing(env, { speakers: ['kitchen'], tracks: ['c', 'a'] });
    await run(env, MIN_LEAD_MS + 3000);
    env.gone(kitchen);
    await run(env, 3000);   // the four-second track ends, the next begins
    assert.equal(env.group(group).current.id, ids[1]);
    assert.equal(env.happened('track-finished').length + env.happened('track-started').length, 1, 'held back while nobody is there');
    connect(env, 'kitchen');
    const plays = env.events.filter((e) => e.event !== 'state').map((e) => [e.event, e.item.id, e.completed, e.playedMs]);
    assert.deepEqual(plays, [
      ['track-started', ids[0], undefined, undefined],
      ['track-finished', ids[0], true, 4000],
      ['track-started', ids[1], undefined, undefined],
    ]);
    assert.equal(env.timers.fire(EMPTY_GRACE_MS), 0);
  });

  test('a speaker that connects is a listener once it has said that it is free, and not before', async () => {
    const env = setup();
    const { group, connections: [kitchen] } = await playing(env, { speakers: ['kitchen'], tracks: ['c', 'a'] });
    await run(env, MIN_LEAD_MS + 3000);
    env.gone(kitchen);
    await run(env, 3000);   // the four-second track ends, the next begins, to nobody
    const back = connectSilent(env, 'kitchen');
    assert.equal(back.group.id, group);
    assert.deepEqual(plays(env), [['started', 'c', 0]], 'it has not said yet whether it can play anything');
    // Free, but its player has said nothing yet: it cannot be sent a stream, so it does not hear one.
    back.available = true;
    env.groups.speakers.changed(back);
    assert.deepEqual(plays(env), [['started', 'c', 0]]);
    reports(env, back);
    assert.deepEqual(plays(env), [['started', 'c', 0], ['finished', 'c', true, 4000], ['started', 'a', 0]]);
    assert.equal(env.timers.fire(EMPTY_GRACE_MS), 0);

    // One that turns out to be in use by something else was never a listener: nobody came. It is alone in its
    // group, so the group stops, where its last listener left.
    const other = setup();
    const lone = await playing(other, { speakers: ['kitchen'], tracks: ['c', 'a'] });
    await run(other, MIN_LEAD_MS + 3000);
    other.gone(lone.connections[0]);
    await run(other, 3000);
    const busy = connectSilent(other, 'kitchen');
    reports(other, busy, { available: false });
    assert.deepEqual([other.group(lone.group).state, other.group(lone.group).current.title, other.group(lone.group).positionMs], ['paused', 'c', 3000]);
    assert.deepEqual(plays(other), [['started', 'c', 0]], 'nothing that played to nobody is reported');
    assert.deepEqual([busy.group.id, busy.group.playbackState, busy.playback], [lone.group, 'stopped', false], 'it stays in its seat');
    assert.equal(other.timers.fire(EMPTY_GRACE_MS), 0);
    assert.ok(other.logs.some(([level, message]) => level === 'info' && /its only speaker has stepped out; paused where the last listener left/.test(message)));
  });

  test('a command to a group that plays to nobody acts on where it has got to, and what nobody heard is still not reported', async () => {
    // One speaker hears three seconds of a ten-second track and goes. Ten seconds later, three seconds into the
    // next track, which nobody has heard, a remote sends a command.
    const scene = async () => {
      const env = setup();
      const { group, connections: [kitchen], ids } = await playing(env, { speakers: ['kitchen'], tracks: ['a', 'b', 'c'] });
      await run(env, MIN_LEAD_MS + 3000);
      env.gone(kitchen);
      await run(env, 10_000);
      assert.deepEqual([env.group(group).current.title, env.group(group).positionMs], ['b', 3000]);
      return { env, group, ids };
    };
    const heard = [['started', 'a', 0], ['finished', 'a', false, 3000]];
    const where = (env, group) => [env.group(group).state, env.group(group).current?.title ?? null, env.group(group).positionMs];

    // What brings it to rest: it rests where its state said it was, and the play ends at what was heard of it.
    const rests = {
      pause: ['paused', 'b', 3000],
      stop: ['stopped', 'b', 0],
      'queue.clear': ['stopped', null, 0],
    };
    for (const [command, expected] of Object.entries(rests)) {
      const { env, group } = await scene();
      env.ask(command, { group });
      assert.deepEqual(where(env, group), expected, command);
      assert.deepEqual(plays(env), heard, `${command}: the first track was heard for three seconds and not to its end; the second not at all`);
      assert.equal(env.timers.fire(EMPTY_GRACE_MS), 0, `${command}: nothing is left waiting`);
    }
    const deleted = await scene();
    deleted.env.ask('group.delete', { group: deleted.group });
    assert.deepEqual(plays(deleted.env), heard, 'group.delete');
    const ended = await scene();
    ended.env.ask('queue.remove', { group: ended.group, ids: [ended.ids[1], ended.ids[2]] });   // the track it is on, and the last
    assert.deepEqual(where(ended.env, ended.group), ['stopped', 'a', 0]);
    assert.deepEqual(plays(ended.env), heard, 'queue.remove, to the end of the queue');

    // Paused by a remote and played again when someone is there: that is a play of the second track, from where it was paused.
    const resumed = await scene();
    resumed.env.ask('pause', { group: resumed.group });
    connect(resumed.env, 'kitchen');
    resumed.env.ask('play', { group: resumed.group });
    await settle();
    await run(resumed.env, MIN_LEAD_MS + 500);
    assert.deepEqual(plays(resumed.env), [...heard, ['started', 'b', 3000]]);

    // What moves it: it goes where it was told, the play that was heard ends, and the wait for a listener begins again there.
    const moves = {
      next: [(env, group) => env.ask('next', { group }), ['paused', 'c', 0]],
      seek: [(env, group) => env.ask('seek', { group, positionMs: 1000 }), ['paused', 'b', 1000]],
      'queue.play': [(env, group, ids) => env.ask('queue.play', { group, id: ids[0] }), ['paused', 'a', 0]],
    };
    for (const [command, [act, expected]] of Object.entries(moves)) {
      const { env, group, ids } = await scene();
      act(env, group, ids);
      await settle();
      assert.equal(env.group(group).state, 'playing', command);
      assert.deepEqual(plays(env), heard, command);
      assert.deepEqual(env.happened('track-finished').map((e) => e.outcome), ['stopped'], `${command}: that play was over when its last listener left, whatever is asked for since`);
      await run(env, 2000);
      assert.equal(env.timers.fire(EMPTY_GRACE_MS), 1, `${command}: nobody came`);
      assert.deepEqual(where(env, group), expected, `${command}: paused where it was sent, not where it had got to since`);
      assert.deepEqual(plays(env), heard, `${command}: and nothing more was heard`);
    }

    // A seek in the track that was being heard goes on with the same play.
    const same = setup();
    const lone = await playing(same, { speakers: ['kitchen'], tracks: ['a', 'b'] });
    await run(same, MIN_LEAD_MS + 3000);
    same.gone(lone.connections[0]);
    await run(same, 2000);
    same.ask('seek', { group: lone.group, positionMs: 8000 });
    await settle();
    assert.deepEqual(plays(same), [['started', 'a', 0]]);
    connect(same, 'kitchen');
    await run(same, MIN_LEAD_MS + 2000 + 100);
    assert.deepEqual(plays(same), [['started', 'a', 0], ['finished', 'a', true, 5000], ['started', 'b', 0]], 'three seconds before the seek and the two after it');
  });

  test('a queue edit while nobody listens leaves the wait as it is: the same place is prepared again, nobody asked to be anywhere else', async () => {
    // The listener goes in the last seconds of the first track, when the second has been taken from the queue.
    // A second later a remote puts another track next, so the audio is prepared again from where it has got to.
    const scene = async () => {
      const env = setup();
      const { group, connections: [kitchen] } = await playing(env, { speakers: ['kitchen'] });
      await run(env, MIN_LEAD_MS + 5500);
      env.gone(kitchen);
      await run(env, 1000);
      env.ask('queue.add', { group, items: [item('long')], at: 'next' });
      await settle();
      assert.deepEqual(env.library.opened.map((d) => [path.basename(d.file), d.startFrame]), [['a.flac', 0], ['b.flac', 0], ['a.flac', 6.5 * SECOND], ['long.flac', 0]], 'prepared again from six and a half seconds in, with the new track after it');
      assert.deepEqual(plays(env), [['started', 'a', 0]], 'and nothing is said of it');
      return { env, group };
    };

    // Nobody comes: it is paused where the listener left, when the wait that began then is over.
    const { env, group } = await scene();
    await run(env, 2000);
    assert.equal(env.timers.fire(EMPTY_GRACE_MS), 1);
    assert.deepEqual([env.group(group).state, env.group(group).current.title, env.group(group).positionMs], ['paused', 'a', 5500]);
    env.ask('stop', { group });
    assert.deepEqual(plays(env), [['started', 'a', 0], ['finished', 'a', false, 5500]]);

    // Someone is back in time: what played in between is reported as it happened, the track put next included.
    const back = await scene();
    await run(back.env, MIN_LEAD_MS + 3000);
    connect(back.env, 'kitchen');
    await run(back.env, 1000);
    assert.deepEqual(plays(back.env), [['started', 'a', 0], ['finished', 'a', true, 10_000], ['started', 'long', 0]]);
    assert.equal(back.env.timers.fire(EMPTY_GRACE_MS), 0);
  });

  test('a command that comes just after a track has ended, before any tick has noticed, acts on the track that plays', async () => {
    const scene = async () => {
      const env = setup();
      const started = await playing(env, { speakers: ['kitchen'] });
      await run(env, MIN_LEAD_MS + 10_000 - 60);
      env.clock.advanceMs(100);   // the first track ended 40 ms ago, and the second plays
      return { env, ...started };
    };
    const skip = await scene();
    assert.deepEqual(skip.env.ask('next', { group: skip.group }), { ended: false });
    await settle();
    assert.equal(skip.env.group(skip.group).current.id, skip.ids[2], 'the track after the one that had just begun, not that one from its start');
    assert.deepEqual(plays(skip.env), [['started', 'a', 0], ['finished', 'a', true, 10_000], ['started', 'b', 0], ['finished', 'b', false, 40]]);

    // Taking the track that has just ended out of the queue is not heard: it is not the one that plays.
    const edit = await scene();
    assert.deepEqual(edit.env.ask('queue.remove', { group: edit.group, ids: [edit.ids[0]] }), { removed: 1 });
    await settle();
    await run(edit.env, 300);
    assert.deepEqual(edit.connections[0].kinds(), ['group', 'playback', 'group', 'start'], 'no clear');
    assert.equal(edit.env.group(edit.group).current.id, edit.ids[1]);
    assert.deepEqual(plays(edit.env), [['started', 'a', 0], ['finished', 'a', true, 10_000], ['started', 'b', 0]]);
  });

  test('a track boundary that falls between two ticks: a track the last listener heard to its end did end, and one nobody heard did not begin', async () => {
    // The listener goes 40 ms after the first track ended, before any tick has noticed that it did.
    const env = setup();
    const { group, connections: [kitchen] } = await playing(env, { speakers: ['kitchen'], tracks: ['a', 'b'] });
    await run(env, MIN_LEAD_MS + 10_000 - 60);
    env.clock.advanceMs(100);
    env.gone(kitchen);
    assert.deepEqual(plays(env), [['started', 'a', 0], ['finished', 'a', true, 10_000], ['started', 'b', 0]]);
    assert.equal(env.timers.fire(EMPTY_GRACE_MS), 1);
    assert.deepEqual([env.group(group).state, env.group(group).current.title, env.group(group).positionMs], ['paused', 'b', 40]);
    env.ask('stop', { group });
    assert.deepEqual(plays(env).at(-1), ['finished', 'b', false, 40]);

    // The other way round: the listener went long ago, and the wait for one runs out 40 ms after the first track ended.
    const other = setup();
    const lone = await playing(other, { speakers: ['kitchen'], tracks: ['a', 'b'] });
    await run(other, MIN_LEAD_MS + 3000);
    other.gone(lone.connections[0]);
    await run(other, 7000 - 60);
    other.clock.advanceMs(100);
    assert.equal(other.timers.fire(EMPTY_GRACE_MS), 1);
    assert.deepEqual(plays(other), [['started', 'a', 0]], 'the second track is not reported as begun: nobody heard it');
    assert.deepEqual([other.group(lone.group).state, other.group(lone.group).current.title, other.group(lone.group).positionMs], ['paused', 'a', 3000]);
    other.ask('stop', { group: lone.group });
    assert.deepEqual(plays(other), [['started', 'a', 0], ['finished', 'a', false, 3000]], 'and the play is still the first track\'s, at what was heard of it');
  });

  test('what is written down while nobody listens is a place in a track that is still in the queue', async () => {
    const env = setup();
    const { group, connections: [kitchen], ids } = await playing(env, { speakers: ['kitchen'], tracks: ['c', 'long'] });
    await run(env, MIN_LEAD_MS + 3000);
    env.gone(kitchen);       // where its last listener left: three seconds into the first track
    await run(env, 2000);    // which has ended since; the second plays to nobody
    env.ask('queue.remove', { group, ids: [ids[0]] });
    assert.equal(env.timers.turn(CHECKPOINT_MS), 1);
    const saved = env.store.saved().groups[0];
    assert.deepEqual([saved.queue.current, saved.frame], [ids[1], 0], 'not the second track at the first one\'s three seconds');
    const restarted = setup({ saved: env.store.saved() });
    assert.deepEqual([restarted.group(group).state, restarted.group(group).current.id, restarted.group(group).positionMs], ['paused', ids[1], 0]);
    // And when nobody comes it rests there too, with the play of the track that is gone ended at what was heard of it.
    assert.equal(env.timers.fire(EMPTY_GRACE_MS), 1);
    assert.deepEqual([env.group(group).state, env.group(group).current.id, env.group(group).positionMs], ['paused', ids[1], 0]);
    assert.deepEqual(plays(env), [['started', 'c', 0], ['finished', 'c', false, 3000]]);
  });

  test('a second connection of a speaker does not pull its first, which is in use, into a group that plays', async () => {
    const env = setup();
    const home = env.ask('group.default', { user: 'paul' }).group;
    const party = env.ask('group.create', { owner: 'paul', name: 'Party' }).group;
    env.ask('queue.add', { group: party, items: [item('long')] });
    const one = connect(env, 'phone', { requested: home });
    connect(env, 'hall', { requested: party });
    env.ask('play', { group: party });
    await settle();
    await run(env, 1000);
    // In use by something else while alone in a group that is not playing: it stays in its seat.
    one.available = false;
    env.groups.speakers.changed(one);
    assert.equal(one.group.id, home);
    // The same speaker connects a second time (another tab) and asks for the group that plays.
    const two = connect(env, 'phone', { requested: party });
    assert.equal(two.group.id, party);
    assert.notEqual(one.group.id, party, 'the one that is in use sits out');
    assert.deepEqual([one.playback, one.group.playbackState, env.speaker('phone').group], [false, 'stopped', party]);
    assert.equal(env.group(party).listening, 2, 'the hall and the second tab');
    one.available = true;
    env.groups.speakers.changed(one);
    await run(env, 1000);
    assert.deepEqual([one.streaming, one.playback], [false, false], 'free again, it is not put into what plays');
    // The next start of playback includes it.
    env.ask('pause', { group: party });
    env.ask('play', { group: party });
    await settle();
    assert.equal(one.group.id, party);
    assert.equal(one.kinds().at(-1), 'start');
  });

  test('a mistake in what a group does while it plays stops that group and tells its speakers; nothing else stops', async () => {
    const env = setup();
    const { group, connections: [kitchen] } = await playing(env, { speakers: ['kitchen'], tracks: ['long'] });
    const other = env.ask('group.create', { owner: 'paul', name: 'Upstairs' }).group;
    const hall = connect(env, 'hall', { requested: other });
    env.ask('queue.add', { group: other, items: [item('long')], play: true });
    await settle();
    await run(env, MIN_LEAD_MS - 20);
    env.mistake = true;   // the next thing a group reports (the first group's first frame is about to play) goes wrong
    await run(env, 200);
    assert.deepEqual([env.group(group).state, env.group(group).error], ['stopped', { item: null, message: 'playback stopped unexpectedly' }]);
    assert.deepEqual(kitchen.kinds().slice(4), ['end', 'playback', 'group'], 'its speaker is told the stream is over and that the group has stopped');
    assert.deepEqual([kitchen.playback, kitchen.group.playbackState], [false, 'stopped']);
    assert.ok(env.logs.some(([level, message]) => level === 'error' && /the scheduler failed: TypeError: something in here is broken/.test(message)), 'with where it happened, in the log');
    assert.equal(JSON.stringify(env.groups.snapshot()).includes('something in here'), false, 'and not in the state');
    assert.deepEqual(env.library.opened.map((d) => d.stopped), [true, false], 'its ffmpeg is ended, and the other group\'s is not');
    // The other group never noticed.
    assert.equal(env.group(other).state, 'playing');
    const sent = hall.audio.length;
    await run(env, 500);
    assert.ok(hall.audio.length > sent);
    // And the one that stopped can be started again.
    env.ask('play', { group });
    await settle();
    assert.equal(env.group(group).state, 'playing');
    assert.equal(env.group(group).error, null);
  });

  test('the only one listening steps out: there is nobody to play to, so the group is paused, and it stays in its seat', async () => {
    const env = setup();
    const { group, connections: [kitchen] } = await playing(env, { speakers: ['kitchen'] });
    await run(env, 1250);
    kitchen.available = false;
    env.groups.speakers.changed(kitchen);
    assert.deepEqual(kitchen.kinds().slice(4), ['end', 'playback', 'group']);
    assert.deepEqual(kitchen.group, { id: group, name: 'paul', playbackState: 'stopped' }, 'the same group, said to have stopped');
    assert.deepEqual([env.group(group).state, env.group(group).positionMs, env.group(group).listening], ['paused', 1000, 1]);
    assert.equal(env.speaker('kitchen').away, false);
    assert.equal(env.timers.fire(EMPTY_GRACE_MS), 0, 'nothing is left playing to nobody');

    // Free again: nothing starts by itself. Play does, and it is in.
    kitchen.available = true;
    env.groups.speakers.changed(kitchen);
    assert.equal(env.group(group).state, 'paused');
    env.ask('play', { group });
    await settle();
    assert.deepEqual(kitchen.kinds().slice(7), ['playback', 'group', 'start']);
    assert.deepEqual(readFrame(kitchen.audio.at(-1).data).marker, MARKER.a);

    // client/leave from the only listener is the same thing.
    env.groups.speakers.left(kitchen);
    assert.equal(env.group(group).state, 'paused');
    assert.equal(kitchen.group.id, group);

    // In use by something else when its group is started: it sits that one out, or it would join by itself the moment it was free.
    kitchen.available = false;
    env.groups.speakers.changed(kitchen);
    assert.equal(kitchen.group.id, group, 'a stopped group it is alone in is where it stays');
    env.ask('play', { group });
    await settle();
    assert.notEqual(kitchen.group.id, group);
    assert.deepEqual([env.speaker('kitchen').away, env.group(group).listening, env.group(group).state], [true, 0, 'playing']);
    kitchen.available = true;
    env.groups.speakers.changed(kitchen);
    await run(env, 500);
    assert.notEqual(kitchen.group.id, group, 'free again, it is not put back in the middle of what plays');
    assert.equal(kitchen.streaming, false);
  });

  test('someone who is back in time finds the music where it would have been; a group started with nobody in it gets the same patience', async () => {
    const env = setup();
    const { group, connections: [kitchen] } = await playing(env, { speakers: ['kitchen'] });
    await run(env, 2250);
    env.gone(kitchen);
    await run(env, 1000);
    const back = connect(env, 'kitchen');
    assert.equal(env.timers.fire(EMPTY_GRACE_MS), 0, 'nobody is waiting to pause it any more');
    await run(env, 500);
    assert.equal(env.group(group).state, 'playing');
    assert.ok(readFrame(back.audio[0].data).index > 3 * SECOND);

    const empty = env.ask('group.create', { owner: 'paul', name: 'Nobody home' }).group;
    env.ask('queue.add', { group: empty, items: [item('a')], play: true });
    await settle();
    await run(env, 2250);
    assert.equal(env.timers.fire(EMPTY_GRACE_MS), 1);
    assert.deepEqual([env.group(empty).state, env.group(empty).positionMs], ['paused', 0]);
    // Paused or stopped by hand first: nothing is left waiting.
    env.gone(back);
    env.ask('pause', { group });
    assert.equal(env.timers.fire(EMPTY_GRACE_MS), 0);
  });
});

describe('multiroom groups: the queue, while it plays and while it does not', { timeout: 60_000 }, () => {
  test('tracks are added, listed a page at a time, moved and removed by id', () => {
    const env = setup();
    const { group } = env.ask('group.default', { user: 'paul' });
    const { ids } = env.ask('queue.add', { group, items: [item('a'), item('b')] });
    assert.equal(ids.length, 2);
    const [c] = env.ask('queue.add', { group, items: [item('c')], at: 'next' }).ids;
    const listed = env.ask('queue.get', { group });
    assert.deepEqual(listed.items.map((entry) => entry.title), ['a', 'c', 'b']);
    assert.deepEqual({ rev: listed.rev, size: listed.size, from: listed.from, current: listed.current, repeat: listed.repeat, shuffle: listed.shuffle }, { rev: 3, size: 3, from: 0, current: ids[0], repeat: 'off', shuffle: false });
    assert.equal(listed.items[0].file, undefined);
    assert.deepEqual(env.ask('queue.get', { group, from: 1, limit: 1 }).items.map((entry) => entry.id), [c]);
    assert.equal(env.ask('queue.get', { group, from: -3, limit: 0 }).items.length, 3, 'a page that makes no sense is the first page');
    assert.equal(env.ask('queue.get', { group, limit: 1e9 }).items.length, 3);
    assert.equal(MAX_QUEUE_PAGE, 500);

    env.ask('queue.move', { group, id: c, to: 2 });
    assert.deepEqual(env.ask('queue.get', { group }).items.map((entry) => entry.title), ['a', 'b', 'c']);
    assert.throws(() => env.ask('queue.move', { group, id: 'nope', to: 0 }), /no such track in the queue/);
    assert.throws(() => env.ask('queue.move', { group, id: c, to: 9 }), /to is an index in the queue/);
    assert.deepEqual(env.ask('queue.remove', { group, ids: [ids[1], 'nope'] }), { removed: 1 });
    assert.deepEqual(env.ask('queue.remove', { group, ids: ['nope'] }), { removed: 0 });
    assert.equal(env.group(group).queue.size, 2);
    assert.equal(env.group(group).queue.rev, 5, 'every change to the queue has its own number');

    assert.throws(() => env.ask('queue.add', { group, items: [{ path: 'no file' }] }), /a queue item needs file/);
    assert.throws(() => env.ask('queue.add', { group, items: [] }), /nothing to add/);
    assert.throws(() => env.ask('queue.add', { group, items: [item('a')], at: 99 }), /at is an index/);
    assert.throws(() => env.ask('queue.add', { group: 'nope', items: [item('a')] }), /no such group/);
    assert.throws(() => env.ask('queue.play', { group, id: 'nope' }), /no such track in the queue/);
    env.ask('queue.clear', { group });
    assert.deepEqual([env.group(group).queue.size, env.group(group).current, env.group(group).state], [0, null, 'stopped']);

    // A long queue is read a page at a time, whatever is asked for.
    const big = env.ask('group.create', { owner: 'paul', name: 'Big' }).group;
    env.ask('queue.add', { group: big, items: Array.from({ length: MAX_QUEUE_PAGE + 100 }, () => item('a')) });
    assert.equal(env.ask('queue.get', { group: big }).items.length, MAX_QUEUE_PAGE);
    assert.equal(env.ask('queue.get', { group: big, limit: 1e9 }).items.length, MAX_QUEUE_PAGE, 'never more than a page at once');
    const rest = env.ask('queue.get', { group: big, from: MAX_QUEUE_PAGE, limit: 1e9 });
    assert.deepEqual([rest.items.length, rest.from, rest.size], [100, MAX_QUEUE_PAGE, MAX_QUEUE_PAGE + 100]);
  });

  test('added with play: it starts; a track of the queue can be played by its id', async () => {
    const env = setup();
    const { group } = env.ask('group.default', { user: 'paul' });
    const kitchen = connect(env, 'kitchen', { requested: group });
    const [a] = env.ask('queue.add', { group, items: [item('a')] }).ids;
    assert.equal(env.group(group).queue.rev, 2);
    const [b, c] = env.ask('queue.add', { group, items: [item('b'), item('c')], play: true }).ids;
    assert.equal(env.group(group).queue.rev, 3, 'every change to the queue has its own number, also one that starts it');
    await settle();
    assert.deepEqual([env.group(group).state, env.group(group).current.id], ['playing', b]);
    assert.deepEqual(readFrame(kitchen.audio[0].data), { marker: MARKER.b, index: 0 });
    env.ask('queue.play', { group, id: a });
    await settle();
    assert.deepEqual(firstAudioAfter(kitchen, 'clear'), { marker: MARKER.a, index: 0 });
    assert.equal(env.group(group).current.id, a);
    assert.equal(c.length > 0, true);

    // A request is done whole or not at all. With no ffmpeg nothing can be played, so nothing is queued
    // either. (It used to queue the tracks and then refuse, and a client that tried again had them twice.)
    const quiet = setup();
    quiet.ffmpeg = null;
    const other = quiet.ask('group.default', { user: 'paul' }).group;
    assert.throws(() => quiet.ask('queue.add', { group: other, items: [item('a')], play: true }), /ffmpeg is not available/);
    assert.deepEqual([quiet.group(other).queue.size, quiet.group(other).queue.rev], [0, 1], 'the queue is as it was');
    // Asked only to queue them, it does: that needs no ffmpeg.
    quiet.ask('queue.add', { group: other, items: [item('a')] });
    assert.deepEqual([quiet.group(other).queue.size, quiet.group(other).state], [1, 'stopped']);
  });

  test('added with start: the first plays only if nothing was queued, and a group that cannot begin is queued to in silence', async () => {
    const env = setup();
    const { group } = env.ask('group.default', { user: 'paul' });
    const kitchen = connect(env, 'kitchen', { requested: group });
    // Into an empty queue: what a browser's own player does with the first track of a list.
    const [a] = env.ask('queue.add', { group, items: [item('a'), item('b')], start: true }).ids;
    assert.equal(env.group(group).queue.rev, 2, 'one change to the queue, as with play');
    await settle();
    assert.deepEqual([env.group(group).state, env.group(group).current.id], ['playing', a]);
    assert.deepEqual(readFrame(kitchen.audio[0].data), { marker: MARKER.a, index: 0 });
    // Into a queue that has tracks: they are queued, and what plays goes on. (Two pages that
    // queue at the same moment both say `start`: the second must not cut the first one off.)
    const cuts = kitchen.kinds().filter((kind) => kind === 'clear').length;
    env.ask('queue.add', { group, items: [item('c')], start: true });
    await settle();
    assert.deepEqual([env.group(group).state, env.group(group).current.id, env.group(group).queue.size], ['playing', a, 3]);
    assert.equal(kitchen.kinds().filter((kind) => kind === 'clear').length, cuts, 'nothing was cut off');
    // Nor into one that is stopped with tracks in it: `start` is for an empty queue, `play` for any.
    env.ask('stop', { group });
    await settle();
    env.ask('queue.add', { group, items: [item('c')], start: true });
    await settle();
    assert.deepEqual([env.group(group).state, env.group(group).queue.size], ['stopped', 4]);
    // Emptied, it starts again. Only `true` is a yes; and with `play` as well it starts once, as `play` does.
    env.ask('queue.clear', { group });
    env.ask('queue.add', { group, items: [item('a')], start: 'yes' });
    assert.equal(env.group(group).state, 'stopped');
    env.ask('queue.clear', { group });
    const [again] = env.ask('queue.add', { group, items: [item('b'), item('c')], start: true, play: true }).ids;
    await settle();
    assert.deepEqual([env.group(group).state, env.group(group).current.id], ['playing', again]);

    // A group that cannot be started now is not refused its tracks, as it is with `play`: they
    // are queued, and it stays silent. With no ffmpeg:
    const quiet = setup();
    quiet.ffmpeg = null;
    const other = quiet.ask('group.default', { user: 'paul' }).group;
    assert.equal(quiet.ask('queue.add', { group: other, items: [item('a')], start: true }).ids.length, 1);
    assert.deepEqual([quiet.group(other).queue.size, quiet.group(other).state], [1, 'stopped']);
    // And with as many groups playing as may play at once:
    const busy = setup();
    const made = [];
    for (let i = 0; i < MAX_PLAYING + 1; i++) {
      const created = busy.ask('group.create', { owner: 'paul', name: `Room ${i}` }).group;
      if (i < MAX_PLAYING) { busy.ask('queue.add', { group: created, items: [item('long')], play: true }); }
      made.push(created);
    }
    assert.equal(busy.ask('queue.add', { group: made.at(-1), items: [item('a')], start: true }).ids.length, 1);
    assert.deepEqual([busy.group(made.at(-1)).queue.size, busy.group(made.at(-1)).state], [1, 'stopped']);
    // One of them stops: the next empty queue that is added to starts.
    busy.ask('stop', { group: made[0] });
    busy.ask('queue.clear', { group: made.at(-1) });
    busy.ask('queue.add', { group: made.at(-1), items: [item('a')], start: true });
    assert.equal(busy.group(made.at(-1)).state, 'playing');

    // Shuffled: the first of them as they were asked for is the one that plays, wherever the shuffle
    // puts the others. And with a place: in an empty queue every place is the first.
    const mixed = setup();
    for (const [name, extra] of [['Shuffled', {}], ['Next', { at: 'next' }], ['Top', { at: 0 }]]) {
      const made_ = mixed.ask('group.create', { owner: 'paul', name }).group;
      if (name === 'Shuffled') { mixed.ask('shuffle', { group: made_, on: true }); }
      const [first] = mixed.ask('queue.add', { group: made_, items: [item('a'), item('b'), item('c')], start: true, ...extra }).ids;
      await settle();
      assert.deepEqual([mixed.group(made_).state, mixed.group(made_).current.id, mixed.group(made_).queue.size], ['playing', first, 3], name);
    }
    env.groups.stopAll();
    busy.groups.stopAll();
    mixed.groups.stopAll();
  });

  test('an edit that does not touch what is about to play is not heard', async () => {
    const env = setup();
    const { group, connections: [kitchen], ids } = await playing(env);
    await run(env, 1000);
    const [x] = env.ask('queue.add', { group, items: [item('c')], at: 'next' }).ids;
    env.ask('queue.move', { group, id: ids[2], to: 1 });
    env.ask('queue.remove', { group, ids: [ids[1]] });
    env.ask('shuffle', { group, on: true });
    env.ask('shuffle', { group, on: false });
    env.ask('repeat', { group, mode: 'all' });
    assert.deepEqual(kitchen.kinds(), ['group', 'playback', 'group', 'start'], 'no clear, no new stream');
    // And it plays in the order the queue has now: a, then the old third track, then the new one.
    await run(env, 9500);
    assert.equal(env.group(group).current.id, ids[2]);
    // Nor is taking out a track that has played already.
    assert.deepEqual(env.ask('queue.remove', { group, ids: [ids[0]] }), { removed: 1 });
    await run(env, 4000);
    assert.equal(env.group(group).current.id, x);
    assert.deepEqual(kitchen.kinds(), ['group', 'playback', 'group', 'start']);
    // The first track, the old third, the new one, and (the queue repeats) the old third again: each decoded once, from its start.
    assert.deepEqual(env.library.opened.map((d) => [d.file, d.startFrame]), [[file('a'), 0], [file('c'), 0], [file('c'), 0], [file('c'), 0]], 'nothing was prepared a second time');
  });

  test('an edit that changes what the scheduler has already taken prepares the audio again, from where it is', async () => {
    const env = setup();
    const { group, connections: [kitchen], ids } = await playing(env);
    // Five seconds before the first track ends, the second is taken from the queue.
    await run(env, MIN_LEAD_MS + 10_000 - COMMIT_MS + 500);
    assert.equal(env.group(group).positionMs, 5500);
    const [x] = env.ask('queue.add', { group, items: [item('c')], at: 'next' }).ids;
    await settle();
    assert.deepEqual(kitchen.kinds().slice(4), ['clear'], 'the speakers drop what they hold');
    assert.deepEqual(firstAudioAfter(kitchen, 'clear'), { marker: MARKER.a, index: 5.5 * SECOND });
    assert.equal(env.happened('track-finished').length, 0, 'and it is still the same play of the same track');
    await run(env, MIN_LEAD_MS + 4500 + 250);
    assert.equal(env.group(group).current.id, x, 'what was put next plays next');
    assert.equal(env.happened('track-started').length, 2);
    assert.equal(ids.length, 3);

    // An edit further down, in the last seconds of this one, is not heard: what the scheduler has taken still follows.
    const told = kitchen.kinds().length;
    await run(env, 1000);
    const decoders = env.library.opened.length;
    assert.equal(env.library.opened.at(-1).file, file('b'), 'the track after it has been taken from the queue');
    env.ask('queue.add', { group, items: [item('a')] });
    env.ask('queue.move', { group, id: ids[2], to: 4 });
    await settle();
    await run(env, 500);
    assert.equal(kitchen.kinds().length, told);
    assert.equal(env.library.opened.length, decoders, 'nothing was prepared again');
  });

  test('with repeat one the track that was taken again is what follows: an edit elsewhere is still not heard', async () => {
    const env = setup();
    const { group, connections: [kitchen], ids } = await playing(env, { speakers: ['kitchen'], tracks: ['a', 'b'] });
    env.ask('repeat', { group, mode: 'one' });
    await run(env, MIN_LEAD_MS + 10_000 - COMMIT_MS + 500);
    assert.deepEqual(env.library.opened.map((d) => d.file), [file('a'), file('a')], 'the same track has been taken again');
    env.ask('queue.add', { group, items: [item('c')] });
    env.ask('queue.move', { group, id: ids[1], to: 2 });
    await settle();
    await run(env, 500);
    assert.deepEqual(kitchen.kinds(), ['group', 'playback', 'group', 'start']);
    assert.equal(env.library.opened.length, 2, 'nothing was prepared again');
    // Turning the repeat off in those seconds does change what follows, and that is heard.
    env.ask('repeat', { group, mode: 'off' });
    await settle();
    assert.deepEqual(kitchen.kinds().slice(4), ['clear']);
    await run(env, MIN_LEAD_MS + 4000 + 250);
    assert.equal(env.group(group).current.title, 'c', 'the track that follows it in the queue now');
  });

  test('taking out the track that is about to play, in the last seconds of the one before it, prepares again too, and it is not heard', async () => {
    const env = setup();
    const { group, connections: [kitchen], ids } = await playing(env);
    await run(env, MIN_LEAD_MS + 10_000 - COMMIT_MS + 500);
    assert.equal(env.library.opened.filter((d) => d.file === file('b')).length, 1, 'the second track has been taken from the queue');
    env.ask('queue.remove', { group, ids: [ids[1]] });
    await settle();
    assert.deepEqual(kitchen.kinds().slice(4), ['clear']);
    await run(env, MIN_LEAD_MS + 4500 + 250);
    assert.equal(env.group(group).current.id, ids[2]);
    assert.equal(lastAudio(kitchen).marker, MARKER.c);
    assert.equal(kitchen.audio.slice(kitchen.log.slice(0, kitchen.log.findLastIndex(([kind]) => kind === 'clear')).filter(([kind]) => kind === 'audio').length).some((chunk) => readFrame(chunk.data).marker === MARKER.b), false, 'nothing of it was sent after the speakers dropped what they held');
  });

  test('with shuffle on, a track added in the last seconds lands after the one that has been taken already: nothing is prepared again', async () => {
    const env = setup();
    const { group, connections: [kitchen] } = await playing(env);
    env.ask('shuffle', { group, on: true });
    await run(env, MIN_LEAD_MS + 10_000 - COMMIT_MS + 500);
    const told = kitchen.kinds().length;
    const decoders = env.library.opened.length;
    // Each is put at a random place in the order. Were the place right after the playing track allowed, one of forty would land there.
    for (let i = 0; i < 40; i++) { env.ask('queue.add', { group, items: [item('c')] }); }
    await settle();
    await run(env, 300);
    assert.equal(kitchen.kinds().length, told, 'no clear: none of them came before the track that was as good as playing');
    assert.equal(env.library.opened.length, decoders, 'and nothing was prepared again');
    assert.equal(env.group(group).queue.size, 43);
  });

  test('something queued when the last track has almost played out follows it without a gap', async () => {
    const env = setup();
    const { group, connections: [kitchen] } = await playing(env, { speakers: ['kitchen'], tracks: ['c'] });
    await run(env, 2000);
    env.ask('queue.add', { group, items: [item('b')] });
    await run(env, 3000);
    assert.equal(env.group(group).current.title, 'b');
    assert.deepEqual(kitchen.kinds(), ['group', 'playback', 'group', 'start']);
    for (let i = 1; i < kitchen.audio.length; i++) { assert.equal(kitchen.audio[i].ts - kitchen.audio[i - 1].ts, 50_000, `chunk ${i}`); }
  });

  test('the track that is playing is taken out: the next one plays, or it stops when there is none', async () => {
    const env = setup();
    const { group, connections: [kitchen], ids } = await playing(env);
    await run(env, 1250);
    const rev = env.group(group).queue.rev;
    assert.deepEqual(env.ask('queue.remove', { group, ids: [ids[0]] }), { removed: 1 });
    assert.equal(env.group(group).queue.rev, rev + 1, 'the queue has changed, and says so');
    await settle();
    assert.deepEqual(kitchen.kinds().slice(4), ['clear']);
    assert.deepEqual(firstAudioAfter(kitchen, 'clear'), { marker: MARKER.b, index: 0 });
    assert.deepEqual(env.happened('track-finished').map((e) => [e.item.id, e.completed, e.playedMs]), [[ids[0], false, 1000]]);
    env.ask('queue.remove', { group, ids: [ids[1], ids[2]] });
    assert.deepEqual([env.group(group).state, env.group(group).current], ['stopped', null]);
    assert.deepEqual(kitchen.kinds().slice(5), ['end', 'playback', 'group']);

    // The last track of several: it stops, on the first.
    const again = setup();
    const second = await playing(again);
    again.ask('queue.play', { group: second.group, id: second.ids[2] });
    await settle();
    again.ask('queue.remove', { group: second.group, ids: [second.ids[2]] });
    assert.deepEqual([again.group(second.group).state, again.group(second.group).current.id], ['stopped', second.ids[0]]);
    // At rest: the place moves on, and a paused group has no place in a track any more.
    again.ask('seek', { group: second.group, positionMs: 4000 });
    again.ask('queue.remove', { group: second.group, ids: [second.ids[0]] });
    assert.deepEqual([again.group(second.group).state, again.group(second.group).current.id, again.group(second.group).positionMs], ['stopped', second.ids[1], 0]);
  });

  test('clearing the queue of a playing group stops it, and its ffmpeg', async () => {
    const env = setup();
    const { group, connections: [kitchen] } = await playing(env, { tracks: ['long'] });
    assert.equal(env.library.opened[0].stopped, false);
    env.ask('queue.clear', { group });
    assert.deepEqual([env.group(group).state, env.group(group).queue.size], ['stopped', 0]);
    assert.deepEqual(kitchen.kinds().slice(4), ['end', 'playback', 'group']);
    assert.equal(env.library.opened[0].stopped, true);
  });
});

describe('multiroom groups: volume', { timeout: 60_000 }, () => {
  test('a group\'s volume is the mean of the speakers it can set, and setting it moves each of them', () => {
    const env = setup();
    const { group } = env.ask('group.default', { user: 'paul' });
    const kitchen = connect(env, 'kitchen', { requested: group, state: { volume: 20 } });
    const hall = connect(env, 'hall', { requested: group, state: { volume: 80 } });
    const knob = connect(env, 'amp', { requested: group, state: { volume: 35, commands: [] } });
    const silent = connect(env, 'line out', { requested: group, state: { volume: null, commands: [] } });
    assert.equal(env.group(group).volume, 50, 'of the two it can set: the amp with a knob says where its knob is, and is not the group\'s to move');
    assert.equal(env.speaker('amp').volume, 35, 'which is shown all the same, with the speaker');
    assert.deepEqual(env.ask('group.volume', { group, volume: 60 }), { speakers: 2 });
    assert.deepEqual([kitchen.commands, hall.commands], [[['volume', 30]], [['volume', 90]]]);
    assert.deepEqual([knob.commands, silent.commands], [[], []], 'one that cannot be set is not sent a command');
    // A speaker's volume is what it last reported. Until these two have, the
    // group is where it was, and the same request sends the same commands.
    assert.equal(env.group(group).volume, 50);
    env.ask('group.volume', { group, volume: 60 });
    assert.deepEqual([kitchen.commands, hall.commands], [[['volume', 30], ['volume', 30]], [['volume', 90], ['volume', 90]]]);
    env.obeyed(kitchen, hall);
    assert.equal(env.group(group).volume, 60, 'what it was set to is what it shows');
    env.ask('group.volume', { group, volume: 60 });
    assert.equal(kitchen.commands.length, 2, 'already there: nothing is sent');
    // Shown as a whole number, the nearest.
    kitchen.playerState.volume = 31;
    env.groups.speakers.changed(kitchen);
    assert.equal(env.group(group).volume, 61);
    for (const volume of [undefined, -1, 101, '50', NaN]) { assert.throws(() => env.ask('group.volume', { group, volume }), /volume is a number from 0 to 100/); }
    const empty = env.ask('group.create', { owner: 'paul', name: 'Empty' }).group;
    assert.deepEqual(env.ask('group.volume', { group: empty, volume: 10 }), { speakers: 0 });
    assert.equal(env.group(empty).volume, null);
    // A group of nothing but speakers it cannot set has no volume of its own.
    env.ask('group.speakers', { group: empty, add: ['amp', 'line out'] });
    assert.deepEqual([env.group(empty).volume, env.group(empty).listening], [null, 2]);
  });

  test('one speaker\'s volume and mute, by its id', () => {
    const env = setup();
    const { group } = env.ask('group.default', { user: 'paul' });
    const kitchen = connect(env, 'kitchen', { requested: group, state: { volume: 20 } });
    const knob = connect(env, 'amp', { state: { volume: 35, commands: [] } });
    assert.deepEqual(env.ask('speaker.volume', { speaker: 'kitchen', volume: 41.6 }), { sent: 1 });
    assert.deepEqual(env.ask('speaker.mute', { speaker: 'kitchen', muted: true }), { sent: 1 });
    assert.deepEqual(kitchen.commands, [['volume', 42], ['mute', true]]);
    assert.deepEqual([env.speaker('kitchen').volume, env.speaker('kitchen').muted], [20, false], 'what is shown is what the speaker last reported');
    env.obeyed(kitchen);
    assert.deepEqual([env.speaker('kitchen').volume, env.speaker('kitchen').muted], [42, true]);
    assert.throws(() => env.ask('speaker.volume', { speaker: 'amp', volume: 10 }), /that speaker does not take a volume/);
    assert.throws(() => env.ask('speaker.mute', { speaker: 'amp', muted: false }), /that speaker cannot be muted from here/);
    assert.throws(() => env.ask('speaker.mute', { speaker: 'kitchen', muted: 'yes' }), /muted is true or false/);
    assert.throws(() => env.ask('speaker.volume', { speaker: 'kitchen', volume: 200 }), /volume is a number/);
    assert.throws(() => env.ask('speaker.volume', { speaker: 'nobody', volume: 10 }), /no such speaker/);
    env.gone(knob);
    env.gone(kitchen);
    assert.throws(() => env.ask('speaker.volume', { speaker: 'kitchen', volume: 10 }), /that speaker is not connected/);
    assert.throws(() => env.ask('speaker.mute', { speaker: 'kitchen', muted: true }), /that speaker is not connected/);
    assert.throws(() => env.ask('speaker.volume', { speaker: 'amp', volume: 10 }), /no such speaker/, 'one that belonged nowhere is not remembered');
  });

  test('a speaker with two connections is one speaker: both are told, and the newest speaks for it', () => {
    const env = setup();
    const one = connect(env, 'phone', { state: { volume: 10 } });
    const two = connect(env, 'phone', { state: { volume: 30 } });
    assert.equal(env.groups.snapshot().speakers.length, 1);
    assert.equal(env.speaker('phone').volume, 30);
    assert.deepEqual(env.ask('speaker.volume', { speaker: 'phone', volume: 50 }), { sent: 2 });
    assert.deepEqual([one.commands, two.commands], [[['volume', 50]], [['volume', 50]]]);
    env.gone(two);
    assert.equal(env.speaker('phone').connected, true);
  });
});

describe('multiroom groups: what is saved', { timeout: 60_000 }, () => {
  test('groups with their queues and places, and the speakers with where they belong', async () => {
    const env = setup();
    const { group, ids } = await playing(env, { speakers: ['kitchen'] });
    await run(env, 1250);
    env.ask('pause', { group });
    const saved = env.store.saved();
    assert.deepEqual(Object.keys(saved), ['version', 'groups', 'speakers']);
    assert.deepEqual(saved.speakers, [{ id: 'kitchen', user: 'paul', name: 'kitchen', group, lastSeen: WALL }]);
    assert.equal(saved.groups.length, 1);
    const [g] = saved.groups;
    assert.deepEqual({ id: g.id, name: g.name, owner: g.owner, kind: g.kind, state: g.state, frame: g.frame }, { id: group, name: 'paul', owner: 'paul', kind: 'default', state: 'paused', frame: SECOND });
    assert.deepEqual(g.queue.items.map((entry) => [entry.id, entry.file]), [[ids[0], file('a')], [ids[1], file('b')], [ids[2], file('c')]], 'with where each file is: the engine has no other way back to it');
    assert.equal(g.queue.current, ids[0]);
  });

  test('a group that was playing when the engine went comes back paused, with its queue, near where it was', async () => {
    const env = setup();
    const { group, ids } = await playing(env, { speakers: ['kitchen'] });
    env.ask('repeat', { group, mode: 'all' });
    await run(env, 10_250 + 2000);
    // The place of a playing group is written down every so often.
    assert.equal(env.timers.turn(CHECKPOINT_MS), 1);
    const doc = env.store.saved();
    assert.deepEqual([doc.groups[0].state, doc.groups[0].queue.current, doc.groups[0].frame], ['playing', ids[1], 2 * SECOND]);

    const next = setup({ saved: doc });
    assert.deepEqual(next.group(group), {
      id: group, name: 'paul', owner: 'paul', kind: 'default', state: 'paused',
      current: publicItem({ id: ids[1], ...item('b') }),
      positionMs: 2000, repeat: 'all', shuffle: false, queue: { rev: 1, size: 3 }, speakers: ['kitchen'], listening: 0, volume: null, error: null,
    });
    assert.deepEqual(next.speaker('kitchen'), { id: 'kitchen', name: 'kitchen', user: 'paul', group, connected: false, away: false, playing: false, volume: null, muted: null, settable: [] });
    assert.equal(next.groups.playing(), false);
    const back = connect(next, 'kitchen');
    assert.equal(back.group.id, group);
    next.ask('play', { group });
    await settle();
    assert.deepEqual(readFrame(back.audio[0].data), { marker: MARKER.b, index: 2 * SECOND });
    assert.equal(next.ask('group.default', { user: 'paul' }).group, group, 'and it is still that account\'s own group');
  });

  test('stopping the engine pauses what plays and writes down where', async () => {
    const env = setup();
    const { group, connections: [kitchen] } = await playing(env, { speakers: ['kitchen'], tracks: ['long'] });
    await run(env, 3250);
    const saves = env.store.saves;
    env.groups.stopAll();
    assert.deepEqual(kitchen.kinds().slice(4), ['end', 'playback', 'group']);
    const doc = env.store.saved();
    assert.deepEqual([doc.groups[0].state, doc.groups[0].frame], ['paused', 3 * SECOND]);
    assert.deepEqual(env.happened('track-finished').map((e) => [e.item.title, e.completed, e.playedMs]), [['long', false, 3000]], 'the play that was open ends here, with what was heard of it');
    assert.ok(env.store.saves > saves);
    assert.equal(env.timers.intervals.size, 0, 'no timer is left running');
    assert.equal(env.timers.timeouts.size, 0);
    assert.equal(env.library.opened[0].stopped, true);
    // What its speakers do as they are closed afterwards changes nothing that was saved.
    const written = env.store.saves;
    env.gone(kitchen);
    assert.equal(env.store.saves, written);
    assert.equal(setup({ saved: doc }).group(group).positionMs, 3000);
  });

  test('stopping the engine while a group plays to nobody: it comes back where its last listener left, and nothing unheard is reported', async () => {
    const env = setup();
    const { connections: [kitchen], ids } = await playing(env, { speakers: ['kitchen'], tracks: ['c', 'a'] });
    await run(env, MIN_LEAD_MS + 3000);
    env.gone(kitchen);
    await run(env, 3000);   // the first track ends and the second begins, to nobody
    env.groups.stopAll();
    const [saved] = env.store.saved().groups;
    assert.deepEqual([saved.state, saved.queue.current, saved.frame], ['paused', ids[0], 3 * SECOND]);
    assert.deepEqual(env.happened('track-started').map((e) => e.item.id), [ids[0]]);
    assert.deepEqual(env.happened('track-finished').map((e) => [e.item.id, e.completed, e.playedMs]), [[ids[0], false, 3000]]);
    assert.equal(env.timers.timeouts.size + env.timers.intervals.size, 0);
  });

  test('saving does not copy a queue that has not changed', async () => {
    const env = setup();
    const { group } = await playing(env, { speakers: ['kitchen'] });
    const tracks = () => env.store.doc.groups[0].queue.items;
    const before = tracks();
    await run(env, 1250);
    env.ask('pause', { group });
    env.ask('repeat', { group, mode: 'all' });
    env.gone(connect(env, 'hall', { requested: group }));
    assert.equal(tracks().length, 3);
    assert.equal(env.store.doc.groups[0].queue.repeat, 'all');
    assert.deepEqual(env.store.saved().groups[0].queue.items.map((entry) => entry.title), ['a', 'b', 'c']);
    env.ask('queue.add', { group, items: [item('long')] });
    assert.notEqual(tracks(), before, 'a queue that has changed is copied again');
    assert.equal(tracks().length, 4);
    const after = tracks();
    env.ask('seek', { group, positionMs: 500 });
    assert.equal(tracks(), after, 'and one that has not is not');
  });

  test('saved state that does not hold together loses what cannot be used, and nothing else', () => {
    const good = { id: 'A'.repeat(43), name: 'Kitchen', owner: 'paul', kind: 'user', state: 'paused', frame: 5 * SECOND, queue: { items: [{ id: 'x', ...item('a') }], current: 'x' } };
    const saved = {
      version: 1,
      groups: [
        good,
        { ...good, id: 'too short' }, { ...good, id: 'B'.repeat(43), name: '' }, { ...good, id: 'C'.repeat(43), name: 'x'.repeat(65) }, { ...good, id: 'D'.repeat(43), owner: 5 },
        { ...good, id: 'E'.repeat(43), kind: 'odd' }, { ...good }, null, 'junk',
        { ...good, id: 'I'.repeat(43), name: 'two\nlines' }, { ...good, id: 'J'.repeat(43), name: 'rub\u007fout' }, { ...good, id: 'K'.repeat(43), owner: 'x'.repeat(513) },
        { ...good, id: 'F'.repeat(43), state: 'paused', frame: -3 },
        { ...good, id: 'G'.repeat(43), state: 'paused', queue: 'none' },
        { ...good, id: 'H'.repeat(43), state: 'whatever' },
      ],
      speakers: [
        { id: 'kitchen', user: 'paul', name: 'Kitchen', group: 'A'.repeat(43), lastSeen: 5 },
        { id: 'hall', user: 'paul', name: 'Hall', group: 'gone' },
        { id: 'kitchen', user: 'x', name: 'twice' }, { id: '', user: 'x', name: 'x' }, { user: 'x', name: 'no id' }, null, { id: 'n', user: 5, name: 'x' },
        { id: 'kitchen', user: 'anna', name: 'Twice, and in a group', group: 'A'.repeat(43) },
        { id: 'k'.repeat(129), user: 'paul', name: 'An id nobody could have', group: 'A'.repeat(43) },
      ],
    };
    const env = setup({ saved });
    assert.deepEqual(env.groups.snapshot().groups.map((g) => [g.id[0], g.state, g.positionMs, g.queue.size]), [
      ['A', 'paused', 5000, 1],
      ['F', 'paused', 0, 1],
      ['G', 'stopped', 0, 0],
      ['H', 'stopped', 0, 1],
    ]);
    assert.deepEqual(env.groups.snapshot().speakers.map((s) => [s.id, s.user, s.group]), [['kitchen', 'paul', 'A'.repeat(43)]], 'a speaker is remembered for its group: one whose group is gone is not');
    assert.equal(env.logs.filter(([level, message]) => level === 'warn' && /a saved group could not be used/.test(message)).length, 11);
  });

  test('no more is loaded than may exist, and a speaker comes back with when it was last seen', () => {
    const id = (i) => `${String(i).padStart(3, '0')}${'x'.repeat(40)}`;
    const own = (i) => `d${String(i).padStart(4, '0')}${'x'.repeat(38)}`;
    const saved = {
      version: 1,
      // The groups accounts have without making them come first, and more of them than of any other kind there may be.
      groups: [
        ...Array.from({ length: MAX_DEFAULT_GROUPS + 3 }, (_, i) => ({ id: own(i), name: `account ${i}`, owner: `account ${i}`, kind: 'default', state: 'stopped', frame: 0 })),
        ...Array.from({ length: MAX_GROUPS + 5 }, (_, i) => ({ id: id(i), name: `Room ${i}`, owner: 'paul', kind: 'user', state: 'stopped', frame: 0 })),
      ],
      speakers: Array.from({ length: MAX_KNOWN_SPEAKERS + 20 }, (_, i) => ({ id: `speaker ${i}`, user: 'paul', name: `Speaker ${i}`, group: id(i % 3), lastSeen: i === 0 ? 'yesterday' : 1000 + i })),
    };
    const env = setup({ saved });
    const kinds = (list) => [list.filter((g) => g.kind === 'default').length, list.filter((g) => g.kind === 'user').length];
    assert.deepEqual(kinds(env.groups.snapshot().groups), [MAX_DEFAULT_GROUPS, MAX_GROUPS], 'each kind up to its own limit: one does not take the other\'s room');
    assert.equal(env.groups.snapshot().speakers.length, MAX_KNOWN_SPEAKERS);
    assert.equal(env.logs.filter(([level, message]) => level === 'warn' && /a saved group could not be used/.test(message)).length, 3 + 5);
    assert.throws(() => env.ask('group.create', { owner: 'paul', name: 'One more' }), /there are 64 groups already/);
    assert.throws(() => env.ask('group.default', { user: 'paul' }), /there are 1024 default groups already/);
    // What was loaded is what the next save writes.
    env.ask('group.rename', { group: id(0), name: 'Renamed' });
    const written = env.store.saved();
    assert.deepEqual(written.speakers[7], { id: 'speaker 7', user: 'paul', name: 'Speaker 7', group: id(1), lastSeen: 1007 });
    assert.equal(written.speakers[0].lastSeen, 0, 'a time that is not a number is no time');
    assert.deepEqual([kinds(written.groups), written.speakers.length], [[MAX_DEFAULT_GROUPS, MAX_GROUPS], MAX_KNOWN_SPEAKERS]);
  });
});

// ── the controller and metadata roles ────────────────────────────────────────

const SETTLE_MS = SETTLE_US / 1000;
const ALL_COMMANDS = ['play', 'pause', 'stop', 'next', 'previous', 'volume', 'mute', 'repeat_off', 'repeat_one', 'repeat_all', 'shuffle', 'unshuffle', 'seek', 'seek_relative'];
const NO_TRANSPORT = ['volume', 'mute', 'repeat_off', 'repeat_one', 'repeat_all', 'shuffle', 'unshuffle'];
const usOfFrames = (frames) => Math.round(frames * 1e6 / SECOND);
/** A client with both roles: a speaker unless it is said not to be one. */
const remote = (env, id, options = {}) => connect(env, id, { controller: true, metadata: true, ...options });
/** What a connection has been told of its group since it was last asked, once what is going on is done. */
async function told(connection) {
  await settle(2);
  return connection.states();
}
/** The last word on one role among those. */
const lastOf = (states, role) => states.filter((state) => state[role] !== undefined).at(-1)?.[role];
/** Send a controller's command, as the listener hands it over. */
const command = (env, connection, asked) => env.groups.speakers.command(connection, asked);
/** The server time at which a speaker is to play this frame of this track: the stamp of the chunk it is in, and how far into the chunk. */
function heardAt(connection, marker, index) {
  for (const chunk of connection.audio) {
    for (let frame = 0; frame < chunk.data.length / 4; frame++) {
      const at = readFrame(chunk.data, frame);
      if (at.marker === marker && at.index === index) { return chunk.ts + usOfFrames(frame); }
    }
  }
  return null;
}
const TEXTS = (name) => ({ title: name, artist: 'Someone', album: 'Something' });

describe('multiroom groups: what a controller is told', { timeout: 60_000 }, () => {
  test('in its own account\'s group with something queued: every command but switch, and where the group stands', async () => {
    const env = setup();
    const { group } = env.ask('group.default', { user: 'paul' });
    const kitchen = remote(env, 'kitchen', { requested: group, state: { volume: 30 } });
    connect(env, 'hall', { requested: group, state: { volume: 51 } });
    env.ask('queue.add', { group, items: [item('a'), item('b')] });
    const states = await told(kitchen);
    assert.deepEqual(lastOf(states, 'controller'), {
      supported_commands: ALL_COMMANDS, volume: 41, muted: false, repeat: 'off', shuffle: false, seek_max_ms: 10000,
    });
    assert.equal(lastOf(states, 'controller').volume, env.group(group).volume, 'the volume the state shows, to the same rounding');
    assert.deepEqual(kitchen.offered, ALL_COMMANDS);
  });

  test('with nothing queued there is nothing to play with: the volume and the modes are left', async () => {
    const env = setup();
    const { group } = env.ask('group.default', { user: 'paul' });
    const kitchen = remote(env, 'kitchen', { requested: group });
    assert.deepEqual(lastOf(await told(kitchen), 'controller'), { supported_commands: NO_TRANSPORT, volume: 100, muted: false, repeat: 'off', shuffle: false });
    env.ask('queue.add', { group, items: [item('a')] });
    assert.deepEqual(lastOf(await told(kitchen), 'controller').supported_commands, ALL_COMMANDS, 'and they come with the first track');
    env.ask('queue.clear', { group });
    assert.deepEqual(lastOf(await told(kitchen), 'controller').supported_commands, NO_TRANSPORT, 'and go with the last');
  });

  test('a track whose length is not known can be moved about in, but not to a place: no seek', async () => {
    const env = setup();
    const { group } = env.ask('group.default', { user: 'paul' });
    const kitchen = remote(env, 'kitchen', { requested: group });
    env.ask('queue.add', { group, items: [item('a', { durationMs: null }), item('b')] });
    const controller = lastOf(await told(kitchen), 'controller');
    assert.equal(controller.supported_commands.includes('seek'), false);
    assert.equal(controller.supported_commands.includes('seek_relative'), true);
    assert.equal('seek_max_ms' in controller, false);
    env.ask('next', { group });
    assert.equal(lastOf(await told(kitchen), 'controller').seek_max_ms, 6000, 'the next track has a length');
  });

  test('how far a seek may go follows the track that plays', async () => {
    const env = setup();
    const { group } = await playing(env, { speakers: ['kitchen'] });
    const phone = remote(env, 'phone', { requested: group });
    assert.equal(lastOf(await told(phone), 'controller').seek_max_ms, 10000);
    await run(env, 11000);
    assert.equal(env.group(group).current.title, 'b');
    assert.equal(lastOf(await told(phone), 'controller').seek_max_ms, 6000);
  });

  test('a speaker of another account in the group is told how the group stands and is offered nothing', async () => {
    const env = setup();
    const { group } = env.ask('group.default', { user: 'paul' });
    remote(env, 'kitchen', { requested: group, state: { volume: 20 } });
    const annas = remote(env, 'annas', { user: 'anna', state: { volume: 60 } });
    env.ask('queue.add', { group, items: [item('a')] });
    env.ask('repeat', { group, mode: 'all' });
    env.ask('group.speakers', { group, add: ['annas'] });   // an admin's doing, on the main server
    assert.deepEqual(lastOf(await told(annas), 'controller'), { supported_commands: [], volume: 40, muted: false, repeat: 'all', shuffle: false });
  });

  test('a group of the same name as the account is not the account\'s: the owner is what counts', async () => {
    const env = setup();
    const { group } = env.ask('group.create', { owner: 'anna', name: 'paul' });
    const pauls = remote(env, 'pauls');
    env.ask('queue.add', { group, items: [item('a')] });
    env.ask('group.speakers', { group, add: ['pauls'] });
    assert.deepEqual(lastOf(await told(pauls), 'controller').supported_commands, []);
  });

  test('alone in the group it was told it is in, it commands itself: its own volume and mute', async () => {
    const env = setup();
    const alone = remote(env, 'alone', { state: { volume: 35, muted: true } });
    assert.deepEqual(lastOf(await told(alone), 'controller'), { supported_commands: ['volume', 'mute'], volume: 35, muted: true, repeat: 'off', shuffle: false });
  });

  test('a remote that is no speaker sits alone and has nothing to command', async () => {
    const env = setup();
    const { group } = env.ask('group.default', { user: 'paul' });
    const pad = remote(env, 'pad', { player: false, requested: group });
    assert.deepEqual(lastOf(await told(pad), 'controller'), { supported_commands: [], volume: 100, muted: false, repeat: 'off', shuffle: false });
    // And one that comes when nothing else is going on is told just the same: its coming is reason enough.
    await settle();
    const later = remote(env, 'another pad', { player: false });
    const states = await told(later);
    assert.deepEqual(lastOf(states, 'controller'), { supported_commands: [], volume: 100, muted: false, repeat: 'off', shuffle: false });
    assert.deepEqual(Object.keys(lastOf(states, 'metadata')), ['timestamp']);
  });

  test('the volume is the mean of the speakers that can be set; one that only reports is not counted, and with none it is 100 and cannot be set', async () => {
    const env = setup();
    const { group } = env.ask('group.default', { user: 'paul' });
    const kitchen = remote(env, 'kitchen', { requested: group, state: { volume: 20 } });
    connect(env, 'amp', { requested: group, state: { volume: 90, commands: ['mute'] } });   // a knob: it says where it is
    const hall = connect(env, 'hall', { requested: group, state: { volume: 41 } });
    assert.equal(lastOf(await told(kitchen), 'controller').volume, 31, '30.5, to the nearest whole number');

    env.gone(hall);
    assert.equal(lastOf(await told(kitchen), 'controller').volume, 20);

    kitchen.playerState.commands = ['mute'];
    env.groups.speakers.changed(kitchen);
    const none = lastOf(await told(kitchen), 'controller');
    assert.equal(none.volume, 100);
    assert.equal(none.supported_commands.includes('volume'), false, 'a speaker may change what it takes in mid-session');
    assert.equal(none.supported_commands.includes('mute'), true);
  });

  test('the group is muted when every speaker that can be muted is; with none that can, it is not, and cannot be', async () => {
    const env = setup();
    const { group } = env.ask('group.default', { user: 'paul' });
    const kitchen = remote(env, 'kitchen', { requested: group, state: { muted: true } });
    const hall = connect(env, 'hall', { requested: group, state: { muted: false } });
    connect(env, 'amp', { requested: group, state: { muted: false, commands: ['volume'] } });   // cannot be muted from here
    assert.equal(lastOf(await told(kitchen), 'controller').muted, false, 'one of the two is not');

    hall.playerState.muted = true;
    env.groups.speakers.changed(hall);
    assert.equal(lastOf(await told(kitchen), 'controller').muted, true, 'the amplifier is not asked');

    for (const connection of [kitchen, hall]) {
      connection.playerState.commands = ['volume'];
      env.groups.speakers.changed(connection);
    }
    const none = lastOf(await told(kitchen), 'controller');
    assert.equal(none.muted, false);
    assert.equal(none.supported_commands.includes('mute'), false);
  });

  test('it is told when something changes, once, and not when nothing does', async () => {
    const env = setup();
    const { group } = env.ask('group.default', { user: 'paul' });
    const kitchen = remote(env, 'kitchen', { requested: group });
    env.ask('queue.add', { group, items: [item('a'), item('b')] });
    await told(kitchen);

    env.ask('shuffle', { group, on: true });
    assert.deepEqual((await told(kitchen)).map((state) => state.controller?.shuffle), [true]);
    env.ask('repeat', { group, mode: 'one' });
    assert.deepEqual((await told(kitchen)).map((state) => state.controller?.repeat), ['one']);

    env.ask('repeat', { group, mode: 'one' });
    env.ask('group.rename', { group, name: 'Downstairs' });
    env.ask('pause', { group });
    assert.deepEqual((await told(kitchen)).filter((state) => state.controller !== undefined), [], 'the same again, a name, a pause of what does not play');
  });

  test('several changes in one command are one word to each client', async () => {
    const env = setup();
    const { group } = env.ask('group.default', { user: 'paul' });
    const kitchen = remote(env, 'kitchen', { requested: group });
    await told(kitchen);
    // Queued and started in one request: the queue changes, then the group plays.
    env.ask('queue.add', { group, items: [item('a')], play: true });
    assert.deepEqual(kitchen.states(), [], 'nothing is said in the middle of a command');
    assert.equal((await told(kitchen)).filter((state) => state.controller !== undefined).length, 1);
  });

  test('each group\'s controllers are told of their own group', async () => {
    const env = setup();
    const { group: pauls } = env.ask('group.default', { user: 'paul' });
    const { group: upstairs } = env.ask('group.create', { owner: 'paul', name: 'Upstairs' });
    const kitchen = remote(env, 'kitchen', { requested: pauls });
    const attic = remote(env, 'attic', { requested: upstairs });
    await told(kitchen);
    await told(attic);
    env.ask('shuffle', { group: upstairs, on: true });
    assert.deepEqual(lastOf(await told(attic), 'controller').shuffle, true);
    assert.deepEqual(await told(kitchen), [], 'nothing of the other group');
  });

  test('a speaker that is moved to another group is told how that one stands', async () => {
    const env = setup();
    const { group: pauls } = env.ask('group.default', { user: 'paul' });
    const { group: upstairs } = env.ask('group.create', { owner: 'paul', name: 'Upstairs' });
    env.ask('shuffle', { group: upstairs, on: true });
    env.ask('queue.add', { group: upstairs, items: [item('b')] });
    const kitchen = remote(env, 'kitchen', { requested: pauls });
    assert.deepEqual(lastOf(await told(kitchen), 'controller').supported_commands, NO_TRANSPORT);
    env.ask('group.speakers', { group: upstairs, add: ['kitchen'] });
    assert.deepEqual(lastOf(await told(kitchen), 'controller'), { supported_commands: ALL_COMMANDS, volume: 100, muted: false, repeat: 'off', shuffle: true, seek_max_ms: 6000 });
    env.ask('group.speakers', { group: upstairs, remove: ['kitchen'] });
    assert.deepEqual(lastOf(await told(kitchen), 'controller'), { supported_commands: ['volume', 'mute'], volume: 100, muted: false, repeat: 'off', shuffle: false }, 'and alone again, itself');
  });

  test('a client with neither role is told nothing, and one that has gone is told nothing more', async () => {
    const env = setup();
    const { group } = env.ask('group.default', { user: 'paul' });
    const plain = connect(env, 'plain', { requested: group });
    const kitchen = remote(env, 'kitchen', { requested: group });
    await told(kitchen);
    env.gone(kitchen);
    env.ask('shuffle', { group, on: true });
    await settle(2);
    assert.deepEqual(kitchen.log.filter(([kind]) => kind === 'state'), []);
    assert.deepEqual(plain.log.filter(([kind]) => kind === 'state'), []);
  });

  test('a mistake in telling one client does not keep the others from hearing it', async () => {
    const env = setup();
    const { group } = env.ask('group.default', { user: 'paul' });
    const broken = remote(env, 'broken', { requested: group });
    const kitchen = remote(env, 'kitchen', { requested: group });
    await told(kitchen);
    broken.setServerState = () => { throw new TypeError('this one is broken'); };
    env.ask('shuffle', { group, on: true });
    assert.equal(lastOf(await told(kitchen), 'controller').shuffle, true);
    assert.equal(env.logs.filter(([level, message]) => level === 'error' && /a client of paul could not be told of its group/.test(message)).length, 1);
  });

  test('once the engine is stopping nobody is told anything', async () => {
    const env = setup();
    const { group } = await playing(env, { speakers: ['kitchen'] });
    const phone = remote(env, 'phone', { requested: group });
    await told(phone);
    env.ask('shuffle', { group, on: true });
    env.groups.stopAll();
    assert.deepEqual(await told(phone), [], 'what was about to be said is not said');
  });
});

describe('multiroom groups: what a controller may ask', { timeout: 60_000 }, () => {
  /** paul's group with a remote speaker of his in it and three tracks queued, at rest. */
  function ready(env, options = {}) {
    const { group } = env.ask('group.default', { user: 'paul' });
    const kitchen = remote(env, 'kitchen', { requested: group, ...options });
    const { ids } = env.ask('queue.add', { group, items: [item('a'), item('b'), item('c')] });
    return { group, kitchen, ids };
  }

  test('play, pause, play again, stop: what the same request of the main server\'s does', async () => {
    const env = setup();
    const { group, kitchen } = ready(env);
    command(env, kitchen, { command: 'play' });
    await settle();
    assert.equal(env.group(group).state, 'playing');
    assert.deepEqual(kitchen.kinds().filter((kind) => kind !== 'state').slice(-3), ['playback', 'group', 'start'], 'declared, said to play, and sent a stream, as for any start');
    await run(env, 2000);

    command(env, kitchen, { command: 'pause' });
    assert.equal(env.group(group).state, 'paused');
    const rested = env.group(group).positionMs;
    assert.ok(rested > 1500 && rested < 2000, `it rests where it was: ${rested} ms`);

    command(env, kitchen, { command: 'play' });
    await settle();
    assert.equal(env.group(group).state, 'playing');
    assert.ok(Math.abs(env.library.opened.at(-1).startFrame - rested * SECOND / 1000) <= SECOND / 1000, 'it goes on from there');

    command(env, kitchen, { command: 'stop' });
    assert.deepEqual([env.group(group).state, env.group(group).positionMs], ['stopped', 0]);
    assert.deepEqual(plays(env).map(([kind, title]) => [kind, title]), [['started', 'a'], ['finished', 'a']], 'one play: its pause was no end of it');
  });

  test('next and previous', async () => {
    const env = setup();
    const { group, kitchen } = ready(env);
    command(env, kitchen, { command: 'next' });
    assert.equal(env.group(group).current.title, 'b');
    command(env, kitchen, { command: 'play' });
    await settle();
    await run(env, 4000);
    command(env, kitchen, { command: 'previous' });
    await settle();
    assert.equal(env.group(group).current.title, 'b', 'further in than three seconds: back to its start');
    assert.ok(env.group(group).positionMs < 500);
    command(env, kitchen, { command: 'previous' });
    await settle();
    assert.equal(env.group(group).current.title, 'a');
    command(env, kitchen, { command: 'next' });
    command(env, kitchen, { command: 'next' });
    await settle();
    assert.equal(env.group(group).current.title, 'c');
  });

  test('repeat and shuffle, each way', () => {
    const env = setup();
    const { group, kitchen } = ready(env);
    for (const [asked, mode] of [['repeat_one', 'one'], ['repeat_all', 'all'], ['repeat_off', 'off']]) {
      command(env, kitchen, { command: asked });
      assert.equal(env.group(group).repeat, mode);
    }
    command(env, kitchen, { command: 'shuffle' });
    assert.equal(env.group(group).shuffle, true);
    command(env, kitchen, { command: 'unshuffle' });
    assert.equal(env.group(group).shuffle, false);
  });

  test('volume: the group volume rule, to every speaker that can be set, each told once', () => {
    const env = setup();
    const { group, kitchen } = ready(env, { state: { volume: 20 } });
    const hall = connect(env, 'hall', { requested: group, state: { volume: 80 } });
    const amp = connect(env, 'amp', { requested: group, state: { volume: 50, commands: ['mute'] } });
    // And one that has connected and has not said yet what state it is in: it is left out, like the amplifier.
    const silent = connectSilent(env, 'silent', { requested: group });
    command(env, kitchen, { command: 'volume', volume: 60 });
    assert.deepEqual([kitchen.commands, hall.commands, amp.commands, silent.commands], [[['volume', 30]], [['volume', 90]], [], []]);
    env.obeyed(kitchen, hall);
    assert.equal(env.group(group).volume, 60);
    command(env, kitchen, { command: 'volume', volume: 60 });
    assert.deepEqual([kitchen.commands.length, hall.commands.length], [1, 1], 'already there: nobody is told again');
  });

  test('mute: every speaker that can be muted and is not there yet; the volume is not touched', () => {
    const env = setup();
    const { group, kitchen } = ready(env, { state: { muted: false } });
    const hall = connect(env, 'hall', { requested: group, state: { muted: true } });
    const amp = connect(env, 'amp', { requested: group, state: { muted: false, commands: ['volume'] } });
    const silent = connectSilent(env, 'silent', { requested: group });   // it has not said what state it is in
    command(env, kitchen, { command: 'mute', mute: true });
    assert.deepEqual([kitchen.commands, hall.commands, amp.commands, silent.commands], [[['mute', true]], [], [], []]);
    env.obeyed(kitchen);
    command(env, kitchen, { command: 'mute', mute: false });
    assert.deepEqual([kitchen.commands.at(-1), hall.commands], [['mute', false], [['mute', false]]]);
    assert.equal(env.group(group).volume, 100);
  });

  test('seek: to a place in the track, while it rests and while it plays', async () => {
    const env = setup();
    const { group, kitchen } = ready(env);
    command(env, kitchen, { command: 'seek', positionMs: 4000 });
    assert.deepEqual([env.group(group).state, env.group(group).positionMs], ['paused', 4000]);
    command(env, kitchen, { command: 'play' });
    await settle();
    // (What follows the track is opened right behind it when little of it is left: the last decoder of the track itself is meant.)
    const lastOfA = () => env.library.opened.filter((decoder) => decoder.file === file('a')).at(-1).startFrame;
    command(env, kitchen, { command: 'seek', positionMs: 7000 });
    await settle();
    assert.equal(lastOfA(), 7 * SECOND);
    assert.deepEqual(firstAudioAfter(kitchen, 'clear'), { marker: 1, index: 7 * SECOND });
    command(env, kitchen, { command: 'seek', positionMs: 10000 });
    await settle();
    assert.equal(lastOfA(), 10 * SECOND, 'the very end of the track is inside it');
  });

  test('seek: a place outside the track is ignored, as the spec has it', async () => {
    const env = setup();
    const { group, kitchen } = ready(env);
    command(env, kitchen, { command: 'play' });
    await settle();
    await run(env, 1000);
    const opened = env.library.opened.length;
    command(env, kitchen, { command: 'seek', positionMs: 10001 });
    command(env, kitchen, { command: 'seek', positionMs: -1 });
    command(env, kitchen, { command: 'seek', positionMs: 2 ** 40 });
    await settle();
    assert.equal(env.library.opened.length, opened, 'nothing was started again');
    assert.equal(env.group(group).current.title, 'a');
    assert.ok(env.group(group).positionMs < 1500);
  });

  test('seek_relative: forward and back from where it is, and no further than the track goes', () => {
    const env = setup();
    const { group, kitchen } = ready(env);
    command(env, kitchen, { command: 'seek', positionMs: 4000 });
    command(env, kitchen, { command: 'seek_relative', offsetMs: 2500 });
    assert.equal(env.group(group).positionMs, 6500);
    command(env, kitchen, { command: 'seek_relative', offsetMs: -6000 });
    assert.equal(env.group(group).positionMs, 500);
    command(env, kitchen, { command: 'seek_relative', offsetMs: -6000 });
    assert.equal(env.group(group).positionMs, 0, 'not before its start');
    command(env, kitchen, { command: 'seek_relative', offsetMs: 3_600_000 });
    assert.equal(env.group(group).positionMs, 10000, 'not past its end');
    command(env, kitchen, { command: 'seek_relative', offsetMs: -(2 ** 50) });
    assert.equal(env.group(group).positionMs, 0);
    // However far it is asked to go: that is the track's end, and not a place the group refuses for being no place at all.
    command(env, kitchen, { command: 'seek_relative', offsetMs: 2 ** 50 });
    assert.equal(env.group(group).positionMs, 10000);
    assert.equal(env.group(group).current.title, 'a', 'it stays in the track');
  });

  test('seek_relative while it plays is from the place that is heard now', async () => {
    const env = setup();
    const { group, kitchen } = ready(env);
    command(env, kitchen, { command: 'play' });
    await settle();
    await run(env, 3000);
    const before = env.group(group).positionMs;
    command(env, kitchen, { command: 'seek_relative', offsetMs: 2000 });
    await settle();
    const frame = env.library.opened.at(-1).startFrame;
    assert.ok(Math.abs(frame - Math.round((before + 2000) * SECOND / 1000)) <= SECOND / 50, `it went on from frame ${frame}, two seconds after ${before} ms`);
  });

  test('a track whose length is not known: seek_relative goes as far as it is asked, and a seek to a place is dropped', () => {
    const env = setup();
    const { group } = env.ask('group.default', { user: 'paul' });
    const kitchen = remote(env, 'kitchen', { requested: group });
    env.ask('queue.add', { group, items: [item('long', { durationMs: null })] });
    command(env, kitchen, { command: 'seek_relative', offsetMs: 120000 });
    assert.equal(env.group(group).positionMs, 120000);
    command(env, kitchen, { command: 'seek', positionMs: 5 });
    assert.equal(env.group(group).positionMs, 120000, 'a seek to a place is not offered there');
    // Asked to go further than any track is long, it goes as far as a track can be.
    command(env, kitchen, { command: 'seek_relative', offsetMs: 2 ** 50 });
    assert.equal(env.group(group).positionMs, MAX_DURATION_MS);
  });

  test('alone, a volume and a mute are its own, and nothing else is taken', () => {
    const env = setup();
    const alone = remote(env, 'alone', { state: { volume: 35 } });
    command(env, alone, { command: 'volume', volume: 70 });
    command(env, alone, { command: 'mute', mute: true });
    assert.deepEqual(alone.commands, [['volume', 70], ['mute', true]]);
    for (const asked of ['play', 'pause', 'stop', 'next', 'previous', 'shuffle', 'repeat_all', 'seek_relative']) {
      assert.doesNotThrow(() => command(env, alone, { command: asked, offsetMs: 1000 }));
    }
    assert.equal(env.groups.snapshot().groups.length, 0, 'nothing was made or started for it');
  });

  test('a speaker of another account commands nothing in the group it was put in, whatever it sends', async () => {
    const env = setup();
    const { group, kitchen } = ready(env, { state: { volume: 20 } });
    const annas = remote(env, 'annas', { user: 'anna', state: { volume: 60 } });
    env.ask('group.speakers', { group, add: ['annas'] });
    await told(annas);
    for (const asked of [
      { command: 'play' }, { command: 'next' }, { command: 'stop' }, { command: 'shuffle' }, { command: 'repeat_all' },
      { command: 'volume', volume: 0 }, { command: 'mute', mute: true }, { command: 'seek', positionMs: 1000 }, { command: 'seek_relative', offsetMs: 1000 },
    ]) { command(env, annas, asked); }
    await settle();
    const now = env.group(group);
    assert.deepEqual([now.state, now.current.title, now.positionMs, now.shuffle, now.repeat], ['stopped', 'a', 0, false, 'off']);
    assert.deepEqual([kitchen.commands, annas.commands], [[], []], 'nobody was turned down or muted');
    assert.equal(env.logs.filter(([level, message]) => level === 'debug' && /from a client of anna is not offered to it any more; dropped/.test(message)).length, 9);
  });

  test('what it was offered a moment ago and is not offered now is dropped', async () => {
    const env = setup();
    const { group, kitchen } = ready(env);
    await told(kitchen);
    // The queue is emptied, and its command was on its way.
    env.ask('queue.clear', { group });
    command(env, kitchen, { command: 'play' });
    command(env, kitchen, { command: 'next' });
    assert.equal(env.group(group).state, 'stopped');
    // It is taken out of the group, and its command was on its way.
    env.ask('queue.add', { group, items: [item('a')] });
    env.ask('group.speakers', { group, remove: ['kitchen'] });
    command(env, kitchen, { command: 'play' });
    await settle();
    assert.equal(env.group(group).state, 'stopped');
    assert.equal(env.schedulers.length, 0, 'nothing was ever started');
  });

  test('switch is offered to nobody, and does nothing', () => {
    const env = setup();
    const { group, kitchen } = ready(env);
    command(env, kitchen, { command: 'switch' });
    assert.deepEqual(env.speaker('kitchen').group, group);
  });

  test('a command the group refuses is dropped, and said in the log for whoever looks', () => {
    const env = setup();
    const { group, kitchen } = ready(env);
    env.ffmpeg = null;
    assert.doesNotThrow(() => command(env, kitchen, { command: 'play' }));
    assert.equal(env.group(group).state, 'stopped');
    assert.equal(env.logs.filter(([level, message]) => level === 'debug' && /a play from a client of paul was refused: ffmpeg is not available on this server yet/.test(message)).length, 1);
  });

  test('a mistake in carrying a command out is not swallowed as a refusal: it is thrown to whoever handed it over', () => {
    const env = setup();
    const { kitchen } = ready(env);
    env.brokenStart = true;
    assert.throws(() => command(env, kitchen, { command: 'play' }), /the scheduler could not start/);
  });

  test('a command from a connection that has gone does nothing', () => {
    const env = setup();
    const { group, kitchen } = ready(env);
    env.gone(kitchen);
    assert.doesNotThrow(() => command(env, kitchen, { command: 'play' }));
    assert.equal(env.group(group).state, 'stopped');
  });

  test('a command acts on the track that plays now, also when no tick has said yet that it began', async () => {
    const env = setup();
    const { group, kitchen } = ready(env);
    command(env, kitchen, { command: 'play' });
    await settle();
    await run(env, 9900);
    // The first track ends and the second begins, and no tick runs in between.
    env.clock.advanceMs(600);
    command(env, kitchen, { command: 'next' });
    await settle();
    assert.equal(env.group(group).current.title, 'c', 'the one after the track that had just begun');
  });

  test('the play of a track a controller started is counted like any other', async () => {
    const env = setup();
    const { kitchen } = ready(env);
    command(env, kitchen, { command: 'play' });
    await settle();
    await run(env, 1000);
    command(env, kitchen, { command: 'next' });
    await settle();
    await run(env, 500);
    assert.deepEqual(plays(env).map(([kind, title]) => [kind, title]), [['started', 'a'], ['finished', 'a'], ['started', 'b']]);
    assert.equal(env.happened('track-finished')[0].outcome, 'skipped');
  });
});

describe('multiroom groups: what a client that shows the track is told', { timeout: 60_000 }, () => {
  const resting = (name, positionMs = 0) => ({ ...TEXTS(name), progress: { track_progress: positionMs, track_duration: SECONDS[name] * 1000, playback_speed: 0 } });
  const moving = (name, positionMs = 0) => ({ ...TEXTS(name), progress: { track_progress: positionMs, track_duration: SECONDS[name] * 1000, playback_speed: 1000 } });
  const without = ({ timestamp: _timestamp, ...rest }) => rest;
  const metadataOf = (states) => states.filter((state) => state.metadata !== undefined).map((state) => state.metadata);

  test('nothing queued, or alone: nothing is on', async () => {
    const env = setup();
    const { group } = env.ask('group.default', { user: 'paul' });
    const kitchen = remote(env, 'kitchen', { requested: group });
    const alone = remote(env, 'alone');
    for (const connection of [kitchen, alone]) {
      const [only, ...more] = metadataOf(await told(connection));
      assert.deepEqual(Object.keys(only), ['timestamp']);
      assert.ok(only.timestamp <= env.clock.us);
      assert.deepEqual(more, []);
    }
  });

  test('at rest: the track it would play, where it rests in it, standing still', async () => {
    const env = setup();
    const { group } = env.ask('group.default', { user: 'paul' });
    const kitchen = remote(env, 'kitchen', { requested: group });
    env.ask('queue.add', { group, items: [item('a'), item('b')] });
    assert.deepEqual(without(metadataOf(await told(kitchen)).at(-1)), resting('a'));
    env.ask('seek', { group, positionMs: 4200 });
    const [paused] = metadataOf(await told(kitchen));
    assert.deepEqual(without(paused), resting('a', 4200));
    assert.equal(paused.timestamp, env.clock.us - SETTLE_US, 'stamped a moment before the moment it is said: a track that rests rests whenever');
    env.ask('next', { group });
    assert.deepEqual(without(metadataOf(await told(kitchen)).at(-1)), resting('b'));
    env.ask('queue.clear', { group });
    assert.deepEqual(Object.keys(metadataOf(await told(kitchen)).at(-1)), ['timestamp']);
  });

  test('a start: nothing new while it is prepared, then one word for the moment the first frame is heard', async () => {
    const env = setup();
    const { group } = env.ask('group.default', { user: 'paul' });
    const kitchen = remote(env, 'kitchen', { requested: group });
    env.ask('queue.add', { group, items: [item('a'), item('b')] });
    await told(kitchen);
    env.ask('play', { group });
    assert.deepEqual(kitchen.states(), []);
    const [begins, ...more] = metadataOf(await told(kitchen));
    assert.deepEqual(more, []);
    assert.deepEqual(without(begins), moving('a'));
    const origin = env.schedulers[0].scheduler.originUs;
    assert.equal(begins.timestamp, origin);
    assert.ok(begins.timestamp > env.clock.us, 'a moment still to come: the client holds it until then');
    assert.equal(begins.timestamp, heardAt(kitchen, MARKER.a, 0), 'the moment its speaker is to play the first frame at');

    await run(env, 3000);
    assert.deepEqual(metadataOf(await told(kitchen)), [], 'while it plays nothing has to be said: the client counts by its own clock');
  });

  test('a pause says where it rests, and going on says when from there', async () => {
    const env = setup();
    const { group } = await playing(env, { speakers: ['kitchen'] });
    const phone = remote(env, 'phone', { requested: group });
    await told(phone);
    await run(env, 2000);
    env.ask('pause', { group });
    const rested = env.group(group).positionMs;
    const [paused, ...more] = metadataOf(await told(phone));
    assert.deepEqual(more, []);
    assert.deepEqual(without(paused), resting('a', rested));
    assert.ok(paused.timestamp <= env.clock.us);

    env.ask('play', { group });
    const [goesOn, ...rest] = metadataOf(await told(phone));
    assert.deepEqual(rest, []);
    assert.deepEqual(without(goesOn), moving('a', rested));
    assert.equal(goesOn.timestamp, env.schedulers.at(-1).scheduler.originUs);
    assert.equal(goesOn.timestamp, phone.audio.find((chunk) => chunk.ts >= goesOn.timestamp).ts, 'the moment of the first chunk it is sent after the pause');
  });

  test('a seek while it plays: at once the place it is going to, standing still; then when it is heard from there', async () => {
    const env = setup();
    const { group } = env.ask('group.default', { user: 'paul' });
    const kitchen = remote(env, 'kitchen', { requested: group });
    env.ask('queue.add', { group, items: [item('long'), item('b')], play: true });
    await told(kitchen);
    await run(env, 2000);
    await told(kitchen);

    env.ask('seek', { group, positionMs: 120000 });
    const [target, begins, ...more] = metadataOf(await told(kitchen));
    assert.deepEqual(more, []);
    assert.deepEqual(without(target), resting('long', 120000));
    assert.ok(target.timestamp <= env.clock.us, 'this one holds from now');
    assert.deepEqual(without(begins), moving('long', 120000));
    assert.equal(begins.timestamp, env.schedulers[0].scheduler.originUs);
    assert.equal(begins.timestamp, heardAt(kitchen, MARKER.long, 120 * SECOND));
    assert.ok(begins.timestamp > env.clock.us);
  });

  test('a skip: the next track at once, standing still at its start, then when it is heard', async () => {
    const env = setup();
    const { group } = await playing(env, { speakers: ['kitchen'] });
    const phone = remote(env, 'phone', { requested: group });
    await told(phone);
    await run(env, 1000);
    env.ask('next', { group });
    const [target, begins] = metadataOf(await told(phone));
    assert.deepEqual(without(target), resting('b'));
    assert.deepEqual(without(begins), moving('b'));
    await run(env, 1000);
    assert.equal(begins.timestamp, heardAt(phone, MARKER.b, 0));
  });

  test('from one track to the next: it is said when the next one is taken from the queue, for the moment it is heard, and not again', async () => {
    const env = setup();
    const { group } = env.ask('group.default', { user: 'paul' });
    const kitchen = remote(env, 'kitchen', { requested: group });
    env.ask('queue.add', { group, items: [item('a'), item('b')], play: true });
    await told(kitchen);
    const origin = env.schedulers[0].scheduler.originUs;
    await run(env, 4000);
    assert.deepEqual(metadataOf(await told(kitchen)), [], 'six seconds before the end the queue can still change');
    await run(env, 1500);
    const [next, ...more] = metadataOf(await told(kitchen));
    assert.deepEqual(more, []);
    assert.deepEqual(without(next), moving('b'));
    assert.equal(next.timestamp, origin + usOfFrames(10 * SECOND), 'where the first track ends on the timeline');
    const ahead = (next.timestamp - env.clock.us) / 1000;
    assert.ok(ahead > 0 && ahead <= COMMIT_MS, `said ${ahead} ms before it is heard`);

    await run(env, 6000);
    assert.equal(env.group(group).current.title, 'b');
    assert.equal(next.timestamp, heardAt(kitchen, MARKER.b, 0), 'the moment its speaker plays the first frame of the second track');
    assert.deepEqual(metadataOf(await told(kitchen)), [], 'the change itself is not said: the client had it');
    assert.deepEqual(kitchen.kinds().filter((kind) => kind === 'clear' || kind === 'end'), [], 'and the audio went on without a break');
  });

  test('one at a time: a short track\'s successor is said a moment after the short track has begun', async () => {
    const env = setup();
    const { group } = env.ask('group.default', { user: 'paul' });
    const kitchen = remote(env, 'kitchen', { requested: group });
    // "c" is four seconds long: what follows it is taken from the queue while "a" still plays.
    env.ask('queue.add', { group, items: [item('a'), item('c'), item('b')], play: true });
    await told(kitchen);
    const origin = env.schedulers[0].scheduler.originUs;
    const toC = origin + usOfFrames(10 * SECOND);
    const toB = origin + usOfFrames(14 * SECOND);
    await run(env, 9700);
    assert.equal(env.schedulers[0].scheduler.committed().length, 3, 'all three are on the timeline');
    const before = metadataOf(await told(kitchen));
    assert.deepEqual(before.map((state) => [state.title, state.timestamp]), [['c', toC]], 'and only the next one has been said: a client holds one state for later');
    assert.equal(env.timers.fire(SETTLE_MS), 0, 'nothing is waiting to be said');

    // "c" begins. A client whose clock runs a little behind is still holding it: "b" is not said in that moment.
    while (env.clock.us < toC + 20_000) { await run(env, 20); }
    assert.deepEqual(metadataOf(await told(kitchen)), []);
    // It is said when "c" has had the time to be taken everywhere: the groups come back to it by themselves.
    env.clock.advanceMs(SETTLE_MS);
    assert.equal(env.timers.fire(SETTLE_MS), 1);
    const after = metadataOf(await told(kitchen));
    assert.deepEqual(after.map((state) => [state.title, state.timestamp]), [['b', toB]]);
    assert.ok(env.clock.us >= toC + SETTLE_US && env.clock.us < toB);
    assert.equal(env.timers.fire(SETTLE_MS), 0, 'and they come back once');

    // Had they not come back in time, it would be said when it begins, as what holds from then.
    await run(env, 4200);
    assert.equal(env.group(group).current.title, 'b');
    assert.deepEqual(metadataOf(await told(kitchen)), [], 'it was said already: the client had it');
  });

  test('a telling that comes back too early waits again, and one that never comes is made up for when the track begins', async () => {
    const env = setup();
    const { group } = env.ask('group.default', { user: 'paul' });
    const kitchen = remote(env, 'kitchen', { requested: group });
    env.ask('queue.add', { group, items: [item('a'), item('c'), item('b')], play: true });
    await told(kitchen);
    const origin = env.schedulers[0].scheduler.originUs;
    const toC = origin + usOfFrames(10 * SECOND);
    const toB = origin + usOfFrames(14 * SECOND);
    while (env.clock.us < toC + 20_000) { await run(env, 20); }
    await told(kitchen);
    // The timer fires though the moment has not passed on the engine's clock (two clocks): not yet, and it is set again.
    assert.equal(env.timers.fire(SETTLE_MS), 1);
    assert.deepEqual(metadataOf(await told(kitchen)), []);
    assert.equal([...env.timers.timeouts.values()].filter((timer) => timer.ms === SETTLE_MS).length, 1);
    // It never fires again: "b" is said in the tick that sees it begin, stamped with the moment it began.
    while (env.clock.us < toB + 20_000) { await run(env, 20); }
    const said = metadataOf(await told(kitchen));
    assert.deepEqual(said.map((state) => [state.title, state.timestamp, state.progress.playback_speed]), [['b', toB, 1000]]);
    assert.ok(said[0].timestamp <= env.clock.us, 'as a state that holds from a moment that has passed');
  });

  test('while a telling waits its moment the clients are told of other things as often as it takes: one timer waits, and it goes when the engine stops', async () => {
    const env = setup();
    const { group } = env.ask('group.default', { user: 'paul' });
    const kitchen = remote(env, 'kitchen', { requested: group });
    env.ask('queue.add', { group, items: [item('a'), item('c'), item('b')], play: true });
    await told(kitchen);
    const toC = env.schedulers[0].scheduler.originUs + usOfFrames(10 * SECOND);
    while (env.clock.us < toC + 20_000) { await run(env, 20); }
    await told(kitchen);
    const waiting = () => [...env.timers.timeouts.values()].filter((timer) => timer.ms === SETTLE_MS).length;
    assert.equal(waiting(), 1, '"b" waits for "c" to have had its moment');
    // Two speakers come in that moment, one after the other, and one reports something: each is a telling of its own.
    for (const name of ['hall', 'porch']) {
      connect(env, name, { requested: group });
      await told(kitchen);
      assert.equal(waiting(), 1, `one timer, with ${name} there as well`);
    }
    env.groups.speakers.changed(kitchen);
    await told(kitchen);
    assert.equal(waiting(), 1);

    env.groups.stopAll();
    assert.equal(waiting(), 0, 'nothing is left waiting');
    assert.equal(env.timers.timeouts.size + env.timers.intervals.size, 0, 'and no other timer either');
  });

  test('a client that comes while a track plays is told the track as it stands, and then what follows', async () => {
    const env = setup();
    const { group, connections: [kitchen] } = await playing(env, { speakers: ['kitchen'] });
    const origin = env.schedulers[0].scheduler.originUs;
    await run(env, 6000);
    const phone = remote(env, 'phone', { requested: group });
    const [now, later, ...more] = metadataOf(await told(phone));
    assert.deepEqual(more, []);
    assert.deepEqual(without(now), moving('a'));
    assert.equal(now.timestamp, origin, 'the moment its first frame was heard, which has passed: the client counts on from there');
    assert.ok(now.timestamp < env.clock.us);
    assert.deepEqual(without(later), moving('b'));
    assert.equal(later.timestamp, origin + usOfFrames(10 * SECOND));
    assert.equal(kitchen.states().length, 0);
  });

  test('a speaker of another account is told what the group plays: it is playing it', async () => {
    const env = setup();
    const { group } = await playing(env, { speakers: ['kitchen'] });
    const annas = remote(env, 'annas', { user: 'anna' });
    env.ask('group.speakers', { group, add: ['annas'] });
    const states = await told(annas);
    assert.deepEqual(without(metadataOf(states).at(-1)), moving('a'));
    assert.deepEqual(lastOf(states, 'controller').supported_commands, []);
  });

  test('a speaker that is taken out of a group that plays is told that nothing is on', async () => {
    const env = setup();
    const { group } = await playing(env, { speakers: ['kitchen'] });
    const phone = remote(env, 'phone', { requested: group });
    await told(phone);
    env.ask('group.speakers', { group, remove: ['phone'] });
    const last = metadataOf(await told(phone)).at(-1);
    assert.deepEqual(Object.keys(last), ['timestamp']);
    assert.ok(last.timestamp <= env.clock.us);
  });

  test('stop: the track it rests on, at its start; the end of the queue: the first track', async () => {
    const env = setup();
    const { group } = await playing(env, { speakers: ['kitchen'], tracks: ['c', 'b'] });
    const phone = remote(env, 'phone', { requested: group });
    await told(phone);
    await run(env, 1000);
    env.ask('next', { group });
    await run(env, 1000);
    await told(phone);
    env.ask('stop', { group });
    assert.deepEqual(without(metadataOf(await told(phone)).at(-1)), resting('b'));

    env.ask('play', { group });
    await settle();
    await run(env, 6500);
    assert.equal(env.group(group).state, 'stopped');
    assert.deepEqual(without(metadataOf(await told(phone)).at(-1)), resting('c'), 'played out: it rests on its first track');
  });

  test('what was announced and no longer follows is taken back: the track is taken out of the queue', async () => {
    const env = setup();
    const { group } = env.ask('group.default', { user: 'paul' });
    const kitchen = remote(env, 'kitchen', { requested: group });
    const { ids } = env.ask('queue.add', { group, items: [item('a'), item('b'), item('c')], play: true });
    await told(kitchen);
    await run(env, 6000);
    assert.deepEqual(metadataOf(await told(kitchen)).map((state) => state.title), ['b'], '"b" is on the timeline, and has been announced');

    env.ask('queue.remove', { group, ids: [ids[1]] });
    // The audio is prepared again from where it is: first where that is, standing still, which takes the announcement back with it.
    const [here, begins, ...more] = metadataOf(await told(kitchen));
    assert.equal(here.title, 'a');
    assert.equal(here.progress.playback_speed, 0);
    assert.ok(here.timestamp <= env.clock.us);
    assert.equal(begins.title, 'a');
    assert.equal(begins.progress.playback_speed, 1000);
    assert.deepEqual(more, []);
    // What follows now is announced in its place, a moment after the audio that was prepared again has begun.
    await run(env, 1000);
    env.timers.fire(SETTLE_MS);
    assert.deepEqual(metadataOf(await told(kitchen)).map((state) => state.title), ['c']);
  });

  test('a track that cannot be played is never announced: the one after it is', async () => {
    const env = setup({ broken: ['b'] });
    const { group } = env.ask('group.default', { user: 'paul' });
    const kitchen = remote(env, 'kitchen', { requested: group });
    env.ask('queue.add', { group, items: [item('a'), item('b'), item('c')], play: true });
    await told(kitchen);
    await run(env, 6000);
    const said = metadataOf(await told(kitchen));
    assert.deepEqual(said.map((state) => state.title), ['c']);
    assert.equal(said[0].timestamp, env.schedulers[0].scheduler.originUs + usOfFrames(10 * SECOND));
  });

  test('the texts are the queue item\'s, and nothing else of it is: not where the file is, not who queued it', async () => {
    const env = setup();
    const { group } = env.ask('group.default', { user: 'paul' });
    const kitchen = remote(env, 'kitchen', { requested: group });
    env.ask('queue.add', { group, items: [item('a', { title: 'A title\nover two lines', artist: null, album: 'x'.repeat(400) })] });
    const state = metadataOf(await told(kitchen)).at(-1);
    assert.deepEqual(Object.keys(state), ['timestamp', 'title', 'album', 'progress']);
    assert.equal(state.title, 'A title over two lines');
    assert.equal(state.album, 'x'.repeat(255));
    assert.doesNotMatch(JSON.stringify(state), /music|flac|paul|jpg/);
  });

  test('two groups, each client its own; and many changes are one word', async () => {
    const env = setup();
    const { group: pauls } = env.ask('group.default', { user: 'paul' });
    const { group: upstairs } = env.ask('group.create', { owner: 'paul', name: 'Upstairs' });
    const kitchen = remote(env, 'kitchen', { requested: pauls });
    const attic = remote(env, 'attic', { requested: upstairs });
    await told(kitchen);
    await told(attic);
    env.ask('queue.add', { group: upstairs, items: [item('b')] });
    env.ask('seek', { group: upstairs, positionMs: 1000 });
    env.ask('seek', { group: upstairs, positionMs: 2000 });
    assert.deepEqual(metadataOf(await told(attic)).map(without), [resting('b', 2000)]);
    assert.deepEqual(await told(kitchen), []);
  });
});

describe('multiroom groups: the two roles at the edges', { timeout: 60_000 }, () => {
  const resting = (name, positionMs = 0) => ({ ...TEXTS(name), progress: { track_progress: positionMs, track_duration: SECONDS[name] * 1000, playback_speed: 0 } });
  const moving = (name, positionMs = 0) => ({ ...TEXTS(name), progress: { track_progress: positionMs, track_duration: SECONDS[name] * 1000, playback_speed: 1000 } });
  const without = ({ timestamp: _timestamp, ...rest }) => rest;
  const metadataOf = (states) => states.filter((state) => state.metadata !== undefined).map((state) => state.metadata);
  const errors = (env) => env.logs.filter(([level]) => level === 'error');

  test('between the last frame of a track and the tick that notices, the next track is what plays: so a client is told, and so far may it seek', async () => {
    const env = setup();
    const { group } = await playing(env, { speakers: ['kitchen'] });
    const origin = env.schedulers[0].scheduler.originUs;
    const toB = origin + usOfFrames(10 * SECOND);
    while (env.clock.us + 20_000 < toB) { await run(env, 20); }
    // No tick from here on. The clock comes to the very microsecond "b" begins at, and a client comes.
    env.clock.us = toB;
    const first = remote(env, 'first', { requested: group });
    const said = await told(first);
    assert.deepEqual(metadataOf(said).map((state) => [state.title, state.timestamp, state.progress.playback_speed]), [['b', toB, 1000]]);
    assert.equal(lastOf(said, 'controller').seek_max_ms, 6000, 'the length of the track that plays, not of the one the last tick knew of');
    // A moment later, still with no tick, the same for another.
    env.clock.us = toB + 7000;
    const second = remote(env, 'second', { requested: group });
    assert.deepEqual(metadataOf(await told(second)).map((state) => [state.title, state.timestamp]), [['b', toB]]);
    assert.deepEqual(errors(env), []);
  });

  test('when the last frame has played and no tick has said so yet, it rests where the track ended', async () => {
    const env = setup();
    const { group } = env.ask('group.default', { user: 'paul' });
    const kitchen = remote(env, 'kitchen', { requested: group });
    env.ask('queue.add', { group, items: [item('c')], play: true });
    await told(kitchen);
    const end = env.schedulers[0].scheduler.originUs + usOfFrames(4 * SECOND);
    while (env.clock.us + 20_000 < end) { await run(env, 20); }
    await told(kitchen);
    // The clock passes the end with no tick, and something is asked of the group: what it has to say of the last moments is said first.
    env.clock.us = end + 3000;
    env.ask('shuffle', { group, on: true });
    const said = await told(kitchen);
    assert.deepEqual(metadataOf(said).map(without), [resting('c', 4000)]);
    assert.equal(lastOf(said, 'controller').shuffle, true);
    assert.deepEqual(errors(env), []);
    // The tick that follows ends it: stopped, on its first track.
    await run(env, 20);
    assert.equal(env.group(group).state, 'stopped');
    assert.deepEqual(metadataOf(await told(kitchen)).map(without), [resting('c', 0)]);
  });

  test('a start whose first track cannot be played: while the next is prepared in its place that is the track that is shown, and a seek is not taken for the broken one', async () => {
    const env = setup({ broken: ['b'] });
    const { group } = env.ask('group.default', { user: 'paul' });
    const kitchen = remote(env, 'kitchen', { requested: group });
    env.ask('queue.add', { group, items: [item('b'), item('a')] });
    assert.deepEqual(without(metadataOf(await told(kitchen)).at(-1)), resting('b'));
    env.library.held = true;        // every decoder answers only when it is told to
    env.ask('play', { group });
    await settle();
    env.library.release();          // "b" answers: it cannot be decoded
    env.library.held = true;        // and the track that is opened in its place is slow to answer
    await settle();
    assert.equal(env.schedulers[0].scheduler.phase, 'preparing');
    assert.equal(env.group(group).current.title, 'a');
    const said = await told(kitchen);
    assert.deepEqual(without(metadataOf(said).at(-1)), resting('a'), 'the track the group is going to, as its state says');
    assert.equal(lastOf(said, 'controller').seek_max_ms, 10000);

    // A place in "a", sent now. The group has not come to "a" yet, and the place is not taken for one in "b".
    const opened = env.library.opened.length;
    command(env, kitchen, { command: 'seek', positionMs: 2000 });
    command(env, kitchen, { command: 'seek_relative', offsetMs: 2000 });
    await settle();
    assert.equal(env.library.opened.length, opened, 'nothing was prepared again');
    assert.equal(env.logs.filter(([level, message]) => level === 'debug' && /was refused: the group is on another track by now/.test(message)).length, 2);

    // The track answers, and plays.
    env.library.release();
    await settle();
    const begins = metadataOf(await told(kitchen)).at(-1);
    assert.deepEqual(without(begins), moving('a'));
    assert.equal(begins.timestamp, env.schedulers[0].scheduler.originUs);
    assert.deepEqual(errors(env), []);
  });

  test('a track of no length is a track whose length is not known: no seek to a place in it', async () => {
    const env = setup();
    const { group } = env.ask('group.default', { user: 'paul' });
    const kitchen = remote(env, 'kitchen', { requested: group });
    env.ask('queue.add', { group, items: [item('a', { durationMs: 0 })] });
    const states = await told(kitchen);
    const controller = lastOf(states, 'controller');
    assert.equal(controller.supported_commands.includes('seek'), false);
    assert.equal(controller.supported_commands.includes('seek_relative'), true);
    assert.equal('seek_max_ms' in controller, false);
    assert.equal(metadataOf(states).at(-1).progress.track_duration, 0, 'the same word in what is shown: 0 is "not known"');
    command(env, kitchen, { command: 'seek', positionMs: 0 });
    assert.equal(env.group(group).state, 'stopped', 'and a seek that is sent all the same is dropped');
    // It can be moved about in like any track whose length is not known: that 0 is not where a place ends.
    command(env, kitchen, { command: 'seek_relative', offsetMs: 3000 });
    assert.equal(env.group(group).positionMs, 3000);
    env.ask('seek', { group, positionMs: 5000 });
    assert.equal(env.group(group).positionMs, 5000, 'by a page as well');
  });

  test('a seek to the very end of a track: while the next is prepared that is the track its clients are shown, and how far a seek may go in it', async () => {
    const env = setup();
    const { group } = env.ask('group.default', { user: 'paul' });
    const kitchen = remote(env, 'kitchen', { requested: group });
    env.ask('queue.add', { group, items: [item('a'), item('b')], play: true });
    await told(kitchen);
    await run(env, 1000);
    await told(kitchen);
    env.library.held = true;        // every decoder answers only when it is told to
    command(env, kitchen, { command: 'seek', positionMs: 10000 });
    assert.deepEqual(without(metadataOf(await told(kitchen)).at(-1)), resting('a', 10000), 'at once: the place it was sent to, standing still');
    env.library.release();          // "a" answers: there is nothing of it from there on, which is no failure
    env.library.held = true;        // and "b" is slow to answer
    await settle();
    assert.equal(env.schedulers[0].scheduler.phase, 'preparing');
    const said = await told(kitchen);
    assert.deepEqual(without(metadataOf(said).at(-1)), resting('b'), 'the track it goes on with, as soon as that is known');
    assert.equal(lastOf(said, 'controller').seek_max_ms, 6000, 'and a seek is offered as far as that track goes');
    // "b" answers, and plays.
    env.library.release();
    await settle();
    const begins = metadataOf(await told(kitchen)).at(-1);
    assert.deepEqual(without(begins), moving('b'));
    assert.equal(begins.timestamp, env.schedulers[0].scheduler.originUs);
    assert.deepEqual(errors(env), []);
  });

  test('many clients in one group: each is told once, the same, and the group is counted once for all of them', async () => {
    const env = setup();
    const { group } = env.ask('group.default', { user: 'paul' });
    const all = Array.from({ length: 40 }, (_, i) => remote(env, `speaker ${i}`, { requested: group, state: { volume: i } }));
    env.ask('queue.add', { group, items: [item('a')] });
    const said = [];
    for (const connection of all) { said.push(await told(connection)); }
    const controllers = said.map((states) => lastOf(states, 'controller'));
    assert.deepEqual(new Set(controllers.map((controller) => JSON.stringify(controller))).size, 1);
    assert.equal(controllers[0].volume, 20, 'the mean of 0 to 39, to the nearest whole number');
    // One of them reports another volume: every one is told the new mean, once.
    all[0].playerState.volume = 80;
    env.groups.speakers.changed(all[0]);
    for (const connection of all) {
      assert.deepEqual((await told(connection)).map((state) => state.controller?.volume), [22]);
    }
  });
});
