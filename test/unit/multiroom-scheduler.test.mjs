/**
 * src/multiroom/scheduler.js: one group's audio on a clock the test moves,
 * with stand-ins for ffmpeg and for the speakers
 * (test/helpers/multiroom-fakes.mjs). The same scheduler with the real
 * pipeline and real clients is in test/integration/multiroom-playback.test.mjs.
 *
 * What these pin:
 *
 *   - a start is prepared first and pinned when every lane has its first
 *     chunk: the first chunk is stamped the group's lead ahead, every later
 *     one by a count of frames from it, and the audio is the track's own
 *   - what a speaker is sent: stream/start with its format (and the codec
 *     header for FLAC) right before its first chunk, then chunks; never more
 *     than its buffer may hold, counted as the spec counts (also when its
 *     output delay changes); a burst at first, then at four times the speed
 *     it plays, and never more than 30 s ahead
 *   - one tick sends for 2 ms at most, a chunk to each speaker in turn, and
 *     whoever it did not reach goes first the next time
 *   - a speaker with nothing buffered is never sent a chunk it could not play
 *     in time: it is caught up from far enough ahead
 *   - a speaker that joins late gets only chunks that are still ahead, the
 *     same bytes for the same time stamp as everyone else, and a format
 *     nobody had yet gets a lane of its own from the middle of the track
 *   - the next track follows without a gap; the queue is asked for it only
 *     when the playing one is nearly over, and once
 *   - at the end of the queue the streams end when the last frame has played,
 *     unless something is queued before then: that follows without a gap
 *   - stop() says where it was; a seek keeps the old audio playing until the
 *     new is ready, then clears and starts at the new place
 *   - a track that cannot be decoded is skipped and reported, and three in a
 *     row with nothing played end the playback, once what was already on its
 *     way to the speakers has played
 *   - an encoder that breaks is started again, a few times, at the frame
 *     where its speakers' audio ends; one that is given up on is not started
 *     again by a speaker's next change of state
 *   - a lane at another sample rate than the master is stamped by its own
 *     count of frames
 *   - a speaker that becomes unavailable loses its stream, one that asks for
 *     another format gets it on the same stream, and one that this thread
 *     fell behind for is caught up from far enough ahead
 *   - the group is told when a speaker begins to be sent audio, and when one
 *     stops being sent it while the playback goes on: once for a stream, not
 *     for every chunk, not for another format on the same stream, and not
 *     for a stop the group asked for itself
 *   - what is heard when: the tracks from the playing one on, each with the
 *     server time its first frame leaves the speakers, which is the time
 *     stamp of the chunk that holds that frame; no time while a start or a
 *     seek is prepared; and the group is told when a time becomes known
 */

import { describe, test as nodeTest } from 'node:test';
import assert from 'node:assert/strict';
import {
  createScheduler, pickFormat, leadUs, needUs,
  HORIZON_MS, COMMIT_MS, MIN_LEAD_MS, SAFETY_LEAD_MS, MAX_LEAD_MS, PREPARE_TIMEOUT_MS, SEND_BUDGET_US, SOCKET_HIGH_WATER_BYTES, MAX_FAILED_IN_A_ROW,
  STALL_MS, START_STALL_MS, BURST_MS, FILL_SPEED, LANE_START_MS, LATE_MARGIN_MS, TICK_MS,
} from '../../src/multiroom/scheduler.js';
import { framesToUs } from '../../src/multiroom/pipeline/formats.js';
import { fakeClock, fakeTimers, fakeLibrary, fakeEncoders, fakeSpeaker, settle, readFrame, violations, PCM, FLAC } from '../helpers/multiroom-fakes.mjs';

const SECOND = 44100;
const us = (frames) => framesToUs(frames, 44100);
const PCM_CHUNK = 2205;                 // 50 ms
const PCM_CHUNK_BYTES = 13 + 2205 * 4;  // as the spec counts a chunk: its header and its audio
const FLAC_CHUNK = 4096;                // the stand-in encoder's block
const FLAC_CHUNK_BYTES = 13 + 4096 * 4;
const LEAD_US = MIN_LEAD_MS * 1000;

/**
 * Every test ends with the same check: nothing was asked of a speaker that a
 * real connection refuses (audio outside a stream, a stream/start it is not
 * ready for, anything after its socket closed). A real connection answers
 * those with `false` and sends nothing, so the scheduler would not notice.
 */
function test(name, fn) {
  return nodeTest(name, async (t) => {
    violations.length = 0;
    await fn(t);
    assert.deepEqual(violations, [], 'a speaker was sent something a real connection would have refused');
  });
}

/**
 *   hooks    the group's side, where a test wants its own (one that throws, say)
 * `env.ffmpeg` is what ffmpegPath() answers: null is a server that has no ffmpeg (any more).
 */
function setup({ tracks, order, hold = false, header = undefined, hooks = {} }) {
  const clock = fakeClock();
  const timers = fakeTimers();
  const library = fakeLibrary(tracks);
  const encoders = fakeEncoders({ hold, header });
  const items = Object.fromEntries(Object.keys(tracks).map((file) => [file, { id: file, file, path: file }]));
  const events = [];
  const following = order.slice(1);
  const asked = [];
  const env = { clock, timers, library, encoders, items, events, following, asked, ffmpeg: '/the/ffmpeg', first: { item: items[order[0]], frame: 0 } };
  env.scheduler = createScheduler({
    clock, timers,
    ffmpegPath: () => env.ffmpeg,
    createDecoder: library.createDecoder,
    createEncoder: encoders.createEncoder,
    log: (level, msg) => events.push(['log', level, msg]),
    hooks: {
      // `order` names the files that follow; { file, frame } is one that is to begin in its middle.
      next: (item) => {
        asked.push({ after: item.id, atUs: clock.us });
        const follows = following.shift();
        if (follows === undefined) { return null; }
        return typeof follows === 'string' ? { item: items[follows] } : { item: items[follows.file], frame: follows.frame };
      },
      started: (item, at) => events.push(['started', item.id, at]),
      finished: (item, how) => events.push(['finished', item.id, how]),
      failed: (item, err) => events.push(['failed', item.id, err.message]),
      ended: (why) => events.push(['ended', why.error?.message ?? null]),
      ...hooks,
    },
  });
  env.happened = (kind) => events.filter(([k]) => k === kind);
  /** What the log has at `level` that matches `pattern`. */
  env.logged = (level, pattern) => events.filter(([kind, at, msg]) => kind === 'log' && at === level && pattern.test(msg)).map(([, , msg]) => msg);
  return env;
}

/** The frames a speaker was sent, by the number of the first frame of each chunk. */
const framesOf = (speaker) => speaker.audio.map((chunk) => readFrame(chunk.data).index);
/** How many frames it was sent in all. */
const totalFrames = (speaker, bytesPerFrame = 4) => speaker.audio.reduce((n, chunk) => n + chunk.data.length / bytesPerFrame, 0);

/** Let exactly `ms` of time pass, a tick at a time. */
async function run(env, ms, step = 20) {
  for (let left = ms; left > 0; left -= step) {
    env.clock.advanceMs(Math.min(step, left));
    env.scheduler.tick();
    await settle(2);
  }
}

/**
 * The audio a speaker was sent is one unbroken run of frames in time: each
 * chunk starts where the one before it ended. To the microsecond, that is:
 * every time stamp is rounded from a count of frames, so two neighbours can be
 * one apart from what the frames between them come to.
 */
function assertContinuous(speaker, bytesPerFrame = 4) {
  for (let i = 1; i < speaker.audio.length; i++) {
    const before = speaker.audio[i - 1];
    const frames = before.data.length / bytesPerFrame;
    const off = speaker.audio[i].ts - before.ts - us(frames);
    assert.ok(Math.abs(off) <= 1, `chunk ${i} does not follow chunk ${i - 1} in time: ${off} us off`);
  }
}

const ONE = { '/a': { frames: 10 * SECOND, marker: 1 } };

describe('multiroom scheduler: the numbers', () => {
  test('each is a decision: a change to one of them shows here', () => {
    // How far ahead, and how much at once (plan, section 4.5, and the notes on PR 5).
    assert.deepEqual(
      { HORIZON_MS, COMMIT_MS, MIN_LEAD_MS, SAFETY_LEAD_MS, LATE_MARGIN_MS, MAX_LEAD_MS, LANE_START_MS, BURST_MS, FILL_SPEED },
      { HORIZON_MS: 30_000, COMMIT_MS: 5000, MIN_LEAD_MS: 250, SAFETY_LEAD_MS: 150, LATE_MARGIN_MS: 50, MAX_LEAD_MS: 10_000, LANE_START_MS: 400, BURST_MS: 2000, FILL_SPEED: 4 },
    );
    // What one tick may cost, and when a socket counts as backed up.
    assert.deepEqual({ TICK_MS, SEND_BUDGET_US, SOCKET_HIGH_WATER_BYTES }, { TICK_MS: 20, SEND_BUDGET_US: 2000, SOCKET_HIGH_WATER_BYTES: 256 * 1024 });
    // How long ffmpeg is waited for, and how often something may fail.
    assert.deepEqual({ PREPARE_TIMEOUT_MS, STALL_MS, START_STALL_MS, MAX_FAILED_IN_A_ROW }, { PREPARE_TIMEOUT_MS: 2500, STALL_MS: 15_000, START_STALL_MS: 60_000, MAX_FAILED_IN_A_ROW: 3 });
    // A speaker that is caught up is sent audio from its lead ahead, which has to be more than what "too late" asks for.
    assert.ok(SAFETY_LEAD_MS > LATE_MARGIN_MS);
  });
});

describe('multiroom scheduler: a start', { timeout: 60_000 }, () => {
  test('it prepares, then pins: the first chunk is stamped the lead ahead and the rest by counting frames', async () => {
    const env = setup({ tracks: ONE, order: ['/a'] });
    const speaker = fakeSpeaker('kitchen');
    env.scheduler.add(speaker);
    env.scheduler.start(env.first);
    assert.equal(env.scheduler.phase, 'preparing');
    assert.equal(env.scheduler.originUs, null);
    assert.deepEqual(speaker.log, [], 'nothing is said before there is audio to send');
    await settle();

    assert.equal(env.scheduler.phase, 'playing');
    const origin = env.scheduler.originUs;
    assert.equal(origin, env.clock.us + LEAD_US);
    assert.deepEqual(speaker.kinds(), ['start']);
    assert.deepEqual(speaker.log[0], ['start', { codec: 'pcm', sample_rate: 44100, channels: 2, bit_depth: 16 }], 'stream/start comes before the first chunk');
    assert.deepEqual(speaker.log[1], ['audio', origin]);

    await run(env, 200);
    assert.ok(speaker.audio.length >= 40);
    speaker.audio.forEach((chunk, k) => {
      assert.equal(chunk.ts, origin + us(k * PCM_CHUNK), `chunk ${k}`);
      assert.deepEqual(readFrame(chunk.data), { marker: 1, index: k * PCM_CHUNK }, `chunk ${k} holds the track from frame ${k * PCM_CHUNK}`);
    });
    assert.deepEqual(env.library.opened.map((d) => [d.file, d.startFrame]), [['/a', 0]]);
    assert.deepEqual(env.happened('started'), [], 'its time has not come yet');
    await run(env, 100);
    assert.deepEqual(env.happened('started'), [['started', '/a', { atUs: origin, frame: 0 }]]);
    // Its buffer goes on filling as it plays: a moment later the whole ten-second track has gone out.
    await run(env, 2000);
    assert.equal(speaker.audio.length, 200);
    assertContinuous(speaker);
  });

  test('from the middle of a track: the decoder starts there, and so does the audio', async () => {
    const env = setup({ tracks: ONE, order: ['/a'] });
    const speaker = fakeSpeaker('kitchen');
    env.scheduler.add(speaker);
    env.scheduler.start({ item: env.items['/a'], frame: 3 * SECOND + 7 });
    await settle();
    assert.deepEqual(env.library.opened.map((d) => d.startFrame), [3 * SECOND + 7]);
    assert.deepEqual(readFrame(speaker.audio[0].data), { marker: 1, index: 3 * SECOND + 7 });
    assert.deepEqual(env.scheduler.position(), { item: env.items['/a'], frame: 3 * SECOND + 7 });
    await run(env, 1250);   // a second into it
    assert.equal(env.scheduler.position().frame, 3 * SECOND + 7 + SECOND);
    assert.deepEqual(env.happened('started'), [['started', '/a', { atUs: env.scheduler.originUs, frame: 3 * SECOND + 7 }]], 'the group is told where in the track it began');
  });

  test('the group\'s lead is the longest any of its speakers needs, within a limit', async () => {
    const env = setup({ tracks: ONE, order: ['/a'] });
    const quick = fakeSpeaker('quick');
    const slow = fakeSpeaker('slow', { state: { requiredLeadTimeMs: 800, minBufferMs: 300, outputDelayMs: 200 } });
    env.scheduler.add(quick);
    env.scheduler.add(slow);
    env.scheduler.start(env.first);
    await settle();
    assert.equal(env.scheduler.originUs, env.clock.us + (1000 + SAFETY_LEAD_MS) * 1000);
    assert.equal(quick.audio[0].ts, env.scheduler.originUs, 'everyone starts on the same instant');
    assert.equal(slow.audio[0].ts, env.scheduler.originUs);

    // What a speaker asks for: its lead time or the buffer it wants, whichever
    // is more, and its output delay on top (it plays everything that much sooner).
    const player = (state) => ({ state: { requiredLeadTimeMs: 0, minBufferMs: 0, outputDelayMs: 0, ...state } });
    assert.equal(leadUs(player({})), SAFETY_LEAD_MS * 1000);
    assert.equal(leadUs(player({ minBufferMs: 1000, outputDelayMs: 500 })), (1500 + SAFETY_LEAD_MS) * 1000);
    assert.equal(leadUs(player({ requiredLeadTimeMs: 2000, minBufferMs: 1000, outputDelayMs: 500 })), (2500 + SAFETY_LEAD_MS) * 1000);
    assert.equal(leadUs(player({ requiredLeadTimeMs: 3600000 })), (MAX_LEAD_MS + SAFETY_LEAD_MS) * 1000, 'one speaker cannot hold a start back for an hour');
    // The floor under it, for a speaker with nothing buffered: the lead time is a wish, the rest is not.
    assert.equal(needUs(player({})), 0);
    assert.equal(needUs(player({ requiredLeadTimeMs: 2000, minBufferMs: 1000, outputDelayMs: 500 })), 1500 * 1000);
    assert.equal(MAX_LEAD_MS, 10_000);
    assert.equal(needUs(player({ minBufferMs: 6000, outputDelayMs: 6000 })), MAX_LEAD_MS * 1000, 'the same limit: twelve seconds asked for, ten given');
  });

  test('with nobody listening it plays all the same: the timeline runs, and a speaker can join it', async () => {
    const env = setup({ tracks: ONE, order: ['/a'] });
    env.scheduler.start(env.first);
    await settle();
    assert.equal(env.scheduler.phase, 'playing');
    await run(env, 1250);
    assert.equal(env.scheduler.position().frame, SECOND);
    assert.deepEqual(env.happened('started').map(([, id]) => id), ['/a']);
  });

  test('no ffmpeg on the server: start says so, and nothing is begun', () => {
    const env = setup({ tracks: ONE, order: ['/a'] });
    const scheduler = createScheduler({ clock: env.clock, timers: env.timers, ffmpegPath: () => null, hooks: {} });
    assert.throws(() => scheduler.start(env.first), /ffmpeg is not available/);
    assert.equal(scheduler.phase, 'idle');
  });

  test('a speaker that is added while a start still waits begins with the program, like the others', async () => {
    const env = setup({ tracks: ONE, order: ['/a'], hold: true });
    const flac = fakeSpeaker('flac', { formats: [FLAC] });
    env.scheduler.add(flac);
    env.scheduler.start(env.first);
    await settle();
    assert.equal(env.scheduler.phase, 'preparing', 'the FLAC encoder has given nothing yet');
    assert.equal(env.scheduler.snapshot().decodedTo, 3 * SECOND, 'three seconds are decoded while it waits, and no more');
    const late = fakeSpeaker('late');
    env.scheduler.add(late);
    await settle();
    assert.equal(env.scheduler.phase, 'preparing');
    env.encoders.made[0].release();
    await settle();
    assert.equal(env.scheduler.phase, 'playing');
    for (const speaker of [flac, late]) {
      assert.equal(speaker.audio[0].ts, env.scheduler.originUs, `${speaker.id} starts on the origin`);
      assert.deepEqual(readFrame(speaker.audio[0].data), { marker: 1, index: 0 }, `${speaker.id} starts with the first frame`);
    }
  });

  test('a decoder that has given nothing yet holds the start, also when nobody is left to wait for', async () => {
    const env = setup({ tracks: ONE, order: ['/a'] });
    env.library.held = true;   // its ffmpeg is slow to start
    const speaker = fakeSpeaker('kitchen');
    env.scheduler.add(speaker);
    env.scheduler.start(env.first);
    await settle();
    assert.equal(env.scheduler.phase, 'preparing');
    env.scheduler.remove(speaker);
    assert.equal(env.scheduler.phase, 'preparing', 'a timeline pinned now would have run past the first seconds by the time they are decoded');
    env.clock.advanceMs(700);
    env.library.release();
    await settle();
    assert.equal(env.scheduler.phase, 'playing');
    assert.equal(env.scheduler.originUs, env.clock.us + LEAD_US, 'pinned when the audio came');
    assert.deepEqual(speaker.log, []);
  });

  test('a seek right behind a start: nothing the first decoder was still reading gets onto the new timeline', async () => {
    const TWO = { '/a': { frames: 60 * SECOND, marker: 1 }, '/b': { frames: 20 * SECOND, marker: 2 } };
    // The first decoder answers with audio after the seek: it is not wanted any more.
    const quick = setup({ tracks: TWO, order: ['/a', '/b'] });
    // And one that answers only after it has been stopped, which a stopped decoder does with null.
    const slow = setup({ tracks: TWO, order: ['/a', '/b'] });
    slow.library.held = true;
    for (const env of [quick, slow]) {
      const speaker = fakeSpeaker('kitchen');
      env.scheduler.add(speaker);
      env.scheduler.start(env.first);
      env.scheduler.jump({ item: env.items['/b'], frame: 0 });
      await settle();
      env.library.release();
      await settle();
      assert.equal(env.scheduler.phase, 'playing');
      assert.equal(speaker.audio[0].ts, env.scheduler.originUs);
      assert.deepEqual(readFrame(speaker.audio[0].data), { marker: 2, index: 0 }, 'the new timeline begins with the track that was asked for');
      await run(env, 500);
      assert.ok(speaker.audio.every((chunk) => readFrame(chunk.data).marker === 2));
      assertContinuous(speaker);
      assert.deepEqual(env.asked, [], 'and the queue is not asked what follows a track that has only just begun');
      assert.deepEqual(env.library.opened.map((d) => [d.file, d.stopped]), [['/a', true], ['/b', false]]);
      assert.deepEqual(env.happened('failed'), []);
    }
  });
});

describe('multiroom scheduler: what a speaker may be sent', { timeout: 60_000 }, () => {
  test('never more than its buffer holds, a chunk counting until it has played there', async () => {
    const env = setup({ tracks: ONE, order: ['/a'] });
    // Room for three chunks and a bit.
    const speaker = fakeSpeaker('small', { capacity: 3 * PCM_CHUNK_BYTES + 100 });
    env.scheduler.add(speaker);
    env.scheduler.start(env.first);
    await settle();
    const origin = env.scheduler.originUs;
    await run(env, 100);
    assert.equal(speaker.audio.length, 3);
    assert.equal(env.scheduler.snapshot().streams[0].bufferedBytes, 3 * PCM_CHUNK_BYTES);

    // Until the first chunk has finished playing, at 50 ms past the origin, nothing more fits.
    env.clock.us = origin + 49_000;
    env.scheduler.tick();
    assert.equal(speaker.audio.length, 3);
    env.clock.us = origin + 50_000;
    env.scheduler.tick();
    assert.equal(speaker.audio.length, 4);
    assert.equal(speaker.audio[3].ts, origin + us(3 * PCM_CHUNK));
    assertContinuous(speaker);
  });

  test('a speaker\'s output delay moves when its chunks count as played', async () => {
    const env = setup({ tracks: ONE, order: ['/a'] });
    const speaker = fakeSpeaker('delayed', { capacity: 3 * PCM_CHUNK_BYTES, state: { outputDelayMs: 40 } });
    env.scheduler.add(speaker);
    env.scheduler.start(env.first);
    await settle();
    const origin = env.scheduler.originUs;
    await run(env, 60);
    assert.equal(speaker.audio.length, 3);
    // It plays each chunk 40 ms before the stamp, so the first is done 10 ms after the origin.
    env.clock.us = origin + 9_000;
    env.scheduler.tick();
    assert.equal(speaker.audio.length, 3);
    env.clock.us = origin + 10_000;
    env.scheduler.tick();
    assert.equal(speaker.audio.length, 4);
  });

  test('a new output delay moves when every chunk counts as played, also one that had been counted out', async () => {
    const env = setup({ tracks: ONE, order: ['/a'] });
    const speaker = fakeSpeaker('delayed', { capacity: 3 * PCM_CHUNK_BYTES, state: { outputDelayMs: 40 } });
    env.scheduler.add(speaker);
    env.scheduler.start(env.first);
    await settle();
    const origin = env.scheduler.originUs;
    const at = (ms) => {
      env.clock.us = origin + ms * 1000;
      env.scheduler.tick();
      return speaker.audio.length;
    };
    assert.equal(at(10), 4, 'the first chunk has played, 40 ms before its stamp: a fourth fits');
    // With no delay the first chunk is still playing until 50 ms, so the buffer
    // is over full, and it stays full until the second has played, at 100 ms.
    speaker.playerState.outputDelayMs = 0;
    assert.equal(at(12), 4);
    assert.equal(env.scheduler.snapshot().streams[0].bufferedBytes, 4 * PCM_CHUNK_BYTES, 'the first chunk counts again: with no delay it is still playing');
    assert.equal(at(60), 4, 'under the old delay the second chunk would have counted as played here');
    assert.equal(at(99), 4);
    assert.equal(at(100), 5);
    assert.equal(env.scheduler.snapshot().streams[0].bufferedBytes, 3 * PCM_CHUNK_BYTES);
  });

  test('a burst at first, then at four times the speed it plays, and never more than 30 s ahead', async () => {
    const env = setup({ tracks: { '/long': { frames: 300 * SECOND, marker: 5 } }, order: ['/long'] });
    const speaker = fakeSpeaker('kitchen');
    env.scheduler.add(speaker);
    env.scheduler.start(env.first);
    await settle();
    const origin = env.scheduler.originUs;
    const last = () => speaker.audio.at(-1).ts;
    // How far ahead of now the newest chunk it was sent begins, in ms.
    const ahead = () => (last() - env.clock.us) / 1000;
    // What it may have been sent by now: its lead, the burst, and three more seconds of audio for every second since.
    const reach = (ms) => SAFETY_LEAD_MS + BURST_MS + ms * (FILL_SPEED - 1);
    // With no time passing at all: ticks only let the decoder catch up with what may be sent.
    const still = async () => {
      for (let i = 0; i < 4; i++) {
        env.scheduler.tick();
        await settle();
      }
    };
    await still();
    // At the start: what begins within its own lead and the burst from now. (Its first chunk is the group's lead ahead.)
    const atOnce = Math.floor((SAFETY_LEAD_MS + BURST_MS - MIN_LEAD_MS) / 50) + 1;
    assert.equal(speaker.audio.length, atOnce);
    for (const ms of [400, 3400]) {
      await run(env, ms === 400 ? 400 : 3000, 100);
      assert.ok(ahead() <= reach(ms), `${ahead()} ms ahead after ${ms} ms`);
      assert.ok(ahead() > reach(ms) - 100, `${ahead()} ms ahead after ${ms} ms`);
    }
    // Decoding does not wait for the sending: a speaker that joins late, and a format nobody had yet, need what is ahead.
    const decoded = env.scheduler.snapshot().decodedTo;
    assert.ok(decoded <= (HORIZON_MS / 1000 + 4) * SECOND && decoded >= (HORIZON_MS / 1000 + 2) * SECOND, `${decoded / SECOND} s were decoded`);

    await run(env, 8000, 100);
    assert.ok(ahead() <= HORIZON_MS, 'never more than thirty seconds ahead');
    assert.ok(ahead() > HORIZON_MS - 1000, `and by now it is kept there: ${ahead()} ms`);
    await run(env, 5000, 100);
    assert.ok(ahead() <= HORIZON_MS && ahead() > HORIZON_MS - 1000);
    assert.ok(last() - origin > 44 * 1e6, 'it goes on as time passes');
    assertContinuous(speaker);
    // What has played is let go: the PCM held is about the horizon, not the whole track, and so are the chunks made of it.
    assert.ok(env.scheduler.snapshot().pcmBytes <= (HORIZON_MS / 1000 + 1) * SECOND * 4);
    const lane = env.scheduler.snapshot().lanes[0];
    assert.ok(lane.made > 900, `${lane.made} chunks were made`);
    assert.ok(lane.chunks <= (HORIZON_MS + 1000) / 50, `${lane.chunks} of them are still held`);

    // A seek starts over: a burst again, not thirty seconds that the next seek would throw away.
    env.scheduler.jump({ item: env.items['/long'], frame: 100 * SECOND });
    await settle();
    await still();
    const cleared = speaker.log.findLastIndex(([kind]) => kind === 'clear');
    assert.equal(speaker.log.slice(cleared + 1).filter(([kind]) => kind === 'audio').length, atOnce);
  });

  test('one tick sends for 2 ms, a chunk to each in turn, and whoever it did not reach goes first the next time', async () => {
    const env = setup({ tracks: ONE, order: ['/a'] });
    const speakers = ['a', 'b', 'c'].map((id) => fakeSpeaker(id, { onAudio: () => { env.clock.us += 250; } }));
    for (const speaker of speakers) { env.scheduler.add(speaker); }
    env.scheduler.start(env.first);
    await settle();
    // The tick at the pin: 2 ms at 250 us a chunk is eight chunks, dealt round
    // the three. Nobody waits for another's buffer to fill.
    assert.equal(SEND_BUDGET_US / 250, 8);
    assert.deepEqual(speakers.map((s) => s.audio.length), [3, 3, 2]);
    assert.deepEqual(speakers.map((s) => s.audio[0].ts), Array(3).fill(env.scheduler.originUs), 'each got the first chunk in the first tick');
    env.scheduler.tick();   // c first: the last tick ran out before its third
    assert.deepEqual(speakers.map((s) => s.audio.length), [6, 5, 5]);
    env.scheduler.tick();   // then b
    assert.deepEqual(speakers.map((s) => s.audio.length), [8, 8, 8]);
    for (const speaker of speakers) { assertContinuous(speaker); }
    assert.ok(env.scheduler.snapshot().slowestTickUs <= SEND_BUDGET_US + 250);
  });

  test('a speaker whose socket is backed up is left alone until it has drained', async () => {
    const env = setup({ tracks: ONE, order: ['/a'] });
    const speaker = fakeSpeaker('far away');
    speaker.backlog = SOCKET_HIGH_WATER_BYTES + 1;
    env.scheduler.add(speaker);
    env.scheduler.start(env.first);
    await settle();
    await run(env, 100);
    assert.deepEqual(speaker.log, [], 'not even told that a stream begins: that waits for its first chunk');
    speaker.backlog = SOCKET_HIGH_WATER_BYTES;
    env.scheduler.tick();
    assert.deepEqual(speaker.kinds(), ['start']);
    assert.equal(speaker.audio[0].ts, env.scheduler.originUs, 'it drained in time to start with the others');
  });

  test('one that is backed up for longer than its lead starts further on, with audio it can still play in time', async () => {
    const env = setup({ tracks: ONE, order: ['/a'] });
    const speaker = fakeSpeaker('far away', { state: { minBufferMs: 100 } });
    const other = fakeSpeaker('near');
    speaker.backlog = SOCKET_HIGH_WATER_BYTES + 1;
    env.scheduler.add(speaker);
    env.scheduler.add(other);
    env.scheduler.start(env.first);
    await settle();
    const origin = env.scheduler.originUs;
    await run(env, 1000);
    assert.deepEqual(speaker.log, []);
    speaker.backlog = 0;
    env.scheduler.tick();
    // Not the chunk that is playing now, nor one less than its buffer ahead: its whole lead ahead.
    const first = speaker.audio[0];
    assert.ok(first.ts >= env.clock.us + (100 + SAFETY_LEAD_MS) * 1000, `its first chunk is ${(first.ts - env.clock.us) / 1000} ms ahead`);
    assert.ok(first.ts < env.clock.us + (100 + SAFETY_LEAD_MS + 50) * 1000);
    assert.equal(first.ts, origin + us(readFrame(first.data).index), 'on the timeline, like everyone else');
    assert.equal(env.scheduler.snapshot().underruns, 1);
    assert.equal(other.audio[0].ts, origin);
    assertContinuous(speaker);
  });

  test('"too late" is only for a speaker that has nothing: one that holds audio is sent what follows it, however soon that is due', async () => {
    const env = setup({ tracks: ONE, order: ['/a'] });
    // It would like a second in hand, and its buffer holds half a second: every chunk it gets is due sooner than it would like.
    const speaker = fakeSpeaker('small', { capacity: 10 * PCM_CHUNK_BYTES, state: { minBufferMs: 1000 } });
    env.scheduler.add(speaker);
    env.scheduler.start(env.first);
    await settle();
    assert.equal(env.scheduler.originUs, env.clock.us + (1000 + SAFETY_LEAD_MS) * 1000);
    assert.equal(speaker.audio.length, 10, 'its buffer is full');
    await run(env, 3000);
    assert.ok(speaker.audio.length >= 40, `it was sent ${speaker.audio.length} chunks`);
    assertContinuous(speaker);
    assert.equal(env.scheduler.snapshot().underruns, 0, 'and none of that was counted as falling behind');
  });

  test('a speaker that has stopped being ready is sent nothing more, also before the scheduler is told so', async () => {
    const env = setup({ tracks: ONE, order: ['/a'] });
    const speaker = fakeSpeaker('tv', { capacity: 3 * PCM_CHUNK_BYTES });
    env.scheduler.add(speaker);
    env.scheduler.start(env.first);
    await settle();
    assert.equal(speaker.audio.length, 3);
    speaker.isReady = false;   // it is in use by something else now
    await run(env, 500);
    assert.equal(speaker.audio.length, 3, 'though its buffer has room again');
    speaker.isReady = true;
    await run(env, 40);
    assert.ok(speaker.audio.length > 3);
  });
  test('which format: the one it prefers now, else the first it listed that this server can make', () => {
    const opus = { codec: 'opus', sampleRate: 48000, channels: 2, bitDepth: null };
    const hiRes = { codec: 'flac', sampleRate: 96000, channels: 2, bitDepth: 24 };
    const player = (formats, format = null) => ({ support: { formats }, state: { format } });
    assert.deepEqual(pickFormat(player([opus, hiRes, FLAC, PCM])), FLAC);
    assert.deepEqual(pickFormat(player([opus, hiRes, FLAC, PCM], PCM)), PCM);
    assert.deepEqual(pickFormat(player([opus, FLAC, PCM], opus)), FLAC, 'a preference this server cannot make is no preference');
    assert.equal(pickFormat(player([opus, hiRes])), null);
    // The same thing at the master's rate, when it listed that as well: nothing has to be resampled.
    const flac48 = { codec: 'flac', sampleRate: 48000, channels: 2, bitDepth: 16 };
    assert.deepEqual(pickFormat(player([flac48, PCM, FLAC])), FLAC);
    assert.deepEqual(pickFormat(player([flac48, PCM])), flac48, 'another codec at the master\'s rate is not the same thing');
    assert.deepEqual(pickFormat(player([flac48, { ...FLAC, bitDepth: 24 }])), flac48, 'nor is another bit depth');
    assert.deepEqual(pickFormat(player([flac48, FLAC], flac48)), flac48, 'and what it prefers now is what it gets');
  });
});

describe('multiroom scheduler: more than one format, and joining late', { timeout: 60_000 }, () => {
  test('FLAC: the pin waits for its header and first frame, and stream/start carries the header', async () => {
    const env = setup({ tracks: ONE, order: ['/a'], hold: true });
    const pcm = fakeSpeaker('pcm');
    const flac = fakeSpeaker('flac', { formats: [FLAC, PCM] });
    env.scheduler.add(pcm);
    env.scheduler.add(flac);
    env.scheduler.start(env.first);
    await settle();
    assert.equal(env.scheduler.phase, 'preparing', 'the FLAC encoder has given nothing yet');
    assert.deepEqual(pcm.log, []);
    env.clock.advanceMs(120);
    env.encoders.made[0].release();
    await settle();
    assert.equal(env.scheduler.phase, 'playing');
    assert.equal(env.scheduler.originUs, env.clock.us + LEAD_US, 'the lead is counted from the pin, not from the request');
    assert.deepEqual(flac.log[0], ['start', { codec: 'flac', sample_rate: 44100, channels: 2, bit_depth: 16, codec_header: Buffer.from('header of flac/44100/2/16', 'latin1').toString('base64') }]);
    assert.equal(pcm.log[0][1].codec_header, undefined);
    await run(env, 100);
    // Both start on the origin, each in its own chunks.
    assert.equal(pcm.audio[0].ts, env.scheduler.originUs);
    assert.equal(flac.audio[0].ts, env.scheduler.originUs);
    assert.equal(flac.audio[1].ts, env.scheduler.originUs + us(4096));
    assert.equal(flac.audio[0].data.length, 4096 * 4);
    assert.deepEqual(readFrame(flac.audio[1].data), { marker: 1, index: 4096 });
    assert.deepEqual(env.scheduler.snapshot().lanes.map((lane) => lane.format).sort(), ['flac/44100/2/16', 'pcm/44100/2/16']);
  });

  test('a track short enough to be decoded whole while the start is prepared: the pin still waits for every format\'s first chunk', async () => {
    // Two seconds are decoded, handed to the encoder and declared over before
    // ffmpeg has made its first frame of them. That is not an encoder with
    // nothing to give: its frames are on their way. (A start that went ahead
    // here had the FLAC speaker join as a late one does, a block or more into
    // the track. Seen after a skip to a short last track, on a macOS runner
    // under Bun.)
    const frames = 2 * SECOND + 1000;
    const env = setup({ tracks: { '/short': { frames, marker: 7 } }, order: ['/short'], hold: true });
    const pcm = fakeSpeaker('pcm');
    const flac = fakeSpeaker('flac', { formats: [FLAC] });
    env.scheduler.add(pcm);
    env.scheduler.add(flac);
    env.scheduler.start(env.first);
    await settle();
    const encoder = env.encoders.made[0];
    assert.deepEqual([encoder.frames, encoder.state], [frames, 'ending'], 'the encoder has the whole track and was told that it is over');
    assert.equal(env.scheduler.phase, 'preparing', 'it has given nothing yet, and the start waits for it');
    assert.deepEqual(pcm.log, [], 'so nobody has been told anything');
    env.clock.advanceMs(40);
    encoder.release();
    await settle();
    assert.equal(env.scheduler.phase, 'playing');
    assert.equal(env.scheduler.originUs, env.clock.us + LEAD_US, 'the lead is counted from the moment the last format had its first chunk');
    await run(env, 100);
    assert.equal(pcm.audio[0].ts, env.scheduler.originUs);
    assert.equal(flac.audio[0].ts, env.scheduler.originUs, 'both start on the same instant');
    assert.deepEqual(readFrame(flac.audio[0].data), { marker: 7, index: 0 }, 'and the FLAC speaker has the track from its first frame');
    // And to its last: the short block the encoder gives up at the end.
    await run(env, 2500);
    assert.deepEqual([totalFrames(pcm), totalFrames(flac)], [frames, frames]);
    assertContinuous(flac);
    assert.deepEqual(env.happened('ended'), [['ended', null]]);
  });

  test('with nothing to play at all there is no first chunk to wait for: the end comes without the time limit', async () => {
    // A seek to the very end of the last track: the encoder is told that the audio is over without having been given any.
    const env = setup({ tracks: ONE, order: ['/a'], hold: true });
    const flac = fakeSpeaker('flac', { formats: [FLAC] });
    env.scheduler.add(flac);
    env.scheduler.start({ item: env.items['/a'], frame: 10 * SECOND });
    await settle();
    assert.equal(env.encoders.made[0].frames, 0);
    assert.equal(env.scheduler.phase, 'playing', 'pinned: a chunk that will never come is not waited for');
    assert.equal(env.timers.timeouts.size, 0, 'and the time limit is not left running');
    await run(env, MIN_LEAD_MS + 20);
    assert.equal(env.scheduler.phase, 'idle');
    assert.deepEqual(env.happened('ended'), [['ended', null]]);
    assert.deepEqual(flac.log, [], 'the speaker was told nothing: there was nothing to send it');
  });

  test('an encoder that is slow to start does not hold the others for ever: after a while the start goes ahead', async () => {
    const env = setup({ tracks: ONE, order: ['/a'], hold: true });
    const pcm = fakeSpeaker('pcm');
    const flac = fakeSpeaker('flac', { formats: [FLAC] });
    env.scheduler.add(pcm);
    env.scheduler.add(flac);
    env.scheduler.start(env.first);
    await settle();
    assert.equal(env.scheduler.phase, 'preparing');
    env.clock.advanceMs(PREPARE_TIMEOUT_MS);
    assert.equal(env.timers.fire(PREPARE_TIMEOUT_MS), 1);
    assert.equal(env.scheduler.phase, 'playing');
    await run(env, 100);
    assert.ok(pcm.audio.length > 0);
    assert.deepEqual(flac.log, [], 'the slow one has been told nothing yet');

    // When its encoder comes to life it starts like a late speaker: from far enough ahead.
    await run(env, 1000);
    env.encoders.made[0].release();
    await run(env, 100);
    assert.deepEqual(flac.kinds(), ['start']);
    assert.ok(flac.audio[0].ts >= env.clock.us - 100_000 + SAFETY_LEAD_MS * 1000, 'its first chunk was still ahead when it was sent');
    // On the same timeline as the one that started in time: its first frame is the one that belongs at that instant.
    const first = readFrame(flac.audio[0].data);
    assert.equal(first.marker, 1);
    assert.ok(first.index > SECOND, 'not the start of the track: that has played');
    assert.equal(flac.audio[0].ts, env.scheduler.originUs + us(first.index));
    assertContinuous(flac);
  });

  test('a start that waits for an encoder goes ahead at once when nobody needs that encoder any more', async () => {
    // The speaker that needed it is taken out of the group; it stops being ready; its encoder is given up on.
    const cases = {
      removed: (env, flac) => env.scheduler.remove(flac),
      'not ready': (env, flac) => {
        flac.isReady = false;
        env.scheduler.changed(flac);
      },
      'given up on': async (env) => {
        for (let i = 0; i < 4; i++) {
          env.encoders.made.at(-1).fail(new Error('exit code 1'));
          await settle();
        }
      },
    };
    for (const [what, happens] of Object.entries(cases)) {
      const env = setup({ tracks: ONE, order: ['/a'], hold: true });
      const pcm = fakeSpeaker('pcm');
      const flac = fakeSpeaker('flac', { formats: [FLAC] });
      env.scheduler.add(pcm);
      env.scheduler.add(flac);
      env.scheduler.start(env.first);
      await settle();
      assert.equal(env.scheduler.phase, 'preparing', what);
      await happens(env, flac);
      assert.equal(env.scheduler.phase, 'playing', `${what}: it does not wait for the time limit`);
      await settle();
      assert.equal(env.timers.timeouts.size, 0, `${what}: and the time limit is not left running`);
      assert.equal(pcm.audio[0].ts, env.scheduler.originUs);
      assert.deepEqual(flac.log, [], `${what}: the one that got no audio was told nothing`);
      assert.equal(env.scheduler.snapshot().lanes.length, 1);
    }
  });

  test('speakers of one format share a lane, and it stays when one of them goes', async () => {
    const env = setup({ tracks: { '/a': { frames: 60 * SECOND, marker: 1 } }, order: ['/a'] });
    const one = fakeSpeaker('one', { formats: [FLAC] });
    const two = fakeSpeaker('two', { formats: [FLAC] });
    env.scheduler.add(one);
    env.scheduler.add(two);
    env.scheduler.start(env.first);
    await settle();
    await run(env, 500);
    assert.equal(env.encoders.made.length, 1, 'one encoder for the two of them');
    assert.deepEqual(one.audio.map((chunk) => chunk.ts), two.audio.map((chunk) => chunk.ts));
    env.scheduler.remove(one);
    assert.deepEqual(one.kinds(), ['start', 'end']);
    assert.equal(env.encoders.made[0].state, 'open', 'the other one still needs it');
    assert.deepEqual(env.scheduler.snapshot().lanes.map((lane) => lane.format), ['flac/44100/2/16']);
    const sent = two.audio.length;
    await run(env, 40_000, 100);
    assert.ok(two.audio.length > sent + 300, 'and goes on getting what it makes');
    assertContinuous(two);
    assert.deepEqual(two.kinds(), ['start']);
    env.scheduler.remove(two);
    assert.equal(env.encoders.made[0].state, 'stopped', 'with the last of them gone it is stopped');
    assert.deepEqual(env.scheduler.snapshot().lanes, []);
  });

  test('a speaker that joins late gets only what is still ahead, and the same audio as the others for the same instant', async () => {
    const env = setup({ tracks: ONE, order: ['/a'] });
    const early = fakeSpeaker('early');
    env.scheduler.add(early);
    env.scheduler.start(env.first);
    await settle();
    await run(env, 2000);

    const late = fakeSpeaker('late', { state: { minBufferMs: 200 } });
    env.scheduler.add(late);
    const joinedAt = env.clock.us;
    assert.deepEqual(late.log, [], 'nothing is sent from inside add(): the next tick does it');
    await run(env, 60);
    assert.deepEqual(late.kinds(), ['start']);
    assert.ok(late.audio.length > 0);
    assert.ok(late.audio[0].ts >= joinedAt + (200 + SAFETY_LEAD_MS) * 1000, 'its first chunk is its own lead ahead of the moment it joined');
    assert.ok(late.audio[0].ts < joinedAt + (200 + SAFETY_LEAD_MS + 50) * 1000, 'and no further than the next chunk');
    for (const chunk of late.audio) {
      const twin = early.audio.find((other) => other.ts === chunk.ts);
      assert.ok(twin !== undefined && twin.data.equals(chunk.data), 'the same bytes for the same time stamp');
    }
    assertContinuous(late);
  });

  test('a lane at 48 kHz is stamped by its own count of frames, and ends where the audio ends', async () => {
    const FLAC48 = { codec: 'flac', sampleRate: 48000, channels: 2, bitDepth: 16 };
    const env = setup({ tracks: { '/a': { frames: 2 * SECOND, marker: 1 } }, order: ['/a'] });
    const speaker = fakeSpeaker('hifi', { formats: [FLAC48] });
    const pcm = fakeSpeaker('pcm');
    env.scheduler.add(speaker);
    env.scheduler.add(pcm);
    env.scheduler.start(env.first);
    await settle();
    const origin = env.scheduler.originUs;
    await run(env, 1000);
    assert.equal(speaker.log[0][1].sample_rate, 48000, 'it listed nothing at the master\'s rate, so it gets what it listed');
    // Two seconds are 96,000 frames at 48 kHz: 23 blocks of 4096 and one of 1792.
    assert.equal(speaker.audio.length, 24);
    speaker.audio.forEach((chunk, k) => {
      assert.equal(chunk.ts, origin + Math.round(k * 4096 * 1e6 / 48000), `chunk ${k}`);
      assert.equal(chunk.data.length, (k < 23 ? 4096 : 1792) * 4);
    });
    assert.equal(speaker.audio[0].ts, pcm.audio[0].ts, 'both formats begin on the same instant');
    env.clock.us = origin + 2_000_000;
    env.scheduler.tick();
    assert.deepEqual(speaker.kinds(), ['start', 'end']);
  });

  test('a format nobody had yet gets a lane from the middle of the track, on the same timeline', async () => {
    const env = setup({ tracks: ONE, order: ['/a'] });
    const pcm = fakeSpeaker('pcm');
    env.scheduler.add(pcm);
    env.scheduler.start(env.first);
    await settle();
    const origin = env.scheduler.originUs;
    await run(env, 3000);

    const flac = fakeSpeaker('flac', { formats: [FLAC] });
    env.scheduler.add(flac);
    const joinedAt = env.clock.us;
    await run(env, 100);
    assert.deepEqual(flac.kinds(), ['start']);
    // Its lane begins its own lead ahead and a little more, for its ffmpeg to start in: to the frame.
    const ahead = flac.audio[0].ts - joinedAt;
    assert.ok(ahead >= (SAFETY_LEAD_MS + LANE_START_MS) * 1000, `its first chunk is ${ahead / 1000} ms ahead of the moment it joined`);
    assert.ok(ahead < (SAFETY_LEAD_MS + LANE_START_MS) * 1000 + 30, 'and not a frame further');
    // Its first frame is the frame of the track that belongs at that instant.
    const frame = readFrame(flac.audio[0].data).index;
    assert.equal(flac.audio[0].ts, origin + us(frame));
    assertContinuous(flac);
    assertContinuous(pcm);
  });
});

describe('multiroom scheduler: from one track to the next', { timeout: 60_000 }, () => {
  const TWO = { '/a': { frames: 8 * SECOND + 1234, marker: 1 }, '/b': { frames: 6 * SECOND, marker: 2 } };

  test('the next track follows with no gap, and the queue is asked for it only when this one is nearly over', async () => {
    const env = setup({ tracks: TWO, order: ['/a', '/b'] });
    const speaker = fakeSpeaker('kitchen');
    env.scheduler.add(speaker);
    env.scheduler.start(env.first);
    await settle();
    const origin = env.scheduler.originUs;
    const boundary = 8 * SECOND + 1234;

    await run(env, 2000);
    assert.deepEqual(env.asked, [], 'six seconds before the end the queue can still change');
    assert.deepEqual(env.scheduler.committed(), ['/a']);
    await run(env, 2000);
    assert.equal(env.asked.length, 1, 'asked once');
    assert.equal(env.asked[0].after, '/a');
    const before = (origin + us(boundary) - env.asked[0].atUs) / 1000;
    assert.ok(before <= COMMIT_MS && before > COMMIT_MS - 100, `it was asked ${before} ms before the end`);
    assert.deepEqual(env.scheduler.committed(), ['/a', '/b']);

    await run(env, 6000);
    assertContinuous(speaker);
    // The chunk that holds the boundary: the end of one track and the start of the other in one piece.
    const k = Math.floor(boundary / PCM_CHUNK);
    const across = speaker.audio[k].data;
    assert.deepEqual(readFrame(across, boundary - k * PCM_CHUNK - 1), { marker: 1, index: boundary - 1 });
    assert.deepEqual(readFrame(across, boundary - k * PCM_CHUNK), { marker: 2, index: 0 });
    assert.deepEqual(speaker.kinds(), ['start'], 'a track change sends nothing');

    assert.deepEqual(env.events.filter(([kind]) => kind === 'started' || kind === 'finished'), [
      ['started', '/a', { atUs: origin, frame: 0 }],
      ['finished', '/a', { completed: true, playedFrames: boundary }],
      ['started', '/b', { atUs: origin + us(boundary), frame: 0 }],
    ]);
    assert.deepEqual(env.scheduler.position(), { item: env.items['/b'], frame: Math.floor((env.clock.us - origin) * 44100 / 1e6) - boundary });
    assert.deepEqual(env.scheduler.committed(), ['/b'], 'the track that has played is not on the timeline any more');
  });

  test('at the very frame where one track ends the place is the start of the next, and a stop there finds the first one played out', async () => {
    const env = setup({ tracks: TWO, order: ['/a', '/b'] });
    const speaker = fakeSpeaker('kitchen');
    env.scheduler.add(speaker);
    env.scheduler.start(env.first);
    await settle();
    const origin = env.scheduler.originUs;
    const boundary = 8 * SECOND + 1234;
    await run(env, 8000);   // a quarter of a second before the first track ends
    assert.equal(env.scheduler.position().item, env.items['/a']);
    // No tick comes between here and the stop: the scheduler has to work out for itself what has passed.
    env.clock.us = origin + us(boundary) + 1;
    assert.deepEqual(env.scheduler.position(), { item: env.items['/b'], frame: 0 });
    assert.deepEqual(env.scheduler.stop(), { item: env.items['/b'], frame: 0 });
    assert.deepEqual(env.events.filter(([kind]) => kind === 'started' || kind === 'finished'), [
      ['started', '/a', { atUs: origin, frame: 0 }],
      ['finished', '/a', { completed: true, playedFrames: boundary }],
      ['started', '/b', { atUs: origin + us(boundary), frame: 0 }],
      ['finished', '/b', { completed: false, playedFrames: 0 }],
    ]);
  });

  test('what follows can begin in its middle: the queue says from which frame', async () => {
    const tracks = { '/a': { frames: 2 * SECOND, marker: 1 }, '/b': { frames: 10 * SECOND, marker: 2 }, '/c': { frames: 10 * SECOND, marker: 3 } };
    const env = setup({ tracks, order: ['/a', { file: '/b', frame: 9 * SECOND }] });
    const speaker = fakeSpeaker('kitchen');
    env.scheduler.add(speaker);
    env.scheduler.start(env.first);
    await settle();
    const origin = env.scheduler.originUs;
    await run(env, 1000);
    // And one that is queued when the program had run out of tracks.
    env.following.push({ file: '/c', frame: 9.5 * SECOND });
    env.scheduler.queueChanged();
    await run(env, 3000);
    assert.deepEqual(env.library.opened.map((d) => [d.file, d.startFrame]), [['/a', 0], ['/b', 9 * SECOND], ['/c', 9.5 * SECOND]]);
    assert.deepEqual(env.happened('started'), [
      ['started', '/a', { atUs: origin, frame: 0 }],
      ['started', '/b', { atUs: origin + us(2 * SECOND), frame: 9 * SECOND }],
      ['started', '/c', { atUs: origin + us(3 * SECOND), frame: 9.5 * SECOND }],
    ]);
    const firstOf = (marker) => readFrame(speaker.audio.find((chunk) => readFrame(chunk.data).marker === marker).data).index;
    assert.deepEqual([firstOf(1), firstOf(2), firstOf(3)], [0, 9 * SECOND, 9.5 * SECOND]);
    assert.equal(totalFrames(speaker), 3.5 * SECOND, 'two seconds, the last second of one and the last half second of another');
    assertContinuous(speaker);
    assert.deepEqual(env.happened('ended'), [['ended', null]]);
  });

  test('at the end of the queue the streams end when the last frame has played, not before', async () => {
    const env = setup({ tracks: { '/a': { frames: 2 * SECOND, marker: 1 } }, order: ['/a'] });
    const speaker = fakeSpeaker('kitchen', { formats: [FLAC] });
    env.scheduler.add(speaker);
    env.scheduler.start(env.first);
    await settle();
    const origin = env.scheduler.originUs;
    await run(env, 1000);
    // All of it has been sent, the last, shorter frame included: the encoder was told there is no more.
    const sent = speaker.audio.reduce((n, chunk) => n + chunk.data.length / 4, 0);
    assert.equal(sent, 2 * SECOND);
    assert.equal(env.encoders.made[0].state, 'ended');
    assert.deepEqual(speaker.kinds(), ['start']);

    env.clock.us = origin + us(2 * SECOND) - 1000;
    env.scheduler.tick();
    assert.equal(env.scheduler.phase, 'playing');
    env.clock.us = origin + us(2 * SECOND);
    env.scheduler.tick();
    assert.equal(env.scheduler.phase, 'idle');
    assert.deepEqual(speaker.kinds(), ['start', 'end']);
    assert.deepEqual(env.events.filter(([kind]) => kind !== 'log').map(([kind, id]) => [kind, id]), [['started', '/a'], ['finished', '/a'], ['ended', null]]);
    assert.equal(env.scheduler.originUs, null);
    assert.equal(env.scheduler.position(), null);
  });

  test('something queued before the end is reached follows without a gap, on a new encoder', async () => {
    const env = setup({ tracks: { '/a': { frames: 3 * SECOND, marker: 1 }, '/b': { frames: 2 * SECOND, marker: 2 } }, order: ['/a'] });
    const flac = fakeSpeaker('flac', { formats: [FLAC] });
    const pcm = fakeSpeaker('pcm');
    env.scheduler.add(flac);
    env.scheduler.add(pcm);
    env.scheduler.start(env.first);
    await settle();
    const origin = env.scheduler.originUs;
    await run(env, 1000);
    assert.deepEqual(env.asked.map((ask) => ask.after), ['/a'], 'the queue was asked, and had nothing');
    assert.equal(env.encoders.made[0].state, 'ended');

    env.following.push('/b');
    env.scheduler.queueChanged();
    await run(env, 500);
    // Asked again for what follows the first track and then, the second being
    // short enough to be nearly over already, for what follows that.
    assert.deepEqual(env.asked.map((ask) => ask.after), ['/a', '/a', '/b']);
    assert.equal(env.encoders.made.length, 2, 'an encoder that was told the audio was over cannot take more');
    await run(env, 4500);
    for (const speaker of [flac, pcm]) {
      const frames = speaker.audio.reduce((n, chunk) => n + chunk.data.length / 4, 0);
      assert.equal(frames, 5 * SECOND, `${speaker.id} got both tracks whole`);
      assertContinuous(speaker);
    }
    // The first chunk of the second encoder starts exactly where the first track ended.
    const second = flac.audio.find((chunk) => readFrame(chunk.data).marker === 2);
    assert.equal(second.ts, origin + us(3 * SECOND));
    assert.deepEqual(readFrame(second.data), { marker: 2, index: 0 });
    assert.deepEqual(flac.kinds(), ['start', 'end'], 'the stream was never interrupted on the way, and the same header is not announced twice');
    assert.equal(env.scheduler.phase, 'idle');
  });

  test('an encoder whose header is not the one that was announced is announced before its first chunk', async () => {
    let n = 0;
    const env = setup({
      tracks: { '/a': { frames: 3 * SECOND, marker: 1 }, '/b': { frames: 2 * SECOND, marker: 2 } },
      order: ['/a'],
      header: () => Buffer.from(`header ${++n}`, 'latin1'),
    });
    const flac = fakeSpeaker('flac', { formats: [FLAC] });
    env.scheduler.add(flac);
    env.scheduler.start(env.first);
    await settle();
    await run(env, 1000);
    env.following.push('/b');
    env.scheduler.queueChanged();
    await run(env, 1000);
    const starts = flac.log.map(([kind], i) => (kind === 'start' ? i : -1)).filter((i) => i >= 0);
    assert.equal(starts.length, 2);
    assert.equal(flac.log[starts[0]][1].codec_header, Buffer.from('header 1').toString('base64'));
    assert.equal(flac.log[starts[1]][1].codec_header, Buffer.from('header 2').toString('base64'));
    // Everything before the second stream/start is the first encoder's, everything after it the second's.
    const firstOfSecond = flac.audio.findIndex((chunk) => readFrame(chunk.data).marker === 2);
    const audioBefore = flac.log.slice(0, starts[1]).filter(([kind]) => kind === 'audio').length;
    assert.ok(firstOfSecond > 0);
    assert.equal(audioBefore, firstOfSecond);
    assertContinuous(flac);
  });

  test('something queued at the last moment, while the old encoder is still giving up its frames, is not lost', async () => {
    const env = setup({ tracks: { '/a': { frames: 3 * SECOND, marker: 1 }, '/b': { frames: 20 * SECOND, marker: 2 } }, order: ['/a'] });
    const flac = fakeSpeaker('flac', { formats: [FLAC] });
    env.scheduler.add(flac);
    env.encoders.holdEndNext = true;   // an ffmpeg that takes its time to flush and exit
    env.scheduler.start(env.first);
    await settle();
    const origin = env.scheduler.originUs;
    await run(env, 2900);
    assert.equal(env.encoders.made[0].state, 'ending');
    env.following.push('/b');
    env.scheduler.queueChanged();
    // The first track's end comes and goes, and the old encoder has still not finished.
    await run(env, 1500);
    assert.equal(env.encoders.made.length, 1);
    assert.equal(env.scheduler.phase, 'playing', 'the program goes on: there is a track after it now');
    env.encoders.made[0].finishEnd();
    await settle();
    assert.equal(env.encoders.made.length, 2, 'now the lane has its new encoder');
    await run(env, 2000);
    const second = flac.audio.filter((chunk) => readFrame(chunk.data).marker === 2);
    assert.ok(second.length > 10, 'and the speaker gets the new track');
    for (const chunk of second) { assert.equal(chunk.ts, origin + us(3 * SECOND + readFrame(chunk.data).index), 'where it belongs on the timeline'); }
    assert.ok(second[0].ts > origin + us(3 * SECOND), 'from further on: what was due while it waited is not sent late');
    assert.equal(env.scheduler.snapshot().underruns, 1);
    assert.deepEqual(flac.kinds(), ['start'], 'its stream was never ended');
    // The audio that waited for the new encoder was kept, and what has played since is let go.
    await run(env, 12_000, 100);
    assert.ok(env.scheduler.snapshot().pcmBytes <= 21 * SECOND * 4);
    assert.ok(env.scheduler.snapshot().lanes[0].fedTo > 3 * SECOND);
  });

  test('something queued while the old encoder still holds the last frames of the track before: those come first, and nothing is lost between', async () => {
    const env = setup({ tracks: { '/a': { frames: 3 * SECOND, marker: 1 }, '/b': { frames: 2 * SECOND, marker: 2 } }, order: ['/a'] });
    const flac = fakeSpeaker('flac', { formats: [FLAC] });
    env.scheduler.add(flac);
    env.encoders.holdEndNext = true;   // an ffmpeg that takes its time to flush and exit
    env.scheduler.start(env.first);
    await settle();
    const origin = env.scheduler.originUs;
    await run(env, 1000);
    assert.equal(env.encoders.made[0].state, 'ending', 'told that the audio is over, and not done with it yet');
    // Three seconds are 32 whole blocks and 1228 frames more: those are still inside the encoder.
    assert.equal(totalFrames(flac), 32 * FLAC_CHUNK);
    env.following.push('/b');
    env.scheduler.queueChanged();
    await settle();
    assert.equal(env.encoders.made.length, 1, 'no new encoder before the old one has given up what it holds');
    env.encoders.made[0].finishEnd();
    await settle();
    assert.equal(env.encoders.made.length, 2);
    await run(env, 4500);
    assert.equal(totalFrames(flac), 5 * SECOND, 'both tracks whole');
    assertContinuous(flac);
    const tail = flac.audio[32];
    assert.deepEqual([readFrame(tail.data), tail.data.length / 4], [{ marker: 1, index: 32 * FLAC_CHUNK }, 3 * SECOND - 32 * FLAC_CHUNK], 'the end of the first track');
    assert.deepEqual(readFrame(flac.audio[33].data), { marker: 2, index: 0 });
    assert.equal(flac.audio[33].ts, origin + us(3 * SECOND), 'and the second where the first ended');
    assert.equal(env.scheduler.snapshot().underruns, 0);
    assert.deepEqual(flac.kinds(), ['start', 'end']);
  });

  test('a change to the queue while something is still being decoded needs nothing done', async () => {
    const env = setup({ tracks: { '/a': { frames: 60 * SECOND, marker: 1 } }, order: ['/a'] });
    env.scheduler.add(fakeSpeaker('kitchen'));
    env.scheduler.start(env.first);
    await settle();
    env.scheduler.queueChanged();
    assert.deepEqual(env.asked, []);
  });
});

describe('multiroom scheduler: stop, seek and skip', { timeout: 60_000 }, () => {
  const TWO = { '/a': { frames: 60 * SECOND, marker: 1 }, '/b': { frames: 20 * SECOND, marker: 2 } };

  test('stop() says where it was, ends every stream and stops ffmpeg', async () => {
    const env = setup({ tracks: TWO, order: ['/a', '/b'] });
    const pcm = fakeSpeaker('pcm');
    const flac = fakeSpeaker('flac', { formats: [FLAC] });
    env.scheduler.add(pcm);
    env.scheduler.add(flac);
    env.scheduler.start(env.first);
    await settle();
    assert.equal(env.scheduler.heard(), 0, 'nothing of it has been heard before its first frame is due');
    await run(env, 3250);   // three seconds in
    assert.equal(env.scheduler.heard(), 3 * SECOND);
    const where = env.scheduler.stop();
    assert.equal(env.scheduler.heard(), 0);
    assert.deepEqual(where, { item: env.items['/a'], frame: 3 * SECOND });
    assert.equal(env.scheduler.phase, 'idle');
    for (const speaker of [pcm, flac]) { assert.deepEqual(speaker.kinds(), ['start', 'end']); }
    assert.equal(env.scheduler.originUs, null);
    assert.equal(env.library.opened[0].stopped, true);
    assert.equal(env.encoders.made[0].state, 'stopped');
    assert.deepEqual(env.happened('finished'), [['finished', '/a', { completed: false, playedFrames: 3 * SECOND }]]);
    assert.equal(env.scheduler.stop(), null, 'a second stop has nothing to say');
    // Nothing of it goes on afterwards.
    const sent = pcm.audio.length;
    await run(env, 200);
    assert.equal(pcm.audio.length, sent);
    assert.equal(env.timers.intervals.size, 0);
  });

  test('stopped while it was still preparing: nothing was ever sent, and nothing is', async () => {
    const env = setup({ tracks: TWO, order: ['/a', '/b'], hold: true });
    const flac = fakeSpeaker('flac', { formats: [FLAC] });
    env.scheduler.add(flac);
    env.scheduler.start(env.first);
    await settle();
    assert.deepEqual(env.scheduler.stop(), { item: env.items['/a'], frame: 0 });
    assert.deepEqual(flac.log, []);
    assert.equal(env.timers.timeouts.size, 0);
    env.encoders.made[0].release();
    await settle();
    assert.deepEqual(flac.log, []);
  });

  test('stopped before its first frame was due: nothing had started, so nothing is finished', async () => {
    const env = setup({ tracks: TWO, order: ['/a', '/b'] });
    const speaker = fakeSpeaker('kitchen');
    env.scheduler.add(speaker);
    env.scheduler.start(env.first);
    await settle();
    assert.equal(env.scheduler.phase, 'playing');
    await run(env, 100);   // its first chunks are on their way; the first of them is due in 150 ms
    assert.deepEqual(env.scheduler.stop(), { item: env.items['/a'], frame: 0 });
    assert.deepEqual(speaker.kinds(), ['start', 'end']);
    assert.deepEqual(env.events.filter(([kind]) => kind !== 'log'), [], 'the group was told of no play');
  });

  test('stopped a moment after the last frame has played, before the tick that would have ended it: the track did end, and the place is its end', async () => {
    const env = setup({ tracks: { '/a': { frames: 2 * SECOND, marker: 1 } }, order: ['/a'] });
    const speaker = fakeSpeaker('kitchen');
    env.scheduler.add(speaker);
    env.scheduler.start(env.first);
    await settle();
    const origin = env.scheduler.originUs;
    await run(env, 2000);
    env.clock.us = origin + us(2 * SECOND) + 300_000;
    assert.deepEqual(env.scheduler.stop(), { item: env.items['/a'], frame: 2 * SECOND }, 'not a place past the end of the track');
    assert.deepEqual(env.happened('finished'), [['finished', '/a', { completed: true, playedFrames: 2 * SECOND }]]);
    assert.deepEqual(speaker.kinds(), ['start', 'end']);
    assert.deepEqual(env.happened('ended'), [], 'it was stopped: the group is not told that it ended by itself as well');
  });

  test('a seek gives every format\'s encoder its tries back, and starts the count of unplayable tracks again', async () => {
    const env = setup({ tracks: { '/a': { frames: 60 * SECOND, marker: 1 } }, order: ['/a'] });
    const flac = fakeSpeaker('flac', { formats: [FLAC] });
    env.scheduler.add(flac);
    env.scheduler.start(env.first);
    await settle();
    const breakIt = async (times) => {
      for (let i = 0; i < times; i++) {
        await run(env, 600);
        env.encoders.made.at(-1).fail(new Error('exit code 1'));
        await settle();
      }
    };
    await breakIt(3);
    assert.equal(env.encoders.made.length, 4, 'one more failure and it would be given up on');
    env.scheduler.jump({ item: env.items['/a'], frame: 30 * SECOND });
    await settle();
    assert.equal(env.encoders.made.length, 5);
    await breakIt(3);
    assert.equal(env.encoders.made.length, 8, 'three more tries after the seek');
    assert.deepEqual(env.logged('warn', /failed 4 times/), []);
    const sent = flac.audio.length;
    await run(env, 1000);
    assert.ok(flac.audio.length > sent, 'and it plays on');

    // Two tracks that cannot be played at the end of the queue, and then a seek to the first of them.
    const tracks = { '/a': { frames: 8 * SECOND, marker: 1 }, '/x': { fail: 'start' }, '/y': { fail: 'start' } };
    const other = setup({ tracks, order: ['/a', '/x', '/y'] });
    const speaker = fakeSpeaker('kitchen');
    other.scheduler.add(speaker);
    other.scheduler.start(other.first);
    await settle();
    await run(other, 3500);   // in its last five seconds the two after it were tried
    assert.deepEqual(other.happened('failed').map(([, id]) => id), ['/x', '/y']);
    other.following.push('/y');
    other.scheduler.jump({ item: other.items['/x'], frame: 0 });
    await settle();
    await run(other, 300);
    assert.deepEqual(other.happened('failed').map(([, id]) => id), ['/x', '/y', '/x', '/y']);
    assert.deepEqual(other.happened('ended'), [['ended', null]], 'two that could not be played and the queue is over: that is not three in a row');
    assert.deepEqual(speaker.kinds(), ['start', 'clear', 'end']);
  });

  test('a seek to tracks that cannot be played ends the streams that were running', async () => {
    const tracks = { '/a': { frames: 60 * SECOND, marker: 1 }, '/x': { fail: 'start' }, '/y': { fail: 'start' }, '/z': { fail: 'start' } };
    const env = setup({ tracks, order: ['/a'] });
    const speaker = fakeSpeaker('kitchen');
    env.scheduler.add(speaker);
    env.scheduler.start(env.first);
    await settle();
    await run(env, 500);
    env.following.push('/y', '/z');
    env.scheduler.jump({ item: env.items['/x'], frame: 0 });
    await settle();
    assert.equal(env.scheduler.phase, 'idle');
    assert.deepEqual(speaker.kinds(), ['start', 'end'], 'it is not left on a stream that nothing will ever come on');
    assert.equal(env.happened('ended').length, 1);
    assert.match(env.happened('ended')[0][1], /could not decode/);
    assert.equal(env.timers.intervals.size + env.timers.timeouts.size, 0);
  });

  test('a speaker whose socket closes while a seek is being prepared is sent nothing when the seek lands', async () => {
    const env = setup({ tracks: TWO, order: ['/a', '/b'], hold: true });
    const pcm = fakeSpeaker('pcm');
    const flac = fakeSpeaker('flac', { formats: [FLAC] });
    env.scheduler.add(pcm);
    env.scheduler.add(flac);
    env.scheduler.start(env.first);
    await settle();
    env.encoders.made[0].release();
    await settle();
    await run(env, 500);
    env.scheduler.jump({ item: env.items['/a'], frame: 15 * SECOND });
    await settle();
    assert.equal(env.scheduler.phase, 'preparing');
    pcm.close();   // its socket has gone, and the group has not heard of it yet
    env.encoders.made[1].release();
    await settle();
    assert.equal(env.scheduler.phase, 'playing');
    assert.deepEqual(flac.kinds(), ['start', 'clear']);
    assert.deepEqual(pcm.kinds(), ['start'], 'there is nobody there to tell');
    await run(env, 200);
    env.scheduler.remove(pcm);
    assert.deepEqual(pcm.kinds(), ['start']);
  });

  test('a seek: the old audio plays on until the new is ready, then the speakers drop it and start at the new place', async () => {
    const env = setup({ tracks: TWO, order: ['/a', '/b'], hold: true });
    const pcm = fakeSpeaker('pcm');
    const flac = fakeSpeaker('flac', { formats: [FLAC] });
    env.scheduler.add(pcm);
    env.scheduler.add(flac);
    env.scheduler.start(env.first);
    await settle();
    env.encoders.made[0].release();
    await settle();
    await run(env, 2000);
    const oldOrigin = env.scheduler.originUs;

    env.scheduler.jump({ item: env.items['/a'], frame: 15 * SECOND });
    assert.equal(env.scheduler.phase, 'preparing');
    assert.deepEqual(env.scheduler.position(), { item: env.items['/a'], frame: 15 * SECOND });
    await settle();
    assert.deepEqual(pcm.kinds(), ['start'], 'not cleared yet: the new FLAC is not ready');
    env.clock.advanceMs(80);
    env.encoders.made[1].release();
    await settle();

    assert.equal(env.scheduler.phase, 'playing');
    const origin = env.scheduler.originUs;
    assert.equal(origin, env.clock.us + LEAD_US);
    assert.notEqual(origin, oldOrigin);
    for (const speaker of [pcm, flac]) {
      assert.deepEqual(speaker.kinds(), ['start', 'clear'], `${speaker.id}: cleared, and no second stream/start for the same format`);
      const clearedAt = speaker.log.findIndex(([kind]) => kind === 'clear');
      const after = speaker.log.slice(clearedAt + 1).map(([, ts]) => ts);
      assert.equal(after[0], origin);
      const first = speaker.audio.find((chunk) => chunk.ts === origin);
      assert.deepEqual(readFrame(first.data), { marker: 1, index: 15 * SECOND });
    }
    assert.deepEqual(env.happened('finished'), [['finished', '/a', { completed: false, playedFrames: 2 * SECOND - Math.round(0.25 * SECOND) }]]);
    assert.equal(env.library.opened[0].stopped, true);
    assert.deepEqual(env.library.opened.map((d) => d.startFrame), [0, 15 * SECOND]);
  });

  test('a format it asks for while a seek is being prepared is the format it has when the seek lands', async () => {
    const env = setup({ tracks: TWO, order: ['/a', '/b'], hold: true });
    const speaker = fakeSpeaker('phone', { formats: [FLAC, PCM] });
    env.scheduler.add(speaker);
    env.scheduler.start(env.first);
    await settle();
    env.encoders.made[0].release();
    await settle();
    await run(env, 500);
    env.scheduler.jump({ item: env.items['/a'], frame: 15 * SECOND });
    await settle();
    assert.equal(env.scheduler.phase, 'preparing', 'the new FLAC encoder has given nothing yet');
    speaker.playerState.format = PCM;
    env.scheduler.changed(speaker);
    await settle();
    assert.equal(env.scheduler.phase, 'playing', 'the start no longer waits for an encoder nobody needs');
    assert.equal(env.encoders.made[1].state, 'stopped');
    assert.deepEqual(env.scheduler.snapshot().lanes.map((lane) => lane.format), ['pcm/44100/2/16']);
    assert.deepEqual(speaker.kinds(), ['start', 'clear', 'start'], 'cleared, and then told the new format before its first chunk');
    assert.equal(speaker.log.filter(([kind]) => kind === 'start')[1][1].codec, 'pcm');
    const cleared = speaker.log.findIndex(([kind]) => kind === 'clear');
    assert.deepEqual(speaker.log.slice(cleared + 1, cleared + 3).map(([kind]) => kind), ['start', 'audio']);
    assert.deepEqual(readFrame(speaker.audio.find((chunk) => chunk.ts === env.scheduler.originUs).data), { marker: 1, index: 15 * SECOND });
  });

  test('a skip to another track is the same thing, and the buffer count starts again', async () => {
    const env = setup({ tracks: TWO, order: ['/a', '/b'] });
    const speaker = fakeSpeaker('small', { capacity: 3 * PCM_CHUNK_BYTES });
    env.scheduler.add(speaker);
    env.scheduler.start(env.first);
    await settle();
    await run(env, 100);
    assert.equal(speaker.audio.length, 3, 'its buffer is full');
    env.scheduler.jump({ item: env.items['/b'], frame: 0 });
    await settle();
    await run(env, 40);
    assert.deepEqual(speaker.kinds(), ['start', 'clear']);
    assert.equal(speaker.audio.length, 6, 'what it dropped no longer counts');
    assert.deepEqual(readFrame(speaker.audio[3].data), { marker: 2, index: 0 });
  });
});

describe('multiroom scheduler: when something breaks', { timeout: 60_000 }, () => {
  test('a track that cannot be decoded is reported and skipped, and what follows starts where it would have', async () => {
    const env = setup({ tracks: { '/a': { frames: 2 * SECOND, marker: 1 }, '/bad': { fail: 'start' }, '/c': { frames: 2 * SECOND, marker: 3 } }, order: ['/a', '/bad', '/c'] });
    const speaker = fakeSpeaker('kitchen');
    env.scheduler.add(speaker);
    env.scheduler.start(env.first);
    await settle();
    const origin = env.scheduler.originUs;
    await run(env, 4500);
    assertContinuous(speaker);
    const k = (2 * SECOND) / PCM_CHUNK;
    assert.deepEqual(readFrame(speaker.audio[k].data), { marker: 3, index: 0 }, 'the third track follows the first directly');
    assert.deepEqual(env.happened('failed').map(([, id]) => id), ['/bad']);
    assert.deepEqual(env.events.filter(([kind]) => kind === 'started').map(([, id, at]) => [id, at.atUs]), [['/a', origin], ['/c', origin + us(2 * SECOND)]]);
    assert.deepEqual(env.happened('finished').map(([, id, how]) => [id, how.completed]), [['/a', true], ['/c', true]], 'the one that never played is not reported as a play');
    assert.deepEqual(env.happened('ended'), [['ended', null]]);
  });

  test('a track that plays counts: three that cannot be played, with ones that can between them, do not end the playback', async () => {
    const tracks = { '/x': { fail: 'start' }, '/y': { fail: 'start' }, '/z': { fail: 'start' }, '/a': { frames: 2 * SECOND, marker: 1 }, '/b': { frames: 2 * SECOND, marker: 2 } };
    const env = setup({ tracks, order: ['/x', '/a', '/y', '/z', '/b'] });
    const speaker = fakeSpeaker('kitchen');
    env.scheduler.add(speaker);
    env.scheduler.start(env.first);
    await settle();
    await run(env, 4500);
    assert.deepEqual(env.library.opened.map((d) => d.file), ['/x', '/a', '/y', '/z', '/b']);
    assert.deepEqual(env.happened('failed').map(([, id]) => id), ['/x', '/y', '/z']);
    assert.equal(totalFrames(speaker), 4 * SECOND, 'both playable tracks whole');
    assertContinuous(speaker);
    assert.deepEqual(env.happened('ended'), [['ended', null]]);
  });

  test('a track that breaks after it has begun is not one that could not be played: three of those in a row play as far as each goes', async () => {
    const broken = (marker) => ({ frames: 10 * SECOND, marker, failAt: SECOND });
    const tracks = { '/p': broken(1), '/q': broken(2), '/r': broken(3), '/b': { frames: 2 * SECOND, marker: 4 } };
    const env = setup({ tracks, order: ['/p', '/q', '/r', '/b'] });
    const speaker = fakeSpeaker('kitchen');
    env.scheduler.add(speaker);
    env.scheduler.start(env.first);
    await settle();
    await run(env, 5500);
    assert.deepEqual(env.library.opened.map((d) => d.file), ['/p', '/q', '/r', '/b'], 'the fourth is tried');
    assert.equal(totalFrames(speaker), 5 * SECOND);
    assertContinuous(speaker);
    assert.deepEqual(env.happened('finished').map(([, id, how]) => [id, how.completed, how.playedFrames]), [
      ['/p', false, SECOND], ['/q', false, SECOND], ['/r', false, SECOND], ['/b', true, 2 * SECOND],
    ]);
    assert.deepEqual(env.happened('ended'), [['ended', null]]);
  });

  test('a track that breaks in the middle plays as far as it goes', async () => {
    const env = setup({ tracks: { '/a': { frames: 10 * SECOND, marker: 1, failAt: SECOND + 100 }, '/b': { frames: 2 * SECOND, marker: 2 } }, order: ['/a', '/b'] });
    const speaker = fakeSpeaker('kitchen');
    env.scheduler.add(speaker);
    env.scheduler.start(env.first);
    await settle();
    await run(env, 3500);
    assertContinuous(speaker);
    const frames = speaker.audio.reduce((n, chunk) => n + chunk.data.length / 4, 0);
    assert.equal(frames, SECOND + 100 + 2 * SECOND);
    assert.deepEqual(env.happened('finished'), [
      ['finished', '/a', { completed: false, playedFrames: SECOND + 100 }],
      ['finished', '/b', { completed: true, playedFrames: 2 * SECOND }],
    ]);
  });

  test('a file with no audio in it is a track that could not be played; one started at its very end is not', async () => {
    const tracks = { '/empty': { frames: 0, marker: 7 }, '/a': { frames: 2 * SECOND, marker: 1 } };
    const env = setup({ tracks, order: ['/empty', '/a'] });
    const speaker = fakeSpeaker('kitchen');
    env.scheduler.add(speaker);
    env.scheduler.start(env.first);
    await settle();
    assert.deepEqual(env.happened('failed'), [['failed', '/empty', 'there is no audio in this file']]);
    assert.deepEqual(readFrame(speaker.audio[0].data), { marker: 1, index: 0 }, 'what follows it plays');

    // With repeat on, a queue of nothing but such files would be gone round for ever: it is given up instead.
    const round = setup({ tracks, order: ['/empty', '/empty', '/empty', '/empty', '/empty'] });
    round.scheduler.start(round.first);
    await settle();
    assert.equal(round.scheduler.phase, 'idle');
    assert.deepEqual(round.happened('ended'), [['ended', 'there is no audio in this file']]);
    assert.equal(round.library.opened.length, MAX_FAILED_IN_A_ROW);

    // A seek to the very end of a track leaves nothing of it to play, and that is no failure.
    const end = setup({ tracks, order: ['/a', '/a'] });
    const other = fakeSpeaker('hall');
    end.scheduler.add(other);
    end.scheduler.start({ item: end.items['/a'], frame: 2 * SECOND });
    await settle();
    assert.deepEqual(end.happened('failed'), []);
    assert.deepEqual(readFrame(other.audio[0].data), { marker: 1, index: 0 }, 'the next track follows at once');
    await run(end, 300);
    assert.deepEqual(end.happened('started').map(([, id, at]) => [id, at.frame]), [['/a', 0]], 'and the one that was over before it began is not reported as played');
  });

  test('three in a row with nothing played: the queue cannot be played, and it stops', async () => {
    const tracks = { '/x': { fail: 'start' }, '/y': { fail: 'start' }, '/z': { fail: 'start' }, '/never': { frames: SECOND, marker: 9 } };
    const env = setup({ tracks, order: ['/x', '/y', '/z', '/never'] });
    const speaker = fakeSpeaker('kitchen');
    env.scheduler.add(speaker);
    env.scheduler.start(env.first);
    await settle();
    assert.equal(MAX_FAILED_IN_A_ROW, 3);
    assert.equal(env.scheduler.phase, 'idle');
    assert.deepEqual(env.happened('failed').map(([, id]) => id), ['/x', '/y', '/z']);
    assert.equal(env.happened('ended').length, 1);
    assert.match(env.happened('ended')[0][1], /could not decode/);
    assert.deepEqual(speaker.log, []);
    assert.deepEqual(env.library.opened.map((d) => d.file), ['/x', '/y', '/z'], 'the fourth was never tried');
  });

  test('a decoder that is slow to start holds the start: the timeline does not begin before there is audio', async () => {
    const env = setup({ tracks: { '/slow': { hang: true }, '/a': { frames: 2 * SECOND, marker: 1 } }, order: ['/slow', '/a'] });
    const speaker = fakeSpeaker('kitchen');
    env.scheduler.add(speaker);
    env.scheduler.start(env.first);
    await settle();
    for (let i = 0; i < 3; i++) {
      env.clock.advanceMs(PREPARE_TIMEOUT_MS);
      assert.equal(env.timers.fire(PREPARE_TIMEOUT_MS), 1, 'it asks again later');
      assert.equal(env.scheduler.phase, 'preparing');
    }
    assert.deepEqual(speaker.log, []);
    // An ffmpeg that gives nothing for a minute is not slow, it is stuck: the track is given up, and the next one plays from its start.
    assert.equal(STALL_MS < START_STALL_MS, true);
    assert.equal(env.timers.fire(STALL_MS), 0, 'the first audio of a process is given longer');
    assert.equal(env.timers.fire(START_STALL_MS), 1);
    await settle();
    assert.equal(env.library.opened[0].stopped, true, 'its ffmpeg is ended');
    assert.deepEqual(env.happened('failed'), [['failed', '/slow', 'ffmpeg has not given any audio for 60 s']]);
    assert.equal(env.scheduler.phase, 'playing');
    assert.deepEqual(readFrame(speaker.audio[0].data), { marker: 1, index: 0 });
    assert.equal(speaker.audio[0].ts, env.scheduler.originUs);
  });

  test('a decoder that stops giving audio in the middle of a track ends the track there', async () => {
    const tracks = { '/a': { frames: 60 * SECOND, marker: 1 }, '/b': { frames: 2 * SECOND, marker: 2 } };
    const env = setup({ tracks, order: ['/a', '/b'] });
    const speaker = fakeSpeaker('kitchen');
    env.scheduler.add(speaker);
    env.scheduler.start(env.first);
    await settle();
    await run(env, 1000);
    // From here its ffmpeg says nothing more.
    tracks['/a'].hang = true;
    await run(env, 1000);
    assert.equal(env.timers.fire(START_STALL_MS), 0, 'it had given audio before: the shorter limit applies');
    assert.equal(env.timers.fire(STALL_MS), 1);
    await settle();
    assert.deepEqual(env.happened('failed'), [['failed', '/a', 'ffmpeg has not given any audio for 15 s']]);
    const decoded = env.scheduler.snapshot().decodedTo;
    await run(env, 100);
    assert.deepEqual(env.library.opened.map((d) => [d.file, d.stopped]), [['/a', true]], 'what follows is taken from the queue only when what is left is nearly over');
    assert.ok(decoded > 30 * SECOND);
  });

  test('an encoder that stops taking audio is ended and started again', async () => {
    const env = setup({ tracks: { '/a': { frames: 60 * SECOND, marker: 1 } }, order: ['/a'], hold: true });
    const flac = fakeSpeaker('flac', { formats: [FLAC] });
    env.scheduler.add(flac);
    env.encoders.stallNext = true;
    env.scheduler.start(env.first);
    await settle();
    assert.equal(env.scheduler.phase, 'preparing');
    assert.equal(env.timers.fire(START_STALL_MS), 1, 'its first write has a minute');
    await settle();
    assert.equal(env.encoders.made.length, 2);
    assert.equal(env.encoders.made[0].state, 'stopped');
    assert.ok(env.events.some(([kind, level, msg]) => kind === 'log' && level === 'warn' && /ffmpeg has not taken audio for flac\/44100\/2\/16 for 60 s/.test(msg)));
    env.encoders.made[1].release();
    await settle();
    assert.equal(env.scheduler.phase, 'playing');
    assert.deepEqual(readFrame(flac.audio[0].data), { marker: 1, index: 0 });
  });

  test('an encoder that breaks is started again a little ahead, and its speaker goes on', async () => {
    const env = setup({ tracks: { '/a': { frames: 60 * SECOND, marker: 1 } }, order: ['/a'] });
    const flac = fakeSpeaker('flac', { formats: [FLAC] });
    env.scheduler.add(flac);
    env.scheduler.start(env.first);
    await settle();
    await run(env, 1000);
    const before = flac.audio.length;
    env.encoders.made[0].fail(new Error('the flac encoder stopped by itself (exit code 1)'));
    await settle();
    assert.equal(env.encoders.made.length, 2);
    await run(env, 1500);
    assert.ok(flac.audio.length > before);
    assert.deepEqual(flac.kinds(), ['start'], 'the stream itself was not ended');
    const fresh = flac.audio[before];
    assert.equal(readFrame(fresh.data).index, readFrame(flac.audio[before - 1].data).index + 4096, 'it goes on at the frame where the broken one stopped: nothing twice, and no gap');
    assert.deepEqual(readFrame(fresh.data).marker, 1);
    assert.equal(fresh.ts, env.scheduler.originUs + us(readFrame(fresh.data).index), 'and it is on the timeline');
    assert.ok(env.events.some(([kind, level, msg]) => kind === 'log' && level === 'warn' && /encoder failed/.test(msg)));
  });

  test('an encoder that keeps breaking is given up on: its speakers get no more, the others play on', async () => {
    const env = setup({ tracks: { '/a': { frames: 60 * SECOND, marker: 1 } }, order: ['/a'] });
    const flac = fakeSpeaker('flac', { formats: [FLAC] });
    const pcm = fakeSpeaker('pcm');
    env.scheduler.add(flac);
    env.scheduler.add(pcm);
    env.scheduler.start(env.first);
    await settle();
    for (let i = 0; i < 4; i++) {
      await run(env, 600);
      env.encoders.made.at(-1).fail(new Error('exit code 1'));
      await settle();
    }
    assert.equal(env.encoders.made.length, 4, 'three more tries, and no fifth encoder');
    assert.equal(flac.kinds().at(-1), 'end');
    assert.ok(env.events.some(([kind, level, msg]) => kind === 'log' && level === 'warn' && /failed 4 times/.test(msg)));
    const sent = pcm.audio.length;
    await run(env, 500);
    assert.ok(pcm.audio.length > sent);
    assert.equal(env.scheduler.phase, 'playing');

    // Its next change of state (a volume, say) does not start a stream the
    // server has ended: the spec forbids that, and it would be one more ffmpeg
    // for every such message.
    const told = flac.log.length;
    env.scheduler.changed(flac);
    await run(env, 200);
    assert.equal(env.encoders.made.length, 4);
    assert.equal(flac.log.length, told);
    // The next start of playback tries again.
    env.scheduler.jump({ item: env.items['/a'], frame: 30 * SECOND });
    await settle();
    assert.equal(env.encoders.made.length, 5);
    assert.deepEqual(flac.kinds().slice(-1), ['start']);
    assert.deepEqual(readFrame(flac.audio.at(-1).data).marker, 1);
  });

  test('an encoder that breaks on a lane that began in mid-stream goes on to the frame, and every chunk is stamped for the frame it holds', async () => {
    for (const joinAfter of [1000, 1340]) {
      const env = setup({ tracks: { '/a': { frames: 60 * SECOND, marker: 1 } }, order: ['/a'] });
      const pcm = fakeSpeaker('pcm');
      env.scheduler.add(pcm);
      env.scheduler.start(env.first);
      await settle();
      await run(env, joinAfter);
      const flac = fakeSpeaker('flac', { formats: [FLAC] });
      env.scheduler.add(flac);
      await run(env, 1500);
      const before = flac.audio.length;
      assert.ok(before > 10);
      assert.notEqual(readFrame(flac.audio[0].data).index % 4096, 0, 'its lane does not begin on the first lane\'s blocks');
      env.encoders.made.at(-1).fail(new Error('exit code 1'));
      await settle();
      await run(env, 1500);
      assert.ok(flac.audio.length > before + 5, `it goes on (joined after ${joinAfter} ms)`);
      const frames = flac.audio.map((chunk) => readFrame(chunk.data).index);
      frames.forEach((frame, i) => {
        if (i > 0) { assert.equal(frame, frames[i - 1] + 4096, `chunk ${i} follows chunk ${i - 1} to the frame, across the restart at chunk ${before}`); }
        // One rounding, from the frame's place on the timeline: a lane's own start does not show in its stamps.
        assert.equal(flac.audio[i].ts, env.scheduler.originUs + us(frame), `chunk ${i} is stamped for the frame it holds`);
      });
    }
  });

  test('an encoder that breaks with two speakers on it goes on where the one that has had least stops, and the other is sent nothing twice', async () => {
    const env = setup({ tracks: { '/a': { frames: 60 * SECOND, marker: 1 } }, order: ['/a'] });
    const big = fakeSpeaker('big', { formats: [FLAC] });
    const small = fakeSpeaker('small', { formats: [FLAC], capacity: 6 * FLAC_CHUNK_BYTES });   // about half a second
    env.scheduler.add(big);
    env.scheduler.add(small);
    env.scheduler.start(env.first);
    await settle();
    await run(env, 1000);
    const had = { big: big.audio.length, small: small.audio.length };
    assert.ok(framesOf(big).at(-1) > framesOf(small).at(-1) + 10 * FLAC_CHUNK, 'one of them has been sent much more than the other');
    env.encoders.made[0].fail(new Error('exit code 1'));
    await settle();
    await run(env, 1500);
    assert.equal(env.encoders.made.length, 2);
    for (const speaker of [big, small]) {
      assert.ok(speaker.audio.length > had[speaker.id] + 5, `${speaker.id} goes on`);
      framesOf(speaker).forEach((frame, i) => {
        assert.equal(frame, i * FLAC_CHUNK, `${speaker.id}: chunk ${i} is the block that follows chunk ${i - 1}: nothing twice, and nothing missing`);
        assert.equal(speaker.audio[i].ts, env.scheduler.originUs + us(frame));
      });
      assert.deepEqual(speaker.kinds(), ['start']);
    }
  });

  test('an encoder that breaks after a queue was revived at its end: a speaker whose audio ends between its blocks gets one of its own, and nobody is left with a hole', async () => {
    const env = setup({ tracks: { '/a': { frames: 3 * SECOND, marker: 1 }, '/b': { frames: 40 * SECOND, marker: 2 } }, order: ['/a'] });
    const big = fakeSpeaker('big', { formats: [FLAC] });
    const small = fakeSpeaker('small', { formats: [FLAC], capacity: 6 * FLAC_CHUNK_BYTES });
    env.scheduler.add(big);
    env.scheduler.add(small);
    env.scheduler.start(env.first);
    await settle();
    await run(env, 200);
    env.following.push('/b');
    env.scheduler.queueChanged();
    await settle();
    await run(env, 1800);
    // The first track ended on a short block, so the second track's blocks do not begin where the first's would have:
    // one speaker's audio ends on the old blocks, the other's on the new.
    assert.deepEqual([readFrame(small.audio.at(-1).data).marker, readFrame(big.audio.at(-1).data).marker], [1, 2]);
    const had = { big: big.audio.length, small: small.audio.length };
    env.encoders.made.at(-1).fail(new Error('exit code 1'));
    await settle();
    await run(env, 3000);
    for (const speaker of [big, small]) {
      assert.ok(speaker.audio.length > had[speaker.id] + 5, `${speaker.id} goes on`);
      assertContinuous(speaker);
      assert.deepEqual(speaker.kinds(), ['start'], `${speaker.id}: on the stream it had`);
    }
    assert.equal(env.scheduler.snapshot().underruns, 0);
    assert.deepEqual(env.scheduler.snapshot().lanes.map((lane) => lane.common).sort(), [false, true], 'the one that would have lost part of a block has an encoder to itself');
  });

  test('an encoder that was started again is still the one its format shares, and a speaker that was given up on is tried again when it is put back', async () => {
    const env = setup({ tracks: { '/a': { frames: 60 * SECOND, marker: 1 } }, order: ['/a'] });
    const flac = fakeSpeaker('flac', { formats: [FLAC] });
    env.scheduler.add(flac);
    env.scheduler.start(env.first);
    await settle();
    await run(env, 600);
    env.encoders.made[0].fail(new Error('exit code 1'));
    await settle();
    const second = fakeSpeaker('second', { formats: [FLAC] });
    env.scheduler.add(second);
    await run(env, 700);
    assert.equal(env.encoders.made.length, 2, 'the newcomer is on the encoder that replaced the broken one');
    assert.ok(second.audio.length > 0);
    assert.deepEqual(env.scheduler.snapshot().lanes.map((lane) => lane.common), [true]);
    env.scheduler.remove(second);

    for (let i = 0; i < 3; i++) {
      await run(env, 600);
      env.encoders.made.at(-1).fail(new Error('exit code 1'));
      await settle();
    }
    assert.equal(flac.kinds().at(-1), 'end', 'four failures: it is given up on');
    assert.equal(env.encoders.made.length, 4);
    env.scheduler.remove(flac);
    env.scheduler.add(flac);
    await run(env, 700);
    assert.equal(env.encoders.made.length, 5, 'taken out and put back by hand, it is tried again');
    assert.deepEqual(flac.kinds(), ['start', 'end', 'start']);
  });

  test('a queue that is revived after it was given up on counts its failures again', async () => {
    const tracks = {
      '/a': { frames: 10 * SECOND, marker: 1 }, '/x': { fail: 'start' }, '/y': { fail: 'start' }, '/z': { fail: 'start' },
      '/w': { fail: 'start' }, '/b': { frames: 2 * SECOND, marker: 2 },
    };
    const env = setup({ tracks, order: ['/a', '/x', '/y', '/z'] });
    const speaker = fakeSpeaker('kitchen');
    env.scheduler.add(speaker);
    env.scheduler.start(env.first);
    await settle();
    await run(env, 5500);
    assert.equal(env.logged('warn', /stopping when what is left has played/).length, 1);
    // Before the last of it has played, something is queued: one more that cannot be played, and one that can.
    env.following.push('/w', '/b');
    env.scheduler.queueChanged();
    await run(env, 7000);
    assert.deepEqual(env.library.opened.map((d) => d.file), ['/a', '/x', '/y', '/z', '/w', '/b']);
    assert.equal(totalFrames(speaker), 12 * SECOND, 'the track that plays follows the one that played, with no gap');
    assertContinuous(speaker);
    assert.deepEqual(env.happened('ended'), [['ended', null]], 'and the reason it had given up for is forgotten');
  });

  test('an encoder started again where a speaker\'s audio ends begins on that very frame, whichever way the time of it was rounded', async () => {
    // A speaker's buffer of so many blocks is full at the start, so that is where its audio ends when the encoder breaks.
    // The time of block 2, 6 and 7 rounds up to the microsecond, that of block 3 rounds down.
    for (const blocks of [2, 3, 6, 7]) {
      const env = setup({ tracks: { '/a': { frames: 60 * SECOND, marker: 1 } }, order: ['/a'] });
      const flac = fakeSpeaker('flac', { formats: [FLAC], capacity: blocks * FLAC_CHUNK_BYTES });
      env.scheduler.add(flac);
      env.scheduler.start(env.first);
      await settle();
      env.scheduler.tick();   // the start itself sends what the first half second gave: this fills the rest
      assert.equal(flac.audio.length, blocks);
      env.encoders.made[0].fail(new Error('exit code 1'));
      await settle();
      await run(env, 800);
      assert.ok(flac.audio.length > blocks + 2, `it goes on (${blocks} blocks)`);
      framesOf(flac).forEach((frame, i) => {
        assert.equal(frame, i * FLAC_CHUNK, `chunk ${i} of a speaker that had ${blocks} when the encoder broke`);
        assert.equal(flac.audio[i].ts, env.scheduler.originUs + us(frame));
      });
      assert.equal(env.scheduler.snapshot().underruns, 0);
    }
  });

  test('a speaker that holds less than its lead when its encoder is started again still goes on where its audio ends', async () => {
    // Its buffer holds two blocks, 186 ms, and its lead is 150 ms: at most moments it holds less than a lead of audio.
    // A new stream would not be sent anything that close. This is not a new stream.
    for (const later of [0, 20, 40, 60, 80]) {
      const env = setup({ tracks: { '/a': { frames: 60 * SECOND, marker: 1 } }, order: ['/a'] });
      const flac = fakeSpeaker('flac', { formats: [FLAC], capacity: 2 * FLAC_CHUNK_BYTES });
      env.scheduler.add(flac);
      env.scheduler.start(env.first);
      await settle();
      await run(env, 1000 + later);
      const had = flac.audio.length;
      env.encoders.made[0].fail(new Error('exit code 1'));
      await settle();
      await run(env, 600);
      assert.ok(flac.audio.length > had + 2, `it goes on (broken ${1000 + later} ms in)`);
      framesOf(flac).forEach((frame, i) => {
        assert.equal(frame, i * FLAC_CHUNK, `chunk ${i} of a stream whose encoder broke ${1000 + later} ms in, after chunk ${had - 1}`);
      });
      assert.equal(env.scheduler.snapshot().underruns, 0);
    }
  });

  test('a mistake in the code around it stops this playback and nothing else: the speakers are told, and so is the group', async () => {
    const cases = [
      ['started', { started: () => { throw new TypeError('started is broken'); } }, 'started is broken'],
      ['next', { next: () => { throw new TypeError('next is broken'); } }, 'next is broken'],
      ['started, with something that is not an Error', { started: () => { throw 'just text'; } }, 'just text'],   // eslint-disable-line no-throw-literal
    ];
    for (const [where, hooks, message] of cases) {
      const env = setup({ tracks: { '/a': { frames: 2 * SECOND, marker: 1 } }, order: ['/a'], hooks });
      const pcm = fakeSpeaker('pcm');
      const flac = fakeSpeaker('flac', { formats: [FLAC] });
      env.scheduler.add(pcm);
      env.scheduler.add(flac);
      env.scheduler.start(env.first);
      await settle();
      await run(env, 400);
      assert.equal(env.scheduler.phase, 'idle', where);
      assert.deepEqual(env.happened('ended'), [['ended', message]], where);
      for (const speaker of [pcm, flac]) { assert.deepEqual(speaker.kinds(), ['start', 'end'], `${where}: ${speaker.id} is not left on a stream nothing will come on`); }
      assert.equal(env.logged('error', /the scheduler failed/).length, 1, where);
      assert.equal(env.timers.intervals.size + env.timers.timeouts.size, 0, `${where}: no timer is left running`);
      assert.notEqual(env.encoders.made[0].state, 'open', `${where}: its ffmpeg is not left running`);
      assert.equal(env.scheduler.position(), null);
      // Nothing of it goes on, and nothing more is thrown at whoever calls a tick.
      const sent = pcm.audio.length;
      await run(env, 200);
      assert.equal(pcm.audio.length, sent);
    }
  });

  test('no ffmpeg for a format\'s encoder: its speakers go without, the others play on, and the next start tries again', async () => {
    const env = setup({ tracks: { '/a': { frames: 60 * SECOND, marker: 1 } }, order: ['/a'] });
    const pcm = fakeSpeaker('pcm');
    env.scheduler.add(pcm);
    env.scheduler.start(env.first);
    await settle();
    await run(env, 500);
    env.ffmpeg = null;   // the server's ffmpeg has gone: an update is being unpacked, say
    const flac = fakeSpeaker('flac', { formats: [FLAC] });
    env.scheduler.add(flac);
    await settle();
    assert.equal(env.encoders.made.length, 0, 'none could be started');
    assert.equal(env.logged('warn', /^flac\/44100\/2\/16: its encoder failed 4 times/).length, 1, 'tried, tried again, and then said');
    assert.deepEqual(flac.log, []);
    assert.deepEqual(env.scheduler.snapshot().lanes.map((lane) => lane.format), ['pcm/44100/2/16'], 'no lane is left without an encoder');
    const sent = pcm.audio.length;
    await run(env, 500);
    assert.ok(pcm.audio.length > sent, 'the one that needs no ffmpeg plays on');
    assert.equal(env.scheduler.phase, 'playing');
    assert.deepEqual(env.happened('ended'), []);

    env.ffmpeg = '/the/ffmpeg';
    env.scheduler.changed(flac);
    await run(env, 200);
    assert.deepEqual(flac.log, [], 'given up on until playback is started again');
    env.scheduler.jump({ item: env.items['/a'], frame: 30 * SECOND });
    await settle();
    assert.deepEqual(flac.kinds(), ['start']);
    assert.deepEqual(readFrame(flac.audio[0].data), { marker: 1, index: 30 * SECOND });
  });

  test('an encoder that has taken audio before and then stops taking it is given the shorter limit, and goes on where it stopped', async () => {
    const env = setup({ tracks: { '/a': { frames: 60 * SECOND, marker: 1 } }, order: ['/a'] });
    const flac = fakeSpeaker('flac', { formats: [FLAC] });
    env.scheduler.add(flac);
    env.scheduler.start(env.first);
    await settle();
    await run(env, 1000);
    env.encoders.made[0].stall = true;   // its ffmpeg has stopped reading
    await run(env, 1000);                // more is decoded as the music moves on, and the write of it does not come back
    assert.equal(env.timers.fire(START_STALL_MS), 0, 'it had taken audio before: the shorter limit applies');
    assert.equal(env.timers.fire(STALL_MS), 1);
    await settle();
    assert.equal(env.encoders.made.length, 2);
    assert.equal(env.encoders.made[0].state, 'stopped', 'its ffmpeg is ended');
    assert.equal(env.logged('warn', /ffmpeg has not taken audio for flac\/44100\/2\/16 for 15 s/).length, 1);
    const sent = flac.audio.length;
    // It holds eight seconds by now, and a stream that begins again is filled at the pace of a new one: nothing more for a moment.
    await run(env, 3000);
    assert.ok(flac.audio.length > sent);
    framesOf(flac).forEach((frame, i) => { assert.equal(frame, i * FLAC_CHUNK, `chunk ${i}`); });
    assert.deepEqual(flac.kinds(), ['start']);
  });

  test('the audio an encoder has not taken yet is kept for it, but not without limit: one that falls the whole horizon behind is started again', async () => {
    const env = setup({ tracks: { '/a': { frames: 600 * SECOND, marker: 1 } }, order: ['/a'] });
    const pcm = fakeSpeaker('pcm');
    const flac = fakeSpeaker('flac', { formats: [FLAC] });
    env.scheduler.add(pcm);
    env.scheduler.add(flac);
    env.scheduler.start(env.first);
    await settle();
    await run(env, 1000);
    const flacLane = () => env.scheduler.snapshot().lanes.find((lane) => lane.format === 'flac/44100/2/16');
    // Its ffmpeg takes nothing for a while. (In life that is many slow writes, each inside its time limit; here it is one
    // that the test does not let run out.) What it was about to be given has played by the time it takes audio again.
    env.encoders.made[0].stall = true;
    await run(env, 35_000, 100);
    const behind = flacLane().fedTo;
    assert.ok(behind < env.scheduler.snapshot().playheadFrame, 'the playhead has passed what it was fed');
    env.encoders.made[0].resume();
    await settle();
    await run(env, 1000, 100);
    assert.equal(env.encoders.made.length, 1, 'the same encoder goes on: what it needed next was kept for it');
    assert.deepEqual(env.logged('warn', /encoder failed/), []);
    assert.ok(flacLane().fedTo > behind + 30 * SECOND, 'and it has caught up');
    const next = flac.audio.at(-1);
    assert.equal(next.ts, env.scheduler.originUs + us(readFrame(next.data).index), 'its speaker is back on the timeline');
    assert.ok(next.ts > env.clock.us);

    // Over a minute of it: more than is kept for anyone.
    env.encoders.made[0].stall = true;
    await run(env, 70_000, 100);
    const kept = env.scheduler.snapshot().pcmBytes;
    assert.ok(kept <= (2 * HORIZON_MS / 1000 + 1) * SECOND * 4, `${Math.round(kept / SECOND / 4)} s of audio are held`);
    env.encoders.stallNext = true;   // and the ffmpeg that replaces it takes a second over its first audio, as one that is starting can
    env.encoders.made[0].resume();
    await settle();
    assert.equal(env.encoders.made.length, 2, 'it is started again');
    assert.equal(env.logged('warn', /was let go before it could be encoded/).length, 1);
    // From what is about to play. Its speaker's audio ended long ago: going on from there would be encoding
    // half a minute nobody can play, from audio that is being let go while it is read.
    assert.ok(flacLane().fedTo > env.scheduler.snapshot().playheadFrame, 'the new one begins ahead of what is playing');
    await run(env, 1000, 100);
    env.encoders.made[1].resume();
    await settle();
    assert.equal(env.encoders.made.length, 2, 'and it is not given up on for being slow to start');
    assert.equal(env.logged('warn', /encoder failed/).length, 1);
    const sent = flac.audio.length;
    await run(env, 1000, 100);
    assert.ok(flac.audio.length > sent);
    assert.equal(flac.audio.at(-1).ts, env.scheduler.originUs + us(readFrame(flac.audio.at(-1).data).index));
    assert.deepEqual(flac.kinds(), ['start'], 'on the stream it had');
    assertContinuous(pcm);
  });

  test('an old encoder that never finishes is ended after a while, and the lane gets its new one', async () => {
    const env = setup({ tracks: { '/a': { frames: 3 * SECOND, marker: 1 }, '/b': { frames: 40 * SECOND, marker: 2 } }, order: ['/a'] });
    const flac = fakeSpeaker('flac', { formats: [FLAC] });
    env.scheduler.add(flac);
    env.encoders.holdEndNext = true;
    env.scheduler.start(env.first);
    await settle();
    const origin = env.scheduler.originUs;
    await run(env, 2900);
    env.following.push('/b');
    env.scheduler.queueChanged();
    await run(env, 1500);
    assert.equal(env.encoders.made.length, 1, 'still waiting for the last frames of the first track');
    assert.equal(env.timers.fire(STALL_MS), 1);
    await settle();
    assert.equal(env.encoders.made[0].state, 'stopped', 'the ffmpeg that hung is ended');
    assert.equal(env.encoders.made.length, 2);
    assert.equal(env.logged('warn', /ffmpeg has not finished flac\/44100\/2\/16 for 15 s; ending it/).length, 1);
    await run(env, 2000);
    const second = flac.audio.filter((chunk) => readFrame(chunk.data).marker === 2);
    assert.ok(second.length > 10, 'and the speaker gets the new track');
    for (const chunk of second) { assert.equal(chunk.ts, origin + us(3 * SECOND + readFrame(chunk.data).index)); }
    assert.deepEqual(flac.kinds(), ['start']);
  });

  test('three that cannot be played after one that could: what is left of it plays out, and then the reason is given', async () => {
    const tracks = { '/a': { frames: 10 * SECOND, marker: 1 }, '/x': { fail: 'start' }, '/y': { fail: 'start' }, '/z': { fail: 'start' }, '/never': { frames: SECOND, marker: 9 } };
    const env = setup({ tracks, order: ['/a', '/x', '/y', '/z', '/never'] });
    const speaker = fakeSpeaker('kitchen');
    env.scheduler.add(speaker);
    env.scheduler.start(env.first);
    await settle();
    const origin = env.scheduler.originUs;
    await run(env, 5500);   // into its last five seconds: the queue has been asked, three times
    assert.deepEqual(env.happened('failed').map(([, id]) => id), ['/x', '/y', '/z']);
    assert.equal(env.scheduler.phase, 'playing', 'the track that could be played is still playing');
    assert.deepEqual(speaker.kinds(), ['start']);
    assert.deepEqual(env.happened('ended'), []);
    assert.ok(env.events.some(([kind, level, msg]) => kind === 'log' && level === 'warn' && /stopping when what is left has played/.test(msg)));
    env.clock.us = origin + us(10 * SECOND) - 1000;
    env.scheduler.tick();
    assert.equal(env.scheduler.phase, 'playing');
    env.clock.us = origin + us(10 * SECOND);
    env.scheduler.tick();
    assert.equal(env.scheduler.phase, 'idle');
    assert.deepEqual(speaker.kinds(), ['start', 'end']);
    assert.equal(speaker.audio.reduce((n, chunk) => n + chunk.data.length / 4, 0), 10 * SECOND, 'every frame of it was sent');
    assert.deepEqual(env.happened('finished'), [['finished', '/a', { completed: true, playedFrames: 10 * SECOND }]]);
    assert.equal(env.happened('ended').length, 1);
    assert.match(env.happened('ended')[0][1], /could not decode/);
    assert.deepEqual(env.library.opened.map((d) => d.file), ['/a', '/x', '/y', '/z'], 'the fifth was never tried');
  });

  test('a speaker whose buffer cannot hold one chunk is sent nothing, and the log says why, once', async () => {
    const env = setup({ tracks: { '/a': { frames: 10 * SECOND, marker: 1 } }, order: ['/a'] });
    const tiny = fakeSpeaker('tiny', { capacity: PCM_CHUNK_BYTES - 1 });
    const fine = fakeSpeaker('fine', { capacity: PCM_CHUNK_BYTES });
    env.scheduler.add(tiny);
    env.scheduler.add(fine);
    env.scheduler.start(env.first);
    await settle();
    await run(env, 1000);
    assert.deepEqual(tiny.log, [], 'not even told that a stream begins');
    assert.ok(fine.audio.length > 0, 'one whose buffer holds exactly one chunk is sent one at a time');
    const said = env.events.filter(([kind, level, msg]) => kind === 'log' && level === 'warn' && /cannot be sent any audio/.test(msg));
    assert.equal(said.length, 1);
    assert.match(said[0][2], /^tiny: a chunk of pcm\/44100\/2\/16 is 8833 bytes and its buffer holds 8832/);
  });
});

describe('multiroom scheduler: speakers that change', { timeout: 60_000 }, () => {
  test('one that stops being available loses its stream; when it is back it joins like a late one', async () => {
    const env = setup({ tracks: { '/a': { frames: 60 * SECOND, marker: 1 } }, order: ['/a'] });
    const speaker = fakeSpeaker('tv');
    env.scheduler.add(speaker);
    env.scheduler.start(env.first);
    await settle();
    await run(env, 500);
    speaker.isReady = false;
    env.scheduler.changed(speaker);
    assert.deepEqual(speaker.kinds(), ['start', 'end']);
    const sent = speaker.audio.length;
    await run(env, 500);
    assert.equal(speaker.audio.length, sent);

    speaker.isReady = true;
    env.scheduler.changed(speaker);
    await run(env, 100);
    assert.deepEqual(speaker.kinds(), ['start', 'end', 'start']);
    assert.ok(speaker.audio[sent].ts >= env.clock.us - 100_000 + SAFETY_LEAD_MS * 1000);
  });

  test('the group is told when a speaker begins to be sent audio, and when one stops while the playback goes on', async () => {
    // The group's state says which of its speakers play. A speaker's first chunk goes out some time after
    // whatever put it on the timeline (a tick later, an encoder's start later, when its socket has drained),
    // so that moment is one the group has to hear of: `told` is what each speaker was at each telling.
    const told = [];
    const all = [];
    const env = setup({ tracks: { '/a': { frames: 60 * SECOND, marker: 1 } }, order: ['/a'], hooks: { streaming: () => { told.push(all.map((speaker) => speaker.streaming)); } } });
    const first = fakeSpeaker('first', { formats: [PCM, FLAC] });
    all.push(first);
    env.scheduler.add(first);
    env.scheduler.start(env.first);
    assert.deepEqual(told, [], 'nothing while the start is prepared');
    await settle();
    assert.deepEqual(told, [[true]], 'with its first chunk: it is on a stream by the time the group hears of it');
    await run(env, 500);
    assert.equal(told.length, 1, 'once for a stream, not for every chunk of it');

    // One that joins a group that is playing: when its own first chunk goes out, not when it was added.
    const late = fakeSpeaker('late');
    late.backlog = SOCKET_HIGH_WATER_BYTES + 1;
    all.push(late);
    env.scheduler.add(late);
    await run(env, 300);
    assert.deepEqual([late.streaming, told.length], [false, 1], 'its socket is busy: nothing has been sent to it, and nothing is told');
    late.backlog = 0;
    await run(env, 100);
    assert.deepEqual(told.slice(1), [[true, true]]);

    // Another format on a stream that goes on is not a stream that began.
    first.playerState.format = FLAC;
    env.scheduler.changed(first);
    await run(env, 3000);
    assert.deepEqual(first.kinds(), ['start', 'start']);
    assert.equal(told.length, 2);

    // One that stops being ready loses its stream while the others play on, and has one again when it is back.
    late.isReady = false;
    env.scheduler.changed(late);
    assert.deepEqual(told.slice(2), [[true, false]]);
    late.isReady = true;
    env.scheduler.changed(late);
    await run(env, 100);
    assert.deepEqual(told.slice(3), [[true, true]]);
    // One that is taken out is told its stream is over, and the group that it is.
    env.scheduler.remove(first);
    assert.deepEqual(told.slice(4), [[false, true]]);
    // One that was never sent anything had no stream to lose.
    const silent = fakeSpeaker('silent');
    silent.backlog = SOCKET_HIGH_WATER_BYTES + 1;
    env.scheduler.add(silent);
    await run(env, 100);
    env.scheduler.remove(silent);
    assert.equal(told.length, 5);
    // A stop is the group's own doing: it is not told what it asked for.
    env.scheduler.stop();
    assert.equal(told.length, 5);
    assert.deepEqual(late.kinds(), ['start', 'end', 'start', 'end']);
    // And a group that does not care to hear has no such hook at all.
    const plain = setup({ tracks: { '/a': { frames: 60 * SECOND, marker: 1 } }, order: ['/a'], hooks: { streaming: undefined } });
    const alone = fakeSpeaker('alone');
    plain.scheduler.add(alone);
    plain.scheduler.start(plain.first);
    await settle();
    plain.scheduler.remove(alone);
    assert.deepEqual([alone.kinds(), plain.scheduler.phase], [['start', 'end'], 'playing']);
  });

  test('one that was sent nothing yet is told nothing when it is removed, or when it all stops', async () => {
    const env = setup({ tracks: { '/a': { frames: 60 * SECOND, marker: 1 } }, order: ['/a'] });
    const gone = fakeSpeaker('far away');
    const stays = fakeSpeaker('further away');
    for (const speaker of [gone, stays]) {
      speaker.backlog = SOCKET_HIGH_WATER_BYTES + 1;
      env.scheduler.add(speaker);
    }
    env.scheduler.start(env.first);
    await settle();
    await run(env, 100);
    env.scheduler.remove(gone);
    env.scheduler.stop();
    assert.deepEqual([gone.log, stays.log], [[], []], 'no stream/end for a stream that never began');
  });

  test('a change of state of one that is not in the group gives it nothing', async () => {
    const env = setup({ tracks: { '/a': { frames: 60 * SECOND, marker: 1 } }, order: ['/a'] });
    const member = fakeSpeaker('member');
    const stranger = fakeSpeaker('stranger');
    env.scheduler.add(member);
    env.scheduler.start(env.first);
    await settle();
    env.scheduler.changed(stranger);
    await run(env, 200);
    assert.deepEqual(stranger.log, []);
    assert.deepEqual(env.scheduler.snapshot().streams.map((stream) => stream.speaker), ['member']);
    // Nor one that was in it and has been taken out.
    env.scheduler.remove(member);
    env.scheduler.changed(member);
    await run(env, 200);
    assert.deepEqual(member.kinds(), ['start', 'end']);
  });

  test('one that asks for another format long after it was last sent anything starts from audio that is still there', async () => {
    const env = setup({ tracks: { '/a': { frames: 120 * SECOND, marker: 1 } }, order: ['/a'] });
    const phone = fakeSpeaker('phone', { formats: [PCM, FLAC] });
    env.scheduler.add(phone);
    env.scheduler.start(env.first);
    await settle();
    await run(env, 500);
    // Its connection is slow for ten seconds. What it holds runs out, and the audio that followed has been let go.
    phone.backlog = SOCKET_HIGH_WATER_BYTES + 1;
    await run(env, 10_000, 100);
    const lastEnd = framesOf(phone).at(-1) + PCM_CHUNK;
    assert.ok(lastEnd < env.scheduler.snapshot().playheadFrame - 5 * SECOND, 'what it was sent last has long played');
    phone.backlog = 0;
    phone.playerState.format = FLAC;
    env.scheduler.changed(phone);
    const changedAt = env.clock.us;
    await settle();
    await run(env, 1000);
    assert.equal(env.encoders.made.length, 1, 'one FLAC encoder, begun where there was audio for it');
    assert.deepEqual(env.logged('warn', /encoder failed/), []);
    assert.deepEqual(phone.kinds(), ['start', 'start']);
    const firstFlac = phone.audio.find((chunk) => chunk.data.length === FLAC_CHUNK * 4);
    assert.equal(firstFlac.ts, env.scheduler.originUs + us(readFrame(firstFlac.data).index), 'on the timeline');
    assert.ok(readFrame(firstFlac.data).index > lastEnd + 5 * SECOND, 'from what plays now, not from where it had got to');
    // As a speaker that joins late: its lead and a little more ahead of the moment it asked, to the frame.
    const ahead = firstFlac.ts - changedAt;
    assert.ok(ahead >= (SAFETY_LEAD_MS + LANE_START_MS) * 1000 && ahead < (SAFETY_LEAD_MS + LANE_START_MS) * 1000 + 30, `its first chunk is ${ahead / 1000} ms ahead`);
    assert.equal(env.scheduler.snapshot().underruns, 0);
  });

  test('one whose audio has run out and that asks for a format others are on joins them, like a speaker that comes late', async () => {
    const env = setup({ tracks: { '/a': { frames: 120 * SECOND, marker: 1 } }, order: ['/a'] });
    const flac = fakeSpeaker('flac', { formats: [FLAC] });
    const phone = fakeSpeaker('phone', { formats: [PCM, FLAC], capacity: 10 * PCM_CHUNK_BYTES });
    env.scheduler.add(flac);
    env.scheduler.add(phone);
    env.scheduler.start(env.first);
    await settle();
    await run(env, 2000);
    phone.backlog = SOCKET_HIGH_WATER_BYTES + 1;   // its connection is slow for three seconds: the half second it holds runs out
    await run(env, 3000);
    phone.backlog = 0;
    phone.playerState.format = FLAC;
    env.scheduler.changed(phone);
    const changedAt = env.clock.us;
    await settle();
    assert.deepEqual(env.scheduler.snapshot().lanes.map((lane) => [lane.format, lane.common]), [['flac/44100/2/16', true]], 'no encoder of its own: there is nothing it would lose');
    assert.equal(env.encoders.made.length, 1);
    await run(env, 1000);
    assert.deepEqual(phone.kinds(), ['start', 'start']);
    const firstFlac = phone.audio.find((chunk) => chunk.data.length === FLAC_CHUNK * 4);
    assert.ok(firstFlac.ts >= changedAt + SAFETY_LEAD_MS * 1000, 'from its lead ahead of the moment it asked');
    assert.ok(flac.audio.some((chunk) => chunk.ts === firstFlac.ts && chunk.data.equals(firstFlac.data)), 'the same chunks as the one that was on FLAC all along');
  });

  test('a lane at 48 kHz that begins in mid-stream is stamped from where it began', async () => {
    const FLAC48 = { codec: 'flac', sampleRate: 48000, channels: 2, bitDepth: 16 };
    const env = setup({ tracks: { '/a': { frames: 60 * SECOND, marker: 1 } }, order: ['/a'] });
    env.scheduler.add(fakeSpeaker('pcm'));
    env.scheduler.start(env.first);
    await settle();
    const origin = env.scheduler.originUs;
    await run(env, 3000);
    const hifi = fakeSpeaker('hifi', { formats: [FLAC48] });
    env.scheduler.add(hifi);
    // Its lane begins at the first frame of the master timeline that is its lead and 400 ms ahead.
    const at = Math.ceil((env.clock.us + (SAFETY_LEAD_MS + LANE_START_MS) * 1000 - origin) * 44100 / 1e6);
    await run(env, 500);
    assert.ok(hifi.audio.length >= 3);
    hifi.audio.forEach((chunk, k) => {
      assert.equal(chunk.ts, origin + Math.round(at * 1e6 / 44100 + k * FLAC_CHUNK * 1e6 / 48000), `chunk ${k}: by its own count of frames, from where its lane began`);
    });
  });

  test('one that is removed is told its stream is over, and its lane is closed when nobody else is on it', async () => {
    const env = setup({ tracks: { '/a': { frames: 60 * SECOND, marker: 1 } }, order: ['/a'] });
    const flac = fakeSpeaker('flac', { formats: [FLAC] });
    const pcm = fakeSpeaker('pcm');
    env.scheduler.add(flac);
    env.scheduler.add(pcm);
    env.scheduler.start(env.first);
    await settle();
    await run(env, 200);
    env.scheduler.remove(flac);
    assert.deepEqual(flac.kinds(), ['start', 'end']);
    assert.equal(env.encoders.made[0].state, 'stopped');
    assert.deepEqual(env.scheduler.snapshot().lanes.map((lane) => lane.format), ['pcm/44100/2/16']);
    // One that has gone without a word (its socket closed) is not written to.
    pcm.open = false;
    env.scheduler.remove(pcm);
    assert.deepEqual(pcm.kinds(), ['start']);
    assert.equal(env.scheduler.phase, 'playing', 'the group plays on with nobody in it');
  });

  test('one that asks for another format gets it on the same stream, from where its audio ended', async () => {
    const env = setup({ tracks: { '/a': { frames: 60 * SECOND, marker: 1 } }, order: ['/a'] });
    const speaker = fakeSpeaker('phone', { formats: [PCM, FLAC], capacity: 40 * PCM_CHUNK_BYTES });
    env.scheduler.add(speaker);
    env.scheduler.start(env.first);
    await settle();
    await run(env, 300);
    const lastPcm = speaker.audio.at(-1);
    const pcmEnd = lastPcm.ts + us(lastPcm.data.length / 4);

    speaker.playerState.format = FLAC;
    env.scheduler.changed(speaker);
    await run(env, 3000);
    assert.deepEqual(speaker.kinds(), ['start', 'start'], 'a second stream/start, and no end between');
    assert.equal(speaker.log.filter(([kind]) => kind === 'start')[1][1].codec, 'flac');
    const firstFlac = speaker.audio.find((chunk) => chunk.data.length === 4096 * 4);
    assert.equal(firstFlac.ts, pcmEnd, 'it goes on exactly where the other format stopped: nothing twice, and no gap');
    assert.deepEqual(env.scheduler.snapshot().lanes.map((lane) => lane.format), ['flac/44100/2/16'], 'the lane nobody is on was closed');
  });

  test('one that asks for a format another speaker is on already gets it without a hole: on a lane of its own when the chunks do not line up', async () => {
    const env = setup({ tracks: { '/a': { frames: 60 * SECOND, marker: 1 } }, order: ['/a'] });
    const other = fakeSpeaker('pcm only');
    const phone = fakeSpeaker('phone', { formats: [FLAC, PCM], capacity: 400_000 });
    env.scheduler.add(other);
    env.scheduler.add(phone);
    env.scheduler.start(env.first);
    await settle();
    await run(env, 600);
    const lanes = () => env.scheduler.snapshot().lanes.map((lane) => `${lane.format} ${lane.common ? 'shared' : 'its own'}`).sort();
    assert.deepEqual(lanes(), ['flac/44100/2/16 shared', 'pcm/44100/2/16 shared']);
    const lastFlac = phone.audio.at(-1);
    const flacEnd = readFrame(lastFlac.data).index + lastFlac.data.length / 4;
    assert.notEqual(flacEnd % PCM_CHUNK, 0, 'its audio ends between two chunks of the PCM lane');

    phone.playerState.format = PCM;
    env.scheduler.changed(phone);
    await run(env, 3000);
    assert.deepEqual(phone.kinds(), ['start', 'start'], 'a second stream/start, and no end between');
    // Every frame once, in order: nothing twice, and nothing missing where the format changes.
    let expected = 0;
    for (const chunk of phone.audio) {
      assert.equal(readFrame(chunk.data).index, expected, 'no hole and no overlap');
      assert.equal(chunk.ts, env.scheduler.originUs + us(expected));
      expected += chunk.data.length / 4;
    }
    assert.ok(expected > flacEnd + 10 * PCM_CHUNK, 'and it went on in the new format');
    assert.deepEqual(lanes(), ['pcm/44100/2/16 its own', 'pcm/44100/2/16 shared'], 'the lane nobody is on was closed, and the phone has one to itself');
    assertContinuous(other);

    // When it is gone, so is its lane, and the one the others share is still the one a newcomer joins.
    env.scheduler.remove(phone);
    assert.deepEqual(lanes(), ['pcm/44100/2/16 shared']);
    const third = fakeSpeaker('third');
    env.scheduler.add(third);
    await run(env, 200);
    assert.deepEqual(lanes(), ['pcm/44100/2/16 shared'], 'no second encoder for a format that has one');
    assert.ok(third.audio.length > 0);
    assert.ok(other.audio.some((chunk) => chunk.ts === third.audio[0].ts && chunk.data.equals(third.audio[0].data)), 'the same chunks as the one who was there');
  });

  test('when this thread was held up, what is already due is skipped and the speaker is caught up from ahead', async () => {
    const env = setup({ tracks: { '/a': { frames: 120 * SECOND, marker: 1 } }, order: ['/a'] });
    // A buffer of one second: after a long stall it has run dry.
    const speaker = fakeSpeaker('small', { capacity: 20 * PCM_CHUNK_BYTES });
    env.scheduler.add(speaker);
    env.scheduler.start(env.first);
    await settle();
    await run(env, 2000);
    const sent = speaker.audio.length;
    env.clock.advanceMs(5000);   // nothing ran for five seconds
    env.scheduler.tick();
    await run(env, 100);
    const next = speaker.audio[sent];
    assert.ok(next.ts >= env.clock.us - 100_000 + SAFETY_LEAD_MS * 1000, 'the next chunk it gets is ahead again');
    assert.equal(env.scheduler.snapshot().underruns, 1);
    assert.deepEqual(speaker.kinds(), ['start']);
    assert.equal(next.ts, env.scheduler.originUs + us(readFrame(next.data).index), 'still on the timeline');
  });
});

describe('multiroom scheduler: what is heard when (the timeline)', { timeout: 60_000 }, () => {
  const TWO = { '/a': { frames: 8 * SECOND + 1234, marker: 1 }, '/b': { frames: 6 * SECOND, marker: 2 } };
  const boundary = 8 * SECOND + 1234;
  /** A scheduler that notes every time it says its timeline has changed, with what the timeline was at that moment. */
  function watched(options) {
    const told = [];
    const env = setup({ ...options, hooks: { timeline: () => told.push(env.scheduler.timeline()), ...options.hooks } });
    return { env, told };
  }
  /** The time stamp of the chunk that holds this frame of this track, and where in the chunk the frame is. */
  function chunkWith(speaker, marker, index) {
    for (const chunk of speaker.audio) {
      for (let frame = 0; frame < chunk.data.length / 4; frame++) {
        const at = readFrame(chunk.data, frame);
        if (at.marker === marker && at.index === index) { return { ts: chunk.ts, frame }; }
      }
    }
    return null;
  }

  test('nothing is played: there is no timeline', () => {
    const { env, told } = watched({ tracks: ONE, order: ['/a'] });
    assert.equal(env.scheduler.timeline(), null);
    assert.deepEqual(told, []);
  });

  test('while a start is prepared it says where it will begin, and not yet when', async () => {
    const { env, told } = watched({ tracks: ONE, order: ['/a'], hold: true });
    env.scheduler.add(fakeSpeaker('flac', { formats: [FLAC] }));
    env.scheduler.start({ item: env.items['/a'], frame: 3 * SECOND });
    assert.deepEqual(env.scheduler.timeline(), { pinned: false, tracks: [{ item: env.items['/a'], frame: 3 * SECOND }] });
    await settle();
    assert.equal(env.scheduler.phase, 'preparing');
    assert.deepEqual(env.scheduler.timeline(), { pinned: false, tracks: [{ item: env.items['/a'], frame: 3 * SECOND }] });
    assert.deepEqual(told, [], 'nothing is known yet that was not known when it was asked to start');
  });

  test('once it is pinned it says when the first frame is heard, and tells the group so, once', async () => {
    const { env, told } = watched({ tracks: ONE, order: ['/a'] });
    const speaker = fakeSpeaker('kitchen');
    env.scheduler.add(speaker);
    env.scheduler.start({ item: env.items['/a'], frame: 2 * SECOND });
    await settle();
    const origin = env.scheduler.originUs;
    assert.deepEqual(env.scheduler.timeline(), { pinned: true, tracks: [{ item: env.items['/a'], frame: 2 * SECOND, atUs: origin }] });
    assert.deepEqual(told, [{ pinned: true, tracks: [{ item: env.items['/a'], frame: 2 * SECOND, atUs: origin }] }]);
    assert.ok(origin > env.clock.us, 'a moment that is still to come when it is told');
    // That is the moment the speaker is to play that very frame at.
    assert.deepEqual(chunkWith(speaker, 1, 2 * SECOND), { ts: origin, frame: 0 });
    await run(env, 3000);
    assert.equal(told.length, 1, 'time passing is not a change');
    assert.deepEqual(env.scheduler.timeline().tracks, [{ item: env.items['/a'], frame: 2 * SECOND, atUs: origin }], 'and the track is said the same way however long it has played');
  });

  test('the next track is on it a few seconds before it is heard, with the time its first frame is heard', async () => {
    const { env, told } = watched({ tracks: TWO, order: ['/a', '/b'] });
    const speaker = fakeSpeaker('kitchen');
    env.scheduler.add(speaker);
    env.scheduler.start(env.first);
    await settle();
    const origin = env.scheduler.originUs;
    await run(env, 2000);
    assert.equal(env.scheduler.timeline().tracks.length, 1, 'six seconds before the end the queue can still change');
    assert.equal(told.length, 1);
    await run(env, 2000);
    const change = origin + us(boundary);
    assert.deepEqual(env.scheduler.timeline(), { pinned: true, tracks: [
      { item: env.items['/a'], frame: 0, atUs: origin },
      { item: env.items['/b'], frame: 0, atUs: change },
    ] });
    assert.equal(told.length, 2, 'the group is told when the track is put on the timeline');
    assert.deepEqual(told[1].tracks.map((track) => track.item.id), ['/a', '/b']);
    const ahead = (change - env.asked[0].atUs) / 1000;
    assert.ok(ahead > 0 && ahead <= COMMIT_MS, `it is known ${ahead} ms before it is heard`);

    // The speaker is to play the first frame of the second track at exactly that time.
    await run(env, 3000);
    const first = chunkWith(speaker, 2, 0);
    assert.equal(first.ts + us(first.frame), change);
  });

  test('the track that has played is off it once a tick has seen it end, and the list is by time meanwhile', async () => {
    const { env } = watched({ tracks: TWO, order: ['/a', '/b'] });
    env.scheduler.add(fakeSpeaker('kitchen'));
    env.scheduler.start(env.first);
    await settle();
    const origin = env.scheduler.originUs;
    const change = origin + us(boundary);
    await run(env, 8000);
    // Past the change, with no tick in between: the list still begins with the track the last tick found playing.
    env.clock.us = change + 5000;
    const stale = env.scheduler.timeline().tracks;
    assert.deepEqual(stale.map((track) => [track.item.id, track.atUs]), [['/a', origin], ['/b', change]]);
    assert.equal(stale.filter((track) => track.atUs <= env.clock.us).at(-1).item.id, '/b', 'whoever asks picks by the time');
    env.scheduler.tick();
    assert.deepEqual(env.scheduler.timeline().tracks, [{ item: env.items['/b'], frame: 0, atUs: change }]);
  });

  test('a track that could not be played is not on it: what follows it is, at the time the gap would have begun', async () => {
    const tracks = { '/a': { frames: 8 * SECOND, marker: 1 }, '/broken': { fail: 'start' }, '/c': { frames: 6 * SECOND, marker: 3 } };
    const { env, told } = watched({ tracks, order: ['/a', '/broken', '/c'] });
    env.scheduler.add(fakeSpeaker('kitchen'));
    env.scheduler.start(env.first);
    await settle();
    const origin = env.scheduler.originUs;
    await run(env, 4000);
    assert.deepEqual(env.scheduler.timeline().tracks.map((track) => [track.item.id, track.atUs]), [['/a', origin], ['/c', origin + us(8 * SECOND)]]);
    assert.deepEqual(env.happened('failed').map(([, id]) => id), ['/broken']);
    assert.deepEqual(told.at(-1).tracks.map((track) => track.item.id), ['/a', '/c']);
  });

  test('a file that decodes to nothing is not on it either: it has been read, and there is nothing of it to hear', async () => {
    const tracks = { '/a': { frames: 8 * SECOND, marker: 1 }, '/empty': { frames: 0, marker: 7 }, '/c': { frames: 6 * SECOND, marker: 3 } };
    const { env, told } = watched({ tracks, order: ['/a', '/empty', '/c'] });
    env.scheduler.add(fakeSpeaker('kitchen'));
    env.scheduler.start(env.first);
    await settle();
    const origin = env.scheduler.originUs;
    await run(env, 4000);
    assert.deepEqual(env.happened('failed'), [['failed', '/empty', 'there is no audio in this file']]);
    assert.deepEqual(env.scheduler.timeline().tracks.map((track) => [track.item.id, track.atUs]), [['/a', origin], ['/c', origin + us(8 * SECOND)]]);
    for (const line of told) { assert.equal(line.tracks.some((track) => track.item.id === '/empty'), false, 'at no moment was it said to be on the timeline'); }
  });

  test('a start whose first track cannot be played: while the next is prepared it is that one the timeline begins with, as the place says', async () => {
    const tracks = { '/broken': { fail: 'start' }, '/a': { frames: 8 * SECOND, marker: 1 } };
    const { env, told } = watched({ tracks, order: ['/broken', '/a'] });
    env.scheduler.add(fakeSpeaker('kitchen'));
    env.library.held = true;        // every decoder answers only when it is told to
    env.scheduler.start(env.first);
    await settle();
    assert.deepEqual(env.scheduler.timeline(), { pinned: false, tracks: [{ item: env.items['/broken'], frame: 0 }] }, 'not known to be broken yet');
    env.library.release();          // it answers: it cannot be decoded
    env.library.held = true;        // and the one opened in its place is slow to answer
    await settle();
    assert.equal(env.scheduler.phase, 'preparing');
    assert.deepEqual(env.scheduler.position(), { item: env.items['/a'], frame: 0 });
    assert.deepEqual(env.scheduler.timeline(), { pinned: false, tracks: [{ item: env.items['/a'], frame: 0 }] });
    assert.deepEqual(told, [{ pinned: false, tracks: [{ item: env.items['/a'], frame: 0 }] }], 'the group is told that the start will begin with another track');
    env.library.release();
    await settle();
    assert.deepEqual(env.scheduler.timeline(), { pinned: true, tracks: [{ item: env.items['/a'], frame: 0, atUs: env.scheduler.originUs }] });
    assert.equal(told.length, 2, 'and once more, when the time was known');
  });

  test('a seek to the very end of a track: the start will begin with the next one, and the group is told so though nothing failed', async () => {
    const { env, told } = watched({ tracks: TWO, order: ['/a', '/b'] });
    env.scheduler.add(fakeSpeaker('kitchen'));
    env.scheduler.start(env.first);
    await settle();
    await run(env, 1000);
    env.library.held = true;        // every decoder answers only when it is told to
    env.scheduler.jump({ item: env.items['/a'], frame: boundary });
    await settle();
    assert.deepEqual(env.scheduler.timeline(), { pinned: false, tracks: [{ item: env.items['/a'], frame: boundary }] }, 'where it was sent');
    assert.equal(told.length, 1, 'the group asked for the seek: it is not told of it');
    env.library.release();          // it answers: the track has nothing from there on, which is no failure
    env.library.held = true;        // and the track that follows is slow to answer
    await settle();
    assert.equal(env.scheduler.phase, 'preparing');
    assert.deepEqual(env.happened('failed'), []);
    assert.deepEqual(env.scheduler.timeline(), { pinned: false, tracks: [{ item: env.items['/b'], frame: 0 }] });
    assert.deepEqual(told.slice(1), [{ pinned: false, tracks: [{ item: env.items['/b'], frame: 0 }] }], 'what is shown of the place has changed, and nothing else would say so before the audio is there');
    env.library.release();
    await settle();
    assert.deepEqual(env.scheduler.timeline(), { pinned: true, tracks: [{ item: env.items['/b'], frame: 0, atUs: env.scheduler.originUs }] });
    assert.equal(told.length, 3);
  });

  test('a track that follows one with audio in it, taken while a start is still prepared, changes nothing of where the start begins: nothing is told', async () => {
    // "/short" is decoded whole before the first chunk is there, and "/b" is opened behind it.
    const tracks = { '/short': { frames: SECOND, marker: 5 }, '/b': { frames: 6 * SECOND, marker: 2 } };
    const { env, told } = watched({ tracks, order: ['/short', '/b'], hold: true });
    env.scheduler.add(fakeSpeaker('flac', { formats: [FLAC] }));
    env.scheduler.start(env.first);
    await settle();
    assert.equal(env.scheduler.phase, 'preparing');
    assert.deepEqual(env.scheduler.committed(), ['/short', '/b'], 'both are taken');
    assert.deepEqual(env.scheduler.timeline(), { pinned: false, tracks: [{ item: env.items['/short'], frame: 0 }] });
    assert.deepEqual(told, []);
  });

  test('a track that begins in its middle says so', async () => {
    const { env } = watched({ tracks: TWO, order: ['/a', { file: '/b', frame: 2 * SECOND }] });
    env.scheduler.add(fakeSpeaker('kitchen'));
    env.scheduler.start(env.first);
    await settle();
    await run(env, 4000);
    assert.deepEqual(env.scheduler.timeline().tracks[1], { item: env.items['/b'], frame: 2 * SECOND, atUs: env.scheduler.originUs + us(boundary) });
  });

  test('a seek: no time again while it is prepared, then the new one', async () => {
    const { env, told } = watched({ tracks: TWO, order: ['/a', '/b'] });
    env.scheduler.add(fakeSpeaker('kitchen'));
    env.scheduler.start(env.first);
    await settle();
    const before = env.scheduler.originUs;
    await run(env, 3000);
    env.scheduler.jump({ item: env.items['/a'], frame: SECOND });
    assert.deepEqual(env.scheduler.timeline(), { pinned: false, tracks: [{ item: env.items['/a'], frame: SECOND }] });
    assert.equal(told.length, 1, 'the group asked for the seek: it is not told of it');
    await settle();
    const origin = env.scheduler.originUs;
    assert.ok(origin > before);
    assert.deepEqual(env.scheduler.timeline(), { pinned: true, tracks: [{ item: env.items['/a'], frame: SECOND, atUs: origin }] });
    assert.equal(told.length, 2);
    assert.deepEqual(told[1], { pinned: true, tracks: [{ item: env.items['/a'], frame: SECOND, atUs: origin }] });
  });

  test('a seek to the last seconds of a track: what follows is on the timeline as soon as the place is', async () => {
    const { env, told } = watched({ tracks: TWO, order: ['/a', '/b'] });
    env.scheduler.add(fakeSpeaker('kitchen'));
    env.scheduler.start(env.first);
    await settle();
    await run(env, 1000);
    env.scheduler.jump({ item: env.items['/a'], frame: 6 * SECOND });
    await settle();
    const origin = env.scheduler.originUs;
    assert.deepEqual(env.scheduler.timeline().tracks, [
      { item: env.items['/a'], frame: 6 * SECOND, atUs: origin },
      { item: env.items['/b'], frame: 0, atUs: origin + us(boundary - 6 * SECOND) },
    ]);
    assert.deepEqual(told.slice(1).map((line) => line.tracks.length), [1, 2], 'told of the place, and then of what follows it');
  });

  test('a track queued after the last one was taken for the end is on it once its first audio is there', async () => {
    const { env, told } = watched({ tracks: TWO, order: ['/a'] });
    env.scheduler.add(fakeSpeaker('kitchen'));
    env.scheduler.start(env.first);
    await settle();
    const origin = env.scheduler.originUs;
    await run(env, 5000);
    assert.equal(env.asked.length, 1, 'the queue was asked, and had nothing');
    assert.equal(env.scheduler.timeline().tracks.length, 1);
    env.following.push('/b');
    env.scheduler.queueChanged();
    assert.equal(env.scheduler.timeline().tracks.length, 1, 'taken from the queue, and nothing of it decoded yet');
    assert.equal(told.length, 1);
    await settle();
    assert.deepEqual(env.scheduler.timeline().tracks.map((track) => [track.item.id, track.atUs]), [['/a', origin], ['/b', origin + us(boundary)]]);
    assert.equal(told.length, 2);
  });

  test('a track is on it when its first audio has been decoded, not when it is taken from the queue', async () => {
    const { env, told } = watched({ tracks: TWO, order: ['/a', '/b'] });
    env.scheduler.add(fakeSpeaker('kitchen'));
    env.scheduler.start(env.first);
    await settle();
    await run(env, 3000);
    // From here the decoder of whatever is opened next answers only when it is told to.
    env.library.held = true;
    await run(env, 1000);
    assert.equal(env.asked.length, 1, 'the next track has been taken from the queue');
    assert.deepEqual(env.scheduler.committed(), ['/a', '/b']);
    assert.deepEqual(env.scheduler.timeline().tracks.map((track) => track.item.id), ['/a'], 'and it may still turn out that it cannot be played');
    assert.equal(told.length, 1);
    env.library.held = false;
    env.library.release();
    await settle();
    assert.deepEqual(env.scheduler.timeline().tracks.map((track) => track.item.id), ['/a', '/b']);
    assert.equal(told.length, 2);
  });

  test('stopped, there is none again, and nothing more is told', async () => {
    const { env, told } = watched({ tracks: ONE, order: ['/a'] });
    env.scheduler.add(fakeSpeaker('kitchen'));
    env.scheduler.start(env.first);
    await settle();
    env.scheduler.stop();
    assert.equal(env.scheduler.timeline(), null);
    await settle();
    assert.equal(told.length, 1);
  });

  test('a group that has no use for it is not asked to take it: the hook is optional', async () => {
    const env = setup({ tracks: TWO, order: ['/a', '/b'] });
    env.scheduler.add(fakeSpeaker('kitchen'));
    env.scheduler.start(env.first);
    await settle();
    await run(env, 9000);
    assert.equal(env.scheduler.phase, 'playing');
    assert.deepEqual(env.happened('ended'), []);
  });
});
