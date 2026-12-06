// One ffmpeg child process, as the decoder and the encoders start it.
//
// Both want the same few things of it: its output on a pipe, the last lines it
// wrote to stderr (the only place ffmpeg says why it gave up), and ONE answer
// to "has it gone, and how", whether it ran and exited, was killed, or could
// not be started at all.
//
// This runs in the playback process, where anything uncaught is fatal (see
// process.mjs). So every stream here has an error handler: a pipe that breaks
// because ffmpeg went away must not take the engine with it.
//
// An ffmpeg started here does not outlive the engine. Its pipes are the
// engine's own: one that writes to us fails on its next write once we are
// gone, and one that reads from us sees the end of its input. (On Windows the
// runtime does not wait for that: its children are in a job that ends with
// it.) An ffmpeg that is stuck opening a file, on a dead network share say,
// gets to that write only when the open returns.
//
// What does outlive its use is an ffmpeg nobody ended: a decoder that is
// neither read to its end nor stopped, an encoder that is neither ended nor
// stopped. It waits for as long as the engine runs, and a decoder's keeps
// the track's file open. runningFfmpeg() is how that shows.

import { spawn as nodeSpawn } from 'node:child_process';

// ffmpeg runs with -loglevel error, so this is the end of what went wrong.
const STDERR_TAIL_CHARS = 2000;

let running = 0;

/**
 * How many ffmpeg processes started here have not gone yet. With nothing
 * playing it is zero; a number that only grows is a decoder or an encoder
 * that was dropped without being stopped.
 */
export const runningFfmpeg = () => running;

/**
 * A logger that is safe to call from anywhere in the pipeline. One that
 * throws has nowhere left to say so, and it must not turn a log line into a
 * broken stream or an engine that has to be restarted.
 */
export function safely(log) {
  return (level, msg) => {
    try { log(level, msg); } catch (_err) { /* there is nowhere left to report it */ }
  };
}

/**
 * Start ffmpeg.
 *   args    its arguments
 *   feed    true to get a pipe to its stdin; false leaves it with none
 *   log     (level, message), made safe with safely() by the caller
 * Returns { proc, exited, kill }:
 *   proc     the child process, or null when it could not even be attempted
 *   exited   resolves, never rejects, once it has gone and its pipes have
 *            closed: { code, signal, error, stderr }. `error` is why it could
 *            not be started, else null. `stderr` is the end of what it wrote.
 *            A stdout that nobody reads keeps this waiting: its last bytes
 *            have not been taken yet
 *   kill()   end it now. Safe at any time, any number of times
 */
export function startFfmpeg({ ffmpegPath, args, feed = false, spawn = nodeSpawn, log = () => {} }) {
  let stderr = '';
  let settled = false;
  let counted = false;
  let settle;
  const exited = new Promise((resolve) => { settle = resolve; });
  const finish = (result) => {
    if (settled) { return; }
    settled = true;
    if (counted) { running -= 1; }
    settle({ ...result, stderr: stderr.trim() });
  };

  let proc;
  try {
    proc = spawn(ffmpegPath, args, { stdio: [feed ? 'pipe' : 'ignore', 'pipe', 'pipe'], windowsHide: true });
  } catch (err) {
    // Arguments the runtime will not pass on, such as a path with a NUL in it.
    finish({ code: null, signal: null, error: err });
    return { proc: null, exited, kill() {} };
  }
  counted = true;
  running += 1;

  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (text) => { stderr = (stderr + text).slice(-STDERR_TAIL_CHARS); });
  // A broken pipe is not news by itself. What it means is that the process is
  // going, and 'close' reports that with the exit code and what ffmpeg said.
  const quiet = () => {};
  proc.stderr.on('error', quiet);
  proc.stdout.on('error', quiet);
  proc.stdin?.on('error', quiet);

  proc.on('error', (err) => {
    if (proc.pid === undefined) {
      // It never started (no such binary, no permission). Some runtimes follow
      // this with 'close' and some do not; the first of the two settles it.
      finish({ code: null, signal: null, error: err });
      return;
    }
    // It did start, so this is a signal that could not be delivered. It is
    // still running or already gone; 'close' says which.
    log('warn', `ffmpeg (pid ${proc.pid}): ${err?.message || err}`);
  });
  proc.on('close', (code, signal) => finish({ code, signal, error: null }));

  return {
    proc,
    exited,
    kill() {
      if (!settled) { proc.kill('SIGKILL'); }
    },
  };
}

/** How a process ended, in words, for an error message: "exit code 1" or "killed by SIGKILL". */
export function describeExit({ code, signal }) {
  if (signal) { return `killed by ${signal}`; }
  return `exit code ${code}`;
}

/** The last line or two ffmpeg wrote, cut to a length that fits a log line. */
export function lastWords(stderr, max = 300) {
  const lines = stderr.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '');
  const text = lines.slice(-2).join(' | ');
  return text.length > max ? `${text.slice(0, max)}...` : text;
}
