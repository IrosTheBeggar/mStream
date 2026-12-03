// Entry of the multiroom playback process (worker role "multiroom").
//
// Started by src/state/multiroom.js through launchWorker: forked as this file
// under Node, self-dispatched by the binary (--mstream-worker=multiroom) in a
// Bun standalone build. Like every worker it runs on import and takes its
// payload from the last argv element.
//
// stdin  : requests from the main server, one JSON object per line
// stdout : replies and events. NOTHING else may be written to stdout here or
//          in anything this process imports: a stray console.log would land in
//          the protocol stream. (That is why the engine has no winston; its
//          log lines travel as "log" events and the main server prints them.)
// stderr : a crash's last words only.

import { readPayload, runEngine } from './engine.js';

const payload = readPayload(process.argv);
if (!payload) {
  process.stderr.write('multiroom engine: the payload (last argument) must be JSON with a "dataDir"\n', () => process.exit(2));
} else {
  // Anything uncaught is a bug. Say what it was on stderr, which the main
  // server logs line by line, and exit: the server restarts the engine.
  const crash = (kind) => (err) => {
    process.stderr.write(`multiroom engine ${kind}: ${err?.stack || err}\n`, () => process.exit(1));
  };
  process.on('uncaughtException', crash('crashed'));
  process.on('unhandledRejection', crash('crashed (unhandled rejection)'));

  let engine = null;
  let stopEarly = null;   // a reason to stop that arrived before the engine was up
  const stop = (reason) => { if (engine) { engine.shutdown(reason); } else { stopEarly = reason; } };

  // A console's Ctrl+C reaches this process as well as the server. Take the
  // same clean path as a closed pipe, so state is saved either way.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
    try { process.on(signal, () => stop(`received ${signal}`)); } catch (_err) { /* not a signal on this platform */ }
  }
  // Forked under Node there is an IPC channel as well; it closing also means
  // the server is gone.
  process.on('disconnect', () => stop('the server went away'));

  engine = await runEngine({ payload, input: process.stdin, output: process.stdout, exit: (code) => process.exit(code) });
  if (stopEarly) { engine.shutdown(stopEarly); }
}
