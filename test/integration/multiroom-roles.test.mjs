/**
 * The controller and metadata roles, for real: the engine as a REAL process,
 * started the way the server starts it, with the REAL ffmpeg (the bundled
 * one), and Sendspin clients on real sockets that write down every message
 * and every audio chunk they are sent (test/helpers/multiroom-client.mjs).
 * The unit suites cover the rules on a clock of the test's own
 * (multiroom-groups, -connection, -scheduler, the two role suites); this
 * covers what only real time, real pipes and real sockets can show: that what
 * a client is told of a track is stamped with the very moment its speaker is
 * to play that track's first frame.
 *
 * The tracks are WAV files of noise, a different noise each, so any piece of
 * one is found in one place only: the test looks up what a chunk holds.
 *
 * What these pin, in the order they happen (each test goes on from where the
 * one before it left the group, so of several failures read the first):
 *
 *   - a client that lists the two roles is told, at rest, what it may command
 *     and what track the group rests on
 *   - its own "play" starts the group: the title is announced for the time
 *     stamp of the first audio chunk, and arrives before that moment; the
 *     next track is announced, while the first plays, for the time stamp of
 *     the frame it begins with, and the audio goes on without a break; when
 *     the queue has played out the group rests on its first track again
 *   - seek, play, pause and seek_relative by its own commands, each said back
 *     to it as it is heard; its "volume" reaches the speakers as their own
 *     volume command
 *   - a speaker of another account that was put into the group is told what
 *     plays and is offered no command, and what it sends all the same does
 *     nothing
 *   - a command that breaks the protocol closes the connection that sent it,
 *     and no other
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
import { BUNDLED_FFMPEG, assertFfmpegAvailable } from '../helpers/ffmpeg.mjs';
import { wavFile, noisePcm } from '../helpers/flac-writer.mjs';
import { connectClient, playerHello, playerState, within } from '../helpers/multiroom-client.mjs';
import { createLineDecoder, encodeLine } from '../../src/multiroom/ipc.js';
import { SENDSPIN_PATH, SECRET_HEADER, USER_HEADER, GROUP_HEADER } from '../../src/multiroom/relay-protocol.js';
import { COMMIT_MS } from '../../src/multiroom/scheduler.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ENGINE = path.join(REPO_ROOT, 'src', 'multiroom', 'process.mjs');
const RATE = 44100;
const PCM_CHUNK = 2205;
// A whole leg: a dozen ffmpeg processes one after another, each of which can
// take many seconds to start on a CI machine.
const LEG = { timeout: 600_000 };
// One wait for something that needs an ffmpeg to start first.
const SLOW = 120_000;
// What this client makes of the server's clock is an estimate from a few
// exchanges at the start: on a busy machine it can be some milliseconds out.
const CLOCK_SLACK_US = 50_000;
const ROLES = ['player@v1', 'controller@v1', 'metadata@v1'];
const TRANSPORT = ['play', 'pause', 'stop', 'next', 'previous'];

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
  first: { frames: 3 * RATE + 700, seed: 41 },
  second: { frames: 2 * RATE, seed: 42 },
};
const AUDIO = Object.fromEntries(Object.entries(TRACKS).map(([name, { frames, seed }]) => [name, noisePcm(frames, { seed })]));
const msOf = (name) => Math.round(TRACKS[name].frames * 1000 / RATE);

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
// (As in multiroom-playback.test.mjs, which has the playing itself.)

function startEngine(execPath, dataDir) {
  const proc = spawn(execPath, [ENGINE, JSON.stringify({ dataDir })], { cwd: REPO_ROOT, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const messages = [];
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
  }, () => { /* a line that is no message: the engine's own tests are about those */ });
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
  const engine = { proc, messages, next, ask, exited, said, ready: null };
  engine.group = async (id_) => (await ask('state.get')).state.groups.find((g) => g.id === id_);
  engine.up = next((m) => m.event === 'ready', 'the engine to say it is ready').then((ready) => { engine.ready = ready; return engine; });
  return engine;
}

// ── clients ──────────────────────────────────────────────────────────────────

/** A PCM speaker with the roles it lists: connected the way the relay connects one, activated, its clock measured, its state sent. */
async function join(engine, { name, user = 'paul', group = null, roles = ROLES }) {
  const client = await connectClient(`ws://127.0.0.1:${engine.ready.relay.port}${SENDSPIN_PATH}`, {
    headers: { [SECRET_HEADER]: engine.ready.relay.secret, [USER_HEADER]: encodeURIComponent(user), ...(group === null ? {} : { [GROUP_HEADER]: encodeURIComponent(group) }) },
  });
  client.hello = await client.activate(playerHello({
    name, supported_roles: roles,
    'player@v1_support': { supported_formats: [{ codec: 'pcm', channels: 2, sample_rate: RATE, bit_depth: 16 }], buffer_capacity: 8 * 1024 * 1024 },
  }));
  // How far the engine's clock is from this process's, from the quickest of a few exchanges.
  const burst = await client.timeBurst(6);
  const best = burst.reduce((a, b) => (b.received - b.sent < a.received - a.sent ? b : a));
  client.offsetUs = Math.round(((best.server_received - best.sent) + (best.server_transmitted - best.received)) / 2);
  client.send('client/state', playerState({ volume: 60, required_lead_time_ms: 200, min_buffer_ms: 100 }));
  // Its state has been applied when the engine has said what follows from it: a volume this client
  // may set. That is waited for by itself. (A clock request sent behind the state is no sign of it:
  // the engine answers the clock before other work, so when the two arrive together the clock's
  // answer leaves first, and a client that reads the two apart goes on before it has been told.)
  await until(() => latest(client, 'controller')?.supported_commands.includes('volume'), `what "${name}" is told once it has said its state`);
  return client;
}

/** Where a client's record stands now, to look only at what comes after. */
const mark = (client) => ({ messages: client.messages.length, audio: client.audio.length });
/** What it was told of one role since then: [{ ...the role's object, receivedUs }], in order. */
const toldSince = (client, from, role) => client.messages.slice(from.messages)
  .filter((m) => m.type === 'server/state' && m.payload[role] !== undefined)
  .map((m) => ({ ...m.payload[role], receivedUs: m.receivedUs }));
const latest = (client, role) => toldSince(client, { messages: 0 }, role).at(-1);
/** A role's object as it was sent: without the note of when it arrived. */
const asSent = ({ receivedUs: _receivedUs, ...object }) => object;
const command = (client, controller) => client.send('client/command', { controller });
const pcmFrames = (chunk) => chunk.audio.length / 4;
const shown = ({ title, progress }) => [title, progress.track_progress, progress.playback_speed];

function scenario(execPath) {
  let dir;
  let engine;
  let group;
  let remote;
  let other;
  let stray;
  const item = {};

  before(async () => {
    assertFfmpegAvailable();
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mstream-multiroom-roles-'));
    for (const name of Object.keys(TRACKS)) {
      const file = path.join(dir, `${name}.wav`);
      await fs.writeFile(file, wavFile(AUDIO[name]));
      item[name] = { file, path: `Test/${name}.wav`, title: `The ${name}`, artist: 'The Test', album: 'Fixtures', durationMs: msOf(name), by: 'paul' };
    }
    engine = await startEngine(execPath, path.join(dir, 'multiroom')).up;
    group = (await engine.ask('group.default', { user: 'paul' })).group;
    await engine.ask('queue.add', { group, items: [item.first, item.second] });
    remote = await join(engine, { name: 'Remote speaker', group });
  }, { timeout: SLOW });

  after(async () => {
    for (const client of [remote, other, stray]) { client?.ws.terminate(); }
    if (engine) {
      engine.proc.stdin.end();
      const gone = await Promise.race([engine.exited, sleep(10_000).then(() => null)]);
      if (gone === null) { engine.proc.kill('SIGKILL'); }
    }
    if (dir) { await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
  });

  test('a client that lists the two roles has them, and is told at rest what it may command and what the group rests on', () => {
    assert.deepEqual(remote.hello.activate, { activities: [], active_roles: ROLES });
    assert.deepEqual(remote.hello.group, { playback_state: 'stopped', group_id: group, group_name: 'paul' });
    assert.deepEqual(asSent(latest(remote, 'controller')), {
      supported_commands: [...TRANSPORT, 'volume', 'mute', 'repeat_off', 'repeat_one', 'repeat_all', 'shuffle', 'unshuffle', 'seek', 'seek_relative'],
      volume: 60, muted: false, repeat: 'off', shuffle: false, seek_max_ms: msOf('first'),
    });
    const { timestamp, receivedUs, ...rest } = latest(remote, 'metadata');
    assert.deepEqual(rest, { title: 'The first', artist: 'The Test', album: 'Fixtures', progress: { track_progress: 0, track_duration: msOf('first'), playback_speed: 0 } });
    assert.ok(timestamp <= receivedUs + remote.offsetUs + CLOCK_SLACK_US, 'stamped with a moment that had passed when it arrived');
    assert.equal(remote.messages.some((m) => m.type === 'server/state' && JSON.stringify(m.payload).includes(dir)), false, 'where the file is never reaches a client');
    assert.deepEqual(remote.audio, []);
  });

  test('its own "play" starts the group; each title is announced for the moment its first frame is to be played, and the queue plays out', async () => {
    const from = mark(remote);
    command(remote, { command: 'play' });
    await until(() => remote.audio.length > from.audio, 'the first chunk', SLOW);
    const origin = remote.audio[from.audio].timestampUs;
    assert.deepEqual(whereIs(remote.audio[from.audio].audio), { track: 'first', index: 0 });

    // The first track: one word, for the moment of the first chunk, and it was there before that moment.
    const [begins] = await until(() => { const said = toldSince(remote, from, 'metadata'); return said.length > 0 && said; }, 'the title of the first track');
    assert.deepEqual(shown(begins), ['The first', 0, 1000]);
    assert.equal(begins.timestamp, origin, 'the time stamp of the first audio chunk');
    assert.ok(begins.receivedUs + remote.offsetUs < origin + CLOCK_SLACK_US, `it arrived ${(origin - begins.receivedUs - remote.offsetUs) / 1000} ms before that moment`);

    // The second: announced while the first plays, for the frame it begins with.
    const change = origin + usOf(TRACKS.first.frames);
    const [, next] = await until(() => { const said = toldSince(remote, from, 'metadata'); return said.length > 1 && said; }, 'the title of the second track', SLOW);
    assert.deepEqual(shown(next), ['The second', 0, 1000]);
    assert.equal(next.progress.track_duration, msOf('second'));
    assert.equal(next.timestamp, change, 'where the first track ends on the timeline');
    const arrived = next.receivedUs + remote.offsetUs;
    assert.ok(arrived >= origin - CLOCK_SLACK_US, 'not before the first track had begun: a client holds one state for later');
    assert.ok(arrived < change + CLOCK_SLACK_US, `and ${(change - arrived) / 1000} ms before the second is heard`);
    assert.ok(change - arrived <= COMMIT_MS * 1000 + CLOCK_SLACK_US);

    // The audio says the same: the chunk that holds the change is stamped so that the second track's first frame falls on that moment.
    const total = TRACKS.first.frames + TRACKS.second.frames;
    await until(() => remote.audio.slice(from.audio).reduce((n, chunk) => n + pcmFrames(chunk), 0) === total, 'every frame to reach the speaker', SLOW);
    const chunks = remote.audio.slice(from.audio);
    const k = Math.floor(TRACKS.first.frames / PCM_CHUNK);
    const into = TRACKS.first.frames - k * PCM_CHUNK;
    assert.deepEqual(whereIs(chunks[k].audio.subarray(into * 4)), { track: 'second', index: 0 });
    assert.equal(chunks[k].timestampUs + usOf(into), change);

    // The controller follows the track that plays: how far a seek may go is the second track's length by then.
    await until(() => latest(remote, 'controller').seek_max_ms === msOf('second'), 'the seek limit of the second track', SLOW);

    // Played out: the stream ends, and the group rests on its first track again.
    await until(() => remote.messages.slice(from.messages).some((m) => m.type === 'stream/end'), 'the end of the queue', SLOW);
    const last = await until(() => { const said = toldSince(remote, from, 'metadata'); return said.length > 2 && said.at(-1); }, 'what it rests on');
    assert.deepEqual(shown(last), ['The first', 0, 0]);
    assert.equal(toldSince(remote, from, 'metadata').length, 3, 'three words in all: two titles as they came, and the rest at the end');
    const types = remote.messages.slice(from.messages).map((m) => m.type).filter((type) => type !== 'server/state' && type !== 'server/time');
    assert.deepEqual(types, ['server/activate', 'group/update', 'stream/start', 'stream/end', 'server/activate', 'group/update'], 'a track change told the speaker nothing else');
    assert.equal(latest(remote, 'controller').seek_max_ms, msOf('first'));
    const now = await engine.group(group);
    assert.deepEqual([now.state, now.current.title, now.positionMs], ['stopped', 'The first', 0]);
  });

  test('seek, play, pause and seek_relative by its own commands, each said back as it is heard; its volume reaches the speakers', async () => {
    // A seek at rest: it rests there.
    let from = mark(remote);
    command(remote, { command: 'seek', position_ms: 1000 });
    const [rested] = await until(() => { const said = toldSince(remote, from, 'metadata'); return said.length > 0 && said; }, 'where it rests');
    assert.deepEqual(shown(rested), ['The first', 1000, 0]);
    assert.deepEqual([(await engine.group(group)).state, (await engine.group(group)).positionMs], ['paused', 1000]);

    // Play: from there, announced for the first chunk, which holds that very frame.
    from = mark(remote);
    command(remote, { command: 'play' });
    await until(() => remote.audio.length > from.audio, 'audio from the place it rested at', SLOW);
    const first = remote.audio[from.audio];
    assert.deepEqual(whereIs(first.audio), { track: 'first', index: RATE });
    const [goesOn] = await until(() => { const said = toldSince(remote, from, 'metadata'); return said.length > 0 && said; }, 'that it goes on');
    assert.deepEqual(shown(goesOn), ['The first', 1000, 1000]);
    assert.equal(goesOn.timestamp, first.timestampUs);

    // Pause, once some of it has been heard: where it rests is where the state says it rests.
    await until(() => nowUs() + remote.offsetUs > first.timestampUs + 400_000, 'a little of it to play');
    from = mark(remote);
    command(remote, { command: 'pause' });
    await until(() => remote.messages.slice(from.messages).some((m) => m.type === 'stream/end'), 'the stream to end');
    // (The first word after the mark need not be this one: on a machine whose ffmpeg is slow to
    // start, the track that follows is announced only now. The one that says it rests is meant.)
    const paused = await until(() => toldSince(remote, from, 'metadata').find((said) => said.progress.playback_speed === 0), 'where it paused');
    const state = await engine.group(group);
    assert.equal(state.state, 'paused');
    assert.deepEqual(shown(paused), ['The first', state.positionMs, 0]);
    assert.ok(state.positionMs > 1300 && state.positionMs < 2500, `some of it had played: ${state.positionMs} ms`);

    // seek_relative: back by a second from there, and no further back than the start.
    from = mark(remote);
    command(remote, { command: 'seek_relative', offset_ms: -1000 });
    const [back] = await until(() => { const said = toldSince(remote, from, 'metadata'); return said.length > 0 && said; }, 'the place a second earlier');
    assert.deepEqual(shown(back), ['The first', state.positionMs - 1000, 0]);
    from = mark(remote);
    command(remote, { command: 'seek_relative', offset_ms: -60_000 });
    const [start] = await until(() => { const said = toldSince(remote, from, 'metadata'); return said.length > 0 && said; }, 'the start of the track');
    assert.deepEqual(shown(start), ['The first', 0, 0]);

    // A place outside the track is ignored: nothing is said, and nothing moves.
    from = mark(remote);
    command(remote, { command: 'seek', position_ms: msOf('first') + 1 });
    command(remote, { command: 'repeat_all' });
    await until(() => toldSince(remote, from, 'controller').some((said) => said.repeat === 'all'), 'the repeat mode');
    assert.deepEqual(toldSince(remote, from, 'metadata'), []);
    assert.equal((await engine.group(group)).positionMs, 0);

    // Its volume command is the group's volume: the speaker is told to set its own.
    from = mark(remote);
    command(remote, { command: 'volume', volume: 35 });
    const told = await until(() => remote.messages.slice(from.messages).find((m) => m.type === 'server/command'), 'the volume command');
    assert.deepEqual(told.payload, { player: { command: 'volume', volume: 35 } });
    remote.send('client/state', playerState({ volume: 35, required_lead_time_ms: 200, min_buffer_ms: 100 }));
    await until(() => latest(remote, 'controller').volume === 35, 'the group volume it then reports');
    assert.equal((await engine.group(group)).volume, 35);
  });

  test('a speaker of another account that is put into the group is told what plays, is offered nothing, and commands nothing', async () => {
    other = await join(engine, { name: 'Another account\'s', user: 'anna' });
    assert.deepEqual(latest(other, 'controller').supported_commands, ['volume', 'mute'], 'alone, it commands itself');
    assert.deepEqual(Object.keys(asSent(latest(other, 'metadata'))), ['timestamp']);

    const from = mark(other);
    await engine.ask('group.speakers', { group, add: [other.protocol.clientId] });   // an admin's doing, on the main server
    await until(() => toldSince(other, from, 'metadata').length > 0 && toldSince(other, from, 'controller').length > 0, 'the state of the group it was put in');
    assert.deepEqual(shown(latest(other, 'metadata')), ['The first', 0, 0]);
    const offer = latest(other, 'controller');
    assert.deepEqual([offer.supported_commands, offer.repeat, 'seek_max_ms' in offer], [[], 'all', false]);

    for (const controller of [{ command: 'play' }, { command: 'repeat_off' }, { command: 'shuffle' }, { command: 'volume', volume: 0 }, { command: 'seek_relative', offset_ms: 500 }]) {
      command(other, controller);
    }
    await other.timeBurst(1);   // answered in order: the five before it have been handled
    const now = await engine.group(group);
    assert.deepEqual([now.state, now.repeat, now.shuffle, now.positionMs], ['paused', 'all', false, 0]);
    // (Whatever those five led the engine to send the owner's speaker left before this is answered, on the same socket.)
    await remote.timeBurst(1);
    assert.equal(remote.messages.filter((m) => m.type === 'server/command').length, 1, 'the owner\'s speaker was not turned down');
    const counted = (await engine.ask('speakers')).speakers;
    assert.equal(counted.find((s) => s.user === 'anna').messages.commands, 0, 'none of them was taken');
  });

  test('a command that breaks the protocol closes the connection that sent it, and no other', async () => {
    stray = await join(engine, { name: 'Stray', group });
    command(stray, { command: 'volume', volume: 300 });
    await within(stray.closed, 10_000, 'the connection to close');
    // (The log line comes down the engine's pipe and the close down the socket: which is here first is not said.)
    await engine.next((m) => m.event === 'log' && /dropped: controller volume is 300; it takes 0 to 100/.test(m.msg), 'the line that says why it was dropped', 10_000);
    assert.equal((await remote.timeBurst(1)).length, 1, 'the others are still answered');
    command(remote, { command: 'repeat_off' });
    await until(() => latest(remote, 'controller').repeat === 'off', 'the owner\'s command to be taken as before');
  });
}

describe('multiroom roles: node', LEG, () => scenario(process.execPath));
describe('multiroom roles: bun', { ...LEG, skip: noBun }, () => scenario(BUN_BIN));
