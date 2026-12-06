// Child-process fixture for test/integration/multiroom-pipeline.test.mjs. Runs
// under Node OR Bun and puts src/multiroom/pipeline/ through the real ffmpeg,
// where the outcome must not depend on the runtime: the shipped binaries are
// Bun builds, and child processes and their pipes are where runtimes differ.
//
//   <runtime> multiroom-pipeline.mjs core <ffmpeg> <dir>
//
//       split     the frame splitter on a stream made here, fed three ways
//       decode    a WAV file through the decoder, read in awkward sizes
//       flac      that audio through the FLAC encoder; the stream it made is
//                 left in <dir>/out.flac for the test to decode back
//       held      an hour of silence: the decoder stops reading at its mark,
//                 ffmpeg waits, reading lets it go again, and stop() ends it
//                 while it is being held back
//       stopped   an encoder stopped in the middle of a stream
//       killed    an encoder whose ffmpeg is ended from outside, as a crash
//                 would end it
//       missing   what a missing ffmpeg binary turns into
//       running   how many ffmpeg processes are left when all that is over
//
//     Prints ONE JSON line.
//
//   <runtime> multiroom-pipeline.mjs hold <ffmpeg> <dir>
//
//     Starts a decoder that ffmpeg is held back in and an encoder that waits
//     for audio, prints their two process ids as one JSON line, and then
//     stays alive until it is killed. The test kills it the hard way and
//     watches the two ffmpeg processes go.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn as nodeSpawn } from 'node:child_process';
import { createDecoder } from '../../src/multiroom/pipeline/decoder.js';
import { createEncoder } from '../../src/multiroom/pipeline/encoders.js';
import { createFlacSplitter } from '../../src/multiroom/pipeline/flac-split.js';
import { runningFfmpeg } from '../../src/multiroom/pipeline/ffmpeg-process.js';
import { flacStream, verbatimFrames, silentFlac, wavFile, noisePcm, noise } from '../helpers/flac-writer.mjs';

const [mode, ffmpegPath, dir] = process.argv.slice(2);
const FLAC = { codec: 'flac', sampleRate: 44100, channels: 2, bitDepth: 16 };
const HELD_MARK = 256 * 1024;
// ffmpeg can take 15 s to start on a CI machine, and everything starts at once.
const PATIENCE_MS = 120000;

const sha = (...parts) => { const h = crypto.createHash('sha256'); for (const part of parts) { h.update(part); } return h.digest('hex'); };
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const nameOf = async (work) => { try { await work(); return 'no error'; } catch (err) { return err?.name ?? String(err); } };
async function until(check, what, ms = PATIENCE_MS) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) { throw new Error(`still waiting for ${what} after ${ms} ms`); }
    await sleep(10);
  }
}

/**
 * A spawn that remembers the child it started, and how that child ended:
 * what the pipeline did to its ffmpeg, seen from outside the pipeline.
 */
function watched() {
  const seen = { proc: null, closed: null };
  const spawn = (...args) => {
    const proc = nodeSpawn(...args);
    seen.proc = proc;
    seen.closed = new Promise((resolve) => { proc.on('close', (code, signal) => resolve({ code, signal })); });
    return proc;
  };
  return { spawn, seen };
}

// The audio every part works on: three seconds of noise, the same bytes in
// every runtime. The test makes the same audio for itself and compares.
const sourcePcm = () => noisePcm(44100 * 3, { seed: 7 });

fs.mkdirSync(dir, { recursive: true });
const hour = path.join(dir, 'an hour of silence.flac');
fs.writeFileSync(hour, silentFlac({ seconds: 3600 }));

if (mode === 'hold') {
  const decoder = createDecoder({ ffmpegPath, file: hour });
  await decoder.read(4410);
  await until(() => decoder.buffered >= 512 * 1024, 'the decoder to stop reading');
  const { spawn, seen } = watched();
  const encoder = createEncoder({ ffmpegPath, format: FLAC, onChunk: () => {}, spawn });
  await encoder.write(Buffer.alloc(44100 * 4));
  process.stdout.write(`${JSON.stringify({ decoder: decoder.pid, encoder: seen.proc.pid })}\n`);
  setInterval(() => {}, 1000);
} else {
  const out = { runtime: process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.version}` };
  const pcm = sourcePcm();

  // ── the splitter, on a stream made here ────────────────────────────────────
  {
    const frames = verbatimFrames(pcm.subarray(0, (4096 * 3 + 777) * 4));
    const stream = flacStream({ frames, blocks: [{ type: 4, data: Buffer.from('a comment block', 'latin1') }] });
    const feed = (sizeOf) => {
      const splitter = createFlacSplitter();
      const got = [];
      let header = null;
      for (let at = 0, i = 0; at < stream.length; i++) {
        const n = sizeOf(i);
        const part = splitter.push(stream.subarray(at, at + n));
        at += n;
        header = part.header ?? header;
        got.push(...part.frames);
      }
      got.push(...splitter.end().frames);
      return sha(header, ...got.map((frame) => frame.data), JSON.stringify(got.map((frame) => frame.samples)));
    };
    const any = noise(3);
    out.split = {
      whole: feed(() => stream.length),
      bytewise: feed(() => 1),
      anyhow: feed(() => 1 + Math.floor(any() * 3000)),
      notFlac: await nameOf(() => createFlacSplitter().push(Buffer.from('OggS....', 'latin1'))),
      cutShort: await nameOf(() => { const s = createFlacSplitter(); s.push(stream.subarray(0, stream.length - 5)); s.end(); }),
    };
  }

  // ── a file through the decoder ─────────────────────────────────────────────
  const wav = path.join(dir, 'three seconds.wav');
  fs.writeFileSync(wav, wavFile(pcm));
  const decoded = [];
  {
    const decoder = createDecoder({ ffmpegPath, file: wav });
    const sizes = [1, 1001, 4096, 2205, 30000];
    for (let i = 0; ; i++) {
      const part = await decoder.read(sizes[i % sizes.length]);
      if (part === null) { break; }
      decoded.push(part);
    }
    const all = Buffer.concat(decoded);
    out.decode = {
      frames: all.length / 4, delivered: decoder.delivered, identical: all.equals(pcm), sha: sha(all),
      afterTheEnd: await decoder.read(1), done: await decoder.done,
    };
  }

  // ── that audio through the FLAC encoder ────────────────────────────────────
  {
    const chunks = [];
    let header = null;
    let headerBeforeChunks = false;
    const encoder = createEncoder({
      ffmpegPath, format: FLAC,
      onHeader: (bytes) => { header = bytes; headerBeforeChunks = chunks.length === 0; },
      onChunk: (chunk) => chunks.push(chunk),
    });
    const taken = [];
    for (const part of decoded) { taken.push(await encoder.write(part)); }
    const done = await encoder.end();
    let place = 0;
    let inOrder = true;
    for (const chunk of chunks) { inOrder = inOrder && chunk.first === place; place += chunk.frames; }
    fs.writeFileSync(path.join(dir, 'out.flac'), Buffer.concat([header ?? Buffer.alloc(0), ...chunks.map((chunk) => chunk.data)]));
    out.flac = {
      done: done === null ? null : `${done.name}: ${done.message}`,
      everyWriteTaken: taken.every((ok) => ok === true),
      header: header?.toString('hex') ?? null, headerBeforeChunks, sameHeader: encoder.header === header,
      chunks: chunks.length, sizes: [...new Set(chunks.slice(0, -1).map((chunk) => chunk.frames))], last: chunks.at(-1)?.frames ?? null,
      inOrder, framesIn: encoder.framesIn, framesOut: encoder.framesOut,
      sha: sha(header ?? Buffer.alloc(0), ...chunks.map((chunk) => chunk.data)),
      writeAfterEnd: await encoder.write(pcm.subarray(0, 4)),
    };
  }

  // ── an ffmpeg that is held back, let go, and stopped while held ────────────
  {
    const { spawn, seen } = watched();
    const decoder = createDecoder({ ffmpegPath, file: hour, highWaterBytes: HELD_MARK, spawn });
    const first = await decoder.read(4410);
    await until(() => decoder.buffered >= HELD_MARK, 'the decoder to reach its mark');
    await sleep(500);   // ffmpeg decodes an hour of silence in about a second: unheld, it would be far past the mark by now
    const waiting = decoder.buffered;
    let alive = true;
    try { process.kill(decoder.pid, 0); } catch (_err) { alive = false; }
    let more = 0;
    for (let i = 0; i < 120; i++) { more += (await decoder.read(44100)).length / 4; }   // two minutes: many times what any pipe holds
    // Held back again, and no read is waiting: the state a paused group leaves a decoder in.
    await until(() => decoder.buffered >= HELD_MARK, 'the decoder to be holding ffmpeg back again');
    const started = performance.now();
    const done = await decoder.stop();
    const stopMs = Math.round(performance.now() - started);
    out.held = {
      silent: first.every((byte) => byte === 0), mark: HELD_MARK, waiting, alive, more,
      done, stopMs, endedBy: (await seen.closed).signal,
      afterStop: await decoder.read(1), buffered: decoder.buffered,
    };
  }

  // ── an encoder stopped in the middle of a stream ───────────────────────────
  {
    const { spawn, seen } = watched();
    const chunks = [];
    const encoder = createEncoder({ ffmpegPath, format: FLAC, spawn, onChunk: (chunk) => chunks.push(chunk) });
    for (let at = 0; at < pcm.length; at += 8820) { await encoder.write(pcm.subarray(at, at + 8820)); }
    await until(() => chunks.length >= 10, 'ten frames to come out');
    const atStop = chunks.length;
    const done = await encoder.stop();
    const { signal } = await seen.closed;
    await sleep(100);
    out.stopped = {
      done, endedBy: signal, hadFrames: atStop >= 10, nothingAfter: chunks.length === atStop,
      writeAfter: await encoder.write(pcm.subarray(0, 4)), endAfter: await encoder.end(),
    };
  }

  // ── an ffmpeg that is ended from outside, in the middle of a stream ────────
  {
    const { spawn, seen } = watched();
    const logs = [];
    const encoder = createEncoder({ ffmpegPath, format: FLAC, spawn, onChunk: () => {}, log: (level) => logs.push(level) });
    await encoder.write(pcm.subarray(0, 44100 * 4));
    const onItsWay = encoder.write(pcm).then((taken) => String(taken), (err) => err?.name ?? String(err));
    seen.proc.kill('SIGKILL');   // not the encoder's doing
    const err = await encoder.done;
    out.killed = {
      done: err?.name ?? null, says: /stopped by itself|stopped taking audio/.test(err?.message ?? ''),
      onItsWay: await onItsWay,                                            // answered, one way or the other
      writeAfter: await nameOf(() => encoder.write(pcm.subarray(0, 8820))),
      stopAfter: (await encoder.stop())?.name ?? null, logs,
    };
  }

  // ── no such binary ─────────────────────────────────────────────────────────
  {
    const nowhere = path.join(dir, 'there is no ffmpeg here');
    const decoder = createDecoder({ ffmpegPath: nowhere, file: wav });
    const encoder = createEncoder({ ffmpegPath: nowhere, format: FLAC, onChunk: () => {} });
    out.missing = {
      read: await nameOf(() => decoder.read(1)),
      decoderDone: (await decoder.done)?.name ?? null,
      write: await nameOf(() => encoder.write(pcm.subarray(0, 8820))),
      encoderDone: (await encoder.done)?.name ?? null,
    };
  }

  out.running = runningFfmpeg();
  process.stdout.write(`${JSON.stringify(out)}\n`, () => process.exit(0));
}
