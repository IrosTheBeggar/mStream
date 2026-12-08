// Who plays what, and with whom (docs/multiroom-plan.md, sections 4.3 and
// 4.6): the engine's model, between the connections (connection.js) and the
// commands the main server sends (engine.js).
//
//   a group     a name, an owner, a queue (queue.js) and where it is in it.
//               While it plays it has a scheduler (scheduler.js), and only
//               then.
//   a speaker   a Sendspin client with a player role, known by the id its key
//               gives it. Which group it belongs to is remembered with it, so
//               it is back in its group when it reconnects. One that belongs
//               to no group is known only while it is connected.
//   a seat      one connection of a speaker, and the group it sits in now.
//
// Every connected client is in exactly one group and is told which
// (group/update). One that belongs to no group sits alone in a stopped group
// that exists for that connection only: it has no queue, is not saved and is
// not listed.
//
// BELONGING AND SITTING are two things, because the spec makes them two. A
// speaker that says it is in use by something else (available: false), or
// that asks to leave (client/leave), is taken out of its group's playback and
// sits alone, but it still belongs to the group. It is not put back when it
// is free again. It is put back by the next start of playback, which the spec
// allows ("a start of playback that includes it"), or when someone puts it in
// a group by hand. When it was the only one listening there is nobody to go
// on playing to: the group is paused, and the speaker stays where it is.
//
// A QUEUE EDIT WHILE PLAYING. The scheduler takes the next track from the
// queue five seconds before the playing one ends, and from then on its first
// seconds are in the speakers' buffers. An edit that changes what should
// follow after that point cannot be made quietly: the audio is prepared again
// from where it is, the speakers drop what they hold, and playback goes on
// after a short gap. Any other edit is not heard at all.
//
// A group that plays to nobody who can hear it is paused after half a
// minute, at the place its last listener heard, and at once if what it was
// playing runs out before that. A page reload or an engine restart is back
// long before the half minute is over and finds the music where it would
// have been. What played in between is reported as played only if a listener
// did come back. A command that reaches the group meanwhile acts on where it
// has got to, which is what its state shows; it does not make anything heard.
//
// WHAT LEAVES THE ENGINE. Where a file is on disk never does: not in the
// state, not in an event, not in an error. A track that could not be played
// is shown with one of a few fixed reasons; ffmpeg's own words, which name
// the file and where ffmpeg is, go to the server's log and nowhere else.
//
// WHAT A CLIENT IS TOLD OF ITS GROUP, AND WHAT IT MAY ASK OF IT. A client
// with the metadata role is told what its group plays and where in the track
// it is. One with the controller role is told where the group's volume,
// mute, repeat and shuffle stand, and which commands it may send; and it may
// send them. Both come and go over the client's own connection, past the main
// server, which is where everything else about WHO MAY ASK is decided. So
// this much of that is decided here, by the one thing the engine knows of a
// connection, the account it was made for:
//
//   - A connection commands the group it sits in when that group is its own
//     account's. That is the main server's rule for an account. (There an
//     admin commands every group as well. Nobody is known to be an admin
//     here: an admin's speaker in another account's group commands it
//     through the main server, like the admin's own pages.)
//   - Every connection in a group is told what the group plays: its speaker
//     is playing it. One that may not command the group is offered no
//     command, and is still told the volume and the modes.
//   - A connection that sits alone commands itself: its own volume and mute.
//   - Moving to another group ('switch') is offered to nobody yet.
//
// What a command does is what the same request of the main server's does:
// each goes through `commands` below. A command the group refuses (an empty
// queue, no ffmpeg yet) is dropped: the protocol has no answer for one.

import crypto from 'node:crypto';
import { createQueue, MAX_DURATION_MS } from './queue.js';
import { createScheduler } from './scheduler.js';
import { MASTER } from './pipeline/formats.js';
import { stateObject as controllerObject } from './roles/controller.js';
import { SETTLE_US } from './roles/metadata.js';

// Groups made by hand, on the whole server.
export const MAX_GROUPS = 64;
// The group every account has without making it is outside that limit: an
// account must not be able to make so many groups that another is left with
// none. This bounds those (one to an account that has ever asked for it).
export const MAX_DEFAULT_GROUPS = 1024;
// How many speakers are remembered while they are not connected: for one
// account, and in all. (How many may be connected at once is the relay's to
// limit.) A key costs nothing to make, so the first limit is per account: one
// account cannot push another's speakers out of memory.
export const MAX_SPEAKERS_PER_ACCOUNT = 64;
export const MAX_KNOWN_SPEAKERS = 512;
// Each playing group is a decoder and an encoder per format: a bound on what
// the accounts of one server can make it run at once.
export const MAX_PLAYING = 16;
export const MAX_NAME_BYTES = 64;
const MAX_USER_BYTES = 512;
const MAX_ID_BYTES = 128;
// The `state` event follows a change by this much, so that a burst of changes
// is one event.
export const STATE_EVENT_DELAY_MS = 100;
// How often the place of a playing group is written down. What a crash can
// lose of a position.
export const CHECKPOINT_MS = 10000;
export const EMPTY_GRACE_MS = 30000;
// "Previous" goes to the start of the playing track when it is further in
// than this, and to the track before it otherwise.
export const PREVIOUS_RESTARTS_AFTER_MS = 3000;
export const MAX_QUEUE_PAGE = 500;

const RATE = MASTER.sampleRate;
const GROUP_ID = /^[A-Za-z0-9_-]{43}$/;
// How long a state for later is held back behind a track that has only just begun (roles/metadata.js).
const SETTLE_MS = Math.ceil(SETTLE_US / 1000);

const bytes = (text) => Buffer.byteLength(text, 'utf8');
const framesOfMs = (ms) => Math.round(ms * RATE / 1000);
const msOfFrames = (frames) => Math.round(frames * 1000 / RATE);
const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
const newGroupId = () => crypto.randomBytes(32).toString('base64url');

/** Is there a character in it that is not plain text: a control character? */
function hasControl(text) {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) { return true; }
  }
  return false;
}

/** `text` cut to at most `max` bytes of UTF-8, between characters. */
function cutToBytes(text, max) {
  let out = '';
  for (const ch of text) {
    if (bytes(out) + bytes(ch) > max) { break; }
    out += ch;
  }
  return out;
}

/** What anyone outside the engine sees of a queue item: everything but where its file is. */
export function publicItem(item) {
  const { id, path, title, artist, album, durationMs, art, by } = item;
  return { id, path, title, artist, album, durationMs, art, by };
}

// Why a track could not be played, or playback stopped, as it may be shown.
// The scheduler's own errors say which of these they are (`reason`); the
// pipeline's are told by their names.
const REASONS = Object.freeze({
  'no-audio': 'there is no audio in this file',
  stalled: 'ffmpeg did not answer in time',
  unplayable: 'nothing in the queue could be played',
});

/** The reason an error is shown with. Never the error's own text. */
export function publicReason(err, otherwise = 'the track could not be played') {
  if (typeof err?.reason === 'string' && Object.hasOwn(REASONS, err.reason)) { return REASONS[err.reason]; }
  if (err?.name === 'DecodeError') { return 'the file could not be decoded'; }
  if (err?.name === 'EncodeError') { return 'the audio could not be encoded'; }
  return otherwise;
}

/**
 * A request that is refused: the fault is the request's, and `message` is a
 * sentence that may be shown to whoever made it (it names no file and nothing
 * of this machine). Anything else a command throws is a mistake of the
 * engine's own. `reason` says what kind of refusal it is, for whoever has to
 * turn it into an answer of its own (the main server's HTTP status):
 *
 *   invalid       the request does not make sense as it is
 *   not-found     no such group, speaker or track
 *   conflict      it makes sense, but not now: an empty queue, a speaker that
 *                 is not connected, a limit that has been reached
 *   unavailable   the server cannot do it yet: it has no ffmpeg
 */
export function refusal(message, reason = 'invalid') {
  return Object.assign(new Error(message), { refused: true, reason });
}

/**
 * The group volume rule (plan, section 4.5): the group's volume is the mean of
 * its speakers', and a change moves every speaker by the same amount. What a
 * speaker cannot take, because it is at 0 or at 100 already, is shared out
 * among the others, so that the mean lands where it was asked for whenever
 * that is possible at all.
 *
 *   volumes   what each speaker is at, 0 to 100
 *   target    what the group should be at
 * Returns each speaker's new volume, whole numbers, in the same order.
 */
export function spreadVolume(volumes, target) {
  const out = volumes.map((volume) => clamp(volume, 0, 100));
  if (out.length === 0) { return out; }
  const mean = out.reduce((sum, volume) => sum + volume, 0) / out.length;
  let left = (clamp(target, 0, 100) - mean) * out.length;   // the change still to hand out, in all
  let free = out.map((_volume, i) => i);
  while (Math.abs(left) > 1e-9 && free.length > 0) {
    const share = left / free.length;
    const still = [];
    let lost = 0;
    for (const i of free) {
      const want = out[i] + share;
      out[i] = clamp(want, 0, 100);
      if (out[i] === want) { still.push(i); } else { lost += want - out[i]; }
    }
    left = lost;
    free = still;
  }
  return out.map(Math.round);
}

/**
 * The groups of one engine.
 *   clock        { now() }: the engine's clock, for the schedulers
 *   store        the saved state (store.js): read once here, written on change
 *   log          (level, message)
 *   emit         (event) → sent to the main server: `state`, `track-started`,
 *                `track-finished`
 *   ffmpegPath   () → the ffmpeg binary, or null while the server has none
 *   timers, wallClock, scheduler, defer   for the unit tests
 *
 * Returns:
 *   speakers     what the listener calls: join(connection, requestedGroup),
 *                activated(c), changed(c), left(c), gone(c), and
 *                command(c, command) for a controller's command
 *   commands     { name: (params) → result }: what the main server may ask
 *   snapshot()   the state as the main server and its clients see it
 *   rev          goes up with every change
 *   playing()    is any group playing?
 *   stopAll()    pause everything and write it down: the engine is stopping
 */
export function createGroups({
  clock, store, log = () => {}, emit = () => {}, ffmpegPath,
  timers = { setTimeout, clearTimeout, setInterval, clearInterval },
  wallClock = Date.now, scheduler: makeScheduler = createScheduler,
  defer = queueMicrotask,
}) {
  const groups = new Map();   // id → group
  const known = new Map();    // speaker id → { id, user, name, group, lastSeen }
  const seats = new Map();    // connection → { connection, group, away, solo }
  let rev = 0;
  let stateTimer = null;
  let checkpointTimer = null;
  let stopped = false;
  let briefing = false;       // the clients are about to be told of their groups (briefSoon)
  let again = null;           // the timer of a telling that had to wait a moment (briefAgain)

  const fail = (message, reason = 'invalid') => { throw refusal(message, reason); };
  /**
   * What the queue refuses is the request's fault, and is said in the queue's
   * own words. Anything else that is thrown in there is not: a RangeError the
   * queue did not make on purpose is a mistake like any other.
   */
  function asked(work) {
    try {
      return work();
    } catch (err) {
      if (err instanceof RangeError && err.refusal === true) { throw refusal(err.message, err.reason ?? 'invalid'); }
      throw err;
    }
  }

  /** For what a timer runs: there is nobody to throw to, and an error that reached the event loop would end the engine. */
  function guarded(what, work) {
    return () => {
      try {
        work();
      } catch (err) {
        log('error', `${what} failed: ${err?.stack || err}`);
      }
    };
  }

  // ── what is saved, and what is said ──────────────────────────────────────

  function savedGroup(g) {
    // While it plays, the place is the scheduler's. While it plays to nobody, the place is where its last listener left.
    const where = g.grace !== null ? g.grace.where : (g.scheduler === null ? null : g.scheduler.position());
    // A save follows every change, of anything. The tracks of a queue are
    // copied for it only when the queue itself has changed.
    if (g.saved === null || g.saved.rev !== g.queueRev) { g.saved = { rev: g.queueRev, items: g.queue.toJSON().items }; }
    const queue = { items: g.saved.items, ...g.queue.settings() };
    // A place in a track is saved with that track. One that has been taken
    // out of the queue since leaves no place behind: the frame of one track
    // must not be saved with another.
    let frame = g.frame;
    if (where !== null) {
      const there = g.queue.has(where.item.id);
      if (there) { queue.current = where.item.id; }
      frame = there ? where.frame : 0;
    }
    return { id: g.id, name: g.name, owner: g.owner, kind: g.kind, state: g.state, frame, queue };
  }

  function persist() {
    store.update((doc) => {
      doc.groups = [...groups.values()].map(savedGroup);
      doc.speakers = [...known.values()].map((entry) => ({ ...entry }));
    });
  }

  /** Something has changed: write it down (unless told it is not worth it) and tell the main server, soon. */
  function changed({ save = true } = {}) {
    rev += 1;
    if (stopped) { return; }
    briefSoon();
    if (save) { persist(); }
    if (stateTimer === null) {
      stateTimer = timers.setTimeout(guarded('telling the main server of a change', () => {
        stateTimer = null;
        emit({ event: 'state', rev, state: snapshot() });
      }), STATE_EVENT_DELAY_MS);
      stateTimer?.unref?.();
    }
  }

  const playingCount = () => [...groups.values()].filter((g) => g.state === 'playing').length;

  function watchCheckpoints() {
    const wanted = playingCount() > 0 && !stopped;
    if (wanted && checkpointTimer === null) {
      checkpointTimer = timers.setInterval(guarded('writing down where the groups are', persist), CHECKPOINT_MS);
      checkpointTimer?.unref?.();
    } else if (!wanted && checkpointTimer !== null) {
      timers.clearInterval(checkpointTimer);
      checkpointTimer = null;
    }
  }

  // ── groups ───────────────────────────────────────────────────────────────

  /** How many groups of this kind there are: 'default' or 'user'. */
  const countOf = (kind) => [...groups.values()].filter((g) => g.kind === kind).length;

  function newGroup({ id = newGroupId(), name, owner, kind, queue = undefined, state = 'stopped', frame = 0 }) {
    const g = {
      id, name, owner, kind,
      queue: createQueue(queue),
      queueRev: 1,
      saved: null,       // its queue's tracks as they were last saved: { rev, items }
      state,
      frame,             // where in the current track it rests, while it does not play
      scheduler: null,   // there while it plays, and only then
      play: null,        // the play in progress, for track-started and track-finished: { item, frames }
      leaving: null,     // why the scheduler is being stopped or moved, while it is: 'pause', 'seek', 'skip', 'stop', 'abandon'
      unheard: false,    // and whether it had been playing to nobody: then what it reports as played is not counted
      error: null,       // the last track that could not be played: { item, message }
      grace: null,       // nobody can hear it: { where, play, events, timer }
    };
    groups.set(g.id, g);
    return g;
  }

  function load() {
    const doc = store.get();
    for (const saved of doc.groups) {
      const ok = saved !== null && typeof saved === 'object' && typeof saved.id === 'string' && GROUP_ID.test(saved.id) && !groups.has(saved.id)
        && typeof saved.name === 'string' && saved.name !== '' && bytes(saved.name) <= MAX_NAME_BYTES && !hasControl(saved.name)
        && typeof saved.owner === 'string' && saved.owner !== '' && bytes(saved.owner) <= MAX_USER_BYTES
        && (saved.kind === 'default' || saved.kind === 'user') && countOf(saved.kind) < (saved.kind === 'default' ? MAX_DEFAULT_GROUPS : MAX_GROUPS);
      if (!ok) {
        log('warn', `a saved group could not be used and is left out: ${JSON.stringify(saved?.name ?? saved?.id ?? null).slice(0, 100)}`);
        continue;
      }
      const frame = Number.isSafeInteger(saved.frame) && saved.frame >= 0 ? saved.frame : 0;
      // What was playing when the engine went comes back paused, where it was last written down.
      const state = saved.state === 'playing' || saved.state === 'paused' ? 'paused' : 'stopped';
      const g = newGroup({ id: saved.id, name: saved.name, owner: saved.owner, kind: saved.kind, queue: saved.queue ?? undefined, state, frame: state === 'paused' ? frame : 0 });
      if (g.queue.size === 0) { g.state = 'stopped'; g.frame = 0; }
    }
    for (const saved of doc.speakers) {
      // A speaker is remembered for the group it belongs to: one that belongs to none is not.
      if (saved === null || typeof saved !== 'object' || typeof saved.id !== 'string' || saved.id === '' || bytes(saved.id) > MAX_ID_BYTES || known.has(saved.id)
        || typeof saved.user !== 'string' || typeof saved.name !== 'string' || typeof saved.group !== 'string' || !groups.has(saved.group)
        || known.size >= MAX_KNOWN_SPEAKERS) { continue; }
      known.set(saved.id, { id: saved.id, user: saved.user, name: saved.name, group: saved.group, lastSeen: Number.isFinite(saved.lastSeen) ? saved.lastSeen : 0 });
    }
  }

  const seatsIn = (g) => [...seats.values()].filter((seat) => seat.group === g);
  const seatsOf = (speakerId) => [...seats.values()].filter((seat) => seat.connection.clientId === speakerId);
  const membersOf = (g) => [...known.values()].filter((entry) => entry.group === g.id).map((entry) => entry.id);
  /** It has told us it is in use by something else. (One that has said nothing yet has not.) */
  const inUse = (connection) => connection.player() !== null && !connection.available;
  /** It can hear what its group plays: it has said what state it is in, and that nothing else is using it. */
  const hears = (seat) => seat.connection.player() !== null && seat.connection.available;
  /**
   * The seats of a group whose volume can be set from here, and that say
   * where it is. A group's volume is about these and no others: an amplifier
   * with a knob reports where the knob is, and is shown, but a group volume
   * that counted it could not be set to what was asked for.
   */
  const takesVolume = (seat) => {
    const state = seat.connection.player()?.state ?? null;
    return state !== null && state.volume !== null && state.commands.includes('volume');
  };
  const settableIn = (g) => seatsIn(g).filter(takesVolume);
  /** The same for its mute: it can be muted from here, and says whether it is. */
  const takesMute = (seat) => {
    const state = seat.connection.player()?.state ?? null;
    return state !== null && state.muted !== null && state.commands.includes('mute');
  };
  /**
   * Set the volume of these seats as one, by the group volume rule. Where
   * each one last said it was is what counts: a speaker that has been told
   * and has not answered yet is told again. Returns how many there were.
   */
  function turnTo(able, target) {
    const now = able.map((seat) => seat.connection.player().state.volume);
    const next = spreadVolume(now, target);
    able.forEach((seat, i) => { if (next[i] !== now[i]) { seat.connection.setVolume(next[i]); } });
    return able.length;
  }

  /** The group a seat is in, as its connection is told: its own, or the one it sits alone in. */
  const wireGroup = (seat) => (seat.group === null
    ? { id: seat.solo, name: seat.connection.name, playbackState: 'stopped' }
    : { id: seat.group.id, name: seat.group.name, playbackState: seat.group.state === 'playing' ? 'playing' : 'stopped' });

  /**
   * Bring what a connection has been told in line with where it sits.
   * Playback is declared before a group is said to play, and dropped only
   * after a stream has ended (the connection sees to that itself).
   */
  function tell(seat) {
    seat.connection.setPlayback(seat.group !== null && seat.group.state === 'playing');
    seat.connection.setGroup(wireGroup(seat));
  }

  /**
   * A group that plays to nobody who can hear it: note where, and pause it
   * there if nobody comes. While that is undecided its play events are held
   * back. If someone who can hear is back in time they are sent as they
   * happened. In every other case they are dropped, because nobody heard
   * those plays: when nobody comes (abandon), and when a command stops or
   * moves the group meanwhile (settleUnheard).
   */
  function watchListeners(g) {
    const unheard = g.state === 'playing' && !seatsIn(g).some(hears);
    if (!unheard) {
      if (g.grace !== null) {
        const { timer, events } = g.grace;
        timers.clearTimeout(timer);
        g.grace = null;
        // (A group that has stopped has had this settled on the way: nothing is left to send.)
        if (g.state === 'playing') { for (const event of events) { emit(event); } }
      }
      return;
    }
    if (g.grace !== null) { return; }
    // First what has played up to this moment: a track that ended while the
    // last listener was still there did end, though no tick has said so yet.
    g.scheduler.catchUp();
    if (g.scheduler === null || g.state !== 'playing') { return; }
    const where = g.scheduler.position();
    // The play as it stands now: what was counted before, and what has been heard of the track since it was entered.
    const sameTrack = g.play !== null && where !== null && where.item.id === g.play.item.id;
    const grace = {
      where,
      play: g.play === null ? null : { item: g.play.item, frames: g.play.frames + (sameTrack ? g.scheduler.heard() : 0) },
      events: [],
      timer: null,
    };
    grace.timer = timers.setTimeout(guarded(`pausing ${g.name}, which nobody listens to,`, () => {
      if (g.grace === grace) { abandon(g); }
    }), EMPTY_GRACE_MS);
    grace.timer?.unref?.();
    g.grace = grace;
  }

  /**
   * A group that has been playing to nobody is stopped or moved. What it
   * played since its last listener left was heard by nobody: its play is what
   * it had come to then, and the events of the plays since are dropped. True
   * when that was so. Whoever stops or moves the scheduler next keeps its
   * report of what "played" out of the play (g.unheard).
   */
  function settleUnheard(g) {
    if (g.grace === null) { return false; }
    timers.clearTimeout(g.grace.timer);
    g.play = g.grace.play;
    g.grace = null;
    return true;
  }

  /**
   * Nobody came back, or what it was playing to nobody has run out: pause
   * where the last listener left, and count as played only what was played
   * to someone.
   */
  function abandon(g, why = `nobody has been listening for ${EMPTY_GRACE_MS / 1000} s`) {
    const { where } = g.grace;
    if (g.state !== 'playing') {
      settleUnheard(g);
      return;
    }
    log('info', `${g.name}: ${why}; paused where the last listener left`);
    halt(g, 'paused', 'abandon', where);
  }

  /** Put a seat in a group, or (null) on its own. */
  function place(seat, g, { away = false } = {}) {
    const from = seat.group;
    if (from !== null && from !== g) { from.scheduler?.remove(seat.connection); }
    if (g === null && from !== null) { seat.solo = newGroupId(); }
    seat.group = g;
    seat.away = away;
    tell(seat);
    if (g !== null && g !== from) { g.scheduler?.add(seat.connection); }
    if (from !== null && from !== g) { watchListeners(from); }
    if (g !== null) { watchListeners(g); }
  }

  /** A speaker that belongs to no group and is not connected: there is nothing to remember about it. */
  function forgetIfIdle(entry) {
    if (entry.group === null && seatsOf(entry.id).length === 0) { known.delete(entry.id); }
  }

  /** Make a speaker belong to a group (or to none), wherever its connections sit now. */
  function assign(entry, g) {
    entry.group = g === null ? null : g.id;
    for (const seat of seatsOf(entry.id)) {
      // One that is in use by something else stays out of the playback, and joins at the next start.
      if (g !== null && inUse(seat.connection)) {
        place(seat, null, { away: true });
      } else {
        place(seat, g);
      }
    }
    forgetIfIdle(entry);
  }

  /** Keep to the limits on remembered speakers, now that one of `user`'s has gone: of those that are not connected, the longest gone are forgotten. */
  function forgetBeyondLimits(user) {
    const gone = () => [...known.values()].filter((entry) => seatsOf(entry.id).length === 0).sort((a, b) => a.lastSeen - b.lastSeen);
    const own = gone().filter((entry) => entry.user === user);
    for (const entry of own.slice(0, Math.max(0, own.length - MAX_SPEAKERS_PER_ACCOUNT))) { known.delete(entry.id); }
    const all = gone();
    for (const entry of all.slice(0, Math.max(0, all.length - MAX_KNOWN_SPEAKERS))) { known.delete(entry.id); }
  }

  /** A speaker steps out of its group's playback: it is in use by something else, or it asked to leave. */
  function stepOut(seat) {
    const g = seat.group;
    if (seatsIn(g).length > 1) {
      // The others go on listening. It sits alone until the group is started again.
      place(seat, null, { away: true });
    } else if (g.state === 'playing') {
      // It was the only one in the group. What the spec asks for a client
      // that is alone in its group: playback stops, and it stays where it is.
      // If nobody could hear the group anyway (it has only just connected,
      // and this is the first it says), that is the end of the wait for a
      // listener, as if nobody had come.
      if (g.grace !== null) { abandon(g, 'its only speaker has stepped out'); } else { halt(g, 'paused', 'pause'); }
    }
  }

  // ── plays: what track-started and track-finished are about ───────────────

  /** Send a play event, or hold it while it is not known whether anyone will have heard that play. */
  function sayPlay(g, event) {
    if (g.grace !== null) { g.grace.events.push(event); } else { emit(event); }
  }

  /**
   * The play in progress is over: say so, and how it ended.
   *   completed   the track played out
   *   skipped     it was left for another track: a skip, a jump in the queue,
   *               its own removal from the queue
   *   stopped     playback stopped, or the group went
   */
  function closePlay(g, outcome) {
    if (g.play === null) { return; }
    const { item, frames } = g.play;
    g.play = null;
    sayPlay(g, { event: 'track-finished', group: g.id, item: publicItem(item), playedMs: msOfFrames(frames), completed: outcome === 'completed', outcome, at: wallClock() });
  }

  function hooksFor(g, self) {
    const stale = () => g.scheduler !== self.scheduler;
    return {
      next(item) {
        if (stale()) { return null; }
        const following = g.queue.after(item.id, { auto: true });
        return following === null ? null : { item: following, frame: 0 };
      },
      started(item, at) {
        // (Unheard: the scheduler is being stopped or moved after playing to nobody, and what it says began then did not begin for anyone.)
        if (stale() || g.unheard) { return; }
        if (g.queue.has(item.id)) { g.queue.select(item.id); }
        // A track that begins is a new play, unless it is the one that was paused or moved about in.
        if (g.play !== null && g.play.item.id !== item.id) { closePlay(g, 'skipped'); }
        if (g.play === null) {
          g.play = { item, frames: 0 };
          sayPlay(g, { event: 'track-started', group: g.id, item: publicItem(item), positionMs: msOfFrames(at.frame), at: wallClock() });
        }
        changed();
      },
      finished(item, { completed, playedFrames }) {
        // Unheard: what the play had come to when the last listener left has been put back already.
        if (stale() || g.unheard || g.play === null || g.play.item.id !== item.id) { return; }
        g.play.frames += playedFrames;
        // Played out, or left for good. A pause and a seek go on with the same play.
        if (completed) {
          closePlay(g, 'completed');
        } else if (g.leaving !== 'pause' && g.leaving !== 'seek') {
          closePlay(g, g.leaving === 'skip' ? 'skipped' : 'stopped');
        }
      },
      failed(item, err) {
        if (stale()) { return; }
        // The scheduler has logged what ffmpeg said. What is shown is only which kind of failure it was.
        g.error = { item: item.id, message: publicReason(err) };
        changed({ save: false });
      },
      streaming() {
        // The state says of every speaker whether it is being sent audio
        // (`playing`), and that begins a moment after the change that led to
        // it: a speaker that joined a group which was playing was "connected,
        // not playing" in the state that told of its coming, and stayed so
        // for whoever follows the state until something else changed.
        if (stale()) { return; }
        changed({ save: false });
      },
      timeline() {
        // When the audio that was prepared will be heard is known now, or
        // which track follows the one that plays: what the clients that show
        // the track are told. Nothing of the state the main server sees has
        // changed.
        if (stale()) { return; }
        briefSoon();
      },
      ended({ error }) {
        if (stale()) { return; }
        if (g.grace !== null) {
          // It ran out while nobody was listening. Nobody heard the end of
          // it: the group rests where its last listener left, as it would
          // have a little later, and nothing since then counts as played.
          if (error === null) {
            abandon(g, 'what it was playing ran out with nobody listening');
            return;
          }
          settleUnheard(g);
        }
        // The scheduler has stopped by itself and told the speakers: the queue has played out, or nothing in it can be played.
        g.scheduler = null;
        g.state = 'stopped';
        g.frame = 0;
        closePlay(g, 'stopped');
        if (error === null) {
          const first = g.queue.first();
          if (first !== null) { g.queue.select(first.id); }
        } else {
          g.error = { item: g.error?.item ?? null, message: publicReason(error, 'playback stopped unexpectedly') };
          log('warn', `${g.name}: playback stopped: ${error?.message || error}`);
        }
        for (const seat of seatsIn(g)) { tell(seat); }
        watchCheckpoints();
        changed();
      },
    };
  }

  // ── transport ────────────────────────────────────────────────────────────

  /** The track a group is on, or null when its queue is empty. */
  const currentItem = (g) => g.queue.get(g.queue.current) ?? g.queue.first();

  /** Where a group is in its current track, in frames. */
  function frameNow(g) {
    if (g.scheduler === null) { return g.frame; }
    return g.scheduler.position()?.frame ?? 0;
  }

  /**
   * While playing: go on from another place, in this track or another.
   * `asked` is false when nobody asked to be anywhere else and the same audio
   * is only prepared again (a queue edit).
   *
   * Asked of a group that has been playing to nobody, it acts on the place the
   * group has got to, which is what its state shows; but nothing since its
   * last listener left counts as played, and the wait for a listener starts
   * again from the new place.
   */
  function jump(g, item, frame, why, asked = true) {
    // Said here, before anything is settled: the scheduler would refuse for the same reason, half way through.
    if (typeof ffmpegPath() !== 'string') { fail('ffmpeg is not available on this server yet', 'unavailable'); }
    const unheard = asked && settleUnheard(g);
    g.leaving = why;
    g.unheard = unheard;
    try {
      g.scheduler.jump({ item, frame });
    } finally {
      g.leaving = null;
      g.unheard = false;
    }
    if (g.queue.has(item.id)) { g.queue.select(item.id); }
    // The play as it was last heard goes on only if this is another place in
    // its own track. Else it is over, and it was over when the last listener
    // left: stopped, whatever was asked for since.
    if (unheard && g.play !== null && (why !== 'seek' || g.play.item.id !== item.id)) { closePlay(g, 'stopped'); }
    if (asked) { watchListeners(g); }
    changed();
  }

  /** Why this group cannot be started now, as [sentence, reason]; null when it can. */
  function cannotBegin(g) {
    if (typeof ffmpegPath() !== 'string') { return ['ffmpeg is not available on this server yet', 'unavailable']; }
    if (g.state !== 'playing' && playingCount() >= MAX_PLAYING) { return [`${MAX_PLAYING} groups are playing already`, 'conflict']; }
    return null;
  }

  /** Can this group be started now? Asked before anything is changed for it: a request is done whole or not at all. */
  function mayBegin(g) {
    const why = cannotBegin(g);
    if (why !== null) { fail(why[0], why[1]); }
  }

  /** From rest to playing, at this frame of this track. */
  function begin(g, item, frame) {
    mayBegin(g);
    if (g.state === 'playing') {
      jump(g, item, frame, 'skip');
      return;
    }
    // A start of playback includes every speaker of the group that is
    // connected and free, also one that had stepped out. One that is in use
    // by something else right now sits this one out: were it left in its
    // seat, it would join by itself the moment it was free.
    for (const seat of seats.values()) {
      if (seat.away && seat.group === null && seat.connection.available && known.get(seat.connection.clientId)?.group === g.id) {
        seat.group = g;
        seat.away = false;
      } else if (seat.group === g && inUse(seat.connection)) {
        place(seat, null, { away: true });
      }
    }
    const self = { scheduler: null };
    const scheduler = makeScheduler({ clock, ffmpegPath, log: (level, message) => log(level, `${g.name}: ${message}`), hooks: hooksFor(g, self) });
    self.scheduler = scheduler;
    g.scheduler = scheduler;
    g.state = 'playing';
    g.error = null;
    g.queue.select(item.id);
    g.frame = frame;
    for (const seat of seatsIn(g)) {
      tell(seat);
      scheduler.add(seat.connection);
    }
    try {
      scheduler.start({ item, frame });
    } catch (err) {
      g.scheduler = null;
      g.state = 'stopped';
      for (const seat of seatsIn(g)) { tell(seat); }
      throw err;
    }
    watchListeners(g);
    watchCheckpoints();
    changed();
  }

  /**
   * From playing to rest: paused where it is (or at `at`), or stopped at the
   * start of its track. A group that has been playing to nobody comes to rest
   * where it has got to, which is what its state shows, unless `at` says
   * otherwise; but nothing since its last listener left counts as played.
   */
  function halt(g, state, why, at = null) {
    const unheard = settleUnheard(g);
    g.leaving = why;
    g.unheard = unheard;
    let where;
    try {
      where = g.scheduler.stop();
    } finally {
      g.leaving = null;
      g.unheard = false;
    }
    g.scheduler = null;
    g.state = state;
    const rest = at ?? where;
    if (state === 'paused' && rest !== null && g.queue.has(rest.item.id)) {
      g.queue.select(rest.item.id);
      g.frame = rest.frame;
    } else {
      g.frame = 0;
    }
    // A play ends when its group stops, and when the group comes to rest on
    // another track than the play's: that one was left while nobody listened.
    if (state === 'stopped' || (g.play !== null && g.play.item.id !== g.queue.current)) { closePlay(g, 'stopped'); }
    for (const seat of seatsIn(g)) { tell(seat); }
    watchCheckpoints();
    changed();
  }

  /** At rest: be on this track, at its start. A play that was open ends here: `outcome` says how. */
  function rest(g, item, outcome = 'stopped') {
    closePlay(g, outcome);
    if (item !== null) { g.queue.select(item.id); }
    g.frame = 0;
    g.state = 'stopped';
    changed();
  }

  /** The queue has been edited. If what the scheduler has taken from it no longer follows, prepare again from here. */
  function afterEdit(g) {
    g.queueRev += 1;
    if (g.state === 'playing') {
      const committed = g.scheduler.committed();
      let follows = true;
      for (let i = 1; i < committed.length && follows; i++) {
        follows = g.queue.after(committed[i - 1], { auto: true })?.id === committed[i];
      }
      const where = g.scheduler.position();
      if (!follows && where !== null) {
        jump(g, where.item, where.frame, 'seek', false);
        return;
      }
      g.scheduler.queueChanged();
    }
    changed();
  }

  // ── what a client is told of its group, and may ask of it ────────────────
  //
  // The controller and metadata roles (roles/controller.js, roles/metadata.js).
  // Who is told what, and who may ask, is at the top of this file.

  const TRANSPORT = Object.freeze(['play', 'pause', 'stop', 'next', 'previous', 'seek', 'seek_relative']);
  const MODES = Object.freeze(['repeat_off', 'repeat_one', 'repeat_all', 'shuffle', 'unshuffle']);
  const NOTHING_ON = Object.freeze({ now: Object.freeze({ track: null }), later: null });

  /** May this connection command the group it sits in? When the group is its own account's. */
  const commandsFrom = (seat) => seat.group !== null && seat.group.owner === seat.connection.user;
  /** The seats a controller's volume and mute are about, seen from this one: its group's, or itself when it sits alone. */
  const around = (seat) => (seat.group === null ? [seat] : seatsIn(seat.group));
  /** The track a group is on as its state shows it: the one that plays, or the one it rests on. */
  const shownItem = (g) => (g.scheduler === null ? null : g.scheduler.position()?.item) ?? currentItem(g);

  /**
   * What a connection with the controller role is told (as
   * roles/controller.js stateObject takes it): the commands it may send now,
   * and where the volume, the mute, repeat and shuffle of its group stand.
   * The volume is the one `group.volume` sets and the state shows: the mean
   * of the players whose volume can be set. The mute is on when every player
   * that can be muted is.
   */
  function controllerFor(seat, level = levelOf(around(seat))) {
    const g = seat.group;
    // Alone in the group it was told it is in, there is one thing to command: itself.
    if (g === null) { return { commands: ['volume', 'mute'], ...level, repeat: 'off', shuffle: false, seekMaxMs: null }; }
    const item = shownItem(g);
    // Nothing to play, nothing to play with: an empty queue leaves the volume and the modes.
    const commands = commandsFrom(seat) ? ['volume', 'mute', ...MODES, ...(item === null ? [] : TRANSPORT)] : [];
    // (A length of nothing is a length that is not known: a seek has nowhere to go in it.)
    return { commands, ...level, repeat: g.queue.repeat, shuffle: g.queue.shuffle, seekMaxMs: item !== null && item.durationMs > 0 ? item.durationMs : null };
  }

  /**
   * The volume and the mute of these seats taken as one, as a controller is
   * told them: { volume, muted }, each null when none of them can be set.
   */
  function levelOf(list) {
    const volumes = list.filter(takesVolume).map((seat) => seat.connection.player().state.volume);
    const mutes = list.filter(takesMute).map((seat) => seat.connection.player().state.muted);
    return {
      volume: volumes.length === 0 ? null : Math.round(volumes.reduce((sum, each) => sum + each, 0) / volumes.length),
      muted: mutes.length === 0 ? null : mutes.every((each) => each === true),
    };
  }

  /**
   * What the connections of a group with the metadata role are told (as
   * roles/metadata.js createFollower takes it): the track that is heard at
   * `nowUs` and where in it playback is, and the one that will be heard from
   * a moment still to come.
   *
   * While a start, a seek or a skip is being prepared, and until the first
   * frame of it is heard, the group rests at the place it was sent to: that
   * is where it is going, and the audio that may still be heard is on its
   * way out. From the moment the scheduler knows when the first frame will be
   * heard, that moment is announced. A track that follows another without a
   * gap is announced when its first audio has been decoded, up to five
   * seconds before its first note; one that follows a track shorter than
   * that, a moment after the short one has begun (a client holds one state
   * for later, and is given the time to take the one before it).
   */
  function metadataOf(g, nowUs) {
    const trackOf = (item) => ({ title: item.title, artist: item.artist, album: item.album, durationMs: item.durationMs });
    const resting = (item, frame) => (item === null ? { track: null } : { track: trackOf(item), positionMs: msOfFrames(frame), playing: false });
    const heardFrom = (track) => ({ track: trackOf(track.item), positionMs: msOfFrames(track.frame), playing: true, timestampUs: track.atUs });
    const line = g.state === 'playing' && g.scheduler !== null ? g.scheduler.timeline() : null;
    if (line === null) { return { now: resting(currentItem(g), g.frame), later: null }; }
    // The last of it has played and the scheduler has yet to say so: where it has got to.
    if (line.tracks.length === 0) { return { now: resting(currentItem(g), frameNow(g)), later: null }; }
    const [first] = line.tracks;
    if (!line.pinned) { return { now: resting(first.item, first.frame), later: null }; }
    let on = -1;
    line.tracks.forEach((track, i) => { if (track.atUs <= nowUs) { on = i; } });
    if (on === -1) { return { now: resting(first.item, first.frame), later: heardFrom(first) }; }
    const next = line.tracks[on + 1];
    return { now: heardFrom(line.tracks[on]), later: next === undefined ? null : heardFrom(next) };
  }

  /**
   * Tell every client with one of the two roles how things stand with its
   * group. Each is sent only what it does not hold already. What is the same
   * for everyone in a group (its volume and mute, what it plays) is worked
   * out once for the group, not once for every client in it.
   */
  function brief() {
    const nowUs = clock.now();
    const sitting = new Map();   // group → the seats in it
    for (const seat of seats.values()) {
      if (seat.group === null) { continue; }
      if (!sitting.has(seat.group)) { sitting.set(seat.group, []); }
      sitting.get(seat.group).push(seat);
    }
    const levels = new Map();    // group → its volume and mute
    const shown = new Map();     // group → what its clients show
    for (const seat of seats.values()) {
      const { connection, group: g } = seat;
      if (!connection.open || !(connection.isController || connection.showsMetadata)) { continue; }
      try {
        let controller = null;
        if (connection.isController) {
          if (g !== null && !levels.has(g)) { levels.set(g, levelOf(sitting.get(g))); }
          controller = controllerFor(seat, g === null ? levelOf([seat]) : levels.get(g));
        }
        let metadata = null;
        if (connection.showsMetadata) {
          if (g !== null && !shown.has(g)) {
            const state = metadataOf(g, nowUs);
            shown.set(g, state);
            // A track that has only just begun, with the next one on the timeline
            // already: the next is announced when this one has settled (roles/metadata.js).
            if (state.later !== null && state.now.playing === true && nowUs - state.now.timestampUs < SETTLE_US) { briefAgain(); }
          }
          metadata = g === null ? NOTHING_ON : shown.get(g);
        }
        connection.setServerState({ controller, metadata, at: nowUs });
      } catch (err) {
        // One client that cannot be told must not keep the others from hearing it.
        log('error', `a client of ${connection.user} could not be told of its group: ${err?.stack || err}`);
      }
    }
  }

  /**
   * Something a client may be told of has changed: tell them, once whatever
   * is going on now is done. A command changes several things one after the
   * other, and a connection that has just said hello has not been told its
   * group yet: what is said here is said of how things stand at the end.
   */
  function briefSoon() {
    if (briefing) { return; }
    briefing = true;
    defer(guarded('telling the clients of their groups', () => {
      briefing = false;
      if (!stopped) { brief(); }
    }));
  }

  /** And once more a moment from now: something could not be said yet. (Only brief() asks, and it does not run once the engine has stopped.) */
  function briefAgain() {
    if (again !== null) { return; }
    again = timers.setTimeout(guarded('telling the clients what follows', () => {
      again = null;
      briefSoon();
    }), SETTLE_MS);
    again?.unref?.();
  }

  /** Do what a controller's command says. Only called for a command this seat is offered right now. */
  function obey(seat, { command, volume, mute, positionMs, offsetMs }, offer) {
    const g = seat.group;
    const group = g === null ? null : g.id;
    switch (command) {
      case 'volume':
        turnTo(around(seat).filter(takesVolume), volume);
        return;
      case 'mute':
        for (const other of around(seat).filter(takesMute)) {
          if (other.connection.player().state.muted !== mute) { other.connection.setMute(mute); }
        }
        return;
      case 'play': commands.play({ group }); return;
      case 'pause': commands.pause({ group }); return;
      case 'stop': commands.stop({ group }); return;
      case 'next': commands.next({ group }); return;
      case 'previous': commands.previous({ group }); return;
      case 'repeat_off': commands.repeat({ group, mode: 'off' }); return;
      case 'repeat_one': commands.repeat({ group, mode: 'one' }); return;
      case 'repeat_all': commands.repeat({ group, mode: 'all' }); return;
      case 'shuffle': commands.shuffle({ group, on: true }); return;
      case 'unshuffle': commands.shuffle({ group, on: false }); return;
      // A place is a place in the track this connection was told of. The
      // group may be about to go on to another (the one before could not be
      // played, and the next is still being prepared): then the seek names a
      // track the group is not on, and is refused as any such seek is.
      case 'seek':
        // The spec's own rule for a place outside the track: the command is ignored.
        if (positionMs < 0 || positionMs > offer.seek_max_ms) { return; }
        commands.seek({ group, positionMs, item: shownItem(g).id });
        return;
      case 'seek_relative':
        // No further than a track can be long. Where this one ends, the seek itself stops it.
        commands.seek({ group, positionMs: clamp(msOfFrames(frameNow(g)) + offsetMs, 0, MAX_DURATION_MS), item: shownItem(g).id });
        return;
      default:
        // (Offered to nobody: 'switch'.)
    }
  }

  // ── what the main server may ask ─────────────────────────────────────────

  function groupOf(params) {
    const g = (typeof params.group === 'string' ? groups.get(params.group) : undefined) ?? fail('no such group', 'not-found');
    // A command acts on the group as it is now. What its scheduler has to
    // say of the last moments (a track has ended, the next has begun) is said
    // first: it would otherwise come at the next tick, and "next" pressed in
    // between would start the track that has just begun again.
    if (g.state === 'playing') { g.scheduler.catchUp(); }
    return g;
  }
  function speakerOf(params) {
    const entry = typeof params.speaker === 'string' ? known.get(params.speaker) : undefined;
    return entry ?? fail('no such speaker', 'not-found');
  }
  function nameOf(value) {
    if (typeof value !== 'string' || value.trim() === '' || bytes(value) > MAX_NAME_BYTES || hasControl(value)) { fail(`a group's name is plain text of at most ${MAX_NAME_BYTES} bytes`); }
    return value;
  }
  function userOf(value, what) {
    if (typeof value !== 'string' || value === '' || bytes(value) > MAX_USER_BYTES) { fail(`${what} is the name of an account`); }
    return value;
  }
  /** A position in a track: a number of milliseconds, no further in than the longest track there can be. */
  function positionOf(value) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_DURATION_MS) { fail('positionMs is a number of milliseconds'); }
    return value;
  }
  /** A position in a track as a frame, kept inside the track where its length is known. (A length of nothing is one that is not known.) */
  function frameIn(item, positionMs) {
    const ms = item.durationMs > 0 ? Math.min(positionMs, item.durationMs) : positionMs;
    return framesOfMs(ms);
  }
  const volumeOf = (value) => (Number.isFinite(value) && value >= 0 && value <= 100 ? Math.round(value) : fail('volume is a number from 0 to 100'));

  const commands = {
    'state.get': () => ({ rev, state: snapshot() }),

    'group.create': (params) => {
      const owner = userOf(params.owner, 'owner');
      const name = nameOf(params.name);
      // `max`: the most groups this owner may have made, when whoever asks
      // sets one. How many that is is not the engine's to say, but the count
      // is made here: nothing comes in between it and the making, so sixty
      // requests at once are still counted one after the other.
      if (params.max !== undefined && params.max !== null) {
        if (!Number.isInteger(params.max) || params.max < 0) { fail('max is a number of groups'); }
        const made = [...groups.values()].filter((g) => g.kind === 'user' && g.owner === owner).length;
        if (made >= params.max) { fail(`an account makes at most ${params.max} groups`, 'conflict'); }
      }
      if (countOf('user') >= MAX_GROUPS) { fail(`there are ${MAX_GROUPS} groups already`, 'conflict'); }
      const g = newGroup({ name, owner, kind: 'user' });
      changed();
      return { group: g.id };
    },
    // Each account has one group that is simply there, made the first time it is asked for.
    'group.default': (params) => {
      const user = userOf(params.user, 'user');
      const existing = [...groups.values()].find((g) => g.kind === 'default' && g.owner === user);
      if (existing !== undefined) { return { group: existing.id, created: false }; }
      // (Not counted with the groups made by hand: nobody can use those up and leave an account without this one.)
      if (countOf('default') >= MAX_DEFAULT_GROUPS) { fail(`there are ${MAX_DEFAULT_GROUPS} default groups already`, 'conflict'); }
      const plain = [...user].filter((ch) => !hasControl(ch)).join('').trim();
      const g = newGroup({ name: cutToBytes(plain, MAX_NAME_BYTES) || 'Music', owner: user, kind: 'default' });
      changed();
      return { group: g.id, created: true };
    },
    'group.rename': (params) => {
      const g = groupOf(params);
      g.name = nameOf(params.name);
      for (const seat of seatsIn(g)) { tell(seat); }
      changed();
      return {};
    },
    'group.delete': (params) => {
      const g = groupOf(params);
      // Its speakers first, each told once where it is now; then what it was playing.
      const members = [...known.values()].filter((entry) => entry.group === g.id);
      for (const entry of members) { entry.group = null; }
      for (const seat of seatsIn(g)) { place(seat, null); }
      for (const entry of members) { forgetIfIdle(entry); }
      if (g.state === 'playing') { halt(g, 'stopped', 'stop'); }
      closePlay(g, 'stopped');
      groups.delete(g.id);
      changed();
      return {};
    },
    // Who belongs to a group. A speaker belongs to one group at most, so adding it here takes it out of where it was.
    'group.speakers': (params) => {
      const g = groupOf(params);
      const list = (value, what) => {
        if (value === undefined) { return []; }
        if (!Array.isArray(value) || value.some((id) => typeof id !== 'string')) { fail(`${what} is a list of speaker ids`); }
        return value;
      };
      const add = list(params.add, 'add').map((id) => known.get(id) ?? fail('no such speaker', 'not-found'));
      const out = new Set(list(params.remove, 'remove'));
      for (const entry of [...known.values()].filter((speaker) => out.has(speaker.id) && speaker.group === g.id)) { assign(entry, null); }
      // And whoever still sits here under one of those ids, whatever is remembered of it.
      for (const seat of seatsIn(g)) { if (out.has(seat.connection.clientId)) { place(seat, null); } }
      for (const entry of add) { assign(entry, g); }
      changed();
      return { speakers: membersOf(g) };
    },

    'queue.get': (params) => {
      const g = groupOf(params);
      const from = Number.isInteger(params.from) && params.from >= 0 ? params.from : 0;
      const limit = Number.isInteger(params.limit) && params.limit >= 1 ? Math.min(params.limit, MAX_QUEUE_PAGE) : MAX_QUEUE_PAGE;
      return {
        rev: g.queueRev, size: g.queue.size, from, current: g.queue.current, repeat: g.queue.repeat, shuffle: g.queue.shuffle,
        items: g.queue.list().slice(from, from + limit).map(publicItem),
      };
    },
    'queue.add': (params) => {
      const g = groupOf(params);
      // Asked to play them as well: said now if that cannot be done, before
      // anything is queued. (It used to queue them and then refuse, and a
      // client that tried again had them twice.)
      if (params.play === true) { mayBegin(g); }
      // `start`: play the first of them if nothing was queued, which is what
      // a browser's own player does with a track put into an empty list. It
      // is decided here, where the queue is, and not by the page that asks:
      // two pages that queue at the same moment do not start over each
      // other. A group that cannot begin right now is not refused its
      // tracks: they are queued, and it stays silent.
      const starts = params.play !== true && params.start === true && g.queue.size === 0 && cannotBegin(g) === null;
      // While it plays, a shuffled track lands after what the scheduler has
      // taken already: before it, the audio would have to be prepared again.
      const after = g.state === 'playing' ? g.scheduler.committed().at(-1) ?? null : null;
      const ids = asked(() => g.queue.add(params.items, { at: params.at ?? null, after }));
      if (params.play === true || starts) {
        g.queueRev += 1;
        changed();
        begin(g, g.queue.get(ids[0]), 0);
      } else {
        afterEdit(g);
      }
      return { ids };
    },
    'queue.remove': (params) => {
      const g = groupOf(params);
      const { removed, currentRemoved, ended } = g.queue.remove(params.ids);
      if (removed === 0) { return { removed }; }
      if (!currentRemoved) {
        afterEdit(g);
        return { removed };
      }
      // The track it was on is gone: what followed it is next, as if it had been skipped.
      g.queueRev += 1;
      const item = currentItem(g);
      if (g.state !== 'playing') {
        rest(g, item, 'skipped');
      } else if (ended || item === null) {
        halt(g, 'stopped', 'skip');
      } else {
        jump(g, item, 0, 'skip');
      }
      return { removed };
    },
    'queue.move': (params) => {
      const g = groupOf(params);
      if (!asked(() => g.queue.move(params.id, params.to))) { fail('no such track in the queue', 'not-found'); }
      afterEdit(g);
      return {};
    },
    'queue.clear': (params) => {
      const g = groupOf(params);
      if (g.state === 'playing') { halt(g, 'stopped', 'stop'); }
      g.queue.clear();
      g.queueRev += 1;
      rest(g, null);
      return {};
    },
    // Play this track of the queue, now.
    'queue.play': (params) => {
      const g = groupOf(params);
      const item = g.queue.get(params.id) ?? fail('no such track in the queue', 'not-found');
      begin(g, item, 0);
      return {};
    },

    play: (params) => {
      const g = groupOf(params);
      const item = currentItem(g) ?? fail('the queue is empty', 'conflict');
      if (params.positionMs !== undefined) {
        const frame = frameIn(item, positionOf(params.positionMs));
        if (g.state === 'playing') { jump(g, item, frame, 'seek'); } else { begin(g, item, frame); }
      } else if (g.state !== 'playing') {
        begin(g, item, g.state === 'paused' ? g.frame : 0);
      }
      return {};
    },
    pause: (params) => {
      const g = groupOf(params);
      if (g.state === 'playing') { halt(g, 'paused', 'pause'); }
      return {};
    },
    stop: (params) => {
      const g = groupOf(params);
      if (g.state === 'playing') { halt(g, 'stopped', 'stop'); } else if (g.state === 'paused') { rest(g, null); }
      return {};
    },
    seek: (params) => {
      const g = groupOf(params);
      const item = currentItem(g) ?? fail('the queue is empty', 'conflict');
      // A place is a place in a track. Whoever says which track they mean is
      // refused when the group has gone on to another: a seek that was on its
      // way while a track ended would land in the next one, at a place nobody
      // asked for there. (A seek key that was held down ran through a queue
      // that way, a track to a request.)
      if (params.item !== undefined && params.item !== item.id) { fail('the group is on another track by now', 'conflict'); }
      const frame = frameIn(item, positionOf(params.positionMs));
      if (g.state === 'playing') {
        jump(g, item, frame, 'seek');
      } else {
        g.frame = frame;
        g.state = 'paused';
        changed();
      }
      return {};
    },
    next: (params) => {
      const g = groupOf(params);
      const item = currentItem(g) ?? fail('the queue is empty', 'conflict');
      const following = g.queue.after(item.id);
      if (following === null) {
        // The end of the queue: it stops, on its first track, as when it plays out.
        if (g.state === 'playing') { halt(g, 'stopped', 'skip'); }
        rest(g, g.queue.first(), 'skipped');
        return { ended: true };
      }
      if (g.state === 'playing') { jump(g, following, 0, 'skip'); } else { rest(g, following, 'skipped'); }
      return { ended: false };
    },
    previous: (params) => {
      const g = groupOf(params);
      const item = currentItem(g) ?? fail('the queue is empty', 'conflict');
      const target = msOfFrames(frameNow(g)) > PREVIOUS_RESTARTS_AFTER_MS ? item : (g.queue.before(item.id) ?? item);
      if (g.state === 'playing') {
        jump(g, target, 0, target === item ? 'seek' : 'skip');
      } else if (target === item) {
        g.frame = 0;
        changed();
      } else {
        rest(g, target, 'skipped');
      }
      return {};
    },
    repeat: (params) => {
      const g = groupOf(params);
      asked(() => g.queue.setRepeat(params.mode));
      afterEdit(g);
      return {};
    },
    shuffle: (params) => {
      const g = groupOf(params);
      asked(() => g.queue.setShuffle(params.on));
      afterEdit(g);
      return {};
    },

    'group.volume': (params) => {
      const g = groupOf(params);
      const target = volumeOf(params.volume);
      return { speakers: turnTo(settableIn(g), target) };
    },
    'speaker.volume': (params) => {
      const entry = speakerOf(params);
      const volume = volumeOf(params.volume);
      const sent = seatsOf(entry.id).filter((seat) => seat.connection.setVolume(volume)).length;
      return sent > 0 ? { sent } : fail(seatsOf(entry.id).length === 0 ? 'that speaker is not connected' : 'that speaker does not take a volume', 'conflict');
    },
    'speaker.mute': (params) => {
      const entry = speakerOf(params);
      if (typeof params.muted !== 'boolean') { fail('muted is true or false'); }
      const sent = seatsOf(entry.id).filter((seat) => seat.connection.setMute(params.muted)).length;
      return sent > 0 ? { sent } : fail(seatsOf(entry.id).length === 0 ? 'that speaker is not connected' : 'that speaker cannot be muted from here', 'conflict');
    },
    // Stop remembering a speaker that is not connected: it no longer belongs to its group.
    'speaker.forget': (params) => {
      const entry = speakerOf(params);
      if (seatsOf(entry.id).length > 0) { fail('that speaker is connected', 'conflict'); }
      known.delete(entry.id);
      changed();
      return {};
    },
  };

  // ── what the listener calls ──────────────────────────────────────────────

  const speakers = {
    /**
     * A client has said hello: which group is it in? Called before it is
     * told anything, so nothing is sent to it from here. `requested` is the
     * group its address named, if it named one; it gets that only when the
     * group is its own account's.
     */
    join(connection, requested = null) {
      const seat = { connection, group: null, away: false, solo: newGroupId() };
      seats.set(connection, seat);
      // Only a speaker belongs anywhere. Anything else sits alone and is not remembered.
      if (!connection.isPlayer) { return wireGroup(seat); }
      const id = connection.clientId;
      const before = known.get(id);
      let target = null;
      if (requested !== null && groups.get(requested)?.owner === connection.user) {
        target = groups.get(requested);
      } else {
        if (requested !== null) { log('info', `a speaker of ${connection.user} asked for a group that is not one of that account's; the request is ignored`); }
        if (before !== undefined && before.user === connection.user && before.group !== null) { target = groups.get(before.group) ?? null; }
      }
      known.set(id, { id, user: connection.user, name: connection.name, group: target === null ? null : target.id, lastSeen: wallClock() });
      seat.group = target;
      // A speaker belongs to one group. Its other connections (a second tab
      // of one browser has the same key) go where this one goes, except one
      // that is sitting out, which stays out.
      for (const other of seatsOf(id)) {
        if (other === seat || other.group === target || other.away) { continue; }
        // One that is in use by something else stays out of a group's playback, here as everywhere: it joins at the next start.
        if (target !== null && inUse(other.connection)) { place(other, null, { away: true }); } else { place(other, target); }
      }
      changed();
      return wireGroup(seat);
    },
    /** It has been told its group. If that group is playing, it is in. */
    activated(connection) {
      // And it is owed what a client with the controller or the metadata role is told, wherever it sits.
      briefSoon();
      const seat = seats.get(connection);
      if (seat === undefined || seat.group === null) { return; }
      tell(seat);
      seat.group.scheduler?.add(connection);
      watchListeners(seat.group);
    },
    /** A client/state has been applied: it may be ready now, or in use by something else, or renamed. */
    changed(connection) {
      const seat = seats.get(connection);
      if (seat === undefined) { return; }
      const entry = connection.isPlayer ? known.get(connection.clientId) : undefined;
      const renamed = entry !== undefined && entry.name !== connection.name;
      if (renamed) { entry.name = connection.name; }
      if (seat.group !== null && !connection.available) {
        stepOut(seat);
      } else if (seat.group !== null) {
        seat.group.scheduler?.changed(connection);
        watchListeners(seat.group);   // it may be the first that can hear the group again
      } else {
        tell(seat);   // the group it sits alone in carries its name
      }
      changed({ save: renamed });
    },
    /** client/leave: out of its group's playback, as if it had become unavailable, but free. */
    left(connection) {
      const seat = seats.get(connection);
      if (seat === undefined || seat.group === null) { return; }
      stepOut(seat);
      changed({ save: false });
    },
    /**
     * A controller's command (client/command). The connection has let it
     * through because the state it was last sent offered the command. That
     * can be a moment old: the queue may have been emptied since, the
     * connection taken out of the group, the track changed. So it is asked
     * again of how things stand now, and a command that is not offered now
     * is dropped, as the spec has it. One the group refuses is dropped too:
     * there is nobody to tell.
     */
    command(connection, asked) {
      const seat = seats.get(connection);
      if (seat === undefined) { return; }
      const offer = controllerObject(controllerFor(seat));
      if (!offer.supported_commands.includes(asked.command)) {
        log('debug', `a ${asked.command} from a client of ${connection.user} is not offered to it any more; dropped`);
        return;
      }
      try {
        obey(seat, asked, offer);
      } catch (err) {
        if (err?.refused !== true) { throw err; }
        log('debug', `a ${asked.command} from a client of ${connection.user} was refused: ${err.message}`);
      }
    },
    /** Its connection has closed. */
    gone(connection) {
      const seat = seats.get(connection);
      if (seat === undefined) { return; }
      seats.delete(connection);
      if (seat.group !== null) {
        seat.group.scheduler?.remove(connection);
        watchListeners(seat.group);
      }
      const entry = connection.isPlayer ? known.get(connection.clientId) : undefined;
      if (entry !== undefined) {
        entry.lastSeen = wallClock();
        forgetIfIdle(entry);
        forgetBeyondLimits(entry.user);
      }
      changed({ save: entry !== undefined });
    },
  };

  // ── the state, as it is shown ────────────────────────────────────────────

  function publicGroup(g) {
    const where = g.scheduler === null ? null : g.scheduler.position();
    const item = where === null ? currentItem(g) : where.item;
    // The mean of the speakers `group.volume` moves: what it is set to is what it then shows.
    const volumes = settableIn(g).map((seat) => seat.connection.player().state.volume);
    return {
      id: g.id,
      name: g.name,
      owner: g.owner,
      kind: g.kind,
      state: g.state,
      current: item === null ? null : publicItem(item),
      positionMs: msOfFrames(where === null ? g.frame : where.frame),
      repeat: g.queue.repeat,
      shuffle: g.queue.shuffle,
      queue: { rev: g.queueRev, size: g.queue.size },
      speakers: membersOf(g),
      listening: seatsIn(g).length,
      volume: volumes.length === 0 ? null : Math.round(volumes.reduce((sum, volume) => sum + volume, 0) / volumes.length),
      error: g.error,
    };
  }

  function publicSpeaker(entry) {
    const mine = seatsOf(entry.id);
    const seat = mine[mine.length - 1] ?? null;   // its newest connection speaks for it
    const state = seat?.connection.player()?.state ?? null;
    return {
      id: entry.id,
      name: entry.name,
      user: entry.user,
      group: entry.group,
      connected: mine.length > 0,
      // Belongs to its group but sits out: in use by something else, or it asked to leave.
      away: seat !== null && seat.away,
      playing: mine.some((s) => s.connection.streaming),
      volume: state?.volume ?? null,
      muted: state?.muted ?? null,
      settable: state === null ? [] : state.commands.filter((command) => command === 'volume' || command === 'mute'),
    };
  }

  /** `at` is this machine's wall clock when the snapshot was taken: a playing group's positionMs moves on from there. */
  function snapshot() {
    return {
      at: wallClock(),
      groups: [...groups.values()].map(publicGroup),
      speakers: [...known.values()].map(publicSpeaker),
    };
  }

  /**
   * The engine is stopping: pause what plays, which writes down where it was
   * and tells its speakers their stream is over, and say of every play that
   * is open that it ends here. An engine that had nothing playing has nothing
   * new to write, and writes nothing.
   */
  function stopAll() {
    for (const g of groups.values()) {
      if (g.grace !== null) { abandon(g); } else if (g.state === 'playing') { halt(g, 'paused', 'pause'); }
      closePlay(g, 'stopped');
    }
    stopped = true;
    watchCheckpoints();
    timers.clearTimeout(stateTimer);
    stateTimer = null;
    timers.clearTimeout(again);
    again = null;
  }

  load();

  return {
    speakers,
    commands,
    snapshot,
    get rev() { return rev; },
    playing: () => playingCount() > 0,
    stopAll,
  };
}
