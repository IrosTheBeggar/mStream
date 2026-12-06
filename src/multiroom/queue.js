// A group's queue: the tracks it will play, the one it is on, and the order
// they come in (docs/multiroom-plan.md, sections 4.3 and 4.6).
//
// Nothing here plays anything and nothing here knows about time. It answers
// two questions for the group: "what is in the queue" and "what comes after
// this track", under repeat and shuffle.
//
// Items have ids, because several remotes edit one queue at once and an index
// is out of date the moment someone else removes a track. An item is what the
// main server resolved before it handed the track over (the playback process
// never opens the database):
//
//   { id, file, path, title, artist, album, durationMs, art, by }
//     id     given here, stable for as long as the item is in the queue
//     file   where the track is on disk: for ffmpeg, never shown to a client
//     path   its library path, which is what clients see
//     by     the account that queued it (who the play count goes to)
//
// There are two orders. `items` is the queue as it is listed. The play order
// is the same thing unless shuffle is on; then it is `order`, a permutation
// kept beside the list, so that turning shuffle off gives the list back and a
// restart does not reshuffle a queue that is half played.

import crypto from 'node:crypto';
import path from 'node:path';

export const REPEAT_MODES = Object.freeze(['off', 'one', 'all']);
// More tracks than anyone queues by hand; a bound on what one request can
// make the engine hold and save.
export const MAX_ITEMS = 10000;
// What an item may hold: a file and a library path of so many bytes, and a
// title, an artist, an album, an art file and an account's name of so many.
// (Whoever makes items cuts to these: src/api/multiroom-items.js.)
export const MAX_PATH_BYTES = 4096;
export const MAX_TEXT_BYTES = 512;
// Twelve hours: longer than any track, and well inside what the timeline's
// arithmetic holds exactly.
export const MAX_DURATION_MS = 12 * 3600 * 1000;

const bytes = (text) => Buffer.byteLength(text, 'utf8');

/**
 * What the queue refuses of a request: a RangeError that says it is a refusal.
 * (The engine can throw a RangeError of its own making, an array too long, a
 * stack too deep. That one is a mistake, and whoever turns refusals into
 * answers has to be able to tell the two apart.) `reason` is for a refusal
 * that is not "the request makes no sense": groups.js passes it on.
 */
function no(message, reason = undefined) {
  const err = new RangeError(message);
  err.refusal = true;
  if (reason !== undefined) { err.reason = reason; }
  return err;
}

function text(value, name, max, { required = false } = {}) {
  if (value === undefined || value === null) {
    if (required) { throw no(`a queue item needs ${name}`); }
    return null;
  }
  if (typeof value !== 'string' || (required && value === '') || bytes(value) > max) {
    throw no(`a queue item's ${name} is text of at most ${max} bytes`);
  }
  return value;
}

/** One item as the queue keeps it, from what a request or a saved file holds. Throws RangeError for what is not one. */
export function cleanItem(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) { throw no('a queue item is an object'); }
  let durationMs = null;
  if (raw.durationMs !== undefined && raw.durationMs !== null) {
    if (typeof raw.durationMs !== 'number' || !Number.isFinite(raw.durationMs) || raw.durationMs < 0 || raw.durationMs > MAX_DURATION_MS) {
      throw no('a queue item\'s durationMs is a number of milliseconds');
    }
    durationMs = Math.round(raw.durationMs);
  }
  // The file goes to ffmpeg as an argument. An absolute path cannot be read
  // as an option or as one of ffmpeg's protocols, whatever the track is called.
  const file = text(raw.file, 'file', MAX_PATH_BYTES, { required: true });
  if (!path.isAbsolute(file) || file.includes('\0')) { throw no('a queue item\'s file is an absolute path'); }
  return {
    file,
    path: text(raw.path, 'path', MAX_PATH_BYTES, { required: true }),
    title: text(raw.title, 'title', MAX_TEXT_BYTES),
    artist: text(raw.artist, 'artist', MAX_TEXT_BYTES),
    album: text(raw.album, 'album', MAX_TEXT_BYTES),
    durationMs,
    art: text(raw.art, 'art', MAX_TEXT_BYTES),
    by: text(raw.by, 'by', MAX_TEXT_BYTES),
  };
}

const defaultId = () => crypto.randomBytes(6).toString('base64url');

/**
 * A queue, new or from what toJSON() saved. A saved queue that does not hold
 * together (an item that is not one, a current track that is not in it, an
 * order that is not a permutation) is repaired, not refused: a lost shuffle
 * order is nothing next to a lost queue.
 *
 *   random   () → [0, 1), for shuffling
 *   newId    () → an id for a new item
 */
export function createQueue({ items: savedItems = [], current: savedCurrent = null, repeat: savedRepeat = 'off', shuffle: savedShuffle = false, order: savedOrder = null } = {}, { random = Math.random, newId = defaultId } = {}) {
  let items = [];
  const ids = new Set();
  for (const raw of Array.isArray(savedItems) ? savedItems.slice(0, MAX_ITEMS) : []) {
    try {
      const item = cleanItem(raw);
      const id = typeof raw.id === 'string' && raw.id !== '' && raw.id.length <= 64 && !ids.has(raw.id) ? raw.id : null;
      if (id === null) { continue; }
      ids.add(id);
      items.push({ id, ...item });
    } catch (_err) {
      // not an item: left out, and the rest of the queue is kept
    }
  }
  let current = ids.has(savedCurrent) ? savedCurrent : (items[0]?.id ?? null);
  let repeat = REPEAT_MODES.includes(savedRepeat) ? savedRepeat : 'off';
  let shuffle = savedShuffle === true;
  let order = null;   // the play order as ids, while shuffle is on

  const isPermutation = (list) => Array.isArray(list) && list.length === items.length && new Set(list).size === list.length && list.every((id) => ids.has(id));

  function shuffled(list) {
    const out = [...list];
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  }
  /** A new play order: the current track first, so that turning shuffle on does not jump. */
  function reshuffle() {
    const rest = shuffled(items.map((item) => item.id).filter((id) => id !== current));
    order = current === null ? rest : [current, ...rest];
  }
  if (shuffle) {
    if (isPermutation(savedOrder)) { order = [...savedOrder]; } else { reshuffle(); }
  }

  const playOrder = () => (shuffle ? order : items.map((item) => item.id));
  const byId = (id) => items.find((item) => item.id === id) ?? null;

  /**
   * Put tracks in the queue. `at`: an index in the list, 'next' for right
   * after the current track, or nothing for the end. Returns the new ids, in
   * the order given. All of them go in or none does.
   *   after   with shuffle on, a track that is not put 'next' lands somewhere
   *           after the current one in the play order; with this id, also
   *           after that track (the last one a player has already taken)
   */
  function add(raws, { at = null, after = null } = {}) {
    if (!Array.isArray(raws) || raws.length === 0) { throw no('nothing to add'); }
    // (Not a request that makes no sense, one that cannot be met now.)
    if (items.length + raws.length > MAX_ITEMS) { throw no(`a queue holds at most ${MAX_ITEMS} tracks`, 'conflict'); }
    if (at !== null && at !== 'next' && (!Number.isInteger(at) || at < 0 || at > items.length)) { throw no('at is an index in the queue, or "next"'); }
    // Every item is checked, and has its id, before the queue changes.
    const batch = new Set();
    const fresh = raws.map((raw) => {
      const item = cleanItem(raw);
      let id = newId();
      while (ids.has(id) || batch.has(id)) { id = newId(); }
      batch.add(id);
      return { id, ...item };
    });
    let index = items.length;
    if (at === 'next') {
      index = current === null ? 0 : items.findIndex((item) => item.id === current) + 1;
    } else if (at !== null) {
      index = at;
    }
    items.splice(index, 0, ...fresh);
    for (const item of fresh) { ids.add(item.id); }
    if (current === null) {
      // The first tracks of an empty queue: the first of them is the current
      // one, and with shuffle on the play order begins with it, as it does
      // when shuffle is turned on. Anywhere else in the order, the tracks
      // before it would never be reached.
      current = fresh[0].id;
      if (shuffle) { reshuffle(); }
    } else if (shuffle && at === 'next') {
      // "Next" means next in the play order too.
      order.splice(order.indexOf(current) + 1, 0, ...fresh.map((item) => item.id));
    } else if (shuffle) {
      const from = Math.max(order.indexOf(current), order.indexOf(after)) + 1;
      for (const item of fresh) { order.splice(from + Math.floor(random() * (order.length - from + 1)), 0, item.id); }
    }
    return fresh.map((item) => item.id);
  }

  /**
   * Take tracks out. Ids that are not in the queue are ignored. Returns
   * { removed, currentRemoved, ended }. When the current track was among
   * them, the track that would have followed it is the current one now. When
   * nothing would have (it was the last, and repeat is off), `ended` is true
   * and the current track is the first of what is left, as after a queue that
   * has played to its end.
   */
  function remove(list) {
    const gone = new Set((Array.isArray(list) ? list : []).filter((id) => ids.has(id)));
    if (gone.size === 0) { return { removed: 0, currentRemoved: false, ended: false }; }
    const currentRemoved = gone.has(current);
    let ended = false;
    if (currentRemoved) {
      const sequence = playOrder();
      const survivors = sequence.filter((id) => !gone.has(id));
      const next = sequence.slice(sequence.indexOf(current) + 1).find((id) => !gone.has(id));
      ended = next === undefined && (repeat === 'off' || survivors.length === 0);
      current = next ?? survivors[0] ?? null;
    }
    items = items.filter((item) => !gone.has(item.id));
    for (const id of gone) { ids.delete(id); }
    if (shuffle) { order = order.filter((id) => !gone.has(id)); }
    return { removed: gone.size, currentRemoved, ended };
  }

  /** Move one track to index `to` of the list, counted after it has been taken out. False when it is not in the queue. */
  function move(id, to) {
    const from = items.findIndex((item) => item.id === id);
    if (from < 0) { return false; }
    if (!Number.isInteger(to) || to < 0 || to >= items.length) { throw no('to is an index in the queue'); }
    const [item] = items.splice(from, 1);
    items.splice(to, 0, item);
    return true;
  }

  function clear() {
    items = [];
    ids.clear();
    current = null;
    if (shuffle) { order = []; }
  }

  /** Make a track the current one. False when it is not in the queue. */
  function select(id) {
    if (!ids.has(id)) { return false; }
    current = id;
    return true;
  }

  /**
   * The track that plays after `id`, or null when nothing does.
   *   auto   true when `id` ran to its end by itself: repeat-one then plays it
   *          again. A listener who presses "next" wants the next track, also
   *          with repeat-one on.
   * A track that is no longer in the queue has no successor of its own: what
   * follows it is the current track.
   */
  function after(id, { auto = false } = {}) {
    if (items.length === 0) { return null; }
    if (!ids.has(id)) { return byId(current); }
    if (auto && repeat === 'one') { return byId(id); }
    const sequence = playOrder();
    const at = sequence.indexOf(id);
    if (at + 1 < sequence.length) { return byId(sequence[at + 1]); }
    // The end of the queue. Repeat-one wraps for a listener's "next" as repeat-all does.
    return repeat === 'off' ? null : byId(sequence[0]);
  }

  /** The track before `id` in the play order, or null at its start (with repeat on, the last one). */
  function before(id) {
    if (items.length === 0 || !ids.has(id)) { return null; }
    const sequence = playOrder();
    const at = sequence.indexOf(id);
    if (at > 0) { return byId(sequence[at - 1]); }
    return repeat === 'off' ? null : byId(sequence[sequence.length - 1]);
  }

  function setRepeat(mode) {
    if (!REPEAT_MODES.includes(mode)) { throw no('repeat is "off", "one" or "all"'); }
    repeat = mode;
  }

  function setShuffle(on) {
    if (typeof on !== 'boolean') { throw no('shuffle is true or false'); }
    if (on === shuffle) { return; }
    shuffle = on;
    if (on) { reshuffle(); } else { order = null; }
  }

  return {
    add,
    remove,
    move,
    clear,
    select,
    after,
    before,
    setRepeat,
    setShuffle,
    has: (id) => ids.has(id),
    get: byId,
    first: () => byId(playOrder()[0] ?? null),
    list: () => items.map((item) => ({ ...item })),
    get size() { return items.length; },
    get current() { return current; },
    get repeat() { return repeat; },
    get shuffle() { return shuffle; },
    /** Everything about it but its tracks: which one it is on, the modes, and the play order while shuffle is on. */
    settings: () => ({ current, repeat, shuffle, order: shuffle ? [...order] : null }),
    /** What a restart needs to get this queue back: its tracks, and its settings(). */
    toJSON: () => ({ items: items.map((item) => ({ ...item })), current, repeat, shuffle, order: shuffle ? [...order] : null }),
  };
}
