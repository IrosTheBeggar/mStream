/**
 * src/multiroom/queue.js: a group's queue. Nothing in it plays anything, so
 * these tests need nothing but the module.
 *
 * What these pin:
 *
 *   - what an item must be: an object with a file and a path, the file an
 *     absolute path, every text within its limit, a duration that is one
 *   - adding: at the end, at an index, right after the current track; all of
 *     a batch or none of it; ids that stay with their items
 *   - removing: unknown ids are ignored; removing the current track makes the
 *     one that followed it current, and says when nothing followed
 *   - what plays after a track, by itself and when the listener asks, under
 *     each repeat mode, and what plays before it
 *   - shuffle: the current track stays where it is, every track plays once,
 *     turning it off gives the list back, and a track added while it is on
 *     lands somewhere after the current one
 *   - a saved queue comes back as it was, and one that does not hold together
 *     is repaired
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createQueue, cleanItem, REPEAT_MODES, MAX_ITEMS } from '../../src/multiroom/queue.js';

const file = (name) => path.resolve('/music', name);
const track = (name, extra = {}) => ({ file: file(`${name}.flac`), path: `Library/${name}.flac`, title: name, ...extra });

/** A queue of the named tracks whose ids are the names. */
function queueOf(names, options = {}) {
  let n = 0;
  const pending = [];
  const queue = createQueue(undefined, { newId: () => pending.shift() ?? `id${++n}`, ...options });
  if (names.length > 0) {
    pending.push(...names);
    queue.add(names.map((name) => track(name)));
  }
  return { queue, nameNext: (...ids) => pending.push(...ids) };
}
const ids = (queue) => queue.list().map((item) => item.id);

/** The order the tracks play in from the current one, following after() until it ends or comes round. */
function playOrder(queue, { auto = true, limit = 50 } = {}) {
  const out = [];
  let id = queue.current;
  while (id !== null && out.length < limit) {
    out.push(id);
    id = queue.after(id, { auto })?.id ?? null;
    if (id === out[0]) { break; }
  }
  return out;
}

describe('multiroom queue: what an item is', () => {
  test('a file and a path are required; the rest is optional and comes back as null', () => {
    assert.deepEqual(cleanItem({ file: file('a.flac'), path: 'Library/a.flac' }), {
      file: file('a.flac'), path: 'Library/a.flac', title: null, artist: null, album: null, durationMs: null, art: null, by: null,
    });
    const full = { file: file('a.flac'), path: 'Library/a.flac', title: 'A', artist: 'B', album: 'C', durationMs: 1234.4, art: 'abc.jpg', by: 'paul' };
    assert.deepEqual(cleanItem({ ...full, somethingElse: 1 }), { ...full, durationMs: 1234 }, 'what it does not know is left out, and a duration is whole milliseconds');
  });

  test('anything else is refused, with a RangeError that says what was wrong', () => {
    const ok = { file: file('a.flac'), path: 'Library/a.flac' };
    const bad = [
      [null, /is an object/], ['a.flac', /is an object/], [[ok], /is an object/],
      [{ path: 'x' }, /needs file/], [{ file: file('a') }, /needs path/],
      [{ ...ok, file: '' }, /file is text/], [{ ...ok, path: '' }, /path is text/],
      [{ ...ok, file: 5 }, /file is text/],
      [{ ...ok, title: 5 }, /title is text/], [{ ...ok, title: 'x'.repeat(513) }, /title is text of at most 512 bytes/],
      [{ ...ok, artist: {} }, /artist is text/], [{ ...ok, album: [] }, /album is text/], [{ ...ok, art: 1 }, /art is text/], [{ ...ok, by: true }, /by is text/],
      [{ ...ok, file: `${file('a')}${'x'.repeat(4096)}` }, /file is text of at most 4096 bytes/],
      [{ ...ok, durationMs: -1 }, /durationMs/], [{ ...ok, durationMs: '100' }, /durationMs/], [{ ...ok, durationMs: Infinity }, /durationMs/],
      [{ ...ok, durationMs: 13 * 3600 * 1000 }, /durationMs/],
    ];
    for (const [raw, why] of bad) {
      assert.throws(() => cleanItem(raw), (err) => err instanceof RangeError && why.test(err.message), JSON.stringify(raw)?.slice(0, 60));
    }
    // A title is counted in bytes, as it will be on the wire.
    assert.equal(cleanItem({ ...ok, title: 'é'.repeat(256) }).title.length, 256);
    assert.throws(() => cleanItem({ ...ok, title: 'é'.repeat(257) }), RangeError);
  });

  test('the file is an absolute path: nothing ffmpeg could take for an option or a protocol', () => {
    const ok = { path: 'Library/a.flac' };
    for (const bad of ['a.flac', 'music/a.flac', '-i', 'concat:a|b', 'http://example.com/a.flac', 'pipe:0', `${file('a.flac')}\0.png`]) {
      assert.throws(() => cleanItem({ ...ok, file: bad }), /file is an absolute path/, bad);
    }
    assert.equal(cleanItem({ ...ok, file: file('-i') }).file, file('-i'), 'an odd name is fine once its path is absolute');
  });
});

describe('multiroom queue: adding, removing, moving', () => {
  test('tracks go on the end, and the first one added becomes the current track', () => {
    const { queue, nameNext } = queueOf([]);
    assert.equal(queue.current, null);
    assert.equal(queue.size, 0);
    assert.equal(queue.first(), null);
    nameNext('a', 'b');
    assert.deepEqual(queue.add([track('a'), track('b')]), ['a', 'b']);
    assert.equal(queue.current, 'a');
    nameNext('c');
    queue.add([track('c')]);
    assert.deepEqual(ids(queue), ['a', 'b', 'c']);
    assert.equal(queue.current, 'a', 'adding does not move the current track');
    assert.equal(queue.size, 3);
    assert.deepEqual(queue.get('b'), { id: 'b', ...cleanItem(track('b')) });
    assert.equal(queue.get('nope'), null);
    assert.equal(queue.has('c'), true);
    assert.equal(queue.first().id, 'a');
  });

  test('at an index, and right after the current track', () => {
    const { queue, nameNext } = queueOf(['a', 'b', 'c']);
    queue.select('b');
    nameNext('x', 'y');
    queue.add([track('x'), track('y')], { at: 'next' });
    assert.deepEqual(ids(queue), ['a', 'b', 'x', 'y', 'c']);
    nameNext('first');
    queue.add([track('first')], { at: 0 });
    nameNext('last');
    queue.add([track('last')], { at: 6 });
    assert.deepEqual(ids(queue), ['first', 'a', 'b', 'x', 'y', 'c', 'last']);
    for (const at of [-1, 8, 1.5, 'end', {}]) {
      assert.throws(() => queue.add([track('z')], { at }), /at is an index in the queue, or "next"/, String(at));
    }
    // "next" in an empty queue is its start.
    const empty = queueOf([]);
    empty.queue.add([track('a')], { at: 'next' });
    assert.equal(empty.queue.size, 1);
  });

  test('a batch goes in whole or not at all', () => {
    const { queue } = queueOf(['a']);
    assert.throws(() => queue.add([track('b'), { path: 'no file' }, track('c')]), RangeError);
    assert.deepEqual(ids(queue), ['a']);
    assert.throws(() => queue.add([]), /nothing to add/);
    assert.throws(() => queue.add('a.flac'), /nothing to add/);
    assert.throws(() => queue.add(undefined), /nothing to add/);
  });

  test('a queue holds so many tracks and no more', () => {
    const { queue } = queueOf([]);
    const many = Array.from({ length: MAX_ITEMS }, (_unused, i) => track(`t${i}`));
    queue.add(many);
    assert.equal(queue.size, MAX_ITEMS);
    // Not a request that makes no sense, one that cannot be met now: the error says which (groups.js passes it on).
    assert.throws(() => queue.add([track('one more')]), (err) => err instanceof RangeError && /holds at most/.test(err.message) && err.reason === 'conflict');
    assert.throws(() => queue.add([]), (err) => err instanceof RangeError && err.reason === undefined, 'the other things a queue refuses carry no kind of their own');
    assert.equal(queue.size, MAX_ITEMS);
    assert.equal(new Set(ids(queue)).size, MAX_ITEMS, 'every id is its own');
    // Nor a batch that would take it over the limit: none of it gets in.
    const { queue: other } = queueOf([]);
    other.add(many.slice(0, MAX_ITEMS - 1));
    assert.throws(() => other.add([track('one'), track('two')]), /holds at most/);
    assert.equal(other.size, MAX_ITEMS - 1);
    other.add([track('the last one')]);
    assert.equal(other.size, MAX_ITEMS);
  });

  test('an id that is taken already is not given out again', () => {
    const taken = ['a', 'a', 'a', 'b'];
    const queue = createQueue(undefined, { newId: () => taken.shift() });
    assert.deepEqual(queue.add([track('one'), track('two')]), ['a', 'b']);
  });

  test('removing: ids that are not there are ignored, and the current track stays unless it was one of them', () => {
    const { queue } = queueOf(['a', 'b', 'c', 'd']);
    queue.select('c');
    assert.deepEqual(queue.remove(['a', 'nope', 7]), { removed: 1, currentRemoved: false, ended: false });
    assert.deepEqual(ids(queue), ['b', 'c', 'd']);
    assert.equal(queue.current, 'c');
    assert.deepEqual(queue.remove([]), { removed: 0, currentRemoved: false, ended: false });
    assert.deepEqual(queue.remove('c'), { removed: 0, currentRemoved: false, ended: false }, 'not a list: nothing is removed');
    assert.equal(queue.has('a'), false);
  });

  test('removing the current track: what followed it is current, and it says when nothing did', () => {
    const { queue } = queueOf(['a', 'b', 'c', 'd']);
    queue.select('b');
    assert.deepEqual(queue.remove(['b', 'c']), { removed: 2, currentRemoved: true, ended: false });
    assert.equal(queue.current, 'd', 'the first survivor after it');
    // The last track, with repeat off: the queue is over, and it rests on its first track.
    assert.deepEqual(queue.remove(['d']), { removed: 1, currentRemoved: true, ended: true });
    assert.equal(queue.current, 'a');
    assert.deepEqual(queue.remove(['a']), { removed: 1, currentRemoved: true, ended: true });
    assert.equal(queue.current, null);
    assert.equal(queue.size, 0);
  });

  test('removing the last track with repeat on goes round to the first', () => {
    const { queue } = queueOf(['a', 'b', 'c']);
    queue.setRepeat('all');
    queue.select('c');
    assert.deepEqual(queue.remove(['c']), { removed: 1, currentRemoved: true, ended: false });
    assert.equal(queue.current, 'a');
    // With nothing left there is nothing to go round to, whatever the mode.
    assert.deepEqual(queue.remove(['a', 'b']), { removed: 2, currentRemoved: true, ended: true });
  });

  test('moving a track changes the list and nothing else', () => {
    const { queue } = queueOf(['a', 'b', 'c', 'd']);
    queue.select('b');
    assert.equal(queue.move('d', 0), true);
    assert.deepEqual(ids(queue), ['d', 'a', 'b', 'c']);
    assert.equal(queue.move('d', 3), true);
    assert.deepEqual(ids(queue), ['a', 'b', 'c', 'd']);
    assert.equal(queue.current, 'b');
    assert.equal(queue.move('nope', 0), false);
    for (const to of [-1, 4, 1.5, '1']) { assert.throws(() => queue.move('a', to), /to is an index in the queue/, String(to)); }
    assert.deepEqual(ids(queue), ['a', 'b', 'c', 'd']);
  });

  test('clear empties it; select picks a track that is there', () => {
    const { queue } = queueOf(['a', 'b']);
    assert.equal(queue.select('b'), true);
    assert.equal(queue.select('nope'), false);
    assert.equal(queue.current, 'b');
    queue.clear();
    assert.equal(queue.size, 0);
    assert.equal(queue.current, null);
    assert.equal(queue.after('b'), null);
    assert.equal(queue.before('b'), null);
  });
});

describe('multiroom queue: what plays next', () => {
  test('repeat off: the list, once', () => {
    const { queue } = queueOf(['a', 'b', 'c']);
    assert.deepEqual(playOrder(queue), ['a', 'b', 'c']);
    assert.equal(queue.after('c', { auto: true }), null);
    assert.equal(queue.after('c'), null);
    assert.equal(queue.before('a'), null);
    assert.equal(queue.before('c').id, 'b');
    assert.deepEqual(REPEAT_MODES, ['off', 'one', 'all']);
  });

  test('repeat all: round and round', () => {
    const { queue } = queueOf(['a', 'b', 'c']);
    queue.setRepeat('all');
    assert.equal(queue.after('c', { auto: true }).id, 'a');
    assert.equal(queue.after('c').id, 'a');
    assert.equal(queue.before('a').id, 'c');
    assert.equal(queue.repeat, 'all');
  });

  test('repeat one: the track again when it ends by itself, the next one when the listener asks', () => {
    const { queue } = queueOf(['a', 'b', 'c']);
    queue.setRepeat('one');
    assert.equal(queue.after('b', { auto: true }).id, 'b');
    assert.equal(queue.after('b').id, 'c');
    assert.equal(queue.after('c').id, 'a', 'and from the last one round to the first, as with repeat all');
    assert.equal(queue.before('a').id, 'c');
    assert.throws(() => queue.setRepeat('twice'), /repeat is "off", "one" or "all"/);
    assert.equal(queue.repeat, 'one');
  });

  test('a track that is no longer in the queue is followed by the current one', () => {
    const { queue } = queueOf(['a', 'b', 'c']);
    queue.select('c');
    assert.equal(queue.after('gone', { auto: true }).id, 'c');
    assert.equal(queue.before('gone'), null);
    assert.equal(createQueue().after('anything'), null, 'and by nothing in an empty queue');
  });
});

describe('multiroom queue: shuffle', () => {
  // A source of "random" numbers that always picks the last candidate: a fixed, checkable order.
  const last = () => 0.999999;

  test('the current track stays first, every track plays once, and turning it off gives the list back', () => {
    const { queue } = queueOf(['a', 'b', 'c', 'd', 'e'], { random: Math.random });
    queue.select('c');
    queue.setShuffle(true);
    assert.equal(queue.shuffle, true);
    const order = playOrder(queue);
    assert.equal(order[0], 'c', 'turning shuffle on does not jump');
    assert.deepEqual([...order].sort(), ['a', 'b', 'c', 'd', 'e']);
    assert.deepEqual(ids(queue), ['a', 'b', 'c', 'd', 'e'], 'the list itself is as it was');
    assert.equal(queue.before('c'), null, 'the play order starts at the current track');
    assert.equal(queue.first().id, 'c');
    queue.setShuffle(true);
    assert.deepEqual(playOrder(queue), order, 'on when it is on already changes nothing');
    queue.setShuffle(false);
    queue.select('a');
    assert.deepEqual(playOrder(queue), ['a', 'b', 'c', 'd', 'e']);
    assert.throws(() => queue.setShuffle('yes'), /shuffle is true or false/);
  });

  test('the order is made with the random source it was given', () => {
    const { queue } = queueOf(['a', 'b', 'c', 'd'], { random: last });
    queue.setShuffle(true);
    // Fisher-Yates with "always the last" leaves the rest in place.
    assert.deepEqual(playOrder(queue), ['a', 'b', 'c', 'd']);
    const reversed = queueOf(['a', 'b', 'c', 'd'], { random: () => 0 });
    reversed.queue.setShuffle(true);
    assert.deepEqual(playOrder(reversed.queue), ['a', 'c', 'd', 'b']);
    // Turned on when it is on already, it asks the random source for nothing: the order stays the one that is playing.
    let draws = 0;
    const counted = queueOf(['a', 'b', 'c', 'd'], { random: () => { draws += 1; return 0; } });
    counted.queue.setShuffle(true);
    const drawn = draws;
    assert.ok(drawn > 0);
    counted.queue.setShuffle(true);
    assert.equal(draws, drawn);
    assert.deepEqual(playOrder(counted.queue), ['a', 'c', 'd', 'b']);
  });

  test('a track added while shuffle is on plays somewhere after the current one; "next" means next', () => {
    const { queue, nameNext } = queueOf(['a', 'b', 'c'], { random: () => 0 });
    queue.setShuffle(true);
    queue.select(queue.after('a').id);
    const current = queue.current;
    nameNext('x');
    queue.add([track('x')]);
    const order = playOrder(queue);
    assert.ok(order.indexOf('x') > 0, `x is at ${order.indexOf('x')} of ${order.join(' ')}`);
    nameNext('n');
    queue.add([track('n')], { at: 'next' });
    assert.equal(queue.after(current).id, 'n');
    assert.deepEqual(ids(queue).slice(-1), ['x'], 'the plain add went on the end of the list');
  });

  test('the first tracks of an empty queue, with shuffle on: the first of them is current and the order starts with it', () => {
    // Put anywhere in the order, the tracks before it would never play.
    for (const random of [() => 0, () => 0.5, () => 0.999999]) {
      const queue = createQueue(undefined, { random });
      queue.setShuffle(true);
      const added = queue.add(['a', 'b', 'c', 'd', 'e'].map((name) => track(name)));
      assert.equal(queue.current, added[0]);
      const order = playOrder(queue);
      assert.equal(order[0], added[0]);
      assert.deepEqual([...order].sort(), [...added].sort(), 'every track is reached from the current one');
      assert.equal(queue.before(added[0]), null);
      // The same after it has been cleared while shuffle was on.
      queue.clear();
      const again = queue.add(['x', 'y', 'z'].map((name) => track(name)), { at: 'next' });
      assert.deepEqual([...playOrder(queue)].sort(), [...again].sort());
      assert.equal(playOrder(queue)[0], again[0]);
    }
  });

  test('with shuffle on, a track that is added lands after the track it is told to come after', () => {
    // Always "the first place it may have": right after the current track, or after the one named.
    const { queue, nameNext } = queueOf(['a', 'b', 'c', 'd'], { random: () => 0 });
    queue.setShuffle(true);
    const order = playOrder(queue);
    nameNext('x');
    queue.add([track('x')]);
    assert.equal(queue.after(order[0]).id, 'x', 'with nothing named: anywhere after the current track');
    nameNext('y');
    queue.add([track('y')], { after: order[2] });
    assert.equal(queue.after(order[2]).id, 'y', 'not before a track that is as good as playing already');
    nameNext('z');
    queue.add([track('z')], { after: 'not in the queue' });
    assert.equal(queue.after(order[0]).id, 'z', 'an id it does not have is no constraint');
    nameNext('n');
    queue.add([track('n')], { at: 'next', after: order[2] });
    assert.equal(queue.after(order[0]).id, 'n', '"next" means next, whatever has been taken already');
  });

  test('removing and clearing keep the play order in step with the list', () => {
    const { queue } = queueOf(['a', 'b', 'c', 'd'], { random: () => 0 });
    queue.setShuffle(true);
    queue.remove(['c']);
    assert.deepEqual([...playOrder(queue)].sort(), ['a', 'b', 'd']);
    queue.clear();
    assert.deepEqual(queue.toJSON().order, []);
  });
});

describe('multiroom queue: saved and restored', () => {
  test('a saved queue comes back as it was: tracks, ids, the current one, the modes and the shuffled order', () => {
    const { queue } = queueOf(['a', 'b', 'c', 'd'], { random: () => 0 });
    queue.select('b');
    queue.setRepeat('all');
    queue.setShuffle(true);
    const saved = JSON.parse(JSON.stringify(queue.toJSON()));
    const back = createQueue(saved, { random: () => { throw new Error('a saved order is not shuffled again'); } });
    assert.deepEqual(back.toJSON(), queue.toJSON());
    assert.deepEqual(playOrder(back), playOrder(queue));
    assert.equal(back.current, 'b');
    assert.equal(back.repeat, 'all');
    assert.equal(back.shuffle, true);
    // Its settings are all of that but the tracks, and a copy.
    const { items, ...rest } = back.toJSON();
    assert.deepEqual(back.settings(), rest);
    assert.equal(items.length, 4);
    back.settings().order.pop();
    assert.equal(back.settings().order.length, 4);
    assert.equal(createQueue().settings().order, null);
    // What it gives out is a copy: changing it changes nothing in the queue.
    back.list()[0].title = 'changed';
    back.toJSON().items.pop();
    assert.equal(back.list()[0].title, 'a');
    assert.equal(back.size, 4);
  });

  test('a saved queue that does not hold together is repaired, not refused', () => {
    const a = { id: 'a', ...track('a') };
    const b = { id: 'b', ...track('b') };
    const repaired = createQueue({
      items: [a, { id: 'bad', path: 'no file' }, 'junk', { ...b, id: 'a' }, { ...b, id: '' }, { ...b, id: 'x'.repeat(65) }, b],
      current: 'gone', repeat: 'sometimes', shuffle: 'yes', order: ['a'],
    });
    assert.deepEqual(ids(repaired), ['a', 'b'], 'what is not an item, or has no usable id of its own, is left out');
    assert.equal(repaired.current, 'a', 'a current track that is not there becomes the first');
    assert.equal(repaired.repeat, 'off');
    assert.equal(repaired.shuffle, false);

    // An order that is not the list's tracks, each once, is made anew.
    for (const order of [['a'], ['a', 'a'], ['a', 'c'], 'ab', null]) {
      const again = createQueue({ items: [a, b], current: 'b', shuffle: true, order });
      assert.deepEqual([...playOrder(again)].sort(), ['a', 'b'], JSON.stringify(order));
      assert.equal(playOrder(again)[0], 'b');
    }
    for (const junk of [undefined, {}, { items: 'none' }, { items: null }]) {
      assert.equal(createQueue(junk).size, 0);
    }
  });
});
