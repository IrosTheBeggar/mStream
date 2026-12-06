// One track, decoded to the engine's master format by one ffmpeg process
// (docs/multiroom-plan.md, decisions 6 and 7).
//
// Whatever the file is, what comes out is the master format (formats.js): CD
// audio. ffmpeg resamples and remixes where the file is something else.
//
// The scheduler does not want a stream that pushes; it wants "the next N
// frames" when it has room for them. So this is a reader:
//
//   const decoder = createDecoder({ ffmpegPath, file });
//   const pcm = await decoder.read(2205);   // exactly 2205 frames
//   ...                                     // fewer at the end of the track
//   await decoder.read(2205);               // then null
//
// ffmpeg decodes far faster than anything plays. What it has decoded and
// nobody has asked for waits here, and past a mark (about three seconds of
// audio) this stops reading ffmpeg's pipe. A full pipe is what holds ffmpeg
// back, so a paused group costs a few hundred kilobytes and no CPU.
//
// The position in the track is the caller's to count: startFrame plus what
// read() has returned, in frames of the master format. From a start position
// that is exact for WAV and FLAC and good to about ten milliseconds for the
// lossy formats (see decodeArgs).
//
// Three rules for whoever uses one:
//
//   - End it. A decoder is over when it has been read to its end or stopped.
//     One that is merely dropped keeps its ffmpeg, held back, and the track's
//     file open, for as long as the engine runs.
//   - To abandon one, stop() it. A stopped decoder never rejects a read: the
//     waiting ones and every later one are null.
//   - Wait for, or catch, every read(). Once ffmpeg has failed, every read
//     rejects, and in the engine a rejection nobody handles is fatal.

import path from 'node:path';
import { MASTER, bytesPerFrame } from './formats.js';
import { startFfmpeg, safely, describeExit, lastWords } from './ffmpeg-process.js';

/** A track that could not be decoded, or not to its end. */
export class DecodeError extends Error {
  constructor(message, { code = null, signal = null, stderr = '' } = {}) {
    super(message);
    this.name = 'DecodeError';
    this.code = code;       // ffmpeg's exit code, when it ran and exited
    this.signal = signal;   // or what killed it
    this.stderr = stderr;   // the end of what it said
  }
}

// How much decoded audio may wait for a reader before ffmpeg is held back:
// three seconds of the master format.
export const HIGH_WATER_BYTES = 512 * 1024;

/**
 * ffmpeg's arguments for decoding `file` from `startFrame` on.
 *
 * -protocol_whitelist: a library file is data. One that turns out to be a
 *     playlist must not make ffmpeg open a network address.
 * file:   the path is a file whatever it looks like, a leading dash included.
 * -ss before -i seeks in the file, so a seek costs the same wherever it
 *     lands, and ffmpeg then decodes up to the position. How close it gets
 *     depends on the format (measured): to the sample for WAV and FLAC; the
 *     right place for MP3, where the first 30 ms differ while the decoder
 *     settles; a few hundred frames late or early for AAC and Vorbis. An MP3
 *     with a variable bitrate and no index lands where ffmpeg guesses.
 * -map 0:a:0   the first audio stream, and nothing else: no cover art.
 * -af     ffmpeg's own way from mono to stereo gives each side 0.707 of the
 *     signal, so a mono track would play 3 dB quieter than everything around
 *     it. Instead: what is wider than stereo is mixed down by ffmpeg's rules
 *     (aformat), and then a mono signal is copied to both sides as it is
 *     (pan; a mono signal is the channel FC). For a stereo file both steps do
 *     nothing, and a 16-bit one comes through bit for bit.
 *     Two kinds of file this does not reach, both rare. One channel that is
 *     labelled as a left or a right speaker still comes out 3 dB down. Two
 *     channels labelled as anything but left and right (a left and a centre,
 *     a pair of surrounds) are refused by ffmpeg's mixer: a DecodeError.
 */
export function decodeArgs({ file, startFrame = 0 }) {
  return [
    '-hide_banner', '-nostdin', '-loglevel', 'error',
    '-protocol_whitelist', 'file,pipe',
    ...(startFrame > 0 ? ['-ss', (startFrame / MASTER.sampleRate).toFixed(6)] : []),
    '-i', `file:${file}`,
    '-map', '0:a:0',
    '-af', 'aformat=channel_layouts=mono|stereo,pan=stereo|FL=FL+FC|FR=FR+FC',
    '-f', 's16le', '-acodec', 'pcm_s16le', '-ar', String(MASTER.sampleRate), '-ac', String(MASTER.channels),
    'pipe:1',
  ];
}

/**
 * Start decoding a file.
 *   ffmpegPath   the ffmpeg binary
 *   file         the track, as an absolute path
 *   startFrame   where in the track to begin, in frames of the master format
 *
 * Returns:
 *   read(frames)   a Promise of the next `frames` frames as a Buffer. At the
 *                  end of the track: what is left, then null. Rejects with a
 *                  DecodeError when ffmpeg failed, after everything it did
 *                  decode has been read. Reads are answered in the order made.
 *   stop()         give up: ffmpeg is killed, and this and every later read
 *                  is null, also when ffmpeg had failed. Returns `done`.
 *   done           a Promise that never rejects: resolves once ffmpeg has gone
 *                  and its output is read to the end or dropped by stop().
 *                  Its value is the DecodeError, or null.
 *   delivered      frames returned by read() so far
 *   buffered       bytes decoded and not yet read
 *   pid            ffmpeg's process id, or null when it never started
 */
export function createDecoder({ ffmpegPath, file, startFrame = 0, highWaterBytes = HIGH_WATER_BYTES, spawn, log = () => {} }) {
  if (typeof ffmpegPath !== 'string' || ffmpegPath === '') { throw new TypeError('createDecoder: ffmpegPath must be the path of the ffmpeg binary'); }
  if (typeof file !== 'string' || !path.isAbsolute(file)) { throw new TypeError('createDecoder: file must be an absolute path'); }
  if (!Number.isSafeInteger(startFrame) || startFrame < 0) { throw new RangeError('createDecoder: startFrame must be a whole number of frames, zero or more'); }

  const frameBytes = bytesPerFrame(MASTER);
  let chunks = [];      // what ffmpeg wrote and nobody has read, oldest first
  let offset = 0;       // how much of chunks[0] has been given out
  let buffered = 0;
  let delivered = 0;
  const waiters = [];   // reads not yet answered: { bytes, resolve, reject }
  let ended = false;    // ffmpeg has gone and all it wrote is in `chunks`
  let error = null;
  let stopped = false;
  let holding = false;  // not reading ffmpeg's pipe, because enough is waiting

  const say = safely(log);
  const ffmpeg = startFfmpeg({ ffmpegPath, args: decodeArgs({ file, startFrame }), spawn, log: say });
  const stdout = ffmpeg.proc?.stdout ?? null;

  /** The next `bytes` bytes, which are there. */
  function take(bytes) {
    let out;
    const first = chunks[0];
    if (first.length - offset >= bytes) {
      out = first.subarray(offset, offset + bytes);
      offset += bytes;
      if (offset === first.length) { chunks.shift(); offset = 0; }
    } else {
      out = Buffer.allocUnsafe(bytes);
      let filled = 0;
      while (filled < bytes) {
        const head = chunks[0];
        const n = Math.min(head.length - offset, bytes - filled);
        head.copy(out, filled, offset, offset + n);
        filled += n;
        offset += n;
        if (offset === head.length) { chunks.shift(); offset = 0; }
      }
    }
    buffered -= bytes;
    delivered += bytes / frameBytes;
    return out;
  }

  /** Read ffmpeg's pipe or leave it alone, by how much is waiting and whether anyone is. */
  function flow() {
    if (ended || stopped || stdout === null) { return; }
    if (waiters.length > 0 || buffered <= highWaterBytes / 2) {
      if (holding) { holding = false; stdout.resume(); }
    } else if (buffered >= highWaterBytes && !holding) {
      holding = true;
      stdout.pause();
    }
  }

  /** Answer every read that can be answered now. */
  function pump() {
    while (waiters.length > 0) {
      const waiter = waiters[0];
      if (stopped) {
        waiter.resolve(null);
      } else if (buffered >= waiter.bytes) {
        waiter.resolve(take(waiter.bytes));
      } else if (!ended) {
        break;
      } else if (buffered >= frameBytes) {
        // The end of the track: what is left of it, in whole frames.
        waiter.resolve(take(buffered - (buffered % frameBytes)));
      } else {
        // Nothing is left but, at most, the bytes of a frame ffmpeg did not finish.
        chunks = [];
        offset = 0;
        buffered = 0;
        if (error !== null) { waiter.reject(error); } else { waiter.resolve(null); }
      }
      waiters.shift();
    }
    flow();
  }

  stdout?.on('data', (bytes) => {
    if (stopped) { return; }
    chunks.push(bytes);
    buffered += bytes.length;
    pump();
  });

  const done = ffmpeg.exited.then(({ code, signal, error: startError, stderr }) => {
    ended = true;
    if (!stopped) {
      if (startError !== null) {
        error = new DecodeError(`could not start ffmpeg: ${startError?.message || startError}`);
      } else if (code !== 0) {
        error = new DecodeError(`ffmpeg could not decode the file (${describeExit({ code, signal })}): ${lastWords(stderr) || 'it gave no reason'}`, { code, signal, stderr });
      }
    }
    // The waiting reads first: nothing that follows may keep them waiting.
    pump();
    if (!stopped && error === null && stderr !== '') {
      // Decoded to the end, with complaints on the way: a damaged frame, a bad tag.
      say('debug', `ffmpeg, decoding ${file}: ${lastWords(stderr)}`);
    }
    return error;
  });

  function read(frames) {
    if (!Number.isSafeInteger(frames) || frames < 1) { return Promise.reject(new RangeError('read: frames must be a whole number, one or more')); }
    return new Promise((resolve, reject) => {
      waiters.push({ bytes: frames * frameBytes, resolve, reject });
      pump();
    });
  }

  function stop() {
    if (!stopped) {
      stopped = true;
      chunks = [];
      offset = 0;
      buffered = 0;
      ffmpeg.kill();
      // Let what is left in the pipe run out, or the pipe never closes.
      if (holding) { holding = false; stdout.resume(); }
      pump();
    }
    return done;
  }

  return {
    read,
    stop,
    done,
    get delivered() { return delivered; },
    get buffered() { return buffered; },
    get pid() { return ffmpeg.proc?.pid ?? null; },
  };
}
