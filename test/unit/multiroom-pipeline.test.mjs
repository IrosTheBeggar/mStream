/**
 * src/multiroom/pipeline/: the format table (formats.js), the decoder
 * (decoder.js) and the encoders (encoders.js), with a stand-in for ffmpeg
 * (test/helpers/fake-ffmpeg.mjs) whose every byte and exit the test decides.
 *
 * What only the real ffmpeg can show, such as what its arguments do, that a
 * full pipe really holds it back and that it dies with its owner, is in
 * test/integration/multiroom-pipeline.test.mjs. The frame splitter has a file
 * of its own, test/unit/multiroom-flac-split.test.mjs.
 *
 * What these pin:
 *
 *   formats   - the server can make exactly the twelve formats the spec
 *               requires, and says no to everything else without throwing
 *             - a chunk of any of them is within the 15 to 150 ms the spec
 *               allows, and a time is a position on the timeline, not a sum
 *               of rounded chunk lengths
 *   decoder   - ffmpeg's arguments, to the letter
 *             - read() gives exactly the frames asked for, in the order asked,
 *               however ffmpeg's bytes arrive; at the end what is left, then
 *               null
 *             - a failed ffmpeg is an error only after what it did decode has
 *               been read, and stop() is never an error
 *             - it stops reading ffmpeg's pipe at a mark and starts again
 *               below half of it, and a read that wants more than the mark is
 *               still answered
 *             - an ffmpeg that cannot be started is a DecodeError, whichever
 *               way the runtime reports it
 *   encoders  - the master format is cut into 50 ms chunks with no process,
 *               and a chunk never changes after it is given out
 *             - FLAC: the codec header before the first chunk, one frame to a
 *               chunk, the last frame at end(), each with its place in the
 *               output
 *             - write() waits for ffmpeg to take the audio, and says whether
 *               it was taken
 *             - an ffmpeg that stops, stops reading, or writes what is not the
 *               stream asked for is an EncodeError to every waiting and later
 *               write, and is killed
 *             - after stop() nothing more comes out, from inside a callback
 *               too
 *             - a callback that throws breaks the stream it was called for,
 *               as an EncodeError with what was thrown as its cause, and
 *               never reaches the event loop: in the engine that is fatal
 *   all of it - a logger that throws breaks nothing
 *             - runningFfmpeg() counts what has not gone yet, which is how a
 *               decoder or an encoder that nobody ended shows
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  MASTER, SAMPLE_RATES, CHANNEL_COUNTS, BIT_DEPTHS, PCM_CHUNK_MS, FLAC_BLOCK_SAMPLES, MIN_CHUNK_US, MAX_CHUNK_US,
  canProduce, sameFormat, isMaster, formatKey, bytesPerFrame, chunkFrames, framesToUs,
} from '../../src/multiroom/pipeline/formats.js';
import { createDecoder, decodeArgs, DecodeError, HIGH_WATER_BYTES } from '../../src/multiroom/pipeline/decoder.js';
import { createEncoder, encodeArgs, EncodeError } from '../../src/multiroom/pipeline/encoders.js';
import { parseStreamInfo } from '../../src/multiroom/pipeline/flac-split.js';
import { startFfmpeg, runningFfmpeg, safely, describeExit, lastWords } from '../../src/multiroom/pipeline/ffmpeg-process.js';
import { fakeFfmpeg, tick, until, settledSoon } from '../helpers/fake-ffmpeg.mjs';
import { flacStream, verbatimFrames, noisePcm } from '../helpers/flac-writer.mjs';

const format = (codec, sampleRate, channels, bitDepth) => ({ codec, sampleRate, channels, bitDepth });
const ALL = [];
for (const codec of ['pcm', 'flac']) {
  for (const sampleRate of [44100, 48000]) {
    for (const channels of [1, 2]) {
      for (const bitDepth of codec === 'pcm' ? [16] : [16, 24]) { ALL.push(format(codec, sampleRate, channels, bitDepth)); }
    }
  }
}

describe('multiroom pipeline: formats', () => {
  test('the server can make exactly the formats the spec requires of every server', () => {
    assert.equal(ALL.length, 12);
    for (const f of ALL) { assert.equal(canProduce(f), true, formatKey(f)); }
    assert.deepEqual([[...SAMPLE_RATES], [...CHANNEL_COUNTS], { ...BIT_DEPTHS }], [[44100, 48000], [1, 2], { pcm: [16], flac: [16, 24] }]);
    for (const no of [
      format('opus', 48000, 2, null), format('opus', 48000, 2, 16), format('aac', 44100, 2, 16),
      format('flac', 44100, 2, 32), format('flac', 44100, 2, 8), format('pcm', 44100, 2, 24), format('pcm', 44100, 2, 32),
      format('flac', 96000, 2, 24), format('pcm', 22050, 2, 16), format('pcm', 44100.5, 2, 16),
      format('flac', 44100, 3, 16), format('flac', 44100, 0, 16), format('pcm', 44100, 6, 16),
      format('pcm', '44100', 2, 16), format('pcm', 44100, '2', 16), format('pcm', 44100, 2, '16'),
      format('toString', 44100, 2, 16), format('constructor', 44100, 2, 16),
      {}, { codec: 'flac' }, null, undefined, 'flac', 44100, [],
    ]) {
      assert.equal(canProduce(no), false, JSON.stringify(no));
    }
  });

  test('the master is CD audio, one of them, and cannot be changed', () => {
    assert.deepEqual({ ...MASTER }, format('pcm', 44100, 2, 16));
    assert.equal(canProduce(MASTER), true);
    assert.equal(isMaster(format('pcm', 44100, 2, 16)), true);
    for (const other of ALL.filter((f) => formatKey(f) !== 'pcm/44100/2/16')) { assert.equal(isMaster(other), false, formatKey(other)); }
    assert.throws(() => { MASTER.sampleRate = 48000; }, TypeError);
  });

  test('a format as one word, and two formats compared field by field', () => {
    assert.equal(formatKey(format('flac', 48000, 1, 24)), 'flac/48000/1/24');
    assert.equal(new Set(ALL.map(formatKey)).size, 12);
    const one = format('flac', 44100, 2, 16);
    assert.equal(sameFormat(one, { ...one }), true);
    for (const field of ['codec', 'sampleRate', 'channels', 'bitDepth']) {
      assert.equal(sameFormat(one, { ...one, [field]: field === 'codec' ? 'pcm' : one[field] + 1 }), false, field);
    }
  });

  test('bytes in a frame', () => {
    assert.equal(bytesPerFrame(MASTER), 4);
    assert.equal(bytesPerFrame(format('pcm', 48000, 1, 16)), 2);
    assert.equal(bytesPerFrame(format('flac', 48000, 2, 24)), 6);
  });

  test('a chunk is 50 ms of PCM or one FLAC block, and always within what the spec allows', () => {
    assert.equal(PCM_CHUNK_MS, 50);
    assert.equal(FLAC_BLOCK_SAMPLES, 4096);
    assert.equal(chunkFrames(format('pcm', 44100, 2, 16)), 2205);
    assert.equal(chunkFrames(format('pcm', 48000, 1, 16)), 2400);
    assert.equal(chunkFrames(format('flac', 48000, 2, 24)), 4096);
    assert.equal(chunkFrames(format('flac', 44100, 1, 16)), 4096, 'the codec decides it, not the bit depth');
    assert.deepEqual([MIN_CHUNK_US, MAX_CHUNK_US], [15000, 150000]);
    for (const f of ALL) {
      const us = framesToUs(chunkFrames(f), f.sampleRate);
      assert.ok(us >= MIN_CHUNK_US && us <= MAX_CHUNK_US, `${formatKey(f)}: a chunk of ${us} us`);
    }
  });

  test('a time is a position on the timeline, in whole microseconds', () => {
    assert.equal(framesToUs(0, 44100), 0);
    assert.equal(framesToUs(44100, 44100), 1000000);
    assert.equal(framesToUs(1, 44100), 23);            // 22.68 rounds up
    assert.equal(framesToUs(4096, 44100), 92880);      // 92879.8
    assert.equal(framesToUs(4096, 48000), 85333);
    // A thousand FLAC chunks in: adding up each chunk's rounded length is 181 us late. The position is not.
    assert.equal(framesToUs(4096 * 1000, 44100), 92879819);
    assert.equal(framesToUs(4096, 44100) * 1000, 92880000);
    // Two days of audio is still exact.
    assert.equal(framesToUs(44100 * 172800, 44100), 172800 * 1e6);
  });
});

// ── the decoder ──────────────────────────────────────────────────────────────

const FILE = path.resolve('music', 'an album', '01 - a track.flac');

function startDecoder(options = {}) {
  const ff = fakeFfmpeg();
  const logs = [];
  const decoder = createDecoder({ ffmpegPath: 'the-ffmpeg', file: FILE, spawn: ff.spawn, log: (level, msg) => logs.push([level, msg]), ...options });
  return { decoder, ff, logs, proc: ff.proc };
}

const isDecodeError = (pattern) => (err) => {
  assert.ok(err instanceof DecodeError, `expected a DecodeError, got ${err?.name}: ${err?.message}`);
  assert.match(err.message, pattern);
  return true;
};

describe('multiroom pipeline: the decoder', { timeout: 30_000 }, () => {
  test('what it asks of ffmpeg', () => {
    assert.deepEqual(decodeArgs({ file: FILE }), [
      '-hide_banner', '-nostdin', '-loglevel', 'error',
      '-protocol_whitelist', 'file,pipe',
      '-i', `file:${FILE}`,
      '-map', '0:a:0',
      '-af', 'aformat=channel_layouts=mono|stereo,pan=stereo|FL=FL+FC|FR=FR+FC',
      '-f', 's16le', '-acodec', 'pcm_s16le', '-ar', '44100', '-ac', '2',
      'pipe:1',
    ]);
    // A start position is a seek in the input, in seconds, to the microsecond.
    const seek = decodeArgs({ file: FILE, startFrame: 12345 });
    assert.deepEqual(seek.slice(6, 10), ['-ss', '0.279932', '-i', `file:${FILE}`]);
    assert.equal(seek.length, decodeArgs({ file: FILE }).length + 2);
    assert.equal(decodeArgs({ file: FILE, startFrame: 44100 * 3600 * 3 })[7], '10800.000000');

    const { ff } = startDecoder({ startFrame: 44100 });
    assert.equal(ff.calls.length, 1);
    assert.equal(ff.calls[0].file, 'the-ffmpeg');
    assert.deepEqual(ff.calls[0].args, decodeArgs({ file: FILE, startFrame: 44100 }));
    assert.deepEqual(ff.calls[0].options, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  });

  test('read() gives exactly the frames asked for, however ffmpeg\'s bytes arrive', async () => {
    const { decoder, proc } = startDecoder();
    const pcm = noisePcm(5000, { seed: 2 });
    for (const [from, to] of [[0, 1], [1, 4], [4, 4101], [4101, 12000], [12000, 20000]]) { proc.stdout.write(pcm.subarray(from, to)); }
    assert.ok((await decoder.read(1)).equals(pcm.subarray(0, 4)));
    assert.ok((await decoder.read(1000)).equals(pcm.subarray(4, 4004)), 'frames that span pieces');
    assert.ok((await decoder.read(2500)).equals(pcm.subarray(4004, 14004)));
    assert.equal(decoder.delivered, 3501);
    assert.equal(decoder.pid, proc.pid);
    proc.exit(0);
    assert.ok((await decoder.read(100000)).equals(pcm.subarray(14004)), 'the end of the track: what is left');
    assert.equal(await decoder.read(1), null);
    assert.equal(await decoder.read(1), null);
    assert.equal(decoder.delivered, 5000);
    assert.equal(await decoder.done, null);
  });

  test('reads are answered in the order they were made', async () => {
    const { decoder, proc } = startDecoder();
    const pcm = noisePcm(35, { seed: 3 });
    const reads = [decoder.read(10), decoder.read(20), decoder.read(5)];
    proc.stdout.write(pcm.subarray(0, 50));
    proc.stdout.write(pcm.subarray(50));
    const [a, b, c] = await Promise.all(reads);
    assert.ok(a.equals(pcm.subarray(0, 40)));
    assert.ok(b.equals(pcm.subarray(40, 120)));
    assert.ok(c.equals(pcm.subarray(120, 140)));
  });

  test('a read waits for its frames, and for nothing else', async () => {
    const { decoder, proc } = startDecoder();
    const read = decoder.read(100);
    proc.stdout.write(Buffer.alloc(399));
    assert.equal(await settledSoon(read), false, 'one byte short of a hundred frames');
    proc.stdout.write(Buffer.alloc(1));
    assert.equal((await read).length, 400);
  });

  test('bytes that make no whole frame at the end are dropped', async () => {
    const { decoder, proc } = startDecoder();
    proc.stdout.write(Buffer.alloc(43, 7));   // ten frames and three bytes
    proc.exit(0);
    assert.equal((await decoder.read(100)).length, 40);
    assert.equal(await decoder.read(100), null);
    assert.equal(decoder.buffered, 0);
    assert.equal(decoder.delivered, 10);
  });

  test('exactly one frame left at the end is still given out', async () => {
    const { decoder, proc } = startDecoder();
    proc.stdout.write(Buffer.from([1, 2, 3, 4]));
    proc.exit(0);
    assert.deepEqual([...await decoder.read(100)], [1, 2, 3, 4]);
    assert.equal(await decoder.read(100), null);
  });

  test('a failed ffmpeg: what it decoded comes first, then the error, every time', async () => {
    const { decoder, proc } = startDecoder();
    proc.stdout.write(Buffer.alloc(40, 1));
    proc.stderr.write('[mov,mp4 @ 000001] stream 0, offset 0x2c: partial file\n');
    proc.stderr.write('Error demuxing input file 0: Invalid data found when processing input\n');
    proc.exit(69);
    assert.equal((await decoder.read(100)).length, 40);
    let caught;
    await assert.rejects(decoder.read(1), (err) => { caught = err; return isDecodeError(/exit code 69\): .*partial file \| Error demuxing input file 0: Invalid data found/)(err); });
    assert.equal(caught.code, 69);
    assert.equal(caught.signal, null);
    assert.match(caught.stderr, /^\[mov,mp4 @ 000001\]/);
    await assert.rejects(decoder.read(1), (err) => err === caught);
    assert.equal(await decoder.done, caught, 'done never rejects: it resolves to the error');
  });

  test('an ffmpeg that says nothing, and one that says a great deal', async () => {
    const quiet = startDecoder();
    quiet.proc.exit(1);
    await assert.rejects(quiet.decoder.read(1), isDecodeError(/exit code 1\): it gave no reason$/));

    const loud = startDecoder();
    for (let i = 0; i < 400; i++) { loud.proc.stderr.write(`[mp3 @ 1] overread, skip -${i} enddists\n`); }
    loud.proc.stderr.write('the last line it wrote\n');
    loud.proc.exit(1);
    let caught;
    await assert.rejects(loud.decoder.read(1), (err) => { caught = err; return err instanceof DecodeError; });
    assert.ok(caught.stderr.length <= 2000, 'only the end of what it wrote is kept');
    assert.match(caught.stderr, /the last line it wrote$/);
    assert.ok(caught.message.length < 500);
  });

  test('ffmpeg ended by something else is a failure too', async () => {
    const { decoder, proc } = startDecoder();
    proc.exit(null, 'SIGTERM');
    let caught;
    await assert.rejects(decoder.read(1), (err) => { caught = err; return isDecodeError(/killed by SIGTERM/)(err); });
    assert.equal(caught.signal, 'SIGTERM');
    assert.equal(caught.code, null);
  });

  test('complaints from a decode that got to the end are a debug line, not an error', async () => {
    const { decoder, proc, logs } = startDecoder();
    proc.stdout.write(Buffer.alloc(40));
    proc.stderr.write('[flac @ 000002] invalid residual\n');
    proc.exit(0);
    assert.equal((await decoder.read(10)).length, 40);
    assert.equal(await decoder.read(10), null);
    assert.equal(logs.length, 1);
    assert.equal(logs[0][0], 'debug');
    assert.ok(logs[0][1].includes(FILE) && logs[0][1].includes('invalid residual'));
  });

  test('stop(): the waiting read and every later one are null, ffmpeg is killed, and that is no error', async () => {
    const { decoder, proc } = startDecoder();
    proc.stdout.write(Buffer.alloc(200));
    await until(() => decoder.buffered === 200, 'the audio to arrive');
    const waiting = decoder.read(1000);
    const done = decoder.stop();
    assert.equal(decoder.buffered, 0, 'what was waiting is dropped');
    proc.stdout.write(Buffer.alloc(4000));    // still on its way when the stop came
    assert.equal(decoder.buffered, 0, 'and so is what arrives after it');
    assert.equal(await waiting, null);
    assert.deepEqual(proc.kills, ['SIGKILL']);
    assert.equal(await done, null, 'killed by us is not a failure');
    assert.equal(await decoder.read(1), null);
    assert.equal(decoder.stop(), done, 'a second stop() is the same promise');
    assert.deepEqual(proc.kills, ['SIGKILL']);
    assert.equal(decoder.delivered, 0);
  });

  test('a stopped decoder never rejects a read, even one whose ffmpeg had failed', async () => {
    const { decoder, proc } = startDecoder();
    proc.exit(1);
    let caught;
    await assert.rejects(decoder.read(1), (err) => { caught = err; return err instanceof DecodeError; });
    assert.equal(await decoder.stop(), caught, 'done still says what happened');
    assert.equal(await decoder.read(1), null);
    assert.equal(await decoder.read(1000), null);
    assert.deepEqual(proc.kills, [], 'there was nothing left to kill');
  });

  test('stop() lets go of an ffmpeg it was holding back', async () => {
    const { decoder, proc } = startDecoder({ highWaterBytes: 4000 });
    proc.stdout.write(Buffer.alloc(4000));
    await until(() => proc.stdout.isPaused(), 'the decoder to stop reading');
    proc.stdout.write(Buffer.alloc(100000));   // still in the pipe
    // 'close' comes only once the pipe is empty: a stop that left it unread would wait for ever.
    assert.equal(await decoder.stop(), null);
    assert.equal(decoder.buffered, 0);
  });

  test('it stops reading ffmpeg\'s pipe at the mark, and starts again below half of it', async () => {
    assert.equal(HIGH_WATER_BYTES, 512 * 1024);
    const { decoder, proc } = startDecoder({ highWaterBytes: 4000 });
    proc.stdout.write(Buffer.alloc(3999));
    await until(() => decoder.buffered === 3999, 'the audio to arrive');
    assert.equal(proc.stdout.isPaused(), false, 'one byte under the mark');
    proc.stdout.write(Buffer.alloc(1));
    await until(() => proc.stdout.isPaused(), 'the decoder to stop reading at the mark');

    proc.stdout.write(Buffer.alloc(8000));
    for (let i = 0; i < 5; i++) { await tick(); }
    assert.equal(decoder.buffered, 4000, 'what ffmpeg writes now stays in the pipe');

    await decoder.read(499);                    // 2004 bytes are left: four over half the mark
    assert.equal(proc.stdout.isPaused(), true);
    await decoder.read(1);                      // exactly half
    assert.equal(proc.stdout.isPaused(), false);
    await until(() => decoder.buffered === 10000, 'the pipe to be read again');
    assert.equal(proc.stdout.isPaused(), true, 'and it is over the mark again');
  });

  test('a read that wants more than the mark is still answered', async () => {
    const { decoder, proc } = startDecoder({ highWaterBytes: 4000 });
    proc.stdout.write(Buffer.alloc(4000));
    await until(() => proc.stdout.isPaused(), 'the decoder to stop reading');
    proc.stdout.write(Buffer.alloc(8000));
    const big = decoder.read(5000);             // 20000 bytes: five times the mark
    assert.equal(proc.stdout.isPaused(), false, 'a waiting read reads on');
    proc.stdout.write(Buffer.alloc(7999));
    assert.equal(await settledSoon(big), false);
    assert.equal(proc.stdout.isPaused(), false);
    proc.stdout.write(Buffer.alloc(1));
    assert.equal((await big).length, 20000);
  });

  test('an ffmpeg that cannot be started is a DecodeError, however the runtime says so', async () => {
    // The runtime refuses the arguments outright.
    const thrown = createDecoder({ ffmpegPath: 'the-ffmpeg', file: FILE, spawn: () => { throw new Error('spawn EINVAL'); } });
    assert.equal(thrown.pid, null);
    await assert.rejects(thrown.read(1), isDecodeError(/^could not start ffmpeg: spawn EINVAL$/));
    assert.ok((await thrown.done) instanceof DecodeError);
    assert.ok((await thrown.stop()) instanceof DecodeError, 'stop() after that changes nothing');

    // No such binary: an 'error' event from a child that has no pid. Some runtimes follow it with 'close', some do not.
    for (const thenClose of [false, true]) {
      const ff = fakeFfmpeg();
      const decoder = createDecoder({
        ffmpegPath: 'the-ffmpeg',
        file: FILE,
        spawn: (...args) => {
          const proc = ff.spawn(...args);
          proc.pid = undefined;
          setImmediate(() => {
            proc.emit('error', Object.assign(new Error('spawn the-ffmpeg ENOENT'), { code: 'ENOENT' }));
            if (thenClose) { proc.exit(-2); }
          });
          return proc;
        },
      });
      const waiting = decoder.read(1);
      await assert.rejects(waiting, isDecodeError(/^could not start ffmpeg: spawn the-ffmpeg ENOENT$/));
      await assert.rejects(decoder.read(1), DecodeError);
    }
  });

  test('an error from an ffmpeg that did start is logged, and decoding goes on', async () => {
    const { decoder, proc, logs } = startDecoder();
    proc.emit('error', new Error('kill EPERM'));
    proc.stdout.write(Buffer.alloc(8));
    assert.equal((await decoder.read(2)).length, 8);
    assert.deepEqual(logs.map(([level]) => level), ['warn']);
    assert.match(logs[0][1], /kill EPERM/);
    proc.exit(0);
    assert.equal(await decoder.read(1), null);
  });

  test('a logger that throws breaks nothing', async () => {
    const log = () => { throw new Error('the logger is down'); };
    // Complaints at the end of a clean decode, with a read waiting for that end.
    const clean = startDecoder({ log });
    clean.proc.stdout.write(Buffer.alloc(40));
    const [first, last] = [clean.decoder.read(10), clean.decoder.read(10)];
    clean.proc.stderr.write('[flac @ 000002] invalid residual\n');
    clean.proc.exit(0);
    assert.equal((await first).length, 40);
    assert.equal(await last, null, 'the read that waited for the end is answered');
    assert.equal(await clean.decoder.done, null, 'and done resolves');
    // An error from a running ffmpeg, which is logged from inside an event handler.
    const running = startDecoder({ log });
    assert.doesNotThrow(() => running.proc.emit('error', new Error('kill EPERM')));
    await running.decoder.stop();
  });

  test('a pipe that breaks is not an uncaught error', async () => {
    const { decoder, proc } = startDecoder();
    proc.stdout.emit('error', new Error('read ECONNRESET'));
    proc.stderr.emit('error', new Error('read ECONNRESET'));
    proc.exit(1);
    await assert.rejects(decoder.read(1), DecodeError);
  });

  test('what it is given is checked', async () => {
    const spawn = () => { throw new Error('must not be reached'); };
    assert.throws(() => createDecoder({ ffmpegPath: '', file: FILE, spawn }), TypeError);
    assert.throws(() => createDecoder({ file: FILE, spawn }), TypeError);
    assert.throws(() => createDecoder({ ffmpegPath: 'the-ffmpeg', file: 'music/track.flac', spawn }), /absolute path/);
    assert.throws(() => createDecoder({ ffmpegPath: 'the-ffmpeg', spawn }), TypeError);
    for (const startFrame of [-1, 1.5, NaN, '0', 2 ** 53]) {
      assert.throws(() => createDecoder({ ffmpegPath: 'the-ffmpeg', file: FILE, startFrame, spawn }), RangeError, String(startFrame));
    }
    const { decoder, proc } = startDecoder();
    for (const frames of [0, -1, 1.5, NaN, '10', undefined]) { await assert.rejects(decoder.read(frames), RangeError, String(frames)); }
    proc.stdout.write(Buffer.alloc(4));
    assert.equal((await decoder.read(1)).length, 4, 'a refused read does not spoil the decoder');
  });
});

// ── the encoders ─────────────────────────────────────────────────────────────

const FLAC = format('flac', 44100, 2, 16);
const PCM48 = format('pcm', 48000, 2, 16);
// What the stand-in for ffmpeg writes: a real FLAC stream of three full blocks and a short one.
const OUT_FRAMES = verbatimFrames(noisePcm(4096 * 3 + 1000, { seed: 9 }));
const OUT_STREAM = flacStream({ frames: OUT_FRAMES, blocks: [{ type: 4, data: Buffer.from('Lavf', 'latin1') }] });
const SECOND = noisePcm(44100, { seed: 21 });   // one second of the master format

function startEncoder(fmt, options = {}) {
  const ff = fakeFfmpeg();
  const chunks = [];
  const headers = [];
  const logs = [];
  const encoder = createEncoder({
    ffmpegPath: 'the-ffmpeg', format: fmt, spawn: ff.spawn,
    onChunk: (chunk) => chunks.push(chunk), onHeader: (header) => headers.push(header), log: (level, msg) => logs.push([level, msg]),
    ...options,
  });
  return { encoder, chunks, headers, logs, ff, proc: ff.proc };
}

const isEncodeError = (pattern) => (err) => {
  assert.ok(err instanceof EncodeError, `expected an EncodeError, got ${err?.name}: ${err?.message}`);
  assert.match(err.message, pattern);
  return true;
};

describe('multiroom pipeline: the master format, which is only cut', { timeout: 30_000 }, () => {
  test('50 ms chunks, each with its place, and no process', async () => {
    const { encoder, chunks, headers, ff } = startEncoder(MASTER, { ffmpegPath: undefined });
    // One second, written in pieces of every awkward size.
    for (const [from, to] of [[0, 4], [4, 8816], [8816, 8824], [8824, 100000], [100000, 176400]]) {
      assert.equal(await encoder.write(SECOND.subarray(from, to)), true);
    }
    assert.equal(ff.calls.length, 0, 'nothing was started');
    assert.equal(chunks.length, 20);
    chunks.forEach((chunk, i) => {
      assert.equal(chunk.frames, 2205);
      assert.equal(chunk.first, i * 2205);
      assert.ok(chunk.data.equals(SECOND.subarray(i * 8820, (i + 1) * 8820)), `chunk ${i}`);
    });
    assert.deepEqual([encoder.framesIn, encoder.framesOut, encoder.header], [44100, 44100, null]);
    assert.deepEqual(headers, []);
    assert.deepEqual({ ...encoder.format }, { ...MASTER });

    // Less than a chunk waits for more, or for the end.
    assert.equal(await encoder.write(SECOND.subarray(0, 4000)), true);
    assert.equal(chunks.length, 20);
    assert.equal(await encoder.end(), null);
    assert.equal(chunks.length, 21);
    assert.deepEqual([chunks[20].frames, chunks[20].first], [1000, 44100]);
    assert.ok(chunks[20].data.equals(SECOND.subarray(0, 4000)));
    assert.equal(await encoder.write(SECOND.subarray(0, 4)), false, 'after end() nothing is taken');
    assert.equal(chunks.length, 21);
    assert.equal(await encoder.done, null);
  });

  test('a chunk never changes after it is given out', async () => {
    const { encoder, chunks } = startEncoder(MASTER);
    const audio = Buffer.from(SECOND.subarray(0, 8820 * 2));
    await encoder.write(audio);
    audio.fill(0);
    assert.ok(chunks[0].data.equals(SECOND.subarray(0, 8820)));
    assert.ok(chunks[1].data.equals(SECOND.subarray(8820, 17640)));
  });

  test('stop(): nothing more comes out, not even what was waiting to fill a chunk', async () => {
    const { encoder, chunks } = startEncoder(MASTER);
    await encoder.write(SECOND.subarray(0, 8820 + 400));
    assert.equal(await encoder.stop(), null);
    assert.equal(chunks.length, 1);
    assert.equal(await encoder.write(SECOND), false);
    assert.equal(await encoder.end(), null);
    assert.equal(chunks.length, 1);
  });

  test('stop() from inside the callback ends it there', async () => {
    const holder = {};
    const seen = [];
    holder.encoder = createEncoder({ format: MASTER, onChunk: (chunk) => { seen.push(chunk); if (seen.length === 2) { holder.encoder.stop(); } } });
    assert.equal(await holder.encoder.write(SECOND), true);
    assert.equal(seen.length, 2);
    assert.equal(holder.encoder.framesOut, 4410);
  });

  test('a callback that throws breaks the stream: the write says so, and so does everything after it', async () => {
    const boom = new Error('the scheduler slipped');
    const seen = [];
    const logs = [];
    const encoder = createEncoder({
      format: MASTER, log: (level, msg) => logs.push([level, msg]),
      onChunk: (chunk) => { seen.push(chunk); if (seen.length === 3) { throw boom; } },
    });
    let caught;
    await assert.rejects(encoder.write(SECOND), (err) => { caught = err; return isEncodeError(/^the pcm\/44100\/2\/16 encoder's onChunk callback threw: the scheduler slipped$/)(err); });
    assert.equal(caught.cause, boom);
    assert.equal(seen.length, 3, 'nothing is given out after the chunk that was not taken');
    await assert.rejects(encoder.write(SECOND), (err) => err === caught);
    assert.equal(await encoder.done, caught, 'done resolves to it: it never rejects');
    assert.equal(await encoder.end(), caught);
    assert.equal(await encoder.stop(), caught);
    assert.equal(seen.length, 3);
    assert.equal(logs.length, 1);
    assert.equal(logs[0][0], 'warn');
    assert.ok(logs[0][1].startsWith(caught.message) && logs[0][1].includes(boom.stack), 'the log has where it was thrown');

    // The same at the end of the stream, where the last, shorter chunk goes out.
    const atEnd = createEncoder({ format: MASTER, onChunk: () => { throw boom; } });
    assert.equal(await atEnd.write(SECOND.subarray(0, 400)), true);
    const err = await atEnd.end();
    assert.ok(isEncodeError(/onChunk callback threw/)(err));
    assert.equal(err.cause, boom);
  });

  test('a callback may stop its encoder, and nothing else: writing or ending from inside it breaks the stream', async () => {
    for (const [name, misuse] of [['write', (encoder) => encoder.write(SECOND.subarray(0, 8820))], ['end', (encoder) => encoder.end()]]) {
      const holder = {};
      const seen = [];
      holder.encoder = createEncoder({ format: MASTER, onChunk: (chunk) => { seen.push(chunk); misuse(holder.encoder); } });
      let caught;
      await assert.rejects(holder.encoder.write(SECOND), (err) => { caught = err; return err instanceof EncodeError; });
      assert.ok(caught.cause instanceof TypeError, name);
      assert.match(caught.cause.message, new RegExp(`^${name}\\(\\) called from inside onChunk$`));
      assert.equal(seen.length, 1, 'no chunk goes out ahead of its turn');
    }
  });

  test('a callback that stops its encoder and then throws is logged, and that is all', async () => {
    const holder = {};
    const logs = [];
    holder.encoder = createEncoder({
      format: MASTER, log: (level, msg) => logs.push([level, msg]),
      onChunk: () => { holder.encoder.stop(); throw new Error('after the stop'); },
    });
    assert.equal(await holder.encoder.write(SECOND), true);
    assert.equal(await holder.encoder.done, null, 'it was stopped, not broken');
    assert.deepEqual(logs.map(([level]) => level), ['warn']);
    assert.match(logs[0][1], /after the stop/);
  });

  test('audio that is not whole frames of the master format is refused', async () => {
    const { encoder, chunks } = startEncoder(MASTER);
    await assert.rejects(encoder.write(SECOND.subarray(0, 6)), RangeError);
    await assert.rejects(encoder.write('audio'), TypeError);
    await assert.rejects(encoder.write(new Uint8Array(8)), TypeError);
    assert.equal(await encoder.write(Buffer.alloc(0)), true);
    assert.equal(encoder.framesIn, 0);
    assert.deepEqual(chunks, []);
  });
});

describe('multiroom pipeline: encoders that run ffmpeg', { timeout: 30_000 }, () => {
  test('what they ask of ffmpeg', () => {
    const input = ['-hide_banner', '-nostdin', '-loglevel', 'error', '-f', 's16le', '-ar', '44100', '-ac', '2', '-i', 'pipe:0', '-map', '0:a:0'];
    assert.deepEqual(encodeArgs(FLAC), [...input,
      '-c:a', 'flac', '-compression_level', '5', '-frame_size', '4096', '-sample_fmt', 's16',
      '-ar', '44100', '-ac', '2', '-flush_packets', '1', '-f', 'flac', 'pipe:1']);
    assert.deepEqual(encodeArgs(format('flac', 48000, 1, 24)), [...input,
      '-c:a', 'flac', '-compression_level', '5', '-frame_size', '4096', '-sample_fmt', 's32', '-bits_per_raw_sample', '24',
      '-ar', '48000', '-ac', '1', '-flush_packets', '1', '-f', 'flac', 'pipe:1']);
    assert.deepEqual(encodeArgs(PCM48), [...input,
      '-c:a', 'pcm_s16le', '-ar', '48000', '-ac', '2', '-flush_packets', '1', '-f', 's16le', 'pipe:1']);

    const { ff } = startEncoder(format('flac', 48000, 1, 24));
    assert.equal(ff.calls.length, 1);
    assert.equal(ff.calls[0].file, 'the-ffmpeg');
    assert.deepEqual(ff.calls[0].args, encodeArgs(format('flac', 48000, 1, 24)));
    assert.deepEqual(ff.calls[0].options, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  });

  test('FLAC: the codec header first, then one frame to a chunk, the last one at end()', async () => {
    const events = [];
    const { encoder, proc } = startEncoder(FLAC, { onHeader: (header) => events.push(['header', header]), onChunk: (chunk) => events.push(['chunk', chunk]) });
    assert.equal(await encoder.write(SECOND), true);
    assert.equal(encoder.framesIn, 44100);
    assert.ok(Buffer.concat(proc.written).equals(SECOND), 'ffmpeg is given the audio as it was written');
    assert.equal(encoder.header, null);

    for (let at = 0; at < OUT_STREAM.length; at += 1000) { proc.stdout.write(OUT_STREAM.subarray(at, at + 1000)); }
    await until(() => events.length === 4, 'the header and three frames');
    assert.deepEqual(events.map(([kind]) => kind), ['header', 'chunk', 'chunk', 'chunk']);
    const header = events[0][1];
    assert.equal(header.length, 42);
    assert.equal(encoder.header, header);
    assert.deepEqual(parseStreamInfo(header), { minBlock: 4096, maxBlock: 4096, sampleRate: 44100, channels: 2, bitDepth: 16, totalSamples: 0 });
    events.slice(1).forEach(([, chunk], i) => {
      assert.ok(chunk.data.equals(OUT_FRAMES[i]), `chunk ${i} is frame ${i}, whole`);
      assert.deepEqual([chunk.frames, chunk.first], [4096, i * 4096]);
    });
    assert.equal(encoder.framesOut, 3 * 4096);

    const done = encoder.end();
    await until(() => proc.stdinEnded, 'ffmpeg\'s input to be ended');
    assert.equal(events.length, 4, 'the last frame needs ffmpeg to finish');
    proc.exit(0);
    assert.equal(await done, null);
    assert.equal(events.length, 5);
    const last = events[4][1];
    assert.ok(last.data.equals(OUT_FRAMES[3]));
    assert.deepEqual([last.frames, last.first], [1000, 12288]);
    assert.equal(encoder.framesOut, 13288);
    assert.equal(await encoder.write(SECOND), false);
    assert.equal(encoder.end(), done);
  });

  test('other PCM: ffmpeg\'s output cut into 50 ms chunks, however it arrives', async () => {
    const { encoder, chunks, headers, proc } = startEncoder(PCM48);
    const out = noisePcm(2400 * 3 + 700, { seed: 4 });
    await encoder.write(SECOND);
    for (const [from, to] of [[0, 1], [1, 4800], [4800, 9603], [9603, 28000], [28000, out.length]]) { proc.stdout.write(out.subarray(from, to)); }
    await until(() => chunks.length === 3, 'three whole chunks');
    chunks.forEach((chunk, i) => {
      assert.deepEqual([chunk.frames, chunk.first], [2400, i * 2400]);
      assert.ok(chunk.data.equals(out.subarray(i * 9600, (i + 1) * 9600)));
    });
    const done = encoder.end();
    await until(() => proc.stdinEnded, 'ffmpeg\'s input to be ended');
    proc.exit(0);
    assert.equal(await done, null);
    assert.equal(chunks.length, 4);
    assert.deepEqual([chunks[3].frames, chunks[3].first], [700, 7200]);
    assert.ok(chunks[3].data.equals(out.subarray(28800)));
    assert.deepEqual([headers.length, encoder.header, encoder.framesOut], [0, null, 7900]);

    // One channel: a frame is two bytes.
    const mono = startEncoder(format('pcm', 44100, 1, 16));
    mono.proc.stdout.write(Buffer.alloc(4410 + 2));
    await until(() => mono.chunks.length === 1, 'a mono chunk');
    assert.deepEqual([mono.chunks[0].frames, mono.chunks[0].data.length], [2205, 4410]);
    await mono.encoder.stop();
  });

  test('write() waits until ffmpeg has taken the audio', async () => {
    const { encoder, proc } = startEncoder(FLAC);
    proc.hold = true;
    const first = encoder.write(SECOND.subarray(0, 8820));
    assert.equal(await settledSoon(first), false, 'ffmpeg has not taken it yet');
    assert.equal(encoder.framesIn, 2205, 'but it counts as written');
    proc.take();
    assert.equal(await first, true);
    assert.equal(await encoder.write(Buffer.alloc(0)), true, 'nothing to take is taken at once');
    await encoder.stop();
  });

  test('end() lets the audio already written through first', async () => {
    const { encoder, proc } = startEncoder(FLAC);
    proc.hold = true;
    const write = encoder.write(SECOND);
    const done = encoder.end();
    for (let i = 0; i < 5; i++) { await tick(); }
    assert.equal(proc.stdinEnded, false, 'the input is not ended under a write');
    proc.take();
    assert.equal(await write, true);
    await until(() => proc.stdinEnded, 'ffmpeg\'s input to be ended');
    proc.stdout.write(OUT_STREAM);
    proc.exit(0);
    assert.equal(await done, null);
  });

  test('no write is left unanswered when ffmpeg finishes the stream', async () => {
    const { encoder, proc } = startEncoder(FLAC);
    proc.hold = true;
    proc.mute = true;                           // a runtime that never says what became of this write
    const write = encoder.write(SECOND);
    const done = encoder.end();
    proc.stdout.write(OUT_STREAM);
    proc.exit(0);
    assert.equal(await done, null);
    assert.equal(await write, true);
  });

  test('an ffmpeg that finishes cleanly with a write still on its way has lost that audio', async () => {
    const { encoder, proc } = startEncoder(FLAC);
    proc.hold = true;
    const write = encoder.write(SECOND);
    const done = encoder.end();
    proc.stdout.write(OUT_STREAM);
    proc.exit(0);                               // the write on its way fails, as it does with a real child
    await assert.rejects(write, isEncodeError(/stopped by itself \(exit code 0\)/));
    assert.ok((await done) instanceof EncodeError, 'a clean exit code does not make it a whole stream');
  });

  test('stop(): a waiting write is told it was not taken, ffmpeg is killed, and nothing more comes out', async () => {
    const { encoder, chunks, headers, proc, logs } = startEncoder(FLAC);
    proc.hold = true;
    const waiting = encoder.write(SECOND);
    assert.equal(await settledSoon(waiting), false);
    const done = encoder.stop();
    proc.stdout.write(OUT_STREAM);            // still on its way when the stop came
    assert.equal(await waiting, false);
    assert.deepEqual(proc.kills, ['SIGKILL']);
    assert.equal(await done, null, 'killed by us is not a failure');
    assert.deepEqual([chunks.length, headers.length], [0, 0]);
    assert.equal(await encoder.write(SECOND), false);
    assert.equal(encoder.stop(), done);
    assert.equal(encoder.end(), done);
    assert.deepEqual(proc.kills, ['SIGKILL']);
    assert.deepEqual(logs, []);
  });

  test('stop() from inside the callback ends it there, with frames still to give', async () => {
    const holder = {};
    const seen = [];
    const ff = fakeFfmpeg();
    holder.encoder = createEncoder({ ffmpegPath: 'the-ffmpeg', format: FLAC, spawn: ff.spawn, onChunk: (chunk) => { seen.push(chunk); holder.encoder.stop(); } });
    ff.proc.stdout.write(OUT_STREAM);         // three whole frames in one piece
    assert.equal(await holder.encoder.done, null);
    assert.equal(seen.length, 1);
    // And from the header's callback: no chunk at all.
    const other = {};
    const ff2 = fakeFfmpeg();
    other.encoder = createEncoder({ ffmpegPath: 'the-ffmpeg', format: FLAC, spawn: ff2.spawn, onHeader: () => other.encoder.stop(), onChunk: (chunk) => seen.push(chunk) });
    ff2.proc.stdout.write(OUT_STREAM);
    assert.equal(await other.encoder.done, null);
    assert.equal(seen.length, 1);
  });

  test('a callback that throws breaks the stream it was called for, and never reaches the event loop', async () => {
    const boom = new Error('the scheduler slipped');
    // From the handler of ffmpeg's output: an exception let out of there is fatal in the engine.
    const seen = [];
    const mid = startEncoder(FLAC, { onChunk: (chunk) => { seen.push(chunk); if (seen.length === 2) { throw boom; } } });
    mid.proc.stdout.write(OUT_STREAM);          // three whole frames
    const err = await mid.encoder.done;
    assert.ok(isEncodeError(/^the flac\/44100\/2\/16 encoder's onChunk callback threw: the scheduler slipped$/)(err));
    assert.equal(err.cause, boom);
    assert.equal(seen.length, 2, 'the frame after it is not given out');
    assert.deepEqual(mid.proc.kills, ['SIGKILL']);
    await assert.rejects(mid.encoder.write(SECOND), (e) => e === err);
    assert.equal(mid.logs.length, 1);
    assert.ok(mid.logs[0][1].startsWith(err.message) && mid.logs[0][1].includes(boom.stack));

    // On the stream's last chunk, which goes out as ffmpeg's exit is handled: done still resolves.
    const last = startEncoder(FLAC, { onChunk: (chunk) => { if (chunk.frames !== 4096) { throw boom; } } });
    await last.encoder.write(SECOND);
    last.proc.stdout.write(OUT_STREAM);
    const done = last.encoder.end();
    last.proc.exit(0);
    assert.equal((await done)?.cause, boom);

    // From the header's callback: no chunk at all.
    const header = startEncoder(FLAC, { onHeader: () => { throw boom; } });
    header.proc.stdout.write(OUT_STREAM);
    assert.ok(isEncodeError(/onHeader callback threw/)(await header.encoder.done));
    assert.deepEqual(header.chunks, []);

    // And from an encoder of PCM, with a second chunk in the same piece of output.
    let calls = 0;
    const pcm = startEncoder(PCM48, { onChunk: () => { calls += 1; throw boom; } });
    pcm.proc.stdout.write(Buffer.alloc(9600 * 2));
    assert.ok(isEncodeError(/^the pcm\/48000\/2\/16 encoder's onChunk callback threw/)(await pcm.encoder.done));
    assert.deepEqual(pcm.proc.kills, ['SIGKILL']);
    assert.equal(calls, 1, 'the chunk after it is not given out');
    assert.equal(pcm.logs.length, 1);
  });

  test('a callback that stops its encoder and then throws is logged, and the encoder is stopped, not broken', async () => {
    const holder = {};
    const logs = [];
    const ff = fakeFfmpeg();
    holder.encoder = createEncoder({
      ffmpegPath: 'the-ffmpeg', format: FLAC, spawn: ff.spawn, log: (level, msg) => logs.push([level, msg]),
      onChunk: () => { holder.encoder.stop(); throw new Error('after the stop'); },
    });
    ff.proc.stdout.write(OUT_STREAM);
    assert.equal(await holder.encoder.done, null);
    assert.equal(logs.length, 1);
    assert.match(logs[0][1], /onChunk callback threw: after the stop/);
  });

  test('a splitter that fails in a way of its own is kept to its stream too', async () => {
    // Not a FlacError: what the splitter throws when the mistake is not the
    // stream's. Brought about here by handing it something that is not bytes.
    const { encoder, proc, logs } = startEncoder(FLAC);
    proc.stdout.emit('data', 'not bytes at all');
    const err = await encoder.done;
    assert.ok(isEncodeError(/output could not be followed \(flac: push\(\) takes a Buffer\)/)(err));
    assert.ok(err.cause instanceof TypeError);
    assert.ok(logs[0][1].includes(err.cause.stack), 'the log has where it was thrown');
    assert.deepEqual(proc.kills, ['SIGKILL']);
    // A stream that is simply not FLAC needs no stack: the message says it all.
    const notFlac = startEncoder(FLAC);
    notFlac.proc.stdout.write(Buffer.from('OggS and so on', 'latin1'));
    const plain = await notFlac.encoder.done;
    assert.equal(plain.cause, undefined);
    assert.deepEqual(notFlac.logs, [['warn', plain.message]]);
  });

  test('a logger that throws breaks nothing', async () => {
    const { encoder, proc } = startEncoder(FLAC, { log: () => { throw new Error('the logger is down'); } });
    proc.hold = true;
    const waiting = encoder.write(SECOND);
    proc.exit(1);
    await assert.rejects(waiting, EncodeError);
    assert.ok((await encoder.done) instanceof EncodeError, 'done resolves');
  });

  test('an ffmpeg that stops by itself: every waiting and later write gets the error, and it is logged', async () => {
    const { encoder, proc, logs } = startEncoder(FLAC);
    proc.hold = true;
    // This write is on its way when ffmpeg goes, so it fails first, as it
    // does with a real ffmpeg. What is reported is still how ffmpeg ended.
    const waiting = encoder.write(SECOND);
    proc.stderr.write('[flac @ 0000] something it could not do\nConversion failed!\n');
    proc.exit(1);
    let caught;
    await assert.rejects(waiting, (err) => { caught = err; return isEncodeError(/^the flac\/44100\/2\/16 encoder stopped by itself \(exit code 1\): .*Conversion failed!$/)(err); });
    assert.deepEqual([caught.code, caught.signal], [1, null]);
    assert.match(caught.stderr, /something it could not do/);
    await assert.rejects(encoder.write(SECOND), (err) => err === caught);
    assert.equal(await encoder.done, caught, 'done never rejects: it resolves to the error');
    assert.equal(await encoder.end(), caught);
    assert.equal(await encoder.stop(), caught);
    assert.deepEqual(logs, [['warn', caught.message]]);
  });

  test('an ffmpeg that ends cleanly without being asked to, or is ended by something else, has failed too', async () => {
    const clean = startEncoder(FLAC);
    clean.proc.stdout.write(OUT_STREAM);
    clean.proc.exit(0);
    assert.ok(isEncodeError(/stopped by itself \(exit code 0\): ffmpeg gave no reason/)(await clean.encoder.done));
    assert.equal(clean.chunks.length, 3, 'what came before is out; the last frame is not, for the stream was never ended');

    const killed = startEncoder(PCM48);
    killed.proc.exit(null, 'SIGTERM');
    const err = await killed.encoder.done;
    assert.ok(isEncodeError(/the pcm\/48000\/2\/16 encoder stopped by itself \(killed by SIGTERM\)/)(err));
    assert.equal(err.signal, 'SIGTERM');

    // Asked to end, and then failing instead of finishing.
    const late = startEncoder(FLAC);
    await late.encoder.write(SECOND);
    const done = late.encoder.end();
    late.proc.exit(1);
    assert.ok(isEncodeError(/stopped by itself \(exit code 1\)/)(await done));
  });

  test('an ffmpeg that stops reading is killed, and the write that found out gets the error', async () => {
    const { encoder, proc } = startEncoder(FLAC);
    proc.failWrite = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    await assert.rejects(encoder.write(SECOND), isEncodeError(/^the flac\/44100\/2\/16 encoder stopped taking audio: /));
    assert.deepEqual(proc.kills, ['SIGKILL']);
    assert.ok((await encoder.done) instanceof EncodeError);
  });

  test('output that is not a FLAC stream, or not the one asked for', async () => {
    const garbage = startEncoder(FLAC);
    garbage.proc.stdout.write(Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'latin1'));
    assert.ok(isEncodeError(/output could not be followed \(flac: the stream does not begin with "fLaC"\)/)(await garbage.encoder.done));
    assert.deepEqual(garbage.proc.kills, ['SIGKILL']);
    await assert.rejects(garbage.encoder.write(SECOND), EncodeError);

    const otherRate = startEncoder(FLAC);
    const frames48 = verbatimFrames(noisePcm(4096 * 2, { seed: 1 }), { sampleRate: 48000 });
    otherRate.proc.stdout.write(flacStream({ frames: frames48, sampleRate: 48000 }));
    assert.ok(isEncodeError(/ffmpeg made 48000 Hz, 2 channels, 16 bits where flac\/44100\/2\/16 was asked for/)(await otherRate.encoder.done));
    assert.deepEqual([otherRate.headers.length, otherRate.chunks.length, otherRate.encoder.header], [0, 0, null]);

    for (const [name, info, pattern] of [
      ['channels', { channels: 1 }, /44100 Hz, 1 channels, 16 bits/],
      ['bit depth', { bitDepth: 24 }, /44100 Hz, 2 channels, 24 bits/],
    ]) {
      const wrong = startEncoder(FLAC);
      wrong.proc.stdout.write(flacStream({ frames: [], ...info }));
      assert.ok(isEncodeError(pattern)(await wrong.encoder.done), name);
    }
  });

  test('a frame that is not one full block, anywhere but last, breaks the stream', async () => {
    const small = startEncoder(FLAC);
    small.proc.stdout.write(flacStream({ frames: verbatimFrames(noisePcm(1024 * 3, { seed: 1 }), { blockSize: 1024 }), minBlock: 1024, maxBlock: 1024 }));
    assert.ok(isEncodeError(/made a frame of 1024 samples, not 4096/)(await small.encoder.done));
    assert.deepEqual(small.chunks, []);
    assert.deepEqual(small.proc.kills, ['SIGKILL']);

    // The last frame may be shorter than a block, never longer.
    const long = startEncoder(FLAC);
    await long.encoder.write(SECOND);
    long.proc.stdout.write(flacStream({ frames: verbatimFrames(noisePcm(8192, { seed: 1 }), { blockSize: 8192 }), minBlock: 8192, maxBlock: 8192 }));
    const done = long.encoder.end();
    long.proc.exit(0);
    assert.ok(isEncodeError(/made a frame of 8192 samples/)(await done));
    assert.deepEqual(long.chunks, []);
  });

  test('ffmpeg\'s PCM that ends inside a frame', async () => {
    const { encoder, chunks, proc } = startEncoder(PCM48);
    await encoder.write(SECOND);
    proc.stdout.write(Buffer.alloc(9600 + 400 + 3));
    const done = encoder.end();
    proc.exit(0);
    assert.ok(isEncodeError(/output ended inside a frame/)(await done));
    assert.deepEqual(chunks.map((chunk) => chunk.frames), [2400, 100], 'the whole frames before it are out');
  });

  test('an encoder that was never given audio ends without a stream', async () => {
    // ffmpeg writes a header for no audio.
    const headerOnly = startEncoder(FLAC);
    const done = headerOnly.encoder.end();
    headerOnly.proc.stdout.write(flacStream({ frames: [] }));
    headerOnly.proc.exit(0);
    assert.equal(await done, null);
    assert.deepEqual([headerOnly.headers.length, headerOnly.chunks.length], [1, 0]);

    // Or nothing at all.
    const nothing = startEncoder(FLAC);
    nothing.encoder.end();
    nothing.proc.exit(0);
    assert.equal(await nothing.encoder.done, null);

    // But audio that went in and never came out is a broken stream.
    const lost = startEncoder(FLAC);
    await lost.encoder.write(SECOND);
    lost.encoder.end();
    lost.proc.exit(0);
    assert.ok(isEncodeError(/output could not be followed \(flac: the stream ended before its first frame\)/)(await lost.encoder.done));
  });

  test('an ffmpeg that cannot be started is an EncodeError, however the runtime says so', async () => {
    const chunks = [];
    const thrown = createEncoder({ ffmpegPath: 'the-ffmpeg', format: FLAC, onChunk: (chunk) => chunks.push(chunk), spawn: () => { throw new Error('spawn EINVAL'); } });
    // Written to in the same breath, before anything could have said so.
    await assert.rejects(thrown.write(SECOND), isEncodeError(/^could not start ffmpeg for flac\/44100\/2\/16: spawn EINVAL$/));
    await assert.rejects(thrown.write(SECOND), EncodeError);
    assert.ok((await thrown.done) instanceof EncodeError);
    assert.ok((await thrown.end()) instanceof EncodeError);
    assert.ok((await thrown.stop()) instanceof EncodeError);

    for (const thenClose of [false, true]) {
      const ff = fakeFfmpeg();
      const encoder = createEncoder({
        ffmpegPath: 'the-ffmpeg', format: PCM48, onChunk: (chunk) => chunks.push(chunk),
        spawn: (...args) => {
          const proc = ff.spawn(...args);
          proc.pid = undefined;
          proc.hold = true;
          setImmediate(() => {
            proc.emit('error', Object.assign(new Error('spawn the-ffmpeg ENOENT'), { code: 'ENOENT' }));
            if (thenClose) { proc.exit(-2); }
          });
          return proc;
        },
      });
      await assert.rejects(encoder.write(SECOND), isEncodeError(/^could not start ffmpeg for pcm\/48000\/2\/16: spawn the-ffmpeg ENOENT$/));
      assert.ok((await encoder.done) instanceof EncodeError);
    }
    assert.deepEqual(chunks, []);
  });

  test('what it is given is checked, and the format is the encoder\'s own', async () => {
    const spawn = () => { throw new Error('must not be reached'); };
    const onChunk = () => {};
    for (const bad of [format('opus', 48000, 2, null), format('flac', 96000, 2, 24), format('pcm', 44100, 2, 24), null, undefined, 'flac']) {
      assert.throws(() => createEncoder({ ffmpegPath: 'the-ffmpeg', format: bad, onChunk, spawn }), RangeError, JSON.stringify(bad));
    }
    assert.throws(() => createEncoder({ ffmpegPath: 'the-ffmpeg', format: FLAC, spawn }), TypeError);
    assert.throws(() => createEncoder({ ffmpegPath: 'the-ffmpeg', format: FLAC, onChunk, onHeader: 'yes', spawn }), TypeError);
    assert.throws(() => createEncoder({ format: FLAC, onChunk, spawn }), /ffmpegPath/);
    assert.throws(() => createEncoder({ ffmpegPath: '', format: PCM48, onChunk, spawn }), /ffmpegPath/);

    const asked = { ...FLAC, extra: 'ignored' };
    const { encoder, ff } = startEncoder(asked);
    asked.sampleRate = 48000;
    assert.deepEqual({ ...encoder.format }, FLAC);
    assert.throws(() => { encoder.format.channels = 1; }, TypeError);
    assert.deepEqual(ff.calls[0].args, encodeArgs(FLAC));
    await assert.rejects(encoder.write(SECOND.subarray(0, 5)), RangeError);
    await assert.rejects(encoder.write([1, 2, 3, 4]), TypeError);
    await encoder.stop();
  });
});

// ── one ffmpeg process ───────────────────────────────────────────────────────

describe('multiroom pipeline: one ffmpeg process', { timeout: 30_000 }, () => {
  test('it has gone only when its output has been read to the end', async () => {
    const ff = fakeFfmpeg();
    const ffmpeg = startFfmpeg({ ffmpegPath: 'the-ffmpeg', args: ['-version'], spawn: ff.spawn });
    assert.deepEqual(ff.calls[0].options, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    assert.equal(ffmpeg.proc, ff.proc);
    ff.proc.stdout.write(Buffer.alloc(1000));
    ff.proc.stderr.write('  a first line  \r\n\r\nthe second line\n');
    ff.proc.exit(3);
    assert.equal(await settledSoon(ffmpeg.exited), false, 'nobody has read its output');
    ff.proc.stdout.resume();
    assert.deepEqual(await ffmpeg.exited, { code: 3, signal: null, error: null, stderr: 'a first line  \r\n\r\nthe second line' });
    // kill() after that is nothing, however often.
    ffmpeg.kill();
    ffmpeg.kill();
    assert.deepEqual(ff.proc.kills, []);
  });

  test('kill() ends it, with SIGKILL, and a pipe to its input is there only when asked for', async () => {
    const ff = fakeFfmpeg();
    const fed = startFfmpeg({ ffmpegPath: 'the-ffmpeg', args: [], feed: true, spawn: ff.spawn });
    assert.deepEqual(ff.calls[0].options.stdio, ['pipe', 'pipe', 'pipe']);
    fed.proc.stdout.resume();
    fed.kill();
    assert.deepEqual(await fed.exited, { code: null, signal: 'SIGKILL', error: null, stderr: '' });
    assert.deepEqual(ff.proc.kills, ['SIGKILL']);
  });

  test('runningFfmpeg() counts the processes that have not gone yet', async () => {
    const before = runningFfmpeg();
    const a = startDecoder();
    const b = startEncoder(FLAC);
    const master = startEncoder(MASTER);
    assert.equal(runningFfmpeg(), before + 2, 'the master format starts none');
    a.proc.exit(0);
    assert.equal(await a.decoder.read(1), null);
    await a.decoder.done;
    assert.equal(runningFfmpeg(), before + 1);
    await b.encoder.stop();
    assert.equal(runningFfmpeg(), before);
    await master.encoder.stop();

    // One that could not even be attempted was never running.
    const thrown = createDecoder({ ffmpegPath: 'the-ffmpeg', file: FILE, spawn: () => { throw new Error('spawn EINVAL'); } });
    assert.equal(runningFfmpeg(), before);
    await thrown.done;
    // One whose binary is not there counts until the runtime says so.
    const ff = fakeFfmpeg();
    const missing = createDecoder({
      ffmpegPath: 'the-ffmpeg',
      file: FILE,
      spawn: (...args) => {
        const proc = ff.spawn(...args);
        proc.pid = undefined;
        setImmediate(() => proc.emit('error', Object.assign(new Error('spawn the-ffmpeg ENOENT'), { code: 'ENOENT' })));
        return proc;
      },
    });
    assert.equal(runningFfmpeg(), before + 1);
    await missing.done;
    assert.equal(runningFfmpeg(), before);
  });

  test('how it ended, and its last words, for an error message', () => {
    assert.equal(describeExit({ code: 3, signal: null }), 'exit code 3');
    assert.equal(describeExit({ code: null, signal: 'SIGKILL' }), 'killed by SIGKILL');
    assert.equal(describeExit({ code: 1, signal: 'SIGTERM' }), 'killed by SIGTERM', 'what ended it says more than a code');
    assert.equal(lastWords(''), '');
    assert.equal(lastWords('one line'), 'one line');
    assert.equal(lastWords('first\nsecond\r\n\n   third   \n\n'), 'second | third', 'the last two lines that say something');
    const long = lastWords(`${'x'.repeat(400)}\nthe end`);
    assert.equal(long.length, 303);
    assert.ok(long.endsWith('...'));
    assert.equal(lastWords('abcdefghij', 4), 'abcd...');
  });

  test('safely() makes a logger that cannot throw', () => {
    const lines = [];
    const fine = safely((level, msg) => lines.push([level, msg]));
    fine('warn', 'a line');
    assert.deepEqual(lines, [['warn', 'a line']]);
    assert.doesNotThrow(() => safely(() => { throw new Error('down'); })('warn', 'a line'));
  });
});
