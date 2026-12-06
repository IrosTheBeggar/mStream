/**
 * src/multiroom/pipeline/ with the REAL ffmpeg (the bundled one): the decoder,
 * the encoders and the frame splitter doing what they are for. The unit
 * suites cover their logic against a stand-in; this covers what only ffmpeg
 * and real pipes can show.
 *
 * What these pin:
 *
 *   - a 16-bit stereo file comes out of the decoder bit for bit, read in any
 *     sizes, and the FLAC encoder's header and frames, put back together, are
 *     a FLAC file that decodes to the same audio bit for bit
 *   - a mono file reaches both speakers at its own level, not 3 dB under it
 *   - a file at another sample rate is resampled in time: a click lands on
 *     the frame it belongs to, from a seek as well
 *   - a file ffmpeg cannot read is a DecodeError carrying ffmpeg's words, and
 *     a playlist that points at the network is one too: nothing is connected
 *     to, and the reason given is this decoder's own list of protocols
 *   - the other formats (48 kHz, mono, 24-bit FLAC, resampled PCM) come out
 *     with the frame counts, block sizes and STREAMINFO they must have, with a
 *     click still on its frame, and 24-bit FLAC holds the 16-bit samples with
 *     a zero byte under each
 *   - silence, which FLAC stores in a few bytes a frame, comes out as it is
 *     made: ffmpeg does not sit on small frames until a buffer fills
 *   - a full pipe really holds ffmpeg back, reading lets it go, and stop()
 *     ends it by killing it, also while it is being held back
 *   - an encoder that is stopped kills its ffmpeg and gives out nothing more,
 *     and one whose ffmpeg is ended from outside reports an EncodeError to
 *     every write, waiting or later
 *   - nothing is left running when the work is over
 *   - FFMPEG DOES NOT OUTLIVE ITS OWNER: when the process that started a
 *     decoder and an encoder is killed the hard way, both ffmpeg processes
 *     exit by themselves, with node as the owner and with bun
 *   - the fixture's part of this under bun too, with the same bytes out as
 *     under node: the shipped binaries are Bun builds
 *
 * ffmpeg is slow to start on some CI machines (15 s a process on the Windows
 * runners), so everything that needs it is started together, once, and the
 * tests then look at what came back. Each piece of that work has its own time
 * limit and its own name: a describe()'s timeout does not reach its before(),
 * and a piece that hung would otherwise hold the run with nothing to show.
 */

import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUN_BIN, noBun } from '../helpers/bun.mjs';
import { BUNDLED_FFMPEG, assertFfmpegAvailable, runFfmpeg } from '../helpers/ffmpeg.mjs';
import { flacStream, verbatimFrames, wavFile, noisePcm } from '../helpers/flac-writer.mjs';
import { within } from '../helpers/multiroom-client.mjs';
import { createDecoder, DecodeError } from '../../src/multiroom/pipeline/decoder.js';
import { createEncoder } from '../../src/multiroom/pipeline/encoders.js';
import { parseStreamInfo } from '../../src/multiroom/pipeline/flac-split.js';
import { runningFfmpeg } from '../../src/multiroom/pipeline/ffmpeg-process.js';
import { formatKey, chunkFrames } from '../../src/multiroom/pipeline/formats.js';

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'multiroom-pipeline.mjs');
// One ffmpeg can take 15 s to start, and some twenty are started at once.
const WORK_LIMIT_MS = 600_000;
const sha = (...parts) => { const h = crypto.createHash('sha256'); for (const part of parts) { h.update(part); } return h.digest('hex'); };
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; } };

/** A process's command line, or '' when there is no such process. Throws when the system cannot be asked at all. */
function commandLineOf(pid) {
  const [cmd, args] = process.platform === 'win32'
    ? ['powershell', ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`]]
    : ['ps', ['-o', 'args=', '-p', String(pid)]];
  const found = spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  // Without this a missing `ps` would read as "not our process", and the test that leans on it could never fail.
  if (found.error) { throw new Error(`cannot ask for the command line of process ${pid} (${cmd}): ${found.error.message}`); }
  return found.status === 0 ? String(found.stdout) : '';
}

/** Run the fixture to its end under a runtime and return the object it printed. */
function runFixture(execPath, dir) {
  return new Promise((resolve, reject) => {
    const proc = spawn(execPath, [FIXTURE, 'core', BUNDLED_FFMPEG, dir], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (d) => { stdout += d; });
    proc.stderr.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => { proc.kill('SIGKILL'); }, WORK_LIMIT_MS - 10_000);
    proc.on('error', (err) => { clearTimeout(timer); reject(err); });
    proc.on('close', (code, signal) => {
      clearTimeout(timer);
      if (code !== 0) { reject(new Error(`the fixture under ${execPath} ended with ${signal ?? `exit code ${code}`}\nstdout: ${stdout}\nstderr: ${stderr}`)); return; }
      try { resolve(JSON.parse(stdout.trim().split('\n').pop())); } catch (err) { reject(new Error(`the fixture printed no result: ${err.message}\nstdout: ${stdout}\nstderr: ${stderr}`)); }
    });
  });
}

// ── the audio ────────────────────────────────────────────────────────────────

// What the fixture decodes and encodes: three seconds of noise.
const SOURCE = noisePcm(44100 * 3, { seed: 7 });

// For everything about time and level: two seconds, silent but for one click
// half a second in (louder on the left), and quiet noise in the second half.
const CLICK_AT = 22050;
function clickPcm() {
  const pcm = Buffer.alloc(44100 * 2 * 4);
  noisePcm(44100, { seed: 12 }).copy(pcm, 44100 * 4);
  for (let i = 44100 * 2; i < 44100 * 4; i++) { pcm.writeInt16LE(pcm.readInt16LE(i * 2) >> 3, i * 2); }
  pcm.writeInt16LE(30000, CLICK_AT * 4);
  pcm.writeInt16LE(10000, CLICK_AT * 4 + 2);
  return pcm;
}
const CLICK = clickPcm();

/** Where the loudest sample of channel 0 is, among the first `frames` frames of 16-bit PCM. */
function peakFrame(pcm, channels, frames) {
  let best = -1;
  let at = -1;
  for (let i = 0; i < frames; i++) {
    const v = Math.abs(pcm.readInt16LE(i * channels * 2));
    if (v > best) { best = v; at = i; }
  }
  return { at, value: best };
}

async function decodeAll(options, size = 4096) {
  const decoder = createDecoder({ ffmpegPath: BUNDLED_FFMPEG, ...options });
  const parts = [];
  for (;;) {
    const part = await decoder.read(size);
    if (part === null) { break; }
    parts.push(part);
  }
  assert.equal(await decoder.done, null);
  return Buffer.concat(parts);
}

async function encodeAll(format, pcm) {
  const chunks = [];
  let header = null;
  const encoder = createEncoder({ ffmpegPath: BUNDLED_FFMPEG, format, onHeader: (bytes) => { header = bytes; }, onChunk: (chunk) => chunks.push(chunk) });
  for (let at = 0; at < pcm.length; at += 8820) { assert.equal(await encoder.write(pcm.subarray(at, at + 8820)), true); }
  assert.equal(await encoder.end(), null);
  return { format, header, chunks, framesIn: encoder.framesIn, framesOut: encoder.framesOut };
}

// Both rates, both channel counts, both depths and both codecs, each at least once.
const PADDED = { codec: 'flac', sampleRate: 44100, channels: 2, bitDepth: 24 };   // no resampling: the 16-bit samples, padded
const MATRIX = [
  { codec: 'flac', sampleRate: 48000, channels: 2, bitDepth: 24 },
  PADDED,
  { codec: 'flac', sampleRate: 44100, channels: 1, bitDepth: 16 },
  { codec: 'pcm', sampleRate: 48000, channels: 2, bitDepth: 16 },
  { codec: 'pcm', sampleRate: 44100, channels: 1, bitDepth: 16 },
];

describe('multiroom pipeline with the real ffmpeg', { timeout: 1_800_000 }, () => {
  let dir;
  const results = {};   // name → { value } or { error }: every piece of work, started together in before()
  const get = (name) => {
    const r = results[name];
    if (r === undefined) { throw new Error(`"${name}" never ran: before() failed earlier`); }
    if ('error' in r) { throw r.error; }
    return r.value;
  };
  const strays = [];    // ffmpeg process ids to make sure of at the end: [pid, what its command line holds]

  before(async () => {
    assertFfmpegAvailable();
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mstream-multiroom-pipeline-'));

    const monoWav = path.join(dir, 'mono.wav');
    const mono = noisePcm(44100, { channels: 1, seed: 5 });
    await fs.writeFile(monoWav, wavFile(mono, { channels: 1 }));

    // The click file at 48 kHz, as FLAC: the click is at frame 24000 there.
    const click48 = Buffer.alloc(48000 * 2 * 4);
    click48.writeInt16LE(30000, 24000 * 4);
    click48.writeInt16LE(10000, 24000 * 4 + 2);
    const flac48 = path.join(dir, 'click at 48 kHz.flac');
    await fs.writeFile(flac48, flacStream({ frames: verbatimFrames(click48, { sampleRate: 48000 }), sampleRate: 48000, totalSamples: 96000 }));

    const garbage = path.join(dir, 'not audio.mp3');
    await fs.writeFile(garbage, 'this is a text file with the name of a track\n'.repeat(200));

    const work = {
      node: () => runFixture(process.execPath, path.join(dir, 'node')),
      bun: noBun ? null : () => runFixture(BUN_BIN, path.join(dir, 'bun')),
      mono: async () => ({ mono, decoded: await decodeAll({ file: monoWav }, 1000) }),
      resampled: () => decodeAll({ file: flac48 }),
      resampledFromASeek: () => decodeAll({ file: flac48, startFrame: 11025 }),
      garbage: async () => {
        const decoder = createDecoder({ ffmpegPath: BUNDLED_FFMPEG, file: garbage });
        try { await decoder.read(1); } catch (err) { return { err, done: await decoder.done }; }
        return { err: null };
      },
      playlist: async () => {
        // A playlist in the library whose one segment is on the network: here,
        // a listener of our own, which counts who comes.
        let connections = 0;
        const listener = net.createServer((socket) => { connections += 1; socket.destroy(); });
        await new Promise((resolve) => { listener.listen(0, '127.0.0.1', resolve); });
        const file = path.join(dir, 'a playlist.m3u8');
        await fs.writeFile(file, `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:10\n#EXTINF:10,\nhttp://127.0.0.1:${listener.address().port}/segment.ts\n#EXT-X-ENDLIST\n`);
        const decoder = createDecoder({ ffmpegPath: BUNDLED_FFMPEG, file });
        let err = null;
        try { await decoder.read(1); } catch (caught) { err = caught; }
        await decoder.done;
        await new Promise((resolve) => { listener.close(resolve); });
        return { err, connections };
      },
      silence: async () => {
        // Two seconds of digital silence: 21 whole blocks and a part of one.
        const chunks = [];
        const encoder = createEncoder({ ffmpegPath: BUNDLED_FFMPEG, format: { codec: 'flac', sampleRate: 44100, channels: 2, bitDepth: 16 }, onChunk: (chunk) => chunks.push(chunk) });
        let over = false;
        encoder.done.then(() => { over = true; });
        for (let i = 0; i < 20; i++) { await encoder.write(Buffer.alloc(4410 * 4)); }
        for (let waited = 0; chunks.length < 20 && !over && waited < 120_000; waited += 25) { await sleep(25); }
        const whileOpen = chunks.length;
        const error = await encoder.end();
        return { whileOpen, error, chunks: chunks.length, frames: encoder.framesOut, bytes: chunks.reduce((n, chunk) => n + chunk.data.length, 0) };
      },
      ...Object.fromEntries(MATRIX.map((format) => [formatKey(format), () => encodeAll(format, CLICK)])),
    };
    await Promise.all(Object.entries(work).filter(([, run]) => run !== null).map(async ([name, run]) => {
      try {
        results[name] = { value: await within(run(), WORK_LIMIT_MS, `"${name}" (the work started in before())`) };
      } catch (error) {
        results[name] = { error };
      }
    }));

    // One more ffmpeg, for all the FLAC that was made: decode it back to PCM.
    // Only what is there goes in, so that a piece that failed fails by its
    // own error and does not take the rest with it.
    const made = { node: { file: path.join(dir, 'node', 'out.flac'), bits: 16 } };
    for (const format of MATRIX.filter((f) => f.codec === 'flac')) {
      const result = results[formatKey(format)];
      if ('error' in result) { continue; }
      const file = path.join(dir, `${formatKey(format).replaceAll('/', '-')}.flac`);
      await fs.writeFile(file, Buffer.concat([result.value.header, ...result.value.chunks.map((chunk) => chunk.data)]));
      // Where nothing was resampled the samples are looked at as the 24 bits they are stored in.
      made[formatKey(format)] = { file, bits: format === PADDED ? 24 : 16 };
    }
    const names = Object.keys(made).filter((name) => existsSync(made[name].file));
    const args = ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y'];
    for (const name of names) { args.push('-i', made[name].file); }
    names.forEach((name, i) => args.push('-map', `${i}:a:0`, '-f', `s${made[name].bits}le`, '-c:a', `pcm_s${made[name].bits}le`, `${made[name].file}.raw`));
    try {
      await within(runFfmpeg(BUNDLED_FFMPEG, args), WORK_LIMIT_MS, 'decoding the FLAC back');
      const value = {};
      for (const name of names) { value[name] = await fs.readFile(`${made[name].file}.raw`); }
      results.decodedBack = { value };
    } catch (error) {
      results.decodedBack = { error };
    }
  });

  /** One stream's audio from the decode-back, or the reason there is none. */
  const decodedBack = (name) => {
    get(name);   // if making it failed, that is the error to show
    const pcm = get('decodedBack')[name];
    assert.ok(pcm, `"${name}" was not decoded back`);
    return pcm;
  };

  after(async () => {
    // A process id is only a number, and may by now belong to something else:
    // end one only if it still is the ffmpeg this run started.
    for (const [pid, mark] of strays) {
      if (alive(pid) && commandLineOf(pid).includes(mark)) {
        try { process.kill(pid); } catch (_err) { /* gone meanwhile */ }
      }
    }
    if (dir) { await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
  });

  // ── what the fixture did, under each runtime ────────────────────────────────

  function assertCore(out) {
    // the splitter
    const frames = verbatimFrames(SOURCE.subarray(0, (4096 * 3 + 777) * 4));
    const stream = flacStream({ frames, blocks: [{ type: 4, data: Buffer.from('a comment block', 'latin1') }] });
    const expected = sha(Buffer.from('fLaC', 'latin1'), Buffer.from([0x80]), stream.subarray(5, 42), ...frames, JSON.stringify([4096, 4096, 4096, 777]));
    assert.deepEqual(out.split, { whole: expected, bytewise: expected, anyhow: expected, notFlac: 'FlacError', cutShort: 'FlacError' });

    // the decoder: the file's audio, bit for bit
    assert.deepEqual(out.decode, { frames: 132300, delivered: 132300, identical: true, sha: sha(SOURCE), afterTheEnd: null, done: null });

    // the FLAC encoder
    const { header, sha: flacSha, ...flac } = out.flac;
    assert.deepEqual(flac, {
      done: null, everyWriteTaken: true, headerBeforeChunks: true, sameHeader: true,
      chunks: 33, sizes: [4096], last: 132300 - 32 * 4096, inOrder: true, framesIn: 132300, framesOut: 132300, writeAfterEnd: false,
    });
    assert.deepEqual(parseStreamInfo(Buffer.from(header, 'hex')), { minBlock: 4096, maxBlock: 4096, sampleRate: 44100, channels: 2, bitDepth: 16, totalSamples: 0 });
    assert.equal(Buffer.from(header, 'hex')[4], 0x80, 'the header says STREAMINFO is its last block');
    assert.match(flacSha, /^[0-9a-f]{64}$/);

    // ffmpeg held back, let go, and stopped while it was being held back
    const { waiting, stopMs, ...held } = out.held;
    assert.deepEqual(held, { silent: true, mark: 262144, alive: true, more: 120 * 44100, done: null, endedBy: 'SIGKILL', afterStop: null, buffered: 0 });
    // An hour of silence is 635 MB of PCM, and ffmpeg makes it in about a
    // second. Half a second after the mark was reached, this is all there is:
    assert.ok(waiting >= held.mark && waiting < held.mark + 512 * 1024, `${waiting} bytes were waiting`);
    assert.ok(stopMs < 30_000, `stop() took ${stopMs} ms`);

    // an encoder stopped mid-stream, and one whose ffmpeg was ended from outside
    assert.deepEqual(out.stopped, { done: null, endedBy: 'SIGKILL', hadFrames: true, nothingAfter: true, writeAfter: false, endAfter: null });
    const { onItsWay, ...killed } = out.killed;
    assert.deepEqual(killed, { done: 'EncodeError', says: true, writeAfter: 'EncodeError', stopAfter: 'EncodeError', logs: ['warn'] });
    // The write that was on its way is answered. Which way depends on how far it had got.
    assert.ok(['true', 'EncodeError'].includes(onItsWay), `the write on its way: ${onItsWay}`);

    assert.deepEqual(out.missing, { read: 'DecodeError', decoderDone: 'DecodeError', write: 'EncodeError', encoderDone: 'EncodeError' });
    assert.equal(out.running, 0, 'no ffmpeg is left running');
  }

  test('node: decoder, FLAC encoder and splitter; an ffmpeg held back, stopped, and ended from outside', (t) => {
    const out = get('node');
    t.diagnostic(`${out.runtime}: ${out.held.waiting} bytes waiting at a mark of ${out.held.mark}; stop() took ${out.held.stopMs} ms`);
    assertCore(out);
  });

  test('the FLAC the encoder made decodes back to the audio it was given, bit for bit', () => {
    assert.ok(decodedBack('node').equals(SOURCE));
  });

  describe('bun', { skip: noBun }, () => {
    test('decoder, FLAC encoder and splitter; an ffmpeg held back, stopped, and ended from outside', (t) => {
      const out = get('bun');
      t.diagnostic(`${out.runtime}: ${out.held.waiting} bytes waiting at a mark of ${out.held.mark}; stop() took ${out.held.stopMs} ms`);
      assertCore(out);
    });

    test('bun gives out the same bytes as node: the same header and the same frames', () => {
      const [node, bun] = [get('node'), get('bun')];
      assert.equal(bun.flac.header, node.flac.header);
      assert.equal(bun.flac.sha, node.flac.sha, 'so what decodes back under node decodes back under bun');
      assert.equal(bun.decode.sha, node.decode.sha);
      assert.deepEqual(bun.split, node.split);
    });
  });

  // ── the decoder ─────────────────────────────────────────────────────────────

  test('a mono file reaches both sides at its own level', () => {
    const { mono, decoded } = get('mono');
    assert.equal(decoded.length, mono.length * 2);
    for (let i = 0; i < mono.length / 2; i++) {
      const value = mono.readInt16LE(i * 2);
      if (decoded.readInt16LE(i * 4) !== value || decoded.readInt16LE(i * 4 + 2) !== value) {
        assert.fail(`frame ${i}: the file has ${value}, the decoder gave ${decoded.readInt16LE(i * 4)} and ${decoded.readInt16LE(i * 4 + 2)}`);
      }
    }
  });

  test('a 48 kHz file is resampled in time: the click is on its frame, from a seek too', () => {
    const whole = get('resampled');
    assert.equal(whole.length / 4, 88200, 'two seconds stay two seconds');
    assert.equal(peakFrame(whole, 2, 44100).at, CLICK_AT);

    const seeked = get('resampledFromASeek');
    assert.ok(Math.abs(seeked.length / 4 - (88200 - 11025)) <= 1, `${seeked.length / 4} frames from a quarter of a second in`);
    assert.equal(peakFrame(seeked, 2, 44100).at, CLICK_AT - 11025);
  });

  test('a file that is not audio is a DecodeError with ffmpeg\'s own words', () => {
    const { err, done } = get('garbage');
    assert.ok(err instanceof DecodeError, `expected a DecodeError, got ${err?.name}: ${err?.message}`);
    assert.equal(done, err);
    assert.ok(Number.isInteger(err.code) && err.code !== 0, `exit code ${err.code}`);
    assert.equal(err.signal, null);
    assert.match(err.message, /^ffmpeg could not decode the file \(exit code \d+\): \S/);
    assert.ok(err.stderr.includes('not audio.mp3'), `ffmpeg said: ${err.stderr}`);
  });

  test('a playlist that points at the network is refused, by this decoder\'s list of protocols, and nothing is connected to', () => {
    const { err, connections } = get('playlist');
    assert.ok(err instanceof DecodeError, `expected a DecodeError, got ${err?.name}: ${err?.message}`);
    assert.equal(connections, 0);
    // ffmpeg has a list of its own for what a playlist in a file may open. The one in force here is ours.
    assert.match(err.stderr, /not on whitelist 'file,pipe'/, `ffmpeg said: ${err.stderr}`);
  });

  // ── the other formats ───────────────────────────────────────────────────────

  for (const format of MATRIX) {
    const key = formatKey(format);
    test(`${key}: the right frames in the right chunks, with the click still on its frame`, () => {
      const made = get(key);
      const frames = 2 * format.sampleRate;
      assert.equal(made.framesIn, 88200);
      assert.equal(made.framesOut, frames, 'two seconds in, two seconds out');
      let place = 0;
      for (const chunk of made.chunks) {
        assert.equal(chunk.first, place);
        place += chunk.frames;
      }
      assert.equal(place, frames);
      const size = chunkFrames(format);
      assert.deepEqual([...new Set(made.chunks.slice(0, -1).map((chunk) => chunk.frames))], [size]);
      assert.ok(made.chunks.at(-1).frames >= 1 && made.chunks.at(-1).frames <= size);

      let pcm;
      if (format.codec === 'flac') {
        assert.deepEqual(parseStreamInfo(made.header), { minBlock: 4096, maxBlock: 4096, sampleRate: format.sampleRate, channels: format.channels, bitDepth: format.bitDepth, totalSamples: 0 });
        pcm = decodedBack(key);
      } else {
        assert.equal(made.header, null);
        for (const chunk of made.chunks) { assert.equal(chunk.data.length, chunk.frames * format.channels * 2); }
        pcm = Buffer.concat(made.chunks.map((chunk) => chunk.data));
      }

      if (format === PADDED) {
        // 24 bits a sample, and each is the 16-bit sample it was made from with a zero byte under it.
        assert.equal(pcm.length, frames * 2 * 3);
        for (let i = 0; i < frames * 2; i++) {
          if (pcm.readIntLE(i * 3, 3) !== CLICK.readInt16LE(i * 2) * 256) {
            assert.fail(`sample ${i}: ${pcm.readIntLE(i * 3, 3)}, where the 16-bit sample is ${CLICK.readInt16LE(i * 2)}`);
          }
        }
        return;
      }
      assert.equal(pcm.length, frames * format.channels * 2);
      // The click: half a second in, whatever the rate.
      assert.equal(peakFrame(pcm, format.channels, format.sampleRate).at, format.sampleRate / 2);
      if (format.channels === 1 && format.sampleRate === 44100) {
        // Mono is the two sides averaged, sample by sample.
        for (let i = 0; i < frames; i++) {
          const want = (CLICK.readInt16LE(i * 4) + CLICK.readInt16LE(i * 4 + 2)) / 2;
          if (Math.abs(pcm.readInt16LE(i * 2) - want) > 1) { assert.fail(`frame ${i}: ${pcm.readInt16LE(i * 2)}, and the two sides average ${want}`); }
        }
      }
    });
  }

  test('silence comes out as it is made: ffmpeg does not sit on small frames', () => {
    const made = get('silence');
    assert.equal(made.error, null);
    // ffmpeg keeps the newest audio back, up to two blocks of it. Everything before that is out while the stream is still open.
    assert.ok(made.whileOpen >= 20, `${made.whileOpen} of 21 whole blocks came out before the stream was ended`);
    assert.deepEqual([made.chunks, made.frames], [22, 88200]);
    assert.ok(made.bytes < 2000, `two seconds of silence took ${made.bytes} bytes`);
  });

  test('nothing is left running when the work is over', () => {
    assert.equal(runningFfmpeg(), 0);
  });

  // ── an ffmpeg and its owner ─────────────────────────────────────────────────

  for (const [owner, execPath, skip] of [['node', process.execPath, false], ['bun', BUN_BIN, noBun]]) {
    test(`ffmpeg does not outlive the process that started it (${owner})`, { skip }, async () => {
      const holdDir = path.join(dir, `hold-${owner}`);
      const proc = spawn(execPath, [FIXTURE, 'hold', BUNDLED_FFMPEG, holdDir], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      let stdout = '';
      let stderr = '';
      proc.stdout.on('data', (d) => { stdout += d; });
      proc.stderr.on('data', (d) => { stderr += d; });
      const gone = new Promise((resolve) => { proc.on('close', resolve); });
      try {
        for (let waited = 0; !stdout.includes('\n'); waited += 50) {
          if (waited > 300_000 || proc.exitCode !== null) { throw new Error(`the owner printed no process ids (exit code ${proc.exitCode})\nstdout: ${stdout}\nstderr: ${stderr}`); }
          await sleep(50);
        }
        const pids = JSON.parse(stdout.trim());
        // What tells these two from any other process, should their numbers be
        // given out again: the decoder's has this run's directory on its
        // command line, the encoder's reads a pipe.
        const marks = { decoder: path.basename(dir), encoder: 'pipe:0' };
        strays.push([pids.decoder, marks.decoder], [pids.encoder, marks.encoder]);
        assert.ok(alive(pids.decoder) && alive(pids.encoder), 'both ffmpeg processes are running while their owner is');

        proc.kill('SIGKILL');   // no exit hook runs, nothing is closed in good order
        await within(gone, 60_000, 'the owner to be gone');

        for (const which of ['decoder', 'encoder']) {
          for (let waited = 0; alive(pids[which]); waited += 100) {
            if (waited > 30_000) {
              // The number is still in use. By our ffmpeg, or by something that was given it since
              // (or, where nothing has collected it yet, by what is left of an ffmpeg that has exited)?
              const line = commandLineOf(pids[which]);
              assert.ok(!line.includes(marks[which]), `the ${which}'s ffmpeg (pid ${pids[which]}) is still running 30 s after its owner was killed: ${line}`);
              break;
            }
            await sleep(100);
          }
        }
      } finally {
        proc.kill('SIGKILL');
      }
    });
  }
});
