/**
 * Auto-DJ mix-ins over HTTP — POST /api/v1/db/random-songs with
 * `mixFrequentlyPlayed` / `mixRecentlyAdded` (src/api/random.js).
 *
 * The ordering rules are pinned at the picker level
 * (test/db/autodj-mix-in.test.mjs); this file covers what only the route
 * can show, on one real server over the scanned fixture library:
 *
 *   - Joi: the two keys take a number 0..1 and nothing else, and the strict
 *     schema still refuses a key it does not know;
 *   - no `mixIn` echo without a weight above 0, an echo whenever one is
 *     sent, with the weights as applied;
 *   - the pools through the Express handler and a real login: the caller's
 *     own play counts (another user's plays steer nothing), and the songs
 *     added last;
 *   - a weight never turns a pick into a 400.
 *
 * created_at and the play counts are written straight into the DB after
 * the scan: Neon and Highway become the two newest songs by months, and
 * ann has played Orbit and Rise.
 */

import { describe, before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startServer } from '../helpers/server.mjs';

const ANN = { username: 'ann', password: 'pw-ann' };   // has a play history
const BO = { username: 'bo', password: 'pw-bo' };      // has played nothing

const ROUTE = '/api/v1/db/random-songs';
const RECENT = ['Highway', 'Neon'];
const PLAYED = ['Orbit', 'Rise'];

let server;
const tokens = {};

async function pick(body, user = 'ann') {
  const r = await fetch(`${server.baseUrl}${ROUTE}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-access-token': tokens[user] },
    body: JSON.stringify(body),
  });
  return { status: r.status, body: await r.json().catch(() => null) };
}
const titles = (body) => body.songs.map((s) => s.metadata.title);

before(async () => {
  server = await startServer({
    dlnaMode: 'disabled',
    users: [
      { ...ANN, admin: true, vpaths: ['testlib'] },
      { ...BO, admin: false, vpaths: ['testlib'] },
    ],
  });
  for (const u of [ANN, BO]) {
    const r = await fetch(`${server.baseUrl}/api/v1/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(u),
    });
    tokens[u.username] = (await r.json()).token;
  }

  const db = new DatabaseSync(path.join(server.tmpDir, 'db', 'mstream.db'), { timeout: 5000 });
  try {
    db.prepare("UPDATE tracks SET created_at = '2026-01-01 00:00:00'").run();
    db.prepare(`UPDATE tracks SET created_at = '2026-06-01 00:00:00' WHERE title IN (${RECENT.map(() => '?').join(',')})`).run(...RECENT);
    const ann = db.prepare('SELECT id FROM users WHERE username = ?').get(ANN.username).id;
    const hash = (title) => db.prepare('SELECT COALESCE(audio_hash, file_hash) AS h FROM tracks WHERE title = ?').get(title).h;
    const played = db.prepare('INSERT INTO user_metadata (user_id, track_hash, play_count) VALUES (?, ?, ?)');
    played.run(ann, hash('Orbit'), 5);
    played.run(ann, hash('Rise'), 3);
  } finally {
    db.close();
  }
});

after(async () => {
  await server?.stop();
});

describe('mix-in validation', () => {
  test('X1: a number from 0 to 1, and nothing else', async () => {
    for (const key of ['mixFrequentlyPlayed', 'mixRecentlyAdded']) {
      for (const bad of [-0.1, 1.01, 'lots', [0.5], { weight: 0.5 }, true, null]) {
        const r = await pick({ [key]: bad });
        assert.equal(r.status, 400, `${key}: ${JSON.stringify(bad)}`);
      }
      for (const good of [0, 0.05, 0.25, 1]) {
        const r = await pick({ [key]: good });
        assert.equal(r.status, 200, `${key}: ${good} — ${JSON.stringify(r.body)}`);
      }
    }
    const unknown = await pick({ mixIn: 0.5 });
    assert.equal(unknown.status, 400);
    assert.equal(unknown.body.error, '"mixIn" is not allowed');
  });

  test('X2: the echo is there exactly when a weight above 0 was sent', async () => {
    for (const body of [{}, { mixFrequentlyPlayed: 0 }, { mixFrequentlyPlayed: 0, mixRecentlyAdded: 0 }]) {
      const r = await pick(body);
      assert.equal(r.status, 200);
      assert.ok(!('mixIn' in r.body), JSON.stringify(body));
    }
    const one = await pick({ mixRecentlyAdded: 0.25 });
    assert.equal(one.body.mixIn.frequentlyPlayed, 0);
    assert.equal(one.body.mixIn.recentlyAdded, 0.25);
    assert.equal(one.body.mixIn.sources.length, one.body.songs.length);
    // Over 1 in total: scaled to share the slots.
    const both = await pick({ mixFrequentlyPlayed: 1, mixRecentlyAdded: 1 });
    assert.equal(both.body.mixIn.frequentlyPlayed, 0.5);
    assert.equal(both.body.mixIn.recentlyAdded, 0.5);
  });
});

describe('mix-in pools over HTTP', () => {
  test('X3: recently added — the newest songs lead every steered batch', async () => {
    for (let i = 0; i < 5; i++) {
      const r = await pick({ mixRecentlyAdded: 1, limit: 2 }, 'bo');
      assert.equal(r.status, 200);
      assert.deepEqual(titles(r.body).sort(), RECENT);
      assert.deepEqual(r.body.mixIn, { frequentlyPlayed: 0, recentlyAdded: 1, sources: ['recentlyAdded', 'recentlyAdded'] });
    }
  });

  test('X4: frequently played — the caller\'s own plays, nobody else\'s', async () => {
    for (let i = 0; i < 5; i++) {
      const r = await pick({ mixFrequentlyPlayed: 1, limit: 2 });
      assert.equal(r.status, 200);
      assert.deepEqual(titles(r.body).sort(), PLAYED);
      assert.deepEqual(r.body.mixIn, { frequentlyPlayed: 1, recentlyAdded: 0, sources: ['frequentlyPlayed', 'frequentlyPlayed'] });
    }
    // bo has played nothing: the slots roll, find no pool, and pick plainly.
    const seen = new Set();
    for (let i = 0; i < 30; i++) {
      const r = await pick({ mixFrequentlyPlayed: 1 }, 'bo');
      assert.equal(r.status, 200);
      assert.deepEqual(r.body.mixIn, { frequentlyPlayed: 1, recentlyAdded: 0, sources: [null] });
      seen.add(titles(r.body)[0]);
    }
    assert.ok(seen.size >= 4, `plain picks range over the library, saw ${[...seen].join(', ')}`);
  });

  test('X5: both at once — every slot is steered, each labelled song is in its pool', async () => {
    for (let i = 0; i < 10; i++) {
      const r = await pick({ mixFrequentlyPlayed: 0.5, mixRecentlyAdded: 0.5, limit: 4 });
      assert.equal(r.status, 200);
      const got = titles(r.body);
      assert.equal(new Set(got).size, 4, `four different songs: ${got.join(', ')}`);
      const { sources } = r.body.mixIn;
      assert.equal(sources.length, 4);
      got.forEach((t, k) => {
        if (sources[k] === 'frequentlyPlayed') { assert.ok(PLAYED.includes(t), `${t} @${k}`); }
        if (sources[k] === 'recentlyAdded') { assert.ok(RECENT.includes(t), `${t} @${k}`); }
      });
      // However the four slots fell between two pools of two, at least two
      // of them found a song of their own pool.
      assert.ok(sources.filter(Boolean).length >= 2, JSON.stringify(sources));
      assert.equal(r.body.ignoreList.length, 4);
      assert.equal(new Set(r.body.ignoreList).size, 4);
    }
  });

  test('X6: a weight never costs a pick — filters still decide, and the cooldown still cycles', async () => {
    // Under a filter the pick is whatever the filter leaves, pool or not.
    const narrow = await pick({ mixRecentlyAdded: 1, mixFrequentlyPlayed: 1, genres: ['Electronic'], limit: 25 });
    assert.equal(narrow.status, 200);
    assert.ok(narrow.body.songs.length > 0);
    // Nothing in scope is the same 400 it always was.
    const none = await pick({ mixRecentlyAdded: 1, genres: ['No Such Genre'] });
    assert.equal(none.status, 400);
    // A session at weight 1: once both pool songs are in the cooldown the
    // DJ plays the rest of the library before either comes back.
    let ignoreList = [];
    const order = [];
    for (let i = 0; i < 9; i++) {
      const r = await pick({ mixRecentlyAdded: 1, ignoreList });
      assert.equal(r.status, 200);
      order.push(titles(r.body)[0]);
      ignoreList = r.body.ignoreList;
    }
    assert.deepEqual(order.slice(0, 2).sort(), RECENT);
    assert.equal(new Set(order).size, 9, `nine picks, nine songs: ${order.join(', ')}`);
  });
});
