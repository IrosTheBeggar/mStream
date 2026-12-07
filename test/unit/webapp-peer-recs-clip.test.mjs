// Peer Recommendations' clip and the aside player (webapp/alpha/vp.js;
// docs/peer-recommendations-plan.md §2 items 10–14, §5.4–§5.5, §4.1
// "webapp-peer-recs-clip.test.mjs"), and the page's three API calls
// (webapp/alpha/api.js).
//
// vp.js's aside player (asideEl … asideMainPlaying, module functions) and
// the clip controller (the clip* methods of its playlist component) are
// sliced out of the file by name and run over fakes: one Audio class that
// counts its elements and fires their events, a main player whose
// playPause() toggles playerStats.playing (its Vue watcher — asynchronous
// and coalesced — delivered by the test), a scripted
// MSTREAMAPI.discoveryPreview, and a fake clock for the 429 waits and the
// queued press. PEERRECS is the real module. Leads carry the tile the
// server's own leadTile stamps.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { leadTile } from '../../src/state/discovery-peer-view.js';

const require = createRequire(import.meta.url);
const PR = require('../../webapp/alpha/peer-recs.js');
const VP_SRC = readFileSync(new URL('../../webapp/alpha/vp.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const API_SRC = readFileSync(new URL('../../webapp/alpha/api.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

// One method of a vp.js component (`      name: function (`), one module
// function (`  function name(`), one module-level one-line declaration.
function vpMethodSrc(name) {
  const m = new RegExp(`\\n {6}${name}: (?:async )?function \\(`).exec(VP_SRC);
  assert.ok(m, `vp.js no longer defines ${name} — update this test`);
  const start = m.index + 1 + `      ${name}: `.length;
  const end = VP_SRC.indexOf('\n      },\n', start);
  return VP_SRC.slice(start, end + '\n      }'.length);
}
function vpModuleFn(name) {
  const start = VP_SRC.indexOf(`\n  function ${name}(`);
  assert.ok(start >= 0, `vp.js no longer defines ${name}() — update this test`);
  const end = VP_SRC.indexOf('\n  }\n', start);
  return VP_SRC.slice(start + 1, end + '\n  }'.length);
}
function vpModuleDecl(name) {
  const m = new RegExp(`\\n  (?:const|let) ${name} = [^\\n]*;\\n`).exec(VP_SRC);
  assert.ok(m, `vp.js no longer declares ${name} on one line — update this test`);
  return m[0].trim();
}

const ASIDE_FNS = ['asideMainStats', 'asideEl', 'asideClaim', 'asideStart', 'asidePlay', 'asidePause', 'asideResume', 'asideStop', 'asideMainPlaying',
  'blankDiscoverClip', 'clipPreviewOf', 'dmTileOf'];
const DECLS = ['aside', 'CLIP_LIVE', 'CLIP_QUEUE_MS', 'CLIP_RESULTS_MAX', 'clipNet', 'clipRetryTimer', 'clipWatchers'];
const CLIP_METHODS = ['clipProvider', 'clipToggle', 'clipStart', 'clipHandlers', 'clipAsk', 'clipPump', 'clipSend', 'clipPlay', 'clipSettle', 'clipEnd',
  'clipHalt', 'clipPrefetch', 'clipPause', 'clipResume', 'clipStop', 'clipReset', 'clipRemember', 'clipState', 'clipEmit',
  // the window's tile clip, on the same aside (owner 'window'), and the
  // preview answers it shares with the clip
  'playDiscoverPreview', 'stopDiscoverPreview', 'toggleDiscoverPreview', 'discoverPreviewState', 'dmSeedPreviews', 'dmSharePreview',
  'dmLive', 'dmRecommendation', 'dmFolderFocus', 'dmArt', 'clipProviderCheck',
  // a preview whose clip would not play, forgotten on both sides
  'clipForget', 'dmForgetPreview'];

const DEEZER = { name: 'deezer', title: 'Deezer', capabilities: ['preview'] };
const ITUNES = { name: 'itunes', title: 'Apple Music', capabilities: ['preview'] };
const KITCHEN = 'b2'.repeat(32);
const lead = (title, artist, album, exportId) => ({
  source: 'p2p', title, artist, album, year: 2021, duration: 200, similarity: 0.8, exportId,
  peer: { endpointId: KITCHEN, name: 'Kitchen Radio', label: 'Kitchen Radio' }, tile: leadTile({ artist, album, title }),
});
const SIGNAL = lead('Signal Fires', 'Paper Lantern', 'Night Ferry', 'k1');
const HARBOR = lead('Harbor Lights', 'Paper Lantern', 'Night Ferry', 'k2');
const LONG = lead('Long Exposure', 'Marlowe Fields', 'Daylight Savings', 'k3');
const ARCADE = lead('Arcade Rain', 'Juniper Static', 'Neon Psalms', 'k4');
const NIGHT_FERRY = 'paper lantern|night ferry';
const previewOf = (l, over) => ({
  provider: 'deezer', url: `https://cdn.example/${l.exportId}.mp3`, seconds: 30, title: l.title, artist: l.artist, album: l.album,
  link: `https://www.deezer.com/track/${l.exportId}`, artwork: `https://cdn.example/${l.exportId}.jpg`, attribution: 'Preview from Deezer', match: 0.97, ...over,
});
// The resolve's answers as statusReq hands them over.
const ok = (l, over) => ({ status: 200, body: { plugin: 'deezer', result: { preview: previewOf(l, over) } } });
const none = () => ({ status: 200, body: { plugin: 'deezer', result: { preview: null } } });
const busy = () => ({ status: 429, body: { error: 'plug-in deezer is rate-limited right now — try again shortly' } });
const off = () => ({ status: 403, body: { error: 'discovery plug-ins are disabled' } });
const down = () => ({ status: 0, body: null });
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve, answer: () => promise }; };
const settle = async () => { for (let i = 0; i < 4; i++) { await new Promise((r) => setImmediate(r)); } };

class FakeAudio {
  constructor() { FakeAudio.made.push(this); this.on = {}; this.src = ''; this.paused = true; this.currentTime = 0; this.plays = []; this.refuse = null; }
  addEventListener(type, fn) { (this.on[type] = this.on[type] || []).push(fn); }
  play() {
    this.plays.push(this.src);
    if (this.refuse) { const err = this.refuse; this.refuse = null; return Promise.reject(err); }
    this.paused = false;
    return Promise.resolve();
  }
  pause() { this.paused = true; }
  fire(type) { (this.on[type] || []).forEach((fn) => fn()); }
}
FakeAudio.made = [];

// `group`: the page is a group's (/group, where `groupMode` is defined and the
// main player is the group's shared queue).
function makeClip({ plugins = [DEEZER], playing = false, answers = [], available = true, group = false } = {}) {
  FakeAudio.made = [];
  // the main player: playPause() toggles; its watcher is delivered by the
  // test, as Vue does — later, and only for a value that changed
  const player = { playerStats: { playing }, toggles: [], delivered: playing,
    playPause() { player.playerStats.playing = !player.playerStats.playing; player.toggles.push(player.playerStats.playing ? 'play' : 'pause'); } };
  const clock = { now: 0, list: [], seq: 0 };
  const setT = (fn, ms) => { clock.seq += 1; clock.list.push({ id: clock.seq, at: clock.now + ms, ms, fn }); return clock.seq; };
  const clearT = (id) => { clock.list = clock.list.filter((x) => x.id !== id); };
  const calls = [];
  const queue = answers.slice();
  // the window's tile asks the same resolve without its status
  const resolves = [];
  const resolveQueue = [];
  const api = {
    discoveryPluginResolve: (name, rec) => {
      resolves.push({ name, title: rec.title, rec });
      assert.ok(resolveQueue.length > 0, `an unexpected window resolve for ${rec.title}`);
      return Promise.resolve(resolveQueue.shift());
    },
    discoveryPreview: (name, rec) => {
      calls.push({ name, title: rec.title, rec });
      assert.ok(queue.length > 0, `an unexpected resolve for ${rec.title}`);
      const next = queue.shift();
      return typeof next === 'function' ? next() : Promise.resolve(next);
    },
  };
  const body = `
    ${group ? "const groupMode = { group: 'default' };" : ''}
    ${DECLS.map(vpModuleDecl).join('\n')}
    ${ASIDE_FNS.map(vpModuleFn).join('\n')}
    return {
      methods: { ${CLIP_METHODS.map((n) => `${n}: ${vpMethodSrc(n)}`).join(',\n')} },
      blank: blankDiscoverClip, aside, clipNet, watchers: clipWatchers, asideMainPlaying, asideStop,
    };`;
  const mod = new Function('PEERRECS', 'MSTREAMAPI', 'MSTREAMPLAYER', 'Audio', 'setTimeout', 'clearTimeout', body)(PR, api, player, FakeAudio, setT, clearT);
  const vm = {
    discover: { plugins: { available, list: plugins }, clip: mod.blank(), modal: { playing: null } },
    $set(o, k, v) { o[k] = v; }, $delete(o, k) { delete o[k]; },
    ensureDiscoverPlugins: async () => vm.discover.plugins.list,
    ...mod.methods,
  };
  const events = [];
  mod.watchers.push((ev) => events.push(ev));
  const deliver = () => {
    if (player.playerStats.playing !== player.delivered) { player.delivered = player.playerStats.playing; mod.asideMainPlaying(player.delivered); }
  };
  // a step: its promises settle, then the main player's watcher runs
  const step = async () => { await settle(); deliver(); await settle(); };
  const tick = async (ms) => {
    const end = clock.now + ms;
    for (;;) {
      const due = clock.list.filter((x) => x.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) { break; }
      clock.list = clock.list.filter((x) => x !== due);
      clock.now = due.at;
      due.fn();
      await step();
    }
    clock.now = end;
  };
  // the user presses the main player's play
  const userPlays = async () => { player.playerStats.playing = true; await step(); };
  const el = () => FakeAudio.made[0];
  const types = () => events.map((e) => e.type);
  return { vm, mod, api, calls, queue, resolves, resolveQueue, player, clock, events, types, step, tick, userPlays, el, c: vm.discover.clip };
}

describe('the aside player: one element, the main player paused once and resumed once (§2 items 13–14)', () => {
  test('one <audio> element for every clip and every window tile — Safari plays a reused one again without a press', async () => {
    const h = makeClip({ answers: [ok(SIGNAL), ok(HARBOR)] });
    await h.vm.clipStart(SIGNAL);
    await h.step();
    await h.vm.clipStart(HARBOR);
    await h.step();
    h.vm.playDiscoverPreview('deezer', previewOf(LONG));
    await h.step();
    await h.vm.clipStart(SIGNAL);   // the visit's answer: no call
    await h.step();
    assert.equal(FakeAudio.made.length, 1);
    assert.deepEqual(h.el().plays, ['https://cdn.example/k1.mp3', 'https://cdn.example/k2.mp3', 'https://cdn.example/k3.mp3', 'https://cdn.example/k1.mp3']);
    assert.equal(h.el().preload, 'auto');
    assert.equal(h.calls.length, 2);
  });

  test('main playing: paused when the first clip starts (not while it is asked for), kept paused across three hand-offs, resumed once', async () => {
    const asked = deferred();
    const h = makeClip({ playing: true, answers: [asked.answer, ok(HARBOR), ok(LONG)] });
    h.vm.clipStart(SIGNAL);
    await h.step();
    assert.deepEqual([h.c.status, h.player.toggles], ['resolving', []], 'it plays on while the clip is asked for');
    asked.resolve(ok(SIGNAL));
    await h.step();
    assert.deepEqual([h.c.status, h.player.toggles, h.player.playerStats.playing], ['playing', ['pause'], false]);
    // 1: the next lead (Preview all, ⏭)
    await h.vm.clipStart(HARBOR);
    await h.step();
    // 2: a window's tile takes the aside
    h.vm.playDiscoverPreview('deezer', previewOf(ARCADE));
    await h.step();
    assert.deepEqual([h.c.status, h.events[h.events.length - 1].type, h.events[h.events.length - 1].why, h.vm.discover.modal.playing], ['idle', 'stopped', 'preempted', 'deezer']);
    // 3: the page's clip takes it back
    await h.vm.clipStart(LONG);
    await h.step();
    assert.deepEqual([h.c.status, h.vm.discover.modal.playing], ['playing', null], 'the tile let go');
    assert.deepEqual(h.player.toggles, ['pause'], 'no resume / pause blip between clips');
    assert.equal(h.vm.clipStop('user'), true);
    await h.step();
    assert.deepEqual([h.player.toggles, h.player.playerStats.playing, h.c.status], [['pause', 'play'], true, 'idle'], 'resumed once, and its own resume ends nothing');
    assert.equal(h.vm.clipStop('user'), false, 'nothing live: a second stop is nothing');
    assert.deepEqual(h.player.toggles, ['pause', 'play']);
  });

  test('main not playing: never touched — not by a clip, a tile, a hand-off, an end or a stop', async () => {
    const h = makeClip({ answers: [ok(SIGNAL), ok(HARBOR)] });
    await h.vm.clipStart(SIGNAL);
    await h.step();
    h.el().fire('ended');
    await h.vm.clipStart(HARBOR);
    await h.step();
    h.vm.playDiscoverPreview('deezer', previewOf(LONG));
    h.vm.stopDiscoverPreview();
    h.vm.clipStop('user');
    await h.step();
    assert.deepEqual(h.player.toggles, []);
  });

  test('on a group\'s page the main player is everyone\'s: a clip plays beside it, never pauses it, and is not ended by it', async () => {
    // /group (assets/js/mstream.group-player.js): MSTREAMPLAYER.playPause() there pauses the group in every
    // room, for everyone who listens. A 30-second clip on one phone is no reason for that.
    const h = makeClip({ playing: true, answers: [ok(SIGNAL), ok(HARBOR)], group: true });
    await h.vm.clipStart(SIGNAL);
    await h.step();
    assert.deepEqual([h.c.status, h.player.toggles, h.player.playerStats.playing, h.el().paused], ['playing', [], true, false], 'the group plays on, and the clip plays beside it');
    // Somebody else pauses the group and starts it again meanwhile: that is none of the clip's business.
    h.player.playerStats.playing = false;
    await h.step();
    await h.userPlays();
    assert.deepEqual([h.c.status, h.el().paused], ['playing', false], 'a group that starts does not end the clip');
    // A hand-off, an end and a stop: the group is not touched by any of them.
    await h.vm.clipStart(HARBOR);
    await h.step();
    h.el().fire('ended');
    await h.step();
    h.vm.clipStop('user');
    await h.step();
    assert.deepEqual([h.player.toggles, h.player.playerStats.playing, h.c.status], [[], true, 'idle']);
    // A group that is paused when the clip starts is left paused when it ends (nothing to "resume").
    const quiet = makeClip({ playing: false, answers: [ok(SIGNAL)], group: true });
    await quiet.vm.clipStart(SIGNAL);
    await quiet.step();
    quiet.el().fire('ended');
    await quiet.step();
    assert.deepEqual([quiet.player.toggles, quiet.c.status], [[], 'idle']);
    // (And on the player's own page it is as it was: the tests around this one.)
  });

  test('a session ends by itself once nobody carries it on: a clip played out, a none, a refused play — each resumes the main player once', async () => {
    const h = makeClip({ playing: true, answers: [ok(SIGNAL)] });
    await h.vm.clipStart(SIGNAL);
    await h.step();
    h.el().fire('ended');
    await h.step();
    assert.deepEqual([h.c.status, h.types().slice(-1)[0], h.player.toggles], ['idle', 'ended', ['pause', 'play']]);
    // Preview all: the listener starts the next lead inside 'ended' — the session goes on
    const all = makeClip({ playing: true, answers: [ok(SIGNAL), none(), ok(LONG)] });
    const next = { ended: HARBOR, none: LONG };
    all.mod.watchers.push((ev) => { if (next[ev.type] && ev.key !== PR.leadKey(LONG)) { all.vm.clipStart(next[ev.type]); } });
    await all.vm.clipStart(SIGNAL);
    await all.step();
    all.el().fire('ended');
    await all.step();
    assert.deepEqual([all.c.key, all.c.status, all.player.toggles], [PR.leadKey(LONG), 'playing', ['pause']], 'Harbor Lights had none: skipped, the main player still paused');
    all.el().fire('ended');
    await all.step();
    assert.deepEqual(all.player.toggles, ['pause', 'play'], 'the chain ended: resumed once');
    // a play() the browser refuses (the element is the first clip's): failed, and the session ends
    const h2 = makeClip({ playing: true, answers: [ok(SIGNAL), ok(HARBOR)] });
    await h2.vm.clipStart(SIGNAL);
    await h2.step();
    h2.el().refuse = Object.assign(new Error('not allowed'), { name: 'NotAllowedError' });
    await h2.vm.clipStart(HARBOR);
    await h2.step();
    assert.deepEqual([h2.c.status, h2.types().slice(-1)[0], h2.player.toggles], ['failed', 'failed', ['pause', 'play']]);
    // an AbortError is the aside's own pause or swap: nothing
    const h3 = makeClip({ answers: [ok(SIGNAL)] });
    await h3.vm.clipStart(SIGNAL);
    await h3.step();
    h3.el().refuse = Object.assign(new Error('interrupted'), { name: 'AbortError' });
    h3.vm.clipPause();
    h3.vm.clipResume();
    await h3.step();
    assert.equal(h3.c.status, 'playing');
  });

  test('the user starting the main player ends the clip, and nothing resumes the main player for it later', async () => {
    const h = makeClip({ playing: true, answers: [ok(SIGNAL)] });
    await h.vm.clipStart(SIGNAL);
    await h.step();
    assert.deepEqual(h.player.toggles, ['pause']);
    await h.userPlays();
    assert.deepEqual([h.c.status, h.types().slice(-1)[0], h.events[h.events.length - 1].why, h.el().paused], ['idle', 'stopped', 'main', true]);
    h.vm.clipStop('user');
    h.el().fire('ended');
    await h.step();
    assert.deepEqual(h.player.toggles, ['pause'], 'never played again by the clip');
    // paused clips too
    const p = makeClip({ playing: true, answers: [ok(SIGNAL)] });
    await p.vm.clipStart(SIGNAL);
    await p.step();
    p.vm.clipPause();
    await p.userPlays();
    assert.deepEqual([p.c.status, p.player.toggles], ['idle', ['pause']]);
    // a clip asked for while the main player was paused: the user's play cancels it before it starts
    const asked = deferred();
    const q = makeClip({ playing: false, answers: [asked.answer] });
    q.vm.clipStart(SIGNAL);
    await q.step();
    await q.userPlays();
    assert.deepEqual([q.c.status, q.types().slice(-1)[0]], ['idle', 'stopped']);
    asked.resolve(ok(SIGNAL));
    await q.step();
    assert.deepEqual([q.c.status, FakeAudio.made.length, q.player.toggles], ['idle', 0, []], 'its answer plays nothing');
    assert.equal(q.c.results[PR.leadKey(SIGNAL)].status, 'ready', 'and is kept for the visit');
    // the main player's own song change while the first clip is asked for ends nothing
    const song = deferred();
    const s = makeClip({ playing: true, answers: [song.answer] });
    s.vm.clipStart(SIGNAL);
    await s.step();
    s.player.playerStats.playing = false;
    await s.step();
    s.player.playerStats.playing = true;
    await s.step();
    assert.equal(s.c.status, 'resolving');
    song.resolve(ok(SIGNAL));
    await s.step();
    assert.deepEqual([s.c.status, s.player.toggles], ['playing', ['pause']]);
    // asked while it played, started once it had stopped (paused by the
    // user, its queue ended): the user's play ends that clip too
    const late = deferred();
    const l = makeClip({ playing: true, answers: [late.answer] });
    l.vm.clipStart(SIGNAL);
    await l.step();
    l.player.playerStats.playing = false;
    await l.step();
    late.resolve(ok(SIGNAL));
    await l.step();
    assert.deepEqual([l.c.status, l.player.toggles], ['playing', []], 'nothing to pause');
    await l.userPlays();
    assert.deepEqual([l.c.status, l.types().slice(-1)[0], l.events[l.events.length - 1].why, l.el().paused], ['idle', 'stopped', 'main', true]);
    assert.deepEqual(l.player.toggles, [], 'and the clip never touches the main player');
  });

  test('the window\'s tile and the page\'s clip preempt each other; stopDiscoverPreview leaves a page clip alone', async () => {
    const h = makeClip({ playing: true, answers: [ok(SIGNAL), ok(HARBOR)] });
    await h.vm.clipStart(SIGNAL);
    await h.step();
    h.vm.stopDiscoverPreview();
    await h.step();
    assert.deepEqual([h.c.status, h.el().paused, h.player.toggles], ['playing', false, ['pause']], 'a window opening or closing: the clip plays on');
    h.vm.playDiscoverPreview('deezer', previewOf(LONG));
    await h.step();
    assert.deepEqual([h.c.status, h.events[h.events.length - 1].why, h.vm.discover.modal.playing, h.el().src], ['idle', 'preempted', 'deezer', 'https://cdn.example/k3.mp3']);
    h.el().fire('timeupdate');
    assert.equal(h.types().slice(-1)[0], 'stopped', 'the tile\'s events are not the clip\'s');
    await h.vm.clipStart(HARBOR);
    await h.step();
    assert.deepEqual([h.vm.discover.modal.playing, h.c.status], [null, 'playing']);
    h.vm.stopDiscoverPreview();
    assert.equal(h.c.status, 'playing');
    // the tile played out: the window's session ends, the main player plays again
    const t = makeClip({ playing: true });
    t.vm.playDiscoverPreview('deezer', previewOf(LONG));
    t.el().fire('ended');
    await t.step();
    assert.deepEqual([t.vm.discover.modal.playing, t.player.toggles], [null, ['pause', 'play']]);
  });
});

describe('the clip: pacing, 429s and the visit\'s answers (§5.5)', () => {
  test('a 429 from deezer: waiting, 5 s, one retry that plays', async () => {
    const h = makeClip({ answers: [busy(), ok(SIGNAL)] });
    await h.vm.clipStart(SIGNAL);
    await h.step();
    assert.deepEqual([h.c.status, h.types().slice(-1)[0], h.events[h.events.length - 1].ms], ['waiting', 'waiting', 5000]);
    await h.tick(4999);
    assert.equal(h.calls.length, 1);
    await h.tick(1);
    assert.deepEqual([h.calls.length, h.c.status], [2, 'playing']);
  });

  test('still 429: "No preview" for that press only — nothing kept, the next press asks again', async () => {
    const h = makeClip({ answers: [busy(), busy(), ok(SIGNAL)] });
    await h.vm.clipStart(SIGNAL);
    await h.tick(5000);
    assert.deepEqual([h.c.status, h.types().slice(-1)[0], h.events[h.events.length - 1].state.status], ['failed', 'failed', 'failed']);
    assert.equal(PR.leadKey(SIGNAL) in h.c.results, false, 'transient');
    assert.equal(h.clock.list.length, 0, 'one retry only');
    await h.vm.clipToggle(SIGNAL);
    await h.step();
    assert.deepEqual([h.calls.length, h.c.status], [3, 'playing']);
  });

  test('itunes waits 60 s', async () => {
    const h = makeClip({ plugins: [ITUNES, DEEZER], answers: [busy(), ok(SIGNAL)] });
    await h.vm.clipStart(SIGNAL);
    await h.step();
    assert.equal(h.calls[0].name, 'itunes', 'the first preview plug-in, no other');
    assert.equal(h.events[h.events.length - 1].ms, 60000);
    await h.tick(59999);
    assert.equal(h.calls.length, 1);
    await h.tick(1);
    assert.deepEqual([h.calls.map((x) => x.name), h.c.status], [['itunes', 'itunes'], 'playing']);
  });

  test('no answer at all is "No preview" for that press, never retried; any other refusal too', async () => {
    for (const answer of [down(), { status: 502, body: { error: 'x' } }, { status: 200, body: { result: null } }, { status: 404, body: null }]) {
      const h = makeClip({ answers: [answer] });
      await h.vm.clipStart(SIGNAL);
      await h.step();
      assert.deepEqual([h.c.status, h.calls.length, h.clock.list.length, Object.keys(h.c.results).length], ['failed', 1, 0, 0], String(answer.status));
    }
  });

  test('preview: null is "No preview" for the visit: kept, and a replay asks nothing', async () => {
    const h = makeClip({ answers: [none()] });
    await h.vm.clipStart(SIGNAL);
    await h.step();
    assert.deepEqual([h.c.status, h.types().slice(-1)[0], h.c.results[PR.leadKey(SIGNAL)]], ['none', 'none', { status: 'none', preview: null }]);
    await h.vm.clipToggle(SIGNAL);
    await h.step();
    assert.deepEqual([h.calls.length, h.c.status, h.types().slice(-1)[0]], [1, 'none', 'none']);
    // a preview without a URL plays nothing either
    const bare = makeClip({ answers: [ok(SIGNAL, { url: '' })] });
    await bare.vm.clipStart(SIGNAL);
    await bare.step();
    assert.equal(bare.c.status, 'none');
  });

  test('the results cache: a lead answered once plays again without a call', async () => {
    const h = makeClip({ answers: [ok(SIGNAL)] });
    await h.vm.clipStart(SIGNAL);
    await h.step();
    h.vm.clipStop('user');
    await h.vm.clipToggle(SIGNAL);
    await h.step();
    assert.deepEqual([h.calls.length, h.c.status, h.c.preview.attribution], [1, 'playing', 'Preview from Deezer']);
    // at most CLIP_RESULTS_MAX kept, the oldest dropped
    const cap = Number(vpModuleDecl('CLIP_RESULTS_MAX').match(/\d+/)[0]);
    const results = {};
    for (let i = 0; i <= cap; i++) { h.vm.clipRemember(results, `k${i}`, { status: 'none', preview: null }); }
    assert.deepEqual([Object.keys(results).length, 'k0' in results, `k${cap}` in results], [cap, false, true]);
  });

  test('a prefetch never retries and never plays; its answer is the visit\'s; none while another resolve is out', async () => {
    const h = makeClip({ answers: [busy(), ok(HARBOR)] });
    assert.equal(await h.vm.clipPrefetch(HARBOR), true);
    assert.deepEqual([h.calls.length, h.clock.list.length, Object.keys(h.c.results).length, FakeAudio.made.length], [1, 0, 0, 0], 'a 429: dropped');
    assert.equal(await h.vm.clipPrefetch(HARBOR), true);
    assert.deepEqual(h.c.results[PR.leadKey(HARBOR)].status, 'ready');
    assert.equal(await h.vm.clipPrefetch(HARBOR), false, 'answered already');
    assert.deepEqual([h.c.status, FakeAudio.made.length], ['idle', 0]);
    await h.vm.clipStart(HARBOR);
    await h.step();
    assert.deepEqual([h.calls.length, h.c.status], [2, 'playing'], 'played from it');
    // one in flight: a prefetch never joins a press's resolve
    const asked = deferred();
    const q = makeClip({ answers: [asked.answer] });
    q.vm.clipStart(SIGNAL);
    await settle();
    assert.equal(await q.vm.clipPrefetch(HARBOR), false);
    assert.equal(q.calls.length, 1);
    asked.resolve(ok(SIGNAL));
    await q.step();
  });

  test('one resolve in flight: a press meanwhile waits for it, and a newer press takes the queued one\'s place', async () => {
    const first = deferred();
    const h = makeClip({ answers: [first.answer, ok(LONG)] });
    h.vm.clipStart(SIGNAL);
    await settle();
    h.vm.clipStart(HARBOR);
    await settle();
    h.vm.clipStart(LONG);
    await settle();
    assert.deepEqual(h.calls.map((x) => x.title), ['Signal Fires'], 'one out');
    assert.deepEqual([h.c.key, h.c.status], [PR.leadKey(LONG), 'resolving']);
    first.resolve(ok(SIGNAL));
    await h.step();
    assert.deepEqual([h.calls.length, h.c.results[PR.leadKey(SIGNAL)].status, FakeAudio.made.length], [1, 'ready', 0], 'its answer kept, not played');
    await h.tick(299);
    assert.equal(h.calls.length, 1);
    await h.tick(1);
    assert.deepEqual([h.calls.map((x) => x.title), h.c.status, h.el().src], [['Signal Fires', 'Long Exposure'], 'playing', 'https://cdn.example/k3.mp3'], 'Harbor Lights was never asked');
    // a queued press whose lead a look ahead answered meanwhile plays from it
    const look = deferred();
    const p = makeClip({ answers: [look.answer] });
    p.vm.clipPrefetch(HARBOR);
    await settle();
    p.vm.clipStart(HARBOR);
    await settle();
    look.resolve(ok(HARBOR));
    await p.step();
    await p.tick(300);
    assert.deepEqual([p.calls.length, p.c.status], [1, 'playing']);
  });

  test('the gen fence: an older clip\'s answer, retry or audio event changes nothing', async () => {
    const h = makeClip({ answers: [busy(), ok(HARBOR)] });
    await h.vm.clipStart(SIGNAL);
    await h.step();
    assert.equal(h.c.status, 'waiting');
    await h.vm.clipStart(HARBOR);
    await h.step();
    await h.tick(5000);
    assert.deepEqual([h.calls.map((x) => x.title), h.c.key, h.c.status], [['Signal Fires', 'Harbor Lights'], PR.leadKey(HARBOR), 'playing'], 'no retry for Signal Fires');
    // the clip's own handlers from before a hand-off
    const stale = h.vm.clipHandlers(h.c.gen - 1);
    stale.ended();
    stale.error();
    stale.stopped('preempted');
    stale.time(12);
    assert.deepEqual([h.c.status, h.c.at], ['playing', 0]);
    // after a stop the element's events reach nobody
    const n = h.events.length;
    h.vm.clipStop('user');
    h.el().fire('ended');
    h.el().fire('error');
    h.el().fire('timeupdate');
    assert.deepEqual(h.types().slice(n), ['stopped']);
  });

  test('art only when the preview found the lead\'s own album and artist (https): every row of the album earns it', async () => {
    const h = makeClip({ answers: [ok(SIGNAL), ok(LONG, { album: 'Daylight Savings (Deluxe)' }), ok(ARCADE, { artist: 'Someone Else' }), ok(HARBOR, { artwork: 'http://cdn.example/k2.jpg' })] });
    await h.vm.clipStart(SIGNAL);
    await h.step();
    assert.deepEqual(h.c.art, { [NIGHT_FERRY]: 'https://cdn.example/k1.jpg' });
    const art = h.events.find((e) => e.type === 'art');
    assert.deepEqual([art.tileKey, art.url], [NIGHT_FERRY, 'https://cdn.example/k1.jpg']);
    assert.equal(SIGNAL.tile.key, HARBOR.tile.key, 'one album, one tile key');
    for (const l of [LONG, ARCADE]) {
      await h.vm.clipStart(l);
      await h.step();
      assert.equal(l.tile.key in h.c.art, false, l.title);
    }
    await h.vm.clipStart(HARBOR);
    await h.step();
    assert.equal(h.c.art[NIGHT_FERRY], 'https://cdn.example/k1.jpg', 'a plain-http artwork changes nothing');
    assert.equal(h.events.filter((e) => e.type === 'art').length, 1);
    // a lead without an album earns nothing
    const single = lead('Copper Dawn', 'Kestrel & Vine', null, 'k9');
    const s = makeClip({ answers: [ok(single, { album: '' })] });
    await s.vm.clipStart(single);
    await s.step();
    assert.deepEqual(s.c.art, {});
  });

  test('clipReset: the clip stops, the visit\'s art and answers are forgotten — and an answer asked before it is not kept', async () => {
    const h = makeClip({ playing: true, answers: [ok(SIGNAL)] });
    await h.vm.clipStart(SIGNAL);
    await h.step();
    h.events.length = 0;
    h.vm.clipReset();
    await h.step();
    assert.deepEqual(h.types(), ['stopped', 'reset']);
    assert.equal(h.events[0].why, 'reset');
    assert.deepEqual([h.c.key, h.c.status, h.c.art, h.c.results, h.el().paused, h.player.toggles], [null, 'idle', {}, {}, true, ['pause', 'play']]);
    const asked = deferred();
    const r = makeClip({ answers: [asked.answer] });
    r.vm.clipStart(SIGNAL);
    await settle();
    r.vm.clipReset();
    asked.resolve(ok(SIGNAL));
    await r.step();
    assert.deepEqual([r.c.results, r.c.status, FakeAudio.made.length], [{}, 'idle', 0]);
  });

  test('a 403 switches it off: the visit reset, and watchers hear "off"', async () => {
    const h = makeClip({ answers: [ok(SIGNAL), off()] });
    await h.vm.clipStart(SIGNAL);
    await h.step();
    await h.vm.clipStart(HARBOR);
    await h.step();
    assert.deepEqual(h.types().slice(-3), ['stopped', 'reset', 'off']);
    assert.deepEqual([h.c.status, h.c.art, h.c.results], ['idle', {}, {}]);
  });

  test('the play icon: start, pause, resume in place; a press while it is still asked for cancels it', async () => {
    const asked = deferred();
    const h = makeClip({ playing: true, answers: [asked.answer, ok(SIGNAL)] });
    h.vm.clipToggle(SIGNAL);
    await settle();
    await h.vm.clipToggle(SIGNAL);
    assert.deepEqual([h.c.status, h.events[h.events.length - 1].why], ['idle', 'user']);
    asked.resolve(ok(SIGNAL));
    await h.step();
    assert.deepEqual([FakeAudio.made.length, h.player.toggles], [0, []], 'nothing played');
    await h.vm.clipToggle(SIGNAL);
    await h.step();
    assert.equal(h.c.status, 'playing', 'from the visit\'s answer');
    await h.vm.clipToggle(SIGNAL);
    assert.deepEqual([h.c.status, h.el().paused, h.player.toggles], ['paused', true, ['pause']], 'the main player stays paused');
    await h.vm.clipToggle(SIGNAL);
    assert.deepEqual([h.c.status, h.el().paused, h.el().plays.length], ['playing', false, 2]);
    assert.deepEqual(h.types().filter((t) => t === 'paused' || t === 'playing'), ['playing', 'paused', 'playing']);
  });

  test('its position in quarter seconds while it plays; the end is idle; every event carries the clip\'s snapshot', async () => {
    const h = makeClip({ answers: [ok(SIGNAL, { seconds: 29 })] });
    await h.vm.clipStart(SIGNAL);
    await h.step();
    assert.deepEqual(h.c.tile, { key: SIGNAL.tile.key, hue: SIGNAL.tile.hue, letter: SIGNAL.tile.letter }, 'the lead\'s own tile');
    h.el().currentTime = 12.3;
    h.el().fire('timeupdate');
    h.el().currentTime = 12.32;
    h.el().fire('timeupdate');
    const time = h.events.filter((e) => e.type === 'time');
    assert.deepEqual([time.length, h.c.at, h.c.seconds], [1, 12.25, 29], 'one event per quarter');
    assert.deepEqual(time[0].state, { key: PR.leadKey(SIGNAL), raw: SIGNAL, tile: h.c.tile, status: 'playing', preview: h.c.preview, at: 12.25, seconds: 29, live: true });
    assert.equal(time[0].key, PR.leadKey(SIGNAL));
    h.el().fire('ended');
    assert.deepEqual([h.c.status, h.c.at, h.vm.clipState().live], ['idle', 0, false]);
    assert.deepEqual(h.types(), ['resolving', 'art', 'playing', 'time', 'ended']);
    assert.deepEqual(h.c.art, { [SIGNAL.tile.key]: 'https://cdn.example/k1.jpg' }, 'earned for the lead\'s tile');
    // no preview plug-in: none, and nothing asked
    const bare = makeClip({ plugins: [] });
    await bare.vm.clipStart(SIGNAL);
    assert.deepEqual([bare.c.status, bare.calls.length], ['none', 0]);
    assert.equal(await bare.vm.clipPrefetch(SIGNAL), false);
    assert.equal(bare.vm.clipProvider(), null);
    assert.equal(makeClip({ available: false }).vm.clipProvider(), null, 'plug-ins off');
  });
});

describe('vp.js wiring: the watcher, a server switch, the exports', () => {
  test('the main player\'s watcher asks the aside first; one `new Audio()` in the file; the old per-tile element is gone', () => {
    assert.match(VP_SRC, /'playerStats\.playing': function\(isPlaying\) \{\n(?: {8}\/\/[^\n]*\n)? {8}asideMainPlaying\(isPlaying\);\n {8}if \(!this\.altLayout\.waveformBar\) return;/);
    assert.equal((VP_SRC.match(/new Audio\(/g) || []).length, 1);
    assert.ok(!/discoverPreviewAudio|discoverPreviewPausedMain/.test(VP_SRC));
  });

  test('a server switch stops the window\'s tile and the clip where they are (no resume) and forgets the visit', () => {
    const at = VP_SRC.indexOf('mstreamModule.setDiscoveryPluginsAvailable = ');
    const fn = VP_SRC.slice(at, VP_SRC.indexOf('\n  };\n', at));
    assert.match(fn, /asideStop\('window', false\);\n {4}asideStop\('clip', false\);\n {4}playlistVue\.clipReset\(\);/);
  });

  test('the page\'s way in: clip* exports, clipArt / clipResult / clipState, watchClip', () => {
    for (const name of ['clipToggle', 'clipStart', 'clipPrefetch', 'clipPause', 'clipResume', 'clipStop', 'clipReset', 'clipState', 'clipArt', 'clipResult', 'watchClip']) {
      assert.match(VP_SRC, new RegExp(`\\n  mstreamModule\\.${name} = `), name);
    }
    assert.match(VP_SRC, /mstreamModule\.watchClip = \(fn\) => \{\n {4}if \(typeof fn !== 'function'\) \{ return \(\) => \{\}; \}\n {4}clipWatchers\.push\(fn\);/);
  });
});

describe('api.js: the strip, the Add and the preview calls (plan §3.2, §3.3, §3.6)', () => {
  function makeApi(answer) {
    const sent = [];
    const fetch = async (url, init) => {
      sent.push({ url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined });
      const a = typeof answer === 'function' ? answer(url) : answer;
      if (a instanceof Error) { throw a; }
      return { ok: a.status >= 200 && a.status < 300, status: a.status, json: async () => { if (a.body === undefined) { throw new SyntaxError('no json'); } return a.body; } };
    };
    const api = new Function('fetch', 'localStorage', 'Cookies', 'document', 'window', `${API_SRC}\nreturn MSTREAMAPI;`)(fetch, {}, {}, {}, {});
    api.currentServer.host = 'http://h/';
    api.currentServer.token = 'tok';
    return { api, sent };
  }
  const ID = 'c3'.repeat(32);

  test('discoveryP2pPeers: GET, the token, the body; it throws like req() — 403 off, 404 an older server', async () => {
    const peers = { canAdd: true, shelf: { held: 1, searchable: 1, running: true }, peers: [] };
    const a = makeApi({ status: 200, body: peers });
    assert.deepEqual(await a.api.discoveryP2pPeers(), peers);
    assert.deepEqual([a.sent[0].url, a.sent[0].method, a.sent[0].headers['x-access-token']], ['http://h/api/v1/discovery/p2p/peers', 'GET', 'tok']);
    for (const status of [403, 404]) {
      const b = makeApi({ status, body: { error: 'no' } });
      await assert.rejects(b.api.discoveryP2pPeers(), (err) => err.status === status && err.body.error === 'no');
    }
  });

  test('discoveryP2pAdd: POST { endpointId } to the admin route → { status, body }, never a throw', async () => {
    const a = makeApi({ status: 202, body: { endpointId: ID, state: 'adding', code: null, at: 'x' } });
    assert.deepEqual(await a.api.discoveryP2pAdd(ID), { status: 202, body: { endpointId: ID, state: 'adding', code: null, at: 'x' } });
    assert.deepEqual([a.sent[0].url, a.sent[0].method, a.sent[0].body, a.sent[0].headers['x-access-token']],
      ['http://h/api/v1/admin/discovery/p2p/peer-dbs/add', 'POST', { endpointId: ID }, 'tok']);
    assert.deepEqual(await makeApi({ status: 409, body: { error: 'blocked' } }).api.discoveryP2pAdd(ID), { status: 409, body: { error: 'blocked' } });
    assert.deepEqual(await makeApi({ status: 500 }).api.discoveryP2pAdd(ID), { status: 500, body: null }, 'no JSON: no body');
    assert.deepEqual(await makeApi(new TypeError('Failed to fetch')).api.discoveryP2pAdd(ID), { status: 0, body: null }, 'nothing answered');
  });

  test('discoveryPreview: the plug-in\'s resolve, its name encoded, the lead as the recommendation → { status, body }', async () => {
    const a = makeApi({ status: 429, body: { error: 'rate-limited' } });
    assert.deepEqual(await a.api.discoveryPreview('dee zer', SIGNAL), { status: 429, body: { error: 'rate-limited' } });
    assert.deepEqual([a.sent[0].url, a.sent[0].method, a.sent[0].body], ['http://h/api/v1/discovery/plugins/dee%20zer/resolve', 'POST', { recommendation: SIGNAL }]);
    assert.deepEqual((await makeApi(ok(SIGNAL)).api.discoveryPreview('deezer', SIGNAL)).body.result.preview.attribution, 'Preview from Deezer');
    assert.deepEqual(await makeApi(new TypeError('offline')).api.discoveryPreview('deezer', SIGNAL), { status: 0, body: null });
  });
});

// ── one answer per lead: the window's preview tile and the page's clip ───
// Both ask the preview plug-in's resolve about the same lead; whichever
// asked first answers for the other (vp.js dmSeedPreviews / dmSharePreview).
// The window as openDiscoverModal leaves it for a network lead, and the
// window tile's resolve as it answers.
const openWindow = (h, track, source = 'p2p') => {
  h.vm.discover.modal = { open: true, gen: 7, source, track, focus: null, previews: {}, playing: null };
  if (source === 'p2p') { h.vm.dmSeedPreviews(); }
};
const resolved = (l, over) => ({ result: { preview: previewOf(l, over) } });

describe('the window and the page share a lead\'s preview answer', () => {
  test('the page asked first: the window\'s tile starts ready to play, its header has the art, and a press plays without asking again', async () => {
    const h = makeClip({ answers: [ok(SIGNAL)] });
    await h.vm.clipStart(SIGNAL);
    await h.step();
    h.vm.clipStop('user');
    await h.step();
    openWindow(h, SIGNAL);
    assert.deepEqual(h.vm.discoverPreviewState('deezer'), { status: 'ready', preview: previewOf(SIGNAL) });
    assert.equal(h.vm.dmArt(), previewOf(SIGNAL).artwork);
    await h.vm.toggleDiscoverPreview(DEEZER);
    await h.step();
    assert.equal(h.resolves.length, 0, 'no second resolve');
    assert.deepEqual([h.vm.discover.modal.playing, h.mod.aside.owner], ['deezer', 'window']);
    assert.equal(h.el().plays.at(-1), previewOf(SIGNAL).url);
  });

  test('the page found no preview: the window\'s tile says so at once', async () => {
    const h = makeClip({ answers: [none()] });
    await h.vm.clipStart(ARCADE);
    await h.step();
    openWindow(h, ARCADE);
    assert.deepEqual(h.vm.discoverPreviewState('deezer'), { status: 'none', preview: null });
    assert.deepEqual(h.vm.discoverPreviewState('itunes'), { status: 'idle', preview: null }, 'another plug-in\'s tile asks as ever');
  });

  test('the window asked first: the page\'s play icon plays its answer without a resolve, and the album\'s art reaches the rows', async () => {
    const h = makeClip({ answers: [] });
    openWindow(h, LONG);
    assert.deepEqual(h.vm.discoverPreviewState('deezer'), { status: 'idle', preview: null }, 'nothing to start from');
    h.resolveQueue.push(resolved(LONG));
    await h.vm.toggleDiscoverPreview(DEEZER);
    await h.step();
    assert.equal(h.resolves.length, 1);
    assert.deepEqual(h.c.results[PR.leadKey(LONG)], { status: 'ready', preview: previewOf(LONG) });
    assert.deepEqual(h.events.filter((e) => e.type === 'result').map((e) => [e.key, e.status]), [[PR.leadKey(LONG), 'ready']], 'the page hears it');
    assert.equal(h.c.art[LONG.tile.key], previewOf(LONG).artwork);
    assert.deepEqual(h.events.filter((e) => e.type === 'art').map((e) => e.tileKey), [LONG.tile.key]);
    h.vm.stopDiscoverPreview();
    await h.vm.clipToggle(LONG);
    await h.step();
    assert.equal(h.calls.length, 0, 'the page\'s clip asks nothing');
    assert.deepEqual([h.c.status, h.mod.aside.owner], ['playing', 'clip']);
  });

  test('the window\'s "no preview" is the page\'s too; a preview of another album earns no art', async () => {
    const h = makeClip({ answers: [] });
    openWindow(h, ARCADE);
    h.resolveQueue.push({ result: { preview: null } });
    await h.vm.toggleDiscoverPreview(DEEZER);
    assert.deepEqual(h.c.results[PR.leadKey(ARCADE)], { status: 'none', preview: null });
    await h.vm.clipStart(ARCADE);
    await h.step();
    assert.deepEqual([h.calls.length, h.c.status], [0, 'none']);
    openWindow(h, SIGNAL);
    h.resolveQueue.push({ result: { preview: previewOf(SIGNAL, { album: 'Some Other Album' }) } });
    await h.vm.toggleDiscoverPreview(DEEZER);
    assert.equal(h.c.results[PR.leadKey(SIGNAL)].status, 'ready');
    assert.deepEqual(h.c.art, {}, 'not the lead\'s album: no art');
  });

  test('only the page\'s preview plug-in, only a network lead: another tile, a failed ask or a connected server\'s song shares nothing', async () => {
    const h = makeClip({ plugins: [DEEZER, ITUNES], answers: [] });
    openWindow(h, LONG);
    h.resolveQueue.push(resolved(LONG));
    await h.vm.toggleDiscoverPreview(ITUNES);
    assert.deepEqual(h.c.results, {}, 'the page plays the first previewing plug-in\'s');
    h.resolveQueue.push(null);
    await h.vm.toggleDiscoverPreview(DEEZER);
    assert.deepEqual(h.c.results, {}, 'no answer: nothing to share');
    openWindow(h, { ...LONG, filepath: 'x.mp3' }, 'federation');
    h.resolveQueue.push(resolved(LONG));
    await h.vm.toggleDiscoverPreview(DEEZER);
    assert.deepEqual(h.c.results, {});
  });

  test('a network lead\'s header falls back on the art its album earned this visit; a connected server\'s song never does', () => {
    const h = makeClip({ answers: [] });
    h.c.art[NIGHT_FERRY] = 'https://cdn.example/night-ferry.jpg';
    openWindow(h, HARBOR);
    assert.equal(HARBOR.tile.key, NIGHT_FERRY, 'precondition: the same album\'s tile');
    assert.equal(h.vm.dmArt(), 'https://cdn.example/night-ferry.jpg');
    h.vm.discover.modal.previews = { deezer: { status: 'ready', preview: previewOf(HARBOR) } };
    assert.equal(h.vm.dmArt(), previewOf(HARBOR).artwork, 'a tile\'s own answer first, as the window always drew it');
    h.vm.discover.modal = { open: true, gen: 7, source: 'federation', track: { ...HARBOR, peer: null }, focus: null, previews: {}, playing: null };
    assert.equal(h.vm.dmArt(), null);
  });

  test('a page answer that came after the window opened: the tile\'s press plays it, or says "No preview", without asking', async () => {
    for (const [answer, l, expect] of [[ok(SIGNAL), SIGNAL, 'ready'], [none(), ARCADE, 'none']]) {
      const asked = deferred();
      const h = makeClip({ answers: [asked.answer] });
      h.vm.clipStart(l);
      await h.step();
      openWindow(h, l);
      assert.equal(h.vm.discoverPreviewState('deezer').status, 'idle', 'nothing yet');
      asked.resolve(answer);
      await h.step();
      h.vm.clipStop('user');
      await h.vm.toggleDiscoverPreview(DEEZER);
      await h.step();
      assert.equal(h.resolves.length, 0, `${expect}: the page's answer`);
      assert.equal(h.vm.discoverPreviewState('deezer').status, expect);
      assert.equal(h.vm.discover.modal.playing, expect === 'ready' ? 'deezer' : null);
    }
  });

  test('a network lead\'s header: its own album\'s art first — a tile of another album never outranks the art its album earned', () => {
    const h = makeClip({ answers: [] });
    h.c.art[NIGHT_FERRY] = 'https://cdn.example/night-ferry.jpg';
    openWindow(h, HARBOR);
    h.vm.discover.modal.previews = { deezer: { status: 'ready', preview: previewOf(HARBOR, { album: 'Some Other Album', artwork: 'https://cdn.example/other.jpg' }) } };
    assert.equal(h.vm.dmArt(), 'https://cdn.example/night-ferry.jpg', 'earned, of its own album');
    h.c.art = {};
    assert.equal(h.vm.dmArt(), 'https://cdn.example/other.jpg', 'nothing known of its album: the tile\'s artwork, as the window always drew it');
  });

  test('another plug-in previewing now: the visit\'s answers were the old one\'s — dropped; the same one keeps them', async () => {
    const h = makeClip({ answers: [ok(SIGNAL)] });
    await h.vm.clipStart(SIGNAL);
    await h.step();
    h.vm.clipProviderCheck('deezer');
    assert.ok(h.c.results[PR.leadKey(SIGNAL)], 'deezer still previews');
    h.vm.discover.plugins.list = [ITUNES];
    h.vm.clipProviderCheck('deezer');
    assert.deepEqual(h.c.results, {});
    assert.equal(h.c.art[NIGHT_FERRY], previewOf(SIGNAL).artwork, 'the album\'s art stays');
  });
});

// ── a preview whose clip would not play (§5.5) ───────────────────────────
// Deezer's preview URLs expire, so a preview kept for the visit can stop
// playing: its answer is forgotten on both sides (vp.js clipForget,
// dmForgetPreview) while the visit still holds that URL, and the next
// press asks again. The page's own handlers (m.js peerRecsOnClip and the
// rest) are sliced out of m.js by name and run over the clip above.
const M_SRC = readFileSync(new URL('../../webapp/alpha/m.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
function mFnSrc(name) {
  const start = M_SRC.indexOf(`\nfunction ${name}(`);
  assert.ok(start >= 0, `m.js no longer defines ${name}() — update this test`);
  const end = M_SRC.indexOf('\n}\n', start);
  return M_SRC.slice(start + 1, end + 2);
}
const PAGE_FNS = ['peerRecsOnClip', 'peerRecsAdvance', 'peerRecsEnd', 'peerRecsClipOf', 'peerRecsPlay', 'peerRecsPreviewAll'];
// The page over `leads` (one tab), hearing the clip's events as
// VUEPLAYERCORE.watchClip hands them over.
function makePage(h, leads) {
  const view = { provider: DEEZER, seq: null, noPreview: new Set(), pending: false };
  const toasts = [];
  const core = {
    clipToggle: (raw) => Promise.resolve(h.vm.clipToggle(raw)),
    clipStart: (raw) => h.vm.clipStart(raw),
    clipStop: (why) => h.vm.clipStop(why),
    clipState: () => h.vm.clipState(),
    clipPrefetch: (raw) => h.vm.clipPrefetch(raw),
    clipResult: (raw) => { const r = h.c.results[PR.leadKey(raw)]; return r ? { status: r.status, preview: r.preview } : null; },
  };
  const noop = () => {};
  const body = `${PAGE_FNS.map(mFnSrc).join('\n')}
    return { onClip: peerRecsOnClip, play: peerRecsPlay, previewAll: peerRecsPreviewAll, clipOf: peerRecsClipOf };`;
  const fns = new Function('peerRecsView', 'discoveryView', 'PEERRECS', 'VUEPLAYERCORE', 'iziToast', 'escapeHtml', 't',
    'peerRecsBandDraw', 'peerRecsBandProgress', 'peerRecsBandHide', 'peerRecsPatchPlay', 'peerRecsPatchArt', 'peerRecsOff', 'peerRecsReask', body)(
    view, { shown: { network: leads.map((raw) => ({ raw })) } }, PR, core, { info: (o) => toasts.push(o.title) }, (x) => x, (k) => k,
    noop, noop, noop, noop, noop, noop, noop);
  h.mod.watchers.push(fns.onClip);
  return { view, toasts, ...fns };
}

describe('a preview whose clip would not play is forgotten, and the next press asks again (§5.5)', () => {
  const key = (l) => PR.leadKey(l);
  const freshUrl = (l) => `https://cdn.example/${l.exportId}-fresh.mp3`;
  const fresh = (l) => ok(l, { url: freshUrl(l) });
  const results = (h) => h.events.filter((e) => e.type === 'result').map((e) => [e.key, e.status]);

  test('the page: a kept answer whose clip will not load is "No preview" for that press and forgotten; the next press asks and plays the fresh one', async () => {
    const h = makeClip({ answers: [ok(SIGNAL), fresh(SIGNAL)] });
    await h.vm.clipStart(SIGNAL);
    await h.step();
    h.vm.clipStop('user');
    await h.vm.clipToggle(SIGNAL);
    await h.step();
    assert.deepEqual([h.calls.length, h.c.status, h.el().src], [1, 'playing', previewOf(SIGNAL).url], 'precondition: the visit\'s answer replays without a call');
    h.el().fire('error');
    await h.step();
    assert.deepEqual([h.c.status, key(SIGNAL) in h.c.results, h.mod.aside.owner], ['failed', false, null]);
    assert.deepEqual(h.events.slice(-2).map((e) => [e.type, e.key, e.status]), [['result', key(SIGNAL), 'forgotten'], ['failed', key(SIGNAL), undefined]],
      'the page hears the answer is gone, then the press\'s "No preview"');
    await h.vm.clipToggle(SIGNAL);
    await h.step();
    assert.deepEqual([h.calls.length, h.c.status, h.el().src], [2, 'playing', freshUrl(SIGNAL)]);
    assert.deepEqual(h.c.results[key(SIGNAL)], { status: 'ready', preview: previewOf(SIGNAL, { url: freshUrl(SIGNAL) }) }, 'the fresh answer is the visit\'s now');
  });

  test('the page: a clip that breaks part way through is forgotten too; one that played out is kept', async () => {
    const h = makeClip({ answers: [ok(SIGNAL), fresh(SIGNAL)] });
    await h.vm.clipStart(SIGNAL);
    await h.step();
    h.el().currentTime = 12;
    h.el().fire('timeupdate');
    assert.deepEqual([h.c.status, h.c.at], ['playing', 12]);
    h.el().fire('error');
    await h.step();
    assert.deepEqual([h.c.status, key(SIGNAL) in h.c.results], ['failed', false]);
    await h.vm.clipToggle(SIGNAL);
    await h.step();
    assert.deepEqual([h.calls.length, h.c.status, h.el().src], [2, 'playing', freshUrl(SIGNAL)]);
    h.el().fire('ended');
    await h.step();
    assert.equal(h.c.results[key(SIGNAL)].preview.url, freshUrl(SIGNAL), 'played out: kept');
    await h.vm.clipToggle(SIGNAL);
    await h.step();
    assert.deepEqual([h.calls.length, h.c.status], [2, 'playing'], 'and replayed without a call');
  });

  test('only the URL that would not play is forgotten: a newer answer kept since stays, and the window\'s tile on the lead agrees', async () => {
    const h = makeClip({ answers: [ok(SIGNAL)] });
    await h.vm.clipStart(SIGNAL);
    await h.step();
    // a window open on the lead under the page's clip, its tile from the page's answer
    openWindow(h, SIGNAL);
    assert.deepEqual(h.vm.discoverPreviewState('deezer'), { status: 'ready', preview: previewOf(SIGNAL) });
    // a newer answer for the lead is kept meanwhile
    h.vm.clipRemember(h.c.results, key(SIGNAL), { status: 'ready', preview: previewOf(SIGNAL, { url: freshUrl(SIGNAL) }) });
    h.el().fire('error');
    await h.step();
    assert.deepEqual([h.c.status, h.c.results[key(SIGNAL)].preview.url, results(h)], ['failed', freshUrl(SIGNAL), []], 'the newer answer stands: nothing forgotten');
    assert.deepEqual(h.vm.discoverPreviewState('deezer'), { status: 'idle', preview: null }, 'the tile that held the dead URL is idle again');
    await h.vm.toggleDiscoverPreview(DEEZER);
    await h.step();
    assert.deepEqual([h.resolves.length, h.vm.discover.modal.playing, h.el().src], [0, 'deezer', freshUrl(SIGNAL)], 'its press starts from the newer answer');
    // the window's side: its dead clip leaves a newer answer alone too
    h.vm.clipRemember(h.c.results, key(SIGNAL), { status: 'ready', preview: previewOf(SIGNAL, { url: 'https://cdn.example/k1-newer.mp3' }) });
    h.el().fire('error');
    await h.step();
    assert.deepEqual([h.vm.discover.modal.playing, h.vm.discoverPreviewState('deezer').status, h.c.results[key(SIGNAL)].preview.url, results(h)],
      [null, 'idle', 'https://cdn.example/k1-newer.mp3', []]);
    // a window tile that holds a newer answer than the page's dead clip keeps it
    const t = makeClip({ answers: [ok(SIGNAL)] });
    await t.vm.clipStart(SIGNAL);
    await t.step();
    openWindow(t, SIGNAL);
    t.vm.discover.modal.previews.deezer = { status: 'ready', preview: previewOf(SIGNAL, { url: freshUrl(SIGNAL) }) };
    t.el().fire('error');
    await t.step();
    assert.deepEqual([key(SIGNAL) in t.c.results, results(t), t.vm.discoverPreviewState('deezer').preview.url], [false, [[key(SIGNAL), 'forgotten']], freshUrl(SIGNAL)]);
  });

  test('the window: a ready tile whose clip will not play is idle again and its next press asks; another tile or a connected server\'s song forgets only its own', async () => {
    const h = makeClip({ playing: true, answers: [] });
    openWindow(h, { ...LONG, filepath: 'x.mp3' }, 'federation');
    h.resolveQueue.push(resolved(LONG));
    await h.vm.toggleDiscoverPreview(DEEZER);
    await h.step();
    assert.deepEqual([h.vm.discover.modal.playing, h.vm.discoverPreviewState('deezer').status, h.player.toggles], ['deezer', 'ready', ['pause']]);
    h.el().fire('error');
    await h.step();
    assert.deepEqual([h.vm.discover.modal.playing, h.vm.discoverPreviewState('deezer'), h.mod.aside.owner, h.player.toggles],
      [null, { status: 'idle', preview: null }, null, ['pause', 'play']], 'idle again, and the main player plays again');
    assert.deepEqual([h.c.results, results(h)], [{}, []], 'no answer shared with the page');
    h.resolveQueue.push(resolved(LONG, { url: freshUrl(LONG) }));
    await h.vm.toggleDiscoverPreview(DEEZER);
    await h.step();
    assert.deepEqual([h.resolves.length, h.vm.discover.modal.playing, h.el().src], [2, 'deezer', freshUrl(LONG)], 'asked again');
    // a network lead's tile of another plug-in than the page's: the page's answer stays
    const o = makeClip({ plugins: [DEEZER, ITUNES], answers: [ok(SIGNAL)] });
    await o.vm.clipStart(SIGNAL);
    await o.step();
    o.vm.clipStop('user');
    openWindow(o, SIGNAL);
    o.resolveQueue.push(resolved(SIGNAL, { provider: 'itunes', url: 'https://cdn.example/k1-itunes.m4a' }));
    await o.vm.toggleDiscoverPreview(ITUNES);
    await o.step();
    o.el().fire('error');
    await o.step();
    assert.deepEqual([o.vm.discoverPreviewState('itunes').status, o.vm.discoverPreviewState('deezer').status, o.c.results[key(SIGNAL)].preview.url, results(o)],
      ['idle', 'ready', previewOf(SIGNAL).url, []]);
  });

  test('the window: a tile whose clip would not play goes idle but its cover stays in the header (only the clip\'s address died); a newer answer\'s cover comes first', () => {
    const h = makeClip({ answers: [] });
    // a connected server's song with no art of its own: the header draws the tile's cover
    h.vm.discover.modal = { open: true, gen: 7, source: 'federation', track: { ...LONG, peer: null }, focus: null, previews: { deezer: { status: 'ready', preview: previewOf(LONG) } }, playing: null };
    assert.equal(h.vm.dmArt(), previewOf(LONG).artwork);
    h.vm.dmForgetPreview(7, 'deezer', previewOf(LONG).url);
    assert.deepEqual([h.vm.discoverPreviewState('deezer'), h.vm.dmArt()], [{ status: 'idle', preview: null }, previewOf(LONG).artwork]);
    // the next press's answer draws its own cover
    h.vm.discover.modal.previews = { deezer: { status: 'ready', preview: previewOf(LONG, { url: 'https://cdn.example/k3-new.mp3', artwork: 'https://cdn.example/k3-new.jpg' }) } };
    assert.equal(h.vm.dmArt(), 'https://cdn.example/k3-new.jpg');
    // a stale window (another gen) or a newer address keeps its tile, and keeps nothing
    h.vm.dmForgetPreview(6, 'deezer', previewOf(LONG).url);
    h.vm.dmForgetPreview(7, 'deezer', previewOf(LONG).url);
    assert.equal(h.vm.discoverPreviewState('deezer').status, 'ready');
    // a new window starts with no kept cover
    h.vm.discover.modal = { open: true, gen: 8, source: 'federation', track: { ...LONG, peer: null }, focus: null, previews: {}, playing: null };
    assert.equal(h.vm.dmArt(), null);
  });

  test('the window on a network lead: its dead clip forgets the page\'s answer too, the page hears it, and a new window on the lead is not started from it', async () => {
    const h = makeClip({ answers: [ok(SIGNAL), fresh(SIGNAL)] });
    await h.vm.clipStart(SIGNAL);
    await h.step();
    h.vm.clipStop('user');
    openWindow(h, SIGNAL);
    await h.vm.toggleDiscoverPreview(DEEZER);
    await h.step();
    assert.deepEqual([h.resolves.length, h.vm.discover.modal.playing, h.el().src], [0, 'deezer', previewOf(SIGNAL).url], 'precondition: the page\'s answer');
    h.el().fire('error');
    await h.step();
    assert.deepEqual([key(SIGNAL) in h.c.results, results(h), h.vm.discoverPreviewState('deezer')], [false, [[key(SIGNAL), 'forgotten']], { status: 'idle', preview: null }]);
    openWindow(h, SIGNAL);
    assert.deepEqual(h.vm.discoverPreviewState('deezer'), { status: 'idle', preview: null }, 'a new window is not started from the dead URL');
    // the page's next press asks again
    await h.vm.clipToggle(SIGNAL);
    await h.step();
    assert.deepEqual([h.calls.length, h.c.status, h.el().src], [2, 'playing', freshUrl(SIGNAL)]);
    // the window asked first: its dead clip forgets what it shared
    const w = makeClip({ answers: [fresh(LONG)] });
    openWindow(w, LONG);
    w.resolveQueue.push(resolved(LONG));
    await w.vm.toggleDiscoverPreview(DEEZER);
    await w.step();
    assert.equal(w.c.results[key(LONG)].preview.url, previewOf(LONG).url);
    w.el().fire('error');
    await w.step();
    assert.deepEqual([key(LONG) in w.c.results, results(w)], [false, [[key(LONG), 'ready'], [key(LONG), 'forgotten']]]);
    w.vm.stopDiscoverPreview();
    await w.vm.clipToggle(LONG);
    await w.step();
    assert.deepEqual([w.calls.length, w.c.status, w.el().src], [1, 'playing', freshUrl(LONG)]);
  });

  test('Preview all: a clip that will not play still ends the chain, quietly, and is forgotten; a single press asks again and says "No preview" when it fails', async () => {
    const h = makeClip({ playing: true, answers: [ok(SIGNAL), ok(HARBOR), fresh(HARBOR)] });
    const page = makePage(h, [SIGNAL, HARBOR, LONG]);
    page.previewAll();
    await h.step();
    assert.deepEqual([h.c.key, h.c.status], [key(SIGNAL), 'playing']);
    h.el().fire('ended');
    await h.step();
    assert.deepEqual([h.c.key, h.c.status, page.view.seq.mode], [key(HARBOR), 'playing', 'all'], 'it moved on');
    h.el().fire('error');
    await h.step();
    assert.deepEqual([h.c.status, page.view.seq, h.calls.length, page.toasts], ['failed', null, 2, []], 'the chain ends there, quietly: Long Exposure is never asked');
    assert.deepEqual(h.player.toggles, ['pause', 'play'], 'the session ended: the main player plays again');
    assert.equal(key(HARBOR) in h.c.results, false, 'forgotten');
    assert.deepEqual([page.clipOf(HARBOR), page.view.noPreview.has(key(HARBOR))], ['idle', false], 'not "No preview": its play icon is idle again');
    // its play icon asks again and plays
    page.play(1);
    await h.step();
    assert.deepEqual([h.calls.length, h.c.status, h.el().src, page.view.seq.mode], [3, 'playing', freshUrl(HARBOR), 'one']);
    h.el().fire('error');
    await h.step();
    assert.deepEqual([h.c.status, page.toasts, key(HARBOR) in h.c.results], ['failed', ['peerRecs.noPreview'], false], 'a single press says "No preview"');
    // a forgotten answer takes a lead out of the page's "No preview" set,
    // whatever the page had marked
    page.view.noPreview.add(key(LONG));
    page.onClip({ type: 'result', key: key(LONG), status: 'forgotten', state: h.vm.clipState() });
    assert.deepEqual([page.view.noPreview.has(key(LONG)), page.clipOf(LONG)], [false, 'idle']);
  });

  // A play() the browser refuses with NotAllowedError (the autoplay rule,
  // say Safari on Preview all's hand-off) says nothing of the clip: its
  // answer stays. A play() refused for its source (NotSupportedError, as
  // Chrome answers a dead URL, sometimes before the element's error) is
  // the clip's own.
  const notAllowed = () => Object.assign(new Error('not allowed'), { name: 'NotAllowedError' });
  const notSupported = () => Object.assign(new Error('no supported source'), { name: 'NotSupportedError' });

  test('the page: a play the browser only refused is "No preview" for that press and keeps its answer; a play refused for its source forgets it', async () => {
    const h = makeClip({ playing: true, answers: [ok(SIGNAL), ok(HARBOR), fresh(HARBOR)] });
    const page = makePage(h, [SIGNAL, HARBOR, LONG]);
    page.previewAll();
    await h.step();
    h.el().refuse = notAllowed();
    h.el().fire('ended');
    await h.step();
    assert.deepEqual([h.c.key, h.c.status, page.view.seq, page.toasts, h.calls.length], [key(HARBOR), 'failed', null, [], 2], 'Preview all\'s hand-off refused: the chain ends there, quietly');
    assert.deepEqual([h.c.results[key(HARBOR)], results(h), page.clipOf(HARBOR)], [{ status: 'ready', preview: previewOf(HARBOR) }, [], 'idle'], 'the answer stays');
    page.play(1);
    await h.step();
    assert.deepEqual([h.calls.length, h.c.status, h.el().src], [2, 'playing', previewOf(HARBOR).url], 'its play icon plays it without asking');
    h.vm.clipStop('user');
    await h.step();
    h.el().refuse = notSupported();
    page.play(1);
    await h.step();
    assert.deepEqual([h.c.status, key(HARBOR) in h.c.results, results(h), page.toasts], ['failed', false, [[key(HARBOR), 'forgotten']], ['peerRecs.noPreview']]);
    page.play(1);
    await h.step();
    assert.deepEqual([h.calls.length, h.c.status, h.el().src], [3, 'playing', freshUrl(HARBOR)], 'asked again');
  });

  test('the window: a play the browser only refused stops and keeps the tile and the page\'s answer; a play refused for its source forgets both, only in the window it played in', async () => {
    const h = makeClip({ answers: [ok(SIGNAL)] });
    await h.vm.clipStart(SIGNAL);
    await h.step();
    h.vm.clipStop('user');
    openWindow(h, SIGNAL);
    h.el().refuse = notAllowed();
    await h.vm.toggleDiscoverPreview(DEEZER);
    await h.step();
    const kept = { status: 'ready', preview: previewOf(SIGNAL) };
    assert.deepEqual([h.vm.discover.modal.playing, h.mod.aside.owner, h.vm.discoverPreviewState('deezer'), h.c.results[key(SIGNAL)], results(h)],
      [null, null, kept, kept, []], 'stopped, and kept');
    await h.vm.toggleDiscoverPreview(DEEZER);
    await h.step();
    assert.deepEqual([h.resolves.length, h.vm.discover.modal.playing, h.el().src], [0, 'deezer', previewOf(SIGNAL).url], 'its next press plays it without asking');
    h.vm.stopDiscoverPreview();
    h.el().refuse = notSupported();
    await h.vm.toggleDiscoverPreview(DEEZER);
    await h.step();
    assert.deepEqual([h.vm.discover.modal.playing, h.vm.discoverPreviewState('deezer'), key(SIGNAL) in h.c.results, results(h)],
      [null, { status: 'idle', preview: null }, false, [[key(SIGNAL), 'forgotten']]]);
    // a window that is no longer the one the clip played in (replaced, or
    // closed) resets nothing; the one it played in does
    const gen = h.vm.discover.modal.gen;
    h.vm.discover.modal.previews.deezer = kept;
    h.vm.dmForgetPreview(gen - 1, 'deezer', previewOf(SIGNAL).url);
    h.vm.discover.modal.open = false;
    h.vm.dmForgetPreview(gen, 'deezer', previewOf(SIGNAL).url);
    h.vm.discover.modal.open = true;
    assert.deepEqual(h.vm.discoverPreviewState('deezer'), kept);
    h.vm.dmForgetPreview(gen, 'deezer', previewOf(SIGNAL).url);
    assert.deepEqual(h.vm.discoverPreviewState('deezer'), { status: 'idle', preview: null });
  });
});
