// What the unit tests of the multiroom HTTP API stand on
// (src/api/multiroom-control.js): an app that only remembers what was mounted
// on it, a way to call a route as an account would, and a playback engine in
// this process.
//
//   fakeApp()         use/get/post/delete, as Express has them; `routes` and
//                     `middleware` hold what was mounted
//   call(app, ...)    run the middleware and the route for one request, and
//                     answer as the server's terminal error handler would
//                     (src/server.js): a WebError as its status and message,
//                     a schema failure as 400, anything else as a 500 that
//                     says nothing
//   inProcessEngine() the engine's real groups (src/multiroom/groups.js)
//                     behind the real line protocol (src/multiroom/ipc.js),
//                     every message turned to JSON and back on the way, as
//                     the pipe does. No ffmpeg: nothing plays here. What
//                     plays is in the integration suites.

import { EventEmitter } from 'node:events';
import Joi from 'joi';
import { classifyError } from '../../src/util/web-error.js';
import { createGroups, STATE_EVENT_DELAY_MS } from '../../src/multiroom/groups.js';
import { createRequester, createResponder } from '../../src/multiroom/ipc.js';
import { fakeClock, fakeTimers, fakeStore, fakeConnection } from './multiroom-fakes.mjs';

export function fakeApp() {
  const routes = [];
  const middleware = [];
  const add = (method) => (path, handler) => { routes.push({ method, path, segments: path.split('/'), handler }); };
  return {
    routes,
    middleware,
    use: (prefix, fn) => { middleware.push({ prefix, fn }); },
    get: add('GET'),
    post: add('POST'),
    delete: add('DELETE'),
    /** Every route as 'METHOD /path', in the order mounted. */
    list: () => routes.map((route) => `${route.method} ${route.path}`),
  };
}

function match(app, method, url) {
  const segments = url.split('/');
  for (const route of app.routes) {
    if (route.method !== method || route.segments.length !== segments.length) { continue; }
    const params = {};
    const fits = route.segments.every((part, i) => {
      if (part.startsWith(':')) {
        params[part.slice(1)] = decodeURIComponent(segments[i]);
        return true;
      }
      return part === segments[i];
    });
    if (fits) { return { route, params }; }
  }
  return null;
}

/**
 * A response that remembers what it was sent, and can be closed from the
 * client's side (`hangUp()`). As Node's: once the answer has been sent, or the
 * client has gone, `close` is emitted, and `destroyed` says so to whoever
 * looks later.
 */
function fakeResponse() {
  const listeners = [];
  const res = {
    sent: false,
    statusCode: 200,
    headers: {},
    body: undefined,
    destroyed: false,
    status(code) { res.statusCode = code; return res; },
    set(name, value) { res.headers[String(name).toLowerCase()] = String(value); return res; },
    json(value) {
      // As it goes over the wire: what cannot be JSON would not get there.
      res.body = JSON.parse(JSON.stringify(value));
      res.sent = true;
      res.hangUp();
      return res;
    },
    on(name, fn) {
      if (name === 'close') { listeners.push(fn); }
      return res;
    },
    hangUp() {
      if (res.destroyed) { return; }
      res.destroyed = true;
      for (const fn of listeners) { fn(); }
    },
  };
  return res;
}

/** What the terminal error handler makes of a thrown error: { status, body }. */
export function answerFor(err) {
  if (err instanceof Joi.ValidationError) { return { status: 400, body: { error: err.message } }; }
  const kind = classifyError(err);
  if (kind.kind === 'web') { return { status: kind.status, body: { error: kind.message || err.message } }; }
  return { status: 500, body: { error: 'Server Error' }, thrown: err };
}

/**
 * One request. `url` is the path; `user` is what the auth wall would have put
 * on the request, and `wall` anything else it would have (a shared-playlist
 * link's `sharedPlaylistId`). `gone: true` is a client that has hung up
 * before the route runs. Resolves with { status, body } and, for a request
 * whose client went away before an answer, { status: null }. `res` is given
 * back too, for a test that wants to hang up on a request that is waiting, or
 * to read a header of the answer.
 */
export function call(app, method, url, { user = undefined, body = undefined, query = {}, wall = {}, gone = false } = {}) {
  const found = match(app, method, url);
  const res = fakeResponse();
  if (gone) { res.hangUp(); }
  const req = { method, path: url, originalUrl: url, params: found?.params ?? {}, query, body, user, headers: {}, ...wall };
  const answered = () => ({ status: res.sent ? res.statusCode : null, body: res.body });
  const done = (async () => {
    if (found === null) { return { status: 404, body: { error: 'Not Found' } }; }
    try {
      for (const { prefix, fn } of app.middleware) {
        if (url !== prefix && !url.startsWith(`${prefix}/`)) { continue; }
        let passed = false;
        fn(req, res, () => { passed = true; });
        if (!passed) { return answered(); }
      }
      await found.route.handler(req, res);
    } catch (err) {
      return answerFor(err);
    }
    return answered();
  })();
  done.res = res;
  return done;
}

/**
 * A playback engine in this process, with no ffmpeg (set `ffmpeg` to give it
 * one that will not be run: nothing here has a speaker that is played to).
 *   events            what the controller would emit: 'engine-event', 'ready', 'exit'
 *   request(cmd, p)   as src/state/multiroom.js's, through the line protocol.
 *                     As there, the first request is what starts the engine,
 *                     and 'ready' is emitted before it is answered
 *   sent              every request that went to the engine
 *   connect(id, {user, requested})   a speaker connects, as the listener reports it
 *   gone(connection)  and closes
 *   tell()            the `state` event the engine sends a moment after a change
 *   fails             set to an error: the next request is answered with it
 *                     instead (an engine that is down, or one that made a mistake)
 */
export function inProcessEngine() {
  const clock = fakeClock();
  const timers = fakeTimers();
  const store = fakeStore();
  const events = new EventEmitter();
  const env = { events, timers, store, sent: [], ffmpeg: null, wall: 1_765_000_000_000, fails: null };
  env.groups = createGroups({
    clock, store, timers,
    wallClock: () => env.wall,
    emit: (event) => { events.emit('engine-event', JSON.parse(JSON.stringify(event))); },
    ffmpegPath: () => env.ffmpeg,
  });
  const wire = (message) => JSON.parse(JSON.stringify(message));
  let requester = null;
  const respond = createResponder({ handlers: env.groups.commands, send: (message) => { requester.settle(wire(message)); } });
  requester = createRequester({ send: (message) => { respond(wire(message)); } });
  let started = false;
  env.request = (cmd, params = {}) => {
    env.sent.push([cmd, params]);
    if (env.fails !== null) {
      const err = env.fails;
      env.fails = null;
      return Promise.reject(err);
    }
    if (!started) {
      started = true;
      events.emit('ready', { pid: 4242 });
    }
    return requester.request(cmd, params);
  };
  env.asked = (cmd) => env.sent.filter(([name]) => name === cmd).map(([, params]) => params);
  env.connect = (id, { requested = null, ...options } = {}) => {
    const connection = fakeConnection(id, options);
    connection.setGroup(env.groups.speakers.join(connection, requested));
    env.groups.speakers.activated(connection);
    return connection;
  };
  env.gone = (connection) => {
    connection.close();
    env.groups.speakers.gone(connection);
  };
  env.tell = () => timers.fire(STATE_EVENT_DELAY_MS);
  return env;
}
