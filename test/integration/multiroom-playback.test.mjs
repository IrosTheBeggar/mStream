/**
 * A group playing to speakers, for real: the engine as a REAL process, started
 * the way the server starts it, with the REAL ffmpeg (the bundled one), and
 * Sendspin clients on real sockets that write down every message and every
 * audio chunk they are sent (test/helpers/multiroom-client.mjs). The unit
 * suites cover the logic on a clock of the test's own; this covers what only
 * real time, real pipes and real sockets can show.
 *
 * The tracks are WAV files of noise, a different noise each, so that FLAC
 * cannot make them small and any piece of one is found in one place only:
 * the test looks up what a chunk holds, and so knows exactly what a speaker
 * was sent for each instant.
 *
 * What these pin:
 *
 *   - a queue plays to a PCM speaker and a FLAC speaker: each is told playback
 *     is on, that its group plays, and what its stream is, in that order; both
 *     start on the same instant, far enough ahead; every chunk is stamped by
 *     counting frames; the PCM speaker gets the files bit for bit, across the
 *     track change, and the FLAC speaker gets frames that decode to the same
 *     audio; what a speaker holds never exceeds what it said it can hold
 *   - at the end of the queue the streams end when the last frame has played,
 *     and the main server has been told of each track's start and end
 *   - pause ends the streams and ffmpeg; play goes on from the same place
 *     with a new stream; a seek and a skip clear and start at the new place
 *   - a speaker that joins while the group plays gets only audio that is
 *     still ahead, the same bytes for the same instant as one that was there
 *   - a speaker that is in use by something else, or leaves, sits alone until
 *     the group is started again
 *   - AN ENGINE THAT IS KILLED COMES BACK WITH ITS GROUP PAUSED AND ITS QUEUE:
 *     the next engine on the same data shows it, a speaker that reconnects is
 *     back in the group, and play goes on from near where it was
 *   - stopping the engine the polite way pauses what plays first
 *
 * Runs under this Node, and under bun where installed: the shipped binaries
 * are Bun builds, and timers, pipes and sockets are where the two differ.
 */

import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUN_BIN, noBun } from '../helpers/bun.mjs';
import { BUNDLED_FFMPEG, assertFfmpegAvailable, runFfmpeg } from '../helpers/ffmpeg.mjs';
import { wavFile, noisePcm } from '../helpers/flac-writer.mjs';
import { connectClient, playerHello, playerState, within } from '../helpers/multiroom-client.mjs';
import { generateKeypair } from '../../src/multiroom/noise.js';
import { createLineDecoder, encodeLine } from '../../src/multiroom/ipc.js';
import { SENDSPIN_PATH, SECRET_HEADER, USER_HEADER, GROUP_HEADER } from '../../src/multiroom/relay-protocol.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ENGINE = path.join(REPO_ROOT, 'src', 'multiroom', 'process.mjs');
const RATE = 44100;
// A whole leg: some twenty ffmpeg processes one after another, each of which
// can take many seconds to start on a CI machine.
const LEG = { timeout: 900_000 };
// One wait for something that needs an ffmpeg to start first.
const SLOW = 120_000;
const PCM = { codec: 'pcm', channels: 2, sample_rate: RATE, bit_depth: 16 };
const FLAC = { codec: 'flac', channels: 2, sample_rate: RATE, bit_depth: 16 };
const PCM_CHUNK = 2205;
const FLAC_BLOCK = 4096;
// What the FLAC speaker says it can hold: under two seconds of this audio, so it has to be sent as it plays.
const FLAC_CAPACITY = 300_000;

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const nowUs = () => Number(process.hrtime.bigint() / 1000n);
const usOf = (frames) => Math.round(frames * 1e6 / RATE);

async function until(check, what, ms = 30_000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) { return value; }
    if (Date.now() > end) { assert.fail(`still waiting for ${what} after ${ms} ms`); }
    await sleep(10);
  }
}

// ── the tracks ───────────────────────────────────────────────────────────────

const TRACKS = {
  // Not a whole number of chunks: the change to the next track falls inside one.
  first: { frames: 2 * RATE + 1000, seed: 11 },
  second: { frames: Math.round(1.5 * RATE), seed: 22 },
  // Longer than the engine decodes ahead, so its decoder is still at work while it plays.
  long: { frames: 45 * RATE, seed: 33 },
};
const AUDIO = Object.fromEntries(Object.entries(TRACKS).map(([name, { frames, seed }]) => [name, noisePcm(frames, { seed })]));

/** Which frame of which track a piece of PCM begins with: { track, index }, or null when it is from none of them. */
function whereIs(pcm) {
  const probe = pcm.subarray(0, 64);
  for (const [track, audio] of Object.entries(AUDIO)) {
    for (let at = audio.indexOf(probe); at >= 0; at = audio.indexOf(probe, at + 1)) {
      if (at % 4 === 0) { return { track, index: at / 4 }; }
    }
  }
  return null;
}

// ── the engine, as a process ─────────────────────────────────────────────────

function startEngine(execPath, dataDir) {
  const proc = spawn(execPath, [ENGINE, JSON.stringify({ dataDir })], { cwd: REPO_ROOT, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const messages = [];
  const junk = [];
  const waiting = [];
  let stderr = '';
  const decoder = createLineDecoder((message) => {
    messages.push(message);
    for (const waiter of [...waiting]) {
      if (waiter.match(message)) {
        waiting.splice(waiting.indexOf(waiter), 1);
        waiter.resolve(message);
      }
    }
  }, (text, why) => junk.push(`${why}: ${text}`));
  proc.stdout.on('data', (chunk) => decoder.push(chunk));
  proc.stderr.on('data', (chunk) => { stderr += chunk; });
  proc.stdin.on('error', () => { /* a request to an engine that has gone: its exit is what the test sees */ });
  const exited = new Promise((resolve) => { proc.on('close', (code, signal) => resolve({ code, signal })); });

  const said = () => `the engine's log: ${JSON.stringify(messages.filter((m) => m.event === 'log').slice(-12))}; its stderr: ${stderr || 'nothing'}`;
  async function next(match, what, ms = SLOW) {
    const seen = messages.find(match);
    if (seen) { return seen; }
    try {
      return await within(new Promise((resolve) => { waiting.push({ match, resolve }); }), ms, what);
    } catch (err) {
      throw new Error(`${err.message}; ${said()}`, { cause: err });
    }
  }
  let id = 0;
  async function ask(cmd, params = {}) {
    id += 1;
    const mine = id;
    proc.stdin.write(encodeLine({ id: mine, cmd, params: { ...params, ffmpegPath: BUNDLED_FFMPEG } }));
    const reply = await next((m) => m.id === mine, `the answer to ${cmd}`);
    if (!reply.ok) { throw new Error(`${cmd}: ${reply.error}`); }
    return reply.result;
  }
  const engine = { proc, messages, junk, next, ask, exited, said, ready: null, get stderr() { return stderr; } };
  engine.events = (name) => messages.filter((m) => m.event === name);
  engine.group = async (id_) => (await ask('state.get')).state.groups.find((g) => g.id === id_);
  engine.up = next((m) => m.event === 'ready', 'the engine to say it is ready').then((ready) => { engine.ready = ready; return engine; });
  return engine;
}

// ── speakers ─────────────────────────────────────────────────────────────────

/** A speaker: connected the way the relay connects one, activated, with its clock measured and its state sent. */
async function speaker(engine, { name, group = null, user = 'paul', formats, capacity = 8 * 1024 * 1024, state = {}, keypair = undefined }) {
  const client = await connectClient(`ws://127.0.0.1:${engine.ready.relay.port}${SENDSPIN_PATH}`, {
    headers: { [SECRET_HEADER]: engine.ready.relay.secret, [USER_HEADER]: encodeURIComponent(user), ...(group === null ? {} : { [GROUP_HEADER]: encodeURIComponent(group) }) },
    ...(keypair === undefined ? {} : { keypair }),
  });
  client.hello = await client.activate(playerHello({ name, 'player@v1_support': { supported_formats: formats, buffer_capacity: capacity } }));
  // How far the engine's clock is from this process's, from the quickest of a few exchanges.
  const burst = await client.timeBurst(6);
  const best = burst.reduce((a, b) => (b.received - b.sent < a.received - a.sent ? b : a));
  client.offsetUs = Math.round(((best.server_received - best.sent) + (best.server_transmitted - best.received)) / 2);
  client.serverNow = () => nowUs() + client.offsetUs;
  client.stateOf = (extra = {}, top = {}) => playerState({ required_lead_time_ms: 200, min_buffer_ms: 100, ...state, ...extra }, top);
  client.send('client/state', client.stateOf());
  return client;
}

/** Where a speaker's record stands now, to look only at what comes after. */
const mark = (client) => ({ messages: client.messages.length, audio: client.audio.length });
const typesSince = (client, from) => client.messages.slice(from.messages).map((m) => m.type);
const audioSince = (client, from) => client.audio.slice(from.audio);
const lastOf = (client, type) => client.messages.findLast((m) => m.type === type);
const indexOfLast = (client, type) => client.messages.findLastIndex((m) => m.type === type);
/** Every chunk follows the one before it in time, by the frames that one holds. */
function assertContinuous(chunks, framesOf, what) {
  for (let i = 1; i < chunks.length; i++) {
    const off = chunks[i].timestampUs - chunks[i - 1].timestampUs - usOf(framesOf(chunks[i - 1]));
    assert.ok(Math.abs(off) <= 1, `${what}: chunk ${i} is ${off} us off the end of the one before it`);
  }
}
const pcmFrames = (chunk) => chunk.audio.length / 4;

function scenario(execPath) {
  let dir;
  let dataDir;
  let engine;
  let group;
  let pcm;
  let flac;
  let late;
  const item = {};
  const timings = [];
  const pcmKeys = generateKeypair();

  before(async () => {
    assertFfmpegAvailable();
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mstream-multiroom-play-'));
    dataDir = path.join(dir, 'multiroom');
    for (const [name, { frames }] of Object.entries(TRACKS)) {
      const file = path.join(dir, `${name}.wav`);
      await fs.writeFile(file, wavFile(AUDIO[name]));
      item[name] = { file, path: `Test/${name}.wav`, title: name, artist: 'The Test', album: 'Fixtures', durationMs: Math.round(frames * 1000 / RATE), by: 'paul' };
    }
    engine = await startEngine(execPath, dataDir).up;
    group = (await engine.ask('group.default', { user: 'paul' })).group;
    pcm = await speaker(engine, { name: 'PCM speaker', group, formats: [PCM], keypair: pcmKeys });
    flac = await speaker(engine, { name: 'FLAC speaker', group, formats: [FLAC], capacity: FLAC_CAPACITY });
  }, { timeout: SLOW });

  after(async () => {
    for (const client of [pcm, flac, late]) { client?.ws.terminate(); }
    if (engine) {
      engine.proc.stdin.end();
      const gone = await Promise.race([engine.exited, sleep(10_000).then(() => null)]);
      if (gone === null) { engine.proc.kill('SIGKILL'); }
    }
    if (dir) { await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
  });

  test('speakers that connect with a group in their address are in it, stopped, and are sent nothing yet', () => {
    for (const client of [pcm, flac]) {
      assert.deepEqual(client.hello.activate, { activities: [], active_roles: ['player@v1'] });
      assert.deepEqual(client.hello.group, { playback_state: 'stopped', group_id: group, group_name: 'paul' });
      assert.deepEqual(client.audio, []);
    }
  });

  test('a queue plays to a PCM speaker and a FLAC speaker: in order, in sync, bit for bit, and gapless', async () => {
    const total = TRACKS.first.frames + TRACKS.second.frames;
    const expected = Buffer.concat([AUDIO.first, AUDIO.second]);
    const { ids } = await engine.ask('queue.add', { group, items: [item.first, item.second] });
    const from = { pcm: mark(pcm), flac: mark(flac) };
    const asked = nowUs();
    await engine.ask('play', { group });
    await until(() => pcm.audio.length > 0 && flac.audio.length > 0, 'the first chunks', SLOW);
    timings.push(['play to first audio', (pcm.audio[0].receivedUs - asked) / 1000]);

    // What each is told, and in which order: playback, the group playing, the stream, and only then audio.
    for (const [client, start] of [[pcm, from.pcm], [flac, from.flac]]) {
      assert.deepEqual(typesSince(client, start).slice(0, 3), ['server/activate', 'group/update', 'stream/start']);
      assert.deepEqual(client.messages[start.messages].payload, { activities: ['playback'] });
      assert.deepEqual(client.messages[start.messages + 1].payload, { playback_state: 'playing', group_id: group, group_name: 'paul' });
      assert.ok(client.audio[0].after > indexOfLast(client, 'stream/start'), 'no audio before stream/start');
    }
    const pcmStart = lastOf(pcm, 'stream/start').payload;
    const flacStart = lastOf(flac, 'stream/start').payload;
    assert.deepEqual(pcmStart.player, { codec: 'pcm', sample_rate: RATE, channels: 2, bit_depth: 16 });
    const header = Buffer.from(flacStart.player.codec_header, 'base64');
    assert.deepEqual({ ...flacStart.player, codec_header: null }, { codec: 'flac', sample_rate: RATE, channels: 2, bit_depth: 16, codec_header: null });
    assert.equal(header.subarray(0, 4).toString('latin1'), 'fLaC');
    assert.equal(header.length, 42, 'the stream marker and the STREAMINFO block');

    // Both start on the same instant, and far enough ahead of the moment they were told.
    const origin = pcm.audio[0].timestampUs;
    assert.equal(flac.audio[0].timestampUs, origin);
    for (const start of [pcmStart, flacStart]) {
      const lead = origin - start.server_transmitted;
      assert.ok(lead >= 200_000, `the first chunk is ${lead / 1000} ms after stream/start: the speaker asked for 200`);
      assert.ok(lead < 2_000_000, `and not absurdly far: ${lead / 1000} ms`);
    }

    // The PCM speaker has room for all of it and is sent it within a moment: the two files, bit for bit.
    await until(() => pcm.audio.reduce((n, chunk) => n + pcmFrames(chunk), 0) === total, 'every frame to reach the PCM speaker');
    assert.ok(Buffer.concat(pcm.audio.map((chunk) => chunk.audio)).equals(expected), 'what was sent is the files, with nothing between them');
    pcm.audio.forEach((chunk, i) => {
      assert.equal(chunk.timestampUs, origin + i * 50_000, `PCM chunk ${i} is stamped by counting frames`);
      assert.equal(pcmFrames(chunk), i === pcm.audio.length - 1 ? total % PCM_CHUNK : PCM_CHUNK, `PCM chunk ${i}`);
    });
    const across = pcm.audio[Math.floor(TRACKS.first.frames / PCM_CHUNK)].audio;
    assert.deepEqual(whereIs(across), { track: 'first', index: TRACKS.first.frames - 1000 });
    assert.deepEqual(whereIs(across.subarray(1000 * 4)), { track: 'second', index: 0 }, 'one chunk holds the end of one track and the start of the next');
    // (What this client makes of the server's clock is an estimate from a few
    // exchanges at the start: on a busy machine it can be some milliseconds out.)
    const CLOCK_SLACK_US = 50_000;
    for (const chunk of pcm.audio) {
      assert.ok(chunk.sendAheadUs > 0 && chunk.sendAheadUs < 31_000_000, `send_ahead is the lead in hand: ${chunk.sendAheadUs}`);
      assert.ok(chunk.timestampUs - chunk.sendAheadUs <= chunk.receivedUs + pcm.offsetUs + CLOCK_SLACK_US, 'and it was taken before the chunk was sent');
    }

    // The queue plays out: the streams end when the last frame has played, not before.
    // (What follows stream/end leaves the engine in the same moment and may
    // arrive a moment apart: the end is waited for as far as its last message.)
    const playedOut = (client) => indexOfLast(client, 'stream/end') > 0 && indexOfLast(client, 'group/update') > indexOfLast(client, 'stream/end');
    await until(() => playedOut(pcm) && playedOut(flac), 'the end of the queue', SLOW);
    const totalUs = usOf(total);
    for (const [client, start] of [[pcm, from.pcm], [flac, from.flac]]) {
      assert.deepEqual(typesSince(client, start), ['server/activate', 'group/update', 'stream/start', 'stream/end', 'server/activate', 'group/update'], 'a track change told it nothing');
      assert.deepEqual(client.messages.at(-2).payload, { activities: [] });
      assert.deepEqual(client.messages.at(-1).payload, { playback_state: 'stopped', group_id: group, group_name: 'paul' });
      const endedAt = lastOf(client, 'stream/end').receivedUs + client.offsetUs;
      assert.ok(endedAt >= origin + totalUs - CLOCK_SLACK_US, `the stream ended ${(endedAt - origin - totalUs) / 1000} ms after the last frame`);
      assert.ok(endedAt < origin + totalUs + 5_000_000, `and not long after it: ${(endedAt - origin - totalUs) / 1000} ms`);
    }

    // The FLAC speaker: one frame to a chunk, stamped by counting samples, decoding to the same audio.
    const frames = flac.audio.map((chunk) => chunk.audio);
    assert.equal(frames.length, Math.ceil(total / FLAC_BLOCK));
    flac.audio.forEach((chunk, i) => assert.equal(chunk.timestampUs, origin + usOf(i * FLAC_BLOCK), `FLAC chunk ${i}`));
    const flacFile = path.join(dir, `heard-${path.basename(execPath)}.flac`);
    const rawFile = `${flacFile}.raw`;
    await fs.writeFile(flacFile, Buffer.concat([header, ...frames]));
    await runFfmpeg(BUNDLED_FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-i', flacFile, '-f', 's16le', '-ar', String(RATE), '-ac', '2', rawFile]);
    assert.ok((await fs.readFile(rawFile)).equals(expected), 'the FLAC frames decode to the files, bit for bit');

    // It was never sent more than it said it can hold, counted as the spec
    // counts: a chunk in full, with its header, until it has played.
    const capacity = FLAC_CAPACITY;
    const size = (chunk) => 13 + chunk.audio.length;
    const all = flac.audio.reduce((n, chunk) => n + size(chunk), 0);
    assert.ok(all > capacity * 1.5, `the whole queue (${all} bytes) is well over what it holds at once`);
    flac.audio.forEach((chunk, i) => {
      const at = chunk.receivedUs + flac.offsetUs;
      let held = 0;
      for (let j = 0; j <= i; j++) {
        const end = j + 1 < flac.audio.length ? flac.audio[j + 1].timestampUs : origin + totalUs;
        if (end > at) { held += size(flac.audio[j]); }
      }
      assert.ok(held <= capacity, `after chunk ${i} it held ${held} bytes`);
    });

    // And the main server heard of every play.
    const about = (kind) => engine.events(kind).map((e) => [e.item.id, e.item.path, e.completed, e.playedMs]);
    await until(() => engine.events('track-finished').length === 2, 'both tracks to be reported finished');
    assert.deepEqual(about('track-started'), [[ids[0], 'Test/first.wav', undefined, undefined], [ids[1], 'Test/second.wav', undefined, undefined]]);
    assert.deepEqual(about('track-finished'), [[ids[0], 'Test/first.wav', true, item.first.durationMs], [ids[1], 'Test/second.wav', true, item.second.durationMs]]);
    assert.equal(JSON.stringify(engine.events('track-started')).includes(dir), false, 'where a file is on disk is not in an event');
    const shown = await engine.group(group);
    assert.deepEqual([shown.state, shown.current.id, shown.positionMs, shown.listening], ['stopped', ids[0], 0, 2]);
    assert.ok(engine.events('state').length > 0);
    assert.equal((await engine.ask('status')).ffmpegProcesses, 0, 'no ffmpeg is left when nothing plays');
  });

  test('pause, play, seek and skip: each is heard at once, in the right place', async () => {
    await engine.ask('queue.clear', { group });
    let from = { pcm: mark(pcm), flac: mark(flac) };
    const { ids } = await engine.ask('queue.add', { group, items: [item.long, item.first], play: true });
    await until(() => audioSince(pcm, from.pcm).length > 0 && audioSince(flac, from.flac).length > 0, 'the long track to start', SLOW);
    assert.deepEqual(whereIs(audioSince(pcm, from.pcm)[0].audio), { track: 'long', index: 0 });
    // A decoder that is held back at thirty seconds ahead, and one encoder for FLAC.
    await until(async () => (await engine.ask('status')).ffmpegProcesses === 2, 'a decoder and an encoder to be running');
    assert.equal((await engine.ask('status')).playing, true, 'the engine says that it plays: the main server does not restart for an update meanwhile');
    await sleep(900);

    // Pause: the stream ends, then playback is dropped, then the group is said to have stopped.
    await engine.ask('pause', { group });
    await until(() => typesSince(pcm, from.pcm).at(-1) === 'group/update' && typesSince(flac, from.flac).at(-1) === 'group/update', 'the pause to reach the speakers');
    for (const [client, start] of [[pcm, from.pcm], [flac, from.flac]]) {
      assert.deepEqual(typesSince(client, start).slice(-3), ['stream/end', 'server/activate', 'group/update']);
      assert.equal(client.messages.at(-1).payload.playback_state, 'stopped');
    }
    const paused = await engine.group(group);
    assert.equal(paused.state, 'paused');
    assert.ok(paused.positionMs > 300 && paused.positionMs < 10_000, `paused at ${paused.positionMs} ms`);
    await until(async () => (await engine.ask('status')).ffmpegProcesses === 0, 'every ffmpeg to be ended by the pause');
    assert.equal((await engine.ask('status')).playing, false);
    const sent = pcm.audio.length;
    await sleep(300);
    assert.equal(pcm.audio.length, sent, 'nothing is sent to a paused group');
    assert.ok(pcm.audio.every((chunk) => chunk.after <= indexOfLast(pcm, 'stream/end')), 'and nothing came after the end of the stream');

    // One step: ask, then look at the first chunk each speaker is sent after
    // the message that marks the change. (Until that message the old audio
    // goes on being sent: it plays until the new is ready.)
    const firstNew = (client, start, type) => {
      const at = client.messages.findIndex((m, i) => i >= start.messages && m.type === type);
      return at < 0 ? undefined : client.audio.find((chunk) => chunk.after > at);
    };
    const step = async (what, command, params, type, check) => {
      from = { pcm: mark(pcm), flac: mark(flac) };
      const asked = nowUs();
      const answer = await engine.ask(command, { group, ...params });
      await until(() => firstNew(pcm, from.pcm, type) !== undefined && firstNew(flac, from.flac, type) !== undefined, `audio after ${what}`, SLOW);
      const first = firstNew(pcm, from.pcm, type);
      timings.push([what, (first.receivedUs - asked) / 1000]);
      assert.equal(firstNew(flac, from.flac, type).timestampUs, first.timestampUs, `${what}: both speakers go on from the same instant`);
      check(first, answer);
      const since = () => pcm.audio.slice(pcm.audio.indexOf(first));
      await until(() => since().length >= 20, `more audio after ${what}`);
      assertContinuous(since(), pcmFrames, what);
      return first;
    };
    // Play: a new stream, from the frame it was paused on.
    await step('play after a pause', 'play', {}, 'stream/start', (first) => {
      assert.deepEqual(typesSince(pcm, from.pcm).slice(0, 3), ['server/activate', 'group/update', 'stream/start'], 'a new stream/start, as the spec asks after a pause');
      const heard = whereIs(first.audio);
      assert.equal(heard.track, 'long');
      assert.ok(Math.abs(heard.index - paused.positionMs * RATE / 1000) <= 23, `it goes on at frame ${heard.index}; it was paused at ${paused.positionMs} ms`);
      assert.ok(first.timestampUs - lastOf(pcm, 'stream/start').payload.server_transmitted >= 200_000);
    });

    // Seek: the speakers drop what they hold, and the stream goes on at the new place, to the frame.
    await step('a seek', 'seek', { positionMs: 30_000 }, 'stream/clear', (first) => {
      assert.deepEqual(typesSince(pcm, from.pcm), ['stream/clear'], 'cleared, not ended, and the same stream goes on');
      assert.deepEqual(typesSince(flac, from.flac).filter((type) => type !== 'stream/start'), ['stream/clear']);
      const clear = lastOf(pcm, 'stream/clear').payload;
      assert.deepEqual(Object.keys(clear), ['server_transmitted', 'roles']);
      assert.deepEqual(clear.roles, ['player']);
      assert.deepEqual(whereIs(first.audio), { track: 'long', index: 30 * RATE });
      assert.ok(first.timestampUs - clear.server_transmitted >= 200_000, 'far enough ahead of the clear');
      assert.equal(first.after, indexOfLast(pcm, 'stream/clear') + 1);
    });
    assert.ok(Math.abs((await engine.group(group)).positionMs - 30_000) < 5000);

    // Skip: the same, to the next track; and back again.
    await step('a skip', 'next', {}, 'stream/clear', (first, answer) => {
      assert.deepEqual(answer, { ended: false });
      assert.deepEqual(typesSince(pcm, from.pcm), ['stream/clear']);
      assert.deepEqual(whereIs(first.audio), { track: 'first', index: 0 });
    });
    assert.equal((await engine.group(group)).current.id, ids[1]);
    // What the main server heard so far: one play of the long track through the
    // pause and the seek, over when the track it was skipped for is heard.
    const started = () => engine.events('track-started').slice(2).map((e) => e.item.id);
    const finished = () => engine.events('track-finished').slice(2).map((e) => [e.item.id, e.completed]);
    await until(() => started().length === 2, 'the track that was skipped to to be heard');
    assert.deepEqual(started(), [ids[0], ids[1]]);
    assert.deepEqual(finished(), [[ids[0], false]]);
    const [heardOfLong] = engine.events('track-finished').slice(2);
    assert.ok(heardOfLong.playedMs > 300 && heardOfLong.playedMs < 20_000, `${heardOfLong.playedMs} ms of the long track were heard`);

    await step('previous', 'previous', {}, 'stream/clear', (first) => assert.deepEqual(whereIs(first.audio), { track: 'long', index: 0 }));
    assert.equal((await engine.group(group)).current.id, ids[0]);
    await until(() => started().length === 3, 'the long track to be heard again');
    assert.deepEqual(finished(), [[ids[0], false], [ids[1], false]]);
  });

  test('a speaker that joins while the group plays gets only what is still ahead, the same audio as the others', async () => {
    late = await speaker(engine, { name: 'Late speaker', group, formats: [PCM] });
    assert.deepEqual(late.hello.group, { playback_state: 'playing', group_id: group, group_name: 'paul' });
    await until(() => late.audio.length >= 20, 'audio for the speaker that joined late', SLOW);
    const types = late.messages.map((m) => m.type).filter((type) => type !== 'server/time');
    assert.deepEqual(types, ['server/hello', 'server/activate', 'group/update', 'stream/start']);
    assert.deepEqual(late.hello.activate, { activities: ['playback'], active_roles: ['player@v1'] }, 'playback is declared in the first thing it is told, with its group already playing');
    const start = lastOf(late, 'stream/start').payload;
    assert.ok(late.audio[0].timestampUs - start.server_transmitted >= 200_000, 'its first chunk is its lead ahead of the moment its stream began');
    assert.ok(late.audio[0].timestampUs - start.server_transmitted < 1_000_000, 'and no further than it has to be');
    // The same bytes for the same instant as the speaker that was there from the start.
    for (const chunk of late.audio.slice(0, 20)) {
      const twin = pcm.audio.findLast((other) => other.timestampUs === chunk.timestampUs);
      assert.ok(twin !== undefined && twin.audio.equals(chunk.audio), `the chunk for ${chunk.timestampUs}`);
    }
    assertContinuous(late.audio, pcmFrames, 'the late speaker');
    const state = (await engine.ask('state.get')).state;
    assert.equal(state.groups[0].listening, 3);
    assert.deepEqual(state.speakers.map((s) => [s.name, s.group === group, s.connected, s.playing]), [
      ['PCM speaker', true, true, true], ['FLAC speaker', true, true, true], ['Late speaker', true, true, true],
    ]);
  });

  test('a speaker that is in use by something else, or leaves, sits alone until the group is started again', async () => {
    const from = { late: mark(late), flac: mark(flac), pcm: mark(pcm) };
    late.send('client/state', late.stateOf({}, { available: false }));
    flac.send('client/leave', {});
    for (const [client, start] of [[late, from.late], [flac, from.flac]]) {
      await until(() => typesSince(client, start).length >= 3, 'it to be told it is on its own');
      assert.deepEqual(typesSince(client, start), ['stream/end', 'server/activate', 'group/update']);
      assert.deepEqual(client.messages.at(-2).payload, { activities: [] });
      const alone = client.messages.at(-1).payload;
      assert.equal(alone.playback_state, 'stopped');
      assert.notEqual(alone.group_id, group);
      assert.match(alone.group_id, /^[A-Za-z0-9_-]{43}$/);
    }
    // The group plays on for the one that is left.
    await until(() => audioSince(pcm, from.pcm).length >= 5, 'the remaining speaker to be sent more');
    let shown = (await engine.ask('state.get')).state;
    assert.deepEqual(shown.speakers.map((s) => [s.name, s.away, s.group === group]), [['PCM speaker', false, true], ['FLAC speaker', true, true], ['Late speaker', true, true]]);
    assert.equal(shown.groups[0].listening, 1);

    // Free again: that alone does not put it back.
    late.send('client/state', late.stateOf());
    await late.timeBurst(1);
    assert.deepEqual(typesSince(late, from.late).filter((type) => type !== 'server/time'), ['stream/end', 'server/activate', 'group/update']);

    // The next start of playback does.
    const again = { late: mark(late), flac: mark(flac) };
    await engine.ask('pause', { group });
    await engine.ask('play', { group });
    for (const [client, start] of [[late, again.late], [flac, again.flac]]) {
      await until(() => audioSince(client, start).length > 0, 'it to be played to again', SLOW);
      assert.deepEqual(typesSince(client, start).filter((type) => type !== 'server/time'), ['server/activate', 'group/update', 'stream/start']);
      assert.deepEqual(client.messages[indexOfLast(client, 'group/update')].payload, { playback_state: 'playing', group_id: group, group_name: 'paul' });
    }
    shown = (await engine.ask('state.get')).state;
    assert.equal(shown.groups[0].listening, 3);
    assert.deepEqual(shown.speakers.map((s) => s.away), [false, false, false]);
  });

  test('an engine that is killed comes back with its group paused and its queue, and a polite stop pauses first', async () => {
    // What it is doing has been written down: the store saves a moment after every change.
    const saved = path.join(dataDir, 'state.json');
    await until(async () => {
      const doc = await fs.readFile(saved, 'utf8').then(JSON.parse, () => null);
      return doc?.groups?.[0]?.state === 'playing' && doc.speakers.length === 3;
    }, 'the playing group to be on disk');
    await sleep(1500);
    const before = await engine.group(group);
    engine.proc.kill('SIGKILL');
    await within(engine.exited, 30_000, 'the killed engine to be gone');
    await within(Promise.all([pcm.closed, flac.closed, late.closed]), 30_000, 'its speakers to lose their connections');
    assert.equal(engine.junk.length, 0, `nothing but the protocol on its stdout: ${engine.junk.join(' | ')}`);

    engine = await startEngine(execPath, dataDir).up;
    assert.equal(engine.ready.state, 'file');
    const back = await engine.group(group);
    assert.deepEqual([back.state, back.queue.size, back.current.path, back.listening], ['paused', 2, 'Test/long.wav', 0]);
    assert.deepEqual(back.speakers.length, 3);
    assert.ok(back.positionMs >= 0 && back.positionMs <= before.positionMs + 2000, `it was at ${before.positionMs} ms and is back at ${back.positionMs}`);
    assert.equal((await engine.ask('queue.get', { group })).items.map((entry) => entry.path).join(), 'Test/long.wav,Test/first.wav');
    assert.equal((await engine.ask('status')).playing, false);

    // A speaker that reconnects, with no group in its address this time, is back in its group.
    pcm = await speaker(engine, { name: 'PCM speaker', formats: [PCM], keypair: pcmKeys });
    assert.deepEqual(pcm.hello.group, { playback_state: 'stopped', group_id: group, group_name: 'paul' });
    await engine.ask('play', { group });
    await until(() => pcm.audio.length > 0, 'audio from the new engine', SLOW);
    const heard = whereIs(pcm.audio[0].audio);
    assert.equal(heard.track, 'long');
    assert.ok(Math.abs(heard.index - back.positionMs * RATE / 1000) <= 23, `it goes on at frame ${heard.index}, from ${back.positionMs} ms`);
    await sleep(700);

    // The polite stop: its input closes. What plays is paused, the speaker is told, and where it was is written down.
    engine.proc.stdin.end();
    assert.deepEqual(await within(engine.exited, 30_000, 'the engine to stop'), { code: 0, signal: null });
    assert.equal(await within(pcm.closed, 30_000, 'the speaker to be closed'), 1001);
    assert.ok(pcm.messages.some((m) => m.type === 'stream/end'), 'its stream was ended before its connection was');
    const doc = JSON.parse(await fs.readFile(saved, 'utf8'));
    assert.equal(doc.groups[0].state, 'paused');
    assert.ok(doc.groups[0].frame > back.positionMs * RATE / 1000, 'further on than where it was picked up');
    assert.equal(engine.stderr, '', 'and it had nothing to say on stderr');
    assert.equal(engine.junk.length, 0);
    engine = null;
  });

  test('how long each thing took here', (t) => {
    for (const [what, ms] of timings) {
      t.diagnostic(`${what}: ${Math.round(ms)} ms`);
      // "Under a second" is the aim on a machine that is not starved. This bound only catches a hang.
      assert.ok(ms < SLOW, `${what} took ${ms} ms`);
    }
    assert.ok(timings.length >= 5);
  });
}

describe('multiroom playback: node', LEG, () => scenario(process.execPath));
describe('multiroom playback: bun', { ...LEG, skip: noBun }, () => scenario(BUN_BIN));
