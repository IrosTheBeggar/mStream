// A stand-in for child_process.spawn in the pipeline's unit tests: a child
// whose pipes are real streams and whose life is the test's to direct.
//
// It keeps the rules of a real child that the pipeline leans on:
//
//   - 'close' comes only after everything written to its stdout has been
//     read, so a reader that has stopped reading holds it back
//   - once it has exited its stdin is gone, and a write that was still on its
//     way fails (measured with the real ffmpeg, under Node and under Bun)
//   - kill() ends it, and how it ended is reported by 'close'
//
// The real ffmpeg, through the same code, is in
// test/integration/multiroom-pipeline.test.mjs.

import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';

/**
 * { spawn, calls, proc }: `spawn` goes where the pipeline takes one; `calls`
 * is every spawn so far as { file, args, options, proc }; `proc` is the child
 * of the latest one.
 *
 * A child has:
 *   stdout, stderr    write to them what ffmpeg would write
 *   written           every piece the pipeline wrote to its stdin
 *   hold              set true: a write to stdin waits until take()
 *   take()            let one waiting write through
 *   failWrite         set to an Error: the next write to stdin fails with it
 *   mute              set true: a write that is waiting when the child exits
 *                     is never answered at all, as a runtime at fault might
 *   stdinEnded        true once the pipeline has ended its stdin
 *   exit(code, signal)   it ends, as a process does
 *   kills             the signals kill() was called with. Each ends it a
 *                     moment later, as a signal does: until then its pipes
 *                     can still deliver what was on its way
 */
export function fakeFfmpeg() {
  const calls = [];
  function spawn(file, args, options) {
    const proc = new EventEmitter();
    proc.pid = 4000 + calls.length;
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.kills = [];
    proc.written = [];
    proc.hold = false;
    proc.failWrite = null;
    proc.mute = false;
    proc.stdinEnded = false;
    const waiting = [];
    proc.take = () => {
      const next = waiting.shift();
      next?.();
      return next !== undefined;
    };
    proc.stdin = options.stdio[0] !== 'pipe' ? null : new Writable({
      write(chunk, _encoding, callback) {
        if (proc.failWrite !== null) {
          const err = proc.failWrite;
          proc.failWrite = null;
          callback(err);
          return;
        }
        proc.written.push(Buffer.from(chunk));
        if (proc.hold) { waiting.push(callback); } else { callback(); }
      },
      final(callback) {
        proc.stdinEnded = true;
        callback();
      },
    });
    let over = false;
    proc.exit = (code, signal = null) => {
      if (over) { return; }
      over = true;
      if (!proc.mute) {
        for (const callback of waiting.splice(0)) { callback(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })); }
      }
      proc.stdin?.destroy();
      const drained = [proc.stdout, proc.stderr].map((stream) => new Promise((resolve) => { stream.once('end', resolve); }));
      proc.stdout.end();
      proc.stderr.end();
      Promise.all(drained).then(() => proc.emit('close', code, signal));
    };
    proc.kill = (signal) => {
      proc.kills.push(signal);
      setImmediate(() => proc.exit(null, signal));
      return true;
    };
    calls.push({ file, args, options, proc });
    return proc;
  }
  return { spawn, calls, get proc() { return calls.at(-1)?.proc ?? null; } };
}

/** One turn of the event loop. */
export const tick = () => new Promise((resolve) => { setImmediate(resolve); });

/** Wait, a turn of the event loop at a time, until `check()` is true. */
export async function until(check, what, ms = 5000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) { throw new Error(`still waiting for ${what} after ${ms} ms`); }
    await tick();
  }
}

/** Has this promise settled after a few turns of the event loop? For "it must still be waiting". */
export async function settledSoon(promise) {
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  for (let i = 0; i < 5; i++) { await tick(); }
  return settled;
}
