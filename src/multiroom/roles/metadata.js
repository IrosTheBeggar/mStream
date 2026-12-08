// The metadata role, version 1: a client that shows what its group plays.
//
// One object, `metadata` in server/state: the track's title, artist and
// album, and where in the track playback is. The role has no support object
// in client/hello and nothing in client/state or client/command: a client
// that lists it has it, and only listens.
//
// WHERE PLAYBACK IS, is said as a place at a time: "at server time T the
// track was at P, and it moves on at this speed". The client works out the
// rest by its own clock, so nothing has to be sent while a track plays.
//
// A STATE STAMPED IN THE FUTURE is not shown yet: the client holds it, and
// shows it when its time comes. That is how the next track's title appears at
// the moment its first note is heard, and not when the server took it from
// the queue. The client holds ONE such state. A second one replaces it, and a
// state that holds from now takes its place too. createFollower() below keeps
// count of what a client holds, and works out what it has to be sent.
//
// A CLIENT'S CLOCK IS AN ESTIMATE of the server's, and may run a little
// behind it. A state stamped "now" can look to such a client as if its time
// had not quite come: it holds it for that moment, and a state for later that
// arrives right behind replaces it, unseen. Two things here keep that from
// happening. A state that rests is stamped a moment in the past (where a
// track rests does not depend on when). And a state for later is not sent
// while the playing state before it is younger than that moment.
//
// Not sent, though the spec has fields for them: the album artist, the year
// and the track number (a queue item does not hold them), and an address for
// the artwork (the engine does not know the server's, and the picture needs a
// login).

export const ROLE = 'metadata@v1';
// Neither a support object in client/hello nor an object in client/state.
export const SUPPORT_KEY = null;
export const STATE_KEY = null;
// The role's object in server/state.
export const KEY = 'metadata';

// The spec's limit on a title, an artist and an album, in bytes of UTF-8.
export const MAX_TEXT_BYTES = 255;
// A state is not sent longer than this before the time it is stamped with.
export const MAX_AHEAD_US = 20_000_000;
// How far a client's idea of the server's clock is allowed to be behind it
// (see the top of this file): far more than a client that plays in time can
// be out. A state that rests is stamped this far in the past, and a state for
// later waits until the playing state before it is this old.
export const SETTLE_US = 50_000;
const NORMAL_SPEED = 1000;

const bytes = (text) => Buffer.byteLength(text, 'utf8');
// The ASCII control characters: tab, line feed, carriage return and their kin, and DEL.
const isControl = (code) => code < 0x20 || code === 0x7f;

/**
 * What a tag holds as the spec's plain text of at most 255 bytes, or null
 * when nothing is left of it. A tag is whatever was in the file: line breaks
 * and the other ASCII control characters become one space each run, half a
 * surrogate pair becomes the replacement character, and a text that is too
 * long is cut between two characters.
 */
export function plainText(value) {
  if (typeof value !== 'string') { return null; }
  const whole = typeof value.toWellFormed === 'function' ? value.toWellFormed() : value;
  let clean = '';
  let gap = false;
  for (const ch of whole) {
    if (isControl(ch.codePointAt(0))) {
      gap = true;
      continue;
    }
    // (A space this puts at the very start is taken off with the rest, below.)
    if (gap) { clean += ' '; }
    gap = false;
    clean += ch;
  }
  let out = '';
  let size = 0;
  for (const ch of clean.trim()) {
    const more = bytes(ch);
    if (size + more > MAX_TEXT_BYTES) { break; }
    out += ch;
    size += more;
  }
  out = out.trimEnd();
  return out === '' ? null : out;
}

/**
 * One metadata object of server/state, from
 *   track         { title, artist, album, durationMs } as a queue item has
 *                 them, or null when nothing is on: then the object says only
 *                 that, and a client clears what it showed
 *   positionMs    where in the track playback is at `timestampUs`
 *   playing       true: it moves on from there at the speed it plays at.
 *                 false: it rests there
 *   timestampUs   the server time all of this holds from
 */
export function stateObject({ track, positionMs = 0, playing = false, timestampUs }) {
  if (!Number.isSafeInteger(timestampUs)) { throw new TypeError('metadata state: timestampUs is a whole number of microseconds'); }
  const object = { timestamp: timestampUs };
  if (track === null) { return object; }
  if (!Number.isFinite(positionMs)) { throw new TypeError('metadata state: positionMs is a number of milliseconds'); }
  for (const key of ['title', 'artist', 'album']) {
    const text = plainText(track[key]);
    if (text !== null) { object[key] = text; }
  }
  object.progress = {
    track_progress: Math.max(0, Math.round(positionMs)),
    // 0 is the spec's word for a length that is not known.
    track_duration: Number.isFinite(track.durationMs) && track.durationMs > 0 ? Math.round(track.durationMs) : 0,
    playback_speed: playing === true ? NORMAL_SPEED : 0,
  };
  return object;
}

/**
 * What one client holds of the metadata it was sent, and with that, what it
 * has to be sent next.
 *
 * update({ now, later }, nowUs) is told what holds at this moment and what
 * will, and returns the metadata objects to send, in order: none, one or
 * two.
 *
 *   now     the state that holds now, as stateObject() takes it. One that is
 *           playing carries the `timestampUs` its place was measured at,
 *           which has passed. One that rests carries none: it is stamped
 *           here, a moment before `nowUs` (SETTLE_US)
 *   later   the state that will hold from a `timestampUs` still to come, or
 *           null when nothing is known to follow
 *
 * The rules it keeps. The first five are the spec's:
 *   - the first thing a client is sent holds from now or before, so that it
 *     is up to date before it is given anything to hold for later
 *   - a state that holds from now makes the client let go of the one it held
 *     for later, so that one is sent again after it if it still stands
 *   - one state for later at a time: the next is sent only when the one
 *     before it has taken effect. (It is what is asked for by then: `later`
 *     is what follows `now`.)
 *   - what was announced and no longer follows is taken back by sending the
 *     state that holds now once more
 *   - nothing is sent more than 20 s before its time. (Nothing asks for that
 *     today: the scheduler puts a track on the timeline five seconds before
 *     it begins, and a start a few seconds ahead. Were that to change,
 *     someone has to call update() again when the time has come nearer.)
 *   - and this server's own: a state for later is not sent while the playing
 *     state before it is younger than SETTLE_US. Whoever calls has to call
 *     again when it is older, or the state for later is said only when its
 *     own time has come (groups.js does call again).
 *
 * Nothing is sent that the client already holds, so update() can be called
 * as often as anything may have changed. And nothing is counted as sent that
 * was not handed back: a state that cannot be made into an object is thrown
 * back with the count as it was.
 */
export function createFollower() {
  let current = null;   // what the client shows, as keyOf() spells it; null until it has been sent anything
  let pending = null;   // what it holds for later: { key, timestampUs }

  // Two states are the same when a client would be sent the same object for
  // them. Where a state rests, the moment it is stamped with says nothing.
  const keyOf = (state) => JSON.stringify(stateObject({ ...state, timestampUs: state.playing === true ? state.timestampUs : 0 }));

  function update({ now, later = null }, nowUs) {
    if (!Number.isSafeInteger(nowUs)) { throw new TypeError('metadata: nowUs is a whole number of microseconds'); }
    if (now.playing === true && !(now.timestampUs <= nowUs)) { throw new TypeError('metadata: the state that holds now begins in the future'); }
    if (later !== null && !(later.timestampUs > nowUs)) { throw new TypeError('metadata: the state that is to follow has begun already'); }
    // Worked out on copies of the count, which is changed only at the end.
    let showing = current;
    let held = pending;
    const out = [];
    // What it was holding for later has taken effect by itself.
    if (held !== null && held.timestampUs <= nowUs) {
      showing = held.key;
      held = null;
    }
    const nowKey = keyOf(now);
    const sayNow = () => {
      out.push(stateObject({ ...now, timestampUs: now.playing === true ? now.timestampUs : Math.max(0, nowUs - SETTLE_US) }));
      showing = nowKey;
      held = null;   // the client lets go of what it held for later
    };
    if (nowKey !== showing) { sayNow(); }
    const laterKey = later === null ? null : keyOf(later);
    if (held === null || held.key !== laterKey) {
      // What follows can be announced when there is something to follow, its
      // time is near enough, and the state before it has had the time to take
      // effect at a client whose clock runs a little behind.
      const settled = now.playing !== true || nowUs - now.timestampUs >= SETTLE_US;
      if (later !== null && later.timestampUs - nowUs <= MAX_AHEAD_US && settled) {
        out.push(stateObject(later));
        held = { key: laterKey, timestampUs: later.timestampUs };
      } else if (held !== null) {
        // What was announced no longer follows, and nothing can be announced in its place yet: it is taken back.
        sayNow();
      }
    }
    current = showing;
    pending = held;
    return out;
  }

  return {
    update,
    /** Has this client been sent anything yet? */
    get told() { return current !== null; },
  };
}
