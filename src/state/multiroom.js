// Lifecycle of the multiroom playback engine: the child process that will own
// synced playback (docs/multiroom-plan.md, section 4). This module owns the
// process; the engine's own code is src/multiroom/.
//
// WHY A SEPARATE PROCESS: the main server runs every database query
// synchronously on its one thread, and has stalled for seconds at a time. The
// engine stamps and paces audio, so its timers must not share that thread.
//
// OFF MEANS OFF. With multiroom.enabled false (the default while the feature
// is being built) nothing here spawns, watches or logs anything, and a request
// is refused with a typed 503.
//
// LAZY. Even when enabled, the engine is not started at boot. The first
// request starts it; it then stays up until the server stops or reboots. An
// install that never uses multiroom never pays for it.
//
// SHAPE: the same as server-audio.js and discovery-p2p.js. Module-level state
// behind createController(deps) so the unit tests can drive it with a fake
// spawner; one start in flight shared by concurrent callers; a stop generation
// that a start re-checks, so a stop() landing mid-start wins; and per-spawn
// bookkeeping, so a stale engine's exit can never touch its successor.
//
// The engine speaks the line protocol of src/multiroom/ipc.js on its stdin and
// stdout. It exits when its stdin closes, so it cannot outlive this process:
// stop() closes the pipe, and the operating system closes it if we die.

import path from 'node:path';
import { EventEmitter } from 'node:events';
import winston from 'winston';
import * as config from './config.js';
import * as killQueue from './kill-list.js';
import { getDirname } from '../util/esm-helpers.js';
import { launchWorker, SERVICE_WORKER_OPTS } from '../util/worker-process.js';
import { startLoopLagMonitor } from '../util/loop-lag.js';
import { ffmpegBin } from '../util/ffmpeg-bootstrap.js';
import WebError from '../util/web-error.js';
import { createLineDecoder, createRequester, encodeLine } from '../multiroom/ipc.js';

const ENGINE_SCRIPT = path.join(getDirname(import.meta.url), '../multiroom/process.mjs');

// How long a freshly spawned engine has to report ready.
export const READY_TIMEOUT_MS = 15000;
// stop() closes the engine's stdin and waits this long for it to save its
// state and exit; after that it is killed.
export const STOP_WAIT_MS = 3000;
export const REQUEST_TIMEOUT_MS = 10000;
// An engine that dies on its own is started again after these delays, the last
// one repeating. One that stayed up for STABLE_AFTER_MS starts the ladder over.
export const RESTART_DELAYS_MS = [1000, 2000, 5000, 15000, 30000];
export const STABLE_AFTER_MS = 60000;
// A stall this long on the main thread is reported while multiroom is on:
// browser audio is relayed through this thread.
export const MAIN_LAG_WARN_MS = 1000;

// Every way of not getting an answer means the same thing to a caller: the
// engine is not there. One typed 503, as server-audio.js does it, so a route
// can tell "engine down" from "bad request" by type instead of by message.
function unavailable(message) {
  return new WebError(message, 503);
}

const LOG_LEVELS = new Set(['error', 'warn', 'info', 'debug']);
// What the engine's secret for the relay may look like (src/multiroom/listener.js makes 43 characters).
const RELAY_SECRET = /^[A-Za-z0-9_-]{16,256}$/;

const defaultDeps = {
  // The role string must stay a literal in a launchWorker( call: the
  // worker-role-parity test finds it that way.
  spawn: (payload) => launchWorker('multiroom', ENGINE_SCRIPT, payload, SERVICE_WORKER_OPTS),
  enabled: () => config.program?.multiroom?.enabled === true,
  dataDir: () => path.join(config.program.storage.dbDirectory, 'multiroom'),
  // Where ffmpeg is, or null while this server has none (at boot it may still
  // be fetching it). The engine decodes and encodes with it and has no way to
  // find it, so every request says where it is now.
  ffmpegPath: () => ffmpegBin(),
  readyTimeoutMs: READY_TIMEOUT_MS,
  stopWaitMs: STOP_WAIT_MS,
  requestTimeoutMs: REQUEST_TIMEOUT_MS,
  restartDelaysMs: RESTART_DELAYS_MS,
  stableAfterMs: STABLE_AFTER_MS,
  mainLagWarnMs: MAIN_LAG_WARN_MS,
};

export function createController(overrides = {}) {
  const deps = { ...defaultDeps, ...overrides };

  // Engine events, for whoever builds on this: 'ready' ({ pid }), 'exit'
  // ({ code, signal, expected }), and 'engine-event' (every other event
  // message the engine sends, as received).
  const events = new EventEmitter();

  // The live engine generation, or null. Each spawn gets its own record and
  // its handlers close over it, so generation N's exit can only clear `engine`
  // while `engine` still IS generation N.
  let engine = null;
  // The start in flight, shared by concurrent callers. stop() detaches it so
  // the next start() begins fresh.
  let starting = null;
  // Bumped by every stop. A start re-checks it after each await.
  let stopGen = 0;
  // The exit of the engine most recently told to stop, until it lands. Whoever
  // spawns next waits for it, so two engines never write one state file.
  let pendingExit = null;
  // Has anyone asked for the engine since the last stop? Only then is a dead
  // one brought back.
  let wanted = false;
  // Bringing back an engine that was running and died. While this is set, a
  // start that fails is retried on the ladder below; otherwise a failed start
  // is simply the caller's error, and the next request tries again.
  let recovering = false;
  let restartTimer = null;
  let restartAttempt = 0;
  // The main thread's own stall monitor, armed while multiroom is on.
  let mainMonitor = null;
  const stats = { starts: 0, unexpectedExits: 0, lastExit: null };

  function cancelRestart() {
    if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
  }

  // ── One engine generation ─────────────────────────────────────────────────

  function spawnEngine() {
    const payload = JSON.stringify({ dataDir: deps.dataDir() });
    let proc;
    try {
      proc = deps.spawn(payload);
    } catch (err) {
      // Windows throws synchronously for an image it cannot start.
      throw unavailable(`The multiroom engine could not be started: ${err.message}`);
    }
    if (!proc || !proc.stdin || !proc.stdout) {
      try { proc?.kill(); } catch (_err) { /* nothing to kill */ }
      throw unavailable('The multiroom engine could not be started: it has no input or output pipe');
    }

    const gen = { proc, startedAt: Date.now(), ready: false, playing: false, stopping: false, ended: false, onEnd: [], requester: null, becameReady: null };
    gen.requester = createRequester({
      defaultTimeoutMs: deps.requestTimeoutMs,
      send: (message) => new Promise((resolve, reject) => {
        // The callback reports a write into a dead pipe (the engine died and
        // its exit has not been delivered yet) as this one request's failure.
        proc.stdin.write(encodeLine(message), (err) => (err ? reject(unavailable(`The multiroom engine is not answering: ${err.message}`)) : resolve()));
      }),
    });
    gen.becameReady = new Promise((resolve, reject) => { gen.resolveReady = resolve; gen.rejectReady = reject; });
    // Whoever is waiting attaches a handler; an engine nobody waits for must
    // not turn its failed start into an unhandled rejection.
    gen.becameReady.catch(() => {});
    engine = gen;

    // Pipe errors must never be fatal: a write that loses the race with the
    // engine's death raises EPIPE on the stream as well as in the callback,
    // and an unhandled stream 'error' would take the whole server down.
    for (const [name, stream] of [['stdin', proc.stdin], ['stdout', proc.stdout], ['stderr', proc.stderr]]) {
      stream?.on('error', (err) => { winston.debug(`[multiroom] engine ${name}: ${err.message}`); });
    }

    const decoder = createLineDecoder(
      (message) => onEngineMessage(gen, message),
      (text, why) => { winston.warn(`[multiroom] unexpected engine output (${why}): ${text}`); },
    );
    proc.stdout.on('data', (chunk) => decoder.push(chunk));
    proc.stdout.on('end', () => decoder.end());

    // stderr is not part of the protocol: it carries a crash's last words.
    let errText = '';
    proc.stderr?.on('data', (chunk) => {
      errText += String(chunk);
      let nl;
      while ((nl = errText.indexOf('\n')) !== -1) {
        const line = errText.slice(0, nl).trimEnd();
        errText = errText.slice(nl + 1);
        if (line !== '') { winston.error(`[multiroom] ${line}`); }
      }
      if (errText.length > 8192) { winston.error(`[multiroom] ${errText.slice(0, 8192)}`); errText = ''; }
    });

    // A failed spawn emits 'error' AND 'close'; whichever lands first ends the
    // generation, the other is a no-op.
    proc.on('error', (err) => onEngineEnd(gen, { error: err }));
    proc.on('close', (code, signal) => {
      if (errText.trim() !== '') { winston.error(`[multiroom] ${errText.trim()}`); errText = ''; }
      onEngineEnd(gen, { code, signal });
    });
    return gen;
  }

  function onEngineMessage(gen, message) {
    if (typeof message.event === 'string') {
      if (message.event === 'ready') {
        gen.ready = true;
        gen.pid = message.pid ?? gen.proc.pid;
        // Where this engine takes speakers, and the secret that proves a
        // connection comes from us (src/multiroom/relay-protocol.js).
        // The secret travels in a header, so it has to be something a header
        // can carry: the engine makes it base64url.
        const relay = message.relay;
        gen.relay = Number.isInteger(relay?.port) && relay.port > 0 && relay.port < 65536 && typeof relay.secret === 'string' && RELAY_SECRET.test(relay.secret)
          ? { host: '127.0.0.1', port: relay.port, secret: relay.secret }
          : null;
        gen.resolveReady(message);
        return;
      }
      if (message.event === 'log') {
        const level = LOG_LEVELS.has(message.level) ? message.level : 'info';
        winston[level](`[multiroom] ${String(message.msg).slice(0, 2000)}`);
        return;
      }
      if (message.event === 'state') {
        // Kept for playing(): the engine sends this a moment after every change.
        const groups = message.state?.groups;
        gen.playing = Array.isArray(groups) && groups.some((group) => group?.state === 'playing');
      }
      events.emit('engine-event', message);
      return;
    }
    if (!gen.requester.settle(message)) {
      // A reply nobody is waiting for: its request timed out, or it is noise.
      winston.debug(`[multiroom] unmatched engine message: ${JSON.stringify(message).slice(0, 200)}`);
    }
  }

  function onEngineEnd(gen, { code = null, signal = null, error = null }) {
    if (gen.ended) { return; }
    gen.ended = true;
    if (engine === gen) { engine = null; }
    const why = error ? `could not be started: ${error.message}` : `exited (code ${code}, signal ${signal})`;
    const gone = unavailable(`The multiroom engine ${why}`);
    gen.requester.failAll(gone);
    gen.rejectReady(gone);
    for (const fn of gen.onEnd) { fn(); }

    const livedMs = Date.now() - gen.startedAt;
    stats.lastExit = { code, signal, error: error ? error.message : null, at: new Date().toISOString(), livedMs, expected: gen.stopping };
    events.emit('exit', { code, signal, expected: gen.stopping });
    if (gen.stopping) {
      winston.info(`[multiroom] engine stopped (code ${code})`);
      return;
    }
    // Nobody asked for this.
    stats.unexpectedExits += 1;
    winston.warn(`[multiroom] engine ${why} after ${(livedMs / 1000).toFixed(1)} s`);
    if (gen.ready) { recovering = true; }
    if (recovering) { scheduleRestart(gen.ready ? livedMs : 0); }
  }

  function scheduleRestart(livedMs) {
    if (!wanted || !deps.enabled() || restartTimer) { return; }
    if (livedMs >= deps.stableAfterMs) { restartAttempt = 0; }
    const delays = deps.restartDelaysMs;
    const delay = delays[Math.min(restartAttempt, delays.length - 1)];
    restartAttempt += 1;
    const gen = stopGen;
    winston.info(`[multiroom] restarting the engine in ${(delay / 1000).toFixed(delay < 1000 ? 2 : 0)} s (attempt ${restartAttempt})`);
    restartTimer = setTimeout(() => {
      restartTimer = null;
      if (gen !== stopGen || !wanted) { return; }
      start().catch((err) => {
        // An engine that spawned and died has been logged by onEngineEnd,
        // which also scheduled the next rung. One that could not be spawned
        // at all never got that far: log it and take the next rung here.
        if (gen !== stopGen || restartTimer || engine) { return; }
        winston.warn(`[multiroom] restart failed: ${err.message}`);
        scheduleRestart(0);
      });
    }, delay);
    restartTimer.unref?.();
  }

  // ── Start ─────────────────────────────────────────────────────────────────

  async function doStart() {
    const gen0 = stopGen;
    const aborted = () => unavailable('The multiroom engine was stopped while it was starting');
    cancelRestart();
    // Let a predecessor finish dying first (see pendingExit).
    if (pendingExit) {
      await pendingExit;
      if (gen0 !== stopGen) { throw aborted(); }
    }
    const t0 = Date.now();
    const gen = spawnEngine();
    const timer = setTimeout(() => {
      winston.warn(`[multiroom] engine did not report ready within ${deps.readyTimeoutMs} ms; killing it`);
      // Its 'close' then ends the generation, which rejects becameReady.
      // SIGKILL, not the default: an engine still starting only makes a note
      // of a polite signal, to act on once it is up, and one stuck in its
      // start-up would never get there. It has nothing to save yet.
      try { gen.proc.kill('SIGKILL'); } catch (_err) { /* already gone */ }
    }, deps.readyTimeoutMs);
    timer.unref?.();
    try {
      await gen.becameReady;
    } finally {
      clearTimeout(timer);
    }
    if (gen0 !== stopGen) { throw aborted(); }
    stats.starts += 1;
    recovering = false;
    winston.info(`[multiroom] engine ready (pid ${gen.pid}) in ${Date.now() - t0} ms`);
    events.emit('ready', { pid: gen.pid });
  }

  /**
   * Make sure the engine is running. Idempotent and single-flight: concurrent
   * callers await one spawn, and with a ready engine it resolves at once.
   * Rejects with a 503 WebError when multiroom is off, when the engine cannot
   * be brought up, and while an engine that died is waiting out its restart
   * delay.
   */
  function start() {
    if (!deps.enabled()) { return Promise.reject(unavailable('Multiroom is turned off on this server')); }
    wanted = true;
    if (engine?.ready) { return Promise.resolve(); }
    if (starting) { return starting; }
    // An engine that died comes back on the ladder, and a caller does not
    // jump it. Speakers reconnect within a second of losing the engine; if
    // each of them started one at once, an engine that keeps crashing would
    // be restarted as fast as it can die, which is what the ladder is for.
    if (restartTimer) { return Promise.reject(unavailable('The multiroom engine stopped unexpectedly and is being restarted; try again shortly')); }
    const flight = doStart().finally(() => {
      // Only OUR slot: stop() may have detached this chain already.
      if (starting === flight) { starting = null; }
    });
    starting = flight;
    return flight;
  }

  /**
   * Ask the engine something, starting it first if need be. Resolves with the
   * reply's result. Rejects with a 503 WebError when the engine is off, down or
   * silent, and with a plain Error carrying the engine's own message when the
   * engine answered "no".
   */
  async function request(cmd, params = {}, timeoutMs = deps.requestTimeoutMs) {
    await start();
    const gen = engine;
    if (!gen?.ready) { throw unavailable('The multiroom engine is not running'); }
    const ffmpegPath = deps.ffmpegPath();
    const sent = typeof ffmpegPath === 'string' && ffmpegPath !== '' ? { ...params, ffmpegPath } : params;
    try {
      return await gen.requester.request(cmd, sent, timeoutMs);
    } catch (err) {
      if (err?.code === 'ETIMEDOUT') { throw unavailable(`The multiroom engine did not answer (${cmd})`); }
      throw err;
    }
  }

  /**
   * Where the engine takes speaker connections, starting it first if need be:
   * { host, port, secret }. The relay opens its loopback leg there
   * (src/api/multiroom.js). Rejects with a 503 WebError like request().
   */
  async function relayTarget() {
    await start();
    const gen = engine;
    if (!gen?.ready) { throw unavailable('The multiroom engine is not running'); }
    if (!gen.relay) { throw unavailable('The multiroom engine did not say where it takes speakers'); }
    return gen.relay;
  }

  // ── Stop ──────────────────────────────────────────────────────────────────

  // The synchronous half of stopping, so the process-exit hook can run it
  // without awaiting anything (trackExit=false).
  function beginStop(trackExit = true) {
    stopGen += 1;
    wanted = false;
    starting = null;
    recovering = false;
    restartAttempt = 0;
    cancelRestart();
    const gen = engine;
    engine = null;
    if (!gen || gen.ended) { return; }
    gen.stopping = true;
    // Closing its input is the engine's cue to save its state and exit.
    try { gen.proc.stdin.end(); } catch (_err) { /* pipe already gone */ }
    if (!trackExit) {
      // Our own process is exiting: no time to be polite, and a timer here
      // would only hold the dying process open.
      try { gen.proc.kill(); } catch (_err) { /* already gone */ }
      return;
    }
    const exit = new Promise((resolve) => {
      let giveUp = null;
      const patience = setTimeout(() => {
        winston.warn(`[multiroom] engine did not exit within ${deps.stopWaitMs} ms of being asked; killing it`);
        try { gen.proc.kill(); } catch (_err) { /* already gone */ }
        // The kill was sent; do not wait on a process that will not die.
        giveUp = setTimeout(resolve, 1000);
      }, deps.stopWaitMs);
      gen.onEnd.push(() => { clearTimeout(patience); clearTimeout(giveUp); resolve(); });
    }).finally(() => { if (pendingExit === exit) { pendingExit = null; } });
    pendingExit = exit;
  }

  /**
   * Stop the engine and stay stopped until someone asks for it again.
   * Resolves once it has exited (or has been killed for not exiting),
   * including an engine an EARLIER stop() told to go. Never rejects.
   */
  async function stop() {
    beginStop();
    if (pendingExit) { await pendingExit; }
  }

  async function restart() {
    await stop();
    await start();
  }

  // Process-exit hook: everything stop() does before its first await.
  function killSync() {
    beginStop(false);
  }

  /**
   * Called at every boot and soft reboot, after the config has been read.
   * Makes the main thread's stall monitor follow the setting: running while
   * multiroom is on, gone while it is off. Never starts the engine: that
   * waits for the first request.
   */
  function arm() {
    if (!deps.enabled()) {
      if (mainMonitor) { mainMonitor.stop(); mainMonitor = null; }
      return;
    }
    if (mainMonitor) { return; }
    mainMonitor = startLoopLagMonitor({
      name: 'the main server thread',
      warnMs: deps.mainLagWarnMs,
      log: (line) => { winston.warn(`[multiroom] ${line}`); },
    });
  }

  /**
   * Is a group playing to speakers right now? From the engine's last `state`
   * event, so it trails a change by a moment, and it is false whenever no
   * engine is running. The automatic update asks before it restarts the
   * server: nothing else here would tell it that music is on, because a
   * speaker that is playing makes no requests.
   */
  function playing() {
    return engine?.ready === true && engine.playing === true;
  }

  function status() {
    return {
      enabled: deps.enabled(),
      running: engine?.ready === true,
      playing: playing(),
      starting: starting !== null,
      pid: engine?.ready ? engine.pid : null,
      startedAt: engine?.ready ? new Date(engine.startedAt).toISOString() : null,
      starts: stats.starts,
      unexpectedExits: stats.unexpectedExits,
      recovering,
      restartPending: restartTimer !== null,
      lastExit: stats.lastExit,
      mainThread: mainMonitor ? mainMonitor.snapshot() : null,
    };
  }

  return { start, stop, restart, request, relayTarget, killSync, arm, status, playing, events };
}

// ── Default instance ──────────────────────────────────────────────────────────

const controller = createController();

killQueue.addToKillQueue(() => { controller.killSync(); });

export const start = () => controller.start();
export const stop = () => controller.stop();
export const restart = () => controller.restart();
export const request = (cmd, params, timeoutMs) => controller.request(cmd, params, timeoutMs);
export const relayTarget = () => controller.relayTarget();
export const arm = () => controller.arm();
export const status = () => controller.status();
export const playing = () => controller.playing();
export const events = controller.events;
