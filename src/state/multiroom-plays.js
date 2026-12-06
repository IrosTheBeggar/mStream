// Plays heard through multiroom, counted like any other play
// (docs/multiroom-plan.md, decision 12).
//
// A browser that plays a track by itself reports the play when it is over
// (POST /api/v1/stats/plays). A group's speakers report nothing: the playback
// engine knows what played, when, and for how long, and says so in two events
// (src/multiroom/groups.js):
//
//   track-started    a track's first frame has left the speakers
//   track-finished   that play is over: how much of it was heard (`playedMs`)
//                    and how it ended (`outcome`: completed, skipped, stopped)
//
// A pause and a seek go on with the same play, and what played to nobody is
// never reported, so one track-finished is one play. It is written here the
// way a client's is, through the same door (src/stats/ingest.js): the same
// threshold decides whether it counts, the same counters and history get it,
// and a linked Last.fm account gets the scrobble.
//
// WHOSE PLAY IT IS: the account that queued the track, not whoever pressed
// play and not the group's owner. That account may have logged off long ago,
// so it is looked up by name when the track ends. An account that has been
// removed since gets nothing, and neither does a track its account can no
// longer read: the play is dropped with a line in the debug log.

import crypto from 'node:crypto';
import winston from 'winston';
import * as config from './config.js';
import * as db from '../db/manager.js';
import { accountNamed } from '../api/auth.js';
import { ingestPlays } from '../stats/ingest.js';
import { forwarder, planScrobbles } from '../stats/forward.js';
import { OUTCOMES } from '../stats/store.js';

// What the history shows these plays as having come from.
export const CLIENT = 'mstream-multiroom';
// How the track came to be played, in the words the stats use: someone put it in a queue.
const SOURCE = 'manual';
// A play that is said to have begun longer ago than any track lasts did not begin then.
const MAX_PLAY_SPAN_MS = 24 * 3600 * 1000;

const defaultDeps = {
  database: () => db.getDB(),
  account: (username) => accountNamed(username),
  ingest: (database, user, body, options) => ingestPlays(database, user, body, options),
  statsConfig: () => config.program.stats,
  // The counted plays go on to Last.fm for a linked account, as a client's do.
  forward: (user, stored, now) => { forwarder().enqueue(user, planScrobbles(stored, now)); },
  newId: () => `multiroom-${crypto.randomUUID()}`,
  now: () => new Date(),
};

const isCount = (value) => Number.isInteger(value) && value >= 0;

/**
 * Counts plays from one engine controller's events.
 *   events   the controller's events (src/state/multiroom.js)
 * Returns { handle(event), close() }. handle() is what the events are given
 * to; it returns what became of a track-finished, for the tests:
 * 'counted' (stored), or why not.
 */
export function createPlayCounter({ events, ...overrides }) {
  const deps = { ...defaultDeps, ...overrides };
  const open = new Map();   // group id → { item, at }: the play that has begun there

  function finished(event) {
    const item = event.item;
    if (item === null || typeof item !== 'object' || typeof item.path !== 'string' || item.path === '') { return 'no track'; }
    const begun = open.get(event.group);
    open.delete(event.group);
    if (!isCount(event.playedMs) || !isCount(event.at)) { return 'no times'; }
    const outcome = OUTCOMES.has(event.outcome) ? event.outcome : (event.completed === true ? 'completed' : 'stopped');
    const user = deps.account(item.by);
    if (!user || !user.id) {
      winston.debug(`[multiroom] a play of ${JSON.stringify(item.path)} is not counted: ${JSON.stringify(item.by ?? null)} is not an account here any more`);
      return 'no account';
    }
    // The play began when its first frame was heard. If that was not seen
    // (this server started after the engine did), the end less what was
    // heard is the latest it can have begun.
    const sinceStart = begun !== undefined && begun.item === item.id ? event.at - begun.at : -1;
    const startedAt = sinceStart >= event.playedMs && sinceStart <= MAX_PLAY_SPAN_MS ? begun.at : event.at - event.playedMs;
    const now = deps.now();
    const play = {
      id: deps.newId(),
      filePath: item.path,
      startedAt,
      endedAt: event.at,
      playedMs: event.playedMs,
      outcome,
      source: SOURCE,
      sessionId: `multiroom:${String(event.group).slice(0, 64)}`,
    };
    if (isCount(item.durationMs) && item.durationMs > 0) { play.durationMs = item.durationMs; }
    const result = deps.ingest(deps.database(), user, { plays: [play] }, {
      config: deps.statsConfig(),
      now,
      client: CLIENT,
      onStored: (stored) => {
        try {
          deps.forward(user, stored, now);
        } catch (err) {
          winston.warn(`[multiroom] last.fm forwarding skipped: ${err.message}`);
        }
      },
    });
    if (result.accepted.length === 1) { return 'counted'; }
    const why = result.rejected[0]?.reason ?? 'not stored';
    winston.debug(`[multiroom] a play of ${JSON.stringify(item.path)} is not counted: ${why}`);
    return why;
  }

  /** One event from the engine. Never throws: a play that cannot be written is logged and lost, and the music goes on. */
  function handle(event) {
    try {
      if (event === null || typeof event !== 'object' || typeof event.group !== 'string') { return null; }
      if (event.event === 'track-started') {
        if (event.item !== null && typeof event.item === 'object' && isCount(event.at)) { open.set(event.group, { item: event.item.id, at: event.at }); }
        return null;
      }
      return event.event === 'track-finished' ? finished(event) : null;
    } catch (err) {
      winston.warn(`[multiroom] a play could not be counted: ${err.message}`);
      return 'failed';
    }
  }

  // The plays an engine had open when it went are never finished by it.
  const onExit = () => { open.clear(); };
  events.on('engine-event', handle);
  events.on('exit', onExit);

  function close() {
    events.off('engine-event', handle);
    events.off('exit', onExit);
    open.clear();
  }

  return { handle, close, get open() { return open.size; } };
}
