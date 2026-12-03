/**
 * src/multiroom/engine.js — the playback process's top level, run here in
 * this process with streams of the test's own instead of a real stdin/stdout.
 * (test/integration/multiroom-engine.test.mjs runs it as a real child.)
 *
 * What these pin:
 *
 *   - the payload is the last argv element and must name a data directory
 *   - the first thing the engine says is "ready", with how its state loaded
 *   - it answers ping / state.get / status, answers an unknown command with an
 *     error, and survives input that is not a request at all
 *   - its input closing is its cue to stop: state is flushed and exit(0) is
 *     called, exactly once however many ways the stop is signalled
 *   - log lines travel as "log" events on the protocol stream, because stdout
 *     IS the protocol stream
 */

import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { readPayload, runEngine, PROTOCOL } from '../../src/multiroom/engine.js';
import { createLineDecoder, encodeLine } from '../../src/multiroom/ipc.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let dir;
beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mstream-multiroom-engine-')); });
afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });

// Start an engine on in-memory pipes. `ask(cmd, params)` sends a request and
// resolves with its reply; `messages` is everything the engine has said.
async function boot() {
  const input = new PassThrough();
  const output = new PassThrough();
  const messages = [];
  const waiters = [];
  const exits = [];
  const decoder = createLineDecoder((m) => {
    messages.push(m);
    for (const w of [...waiters]) { if (w.match(m)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(m); } }
  });
  output.on('data', (chunk) => decoder.push(chunk));
  const next = (match, ms = 2000) => {
    const seen = messages.find(match);
    if (seen) { return Promise.resolve(seen); }
    return new Promise((resolve, reject) => {
      const w = { match, resolve };
      waiters.push(w);
      setTimeout(() => reject(new Error(`engine did not say what was expected; it said: ${JSON.stringify(messages)}`)), ms).unref();
    });
  };
  let exited;
  const exitedOnce = new Promise((r) => { exited = r; });
  const engine = await runEngine({ payload: { dataDir: dir }, input, output, pid: 4242, exit: (code) => { exits.push(code); exited(code); } });
  let id = 0;
  const ask = (cmd, params) => { id += 1; const mine = id; input.write(encodeLine({ id: mine, cmd, params })); return next((m) => m.id === mine); };
  const logs = () => messages.filter((m) => m.event === 'log');
  return { engine, input, output, messages, next, ask, exits, exitedOnce, logs };
}

describe('multiroom engine: payload', () => {
  test('the payload is the last argument, JSON with a dataDir', () => {
    assert.deepEqual(readPayload(['node', 'process.mjs', '{"dataDir":"/data/multiroom"}']), { dataDir: '/data/multiroom' });
    assert.deepEqual(readPayload(['bin', '--mstream-worker=multiroom', '{"dataDir":"C:\\\\data","extra":1}']), { dataDir: 'C:\\data', extra: 1 });
  });

  test('anything else is no payload', () => {
    for (const last of ['{}', 'not json', '{"dataDir":""}', '{"dataDir":5}', 'null', '[]', '--mstream-worker=multiroom']) {
      assert.equal(readPayload(['node', 'process.mjs', last]), null, last);
    }
    assert.equal(readPayload([]), null);
  });
});

describe('multiroom engine: protocol', () => {
  test('says ready first, with how its state loaded', async () => {
    const e = await boot();
    assert.deepEqual(e.messages[0], { event: 'ready', pid: 4242, protocol: PROTOCOL, state: 'missing' });
    e.engine.shutdown('test over');
    await e.exitedOnce;
  });

  test('reports saved state that was there, and state that had to be set aside', async () => {
    await fs.writeFile(path.join(dir, 'state.json'), JSON.stringify({ version: 1, groups: [{ id: 'g1' }], speakers: [] }));
    const good = await boot();
    assert.equal(good.messages[0].state, 'file');
    assert.deepEqual((await good.ask('state.get')).result.state.groups, [{ id: 'g1' }]);
    good.engine.shutdown('test over');
    await good.exitedOnce;

    await fs.writeFile(path.join(dir, 'state.json'), 'garbage');
    const bad = await boot();
    const ready = bad.messages.find((m) => m.event === 'ready');
    assert.equal(ready.state, 'reset');
    assert.equal(bad.logs().length, 1, 'the store said why, as a log event');
    assert.match(bad.logs()[0].msg, /saved state is unusable/);
    assert.equal(bad.logs()[0].level, 'warn');
    bad.engine.shutdown('test over');
    await bad.exitedOnce;
  });

  test('answers ping, state.get and status', async () => {
    const e = await boot();
    const ping = await e.ask('ping');
    assert.equal(ping.ok, true);
    assert.equal(ping.result.pong, true);
    assert.equal(ping.result.pid, 4242);
    assert.equal(typeof ping.result.uptimeMs, 'number');

    const state = await e.ask('state.get');
    assert.deepEqual(state.result, { rev: 0, state: { version: 1, groups: [], speakers: [] } });

    const status = await e.ask('status');
    assert.equal(status.result.protocol, PROTOCOL);
    assert.equal(status.result.stateSource, 'missing');
    assert.deepEqual(status.result.thread, { blocks: 0, worstMs: 0, lastMs: 0 });
    e.engine.shutdown('test over');
    await e.exitedOnce;
  });

  test('an unknown command gets an error reply, and the engine keeps answering', async () => {
    const e = await boot();
    const reply = await e.ask('queue.add', { files: ['a'] });
    assert.deepEqual(reply, { id: 1, ok: false, error: 'unknown command: queue.add' });
    assert.equal((await e.ask('ping')).ok, true);
    e.engine.shutdown('test over');
    await e.exitedOnce;
  });

  test('input that is not a request is logged and ignored', async () => {
    const e = await boot();
    e.input.write('this is not JSON\n');
    e.input.write(encodeLine({ event: 'hello' }));
    e.input.write(encodeLine({ cmd: 'ping' }));   // a command without an id cannot be answered
    assert.equal((await e.ask('ping')).ok, true, 'still answering afterwards');
    const lines = e.logs().map((m) => m.msg);
    assert.equal(lines.length, 3);
    assert.match(lines[0], /ignored an input line \(not JSON\): this is not JSON/);
    assert.match(lines[1], /not a request/);
    assert.match(lines[2], /not a request/);
    e.engine.shutdown('test over');
    await e.exitedOnce;
  });
});

describe('multiroom engine: stopping', () => {
  test('its input closing stops it: exit(0), once', async () => {
    const e = await boot();
    e.input.end();
    assert.equal(await e.exitedOnce, 0);
    await sleep(30);
    assert.deepEqual(e.exits, [0], 'the end and the close of the stream are one stop');
    const last = e.messages.at(-1);
    assert.deepEqual(last, { event: 'log', level: 'debug', msg: 'stopping: the server closed our input' });
  });

  test('the shutdown command is answered before the engine exits', async () => {
    const e = await boot();
    const reply = await e.ask('shutdown');
    assert.deepEqual(reply, { id: 1, ok: true, result: { stopping: true } });
    assert.equal(await e.exitedOnce, 0);
    assert.deepEqual(e.exits, [0]);
  });

  test('stopping twice, by any mix of means, exits once', async () => {
    const e = await boot();
    e.engine.shutdown('first');
    e.engine.shutdown('second');
    e.input.end();
    await e.exitedOnce;
    await sleep(30);
    assert.deepEqual(e.exits, [0]);
    assert.match(e.messages.at(-1).msg, /stopping: first/);
  });

  test('a request that arrives after the stop began is not answered', async () => {
    const e = await boot();
    e.engine.shutdown('test');
    e.input.write(encodeLine({ id: 77, cmd: 'ping' }));
    await e.exitedOnce;
    assert.equal(e.messages.some((m) => m.id === 77), false);
  });

  test('an input stream that errors stops it too', async () => {
    const e = await boot();
    e.input.destroy(new Error('pipe broke'));
    assert.equal(await e.exitedOnce, 0);
  });
});
