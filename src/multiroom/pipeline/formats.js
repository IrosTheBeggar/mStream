// The audio formats the playback engine deals in (docs/multiroom-plan.md,
// decisions 6 and 7, and section 4.5).
//
// Inside the engine a group's audio is ONE format, the master: every track is
// decoded to it, whatever the file was. What a speaker is sent is either the
// master as it is, or the master run through one ffmpeg process that turns it
// into the format that speaker asked for. So "which formats can this server
// send" is a question about ffmpeg arguments, and this file is where it is
// answered once: the player role asks canProduce() before it activates a
// speaker, and the encoders refuse to start for anything it says no to.
//
// A format here is { codec, sampleRate, channels, bitDepth }, the shape
// roles/player.js gives the formats a client lists.

/**
 * What every track is decoded to: CD audio. Most libraries are CD rips, so
 * for most tracks decoding changes nothing but the container.
 */
export const MASTER = Object.freeze({ codec: 'pcm', sampleRate: 44100, channels: 2, bitDepth: 16 });

// What the Sendspin spec requires every server to send: FLAC at 16 or 24
// bits and PCM at 16, mono or stereo, at 44.1 or 48 kHz. (Opus is optional,
// and not here.)
export const SAMPLE_RATES = Object.freeze([44100, 48000]);
export const CHANNEL_COUNTS = Object.freeze([1, 2]);
export const BIT_DEPTHS = Object.freeze({ pcm: Object.freeze([16]), flac: Object.freeze([16, 24]) });

// How audio is cut for the wire. The spec allows a chunk 15 to 150 ms long.
// PCM can be cut anywhere, and is cut every 50 ms: the server's cost is per
// message, so shorter buys nothing. FLAC comes in the frames the encoder
// makes, one frame to a chunk: 4096 samples, 93 ms at 44.1 kHz and 85 ms at 48.
export const PCM_CHUNK_MS = 50;
export const FLAC_BLOCK_SAMPLES = 4096;
export const MIN_CHUNK_US = 15000;
export const MAX_CHUNK_US = 150000;

/** Can this server send audio in that format? Answers no, and never throws, for anything that is not one. */
export function canProduce(format) {
  if (format === null || typeof format !== 'object') { return false; }
  // hasOwn: a codec named "toString" must find no list here, not Object's method.
  return Object.hasOwn(BIT_DEPTHS, format.codec) && BIT_DEPTHS[format.codec].includes(format.bitDepth)
    && CHANNEL_COUNTS.includes(format.channels) && SAMPLE_RATES.includes(format.sampleRate);
}

export const sameFormat = (a, b) => a.codec === b.codec && a.sampleRate === b.sampleRate && a.channels === b.channels && a.bitDepth === b.bitDepth;

/** Is this the master, which goes out as it is? */
export const isMaster = (format) => sameFormat(format, MASTER);

/** A format as one word, for a map of the encoders in use and for log lines. */
export const formatKey = (format) => `${format.codec}/${format.sampleRate}/${format.channels}/${format.bitDepth}`;

/** Bytes in one PCM frame (one sample for every channel). */
export const bytesPerFrame = (format) => format.channels * (format.bitDepth / 8);

/** How many frames this server puts in one chunk of that format (the last chunk of a stream may hold fewer). */
export function chunkFrames(format) {
  return format.codec === 'flac' ? FLAC_BLOCK_SAMPLES : Math.round(format.sampleRate * PCM_CHUNK_MS / 1000);
}

/**
 * How long `frames` frames last at `sampleRate`, in whole microseconds.
 *
 * For time stamps, give it the count of frames since the stream's start, not
 * one chunk's: adding up rounded chunk lengths drifts, and a position on the
 * timeline does not. (Exact while frames x 1,000,000 fits in 53 bits: over two
 * days of audio at 44.1 kHz.)
 */
export const framesToUs = (frames, sampleRate) => Math.round(frames * 1e6 / sampleRate);
