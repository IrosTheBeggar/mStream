// The multiroom playback engine's top level (docs/multiroom-plan.md, section
// 4): what runs inside the playback process once it has its payload and its
// two pipes. src/multiroom/process.mjs is the entry that calls this with the
// real process; the unit tests call it with streams of their own.
//
// It answers the main server over the line protocol (ipc.js), loads and saves
// its state (store.js) and its Sendspin identity (identity.js), listens for
// speakers on a loopback port (listener.js), watches its own thread for
// stalls, and shuts down cleanly. A speaker that connects becomes a known,
// clock-synced client (connection.js) with a place in a group (groups.js),
// and a group that plays has a scheduler that sends it audio (scheduler.js).
// The commands for all of that are the groups'; this file adds the few that
// are about the process itself.
//
// LIFETIME: the engine belongs to the server that started it. Its input pipe
// closing means that server is gone (it closes the pipe to stop us, and the
// operating system closes it when the server dies), so the engine saves its
// state and exits. It can never be left behind as an orphan.

import { createLineDecoder, createResponder, encodeLine } from './ipc.js';
import { createStore } from './store.js';
import { loadIdentity } from './identity.js';
import { startListener } from './listener.js';
import { createGroups } from './groups.js';
import { runningFfmpeg } from './pipeline/ffmpeg-process.js';
import { clock as engineClock } from './clock.js';
import { startLoopLagMonitor } from '../util/loop-lag.js';

// Version of the main ↔ engine protocol, reported in the ready event.
// 2: groups, queues and playback; state.get answers with the live state.
// 3: a reply says whether a request was refused, and why (ipc.js);
//    track-finished says how the play ended (`outcome`).
export const PROTOCOL = 3;
// A stall this long in the engine's own thread is worth a log line: it is the
// thread that stamps and paces audio.
export const ENGINE_LAG_WARN_MS = 200;
// How long a shutdown may take to save state before the process exits anyway.
export const SHUTDOWN_DEADLINE_MS = 3000;

/** The payload is the last argv element, JSON (the worker convention). Null when it is not usable. */
export function readPayload(argv) {
  try {
    const payload = JSON.parse(argv[argv.length - 1]);
    if (payload !== null && typeof payload === 'object' && typeof payload.dataDir === 'string' && payload.dataDir !== '') {
      return payload;
    }
  } catch (_err) { /* not JSON: reported by the caller as an unusable payload */ }
  return null;
}

/**
 * Run the engine.
 *   payload   { dataDir }
 *   input     readable: requests from the main server, one JSON object per line
 *   output    writable: replies and events
 *   exit      called once with the exit code when the engine is done
 * Resolves, after the ready event has been sent, with { shutdown(reason) }.
 * Rejects when the engine cannot come up at all: it has no port to listen on.
 */
export async function runEngine({ payload, input, output, exit, pid = process.pid, lagWarnMs = ENGINE_LAG_WARN_MS, clock = engineClock, listen = startListener }) {
  const startedAt = Date.now();
  let closing = false;

  function send(message, done) {
    try {
      output.write(encodeLine(message), done);
    } catch (_err) {
      // The pipe is gone, so the server is gone, and so is anyone to tell.
      done?.();
    }
  }
  const log = (level, msg) => send({ event: 'log', level, msg });

  const store = createStore({ dir: payload.dataDir, log });
  const stateSource = await store.load();
  const identity = await loadIdentity({ dir: payload.dataDir, log });
  // Where ffmpeg is. The main server finds it, and at boot may still be
  // fetching it, so it says where with its requests (`ffmpegPath`), not once
  // at the start: the latest word counts.
  let ffmpeg = null;
  const groups = createGroups({ clock, store, log, emit: (event) => send(event), ffmpegPath: () => ffmpeg });
  // Where speakers connect: a loopback port only this engine's own server can
  // use, because only it is told the secret (in the ready event below).
  const listener = await listen({ identity, clock, log, speakers: groups.speakers });

  const monitor = startLoopLagMonitor({ name: 'the multiroom engine', warnMs: lagWarnMs, log: (line) => log('warn', line) });

  function shutdown(reason, code = 0) {
    if (closing) { return; }
    closing = true;
    monitor.stop();
    const deadline = setTimeout(() => exit(code), SHUTDOWN_DEADLINE_MS);
    deadline.unref?.();
    const done = () => { clearTimeout(deadline); exit(code); };
    // What plays is paused first: each group's place is written down, its
    // ffmpeg processes are ended and its speakers are told their stream is
    // over. A mistake in there must not keep the engine from going.
    try {
      groups.stopAll();
    } catch (err) {
      log('error', `could not pause the groups while stopping: ${err?.stack || err}`);
    }
    // Then the speakers: each is told the connection is closing, so a browser
    // reconnects by itself once the engine is back. Neither this nor
    // store.flush() rejects: a failed save is logged by the store itself.
    Promise.all([listener.close(), store.flush()]).then(() => {
      // Exit from the write callback: a pipe write is not synchronous everywhere.
      send({ event: 'log', level: 'debug', msg: `stopping: ${reason}` }, done);
    });
  }

  const handlers = {
    // Groups, queues, playback and volume: groups.js lists them. `state.get` is among them.
    ...groups.commands,
    ping: () => ({ pong: true, pid, uptimeMs: Date.now() - startedAt }),
    status: () => ({
      pid, uptimeMs: Date.now() - startedAt, protocol: PROTOCOL, stateSource,
      serverId: identity.serverId, identitySource: identity.source,
      speakers: listener.size,
      playing: groups.playing(),
      ffmpeg: ffmpeg !== null,
      // The ffmpeg processes this engine has started that have not gone: a
      // decoder for each group that plays and an encoder for each format in
      // use, and none when nothing plays. A number that only grows is a leak.
      ffmpegProcesses: runningFfmpeg(),
      thread: monitor.snapshot(),
    }),
    // Who is connected, one entry each (connection.js snapshot()).
    speakers: () => ({ speakers: listener.snapshot() }),
    shutdown: () => {
      // Reply first (the handler's return value goes out before the next tick), then stop.
      setImmediate(() => shutdown('the server asked'));
      return { stopping: true };
    },
  };
  const respond = createResponder({
    send,
    // A request that is refused (no such group, an empty queue) is the main
    // server's to report to whoever asked: the reply says that it was one
    // (ipc.js). Anything else is a mistake of ours, and worth a line here
    // with where it happened: the main server tells nobody what it was.
    onError: (cmd, err) => {
      if (err?.refused === true) {
        log('debug', `command ${cmd} refused: ${err.message}`);
      } else {
        log('error', `command ${cmd} failed: ${err?.stack || err}`);
      }
    },
    handlers: Object.fromEntries(Object.entries(handlers).map(([name, handler]) => [name, (params) => {
      if (typeof params.ffmpegPath === 'string' && params.ffmpegPath !== '') { ffmpeg = params.ffmpegPath; }
      return handler(params);
    }])),
  });

  const decoder = createLineDecoder(
    (message) => {
      if (closing) { return; }
      try {
        const handled = respond(message);
        if (handled === false) { log('warn', `ignored a message that is not a request: ${JSON.stringify(message).slice(0, 200)}`); return; }
        handled.catch((err) => log('warn', `could not answer a request: ${err?.message || err}`));
      } catch (err) {
        log('warn', `could not answer a request: ${err?.message || err}`);
      }
    },
    (text, why) => log('warn', `ignored an input line (${why}): ${text}`),
  );

  input.on('data', (chunk) => decoder.push(chunk));
  input.on('end', () => shutdown('the server closed our input'));
  input.on('close', () => shutdown('the server closed our input'));
  input.on('error', (err) => shutdown(`input failed: ${err.message}`));
  // A dead server also takes the output pipe with it; writing to it then fails.
  output.on?.('error', (err) => shutdown(`output failed: ${err.message}`));

  // `relay` is how the main server reaches the listener. The secret travels
  // here, over the pipe only the two processes share, and nowhere else.
  send({ event: 'ready', pid, protocol: PROTOCOL, state: stateSource, serverId: identity.serverId, relay: { port: listener.port, secret: listener.secret } });
  return { shutdown };
}
