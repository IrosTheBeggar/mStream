// Stand-ins for what the multiroom scheduler and the groups work with, so
// that their unit tests need no ffmpeg, no sockets and no real time:
//
//   fakeClock      the engine's clock, moved by the test
//   fakeTimers     timers that fire only when the test says so
//   fakeLibrary    tracks to "decode": each frame says which track it is from
//                  and which frame of it, so a test can read back what played
//   fakeEncoders   an encoder for any format but the master, which is the
//                  real cutter (it needs no ffmpeg)
//   fakeSpeaker    what a scheduler needs of a connection, recording
//                  everything it is sent
//   fakeConnection the same with what the groups need on top: an account, a
//                  speaker id, and being told its group and its purpose
//   fakeStore      the saved state, kept in memory
//   settle         let the promises of this turn of the event loop run out
//   violations     what was done to a fake speaker that a real connection
//                  would have refused: audio outside a stream, a stream/start
//                  it is not ready for, anything after its socket closed. A
//                  test file checks that this is empty after every test.
//
// The stand-ins answer as the real things do where that can be told apart: a
// stopped decoder's read gives null, a stopped encoder's write gives false, a
// speaker reports a new volume only when it is asked to (obey()).
//
// The real ffmpeg behind the same code is in the integration suites.

import { createEncoder as realEncoder } from '../../src/multiroom/pipeline/encoders.js';
import { isMaster, formatKey, chunkFrames, bytesPerFrame } from '../../src/multiroom/pipeline/formats.js';
import { stateObject as controllerObject } from '../../src/multiroom/roles/controller.js';
import { createFollower } from '../../src/multiroom/roles/metadata.js';

export const PCM = Object.freeze({ codec: 'pcm', sampleRate: 44100, channels: 2, bitDepth: 16 });
export const FLAC = Object.freeze({ codec: 'flac', sampleRate: 44100, channels: 2, bitDepth: 16 });

/** A clock in microseconds that stands still until it is moved. `perCall` moves it a little every time it is read. */
export function fakeClock(startUs = 1_000_000_000) {
  const clock = {
    us: startUs,
    perCall: 0,
    now() {
      clock.us += clock.perCall;
      return clock.us;
    },
    advanceMs(ms) { clock.us += Math.round(ms * 1000); },
  };
  return clock;
}

/** Timers that do nothing by themselves. `timeouts` and `intervals` hold what is pending; fire() runs one. */
export function fakeTimers() {
  let nextId = 1;
  const timeouts = new Map();
  const intervals = new Map();
  return {
    timeouts,
    intervals,
    setTimeout: (fn, ms) => { const id = nextId++; timeouts.set(id, { fn, ms }); return id; },
    clearTimeout: (id) => { timeouts.delete(id); },
    setInterval: (fn, ms) => { const id = nextId++; intervals.set(id, { fn, ms }); return id; },
    clearInterval: (id) => { intervals.delete(id); },
    /** Fire every pending timeout of exactly `ms`. Returns how many there were. */
    fire(ms) {
      const due = [...timeouts.entries()].filter(([, timer]) => timer.ms === ms);
      for (const [id, timer] of due) {
        timeouts.delete(id);
        timer.fn();
      }
      return due.length;
    },
    /** Run every interval of exactly `ms` once. Returns how many there were. */
    turn(ms) {
      const due = [...intervals.values()].filter((timer) => timer.ms === ms);
      for (const timer of due) { timer.fn(); }
      return due.length;
    },
  };
}

/** Let everything that is waiting on a resolved promise run: the decode loop, the lanes' feeders. */
export async function settle(turns = 30) {
  for (let i = 0; i < turns; i++) { await new Promise((resolve) => { setImmediate(resolve); }); }
}

/** One frame of fake PCM: a byte that names the track, and the frame's number in it. */
function writeFrame(buf, at, marker, index) {
  buf[at] = marker;
  buf.writeUIntLE(index & 0xffffff, at + 1, 3);
}
/** What a frame of fake PCM says: { marker, index }. */
export function readFrame(buf, frame = 0) {
  return { marker: buf[frame * 4], index: buf.readUIntLE(frame * 4 + 1, 3) };
}

/**
 * Tracks by file name: { frames, marker } and, to go wrong,
 *   fail: 'start'     it cannot be decoded at all
 *   failAt: n         it breaks after n frames
 *   hang: true        its decoder never answers
 * `opened` lists every decoder that was started: { file, startFrame, stopped, reads }.
 * What goes wrong is a DecodeError that names the file, as the real decoder's
 * is: ffmpeg's last words begin with the file it was given.
 *
 * Set `held` and every read waits for release(), as an ffmpeg that is slow to
 * answer does. What a read gives is decided when it is answered: a decoder
 * that was stopped meanwhile gives null, as the real one does.
 */
export function fakeLibrary(tracks) {
  const opened = [];
  const waiting = [];
  const library = {
    createDecoder,
    opened,
    held: false,
    /** Answer every read that is waiting, and hold no more. */
    release() {
      library.held = false;
      for (const answer of waiting.splice(0)) { answer(); }
    },
  };
  function createDecoder({ ffmpegPath, file, startFrame = 0 }) {
    if (typeof ffmpegPath !== 'string') { throw new TypeError('createDecoder: ffmpegPath must be the path of the ffmpeg binary'); }
    const track = tracks[file];
    const record = { file, startFrame, stopped: false, reads: 0 };
    opened.push(record);
    let at = startFrame;
    const broken = (message) => Object.assign(new Error(message), { name: 'DecodeError' });
    function answer(frames) {
      if (record.stopped) { return Promise.resolve(null); }
      if (track === undefined || track.fail === 'start') { return Promise.reject(broken(`ffmpeg could not decode the file: ${file}`)); }
      if (track.hang) { return new Promise(() => {}); }
      if (track.failAt !== undefined && at >= track.failAt) { return Promise.reject(broken(`ffmpeg could not decode the file: ${file} is damaged`)); }
      const end = Math.min(track.frames, track.failAt ?? track.frames);
      const n = Math.min(frames, end - at);
      if (n <= 0) { return Promise.resolve(null); }
      const buf = Buffer.alloc(n * 4);
      for (let i = 0; i < n; i++) { writeFrame(buf, i * 4, track.marker, at + i); }
      at += n;
      return Promise.resolve(buf);
    }
    return {
      read(frames) {
        record.reads += 1;
        if (!library.held) { return answer(frames); }
        return new Promise((resolve) => { waiting.push(() => resolve(answer(frames))); });
      },
      stop() {
        record.stopped = true;
        return Promise.resolve(null);
      },
      done: Promise.resolve(null),
    };
  }
  return library;
}

/**
 * Encoders. The master format gets the real one. Any other gets a stand-in
 * that cuts what it is fed into blocks (4096 frames for FLAC) and announces a
 * header first if it is FLAC. At the master's rate the audio comes out as it
 * went in, so a test can read it; at another rate what comes out is silence
 * of the length a resampler would give (frames in x rate / 44100).
 * `made` lists them: { format, key, frames, state, hold, release(), fail(err), stall, resume() }.
 *   hold      set true before audio is written: nothing comes out until release()
 *   stall     set true: write() does not answer, as with an ffmpeg that has
 *             stopped reading. resume() has it take what is waiting and
 *             answer; stop() answers false and fail() rejects, as the real
 *             encoder does to the writes ffmpeg had not taken
 *   holdEnd   set true: end() gives up the last frames only at finishEnd(),
 *             as an ffmpeg that is slow to flush and exit does
 *   header    (key) → the codec header a FLAC one announces
 */
export function fakeEncoders({ hold = false, header = (key) => Buffer.from(`header of ${key}`, 'latin1') } = {}) {
  const made = [];
  const factory = { createEncoder, made, stallNext: false, holdEndNext: false };
  function createEncoder({ format, onChunk, onHeader = null, ...rest }) {
    if (isMaster(format)) { return realEncoder({ format, onChunk }); }
    if (typeof rest.ffmpegPath !== 'string') { throw new TypeError('createEncoder: ffmpegPath must be the path of the ffmpeg binary'); }
    const block = chunkFrames(format);
    const sameRate = format.sampleRate === 44100;
    const outBytes = bytesPerFrame(format);
    let pending = Buffer.alloc(0);
    let first = 0;
    let headerOut = false;
    let finish;
    const done = new Promise((resolve) => { finish = resolve; });
    // stallNext: the next encoder made never answers a write (and the one after it does again).
    // holdEndNext: the next encoder made is slow to finish when it is told the audio is over.
    const record = { format, key: formatKey(format), frames: 0, state: 'open', hold, holdEnd: factory.holdEndNext, stall: factory.stallNext, error: null };
    factory.stallNext = false;
    factory.holdEndNext = false;
    /** How many frames of output there are to give: all of them at the end, whole blocks before. */
    const ready = (all) => {
      const have = sameRate ? pending.length / 4 : Math.floor(record.frames * format.sampleRate / 44100) - first;
      return all ? have : (have >= block ? block : 0);
    };
    function drain() {
      if (record.hold || record.state === 'stopped' || record.state === 'failed') { return; }
      const ending = record.state === 'ending' && !record.holdEnd;
      if (!headerOut && format.codec === 'flac' && onHeader !== null && (record.frames > 0 || ending)) {
        headerOut = true;
        onHeader(header(record.key));
      }
      for (let frames = Math.min(block, ready(ending)); frames > 0; frames = Math.min(block, ready(ending))) {
        const data = sameRate ? Buffer.from(pending.subarray(0, frames * 4)) : Buffer.alloc(frames * outBytes);
        if (sameRate) { pending = pending.subarray(frames * 4); }
        const at = first;
        first += frames;
        onChunk({ data, frames, first: at });
        if (record.state === 'stopped' || record.state === 'failed') { return; }
      }
      if (ending) {
        record.state = 'ended';
        finish(null);
      }
    }
    const stalled = [];   // the writes that have not been answered: { pcm, resolve, reject }
    const take = (pcm) => {
      record.frames += pcm.length / 4;
      pending = Buffer.concat([pending, pcm]);
      drain();
    };
    record.release = () => { record.hold = false; drain(); };
    record.finishEnd = () => { record.holdEnd = false; drain(); };
    record.resume = () => {
      record.stall = false;
      for (const write of stalled.splice(0)) {
        if (record.state !== 'open') {
          write.resolve(false);
          continue;
        }
        take(write.pcm);
        write.resolve(true);
      }
    };
    record.fail = (err) => {
      record.state = 'failed';
      record.error = err;
      for (const write of stalled.splice(0)) { write.reject(err); }
      finish(err);
    };
    made.push(record);
    return {
      format,
      done,
      get header() { return null; },
      write(pcm) {
        if (record.state === 'failed') { return Promise.reject(record.error); }
        if (record.state !== 'open') { return Promise.resolve(false); }
        if (record.stall) { return new Promise((resolve, reject) => { stalled.push({ pcm, resolve, reject }); }); }
        take(pcm);
        return Promise.resolve(true);
      },
      end() {
        if (record.state === 'open') {
          record.state = 'ending';
          drain();
        }
        return done;
      },
      stop() {
        if (record.state === 'open' || record.state === 'ending') {
          record.state = 'stopped';
          for (const write of stalled.splice(0)) { write.resolve(false); }
          finish(null);
        }
        return done;
      },
    };
  }
  return factory;
}

/**
 * What was asked of a fake speaker that a real connection refuses, as
 * '<speaker>: <what>'. connection.js answers each of these with `false` and
 * sends nothing, so the code under test would carry on as if it had worked:
 * the test files check that this list is empty after every test.
 */
export const violations = [];

/**
 * A speaker as the scheduler sees one. Everything it is sent is in `log`, in
 * order, as ['start', player], ['clear'], ['end'] and ['audio', timestamp];
 * the audio itself is in `audio` as { ts, data }. Like a real connection it
 * takes a stream/start only while it is ready for one, audio and stream/clear
 * only inside a stream, and nothing once its socket has closed (close()).
 */
export function fakeSpeaker(id, { formats = [PCM], capacity = 1e9, state = {}, onAudio = null } = {}) {
  const refused = (what) => {
    violations.push(`${id}: ${what}`);
    return false;
  };
  const speaker = {
    id,
    open: true,
    isReady: true,
    streaming: false,
    backlog: 0,
    log: [],
    audio: [],
    support: { formats, bufferCapacity: capacity },
    playerState: { outputDelayMs: 0, requiredLeadTimeMs: 0, minBufferMs: 0, format: null, volume: 100, muted: false, commands: ['volume', 'mute'], ...state },
    ready: () => speaker.open && speaker.isReady,
    player: () => ({ support: speaker.support, state: speaker.playerState }),
    streamStart(player) {
      if (!speaker.ready()) { return refused(speaker.open ? 'stream/start while it is not ready for a stream' : 'stream/start after its socket closed'); }
      speaker.streaming = true;
      speaker.log.push(['start', player]);
      return true;
    },
    streamClear() {
      if (!speaker.open) { return refused('stream/clear after its socket closed'); }
      if (!speaker.streaming) { return refused('stream/clear outside a stream'); }
      speaker.log.push(['clear']);
      return true;
    },
    streamEnd() {
      if (!speaker.open) { return refused('stream/end after its socket closed'); }
      if (!speaker.streaming) { return refused('stream/end outside a stream'); }
      speaker.streaming = false;
      speaker.log.push(['end']);
      return true;
    },
    sendAudio(ts, data) {
      if (!speaker.open) { return refused('audio after its socket closed'); }
      if (!speaker.streaming) { return refused('audio outside a stream'); }
      speaker.audio.push({ ts, data });
      speaker.log.push(['audio', ts]);
      onAudio?.();
      return true;
    },
    buffered: () => speaker.backlog,
    /** Its socket has closed: it is no longer open, and whatever stream it had is gone with it. */
    close() {
      speaker.open = false;
      speaker.streaming = false;
    },
    /** The kinds of message it was sent, without the audio: ['start', 'clear', ...]. */
    kinds: () => speaker.log.filter(([kind]) => kind !== 'audio').map(([kind]) => kind),
  };
  return speaker;
}

/**
 * A connection as the groups see one: a speaker as above, with an account, a
 * speaker id, and what it has been told about its purpose and its group. Its
 * `log` gains ['playback', on] and ['group', { id, name, playbackState }];
 * `commands` lists the volume and mute commands it was sent.
 *   player      false for a client that is not a speaker: it has no player
 *               role, and playback may not be declared on its connection
 *   controller, metadata   true for a client with that role. What it is then
 *               told of its group (server/state) is in `log` as
 *               ['state', { controller?, metadata? }], one entry for each
 *               message a real connection would send: like a real one it is
 *               sent only what it does not hold already, and it keeps count
 *               of that with the real role modules. `offered` is the list of
 *               commands in the controller state it was last sent
 *   available, hasState   what its client/state says, and whether it has sent one
 *   obey()      it does what its commands said and has reported it: a real
 *               speaker's volume is what it last reported, not what it was
 *               last told (the test then says speakers.changed, as the
 *               listener would)
 *   close()     its socket has closed: nothing is declared on it any more
 */
export function fakeConnection(clientId, { user = 'paul', name = clientId, player = true, controller = false, metadata = false, ...speakerOptions } = {}) {
  const connection = fakeSpeaker(clientId, speakerOptions);
  const closeSocket = connection.close;
  const follower = createFollower();
  let controllerSent = null;
  Object.assign(connection, {
    clientId,
    user,
    name,
    isPlayer: player,
    isController: controller,
    showsMetadata: metadata,
    offered: [],
    setServerState({ controller: controls = null, metadata: shown = null, at } = {}) {
      if (!connection.open) { return false; }
      // As the real one: everything is worked out before anything is counted as sent.
      let object = null;
      if (controls !== null && connection.isController) {
        object = controllerObject(controls);
        if (JSON.stringify(object) === controllerSent) { object = null; }
      }
      const shows = shown !== null && connection.showsMetadata ? follower.update(shown, at) : [];
      const payload = {};
      if (object !== null) {
        controllerSent = JSON.stringify(object);
        payload.controller = object;
        connection.offered = object.supported_commands;
      }
      if (shows.length > 0) { payload.metadata = shows[0]; }
      if (Object.keys(payload).length > 0) { connection.log.push(['state', payload]); }
      for (const later of shows.slice(1)) { connection.log.push(['state', { metadata: later }]); }
      return true;
    },
    /** What it was told of its group since the last call: the server/state payloads, in order. */
    states() {
      const told = connection.log.filter(([kind]) => kind === 'state').map(([, payload]) => payload);
      connection.log = connection.log.filter(([kind]) => kind !== 'state');
      return told;
    },
    playbackCapable: player,
    available: true,
    hasState: true,
    playback: false,
    group: null,
    commands: [],
    ready: () => connection.open && connection.isPlayer && connection.hasState && connection.available && connection.playback,
    player: () => (connection.isPlayer && connection.hasState ? { support: connection.support, state: connection.playerState } : null),
    setPlayback(on) {
      if (!connection.open || (on && !connection.playbackCapable)) { return false; }
      if (on === connection.playback) { return true; }
      // A stream that is still running when playback is dropped is ended first, as the spec requires.
      if (!on && connection.streaming) { connection.streamEnd(); }
      connection.playback = on;
      connection.log.push(['playback', on]);
      return true;
    },
    setGroup(group) {
      if (!connection.open) { return; }
      const now = connection.group;
      if (now !== null && now.id === group.id && now.name === group.name && now.playbackState === group.playbackState) { return; }
      connection.group = { ...group };
      connection.log.push(['group', connection.group]);
    },
    setVolume(volume) {
      if (!connection.open || !connection.hasState || !connection.playerState.commands.includes('volume')) { return false; }
      connection.commands.push(['volume', volume]);
      return true;
    },
    setMute(muted) {
      if (!connection.open || !connection.hasState || !connection.playerState.commands.includes('mute')) { return false; }
      connection.commands.push(['mute', muted]);
      return true;
    },
    obey() {
      for (const [command, value] of connection.commands) {
        if (command === 'volume') { connection.playerState.volume = value; } else { connection.playerState.muted = value; }
      }
    },
    close() {
      closeSocket();
      connection.playback = false;
    },
  });
  return connection;
}

/** The saved state, in memory. `saves` counts the changes; `doc` is what a restart would read. */
export function fakeStore(doc = { version: 1, groups: [], speakers: [] }) {
  const store = {
    doc,
    saves: 0,
    get: () => store.doc,
    update(change) {
      change(store.doc);
      store.saves += 1;
      return store.saves;
    },
    /** What the file would hold: the document as JSON and back, so nothing in it is shared with the engine. */
    saved: () => JSON.parse(JSON.stringify(store.doc)),
  };
  return store;
}
