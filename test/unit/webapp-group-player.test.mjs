/**
 * webapp/assets/js/mstream.group-player.js: the player of the page a group is
 * played from (/group). It stands in for mstream.player.js, so that every
 * "play" and "add to queue" button of the web app acts on the group, and it
 * plays nothing itself: the server owns the queue.
 *
 * What is pinned:
 *   - the interface: every member the browser player has is here, as the same
 *     kind of thing, with every field of playerStats the page binds to; the
 *     hotkeys are the browser player's own, word for word (a second copy of
 *     the same keymap, held to the first);
 *   - opening the page changes nothing on the server: nothing is asked for
 *     before the page has been read, and the volume the web app restores from
 *     this browser's storage as it boots is NOT sent to the group (it would
 *     move a whole house to what one phone last used);
 *   - what the page shows is the group's state, copied: the list, the row
 *     that plays, the place in the track, the now-playing card;
 *   - every command is a request: queueing (with `start`, as a browser's own
 *     player starts the first track of a list), inserting, clearing,
 *     removing, dragging, transport, seeking, volume;
 *   - a seek key that is held down: the steps add up, one request is out at
 *     a time, the bar does not jump back; and past the end of a track it
 *     does not run through the queue (the place it was going to is that
 *     track's, and is dropped when the group is on another);
 *   - "Play on this device": the audio output is unlocked inside the click,
 *     before anything is waited for; the page's speaker is put into the
 *     page's group once; stop, failure and a stop in the middle of
 *     connecting leave it off; what makes it the same speaker next time is
 *     kept under the account's name, as the login token says it.
 *
 * webapp/ has no browser test harness, so this runs the REAL file in a vm
 * context against stub globals: the real MULTIROOMCORE, the fake server of
 * test/helpers/multiroom-web-fakes.mjs as `fetch`, timers turned by hand,
 * and a Sendspin client that only writes down what it was asked. The last
 * block runs the real client (the vendored bundle) on sockets of the test's:
 * what the stand-in only claims of it is held to the library itself.
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { GID, OTHER, settle, fakeTimers, fakeServer, refuse } from '../helpers/multiroom-web-fakes.mjs';

const require = createRequire(import.meta.url);
const core = require('../../webapp/alpha/multiroom-core.js');

const here = path.dirname(fileURLToPath(import.meta.url));
const JS = path.join(here, '..', '..', 'webapp', 'assets', 'js');
const GROUP_PATH = path.join(JS, 'mstream.group-player.js');
const GROUP_SRC = fs.readFileSync(GROUP_PATH, 'utf8').replace(/\r\n/g, '\n');
const BROWSER_SRC = fs.readFileSync(path.join(JS, 'mstream.player.js'), 'utf8').replace(/\r\n/g, '\n');
const LIMIT = { timeout: 30_000 };
const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

/**
 * The page of a group, as far as the group player sees it. The script runs
 * while the document is "loading"; ready() is DOMContentLoaded.
 *   server    the fake multiroom API
 *   token     what MSTREAMAPI holds; cookie: the document's; username: who the web app says this is
 *   sendspin  false: a browser where the client did not load; a class: that client in the fake one's place
 *   globals   more of the page for the script to find
 *   readyState  the document's, as the script runs: 'loading' (as it is when a page is read), or later
 * hooks.connect is what the fake Sendspin client's connect() answers (a function that returns a promise).
 * hooks.offered is the list of controller commands it takes (null: any), hooks.progress what its
 * trackProgress gives; `commands` is every controller command it was handed.
 */
function bootPage({ server = fakeServer(), gid = 'default', token = 'tok', cookie = '', username = 'paul', sendspin = true, storage = {}, globals = {}, readyState = 'loading' } = {}) {
  const timers = fakeTimers();
  const toasts = [];
  const intervals = [];
  const listeners = { document: {}, window: {} };
  const styles = [];
  const badge = { textContent: '' };
  const lookups = [];
  const players = [];
  const commands = [];
  const hooks = { connect: () => Promise.resolve(), offered: null, progress: null };
  const store = new Map(Object.entries(storage));
  /**
   * The Sendspin client, as far as the page uses it, and as the real one
   * behaves where that matters here (webapp/assets/js/lib/sendspin.js):
   *   - from the moment connect() asks for a socket it goes on trying by
   *     itself (`retrying`), also after a connect that failed, until
   *     disconnect() or destroy() tells it to stop;
   *   - disconnect() while a connect is on its way ends that connect: it rejects.
   */
  class FakeSendspinPlayer {
    constructor(config) {
      this.config = config;
      this.log = [];
      this.clientId = 'this-device';
      this.retrying = false;
      this.pending = null;
      players.push(this);
    }
    unlock() { this.log.push('unlock'); return Promise.resolve(); }
    connect() {
      this.log.push('connect');
      this.retrying = true;
      return new Promise((resolve, reject) => {
        this.pending = reject;
        hooks.connect().then(
          (value) => { if (this.pending === reject) { this.pending = null; resolve(value); } },
          (err) => { if (this.pending === reject) { this.pending = null; reject(err); } },
        );
      });
    }
    disconnect(reason) {
      this.log.push(`disconnect ${reason}`);
      this.retrying = false;
      const ended = this.pending;
      this.pending = null;
      if (ended) { ended({ type: 'error' }); }
    }
    destroy(reason) {
      this.log.push(`destroy ${reason}`);
      this.retrying = false;
      const ended = this.pending;
      this.pending = null;
      if (ended) { ended({ type: 'error' }); }
    }
    // A controller command: the real client throws for one the server's last state does not offer (hooks.offered).
    sendCommand(command, params) {
      if (hooks.offered !== null && !hooks.offered.includes(command)) { throw new Error(`Command '${command}' is not supported by the server.`); }
      commands.push(params === undefined ? [command] : [command, params]);
    }
    // Where in the track playback is, by the client's own count (hooks.progress), or null.
    get trackProgress() {
      if (hooks.progress instanceof Error) { throw hooks.progress; }
      return hooks.progress;
    }
  }
  const sandbox = {
    MULTIROOMCORE: core,
    groupMode: { group: gid },
    console,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    setInterval: (fn, ms) => { intervals.push({ fn, ms }); return intervals.length; },
    performance: { now: timers.clock },
    fetch: server.fetch,
    localStorage: { getItem: (key) => (store.has(key) ? store.get(key) : null), setItem: (key, value) => { store.set(key, String(value)); } },
    navigator: { userAgent: CHROME },
    WebSocket: function WebSocket() {},
    location: { href: 'http://music.test:3000/group' },
    addEventListener: (name, fn) => { listeners.window[name] = fn; },
    document: {
      readyState,
      cookie,
      head: { appendChild: (el) => { styles.push(el); } },
      createElement: (tag) => ({ tag, textContent: '' }),
      addEventListener: (name, fn) => { listeners.document[name] = fn; },
      getElementById: (id) => (id === 'group-mode-badge' ? badge : null),
      querySelector: () => null,
    },
    MSTREAMAPI: {
      // (`username: null`: the server has not said who this is yet.)
      currentServer: username === null ? { token, host: '' } : { token, host: '', username },
      lookupMetadata: (filepath) => {
        lookups.push(filepath);
        return Promise.resolve({ metadata: { title: `looked up ${filepath}`, year: 1999, 'has-lyrics': true } });
      },
    },
    t: (key, params) => (params ? `${key} ${JSON.stringify(params)}` : key),
    iziToast: { warning: (options) => { toasts.push(options.message); } },
    ...globals,
  };
  if (sendspin === true) { sandbox.SENDSPIN = { SendspinPlayer: FakeSendspinPlayer }; }
  else if (typeof sendspin === 'function') { sandbox.SENDSPIN = { SendspinPlayer: sendspin }; }
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(GROUP_SRC, sandbox, { filename: GROUP_PATH });
  if (readyState === 'loading') { assert.equal(typeof listeners.document.DOMContentLoaded, 'function', 'the group player no longer starts on DOMContentLoaded: this test needs to know'); }
  const player = vm.runInContext('MSTREAMPLAYER', sandbox);
  return {
    player, server, timers, toasts, intervals, styles, badge, lookups, players, commands, hooks, sandbox, store,
    ready: async () => {
      listeners.document.DOMContentLoaded();
      await settle();
    },
    pagehide: () => { listeners.window.pagehide(); },
    // (Arrays made inside the vm context carry that realm's prototypes, which deepStrictEqual rightly tells apart.)
    titles: () => Array.from(player.playlist, (song) => song.metadata.title),
    paths: () => Array.from(player.playlist, (song) => song.rawFilePath),
    stats: () => JSON.parse(JSON.stringify(player.playerStats)),
  };
}

/** paul's group with tracks in it, the first of them current, and its page open. */
async function open(names = ['a', 'b', 'c'], options = {}) {
  const server = fakeServer();
  const g = server.addGroup();
  server.edit(g, () => {
    g.items.push(...names.map((name) => server.item(`Music/${name}.flac`)));
    g.currentId = g.items.length > 0 ? g.items[0].id : null;
  });
  const page = bootPage({ server, ...options });
  await page.ready();
  server.calls.length = 0;
  return { ...page, g };
}

const song = (name, extra = {}) => ({ url: `media/Music/${name}.flac?token=tok`, rawFilePath: `/Music/${name}.flac`, filepath: `Music/${name}.flac`, metadata: {}, authToken: 'tok', ...extra });

/** A login token as far as a page reads one: three parts, the middle one saying whose it is. */
const tokenOf = (username, head = 'h') => `${head}.${Buffer.from(JSON.stringify({ username })).toString('base64url')}.s`;

/** The text between `start` and the brace that closes what `start` opens. */
function block(src, start) {
  const from = src.indexOf(start);
  assert.notEqual(from, -1, `${start} is not in the file`);
  let depth = 0;
  for (let i = src.indexOf('{', from); i < src.length; i++) {
    if (src[i] === '{') { depth += 1; }
    if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) { return src.slice(from, i + 1); }
    }
  }
  throw new Error(`${start} is never closed`);
}

describe('group player: the browser player\'s interface', LIMIT, () => {
  const kinds = (src) => {
    const found = {};
    for (const [, name, rest] of src.matchAll(/^ {2}mstreamModule\.(\w+) = (.{0,10})/gm)) {
      found[name] = rest.startsWith('{') ? 'object' : (rest.startsWith('[') ? 'array' : 'function');
    }
    return found;
  };

  test('every member the browser player has is here, as the same kind of thing; four more are the group\'s own', () => {
    const browser = kinds(BROWSER_SRC);
    assert.equal(Object.keys(browser).length, 37, 'the browser player has grown or shrunk a member: the group player has to follow, and this count with it');
    const page = bootPage();
    const real = Object.fromEntries(Object.keys(page.player).map((name) => [name, Array.isArray(page.player[name]) || vm.runInContext(`Array.isArray(MSTREAMPLAYER.${name})`, page.sandbox) ? 'array' : typeof page.player[name]]));
    for (const [name, kind] of Object.entries(browser)) {
      assert.equal(real[name], kind, `MSTREAMPLAYER.${name}`);
    }
    assert.deepEqual(Object.keys(real).filter((name) => !Object.hasOwn(browser, name)).sort(), ['group', 'multiroomApi', 'speaker', 'toggleMute']);
  });

  test('every field of playerStats that the page binds to is declared, with the browser player\'s own start', () => {
    // (Vue 2 only tracks a field that is there when it first looks.)
    const literal = block(BROWSER_SRC, 'mstreamModule.playerStats = {').replace('mstreamModule.playerStats = ', '');
    const browser = new Function(`return (${literal});`)();
    // (One more is put on it further down, before the page first looks: Auto DJ's switch.)
    const later = [...BROWSER_SRC.matchAll(/^ {2}mstreamModule\.playerStats\.(\w+) = (true|false|null|\d+);$/gm)];
    assert.deepEqual(later.map((m) => m[1]), ['autoDJ']);
    for (const [, name, value] of later) { browser[name] = JSON.parse(value); }
    const page = bootPage();
    assert.deepEqual(page.stats(), JSON.parse(JSON.stringify(browser)));
    assert.deepEqual(JSON.parse(JSON.stringify(page.player.transcodeOptions)), { serverEnabled: false, frontendEnabled: false, defaultBitrate: null, defaultCodec: null, selectedBitrate: null, selectedCodec: null });
    assert.deepEqual([page.player.positionCache.val, page.player.playlist.length, JSON.stringify(page.player.ignoreVPaths)], [-1, 0, '{}']);
  });

  test('the hotkeys are the browser player\'s own, word for word, and read the same storage', () => {
    const keymap = (src) => {
      const from = src.indexOf('const HOTKEY_STORAGE_KEY');
      const hotkeys = block(src, 'mstreamModule.hotkeys = {');
      return src.slice(from, src.indexOf(hotkeys) + hotkeys.length).split('\n').map((line) => line.trim()).filter((line) => line !== '' && !line.startsWith('//')).join('\n');
    };
    assert.ok(keymap(BROWSER_SRC).length > 1500);
    assert.equal(keymap(GROUP_SRC), keymap(BROWSER_SRC), 'the two copies of the keymap have drifted apart: a key the user set in one would not work in the other');
    // The keys a user chose in the player are the ones that work here.
    const page = bootPage({ storage: { playerHotkeys: JSON.stringify({ enabled: true, bindings: { nextTrack: 'n', mute: null } }) } });
    const resolve = (event) => page.player.hotkeys.resolve({ key: '', altKey: false, metaKey: false, ctrlKey: false, shiftKey: false, ...event });
    assert.equal(resolve({ key: 'n' }), 'nextTrack');
    assert.equal(resolve({ key: 'm' }), null);
    assert.equal(resolve({ key: ' ' }), 'playPause');
    assert.equal(resolve({ key: 'ArrowLeft', ctrlKey: true }), 'prevTrack');
    assert.equal(resolve({ key: '7' }), 'percentSeek');
    assert.equal(resolve({ key: 'k', altKey: true }), null);
    page.player.hotkeys.saveConfig({ enabled: false, bindings: {} });
    assert.equal(resolve({ key: ' ' }), null);
    assert.equal(JSON.parse(page.store.get('playerHotkeys')).enabled, false);
  });

  test('what a group does not do is there to be called, and does nothing', () => {
    const page = bootPage();
    const p = page.player;
    for (const call of [() => p.changePlaybackRate(2), () => p.toggleAutoDJ(), () => p.autoDjKick(), () => p.fillBareSeeds(), () => p.setReplayGainActive(true), () => p.setReplayGainPreGainDb(3), () => p.updateReplayGainFromSong({})]) {
      assert.equal(call(), undefined);
    }
    assert.equal(typeof p.onAutoDj(() => {}), 'function', 'whoever subscribes gets something to unsubscribe with');
    assert.equal(p.onAutoDj(() => {})(), undefined);
    // Plays are counted by the server, for whoever queued the track: the page reports none.
    assert.equal(p.statsInit(), false);
    assert.deepEqual([p.stats.enabled(), p.stats.session(), p.stats.outbox()], [false, null, null]);
    assert.deepEqual(page.stats().playbackRate, 1);
    assert.equal(page.server.calls.length, 0);
  });

  test('the page hides what a group does not do, and has a visualizer that does nothing', () => {
    const page = bootPage();
    assert.equal(page.styles.length, 1);
    for (const hidden of ['[onclick*="setupServerAudioPanel"]', '[onclick*="autoDjPanel"]', '[onclick*="setupTranscodePanel"]', 'svg.auto-dj', '#main-overlay', '.rpg', '[onclick*="openPlaybackModal"]', '[onclick*="openLivePlaylistModal"]', '#livePlaylist']) {
      assert.ok(page.styles[0].textContent.includes(hidden), hidden);
    }
    // Every rule of it hides, and says so over whatever the web app's own style sheets say of the same thing.
    const rules = page.styles[0].textContent.split('}').map((rule) => rule.trim()).filter((rule) => rule !== '');
    assert.equal(rules.length, 7);
    for (const rule of rules) { assert.match(rule, /\{ display: none !important;$/, rule); }
    assert.deepEqual([page.sandbox.VIZ.toggleDom(), page.sandbox.VIZ.connect(), page.sandbox.VIZ.get()], [undefined, undefined, null]);
  });
});

describe('group player: opening the page', LIMIT, () => {
  test('nothing is asked of the server before the page has been read; then the group is found and shown', async () => {
    const server = fakeServer();
    const g = server.addGroup({ state: 'paused', positionMs: 42_000, repeat: 'all', shuffle: true, volume: 35 });
    server.edit(g, () => {
      g.items.push(server.item('Music/a.flac', { title: 'A', artist: 'Ann', album: 'First', art: 'a.jpg', durationMs: 200_000 }), server.item('Music/b.flac'));
      g.currentId = g.items[1].id;
    });
    const page = bootPage({ server });
    assert.equal(server.calls.length, 0);
    assert.equal(page.badge.textContent, '');
    await page.ready();
    assert.deepEqual(server.sent(), ['POST /groups/default', `GET /groups/${GID}/queue`]);
    assert.ok(server.calls.every((call) => call.headers['x-access-token'] === 'tok'));
    assert.deepEqual(page.titles(), ['A', 'looked up Music/b.flac'], 'the list is the group\'s queue');
    assert.equal(page.player.positionCache.val, 1, 'the row that is lit is the one the group is on');
    const stats = page.stats();
    assert.deepEqual([stats.playing, stats.shuffle, stats.shouldLoop, stats.shouldLoopOne, stats.duration, stats.volume, stats.currentTime], [false, true, true, false, 180, 35, 42]);
    assert.equal(page.badge.textContent, 'speakers.badge {"name":"paul"}');
    assert.equal(page.intervals.length, 1);
    assert.equal(page.intervals[0].ms, 250);
    assert.deepEqual(page.toasts, []);
  });

  test('the track that plays is looked up once, and what the library knows of it is on the now-playing card', async () => {
    const page = await open(['a', 'b']);
    assert.deepEqual(page.lookups, ['Music/a.flac']);
    const shown = page.stats().metadata;
    assert.deepEqual([shown.title, shown.year, shown['has-lyrics'], shown.artist, shown.album, shown.filepath], ['looked up Music/a.flac', 1999, true, 'Someone', 'Something', 'Music/a.flac']);
    assert.equal(page.player.getCurrentSong(), page.player.playlist[0]);
    // Every state that follows does not ask again; the next track is asked for when the group gets to it.
    page.server.bump();
    page.server.bump();
    await settle();
    assert.deepEqual(page.lookups, ['Music/a.flac']);
    page.player.nextSong();
    await settle();
    assert.deepEqual(page.lookups, ['Music/a.flac', 'Music/b.flac']);
    assert.equal(page.stats().metadata.title, 'looked up Music/b.flac');
    assert.equal(page.player.positionCache.val, 1);
  });

  test('the volume the web app restores from this browser as it boots is not sent to the group', async () => {
    const server = fakeServer();
    server.addGroup({ volume: 35 });
    const page = bootPage({ server });
    // vp.js, as the page boots: "my last volume", from this browser's storage.
    page.player.changeVolume(90);
    await page.ready();
    page.player.changeVolume(90);   // (asked again before the state has been copied would be the same)
    await page.timers.advance(core.VOLUME_EVERY_MS);
    assert.deepEqual(server.bodies('/volume'), [{ volume: 90 }], 'once the group has said what its volume is, the slider is the group\'s');
    // The first of the two, before the group had said anything, went nowhere:
    const before = bootPage({ server: (() => { const s = fakeServer(); s.addGroup({ volume: 35 }); return s; })() });
    before.player.changeVolume(90);
    before.player.changeVolume(10);
    await before.ready();
    await before.timers.advance(5000);
    assert.deepEqual(before.server.bodies('/volume'), []);
    assert.equal(before.stats().volume, 35, 'and what the page shows is what the group has');
  });

  test('a group with no speaker that can be set has no volume to move', async () => {
    const page = await open(['a'], {});
    page.g.volume = null;
    page.server.bump();
    await settle();
    assert.equal(page.stats().volume, 50, 'the last volume it had stays shown');
    const fresh = fakeServer();
    fresh.addGroup({ volume: null });
    const silent = bootPage({ server: fresh });
    await silent.ready();
    silent.player.changeVolume(20);
    await silent.timers.advance(1000);
    assert.deepEqual(fresh.bodies('/volume'), []);
  });

  test('the login is the web app\'s, or the cookie\'s, or none at all', async () => {
    const withCookie = fakeServer();
    const a = bootPage({ server: withCookie, token: '', cookie: 'theme=dark; x-access-token=from-the-cookie; other=1' });
    await a.ready();
    assert.ok(withCookie.calls.length > 0 && withCookie.calls.every((call) => call.headers['x-access-token'] === 'from-the-cookie'));
    const open_ = fakeServer();
    const b = bootPage({ server: open_, token: '', cookie: '' });
    await b.ready();
    assert.ok(open_.calls.length > 0 && open_.calls.every((call) => !Object.hasOwn(call.headers, 'x-access-token')), 'a server with no accounts is asked with no token, and not waited on for one');
    assert.equal(b.player.playlist.length, 0);
  });

  test('a server that is not there: the badge says the page is still loading, and the page says it once', async () => {
    const server = fakeServer();
    server.addGroup();
    server.down = true;
    const page = bootPage({ server });
    await page.ready();
    assert.equal(page.badge.textContent, 'speakers.loading');
    assert.deepEqual(page.toasts, ['speakers.noticeOffline']);
    server.down = false;
    await page.timers.advance(1000);
    assert.equal(page.badge.textContent, 'speakers.badge {"name":"paul"}');
  });

  test('a group that plays with no speaker listening: said, with where to go, each time that begins', async () => {
    const page = await open(['a']);
    page.player.playPause();
    await settle();
    assert.equal(page.stats().playing, true);
    assert.deepEqual(page.toasts, ['speakers.noticeNobody'], 'without it, a first press of play is just silence');
    // Not again with every state while it goes on.
    page.server.bump();
    page.server.bump();
    await settle();
    assert.equal(page.toasts.length, 1);
    // A speaker listens, then none does again: that is another beginning.
    page.g.listening = 1;
    page.server.bump();
    await settle();
    page.g.listening = 0;
    page.server.bump();
    await settle();
    assert.equal(page.toasts.length, 1, '(the same words twice within a few seconds are said once)');
    // Paused, or stopped: nothing plays to nobody.
    const quiet = await open(['a']);
    quiet.server.bump();
    await settle();
    assert.deepEqual(quiet.toasts, []);
    // While this device is on its way to being a speaker it is not said: somebody is about to listen.
    const here = await open(['a']);
    here.hooks.connect = () => new Promise(() => {});
    here.player.speaker.start();
    await settle();
    here.player.playPause();
    await settle();
    assert.deepEqual([here.stats().playing, here.toasts], [true, []]);
    // Found like that as the page opens (somebody else pressed play a moment ago): said then, too.
    const server = fakeServer();
    const g = server.addGroup({ state: 'playing' });
    server.edit(g, () => {
      g.items.push(server.item('Music/a.flac'));
      g.currentId = g.items[0].id;
    });
    const late = bootPage({ server });
    await late.ready();
    assert.deepEqual(late.toasts, ['speakers.noticeNobody']);
  });

  test('the now-playing card: every field the page binds to, from the row that plays', async () => {
    const page = await open(['a']);
    await settle();
    const row = page.player.playlist[0];
    row.metadata = {
      artist: 'Ann', 'artist-display': 'Ann & Bob', composer: 'Cy', album: 'Al', track: 3, title: 'T', year: 2001, 'album-art': 'a.jpg',
      'has-lyrics': true, 'has-synced-lyrics': true, bpm: 120, 'musical-key': '8A', 'replaygain-track-db': -6.5,
    };
    page.player.resetCurrentMetadata();
    assert.deepEqual(page.stats().metadata, {
      artist: 'Ann', 'artist-display': 'Ann & Bob', composer: 'Cy', album: 'Al', track: 3, title: 'T', year: 2001, 'album-art': 'a.jpg', filepath: 'Music/a.flac',
      'has-lyrics': true, 'has-synced-lyrics': true, bpm: 120, 'musical-key': '8A', 'replaygain-track-db': -6.5,
    });
    // A row that says nothing of itself: every field is there all the same, as nothing. The page binds to each of them.
    row.metadata = {};
    page.player.resetCurrentMetadata();
    assert.deepEqual(page.stats().metadata, {
      artist: '', 'artist-display': '', composer: '', album: '', track: '', title: '', year: '', 'album-art': '', filepath: 'Music/a.flac',
      'has-lyrics': false, 'has-synced-lyrics': false, bpm: null, 'musical-key': null, 'replaygain-track-db': '',
    });
    // Lyrics are there when the library says `true`, and a tempo of nought is a tempo.
    row.metadata = { 'has-lyrics': 'yes', 'has-synced-lyrics': 1, bpm: 0, 'musical-key': '' };
    page.player.resetCurrentMetadata();
    const shown = page.stats().metadata;
    assert.deepEqual([shown['has-lyrics'], shown['has-synced-lyrics'], shown.bpm, shown['musical-key']], [false, false, 0, '']);
    // A row with no library path of its own (it has not come from the server's queue): the one the web app gave it.
    row.rawFilePath = '';
    row.filepath = 'Music/a%23.flac';
    page.player.resetCurrentMetadata();
    assert.equal(page.stats().metadata.filepath, 'Music/a%23.flac');
    // What the page was given in the address is a group, or the account's own: anything else is the account's own.
    for (const groupMode of [null, undefined, 5, 'x', {}, { group: 7 }, { group: null }]) {
      const odd = bootPage({ globals: { groupMode } });
      await odd.ready();
      assert.equal(odd.server.sent()[0], 'POST /groups/default', JSON.stringify(groupMode));
    }
  });

  test('the badge is said again in another language at once', async () => {
    const page = await open(['a']);
    let changed;
    const fresh = bootPage({ server: page.server });
    fresh.sandbox.I18N = { onChange: (fn) => { changed = fn; return () => {}; } };
    await fresh.ready();
    assert.equal(typeof changed, 'function');
    assert.equal(fresh.badge.textContent, 'speakers.badge {"name":"paul"}');
    fresh.sandbox.t = (key) => `übersetzt: ${key}`;
    changed('de');
    assert.equal(fresh.badge.textContent, 'übersetzt: speakers.badge');
  });

  test('a group that is gone: the badge says so', async () => {
    const page = await open(['a']);
    page.server.groups = [];
    page.server.bump();
    await settle();
    assert.equal(page.badge.textContent, 'speakers.noticeGone');
    assert.equal(page.player.positionCache.val, -1);
    assert.deepEqual(page.toasts, ['speakers.noticeGone']);
  });

  test('before the list has come, the track the state names is the current song; with nothing, a song with nothing in it', async () => {
    const server = fakeServer();
    const g = server.addGroup({ state: 'playing' });
    server.edit(g, () => {
      g.items.push(server.item('Music/a.flac', { title: 'A' }));
      g.currentId = g.items[0].id;
    });
    let release;
    server.gate = (call) => (call.path.endsWith('/queue') ? new Promise((resolve) => { release = resolve; }) : undefined);
    const page = bootPage({ server });
    const nothing = page.player.getCurrentSong();
    assert.deepEqual([nothing.url, nothing.filepath, nothing.rawFilePath, JSON.stringify(nothing.metadata), nothing.authToken], ['', '', '', '{}', 'tok']);
    await page.ready();
    assert.equal(page.player.playlist.length, 0);
    const named = page.player.getCurrentSong();
    assert.deepEqual([named.rawFilePath, named.metadata.title, named.groupItem], ['Music/a.flac', 'A', g.items[0].id]);
    assert.equal(page.stats().metadata.title, 'A', 'the card shows it before the list is there');
    assert.equal(page.stats().playing, true);
    release();
    await settle();
    assert.equal(page.player.getCurrentSong(), page.player.playlist[0]);
  });
});

describe('group player: the queue', LIMIT, () => {
  test('a track queued starts if nothing was queued, as in a browser\'s own player: the server\'s to decide', async () => {
    const page = await open([]);
    assert.equal(page.player.addSong(song('a')), true);
    assert.equal(page.player.addSong(song('b')), true);
    assert.equal(page.player.playlist.length, 0, 'nothing is put into the list here: the server says what the queue is');
    await page.timers.advance(0);
    assert.deepEqual(page.server.bodies('/queue/add'), [{ files: ['Music/a.flac', 'Music/b.flac'], start: true }], 'by library path, with no slash before it');
    assert.deepEqual([page.paths(), page.stats().playing, page.player.positionCache.val], [['Music/a.flac', 'Music/b.flac'], true, 0]);
    // The web app's "do not start" (a playlist that is loaded, a Sonic Path): queued, and no more.
    page.server.calls.length = 0;
    assert.equal(page.player.addSong(song('c'), true), true);
    await page.timers.advance(0);
    assert.deepEqual(page.server.bodies('/queue/add'), [{ files: ['Music/c.flac'] }]);
  });

  test('a track of a connected server, or one with no path, is not queued, and the first is said', async () => {
    const page = await open(['a']);
    assert.equal(page.player.addSong(song('x', { federation: { peerId: 'p1', peerName: 'peer' } })), false);
    assert.equal(page.player.insertSongAt(song('x', { federation: { peerId: 'p1' } }), 1, true), false);
    assert.equal(page.player.clearAndPlay(song('x', { federation: { peerId: 'p1' } })), false);
    for (const nothing of [null, undefined, {}, { rawFilePath: '' }]) { assert.equal(page.player.addSong(nothing), false); }
    await page.timers.advance(0);
    assert.deepEqual(page.server.sent(), [], 'not even the clear of clearAndPlay');
    assert.deepEqual(page.toasts, ['speakers.noticePeer'], 'said once, not three times in a row');
  });

  test('"play next" is said as that, and "play now" plays; any other place is a number', async () => {
    const page = await open(['a', 'b', 'c']);
    assert.equal(page.player.positionCache.val, 0);
    assert.equal(page.player.insertSongAt(song('now'), 1, true), true);
    await settle();
    assert.equal(page.player.positionCache.val, 1);
    page.player.insertSongAt(song('later'), 2, false);
    page.player.insertSongAt(song('top'), 0, false);
    page.player.insertSongAt(song('fourth'), 3.6);
    page.player.insertSongAt(song('first'), -5, true);
    await settle();
    assert.deepEqual(page.server.bodies('/queue/add'), [
      { files: ['Music/now.flac'], at: 'next', play: true },
      { files: ['Music/later.flac'], at: 'next' },
      { files: ['Music/top.flac'], at: 0 },
      { files: ['Music/fourth.flac'], at: 4 },
      { files: ['Music/first.flac'], at: 0, play: true },
    ], 'another page may have moved the queue since: "after what plays" is the server\'s to place');
  });

  test('clear, and clear-and-play', async () => {
    const page = await open(['a', 'b']);
    assert.equal(page.player.clearAndPlay(song('x')), true);
    await settle();
    assert.deepEqual(page.server.sent().filter((line) => line.startsWith('POST')), [`POST /groups/${GID}/queue/clear`, `POST /groups/${GID}/queue/add`]);
    assert.deepEqual(page.server.bodies('/queue/add'), [{ files: ['Music/x.flac'], play: true }]);
    assert.deepEqual([page.paths(), page.stats().playing], [['Music/x.flac'], true]);
    assert.equal(page.player.clearPlaylist({ userClear: false }), true);
    await settle();
    assert.deepEqual([page.paths(), page.player.positionCache.val, page.stats().playing], [[], -1, false]);
  });

  test('a row is removed and played by what it is, not by where it was', async () => {
    const page = await open(['a', 'b', 'c']);
    const ids = Array.from(page.player.playlist, (entry) => entry.groupItem);
    const url = page.player.playlist[1].url;
    assert.equal(page.player.removeSongAtPosition(1, 'media/something/else.flac?'), false, 'the row is not the one that was meant');
    assert.equal(page.player.removeSongAtPosition(7, false), false);
    assert.equal(page.player.removeSongAtPosition(1, url), true);
    assert.equal(page.player.goToSongAtPosition(2), true);
    assert.equal(page.player.goToSongAtPosition(9), false);
    await settle();
    assert.deepEqual(page.server.bodies('/queue/remove'), [{ ids: [ids[1]] }]);
    assert.deepEqual(page.server.bodies('/queue/play'), [{ id: ids[2] }]);
    assert.deepEqual([page.paths(), page.player.positionCache.val, page.stats().playing], [['Music/a.flac', 'Music/c.flac'], 1, true]);
  });

  test('the list dragged: one move is told, and the row that is lit follows at once', async () => {
    const page = await open(['a', 'b', 'c']);
    const list = page.player.playlist;
    const moved = list[0].groupItem;
    list.splice(2, 0, list.splice(0, 1)[0]);   // what the drag did to the list
    page.player.resetPositionCache();
    assert.equal(page.player.positionCache.val, 2);
    await settle();
    assert.deepEqual(page.server.bodies('/queue/move'), [{ id: moved, to: 2 }]);
    assert.deepEqual(page.paths(), ['Music/b.flac', 'Music/c.flac', 'Music/a.flac']);
  });

  test('a rating is put on every row of the same song', async () => {
    const page = await open(['a', 'b', 'a']);
    page.player.editSongMetadata('rating', 8, 0);
    assert.deepEqual(Array.from(page.player.playlist, (entry) => entry.metadata.rating), [8, undefined, 8]);
    page.player.editSongMetadata('rating', 2, 99);
    assert.deepEqual(Array.from(page.player.playlist, (entry) => entry.metadata.rating), [8, undefined, 8]);
  });
});

describe('group player: transport', LIMIT, () => {
  test('play and pause by what the group is doing; skip both ways', async () => {
    const page = await open(['a', 'b']);
    page.player.playPause();
    await settle();
    assert.equal(page.stats().playing, true);
    page.player.playPause();
    await settle();
    assert.equal(page.stats().playing, false);
    page.player.nextSong();
    page.player.previousSong();
    await settle();
    assert.deepEqual(page.server.sent().filter((line) => line.startsWith('POST')), ['play', 'pause', 'next', 'previous'].map((name) => `POST /groups/${GID}/${name}`));
  });

  test('repeat goes off, all, one, off; shuffle is set as asked', async () => {
    const page = await open(['a']);
    for (const expected of [[true, false], [false, true], [false, false]]) {
      page.player.toggleRepeat();
      await settle();
      assert.deepEqual([page.stats().shouldLoop, page.stats().shouldLoopOne], expected);
    }
    assert.deepEqual(page.server.bodies('/repeat'), [{ mode: 'all' }, { mode: 'one' }, { mode: 'off' }]);
    assert.equal(page.player.toggleShuffle(), true);
    await settle();
    assert.equal(page.stats().shuffle, true);
    assert.equal(page.player.toggleShuffle(), false);
    page.player.setShuffle(true);
    page.player.setShuffle('yes');
    page.player.setShuffle(undefined);
    await settle();
    assert.deepEqual(page.server.bodies('/shuffle'), [{ on: true }, { on: false }, { on: true }]);
  });

  test('seeking: to a second, by a step from where the group is, and by a part of the track', async () => {
    const page = await open(['a']);
    const next = () => page.timers.advance(core.SEEK_EVERY_MS);
    page.player.seek(30);
    assert.equal(page.stats().currentTime, 30, 'the bar moves at once');
    await next();
    page.player.goForwardSeek(10);
    await next();
    page.player.goBackSeek(100);
    await next();
    assert.equal(page.player.seekByPercentage(50), true);
    await next();
    for (const not of [-1, 100, 250]) { assert.equal(page.player.seekByPercentage(not), false); }
    page.player.seek('soon');
    await next();
    page.player.seek(100_000);
    assert.equal(page.stats().currentTime, 180, 'not past the end of the track, on the bar as in the request');
    await next();
    // Each with the track it is a place in.
    const item = page.g.items[0].id;
    assert.deepEqual(page.server.bodies('/seek'), [30000, 40000, 0, 90000, 0, 180000].map((positionMs) => ({ positionMs, item })));
    // A track of no known length has no half to seek to.
    const blind = await open([]);
    assert.equal(blind.player.seekByPercentage(50), false);
  });

  test('a seek key held down: the steps add up, one request is out at a time, and the bar does not jump back', async () => {
    const page = await open(['a']);
    const item = page.g.items[0].id;
    // Six presses before the first answer is back. The group still says it is at the start.
    for (let i = 0; i < 6; i++) { page.player.goForwardSeek(5); }
    assert.equal(page.stats().currentTime, 30, 'each step is counted from where the last one was going');
    await settle();
    assert.deepEqual(page.server.bodies('/seek'), [{ positionMs: 5000, item }], 'the first goes at once, and the engine is asked for one at a time');
    // The bar's own tick comes round before the last of them has been sent: it stays where the seek is going.
    page.g.positionMs = 5000;
    page.intervals[0].fn();
    assert.equal(page.stats().currentTime, 30, 'not back to where the group still says it is');
    await page.timers.advance(core.SEEK_EVERY_MS);
    assert.deepEqual(page.server.bodies('/seek'), [{ positionMs: 5000, item }, { positionMs: 30000, item }], 'then the last place asked for, and none of those between');
    page.intervals[0].fn();
    assert.equal(page.stats().currentTime, 30);
    // Got there: a step from here is a step from where the group is.
    await page.timers.advance(2000);
    page.player.goBackSeek(10);
    await page.timers.advance(core.SEEK_EVERY_MS);
    assert.deepEqual(page.server.bodies('/seek').at(-1), { positionMs: 20000, item });

    // A seek the server never hears of: after a moment the bar is where the group is again.
    page.server.down = true;
    page.player.seek(100);
    assert.equal(page.stats().currentTime, 100);
    page.intervals[0].fn();
    assert.equal(page.stats().currentTime, 100);
    await page.timers.advance(1500);
    page.intervals[0].fn();
    assert.equal(page.stats().currentTime, 20);
  });

  test('a seek key held down past the end of a track does not run through the queue', async () => {
    // Three tracks of three minutes, the first nearly over, and the key goes down. Each step is five seconds
    // on from where the last was going, so the place asked for is the end of the track from the second step on.
    const page = await open(['a', 'b', 'c']);
    const [a, b] = page.g.items.map((entry) => entry.id);
    page.g.positionMs = 172_000;
    page.server.bump();
    await settle();
    for (let i = 0; i < 4; i++) { page.player.goForwardSeek(5); }
    assert.equal(page.stats().currentTime, 180, 'the end of the track, and no further');
    await settle();
    assert.deepEqual(page.server.bodies('/seek'), [{ positionMs: 177_000, item: a }]);
    // The track ends there, as it does on the server: the group is on the next one, at its start.
    Object.assign(page.g, { currentId: b, positionMs: 0 });
    page.server.bump();
    // The key is still down, and the page has not heard of the new track yet: what it asks for is still a place in the first.
    for (let i = 0; i < 3; i++) { page.player.goForwardSeek(5); }
    await page.timers.advance(core.SEEK_EVERY_MS);
    assert.deepEqual(page.server.bodies('/seek').at(-1), { positionMs: 180_000, item: a }, 'said with the track it was meant for');
    assert.deepEqual([page.g.currentId, page.g.positionMs], [b, 0], 'which the server no longer plays: the next track is not sent to its end');
    assert.deepEqual(page.toasts, [], 'and that is nothing to tell anyone');
    // Now the page knows. The bar is the new track's at once, not the old one's last place for a moment more.
    await settle();
    page.intervals[0].fn();
    assert.equal(page.player.positionCache.val, 1);
    assert.ok(page.stats().currentTime < 1, `the bar shows ${page.stats().currentTime}`);
    // And the key, still down, goes on in this track from where this track is: five seconds a step, as in any track.
    page.player.goForwardSeek(5);
    page.player.goForwardSeek(5);
    await page.timers.advance(core.SEEK_EVERY_MS);
    assert.deepEqual(page.server.bodies('/seek').at(-1), { positionMs: 10_000, item: b });
    assert.deepEqual([page.g.currentId, page.g.positionMs], [b, 10_000]);
    // A track that changes for any other reason drops a place that was on its way, the same.
    page.player.seek(100);
    page.player.nextSong();
    await page.timers.advance(core.SEEK_EVERY_MS);
    page.intervals[0].fn();
    assert.equal(page.player.positionCache.val, 2);
    assert.ok(page.stats().currentTime < 1, `after a skip the bar shows ${page.stats().currentTime}`);
  });

  test('a seek while the group plays: the bar moves on from where the seek is going', async () => {
    const page = await open(['a']);
    page.player.playPause();
    await settle();
    let release;
    page.server.gate = (call) => (call.path.endsWith('/seek') ? new Promise((resolve) => { release = resolve; }) : undefined);
    page.player.seek(60);
    await page.timers.advance(400);
    page.intervals[0].fn();
    assert.equal(page.stats().currentTime, 60.4, 'the request is still out: the bar is at the place asked for, and moving');
    page.server.gate = null;
    release();
    await settle();
    page.intervals[0].fn();
    assert.ok(Math.abs(page.stats().currentTime - 60) < 1.5, `the group has said where it is: ${page.stats().currentTime}`);
  });

  test('mute and unmute go back to what the group was at, and never to full from a page that does not know', async () => {
    const page = await open(['a']);
    assert.equal(page.stats().volume, 50);
    page.player.toggleMute();
    assert.equal(page.stats().volume, 0);
    await page.timers.advance(core.VOLUME_EVERY_MS);
    page.player.toggleMute();
    assert.equal(page.stats().volume, 50, 'back to what it was');
    await page.timers.advance(core.VOLUME_EVERY_MS);
    assert.deepEqual(page.server.bodies('/volume'), [{ volume: 0 }, { volume: 50 }]);
    // Set by another page since, and then muted there: this page has seen the 30.
    await page.timers.advance(2000);
    page.g.volume = 30;
    page.server.bump();
    await settle();
    page.g.volume = 0;
    page.server.bump();
    await settle();
    assert.equal(page.stats().volume, 0);
    page.player.toggleMute();
    assert.equal(page.stats().volume, 30);

    // A page that comes to a group somebody else has muted knows no volume to go back to. In a browser's
    // own player that is 100 (alpha/vp.js lastVol). Here it would be every room at full volume.
    const server = fakeServer();
    server.addGroup({ volume: 0 });
    const late = bootPage({ server });
    late.player.toggleMute();   // (before the group has said anything: nothing at all)
    await late.ready();
    assert.deepEqual(server.bodies('/volume'), []);
    late.player.toggleMute();
    assert.equal(late.stats().volume, 20);
    await late.timers.advance(core.VOLUME_EVERY_MS);
    assert.deepEqual(server.bodies('/volume'), [{ volume: 20 }]);
    // The web app asks the player for it where the player has one: the bar's button and the mute key.
    const vp = fs.readFileSync(path.join(JS, '..', '..', 'alpha', 'vp.js'), 'utf8').replace(/\r\n/g, '\n');
    assert.match(vp, /toggleMute: function \(\) \{\s*(?:\/\/[^\n]*\s*)*if \(typeof MSTREAMPLAYER\.toggleMute === 'function'\) \{\s*MSTREAMPLAYER\.toggleMute\(\);\s*return;\s*\}/);
    assert.match(vp, /case 'mute': playerVue\.toggleMute\(\); break;/);
  });

  test('where it is in its track is shown four times a second, by the page\'s clock, while the group plays', async () => {
    const page = await open(['a']);
    page.player.playPause();
    page.player.seek(60);
    await settle();
    assert.equal(page.stats().currentTime, 60);
    await page.timers.advance(1000);
    page.intervals[0].fn();
    assert.equal(page.stats().currentTime, 61);
    await page.timers.advance(10_000_000);
    page.intervals[0].fn();
    assert.equal(page.stats().currentTime, 180, 'not past the end of the track');
  });

  test('the volume: the slider is not pulled back by a state that is a request behind, and is the group\'s again after it', async () => {
    const page = await open(['a']);
    assert.equal(page.stats().volume, 50);
    let release;
    page.server.gate = (call) => (call.path.endsWith('/volume') ? new Promise((resolve) => { release = resolve; }) : undefined);
    page.player.changeVolume(20);
    assert.equal(page.stats().volume, 20, 'it moves under the finger');
    await settle();
    page.server.bump();   // a state from before the request got there: the group still says 50
    await settle();
    assert.equal(page.stats().volume, 20);
    page.server.gate = null;
    release();
    await settle();
    assert.deepEqual([page.server.bodies('/volume'), page.g.volume], [[{ volume: 20 }], 20]);
    // Another page moves it later: this one shows that.
    await page.timers.advance(2000);
    page.g.volume = 70;
    page.server.bump();
    await settle();
    assert.equal(page.stats().volume, 70);
    // A request that never got there: after the wait the slider is where the group is.
    page.server.down = true;
    page.player.changeVolume(5);
    assert.equal(page.stats().volume, 5);
    await page.timers.advance(1500);
    assert.equal(page.stats().volume, 70);
    for (const not of [NaN, -1, 101, 'loud']) { page.player.changeVolume(not); }
    assert.equal(page.stats().volume, 70);
  });

  test('what the server refused is said in its own words, as text; the same thing twice in a row is said once', async () => {
    const page = await open(['a']);
    for (let i = 0; i < 2; i++) { page.server.plan.push((call) => (call.path.endsWith('/play') ? refuse(409, '<b>16</b> groups are playing & more') : undefined)); }
    page.player.playPause();
    await settle();
    page.player.playPause();
    await settle();
    assert.deepEqual(page.toasts, ['speakers.noticeRefused &lt;b&gt;16&lt;/b&gt; groups are playing &amp; more']);
  });
});

describe('group player: this page as one of the group\'s speakers', LIMIT, () => {
  const speakerRow = (group) => ({ id: 'this-device', name: 'Chrome (Windows)', user: 'paul', group, connected: true, away: false, playing: false, volume: 100, muted: false, settable: ['volume', 'mute'] });

  test('"Play on this device": the output is unlocked inside the click, then it connects to this server for this group', async () => {
    const page = await open(['a']);
    const speaker = page.player.speaker;
    assert.deepEqual([speaker.supported, speaker.state, speaker.id, speaker.linked], [true, 'off', null, false]);
    let told = 0;
    const off = speaker.subscribe(() => { told += 1; });
    const starting = speaker.start();
    // Still inside the click: a browser lets audio start only there.
    assert.equal(page.players.length, 1);
    assert.deepEqual(page.players[0].log, ['unlock']);
    assert.equal(speaker.state, 'starting');
    assert.equal(await starting, true);
    assert.deepEqual(page.players[0].log, ['unlock', 'connect']);
    assert.deepEqual([speaker.state, speaker.id, speaker.linked], ['on', 'this-device', true]);
    assert.ok(told >= 2);
    const config = page.players[0].config;
    assert.equal(config.url, `ws://music.test:3000/sendspin?token=tok&group=${GID}`);
    assert.deepEqual([config.clientName, config.productName, config.manufacturer, config.suite, Array.from(config.codecs)], ['Chrome (Windows)', 'mStream', 'mStream', 'aesgcm', ['flac', 'pcm']]);
    // Pressed again while it is on: nothing new.
    assert.equal(await speaker.start(), true);
    assert.equal(page.players.length, 1);
    assert.deepEqual(page.players[0].log, ['unlock', 'connect']);
    // The connection drops and comes back by itself: the panel is told both.
    const before = told;
    config.reconnect.onReconnecting(1);
    assert.equal(speaker.linked, false);
    config.reconnect.onReconnected();
    assert.equal(speaker.linked, true);
    config.onStateChange({});
    assert.equal(told, before + 3);
    off();
    // Stopped: the group plays on, on its other speakers.
    speaker.stop();
    assert.deepEqual([speaker.state, speaker.linked, page.players[0].log.at(-1), page.players[0].retrying], ['off', false, 'disconnect user_request', false]);
    assert.equal(told, before + 3, 'one that let go is not told any more');
    // And started again: the same client, which keeps its audio output.
    assert.equal(await speaker.start(), true);
    assert.equal(page.players.length, 1);
    assert.deepEqual(page.players[0].log, ['unlock', 'connect', 'disconnect user_request', 'unlock', 'connect']);
  });

  test('a listener that throws does not keep the others from being told', async () => {
    const page = await open(['a']);
    const errors = [];
    page.sandbox.console = { error: (...args) => { errors.push(args); } };
    let told = 0;
    page.player.speaker.subscribe(() => { throw new Error('a panel that breaks'); });
    page.player.speaker.subscribe(() => { told += 1; });
    assert.equal(await page.player.speaker.start(), true);
    assert.ok(told >= 2);
    assert.ok(errors.length >= 2);
  });

  test('the page goes away: the output is let go of, and a page the browser shows again is not a speaker that says it plays', async () => {
    const page = await open(['a']);
    const speaker = page.player.speaker;
    page.pagehide();   // (never a speaker: nothing to let go of, and nothing thrown)
    assert.equal(await speaker.start(), true);
    let told = 0;
    speaker.subscribe(() => { told += 1; });
    page.pagehide();
    assert.deepEqual([page.players[0].log.at(-1), page.players[0].retrying, speaker.state, speaker.linked, told], ['destroy shutdown', false, 'off', false, 1]);
    // (The Back button brings the page back as it was left.) Pressed again: a client made anew, not the one that was let go of.
    assert.equal(await speaker.start(), true);
    assert.equal(page.players.length, 2);
    assert.deepEqual(page.players[1].log, ['unlock', 'connect']);
    // Leaving while it is still connecting: that connect is nobody's any more.
    page.hooks.connect = () => new Promise(() => {});
    speaker.stop();
    const slow = speaker.start();
    await settle();
    page.pagehide();
    assert.equal(await slow, false);
    assert.deepEqual([speaker.state, page.players[1].retrying], ['off', false]);
  });

  test('what makes this device the same speaker next time is kept under the account\'s name, as the login token says it', async () => {
    // Pressed in the page's first moment: the server has not said who this is yet (`username` is not
    // there). The token is, and says. Kept under no name, every account of the browser would find it.
    const page = await open(['a'], { token: tokenOf('paul'), username: null });
    assert.equal(page.sandbox.MSTREAMAPI.currentServer.username, undefined);
    await page.player.speaker.start();
    const storage = page.players[0].config.storage;
    storage.setItem('sendspin-identity-sk', 'pauls-key');
    assert.equal(page.store.get('mstream-speaker:paul:sendspin-identity-sk'), 'pauls-key');
    assert.equal(storage.getItem('sendspin-identity-sk'), 'pauls-key');
    assert.equal(storage.getItem('sendspin-volume'), null);
    assert.equal(page.store.has('sendspin-identity-sk'), false, 'not under the bare name, which every account of this browser would share');
    assert.deepEqual([...page.store.keys()].filter((key) => key.startsWith('mstream-speaker::')), [], 'and not under no name');
    // Another account in the same browser is another speaker: it does not take this one's.
    const server = fakeServer();
    server.addGroup({ owner: 'anna', name: 'anna' });
    const anna = bootPage({ server, token: tokenOf('anna'), username: null, storage: Object.fromEntries(page.store) });
    await anna.ready();
    await anna.player.speaker.start();
    assert.equal(anna.players[0].config.storage.getItem('sendspin-identity-sk'), null);
    anna.players[0].config.storage.setItem('sendspin-identity-sk', 'annas-key');
    assert.deepEqual([anna.store.get('mstream-speaker:anna:sendspin-identity-sk'), anna.store.get('mstream-speaker:paul:sendspin-identity-sk')], ['annas-key', 'pauls-key']);
    // A server with no accounts has no token, and one speaker for the browser: under no name, whenever it is pressed.
    for (const username of [null, 'mstream-user']) {
      const open1 = fakeServer({ user: 'mstream-user' });
      open1.addGroup();
      const nobody = bootPage({ server: open1, token: '', username });
      await nobody.ready();
      await nobody.player.speaker.start();
      nobody.players[0].config.storage.setItem('sendspin-identity-sk', 'the-browsers-key');
      assert.deepEqual([...nobody.store.keys()], ['mstream-speaker::sendspin-identity-sk']);
    }
    // A browser that gives no storage (private mode): a speaker for this visit, and nothing thrown.
    const locked = await open(['a']);
    locked.sandbox.localStorage = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } };
    await locked.player.speaker.start();
    assert.equal(locked.players[0].config.storage.getItem('sendspin-identity-sk'), null);
    locked.players[0].config.storage.setItem('sendspin-identity-sk', 'x');
  });

  test('the page\'s speaker is put into the page\'s group when the state first shows it somewhere else, and only then', async () => {
    const page = await open(['a']);
    page.server.addGroup({ id: OTHER, name: 'Kitchen', kind: 'user' });
    await page.player.speaker.start();
    await settle();
    assert.deepEqual(page.server.bodies('/speakers'), [], 'the state has not shown it yet: nothing to do');
    // A browser that last played another group: the server put it back there.
    page.server.speakers.push(speakerRow(OTHER));
    page.server.bump();
    await settle();
    assert.deepEqual(page.server.bodies('/speakers'), [{ add: ['this-device'] }]);
    assert.equal(page.server.speakers[0].group, GID);
    // Taken out of the group afterwards (in the panel, or by another page): it stays out.
    page.server.speakers[0].group = null;
    page.server.bump();
    page.server.bump();
    await settle();
    assert.equal(page.server.bodies('/speakers').length, 1);

    // One that the server put into this group itself needs nothing.
    const direct = await open(['a']);
    direct.server.speakers.push(speakerRow(GID));
    await direct.player.speaker.start();
    await settle();
    direct.server.speakers[0].group = null;
    direct.server.bump();
    await settle();
    assert.deepEqual(direct.server.bodies('/speakers'), []);

    // A browser the server already knows, as it last was: offline, in THIS group. (Found in a real
    // browser. The page went by the state from before the connection, took the device to be in the
    // group already, and never put it in when the server seated the new connection elsewhere.)
    const known = await open(['a']);
    known.server.speakers.push({ ...speakerRow(GID), connected: false });
    known.server.bump();
    await settle();
    await known.player.speaker.start();
    await settle();
    assert.deepEqual(known.server.bodies('/speakers'), [], 'a state that shows it offline says nothing about this connection');
    Object.assign(known.server.speakers[0], { connected: true, group: null });
    known.server.bump();
    await settle();
    assert.deepEqual(known.server.bodies('/speakers'), [{ add: ['this-device'] }]);
    assert.equal(known.server.speakers[0].group, GID);

    // A refusal is said (a group this account may not place speakers in).
    const refused = await open(['a']);
    refused.server.speakers.push(speakerRow(null));
    refused.server.plan.push((call) => (call.path.endsWith('/speakers') ? refuse(403, 'only an admin places another account\'s speaker') : undefined));
    await refused.player.speaker.start();
    await settle();
    assert.deepEqual(refused.toasts, ['speakers.noticeRefused only an admin places another account\'s speaker']);
    refused.server.bump();
    await settle();
    assert.equal(refused.server.bodies('/speakers').length, 1, 'and not asked for again with every state');
  });

  test('a start that fails leaves it off, says so, and tells the client to stop trying', async () => {
    const page = await open(['a']);
    const speaker = page.player.speaker;
    // What the client rejects with when its socket would not open: the socket's error event, which has no words.
    page.hooks.connect = () => Promise.reject({ type: 'error' });
    assert.equal(await speaker.start(), false);
    assert.deepEqual([speaker.state, speaker.linked, page.toasts], ['off', false, ['speakers.noticeHere']]);
    // Left to itself the client would try again a second later, and again, with no limit; and when it
    // got through it would play, on a page that says it is off.
    assert.deepEqual([page.players[0].retrying, page.players[0].log.at(-1)], [false, 'disconnect user_request']);
    // An error that has words (the audio output could not be opened) is said with them.
    page.hooks.connect = () => Promise.reject(new Error('no audio output'));
    assert.equal(await speaker.start(), false);
    assert.deepEqual(page.toasts.at(-1), 'speakers.noticeHere no audio output');
    assert.equal(page.players[0].retrying, false);
    // The client is never left trying while the page says off, whatever it is told by it later.
    // (Told that it is trying again, the page stops it a moment after, not in that call: see the
    // test with the real client, below, for why.)
    const calls = page.players[0].log.length;
    page.players[0].config.reconnect.onReconnecting(3);
    assert.equal(page.players[0].log.length, calls);
    await settle();
    page.players[0].config.reconnect.onReconnected();
    assert.deepEqual([speaker.linked, speaker.state, page.players[0].log.slice(calls)], [false, 'off', ['disconnect user_request', 'disconnect user_request']]);
  });

  test('stopped while it is connecting: it stays stopped, and the connect is ended, not waited for', async () => {
    const page = await open(['a']);
    const speaker = page.player.speaker;
    page.hooks.connect = () => new Promise(() => {});   // a server that takes its time
    const slow = speaker.start();
    await settle();
    assert.equal(speaker.state, 'starting');
    speaker.stop();
    assert.equal(speaker.state, 'off');
    assert.equal(await slow, false);
    assert.deepEqual([speaker.state, page.players[0].retrying, page.toasts], ['off', false, []], 'and nothing is said of it');

    // Stopped and started again while the first connect is still out: the output is unlocked in the
    // second click, and the second connect waits for the first to be over. One client, one connect at a time.
    const log = page.players[0].log;
    log.length = 0;
    const opens = [];
    page.hooks.connect = () => new Promise((resolve) => { opens.push(resolve); });
    const first = speaker.start();
    await settle();
    speaker.stop();
    const second = speaker.start();
    assert.deepEqual(log, ['unlock', 'connect', 'disconnect user_request', 'unlock']);
    await settle();
    assert.deepEqual(log, ['unlock', 'connect', 'disconnect user_request', 'unlock', 'connect'], 'the first is over: the second is asked for, and nothing has told the client to stop since');
    opens.at(-1)();
    assert.deepEqual([await first, await second, speaker.state, page.players[0].retrying], [false, true, 'on', true]);
  });

  test('stopped before the audio output was unlocked: the client is never asked to connect', async () => {
    // The press unlocks the output first, and that takes a moment. Stopped within it, there is nothing to
    // let go of yet; and a connect that was asked for all the same would put the device on the server's
    // list for a moment, as a speaker of a page that says it is off.
    const page = await open(['a']);
    const speaker = page.player.speaker;
    const seen = [];
    speaker.subscribe(() => { seen.push(speaker.state); });
    const pressed = speaker.start();
    speaker.stop();
    assert.equal(await pressed, false);
    await settle();
    assert.deepEqual(page.players[0].log.filter((entry) => entry === 'connect'), [], 'never connected');
    assert.deepEqual([speaker.state, speaker.linked, page.toasts], ['off', false, []]);
    // Whoever shows what this device is doing was told of each change: starting, and off again.
    assert.deepEqual(seen, ['starting', 'off']);
  });

  test('a connect that lands after the stop is let go of, and the page stays off', async () => {
    // A socket that opened in the very moment the stop was pressed: the client says "connected" although
    // it was told to stop. (The stand-in's connect ends when it is told to stop. This one's does not.)
    const opened = [];
    class LateClient {
      constructor() { this.log = []; this.clientId = 'this-device'; opened.push(this); }
      unlock() { return Promise.resolve(); }
      connect() { this.log.push('connect'); return new Promise((resolve) => { this.land = resolve; }); }
      disconnect(reason) { this.log.push(`disconnect ${reason}`); }
      destroy() { this.log.push('destroy'); }
    }
    const page = await open(['a'], { sendspin: LateClient });
    const speaker = page.player.speaker;
    const seen = [];
    speaker.subscribe(() => { seen.push(speaker.state); });
    const pressed = speaker.start();
    await settle();
    speaker.stop();
    opened[0].land();
    assert.equal(await pressed, false);
    assert.deepEqual(opened[0].log, ['connect', 'disconnect user_request', 'disconnect user_request'], 'told to stop, and told again when its connect landed all the same');
    assert.deepEqual([speaker.state, speaker.linked, page.server.bodies('/speakers')], ['off', false, []]);
    assert.deepEqual(seen, ['starting', 'off']);
    // A press after that is a start like any other, and it is this press's connect that counts.
    const again = speaker.start();
    await settle();
    opened[0].land();
    assert.deepEqual([await again, speaker.state], [true, 'on']);
    // A start that fails tells whoever shows it, as well: it is off again, not "connecting" for ever.
    const failing = await open(['a']);
    const states = [];
    failing.player.speaker.subscribe(() => { states.push(failing.player.speaker.state); });
    failing.hooks.connect = () => Promise.reject({ type: 'error' });
    assert.equal(await failing.player.speaker.start(), false);
    assert.deepEqual(states, ['starting', 'off']);
  });

  test('pressed again after a stop, the device is put into the page\'s group again', async () => {
    const page = await open(['a']);
    page.server.addGroup({ id: OTHER, name: 'Kitchen', kind: 'user' });
    const speaker = page.player.speaker;
    const elsewhere = () => { page.server.speakers = [{ id: 'this-device', name: 'Chrome (Windows)', user: 'paul', group: OTHER, connected: true, away: false, playing: false, volume: 100, muted: false, settable: ['volume', 'mute'] }]; };
    await speaker.start();
    elsewhere();
    page.server.bump();
    await settle();
    assert.deepEqual(page.server.bodies('/speakers'), [{ add: ['this-device'] }]);
    // Another page takes it to its own group. That is left alone: this page put it in once.
    elsewhere();
    page.server.bump();
    await settle();
    assert.equal(page.server.bodies('/speakers').length, 1);
    // Stopped, and "Play on this device" pressed again on this page: that asks for this page's group again.
    speaker.stop();
    await speaker.start();
    page.server.bump();
    await settle();
    assert.deepEqual(page.server.bodies('/speakers'), [{ add: ['this-device'] }, { add: ['this-device'] }]);
  });

  test('a page whose script runs when the document has been read already starts all the same', async () => {
    const server = fakeServer();
    server.addGroup();
    const page = bootPage({ server, readyState: 'interactive' });
    assert.deepEqual(server.sent(), [], 'not inside the script itself: the web app\'s own scripts come after it');
    await page.timers.advance(0);
    assert.equal(server.sent()[0], 'POST /groups/default');
    assert.equal(page.badge.textContent, 'speakers.badge {"name":"paul"}');
    assert.equal(page.intervals.length, 1);
  });

  test('before the group is known, and in a browser where the client did not load, there is nothing to start', async () => {
    const early = bootPage();
    assert.equal(await early.player.speaker.start(), false);
    assert.equal(early.players.length, 0);

    const server = fakeServer();
    server.addGroup();
    const bare = bootPage({ server, sendspin: false });
    await bare.ready();
    bare.pagehide();   // (nothing to let go of, and nothing thrown)
    assert.equal(bare.player.speaker.supported, false);
    assert.equal(await bare.player.speaker.start(), false);
    assert.equal(bare.player.speaker.state, 'off');
    bare.player.speaker.stop();
    assert.deepEqual(bare.toasts, []);
  });

  test('the badge opens the Speakers panel, and on a phone brings up the column it is in', () => {
    const calls = [];
    const tab = { id: 'the first tab' };
    const nav = { id: 'nav-speakers' };
    const speakersPanel = () => {};
    const page = bootPage({ globals: { changeView: (fn, el) => { calls.push(['changeView', fn, el]); }, speakersPanel, toggleThing: (el, on) => { calls.push(['toggleThing', el, on]); } } });
    page.sandbox.document.querySelector = (selector) => (selector === '.m-tab' ? tab : null);
    page.sandbox.document.getElementById = (id) => (id === 'nav-speakers' ? nav : null);
    page.sandbox.groupBadgePressed();
    // (On a phone "Now Playing" may be the tab that is up: the panel would open in the column that is not shown.)
    assert.deepEqual(calls, [['changeView', speakersPanel, nav], ['toggleThing', tab, true]]);
    // A page that has neither (yet): nothing thrown.
    bootPage().sandbox.groupBadgePressed();
  });
});

describe('group player: this device\'s own controls, while it is a speaker', LIMIT, () => {
  /** A browser's Media Session, as far as the page uses one: what is on it, and every call that was made. */
  function fakeMediaSession() {
    const session = {
      metadata: undefined,
      playbackState: 'none',
      handlers: {},
      set: [],          // every setActionHandler: [action, was a handler given?]
      positions: [],    // every setPositionState: what it was given, null for nothing
      setActionHandler(action, handler) {
        session.set.push([action, handler !== null]);
        if (handler === null) { delete session.handlers[action]; } else { session.handlers[action] = handler; }
      },
      setPositionState(state) { session.positions.push(state === undefined ? null : { ...state }); },
    };
    return session;
  }
  class FakeMediaMetadata {
    constructor(init) { Object.assign(this, init); }
  }
  /** A page of paul's group on a device with a Media Session. `part` is what of it the browser has. */
  async function onDevice({ session = fakeMediaSession(), part = {} } = {}) {
    const page = await open(['a'], { globals: { navigator: { userAgent: CHROME, mediaSession: session }, MediaMetadata: FakeMediaMetadata, ...part } });
    return { ...page, session, shown: () => (session.metadata ? JSON.parse(JSON.stringify(session.metadata)) : session.metadata) };
  }
  const metadata = (title = 'One', extra = {}) => ({ timestamp: 5_000_000, title, artist: 'Someone', album: 'Something', progress: { track_progress: 0, track_duration: 200000, playback_speed: 1000 }, ...extra });
  const resting = (title = 'One', at = 30000) => metadata(title, { progress: { track_progress: at, track_duration: 200000, playback_speed: 0 } });
  const controller = (commands = ['play', 'pause', 'next', 'previous', 'volume', 'mute', 'seek', 'seek_relative']) => ({ supported_commands: commands, volume: 40, muted: false, repeat: 'off', shuffle: false, seek_max_ms: 200000 });
  const KEYS = ['play', 'pause', 'previoustrack', 'nexttrack', 'seekto'];
  /** The Sendspin client says what the server's state is, as it does whenever something of it changes. */
  const says = (page, serverState) => { page.players[0].config.onStateChange({ isPlaying: true, volume: 100, muted: false, serverState, groupState: {} }); };
  /** What the device shows and takes, in a few words. */
  const device = (page) => [page.session.metadata ? page.session.metadata.title : page.session.metadata, page.session.playbackState, Object.keys(page.session.handlers).sort()];

  test('a page that is no speaker leaves the device alone', async () => {
    const page = await onDevice();
    page.player.playPause();
    await settle();
    assert.equal(page.session.metadata, undefined);
    assert.deepEqual([page.session.set, page.session.positions, page.session.playbackState], [[], [], 'none']);
  });

  test('one that was a speaker for a moment and showed nothing leaves it alone too', async () => {
    const page = await onDevice();
    await page.player.speaker.start();
    page.player.speaker.stop();
    page.pagehide();
    assert.equal(page.session.metadata, undefined, 'nothing was put there, so nothing is taken off');
    assert.deepEqual([page.session.set, page.session.playbackState], [[], 'none']);
  });

  test('a speaker shows what the group says it plays, takes the keys the group offers, and says where in the track it is', async () => {
    const page = await onDevice();
    await page.player.speaker.start();
    assert.equal(page.session.metadata, undefined, 'nothing before the group has said anything');
    page.hooks.progress = { positionMs: 61500, durationMs: 200000, playbackSpeed: 1 };
    says(page, { metadata: metadata(), controller: controller() });
    assert.deepEqual(page.shown(), { title: 'One', artist: 'Someone', album: 'Something', artwork: [] });
    assert.ok(page.session.metadata instanceof FakeMediaMetadata, 'as the browser\'s own kind of thing');
    assert.deepEqual(Object.keys(page.session.handlers).sort(), [...KEYS].sort());
    assert.equal(page.session.playbackState, 'playing');
    assert.deepEqual(page.session.positions, [{ duration: 200, position: 61.5, playbackRate: 1 }]);
  });

  test('it says the track rests when the group says so: a group at rest when the device joins, a pause, a seek that is being prepared', async () => {
    const page = await onDevice();
    await page.player.speaker.start();
    // The group rests, and this device has only just joined: there is no stream whose end would say so.
    says(page, { metadata: resting(), controller: controller() });
    assert.equal(page.session.playbackState, 'paused');
    says(page, { metadata: metadata(), controller: controller() });
    assert.equal(page.session.playbackState, 'playing');
    // A seek: the group stands at the place it is going to while the audio is prepared, though the stream goes on.
    says(page, { metadata: resting('One', 120000), controller: controller() });
    assert.equal(page.session.playbackState, 'paused');
    says(page, { metadata: metadata('One', { progress: { track_progress: 120000, track_duration: 200000, playback_speed: 1000 } }), controller: controller() });
    assert.equal(page.session.playbackState, 'playing');
  });

  test('the keys that seek by a step are not taken: they are the browser\'s', async () => {
    const page = await onDevice();
    await page.player.speaker.start();
    says(page, { metadata: metadata(), controller: controller() });
    assert.deepEqual(page.session.set.map(([action]) => action).filter((action) => action === 'seekbackward' || action === 'seekforward'), []);
  });

  test('a key is taken only when the group offers its command: the rest are given back to the browser', async () => {
    const page = await onDevice();
    await page.player.speaker.start();
    says(page, { metadata: metadata(), controller: controller(['play', 'pause']) });
    assert.deepEqual(Object.keys(page.session.handlers).sort(), ['pause', 'play']);
    assert.deepEqual(page.session.set.filter(([, given]) => !given).map(([action]) => action).sort(), ['nexttrack', 'previoustrack', 'seekto']);
    // A speaker of another account in the group: the track, and no key at all.
    says(page, { metadata: metadata(), controller: controller([]) });
    assert.deepEqual(page.session.handlers, {});
    assert.equal(page.shown().title, 'One');
  });

  test('a key sends its command over the speaker\'s own connection, not as a request of the page\'s', async () => {
    const page = await onDevice();
    await page.player.speaker.start();
    says(page, { metadata: metadata(), controller: controller() });
    page.server.calls.length = 0;
    page.session.handlers.nexttrack({ action: 'nexttrack' });
    page.session.handlers.previoustrack({ action: 'previoustrack' });
    page.session.handlers.pause({ action: 'pause' });
    page.session.handlers.play({ action: 'play' });
    page.session.handlers.seekto({ action: 'seekto', seekTime: 61.5 });
    assert.deepEqual(JSON.parse(JSON.stringify(page.commands)), [['next'], ['previous'], ['pause'], ['play'], ['seek', { position_ms: 61500 }]]);
    await settle();
    assert.deepEqual(page.server.calls.filter((call) => call.method === 'POST'), [], 'nothing was asked of the HTTP API');
  });

  test('a key the group has just stopped offering does nothing, and nothing is thrown at the browser', async () => {
    const page = await onDevice();
    await page.player.speaker.start();
    says(page, { metadata: metadata(), controller: controller() });
    page.hooks.offered = ['play'];   // the client's own state is a step ahead of what the device was given
    assert.doesNotThrow(() => page.session.handlers.nexttrack({ action: 'nexttrack' }));
    assert.doesNotThrow(() => page.session.handlers.seekto({ action: 'seekto' }), 'a seek to no place');
    assert.deepEqual(page.commands, []);
  });

  test('nothing is put on the device twice: the same word again sets only the place and whether it plays', async () => {
    const page = await onDevice();
    await page.player.speaker.start();
    says(page, { metadata: metadata(), controller: controller() });
    const first = page.session.metadata;
    const handlers = { ...page.session.handlers };
    const set = page.session.set.length;
    says(page, { metadata: metadata(), controller: controller() });
    says(page, { metadata: resting('One'), controller: controller() });
    assert.equal(page.session.metadata, first, 'the same texts are not set again');
    assert.equal(page.session.set.length, set, 'nor are the same keys');
    assert.deepEqual(Object.keys(page.session.handlers).map((action) => page.session.handlers[action] === handlers[action]), KEYS.map(() => true));
    assert.equal(page.session.playbackState, 'paused');
    // Another track: its texts; the keys are as they were.
    says(page, { metadata: metadata('Two'), controller: controller() });
    assert.notEqual(page.session.metadata, first);
    assert.equal(page.shown().title, 'Two');
    assert.equal(page.session.set.length, set);
  });

  test('a track whose length is not known: the place is taken off, not left where the last track was', async () => {
    const page = await onDevice();
    await page.player.speaker.start();
    page.hooks.progress = { positionMs: 5000, durationMs: 200000, playbackSpeed: 1 };
    says(page, { metadata: metadata(), controller: controller() });
    page.hooks.progress = { positionMs: 5000, durationMs: 0, playbackSpeed: 1 };
    says(page, { metadata: metadata('Radio', { progress: { track_progress: 5000, track_duration: 0, playback_speed: 1000 } }), controller: controller(['play', 'pause', 'seek_relative']) });
    assert.deepEqual(page.session.positions, [{ duration: 200, position: 5, playbackRate: 1 }, null]);
    assert.deepEqual(Object.keys(page.session.handlers).sort(), ['pause', 'play']);
  });

  test('a state that arrives while the speaker is still connecting is shown: the group says it once', async () => {
    const page = await onDevice();
    let connected;
    page.hooks.connect = () => new Promise((resolve) => { connected = resolve; });
    const starting = page.player.speaker.start();
    await settle();
    assert.equal(page.player.speaker.state, 'starting');
    says(page, { metadata: metadata(), controller: controller() });
    assert.equal(page.shown().title, 'One');
    connected();
    assert.equal(await starting, true);
    assert.equal(page.shown().title, 'One');
  });

  test('the group says nothing is on: the device is cleared, and shows the next track when there is one', async () => {
    const page = await onDevice();
    await page.player.speaker.start();
    says(page, { metadata: metadata(), controller: controller() });
    says(page, { metadata: { timestamp: 6_000_000 }, controller: controller(['volume', 'mute']) });
    assert.deepEqual(device(page), [null, 'none', []]);
    says(page, { metadata: metadata('Two'), controller: controller() });
    assert.deepEqual(device(page), ['Two', 'playing', [...KEYS].sort()]);
  });

  test('the connection drops: what is shown stays while the audio it holds plays on, and the group\'s next word is taken when it is back', async () => {
    const page = await onDevice();
    await page.player.speaker.start();
    says(page, { metadata: metadata(), controller: controller() });
    const set = page.session.set.length;
    // The client lets go of everything it was told (its connection is gone), and says so.
    says(page, {});
    page.players[0].config.reconnect.onReconnecting(1);
    assert.deepEqual(device(page), ['One', 'playing', [...KEYS].sort()]);
    assert.equal(page.session.set.length, set, 'nothing was touched');
    // A key in that moment has nowhere to go, and nothing is thrown at the browser.
    page.hooks.offered = [];
    assert.doesNotThrow(() => page.session.handlers.nexttrack({ action: 'nexttrack' }));
    // Back: the controller's state comes first (the track's waits for the clock), then the track's.
    page.hooks.offered = null;
    page.players[0].config.reconnect.onReconnected();
    says(page, { controller: controller(['play', 'pause']) });
    assert.deepEqual(device(page), ['One', 'playing', [...KEYS].sort()], 'still as it was: the group has not said what plays');
    says(page, { metadata: resting('Two'), controller: controller(['play', 'pause']) });
    assert.deepEqual(device(page), ['Two', 'paused', ['pause', 'play']]);
  });

  test('stopped, or the page gone: the device no longer shows a track it does not play, and its keys are the browser\'s again', async () => {
    for (const leave of [(page) => page.player.speaker.stop(), (page) => page.pagehide()]) {
      const page = await onDevice();
      await page.player.speaker.start();
      says(page, { metadata: metadata(), controller: controller() });
      const pressed = page.session.handlers.nexttrack;
      leave(page);
      assert.deepEqual(device(page), [null, 'none', []]);
      // A key that was pressed in the very moment it was taken away sends nothing.
      assert.doesNotThrow(() => pressed({ action: 'nexttrack' }));
      assert.deepEqual(page.commands, []);
    }
  });

  test('a word of the group\'s that arrives after this device stopped being a speaker is not shown', async () => {
    const page = await onDevice();
    await page.player.speaker.start();
    says(page, { metadata: metadata(), controller: controller() });
    page.player.speaker.stop();
    const set = page.session.set.length;
    // The client that is letting go still had this to say.
    says(page, { metadata: metadata('Two'), controller: controller() });
    assert.deepEqual(device(page), [null, 'none', []]);
    assert.equal(page.session.set.length, set);
    // Started again, it shows what the group says then.
    await page.player.speaker.start();
    says(page, { metadata: metadata('Three'), controller: controller() });
    assert.deepEqual(device(page), ['Three', 'playing', [...KEYS].sort()]);
  });

  test('a connect that failed leaves nothing on the device', async () => {
    const page = await onDevice();
    page.hooks.connect = () => Promise.reject(new Error('no'));
    const starting = page.player.speaker.start();
    says(page, { metadata: metadata(), controller: controller() });
    assert.equal(await starting, false);
    assert.deepEqual(device(page), [null, 'none', []]);
  });

  test('a browser with no Media Session, or with less of one, is a speaker all the same', async () => {
    // None at all.
    const none = await open(['a']);
    await none.player.speaker.start();
    assert.doesNotThrow(() => says(none, { metadata: metadata(), controller: controller() }));
    none.player.speaker.stop();

    // No MediaMetadata, no place to set, and a key it does not know: what it has is used, and nothing is thrown.
    const session = fakeMediaSession();
    delete session.setPositionState;
    session.setActionHandler = (action, handler) => {
      if (action === 'seekto') { throw new TypeError(`${action} is not a key here`); }
      if (handler === null) { delete session.handlers[action]; } else { session.handlers[action] = handler; }
    };
    const less = await onDevice({ session, part: { MediaMetadata: undefined } });
    await less.player.speaker.start();
    assert.doesNotThrow(() => says(less, { metadata: metadata(), controller: controller() }));
    assert.deepEqual(Object.keys(session.handlers).sort(), ['nexttrack', 'pause', 'play', 'previoustrack']);
    assert.equal(session.metadata, undefined);
    assert.equal(session.playbackState, 'playing');
    assert.doesNotThrow(() => less.player.speaker.stop());

    // A client that cannot say where the track is yet, and one that says nothing at all with its change.
    const early = await onDevice();
    await early.player.speaker.start();
    early.hooks.progress = new Error('not synced yet');
    assert.doesNotThrow(() => says(early, { metadata: metadata(), controller: controller() }));
    assert.deepEqual(early.session.positions, [null]);
    assert.doesNotThrow(() => early.players[0].config.onStateChange());
    assert.doesNotThrow(() => early.players[0].config.onStateChange({}));
    assert.equal(early.shown().title, 'One', 'and what was shown stays');
  });
});

// The real client (webapp/assets/js/lib/sendspin.js) in the page's place of the fake one: what the fake
// only claims about it is held to the library itself. Its sockets are this test's, and its timers the
// page's hand-cranked ones; only unlock() is taken out (it opens an audio output).
describe('group player: with the real Sendspin client', LIMIT, () => {
  const BUNDLE = fs.readFileSync(path.join(JS, 'lib', 'sendspin.js'), 'utf8');
  // paul's login, with a first part that is easy to find again in what the client writes.
  const LOGIN = tokenOf('paul', 'THE-LOGIN-TOKEN');

  async function withRealClient() {
    const sockets = [];
    const lines = [];
    // A browser's WebSocket, as far as the client uses one. Its events come later than the call, as a browser's do.
    class FakeWebSocket {
      constructor(url) {
        this.url = String(url);
        this.readyState = 0;
        sockets.push(this);
      }
      send() {}
      close() {
        if (this.readyState === 3) { return; }
        const opened = this.readyState === 1;
        this.readyState = 3;
        Promise.resolve().then(() => {
          if (!opened && this.onerror) { this.onerror({ type: 'error' }); }
          if (this.onclose) { this.onclose({ code: opened ? 1000 : 1006 }); }
        });
      }
      // What the test makes the server do.
      open() { this.readyState = 1; this.onopen({}); }
      refuse() { this.readyState = 3; this.onerror({ type: 'error' }); this.onclose({ code: 1006 }); }
      drop() { this.readyState = 3; this.onclose({ code: 1006 }); }
    }
    Object.assign(FakeWebSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
    const said = (...args) => { lines.push(args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' ')); };
    const page = await open(['a'], {
      sendspin: false,
      token: LOGIN,
      globals: { WebSocket: FakeWebSocket, TextEncoder, TextDecoder, btoa, atob, crypto: globalThis.crypto, console: { log: said, warn: said, error: said } },
    });
    vm.runInContext(BUNDLE, page.sandbox, { filename: 'sendspin.js' });
    page.sandbox.SENDSPIN.SendspinPlayer.prototype.unlock = () => Promise.resolve();
    return { ...page, sockets, lines };
  }

  test('a connect that fails is not tried again behind the page\'s back', async () => {
    const page = await withRealClient();
    const speaker = page.player.speaker;
    assert.equal(speaker.supported, true);
    const starting = speaker.start();
    await settle();
    assert.equal(page.sockets.length, 1);
    assert.equal(page.sockets[0].url, `ws://music.test:3000/sendspin?token=${LOGIN}&group=${GID}`);
    // The server is restarting: the upgrade is refused.
    page.sockets[0].refuse();
    assert.equal(await starting, false);
    assert.deepEqual([speaker.state, speaker.linked, page.toasts], ['off', false, ['speakers.noticeHere']]);
    // The library arms another try a second after a socket that closed, and another after that, with
    // no limit. Told to stop, it does not: a minute passes and no socket has been asked for.
    await page.timers.advance(60_000);
    assert.equal(page.sockets.length, 1, 'the page says off, and nothing connects behind it');
    assert.equal(speaker.state, 'off');
  });

  test('a client that tries again while the page says off is stopped, although every socket it asks for arms it anew', async () => {
    // No path of the page leaves the client trying while the page says off: each lets go of it first. This
    // is the net under them, and it has to hold against the library as it is: the library says that it is
    // trying again and THEN opens its next socket, which arms its trying again. Told to stop in that call,
    // it was undone at once: the socket stayed, and a server that took it had a speaker the page called off.
    const page = await withRealClient();
    const speaker = page.player.speaker;
    const starting = speaker.start();
    await settle();
    page.sockets[0].open();
    assert.equal(await starting, true);
    // The connection drops, and the client waits a second to try again. Meanwhile something says off
    // and does not tell the client (which no path does today).
    page.sockets[0].drop();
    speaker.state = 'off';
    let told = 0;
    speaker.subscribe(() => { told += 1; });
    await page.timers.advance(1000);
    assert.ok(told > 0, 'whoever shows this device is told that it is not linked any more');
    assert.equal(page.sockets.length, 2, 'it tried: a socket was asked for');
    assert.equal(page.sockets[1].readyState, 3, 'and was let go of at once, before a server could take it');
    await page.timers.advance(120_000);
    assert.equal(page.sockets.length, 2, 'and no other after it, however long it is left');
    assert.deepEqual([speaker.state, speaker.linked], ['off', false]);
  });

  test('the address is written to the console without the login in it', async () => {
    const page = await withRealClient();
    const starting = page.player.speaker.start();
    await settle();
    page.sockets[0].open();
    assert.equal(await starting, true);
    page.sockets[0].drop();
    await page.timers.advance(1000);
    assert.equal(page.sockets.length, 2, 'the connection dropped, and the client is on its way back');
    assert.ok(page.lines.filter((line) => line.includes('Connecting to ws://music.test:3000/sendspin')).length >= 2, page.lines.join(' | '));
    assert.deepEqual(page.lines.filter((line) => line.includes('THE-LOGIN-TOKEN') || line.includes('token=')), [], 'a console is what people paste into a bug report');
  });

  test('on, a connection that drops and comes back, and stop: the page says what the client does', async () => {
    const page = await withRealClient();
    const speaker = page.player.speaker;
    const starting = speaker.start();
    await settle();
    page.sockets[0].open();
    assert.equal(await starting, true);
    assert.deepEqual([speaker.state, speaker.linked], ['on', true]);
    assert.match(speaker.id, /^[A-Za-z0-9_-]{43}$/, 'the id the server lists this speaker under');
    assert.ok(page.store.has('mstream-speaker:paul:sendspin-identity-sk'), 'its key is kept under the account\'s name');
    assert.equal([...page.store.keys()].some((key) => key.startsWith('sendspin-')), false);
    // The connection drops: the client waits a second and asks for another socket, and the page says so.
    page.sockets[0].drop();
    await page.timers.advance(1000);
    assert.deepEqual([page.sockets.length, speaker.state, speaker.linked], [2, 'on', false]);
    page.sockets[1].open();
    assert.deepEqual([speaker.state, speaker.linked], ['on', true]);
    // Stopped: no more sockets, however long it is left.
    speaker.stop();
    await page.timers.advance(60_000);
    assert.deepEqual([page.sockets.length, speaker.state, page.sockets[1].readyState], [2, 'off', 3]);
    // Stopped while a connect is on its way: that socket is closed, and the page does not go on by itself.
    const slow = speaker.start();
    await settle();
    assert.equal(page.sockets.length, 3);
    speaker.stop();
    assert.equal(await slow, false);
    await page.timers.advance(60_000);
    assert.deepEqual([page.sockets.length, speaker.state, page.sockets[2].readyState, page.toasts], [3, 'off', 3, []]);
  });
});
