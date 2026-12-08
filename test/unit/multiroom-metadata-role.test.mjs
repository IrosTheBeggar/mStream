/**
 * src/multiroom/roles/metadata.js: what a client with the metadata role is
 * sent about the track its group plays, and the count that is kept of what
 * it holds.
 *
 * What these pin:
 *
 *   - a tag becomes plain text of at most 255 bytes, cut between characters
 *   - a metadata object holds the spec's fields and no others: a place at a
 *     time, a length (0 when it is not known), a speed (1000 or 0)
 *   - "nothing is on" is an object with a time stamp alone
 *   - a client is first sent what holds now, and only then what will
 *   - it is sent nothing it already holds, however often it is asked
 *   - what it held for later becomes what it shows when the time comes, with
 *     nothing sent; the state after that one is sent only then
 *   - a state that holds from now is followed by the one for later again:
 *     the client let go of it
 *   - what was announced and no longer follows is taken back
 *   - nothing goes out more than 20 s before its time
 *   - a client's clock may run a little behind the server's: a state that
 *     rests is stamped a moment in the past, and a state for later waits
 *     until the playing state before it is that old
 *   - nothing is counted as sent that was not handed back
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import * as metadata from '../../src/multiroom/roles/metadata.js';
import { COMMIT_MS, MAX_LEAD_MS, SAFETY_LEAD_MS } from '../../src/multiroom/scheduler.js';

const track = (title = 'One', extra = {}) => ({ title, artist: 'Someone', album: 'Something', durationMs: 200000, ...extra });
const resting = (title, positionMs = 0) => ({ track: track(title), positionMs, playing: false });
const playing = (title, timestampUs, positionMs = 0) => ({ track: track(title), positionMs, playing: true, timestampUs });
const T = 5_000_000;   // "now" in most of these, in microseconds

describe('multiroom metadata role: what it is', () => {
  test('metadata@v1, with no support object and no state of the client\'s', () => {
    assert.equal(metadata.ROLE, 'metadata@v1');
    assert.equal(metadata.SUPPORT_KEY, null);
    assert.equal(metadata.STATE_KEY, null);
    assert.equal(metadata.KEY, 'metadata');
  });
});

describe('multiroom metadata role: plain text from a tag', () => {
  test('text is passed on as it is', () => {
    assert.equal(metadata.plainText('Blue in Green'), 'Blue in Green');
    assert.equal(metadata.plainText('Sigur Rós'), 'Sigur Rós');
    assert.equal(metadata.plainText('<b>not markup</b> & more'), '<b>not markup</b> & more', 'it is the receiver that must not read it as markup');
  });

  test('what is not text, and text with nothing in it, is nothing', () => {
    for (const value of [null, undefined, 5, {}, [], '', '   ', '\n\t', '\u0000']) { assert.equal(metadata.plainText(value), null); }
  });

  test('line breaks and other control characters become one space a run, and none at either end', () => {
    assert.equal(metadata.plainText('one\ntwo'), 'one two');
    assert.equal(metadata.plainText('one\r\n\ttwo'), 'one two');
    assert.equal(metadata.plainText('\u0001one\u007ftwo\u001f'), 'one two');
    assert.equal(metadata.plainText('  one  two  '), 'one  two', 'spaces inside are the tag\'s own');
  });

  test('a text of 255 bytes is whole, and a longer one is cut between two characters', () => {
    assert.equal(metadata.plainText('a'.repeat(255)), 'a'.repeat(255));
    assert.equal(metadata.plainText('a'.repeat(256)), 'a'.repeat(255));
    // two bytes each: 127 of them are 254 bytes, and the next would make 256
    assert.equal(metadata.plainText('é'.repeat(200)), 'é'.repeat(127));
    // four bytes each, and two UTF-16 units: never half of one
    const cut = metadata.plainText('𝄞'.repeat(100));
    assert.equal(cut, '𝄞'.repeat(63));
    assert.equal(Buffer.byteLength(cut, 'utf8'), 252);
    assert.equal(Buffer.byteLength(metadata.plainText(`${'a'.repeat(254)}é`), 'utf8'), 254, 'the character that does not fit is left out whole');
  });

  test('a cut never leaves a space at the end', () => {
    assert.equal(metadata.plainText(`${'a'.repeat(254)} b`), 'a'.repeat(254));
  });

  test('half a surrogate pair becomes the replacement character', () => {
    assert.equal(metadata.plainText(`a${String.fromCharCode(0xd834)}b`), `a${String.fromCharCode(0xfffd)}b`);
  });
});

describe('multiroom metadata role: one metadata object', () => {
  test('a track that plays: its texts, the place it was at, at which moment, and that it moves', () => {
    assert.deepEqual(metadata.stateObject({ track: track(), positionMs: 61500, playing: true, timestampUs: 123456789 }), {
      timestamp: 123456789,
      title: 'One', artist: 'Someone', album: 'Something',
      progress: { track_progress: 61500, track_duration: 200000, playback_speed: 1000 },
    });
  });

  test('a track that rests: the same, at speed 0', () => {
    assert.deepEqual(metadata.stateObject({ track: track(), positionMs: 61500, playing: false, timestampUs: 9 }).progress, { track_progress: 61500, track_duration: 200000, playback_speed: 0 });
    assert.equal(metadata.stateObject({ track: track(), timestampUs: 9 }).progress.playback_speed, 0, 'resting, at its start, is what is meant when nothing else is said');
  });

  test('nothing is on: the time stamp alone', () => {
    assert.deepEqual(metadata.stateObject({ track: null, timestampUs: 77 }), { timestamp: 77 });
    assert.deepEqual(metadata.stateObject({ track: null, positionMs: 500, playing: true, timestampUs: 77 }), { timestamp: 77 });
  });

  test('a text the track does not have is left out, not sent empty', () => {
    const object = metadata.stateObject({ track: { title: 'Only a title', artist: null, album: '', durationMs: 1000 }, timestampUs: 1 });
    assert.deepEqual(Object.keys(object), ['timestamp', 'title', 'progress']);
    assert.deepEqual(Object.keys(metadata.stateObject({ track: { title: null, artist: null, album: null, durationMs: null }, timestampUs: 1 })), ['timestamp', 'progress']);
  });

  test('a length that is not known is 0, the spec\'s word for it', () => {
    for (const durationMs of [null, undefined, 0, -5, Number.NaN, '200000']) {
      assert.equal(metadata.stateObject({ track: track('One', { durationMs }), timestampUs: 1 }).progress.track_duration, 0);
    }
  });

  test('places and lengths are whole milliseconds, and a place is never before the track', () => {
    const object = metadata.stateObject({ track: track('One', { durationMs: 1999.6 }), positionMs: 10.4, timestampUs: 1 });
    assert.deepEqual(object.progress, { track_progress: 10, track_duration: 2000, playback_speed: 0 });
    assert.equal(metadata.stateObject({ track: track(), positionMs: -40, timestampUs: 1 }).progress.track_progress, 0);
  });

  test('the texts are cut to the spec\'s length here, whoever made the item', () => {
    const object = metadata.stateObject({ track: track('t'.repeat(400), { artist: 'a'.repeat(400), album: 'b'.repeat(400) }), timestampUs: 1 });
    for (const key of ['title', 'artist', 'album']) { assert.equal(Buffer.byteLength(object[key], 'utf8'), metadata.MAX_TEXT_BYTES); }
  });

  test('nothing the spec does not define is sent: not the album artist, not an address for the artwork', () => {
    const object = metadata.stateObject({ track: { ...track(), albumArtist: 'Various', art: 'cover.jpg', year: 1959, file: '/music/one.flac', path: 'Library/one.flac' }, timestampUs: 1 });
    assert.deepEqual(Object.keys(object), ['timestamp', 'title', 'artist', 'album', 'progress']);
  });

  test('a time stamp that is not a whole number of microseconds is a mistake, and is said so', () => {
    for (const timestampUs of [undefined, null, 1.5, '5', Number.NaN]) {
      assert.throws(() => metadata.stateObject({ track: null, timestampUs }), TypeError);
    }
    assert.throws(() => metadata.stateObject({ track: track(), positionMs: Number.NaN, timestampUs: 1 }), TypeError);
  });
});

describe('multiroom metadata role: what a client holds, and what it is sent', () => {
  const S = metadata.SETTLE_US;
  // A track that began a second ago: long enough for every client to have taken it.
  const OLD = T - 1_000_000;

  test('the first thing it is sent holds from before now: a state that rests is stamped a moment in the past', () => {
    const follower = metadata.createFollower();
    assert.equal(follower.told, false);
    const sent = follower.update({ now: resting('One', 3000), later: null }, T);
    assert.deepEqual(sent, [{ timestamp: T - S, title: 'One', artist: 'Someone', album: 'Something', progress: { track_progress: 3000, track_duration: 200000, playback_speed: 0 } }]);
    assert.equal(follower.told, true);
    // On a clock that has only just started, never a time before it started.
    assert.deepEqual(metadata.createFollower().update({ now: { track: null }, later: null }, 10), [{ timestamp: 0 }]);
  });

  test('a track that has been playing for a while is said as it is: the place it began at, and when', () => {
    const follower = metadata.createFollower();
    const [only, ...more] = follower.update({ now: playing('One', T - 60_000_000, 1500), later: null }, T);
    assert.deepEqual(more, []);
    assert.equal(only.timestamp, T - 60_000_000);
    assert.deepEqual(only.progress, { track_progress: 1500, track_duration: 200000, playback_speed: 1000 });
  });

  test('what holds now comes first, then what will: two messages, in that order', () => {
    const follower = metadata.createFollower();
    const sent = follower.update({ now: resting('One'), later: playing('One', T + 400_000) }, T);
    assert.equal(sent.length, 2);
    assert.equal(sent[0].timestamp, T - S, 'a client is brought up to date before it is given anything to hold: this one holds from a moment that has passed for every client');
    assert.equal(sent[0].progress.playback_speed, 0);
    assert.equal(sent[1].timestamp, T + 400_000);
    assert.equal(sent[1].progress.playback_speed, 1000);
  });

  test('asked again, it is sent nothing: not a moment later, not much later', () => {
    const follower = metadata.createFollower();
    const state = { now: playing('One', OLD), later: playing('Two', T + 4_000_000) };
    assert.equal(follower.update(state, T).length, 2);
    assert.deepEqual(follower.update(state, T + 1), []);
    assert.deepEqual(follower.update(state, T + 3_999_999), []);
  });

  test('a track that rests is the same state whenever it is asked about', () => {
    const follower = metadata.createFollower();
    assert.equal(follower.update({ now: resting('One', 5000), later: null }, T).length, 1);
    assert.deepEqual(follower.update({ now: resting('One', 5000), later: null }, T + 60_000_000), [], 'the moment it was stamped with says nothing about a track that does not move');
    assert.equal(follower.update({ now: resting('One', 5001), later: null }, T + 60_000_001).length, 1, 'another place is another state');
  });

  test('when its time has come, what it held for later is what it shows: nothing is sent', () => {
    const follower = metadata.createFollower();
    follower.update({ now: playing('One', OLD), later: playing('Two', T + 4_000_000) }, T);
    assert.deepEqual(follower.update({ now: playing('Two', T + 4_000_000), later: null }, T + 4_000_000), [], 'at the very moment');
    assert.deepEqual(follower.update({ now: playing('Two', T + 4_000_000), later: null }, T + 9_000_000), []);
  });

  test('one at a time: the state after the next waits until the next has taken effect, and a moment more', () => {
    const follower = metadata.createFollower();
    follower.update({ now: playing('One', OLD), later: playing('Two', T + 2_000_000) }, T);
    // "Two" is a short track, and "Three" is on the timeline already. It is not what follows now.
    assert.deepEqual(follower.update({ now: playing('One', OLD), later: playing('Two', T + 2_000_000) }, T + 1_000_000), []);
    // "Two" begins. A client whose clock is a little behind is still holding it: "Three" now would take its place, unseen.
    const then = { now: playing('Two', T + 2_000_000), later: playing('Three', T + 5_000_000) };
    assert.deepEqual(follower.update(then, T + 2_000_000), []);
    assert.deepEqual(follower.update(then, T + 2_000_000 + S - 1), []);
    const sent = follower.update(then, T + 2_000_000 + S);
    assert.deepEqual(sent.map((object) => [object.title, object.timestamp]), [['Three', T + 5_000_000]]);
    assert.deepEqual(follower.update(then, T + 2_000_000 + S + 1), [], 'once');
  });

  test('a client that comes when a track has only just begun is told that track, and what follows it a moment later', () => {
    const follower = metadata.createFollower();
    const state = { now: playing('Two', T - 10), later: playing('Three', T + 3_000_000) };
    assert.deepEqual(follower.update(state, T).map((object) => [object.title, object.timestamp]), [['Two', T - 10]]);
    assert.deepEqual(follower.update(state, T - 10 + S).map((object) => [object.title, object.timestamp]), [['Three', T + 3_000_000]]);
  });

  test('a state that holds from now is followed by the one for later again: the client let go of it', () => {
    const follower = metadata.createFollower();
    follower.update({ now: playing('One', OLD), later: playing('Two', T + 4_000_000) }, T);
    // Something of what holds now has changed (it is another track's title, say), and "Two" still follows.
    const sent = follower.update({ now: playing('One and a half', OLD), later: playing('Two', T + 4_000_000) }, T + 10);
    assert.deepEqual(sent.map((object) => object.title), ['One and a half', 'Two']);
  });

  test('a pause before the next track has begun takes the announcement back with it', () => {
    const follower = metadata.createFollower();
    follower.update({ now: playing('One', OLD), later: playing('Two', T + 4_000_000) }, T);
    const sent = follower.update({ now: resting('One', 150000), later: null }, T + 1_000_000);
    assert.equal(sent.length, 1, 'the state that holds from now is what takes it back');
    assert.equal(sent[0].progress.playback_speed, 0);
    // And "Two" is not what the client shows three seconds later: nothing had to be sent for that.
    assert.deepEqual(follower.update({ now: resting('One', 150000), later: null }, T + 4_000_001), []);
  });

  test('what was announced and no longer follows is taken back by saying what holds now once more', () => {
    const follower = metadata.createFollower();
    const now = playing('One', OLD);
    follower.update({ now, later: playing('Two', T + 4_000_000) }, T);
    const sent = follower.update({ now, later: null }, T + 500_000);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].title, 'One');
    assert.equal(sent[0].timestamp, OLD, 'the state as it is, from when it began: a time that has passed');
    assert.deepEqual(follower.update({ now, later: null }, T + 600_000), [], 'once');
  });

  test('another track follows than the one announced: it replaces it, in one message', () => {
    const follower = metadata.createFollower();
    const now = playing('One', OLD);
    follower.update({ now, later: playing('Two', T + 4_000_000) }, T);
    const sent = follower.update({ now, later: playing('Three', T + 4_000_000) }, T + 500_000);
    assert.deepEqual(sent.map((object) => object.title), ['Three']);
  });

  test('what was announced no longer follows, and what does has to wait behind a track that has only just begun: taken back, then said', () => {
    const follower = metadata.createFollower();
    follower.update({ now: playing('One', OLD), later: playing('Two', T + 2_000_000) }, T);
    // Before "Two" was heard something else began to play, and something else again follows that.
    const then = { now: playing('Other', T + 1_000_000), later: playing('Next', T + 3_000_000) };
    assert.deepEqual(follower.update(then, T + 1_000_010).map((object) => object.title), ['Other'], 'saying what holds now takes "Two" back');
    assert.deepEqual(follower.update(then, T + 1_000_000 + S).map((object) => object.title), ['Next']);
  });

  test('nothing is sent more than 20 s before its time, and it is sent once the time is near', () => {
    const follower = metadata.createFollower();
    const now = playing('One', OLD);
    const later = playing('Two', T + 25_000_000);
    assert.deepEqual(follower.update({ now, later }, T).map((object) => object.title), ['One']);
    assert.deepEqual(follower.update({ now, later }, T + 4_999_999), []);
    assert.deepEqual(follower.update({ now, later }, T + 5_000_000).map((object) => object.title), ['Two'], '20 s before, to the microsecond');
  });

  test('what follows is too far off to announce, and something else was announced: that is taken back', () => {
    const follower = metadata.createFollower();
    const now = playing('One', OLD);
    follower.update({ now, later: playing('Two', T + 4_000_000) }, T);
    const sent = follower.update({ now, later: playing('Three', T + 60_000_000) }, T + 10);
    assert.deepEqual(sent.map((object) => object.title), ['One']);
  });

  test('the scheduler never asks for more than those 20 s: a track is put on the timeline 5 s before it begins, a start a few seconds ahead', () => {
    assert.ok(COMMIT_MS * 1000 < metadata.MAX_AHEAD_US);
    assert.ok((MAX_LEAD_MS + SAFETY_LEAD_MS) * 1000 < metadata.MAX_AHEAD_US);
    assert.ok(S < 1_000_000, 'and the moment a state for later waits is short next to any of that');
  });

  test('nothing is on, then something, then nothing', () => {
    const follower = metadata.createFollower();
    assert.deepEqual(follower.update({ now: { track: null }, later: null }, T), [{ timestamp: T - S }]);
    assert.deepEqual(follower.update({ now: { track: null }, later: null }, T + 5), []);
    assert.equal(follower.update({ now: resting('One'), later: null }, T + 10).length, 1);
    assert.deepEqual(follower.update({ now: { track: null }, later: null }, T + 20), [{ timestamp: T + 20 - S }]);
  });

  test('nothing is counted as sent that was not handed back: a state that cannot be one changes nothing', () => {
    // The state for later cannot be made into an object (its time is no whole number), after the one for now was worked out.
    const fresh = metadata.createFollower();
    assert.throws(() => fresh.update({ now: resting('One'), later: playing('Two', T + 1_000_000.5) }, T), TypeError);
    assert.equal(fresh.told, false);
    assert.equal(fresh.update({ now: resting('One'), later: null }, T).length, 1, 'what holds now was not counted as sent: it is sent');

    // The same with something held: neither the state that took effect meanwhile nor anything else is counted.
    const follower = metadata.createFollower();
    follower.update({ now: playing('One', OLD), later: playing('Two', T + 4_000_000) }, T);
    const at = T + 4_000_000 + S;
    assert.throws(() => follower.update({ now: playing('Two', T + 4_000_000), later: playing('Three', T + 8_000_000.5) }, at), TypeError);
    assert.deepEqual(follower.update({ now: playing('Two', T + 4_000_000), later: playing('Three', T + 8_000_000) }, at).map((object) => object.title), ['Three'], '"Two" is what the client shows by now, and is not sent again');
    // And had the count been changed by the call that threw, this one would say "Three" a second time.
    assert.deepEqual(follower.update({ now: playing('Two', T + 4_000_000), later: playing('Three', T + 8_000_000) }, at + 1), []);
  });

  test('two clients are counted apart', () => {
    const one = metadata.createFollower();
    const two = metadata.createFollower();
    one.update({ now: resting('One'), later: null }, T);
    assert.equal(two.update({ now: resting('One'), later: null }, T).length, 1);
  });

  test('a state that is said to hold now and begins later, or to follow and has begun, is a mistake, and is said so', () => {
    const follower = metadata.createFollower();
    assert.throws(() => follower.update({ now: playing('One', T + 1), later: null }, T), TypeError);
    assert.throws(() => follower.update({ now: resting('One'), later: playing('One', T) }, T), TypeError);
    assert.throws(() => follower.update({ now: resting('One'), later: null }, 1.5), TypeError);
    assert.equal(follower.told, false, 'and nothing was counted as sent');
  });
});

describe('multiroom metadata role: against a client that keeps to the spec, over random histories', () => {
  const S = metadata.SETTLE_US;
  const AHEAD = metadata.MAX_AHEAD_US;

  // A client as the spec has it: one state shown and one held for a time still to come. A second
  // state for later replaces the first, and a state that holds from now takes the held one's place.
  // Its clock is the server's less `behind`: an estimate, as every client's is.
  function client(behind) {
    const self = {
      behind, shown: null, held: null,
      /** Server time `t` has come: what it held for a moment its own clock has reached is what it shows. */
      at(t) {
        if (self.held !== null && self.held.timestamp <= t - behind) { self.shown = self.held; self.held = null; }
      },
      take(object, t) {
        if (object.timestamp > t - behind) { self.held = object; } else { self.shown = object; self.held = null; }
      },
    };
    return self;
  }
  // An object as a client shows it: where a track rests, the moment it is stamped with says nothing.
  const seen = (object) => {
    if (object === null) { return 'nothing yet'; }
    const copy = { ...object };
    if (copy.progress === undefined || copy.progress.playback_speed === 0) { copy.timestamp = 0; }
    return JSON.stringify(copy);
  };
  const said = (state) => seen(metadata.stateObject({ ...state, timestampUs: state.playing === true ? state.timestampUs : 0 }));

  test('every client is brought to what holds now and is given what follows, whatever came before; none is sent anything twice', () => {
    let seed = 20261207;
    const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    const pick = (list) => list[Math.floor(random() * list.length)];
    const tracks = [track('One'), track('Two'), { title: 'Three', durationMs: 0 }];
    const HISTORIES = 600;
    const STEPS = 14;
    let objects = 0;
    let waited = 0;

    for (let history = 0; history < HISTORIES; history++) {
      const follower = metadata.createFollower();
      const twin = metadata.createFollower();   // is never given the state that cannot be one
      // Clients whose clock is the server's, a little behind it, and as far behind as is allowed for.
      const clients = [0, 1, 10_000, S - 1].map(client);
      let t = pick([S, S + 1, 1_000_000, T]);
      let announced = null;
      let first = true;
      const steps = [];
      for (let step = 0; step < STEPS; step++) {
        const hold = (condition, what) => {
          if (!condition) { assert.fail(`${what}. History ${history}, step ${step}, the last of it: ${JSON.stringify(steps.slice(-3))}`); }
        };
        t += pick([0, 1, 500, S - 1, S, S + 1, 1_000_000, 3_000_000, 25_000_000]);
        let now = random() < 0.5
          ? (random() < 0.25 ? { track: null } : { track: pick(tracks), positionMs: pick([0, 500]), playing: false })
          : { track: pick(tracks), positionMs: pick([0, 500]), playing: true, timestampUs: Math.max(0, t - pick([0, 1, S - 1, S, 1_000_000])) };
        // Often what was announced is what comes to be, as it does in a group that plays on.
        if (announced !== null && announced.timestampUs <= t && random() < 0.7) { now = announced; }
        let later = random() < 0.5 ? null
          : { track: pick(tracks), positionMs: pick([0, 500]), playing: true, timestampUs: t + pick([1, 400_000, 2_000_000, 5_000_000, AHEAD - 1, AHEAD, AHEAD + 1, 30_000_000]) };
        if (announced !== null && announced.timestampUs > t && random() < 0.5) { later = announced; }
        announced = later;

        // Now and then, first: the same with a state for later that cannot be made into an object.
        if (random() < 0.08) {
          assert.throws(() => follower.update({ now, later: { track: pick(tracks), positionMs: Number.NaN, playing: true, timestampUs: t + 1000 } }, t), TypeError);
        }
        const out = follower.update({ now, later }, t);
        objects += out.length;
        steps.push({ t, now, later, out });

        hold(JSON.stringify(out) === JSON.stringify(twin.update({ now, later }, t)), 'A call that threw left something behind');
        if (first && out.length > 0) {
          hold(out[0].timestamp <= t, 'The first thing a client is sent has to hold from now or before');
          first = false;
        }
        hold(out.filter((object) => object.timestamp > t).length <= 1, 'Two states for later in one go');
        hold(out.every((object) => object.timestamp >= 0 && object.timestamp - t <= AHEAD), 'A stamp from before the clock began, or more than 20 s ahead');

        // What can be said of what follows: it is near enough, and what plays now has had its moment.
        const near = later !== null && later.timestampUs - t <= AHEAD;
        const settled = now.playing !== true || t - now.timestampUs >= S;
        const follows = near && settled ? seen(metadata.stateObject(later)) : 'nothing yet';
        if (near && !settled) { waited += 1; }
        for (const one of clients) {
          one.at(t);
          for (const object of out) {
            if (one.behind === 0) {
              // (What holds now is said again on purpose when the client has to let go of what it held.)
              const again = object.timestamp > t
                ? one.held !== null && JSON.stringify(one.held) === JSON.stringify(object)
                : one.held === null && one.shown !== null && seen(one.shown) === seen(object);
              hold(!again, 'It was sent what it holds already');
            }
            one.take(object, t);
          }
          // Once its clock has come to where the server's is, with nothing more sent, it shows what
          // holds now. (This is what a state for later that came too soon would break: a client that
          // was still waiting for the moment of the one before it would let go of that one, unseen.)
          const due = one.held !== null && one.held.timestamp <= t;
          hold(seen(due ? one.held : one.shown) === said(now), `A client ${one.behind} us behind does not come to show what holds now`);
        }
        for (const one of clients) {
          const due = one.held !== null && one.held.timestamp <= t;
          hold(seen(due ? null : one.held) === follows, `A client ${one.behind} us behind does not hold what follows`);
        }
      }
    }
    // The histories were of the kind that matter: states were sent, and some had to wait their moment.
    assert.ok(objects > HISTORIES * STEPS / 2, `${objects} objects`);
    assert.ok(waited > HISTORIES / 3, `${waited} states for later had to wait`);
  });

  test('in the first moments of the server\'s clock a state that rests is stamped 0, never before it', () => {
    for (const t of [0, 1, S - 1, S, S + 1]) {
      const [object] = metadata.createFollower().update({ now: resting('One'), later: null }, t);
      assert.equal(object.timestamp, Math.max(0, t - S), String(t));
    }
  });
});
