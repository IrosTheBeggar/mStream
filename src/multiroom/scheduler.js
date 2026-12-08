// One group's audio while it plays: what is decoded, what is encoded, and what
// is sent to whom, and when (docs/multiroom-plan.md, section 4.5).
//
// THE TIMELINE is the whole trick. While a group plays there is one stream of
// audio, counted in frames of the master format from zero, and one pin:
//
//     stream frame 0 leaves the speakers at server time `originUs`
//
// Every time stamp is that pin plus a count of frames, never the moment
// something happened to be sent. Each speaker turns the stamp into its own
// clock and plays the chunk then, which is how they agree with each other.
//
// What feeds the timeline:
//
//   the program   the tracks on it, one after another with no gap: which
//                 stream frame each began at, and where it ended once its
//                 file ran out. The next track is taken from the queue (the
//                 group is asked) only when the playing one is nearly over,
//                 so that an edit to the queue still counts until then.
//   the PCM       decoded up to 30 s ahead of what is playing, and kept that
//                 long, so that a speaker can join late and a new format can
//                 be started from the middle.
//   a lane        an encoder (pipeline/encoders.js) fed that PCM, and the
//                 chunks it has made, each with its place on the timeline.
//                 There is one per format in use, shared by the speakers of
//                 that format. (A speaker whose audio ends between two of
//                 its chunks has one to itself: after a change of format in
//                 mid-stream, or when an encoder had to be started again.)
//   a stream      one per speaker: which lane it is on, how far it has been
//                 sent, and how full the speaker says its buffer may get.
//
// Starting takes a moment (ffmpeg has to start, and a FLAC stream cannot be
// announced before its header exists), so the pin is set only when every lane
// has its first chunk: prepare, then pin. A seek or a skip prepares the new
// audio the same way and tells the speakers to drop the old only when the new
// is ready. Until then they go on playing what they already hold; nothing
// more of the old audio is sent meanwhile.
//
// A scheduler plays what it is told and asks the group for what follows. The
// queue, the group's state, who is in the group and what each connection is
// told about it (group/update, the 'playback' activity) are the group's
// (groups.js). A speaker is whatever has the handful of methods used here:
//
//   id, open            a name for the log; false once its socket has gone
//   ready()             it may be sent a stream now: available, its player
//                       state known, playback declared on its connection
//   player()            { support: { formats, bufferCapacity },
//                         state: { outputDelayMs, requiredLeadTimeMs, minBufferMs, format } }
//   streamStart(player) stream/start with this player object
//   streamClear()       stream/clear
//   streamEnd()         stream/end
//   sendAudio(timestampUs, data)   one audio chunk
//   buffered()          bytes its socket has not sent yet
//
// connection.js gives one out, and the unit tests have their own.

import { MASTER, canProduce, chunkFrames, formatKey, framesToUs } from './pipeline/formats.js';
import { createDecoder as startDecoder } from './pipeline/decoder.js';
import { createEncoder as startEncoder } from './pipeline/encoders.js';

const RATE = MASTER.sampleRate;
const FRAME_BYTES = 4;
// What the spec counts for a chunk besides its audio: the type byte, the time stamp and send_ahead.
const CHUNK_HEADER_BYTES = 13;

// How far ahead of what is playing audio is decoded, encoded and sent.
export const HORIZON_MS = 30000;
// How long before a track ends the next one is taken from the queue. From
// then on that track is as good as playing: its first seconds are in the
// speakers' buffers.
export const COMMIT_MS = 5000;
export const TICK_MS = 20;
// The most time one tick spends sending. Filling ten speakers' buffers in
// one go held the thread for over 100 ms (plan, section 4.5).
export const SEND_BUDGET_US = 2000;
// The least the first chunk is stamped ahead, whatever the speakers ask for.
export const MIN_LEAD_MS = 250;
// Added to what a speaker asks for: the network, and this thread's own ticks.
export const SAFETY_LEAD_MS = 150;
// A speaker with nothing buffered is not sent a chunk that is due sooner than
// this (plus what it asks for): it would arrive too late to be played whole.
export const LATE_MARGIN_MS = 50;
// A speaker's delays each stop at 5 s in the spec; its lead time has no
// limit there, and one speaker must not be able to hold a group's start back.
export const MAX_LEAD_MS = 10000;
// How long a start waits for every lane's first chunk before it goes ahead
// without the slow ones (they join when they are ready, as a late speaker does).
export const PREPARE_TIMEOUT_MS = 2500;
// Decoded while preparing: enough for every encoder's first chunks.
const PREPARE_MS = 3000;
// How much later than "now plus its lead" a lane started in mid-stream
// begins, to give its ffmpeg time to start.
export const LANE_START_MS = 400;
// How much audio a speaker is sent at once when its stream begins or is
// cleared (beyond its own lead), and how fast its buffer is filled after
// that, as a multiple of the speed it plays at. What is sent is in line and
// cannot be overtaken: a volume change or a group/update waits behind it, and
// the next seek throws it away. On a slow connection it waits in the relay's
// queue towards the speaker, where thirty seconds at once, a few seeks in a
// row, would reach the relay's limit and cost the speaker its connection.
export const BURST_MS = 2000;
export const FILL_SPEED = 4;
// A speaker's socket holding this much unsent is not sent more for now. About
// a second and a half of PCM: what a command to the speaker then waits behind.
export const SOCKET_HIGH_WATER_BYTES = 256 * 1024;
// ffmpeg not taking audio, or not giving any, for this long has hung.
export const STALL_MS = 15000;
// Longer for the first audio in or out of a process: starting ffmpeg can take
// many seconds on a machine that is busy or that scans every program it runs.
export const START_STALL_MS = 60000;
// One failed track is skipped. This many in a row with nothing played is a
// queue that cannot be played at all (ffmpeg gone, a share unmounted).
export const MAX_FAILED_IN_A_ROW = 3;
// How often a format's encoder may be started again within one run of audio.
// Counted for the format, not for each encoder: when a speaker has one to
// itself beside the one the others share, a fault that breaks both counts twice.
const MAX_LANE_RESTARTS = 3;
const SLICE_FRAMES = RATE / 2;

const usOf = (frames) => framesToUs(frames, RATE);
const framesOf = (us) => us * RATE / 1e6;
// The first stream frame at or after a time that was itself made from a count
// of frames: rounding that to microseconds must not push it one frame on.
const frameAtOrAfter = (us) => Math.ceil(framesOf(us) - 0.05);

/**
 * An error of the scheduler's own making, with a word for what kind it is.
 * The group shows its speakers' owners that word's meaning, never an error's
 * text: ffmpeg's own words name the file and where ffmpeg is.
 */
const problem = (reason, message) => Object.assign(new Error(message), { reason });

/** A promise that rejects if `promise` has not settled in `ms`. */
function within(promise, ms, what, timers) {
  let timer;
  const late = new Promise((_resolve, reject) => {
    timer = timers.setTimeout(() => reject(problem('stalled', `${what} for ${ms / 1000} s`)), ms);
    timer?.unref?.();
  });
  return Promise.race([promise, late]).finally(() => timers.clearTimeout(timer));
}

/**
 * The format this speaker gets: the one it says it prefers now, else the
 * first it listed that this server can make. If that one is at another sample
 * rate than the master and the speaker also listed the same thing at the
 * master's rate, it gets that: nothing has to be resampled, and what it plays
 * is the file's own samples. (The spec allows the choice for this reason.)
 */
export function pickFormat(player) {
  const preferred = player.state?.format ?? null;
  if (preferred !== null && canProduce(preferred)) { return preferred; }
  const formats = player.support.formats;
  const first = formats.find(canProduce) ?? null;
  if (first === null || first.sampleRate === RATE) { return first; }
  return formats.find((format) => format.sampleRate === RATE && format.codec === first.codec
    && format.channels === first.channels && format.bitDepth === first.bitDepth && canProduce(format)) ?? first;
}

/**
 * What a speaker that has nothing buffered asks of its next chunk: how far
 * ahead of the moment it is sent it has to be. The spec's floor, which is the
 * buffer it wants and its output delay (it plays everything that much sooner).
 */
export function needUs(player) {
  const state = player.state;
  return Math.min(state.minBufferMs + state.outputDelayMs, MAX_LEAD_MS) * 1000;
}

/**
 * How far ahead this speaker's first chunk is stamped: the floor above
 * stretched to the lead time it would like (free for audio that comes from a
 * file), and a margin for the network and this thread's own ticks.
 */
export function leadUs(player) {
  const state = player.state;
  const asked = Math.max(state.requiredLeadTimeMs, state.minBufferMs) + state.outputDelayMs;
  return (Math.min(asked, MAX_LEAD_MS) + SAFETY_LEAD_MS) * 1000;
}

/** What stream/start says of an encoder's audio, and the same as one string, to tell two of them apart. */
function configOf(format, header) {
  const player = { codec: format.codec, sample_rate: format.sampleRate, channels: format.channels, bit_depth: format.bitDepth };
  if (header !== null) { player.codec_header = header.toString('base64'); }
  return { player, key: JSON.stringify(player) };
}

/**
 * A scheduler for one group.
 *   clock        { now() }: the engine's clock, microseconds
 *   ffmpegPath   () → the ffmpeg binary, or null while there is none
 *   log          (level, message)
 *   hooks        the group's side:
 *     next(item)          the track after `item` in the queue, as
 *                         { item, frame }, or null. Asked once per track, when
 *                         the one before is nearly over: the answer is final
 *     started(item, at)   `item` has begun to play ({ atUs, frame })
 *     finished(item, how) it has stopped ({ completed, playedFrames })
 *     failed(item, err)   it could not be decoded, or not to its end
 *     ended(why)          nothing is left to play (why.error when it gave up)
 *     streaming()         a speaker has begun to be sent audio, or one has
 *                         stopped being sent it while the playback goes on
 *                         (optional). A speaker's first chunk goes out some
 *                         time after whatever put it on the timeline: after a
 *                         start, after it joined. Whoever shows which speakers
 *                         play has to hear of that moment too
 *     timeline()          what timeline() gives has changed, other than by
 *                         time passing (optional): the pin has been set, so
 *                         it is known when the first frame will be heard; or
 *                         the first audio of the track that follows has been
 *                         decoded, so that track is on the timeline; or a
 *                         start that is being prepared will begin with the
 *                         next track, the one it was sent to having no audio
 *   createDecoder, createEncoder, timers   for the unit tests
 *
 * Returns:
 *   start({ item, frame })   play this track from this frame of it
 *   jump({ item, frame })    the same while playing: a seek or a skip
 *   stop()                   end it; returns where it was, as position() does
 *   queueChanged()           the queue has changed: something may follow now
 *   add(speaker), remove(speaker), changed(speaker)
 *   position()               { item, frame } being played now, or null
 *   timeline()               the tracks from the playing one on, and the
 *                            server time each is heard at
 *   heard()                  how many frames of that track have played since
 *                            the playhead entered it
 *   committed()              the ids of the tracks already on the timeline,
 *                            from the one that is playing
 *   catchUp()                call started() and finished() for what has played
 *                            up to now, not at the next tick
 *   phase                    'idle', 'preparing' or 'playing'
 *   tick(), snapshot()
 */
export function createScheduler({
  clock, ffmpegPath, log = () => {}, hooks,
  createDecoder = startDecoder, createEncoder = startEncoder,
  timers = { setTimeout, clearTimeout, setInterval, clearInterval },
}) {
  let gen = 0;            // every start, jump and stop begins a new one: what an older one's loops still do is dropped
  let phase = 'idle';
  let originUs = null;    // server time of stream frame 0, once pinned
  let program = [];       // { item, start, trackStart, end, error, entered }: start and end in stream frames
  let playing = 0;        // index of the segment the playhead is in
  let programEnd = null;  // the stream frame the program ends at, when nothing follows
  let endError = null;    // why nothing follows, when that is because nothing more could be played
  let decoder = null;
  let decoding = null;    // the segment `decoder` is filling
  let failedInARow = 0;
  let pcm = { blocks: [], start: 0, head: 0 };   // decoded audio from stream frame `start` up to `head`
  const lanes = new Set();      // every lane
  const shared = new Map();     // format key → the lane the speakers of that format are on
  const restarts = new Map();   // format key → how often an encoder for it was started again
  const members = new Set();    // every speaker of the group that is connected
  const streams = new Map();    // speaker → stream
  const gaveUp = new Set();     // speakers whose format's encoder kept failing: no stream until the next start
  let tickTimer = null;
  let prepareTimer = null;
  let waiters = [];
  let firstInTurn = null;       // the stream a tick sends to first
  const stats = { ticks: 0, slowestTickUs: 0, chunks: 0, underruns: 0 };

  const wake = () => {
    const waiting = waiters;
    waiters = [];
    for (const resolve of waiting) { resolve(); }
  };
  const nextWake = () => new Promise((resolve) => { waiters.push(resolve); });

  // ── where the playhead is ────────────────────────────────────────────────

  /** The stream frame leaving the speakers at `now`. Zero until the pin is set, and until its time has come. */
  const playhead = (now) => (originUs === null ? 0 : Math.max(0, Math.floor(framesOf(now - originUs))));

  function position() {
    if (phase === 'idle' || program.length === 0) { return null; }
    const head = playhead(clock.now());
    let seg = program[Math.min(playing, program.length - 1)];
    for (let i = playing; i < program.length; i++) {
      if (head < program[i].start) { break; }
      seg = program[i];
    }
    const into = Math.max(0, head - seg.start);
    return { item: seg.item, frame: seg.trackStart + (seg.end === null ? into : Math.min(into, seg.end - seg.start)) };
  }

  /**
   * What is on the timeline from the track that plays on, and when each
   * track on it is heard: for whoever shows the group's speakers what they
   * play.
   *   null                                       nothing is being played
   *   { pinned: false, tracks: [{ item, frame }] }
   *                                              a start, a seek or a skip is
   *                                              being prepared: the track it
   *                                              will begin with, and where in it
   *   { pinned: true, tracks: [{ item, frame, atUs }, ...] }
   *                                              each track from the playing
   *                                              one on: `frame` of it leaves
   *                                              the speakers at server time
   *                                              `atUs`, and the track goes on
   *                                              from there
   * The first of the tracks may be over by a tick and the next begun (the
   * list is from the track the last tick found playing): whoever asks picks
   * by the time. A track is on the list once audio of it has been decoded,
   * and not before: one that cannot be played is never on it, and one that
   * turned out to hold no audio is not either. Nobody hears those.
   */
  function timeline() {
    if (phase === 'idle' || program.length === 0) { return null; }
    if (originUs === null) {
      // Where position() says it is: past a track that could not be played, on the one that is prepared in its place.
      const where = position();
      return { pinned: false, tracks: [{ item: where.item, frame: where.frame }] };
    }
    const tracks = [];
    for (let i = playing; i < program.length; i++) {
      const seg = program[i];
      if (!seg.read || (seg.end !== null && seg.end === seg.start)) { continue; }
      tracks.push({ item: seg.item, frame: seg.trackStart, atUs: originUs + usOf(seg.start) });
    }
    return { pinned: true, tracks };
  }

  /** How many frames of the track the playhead is in have played since it was entered: none before it has been. */
  function heard(now = clock.now()) {
    if (phase !== 'playing') { return 0; }
    const seg = program[playing];
    if (seg === undefined || !seg.entered) { return 0; }
    const head = playhead(now);
    return Math.max(0, Math.min(head, seg.end ?? head) - seg.start);
  }

  // ── the program and the PCM ──────────────────────────────────────────────

  function openSegment(item, trackStart, at) {
    const seg = { item, start: at, trackStart, end: null, error: null, entered: false, read: false };
    program.push(seg);
    decoding = seg;
    try {
      decoder = createDecoder({ ffmpegPath: ffmpegPath(), file: item.file, startFrame: trackStart, log });
    } catch (err) {
      // No ffmpeg, or a path that is not one: the track is over before it began.
      closeSegment(seg, err);
    }
  }

  /** The decoder's file has run out, or failed: this is where the track ends on the timeline. */
  function closeSegment(seg, failure) {
    seg.end = pcm.head;
    decoder = null;
    decoding = null;
    // A file with no audio in it at all is a track that could not be played,
    // though ffmpeg found nothing wrong with it: with repeat on, a queue of
    // such files would otherwise be gone round for ever. (A track that was
    // started at its very end is not one of those: that is a seek to the end.)
    const err = failure ?? (seg.end === seg.start && seg.trackStart === 0 ? problem('no-audio', 'there is no audio in this file') : null);
    if (err === null) {
      failedInARow = 0;
      return;
    }
    seg.error = err;
    failedInARow = seg.end > seg.start ? 0 : failedInARow + 1;
    log('warn', `${seg.item.path}: ${err.message}`);
    hooks.failed(seg.item, err);
  }

  /** The PCM from stream frame `at` on, as much as there is in one piece; null when there is none yet. */
  function pcmAt(at) {
    for (let i = pcm.blocks.length - 1; i >= 0; i--) {
      const block = pcm.blocks[i];
      if (at >= block.start) {
        const offset = (at - block.start) * FRAME_BYTES;
        return offset < block.buf.length ? block.buf.subarray(offset) : null;
      }
    }
    return null;
  }

  // ── lanes: an encoder and the chunks it has made ─────────────────────────

  const hasData = (lane) => lane.count > 0;
  /**
   * Will this lane never have a chunk? Only one whose encoder was told the
   * audio is over without having been given any: the program is empty (a seek
   * to the very end of the last track, files with no audio in them). An
   * encoder that was given audio first has frames on their way, however short
   * the program: two seconds are decoded, handed over and declared over before
   * ffmpeg has made its first frame of them.
   */
  const barren = (lane) => lane.ended && lane.fedTo === lane.at;
  const streamsOn = (lane) => [...streams.values()].filter((stream) => stream.lane === lane);

  /**
   * Where frame `frames` of a lane's encoder is on the timeline, in
   * microseconds from the pin. One rounding, from a position in frames: two
   * lanes at the master's rate give the same frame the same time wherever
   * each of them began.
   */
  function laneUs(lane, frames) {
    const rate = lane.format.sampleRate;
    return rate === RATE ? usOf(lane.at + frames) : Math.round(lane.at * 1e6 / RATE + frames * 1e6 / rate);
  }

  /** Give a lane an encoder that starts at stream frame `at`. Its chunks go on the end of the lane's list. */
  function newEncoder(lane, at) {
    lane.at = at;
    lane.fedTo = at;
    lane.ended = false;
    lane.resumeAt = null;
    lane.taken = false;   // this encoder has taken audio: its ffmpeg is up
    lane.nextUs = laneUs(lane, 0);
    const mine = gen;
    let header = null;
    let config = null;   // what a speaker is told before it gets this encoder's first chunk
    let encoder;
    try {
      encoder = createEncoder({
        ffmpegPath: ffmpegPath(), format: lane.format, log,
        onHeader: (bytes) => { header = bytes; },
        onChunk: (chunk) => {
          if (mine !== gen || lane.encoder !== encoder) { return; }
          config ??= configOf(lane.format, header);
          const endUs = laneUs(lane, chunk.first + chunk.frames);
          lane.chunks.push({ startUs: laneUs(lane, chunk.first), endUs, data: chunk.data, bytes: CHUNK_HEADER_BYTES + chunk.data.length, config });
          lane.nextUs = endUs;
          lane.count += 1;
          // What a new chunk sets off (the pin, a stream's start) waits until
          // the encoder's callback has returned: none of it belongs inside
          // ffmpeg's output handler, where a mistake would look like a broken
          // encoder.
          if (!lane.told) {
            lane.told = true;
            queueMicrotask(() => {
              lane.told = false;
              if (mine !== gen || lane.encoder !== encoder) { return; }
              safely(() => laneHasMore(lane));
            });
          }
        },
      });
    } catch (err) {
      // It could not even be attempted (no ffmpeg). Said the way a broken one is.
      lane.encoder = null;
      queueMicrotask(() => { if (mine === gen) { safely(() => laneFailed(lane, err)); } });
      return;
    }
    lane.encoder = encoder;
    encoder.done.then((err) => {
      if (err !== null && mine === gen && lane.encoder === encoder) { safely(() => laneFailed(lane, err)); }
    });
    feedLane(lane);
  }

  /** A new lane from stream frame `at`: the one for its format (`common`), or one for a single speaker. */
  function openLane(format, at, common = true) {
    const key = formatKey(format);
    const lane = {
      key, format, common,
      encoder: null,
      at,               // the stream frame its encoder began at
      fedTo: at,        // how far its encoder has been fed
      ended: false,     // its encoder was told the audio is over
      resumeAt: null,   // the frame a new encoder will begin at, while the ended one is still giving up its last frames
      nextUs: 0,        // where its next chunk will begin
      taken: false, feeding: false, told: false,
      chunks: [], base: 0, count: 0,
    };
    lanes.add(lane);
    if (common) { shared.set(key, lane); }
    newEncoder(lane, at);
    return lane;
  }

  function closeLane(lane) {
    lanes.delete(lane);
    if (shared.get(lane.key) === lane) { shared.delete(lane.key); }
    const encoder = lane.encoder;
    lane.encoder = null;
    encoder?.stop();
  }

  /**
   * Give a lane's encoder the PCM it has not had yet, a piece at a time, for
   * as long as there is some. Started from wherever PCM or an encoder turns
   * up and waited for by nobody, so what goes wrong in it is dealt with here.
   */
  function feedLane(lane) {
    if (lane.feeding || lane.encoder === null) { return; }
    const mine = gen;
    feeding(lane).catch((err) => { if (mine === gen) { crash(err); } });
  }

  async function feeding(lane) {
    lane.feeding = true;
    const mine = gen;
    const encoder = lane.encoder;
    const current = () => mine === gen && lane.encoder === encoder;
    try {
      while (current() && !lane.ended) {
        // What it is to be fed next has been let go already (it began too
        // late to keep up with what was playing): it would wait for ever.
        if (lane.fedTo < pcm.start) { throw problem('stalled', `the audio for ${lane.key} was let go before it could be encoded`); }
        const piece = pcmAt(lane.fedTo);
        if (piece === null) {
          if (programEnd !== null && lane.fedTo >= programEnd) {
            // Nothing follows: have ffmpeg give up the last frames it is holding.
            lane.ended = true;
            encoder.end();
          }
          return;
        }
        lane.fedTo += piece.length / FRAME_BYTES;
        const taken = await within(encoder.write(piece), lane.taken ? STALL_MS : START_STALL_MS, `ffmpeg has not taken audio for ${lane.key}`, timers);
        if (taken !== true) { return; }
        if (current()) { lane.taken = true; }
      }
    } catch (err) {
      if (current()) {
        // A write that timed out leaves an ffmpeg that is still there.
        encoder.stop();
        laneFailed(lane, err);
      }
    } finally {
      lane.feeding = false;
      // More PCM may have come while the last write was on its way.
      if (current() && !lane.ended && pcmAt(lane.fedTo) !== null) { feedLane(lane); }
    }
  }

  /** A lane's encoder has broken. Start it again, a few times; then its speakers go without. */
  function laneFailed(lane, err) {
    if (!lanes.has(lane)) { return; }
    const tries = (restarts.get(lane.key) ?? 0) + 1;
    restarts.set(lane.key, tries);
    const mine = streamsOn(lane);
    closeLane(lane);
    if (tries > MAX_LANE_RESTARTS) {
      log('warn', `${lane.key}: its encoder failed ${tries} times (${err?.message || err}); its speakers get no audio until playback is started again`);
      for (const stream of mine) {
        // Not to be put back on a stream by its next change of state: by the next start.
        gaveUp.add(stream.speaker);
        dropStream(stream);
      }
      checkPrepared();   // a start may have been waiting for this lane
      return;
    }
    log('warn', `${lane.key}: its encoder failed (${err?.message || err}); starting another`);
    if (mine.length === 0) { return; }
    // The new one begins where the speaker that has had least goes on, so
    // that nobody is sent anything twice.
    const now = clock.now();
    const from = new Map(mine.map((stream) => [stream, resumeFrame(stream, now)]));
    const at = Math.min(...from.values());
    const fresh = openLane(lane.format, at, lane.common);
    const block = chunkFrames(lane.format);
    for (const stream of mine) {
      // A speaker that still holds audio goes on exactly where that ends.
      // When that is not where a block of the new encoder begins it would
      // lose the rest of a block, so it gets an encoder of its own from
      // there. (Blocks line up when every speaker was fed by one encoder from
      // one start; they do not after a queue was revived at its end, or when
      // another speaker's audio had run out.)
      const own = from.get(stream);
      const onBlock = own === at || (lane.format.sampleRate === RATE && (own - at) % block === 0);
      stream.lane = !holdsAudio(stream, now) || onBlock ? fresh : openLane(lane.format, own, false);
      stream.cursor = 0;
      stream.active = false;   // until its lane has its first chunk
    }
  }

  /** The stream frame a lane begun now can start at: far enough ahead for its ffmpeg to start, and no earlier than there is PCM. */
  function laneStartFrame(now, lead) {
    const wanted = Math.ceil(framesOf(now + lead + LANE_START_MS * 1000 - originUs));
    return Math.min(Math.max(wanted, pcm.start), pcm.head);
  }

  /** Does this speaker still hold audio it was sent: has the end of it not played yet? */
  const holdsAudio = (stream, now) => originUs !== null && stream.lastEndUs > 0 && originUs + stream.lastEndUs > now;

  /**
   * Where a speaker's audio goes on when it gets another encoder, as a stream
   * frame: where what it was sent ends, while it still holds some of that. If
   * all of it has played, or it was sent nothing, a little ahead of now, as
   * for a speaker that joins late: going on from where its audio ended long
   * ago would mean encoding what nobody can play any more, out of audio that
   * is about to be let go.
   */
  function resumeFrame(stream, now) {
    if (originUs === null) { return pcm.start; }
    if (!holdsAudio(stream, now)) { return laneStartFrame(now, leadUs(stream.speaker.player())); }
    return Math.min(Math.max(frameAtOrAfter(stream.lastEndUs), pcm.start), pcm.head);
  }

  function laneHasMore(lane) {
    if (phase === 'preparing') {
      checkPrepared();
      return;
    }
    if (phase !== 'playing') { return; }
    for (const stream of streams.values()) {
      if (stream.lane === lane && !stream.active) { beginStream(stream, clock.now()); }
    }
  }

  // ── streams: one per speaker ─────────────────────────────────────────────

  /**
   * Put a speaker on the lane of its format. While a start is being prepared
   * the lane begins with the program. In mid-stream an existing lane is joined
   * where it is, and a new one begins a little ahead of now.
   */
  function attach(speaker) {
    if (streams.has(speaker) || gaveUp.has(speaker) || phase === 'idle' || !speaker.ready()) { return; }
    const format = pickFormat(speaker.player());
    if (format === null) { return; }
    const now = clock.now();
    const lane = shared.get(formatKey(format)) ?? openLane(format, originUs === null ? pcm.start : laneStartFrame(now, leadUs(speaker.player())));
    const stream = {
      speaker, lane,
      announced: null,   // the stream/start it was last sent, as configOf's key; null while it has no stream
      stale: false,      // it still holds audio of a timeline that is being replaced
      active: false,     // it is being sent chunks
      cursor: 0, fromUs: 0, lastEndUs: 0,
      sinceUs: 0, startLeadUs: 0,   // when its stream began or was cleared, and the lead it had then: how far its buffer may have been filled by now
      // What it was sent and has not finished playing: see outstanding().
      sent: [], sentBytes: 0, played: 0, playedBytes: 0, delayUs: 0,
      underruns: 0,
      tooSmall: false,   // said once: its buffer cannot hold one chunk
    };
    streams.set(speaker, stream);
    if (phase === 'playing' && hasData(lane)) { beginStream(stream, now); }
  }

  /** After a seek or a skip: have a speaker drop the audio of the old timeline. */
  function clearStale(stream) {
    if (!stream.stale) { return; }
    stream.stale = false;
    stream.sent = [];
    stream.sentBytes = 0;
    stream.played = 0;
    stream.playedBytes = 0;
    stream.lastEndUs = 0;
    if (stream.speaker.open) { stream.speaker.streamClear(); }
  }

  /** A speaker's lane has audio: this is where in it the speaker starts. */
  function beginStream(stream, now) {
    const { speaker, lane } = stream;
    if (!speaker.ready()) { return; }
    stream.sinceUs = now;
    stream.startLeadUs = leadUs(speaker.player());
    // Nothing it has had already. A speaker that still holds audio goes on
    // exactly where that ends (its lane has a chunk that begins there); one
    // that holds none gets nothing that is due sooner than it can take it.
    stream.fromUs = holdsAudio(stream, now) ? stream.lastEndUs : Math.max(stream.lastEndUs, now + stream.startLeadUs - originUs);
    stream.cursor = lane.base;
    stream.active = true;
  }

  /** End a speaker's stream, if it has one, and forget it. */
  function dropStream(stream) {
    streams.delete(stream.speaker);
    if (stream.announced !== null && stream.speaker.open) {
      stream.speaker.streamEnd();
      hooks.streaming?.();
    }
    if (lanes.has(stream.lane) && streamsOn(stream.lane).length === 0) {
      closeLane(stream.lane);   // nobody is on it any more
    }
  }

  /**
   * How many bytes of what a speaker was sent still count against its buffer,
   * as the spec counts them: a chunk in full until it has finished playing,
   * which is its end on the timeline less the speaker's output delay. A new
   * delay moves every one of those moments, also for chunks that had been
   * counted out, so a chunk is kept until its time has passed whatever the
   * delay.
   */
  function outstanding(stream, now, delayUs) {
    const { sent } = stream;
    while (sent.length > 0 && sent[0].endUs <= now) {
      const gone = sent.shift();
      stream.sentBytes -= gone.bytes;
      if (stream.played > 0) {
        stream.played -= 1;
        stream.playedBytes -= gone.bytes;
      }
    }
    if (delayUs !== stream.delayUs) {
      stream.delayUs = delayUs;
      stream.played = 0;
      stream.playedBytes = 0;
    }
    while (stream.played < sent.length && sent[stream.played].endUs - delayUs <= now) {
      stream.playedBytes += sent[stream.played].bytes;
      stream.played += 1;
    }
    return stream.sentBytes - stream.playedBytes;
  }

  /** Send one speaker its next chunk. False when it can take no more for now, or there is no more for it yet. */
  function sendNext(stream, now) {
    const { speaker, lane } = stream;
    if (!speaker.open || !speaker.ready() || speaker.buffered() > SOCKET_HIGH_WATER_BYTES) { return false; }
    const player = speaker.player();
    const held = outstanding(stream, now, player.state.outputDelayMs * 1000);
    let caughtUp = false;
    for (;;) {
      if (stream.cursor < lane.base) { stream.cursor = lane.base; }
      const chunk = lane.chunks[stream.cursor - lane.base];
      if (chunk === undefined) { return false; }
      if (chunk.startUs < stream.fromUs) {
        stream.cursor += 1;
        continue;
      }
      const timestamp = originUs + chunk.startUs;
      if (timestamp - now < (held === 0 ? needUs(player) + LATE_MARGIN_MS * 1000 : 0)) {
        // Too late for this speaker to play in time: it has nothing left, and
        // this thread was held up, or its socket was. Go on from far enough
        // ahead, as for a speaker that joins late. Once: a lead is always
        // more than what is asked for here (SAFETY_LEAD_MS is more than
        // LATE_MARGIN_MS), and this loop must end even if that were changed.
        if (caughtUp) { return false; }
        caughtUp = true;
        stream.fromUs = now + leadUs(player) - originUs;
        stream.underruns += 1;
        stats.underruns += 1;
        continue;
      }
      // No further ahead than its buffer is being filled to: a burst, then at a pace, up to the horizon.
      const reach = Math.min(HORIZON_MS * 1000, stream.startLeadUs + BURST_MS * 1000 + (now - stream.sinceUs) * (FILL_SPEED - 1));
      if (timestamp - now > reach) { return false; }
      if (held + chunk.bytes > player.support.bufferCapacity) {
        if (held === 0 && !stream.tooSmall) {
          // Not a full buffer: a buffer that one chunk does not fit in. Nothing can ever be sent to it.
          stream.tooSmall = true;
          log('warn', `${speaker.id}: a chunk of ${lane.key} is ${chunk.bytes} bytes and its buffer holds ${player.support.bufferCapacity}; it cannot be sent any audio`);
        }
        return false;
      }
      if (chunk.config.key !== stream.announced) {
        // The first chunk of its stream, or of another format on a stream
        // that goes on: every chunk from here is in this one.
        const began = stream.announced === null;
        speaker.streamStart(chunk.config.player);
        stream.announced = chunk.config.key;
        if (began) { hooks.streaming?.(); }
      }
      speaker.sendAudio(timestamp, chunk.data);
      stream.sent.push({ endUs: originUs + chunk.endUs, bytes: chunk.bytes });
      stream.sentBytes += chunk.bytes;
      stream.lastEndUs = chunk.endUs;
      stream.cursor += 1;
      stats.chunks += 1;
      return true;
    }
  }

  // ── preparing, and the pin ───────────────────────────────────────────────

  function groupLeadUs() {
    let lead = MIN_LEAD_MS * 1000;
    for (const stream of streams.values()) { lead = Math.max(lead, leadUs(stream.speaker.player())); }
    return lead;
  }

  function checkPrepared() {
    if (phase !== 'preparing') { return; }
    // Something has to be decoded before there is anything to time, unless nothing ever will be.
    if (pcm.head === 0 && programEnd === null) { return; }
    // Every lane's first chunk, also of a lane that has been told the audio is
    // over: its speakers would otherwise join as late ones do, a block or more
    // into the track. (One that never gives it is not waited for beyond the
    // time limit, like any slow encoder.)
    for (const stream of streams.values()) {
      if (!hasData(stream.lane) && !barren(stream.lane)) { return; }
    }
    pin();
  }

  function pin() {
    if (phase !== 'preparing') { return; }
    timers.clearTimeout(prepareTimer);
    prepareTimer = null;
    phase = 'playing';
    const now = clock.now();
    originUs = now + groupLeadUs();
    for (const stream of streams.values()) {
      // The old audio goes now, for every speaker at once, also for one whose new lane is not ready yet.
      clearStale(stream);
      if (hasData(stream.lane)) { beginStream(stream, now); }
    }
    log('debug', `first audio in ${Math.round((originUs - now) / 1000)} ms, on ${[...shared.keys()].join(', ') || 'no speaker'}`);
    tickTimer = timers.setInterval(tick, TICK_MS);
    tickTimer?.unref?.();
    tick();
    // From here it is known when the first frame will be heard. (Said last:
    // a pin can be set from inside a call of the group's own, and nothing of
    // the scheduler's is left half done if what the group does with it fails.)
    if (phase === 'playing') { hooks.timeline?.(); }
  }

  function prepare(first) {
    gen += 1;
    phase = 'preparing';
    originUs = null;
    program = [];
    playing = 0;
    programEnd = null;
    endError = null;
    failedInARow = 0;
    pcm = { blocks: [], start: 0, head: 0 };
    restarts.clear();
    gaveUp.clear();
    openSegment(first.item, first.frame, 0);
    // The speakers that were on a stream stay on it: only their lanes are new.
    for (const stream of [...streams.values()]) {
      const format = stream.speaker.ready() ? pickFormat(stream.speaker.player()) : null;
      if (format === null) {
        dropStream(stream);
        continue;
      }
      stream.active = false;
      stream.stale = stream.announced !== null;
      stream.cursor = 0;
      stream.fromUs = 0;
      stream.lane = shared.get(formatKey(format)) ?? openLane(format, 0);
    }
    for (const speaker of members) { attach(speaker); }
    prepareTimer = timers.setTimeout(() => safely(prepareTimedOut), PREPARE_TIMEOUT_MS);
    prepareTimer?.unref?.();
    run();
  }

  /**
   * A start has waited long enough for its lanes: it goes ahead without the
   * slow ones. Not before there is any audio at all, though. A timeline that
   * begins while the decoder is still starting would have run past the
   * track's first seconds by the time they arrive.
   */
  function prepareTimedOut() {
    prepareTimer = null;
    if (phase !== 'preparing') { return; }
    if (pcm.head === 0 && programEnd === null) {
      prepareTimer = timers.setTimeout(() => safely(prepareTimedOut), PREPARE_TIMEOUT_MS);
      prepareTimer?.unref?.();
      return;
    }
    pin();
  }

  /**
   * A mistake in here, not in a file or in ffmpeg: this group stops, and the
   * engine does not. Everything that runs with no caller to throw to (a timer,
   * a microtask, a promise that nobody waits for) ends up here, and nothing
   * may be thrown from here.
   */
  function crash(err) {
    try {
      log('error', `the scheduler failed: ${err?.stack || err}`);
      endStreams();
      halt();
    } catch (again) {
      log('error', `and it could not be stopped cleanly: ${again?.stack || again}`);
    }
    phase = 'idle';
    try {
      hooks.ended({ error: err instanceof Error ? err : new Error(String(err)) });
    } catch (again) {
      log('error', `and the group could not be told: ${again?.stack || again}`);
    }
  }

  /** Run something that has no caller to throw to. */
  function safely(work) {
    try {
      work();
    } catch (err) {
      crash(err);
    }
  }

  function run() {
    const mine = gen;
    feed().catch((err) => { if (mine === gen) { crash(err); } });
  }

  /** Stop decoding and encoding. The speakers' streams are not touched. */
  function halt() {
    gen += 1;
    timers.clearInterval(tickTimer);
    tickTimer = null;
    timers.clearTimeout(prepareTimer);
    prepareTimer = null;
    decoder?.stop();
    decoder = null;
    decoding = null;
    for (const lane of [...lanes]) { closeLane(lane); }
    pcm = { blocks: [], start: 0, head: 0 };
    originUs = null;
    wake();
  }

  /** Report the track the playhead is in as left before its end. */
  function leaveCurrent() {
    if (phase !== 'playing') { return; }
    const now = clock.now();
    // First what the playhead has passed since the last tick: a track that has just ended did end.
    passSegments(now);
    const seg = program[playing];
    if (seg === undefined || !seg.entered) { return; }
    hooks.finished(seg.item, { completed: false, playedFrames: heard(now) });
  }

  // ── the decode loop ──────────────────────────────────────────────────────

  /** Nothing follows what is on the timeline. Every encoder is told, so that ffmpeg gives up the frames it is holding. */
  function endProgram(error = null) {
    programEnd = pcm.head;
    endError = error;
    for (const lane of lanes) { feedLane(lane); }
    checkPrepared();
  }

  async function feed() {
    const mine = gen;
    while (mine === gen) {
      const now = clock.now();
      const limit = phase === 'playing' ? playhead(now) + HORIZON_MS * RATE / 1000 : PREPARE_MS * RATE / 1000;
      if (pcm.head >= limit) {
        await nextWake();
        continue;
      }
      if (decoder === null) {
        if (programEnd !== null) {
          await nextWake();   // nothing follows, unless the queue changes before the end is reached
          continue;
        }
        const last = program[program.length - 1];
        if (failedInARow >= MAX_FAILED_IN_A_ROW) {
          if (pcm.head === 0) {
            giveUp(last.error);
            return;
          }
          // What is on the timeline already was decoded and is on its way to
          // the speakers: it plays out, and then the reason is given.
          log('warn', `${MAX_FAILED_IN_A_ROW} tracks in a row could not be played (${last.error?.message || last.error}); stopping when what is left has played`);
          endProgram(last.error ?? problem('unplayable', 'nothing more could be played'));
          continue;
        }
        // Take the next track only when this one is nearly over: until then the queue may still change.
        if (phase === 'playing' && last.end - playhead(now) > COMMIT_MS * RATE / 1000) {
          await nextWake();
          continue;
        }
        const next = hooks.next(last.item);
        if (next === null) {
          endProgram();
          continue;
        }
        openSegment(next.item, next.frame ?? 0, pcm.head);
        // While a start is prepared and nothing has been decoded for it, this
        // is the track it will begin with: the one before it held no audio (a
        // seek to its very end, a file that could not be played).
        if (phase === 'preparing' && pcm.head === 0) { hooks.timeline?.(); }
        continue;
      }
      const seg = decoding;
      const reading = decoder;
      const first = !seg.read;
      let block;
      try {
        block = await within(reading.read(SLICE_FRAMES), seg.read ? STALL_MS : START_STALL_MS, 'ffmpeg has not given any audio', timers);
        seg.read = true;
      } catch (err) {
        if (mine !== gen) { return; }
        reading.stop();
        closeSegment(seg, err);
        continue;
      }
      if (mine !== gen) { return; }
      if (block === null) {
        closeSegment(seg, null);
        continue;
      }
      pcm.blocks.push({ start: pcm.head, buf: block });
      pcm.head += block.length / FRAME_BYTES;
      for (const lane of lanes) { feedLane(lane); }
      // The first audio of a track that follows the playing one: the track is
      // on the timeline now, and when it will be heard is known. (While a
      // start is prepared there is no such time yet. The pin says it, and
      // this very block may be what sets the pin, a line further down.)
      if (first && phase === 'playing') { hooks.timeline?.(); }
      checkPrepared();
    }
  }

  /** Nothing in the queue can be played, and nothing of it is on its way to anyone. */
  function giveUp(err) {
    log('warn', `stopping: ${MAX_FAILED_IN_A_ROW} tracks in a row could not be played (${err?.message || err})`);
    endStreams();
    halt();
    phase = 'idle';
    hooks.ended({ error: err ?? problem('unplayable', 'nothing could be played') });
  }

  function endStreams() {
    for (const stream of streams.values()) {
      if (stream.announced !== null && stream.speaker.open) { stream.speaker.streamEnd(); }
    }
    streams.clear();
    firstInTurn = null;
  }

  // ── the tick ─────────────────────────────────────────────────────────────

  /** Report the tracks the playhead has entered and left. */
  function passSegments(now) {
    for (;;) {
      const seg = program[playing];
      if (seg === undefined) { return; }
      const empty = seg.end !== null && seg.end === seg.start;
      if (!seg.entered) {
        if (now < originUs + usOf(seg.start)) { return; }
        seg.entered = true;
        if (!empty) { hooks.started(seg.item, { atUs: originUs + usOf(seg.start), frame: seg.trackStart }); }
      }
      if (seg.end === null || now < originUs + usOf(seg.end)) { return; }
      if (!empty) { hooks.finished(seg.item, { completed: seg.error === null, playedFrames: seg.end - seg.start }); }
      playing += 1;
    }
  }

  /** Let go of what has been played: PCM no lane still needs, and chunks whose time has passed. */
  function trim(now) {
    const head = playhead(now);
    let keep = head;
    for (const lane of lanes) {
      // A lane whose encoder was ended needs nothing more, unless it is to get a new one: then from where that begins.
      const needs = lane.ended ? lane.resumeAt : lane.fedTo;
      if (needs !== null) { keep = Math.min(keep, needs); }
    }
    // Not without limit, though. A lane that is the whole horizon behind what
    // is playing makes nothing a speaker could still use: its audio is let
    // go, and it is started again from further on when it asks for it
    // (feeding()). Without this an encoder that cannot keep up, or one that
    // never finishes, would have every second that plays kept for it.
    keep = Math.max(keep, head - HORIZON_MS * RATE / 1000);
    while (pcm.blocks.length > 0 && pcm.blocks[0].start + pcm.blocks[0].buf.length / FRAME_BYTES <= keep) {
      const gone = pcm.blocks.shift();
      pcm.start = gone.start + gone.buf.length / FRAME_BYTES;
    }
    for (const lane of lanes) {
      let dropped = 0;
      while (dropped < lane.chunks.length && originUs + lane.chunks[dropped].endUs <= now) { dropped += 1; }
      if (dropped > 0) {
        lane.chunks.splice(0, dropped);
        lane.base += dropped;
      }
    }
  }

  function work() {
    if (phase !== 'playing') { return; }
    const now = clock.now();
    passSegments(now);
    if (programEnd !== null && playing >= program.length && now >= originUs + usOf(programEnd)) {
      // The last frame has played.
      const error = endError;
      endStreams();
      halt();
      phase = 'idle';
      hooks.ended({ error });
      return;
    }
    trim(now);
    wake();
    // One chunk each, in turn, for as long as anyone can take more and this
    // tick has time: every speaker's buffer fills at the same pace, and none
    // waits for another's.
    const order = [...streams.values()].filter((stream) => stream.active);
    const from = Math.max(0, order.indexOf(firstInTurn));
    let waiting = [...order.slice(from), ...order.slice(0, from)];
    const deadline = now + SEND_BUDGET_US;
    let inTime = true;
    while (inTime && waiting.length > 0) {
      const more = [];
      for (let i = 0; i < waiting.length; i++) {
        if (sendNext(waiting[i], now)) { more.push(waiting[i]); }
        if (clock.now() >= deadline) {
          // Out of time. Whoever would have been next goes first at the next tick.
          firstInTurn = waiting[i + 1] ?? more[0] ?? firstInTurn;
          inTime = false;
          break;
        }
      }
      waiting = more;
    }
    const spent = clock.now() - now;
    stats.ticks += 1;
    if (spent > stats.slowestTickUs) { stats.slowestTickUs = spent; }
  }

  /** Called every 20 ms while it plays. Nothing thrown in here may reach the timer: that would end the engine. */
  function tick() {
    safely(work);
  }

  /**
   * Tell the group now which tracks the playhead has entered and left, not at
   * the next tick. position() and heard() are of this moment; what the hooks
   * have said can be a tick behind, and a group that is about to note where
   * things stand needs the two to agree.
   */
  function catchUp() {
    safely(() => {
      if (phase === 'playing') { passSegments(clock.now()); }
    });
  }

  // ── what the group asks for ──────────────────────────────────────────────

  function start(first) {
    if (typeof ffmpegPath() !== 'string') { throw new Error('ffmpeg is not available on this server yet'); }
    if (phase !== 'idle') {
      leaveCurrent();
      halt();
    }
    prepare(first);
  }

  function stop() {
    if (phase === 'idle') { return null; }
    leaveCurrent();
    const where = position();
    endStreams();
    halt();
    phase = 'idle';
    return where;
  }

  /** The queue has changed. If the program had run out of tracks and has not reached its end, go on with what follows now. */
  function queueChanged() {
    if (phase === 'idle' || programEnd === null || decoder !== null) { return; }
    const last = program[program.length - 1];
    const next = hooks.next(last.item);
    if (next === null) { return; }
    const at = programEnd;
    programEnd = null;
    endError = null;
    failedInARow = 0;
    openSegment(next.item, next.frame ?? 0, at);
    // An encoder that was told the audio was over cannot take more: each lane
    // gets a new one from here, once the old one has given up the last frames
    // it was holding (they come before anything the new one makes). Until
    // then the lane holds on to the PCM from here. An ffmpeg that has not
    // finished after a while has hung: it is ended, and its last frames are
    // lost with it.
    const mine = gen;
    for (const lane of lanes) {
      const old = lane.encoder;
      if (!lane.ended || old === null) { continue; }
      lane.resumeAt = at;
      within(old.done, STALL_MS, `ffmpeg has not finished ${lane.key}`, timers)
        .catch((err) => {
          if (mine === gen && lane.encoder === old) { log('warn', `${err.message}; ending it`); }
          return old.stop();
        })
        .then(() => {
          if (mine === gen && lane.encoder === old && lane.ended) { safely(() => newEncoder(lane, at)); }
        });
    }
    wake();
  }

  function add(speaker) {
    members.add(speaker);
    attach(speaker);
  }

  function remove(speaker) {
    members.delete(speaker);
    gaveUp.delete(speaker);
    const stream = streams.get(speaker);
    if (stream === undefined) { return; }
    dropStream(stream);
    checkPrepared();   // a start may have been waiting for its lane
  }

  /** A speaker's state has changed: it may have become ready, stopped being ready, or want another format. */
  function changed(speaker) {
    if (!members.has(speaker)) { return; }
    const stream = streams.get(speaker);
    if (stream === undefined) {
      attach(speaker);
      return;
    }
    if (!speaker.ready()) {
      dropStream(stream);
      checkPrepared();
      return;
    }
    const format = pickFormat(speaker.player());
    if (format === null || formatKey(format) === stream.lane.key) { return; }
    const key = formatKey(format);
    const old = stream.lane;
    const now = clock.now();
    const there = shared.get(key);
    if (!holdsAudio(stream, now)) {
      // It has nothing to go on from: a start is still being prepared (and
      // nothing of the new timeline has been sent), or its audio has played
      // out, or it never got any. It joins the others of that format, or
      // begins where a speaker that came now would: with the program while
      // that is being prepared, else a little ahead of now.
      stream.lane = there ?? openLane(format, resumeFrame(stream, now));
    } else {
      // Another format on a stream that goes on: its first chunk begins where
      // this speaker's audio ends, not earlier, and nothing is sent twice. The
      // lane other speakers of that format are on has its chunks where it has
      // them; when none begins at that very place, joining it would leave a
      // hole, so this speaker gets a lane of its own from there.
      const fits = there !== undefined && (there.nextUs === stream.lastEndUs || there.chunks.some((chunk) => chunk.startUs === stream.lastEndUs));
      stream.lane = fits ? there : openLane(format, resumeFrame(stream, now), there === undefined);
    }
    stream.active = false;
    if (streamsOn(old).length === 0) { closeLane(old); }
    if (phase === 'preparing') {
      checkPrepared();
    } else if (hasData(stream.lane)) {
      beginStream(stream, clock.now());
    }
  }

  function snapshot() {
    const now = clock.now();
    return {
      phase,
      originUs,
      playheadFrame: playhead(now),
      decodedTo: pcm.head,
      pcmBytes: pcm.blocks.reduce((n, block) => n + block.buf.length, 0),
      programEnd,
      tracks: program.length,
      lanes: [...lanes].map((lane) => ({ format: lane.key, common: lane.common, chunks: lane.chunks.length, made: lane.count, fedTo: lane.fedTo, ended: lane.ended })),
      streams: [...streams.values()].map((stream) => ({
        speaker: stream.speaker.id, format: stream.lane.key, active: stream.active,
        bufferedBytes: stream.sentBytes - stream.playedBytes, underruns: stream.underruns,
      })),
      ticks: stats.ticks,
      slowestTickUs: stats.slowestTickUs,
      chunksSent: stats.chunks,
      underruns: stats.underruns,
    };
  }

  return {
    start,
    jump: start,
    stop,
    queueChanged,
    add,
    remove,
    changed,
    position,
    timeline,
    heard: () => heard(),
    committed: () => program.slice(playing).map((seg) => seg.item.id),
    catchUp,
    tick,
    snapshot,
    get phase() { return phase; },
    get originUs() { return originUs; },
  };
}
