// The multiroom state as the main server's clients follow it
// (docs/multiroom-plan.md, decision 11): what the playback engine last said,
// a revision number of this server's own, and the requests that are waiting
// for the next one.
//
// A client asks GET /api/v1/multiroom/state?since=<rev>. If the state has
// another revision than the one the client holds, it is answered at once;
// if not, the request waits until something changes, and is answered after
// POLL_MS whatever happened. That is a long-poll: no second WebSocket, and it
// works through every proxy and tunnel that plain HTTP does.
//
// WHERE THE STATE COMES FROM. The engine sends a `state` event a moment after
// every change (src/multiroom/groups.js), and the last one is kept here. When
// there is none (the engine has just been started, or is not running yet), it
// is asked for the state as it is, which also starts it: the engine starts on
// the first speaker or the first API call, whichever comes first.
//
// THE REVISION is this server's, not the engine's. The engine counts its
// changes from zero every time it starts, so its own number would go
// backwards over a restart, and a client waiting for "more than 57" would
// wait for a long time. This one begins at the clock and goes up by one with
// every change, whichever engine made it, and a client is answered whenever
// its number is not the current one: it never has to be compared for size.
//
// A request that waits holds a socket and nothing else, but there is a limit
// to how many may wait the whole poll time: for one account and in all. One
// that comes on top is not turned away, and it does not push another out: it
// waits a short time instead (CROWDED_POLL_MS), is answered as things stand,
// and its client asks again. (Pushing out the one that had waited longest
// made seventeen tabs of one account answer each other in a circle, as fast
// as the network allowed. On a server with no accounts every caller is the
// same account.)

// The wait for a change. Under the half minute that proxies and tunnels give
// an idle request. (The variable is a test override, same pattern as
// MSTREAM_TEST_SENDSPIN_PING_MS: production installs should never set it.)
export const POLL_MS = Number(process.env.MSTREAM_TEST_MULTIROOM_POLL_MS) || 25000;
// One account's tabs, phones and remotes, and everyone's together: so many
// wait the whole poll time.
export const MAX_WAITING_PER_USER = 16;
export const MAX_WAITING = 256;
// The wait of one that comes on top of those. Still a wait: a change answers
// it like any other, and with none its client is back this much later.
export const CROWDED_POLL_MS = 2000;

/**
 * A feed over one engine controller.
 *   events    the controller's events (src/state/multiroom.js): 'engine-event'
 *             with every event the engine sends, 'ready' and 'exit'
 *   request   (cmd, params) → the engine's answer; starts it if need be
 *   pollMs, crowdedPollMs, maxWaiting, maxWaitingPerUser, timers, now
 *             for the unit tests
 *
 * Returns:
 *   current()          → { rev, state }: the state that is held, asked of
 *                        the engine when none is. Rejects with what
 *                        request() rejects with, and with `closedError()`
 *                        once the feed is closed
 *   fresh()            → the same, asked of the engine whatever is held:
 *                        for a client that asks plainly
 *   wait(since, who)   → { done, cancel }: `done` resolves when a client that
 *                        holds revision `since` should be answered. `who` is
 *                        whom the limit is counted for: an account's name,
 *                        or the invite a guest came by (compared with ===).
 *                        cancel() lets go of it (its client went away)
 *   touch()            something an answer shows has changed that is not the
 *                      engine's: a new revision, and everyone is answered
 *   rev                the current revision
 *   waiting            how many requests are waiting, the short waits too
 *   close()            answer everyone and stop listening: the server is
 *                      stopping or rebooting
 */
export function createFeed({
  events, request,
  pollMs = POLL_MS, crowdedPollMs = CROWDED_POLL_MS, maxWaiting = MAX_WAITING, maxWaitingPerUser = MAX_WAITING_PER_USER,
  timers = { setTimeout, clearTimeout }, now = Date.now,
  closedError = () => new Error('the feed is closed'),
}) {
  let rev = Math.floor(now());
  let held = null;       // { engineRev, state }: what the engine last said
  let asking = null;     // the one question to the engine in flight
  let closed = false;
  const waiters = new Set();   // in the order they came

  function wake() {
    for (const waiter of [...waiters]) { waiter.finish(); }
  }

  /** Something has changed. Everyone waiting is answered. */
  function bump() {
    rev += 1;
    wake();
  }

  /** The engine's state at its revision `engineRev`. The same revision again is the same state, and nobody's news. */
  function adopt(engineRev, state) {
    if (state === null || typeof state !== 'object') { return; }
    const same = held !== null && held.engineRev === engineRev;
    held = { engineRev, state };
    if (!same) { bump(); }
  }

  const onEvent = (message) => {
    if (message?.event === 'state') { adopt(message.rev, message.state); }
  };
  /**
   * The engine has started, or has gone: what was held is about an engine
   * that is no more. (A question in flight is left alone. If it was put to
   * the engine that has gone it fails by itself; if it is what started this
   * one, its answer is this one's.)
   */
  const onEngineChange = () => {
    held = null;
    bump();
  };
  events.on('engine-event', onEvent);
  events.on('ready', onEngineChange);
  events.on('exit', onEngineChange);

  /** What is held, or what the engine answers when nothing is. */
  function current() {
    if (closed) { return Promise.reject(closedError()); }
    if (held !== null) { return Promise.resolve({ rev, state: held.state }); }
    return ask();
  }

  /**
   * The state as the engine holds it this moment. What is held here trails a
   * change by the moment the engine takes to say it: enough for a client that
   * waits for changes, and not for one that asks plainly right after it has
   * changed something itself.
   */
  function fresh() {
    if (closed) { return Promise.reject(closedError()); }
    return ask();
  }

  /** Ask the engine, once for everyone who asks at the same moment. */
  function ask() {
    if (asking === null) {
      asking = Promise.resolve()
        .then(() => request('state.get', {}))
        .then((reply) => {
          if (closed) { throw closedError(); }
          // Unless the engine has said something newer while this was on its way.
          if (held === null || reply?.rev >= held.engineRev) { adopt(reply?.rev, reply?.state); }
          if (held === null) { throw new Error('the multiroom engine gave no state'); }
          return { rev, state: held.state };
        })
        .finally(() => { asking = null; });
    }
    return asking;
  }

  function wait(since, who) {
    // (A client with no revision holds another than the current one, like any client that is behind.)
    if (closed || since !== rev) {
      return { done: Promise.resolve(), cancel: () => {} };
    }
    // Is there room for one more that waits the whole poll time: of this
    // account's, and of everyone's? Only those are counted. One that waits
    // the short time is gone again before it could keep anyone out.
    let mine = 0;
    let all = 0;
    for (const other of waiters) {
      if (!other.long) { continue; }
      all += 1;
      if (other.who === who) { mine += 1; }
    }
    const long = all < maxWaiting && mine < maxWaitingPerUser;
    const waiter = { who, long, finish: null };
    const done = new Promise((resolve) => {
      const timer = timers.setTimeout(() => waiter.finish(), long ? pollMs : Math.min(pollMs, crowdedPollMs));
      timer?.unref?.();
      waiter.finish = () => {
        if (!waiters.delete(waiter)) { return; }
        timers.clearTimeout(timer);
        resolve();
      };
    });
    waiters.add(waiter);
    return { done, cancel: () => waiter.finish() };
  }

  function close() {
    if (closed) { return; }
    closed = true;
    events.off('engine-event', onEvent);
    events.off('ready', onEngineChange);
    events.off('exit', onEngineChange);
    held = null;
    wake();
  }

  /**
   * Something has changed that the engine knows nothing of, and that an
   * answer shows all the same (a group's guests: src/api/multiroom-control.js).
   * A new revision, and everyone waiting is answered.
   */
  function touch() {
    if (closed) { return; }
    bump();
  }

  return {
    current,
    fresh,
    wait,
    touch,
    close,
    get rev() { return rev; },
    get waiting() { return waiters.size; },
    get closed() { return closed; },
  };
}
