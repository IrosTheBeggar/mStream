/**
 * The test-server harness (test/helpers/server.mjs) says what went wrong with
 * a boot.
 *
 * It used not to, for the commonest case. When a server did not answer
 * within the 90 s the harness allows, startServer() killed it and then built
 * its error from the exit code of that kill: "server exited with code 1",
 * with an empty stderr tail. That reads as a boot crash, names neither the
 * timeout nor what the server was doing, and is all that two stalled boots
 * in the full runs for #1148 left to go on. A server that really had died at
 * boot was not much better served: the server writes its reason through its
 * logger, to stdout, and only stderr was kept.
 *
 * What holds now:
 *  - a server that is not ready in time is reported as that, with what it
 *    last did with a request (refused it, answered 5xx, never answered) and
 *    the tail of both its output streams;
 *  - a request fetch would not send is reported as that. A server started on
 *    a port fetch refuses boots and is never reached, and that used to read
 *    "fetch failed" with nothing after it;
 *  - the wait is over when the budget is, even if the server is sitting on a
 *    request;
 *  - a server that exited on its own is still reported by its exit code, now
 *    with stdout as well, also when the first the harness knows of it is a
 *    request of its own that failed.
 *
 * All but the last case put a stand-in in the server's place
 * (fixtures/harness/boot-stand-in.mjs, loaded with NODE_OPTIONS=--import), so
 * that each failure is exact and a timeout takes seconds instead of the
 * ninety a real server is given. The last one is the real server.
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startServer } from '../helpers/server.mjs';
import { FETCH_REFUSES } from '../helpers/free-port.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STAND_IN = pathToFileURL(path.join(__dirname, '..', 'fixtures', 'harness', 'boot-stand-in.mjs')).href;

// A port fetch will not send a request to (10080).
const REFUSED_PORT = FETCH_REFUSES.at(-1);

// The readiness budget of the four cases that wait one out. It is also how
// long their stand-in gets to come up: to have written its two lines and, for
// a request to go a telling second unanswered, to have its port open a second
// before the end. A node process is there in a tenth of a second on an idle
// machine; the rest is for a starved CI runner. The cases run side by side,
// so the file takes one budget and not four. The other cases end when their
// server does and keep the harness's own ninety seconds.
const BUDGET_MS = 10_000;
const NOT_READY = `server not ready within ${BUDGET_MS}ms: `;

// What startServer() throws for a boot that goes wrong the given way.
async function bootFailure(mode, opts = {}) {
  const env = mode
    ? { NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --import=${STAND_IN}`.trim(), HARNESS_STAND_IN: mode }
    : {};
  let server;
  try {
    server = await startServer({ dlnaMode: 'disabled', waitForScan: false, env, ...opts });
  } catch (err) {
    return err;
  }
  await server.stop();
  return assert.fail(`startServer() took ${mode || 'this boot'} for a ready server`);
}

const times = (text, part) => text.split(part).length - 1;

// The report carries what the stand-in wrote to each stream: once in the
// message, and once in the stack, which is what a test reporter prints.
function wroteBothStreams(err, mode) {
  const { message, stack } = err;
  assert.match(message, new RegExp(`--- server stderr \\(tail\\) ---\\n(.*\\n)*stand-in \\(${mode}\\): a line on stderr`),
    `what the server wrote to stderr:\n${message}`);
  assert.match(message, new RegExp(`--- server stdout \\(tail\\) ---\\n(.*\\n)*stand-in \\(${mode}\\): a line on stdout`),
    `and to stdout:\n${message}`);
  for (const line of [`stand-in (${mode}): a line on stderr`, `stand-in (${mode}): a line on stdout`]) {
    assert.equal(times(message, line), 1, `once in the message:\n${message}`);
    assert.equal(times(stack, line), 1, `once in the stack:\n${stack}`);
  }
}

describe('test harness: a boot that fails is reported as what it was', { concurrency: true }, () => {
  test('a server that never listens is reported as a timeout, with what it had written', { timeout: 60_000 }, async () => {
    const err = await bootFailure('never-listens', { readyTimeoutMs: BUDGET_MS });
    assert.match(err.message, new RegExp(`^${NOT_READY}fetch failed \\(ECONNREFUSED\\)\\n`),
      'the timeout, and the last answer: nothing was listening');
    assert.doesNotMatch(err.message, /exited with code/,
      'the exit code of the harness\'s own kill is not the server\'s');
    wroteBothStreams(err, 'never-listens');
  });

  test('a server on a port fetch refuses is reported as a timeout that sent no request', { timeout: 60_000 }, async () => {
    // Only a caller that names the port can have one: the harness's own come
    // from helpers/free-port.mjs. Nothing needs to listen on it either, for
    // fetch gives up before it would find out.
    const err = await bootFailure('never-listens', { port: REFUSED_PORT, readyTimeoutMs: BUDGET_MS });
    assert.match(err.message, new RegExp(`^${NOT_READY}fetch failed \\(bad port\\)\\n`),
      'the timeout, and why nothing got through: without the cause this reads as a server that was down');
    assert.doesNotMatch(err.message, /exited with code/);
    wroteBothStreams(err, 'never-listens');
  });

  test('a server that answers 5xx until the budget runs out: the status and the start of its answer', { timeout: 60_000 }, async () => {
    const err = await bootFailure('answers-503', { readyTimeoutMs: BUDGET_MS });
    assert.match(err.message, new RegExp(`^${NOT_READY}it answered HTTP 503: stand-in: still starting up\\n`));
    assert.doesNotMatch(err.message, /exited with code/);
    wroteBothStreams(err, 'answers-503');
  });

  test('a server that takes requests and never answers is waited for no longer than the budget', { timeout: 60_000 }, async () => {
    const started = Date.now();
    const err = await bootFailure('accepts-only', { readyTimeoutMs: BUDGET_MS });
    const took = Date.now() - started;
    assert.match(err.message, new RegExp(`^${NOT_READY}a request went \\d+ms without an answer\\n`));
    // A fetch left to itself waits five minutes for response headers. The
    // margin is for spawning the stand-in and killing it.
    assert.ok(took < BUDGET_MS + 20_000, `the wait ended with the budget (took ${took}ms)`);
    wroteBothStreams(err, 'accepts-only');
  });

  test('a server that exits on its own is still reported by its exit code, with both streams', { timeout: 120_000 }, async () => {
    const err = await bootFailure('exits');
    assert.match(err.message, /^server exited with code 3\n/);
    assert.doesNotMatch(err.message, /not ready within/);
    wroteBothStreams(err, 'exits');
  });

  test('a server that dies with a request of the harness\'s in flight: its exit code, not the request it took down', { timeout: 120_000 }, async () => {
    // Ready, then gone on the PUT that creates the first user. The failed
    // request reaches the harness before the exit does.
    const err = await bootFailure('dies-mid-request', { users: [{ username: 'someone', password: 'not-a-secret' }] });
    assert.match(err.message, /^server exited with code 3\n/);
    assert.doesNotMatch(err.message, /fetch failed/);
    wroteBothStreams(err, 'dies-mid-request');
  });

  test('the real server, given a config it rejects: its exit code and its own account of why', { timeout: 120_000 }, async () => {
    // The server says why through its logger, which writes to stdout. Its
    // stderr holds nothing but Node's own warnings.
    const err = await bootFailure(null, { extraConfig: { port: 'not-a-port' } });
    assert.match(err.message, /^server exited with code 1\n/);
    assert.match(err.message, /--- server stdout \(tail\) ---\n[^]*Failed to validate config file[^]*"port" must be a number/,
      `the reason is in the report:\n${err.message}`);
    assert.equal(err.message.includes(String.fromCharCode(27)), false, 'without the console colours');
  });
});
