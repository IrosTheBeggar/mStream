/**
 * Discovery-over-federation, peer side (phase 1):
 * POST /api/v1/federation/discovery/similar + the /federation/health
 * discovery capability block (src/api/federation-discovery.js).
 *
 * Strategy (the discovery-similarity playbook): boot a real server with
 * federation enabled and discovery ON under the 'test-fake' model, two
 * libraries — 'shared' (granted to the federation key) and the fixture
 * 'testlib' (NOT granted) — then seed discovery.db with handcrafted 4-d
 * unit vectors keyed to real scanned tracks so every cosine is exact.
 *
 * The scoping assertion is the sharp one: the single highest-cosine vector
 * in the whole index belongs to the UNGRANTED library and must never
 * appear in the key's results, while an admin JWT (whose vpaths span both
 * libraries) sees it at rank 1 through the very same route.
 *
 * A second server (federation on, discovery off) pins the gating: health
 * advertises discovery:null and the similar route is 403.
 */

import { describe, before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { startServer } from '../helpers/server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const FFMPEG = process.platform === 'win32'
  ? path.join(REPO_ROOT, 'bin', 'ffmpeg', 'ffmpeg.exe')
  : path.join(REPO_ROOT, 'bin', 'ffmpeg', 'ffmpeg');

const ADMIN = { username: 'admin', password: 'pw-admin' };

// ── handcrafted vector space (4-d, unit vectors) ────────────────────────────
const vec = (...xs) => {
  const v = new Float32Array(xs);
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  return v.map((x) => x / n);
};
const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
const blob = (v) => Buffer.from(v.buffer, v.byteOffset, v.byteLength);
const b64 = (v) => blob(v).toString('base64');

const Q = vec(1, 0, 0, 0);                    // the peer's query vector
const V = {
  ungranted: vec(0.98, 0.199, 0, 0),          // testlib — Be Somebody   cos ≈ 0.98 (index top!)
  alpha: vec(0.9, 0.436, 0, 0),               // shared  — Alpha Song    cos ≈ 0.9
  beta: vec(0.6, 0.8, 0, 0),                  // shared  — Beta Song     cos = 0.6
};

let server;      // federation + discovery on, seeded
let offServer;   // federation on, discovery off
let sharedDir;
let fedKey;      // granted ['shared'] on `server`
let offKey;      // any key on `offServer`
let adminToken;

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const p = spawn(FFMPEG, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    p.stderr.on('data', (d) => { stderr += d.toString(); });
    p.on('error', reject);
    p.on('close', (code) => code === 0 ? resolve() : reject(new Error(`ffmpeg ${code}: ${stderr.slice(-200)}`)));
  });
}

// `cover`: an lavfi colour to embed as the file's front cover (an APIC
// picture muxed with the attached_pic disposition — the scanner caches it
// under album-art/ and names it on the track), or none.
async function makeTrack(dir, file, freq, artist, title, { cover } = {}) {
  const art = cover
    ? ['-f', 'lavfi', '-i', `color=color=${cover}:size=64x64:duration=0.1`]
    : [];
  const maps = cover
    ? ['-map', '0:a', '-map', '1:v', '-frames:v', '1', '-c:v', 'mjpeg', '-disposition:v:0', 'attached_pic', '-id3v2_version', '3']
    : [];
  await runFfmpeg([
    '-nostdin', '-y', '-loglevel', 'error',
    '-f', 'lavfi', '-i', `sine=frequency=${freq}:duration=2`,
    ...art, ...maps,
    '-metadata', `artist=${artist}`, '-metadata', `title=${title}`, '-metadata', `album=${artist} Album`,
    '-ac', '1', path.join(dir, file),
  ]);
}

async function loginAdmin(srv) {
  const r = await fetch(`${srv.baseUrl}/api/v1/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(ADMIN),
  });
  return (await r.json()).token;
}

async function mintKey(srv, token, vpaths) {
  const r = await fetch(`${srv.baseUrl}/api/v1/admin/federation/keys`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-access-token': token },
    body: JSON.stringify({ name: 'Peer', vpaths }),
  });
  assert.equal(r.status, 200);
  const { key } = await r.json();
  assert.match(key, /^fedk_/);
  return key;
}

const fedHeaders = (key) => ({ 'x-federation-key': key, 'Content-Type': 'application/json' });

async function similar(srv, headers, body) {
  const r = await fetch(`${srv.baseUrl}/api/v1/federation/discovery/similar`, {
    method: 'POST', headers, body: JSON.stringify(body),
  });
  return { status: r.status, body: await r.json().catch(() => null) };
}

describe('federation discovery similar (peer side)', () => {
  before(async () => {
    sharedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mstream-feddisc-'));
    await makeTrack(sharedDir, 'alpha.mp3', 440, 'Ana', 'Alpha Song', { cover: 'red' });
    await makeTrack(sharedDir, 'beta.mp3', 880, 'Ben', 'Beta Song');

    [server, offServer] = await Promise.all([
      startServer({
        dlnaMode: 'disabled',
        extraConfig: {
          federation: { enabled: true },
          scanOptions: { collectDiscoveryData: true, discoveryModel: 'test-fake' },
        },
        extraFolders: { shared: sharedDir },
        users: [{ ...ADMIN, admin: true, vpaths: ['testlib', 'shared'] }],
      }),
      startServer({
        dlnaMode: 'disabled',
        // Must WAIT for this peer's own scan: the last assertion below asks it
        // for a plain random-songs pick and expects 200, which needs its
        // library populated. It previously passed without waiting only by
        // accident — the sibling boot above sat out its 3s bootScanDelay, and
        // that pause happened to be long enough for this server's unwaited
        // scan to finish too. That is a timing coincidence, not a guarantee,
        // and it would not survive a loaded CI runner either.
        extraConfig: { federation: { enabled: true } },
        users: [{ ...ADMIN, admin: true, vpaths: ['testlib'] }],
      }),
    ]);

    adminToken = await loginAdmin(server);
    fedKey = await mintKey(server, adminToken, ['shared']);
    offKey = await mintKey(offServer, await loginAdmin(offServer), ['testlib']);

    // Seed discovery.db with the crafted vectors, keyed to real scanned rows.
    const mdb = new DatabaseSync(path.join(server.tmpDir, 'db', 'mstream.db'), { readOnly: true });
    const trackByTitle = (title) => mdb.prepare(`
      SELECT COALESCE(t.audio_hash, t.file_hash) AS hash, a.name AS artist, t.duration
      FROM tracks t LEFT JOIN artists a ON a.id = t.artist_id WHERE t.title = ?
    `).get(title);
    const rowsToSeed = [
      ['Be Somebody', V.ungranted, null, null],
      ['Alpha Song', V.alpha, 'mbid-alpha-123', ['Test---StyleA', 'Test---StyleB']],
      ['Beta Song', V.beta, null, null],
    ];
    const ddb = new DatabaseSync(path.join(server.tmpDir, 'db', 'discovery.db'), { timeout: 5000 });
    try {
      const ins = ddb.prepare(`
        INSERT INTO discovery_tracks
          (audio_hash, updated_at, export_id, recording_mbid, artist, title, duration, model_id, model_version, embedding, genre_tags)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'test-fake', '1', ?, ?)
      `);
      let seq = 0;
      for (const [title, v, mbid, tags] of rowsToSeed) {
        const t = trackByTitle(title);
        assert.ok(t?.hash, `fixture track '${title}' must exist with a hash`);
        ins.run(t.hash, ++seq, `anon:${title.replace(/\s/g, '')}`, mbid, t.artist, title, t.duration ?? 120,
          blob(v), tags ? JSON.stringify(tags) : null);
      }
      ddb.prepare("UPDATE discovery_meta SET value = ? WHERE key = 'row_seq'").run(String(seq));
      ddb.prepare("INSERT OR REPLACE INTO discovery_meta (key, value) VALUES ('embedding_model_version', '1')").run();
    } finally {
      ddb.close();
      mdb.close();
    }
  });

  after(async () => {
    await Promise.all([server?.stop(), offServer?.stop()]);
    fs.rmSync(sharedDir, { recursive: true, force: true });
  });

  test('health advertises the discovery capability block', async () => {
    const r = await fetch(`${server.baseUrl}/api/v1/federation/health`, { headers: fedHeaders(fedKey) });
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.deepEqual(j.libraries, ['shared']);
    assert.deepEqual(j.discovery, { modelId: 'test-fake', modelVersion: '1', dim: 4, analyzedCount: 3 });
    // The Auto DJ picker's generation, read here beside the model id before
    // a peer sends negative seeds (the same fact as features.autoDj).
    assert.equal(j.autoDj, 2);
  });

  test('ranks by exact cosines within the granted library only', async () => {
    const { status, body } = await similar(server, fedHeaders(fedKey), { embedding: b64(Q), modelId: 'test-fake' });
    assert.equal(status, 200);
    assert.deepEqual(body.model, { id: 'test-fake', version: '1' });
    assert.ok(!body.modelMismatch);

    const titles = body.results.map((r) => r.title);
    assert.deepEqual(titles, ['Alpha Song', 'Beta Song'], 'granted-library tracks in descending cosine order');
    assert.ok(!titles.includes('Be Somebody'), 'the index-topping UNGRANTED track must never appear');

    for (const [i, expected] of [dot(Q, V.alpha), dot(Q, V.beta)].entries()) {
      assert.ok(Math.abs(body.results[i].similarity - expected) < 1e-3,
        `result ${i}: ${body.results[i].similarity} ≈ ${expected}`);
    }
    for (const r of body.results) {
      assert.ok(r.filepath.startsWith('shared/'), `filepath ${r.filepath} stays inside the grant`);
      assert.ok(typeof r.duration === 'number');
    }
    assert.equal(body.results[0].artist, 'Ana');
    assert.equal(body.results[0].recordingMbid, 'mbid-alpha-123');
    assert.deepEqual(body.results[0].genreTags, ['Test---StyleA', 'Test---StyleB']);
    assert.equal(body.results[1].recordingMbid, null);
    assert.equal(body.results[1].genreTags, null);

    // Catalogue fields (discovery.db V3) come from the library row itself:
    // the fixture tags an album per artist and nothing else, so album is
    // set and the other three are explicit nulls, never undefined.
    assert.equal(body.results[0].album, 'Ana Album');
    assert.equal(body.results[1].album, 'Ben Album');
    // The album's own credit (no ALBUMARTIST tag here: the album's primary
    // artist, as /db/albums lists it).
    assert.equal(body.results[0].albumArtist, 'Ana');
    assert.equal(body.results[1].albumArtist, 'Ben');
    for (const r of body.results) {
      assert.equal(r.year, null);
      assert.equal(r.isrc, null);
      assert.equal(r.releaseGroupMbid, null);
    }

    // albumArt: the cover file name this server's browse rows carry as
    // metadata 'album-art' — Alpha has an embedded cover, Beta none.
    assert.match(body.results[0].albumArt, /^[^/\\]+\.(jpe?g|png)$/, 'Alpha\'s cached cover file');
    assert.equal(body.results[1].albumArt, null, 'a track without a cover names none');
  });

  test('albumArt is the file the peer\'s browse rows and /album-art/ serve', async () => {
    const { body } = await similar(server, fedHeaders(fedKey), { embedding: b64(Q), modelId: 'test-fake' });
    const art = body.results[0].albumArt;
    // The same row through the key's own metadata read (a browse route).
    const meta = await fetch(`${server.baseUrl}/api/v1/db/metadata`, {
      method: 'POST', headers: fedHeaders(fedKey), body: JSON.stringify({ filepath: body.results[0].filepath }),
    });
    assert.equal(meta.status, 200);
    assert.equal((await meta.json()).metadata['album-art'], art);
    // And the bytes, as a caller's art proxy fetches them over the bridge.
    const r = await fetch(`${server.baseUrl}/album-art/${encodeURIComponent(art)}`, { headers: { 'x-federation-key': fedKey } });
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type') || '', /^image\//);
    assert.ok((await r.arrayBuffer()).byteLength > 0);
  });

  test('respects limit', async () => {
    const { body } = await similar(server, fedHeaders(fedKey), { embedding: b64(Q), modelId: 'test-fake', limit: 1 });
    assert.deepEqual(body.results.map((r) => r.title), ['Alpha Song']);
  });

  test('normalizes a scaled query vector defensively', async () => {
    const scaled = new Float32Array([7, 0, 0, 0]);   // same direction as Q, magnitude 7
    const { status, body } = await similar(server, fedHeaders(fedKey), { embedding: b64(scaled), modelId: 'test-fake' });
    assert.equal(status, 200);
    assert.ok(Math.abs(body.results[0].similarity - dot(Q, V.alpha)) < 1e-3,
      'similarity is cosine, not a raw dot product against the scaled vector');
  });

  test('model mismatch is a soft 200 answer', async () => {
    const { status, body } = await similar(server, fedHeaders(fedKey), { embedding: b64(Q), modelId: 'some-other-model' });
    assert.equal(status, 200);
    assert.equal(body.modelMismatch, true);
    assert.deepEqual(body.results, []);
    assert.equal(body.model.id, 'test-fake', 'the answer names this server\'s model space');
  });

  test('malformed vectors are 400s', async () => {
    const cases = [
      { embedding: b64(new Float32Array([1, 0, 0])), modelId: 'test-fake' },        // 12 bytes ≠ dim×4
      { embedding: b64(new Float32Array([NaN, 0, 0, 0])), modelId: 'test-fake' },   // non-finite
      { embedding: b64(new Float32Array([0, 0, 0, 0])), modelId: 'test-fake' },     // zero vector
      { embedding: '!!!not-base64!!!', modelId: 'test-fake' },                      // Joi base64
      { embedding: b64(Q) },                                                        // missing modelId
    ];
    for (const body of cases) {
      const r = await similar(server, fedHeaders(fedKey), body);
      assert.equal(r.status, 400, JSON.stringify(body).slice(0, 60));
    }
  });

  test('a regular admin JWT sees its own broader scope through the same route', async () => {
    const { status, body } = await similar(server,
      { 'Content-Type': 'application/json', 'x-access-token': adminToken },
      { embedding: b64(Q), modelId: 'test-fake' });
    assert.equal(status, 200);
    assert.deepEqual(body.results.map((r) => r.title), ['Be Somebody', 'Alpha Song', 'Beta Song'],
      'admin vpaths span both libraries, so the testlib track leads');
  });

  test('a mood filter in the query string: matching songs only, echoed back; a bad one is a 400', async () => {
    const dbPath = path.join(server.tmpDir, 'db', 'mstream.db');
    const write = (sql) => {
      const db = new DatabaseSync(dbPath, { timeout: 5000 });
      try { db.exec(sql); } finally { db.close(); }
    };
    write(`INSERT INTO track_moods (track_id, relaxed, aggressive) SELECT id, 0.9, 0.1 FROM tracks WHERE title = 'Alpha Song';
           INSERT INTO track_moods (track_id, relaxed, aggressive) SELECT id, 0.1, 0.9 FROM tracks WHERE title = 'Beta Song';`);
    const ask = async (query) => {
      const r = await fetch(`${server.baseUrl}/api/v1/federation/discovery/similar${query}`, {
        method: 'POST', headers: fedHeaders(fedKey), body: JSON.stringify({ embedding: b64(Q), modelId: 'test-fake' }),
      });
      return { status: r.status, body: await r.json().catch(() => null) };
    };
    try {
      const relaxed = await ask(`?moods=${encodeURIComponent(JSON.stringify({ energy: 'relaxed' }))}`);
      assert.equal(relaxed.status, 200);
      assert.deepEqual(relaxed.body.results.map((r) => r.title), ['Alpha Song']);
      assert.deepEqual(relaxed.body.moods, { energy: 'relaxed' });
      const plain = await ask('');
      assert.deepEqual(plain.body.results.map((r) => r.title), ['Alpha Song', 'Beta Song']);
      assert.deepEqual(plain.body.moods, {}, 'it says it could filter');
      for (const bad of ['?moods=nope', `?moods=${encodeURIComponent('{"energy":"sleepy"}')}`]) {
        assert.equal((await ask(bad)).status, 400, bad);
      }
    } finally {
      write('DELETE FROM track_moods');
    }
    const none = await ask(`?moods=${encodeURIComponent(JSON.stringify({ energy: 'relaxed' }))}`);
    assert.equal('moods' in none.body, false, 'no scores: no echo, so a caller drops these rows');
    assert.equal(none.body.results.length, 2, 'and nothing was filtered');
  });

  test('discovery-off server: health capability null, similar 403', async () => {
    const health = await fetch(`${offServer.baseUrl}/api/v1/federation/health`, { headers: fedHeaders(offKey) });
    assert.equal(health.status, 200);
    const healthBody = await health.json();
    assert.equal(healthBody.discovery, null);
    assert.equal(healthBody.autoDj, 2, 'a version fact: advertised with discovery off');

    const r = await similar(offServer, fedHeaders(offKey), { embedding: b64(Q), modelId: 'test-fake' });
    assert.equal(r.status, 403);
  });
  // ── The webapp's federated Auto DJ: random-songs + embeddings for a key ──────
  //
  // A federated session asks each peer's picker with a vector seed, and reads
  // the vectors behind anchors that live on that peer. Both routes are now on
  // the key allowlist; these pin that a key sees them scoped to its grants,
  // exactly like every other db read — the ungranted library's track has the
  // highest cosine of all and must never surface.

  describe('federation key: random-songs + embeddings (webapp cross-server Auto DJ)', () => {
    const ALPHA_PATH = 'shared/alpha.mp3';
    const UNGRANTED_PATH = 'testlib/Icarus/Be Somebody/01 - Be Somebody.mp3';

    async function post(srv, headers, route, body) {
      const r = await fetch(`${srv.baseUrl}${route}`, { method: 'POST', headers, body: JSON.stringify(body) });
      return { status: r.status, body: await r.json().catch(() => null) };
    }

    test('a plain pick with a key draws only from the granted library', async () => {
      const seen = new Set();
      for (let i = 0; i < 16; i++) {
        const { status, body } = await post(server, fedHeaders(fedKey), '/api/v1/db/random-songs', {});
        assert.equal(status, 200, JSON.stringify(body));
        seen.add(body.songs[0].metadata.title);
        assert.ok(body.songs[0].filepath.startsWith('shared/'), `pick '${body.songs[0].filepath}' left the granted library`);
      }
      assert.ok(!seen.has('Be Somebody'));
    });

    test('a vector-seeded pick with a key stays inside the grants and reports the cosine', async () => {
      // Q's nearest track overall is Be Somebody (cos ≈ 0.98) in the UNGRANTED
      // library; within `shared` the pool at 0.5 is {Alpha 0.9, Beta 0.6}.
      const seen = new Set();
      for (let i = 0; i < 24; i++) {
        const { status, body } = await post(server, fedHeaders(fedKey), '/api/v1/db/random-songs',
          { similarToVector: b64(Q), similarToModelId: 'test-fake', minSimilarity: 0.5 });
        assert.equal(status, 200, JSON.stringify(body));
        const title = body.songs[0].metadata.title;
        seen.add(title);
        assert.ok(['Alpha Song', 'Beta Song'].includes(title), `'${title}' is outside the key's grants`);
        const expected = title === 'Alpha Song' ? dot(Q, V.alpha) : dot(Q, V.beta);
        assert.ok(Math.abs(body.sonic.similarity - expected) < 1e-3, `cosine ${body.sonic.similarity} for '${title}'`);
      }
      assert.deepEqual([...seen].sort(), ['Alpha Song', 'Beta Song']);
    });

    test('a model mismatch is the same hard 400 a local user gets', async () => {
      const { status, body } = await post(server, fedHeaders(fedKey), '/api/v1/db/random-songs',
        { similarToVector: b64(Q), similarToModelId: 'some-other-model', minSimilarity: 0.5 });
      assert.equal(status, 400);
      assert.match(body.error, /some-other-model/);
    });

    test('a minRating from a key is skipped, not a starved pool or a 500 (a key has no stars)', async () => {
      const { status, body } = await post(server, fedHeaders(fedKey), '/api/v1/db/random-songs', { minRating: 8 });
      assert.equal(status, 200, JSON.stringify(body));
      assert.ok(body.songs[0].filepath.startsWith('shared/'));
    });

    test('embeddings for a granted path come back; an ungranted path is a uniform 404', async () => {
      const ok = await post(server, fedHeaders(fedKey), '/api/v1/discovery/local/embeddings', { filePaths: [ALPHA_PATH] });
      assert.equal(ok.status, 200, JSON.stringify(ok.body));
      assert.deepEqual(ok.body.model, { id: 'test-fake', version: '1' });
      assert.equal(ok.body.dim, 4);
      assert.equal(ok.body.tracks[0].notAnalyzed, false);
      const raw = Buffer.from(ok.body.tracks[0].embedding, 'base64');
      const ab = new ArrayBuffer(raw.length); new Uint8Array(ab).set(raw);
      const v = new Float32Array(ab);
      for (let i = 0; i < 4; i++) { assert.ok(Math.abs(v[i] - V.alpha[i]) < 1e-6); }

      const denied = await post(server, fedHeaders(fedKey), '/api/v1/discovery/local/embeddings', { filePaths: [UNGRANTED_PATH] });
      assert.equal(denied.status, 404);
    });

    test('a discovery-off peer answers 403 to both, so a session can tell "sits out" from "unreachable"', async () => {
      assert.equal((await post(offServer, fedHeaders(offKey), '/api/v1/discovery/local/embeddings', { filePaths: ['testlib/x.mp3'] })).status, 403);
      assert.equal((await post(offServer, fedHeaders(offKey), '/api/v1/db/random-songs',
        { similarToVector: b64(Q), similarToModelId: 'test-fake', minSimilarity: 0.5 })).status, 403);
      // …while a plain pick there still works: the route is allowlisted, only
      // the sonic pool needs discovery.
      assert.equal((await post(offServer, fedHeaders(offKey), '/api/v1/db/random-songs', {})).status, 200);
    });

    // ── "less like this" negatives for a key: the same rules, inside the grants ──

    test('a path negative outside the grants is ignored and counted, never a 404', async () => {
      const { status, body } = await post(server, fedHeaders(fedKey), '/api/v1/db/random-songs',
        { lessLike: [UNGRANTED_PATH], limit: 5 });
      assert.equal(status, 200, JSON.stringify(body));
      assert.deepEqual({ used: body.lessLike.used, ignored: body.lessLike.ignored }, { used: 0, ignored: 1 });
      for (const s of body.songs) { assert.ok(s.filepath.startsWith('shared/'), s.filepath); }
    });

    test('a vector negative steers a key\'s picks: the song near it comes last, flagged', async () => {
      // V.ungranted is .969 from Alpha and .747 from Beta: at T = .8 Alpha is
      // like the skip, Beta is not.
      const { status, body } = await post(server, fedHeaders(fedKey), '/api/v1/db/random-songs',
        { lessLikeVectors: [b64(V.ungranted)], lessLikeModelId: 'test-fake', limit: 5 });
      assert.equal(status, 200, JSON.stringify(body));
      assert.deepEqual(body.songs.map((s) => s.metadata.title), ['Beta Song', 'Alpha Song']);
      assert.deepEqual(body.lessLike.avoided, [false, true]);
      assert.equal(body.lessLike.used, 1);
    });

    test('a granted path negative blocks its neighbours and still plays them', async () => {
      // Alpha is 1.0 from itself and .889 from Beta: both like the skip, both
      // still served.
      const { status, body } = await post(server, fedHeaders(fedKey), '/api/v1/db/random-songs',
        { lessLike: [ALPHA_PATH], limit: 5 });
      assert.equal(status, 200, JSON.stringify(body));
      assert.equal(body.songs.length, 2);
      assert.deepEqual(body.lessLike.avoided, [true, true]);
    });

    test('a discovery-off peer ignores negatives (counted), unlike the positive seed\'s 403', async () => {
      const { status, body } = await post(offServer, fedHeaders(offKey), '/api/v1/db/random-songs',
        { lessLike: ['shared/x.mp3'] });
      assert.equal(status, 200, JSON.stringify(body));
      assert.deepEqual({ used: body.lessLike.used, ignored: body.lessLike.ignored }, { used: 0, ignored: 1 });
    });
  });

});
