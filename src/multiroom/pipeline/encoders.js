// A group's audio in the format a speaker asked for, cut into the chunks that
// go on the wire (docs/multiroom-plan.md, decision 6 and section 4.5).
//
// One encoder per format in use. Each is fed the group's audio in the master
// format (formats.js), in order, and gives back chunks through a callback:
//
//   { data, frames, first }
//     data     the bytes of one audio chunk: PCM, or one whole FLAC frame
//     frames   how many frames (samples per channel) it holds
//     first    the place of its first frame in this encoder's output, counted
//              from zero, in frames of THIS format: at its sample rate, not
//              the master's. The chunk plays first / format.sampleRate seconds
//              after the first frame this encoder was given. Time stamps come
//              from this count, never from when a chunk turned up.
//
// Three ways to make a format:
//
//   the master itself     cut into 50 ms chunks. No process.
//   other PCM             one ffmpeg that resamples or remixes, then cut.
//   FLAC                  one ffmpeg that encodes, then split into frames
//                         (flac-split.js). Each frame is a chunk.
//
// ffmpeg's resampler keeps time: frame n of its output is the same instant as
// frame n x 44100 / rate of its input, so `first` is all a chunk needs.
//
// ffmpeg keeps the newest audio to itself: up to two FLAC blocks of it, about
// 190 ms, come out only when more audio follows or its input ends. So a
// stream that has to reach its last sample needs end(), and one that changes
// direction (a seek, a skip) needs stop() and a new encoder: there is no way
// to make ffmpeg forget what it is holding.
//
// Rules for whoever uses one:
//
//   - End it: end() or stop(). An encoder that is merely dropped keeps its
//     ffmpeg waiting for audio for as long as the engine runs.
//   - Wait for, or catch, every write(). Once the stream has broken every
//     write rejects, and in the engine a rejection nobody handles is fatal.
//   - A callback may call stop(), and nothing else of the encoder it was
//     called by. One that throws breaks the stream it was called for (an
//     EncodeError with the thrown value as its cause) and nothing else: the
//     other formats and the engine go on.

import {
  MASTER, FLAC_BLOCK_SAMPLES, bytesPerFrame, canProduce, chunkFrames, formatKey, isMaster,
} from './formats.js';
import { createFlacSplitter, FlacError } from './flac-split.js';
import { startFfmpeg, safely, describeExit, lastWords } from './ffmpeg-process.js';

/**
 * A format's stream that broke: ffmpeg would not start, stopped, wrote what
 * cannot be followed, or a callback it was given threw.
 */
export class EncodeError extends Error {
  constructor(message, { code = null, signal = null, stderr = '', cause = undefined } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'EncodeError';
    this.code = code;       // ffmpeg's exit code, when it ran and exited
    this.signal = signal;   // or what killed it
    this.stderr = stderr;   // the end of what it said
  }
}

const thrownBy = (key, callback, err) => new EncodeError(`the ${key} encoder's ${callback} callback threw: ${err?.message || err}`, { cause: err });

/** An EncodeError as a log line: with the stack of what caused it, where something did. */
const forLog = (err) => (err.cause?.stack ? `${err.message}\n${err.cause.stack}` : err.message);

/**
 * ffmpeg's arguments for turning the master format, read from its stdin, into
 * `format` on its stdout.
 *
 * -frame_size        every FLAC frame but the last is this long, which is what
 *                    a chunk's time stamp is counted from
 * -sample_fmt s32 -bits_per_raw_sample 24
 *                    24-bit FLAC. The master is 16-bit, so the low byte is
 *                    zero, and FLAC stores that at no cost
 * -flush_packets 1   each frame goes into the pipe when it is made, not when
 *                    ffmpeg's output buffer happens to fill. A frame of
 *                    silence is 14 bytes: a buffer filling with those would
 *                    hold minutes of audio. (The bundled ffmpeg does this for
 *                    a pipe unasked; one found on the system may not.)
 */
export function encodeArgs(format) {
  const flac = format.codec === 'flac';
  return [
    '-hide_banner', '-nostdin', '-loglevel', 'error',
    '-f', 's16le', '-ar', String(MASTER.sampleRate), '-ac', String(MASTER.channels), '-i', 'pipe:0',
    '-map', '0:a:0',
    ...(flac
      ? ['-c:a', 'flac', '-compression_level', '5', '-frame_size', String(FLAC_BLOCK_SAMPLES),
        ...(format.bitDepth === 24 ? ['-sample_fmt', 's32', '-bits_per_raw_sample', '24'] : ['-sample_fmt', 's16'])]
      : ['-c:a', 'pcm_s16le']),
    '-ar', String(format.sampleRate), '-ac', String(format.channels),
    '-flush_packets', '1',
    '-f', flac ? 'flac' : 's16le', 'pipe:1',
  ];
}

/** Cuts a stream of PCM bytes, however they arrive, into chunks of a fixed number of frames. */
function createCutter(format, emit) {
  const frameBytes = bytesPerFrame(format);
  const frames = chunkFrames(format);
  const chunkBytes = frames * frameBytes;
  let piece = null;   // the chunk being filled. Each chunk is its own Buffer: what is handed out never changes
  let filled = 0;
  return {
    push(bytes) {
      let at = 0;
      while (at < bytes.length) {
        if (piece === null) { piece = Buffer.allocUnsafe(chunkBytes); }
        const n = Math.min(chunkBytes - filled, bytes.length - at);
        bytes.copy(piece, filled, at, at + n);
        filled += n;
        at += n;
        if (filled === chunkBytes) {
          const whole = piece;
          piece = null;
          filled = 0;
          emit(whole, frames);
        }
      }
    },
    /** The end of the stream: what is left goes out as a last, shorter chunk. Returns how many bytes made no whole frame. */
    flush() {
      const whole = filled - (filled % frameBytes);
      const stray = filled - whole;
      const last = whole > 0 ? piece.subarray(0, whole) : null;
      piece = null;
      filled = 0;
      if (last !== null) { emit(last, whole / frameBytes); }
      return stray;
    },
  };
}

/** Why `pcm` cannot be written, as an error, or null when it can. */
function notMasterPcm(pcm) {
  if (!Buffer.isBuffer(pcm)) { return new TypeError('write: the audio must be a Buffer'); }
  if (pcm.length % bytesPerFrame(MASTER) !== 0) { return new RangeError('write: the audio must be whole frames of the master format'); }
  return null;
}

/** The master format: nothing to convert, only to cut. */
function cutOnly({ format, onChunk, log }) {
  const key = formatKey(format);
  const frameBytes = bytesPerFrame(MASTER);
  let framesIn = 0;
  let framesOut = 0;
  let state = 'open';    // then ended, stopped or failed
  let error = null;
  let cutting = false;   // the cutter is at work, so this may be a call from inside onChunk
  let finish;
  const done = new Promise((resolve) => { finish = resolve; });

  const cutter = createCutter(format, (data, frames) => {
    if (state !== 'open') { return; }   // stopped from inside the callback: nothing more goes out
    const first = framesOut;
    framesOut += frames;
    onChunk({ data, frames, first });
  });

  /** Run the cutter. A callback that throws breaks the stream: the chunk it was given is lost. */
  function cut(work) {
    cutting = true;
    try {
      work();
    } catch (err) {
      const broke = thrownBy(key, 'onChunk', err);
      log('warn', forLog(broke));
      if (state === 'open') {
        state = 'failed';
        error = broke;
        finish(error);
      }
    } finally {
      cutting = false;
    }
  }

  return {
    format,
    header: null,
    done,
    write(pcm) {
      // The cutter is in the middle of the audio that led here: more of it
      // now would go out ahead of what is still to come. Thrown, not
      // rejected, so that it surfaces through the callback it came from.
      if (cutting) { throw new TypeError('write() called from inside onChunk'); }
      const bad = notMasterPcm(pcm);
      if (bad !== null) { return Promise.reject(bad); }
      if (state === 'failed') { return Promise.reject(error); }
      if (state !== 'open') { return Promise.resolve(false); }
      framesIn += pcm.length / frameBytes;
      cut(() => cutter.push(pcm));
      return state === 'failed' ? Promise.reject(error) : Promise.resolve(true);
    },
    end() {
      if (cutting) { throw new TypeError('end() called from inside onChunk'); }
      if (state === 'open') {
        cut(() => cutter.flush());
        if (state === 'open') {
          state = 'ended';
          finish(null);
        }
      }
      return done;
    },
    stop() {
      if (state === 'open') {
        state = 'stopped';
        finish(null);
      }
      return done;
    },
    get framesIn() { return framesIn; },
    get framesOut() { return framesOut; },
  };
}

/** Any other format: one ffmpeg process, fed on its stdin and read on its stdout. */
function viaFfmpeg({ ffmpegPath, format, onChunk, onHeader, spawn, log }) {
  const flac = format.codec === 'flac';
  const key = formatKey(format);
  const frameBytes = bytesPerFrame(MASTER);
  let framesIn = 0;
  let framesOut = 0;
  let header = null;
  // open, then: ending and ended (end() was called and ffmpeg finished the
  // stream), or stopped (stop()), or failed
  let state = 'open';
  let error = null;
  let pipeBroke = false;
  const pending = new Set();   // writes ffmpeg has not taken yet: { resolve, reject }

  const ffmpeg = startFfmpeg({ ffmpegPath, args: encodeArgs(format), feed: true, spawn, log });
  const stdin = ffmpeg.proc?.stdin ?? null;
  const live = () => state === 'open' || state === 'ending';

  function fail(err) {
    if (!live()) { return; }
    state = 'failed';
    error = err;
    ffmpeg.kill();
    for (const write of pending) { write.reject(err); }
    pending.clear();
    // Said here as well as to the caller: `done` does not reject, so a caller
    // that is not looking would otherwise lose it.
    log('warn', forLog(err));
  }

  /** Give one of the caller's callbacks its value. One that throws breaks this stream, and nothing else. */
  function hand(name, callback, value) {
    try {
      callback(value);
    } catch (err) {
      const broke = thrownBy(key, name, err);
      // It may have stopped the encoder first: then there is no stream left to break, only this to say.
      if (live()) { fail(broke); } else { log('warn', forLog(broke)); }
    }
  }

  function emit(data, frames) {
    if (!live()) { return; }   // stopped from inside a callback, or broken by one: nothing more goes out
    const first = framesOut;
    framesOut += frames;
    hand('onChunk', onChunk, { data, frames, first });
  }

  const splitter = flac ? createFlacSplitter() : null;
  const cutter = flac ? null : createCutter(format, emit);

  /** ffmpeg's FLAC output: the next bytes of it, or (last) the news that there are no more. */
  function takeFlac(bytes, last) {
    let out;
    try {
      out = last ? splitter.end() : splitter.push(bytes);
    } catch (err) {
      // A FlacError says what was wrong with the stream. Anything else is a
      // mistake in the splitter: kept to this stream all the same, and logged
      // with where it came from.
      fail(new EncodeError(`the ${key} encoder's output could not be followed (${err?.message || err})`, { cause: err instanceof FlacError ? undefined : err }));
      return;
    }
    if (out.header !== null) {
      const info = splitter.info;
      if (info.sampleRate !== format.sampleRate || info.channels !== format.channels || info.bitDepth !== format.bitDepth) {
        fail(new EncodeError(`ffmpeg made ${info.sampleRate} Hz, ${info.channels} channels, ${info.bitDepth} bits where ${key} was asked for`));
        return;
      }
      header = out.header;
      if (onHeader !== null) { hand('onHeader', onHeader, header); }
    }
    for (const frame of out.frames) {
      if (!live()) { return; }
      // Every frame but a stream's last is one full block. Anything else means
      // the stream was cut in the wrong place, and every time stamp after it
      // would be wrong by the difference.
      const sound = last ? frame.samples >= 1 && frame.samples <= FLAC_BLOCK_SAMPLES : frame.samples === FLAC_BLOCK_SAMPLES;
      if (!sound) {
        fail(new EncodeError(`the ${key} encoder made a frame of ${frame.samples} samples, not ${FLAC_BLOCK_SAMPLES}`));
        return;
      }
      emit(frame.data, frame.samples);
    }
  }

  ffmpeg.proc?.stdout.on('data', (bytes) => {
    if (!live()) { return; }
    if (flac) { takeFlac(bytes, false); } else { cutter.push(bytes); }
  });

  const done = ffmpeg.exited.then(({ code, signal, error: startError, stderr }) => {
    if (!live()) { return error; }
    if (startError !== null) {
      fail(new EncodeError(`could not start ffmpeg for ${key}: ${startError?.message || startError}`));
    } else if (state === 'ending' && code === 0 && !pipeBroke) {
      // The stream is complete: what ffmpeg was holding back has arrived.
      if (flac) {
        // An encoder that was never given audio has no stream to finish.
        if (framesIn > 0 || header !== null) { takeFlac(null, true); }
      } else if (cutter.flush() !== 0) {
        fail(new EncodeError(`the ${key} encoder's output ended inside a frame`));
      }
      if (state === 'ending') {
        state = 'ended';
        // ffmpeg read its input to the end, so it took every write. One whose
        // answer the runtime never delivered must not wait for ever.
        for (const write of pending) { write.resolve(true); }
        pending.clear();
      }
    } else {
      // An exit code is ffmpeg's own doing. With none it was killed: by this
      // encoder, when a write found the pipe broken, or by something else.
      const what = pipeBroke && code === null ? 'stopped taking audio' : `stopped by itself (${describeExit({ code, signal })})`;
      fail(new EncodeError(`the ${key} encoder ${what}: ${lastWords(stderr) || 'ffmpeg gave no reason'}`, { code, signal, stderr }));
    }
    return error;
  });

  function write(pcm) {
    const bad = notMasterPcm(pcm);
    if (bad !== null) { return Promise.reject(bad); }
    if (state === 'failed') { return Promise.reject(error); }
    if (state !== 'open') { return Promise.resolve(false); }
    // ffmpeg could not even be attempted: `done` is about to say why.
    if (stdin === null) { return done.then((err) => Promise.reject(err)); }
    if (pcm.length === 0) { return Promise.resolve(true); }
    framesIn += pcm.length / frameBytes;
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject };
      pending.add(entry);
      stdin.write(pcm, (err) => {
        if (err) {
          // ffmpeg is not reading any more. If that is news (the encoder was
          // not stopped and has not failed), make sure ffmpeg ends; what it
          // was is said, to this write as well, once it has.
          if (live()) {
            pipeBroke = true;
            ffmpeg.kill();
          }
          return;
        }
        if (pending.delete(entry)) { resolve(true); }
      });
    });
  }

  function end() {
    if (state === 'open') {
      state = 'ending';
      stdin?.end();
    }
    return done;
  }

  function stop() {
    if (live()) {
      state = 'stopped';
      ffmpeg.kill();
      for (const entry of pending) { entry.resolve(false); }
      pending.clear();
    }
    return done;
  }

  return {
    format,
    write,
    end,
    stop,
    done,
    get header() { return header; },
    get framesIn() { return framesIn; },
    get framesOut() { return framesOut; },
  };
}

/**
 * Start an encoder for one format.
 *   ffmpegPath   the ffmpeg binary. Not needed for the master format
 *   format       { codec, sampleRate, channels, bitDepth }: one that
 *                canProduce() says yes to
 *   onChunk      called with each chunk, in order: { data, frames, first }.
 *                For the master format it is called from inside write()
 *   onHeader     FLAC only: called once, before the first chunk, with the
 *                codec header (the bytes stream/start carries as base64)
 *
 * Returns:
 *   write(pcm)   give it the next audio, whole frames of the master format. A
 *                Promise: true once the audio is on its way to ffmpeg, false
 *                when it was not taken because the encoder has been stopped
 *                or ended. Rejects with the EncodeError once the stream has
 *                broken. Wait for each write before the next, and no more
 *                than a write and a pipe's worth of audio is ever on its way.
 *                (Node answers when ffmpeg's pipe has the audio. Bun answers
 *                the first write at once, so there a failure can be told to
 *                the write after the one that met it.)
 *   end()        there is no more audio: the last chunk comes out. Returns `done`
 *   stop()       give up: ffmpeg is killed and no more chunks come. Returns `done`
 *   done         a Promise that never rejects: resolves once nothing more will
 *                come out, with the EncodeError that broke the stream, or null
 *   header       FLAC: the codec header once ffmpeg has written it; else null
 *   framesIn     frames written so far
 *   framesOut    frames in the chunks given out so far
 *
 * An ffmpeg that stops reading makes write() wait for as long as it does.
 * Nothing here limits that: the caller knows how long is too long.
 */
export function createEncoder({ ffmpegPath, format, onChunk, onHeader = null, spawn, log = () => {} }) {
  if (!canProduce(format)) { throw new RangeError('createEncoder: not a format this server can send'); }
  if (typeof onChunk !== 'function') { throw new TypeError('createEncoder: onChunk must be a function'); }
  if (onHeader !== null && typeof onHeader !== 'function') { throw new TypeError('createEncoder: onHeader must be a function'); }
  // Our own copy: the caller's object may change later, and this must not.
  const own = Object.freeze({ codec: format.codec, sampleRate: format.sampleRate, channels: format.channels, bitDepth: format.bitDepth });
  const say = safely(log);
  if (isMaster(own)) { return cutOnly({ format: own, onChunk, log: say }); }
  if (typeof ffmpegPath !== 'string' || ffmpegPath === '') { throw new TypeError('createEncoder: ffmpegPath must be the path of the ffmpeg binary'); }
  return viaFfmpeg({ ffmpegPath, format: own, onChunk, onHeader, spawn, log: say });
}
