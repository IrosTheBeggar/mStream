/**
 * src/state/multiroom-plays.js: the playback engine's play events become
 * plays in the stats, through the same door a client's do. The events are the
 * test's own here; the database is a real one in memory with every migration
 * applied, and the write is the real src/stats/ingest.js. The same thing with
 * a real engine behind a real server is in
 * test/integration/multiroom-api.test.mjs.
 *
 * What these pin:
 *
 *   - one track-finished is one play: for the account that queued the track,
 *     with what was heard of it, how it ended, when it began and when it
 *     ended, and whether it counts decided by the server's own threshold
 *   - a play began when its first frame was heard (track-started), also when
 *     it was paused in between; where that was not seen, the end less what
 *     was heard
 *   - a play of a track whose account is gone, or that its account can no
 *     longer read, or that the library does not know, is dropped and logged
 *     quietly; nothing is thrown at the engine's events
 *   - a counted play goes on to the Last.fm forwarder, and a forwarder that
 *     throws does not lose the play
 *   - events that are not plays, and events that make no sense, do nothing
 *   - an engine that goes takes its open plays with it, and a closed counter
 *     hears nothing more
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { applyAllMigrations } from '../helpers/apply-migrations.mjs';
import { createPlayCounter, CLIENT } from '../../src/state/multiroom-plays.js';
import { ingestPlays, lookupTrack } from '../../src/stats/ingest.js';

// A time limit on every suite here. These tests wait for answers, and an answer that never
// comes (the very thing some of them are about) would otherwise hold the run up for ever:
// Node's test runner does not give up on a promise that is never settled. With a limit, that
// is a test that fails.
const LIMIT = { timeout: 30_000 };

const NOW = new Date('2026-12-06T12:00:00Z');
const AT = NOW.getTime() - 60_000;   // when the play in most of these ends
const GROUP = 'g'.repeat(43);

function seed() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA recursive_triggers = ON');
  applyAllMigrations(db);
  const user = (name) => Number(db.prepare('INSERT INTO users (username, password, salt) VALUES (?, \'h\', \'s\')').run(name).lastInsertRowid);
  const paul = user('paul');
  const anna = user('anna');
  const lib = Number(db.prepare("INSERT INTO libraries (name, root_path) VALUES ('Music', '/srv/music')").run().lastInsertRowid);
  const track = db.prepare(`INSERT INTO tracks (filepath, library_id, title, file_hash, audio_hash, duration, modified, scan_id)
                            VALUES (?, ?, ?, ?, ?, ?, 1, 'seed')`);
  track.run('Album/Long.flac', lib, 'Long', 'fhL', 'ahL', 300);
  track.run('Album/Short.flac', lib, 'Short', 'fhS', 'ahS', 40);
  return { db, accounts: { paul: { id: paul, username: 'paul', vpaths: ['Music'] }, anna: { id: anna, username: 'anna', vpaths: [] } } };
}

// getVPathInfo's split over the seeded library, without the live manager.
function resolver(d, filePath, user) {
  const [vpath, ...rest] = filePath.replace(/^\/+/, '').split('/');
  if (!user.vpaths.includes(vpath)) { return null; }
  const lib = d.prepare('SELECT id FROM libraries WHERE name = ?').get(vpath);
  return lib ? lookupTrack(d, lib.id, rest.join('/')) : null;
}

function setup(overrides = {}) {
  const world = seed();
  const events = new EventEmitter();
  const forwarded = [];
  let n = 0;
  const counter = createPlayCounter({
    events,
    database: () => world.db,
    account: (name) => world.accounts[name] ?? null,
    ingest: (d, user, body, options) => ingestPlays(d, user, body, { ...options, resolveLocal: resolver }),
    statsConfig: () => ({ playThresholdMs: 30000, playThresholdFraction: 0.5, retentionMonths: 24 }),
    forward: (user, stored, now) => { forwarded.push([user.username, stored.map(({ event }) => event.eventId), now]); },
    newId: () => `play-${++n}`,
    now: () => NOW,
    ...overrides,
  });
  const rows = () => world.db.prepare('SELECT event_id, user_id, filepath, played_ms, duration_ms, outcome, counted, source, client, session_id, started_at, ended_at FROM play_events ORDER BY id').all();
  return { ...world, events, counter, forwarded, rows };
}

const item = (name, extra = {}) => ({ id: `id-${name}`, path: `Music/Album/${name}.flac`, title: name, artist: 'Someone', album: 'Album', durationMs: name === 'Long' ? 300_000 : 40_000, art: null, by: 'paul', ...extra });
const started = (name, at, extra = {}) => ({ event: 'track-started', group: GROUP, item: item(name, extra.item), positionMs: 0, at });
const finished = (name, { playedMs, outcome = 'completed', at = AT, ...extra } = {}) => (
  { event: 'track-finished', group: GROUP, item: item(name, extra.item), playedMs, completed: outcome === 'completed', outcome, at });

describe('multiroom plays: an engine\'s play events become plays in the stats', LIMIT, () => {
  test('one track-finished is one play, for the account that queued the track', () => {
    const env = setup();
    env.events.emit('engine-event', started('Long', AT - 301_000));
    env.events.emit('engine-event', finished('Long', { playedMs: 300_000 }));
    assert.deepEqual(env.rows().map((row) => ({ ...row })), [{
      event_id: 'play-1', user_id: env.accounts.paul.id, filepath: 'Album/Long.flac', played_ms: 300_000, duration_ms: 300_000,
      outcome: 'completed', counted: 1, source: 'manual', client: CLIENT, session_id: `multiroom:${GROUP}`,
      started_at: '2026-12-06 11:53:59.000', ended_at: '2026-12-06 11:59:00.000',
    }]);
    assert.equal(CLIENT, 'mstream-multiroom');
    // The counters a browser's play would have moved moved.
    const counters = env.db.prepare('SELECT play_count FROM user_metadata WHERE user_id = ? AND track_hash = ?').get(env.accounts.paul.id, 'ahL');
    assert.equal(counters.play_count, 1);
    assert.deepEqual(env.forwarded, [['paul', ['play-1'], NOW]], 'and it went on to the Last.fm forwarder, as a client\'s does');
    assert.equal(env.counter.open, 0);
  });

  test('how it ended is stored as it was said, and the server\'s threshold decides whether it counts', () => {
    const env = setup();
    const results = [
      env.counter.handle(finished('Long', { playedMs: 12_000, outcome: 'skipped' })),      // under 30 s and under half
      env.counter.handle(finished('Long', { playedMs: 45_000, outcome: 'stopped' })),      // over 30 s
      env.counter.handle(finished('Short', { playedMs: 21_000, outcome: 'skipped' })),     // over half of 40 s
      env.counter.handle(finished('Short', { playedMs: 40_000, outcome: 'completed' })),
    ];
    assert.deepEqual(results, ['counted', 'counted', 'counted', 'counted'], '"counted" is "stored": the verdict is on the row');
    assert.deepEqual(env.rows().map((row) => [row.filepath, row.outcome, row.played_ms, row.counted]), [
      ['Album/Long.flac', 'skipped', 12_000, 0], ['Album/Long.flac', 'stopped', 45_000, 1],
      ['Album/Short.flac', 'skipped', 21_000, 1], ['Album/Short.flac', 'completed', 40_000, 1],
    ]);
    assert.deepEqual(env.forwarded.map(([, ids]) => ids), [['play-1'], ['play-2'], ['play-3'], ['play-4']], 'every stored play is handed on; what Last.fm takes is the forwarder\'s to say');
  });

  test('an engine that only says whether a play completed is understood as well', () => {
    const env = setup();
    const bare = (completed) => { const event = finished('Long', { playedMs: 50_000 }); delete event.outcome; event.completed = completed; return event; };
    env.counter.handle(bare(true));
    env.counter.handle(bare(false));
    env.counter.handle({ ...finished('Long', { playedMs: 50_000 }), outcome: 'exploded', completed: false });
    assert.deepEqual(env.rows().map((row) => row.outcome), ['completed', 'stopped', 'stopped']);
  });

  test('a play began when its first frame was heard, also when it was paused on the way', () => {
    const env = setup();
    // Heard 50 s of it over three minutes: paused in between.
    env.counter.handle(started('Long', AT - 180_000));
    assert.equal(env.counter.open, 1);
    env.counter.handle(finished('Long', { playedMs: 50_000, outcome: 'stopped' }));
    // Its start was never seen (this server started after the engine did): the end less what was heard.
    env.counter.handle(finished('Long', { playedMs: 50_000, outcome: 'stopped' }));
    // A start that was seen, but of another track: it is not this play's.
    env.counter.handle(started('Short', AT - 500_000));
    env.counter.handle(finished('Long', { playedMs: 50_000, outcome: 'stopped' }));
    // One that makes no sense: after the end, or days before it.
    env.counter.handle(started('Long', AT + 5_000));
    env.counter.handle(finished('Long', { playedMs: 50_000, outcome: 'stopped' }));
    env.counter.handle(started('Long', AT - 3 * 24 * 3600 * 1000));
    env.counter.handle(finished('Long', { playedMs: 50_000, outcome: 'stopped' }));
    // And one that is nearer the end than what was heard is long: it cannot have begun then.
    env.counter.handle(started('Long', AT - 10_000));
    env.counter.handle(finished('Long', { playedMs: 50_000, outcome: 'stopped' }));
    assert.deepEqual(env.rows().map((row) => row.started_at), [
      '2026-12-06 11:56:00.000', '2026-12-06 11:58:10.000', '2026-12-06 11:58:10.000', '2026-12-06 11:58:10.000', '2026-12-06 11:58:10.000', '2026-12-06 11:58:10.000',
    ]);
    assert.ok(env.rows().every((row) => row.ended_at === '2026-12-06 11:59:00.000'));
    assert.equal(env.counter.open, 0, 'a play that has ended is not kept');
  });

  test('two groups at once: each play is its own', () => {
    const env = setup();
    const other = 'h'.repeat(43);
    env.counter.handle(started('Long', AT - 100_000));
    env.counter.handle({ ...started('Short', AT - 40_000), group: other });
    env.counter.handle({ ...finished('Short', { playedMs: 40_000 }), group: other });
    env.counter.handle(finished('Long', { playedMs: 100_000, outcome: 'skipped' }));
    assert.deepEqual(env.rows().map((row) => [row.filepath, row.session_id, row.started_at]), [
      ['Album/Short.flac', `multiroom:${other}`, '2026-12-06 11:58:20.000'],
      ['Album/Long.flac', `multiroom:${GROUP}`, '2026-12-06 11:57:20.000'],
    ]);
  });

  test('a play nobody can be given is dropped, and says why', () => {
    const env = setup();
    assert.equal(env.counter.handle(finished('Long', { playedMs: 60_000, item: { by: 'gone' } })), 'no account');
    assert.equal(env.counter.handle(finished('Long', { playedMs: 60_000, item: { by: null } })), 'no account');
    assert.equal(env.counter.handle(finished('Long', { playedMs: 60_000, item: { by: 'anna' } })), 'unknown-track', 'queued by an account that cannot read that library any more');
    assert.equal(env.counter.handle(finished('Long', { playedMs: 60_000, item: { path: 'Music/Album/Unscanned.flac' } })), 'unknown-track');
    assert.equal(env.counter.handle(finished('Long', { playedMs: 60_000, at: NOW.getTime() + 3600_000 })), 'bad-time', 'an engine whose clock is an hour ahead');
    assert.deepEqual(env.rows(), []);
    assert.deepEqual(env.forwarded, []);
  });

  test('what is not a play, or makes no sense, does nothing and throws nothing', () => {
    // The write is left out of this one: what is turned away here must be turned away before it, not by it.
    const written = [];
    const env = setup({ ingest: (_d, _user, body) => { written.push(body); return { accepted: body.plays, rejected: [] }; } });
    const nothing = [
      [null, null], ['track-finished', null], [42, null], [[], null], [{}, null],
      [{ event: 'state', rev: 1, state: {} }, null],
      [{ event: 'track-finished' }, null],                                                    // no group
      [{ ...finished('Long', { playedMs: 60_000 }), group: 7 }, null],
      [{ event: 'track-finished', group: GROUP }, 'no track'],
      [{ event: 'track-finished', group: GROUP, item: null, playedMs: 1, at: AT }, 'no track'],
      [{ event: 'track-finished', group: GROUP, item: 'Music/Album/Long.flac', playedMs: 1, at: AT }, 'no track'],
      [{ event: 'track-finished', group: GROUP, item: { path: '' }, playedMs: 1, at: AT }, 'no track'],
      [{ event: 'track-finished', group: GROUP, item: { path: 7 }, playedMs: 1, at: AT }, 'no track'],
      [{ ...finished('Long', { playedMs: -1 }) }, 'no times'],
      [{ ...finished('Long', { playedMs: 1.5 }) }, 'no times'],
      [{ ...finished('Long', { playedMs: '60000' }) }, 'no times'],
      [{ ...finished('Long', { playedMs: 60_000 }), at: 'yesterday' }, 'no times'],
      [{ ...finished('Long', { playedMs: 60_000 }), at: -1 }, 'no times'],
      [{ event: 'track-started', group: GROUP, item: null, at: AT }, null],
      [{ event: 'track-started', group: GROUP, item: 'Long', at: AT }, null],
      [{ event: 'track-started', group: GROUP, item: item('Long'), at: -5 }, null],
      [{ event: 'track-started', group: GROUP, item: item('Long'), at: 1.5 }, null],
      [{ event: 'track-started', group: 7, item: item('Long'), at: AT }, null],
      [{ event: 'something-new', group: GROUP, item: item('Long'), playedMs: 60_000, at: AT }, null],
    ];
    for (const [event, becomes] of nothing) {
      assert.equal(env.counter.handle(event), becomes, JSON.stringify(event));
      assert.doesNotThrow(() => env.events.emit('engine-event', event));
    }
    assert.deepEqual(written, []);
    assert.deepEqual(env.rows(), []);
    assert.equal(env.counter.open, 0, 'and none of them is a play that has begun');
    // An account the server has, but not as one that can have plays.
    const ghost = setup({ account: () => ({ username: 'paul', vpaths: ['Music'] }) });
    assert.equal(ghost.counter.handle(finished('Long', { playedMs: 60_000 })), 'no account');
    assert.deepEqual(ghost.rows(), []);
  });

  test('what is written: the times as they were said, and a session named for the group', () => {
    const written = [];
    const env = setup({ ingest: (_d, user, body, options) => { written.push([user.username, body, options.client, options.now, options.config]); return { accepted: body.plays, rejected: [] }; } });
    env.counter.handle(started('Long', AT - 90_000));
    assert.equal(env.counter.handle({ ...finished('Long', { playedMs: 60_000, outcome: 'skipped' }), group: 'g'.repeat(100) }), 'counted');
    assert.equal(env.counter.handle(finished('Long', { playedMs: 60_000, outcome: 'skipped' })), 'counted');
    assert.deepEqual(written, [
      // A group's id is 43 characters; one that is not is cut, so that it is a session id still. Its start was another group's.
      ['paul', { plays: [{ id: 'play-1', filePath: 'Music/Album/Long.flac', startedAt: AT - 60_000, endedAt: AT, playedMs: 60_000, outcome: 'skipped', source: 'manual', sessionId: `multiroom:${'g'.repeat(64)}`, durationMs: 300_000 }] },
        CLIENT, NOW, { playThresholdMs: 30000, playThresholdFraction: 0.5, retentionMonths: 24 }],
      ['paul', { plays: [{ id: 'play-2', filePath: 'Music/Album/Long.flac', startedAt: AT - 90_000, endedAt: AT, playedMs: 60_000, outcome: 'skipped', source: 'manual', sessionId: `multiroom:${GROUP}`, durationMs: 300_000 }] },
        CLIENT, NOW, { playThresholdMs: 30000, playThresholdFraction: 0.5, retentionMonths: 24 }],
    ]);
    assert.deepEqual(env.forwarded, [], 'what was not stored is not handed on: that is for the write to say');
    // A long pause is still the same play: one that began two hours before it ended, and one that began a day
    // before, to the millisecond. A day and a millisecond: that start is not this play's.
    const began = (ago) => {
      env.counter.handle(started('Long', AT - ago));
      env.counter.handle(finished('Long', { playedMs: 60_000 }));
      return written.at(-1)[1].plays[0].startedAt;
    };
    const DAY = 24 * 3600 * 1000;
    assert.deepEqual([began(2 * 3600 * 1000), began(DAY), began(DAY + 1)], [AT - 2 * 3600 * 1000, AT - DAY, AT - 60_000]);
  });

  test('a write that fails is logged and lost; the engine\'s events go on being heard', () => {
    let broken = true;
    const env = setup({
      ingest: (d, user, body, options) => {
        if (broken) { throw new Error('database is locked'); }
        return ingestPlays(d, user, body, { ...options, resolveLocal: resolver });
      },
    });
    assert.equal(env.counter.handle(finished('Long', { playedMs: 60_000 })), 'failed');
    assert.doesNotThrow(() => env.events.emit('engine-event', finished('Long', { playedMs: 60_000 })));
    broken = false;
    assert.equal(env.counter.handle(finished('Long', { playedMs: 60_000 })), 'counted');
    assert.equal(env.rows().length, 1);
  });

  test('a forwarder that throws does not lose the play', () => {
    const env = setup({ forward: () => { throw new Error('the scrobble queue is full'); } });
    assert.equal(env.counter.handle(finished('Long', { playedMs: 60_000 })), 'counted');
    assert.equal(env.rows().length, 1);
  });

  test('a track with no known length is counted by what was heard of it alone', () => {
    const env = setup();
    env.counter.handle(finished('Long', { playedMs: 31_000, outcome: 'stopped', item: { durationMs: null } }));
    env.counter.handle(finished('Short', { playedMs: 10_000, outcome: 'stopped', item: { durationMs: 0 } }));
    assert.deepEqual(env.rows().map((row) => [row.played_ms, row.duration_ms, row.counted]), [[31_000, 300_000, 1], [10_000, 40_000, 0]], 'the library\'s own length stands in where the queue had none');
  });

  test('an engine that goes takes its open plays with it, and a closed counter hears nothing more', () => {
    const env = setup();
    env.events.emit('engine-event', started('Long', AT - 100_000));
    assert.equal(env.counter.open, 1);
    env.events.emit('exit', { code: 1 });
    assert.equal(env.counter.open, 0);
    env.events.emit('engine-event', finished('Long', { playedMs: 60_000, outcome: 'stopped' }));
    assert.equal(env.rows()[0].started_at, '2026-12-06 11:58:00.000', 'the play of the engine that came after is not given the old one\'s start');

    env.events.emit('engine-event', started('Long', AT - 100_000));
    env.counter.close();
    assert.equal(env.counter.open, 0);
    env.events.emit('engine-event', finished('Long', { playedMs: 60_000 }));
    assert.equal(env.rows().length, 1);
    for (const name of ['engine-event', 'exit']) { assert.equal(env.events.listenerCount(name), 0, name); }
  });
});
