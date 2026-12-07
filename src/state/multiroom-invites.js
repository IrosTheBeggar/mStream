// Guest invites to multiroom groups (docs/multiroom-plan.md, section 5.2).
//
// The account a group belongs to can invite guests to it: a code, which is
// part of a link (/remote/<code>) and of the QR code for that link. Whoever
// opens the link trades the code for a guest token (src/api/multiroom-guest.js)
// and can then add music to that one group and control it, for as long as the
// invite lives.
//
// An invite lives until
//   - it is ended (by the group's owner, or by an admin),
//   - its group is deleted,
//   - the account that made it is removed,
//   - multiroom is switched off (switching it on again brings none back),
//   - its time is up (INVITE_MS after it was made), or
//   - the server process ends: invites are kept in memory and nowhere else.
// A group has one invite at most. Asking for a group's invite gives the one
// it has, and makes one only when it has none: a page that asks twice does
// not put the guests of the first out.
//
// WHAT IS KEPT HERE AND NOT IN THE TOKEN. A guest's token names its invite by
// id and says nothing else. Which group the invite is for, whose libraries a
// guest may look through and when it ends are all read from the invite, here,
// on every request: ending an invite ends every token that was made from it,
// at once.
//
// The CODE is what a guest is given, and the ID is what a token carries. They
// are two things so that a token, which rides in the address of every picture
// a guest's page loads, does not give away the code that makes more tokens.

import crypto from 'node:crypto';
import winston from 'winston';

// How long an invite lives: an evening and the morning after. (The variable
// is a test override, same pattern as MSTREAM_TEST_MULTIROOM_POLL_MS:
// production installs should never set it.)
export const INVITE_MS = Number(process.env.MSTREAM_TEST_MULTIROOM_INVITE_MS) || 24 * 60 * 60 * 1000;
// A code is typed by hand at worst (a link read off a screen), so: lower-case
// letters and digits, without the ones that are taken for each other (i, l,
// o, 0, 1). Twelve of 31 symbols are 59 bits: nobody finds one by trying.
// (A jukebox code is 8 characters; the two are told apart by their length.)
export const CODE_LENGTH = 12;
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const CODE = new RegExp(`^[${ALPHABET}]{${CODE_LENGTH}}$`);
// A group has one invite at most and the engine holds some 1,100 groups, so
// this is never reached by asking for invites: it bounds what a mistake
// elsewhere could make this hold.
export const MAX_INVITES = 2048;

/** Is this text shaped like an invite's code? (Not: is there such an invite.) */
export const isInviteCode = (value) => typeof value === 'string' && CODE.test(value);

/**
 * The invites of one server.
 *   now, timers, randomInt, randomBytes, lifetimeMs, max   for the unit tests
 *
 * An invite is { id, code, group, owner, ownerId, createdAt, expiresAt },
 * frozen. `owner` is the account's name and `ownerId` its row in the users
 * table: a name can be given to another account one day, a row's number is
 * never given twice. Whoever lets a guest in asks for both.
 *
 *   open(group, owner, ownerId)
 *                       → { invite, created }: the group's invite, made if it
 *                         has none. Throws RangeError when there is no room
 *   of(group)           → the group's invite, or null
 *   byCode(code)        → the invite a code is for, or null
 *   byId(id)            → the invite a token names, or null
 *   end(group)          → true if there was one to end
 *   keep(groups)        → end every invite whose group is not in this Set;
 *                         returns how many went
 *   endOwnedBy(owner)   → end every invite of the account of this name (it
 *                         has been removed); returns how many went
 *   endAll()            → end every invite; returns how many went
 *   onChange(fn)        → fn() whenever an invite is made or ends (its time
 *                         running out included); returns what takes it off
 *   size                how many live
 */
export function createInvites({
  now = Date.now, timers = { setTimeout, clearTimeout },
  randomInt = (below) => crypto.randomInt(below), randomBytes = (n) => crypto.randomBytes(n),
  lifetimeMs = INVITE_MS, max = MAX_INVITES,
} = {}) {
  const byGroup = new Map();
  const byCode = new Map();
  const byId = new Map();
  const ends = new WeakMap();  // invite → the timer that ends it when its time is up
  const listeners = new Set();

  function said() {
    for (const fn of [...listeners]) {
      try {
        fn();
      } catch (err) {
        // A listener's mistake is its own: the invite is made, or gone, all the same.
        winston.warn(`[multiroom] something that follows the invites failed: ${err?.message || err}`);
      }
    }
  }

  /** Take one out. Says nothing: whoever calls says it once for all it took out. */
  function forget(invite) {
    byGroup.delete(invite.group);
    byCode.delete(invite.code);
    byId.delete(invite.id);
    timers.clearTimeout(ends.get(invite));
  }

  /** `invite` if it is one and its time is not up; null otherwise. One whose time is up is taken out here. */
  function live(invite) {
    if (invite === undefined) { return null; }
    if (now() < invite.expiresAt) { return invite; }
    // (Its timer is late, or the clock was set forward: the clock decides, not the timer.)
    forget(invite);
    said();
    return null;
  }

  /**
   * When its time is up an invite goes by itself, and whoever follows the
   * invites hears of it then: a guest's page that waits for the state is
   * answered, and told that the invite has ended, not left waiting on a
   * state it may no longer see.
   *
   * A timer counts by another clock than the one `now` reads, and the two
   * drift apart a little in a day. A timer that comes a moment before the
   * time is up, as `now` has it, ends nothing (the clock decides), and is
   * set again for what is left: otherwise nothing would end the invite until
   * somebody asked for it.
   */
  function arm(invite) {
    const timer = timers.setTimeout(() => {
      if (byId.get(invite.id) === invite && live(invite) !== null) { arm(invite); }
    }, Math.max(1, invite.expiresAt - now()));
    timer?.unref?.();
    ends.set(invite, timer);
  }

  function newCode() {
    for (;;) {
      let code = '';
      for (let i = 0; i < CODE_LENGTH; i++) { code += ALPHABET[randomInt(ALPHABET.length)]; }
      if (!byCode.has(code)) { return code; }
    }
  }

  function open(group, owner, ownerId = null) {
    if (typeof group !== 'string' || group === '' || typeof owner !== 'string' || owner === '') { throw new TypeError('an invite is for a group, and is its owner\'s'); }
    if (ownerId !== null && !Number.isInteger(ownerId)) { throw new TypeError('an account\'s id is a whole number'); }
    const have = live(byGroup.get(group));
    if (have !== null) { return { invite: have, created: false }; }
    // No room: those whose time is up and whose timers are late go first.
    if (byGroup.size >= max) { for (const other of [...byGroup.values()]) { live(other); } }
    if (byGroup.size >= max) { throw new RangeError('there are too many invites on this server'); }
    const at = now();
    const invite = Object.freeze({ id: randomBytes(18).toString('base64url'), code: newCode(), group, owner, ownerId, createdAt: at, expiresAt: at + lifetimeMs });
    byGroup.set(group, invite);
    byCode.set(invite.code, invite);
    byId.set(invite.id, invite);
    arm(invite);
    said();
    return { invite, created: true };
  }

  function end(group) {
    const invite = byGroup.get(group);
    if (invite === undefined) { return false; }
    forget(invite);
    said();
    return true;
  }

  /** End every invite that `test` picks; said once for all of them. Returns how many went. */
  function endWhere(test) {
    const gone = [...byGroup.values()].filter(test);
    for (const invite of gone) { forget(invite); }
    if (gone.length > 0) { said(); }
    return gone.length;
  }

  return {
    open,
    of: (group) => live(byGroup.get(group)),
    byCode: (code) => live(byCode.get(code)),
    byId: (id) => live(byId.get(id)),
    end,
    keep: (groups) => endWhere((invite) => !groups.has(invite.group)),
    endOwnedBy: (owner) => endWhere((invite) => invite.owner === owner),
    endAll: () => endWhere(() => true),
    onChange(fn) { listeners.add(fn); return () => { listeners.delete(fn); }; },
    get size() { return byGroup.size; },
  };
}

// The server's own. It lives as long as the process: a soft reboot (a setting
// that was changed) takes the app down and puts it up again, and the groups
// come back with their queues; so do their invites.
export const invites = createInvites();
