/**
 * webapp/remote/group.js: the guest's page of a multiroom group, without the
 * page. Run as it is, by `require`, against a server that answers the way
 * the real one does (the trade of a code for a token, the login wall for a
 * guest, the multiroom API with its long-poll, the library) and timers the
 * test moves. The page itself (group.html) is read as text for what it must
 * and must not hold; it is driven in a real browser, and on a real server in
 * test/integration/multiroom-guest.test.mjs.
 *
 * What these pin:
 *
 *   - the code is read from the page's address, wherever the server is mounted
 *   - it is traded once for a token; a code that is no invite's, a server
 *     that takes no guests and a server that does not answer are three
 *     different things to tell a guest, and only the last is asked again
 *   - in: the group is followed, the queue mirrored, and every request
 *     carries the guest's token
 *   - a 401 from anything means the invite has ended: the page says so, asks
 *     nothing more, and says nothing else about it
 *   - what a guest does: queue a track (it starts by itself in an empty
 *     queue), jump, remove, play or pause, skip, seek in the track the group
 *     is on, set the volume and mute it, and nothing the server would refuse
 *   - the library is read the way the account that invited may read it; what
 *     could not be read is said once, in the server's words
 *   - the lists of the library as the page walks through them: one is
 *     wanted at a time, and an answer that was overtaken is dropped whole;
 *     Back; an artist's tracks that are on no album; and the page is told of
 *     every step
 *   - the words: every key the page and the script ask for is declared, and
 *     is in all twelve dictionaries; until its dictionary has come the page
 *     speaks English, and it says which language it speaks
 *   - the page: its files by relative address, nothing of the invite kept in
 *     the browser, no markup made of what a server or a tag says
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { fakeTimers, fakeServer, json, refuse, settle, GID } from '../helpers/multiroom-web-fakes.mjs';

const require = createRequire(import.meta.url);
const core = require('../../webapp/alpha/multiroom-core.js');
const REMOTE = require('../../webapp/remote/group.js');

const here = path.dirname(fileURLToPath(import.meta.url));
const WEBAPP = path.join(here, '..', '..', 'webapp');
const read = (...parts) => fs.readFileSync(path.join(WEBAPP, ...parts), 'utf8').replace(/\r\n/g, '\n');
const PAGE = read('remote', 'group.html');
const SCRIPT = read('remote', 'group.js');

const LIMIT = { timeout: 30_000 };
const CODE = 'abcdefghjkmn';
const TOKEN = 'the.guest.token';
const ENDED = 'This invite has ended';

/**
 * A server with one invite, to the group "Party". `invite`: is it live, and
 * does the server take guests at all. Everything but the trade passes the
 * wall first: a request that does not carry the invite's token, or comes
 * after the invite has ended, is a 401, as from the real one.
 */
function setup({ code = CODE } = {}) {
  const server = fakeServer({ user: 'paul' });
  const group = server.addGroup({ id: GID, name: 'Party', kind: 'user' });
  const timers = fakeTimers();
  // (`views`: what the page could see at each change it was told of: the phase, and whether there was trouble.)
  const env = { server, group, timers, invite: { live: true, off: false }, down: false, asked: [], library: [], redeems: [], changes: 0, views: [], notices: [], fails: null, slow: null };
  // (Not an async function: what it answers with is the fake's, a promise where it waits and a plain answer where it does not.)
  env.fetch = (url, init = {}) => {
    const parsed = new URL(url, `http://server.test/remote/${CODE}`);
    const body = init.body === undefined ? undefined : JSON.parse(init.body);
    const token = (init.headers || {})['x-access-token'];
    env.asked.push(`${init.method || 'GET'} ${parsed.pathname}`);
    if (env.down) { return Promise.reject(new TypeError('Failed to fetch')); }
    if (parsed.pathname === '/api/v1/multiroom/guest/redeem') {
      env.redeems.push([body, token]);
      if (env.invite.off) { return refuse(403, 'Multiroom is not enabled on this server'); }
      if (env.redeemAnswer) { return env.redeemAnswer; }
      if (!env.invite.live || !body || body.code !== CODE) { return refuse(404, ENDED); }
      return json(200, { token: TOKEN, group: GID, expiresAt: 1_765_000_000_000 });
    }
    if (!env.invite.live || token !== TOKEN) { return refuse(401, ENDED); }
    if (parsed.pathname.startsWith('/api/v1/multiroom/')) { return server.fetch(url, init); }
    env.library.push([parsed.pathname, body]);
    // The library, in the shapes the server gives (src/api/file-explorer.js, db.js, search.js).
    const respond = () => {
      if (env.fails !== null) { return env.fails; }
      switch (parsed.pathname) {
        case '/api/v1/file-explorer':
          return body.directory === '' ? json(200, { path: '/', directories: [{ name: 'Music' }], files: [] })
            : json(200, { path: `/${body.directory}`, directories: [{ name: 'Deeper' }], files: [{ name: 'a song.mp3' }] });
        case '/api/v1/db/albums': return json(200, { albums: [{ name: 'Tests', year: 2020, album_art_file: 'cover 1.jpg', album_artist: 'Various Artists' }, { name: 'Later', year: null, album_art_file: null, album_artist: null }] });
        case '/api/v1/db/album-songs': return json(200, [{ filepath: 'Music/Tests/01.mp3', metadata: { track: 1, title: 'One', artist: 'The Rooms' } }]);
        case '/api/v1/db/artists': return json(200, { artists: ['The Rooms'] });
        // (The last card has no name: the artist's tracks that are on no album, as src/api/db.js gives them.)
        case '/api/v1/db/artists-albums': return json(200, { albums: [{ name: 'Tests', year: 2020, album_art_file: null, album_artist: 'Various Artists' }, { name: null, year: null, album_art_file: null, album_artist: 'The Rooms' }] });
        case '/api/v1/db/search': return json(200, {
          artists: [{ name: 'The Rooms', album_art_file: null, filepath: false }],
          albums: [{ name: 'Tests', album_art_file: 'cover 1.jpg', album_artist: 'Various Artists', year: 2020, filepath: false }],
          title: [{ name: 'The Rooms - One', album_art_file: null, filepath: 'Music/Tests/01.mp3', metadata: { title: 'One' } }],
          files: [{ name: 'Music/Tests/01.mp3', album_art_file: null, filepath: 'Music/Tests/01.mp3', metadata: null }],
          lyrics: [],
        });
        default: return refuse(403, 'Forbidden');
      }
    };
    // (`slow`: a test's gate, to hold one answer back as a slow network would: (path, body) => a promise, or nothing.)
    const held = env.slow ? env.slow(parsed.pathname, body) : undefined;
    return held ? Promise.resolve(held).then(respond) : respond();
  };
  env.remote = REMOTE.createRemote({
    fetch: env.fetch, timers, clock: timers.clock, base: '../', code,
    onChange: () => { env.changes += 1; env.views.push([env.remote.phase, env.remote.view().trouble]); },
    onNotice: (label, detail) => { env.notices.push([label.key, label.params || null, detail.error]); },
  });
  /** Join, and let the first state and the queue come. */
  env.join = async () => {
    env.remote.start();
    await settle(20);
  };
  /** The multiroom requests that were not for the state, since `from`. */
  env.sent = (from = 0) => server.sent().slice(from);
  return env;
}

describe('the guest\'s page: the code in its address', () => {
  test('the last part of …/remote/<code>, wherever the server is mounted; anything else is no code', () => {
    for (const [address, code] of [
      [`/remote/${CODE}`, CODE], [`/music/remote/${CODE}`, CODE], [`/a/b/remote/${CODE}`, CODE], [`/remote/${CODE}/`, CODE], [`/REMOTE/${CODE}`, CODE], ['/remote/234567892345', '234567892345'],
      ['/remote/group.html', ''], ['/remote/', ''], ['/remote', ''], ['/remote/Ab3_-xyz', ''], ['/remote/ABCDEFGHJKMN', ''], [`/remote/${CODE}x`, ''], [`/remote/${CODE.slice(1)}`, ''],
      ['/remote/abcdefghijkm', ''], [`/x/${CODE}`, ''], [`/${CODE}`, ''], [`/remote/${CODE}/more`, ''], ['', ''], [undefined, ''], [null, ''],
    ]) {
      assert.equal(REMOTE.codeOf(address), code, JSON.stringify(address));
    }
  });

  test('a library path as the API takes it, from a folder as the file explorer names it', () => {
    assert.equal(REMOTE.libraryPath('/Music/Album/', '01 Song.mp3'), 'Music/Album/01 Song.mp3');
    assert.equal(REMOTE.libraryPath('/', 'Music'), 'Music');
    assert.equal(REMOTE.libraryPath('//Music/', 'a.mp3'), 'Music/a.mp3');
    assert.equal(REMOTE.libraryPath(undefined, 'a.mp3'), 'a.mp3');
    assert.equal(REMOTE.fileName('Music/Album/01 Song.mp3'), '01 Song.mp3');
    assert.equal(REMOTE.fileName('song.mp3'), 'song.mp3');
    assert.equal(REMOTE.fileName(undefined), '');
  });
});

describe('the guest\'s page: getting in', LIMIT, () => {
  test('an address with no code in it asks the server nothing', async () => {
    const c = setup({ code: '' });
    assert.equal(c.remote.phase, 'nocode');
    await c.join();
    await c.timers.advance(60_000);
    assert.deepEqual([c.remote.phase, c.asked], ['nocode', []]);
    assert.deepEqual([c.remote.add('Music/a.mp3'), c.remote.view().phase, c.remote.artUrl('x.jpg')], [false, 'nocode', null]);
    // Nothing that is pressed does anything, or falls over: there is no group to press it on.
    assert.deepEqual([c.remote.remove(0), c.remote.playAt(0), c.remote.setVolume(10)], [false, false, null]);
    assert.doesNotThrow(() => { c.remote.playPause(); c.remote.next(); c.remote.previous(); c.remote.seekToFraction(0.5); c.remote.toggleMute(); });
    assert.deepEqual([c.asked, c.changes], [[], 0]);
  });

  test('the code is traded once for a token, and the group is followed with it', async () => {
    const c = setup();
    assert.deepEqual([c.remote.phase, c.remote.token, c.remote.view().phase, c.remote.view().trouble], ['joining', '', 'joining', false]);
    const first = c.remote.start();
    assert.equal(c.remote.start(), first, 'asked to start twice, it starts once');
    await settle(20);
    assert.deepEqual(c.redeems, [[{ code: CODE }, undefined]], 'one trade, with no token: a guest has none yet');
    assert.deepEqual([c.remote.phase, c.remote.token, c.remote.gid, c.remote.expiresAt, c.remote.trouble], ['on', TOKEN, GID, 1_765_000_000_000, false]);
    assert.deepEqual(c.server.stateAsks().slice(0, 2), ['/state', `/state?since=${c.server.rev}`], 'the state, and then a wait for the next one');
    assert.ok(c.server.calls.length >= 2 && c.server.calls.every((call) => call.headers['x-access-token'] === TOKEN), 'every request carries the guest\'s token');
    const view = c.remote.view();
    assert.deepEqual([view.phase, view.name, view.gone, view.playing, view.current, view.index, view.volume, view.canVolume, view.listening], ['on', 'Party', false, false, null, -1, 50, true, 0]);
    assert.ok(c.changes >= 2);
    // It names its group by the id it was given, never by the word for an account's own.
    assert.equal(c.asked.some((line) => line.includes('/groups/default')), false);
  });

  test('a code that is no invite\'s: said, and not asked again', async () => {
    const c = setup();
    c.invite.live = false;
    await c.join();
    await c.timers.advance(120_000);
    assert.deepEqual([c.remote.phase, c.remote.trouble, c.redeems.length, c.asked.length], ['ended', false, 1, 1]);
    assert.deepEqual(c.notices, []);
  });

  test('a server that takes no guests: said in its own words, and not asked again', async () => {
    const c = setup();
    c.invite.off = true;
    await c.join();
    await c.timers.advance(120_000);
    assert.deepEqual([c.remote.phase, c.remote.view().reason, c.redeems.length], ['off', 'Multiroom is not enabled on this server', 1]);
  });

  test('a server that does not answer is asked again, further and further apart, and the guest is in when it does', async () => {
    const c = setup();
    c.down = true;
    await c.join();
    assert.deepEqual([c.remote.phase, c.remote.trouble, c.asked.length], ['joining', true, 1]);
    const waits = [];
    for (let i = 0; i < 6; i++) {
      waits.push(c.timers.pending()[0]);
      await c.timers.advance(c.timers.pending()[0]);
    }
    assert.deepEqual(waits, [1000, 2000, 4000, 8000, 15000, 15000]);
    assert.equal(c.asked.length, 7);
    c.down = false;
    await c.timers.advance(15_000);
    await settle(20);
    assert.deepEqual([c.remote.phase, c.remote.trouble, c.remote.view().name], ['on', false, 'Party']);
  });

  test('an answer that is no token is trouble, not a way in; one that says to wait is waited for', async () => {
    const c = setup();
    for (const body of [{}, { token: TOKEN }, { group: GID }, { token: '', group: GID }, { token: 42, group: GID }, null, 'ok', [TOKEN, GID]]) {
      c.redeemAnswer = json(200, body);
      const one = setup();
      one.redeemAnswer = json(200, body);
      await one.join();
      assert.deepEqual([one.remote.phase, one.remote.trouble, one.remote.token], ['joining', true, ''], JSON.stringify(body));
      one.remote.stop();
    }
    const busy = setup();
    busy.redeemAnswer = refuse(503, 'The server is restarting', { 'Retry-After': '7' });
    await busy.join();
    assert.deepEqual([busy.remote.phase, busy.remote.trouble, busy.timers.pending()[0]], ['joining', true, 7000]);
    busy.redeemAnswer = null;
    await busy.timers.advance(7000);
    await settle(20);
    assert.equal(busy.remote.phase, 'on');
  });

  test('a guest that leaves before it is in asks nothing more', async () => {
    const c = setup();
    c.down = true;
    await c.join();
    c.remote.stop();
    c.down = false;
    await c.timers.advance(60_000);
    assert.deepEqual([c.remote.phase, c.asked.length], ['joining', 1]);
    // It leaves while the trade is under way: the token that comes is not taken, and no group is followed.
    const late = setup();
    let release;
    late.redeemAnswer = new Promise((resolve) => { release = () => resolve(json(200, { token: TOKEN, group: GID, expiresAt: 1_765_000_000_000 })); });
    late.remote.start();
    await settle(5);
    late.remote.stop();
    release();
    await settle(20);
    await late.timers.advance(60_000);
    assert.deepEqual([late.remote.phase, late.remote.token, late.asked.length, late.server.calls.length], ['joining', '', 1, 0]);
  });

  test('the page is told at every turn, and what it is told is how things stand: trouble while there is some, and none after', async () => {
    // In, after a first try that was not answered. (The group's own first state is held back: what the
    // page is told here is the join's own doing.)
    const c = setup();
    c.down = true;
    await c.join();
    assert.deepEqual(c.views, [['joining', true]], 'told that the server did not answer');
    c.down = false;
    c.server.gate = () => new Promise(() => {});
    await c.timers.advance(1000);
    assert.deepEqual([c.views.at(-1), c.views.length, c.remote.token], [['on', false], 2, TOKEN], 'told that it is in, and the trouble is over');
    // No invite after all, and a server that takes no guests: told, with no trouble left standing.
    for (const [what, phase] of [['live', 'ended'], ['off', 'off']]) {
      const one = setup();
      one.down = true;
      await one.join();
      one.down = false;
      one.invite[what] = what === 'off';
      await one.timers.advance(1000);
      assert.deepEqual([one.views.at(-1), one.views.length], [[phase, false], 2], phase);
    }
  });
});

describe('the guest\'s page: an invite that ends', LIMIT, () => {
  test('while the guest waits on the state: the page says so, asks nothing more, and says nothing else', async () => {
    const c = setup();
    await c.join();
    c.invite.live = false;
    c.server.bump();   // the wait is answered: as the real server answers a guest whose invite has ended
    await settle(20);
    // (The fake's long-poll passed the wall when it was asked; what the guest asks next does not.)
    await c.timers.advance(0);
    await settle(20);
    assert.equal(c.remote.phase, 'ended');
    assert.equal(c.remote.view().trouble, false);
    const asked = c.asked.length;
    await c.timers.advance(120_000);
    assert.equal(c.asked.length, asked, 'nothing is asked of a server that has shown the guest out');
    assert.deepEqual(c.notices, []);
  });

  test('on a press: no "that could not be done", only that the invite has ended', async () => {
    const c = setup();
    await c.join();
    // (A volume this page set a moment ago is still held: see below.)
    c.server.gate = (call) => (call.path.endsWith('/volume') ? new Promise(() => {}) : undefined);
    c.remote.setVolume(30);
    c.invite.live = false;
    const told = c.changes;
    c.remote.playPause();
    await settle(20);
    assert.equal(c.remote.phase, 'ended');
    assert.deepEqual(c.notices, []);
    assert.deepEqual([c.changes, c.views.at(-1)], [told + 1, ['ended', false]], 'the page is told, once');
    // And what is pressed after that goes nowhere, and tells the page nothing more: not even the
    // volume's hold, when its time is up.
    const asked = c.asked.length;
    c.remote.next();
    c.remote.setVolume(10);
    c.remote.playPause();
    assert.deepEqual([c.remote.add('Music/a.mp3'), c.remote.remove(0), c.remote.playAt(0)], [false, false, false]);
    await c.timers.advance(5000);
    assert.deepEqual([c.asked.length, c.changes], [asked, told + 1]);
  });

  test('while the server was not answering: the trouble that was shown is over with the invite', async () => {
    const c = setup();
    await c.join();
    // The server goes: the wait that was out ends in nothing, and the page shows trouble.
    c.down = true;
    c.server.bump();
    await settle(20);
    await c.timers.advance(0);
    await settle(20);
    assert.deepEqual([c.remote.phase, c.remote.view().trouble, c.views.at(-1)], ['on', true, ['on', true]]);
    // It is back, and the invite has ended meanwhile.
    c.down = false;
    c.invite.live = false;
    await c.timers.advance(15_000);
    await settle(20);
    assert.deepEqual([c.remote.phase, c.remote.view().trouble, c.views.at(-1)], ['ended', false, ['ended', false]]);
  });

  test('on a read of the library: the same', async () => {
    const c = setup();
    await c.join();
    c.invite.live = false;
    const answer = await c.remote.albums();
    assert.deepEqual([answer.ok, answer.status, c.remote.phase], [false, 401, 'ended']);
    assert.deepEqual(c.notices, []);
    assert.deepEqual(await c.remote.artists(), { ok: false, status: 0, body: null, error: null }, 'and the next read is not even sent');
  });

  test('the group is gone, and the invite (for all the page knows) is not: shown where the group was, not said in passing', async () => {
    const c = setup();
    await c.join();
    c.server.groups.length = 0;
    c.server.bump();
    await settle(20);
    assert.deepEqual([c.remote.phase, c.remote.view().gone, c.remote.view().name], ['on', true, '']);
    assert.deepEqual(c.notices, []);
  });
});

describe('the guest\'s page: what a guest does', LIMIT, () => {
  test('a track is queued by its library path, starts by itself in an empty queue, and the guest is told it was added', async () => {
    const c = setup();
    await c.join();
    assert.equal(c.remote.add('/Music/Tests/01 One.mp3', 'One'), true);
    assert.equal(c.remote.add('Music/Tests/02 Two.mp3'), true);
    assert.deepEqual(c.notices, [], 'a press is a request: nothing is said to be added before the server has said so');
    await c.timers.advance(0);
    await settle(20);
    assert.deepEqual(c.notices, [['remote.added', { title: 'One' }, null], ['remote.added', { title: '02 Two.mp3' }, null]], 'with its title, or the file\'s name where the page has none');
    assert.deepEqual(c.server.bodies('/queue/add'), [{ files: ['Music/Tests/01 One.mp3', 'Music/Tests/02 Two.mp3'], start: true }], 'one request for what was pressed in one go; no leading slash; the server decides whether it starts');
    assert.deepEqual(c.remote.playlist.map((song) => [song.path, song.title, song.artist, song.album, song.error]),
      [['Music/Tests/01 One.mp3', '01 One', 'Someone', 'Something', false], ['Music/Tests/02 Two.mp3', '02 Two', 'Someone', 'Something', false]]);
    const view = c.remote.view();
    assert.deepEqual([view.playing, view.index, view.current.title, view.current.artist, view.current.album, view.current.durationMs], [true, 0, '01 One', 'Someone', 'Something', 180000]);
    // What is no path is not sent.
    for (const odd of ['', '/', undefined, null, 42]) { assert.equal(c.remote.add(odd), false, JSON.stringify(odd)); }
    // What is no name is not said as one: the track is called by its file's.
    const named = c.notices.length;
    for (const [file, title] of [['Music/Tests/06 Six.mp3', 42], ['Music/Tests/07 Seven.mp3', ''], ['Music/Tests/08 Eight.mp3', { title: 'Eight' }], ['Music/Tests/09 Nine.mp3', null]]) { c.remote.add(file, title); }
    await c.timers.advance(0);
    await settle(20);
    assert.deepEqual(c.notices.slice(named).map(([, params]) => params.title), ['06 Six.mp3', '07 Seven.mp3', '08 Eight.mp3', '09 Nine.mp3']);
    // A track the server could not queue is said, by the count, and is not said to be added; one that
    // went with it in the same request is.
    const before = c.notices.length;
    c.remote.add('missing/gone.mp3', 'Gone');
    c.remote.add('Music/Tests/03 Three.mp3', 'Three');
    await c.timers.advance(0);
    await settle(20);
    assert.deepEqual(c.notices.slice(before), [['speakers.noticeSkipped', { n: 1 }, null], ['remote.added', { title: 'Three' }, null]]);
    // A request the server refuses whole: its own words, and nothing is "added".
    c.server.plan.push((call) => (call.path.endsWith('/queue/add') ? refuse(409, 'the queue is full') : undefined));
    const then = c.notices.length;
    c.remote.add('Music/Tests/04 Four.mp3', 'Four');
    await c.timers.advance(0);
    await settle(20);
    assert.deepEqual(c.notices.slice(then), [['speakers.noticeRefused', null, 'the queue is full']]);
    // The same track pressed twice in one go is said for each time it was queued, by its name both times.
    const last = c.notices.length;
    c.remote.add('Music/Tests/05 Five.mp3', 'Five');
    c.remote.add('Music/Tests/05 Five.mp3', 'Five');
    await c.timers.advance(0);
    await settle(20);
    assert.deepEqual(c.notices.slice(last), [['remote.added', { title: 'Five' }, null], ['remote.added', { title: 'Five' }, null]]);
  });

  test('before the group\'s first state has come, a press on play does nothing, and does not fall over', async () => {
    const c = setup();
    c.server.gate = () => new Promise(() => {});
    await c.join();
    assert.deepEqual([c.remote.phase, c.remote.view().name, c.remote.view().playing], ['on', '', false]);
    const sent = c.server.calls.length;
    assert.doesNotThrow(() => { c.remote.playPause(); });
    await settle(20);
    assert.equal(c.server.calls.length, sent, 'nothing is asked for a group the page knows nothing of yet');
  });

  test('play or pause by what the group is doing; skip; jump to a track and remove one, each by its id', async () => {
    const c = setup();
    await c.join();
    for (const file of ['Music/a.mp3', 'Music/b.mp3', 'Music/c.mp3']) { c.remote.add(file); }
    await c.timers.advance(0);
    await settle(20);
    const ids = c.group.items.map((item) => item.id);
    const from = c.sent().length;
    c.remote.playPause();
    await settle(20);
    assert.equal(c.remote.view().playing, false, 'it was playing: paused');
    c.remote.playPause();
    await settle(20);
    assert.equal(c.remote.view().playing, true);
    c.remote.next();
    await settle(20);
    assert.equal(c.remote.view().index, 1);
    c.remote.previous();
    await settle(20);
    assert.equal(c.remote.view().index, 0);
    assert.equal(c.remote.playAt(2), true);
    await settle(20);
    assert.deepEqual([c.remote.view().index, c.remote.view().current.id], [2, ids[2]]);
    assert.equal(c.remote.remove(0), true);
    await settle(20);
    assert.deepEqual(c.remote.playlist.map((song) => song.groupItem), [ids[1], ids[2]]);
    assert.deepEqual(c.sent(from).filter((line) => line.startsWith('POST ')), ['pause', 'play', 'next', 'previous', 'queue/play', 'queue/remove'].map((name) => `POST /groups/${GID}/${name}`));
    assert.deepEqual([c.server.bodies('/queue/play'), c.server.bodies('/queue/remove')], [[{ id: ids[2] }], [{ ids: [ids[0]] }]]);
    // A row that is not there is not asked for.
    assert.deepEqual([c.remote.playAt(9), c.remote.remove(-1), c.remote.remove(9)], [false, false, false]);
  });

  test('a press on the bar goes to that place in the track the group is on, and names the track', async () => {
    const c = setup();
    await c.join();
    c.remote.seekToFraction(0.5);
    await c.timers.advance(1000);
    assert.deepEqual(c.server.bodies('/seek'), [], 'with nothing queued there is no place to go to');
    c.remote.add('Music/a.mp3');
    await c.timers.advance(0);
    await settle(20);
    const id = c.group.items[0].id;
    c.remote.seekToFraction(0.5);
    await c.timers.advance(1000);
    c.remote.seekToFraction(7);
    await c.timers.advance(1000);
    c.remote.seekToFraction(-3);
    await c.timers.advance(1000);
    assert.deepEqual(c.server.bodies('/seek'), [{ positionMs: 90000, item: id }, { positionMs: 180000, item: id }, { positionMs: 0, item: id }]);
    for (const odd of [NaN, Infinity, undefined, 'half']) { c.remote.seekToFraction(odd); }
    await c.timers.advance(1000);
    assert.equal(c.server.bodies('/seek').length, 3, 'what is no place is not sent');
  });

  test('where the group is in its track moves on while it plays', async () => {
    const c = setup();
    await c.join();
    assert.equal(c.remote.ms(), 0);
    c.remote.add('Music/a.mp3');
    await c.timers.advance(0);
    await settle(20);
    const at = c.remote.ms();
    await c.timers.advance(2500);
    assert.equal(c.remote.ms(), at + 2500);
  });

  test('the volume: shown as set at once, one request at a time, and the state\'s again a moment later', async () => {
    const c = setup();
    await c.join();
    assert.equal(c.remote.setVolume('30'), 30);
    assert.equal(c.remote.view().volume, 30, 'before the server has said anything');
    for (const value of [31, 32, 33.6]) { c.remote.setVolume(value); }
    assert.equal(c.remote.view().volume, 34);
    await c.timers.advance(400);
    assert.deepEqual(c.server.bodies('/volume'), [{ volume: 30 }, { volume: 34 }], 'the first, and the last of what was set meanwhile');
    // Another page sets it while this one's is still held: this page shows its own until the moment is over.
    c.group.volume = 80;
    c.server.bump();
    await settle(20);
    assert.equal(c.remote.view().volume, 34);
    await c.timers.advance(REMOTE.HELD_MS);
    assert.equal(c.remote.view().volume, 80);
    // What is no volume is one within the scale.
    assert.deepEqual([c.remote.setVolume(140), c.remote.setVolume(-5), c.remote.setVolume('x')], [100, 0, 0]);
  });

  test('the page is told when a volume is set here, and when its hold is over: once, when the last one is', async () => {
    const c = setup();
    await c.join();
    // (The server is slow to take it: nothing but this page's own doing changes what is shown.)
    c.server.gate = (call) => (call.path.endsWith('/volume') ? new Promise(() => {}) : undefined);
    let told = c.changes;
    assert.equal(c.remote.setVolume(10), 10);
    assert.equal(c.changes, told + 1, 'at once: a mute is shown by this alone');
    await c.timers.advance(1000);
    c.remote.setVolume(20);
    told = c.changes;
    // The first hold's time is up. It was begun anew since: the slider does not jump back yet.
    await c.timers.advance(REMOTE.HELD_MS - 1000);
    assert.deepEqual([c.remote.view().volume, c.changes], [20, told]);
    await c.timers.advance(999);
    assert.deepEqual([c.remote.view().volume, c.changes], [20, told], 'a millisecond before the second one\'s');
    await c.timers.advance(1);
    assert.deepEqual([c.remote.view().volume, c.changes], [50, told + 1], 'the state\'s volume again, and the page is told so');
    assert.equal(REMOTE.HELD_MS, 1500);
  });

  test('mute goes to nothing and back to what it was; from a group this page has only seen silent, to a quiet volume', async () => {
    const c = setup();
    await c.join();
    c.remote.toggleMute();
    assert.equal(c.remote.view().volume, 0);
    await c.timers.advance(REMOTE.HELD_MS + 500);
    c.remote.toggleMute();
    assert.equal(c.remote.view().volume, 50, 'back to what it was when this page muted it');
    await c.timers.advance(REMOTE.HELD_MS + 500);
    assert.deepEqual(c.server.bodies('/volume'), [{ volume: 0 }, { volume: 50 }]);

    const quiet = setup();
    quiet.group.volume = 0;
    await quiet.join();
    quiet.remote.toggleMute();
    assert.equal(quiet.remote.view().volume, REMOTE.QUIET_VOLUME, 'not to full: it is a whole house that gets louder');
    assert.equal(REMOTE.QUIET_VOLUME, 20);
    // Seen louder since, and silenced by another page: back to what this page last saw.
    const seen = setup();
    await seen.join();
    seen.group.volume = 65;
    seen.server.bump();
    await settle(20);
    seen.group.volume = 0;
    seen.server.bump();
    await settle(20);
    const told = seen.changes;
    seen.remote.toggleMute();
    assert.deepEqual([seen.remote.view().volume, seen.changes], [65, told + 1], 'and the page is told at once: it does not set what it shows by itself here');
    // What this page set itself counts as seen, though no state has said so yet (the server is slow
    // to take it): a group that was silent, set to 30 here, and silent again when the hold is over.
    const own = setup();
    own.group.volume = 0;
    await own.join();
    own.server.gate = (call) => (call.path.endsWith('/volume') ? new Promise(() => {}) : undefined);
    own.remote.setVolume(30);
    await own.timers.advance(REMOTE.HELD_MS + 1);
    assert.equal(own.remote.view().volume, 0, 'the state still says nothing');
    own.remote.toggleMute();
    assert.equal(own.remote.view().volume, 30);
  });

  test('a group none of whose speakers can be set has no volume to set', async () => {
    const c = setup();
    c.group.volume = null;
    await c.join();
    assert.deepEqual([c.remote.view().volume, c.remote.view().canVolume], [null, false]);
    c.remote.toggleMute();
    await c.timers.advance(2000);
    assert.deepEqual(c.server.bodies('/volume'), []);
  });

  test('what the server refuses is said in its words; what the page shows of the group is the server\'s', async () => {
    const c = setup();
    await c.join();
    c.remote.playPause();   // nothing is queued
    await settle(20);
    assert.deepEqual(c.notices, [['speakers.noticeRefused', null, 'nothing is queued']]);
    // A track with no title in its tags is called by its file's name; how many are listening is the group's.
    c.server.edit(c.group, (g) => { g.items.push(c.server.item('Music/untitled track.flac', { title: null, artist: null, album: null, art: 'art.jpg' })); g.currentId = g.items[0].id; g.listening = 3; });
    await settle(20);
    const view = c.remote.view();
    assert.deepEqual([view.current.title, view.current.artist, view.current.album, view.current.art, view.listening], ['untitled track.flac', null, null, 'art.jpg', 3]);
    assert.deepEqual(c.remote.playlist.map((song) => [song.title, song.artist, song.album, song.art, song.durationMs]), [['untitled track.flac', null, null, 'art.jpg', 180000]]);
  });

  test('a guest that has left asks nothing more', async () => {
    const c = setup();
    await c.join();
    c.remote.stop();
    const asked = c.asked.length;
    c.server.bump();
    await c.timers.advance(60_000);
    assert.equal(c.asked.length, asked);
  });

  test('a mistake in what the page does with a change or a notice is the page\'s own: the guest is in all the same', async () => {
    const logged = [];
    const realError = console.error;
    console.error = (...args) => { logged.push(args); };
    try {
      const timers = fakeTimers();
      const c = setup();
      let told = 0;
      const remote = REMOTE.createRemote({
        fetch: c.fetch, timers, clock: timers.clock, base: '../', code: CODE,
        onChange: () => { told += 1; throw new Error('the page fell over'); },
        onNotice: () => { throw new Error('and again'); },
      });
      remote.start();
      await settle(20);
      assert.deepEqual([remote.phase, remote.view().name], ['on', 'Party']);
      remote.playPause();   // nothing is queued: a refusal, which is a notice
      await settle(20);
      assert.equal(remote.add('Music/a.mp3', 'A'), true);
      await timers.advance(0);
      await settle(20);
      assert.deepEqual([remote.view().playing, remote.playlist.length], [true, 1], 'and what it presses is done');
      assert.ok(told >= 3 && logged.length >= told, `${told} changes, ${logged.length} lines`);
      assert.ok(logged.every((args) => args[0] === 'remote: the page threw' || args[0] === 'multiroom: a listener threw'), 'said in the console, where a developer looks');
      assert.ok(logged.some((args) => args[0] === 'remote: the page threw' && args[1] instanceof Error && args[1].message === 'and again'));
      remote.stop();
    } finally {
      console.error = realError;
    }
  });
});

describe('the guest\'s page: the library', LIMIT, () => {
  test('read the way the page shows it, with the guest\'s token, by relative address', async () => {
    const c = setup();
    await c.join();
    assert.deepEqual((await c.remote.explore('')).body.directories, [{ name: 'Music' }]);
    assert.deepEqual((await c.remote.explore(undefined)).body.path, '/');
    const folder = (await c.remote.explore('Music/Tests/')).body;
    assert.equal(REMOTE.libraryPath(folder.path, folder.files[0].name), 'Music/Tests/a song.mp3');
    assert.deepEqual((await c.remote.albums()).body.albums[0].name, 'Tests');
    // An album is named with whose album it is (`album_artist`), which is not `artist`: that one
    // narrows it to one artist's tracks. What is not known is not sent.
    assert.equal((await c.remote.albumSongs({ album: 'Tests', albumArtist: 'Various Artists', year: 2020 })).body[0].filepath, 'Music/Tests/01.mp3');
    await c.remote.albumSongs({ album: 'Tests', artist: 'The Rooms' });
    await c.remote.albumSongs({ album: 'Tests', albumArtist: null, artist: null, year: null });
    await c.remote.albumSongs({ album: 'Tests', albumArtist: 'Various Artists', artist: 'The Rooms', year: 1999 });
    assert.deepEqual((await c.remote.artists()).body.artists, ['The Rooms']);
    await c.remote.artistAlbums('The Rooms');
    assert.equal((await c.remote.search('one')).body.title[0].filepath, 'Music/Tests/01.mp3');
    assert.deepEqual(c.library, [
      ['/api/v1/file-explorer', { directory: '' }], ['/api/v1/file-explorer', { directory: '' }], ['/api/v1/file-explorer', { directory: 'Music/Tests/' }],
      ['/api/v1/db/albums', {}],
      ['/api/v1/db/album-songs', { album: 'Tests', album_artist: 'Various Artists', year: 2020 }], ['/api/v1/db/album-songs', { album: 'Tests', artist: 'The Rooms' }],
      ['/api/v1/db/album-songs', { album: 'Tests' }], ['/api/v1/db/album-songs', { album: 'Tests', album_artist: 'Various Artists', artist: 'The Rooms', year: 1999 }],
      ['/api/v1/db/artists', {}], ['/api/v1/db/artists-albums', { artist: 'The Rooms' }], ['/api/v1/db/search', { search: 'one' }],
    ]);
    assert.deepEqual(c.notices, []);
  });

  test('a read the page no longer wants says nothing when it fails', async () => {
    const c = setup();
    await c.join();
    c.fails = refuse(500, 'the disk is on fire');
    await c.remote.albums(() => false);
    await c.remote.explore('Music/', () => false);
    assert.deepEqual(c.notices, []);
    await c.remote.albums(() => true);
    assert.deepEqual(c.notices, [['speakers.noticeRefused', null, 'the disk is on fire']]);
  });

  test('what could not be read is said once, in the server\'s words; a server that is not there, as that', async () => {
    const c = setup();
    await c.join();
    c.fails = refuse(403, 'Forbidden');
    const answer = await c.remote.albums();
    assert.deepEqual([answer.ok, answer.status, answer.error], [false, 403, 'Forbidden']);
    c.fails = json(500, 'not JSON an object');
    await c.remote.artists();
    // An answer that is no JSON at all (a proxy's own page): its status says what it was, and no words are made up for it.
    c.fails = { ok: false, status: 502, headers: { get: () => null }, json: () => Promise.reject(new SyntaxError('Unexpected token < in JSON')) };
    assert.deepEqual(await c.remote.albums(), { ok: false, status: 502, body: null, error: null });
    // One that is a list is not read as an error's own words, whatever it holds.
    c.fails = json(500, Object.assign(['x'], { error: 'not a sentence of the server\'s' }));
    assert.equal((await c.remote.albums()).error, null);
    c.fails = null;
    c.down = true;
    const gone = await c.remote.search('x');
    assert.deepEqual([gone.ok, gone.status], [false, 0]);
    assert.deepEqual(c.notices, [['speakers.noticeRefused', null, 'Forbidden'], ['speakers.noticeRefused', null, null], ['speakers.noticeRefused', null, null], ['speakers.noticeRefused', null, null], ['speakers.noticeOffline', null, null]]);
    assert.equal(c.remote.phase, 'on', 'none of that ends anything');
  });

  test('before the guest is in, nothing is read', async () => {
    const c = setup();
    assert.deepEqual(await c.remote.albums(), { ok: false, status: 0, body: null, error: null });
    assert.deepEqual([c.asked, c.notices], [[], []]);
  });

  test('a cover\'s address carries the token, which a picture cannot send any other way', async () => {
    const c = setup();
    assert.equal(c.remote.artUrl('cover.jpg'), null, 'none before there is a token');
    await c.join();
    assert.equal(c.remote.artUrl('cover 1.jpg'), `../album-art/cover%201.jpg?compress=s&token=${encodeURIComponent(TOKEN)}`);
    assert.equal(c.remote.artUrl('a/b?c#d.jpg'), `../album-art/a%2Fb%3Fc%23d.jpg?compress=s&token=${encodeURIComponent(TOKEN)}`, 'one part of the address, whatever the name holds');
    for (const none of [null, undefined, '']) { assert.equal(c.remote.artUrl(none), null); }
  });
});

describe('the guest\'s page: walking through the library', LIMIT, () => {
  /** A guest that is in, with the library's browser on it. hold(path): the next answer for that path waits until what it returns is called. */
  async function browsing() {
    const c = setup();
    await c.join();
    c.drawn = 0;
    // (`shots`: what the page could see at each change it was told of. told(): the last of them is how things stand now.)
    c.shots = [];
    const shot = () => [c.browser.view, c.browser.loading, c.browser.items.length, c.browser.results === null ? null : Object.values(c.browser.results).map((list) => list.length), c.browser.canGoBack, c.browser.tab];
    c.browser = REMOTE.createBrowser({ remote: c.remote, onChange: () => { c.drawn += 1; c.shots.push(shot()); } });
    c.told = (what) => { assert.deepEqual(c.shots.at(-1), shot(), `the page was last told how things stand: ${what}`); };
    c.hold = (path) => {
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      const was = c.slow;
      c.slow = (asked, body) => {
        if (asked !== path) { return was ? was(asked, body) : undefined; }
        c.slow = was;   // the next one only
        return gate;
      };
      return release;
    };
    return c;
  }
  const names = (items) => items.map((item) => (typeof item === 'string' ? item : item.name));

  test('files: the libraries, into a folder and out again, each file with the path the group takes', async () => {
    const c = await browsing();
    assert.deepEqual([c.browser.view, c.browser.tab, c.browser.title(), c.browser.loading, c.browser.canGoBack, c.browser.items], ['files', 'files', { key: 'nav.fileExplorer' }, false, false, []]);
    const opening = c.browser.open('files');
    assert.equal(c.browser.loading, true, 'asked for, and not there yet');
    await opening;
    assert.deepEqual([c.browser.items, c.browser.loading], [[{ type: 'directory', name: 'Music' }], false]);
    await c.browser.enter('Music');
    assert.deepEqual(c.browser.items, [{ type: 'directory', name: 'Deeper' }, { type: 'file', name: 'a song.mp3', path: 'Music/a song.mp3' }]);
    assert.deepEqual([c.browser.title(), c.browser.canGoBack, c.browser.folder], [{ text: 'Music' }, true, ['Music']]);
    await c.browser.enter('Deeper');
    assert.deepEqual([c.library.at(-1), c.browser.items[1].path, c.browser.title()], [['/api/v1/file-explorer', { directory: 'Music/Deeper/' }], 'Music/Deeper/a song.mp3', { text: 'Deeper' }]);
    await c.browser.back();
    assert.deepEqual([c.browser.folder, c.library.at(-1)[1]], [['Music'], { directory: 'Music/' }]);
    await c.browser.back();
    assert.deepEqual([c.browser.folder, c.browser.canGoBack, c.browser.items], [[], false, [{ type: 'directory', name: 'Music' }]]);
    const asked = c.library.length;
    await c.browser.back();
    assert.equal(c.library.length, asked, 'with nowhere to go back to, nothing is asked');
    // What is no folder is not gone into, and only in the list of files.
    for (const odd of ['', undefined, null, 7]) { await c.browser.enter(odd); }
    await c.browser.open('queue');
    await c.browser.enter('Music');
    assert.deepEqual([c.library.length, c.browser.view, c.browser.folder], [asked, 'queue', []]);
    assert.ok(c.drawn > 6, 'and the page is told every time');
  });

  test('an album is asked for as whose album it is; from an artist\'s albums, as that artist\'s tracks on it', async () => {
    const c = await browsing();
    await c.browser.open('albums');
    assert.deepEqual([names(c.browser.items), c.browser.title(), c.browser.tab], [['Tests', 'Later'], { key: 'nav.albums' }, 'albums']);
    // A compilation is "Various Artists"' album, and no track on it is BY them: that name is sent as
    // whose album it is, never as the artist, or its list of tracks would be empty.
    await c.browser.openAlbum(c.browser.items[0]);
    assert.deepEqual(c.library.at(-1), ['/api/v1/db/album-songs', { album: 'Tests', album_artist: 'Various Artists', year: 2020 }]);
    assert.deepEqual([c.browser.view, c.browser.tab, c.browser.title(), c.browser.canGoBack, c.browser.items.map((song) => song.filepath)], ['albumSongs', 'albums', { text: 'Tests' }, true, ['Music/Tests/01.mp3']]);
    assert.deepEqual(c.browser.album, { name: 'Tests', albumArtist: 'Various Artists', artist: null, year: 2020 });
    const asked = c.library.length;
    await c.browser.back();
    assert.deepEqual([c.browser.view, names(c.browser.items), c.browser.canGoBack, c.library.length], ['albums', ['Tests', 'Later'], false, asked], 'back to the list as it was, with nothing asked');
    // What an album does not say is not sent.
    await c.browser.openAlbum(c.browser.items[1]);
    assert.deepEqual(c.library.at(-1), ['/api/v1/db/album-songs', { album: 'Later' }]);
    // By way of an artist: that artist's albums, and on one of them that artist's tracks.
    await c.browser.open('artists');
    assert.deepEqual([c.browser.items, c.browser.title(), c.browser.canGoBack], [['The Rooms'], { key: 'nav.artists' }, false]);
    await c.browser.openArtist('The Rooms');
    assert.deepEqual([c.library.at(-1), c.browser.view, c.browser.tab, c.browser.title(), c.browser.artist], [['/api/v1/db/artists-albums', { artist: 'The Rooms' }], 'artistAlbums', 'artists', { text: 'The Rooms' }, 'The Rooms']);
    await c.browser.openAlbum(c.browser.items[0]);
    assert.deepEqual(c.library.at(-1), ['/api/v1/db/album-songs', { album: 'Tests', album_artist: 'Various Artists', artist: 'The Rooms', year: 2020 }]);
    assert.deepEqual([c.browser.view, c.browser.tab], ['albumSongs', 'artists']);
    await c.browser.back();
    assert.deepEqual([c.browser.view, c.browser.title()], ['artistAlbums', { text: 'The Rooms' }]);
    await c.browser.back();
    assert.deepEqual([c.browser.view, c.browser.items, c.browser.canGoBack], ['artists', ['The Rooms'], false]);
    // What is no album or no artist is not asked for. (A card with no name is none here: see the next test.)
    const then = c.library.length;
    for (const odd of [null, undefined, {}, { name: 5 }, 'Tests', { name: null, album_artist: 'The Rooms' }]) { await c.browser.openAlbum(odd); }
    for (const odd of ['', null, undefined, { name: 'x' }]) { await c.browser.openArtist(odd); }
    assert.equal(c.library.length, then);
  });

  test('an artist\'s tracks that are on no album are one card with no name: opened, they are that artist\'s tracks on no album', async () => {
    // (The server lists them last among an artist's albums, with `name: null`, and takes "no album"
    // of an artist as the question for them. The card was drawn, as "Unknown album", and did nothing.)
    const c = await browsing();
    await c.browser.open('artists');
    await c.browser.openArtist('The Rooms');
    const loose = c.browser.items.at(-1);
    assert.deepEqual([names(c.browser.items), loose.name], [['Tests', null], null]);
    await c.browser.openAlbum(loose);
    assert.deepEqual(c.library.at(-1), ['/api/v1/db/album-songs', { album: null, artist: 'The Rooms' }], 'no album, of that artist: not whose album it is, and no year');
    assert.deepEqual([c.browser.view, c.browser.tab, c.browser.title(), c.browser.canGoBack, c.browser.items.map((song) => song.filepath)], ['albumSongs', 'artists', { key: 'remote.unknownAlbum' }, true, ['Music/Tests/01.mp3']]);
    assert.deepEqual(c.browser.album, { name: null, albumArtist: null, artist: 'The Rooms', year: null });
    c.told('the tracks are shown');
    await c.browser.back();
    assert.deepEqual([c.browser.view, c.browser.title(), names(c.browser.items)], ['artistAlbums', { text: 'The Rooms' }, ['Tests', null]]);
    // Only there. In the list of all albums, or among what a search found, a card with no name is no album to open.
    await c.browser.open('albums');
    const asked = c.library.length;
    await c.browser.openAlbum({ name: null, album_artist: 'The Rooms', year: null });
    await c.browser.open('search');
    await c.browser.openAlbum({ name: null, album_artist: 'The Rooms', year: null });
    assert.deepEqual([c.library.length, c.browser.view], [asked, 'search']);
    // An album whose name is nothing, where one is listed all the same: titled as unknown, not as nothing.
    await c.browser.open('albums');
    await c.browser.openAlbum({ name: '', album_artist: null, year: null });
    assert.deepEqual([c.browser.view, c.browser.title()], ['albumSongs', { key: 'remote.unknownAlbum' }]);
  });

  test('the page is told of every step: that a list is on its way, and how things stand when it has come', async () => {
    const c = await browsing();
    let from = c.shots.length;
    const during = () => c.shots.slice(from).map(([view, loading]) => `${view}${loading ? ' …' : ''}`);
    await c.browser.open('albums');
    assert.deepEqual(during(), ['albums', 'albums …', 'albums'], 'the tab at once, then that its list is on its way, then the list');
    c.told('the albums');
    from = c.shots.length;
    await c.browser.openAlbum(c.browser.items[0]);
    assert.deepEqual(during(), ['albums …', 'albumSongs']);
    c.told('an album\'s tracks');
    await c.browser.back();
    c.told('back from an album');
    for (const [what, go] of [
      ['files', () => c.browser.open('files')], ['a folder', () => c.browser.enter('Music')], ['out of a folder', () => c.browser.back()],
      ['artists', () => c.browser.open('artists')], ['an artist\'s albums', () => c.browser.openArtist('The Rooms')], ['back from an artist', () => c.browser.back()],
      ['the search', () => c.browser.open('search')], ['what was found', () => c.browser.search('one')],
    ]) {
      const before = c.shots.length;
      await go();
      assert.ok(c.shots.length > before, what);
      c.told(what);
    }
    // A tab that has no list to wait for is shown by the one telling there is.
    from = c.shots.length;
    await c.browser.open('queue');
    assert.deepEqual(during(), ['queue']);
    c.told('the queue\'s tab');
  });

  test('a search: what the server found, as the page lists it, and from there into an artist or an album', async () => {
    const c = await browsing();
    await c.browser.search('one');
    assert.equal(c.library.length, 0, 'only where the search is');
    await c.browser.open('search');
    assert.deepEqual([c.browser.view, c.browser.results, c.browser.title(), c.library.length], ['search', null, null, 0]);
    for (const nothing of ['', '   ', undefined, null, 7]) { await c.browser.search(nothing); }
    assert.equal(c.library.length, 0);
    await c.browser.search('  one ');
    assert.deepEqual(c.library.at(-1), ['/api/v1/db/search', { search: 'one' }]);
    assert.deepEqual(c.browser.results, {
      artists: ['The Rooms'],
      albums: [{ name: 'Tests', album_artist: 'Various Artists', year: 2020 }],
      title: [{ path: 'Music/Tests/01.mp3', name: 'The Rooms - One' }],
      // (A file's name in the server's answer is its whole path: the last part of it is what is shown.)
      files: [{ path: 'Music/Tests/01.mp3', name: '01.mp3' }],
    });
    // An album that was found: asked for as whose album it is (a compilation would show no tracks otherwise).
    await c.browser.openAlbum(c.browser.results.albums[0]);
    assert.deepEqual(c.library.at(-1), ['/api/v1/db/album-songs', { album: 'Tests', album_artist: 'Various Artists', year: 2020 }]);
    // (The tab is still the one the guest came in by: it is where Back ends up.)
    assert.deepEqual([c.browser.view, c.browser.tab, c.browser.canGoBack], ['albumSongs', 'search', true]);
    await c.browser.back();
    assert.deepEqual([c.browser.view, c.browser.results.artists, c.browser.canGoBack], ['search', ['The Rooms'], false], 'back to what was found');
    await c.browser.openArtist(c.browser.results.artists[0]);
    assert.deepEqual([c.browser.view, c.browser.tab], ['artistAlbums', 'search']);
    await c.browser.openAlbum(c.browser.items[0]);
    assert.deepEqual([c.browser.view, c.browser.tab, c.library.at(-1)[1].artist], ['albumSongs', 'search', 'The Rooms']);
    await c.browser.back();
    await c.browser.back();
    assert.deepEqual([c.browser.view, c.browser.tab, c.browser.canGoBack], ['search', 'search', false]);
    // What is not as the server gives it is left out, not shown as something to press.
    c.fails = json(200, { artists: 'x', albums: [null, { name: 5 }, 'Tests'], title: [{ name: 'no path' }, { filepath: '' }, null], files: [{ filepath: 'a/b.mp3', name: '' }] });
    await c.browser.search('odd');
    assert.deepEqual(c.browser.results, { artists: [], albums: [], title: [], files: [{ path: 'a/b.mp3', name: 'b.mp3' }] });
    c.fails = json(200, 'not a list of anything');
    await c.browser.search('odder');
    assert.equal(c.browser.results, null);
  });

  test('an answer that comes after the guest has gone somewhere else is dropped whole', async () => {
    const c = await browsing();
    await c.browser.open('files');
    // Into a folder (slow), then the Albums tab (quick): the folder's files are not shown as albums to press.
    let release = c.hold('/api/v1/file-explorer');
    let slow = c.browser.enter('Music');
    await settle(5);
    assert.equal(c.browser.loading, true);
    await c.browser.open('albums');
    assert.deepEqual([c.browser.view, names(c.browser.items), c.browser.loading], ['albums', ['Tests', 'Later'], false]);
    release();
    await slow;
    await settle(5);
    assert.deepEqual([c.browser.view, names(c.browser.items), c.browser.loading, c.browser.title(), c.browser.folder], ['albums', ['Tests', 'Later'], false, { key: 'nav.albums' }, []]);

    // An album (slow), then the Artists tab: the page is not pulled back to the album, and Back has nothing of it.
    release = c.hold('/api/v1/db/album-songs');
    slow = c.browser.openAlbum(c.browser.items[0]);
    await settle(5);
    await c.browser.open('artists');
    release();
    await slow;
    await settle(5);
    assert.deepEqual([c.browser.view, c.browser.items, c.browser.canGoBack, c.browser.album, c.browser.loading], ['artists', ['The Rooms'], false, null, false]);

    // Into a folder (slow), then Back at once: the list is the one Back asked for, under its own title.
    await c.browser.open('files');
    await c.browser.enter('Music');
    release = c.hold('/api/v1/file-explorer');
    slow = c.browser.enter('Deeper');
    await settle(5);
    await c.browser.back();
    release();
    await slow;
    await settle(5);
    assert.deepEqual([c.browser.folder, c.browser.title(), c.browser.items.map((item) => item.path || item.name)], [['Music'], { text: 'Music' }, ['Deeper', 'Music/a song.mp3']]);
  });

  test('so is every other kind of list: a late one neither empties what is shown nor tells the page anything', async () => {
    const c = await browsing();
    // The albums (slow), then the files: the files are not emptied when the albums come.
    let release = c.hold('/api/v1/db/albums');
    let slow = c.browser.open('albums');
    await settle(5);
    await c.browser.open('files');
    let told = c.shots.length;
    release();
    await slow;
    await settle(5);
    assert.deepEqual([c.browser.view, names(c.browser.items), c.shots.length], ['files', ['Music'], told]);

    // An artist (slow), then the Albums tab: not pulled to the artist, and nothing of it to go back to.
    await c.browser.open('artists');
    release = c.hold('/api/v1/db/artists-albums');
    slow = c.browser.openArtist('The Rooms');
    await settle(5);
    await c.browser.open('albums');
    told = c.shots.length;
    release();
    await slow;
    await settle(5);
    assert.deepEqual([c.browser.view, names(c.browser.items), c.browser.artist, c.browser.canGoBack, c.shots.length], ['albums', ['Tests', 'Later'], null, false, told]);

    // Two searches, the first of them the slower: what is shown is what the second found.
    await c.browser.open('search');
    release = c.hold('/api/v1/db/search');
    slow = c.browser.search('slow');
    await settle(5);
    c.fails = json(200, { artists: [{ name: 'Found Second' }], albums: [], title: [], files: [] });
    await c.browser.search('quick');
    c.fails = null;
    told = c.shots.length;
    release();
    await slow;
    await settle(5);
    assert.deepEqual([c.browser.results.artists, c.browser.loading, c.shots.length], [['Found Second'], false, told]);
    assert.deepEqual(c.library.slice(-2).map(([, body]) => body.search), ['slow', 'quick']);
  });

  test('Back with nowhere to go back to changes nothing, and Back from a list that is on its way lets go of it', async () => {
    const c = await browsing();
    // A tab's own list is on its way, and Back is pressed (there is nothing behind a tab): the list still comes.
    let release = c.hold('/api/v1/db/albums');
    let slow = c.browser.open('albums');
    await settle(5);
    const told = c.shots.length;
    await c.browser.back();
    assert.deepEqual([c.browser.loading, c.shots.length], [true, told], 'nothing was let go of, and nothing said');
    release();
    await slow;
    assert.deepEqual([c.browser.view, names(c.browser.items), c.browser.loading], ['albums', ['Tests', 'Later'], false]);

    // An artist's album is on its way, and Back is pressed: back at the artists, and the album does not come after all.
    await c.browser.open('artists');
    await c.browser.openArtist('The Rooms');
    release = c.hold('/api/v1/db/album-songs');
    slow = c.browser.openAlbum(c.browser.items[0]);
    await settle(5);
    assert.equal(c.browser.loading, true);
    await c.browser.back();
    assert.deepEqual([c.browser.view, c.browser.loading, c.browser.items, c.browser.canGoBack], ['artists', false, ['The Rooms'], false], 'not left "on its way" for ever');
    c.told('back at the artists');
    release();
    await slow;
    await settle(5);
    assert.deepEqual([c.browser.view, c.browser.album, c.browser.canGoBack], ['artists', null, false]);
  });

  test('what a list holds that is no row of it is left out, and a list that cannot be read is one of nothing', async () => {
    const c = await browsing();
    await c.browser.open('albums');
    // An album's tracks: only what has a path can be queued.
    c.fails = json(200, [null, { filepath: 5 }, {}, 'Music/x.mp3', { filepath: 'Music/Tests/01.mp3', metadata: null }]);
    await c.browser.openAlbum(c.browser.items[0]);
    assert.deepEqual(c.browser.items, [{ filepath: 'Music/Tests/01.mp3', metadata: null }]);
    c.fails = json(200, { not: 'a list' });
    await c.browser.back();
    await c.browser.openAlbum(c.browser.items[0]);
    assert.deepEqual([c.browser.view, c.browser.items], ['albumSongs', []]);
    // An artist whose albums cannot be read: an artist with none to show, with the way back; said once.
    c.fails = null;
    await c.browser.open('artists');
    const said = c.notices.length;
    c.fails = refuse(500, 'no');
    await c.browser.openArtist('The Rooms');
    assert.deepEqual([c.browser.view, c.browser.items, c.browser.title(), c.browser.canGoBack, c.notices.length], ['artistAlbums', [], { text: 'The Rooms' }, true, said + 1]);
    for (const body of [null, 'albums', { albums: 'none' }, []]) {
      c.fails = json(200, body);
      await c.browser.back();
      await c.browser.openArtist('The Rooms');
      assert.deepEqual([c.browser.view, c.browser.items], ['artistAlbums', []], JSON.stringify(body));
    }
    // What a search found: an artist is a name, and what has none is no artist to press.
    c.fails = json(200, { artists: [{ name: '' }, { name: 5 }, {}, null, { name: 'Real' }], albums: [], title: [], files: [] });
    await c.browser.open('search');
    await c.browser.search('names');
    assert.deepEqual(c.browser.results.artists, ['Real']);
    // The lists of a tab: what is no list is a list of nothing.
    for (const body of [null, 'x', { albums: 'none' }, { artists: ['The Rooms'] }]) {
      c.fails = json(200, body);
      await c.browser.open('albums');
      assert.deepEqual(c.browser.items, [], JSON.stringify(body));
    }
  });

  test('the list is "on its way" until the one that was asked for last has come: a late answer does not end that', async () => {
    const c = await browsing();
    const first = c.hold('/api/v1/file-explorer');
    const files = c.browser.open('files');
    await settle(5);
    const second = c.hold('/api/v1/db/albums');
    const albums = c.browser.open('albums');
    await settle(5);
    assert.equal(c.browser.loading, true);
    first();
    await files;
    await settle(5);
    assert.deepEqual([c.browser.loading, c.browser.view, c.browser.items], [true, 'albums', []], 'the one that was asked for last is still on its way');
    second();
    await albums;
    assert.deepEqual([c.browser.loading, names(c.browser.items)], [false, ['Tests', 'Later']]);
    // A tab with no list of its own ends the waiting at once, and what comes later is nobody's.
    const third = c.hold('/api/v1/db/artists');
    const artists = c.browser.open('artists');
    await settle(5);
    await c.browser.open('queue');
    assert.deepEqual([c.browser.loading, c.browser.view], [false, 'queue']);
    third();
    await artists;
    await settle(5);
    assert.deepEqual([c.browser.view, c.browser.items], ['queue', []]);
  });

  test('a list that could not be read is empty, and said once; one the guest has left is not complained about', async () => {
    const c = await browsing();
    c.fails = refuse(403, 'Forbidden');
    await c.browser.open('albums');
    assert.deepEqual([c.browser.items, c.browser.loading, c.notices], [[], false, [['speakers.noticeRefused', null, 'Forbidden']]]);
    // An album that cannot be read is not gone into.
    c.fails = null;
    await c.browser.open('albums');
    c.fails = refuse(500, 'no');
    await c.browser.openAlbum(c.browser.items[0]);
    assert.deepEqual([c.browser.view, c.browser.items, c.browser.canGoBack], ['albumSongs', [], true], 'shown as an album with nothing on it, with the way back');
    assert.equal(c.notices.length, 2);
    // Slow, failing, and left: nothing is said of it.
    c.fails = null;
    await c.browser.open('files');
    const release = c.hold('/api/v1/file-explorer');
    const slow = c.browser.enter('Music');
    await settle(5);
    c.fails = refuse(500, 'the disk is on fire');
    await c.browser.open('search');
    release();
    await slow;
    await settle(5);
    assert.equal(c.notices.length, 2);
    // Odd answers are lists of nothing.
    c.fails = json(200, { path: '/x/', directories: 'none', files: [] });
    await c.browser.open('files');
    assert.deepEqual(c.browser.items, []);
    c.fails = json(200, { path: '/x/', directories: [null, { name: 5 }, { name: 'ok' }], files: [{ nope: 1 }, { name: 'a.mp3' }] });
    await c.browser.open('files');
    assert.deepEqual(c.browser.items, [{ type: 'directory', name: 'ok' }, { type: 'file', name: 'a.mp3', path: 'x/a.mp3' }]);
  });

  test('an album pressed twice is gone into once; a tab that is not one is not opened', async () => {
    const c = await browsing();
    await c.browser.open('albums');
    const album = c.browser.items[0];
    await Promise.all([c.browser.openAlbum(album), c.browser.openAlbum(album)]);
    assert.equal(c.browser.view, 'albumSongs');
    await c.browser.back();
    assert.deepEqual([c.browser.view, c.browser.canGoBack], ['albums', false], 'one step back is all there is');
    const asked = c.library.length;
    for (const odd of ['albumSongs', 'artistAlbums', 'nonsense', '', undefined, 'toString']) { await c.browser.open(odd); }
    assert.deepEqual([c.browser.view, c.library.length], ['albums', asked]);
  });

  test('before the guest is in, and after its invite has ended, the lists are empty and nothing is asked', async () => {
    const c = setup();
    const browser = REMOTE.createBrowser({ remote: c.remote });
    await browser.open('albums');
    assert.deepEqual([browser.items, browser.loading, c.asked], [[], false, []]);
    await c.join();
    c.invite.live = false;
    await browser.open('artists');
    assert.deepEqual([browser.items, browser.loading, c.remote.phase, c.notices], [[], false, 'ended', []]);
  });
});

describe('the guest\'s page: the words', () => {
  const LANGS = ['en', 'de', 'es', 'fr', 'it', 'ja', 'ko', 'nl', 'pl', 'pt', 'ru', 'zh'];
  const DICTS = Object.fromEntries(LANGS.map((lang) => [lang, JSON.parse(read('locales', `${lang}.json`))]));
  const holes = (text) => [...new Set([...text.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]))].sort();

  test('every key the page and its script ask for is declared, and every declared key is asked for', () => {
    const used = new Set();
    // (The declaration itself is not a use, and neither is the list of the keys' English.)
    const without = (text, start, end) => {
      const from = text.indexOf(start);
      assert.notEqual(from, -1, start);
      return text.slice(0, from) + text.slice(text.indexOf(end, from));
    };
    const script = without(without(SCRIPT, 'const KEYS = Object.freeze([', ']);'), 'const ENGLISH = Object.freeze({', '});');
    assert.equal(script.includes('\'remote.title\''), false, 'both lists were taken out');
    for (const text of [PAGE, script]) {
      for (const [, key] of text.matchAll(/'((?:remote|speakers|nav|panel)\.[A-Za-z]+)'/g)) { used.add(key); }
    }
    assert.deepEqual([...used].sort(), [...REMOTE.KEYS].sort());
    assert.equal(new Set(REMOTE.KEYS).size, REMOTE.KEYS.length, 'no key twice');
    assert.equal(REMOTE.KEYS.length, 35);
    // What the group itself says through this page (alpha/multiroom-core.js) is in the dictionaries too.
    for (const key of ['speakers.noticeOffline', 'speakers.noticeRefused', 'speakers.noticeQueue', 'speakers.noticeSkipped', 'speakers.noticeTrack']) { assert.ok(core.KEYS.includes(key), key); }
  });

  test('every key is in all twelve dictionaries, as a plain sentence with English\'s placeholders', () => {
    const expected = { 'remote.added': ['title'], 'speakers.badge': ['name'] };
    for (const key of REMOTE.KEYS) {
      assert.deepEqual(holes(DICTS.en[key]), expected[key] || [], `${key}: what the code fills in`);
      for (const lang of LANGS) {
        const value = DICTS[lang][key];
        assert.equal(typeof value, 'string', `${lang}: ${key} is missing, or is not a plain string`);
        assert.ok(value.trim() !== '' && value === value.trim(), `${lang}: ${key} is empty or has spaces at its ends`);
        assert.deepEqual(holes(value), holes(DICTS.en[key]), `${lang}: ${key}`);
        assert.equal(/[<>]/.test(value), false, `${lang}: ${key} has markup in it`);
      }
    }
  });

  test('a language that is not English says the page\'s own words in its own', () => {
    // (A dictionary filled with English by mistake would pass every check above.)
    const own = REMOTE.KEYS.filter((key) => key.startsWith('remote.'));
    const same = (lang) => own.filter((key) => DICTS[lang][key] === DICTS.en[key]);
    const allowed = { de: ['remote.pause'], fr: ['remote.pause'], it: [], es: [], ja: [], ko: [], nl: [], pl: [], pt: [], ru: [], zh: [] };
    for (const lang of LANGS.filter((name) => name !== 'en')) { assert.deepEqual(same(lang).sort(), allowed[lang].sort(), lang); }
  });

  test('until its dictionary has come, and if none ever does, the page speaks English: the dictionary\'s own, word for word', () => {
    // (The page joins as it starts and asks for its words beside that. Its first moment showed the names of keys.)
    assert.deepEqual(Object.keys(REMOTE.ENGLISH).sort(), [...REMOTE.KEYS].sort(), 'every key the page asks for, and no other');
    for (const key of REMOTE.KEYS) { assert.equal(REMOTE.ENGLISH[key], DICTS.en[key], key); }
    assert.ok(Object.isFrozen(REMOTE.ENGLISH));
    // A dictionary that has the word says it; one that gives the key back as it is (it has none, or is not there yet) is not shown.
    const none = (key) => key;
    const german = (key, params) => ({ 'remote.joining': 'Verbinde…', 'remote.added': `Zur Warteschlange hinzugefügt: ${params?.title}` })[key] || key;
    assert.deepEqual([REMOTE.words(german, 'remote.joining'), REMOTE.words(german, 'remote.added', { title: 'Eins' })], ['Verbinde…', 'Zur Warteschlange hinzugefügt: Eins']);
    assert.deepEqual([REMOTE.words(none, 'remote.joining'), REMOTE.words(german, 'remote.ended')], ['Connecting…', 'This invite has ended.']);
    // With its params filled in as the dictionaries fill them: once, as text, and a place with nothing given for it left as it is.
    assert.equal(REMOTE.words(none, 'remote.added', { title: 'One' }), 'Added to the queue: One');
    assert.equal(REMOTE.words(none, 'speakers.badge', { name: '{{name}} & $& <b>' }), 'Group: {{name}} & $& <b>');
    assert.equal(REMOTE.words(none, 'remote.added', { name: 'not what is asked for' }), 'Added to the queue: {{title}}');
    assert.equal(REMOTE.words(none, 'remote.added'), 'Added to the queue: {{title}}');
    assert.equal(REMOTE.words(none, 'speakers.badge', { name: 0 }), 'Group: 0');
    // A dictionary that cannot be asked (its script did not load) is one with no word for anything; and a key that is not the page's is said as it is, as a dictionary says it.
    assert.equal(REMOTE.words(() => { throw new ReferenceError('I18N is not defined'); }, 'remote.off'), 'This server is not taking guests right now.');
    assert.deepEqual([REMOTE.words(none, 'remote.noSuchKey'), REMOTE.words(none, 'toString'), REMOTE.words(none, 'constructor', { x: 1 })], ['remote.noSuchKey', 'toString', 'constructor']);
    assert.ok(/return this\.words >= 0 \? REMOTE\.words\(translate, key, params\) : key;/.test(PAGE), 'and that is how the page says every word');
    assert.ok(/var translate = function \(key, params\) \{ return typeof I18N === 'undefined' \? key : I18N\.t\(key, params\); \};/.test(PAGE));
  });

  test('the page says which language it speaks: the browser\'s where there is a dictionary for it, and English where there is none', () => {
    // (What is read aloud is read by the rules of the language the page says it is in: English words under "sv" are read as Swedish.)
    const listed = Object.keys(JSON.parse(read('locales', 'languages.json'))).sort();
    assert.deepEqual([...REMOTE.LANGUAGES].sort(), listed, 'the languages the web app offers');
    assert.deepEqual([...REMOTE.LANGUAGES].sort(), [...LANGS].sort());
    for (const lang of REMOTE.LANGUAGES) { assert.ok(fs.existsSync(path.join(WEBAPP, 'locales', `${lang}.json`)), lang); }
    for (const [wanted, spoken] of [['de', 'de'], ['de-AT', 'de'], ['DE', 'de'], ['pt-BR', 'pt'], ['zh-Hant-TW', 'zh'], ['en-GB', 'en'], ['sv', 'en'], ['sv-SE', 'en'], ['', 'en'], [undefined, 'en'], [null, 'en'], ['x', 'en'], ['english', 'en'], ['toString', 'en']]) {
      assert.equal(REMOTE.languageFor(wanted), spoken, JSON.stringify(wanted));
    }
    const mounted = PAGE.slice(PAGE.indexOf('mounted: function () {'), PAGE.indexOf('beforeDestroy: function () {'));
    assert.ok(/lang = REMOTE\.languageFor\(lang\);\s*document\.documentElement\.setAttribute\('lang', lang\);\s*try \{\s*I18N\.onChange\(drawn\);\s*Promise\.resolve\(I18N\.loadLanguage\(lang\)\)/.test(mounted), 'said of the page, and asked for, as the same one');
  });
});

describe('the guest\'s page: the page itself (remote/group.html)', () => {
  test('its files are named relative to where it is, in the order they need each other', () => {
    const scripts = [...PAGE.matchAll(/<script src="([^"]+)"><\/script>/g)].map((m) => m[1]);
    assert.deepEqual(scripts, ['../assets/js/lib/vue2.js', '../assets/js/i18n.js', '../alpha/multiroom-core.js', './group.js']);
    assert.deepEqual([...PAGE.matchAll(/<link rel="stylesheet" href="([^"]+)">/g)].map((m) => m[1]), ['./index.css', './group.css']);
    // Nothing by an address that starts at the server's root: the server may be mounted under a path.
    for (const [, address] of PAGE.matchAll(/(?:src|href)="([^"]*)"/g)) { assert.equal(/^(?:\/|[a-z]+:)/i.test(address), false, address); }
    assert.equal(/['"`]\/(?:api|album-art|remote|locales)\b/.test(PAGE), false, 'nor in what its script asks for');
    assert.equal(/['"`]\/(?:api|album-art|remote|locales)\b/.test(SCRIPT), false);
    assert.match(PAGE, /base: '\.\.\/',/);
    assert.match(PAGE, /<meta name="i18n-base" content="\.\.\/">/);
    for (const file of [['assets', 'js', 'lib', 'vue2.js'], ['assets', 'js', 'i18n.js'], ['alpha', 'multiroom-core.js'], ['remote', 'group.js'], ['remote', 'index.css'], ['remote', 'group.css'], ['assets', 'img', 'mstream-logo.svg']]) {
      assert.ok(fs.existsSync(path.join(WEBAPP, ...file)), file.join('/'));
    }
  });

  test('the code and the token stay where they are: not sent along, not kept, not written into the page', () => {
    assert.match(PAGE, /<meta name="referrer" content="no-referrer">/);
    // The only thing this page keeps in the browser is which theme it was shown in (the words' language is the dictionary loader's).
    const kept = [...PAGE.matchAll(/(?:localStorage|sessionStorage)\.setItem\('([^']+)'/g)].map((m) => m[1]);
    assert.deepEqual(kept, ['mstream-remote-theme']);
    assert.equal(/localStorage|sessionStorage|document\.cookie|indexedDB/.test(SCRIPT), false, 'the script keeps nothing at all');
    assert.equal(/document\.cookie/.test(PAGE), false);
    assert.equal(/console\.(log|info|debug)/.test(PAGE + SCRIPT), false, 'and writes neither to the console');
    assert.equal(/window\.location\s*=|location\.href\s*=|location\.assign|location\.replace|history\.(push|replace)State/.test(PAGE + SCRIPT), false, 'and goes nowhere with them');
  });

  test('what a server, a tag or a file\'s name says is text: the page makes no markup of it', () => {
    assert.equal(/v-html|innerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function\(/.test(PAGE + SCRIPT), false);
    // An address that is made of a name is made by the script, which encodes it; the page binds what it is given.
    for (const [, bound] of PAGE.matchAll(/:(?:src|href)="([^"]+)"/g)) { assert.match(bound, /^artUrl\(/, bound); }
    assert.equal(/target="_blank"/.test(PAGE), false);
  });

  test('every control is one the keyboard reaches and a screen reader names', () => {
    // The transport, the tabs, the back button, the theme and the volume are buttons; rows are pressed with Enter as with a finger.
    assert.equal((PAGE.match(/<button type="button"/g) || []).length, (PAGE.match(/<button\b/g) || []).length, 'every button says it is no form\'s');
    // Whatever else is pressed is said to be a button, and is one for Enter. (Three things are a pointer's
    // alone: the notice, which goes by itself; the bar that is pressed to go somewhere in the track; and a
    // row of the queue, whose own part for the keyboard is inside it: below.)
    const pressed = (PAGE.match(/<(?!button\b)[a-z]+\b[^>]*\bv-on:click=[^>]*>/g) || []).filter((tag) => !/class="notice notice-passing"|class="progress-bar progress-seek"|'playlist-item'/.test(tag));
    assert.equal(pressed.length, 8, 'the rows of the four lists of the library, the album cards, and the four kinds of search result');
    const keyed = (tag, click) => {
      const shown = tag.replace(/\s+/g, ' ').slice(0, 140);
      assert.ok(/role="button" tabindex="0"/.test(tag), shown);
      // Enter and Space do what the press does, as on a button; Space does not scroll the list as well.
      assert.equal((/v-on:keydown\.enter="([^"]+)"/.exec(tag) || [])[1], click, shown);
      assert.equal((/v-on:keydown\.space\.prevent="([^"]+)"/.exec(tag) || [])[1], click, shown);
    };
    for (const tag of pressed) { keyed(tag, /v-on:click="([^"]+)"/.exec(tag)[1]); }
    // A row of the queue holds two things to press: the track, and the button that removes it. A button
    // inside a button is one some screen readers cannot reach, so the row is no button: the track's own
    // part of it is, for the keyboard and for a reader, and the button that removes it stands beside that.
    const row = /<div v-for="\(song, i\) in queue"[^>]*>/.exec(PAGE)[0];
    assert.deepEqual([/v-on:click="playAt\(i\)"/.test(row), /role=|tabindex=|keydown/.test(row)], [true, false]);
    const queue = PAGE.slice(PAGE.indexOf(row), PAGE.indexOf('</div><!-- /content-area -->'));
    const track = /<div class="playlist-item-info"[^>]*>/.exec(queue)[0];
    keyed(track, 'playAt(i)');
    const inside = queue.slice(queue.indexOf(track), queue.indexOf('<button type="button" v-on:click.stop="removeAt(i)"'));
    assert.deepEqual([(inside.match(/<div\b/g) || []).length, (inside.match(/<\/div>/g) || []).length, /<button\b/.test(inside)], [3, 3, false], 'the track\'s part is closed before the button that removes it begins');
    assert.ok(/<button type="button" v-on:click\.stop="removeAt\(i\)" class="remove-btn" :title="tr\('remote\.remove'\)" :aria-label="tr\('remote\.remove'\) \+ ': ' \+ song\.title">/.test(queue), 'which says which track it removes, and does not play it');
    assert.match(read('remote', 'group.css'), /\.playlist-item-info:focus-visible,/);

    // What is read aloud is a text that CHANGES in a box that was there. A box that is put into the page
    // with its words already in it (v-if), or taken out of what a reader sees while it is empty
    // (v-show: display none), is often not read. So there are two boxes that stay: one that says where
    // things stand, first in the page and for no eyes; and the passing notice, which with nothing to say
    // is an empty box of no size. (It lies over the list and takes no room in it: a row does not move
    // under a finger as it comes and goes.)
    const css = read('remote', 'group.css');
    assert.deepEqual(PAGE.match(/<[a-z]+\b[^>]*\brole="status"[^>]*>/g), [
      '<div class="said-aloud" role="status">',
      '<div class="notice notice-passing" :class="{ \'notice-none\': !notice }" role="status" v-on:click="notice = \'\'">',
    ]);
    assert.ok(/<div id="app" v-cloak>\s*(?:<!--[^]*?-->\s*)?<div class="said-aloud" role="status">\{\{ standing \}\}<\/div>/.test(PAGE), 'the first thing in the page, outside everything that comes and goes');
    assert.ok(/<div class="bottom-player">\s*(?:<!--[^]*?-->\s*)?<div class="notice notice-passing"/.test(PAGE), 'the passing notice is the first thing in the player');
    assert.equal(/v-(?:if|show)="notice"|aria-live/.test(PAGE), false);
    assert.match(css, /\.notice-passing \{\n {2}position: absolute;/);
    assert.match(css, /\.notice-none \{\n {2}padding-top: 0;\n {2}padding-bottom: 0;\n {2}border: 0;\n {2}pointer-events: none;\n\}/);
    assert.match(css, /\.said-aloud \{\n {2}position: absolute;\n {2}width: 1px;\n {2}height: 1px;/);
    assert.equal(/\.(?:said-aloud|notice-none) \{[^}]*(?:display: none|visibility: hidden)/.test(css), false, 'neither is hidden in a way that hides it from a reader too');
    // Where things stand is said for every way the page can stand, in the words the boxes show.
    const standing = PAGE.slice(PAGE.indexOf('standing: function () {'), PAGE.indexOf('viewTitle: function () {'));
    for (const key of ['speakers.trouble', 'remote.joining', 'remote.off', 'remote.noCode', 'remote.ended', 'speakers.noticeGone']) { assert.ok(standing.includes(`'${key}'`), key); }
    // The same words twice running are a change both times: taken away, and put again a moment later.
    assert.ok(/this\.notice = '';\s*this\.\$nextTick\(function \(\) \{ self\.notice = text; \}\);/.test(PAGE));

    // A list that is replaced takes the row the keyboard was on with it. A press by key that replaces
    // one says so, and the keyboard is put into the list that came (driven in a real browser).
    for (const press of ['goBack: function () { this.moving();', 'this.moving(); library.enter(item.name);', 'openAlbum: function (album) { this.moving();', 'openArtist: function (artist) { this.moving();', 'removeAt: function (i) { this.moving(i);']) {
      assert.ok(PAGE.includes(press), press);
    }
    assert.equal((PAGE.match(/this\.keepKeyboard\(\);/g) || []).length, 2, 'looked at whenever the group or the library has changed');
    assert.ok(/if \(!byKey\) \{ return; \}/.test(PAGE) && /document\.addEventListener\('pointerdown', function \(\) \{ byKey = false; \}, true\);/.test(PAGE), 'only for whoever uses the keyboard');
    // The lists are chosen with buttons, and the one whose list is shown says so. (Not "tabs": the
    // page does not do what a screen reader's user expects of those, arrow keys and all.)
    const tabs = PAGE.match(/<button type="button" v-on:click="goToView\('[a-z]+'\)"[^>]*>/g) || [];
    assert.equal(tabs.length, 5);
    for (const tab of tabs) {
      const [, name] = /goToView\('([a-z]+)'\)/.exec(tab);
      assert.ok(tab.includes(`:aria-current="activeTab === '${name}' ? 'page' : null"`), tab.slice(0, 140));
    }
    assert.equal(/role="tab(list|panel)?"|aria-selected/.test(PAGE), false);
    for (const svg of PAGE.match(/<svg\b[^>]*>/g) || []) { assert.ok(/aria-hidden="true"/.test(svg), svg.slice(0, 80)); }
    for (const img of PAGE.match(/<img\b[^>]*>/g) || []) { assert.ok(/\balt="/.test(img), img.slice(0, 80)); }
    assert.equal(/user-scalable=no|maximum-scale/.test(PAGE), false, 'and the page can be made larger');
  });

  test('the guest goes in before anything else is done, and a browser that keeps nothing for a site does not stop it', () => {
    // In `mounted`: the join first; then the words, with every reach for the browser's storage where a
    // throw is caught (a browser set to keep nothing throws on the reach itself).
    const mounted = PAGE.slice(PAGE.indexOf('mounted: function () {'), PAGE.indexOf('beforeDestroy: function () {'));
    assert.ok(mounted.length > 200);
    const at = (text) => { const i = mounted.indexOf(text); assert.notEqual(i, -1, text); return i; };
    assert.ok(at('remote.start();') < at('I18N.'), 'the guest is on its way in before the words are asked for');
    assert.ok(at('this.sync();') < at('remote.start();'));
    assert.ok(/try \{\s*lang = I18N\.detectLanguage\(\);\s*\} catch \(e\) \{/.test(mounted), 'reading the language that was chosen may throw');
    assert.ok(/Promise\.resolve\(I18N\.loadLanguage\(lang\)\)\.then\(drawn, drawn\);/.test(mounted), 'and so may writing it: the page is drawn again whichever way the loading ends');
    // The page's own reaches for storage are caught too.
    for (const reach of PAGE.match(/localStorage\.[a-zA-Z]+\([^)]*\)/g) || []) {
      const line = PAGE.split('\n').find((text) => text.includes(reach));
      assert.ok(/\btry \{/.test(line) && /\} catch \(e\)/.test(line), line.trim().slice(0, 140));
    }
    // And the page holds no logic of its own to go wrong untested: the lists are the browser's (group.js).
    assert.ok(/var library = REMOTE\.createBrowser\(\{ remote: remote,/.test(PAGE));
    assert.equal(/\bawait\b|async function|\.then\(function/.test(PAGE.slice(PAGE.indexOf('vm = new Vue('))), false, 'nothing in the page waits for an answer: what is waited for is waited for where it is tested');
  });
});
