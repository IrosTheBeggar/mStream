// The multiroom HTTP API: how anything but a speaker reaches the playback
// engine (docs/multiroom-plan.md, sections 4.3 and 4.7).
//
//   /api/v1/multiroom/state                 what there is, as a long-poll
//   /api/v1/multiroom/groups...             groups: make, rename, delete, who
//                                           is in them, transport, modes,
//                                           volume, and the queue
//   /api/v1/multiroom/speakers/:sid/...     one speaker: volume, mute, forget
//   /api/v1/admin/multiroom/status          the engine and the relay, for an admin
//
// The engine does what it is asked and knows nothing of accounts. Everything
// about WHO MAY ASK is decided here, and so is everything that needs the
// library: a client names tracks by their library paths, and this module
// turns each into what the engine plays (multiroom-items.js).
//
// WHO MAY DO WHAT (plan, decision 9):
//
//   - A group belongs to the account that made it. That account commands it:
//     plays it, edits its queue, says who is in it. An admin commands every
//     group. To everyone else it does not exist: every route answers "no such
//     group" for it, exactly as for an id that was never one, so ids cannot
//     be tried out.
//   - A speaker belongs to the account whose login connected it. An account
//     puts its own speakers into its own groups. A speaker that is another
//     account's is an admin's to place, and nobody else's. (The plan gives
//     that to holders of a per-user permission as well, for speakers that
//     belong to no account: the server's own sound card, paired devices.
//     There are none of those yet. Until there are, the permission would
//     only let one account start music on another's phone.)
//   - Nobody is kept in a group: an account can always take its own speaker
//     out of one, whoever the group belongs to, and can turn it down.
//   - An account makes a handful of groups, not all the server has room for.
//   - A guest (plan, section 5.2) came by an invite to ONE group, and does a
//     guest's part there: sees it, adds to its queue, removes from it, jumps
//     in it, plays, pauses, skips, seeks and sets the group's volume. Nothing
//     else of that group (not who is in it, not its name, not clearing it),
//     and nothing of any other. Which routes a guest may call is said where
//     each is mounted, below; one that does not say so is closed to guests.
//     An invite is its group's owner's to give, and the owner's or an
//     admin's to end (src/state/multiroom-invites.js).
//   - A jukebox session's guest, a shared-playlist link and a federation peer
//     reach none of this.
//
// WHAT AN ANSWER MAY SAY. The engine marks a request it refuses as a refusal
// (src/multiroom/ipc.js): that sentence was written to be shown, and it is
// passed on with a status to match. Anything else the engine fails at is a
// mistake of its own. Its message goes to the log and the client is told
// only that it failed. An engine that cannot be asked at all is one fixed
// sentence, whatever the reason: the reason can name where a program is on
// disk. Where a file is on disk is in no answer either: the engine never
// gives it back, and nothing here adds it.
//
// While multiroom is off, every route under /api/v1/multiroom answers 403,
// as other features that are switched off do.

import Joi from 'joi';
import winston from 'winston';
import * as config from '../state/config.js';
import * as multiroom from '../state/multiroom.js';
import WebError from '../util/web-error.js';
import { joiValidate } from '../util/validation.js';
import { createFeed } from '../state/multiroom-feed.js';
import { createPlayCounter } from '../state/multiroom-plays.js';
import { invites } from '../state/multiroom-invites.js';
import { ENDED } from './multiroom-guest.js';
import { resolveItems, MAX_FILES } from './multiroom-items.js';
import { status as relayStatus } from './multiroom.js';
import { MAX_DURATION_MS } from '../multiroom/queue.js';

export const PREFIX = '/api/v1/multiroom';
// What clients gate on (src/api/server-info.js `features.multiroom`). A
// change to what a route takes or answers that an older client would trip
// over raises it.
export const API_GENERATION = 1;
// The groups one account makes. The engine has room for 64 made by hand on
// the whole server (src/multiroom/groups.js MAX_GROUPS): without a limit of
// its own, one account could make them all and leave the others with none.
// (The group every account has without making it is not one of these.)
export const MAX_GROUPS_PER_ACCOUNT = 8;
// What one request may hand the engine to queue, as the engine gets it: a
// request is one line there, of 8 MiB at most (src/multiroom/ipc.js). A
// thousand tracks whose paths are as long as paths get are more than that.
export const MAX_ADD_BYTES = 6 * 1024 * 1024;
// And what one request of a GUEST's may: an album, not a library.
export const MAX_GUEST_FILES = 100;
// A client that follows the state asks again as soon as it has an answer. An
// error is an answer too, so one is held back for this long, whatever the
// error: without it, a client that does not wait by itself would ask as fast
// as the network lets it for as long as the engine is away, or is wrong.
export const ERROR_HOLD_MS = 1000;

const GROUP_ID = /^[A-Za-z0-9_-]{43}$/;
const MAX_ID_BYTES = 128;
const MAX_IDS = 1000;
// A refusal's kind (src/multiroom/groups.js `refusal`) as an HTTP status.
const STATUS = Object.freeze({ invalid: 400, 'not-found': 404, conflict: 409, unavailable: 503 });
const UNAVAILABLE = 'The multiroom engine is not available right now; try again shortly';
// Why the engine could not be asked is logged once for each reason, and again
// when it has lasted this long: every waiting tab asks again a second later.
const DOWN_LOG_EVERY_MS = 60000;

// ── who may do what ─────────────────────────────────────────────────────────

/**
 * Is this a guest: somebody with no account, here by a code? A guest carries
 * the name of the account that let it in (src/api/auth.js,
 * src/api/multiroom-guest.js), so nothing below may take that name for the
 * account. Each of the three rules asks this first.
 */
export const isGuest = (user) => user?.guest === true;
/** The invite a guest of a multiroom group came by ({ id, group }), or null: an account, or a jukebox session's guest. */
export const inviteOf = (user) => (isGuest(user) && user.invite !== null && typeof user.invite === 'object'
  && typeof user.invite.id === 'string' && typeof user.invite.group === 'string' ? user.invite : null);

/**
 * May this caller command this group: play it, edit its queue? An account,
 * its own, and an admin any; a guest, the one group its invite is for. (What
 * a guest may do there is less than what its owner may: the routes say.)
 */
export const commands = (user, group) => (isGuest(user)
  ? inviteOf(user) !== null && inviteOf(user).group === group.id && group.owner === user.username
  : user.admin === true || group.owner === user.username);
/** Is this speaker one of this account's own: was it connected with its login? (A guest has none.) */
export const owns = (user, speaker) => !isGuest(user) && speaker.user === user.username;
/** May this account put this speaker into a group? Its own; an admin, any; a guest, none. */
export const mayPlace = (user, speaker) => !isGuest(user) && (user.admin === true || owns(user, speaker));

/**
 * A queue item as a guest is shown it: what it is, and not who queued it
 * (`by` is an account's name; a guest knows its host's and is told no
 * other's, so it is told none).
 */
export const unsigned = (item) => (item !== null && typeof item === 'object' ? { ...item, by: null } : item);

/**
 * The account behind a request, or a 403 for what is not one: a guest, a
 * shared-playlist link, a federation credential, a request with no account
 * at all. The page a group is played from starts here (multiroom-page.js),
 * and so does every multiroom route that is not also a guest's.
 */
export function accountOf(req) {
  const user = req.user;
  if (!user || typeof user.username !== 'string' || user.username === '' || user.federation === true) { throw new WebError('Forbidden', 403); }
  if (isGuest(user)) { throw new WebError(inviteOf(user) === null ? 'not available in a jukebox session' : 'not available to a guest', 403); }
  // A shared-playlist link is for the tracks of one playlist. Which paths it may ask for is the
  // wall's to decide; these routes are refused here as well, whatever the wall made of it.
  if (req.sharedPlaylistId !== undefined) { throw new WebError('Forbidden', 403); }
  return user;
}

/**
 * Whoever may ask the multiroom API anything at all: an account, or a guest
 * of a multiroom group. Every multiroom route starts here.
 */
export function callerOf(req) {
  const user = req.user;
  if (inviteOf(user) !== null && typeof user.username === 'string' && user.username !== '' && user.federation !== true && req.sharedPlaylistId === undefined) { return user; }
  return accountOf(req);
}

/**
 * The state as this caller may see it. An account: its own groups, its own
 * speakers and the speakers in its groups; an admin, all of it. A guest: the
 * group it was invited to, and no speaker, by name or by id (whose phone is
 * in the kitchen is not a guest's to know; how many are listening is in the
 * group), and of the track it is on, not which account queued it.
 */
export function visibleState(state, user) {
  if (isGuest(user)) {
    return {
      ...state,
      groups: state.groups.filter((group) => commands(user, group)).map((group) => ({ ...group, speakers: [], current: unsigned(group.current) })),
      speakers: [],
    };
  }
  if (user.admin === true) { return state; }
  const groups = state.groups.filter((group) => commands(user, group));
  const mine = new Set(groups.map((group) => group.id));
  const speakers = state.speakers.filter((speaker) => owns(user, speaker) || mine.has(speaker.group));
  return { ...state, groups, speakers };
}

// ── what a request may hold ─────────────────────────────────────────────────

// A body is JSON: a number in it is a number, not the text of one. (What
// rides in the address is text and nothing else, so `since`, `from` and
// `limit` are read from it.)
const number = () => Joi.number().strict();
const id = Joi.string().min(1).max(MAX_ID_BYTES);
const ids = Joi.array().items(id).max(MAX_IDS).unique();
const position = number().min(0).max(MAX_DURATION_MS);
const SCHEMAS = Object.freeze({
  none: Joi.object({}),
  state: Joi.object({ since: Joi.number().integer().min(0) }).unknown(true),
  name: Joi.object({ name: Joi.string().min(1).max(256).required() }),
  speakers: Joi.object({ add: ids.default([]), remove: ids.default([]) }),
  play: Joi.object({ positionMs: position }),
  // `item`: the track the place is in. A seek that names one is refused when the group is on another by then.
  seek: Joi.object({ positionMs: position.required(), item: id }),
  repeat: Joi.object({ mode: Joi.string().valid('off', 'one', 'all').required() }),
  shuffle: Joi.object({ on: Joi.boolean().strict().required() }),
  volume: Joi.object({ volume: number().min(0).max(100).required() }),
  mute: Joi.object({ muted: Joi.boolean().strict().required() }),
  page: Joi.object({ from: Joi.number().integer().min(0), limit: Joi.number().integer().min(1).max(500) }).unknown(true),
  add: Joi.object({
    files: Joi.array().items(Joi.string().min(1).max(1024)).min(1).max(MAX_FILES).required(),
    at: Joi.alternatives().try(number().integer().min(0), Joi.string().valid('next')),
    play: Joi.boolean().strict().default(false),
    start: Joi.boolean().strict().default(false),
  }),
  remove: Joi.object({ ids: ids.min(1).required() }),
  move: Joi.object({ id: id.required(), to: number().integer().min(0).required() }),
  one: Joi.object({ id: id.required() }),
});
// The token may ride in the body (src/api/auth.js): it is the wall's, not the route's.
const bodyOf = (req) => {
  const { token: _token, ...body } = req.body !== null && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  return body;
};
const read = (schema, value) => joiValidate(schema, value).value;

const defaultDeps = {
  enabled: () => config.program?.multiroom?.enabled === true,
  request: (cmd, params) => multiroom.request(cmd, params),
  events: multiroom.events,
  engineStatus: () => multiroom.status(),
  relayStatus: () => relayStatus(),
  resolve: (files, user) => resolveItems(files, user),
  invites,
  now: () => Date.now(),
  timers: { setTimeout, clearTimeout },
  feed: {},    // what createFeed takes besides the events, the request, the clock and the timers
};

/**
 * The API over one engine controller. `overrides` are for the unit tests.
 * Returns { mount(app), close(), feed }.
 */
export function createControl(overrides = {}) {
  const deps = { ...defaultDeps, ...overrides };
  const downSaid = new Map();   // why the engine could not be asked → when that was last logged
  const holds = new Set();      // answers held back a moment: each a function that ends its hold now
  const who = callerOf;

  /** The engine could not be asked: the reason for the log, one sentence for the client. */
  function unavailable(cmd, err) {
    const at = deps.now();
    const quiet = at - (downSaid.get(err.message) ?? Number.NEGATIVE_INFINITY) < DOWN_LOG_EVERY_MS;
    if (!quiet) {
      if (downSaid.size >= 64) { downSaid.clear(); }
      downSaid.set(err.message, at);
    }
    winston[quiet ? 'debug' : 'warn'](`[multiroom] the engine could not be asked (${cmd}): ${err.message}`);
    return new WebError(UNAVAILABLE, 503);
  }

  /** Ask the engine. A refusal is passed on as it was said; a failure is not. */
  async function ask(cmd, params = {}) {
    try {
      return await deps.request(cmd, params);
    } catch (err) {
      if (err instanceof WebError) { throw unavailable(cmd, err); }   // the engine is off, down or silent
      if (err?.refused === true) { throw new WebError(err.message, STATUS[err.reason] ?? 400); }
      // (The engine has logged where it went wrong. Its message may name what no client should see.)
      winston.error(`[multiroom] the engine failed at ${cmd}: ${String(err?.message || err).slice(0, 500)}`);
      throw new WebError('The multiroom engine could not do that', 500);
    }
  }

  const feed = createFeed({
    events: deps.events, now: deps.now, timers: deps.timers,
    // Through ask(): what the feed fails with is what a client may be told.
    request: (cmd, params) => ask(cmd, params),
    closedError: () => new WebError('The server is restarting', 503),
    ...deps.feed,
  });

  // An invite that is made or ends is a change to what the state shows (which
  // groups have guests), and the end of what a waiting guest may be shown:
  // everyone who waits is answered.
  const offInvites = deps.invites.onChange(() => { feed.touch(); });
  // A group that is no more takes its invite with it. Deleting one by its
  // route ends it there and then (below); this is for a group that went any
  // other way (an engine that came back without it). Only what the engine
  // SAYS, of itself, is gone by: a state that was asked for is the feed's.
  const onEngineEvent = (message) => {
    if (message?.event !== 'state' || !Array.isArray(message.state?.groups)) { return; }
    const ended = deps.invites.keep(new Set(message.state.groups.map((group) => group.id)));
    if (ended > 0) { winston.info(`[multiroom] ${ended} invite(s) ended: the group is no more`); }
  };
  deps.events.on('engine-event', onEngineEvent);

  /** The state as the engine holds it now. Asked, not remembered: what was true a moment ago decides nothing. */
  const look = async () => (await ask('state.get')).state;

  /**
   * The state as an answer shows it to this caller: what it may see, and for
   * an account, which of those groups have guests invited (`invited`). The
   * code is not in it: that is asked for, by the one who may (the invite route).
   */
  function shownTo(state, user) {
    const view = visibleState(state, user);
    if (isGuest(user)) { return view; }
    return { ...view, groups: view.groups.map((group) => ({ ...group, invited: deps.invites.of(group.id) !== null })) };
  }

  /** The group a route names, by its id or as "default" (the account's own, made the first time). Undefined when there is none. */
  async function findGroup(req, user) {
    let gid = req.params.gid;
    // A guest names the group it was invited to, by its id, and no other.
    // Before the engine is asked anything: "default" would make the group
    // of the account whose name the guest carries.
    if (isGuest(user) && gid !== inviteOf(user)?.group) { return { state: null, group: undefined }; }
    if (gid === 'default') {
      gid = (await ask('group.default', { user: user.username })).group;
    } else if (typeof gid !== 'string' || !GROUP_ID.test(gid)) {
      return { state: null, group: undefined };
    }
    const state = await look();
    return { state, group: state.groups.find((group) => group.id === gid) };
  }

  /**
   * A guest whose invite ended while its request was under way is told so,
   * and its request goes no further: the wall let it in a moment ago, and
   * between the wall and here the engine was asked something, which takes a
   * moment (and a guest that waits on the state, half a minute).
   */
  function stillInvited(user) {
    const invite = inviteOf(user);
    if (invite !== null && deps.invites.byId(invite.id) === null) { throw new WebError(ENDED, 401); }
  }

  /** The group a route names, for an account that commands it. Anyone else's is "no such group". */
  async function groupFor(req) {
    const user = who(req);
    const { state, group } = await findGroup(req, user);
    stillInvited(user);
    if (group === undefined || !commands(user, group)) { throw new WebError('no such group', 404); }
    return { user, state, group };
  }

  /** The speaker a route names, for an account that may set it: its own, one in a group it commands, any for an admin. */
  async function speakerFor(req, { own = false } = {}) {
    const user = who(req);
    const sid = req.params.sid;
    const state = typeof sid === 'string' && sid !== '' && Buffer.byteLength(sid, 'utf8') <= MAX_ID_BYTES ? await look() : null;
    const speaker = state?.speakers.find((entry) => entry.id === sid);
    const group = speaker === undefined || speaker.group === null ? undefined : state.groups.find((entry) => entry.id === speaker.group);
    const allowed = speaker !== undefined
      && (user.admin === true || owns(user, speaker) || (!own && group !== undefined && commands(user, group)));
    if (!allowed) { throw new WebError('no such speaker', 404); }
    return { user, speaker };
  }

  /** A route that sends one command about a group: `params(body)` is what goes with the group's id. */
  const groupCommand = (cmd, schema = SCHEMAS.none, params = (body) => body) => async (req, res) => {
    const body = read(schema, bodyOf(req));
    const { group } = await groupFor(req);
    res.json(await ask(cmd, { group: group.id, ...params(body) }));
  };

  /** Wait `ms`; less, if the client goes away or this control is closed before that. */
  function pause(res, ms) {
    return new Promise((resolve) => {
      let timer = null;
      const end = () => {
        if (!holds.delete(end)) { return; }
        deps.timers.clearTimeout(timer);
        resolve();
      };
      holds.add(end);
      timer = deps.timers.setTimeout(end, ms);
      timer?.unref?.();
      res.on('close', end);
    });
  }

  function mount(app) {
    app.use(PREFIX, (req, _res, next) => {
      if (!deps.enabled()) { throw new WebError('Multiroom is not enabled on this server', 403); }
      who(req);
      next();
    });

    // Every route below is mounted through this, and says here whether a
    // guest may call it: `{ guest: true }`. One that says nothing is closed
    // to guests, so a route that is added later is closed until somebody
    // decides otherwise. (What a guest may do with the group it names is
    // then the same check an account gets: commands(), in groupFor().)
    const route = (method, path, handler, { guest = false } = {}) => {
      app[method](`${PREFIX}${path}`, (req, res, next) => {
        if (isGuest(req.user) && !guest) { throw new WebError('not available to a guest', 403); }
        return handler(req, res, next);
      });
    };
    const GUEST = { guest: true };

    // ── the state ─────────────────────────────────────────────────────────

    route('get', '/state', async (req, res) => {
      const user = who(req);
      const { since } = read(SCHEMAS.state, req.query || {});
      if (since === undefined) {
        // Asked plainly: as the engine holds it this moment. (What a waiting
        // client is shown trails a change by the moment the engine takes to
        // say it, which a request made right after a command would notice.)
        const { rev, state } = await feed.fresh();
        stillInvited(user);
        return res.json({ rev, now: deps.now(), state: shownTo(state, user) });
      }
      // A client that went away before this ran: its 'close' has been and gone, and nothing would let go of the wait.
      if (res.destroyed === true || res.writableEnded === true) { return undefined; }
      // How many may wait is counted for each account, and for each invite by
      // itself: a room full of guests does not use up what their host's own
      // pages wait with. (The invite's own object: no account's name is that.)
      const invite = inviteOf(user);
      const held = invite === null ? null : deps.invites.byId(invite.id);
      if (invite !== null && held === null) { throw new WebError(ENDED, 401); }
      const waiting = feed.wait(since, invite === null ? user.username : held);
      let gone = false;
      // (Also emitted when the answer has been sent: letting go of nothing is harmless.)
      res.on('close', () => { gone = true; waiting.cancel(); });
      await waiting.done;
      if (gone) { return undefined; }
      // This request passed the wall up to half a minute ago.
      stillInvited(user);
      let shown;
      try {
        shown = await feed.current();
      } catch (err) {
        // Whatever went wrong, this client will ask again, so it is not told at once: ask again, but not
        // now. (Unless it has gone meanwhile, or the server is going: then there is nobody to slow down.)
        res.set('Retry-After', String(Math.ceil(ERROR_HOLD_MS / 1000)));
        if (!feed.closed && !gone) { await pause(res, ERROR_HOLD_MS); }
        if (gone) { return undefined; }
        // A mistake is the server's error handler's to answer, and to log.
        if (!(err instanceof WebError) || err.status !== 503) { throw err; }
        // An engine that is not there is answered here: the error handler logs every 503 as an error,
        // and a tab that follows the state gets one of these a second for as long as the engine is
        // away. Why it is away is in the log already (unavailable(), above, and the controller's own lines).
        return res.status(503).json({ error: err.message });
      }
      // And once more. What the feed holds it gives at once, but after the engine has come back it
      // holds nothing and has to ask: that takes a moment, and an invite can end in it.
      stillInvited(user);
      // `now` beside the state's own `at`: a playing group's position has moved on by the difference.
      return res.json({ rev: shown.rev, now: deps.now(), state: shownTo(shown.state, user) });
    }, GUEST);

    // ── groups ────────────────────────────────────────────────────────────

    route('post', '/groups', async (req, res) => {
      const user = who(req);
      const { name } = read(SCHEMAS.name, bodyOf(req));
      const params = { owner: user.username, name };
      // How many an account may make is said here and counted by the engine, where two requests at
      // once cannot both be the last one allowed. An admin, who can delete anyone's, is not counted.
      if (user.admin !== true) { params.max = MAX_GROUPS_PER_ACCOUNT; }
      res.json(await ask('group.create', params));
    });
    route('post', '/groups/default', async (req, res) => {
      const user = who(req);
      read(SCHEMAS.none, bodyOf(req));
      res.json(await ask('group.default', { user: user.username }));
    });
    route('delete', '/groups/:gid', async (req, res) => {
      read(SCHEMAS.none, bodyOf(req));
      const { group } = await groupFor(req);
      const answer = await ask('group.delete', { group: group.id });
      // Its invite goes with it: a guest of a group that is no more is a guest of nothing.
      deps.invites.end(group.id);
      res.json(answer);
    });
    route('post', '/groups/:gid/rename', groupCommand('group.rename', SCHEMAS.name));

    // ── guests ────────────────────────────────────────────────────────────

    // The group's invite, made if it has none: the code a guest's link holds
    // (/remote/<code>), and when it ends. Asked for again, it is the same
    // one: showing the code a second time does not put the guests of the
    // first out. The owner's alone to ask for, not an admin's: an invite
    // lends what the OWNER may read, and commanding a group is not that.
    route('post', '/groups/:gid/invite', async (req, res) => {
      read(SCHEMAS.none, bodyOf(req));
      const { user, group } = await groupFor(req);
      if (group.owner !== user.username) { throw new WebError('only the account a group belongs to can invite guests to it', 403); }
      let opened;
      try {
        // With the account's own row, not only its name: a guest is let in for as long as THIS account is there.
        opened = deps.invites.open(group.id, group.owner, Number.isInteger(user.id) ? user.id : null);
      } catch (err) {
        if (!(err instanceof RangeError)) { throw err; }
        throw new WebError(err.message, 409);
      }
      if (opened.created) { winston.info(`[multiroom] ${JSON.stringify(user.username)} invited guests to a group`); }
      res.json({ code: opened.invite.code, expiresAt: opened.invite.expiresAt });
    });
    // End it: every guest that came by it is out, at once. The owner's to do, and an admin's.
    route('delete', '/groups/:gid/invite', async (req, res) => {
      read(SCHEMAS.none, bodyOf(req));
      const { user, group } = await groupFor(req);
      if (deps.invites.end(group.id)) { winston.info(`[multiroom] ${JSON.stringify(user.username)} ended the invite to a group`); }
      res.json({});
    });

    route('post', '/groups/:gid/speakers', async (req, res) => {
      const user = who(req);
      const { add, remove } = read(SCHEMAS.speakers, bodyOf(req));
      if (add.length === 0 && remove.length === 0) { throw new WebError('nothing to add or remove', 400); }
      const { state, group } = await findGroup(req, user);
      const speakers = new Map((state?.speakers ?? []).map((speaker) => [speaker.id, speaker]));
      const commander = group !== undefined && commands(user, group);
      if (!commander) {
        // Not a group this account commands. One thing it may still do there:
        // take its own speakers out. Nobody is kept in a group.
        const leaving = group !== undefined && add.length === 0
          && remove.every((sid) => { const speaker = speakers.get(sid); return speaker !== undefined && owns(user, speaker) && speaker.group === group.id; });
        if (!leaving) { throw new WebError('no such group', 404); }
      }
      const seen = visibleState(state, user).speakers;
      for (const sid of add) {
        const speaker = speakers.get(sid);
        if (speaker === undefined || !seen.includes(speaker)) { throw new WebError('no such speaker', 404); }
        if (!mayPlace(user, speaker)) { throw new WebError('that speaker belongs to another account', 403); }
      }
      const answer = await ask('group.speakers', { group: group.id, add, remove });
      if (commander) { return res.json(answer); }
      // Who else is in a group that is not this account's is not this account's to know:
      // it is told which of its own speakers are still there.
      return res.json({ speakers: answer.speakers.filter((sid) => { const speaker = speakers.get(sid); return speaker !== undefined && owns(user, speaker); }) });
    });

    // ── transport, modes, volume ──────────────────────────────────────────

    // A guest plays, pauses, skips, seeks and sets the volume, as a jukebox's
    // guest could. Stopping, and how the queue repeats and shuffles, are the
    // host's.
    route('post', '/groups/:gid/play', groupCommand('play', SCHEMAS.play), GUEST);
    route('post', '/groups/:gid/pause', groupCommand('pause'), GUEST);
    route('post', '/groups/:gid/stop', groupCommand('stop'));
    route('post', '/groups/:gid/next', groupCommand('next'), GUEST);
    route('post', '/groups/:gid/previous', groupCommand('previous'), GUEST);
    route('post', '/groups/:gid/seek', groupCommand('seek', SCHEMAS.seek), GUEST);
    route('post', '/groups/:gid/repeat', groupCommand('repeat', SCHEMAS.repeat));
    route('post', '/groups/:gid/shuffle', groupCommand('shuffle', SCHEMAS.shuffle));
    route('post', '/groups/:gid/volume', groupCommand('group.volume', SCHEMAS.volume), GUEST);

    // ── the queue ─────────────────────────────────────────────────────────

    // A guest reads the queue, adds to it, removes from it and jumps in it.
    // Moving a track and clearing the queue are the host's.
    route('get', '/groups/:gid/queue', async (req, res) => {
      const { from, limit } = read(SCHEMAS.page, req.query || {});
      const { user, group } = await groupFor(req);
      const page = await ask('queue.get', { group: group.id, from, limit });
      // (The engine took a moment to answer: a guest whose invite ended in it is not shown the queue.)
      stillInvited(user);
      // A guest is shown what is queued, and not which account queued it.
      res.json(isGuest(user) && Array.isArray(page?.items) ? { ...page, items: page.items.map(unsigned) } : page);
    }, GUEST);
    route('post', '/groups/:gid/queue/add', async (req, res) => {
      const { files, at, play, start } = read(SCHEMAS.add, bodyOf(req));
      // A guest's page queues a track at a press. A thousand to a request is an account's album
      // collection, and from somebody who came by a link it is a thousand lookups for one request.
      if (isGuest(who(req)) && files.length > MAX_GUEST_FILES) { throw new WebError(`a guest queues at most ${MAX_GUEST_FILES} tracks at a time`, 400); }
      const { user, group } = await groupFor(req);
      const { items, skipped } = await deps.resolve(files, user);
      // Nothing of it can be played: the queue is as it was, and the answer says why for each.
      if (items.length === 0) { return res.json({ ids: [], skipped }); }
      // Measured as it goes to the engine: more than its line takes would never be answered.
      if (Buffer.byteLength(JSON.stringify(items), 'utf8') > MAX_ADD_BYTES) { throw new WebError('that is more than one request can queue: send fewer tracks at a time', 400); }
      // (Looking the tracks up took a moment as well.)
      stillInvited(user);
      const { ids: added } = await ask('queue.add', { group: group.id, items, at, play, start });
      return res.json({ ids: added, skipped });
    }, GUEST);
    route('post', '/groups/:gid/queue/remove', groupCommand('queue.remove', SCHEMAS.remove), GUEST);
    route('post', '/groups/:gid/queue/move', groupCommand('queue.move', SCHEMAS.move));
    route('post', '/groups/:gid/queue/play', groupCommand('queue.play', SCHEMAS.one), GUEST);
    route('post', '/groups/:gid/queue/clear', groupCommand('queue.clear'));

    // ── one speaker ───────────────────────────────────────────────────────

    route('post', '/speakers/:sid/volume', async (req, res) => {
      const { volume } = read(SCHEMAS.volume, bodyOf(req));
      const { speaker } = await speakerFor(req);
      res.json(await ask('speaker.volume', { speaker: speaker.id, volume }));
    });
    route('post', '/speakers/:sid/mute', async (req, res) => {
      const { muted } = read(SCHEMAS.mute, bodyOf(req));
      const { speaker } = await speakerFor(req);
      res.json(await ask('speaker.mute', { speaker: speaker.id, muted }));
    });
    // Stop remembering one that is not connected. Its own account's to say, not its group's:
    // whoever commands the group can take it out of the group, which is all the group has of it.
    route('post', '/speakers/:sid/forget', async (req, res) => {
      read(SCHEMAS.none, bodyOf(req));
      const { speaker } = await speakerFor(req, { own: true });
      res.json(await ask('speaker.forget', { speaker: speaker.id }));
    });

    // ── for an admin (behind the admin API's own gate, src/api/admin.js) ──

    app.get('/api/v1/admin/multiroom/status', (req, res) => {
      res.json({ ...deps.engineStatus(), relay: deps.relayStatus(), waiting: feed.waiting });
    });
  }

  /** The server is stopping or rebooting: answer whoever is waiting, and stop listening to the engine. */
  function close() {
    offInvites();
    deps.events.off('engine-event', onEngineEvent);
    feed.close();
    for (const end of [...holds]) { end(); }
  }

  return { mount, close, feed };
}

// ── The server's own ───────────────────────────────────────────────────────

let control = null;
// What counts plays (src/state/multiroom-plays.js) listens to the engine for
// as long as this process lives, not for as long as one boot of the app. A
// soft reboot stops the engine, the engine ends every open play as it goes,
// and those ends arrive after that boot's routes have been taken down: a
// counter that went with the routes never heard them.
let plays = null;

/** Called at every boot and soft reboot, with that boot's app. */
export function setup(mstream) {
  stop();
  if (plays === null) { plays = createPlayCounter({ events: multiroom.events }); }
  // The invites outlive a boot of the app (src/state/multiroom-invites.js).
  // A boot that finds multiroom switched off ends them all: whoever switched
  // it off has put the guests out, and switching it on again an hour later
  // must not let them back in.
  if (!defaultDeps.enabled()) {
    const ended = invites.endAll();
    if (ended > 0) { winston.info(`[multiroom] ${ended} invite(s) ended: multiroom is switched off`); }
  }
  control = createControl();
  control.mount(mstream);
}

/** Safe to call when not set up. (What counts plays is left listening: see above.) */
export function stop() {
  if (control) { control.close(); control = null; }
}
