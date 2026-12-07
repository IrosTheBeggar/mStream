/**
 * src/state/multiroom-invites.js: the guest invites of a server, with a clock
 * and timers of the test's.
 *
 * What these pin:
 *
 *   - a group has one invite at a time: asked for again it is the same one,
 *     with the same code; another group's is another
 *   - an invite is found by its group, by its code and by its id, and by
 *     nothing else; its code is twelve characters of an alphabet without the
 *     ones that are taken for each other, and is not its id
 *   - it ends when it is ended, when its group is not among those that are
 *     kept, and when its time is up: by the clock, whether or not its timer
 *     has run; from then on nothing finds it, and its group can be invited to
 *     anew, with another code and another id
 *   - whoever follows the invites hears of each one that is made and of each
 *     end, once, and a follower that throws breaks nothing
 *   - there is a limit to how many there are, and no timer is left behind
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import winston from 'winston';
import { createInvites, isInviteCode, CODE_LENGTH, INVITE_MS, MAX_INVITES } from '../../src/state/multiroom-invites.js';
import { fakeTimers } from '../helpers/multiroom-fakes.mjs';

const G1 = 'a'.repeat(43);
const G2 = 'b'.repeat(43);
const DAY = 24 * 60 * 60 * 1000;

function setup(options = {}) {
  const env = { at: 1_765_000_000_000, timers: fakeTimers(), heard: 0 };
  env.invites = createInvites({ now: () => env.at, timers: env.timers, ...options });
  env.off = env.invites.onChange(() => { env.heard += 1; });
  return env;
}

describe('multiroom invites: one for a group', () => {
  test('asked for again it is the same invite; another group has another', () => {
    const env = setup();
    const first = env.invites.open(G1, 'paul', 7);
    assert.equal(first.created, true);
    assert.deepEqual(Object.keys(first.invite).sort(), ['code', 'createdAt', 'expiresAt', 'group', 'id', 'owner', 'ownerId']);
    assert.deepEqual([first.invite.group, first.invite.owner, first.invite.ownerId, first.invite.createdAt, first.invite.expiresAt], [G1, 'paul', 7, env.at, env.at + INVITE_MS]);
    env.at += 5000;
    const again = env.invites.open(G1, 'paul', 7);
    assert.equal(again.created, false);
    assert.equal(again.invite, first.invite, 'the same one: the guests of the first are not put out');
    assert.equal(again.invite.expiresAt, first.invite.expiresAt, 'and asking again does not make it live longer');
    const other = env.invites.open(G2, 'anna');
    assert.equal(other.created, true);
    assert.notEqual(other.invite.code, first.invite.code);
    assert.notEqual(other.invite.id, first.invite.id);
    assert.equal(env.invites.size, 2);
    assert.equal(env.heard, 2, 'said when one is made, and not when one is asked for again');
  });

  test('an invite cannot be changed by whoever holds it', () => {
    const env = setup();
    const { invite } = env.invites.open(G1, 'paul');
    assert.throws(() => { invite.group = G2; }, TypeError);
    assert.throws(() => { invite.expiresAt = env.at + 10 * DAY; }, TypeError);
    assert.equal(env.invites.of(G1).group, G1);
  });

  test('the lifetime is a day, unless the test variable says otherwise', () => {
    assert.equal(INVITE_MS, Number(process.env.MSTREAM_TEST_MULTIROOM_INVITE_MS) || DAY);
  });

  test('what is not a group or not an owner is not invited to', () => {
    const env = setup();
    for (const [group, owner] of [['', 'paul'], [G1, ''], [undefined, 'paul'], [G1, null], [42, 'paul']]) {
      assert.throws(() => env.invites.open(group, owner), TypeError);
    }
    // An account's row is a whole number, or none is said (a server with no accounts has none to say).
    for (const id of ['7', 7.5, NaN, {}, [7], true]) { assert.throws(() => env.invites.open(G1, 'paul', id), TypeError, JSON.stringify(id)); }
    assert.equal(env.invites.open(G2, 'paul').invite.ownerId, null);
    assert.equal(env.invites.open(G1, 'paul', 0).invite.ownerId, 0);
    env.invites.endAll();
    env.heard = 0;
    assert.equal(env.invites.size, 0);
    assert.equal(env.heard, 0);
  });
});

describe('multiroom invites: the code and the id', () => {
  test('a code is twelve characters that are not taken for each other, and is not the id', () => {
    const env = setup();
    for (let i = 0; i < 200; i++) {
      const { invite } = env.invites.open(`g${i}`, 'paul');
      assert.match(invite.code, /^[abcdefghjkmnpqrstuvwxyz23456789]{12}$/);
      assert.equal(isInviteCode(invite.code), true);
      assert.equal(invite.code.length, CODE_LENGTH);
      assert.ok(invite.id.length >= 20, 'the id is long enough that it is not guessed either');
      assert.notEqual(invite.id, invite.code);
      assert.equal(invite.id.includes(invite.code), false);
    }
  });

  test('every symbol of the alphabet is drawn, each from the whole of it', () => {
    const drawn = [];
    const env = setup({ randomInt: (below) => { drawn.push(below); return (drawn.length - 1) % below; } });
    const codes = [env.invites.open(G1, 'paul').invite.code, env.invites.open(G2, 'paul').invite.code, env.invites.open('c'.repeat(43), 'paul').invite.code];
    assert.deepEqual([...new Set(drawn)], [31], 'each character is one of all 31');
    assert.equal(new Set(codes.join('')).size, 31, 'and all 31 can come up');
    assert.equal(codes[0], 'abcdefghjkmn');
  });

  test('a code that is already an invite\'s is not given twice', () => {
    // Two invites, and a dice that says the same thing for the first code of the second.
    let turn = 0;
    const picks = [...new Array(12).fill(0), ...new Array(12).fill(0), ...new Array(12).fill(1)];
    const env = setup({ randomInt: () => picks[turn++] });
    assert.equal(env.invites.open(G1, 'paul').invite.code, 'a'.repeat(12));
    assert.equal(env.invites.open(G2, 'paul').invite.code, 'b'.repeat(12), 'the code that was taken is drawn again');
    assert.equal(turn, 36);
  });

  test('isInviteCode: the shape, and nothing about whether there is one', () => {
    for (const yes of ['abcdefghjkmn', '234567892345', 'z9z9z9z9z9z9']) { assert.equal(isInviteCode(yes), true, yes); }
    for (const no of ['', 'abcdefghjkm', 'abcdefghjkmnp', 'ABCDEFGHJKMN', 'abcdefghijkm', 'abcdefghjkl2', 'abcdefghjko2', 'abcdefghjk01', 'abcdefghjkm ', ' abcdefghjkm', 'abcdefgh-kmn', 'abcdefghjkm\n',
      'abcdefghjkmn\n', 'Ab3_-xyz', undefined, null, 123456789012, ['abcdefghjkmn'], { length: 12 }]) {
      assert.equal(isInviteCode(no), false, JSON.stringify(no));
    }
  });

  test('found by its group, its code and its id, and by nothing else', () => {
    const env = setup();
    const { invite } = env.invites.open(G1, 'paul');
    assert.equal(env.invites.of(G1), invite);
    assert.equal(env.invites.byCode(invite.code), invite);
    assert.equal(env.invites.byId(invite.id), invite);
    for (const wrong of [G2, invite.code, invite.id, undefined, null, '']) { assert.equal(env.invites.of(wrong), null, JSON.stringify(wrong)); }
    // A code is not an id and an id is not a code: a token gives away nothing that makes more tokens.
    assert.equal(env.invites.byCode(invite.id), null);
    assert.equal(env.invites.byId(invite.code), null);
    for (const wrong of [invite.code.toUpperCase(), `${invite.code} `, invite.code.slice(1), '', undefined, null, G1]) {
      assert.equal(env.invites.byCode(wrong), null, JSON.stringify(wrong));
      assert.equal(env.invites.byId(wrong), null, JSON.stringify(wrong));
    }
  });
});

describe('multiroom invites: how one ends', () => {
  test('ended: nothing finds it, and its group can be invited to anew', () => {
    const env = setup();
    const { invite } = env.invites.open(G1, 'paul');
    const kept = env.invites.open(G2, 'anna').invite;
    env.heard = 0;
    assert.equal(env.invites.end(G1), true);
    assert.equal(env.heard, 1);
    assert.deepEqual([env.invites.of(G1), env.invites.byCode(invite.code), env.invites.byId(invite.id)], [null, null, null]);
    assert.equal(env.invites.of(G2), kept, 'the other is not touched');
    assert.equal(env.invites.end(G1), false, 'there is none to end the second time');
    assert.equal(env.heard, 1, 'and nothing is said of that');
    const anew = env.invites.open(G1, 'paul');
    assert.equal(anew.created, true);
    assert.notEqual(anew.invite.code, invite.code);
    assert.notEqual(anew.invite.id, invite.id);
    assert.equal(env.invites.byId(invite.id), null, 'the old one\'s tokens are not the new one\'s');
  });

  test('its time is up: the clock says so, whether or not the timer has run', () => {
    const env = setup({ lifetimeMs: 60_000 });
    const { invite } = env.invites.open(G1, 'paul');
    env.heard = 0;
    env.at += 59_999;
    assert.equal(env.invites.byId(invite.id), invite, 'a millisecond before');
    env.at += 1;
    // (The timer has not run: a clock that was set forward, a process that slept.)
    assert.equal(env.invites.byId(invite.id), null, 'at its time');
    assert.equal(env.heard, 1, 'said once, by whoever noticed first');
    assert.deepEqual([env.invites.of(G1), env.invites.byCode(invite.code), env.invites.size], [null, null, 0]);
    assert.equal(env.timers.timeouts.size, 0, 'its timer went with it');
    assert.equal(env.heard, 1);
    const anew = env.invites.open(G1, 'paul');
    assert.equal(anew.created, true);
    assert.equal(anew.invite.expiresAt, env.at + 60_000);
  });

  test('its time is up: the timer ends it, and whoever follows hears of it then', () => {
    const env = setup({ lifetimeMs: 60_000 });
    const { invite } = env.invites.open(G1, 'paul');
    env.invites.open(G2, 'anna');
    env.heard = 0;
    assert.deepEqual([...env.timers.timeouts.values()].map((timer) => timer.ms), [60_000, 60_000]);
    env.at += 60_000;
    assert.equal(env.timers.fire(60_000), 2);
    assert.equal(env.heard, 2, 'one for each');
    assert.equal(env.invites.size, 0);
    assert.equal(env.invites.byId(invite.id), null);
  });

  test('a timer that runs early ends nothing, and is set again for what is left: the clock decides', () => {
    // (A timer counts by another clock than the one the time is read from, and over a day the two
    // drift apart: one that came a moment early ended nothing, and then nothing ended the invite
    // until somebody asked for it. A guest that waited on the state waited out its poll.)
    const env = setup({ lifetimeMs: 60_000 });
    const { invite } = env.invites.open(G1, 'paul');
    env.heard = 0;
    env.at += 59_998;
    assert.equal(env.timers.fire(60_000), 1);
    assert.equal(env.invites.byId(invite.id), invite);
    assert.equal(env.heard, 0);
    assert.deepEqual([...env.timers.timeouts.values()].map((timer) => timer.ms), [2], 'for the two milliseconds that are left');
    // Early again, by less than a millisecond can say: it is asked again in a millisecond, not in none.
    env.at += 2;
    env.at -= 0.5;
    assert.equal(env.timers.fire(2), 1);
    assert.deepEqual([env.invites.byId(invite.id), [...env.timers.timeouts.values()].map((timer) => timer.ms)], [invite, [1]]);
    env.at += 0.5;
    assert.equal(env.timers.fire(1), 1);
    assert.deepEqual([env.invites.byId(invite.id), env.invites.size, env.heard, env.timers.timeouts.size], [null, 0, 1, 0], 'at its time it goes, said once, and no timer is left');
    // A timer of an invite that is gone already (it was ended, and its group invited anew) does nothing to the new one.
    const stale = [];
    const late = setup({ lifetimeMs: 60_000, timers: { setTimeout: (fn, ms) => { stale.push(fn); return env.timers.setTimeout(fn, ms); }, clearTimeout: () => {} } });
    late.invites.open(G1, 'paul');
    late.invites.end(G1);
    const anew = late.invites.open(G1, 'paul').invite;
    late.heard = 0;
    late.at += 60_000 - 1;
    stale[0]();
    assert.deepEqual([late.invites.byId(anew.id), late.heard, stale.length], [anew, 0, 2], 'and sets no timer of its own');
  });

  test('keep: an invite whose group is not among those kept ends', () => {
    const env = setup();
    const one = env.invites.open(G1, 'paul').invite;
    const two = env.invites.open(G2, 'anna').invite;
    env.heard = 0;
    assert.equal(env.invites.keep(new Set([G1, G2, 'some-other-group'])), 0);
    assert.equal(env.heard, 0, 'nothing went, nothing is said');
    assert.equal(env.invites.keep(new Set([G2])), 1);
    assert.equal(env.heard, 1);
    assert.deepEqual([env.invites.of(G1), env.invites.byCode(one.code), env.invites.of(G2)], [null, null, two]);
    assert.equal(env.invites.endAll(), 1);
    assert.equal(env.invites.size, 0);
    assert.equal(env.heard, 2);
    assert.equal(env.timers.timeouts.size, 0, 'no timer is left behind');
    assert.equal(env.invites.endAll(), 0);
    assert.equal(env.heard, 2);
  });

  test('an account that is removed takes its invites with it: all of its own, and none of another account', () => {
    const env = setup();
    const mine = [env.invites.open(G1, 'paul', 7).invite, env.invites.open(G2, 'paul', 7).invite];
    const hers = env.invites.open('c'.repeat(43), 'anna', 9).invite;
    env.heard = 0;
    assert.equal(env.invites.endOwnedBy('nobody'), 0);
    assert.equal(env.invites.endOwnedBy('PAUL'), 0, 'a name is a name as it is written');
    assert.equal(env.heard, 0);
    assert.equal(env.invites.endOwnedBy('paul'), 2);
    assert.equal(env.heard, 1, 'said once for the lot');
    for (const invite of mine) { assert.deepEqual([env.invites.byId(invite.id), env.invites.byCode(invite.code), env.invites.of(invite.group)], [null, null, null]); }
    assert.equal(env.invites.byId(hers.id), hers);
    assert.deepEqual([...env.timers.timeouts.values()].length, 1, 'their timers went with them');
    assert.equal(env.invites.endOwnedBy('paul'), 0);
  });
});

describe('multiroom invites: who follows them, and how many there are', () => {
  test('a follower that throws is logged, and the invite is made all the same; one that left hears no more', () => {
    const env = setup();
    const warned = [];
    const was = winston.warn;
    winston.warn = (line) => { warned.push(String(line)); };
    try {
      env.invites.onChange(() => { throw new Error('a follower fell over'); });
      const { invite, created } = env.invites.open(G1, 'paul');
      assert.equal(created, true);
      assert.equal(env.invites.byId(invite.id), invite);
      assert.equal(env.heard, 1, 'the one before it was told');
      assert.deepEqual(warned, ['[multiroom] something that follows the invites failed: a follower fell over']);
      // One that left hears no more; and what was thrown with nothing to say for itself is said as what it is.
      env.off();
      env.invites.onChange(() => { throw new Error(''); });
      assert.equal(env.invites.end(G1), true);
      assert.equal(env.heard, 1);
      assert.deepEqual(warned.slice(1), ['[multiroom] something that follows the invites failed: a follower fell over', '[multiroom] something that follows the invites failed: Error']);
    } finally {
      winston.warn = was;
    }
  });

  test('there is room for so many, and an invite that ended makes room again', () => {
    const env = setup({ max: 3 });
    for (const group of ['g1', 'g2', 'g3']) { env.invites.open(group, 'paul'); }
    assert.throws(() => env.invites.open('g4', 'paul'), RangeError);
    assert.equal(env.invites.open('g2', 'paul').created, false, 'one that is there is still given');
    assert.equal(env.invites.size, 3);
    env.invites.end('g1');
    assert.equal(env.invites.open('g4', 'paul').created, true);
    assert.ok(MAX_INVITES >= 1100, 'more than the engine has groups');
  });

  test('one whose time is up makes room without anybody ending it', () => {
    const env = setup({ max: 1, lifetimeMs: 1000 });
    env.invites.open('g1', 'paul');
    env.at += 1000;
    assert.equal(env.invites.open('g1', 'paul').created, true, 'its own group');
    env.at += 1000;
    // Another group's, while the first one's timer is late: the one that is in the way is looked at, and goes.
    env.heard = 0;
    assert.equal(env.invites.open('g2', 'paul').created, true);
    assert.equal(env.invites.of('g1'), null);
    assert.equal(env.heard, 2, 'the one that went, and the one that was made');
    assert.equal(env.timers.timeouts.size, 1);
  });
});
