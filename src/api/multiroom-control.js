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
//   - A remote-control guest, a shared-playlist link and a federation peer
//     reach none of this. (Guests get a group of their own to control in a
//     later step of the plan.)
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

/** May this account command this group: play it, edit its queue, say who is in it? */
export const commands = (user, group) => user.admin === true || group.owner === user.username;
/** Is this speaker one of this account's own: was it connected with its login? */
export const owns = (user, speaker) => speaker.user === user.username;
/** May this account put this speaker into a group? Its own; an admin, any. */
export const mayPlace = (user, speaker) => user.admin === true || owns(user, speaker);

/**
 * The account behind a request, or a 403 for what is not one: a
 * remote-control guest, a shared-playlist link, a federation credential, a
 * request with no account at all. Every multiroom route starts here, and so
 * does the page a group is played from (multiroom-page.js).
 */
export function accountOf(req) {
  const user = req.user;
  if (!user || typeof user.username !== 'string' || user.username === '' || user.federation === true) { throw new WebError('Forbidden', 403); }
  if (user.jukebox === true) { throw new WebError('not available in a jukebox session', 403); }
  // A shared-playlist link is for the tracks of one playlist. Which paths it may ask for is the
  // wall's to decide; these routes are refused here as well, whatever the wall made of it.
  if (req.sharedPlaylistId !== undefined) { throw new WebError('Forbidden', 403); }
  return user;
}

/**
 * The state as this account may see it: its own groups, its own speakers and
 * the speakers in its groups. An admin sees all of it.
 */
export function visibleState(state, user) {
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
  const who = accountOf;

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

  /** The state as the engine holds it now. Asked, not remembered: what was true a moment ago decides nothing. */
  const look = async () => (await ask('state.get')).state;

  /** The group a route names, by its id or as "default" (the account's own, made the first time). Undefined when there is none. */
  async function findGroup(req, user) {
    let gid = req.params.gid;
    if (gid === 'default') {
      gid = (await ask('group.default', { user: user.username })).group;
    } else if (typeof gid !== 'string' || !GROUP_ID.test(gid)) {
      return { state: null, group: undefined };
    }
    const state = await look();
    return { state, group: state.groups.find((group) => group.id === gid) };
  }

  /** The group a route names, for an account that commands it. Anyone else's is "no such group". */
  async function groupFor(req) {
    const user = who(req);
    const { state, group } = await findGroup(req, user);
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

    // ── the state ─────────────────────────────────────────────────────────

    app.get(`${PREFIX}/state`, async (req, res) => {
      const user = who(req);
      const { since } = read(SCHEMAS.state, req.query || {});
      if (since === undefined) {
        // Asked plainly: as the engine holds it this moment. (What a waiting
        // client is shown trails a change by the moment the engine takes to
        // say it, which a request made right after a command would notice.)
        const { rev, state } = await feed.fresh();
        return res.json({ rev, now: deps.now(), state: visibleState(state, user) });
      }
      // A client that went away before this ran: its 'close' has been and gone, and nothing would let go of the wait.
      if (res.destroyed === true || res.writableEnded === true) { return undefined; }
      const waiting = feed.wait(since, user.username);
      let gone = false;
      // (Also emitted when the answer has been sent: letting go of nothing is harmless.)
      res.on('close', () => { gone = true; waiting.cancel(); });
      await waiting.done;
      if (gone) { return undefined; }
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
      // `now` beside the state's own `at`: a playing group's position has moved on by the difference.
      return res.json({ rev: shown.rev, now: deps.now(), state: visibleState(shown.state, user) });
    });

    // ── groups ────────────────────────────────────────────────────────────

    app.post(`${PREFIX}/groups`, async (req, res) => {
      const user = who(req);
      const { name } = read(SCHEMAS.name, bodyOf(req));
      const params = { owner: user.username, name };
      // How many an account may make is said here and counted by the engine, where two requests at
      // once cannot both be the last one allowed. An admin, who can delete anyone's, is not counted.
      if (user.admin !== true) { params.max = MAX_GROUPS_PER_ACCOUNT; }
      res.json(await ask('group.create', params));
    });
    app.post(`${PREFIX}/groups/default`, async (req, res) => {
      const user = who(req);
      read(SCHEMAS.none, bodyOf(req));
      res.json(await ask('group.default', { user: user.username }));
    });
    app.delete(`${PREFIX}/groups/:gid`, groupCommand('group.delete'));
    app.post(`${PREFIX}/groups/:gid/rename`, groupCommand('group.rename', SCHEMAS.name));

    app.post(`${PREFIX}/groups/:gid/speakers`, async (req, res) => {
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

    app.post(`${PREFIX}/groups/:gid/play`, groupCommand('play', SCHEMAS.play));
    app.post(`${PREFIX}/groups/:gid/pause`, groupCommand('pause'));
    app.post(`${PREFIX}/groups/:gid/stop`, groupCommand('stop'));
    app.post(`${PREFIX}/groups/:gid/next`, groupCommand('next'));
    app.post(`${PREFIX}/groups/:gid/previous`, groupCommand('previous'));
    app.post(`${PREFIX}/groups/:gid/seek`, groupCommand('seek', SCHEMAS.seek));
    app.post(`${PREFIX}/groups/:gid/repeat`, groupCommand('repeat', SCHEMAS.repeat));
    app.post(`${PREFIX}/groups/:gid/shuffle`, groupCommand('shuffle', SCHEMAS.shuffle));
    app.post(`${PREFIX}/groups/:gid/volume`, groupCommand('group.volume', SCHEMAS.volume));

    // ── the queue ─────────────────────────────────────────────────────────

    app.get(`${PREFIX}/groups/:gid/queue`, async (req, res) => {
      const { from, limit } = read(SCHEMAS.page, req.query || {});
      const { group } = await groupFor(req);
      res.json(await ask('queue.get', { group: group.id, from, limit }));
    });
    app.post(`${PREFIX}/groups/:gid/queue/add`, async (req, res) => {
      const { files, at, play, start } = read(SCHEMAS.add, bodyOf(req));
      const { user, group } = await groupFor(req);
      const { items, skipped } = await deps.resolve(files, user);
      // Nothing of it can be played: the queue is as it was, and the answer says why for each.
      if (items.length === 0) { return res.json({ ids: [], skipped }); }
      // Measured as it goes to the engine: more than its line takes would never be answered.
      if (Buffer.byteLength(JSON.stringify(items), 'utf8') > MAX_ADD_BYTES) { throw new WebError('that is more than one request can queue: send fewer tracks at a time', 400); }
      const { ids: added } = await ask('queue.add', { group: group.id, items, at, play, start });
      return res.json({ ids: added, skipped });
    });
    app.post(`${PREFIX}/groups/:gid/queue/remove`, groupCommand('queue.remove', SCHEMAS.remove));
    app.post(`${PREFIX}/groups/:gid/queue/move`, groupCommand('queue.move', SCHEMAS.move));
    app.post(`${PREFIX}/groups/:gid/queue/play`, groupCommand('queue.play', SCHEMAS.one));
    app.post(`${PREFIX}/groups/:gid/queue/clear`, groupCommand('queue.clear'));

    // ── one speaker ───────────────────────────────────────────────────────

    app.post(`${PREFIX}/speakers/:sid/volume`, async (req, res) => {
      const { volume } = read(SCHEMAS.volume, bodyOf(req));
      const { speaker } = await speakerFor(req);
      res.json(await ask('speaker.volume', { speaker: speaker.id, volume }));
    });
    app.post(`${PREFIX}/speakers/:sid/mute`, async (req, res) => {
      const { muted } = read(SCHEMAS.mute, bodyOf(req));
      const { speaker } = await speakerFor(req);
      res.json(await ask('speaker.mute', { speaker: speaker.id, muted }));
    });
    // Stop remembering one that is not connected. Its own account's to say, not its group's:
    // whoever commands the group can take it out of the group, which is all the group has of it.
    app.post(`${PREFIX}/speakers/:sid/forget`, async (req, res) => {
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
  control = createControl();
  control.mount(mstream);
}

/** Safe to call when not set up. (What counts plays is left listening: see above.) */
export function stop() {
  if (control) { control.close(); control = null; }
}
