/**
 * Auto-DJ mix-ins — `mixFrequentlyPlayed` / `mixRecentlyAdded` on
 * src/api/random.js's picker, at the runRandomSongs level over a real
 * mstream.db (+ a small discovery.db for the two tests that need vectors),
 * with every created_at and play count written by hand so each pool is
 * known in advance.
 *
 *   - the weights: off at 0 / absent, clamped, scaled when they add up to
 *     more than 1, frequently played applied as 0 without a user id;
 *   - the slot roll (mixSlots) and a mixed batch laid out in slot order,
 *     never holding a song twice, with the ignoreList advanced in serving
 *     order from the list the client sent;
 *   - the pools: recently added = within MIX_RECENT_DAYS of the newest song
 *     IN SCOPE (the cutoff second included); frequently played = the
 *     caller's MIX_FREQUENT_POOL most-played songs in scope, skipping
 *     hashes that resolve to nothing there;
 *   - SOFT, and the weakest term: tier > not like a skip > fresh > in the
 *     pool — a steered slot never trades an in-range song for a pool song,
 *     never serves a like-a-skip pool song ahead of a clean one, and never
 *     brings a cooled pool song back ahead of a fresh one;
 *   - the candidate SQL: the `mx` column and ORDER BY alias, its value
 *     bound right behind the `ll` JSON and ahead of the rating join's user
 *     id, the plans, and byte-identity with today's SQL for a plain slot;
 *   - the echo (`mixIn`), aligned with `songs` beside `sonic` and
 *     `lessLike`;
 *   - nothing in scope is still the same 400.
 */

import { describe, before, after, afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let testRoot;
let config, manager, ddb, sim, random;

const OLD = '2026-01-01 00:00:00';
// rig's newest song is R4; 30 days before it, to the second.
const NEWEST = '2026-06-20 12:00:00';
const CUTOFF = '2026-05-21 12:00:00';

const f32 = (xs) => {
  const v = Float32Array.from(xs);
  let n = 0;
  for (const x of v) { n += x * x; }
  n = Math.sqrt(n) || 1;
  return v.map((x) => x / n);
};
const blob = (v) => Buffer.from(v.buffer, v.byteOffset, v.byteLength);

// [title, library, created_at, bpm, vector]
const TRACKS = [
  // rig: twelve old songs — four in the 110-130 range, four at 80, four untagged.
  ...[1, 2, 3, 4].map((i) => [`O${i}`, 'rig', OLD, 120, i === 1 ? f32([0.6, 0.8, 0, 0]) : null]),
  ...[5, 6, 7, 8].map((i) => [`O${i}`, 'rig', OLD, 80, null]),
  ...[9, 10, 11, 12].map((i) => [`O${i}`, 'rig', OLD, null, null]),
  ['E1', 'rig', '2026-05-21 11:59:59', null, null],     // one second too old
  ['R1', 'rig', CUTOFF, 120, null],                     // exactly on the cutoff: in
  ['R2', 'rig', '2026-06-01 00:00:00', 80, null],
  ['R3', 'rig', '2026-06-10 00:00:00', null, f32([1, 0, 0, 0])],
  ['R4', 'rig', NEWEST, null, f32([0.7, 0.714, 0, 0])],
  ['F1', 'rig', OLD, 120, null],
  ['F2', 'rig', OLD, 80, null],
  ['F3', 'rig', OLD, null, null],
  ['S', 'rig', OLD, null, f32([1, 0, 0, 0])],           // the song the session skipped
  // other: newer than anything in rig, and dj's most played song there.
  ['X1', 'other', '2026-12-01 00:00:00', null, null],
  // tiny: one recent song and two old ones.
  ['T1', 'tiny', '2026-03-01 00:00:00', null, null],
  ['T2', 'tiny', OLD, null, null],
  ['T3', 'tiny', OLD, null, null],
  // cap: more played songs than the pool holds.
  ...Array.from({ length: 110 }, (_, i) => [`C${String(i + 1).padStart(3, '0')}`, 'cap', OLD, null, null]),
];
const RECENT = ['R1', 'R2', 'R3', 'R4'];
const FREQUENT = ['F1', 'F2', 'F3'];
const RIG = TRACKS.filter((t) => t[1] === 'rig').map((t) => t[0]);
const IN_RANGE = ['O1', 'O2', 'O3', 'O4', 'R1', 'F1'];        // bpm 120
const UNTAGGED = RIG.filter((t) => TRACKS.find((r) => r[0] === t)[3] === null);

const hashOf = (title) => `mx-${title}`;
const pathOf = (title) => `${TRACKS.find((t) => t[0] === title)[1]}/${title.toLowerCase()}.mp3`;
const ids = {};        // title -> track id
const lib = {};        // name -> library id
let dj;                // rig only, with the play history
let keyUser;           // rig only, no user id (a federation key's shape)
let newbie;            // rig only, a user who has played nothing
let everywhere;        // dj over every library
let tinyUser;          // dj over tiny only
let capUser;           // dj over cap only

const titles = (out) => out.songs.map((s) => s.metadata.title);
const pick = (body, user = dj) => random.runRandomSongs({ user }, body);
// The slot roll, scripted: one value per slot, and an error if the picker
// asks for more than the test laid out.
const roll = (...us) => {
  const left = [...us];
  random.setMixRngForTests(() => {
    assert.ok(left.length > 0, 'the picker rolled more slots than the test scripted');
    return left.shift();
  });
};

// Run `fn` with every statement it prepares recorded (sql + bound params) —
// the autodj-cooldown.test.mjs helper.
function capture(fn) {
  const d = manager.getDB();
  const seen = [];
  const real = d.prepare;
  d.prepare = (sql) => {
    const st = real.call(d, sql);
    return {
      all: (...p) => { seen.push({ sql, params: p }); return st.all(...p); },
      get: (...p) => { seen.push({ sql, params: p }); return st.get(...p); },
    };
  };
  try { return { out: fn(), seen }; } finally { delete d.prepare; }
}
const candidates = (seen) => seen.filter((s) => /RANDOM\(\)/.test(s.sql));
const planOf = ({ sql, params }) => manager.getDB()
  .prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map((r) => r.detail).join(' | ');

before(async () => {
  testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mstream-mixin-'));
  fs.mkdirSync(path.join(testRoot, 'db'), { recursive: true });
  const folders = {};
  for (const name of ['rig', 'other', 'tiny', 'cap']) {
    fs.mkdirSync(path.join(testRoot, name), { recursive: true });
    folders[name] = { root: path.join(testRoot, name) };
  }
  fs.writeFileSync(path.join(testRoot, 'config.json'), JSON.stringify({
    storage: {
      dbDirectory: path.join(testRoot, 'db'),
      albumArtDirectory: path.join(testRoot, 'art'),
      logsDirectory: path.join(testRoot, 'logs'),
    },
    folders,
    port: 0,
  }, null, 2));

  config = await import('../../src/state/config.js');
  await config.setup(path.join(testRoot, 'config.json'));
  config.program.scanOptions.collectDiscoveryData = true;
  config.program.scanOptions.discoveryModel = 'test-fake';

  manager = await import('../../src/db/manager.js');
  manager.initDB();
  ddb = await import('../../src/db/discovery-db.js');
  ddb.initDiscoveryDb(path.join(testRoot, 'db', 'discovery.db'));
  sim = await import('../../src/db/discovery-similarity.js');
  random = await import('../../src/api/random.js');

  const d = manager.getDB();
  for (const r of d.prepare('SELECT id, name FROM libraries').all()) { lib[r.name] = r.id; }
  d.exec('BEGIN');
  const ins = d.prepare(`INSERT INTO tracks (filepath, library_id, title, bpm, audio_hash, format, duration, created_at)
                         VALUES (?, ?, ?, ?, ?, 'mp3', 200, ?)`);
  for (const [title, libName, created, bpm] of TRACKS) {
    ids[title] = Number(ins.run(`${title.toLowerCase()}.mp3`, lib[libName], title, bpm, hashOf(title), created).lastInsertRowid);
  }
  const user = d.prepare("INSERT INTO users (username, password, salt) VALUES (?, 'x', 'y')");
  const djId = Number(user.run('dj').lastInsertRowid);
  const newbieId = Number(user.run('newbie').lastInsertRowid);
  const played = d.prepare('INSERT INTO user_metadata (user_id, track_hash, play_count, rating) VALUES (?, ?, ?, ?)');
  played.run(djId, hashOf('F1'), 9, null);
  played.run(djId, hashOf('F2'), 7, null);
  played.run(djId, hashOf('F3'), 5, null);
  played.run(djId, hashOf('X1'), 50, null);
  // Rated, never played: no place in the pool.
  played.run(djId, hashOf('R1'), 0, 8);
  played.run(djId, hashOf('O1'), 0, 8);
  played.run(djId, hashOf('S'), 0, 8);
  // cap: C001 played 110 times down to C110 once, and five hashes that no
  // track carries any more, played more than anything.
  for (let i = 1; i <= 110; i++) { played.run(djId, hashOf(`C${String(i).padStart(3, '0')}`), 111 - i, null); }
  for (let i = 1; i <= 5; i++) { played.run(djId, `gone-${i}`, 999, null); }
  d.exec('COMMIT');

  const scoped = (...names) => ({ vpaths: names, libraryIds: names.map((n) => lib[n]) });
  keyUser = scoped('rig');
  dj = { ...scoped('rig'), id: djId, username: 'dj' };
  newbie = { ...scoped('rig'), id: newbieId, username: 'newbie' };
  everywhere = { ...scoped('rig', 'other', 'tiny', 'cap'), id: djId, username: 'dj' };
  tinyUser = { ...scoped('tiny'), id: djId, username: 'dj' };
  capUser = { ...scoped('cap'), id: djId, username: 'dj' };

  for (const [title, , , , vec] of TRACKS) {
    if (!vec) { continue; }
    ddb.upsertDiscoveryTrack({
      audioHash: hashOf(title), artist: 'A', title, duration: 200,
      modelId: 'test-fake', modelVersion: '1', embedding: blob(vec),
    });
  }
  ddb.publishIndexEpoch();
  sim.invalidate();
});

afterEach(() => { random.setMixRngForTests(null); });

after(() => {
  try { manager.close(); } catch (_e) { /* closed */ }
  try { ddb.closeDiscoveryDb(); } catch (_e) { /* closed */ }
  try { fs.rmSync(testRoot, { recursive: true, force: true }); } catch (_e) { /* win locks */ }
  setImmediate(() => process.exit(0));
});

// ── the weights and the roll ────────────────────────────────────────────────

describe('mixWeights', () => {
  const w = (body, user = dj) => random.mixWeights({ user }, body);

  test('M1: off when absent or zero; clamped; four decimals', () => {
    assert.equal(w({}), null);
    assert.equal(w({ mixFrequentlyPlayed: 0, mixRecentlyAdded: 0 }), null);
    assert.equal(w({ mixFrequentlyPlayed: 'lots' }), null, 'not a number: off');
    assert.deepEqual(w({ mixFrequentlyPlayed: 0.25 }), { frequentlyPlayed: 0.25, recentlyAdded: 0 });
    assert.deepEqual(w({ mixRecentlyAdded: 0.123456 }), { frequentlyPlayed: 0, recentlyAdded: 0.1235 });
    assert.deepEqual(w({ mixFrequentlyPlayed: 7, mixRecentlyAdded: -3 }), { frequentlyPlayed: 1, recentlyAdded: 0 });
  });

  test('M2: weights over 1 in total are scaled to share every slot', () => {
    assert.deepEqual(w({ mixFrequentlyPlayed: 0.6, mixRecentlyAdded: 0.4 }), { frequentlyPlayed: 0.6, recentlyAdded: 0.4 });
    assert.deepEqual(w({ mixFrequentlyPlayed: 1, mixRecentlyAdded: 1 }), { frequentlyPlayed: 0.5, recentlyAdded: 0.5 });
    assert.deepEqual(w({ mixFrequentlyPlayed: 0.9, mixRecentlyAdded: 0.3 }), { frequentlyPlayed: 0.75, recentlyAdded: 0.25 });
  });

  test('M3: play counts are per-user — no user id, no frequently-played share', () => {
    assert.deepEqual(w({ mixFrequentlyPlayed: 1 }, keyUser), { frequentlyPlayed: 0, recentlyAdded: 0 });
    // …and it takes no slot away from the other pool.
    assert.deepEqual(w({ mixFrequentlyPlayed: 1, mixRecentlyAdded: 0.8 }, keyUser), { frequentlyPlayed: 0, recentlyAdded: 0.8 });
  });
});

describe('mixSlots', () => {
  test('M4: one roll per slot — frequently played, then recently added, then plain', () => {
    const us = [0, 0.2499, 0.25, 0.5999, 0.6, 0.99];
    const slots = random.mixSlots(6, { frequentlyPlayed: 0.25, recentlyAdded: 0.35 }, () => us.shift());
    assert.deepEqual(slots, ['frequentlyPlayed', 'frequentlyPlayed', 'recentlyAdded', 'recentlyAdded', null, null]);
    assert.deepEqual(random.mixSlots(3, { frequentlyPlayed: 0, recentlyAdded: 0 }, () => 0), [null, null, null]);
    assert.deepEqual(random.mixSlots(2, { frequentlyPlayed: 0.5, recentlyAdded: 0.5 }, () => 0.999999), ['recentlyAdded', 'recentlyAdded']);
  });

  test('the constants', () => {
    assert.equal(random.MIX_FREQUENT_POOL, 100);
    assert.equal(random.MIX_RECENT_DAYS, 30);
    assert.deepEqual(random.MIX_SOURCES, ['frequentlyPlayed', 'recentlyAdded']);
    assert.equal(random.AUTO_DJ_GENERATION, 2);
  });
});

// ── off, and a plain slot ───────────────────────────────────────────────────

describe('without a mix-in', () => {
  test('M5: no keys, or zero weights — no echo, no mx, the SQL as it was', () => {
    for (const body of [{}, { mixFrequentlyPlayed: 0, mixRecentlyAdded: 0 }]) {
      const { out, seen } = capture(() => pick(body));
      assert.ok(!('mixIn' in out));
      assert.equal(seen.filter((s) => /user_metadata um INDEXED|MAX\(t\.created_at\)/.test(s.sql)).length, 0, 'no pool was resolved');
      const [s] = candidates(seen);
      assert.match(s.sql, /^SELECT t\.id, t\.bpm, t\.musical_key FROM tracks t /);
      assert.match(s.sql, /ORDER BY RANDOM\(\) LIMIT 50$/);
    }
  });

  test('M6: a slot that rolled plain is byte-identical to the request without the keys', () => {
    const shapes = [
      {},
      { bpmRanges: [{ min: 110, max: 130 }], musicalKeys: ['8A'], ignoreArtists: ['Nobody At All'] },
      { lessLike: [pathOf('S')], minRating: 2 },
    ];
    for (const shape of shapes) {
      const plain = candidates(capture(() => pick(shape)).seen);
      roll(0.99);
      const { out, seen } = capture(() => pick({ ...shape, mixFrequentlyPlayed: 0.5, mixRecentlyAdded: 0.4 }));
      const mixed = candidates(seen);
      assert.deepEqual(mixed.map((s) => s.sql), plain.map((s) => s.sql));
      assert.deepEqual(mixed.map((s) => s.params), plain.map((s) => s.params));
      assert.equal(seen.filter((s) => /user_metadata um INDEXED|MAX\(t\.created_at\)/.test(s.sql)).length, 0, 'no pool was resolved for a plain roll');
      assert.deepEqual(out.mixIn, { frequentlyPlayed: 0.5, recentlyAdded: 0.4, sources: [null] });
    }
  });
});

// ── recently added ──────────────────────────────────────────────────────────

describe('mixRecentlyAdded', () => {
  test('M7: every steered slot takes a song from the window — the cutoff second in, one second older out', () => {
    for (let i = 0; i < 10; i++) {
      const out = pick({ mixRecentlyAdded: 1, limit: 4 });
      assert.deepEqual(titles(out).sort(), RECENT);
      assert.deepEqual(out.mixIn, { frequentlyPlayed: 0, recentlyAdded: 1, sources: Array(4).fill('recentlyAdded') });
    }
    const all = pick({ mixRecentlyAdded: 1, limit: 25 });
    assert.equal(all.songs.length, RIG.length);
    assert.deepEqual(titles(all).slice(0, 4).sort(), RECENT, 'the pool leads the batch');
    assert.deepEqual(all.mixIn.sources, titles(all).map((t) => (RECENT.includes(t) ? 'recentlyAdded' : null)));
    assert.ok(titles(all).indexOf('E1') >= 4, 'E1 is one second outside the window');
  });

  test('M8: the SQL — the mx column, its cutoff, ORDER BY mx, RANDOM(); a plain tracks scan', () => {
    const { seen } = capture(() => pick({ mixRecentlyAdded: 1 }));
    const [s] = candidates(seen);
    assert.match(s.sql, /^SELECT t\.id, t\.bpm, t\.musical_key, CASE WHEN t\.created_at >= \? THEN 0 ELSE 1 END AS mx FROM tracks t /);
    assert.match(s.sql, /ORDER BY mx, RANDOM\(\) LIMIT 50$/);
    assert.equal(s.params[0], CUTOFF);
    const plan = planOf(s);
    assert.match(plan, /^(SCAN|SEARCH) t\b/, plan);
    assert.doesNotMatch(plan, /SUBQUERY/, plan);
  });

  test('M9: the window hangs off the newest song IN SCOPE', () => {
    // dj sees rig only: other\'s December song does not move the cutoff.
    const scoped = capture(() => pick({ mixRecentlyAdded: 1 })).seen.find((s) => /MAX\(t\.created_at\)/.test(s.sql));
    assert.match(scoped.sql, /WHERE t\.library_id IN \(\?\)/);
    // Over every library the newest is X1, and the pool is X1 alone.
    const { out, seen } = capture(() => pick({ mixRecentlyAdded: 1, limit: 3 }, everywhere));
    assert.equal(titles(out)[0], 'X1');
    assert.deepEqual(out.mixIn.sources, ['recentlyAdded', null, null]);
    const newest = seen.find((s) => /MAX\(t\.created_at\)/.test(s.sql));
    assert.doesNotMatch(newest.sql, /WHERE/, 'every library in scope: no library clause');
    assert.match(planOf(newest), /idx_tracks_created_at/, 'one probe of the created_at index');
    assert.equal(candidates(seen)[0].params[0], '2026-11-01 00:00:00');
    // Leaving `other` out by name moves the window back to cap / tiny / rig\'s newest.
    const without = pick({ mixRecentlyAdded: 1, limit: 4, ignoreVPaths: ['other', 'cap', 'tiny'] }, everywhere);
    assert.deepEqual(titles(without).sort(), RECENT);
  });

  test('M10: a pool of its own songs just served steers nothing — the cooldown outranks it', () => {
    const cooled = RECENT.map((t) => ids[t]);
    for (let i = 0; i < 10; i++) {
      const one = pick({ mixRecentlyAdded: 1, ignoreList: cooled });
      assert.ok(!RECENT.includes(titles(one)[0]), `a fresh song, not ${titles(one)[0]}`);
      assert.deepEqual(one.mixIn.sources, [null]);
    }
    // A whole batch: every fresh song first, then the pool as the repeats
    // they are, oldest first.
    const all = pick({ mixRecentlyAdded: 1, ignoreList: cooled, limit: 25 });
    assert.deepEqual(titles(all).slice(-4), RECENT);
    // Two of the four cooled: the other two still lead.
    const half = pick({ mixRecentlyAdded: 1, ignoreList: [ids.R1, ids.R2], limit: 3 });
    assert.deepEqual(titles(half).slice(0, 2).sort(), ['R3', 'R4']);
    assert.deepEqual(half.mixIn.sources, ['recentlyAdded', 'recentlyAdded', null]);
  });
});

// ── frequently played ───────────────────────────────────────────────────────

describe('mixFrequentlyPlayed', () => {
  test('M11: every steered slot takes one of the caller\'s most played songs in scope', () => {
    for (let i = 0; i < 10; i++) {
      const out = pick({ mixFrequentlyPlayed: 1, limit: 3 });
      assert.deepEqual(titles(out).sort(), FREQUENT);
      assert.deepEqual(out.mixIn, { frequentlyPlayed: 1, recentlyAdded: 0, sources: Array(3).fill('frequentlyPlayed') });
    }
  });

  test('M12: the pool query walks the play-count index, and the candidates bind its hashes', () => {
    const { seen } = capture(() => pick({ mixFrequentlyPlayed: 1 }));
    const pool = seen.find((s) => /user_metadata um INDEXED BY idx_user_metadata_user_playcount/.test(s.sql));
    assert.ok(pool, 'the pool query ran');
    assert.deepEqual(pool.params, [dj.id, lib.rig, lib.rig]);
    const poolPlan = planOf(pool);
    assert.match(poolPlan, /SEARCH um USING INDEX idx_user_metadata_user_playcount/, poolPlan);
    assert.doesNotMatch(poolPlan, /TEMP B-TREE/, `walked in index order, no sort: ${poolPlan}`);
    const [s] = candidates(seen);
    assert.match(s.sql, /^SELECT t\.id, t\.bpm, t\.musical_key, CASE WHEN COALESCE\(t\.audio_hash, t\.file_hash\) IN \(SELECT value FROM json_each\(\?\)\) THEN 0 ELSE 1 END AS mx FROM tracks t /);
    assert.match(s.sql, /ORDER BY mx, RANDOM\(\) LIMIT 50$/);
    // Most played first; X1 (another library) and the rated-only rows are not in it.
    assert.deepEqual(JSON.parse(s.params[0]), FREQUENT.map(hashOf));
    const plan = planOf(s);
    assert.match(plan, /LIST SUBQUERY/, plan);
    assert.doesNotMatch(plan, /CORRELATED/, plan);
  });

  test('M13: the pool is the top MIX_FREQUENT_POOL — hashes no track carries take no place', () => {
    const top = (n) => Array.from({ length: n }, (_, i) => hashOf(`C${String(i + 1).padStart(3, '0')}`));
    const inCap = capture(() => pick({ mixFrequentlyPlayed: 1 }, capUser)).seen;
    assert.deepEqual(JSON.parse(candidates(inCap)[0].params[0]), top(100));
    // Every library: no library clause, and X1 (50 plays) is in — between
    // C061 (50 plays, the older row) and C062 — so the hundredth is C099.
    const all = capture(() => pick({ mixFrequentlyPlayed: 1 }, everywhere)).seen;
    const pool = all.find((s) => /user_metadata um INDEXED/.test(s.sql));
    assert.deepEqual(pool.params, [dj.id]);
    const hashes = JSON.parse(candidates(all)[0].params[0]);
    assert.equal(hashes.length, 100);
    assert.deepEqual(new Set(hashes), new Set([...top(99), hashOf('X1')]));
    // Two batches of 25 never leave the pool.
    const first = pick({ mixFrequentlyPlayed: 1, limit: 25 }, capUser);
    const second = pick({ mixFrequentlyPlayed: 1, limit: 25, ignoreList: first.ignoreList }, capUser);
    const served = [...titles(first), ...titles(second)];
    assert.equal(new Set(served).size, 50);
    for (const t of served) { assert.ok(Number(t.slice(1)) <= 100, `${t} is outside the top hundred`); }
  });

  test('M14: no user id, or nothing played — plain picks, and no pool query without an id', () => {
    const { out, seen } = capture(() => pick({ mixFrequentlyPlayed: 1, limit: 3 }, keyUser));
    assert.deepEqual(out.mixIn, { frequentlyPlayed: 0, recentlyAdded: 0, sources: [null, null, null] });
    assert.equal(seen.filter((s) => /user_metadata um INDEXED/.test(s.sql)).length, 0);
    assert.doesNotMatch(candidates(seen)[0].sql, / AS mx /);

    // newbie rolls the slots and finds an empty pool: plain picks, one query.
    const fresh = capture(() => pick({ mixFrequentlyPlayed: 1, limit: 3 }, newbie));
    assert.deepEqual(fresh.out.mixIn, { frequentlyPlayed: 1, recentlyAdded: 0, sources: [null, null, null] });
    assert.equal(candidates(fresh.seen).length, 1);
    assert.doesNotMatch(candidates(fresh.seen)[0].sql, / AS mx /);
  });
});

// ── the weakest term ────────────────────────────────────────────────────────

describe('a mix-in ranks below everything else', () => {
  test('M15: the BPM step and tier come first — a pool song leads only its own tier', () => {
    // The tight step holds the six in-range songs: R1 is the pool's only one.
    for (let i = 0; i < 5; i++) {
      const out = pick({ mixRecentlyAdded: 1, bpmRanges: [{ min: 110, max: 130 }], limit: 25 });
      assert.deepEqual(titles(out).sort(), [...IN_RANGE].sort());
      assert.equal(titles(out)[0], 'R1');
      assert.deepEqual(out.mixIn.sources, ['recentlyAdded', null, null, null, null, null]);
    }
    // No song in range: the unrestricted step, untagged songs (tier 1) before
    // wrong-tempo ones (tier 2), and the pool first inside each.
    const none = pick({ mixRecentlyAdded: 1, bpmRanges: [{ min: 200, max: 210 }], limit: 25 });
    const got = titles(none);
    assert.equal(got.length, RIG.length);
    assert.deepEqual(got.slice(0, 2).sort(), ['R3', 'R4']);
    assert.deepEqual(got.slice(0, UNTAGGED.length).sort(), [...UNTAGGED].sort());
    assert.deepEqual(got.slice(UNTAGGED.length, UNTAGGED.length + 2).sort(), ['R1', 'R2']);
  });

  test('M16: the waterfall SQL — tier, then mx, then RANDOM()', () => {
    const { seen } = capture(() => pick({ mixRecentlyAdded: 1, bpmRanges: [{ min: 110, max: 130 }], musicalKeys: ['8A'] }));
    for (const s of candidates(seen)) {
      assert.match(s.sql, / AS mx FROM tracks t /);
      assert.match(s.sql, /ORDER BY CASE[\s\S]+END, mx, RANDOM\(\) LIMIT 50$/);
      assert.equal(s.params[0], CUTOFF);
    }
  });

  test('M17: not like a skip comes first — and ll, mx, the user id bind in that order', () => {
    // S was skipped: S and R3 (the same vector) are like it.
    const { out, seen } = capture(() => pick({ mixRecentlyAdded: 1, lessLike: [pathOf('S')], limit: 25 }));
    const got = titles(out);
    assert.equal(got.length, RIG.length);
    assert.deepEqual(got.slice(0, 3).sort(), ['R1', 'R2', 'R4'], 'the clean pool songs lead');
    assert.deepEqual(got.slice(-2), ['R3', 'S'], 'like-a-skip songs last, the pool\'s first among them');
    assert.deepEqual(out.lessLike.avoided, got.map((t) => t === 'R3' || t === 'S'));
    assert.deepEqual(out.mixIn.sources, got.map((t) => (RECENT.includes(t) ? 'recentlyAdded' : null)));
    const [s] = candidates(seen);
    assert.match(s.sql, / END AS ll, CASE WHEN t\.created_at >= \? THEN 0 ELSE 1 END AS mx FROM tracks t /);
    assert.match(s.sql, /ORDER BY ll, mx, RANDOM\(\) LIMIT 50$/);

    // With the rating join, whose user id is the next placeholder.
    const rated = capture(() => pick({ mixRecentlyAdded: 1, lessLike: [pathOf('S')], minRating: 2, limit: 25 }));
    assert.deepEqual(titles(rated.out), ['R1', 'O1', 'S']);
    const [r] = candidates(rated.seen);
    assert.deepEqual(new Set(JSON.parse(r.params[0])), new Set(['S', 'R3'].map(hashOf)));
    assert.equal(r.params[1], CUTOFF);
    assert.equal(r.params[2], dj.id);
  });

  test('M18: nothing in scope is the same 400, mix-in or not', () => {
    for (const mix of [{}, { mixRecentlyAdded: 1 }, { mixFrequentlyPlayed: 1, mixRecentlyAdded: 1 }]) {
      assert.throws(() => pick({ ...mix, genres: ['No Such Genre'] }), (err) => {
        assert.equal(err.status, 400);
        assert.equal(err.message, 'No songs that match criteria');
        return true;
      });
    }
  });
});

// ── a mixed batch ───────────────────────────────────────────────────────────

describe('a mixed batch', () => {
  const body = { mixFrequentlyPlayed: 0.3, mixRecentlyAdded: 0.3 };

  test('M19: slot order, one pick per group, the cooldown advanced in serving order', () => {
    roll(0.9, 0.1, 0.5, 0.9, 0.2);   // plain, frequent, recent, plain, frequent
    const sent = [ids.O9, ids.O10];
    const { out, seen } = capture(() => pick({ ...body, limit: 5, ignoreList: sent }));
    const got = titles(out);
    assert.equal(new Set(got).size, 5, `five different songs: ${got.join(' ')}`);
    assert.ok(FREQUENT.includes(got[1]) && FREQUENT.includes(got[4]), got.join(' '));
    assert.ok(RECENT.includes(got[2]), got.join(' '));
    assert.ok(!['O9', 'O10'].includes(got[0]) && !['O9', 'O10'].includes(got[3]), 'the plain slots honour the cooldown');
    assert.deepEqual(out.mixIn, {
      frequentlyPlayed: 0.3, recentlyAdded: 0.3,
      sources: [null, 'frequentlyPlayed', 'recentlyAdded', null, 'frequentlyPlayed'],
    });
    assert.deepEqual(out.ignoreList, [...sent, ...got.map((t) => ids[t])]);
    // Three candidate queries: the frequent slots, the recent slot, the plain slots.
    const steps = candidates(seen);
    assert.equal(steps.length, 3);
    assert.match(steps[0].sql, /json_each\(\?\)\) THEN 0 ELSE 1 END AS mx /);
    assert.match(steps[1].sql, /t\.created_at >= \? THEN 0 ELSE 1 END AS mx /);
    assert.doesNotMatch(steps[2].sql, / AS mx /);
  });

  test('M20: a batch never holds a song twice, however small the scope', () => {
    // tiny: T1 is the pool, T2 and T3 the rest. Four slots, three songs.
    for (let i = 0; i < 10; i++) {
      roll(0.9, 0.4, 0.9, 0.9);        // plain, recent, plain, plain
      const out = pick({ ...body, limit: 4 }, tinyUser);
      assert.deepEqual(titles(out).sort(), ['T1', 'T2', 'T3']);
      assert.equal(titles(out)[1], 'T1', 'the steered slot keeps its place');
      assert.deepEqual(out.mixIn.sources, [null, 'recentlyAdded', null]);
      assert.deepEqual([...out.ignoreList].sort(), [ids.T1, ids.T2, ids.T3].sort());
    }
    // T1 just served: the steered slot takes a fresh song instead, and T1
    // comes back last, as the repeat it is.
    roll(0.4, 0.9, 0.9, 0.9);
    const out = pick({ ...body, limit: 4, ignoreList: [ids.T1] }, tinyUser);
    assert.deepEqual(titles(out).sort(), ['T1', 'T2', 'T3']);
    assert.equal(titles(out)[2], 'T1');
    assert.deepEqual(out.mixIn.sources, [null, null, null]);
  });

  test('M21: the sonic echo stays aligned with songs across the picks', () => {
    // Seeded from S at .5: the pool is R3 (1), R4 (.7), O1 (.6).
    const cos = { R3: 1, R4: 0.7, O1: 0.6 };
    for (let i = 0; i < 5; i++) {
      roll(0.9, 0.4, 0.9);             // plain, recent, plain
      const out = pick({ mixRecentlyAdded: 0.5, similarTo: [pathOf('S')], minSimilarity: 0.5, limit: 3 });
      const got = titles(out);
      assert.deepEqual([...got].sort(), ['O1', 'R3', 'R4']);
      assert.ok(['R3', 'R4'].includes(got[1]), 'the steered slot took a pool song');
      assert.equal(out.sonic.poolSize, 3);
      got.forEach((t, k) => assert.ok(Math.abs(out.sonic.similarities[k] - cos[t]) < 0.001, `${t}: ${out.sonic.similarities[k]}`));
      assert.equal(out.sonic.similarity, out.sonic.similarities[0]);
      assert.deepEqual(out.mixIn.sources, [null, 'recentlyAdded', null]);
    }
  });

  test('M23: the sonic pool is the hard word — a mix-in with nothing in range steers nothing', () => {
    // dj's most played songs (F1..F3) have no place in the pool seeded from
    // S: every slot is steered toward them, and every pick stays in range.
    for (let i = 0; i < 5; i++) {
      const out = pick({ mixFrequentlyPlayed: 1, similarTo: [pathOf('S')], minSimilarity: 0.5, limit: 3 });
      assert.deepEqual(titles(out).sort(), ['O1', 'R3', 'R4']);
      assert.deepEqual(out.mixIn, { frequentlyPlayed: 1, recentlyAdded: 0, sources: [null, null, null] });
      assert.equal(out.sonic.poolSize, 3);
    }
    // Tighter than any recent song but one: that one leads, the rest of the
    // range follows, and nothing outside it is ever served for the mix-in.
    const tight = pick({ mixRecentlyAdded: 1, similarTo: [pathOf('S')], minSimilarity: 0.65, limit: 25 });
    assert.deepEqual(titles(tight).sort(), ['R3', 'R4']);
    // A range nothing is in: the sonic 400, exactly as without the mix-in —
    // a weight never widens the range to find one of its songs.
    for (const mix of [{}, { mixFrequentlyPlayed: 1, mixRecentlyAdded: 1 }]) {
      assert.throws(() => pick({ ...mix, similarTo: [pathOf('O1')], minSimilarity: 0.995 }), (err) => {
        assert.equal(err.status, 400);
        assert.equal(err.message, 'No songs within the similarity range match criteria');
        return true;
      });
    }
  });
});

// ── the real roll ───────────────────────────────────────────────────────────

describe('the weight is the share of steered picks', () => {
  test('M22: at 0.5 about half the slots are steered (and never any at 0)', () => {
    let steered = 0;
    let fromPool = 0;
    const n = 400;
    for (let i = 0; i < n; i++) {
      const out = pick({ mixRecentlyAdded: 0.5 });
      if (out.mixIn.sources[0] === 'recentlyAdded') { steered++; }
      if (RECENT.includes(titles(out)[0])) { fromPool++; }
    }
    // Binomial(400, .5): sd 10 — the bounds are six of them out.
    assert.ok(steered > 140 && steered < 260, `steered ${steered} of ${n}`);
    // A plain slot lands in the pool 4 times in 25 by chance.
    assert.ok(fromPool >= steered, `from the pool ${fromPool}, steered ${steered}`);
    assert.ok(fromPool < 300, `from the pool ${fromPool} of ${n}`);
  });
});
