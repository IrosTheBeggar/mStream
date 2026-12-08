/**
 * The multiroom HTTP API on a REAL server: everything is asked over
 * /api/v1/multiroom, the way a web page or curl would ask it, and what comes
 * of it is watched from the other end by Sendspin clients that connected
 * through /sendspin on the same port. The server starts the playback engine
 * itself, finds ffmpeg itself, reads its own scanned library and writes its
 * own stats. The unit suites cover each part alone (test/unit/multiroom-
 * control, -feed, -items and -plays); this covers them together, and Phase
 * 1's "done when" list as far as a script can.
 *
 * What these pin:
 *
 *   - while multiroom is off the API answers 403 and the feature flag says
 *     false; while it is on the flag is the API's generation, a request with
 *     no login gets nowhere, and the status route is an admin's
 *   - a queue is filled from library paths: the title, artist, album and
 *     length come from the scanned library, the account that queued a track
 *     is on it, and what cannot be played is left out and named
 *   - a group is its owner's: another account neither sees it nor can touch
 *     it, an admin can do both
 *   - an account makes only so many groups, however fast it asks
 *   - another account's speaker is an admin's to place; its own account can
 *     always take it out again, and is told nothing of who else is in there
 *   - play, over HTTP, reaches two speakers on the same instant, and a client
 *     that waits on the state is told
 *   - pause, play, seek and skip are heard at once, and the state says where
 *     the group is
 *   - what was heard is in the stats of whoever queued it, as completed or
 *     skipped, and counted by the server's own rule
 *   - a client that waits on the state is answered after the poll time when
 *     nothing happens; one more than an account may have waiting waits a
 *     short time instead, and pushes nobody out
 *   - AN ENGINE THAT IS KILLED COMES BACK BY ITSELF with the group paused and
 *     its queue, and play goes on from near where it was; meanwhile a client
 *     that follows the state is told to wait, a second late
 *   - A SOFT REBOOT ends what is playing, and that play is counted all the
 *     same
 *   - on a server with no accounts nobody logs in, every caller is the one
 *     account the server makes up, and its plays count like any other
 *   - no answer names where a file is on disk
 *
 * Runs under this Node, and under bun where installed: the shipped binaries
 * are Bun builds.
 */

import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../helpers/server.mjs';
import { BUN_BIN, noBun } from '../helpers/bun.mjs';
import { encodeTone } from '../helpers/ffmpeg.mjs';
import { connectClient, playerHello, playerState, within } from '../helpers/multiroom-client.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const LEG = { timeout: 600_000 };
// One wait for something that needs the engine or an ffmpeg to start first.
const SLOW = 90_000;
// How long a waiting state request is held on these servers (25 s in production). Longer than
// the two seconds one request too many waits, so that the two can be told apart.
const POLL_MS = 3000;
const CROWDED_POLL_MS = 2000;
const MAX_WAITING_PER_USER = 16;
const MAX_GROUPS_PER_ACCOUNT = 8;
const UNAVAILABLE = 'The multiroom engine is not available right now; try again shortly';
const PCM = { codec: 'pcm', channels: 2, sample_rate: 44100, bit_depth: 16 };
const FLAC = { codec: 'flac', channels: 2, sample_rate: 44100, bit_depth: 16 };

const BOSS = { username: 'boss', password: 'pw-boss', admin: true, vpaths: ['testlib', 'rooms'] };
const PAUL = { username: 'paul', password: 'pw-paul', admin: false, vpaths: ['testlib', 'rooms'] };
const ANNA = { username: 'anna', password: 'pw-anna', admin: false, vpaths: ['testlib', 'rooms'] };

// A long track to pause and seek in, a short one to hear out, and one from
// the library every suite shares.
const LONG = 'rooms/Long Player.mp3';
const SHORT = 'rooms/Short One.mp3';
const TAGGED = 'testlib/Icarus/Be Somebody/01 - Be Somebody.mp3';

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const nowMs = () => Number(process.hrtime.bigint() / 1_000_000n);

async function until(check, what, ms = 30_000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) { return value; }
    if (Date.now() > end) { assert.fail(`still waiting for ${what} after ${ms} ms`); }
    await sleep(25);
  }
}

function scenario(execPath) {
  let dir;
  let server;
  let off;
  let noAccounts;
  let group;
  let ids;
  let pcm;
  let flac;
  const tokens = {};
  const answers = [];   // every body this API sent, for the last test
  const timings = [];
  const notes = [];     // what could only be seen when the timing allowed it
  const open = [];

  /** Ask as an account: resolves with { status, body } (and the answer's `headers`, out of the way of a comparison). */
  const as = (who, srv = () => server) => {
    const send = async (method, url, body, query = '') => {
      const response = await fetch(`${srv().baseUrl}${url}${query}`, {
        method,
        headers: { ...(who === null ? {} : { 'x-access-token': tokens[who.username] }), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await response.text();
      answers.push(text);
      let parsed = null;
      try { parsed = JSON.parse(text); } catch (_err) { /* not JSON: the status says what it was */ }
      return Object.defineProperty({ status: response.status, body: parsed }, 'headers', { value: response.headers, enumerable: false });
    };
    return {
      get: (url, query) => send('GET', url, undefined, query),
      post: (url, body = {}) => send('POST', url, body),
      del: (url) => send('DELETE', url, undefined),
    };
  };
  const history = async (who) => (await as(who).get('/api/v1/stats/history')).body.items;
  const mr = (url) => `/api/v1/multiroom${url}`;
  const theGroup = async (who = PAUL) => (await as(who).get(mr('/state'))).body.state.groups.find((entry) => entry.id === group);

  async function login(srv, user) {
    const response = await fetch(`${srv.baseUrl}/api/v1/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: user.username, password: user.password }),
    });
    assert.equal(response.status, 200, `logging in as ${user.username}`);
    return (await response.json()).token;
  }

  /** A speaker of this account's, through the relay, into this group: activated, its clock measured, its state sent. */
  async function speaker(who, name, formats, into = group) {
    const url = `${server.baseUrl.replace(/^http/, 'ws')}/sendspin?token=${encodeURIComponent(tokens[who.username])}&group=${into}`;
    const client = await connectClient(url);
    open.push(client.ws);
    client.hello = await client.activate(playerHello({ name, 'player@v1_support': { supported_formats: formats, buffer_capacity: 8 * 1024 * 1024 } }));
    await client.timeBurst(4);
    client.send('client/state', playerState({ required_lead_time_ms: 200, min_buffer_ms: 100 }));
    return client;
  }
  const mark = (client) => ({ messages: client.messages.length, audio: client.audio.length });
  const typesSince = (client, from) => client.messages.slice(from.messages).map((m) => m.type).filter((type) => type !== 'server/time');
  /** The first chunk a speaker is sent after the first message of `type` since `from`. */
  const firstAfter = (client, from, type) => {
    const at = client.messages.findIndex((m, i) => i >= from.messages && m.type === type);
    return at < 0 ? undefined : client.audio.find((chunk) => chunk.after > at);
  };

  before(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mstream-rooms-'));
    const tags = (title) => ['-metadata', `title=${title}`, '-metadata', 'artist=The Rooms', '-metadata', 'album=Tests'];
    await encodeTone({ outPath: path.join(dir, 'Long Player.mp3'), freq: 330, duration: 40, metaArgs: tags('Long Player') });
    await encodeTone({ outPath: path.join(dir, 'Short One.mp3'), freq: 550, duration: 2, metaArgs: tags('Short One') });
    await fs.writeFile(path.join(dir, 'notes.txt'), 'not music');
    [server, off, noAccounts] = await Promise.all([
      startServer({
        execPath, users: [BOSS, PAUL, ANNA], extraFolders: { rooms: dir },
        extraConfig: { multiroom: { enabled: true } }, env: { MSTREAM_TEST_MULTIROOM_POLL_MS: String(POLL_MS) },
      }),
      startServer({ execPath, waitForScan: false, users: [BOSS] }),
      // No accounts at all: nobody logs in, and every caller is the one account the server makes up.
      startServer({ execPath, extraFolders: { rooms: dir }, extraConfig: { multiroom: { enabled: true } } }),
    ]);
    for (const user of [BOSS, PAUL, ANNA]) { tokens[user.username] = await login(server, user); }
  }, { timeout: 300_000 });

  after(async () => {
    for (const ws of open) { ws.terminate(); }
    await Promise.all([server?.stop(), off?.stop(), noAccounts?.stop()]);
    if (dir) { await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
  });

  test('while multiroom is off the API answers 403, the feature flag says false, and the status says off', async () => {
    const token = await login(off, BOSS);
    const ask = async (url) => {
      const response = await fetch(`${off.baseUrl}${url}`, { headers: { 'x-access-token': token } });
      return [response.status, await response.json()];
    };
    assert.deepEqual(await ask(mr('/state')), [403, { error: 'Multiroom is not enabled on this server' }]);
    assert.deepEqual(await ask(mr('/groups/default/queue')), [403, { error: 'Multiroom is not enabled on this server' }]);
    assert.equal((await ask('/api/'))[1].features.multiroom, false);
    const [status, body] = await ask('/api/v1/admin/multiroom/status');
    assert.deepEqual([status, body.enabled, body.running, body.pid], [200, false, false, null], 'and asking did not start an engine');
  });

  test('on: the flag is the API\'s generation, no login gets nowhere, and the status route is an admin\'s', async () => {
    assert.equal((await as(PAUL).get('/api/')).body.features.multiroom, 1);
    assert.equal((await as(null).get(mr('/state'))).status, 401);
    assert.deepEqual(await as(PAUL).get('/api/v1/admin/multiroom/status'), { status: 403, body: { error: 'Admin access required' } });
    const { status, body } = await as(BOSS).get('/api/v1/admin/multiroom/status');
    assert.deepEqual([status, body.enabled, body.waiting], [200, true, 0]);
    assert.deepEqual(Object.keys(body.relay), ['open', 'byUser', 'unanswered']);
  });

  test('a queue is filled from library paths: what the library knows of each track comes with it', async () => {
    const made = await as(PAUL).post(mr('/groups/default'));
    assert.equal(made.status, 200, JSON.stringify(made.body));
    assert.equal(made.body.created, true);
    group = made.body.group;
    const added = await as(PAUL).post(mr(`/groups/${group}/queue/add`), { files: [LONG, TAGGED, 'testlib/Nobody/nope.mp3', 'rooms/notes.txt', 'elsewhere/x.mp3'] });
    assert.equal(added.status, 200, JSON.stringify(added.body));
    assert.equal(added.body.ids.length, 2);
    assert.deepEqual(added.body.skipped.toSorted((a, b) => a.file.localeCompare(b.file)), [
      { file: 'elsewhere/x.mp3', reason: 'not-found' },
      { file: 'rooms/notes.txt', reason: 'unsupported' },
      { file: 'testlib/Nobody/nope.mp3', reason: 'not-found' },
    ]);
    ids = added.body.ids;

    const queue = (await as(PAUL).get(mr(`/groups/${group}/queue`))).body;
    assert.deepEqual([queue.size, queue.current, queue.repeat, queue.shuffle], [2, ids[0], 'off', false]);
    const [long, tagged] = queue.items;
    assert.deepEqual({ ...long, durationMs: null }, { id: ids[0], path: LONG, title: 'Long Player', artist: 'The Rooms', album: 'Tests', durationMs: null, art: null, by: 'paul' });
    assert.ok(Math.abs(long.durationMs - 40_000) < 500, `the long track is ${long.durationMs} ms long`);
    assert.deepEqual([tagged.id, tagged.path, tagged.title, tagged.artist, tagged.album, tagged.by], [ids[1], TAGGED, 'Be Somebody', 'Icarus', 'Be Somebody', 'paul']);
    assert.ok(tagged.durationMs > 800 && tagged.durationMs < 1500, `the short one is ${tagged.durationMs} ms long`);
    // The same facts the library gives for that path on its own route.
    const known = (await as(PAUL).post('/api/v1/db/metadata', { filepath: TAGGED })).body.metadata;
    assert.deepEqual([tagged.title, tagged.artist, tagged.album, tagged.durationMs], [known.title, known.artist, known.album, Math.round(known.duration * 1000)]);

    const shown = await theGroup();
    assert.deepEqual([shown.name, shown.owner, shown.kind, shown.state, shown.queue.size, shown.current.path, shown.positionMs], ['paul', 'paul', 'default', 'stopped', 2, LONG, 0]);
  });

  test('a group is its owner\'s: another account neither sees it nor can touch it, and an admin can do both', async () => {
    assert.deepEqual((await as(ANNA).get(mr('/state'))).body.state.groups, []);
    for (const [method, url, body] of [['get', `/groups/${group}/queue`], ['post', `/groups/${group}/pause`], ['post', `/groups/${group}/queue/clear`], ['post', `/groups/${group}/rename`, { name: 'Mine' }]]) {
      assert.deepEqual(await as(ANNA)[method](mr(url), body), { status: 404, body: { error: 'no such group' } }, url);
      assert.deepEqual(await as(ANNA)[method](mr(url.replace(group, 'A'.repeat(43))), body), { status: 404, body: { error: 'no such group' } }, 'and one that never was answers the same');
    }
    assert.deepEqual((await as(BOSS).get(mr('/state'))).body.state.groups.map((entry) => [entry.id, entry.owner]), [[group, 'paul']]);
    // An admin queues a track into it: that track is the admin's.
    const added = await as(BOSS).post(mr(`/groups/${group}/queue/add`), { files: [SHORT] });
    assert.equal(added.status, 200, JSON.stringify(added.body));
    ids.push(added.body.ids[0]);
    const queue = (await as(PAUL).get(mr(`/groups/${group}/queue`))).body;
    assert.deepEqual(queue.items.map((item) => [item.path, item.by]), [[LONG, 'paul'], [TAGGED, 'paul'], [SHORT, 'boss']]);
    assert.equal((await theGroup()).name, 'paul', 'and nothing anna asked was done');
  });

  test('an account makes only so many groups, however fast it asks; an admin is not counted', async () => {
    // The group she has without making it is not one of the eight.
    const hers = (await as(ANNA).post(mr('/groups/default'))).body.group;
    // Twelve at once, from an account that may make eight: the server has room for 64 in all, and one account is not to take them.
    const racing = await Promise.all(Array.from({ length: 12 }, (_unused, i) => as(ANNA).post(mr('/groups'), { name: `Room ${i}` })));
    assert.deepEqual(racing.map((answer) => answer.status).sort(), [...Array(MAX_GROUPS_PER_ACCOUNT).fill(200), ...Array(12 - MAX_GROUPS_PER_ACCOUNT).fill(409)]);
    assert.deepEqual(racing.find((answer) => answer.status === 409).body, { error: 'an account makes at most 8 groups' });
    assert.equal((await as(ANNA).get(mr('/state'))).body.state.groups.length, 1 + MAX_GROUPS_PER_ACCOUNT);
    assert.equal((await as(PAUL).post(mr('/groups'), { name: 'His' })).status, 200, 'which is nobody else\'s limit');
    const more = await Promise.all(Array.from({ length: MAX_GROUPS_PER_ACCOUNT + 1 }, (_unused, i) => as(BOSS).post(mr('/groups'), { name: `Admin ${i}` })));
    assert.ok(more.every((answer) => answer.status === 200), 'an admin, who can delete anyone\'s, is held to the server\'s limit only');
    // Away with them again (an admin deletes anyone's): what follows is about paul's own group.
    const made = (await as(BOSS).get(mr('/state'))).body.state.groups.filter((entry) => entry.kind === 'user');
    assert.equal(made.length, 2 * MAX_GROUPS_PER_ACCOUNT + 2);
    for (const entry of made) { assert.equal((await as(BOSS).del(mr(`/groups/${entry.id}`))).status, 200, entry.name); }
    assert.deepEqual((await as(BOSS).get(mr('/state'))).body.state.groups.map((entry) => entry.id).sort(), [group, hers].sort());
  });

  test('another account\'s speaker is an admin\'s to place; its own account can always take it out again', async () => {
    const hers = (await as(ANNA).post(mr('/groups/default'))).body.group;
    const tablet = await speaker(ANNA, 'Anna tablet', [PCM], hers);
    const phone = await speaker(PAUL, 'Paul phone', [PCM]);
    const listed = async (who) => (await as(who).get(mr('/state'))).body.state.speakers.map((entry) => [entry.name, entry.user, entry.group]);
    const idOf = (who, name) => until(async () => (await as(who).get(mr('/state'))).body.state.speakers.find((entry) => entry.name === name)?.id, `${name} to be listed`);
    const sid = await idOf(ANNA, 'Anna tablet');
    const his = await idOf(PAUL, 'Paul phone');
    assert.deepEqual(await listed(ANNA), [['Anna tablet', 'anna', hers]]);
    // Paul cannot see it, and cannot put it in his group by its id either. An admin can.
    assert.deepEqual(await listed(PAUL), [['Paul phone', 'paul', group]]);
    assert.deepEqual(await as(PAUL).post(mr(`/groups/${group}/speakers`), { add: [sid] }), { status: 404, body: { error: 'no such speaker' } });
    assert.deepEqual(await as(PAUL).post(mr(`/speakers/${encodeURIComponent(sid)}/volume`), { volume: 100 }), { status: 404, body: { error: 'no such speaker' } });
    const placed = await as(BOSS).post(mr(`/groups/${group}/speakers`), { add: [sid] });
    assert.deepEqual([placed.status, placed.body.speakers.toSorted()], [200, [his, sid].sort()]);
    // In his group now, he sees it. She sees where hers is, and nothing of his.
    assert.deepEqual((await listed(PAUL)).toSorted(), [['Anna tablet', 'anna', group], ['Paul phone', 'paul', group]]);
    assert.deepEqual(await listed(ANNA), [['Anna tablet', 'anna', group]]);
    // She cannot touch his group, but takes her speaker out of it: and is not told who else is in there.
    assert.deepEqual(await as(ANNA).post(mr(`/groups/${group}/rename`), { name: 'Hers now' }), { status: 404, body: { error: 'no such group' } });
    assert.deepEqual(await as(ANNA).post(mr(`/groups/${group}/speakers`), { remove: [his] }), { status: 404, body: { error: 'no such group' } });
    assert.deepEqual(await as(ANNA).post(mr(`/groups/${group}/speakers`), { remove: [sid] }), { status: 200, body: { speakers: [] } });
    assert.deepEqual(await listed(PAUL), [['Paul phone', 'paul', group]]);
    assert.equal((await theGroup()).name, 'paul');
    // They go, and she takes her group with her: what follows is about the speakers paul connects then.
    tablet.ws.close();
    phone.ws.close();
    await until(async () => (await as(BOSS).get(mr('/state'))).body.state.speakers.every((entry) => !entry.connected), 'both speakers to be gone');
    for (const [who, id] of [[ANNA, sid], [PAUL, his]]) {
      const still = (await as(who).get(mr('/state'))).body.state.speakers.some((entry) => entry.id === id);
      if (still) { assert.equal((await as(who).post(mr(`/speakers/${encodeURIComponent(id)}/forget`))).status, 200); }
    }
    assert.equal((await as(ANNA).del(mr('/groups/default'))).status, 200);
    const all = (await as(BOSS).get(mr('/state'))).body.state;
    assert.deepEqual([all.groups.map((entry) => entry.id), all.speakers], [[group], []]);
  });

  test('play, over HTTP, reaches two speakers on the same instant, and a client that waits on the state is told', async () => {
    pcm = await speaker(PAUL, 'PCM speaker', [PCM]);
    flac = await speaker(PAUL, 'FLAC speaker', [FLAC]);
    for (const client of [pcm, flac]) { assert.deepEqual(client.hello.group, { playback_state: 'stopped', group_id: group, group_name: 'paul' }); }
    await until(async () => (await theGroup()).listening === 2, 'both speakers to be in the group');

    const from = { pcm: mark(pcm), flac: mark(flac) };
    const asked = nowMs();
    // (A server that has only just started may still be looking for its ffmpeg.)
    await until(async () => {
      const answer = await as(PAUL).post(mr(`/groups/${group}/play`));
      assert.ok(answer.status === 200 || answer.status === 503, JSON.stringify(answer));
      return answer.status === 200;
    }, 'play to be taken', SLOW);
    await until(() => pcm.audio.length > from.pcm.audio && flac.audio.length > from.flac.audio, 'the first chunks', SLOW);
    timings.push(['play to first audio', pcm.audio[from.pcm.audio].receivedUs / 1000 - asked]);
    for (const [client, start] of [[pcm, from.pcm], [flac, from.flac]]) {
      assert.deepEqual(typesSince(client, start).slice(0, 3), ['server/activate', 'group/update', 'stream/start']);
    }
    assert.equal(flac.audio[from.flac.audio].timestampUs, pcm.audio[from.pcm.audio].timestampUs, 'both start on the same instant');

    // A client that holds a revision and waits is answered when the state moves on, with what it then is.
    let rev = (await as(PAUL).get(mr('/state'))).body.rev;
    const playing = await until(async () => {
      const { status, body } = await as(PAUL).get(mr('/state'), `?since=${rev}`);
      assert.equal(status, 200);
      rev = body.rev;
      const shown = body.state.groups.find((entry) => entry.id === group);
      return shown.state === 'playing' && body.state.speakers.every((entry) => entry.playing) ? body : null;
    }, 'the state to say that it plays');
    const shown = playing.state.groups[0];
    assert.deepEqual([shown.state, shown.current.path, shown.listening, shown.speakers.length], ['playing', LONG, 2, 2]);
    // (The state's own time is the engine's clock, the answer's this server's: two processes, which on Windows can be milliseconds apart.)
    assert.ok(Math.abs(playing.now - Date.now()) < 5000 && Math.abs(playing.now - playing.state.at) < 5000, 'the answer carries the server\'s time beside the state\'s own');
    assert.deepEqual(playing.state.speakers.map((entry) => [entry.name, entry.user, entry.group === group, entry.connected, entry.playing]), [
      ['PCM speaker', 'paul', true, true, true], ['FLAC speaker', 'paul', true, true, true],
    ]);
    assert.equal((await as(BOSS).get('/api/v1/admin/multiroom/status')).body.playing, true);
  });

  test('pause, play, seek and skip are heard at once, and the state says where the group is', async () => {
    await sleep(900);
    // Pause: the streams end, and the group rests where it was.
    let from = { pcm: mark(pcm), flac: mark(flac) };
    let asked = nowMs();
    assert.equal((await as(PAUL).post(mr(`/groups/${group}/pause`))).status, 200);
    await until(() => typesSince(pcm, from.pcm).includes('stream/end') && typesSince(flac, from.flac).includes('stream/end'), 'the pause to reach the speakers');
    timings.push(['a pause', pcm.messages.find((m, i) => i >= from.pcm.messages && m.type === 'stream/end').receivedUs / 1000 - asked]);
    const paused = await theGroup();
    assert.equal(paused.state, 'paused');
    assert.ok(paused.positionMs > 300 && paused.positionMs < 20_000, `paused at ${paused.positionMs} ms`);

    // One step: ask, then look at the first chunk each speaker is sent after the message that marks the change.
    const step = async (what, url, body, type) => {
      from = { pcm: mark(pcm), flac: mark(flac) };
      asked = nowMs();
      const answer = await as(PAUL).post(mr(`/groups/${group}${url}`), body);
      assert.equal(answer.status, 200, `${what}: ${JSON.stringify(answer.body)}`);
      await until(() => firstAfter(pcm, from.pcm, type) !== undefined && firstAfter(flac, from.flac, type) !== undefined, `audio after ${what}`, SLOW);
      const first = firstAfter(pcm, from.pcm, type);
      timings.push([what, first.receivedUs / 1000 - asked]);
      assert.equal(firstAfter(flac, from.flac, type).timestampUs, first.timestampUs, `${what}: both speakers go on from the same instant`);
      return answer.body;
    };
    await step('play after a pause', '/play', {}, 'stream/start');
    await step('a seek', '/seek', { positionMs: 20_000 }, 'stream/clear');
    const sought = await theGroup();
    assert.ok(sought.state === 'playing' && sought.positionMs >= 19_000 && sought.positionMs < 30_000, `after the seek it is at ${sought.positionMs} ms`);
    // A seek may say which track it means. For any other than the one the group is on it is refused, and
    // the group goes on where it was: a seek that was on its way while a track ended does not land in the
    // next one. For the one it is on, it is a seek like any other.
    const late = await as(PAUL).post(mr(`/groups/${group}/seek`), { positionMs: 1000, item: 'a-track-that-is-over' });
    assert.deepEqual([late.status, late.body.error], [409, 'the group is on another track by now']);
    const still = await theGroup();
    assert.ok(still.current.id === sought.current.id && still.positionMs >= 19_000, `after a seek that was refused it is at ${still.positionMs} ms`);
    await step('a seek that names its track', '/seek', { positionMs: 25_000, item: sought.current.id }, 'stream/clear');
    assert.ok((await theGroup()).positionMs >= 24_000);
    // (The long track has to have been heard at all for its play to end as one that was skipped.)
    await sleep(1200);
    assert.deepEqual(await step('a skip', '/next', {}, 'stream/clear'), { ended: false });
    // (The track it skipped to is a second long: on a slow machine the one after it may be on by now. That it
    // was the one that played is in the stats, two tests on.)
    assert.ok([TAGGED, SHORT].includes((await theGroup()).current.path));

    // The two short tracks play out, and the queue is over.
    await until(async () => (await theGroup()).state === 'stopped', 'the queue to play out', SLOW);
    // (The state came over HTTP, and this comes down each speaker's own socket: which is here first is not said.)
    for (const client of [pcm, flac]) {
      await until(() => client.messages.at(-1).payload.playback_state === 'stopped', 'a speaker to be told that its group has stopped');
    }
    const over = await theGroup();
    assert.deepEqual([over.current.path, over.positionMs, over.error], [LONG, 0, null], 'and it rests on its first track');
  });

  test('what was heard is in the stats of whoever queued it', async () => {
    const mine = await until(async () => { const items = await history(PAUL); return items.length >= 2 ? items : null; }, 'the plays to be written');
    assert.deepEqual(mine.map((play) => [play.track?.metadata?.title ?? null, play.outcome, play.counted, play.client, play.source, play.sessionId, play.origin]), [
      ['Be Somebody', 'completed', true, 'mstream-multiroom', 'manual', `multiroom:${group}`, 'local'],
      ['Long Player', 'skipped', false, 'mstream-multiroom', 'manual', `multiroom:${group}`, 'local'],
    ], 'newest first: the short one heard to its end, the long one left for it');
    const [short, long] = mine;
    assert.ok(Math.abs(short.playedMs - short.durationMs) < 150, `all ${short.durationMs} ms of the short one were heard: ${short.playedMs}`);
    assert.ok(long.playedMs > 1500 && long.playedMs < 20_000, `${long.playedMs} ms of the long one were heard, across the pause and the seek`);
    assert.ok(Date.parse(long.startedAt) < Date.parse(short.startedAt) && Date.parse(long.endedAt) <= Date.parse(short.endedAt) + 50);
    // The track the admin queued is the admin's play, though it played in paul's group.
    const theirs = await until(async () => { const items = await history(BOSS); return items.length >= 1 ? items : null; }, 'the admin\'s play to be written');
    assert.deepEqual(theirs.map((play) => [play.track?.metadata?.title ?? null, play.outcome, play.counted]), [['Short One', 'completed', true]]);
    assert.deepEqual(await history(ANNA), []);
  });

  test('a client that waits on the state is answered after the poll time when nothing happens', async () => {
    let waited = null;
    for (let attempt = 0; attempt < 6 && waited === null; attempt++) {
      const { rev } = (await as(PAUL).get(mr('/state'))).body;
      const began = nowMs();
      const { status, body } = await as(PAUL).get(mr('/state'), `?since=${rev}`);
      assert.equal(status, 200);
      // (Something that was still settling can answer it early, with another revision: ask again.)
      if (body.rev === rev) { waited = nowMs() - began; }
    }
    assert.ok(waited !== null, 'the state never came to rest');
    assert.ok(waited >= POLL_MS - 200 && waited < POLL_MS + 5000, `it was held ${waited} ms; the poll time here is ${POLL_MS}`);
  });

  test('one request more than an account may have waiting waits a short time instead, and pushes nobody out', async () => {
    // Seventeen tabs of one account, all holding the current revision. (Answering the one that had waited
    // longest, to make room, made them answer each other in a circle, as fast as the network allowed.)
    let took = null;
    for (let attempt = 0; attempt < 4 && took === null; attempt++) {
      const { rev } = (await as(PAUL).get(mr('/state'))).body;
      const began = nowMs();
      const waits = await Promise.all(Array.from({ length: MAX_WAITING_PER_USER + 1 }, async () => {
        const { status, body } = await as(PAUL).get(mr('/state'), `?since=${rev}`);
        assert.equal(status, 200);
        return { ms: nowMs() - began, same: body.rev === rev };
      }));
      // (Something that was still settling answers them all early, with another revision: ask again.)
      if (waits.every((wait) => wait.same)) { took = waits.map((wait) => wait.ms).sort((a, b) => a - b); }
    }
    assert.ok(took !== null, 'the state never came to rest');
    const [short, ...long] = took;
    assert.ok(short >= CROWDED_POLL_MS - 200, `none was answered at once: the first came after ${short} ms`);
    assert.ok(long[0] - short >= 400, `one came back early (${short} ms) and the other sixteen waited on (from ${long[0]} ms)`);
    assert.ok(long[0] >= POLL_MS - 200 && long.at(-1) < POLL_MS + 5000, `the sixteen were held the whole poll time: ${long[0]} to ${long.at(-1)} ms`);
  });

  test('an engine that is killed comes back by itself with the group paused and its queue, and play goes on', async () => {
    // Playing the long track again, a little way in.
    let from = { pcm: mark(pcm) };
    assert.equal((await as(PAUL).post(mr(`/groups/${group}/play`), { positionMs: 10_000 })).status, 200);
    await until(() => pcm.audio.length > from.pcm.audio, 'audio before the kill', SLOW);
    await sleep(1500);
    const before = await theGroup();
    assert.equal(before.state, 'playing');
    const was = (await as(BOSS).get('/api/v1/admin/multiroom/status')).body;
    assert.equal(was.running, true);
    const { rev } = (await as(PAUL).get(mr('/state'))).body;
    process.kill(was.pid, 'SIGKILL');
    assert.equal(await within(pcm.closed, 30_000, 'the speaker to lose its connection'), 1012, 'the relay tells a speaker that the engine is restarting');

    // A client that follows the state asks again the moment it is answered. While the engine is away its
    // answer is an error, held back a second, that says when to ask again, and never says why.
    const began = nowMs();
    const follower = await as(PAUL).get(mr('/state'), `?since=${rev}`);
    if (follower.status === 503) {
      assert.deepEqual([follower.body, follower.headers.get('retry-after')], [{ error: UNAVAILABLE }, '1']);
      assert.ok(nowMs() - began >= 900, `it was held ${nowMs() - began} ms`);
      notes.push(`the 503 to a client that follows the state was held ${Math.round(nowMs() - began)} ms`);
    } else {
      // (The new engine was up before the request got there: nothing to hold back.)
      assert.equal(follower.status, 200, JSON.stringify(follower.body));
      notes.push('the engine was back before the 503 could be seen');
    }

    // The server starts another by itself, a moment later; until then the API says that it is not there.
    const back = await until(async () => {
      const { status, body } = await as(PAUL).get(mr('/state'));
      assert.ok(status === 200 || (status === 503 && body.error === UNAVAILABLE), `${status} ${JSON.stringify(body)}`);
      return status === 200 ? body.state.groups.find((entry) => entry.id === group) : null;
    }, 'the engine to be back', SLOW);
    assert.deepEqual([back.state, back.queue.size, back.current.path, back.listening], ['paused', 3, LONG, 0]);
    assert.ok(back.positionMs >= 0 && back.positionMs <= before.positionMs + 2500, `it was at ${before.positionMs} ms and is back at ${back.positionMs}`);
    const now = (await as(BOSS).get('/api/v1/admin/multiroom/status')).body;
    assert.ok(now.running && now.pid !== was.pid && now.unexpectedExits >= 1, JSON.stringify(now));
    assert.deepEqual((await as(PAUL).get(mr(`/groups/${group}/queue`))).body.items.map((item) => item.path), [LONG, TAGGED, SHORT]);

    // A speaker that reconnects is back in the group, and play goes on from near where it was.
    pcm = await speaker(PAUL, 'PCM speaker', [PCM]);
    from = { pcm: mark(pcm) };
    assert.equal((await as(PAUL).post(mr(`/groups/${group}/play`))).status, 200);
    await until(() => pcm.audio.length > from.pcm.audio, 'audio from the new engine', SLOW);
    const again = await theGroup();
    assert.ok(again.state === 'playing' && again.positionMs >= back.positionMs && again.positionMs < back.positionMs + 15_000, `it plays on at ${again.positionMs} ms`);
    assert.equal((await as(PAUL).post(mr(`/groups/${group}/stop`))).status, 200);
  });

  test('a soft reboot ends what is playing, and that play is counted all the same', async () => {
    // (Told apart from the plays there are by when it began and ended: a play that was stopped
    // a moment ago may be written while this one plays.)
    const stamp = (play) => `${play.startedAt} ${play.endedAt}`;
    const known = new Set((await history(PAUL)).map(stamp));
    const from = { pcm: mark(pcm) };
    assert.equal((await as(PAUL).post(mr(`/groups/${group}/play`), { positionMs: 5_000 })).status, 200);
    await until(() => pcm.audio.length > from.pcm.audio, 'audio before the reboot', SLOW);
    // (Something of it has to have been heard for there to be a play at all.)
    await sleep(1500);
    assert.equal((await theGroup()).state, 'playing');
    // An admin saves a setting that takes a reboot. The routes of this boot go first, then the engine is
    // stopped: it ends the play as it goes down, after the routes that were there when it began are gone.
    assert.equal((await as(BOSS).post('/api/v1/admin/config/trust-proxy', { trustProxy: true })).status, 200);
    assert.equal(await within(pcm.closed, 30_000, 'the reboot to drop the speaker'), 1001, 'told the server is going away');
    const play = await until(async () => {
      try {
        return (await history(PAUL)).find((entry) => !known.has(stamp(entry)) && entry.playedMs >= 1000) ?? null;
      } catch (_err) {
        return null;   // the server is mid-reboot: ask again
      }
    }, 'the play that the reboot ended to be written', SLOW);
    assert.deepEqual([play.track?.metadata?.title ?? null, play.outcome, play.client, play.sessionId], ['Long Player', 'stopped', 'mstream-multiroom', `multiroom:${group}`]);
    assert.ok(play.playedMs < 30_000, `${play.playedMs} ms of it were heard`);
    // And the server that came back has the group, at rest, with its queue.
    const back = await until(async () => {
      try {
        const { status, body } = await as(PAUL).get(mr('/state'));
        return status === 200 ? body.state.groups.find((entry) => entry.id === group) : null;
      } catch (_err) {
        return null;
      }
    }, 'the API to be back after the reboot', SLOW);
    assert.deepEqual([back.state === 'playing', back.queue.size, back.current.path], [false, 3, LONG]);
  });

  test('a server with no accounts: nobody logs in, every caller is the one account there is, and its plays count', async () => {
    const anyone = as(null, () => noAccounts);
    const made = await anyone.post(mr('/groups/default'));
    assert.deepEqual([made.status, made.body.created], [200, true], JSON.stringify(made.body));
    const mine = made.body.group;
    assert.deepEqual((await anyone.get(mr('/state'))).body.state.groups.map((entry) => [entry.id, entry.owner, entry.kind]), [[mine, 'mstream-user', 'default']]);
    const added = await anyone.post(mr(`/groups/${mine}/queue/add`), { files: [LONG] });
    assert.deepEqual([added.status, added.body.ids.length, added.body.skipped], [200, 1, []], JSON.stringify(added.body));
    assert.equal((await anyone.get(mr(`/groups/${mine}/queue`))).body.items[0].by, 'mstream-user');

    // A speaker connects with no token, and hears it.
    const client = await connectClient(`${noAccounts.baseUrl.replace(/^http/, 'ws')}/sendspin?group=${mine}`);
    open.push(client.ws);
    await client.activate(playerHello({ name: 'Anyone\'s speaker', 'player@v1_support': { supported_formats: [PCM], buffer_capacity: 8 * 1024 * 1024 } }));
    await client.timeBurst(4);
    client.send('client/state', playerState({ required_lead_time_ms: 200, min_buffer_ms: 100 }));
    await until(async () => {
      const answer = await anyone.post(mr(`/groups/${mine}/play`));
      assert.ok(answer.status === 200 || answer.status === 503, JSON.stringify(answer));
      return answer.status === 200;
    }, 'play to be taken', SLOW);
    await until(() => client.audio.length > 0, 'the first audio', SLOW);
    await sleep(1500);
    assert.equal((await anyone.post(mr(`/groups/${mine}/stop`))).status, 200);

    // The play is that one account's, as a play in a browser of this server would be.
    const plays = await until(async () => {
      const items = (await anyone.get('/api/v1/stats/history')).body.items;
      return items.length > 0 ? items : null;
    }, 'the play to be written');
    assert.deepEqual(plays.map((play) => [play.track?.metadata?.title ?? null, play.outcome, play.client, play.sessionId]), [['Long Player', 'stopped', 'mstream-multiroom', `multiroom:${mine}`]]);
    assert.ok(plays[0].playedMs >= 300 && plays[0].playedMs < 20_000, `${plays[0].playedMs} ms of it were heard`);
  });

  test('no answer names where a file is on disk', () => {
    assert.ok(answers.length > 40);
    const places = [dir, REPO_ROOT, os.tmpdir()].flatMap((place) => [place, place.replace(/\\/g, '/'), place.replace(/\\/g, '\\\\')]);
    for (const text of answers) {
      for (const place of places) { assert.equal(text.includes(place), false, `an answer names ${place}: ${text.slice(0, 300)}`); }
    }
  });

  test('how long each thing took here', (t) => {
    for (const [what, ms] of timings) {
      t.diagnostic(`${what}: ${Math.round(ms)} ms`);
      // "Under a second" is the aim on a machine that is not starved. This bound only catches a hang.
      assert.ok(ms < SLOW, `${what} took ${ms} ms`);
    }
    assert.equal(timings.length, 6);
    for (const note of notes) { t.diagnostic(note); }
  });
}

describe('multiroom api: node', LEG, () => scenario(process.execPath));
describe('multiroom api: bun', { ...LEG, skip: noBun }, () => scenario(BUN_BIN));
