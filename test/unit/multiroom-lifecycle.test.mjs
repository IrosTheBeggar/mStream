/**
 * src/state/multiroom.js — the multiroom playback engine's lifecycle, driven
 * through createController() with a fake spawner, so no process is started.
 * (test/integration/multiroom-engine.test.mjs does it with the real child.)
 *
 * What these pin:
 *
 *   - OFF MEANS OFF: with multiroom disabled nothing is spawned, armed or
 *     logged, and a request is a typed 503
 *   - LAZY: nothing is spawned until the first request, even when enabled
 *   - concurrent starts share ONE spawn
 *   - a request resolves with the engine's result; the engine saying "no" is a
 *     plain error with its message; the engine being absent, silent or dead is
 *     a 503, whichever way it failed
 *   - an engine that never reports ready is killed, and that failed start is
 *     the caller's error, not the start of a retry loop
 *   - relayTarget(), where speakers connect, is the port and secret of the
 *     engine running NOW; an engine that does not say where is handed none
 *   - an engine that WAS running and died is brought back on a backoff ladder,
 *     including when the restart itself fails; a stop ends that for good
 *   - stop() asks politely (closes stdin), waits, kills an engine that will
 *     not go, and its death is not reported as a failure
 *   - a stop() landing mid-start wins, and a stale engine's late exit cannot
 *     touch its successor
 *   - the engine's log events, stray output and stderr all reach the log
 *   - playing() is what the engine's last state event said, and every request
 *     tells the engine where ffmpeg is
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import winston from 'winston';

import { createController } from '../../src/state/multiroom.js';
import { createLineDecoder, encodeLine } from '../../src/multiroom/ipc.js';
import WebError from '../../src/util/web-error.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const is503 = (err) => err instanceof WebError && err.status === 503;

async function until(check, label, ms = 2000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) { return value; }
    if (Date.now() > end) { throw new Error(`timed out waiting for ${label}`); }
    await sleep(5);
  }
}

let nextPid = 40000;

// A stand-in for the engine process: the three pipes, 'close' / 'error', and
// kill(). Unless told otherwise it behaves like the real one: says ready,
// answers ping, exits when its stdin closes or when it is killed.
class FakeEngine extends EventEmitter {
  constructor(options = {}) {
    super();
    this.options = { ready: true, answers: true, exitsOnStdinEnd: true, exitsOnKill: true, brokenPipe: false, ...options };
    this.pid = nextPid++;
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.requests = [];
    this.killed = false;
    this.stdinEnded = false;
    this.exited = false;
    const decoder = createLineDecoder((m) => this.onRequest(m));
    const self = this;
    this.stdin = new Writable({
      write(chunk, _encoding, done) {
        if (self.options.brokenPipe) { done(new Error('write EPIPE')); return; }
        decoder.push(chunk);
        done();
      },
      final(done) {
        self.stdinEnded = true;
        done();
        if (self.options.exitsOnStdinEnd) { setImmediate(() => self.exit(0)); }
      },
    });
    // Where this engine says it takes speakers. options.relay replaces it: null
    // leaves it out of the ready event, anything else is sent as given.
    this.relay = { port: 20000 + (this.pid % 20000), secret: `relay-secret-of-${this.pid}` };
    const ready = { event: 'ready', pid: this.pid, protocol: 1, state: 'missing' };
    if (this.options.relay === undefined) { ready.relay = this.relay; } else if (this.options.relay !== null) { ready.relay = this.options.relay; }
    if (this.options.ready) { setImmediate(() => this.say(ready)); }
  }
  say(message) { if (!this.exited) { this.stdout.write(encodeLine(message)); } }
  onRequest(m) {
    this.requests.push(m);
    if (!this.options.answers) { return; }
    if (m.cmd === 'ping') { this.say({ id: m.id, ok: true, result: { pong: true, pid: this.pid } }); }
    else if (m.cmd === 'refuse') { this.say({ id: m.id, ok: false, error: 'no such group' }); }
    else if (m.cmd === 'hang') { /* never answers */ }
    else { this.say({ id: m.id, ok: false, error: `unknown command: ${m.cmd}` }); }
  }
  kill(signal = 'SIGTERM') {
    this.killed = true;
    this.killSignal = signal;
    if (this.options.exitsOnKill) { setImmediate(() => this.exit(null, signal)); }
    return true;
  }
  // The process ends: its pipes close, then 'close' fires.
  exit(code, signal = null) {
    if (this.exited) { return; }
    this.exited = true;
    this.stdout.end();
    this.stderr.end();
    setImmediate(() => this.emit('close', code, signal));
  }
}

// deps with short timings. `plan` is consumed one entry per spawn: an options
// object for a FakeEngine, or an Error for a spawn that throws.
function makeDeps(overrides = {}, plan = []) {
  const spawned = [];
  const deps = {
    spawn: (payload) => {
      const next = plan.shift();
      if (next instanceof Error) { spawned.push({ payload, error: next }); throw next; }
      const engine = new FakeEngine(next || {});
      spawned.push({ payload, engine });
      return engine;
    },
    enabled: () => true,
    dataDir: () => '/data/db/multiroom',
    readyTimeoutMs: 80,
    stopWaitMs: 80,
    requestTimeoutMs: 80,
    restartDelaysMs: [20, 40],
    stableAfterMs: 60000,
    mainLagWarnMs: 1000,
    ...overrides,
  };
  return { deps, spawned };
}

// Capture winston output for the duration of `fn`.
async function withLogs(fn) {
  const lines = { info: [], warn: [], error: [], debug: [] };
  const real = { info: winston.info, warn: winston.warn, error: winston.error, debug: winston.debug };
  for (const level of Object.keys(lines)) { winston[level] = (line) => { lines[level].push(String(line)); }; }
  try { await fn(lines); } finally { Object.assign(winston, real); }
  return lines;
}

describe('multiroom lifecycle: off and lazy', () => {
  test('off means off: nothing is spawned, armed or logged, and a request is a 503', async () => {
    const { deps, spawned } = makeDeps({ enabled: () => false });
    const c = createController(deps);
    const logs = await withLogs(async () => {
      c.arm();
      await assert.rejects(c.start(), is503);
      await assert.rejects(c.request('ping'), (err) => is503(err) && /turned off/.test(err.message));
      await c.stop();
    });
    assert.equal(spawned.length, 0);
    assert.deepEqual(logs, { info: [], warn: [], error: [], debug: [] }, 'off is not worth a log line');
    const s = c.status();
    assert.equal(s.enabled, false);
    assert.equal(s.running, false);
    assert.equal(s.mainThread, null, 'the stall monitor is not armed either');
  });

  test('lazy: enabled spawns nothing until the first request', async () => {
    const { deps, spawned } = makeDeps();
    const c = createController(deps);
    c.arm();
    await sleep(30);
    assert.equal(spawned.length, 0);
    assert.equal(c.status().running, false);
    assert.deepEqual(await c.request('ping'), { pong: true, pid: spawned[0].engine.pid });
    assert.equal(spawned.length, 1);
    assert.deepEqual(JSON.parse(spawned[0].payload), { dataDir: '/data/db/multiroom' });
    await c.stop();
  });

  test('arm() follows the setting: the main-thread monitor runs while multiroom is on', async () => {
    let on = true;
    const { deps } = makeDeps({ enabled: () => on });
    const c = createController(deps);
    c.arm();
    assert.deepEqual(c.status().mainThread, { blocks: 0, worstMs: 0, lastMs: 0 });
    c.arm();   // a second boot does not stack a second monitor
    on = false;
    c.arm();
    assert.equal(c.status().mainThread, null);
    await c.stop();
  });
});

describe('multiroom lifecycle: starting and asking', () => {
  test('concurrent starts and requests share one spawn', async () => {
    const { deps, spawned } = makeDeps();
    const c = createController(deps);
    const results = await Promise.all([c.start(), c.request('ping'), c.start(), c.request('ping')]);
    assert.equal(spawned.length, 1);
    assert.equal(results[1].pong, true);
    await c.start();   // already up: resolves at once, spawns nothing
    assert.equal(spawned.length, 1);
    const s = c.status();
    assert.equal(s.running, true);
    assert.equal(s.pid, spawned[0].engine.pid);
    assert.equal(s.starts, 1);
    await c.stop();
  });

  test('the ready event is announced, with the pid', async () => {
    const { deps, spawned } = makeDeps();
    const c = createController(deps);
    const seen = [];
    c.events.on('ready', (e) => seen.push(e));
    await c.start();
    assert.deepEqual(seen, [{ pid: spawned[0].engine.pid }]);
    await c.stop();
  });

  test('the engine saying no is a plain error with its message, not a 503', async () => {
    const { deps } = makeDeps();
    const c = createController(deps);
    await assert.rejects(c.request('refuse'), (err) => !is503(err) && err.message === 'no such group');
    assert.equal((await c.request('ping')).pong, true, 'and the engine is still there');
    await c.stop();
  });

  test('an engine that does not answer is a 503 for that request only', async () => {
    const { deps, spawned } = makeDeps();
    const c = createController(deps);
    await assert.rejects(c.request('hang'), (err) => is503(err) && /did not answer \(hang\)/.test(err.message));
    assert.equal((await c.request('ping')).pong, true);
    assert.equal(spawned.length, 1, 'a slow answer is not a reason to restart the engine');
    await c.stop();
  });

  test('a write into a dead pipe fails that request with a 503 and does not crash', async () => {
    const { deps } = makeDeps({}, [{ brokenPipe: true }]);
    const c = createController(deps);
    await withLogs(async () => {
      await assert.rejects(c.request('ping'), (err) => is503(err) && /not answering/.test(err.message));
    });
    await c.stop();
  });

  test('a spawn that throws is a 503, and the next request tries again', async () => {
    const { deps, spawned } = makeDeps({}, [new Error('spawn UNKNOWN')]);
    const c = createController(deps);
    await assert.rejects(c.start(), (err) => is503(err) && /spawn UNKNOWN/.test(err.message));
    assert.equal(c.status().running, false);
    assert.equal((await c.request('ping')).pong, true);
    assert.equal(spawned.length, 2);
    await c.stop();
  });

  test('a child without pipes is refused instead of being talked to', async () => {
    const { deps } = makeDeps({ spawn: () => ({ stdin: null, stdout: null, kill() {} }) });
    const c = createController(deps);
    await assert.rejects(c.start(), (err) => is503(err) && /no input or output pipe/.test(err.message));
  });

  test('an engine that never reports ready is killed; the failed start is not retried by itself', async () => {
    const { deps, spawned } = makeDeps({}, [{ ready: false }]);
    const c = createController(deps);
    const logs = await withLogs(async () => {
      await assert.rejects(c.start(), is503);
      await sleep(120);   // longer than the whole restart ladder
    });
    assert.equal(spawned.length, 1, 'no retry loop for an engine that never came up');
    assert.equal(spawned[0].engine.killed, true);
    assert.equal(spawned[0].engine.killSignal, 'SIGKILL', 'not a signal an engine stuck in its start-up could put off');
    assert.equal(logs.warn.some((l) => /did not report ready within 80 ms/.test(l)), true);
    assert.equal(c.status().recovering, false);
    // the next request is a fresh attempt
    assert.equal((await c.request('ping')).pong, true);
    assert.equal(spawned.length, 2);
    await c.stop();
  });
});

describe('multiroom lifecycle: where speakers connect', () => {
  const targetOf = (fake) => ({ host: '127.0.0.1', port: fake.relay.port, secret: fake.relay.secret });
  const GOOD_SECRET = 'a-secret-of-the-right-kind';

  test('relayTarget() starts the engine and gives its loopback port and secret', async () => {
    const { deps, spawned } = makeDeps();
    const c = createController(deps);
    const [a, b] = await Promise.all([c.relayTarget(), c.relayTarget()]);
    assert.equal(spawned.length, 1, 'two speakers arriving together share one spawn');
    assert.deepEqual(a, targetOf(spawned[0].engine));
    assert.deepEqual(b, a);
    assert.deepEqual(await c.relayTarget(), a, 'and a third finds the engine up');
    assert.equal(spawned.length, 1);
    await c.stop();
  });

  test('off means off for speakers too: a 503, and nothing is spawned', async () => {
    const { deps, spawned } = makeDeps({ enabled: () => false });
    const c = createController(deps);
    await assert.rejects(c.relayTarget(), (err) => is503(err) && /turned off/.test(err.message));
    assert.equal(spawned.length, 0);
  });

  test('an engine that cannot be started is a 503 for the speaker, and the next one tries again', async () => {
    const { deps, spawned } = makeDeps({}, [new Error('spawn UNKNOWN')]);
    const c = createController(deps);
    await assert.rejects(c.relayTarget(), (err) => is503(err) && /spawn UNKNOWN/.test(err.message));
    assert.deepEqual(await c.relayTarget(), targetOf(spawned[1].engine));
    await c.stop();
  });

  for (const [what, relay] of [
    ['nothing about it', null],
    ['port 0', { port: 0, secret: GOOD_SECRET }],
    ['a port past 65535', { port: 65536, secret: GOOD_SECRET }],
    ['a port that is not a whole number', { port: 8080.5, secret: GOOD_SECRET }],
    ['a port as text', { port: '8080', secret: GOOD_SECRET }],
    ['an empty secret', { port: 8080, secret: '' }],
    ['a secret that is not text', { port: 8080, secret: 5 }],
    ['a secret too short to be one', { port: 8080, secret: 'short' }],
    ['a secret no header could carry', { port: 8080, secret: [GOOD_SECRET, 'x-injected: 1'].join(String.fromCharCode(13, 10)) }],
    ['something that is not an object', 'ws://127.0.0.1:8080'],
  ]) {
    test(`an engine whose ready event says ${what} is handed no speakers: a 503, and it still answers requests`, async () => {
      const { deps } = makeDeps({}, [{ relay }]);
      const c = createController(deps);
      await assert.rejects(c.relayTarget(), (err) => is503(err) && /did not say where it takes speakers/.test(err.message));
      assert.equal((await c.request('ping')).pong, true);
      await c.stop();
    });
  }

  test('speakers are sent to this machine and nowhere else, whatever the engine says about a host', async () => {
    const { deps } = makeDeps({}, [{ relay: { host: 'elsewhere.example', port: 8080, secret: GOOD_SECRET } }]);
    const c = createController(deps);
    assert.deepEqual(await c.relayTarget(), { host: '127.0.0.1', port: 8080, secret: GOOD_SECRET });
    await c.stop();
  });

  test('an engine that came back after dying is reached at ITS port, with ITS secret', async () => {
    const { deps, spawned } = makeDeps();
    const c = createController(deps);
    const before = await c.relayTarget();
    await withLogs(async () => {
      spawned[0].engine.exit(1);
      await until(() => spawned.length === 2 && c.status().running, 'the replacement engine');
    });
    const after = await c.relayTarget();
    assert.deepEqual(after, targetOf(spawned[1].engine));
    assert.notEqual(after.port, before.port);
    assert.notEqual(after.secret, before.secret, 'the secret of the engine that died opens nothing');
    await c.stop();
  });

  test('after a stop, the next speaker starts a fresh engine', async () => {
    const { deps, spawned } = makeDeps();
    const c = createController(deps);
    await c.relayTarget();
    await withLogs(() => c.stop());
    assert.equal(c.status().running, false);
    assert.deepEqual(await c.relayTarget(), targetOf(spawned[1].engine));
    assert.equal(spawned.length, 2);
    await c.stop();
  });
});

describe('multiroom lifecycle: an engine that dies', () => {
  test('a running engine that dies fails its pending requests and is brought back', async () => {
    const { deps, spawned } = makeDeps();
    const c = createController(deps);
    const exits = [];
    c.events.on('exit', (e) => exits.push(e));
    await c.start();
    const first = spawned[0].engine;
    const logs = await withLogs(async () => {
      const pending = c.request('hang', {}, 5000);
      const rejected = assert.rejects(pending, (err) => is503(err) && /exited \(code 1/.test(err.message));
      first.exit(1);
      await rejected;
      assert.equal(c.status().running, false);
      await until(() => spawned.length === 2 && c.status().running, 'the replacement engine');
    });
    assert.deepEqual(exits, [{ code: 1, signal: null, expected: false }]);
    assert.equal(logs.warn.some((l) => /engine exited \(code 1, signal null\) after/.test(l)), true);
    assert.equal(logs.info.some((l) => /restarting the engine in 0\.02 s \(attempt 1\)/.test(l)), true);
    const s = c.status();
    assert.equal(s.unexpectedExits, 1);
    assert.equal(s.starts, 2);
    assert.equal(s.recovering, false, 'recovered');
    assert.notEqual(s.pid, first.pid);
    assert.equal(s.lastExit.expected, false);
    await c.stop();
  });

  test('restarts climb the ladder while they keep failing, then recover', async () => {
    // engine 1 runs and dies; 2 and 3 die before ready; 4 cannot even be spawned; 5 comes up
    const plan = [{}, { ready: false }, { ready: false }, new Error('spawn EAGAIN'), {}];
    const { deps, spawned } = makeDeps({ restartDelaysMs: [10, 20, 30] }, plan);
    const c = createController(deps);
    await c.start();
    const logs = await withLogs(async () => {
      spawned[0].engine.exit(1);
      await until(() => spawned.length >= 2, 'restart 1');
      spawned[1].engine.exit(1);
      await until(() => spawned.length >= 3, 'restart 2');
      spawned[2].engine.exit(1);
      await until(() => spawned.length >= 5 && c.status().running, 'the engine that finally comes up');
    });
    const delays = logs.info.filter((l) => /restarting the engine/.test(l)).map((l) => /in ([\d.]+) s \(attempt (\d)\)/.exec(l).slice(1, 3));
    assert.deepEqual(delays, [['0.01', '1'], ['0.02', '2'], ['0.03', '3'], ['0.03', '4']], 'the last rung repeats');
    assert.equal(logs.warn.some((l) => /restart failed: .*spawn EAGAIN/.test(l)), true, 'a spawn that throws mid-recovery is logged and retried');
    assert.equal(c.status().recovering, false);
    assert.equal((await c.request('ping')).pong, true);
    await c.stop();
  });

  test('an engine that stayed up long enough starts the ladder over', async () => {
    const { deps, spawned } = makeDeps({ restartDelaysMs: [10, 500], stableAfterMs: 30 });
    const c = createController(deps);
    await c.start();
    const logs = await withLogs(async () => {
      spawned[0].engine.exit(1);                                   // died young: rung 1 (10 ms)
      await until(() => spawned.length === 2 && c.status().running, 'restart 1');
      await sleep(60);                                             // engine 2 is now "stable"
      spawned[1].engine.exit(1);
      await until(() => spawned.length === 3 && c.status().running, 'restart 2', 400);
    });
    const attempts = logs.info.filter((l) => /restarting the engine/.test(l)).map((l) => /attempt (\d)/.exec(l)[1]);
    assert.deepEqual(attempts, ['1', '1'], 'back on the first rung, not the 500 ms one');
    await c.stop();
  });

  test('a caller does not jump the ladder: while a dead engine waits out its delay, requests and speakers are told to come back', async () => {
    const { deps, spawned } = makeDeps({ restartDelaysMs: [1500] });
    const c = createController(deps);
    await c.start();
    await withLogs(async () => {
      spawned[0].engine.exit(1);
      await until(() => c.status().restartPending, 'a scheduled restart');
      await assert.rejects(c.request('ping'), (err) => is503(err) && /is being restarted; try again shortly/.test(err.message));
      await assert.rejects(c.relayTarget(), (err) => is503(err) && /is being restarted/.test(err.message));
      await assert.rejects(c.start(), is503);
      assert.equal(spawned.length, 1, 'nobody started an engine ahead of the ladder');
      assert.equal(c.status().restartPending, true, 'and the restart is still on its way');
      await until(() => spawned.length === 2 && c.status().running, 'the ladder to bring the engine back', 5000);
    });
    assert.equal((await c.request('ping')).pong, true);
    await c.stop();
  });

  test('an engine that dies whenever it is used comes back at the pace of the ladder, however often a speaker asks', async () => {
    const delays = [60, 120, 240];
    const { deps, spawned } = makeDeps({ restartDelaysMs: delays });
    const c = createController(deps);
    await c.start();
    let asking = true;
    let refusals = 0;
    const speaker = (async () => {
      while (asking) {
        await c.relayTarget().catch(() => { refusals += 1; });
        await sleep(5);
      }
    })();
    const waits = [];
    const logs = await withLogs(async () => {
      for (let i = 0; i < delays.length; i++) {
        const diedAt = Date.now();
        spawned[i].engine.exit(1);
        await until(() => spawned.length === i + 2, `restart ${i + 1}`, 5000);
        waits.push(Date.now() - diedAt);
        await until(() => c.status().running, 'the new engine to be ready');
      }
    });
    asking = false;
    await speaker;
    for (const [i, waited] of waits.entries()) {
      assert.ok(waited >= delays[i] - 10, `restart ${i + 1} came ${waited} ms after the engine died; the ladder says ${delays[i]}`);
    }
    assert.equal(spawned.length, delays.length + 1, 'one engine per rung, and none in between');
    assert.ok(refusals > 0, 'the speaker was told to come back while the engine was down');
    const attempts = logs.info.filter((l) => /restarting the engine/.test(l)).map((l) => /attempt (\d)/.exec(l)[1]);
    assert.deepEqual(attempts, ['1', '2', '3'], 'the rungs climb: asking does not start the ladder over');
    await c.stop();
  });

  test('a stop ends the recovery: nothing comes back afterwards', async () => {
    const { deps, spawned } = makeDeps({ restartDelaysMs: [40] });
    const c = createController(deps);
    await c.start();
    await withLogs(async () => {
      spawned[0].engine.exit(1);
      await until(() => c.status().restartPending, 'a scheduled restart');
      await c.stop();
      await sleep(120);
    });
    assert.equal(spawned.length, 1);
    assert.equal(c.status().restartPending, false);
    assert.equal(c.status().recovering, false);
  });

  test('turning multiroom off ends the recovery too', async () => {
    let on = true;
    const { deps, spawned } = makeDeps({ enabled: () => on, restartDelaysMs: [20] });
    const c = createController(deps);
    await c.start();
    await withLogs(async () => {
      on = false;
      spawned[0].engine.exit(1);
      await sleep(100);
    });
    assert.equal(spawned.length, 1);
  });
});

describe('multiroom lifecycle: stopping', () => {
  test('stop() closes the engine\'s input, waits for it, and its exit is not a failure', async () => {
    const { deps, spawned } = makeDeps();
    const c = createController(deps);
    await c.start();
    const engine = spawned[0].engine;
    const logs = await withLogs(() => c.stop());
    assert.equal(engine.stdinEnded, true, 'asked by closing its input');
    assert.equal(engine.killed, false, 'a cooperative engine is not killed');
    assert.equal(engine.exited, true, 'stop() resolved after the exit');
    assert.deepEqual(logs.warn, []);
    assert.equal(logs.info.some((l) => /engine stopped \(code 0\)/.test(l)), true);
    const s = c.status();
    assert.equal(s.running, false);
    assert.equal(s.unexpectedExits, 0);
    assert.equal(s.lastExit.expected, true);
    await sleep(60);
    assert.equal(spawned.length, 1, 'and it stays stopped');
  });

  test('an engine that ignores the request is killed after the wait', async () => {
    const { deps, spawned } = makeDeps({}, [{ exitsOnStdinEnd: false }]);
    const c = createController(deps);
    await c.start();
    const t0 = Date.now();
    const logs = await withLogs(() => c.stop());
    assert.equal(spawned[0].engine.killed, true);
    assert.ok(Date.now() - t0 >= 70, 'it was given the wait first');
    assert.equal(logs.warn.some((l) => /did not exit within 80 ms of being asked; killing it/.test(l)), true);
  });

  test('stop() gives up on an engine that survives the kill, instead of hanging', async () => {
    const { deps } = makeDeps({}, [{ exitsOnStdinEnd: false, exitsOnKill: false }]);
    const c = createController(deps);
    await c.start();
    const t0 = Date.now();
    await withLogs(() => c.stop());
    assert.ok(Date.now() - t0 < 3000);
  });

  test('a request after stop() starts a fresh engine', async () => {
    const { deps, spawned } = makeDeps();
    const c = createController(deps);
    await c.start();
    await c.stop();
    assert.equal((await c.request('ping')).pid, spawned[1].engine.pid);
    assert.equal(spawned.length, 2);
    await c.stop();
  });

  test('the next engine is not spawned until the previous one has exited', async () => {
    const { deps, spawned } = makeDeps({ stopWaitMs: 300 }, [{ exitsOnStdinEnd: false }]);
    const c = createController(deps);
    await c.start();
    const first = spawned[0].engine;
    const stopping = c.stop();          // first is asked, and takes its time
    const starting = c.start();
    await sleep(40);
    assert.equal(spawned.length, 1, 'two engines must never share one state file');
    first.exit(0);
    await stopping;
    await starting;
    assert.equal(spawned.length, 2);
    await c.stop();
  });

  test('a stop() landing mid-start wins: the start is refused and the engine told to go', async () => {
    const { deps, spawned } = makeDeps({}, [{ ready: false }]);
    const c = createController(deps);
    const starting = c.start();
    const refused = assert.rejects(starting, is503);
    await sleep(10);
    await c.stop();
    await refused;
    assert.equal(spawned[0].engine.stdinEnded, true);
    assert.equal(c.status().running, false);
    assert.equal(c.status().unexpectedExits, 0, 'an exit we asked for');
  });

  test('a stale engine exiting late cannot touch its successor', async () => {
    // the first engine ignores both the request and the kill, and only exits much later
    const { deps, spawned } = makeDeps({ stopWaitMs: 20 }, [{ exitsOnStdinEnd: false, exitsOnKill: false }]);
    const c = createController(deps);
    await c.start();
    const stale = spawned[0].engine;
    await withLogs(() => c.stop());       // gives up on it after the kill
    await c.start();
    const fresh = spawned[1].engine;
    assert.equal(c.status().pid, fresh.pid);
    await withLogs(async () => {
      stale.exit(0);
      await sleep(30);
    });
    assert.equal(c.status().running, true, 'the successor is untouched');
    assert.equal(c.status().pid, fresh.pid);
    assert.equal((await c.request('ping')).pid, fresh.pid);
    await c.stop();
  });

  test('restart() is a stop and a start', async () => {
    const { deps, spawned } = makeDeps();
    const c = createController(deps);
    await c.start();
    await c.restart();
    assert.equal(spawned.length, 2);
    assert.equal(spawned[0].engine.exited, true);
    assert.equal(c.status().pid, spawned[1].engine.pid);
    await c.stop();
  });

  test('killSync() closes the input and kills at once, without waiting', async () => {
    const { deps, spawned } = makeDeps({}, [{ exitsOnStdinEnd: false }]);
    const c = createController(deps);
    await c.start();
    c.killSync();
    assert.equal(spawned[0].engine.stdinEnded || spawned[0].engine.stdin.writableEnded, true);
    assert.equal(spawned[0].engine.killed, true);
    assert.equal(c.status().running, false);
    await sleep(30);
  });
});

describe('multiroom lifecycle: what the engine says', () => {
  test('log events go to the log at their level; unknown levels are info', async () => {
    const { deps, spawned } = makeDeps();
    const c = createController(deps);
    await c.start();
    const engine = spawned[0].engine;
    const logs = await withLogs(async () => {
      engine.say({ event: 'log', level: 'warn', msg: 'saved state is unusable' });
      engine.say({ event: 'log', level: 'debug', msg: 'stopping' });
      engine.say({ event: 'log', level: 'shout', msg: 'odd level' });
      await sleep(20);
    });
    assert.deepEqual(logs.warn, ['[multiroom] saved state is unusable']);
    assert.deepEqual(logs.debug, ['[multiroom] stopping']);
    assert.deepEqual(logs.info, ['[multiroom] odd level']);
    await c.stop();
  });

  test('other events are handed on as they came', async () => {
    const { deps, spawned } = makeDeps();
    const c = createController(deps);
    await c.start();
    const seen = [];
    c.events.on('engine-event', (m) => seen.push(m));
    spawned[0].engine.say({ event: 'state', rev: 3 });
    await until(() => seen.length === 1, 'the event');
    assert.deepEqual(seen, [{ event: 'state', rev: 3 }]);
    await c.stop();
  });

  test('playing() follows the state events of the engine, and is false whenever no engine is running', async () => {
    const { deps, spawned } = makeDeps();
    const c = createController(deps);
    assert.equal(c.playing(), false, 'nothing has been started');
    await c.start();
    assert.equal(c.playing(), false);
    assert.equal(c.status().playing, false);
    const seen = [];
    c.events.on('engine-event', (m) => seen.push(m));
    const say = async (state) => {
      const count = seen.length + 1;
      spawned.at(-1).engine.say({ event: 'state', rev: count, state });
      await until(() => seen.length === count, 'the state event');
    };
    await say({ groups: [{ id: 'a', state: 'paused' }, { id: 'b', state: 'playing' }], speakers: [] });
    assert.equal(c.playing(), true);
    assert.equal(c.status().playing, true);
    await say({ groups: [{ id: 'a', state: 'paused' }, { id: 'b', state: 'stopped' }], speakers: [] });
    assert.equal(c.playing(), false);
    // What is not a state at all is not "playing".
    for (const odd of [undefined, null, {}, { groups: 'many' }, { groups: [null, 5, { state: 'PLAYING' }] }]) {
      await say(odd);
      assert.equal(c.playing(), false, JSON.stringify(odd));
    }
    await say({ groups: [{ state: 'playing' }] });
    assert.equal(c.playing(), true);
    // The engine dies: whatever it was playing, it is not playing now, and its successor starts from nothing.
    spawned[0].engine.exit(1);
    await until(() => c.status().unexpectedExits === 1, 'the exit');
    assert.equal(c.playing(), false);
    await until(() => c.status().running, 'the restart');
    assert.equal(c.playing(), false);
    await say({ groups: [{ state: 'playing' }] });
    assert.equal(c.playing(), true);
    await c.stop();
    assert.equal(c.playing(), false);

    // An engine that has not said it is ready is not playing, whatever else it says.
    const slow = makeDeps({}, [{ ready: false }]);
    const d = createController(slow.deps);
    const starting = d.start();
    await until(() => slow.spawned.length === 1, 'the engine to be started');
    const heard = [];
    d.events.on('engine-event', (m) => heard.push(m));
    const engine = slow.spawned[0].engine;
    engine.say({ event: 'state', rev: 1, state: { groups: [{ state: 'playing' }] } });
    await until(() => heard.length === 1, 'the state event');
    assert.equal(d.playing(), false);
    engine.say({ event: 'ready', pid: engine.pid, protocol: 2, state: 'missing', relay: engine.relay });
    await starting;
    assert.equal(d.playing(), true, 'ready now, and that was the last it said of its groups');
    await d.stop();
  });

  test('a request says where ffmpeg is, whenever this server knows', async () => {
    let ffmpeg = null;
    const { deps, spawned } = makeDeps({ ffmpegPath: () => ffmpeg });
    const c = createController(deps);
    await c.request('ping', { a: 1 });
    ffmpeg = '/opt/mstream/bin/ffmpeg/ffmpeg';
    const mine = { a: 2 };
    await c.request('ping', mine);
    await c.request('ping');
    ffmpeg = '';
    await c.request('ping', { a: 3 });
    assert.deepEqual(spawned[0].engine.requests.map((m) => m.params), [
      { a: 1 },
      { a: 2, ffmpegPath: '/opt/mstream/bin/ffmpeg/ffmpeg' },
      { ffmpegPath: '/opt/mstream/bin/ffmpeg/ffmpeg' },
      { a: 3 },
    ]);
    assert.deepEqual(mine, { a: 2 }, 'the object the caller passed is left as it was');
    await c.stop();
  });

  test('stray output on the protocol stream is logged, and does not break it', async () => {
    const { deps, spawned } = makeDeps();
    const c = createController(deps);
    await c.start();
    const engine = spawned[0].engine;
    const logs = await withLogs(async () => {
      engine.stdout.write('(node:1) Warning: something wrote to stdout\n');
      engine.say({ id: 999, ok: true, result: 'nobody asked' });
      await sleep(20);
      assert.equal((await c.request('ping')).pong, true);
    });
    assert.equal(logs.warn.length, 1);
    assert.match(logs.warn[0], /unexpected engine output \(not JSON\): \(node:1\) Warning/);
    assert.equal(logs.debug.some((l) => /unmatched engine message/.test(l)), true);
    await c.stop();
  });

  test('stderr is logged line by line as errors, including a last line with no newline', async () => {
    const { deps, spawned } = makeDeps();
    const c = createController(deps);
    await c.start();
    const engine = spawned[0].engine;
    const logs = await withLogs(async () => {
      engine.stderr.write('multiroom engine crashed: TypeError: x is not a function\n    at run (engine.js:10:3)\n');
      engine.stderr.write('last words');
      engine.exit(1);
      await until(() => c.status().unexpectedExits === 1, 'the exit');
      await c.stop();
    });
    assert.deepEqual(logs.error, [
      '[multiroom] multiroom engine crashed: TypeError: x is not a function',
      '[multiroom]     at run (engine.js:10:3)',
      '[multiroom] last words',
    ]);
  });
});
