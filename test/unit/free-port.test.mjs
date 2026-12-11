/**
 * helpers/free-port.mjs: the port a test is given is one fetch will talk to.
 *
 * Node's fetch refuses a list of ports (the Fetch standard's "bad ports")
 * before it connects. An OS whose range of ports to hand out starts low hands
 * those out too, and a test server started on one could not be reached by the
 * test that started it: ninety seconds of waiting, and a healthy server
 * reported as not ready (ports 4045, 5061 and 6666, on a Windows machine
 * that hands out 1024 to 15000).
 *
 * The list, and the listener that hands a listed port back, are the server's
 * own (src/util/fetch-ports.js: its bridge to a federation peer is called
 * with fetch too). The helper passes both on and adds findFreePort, so what
 * is held here about them is held about the server's.
 *
 * Held here:
 *  - every port on the list is one the Node running the tests refuses, and
 *    the ports either side of each are not. A port that Node came to refuse
 *    somewhere else would not show here: asking about every port takes 24
 *    seconds. (Node 24.13, asked once, refuses these 82 and no other.)
 *  - handed a listed port, the helper asks the OS again, for a port to give
 *    away (findFreePort) and for a listener of the test's own
 *    (listenOnFreePort);
 *  - it gives up, and says so, on an OS that hands out nothing else;
 *  - the listener does the same on Bun, which the compiled server runs on.
 *    Bun's fetch has no such list; closing a listener and asking it to
 *    listen again is the part that could differ there;
 *  - the suites that boot a server of their own, which once each had a
 *    port finder of their own, take the port from the helper. That one is
 *    read from their sources, the way harness-ffmpeg-offline.test.mjs reads
 *    them for the download guard: a suite that leaves it out only shows on a
 *    machine whose OS hands a listed port out, and then one run in several.
 *
 * No request leaves fetch in the first part: a dispatcher that throws stands
 * where the network would be. In the second the OS is played
 * (helpers/fake-os-ports.mjs): a listener asks the real one for a port, and
 * is then made to report a listed one. Binding the listed ports themselves
 * would depend on the machine: most are below 1024, and any of them may be
 * taken. The Bun part runs fixtures/fetch-ports-listener.mjs under it, and
 * skips where no bun is installed, except in CI (helpers/bun.mjs).
 */

import { describe, test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FETCH_REFUSES, fetchRefuses, findFreePort, listenOnFreePort } from '../helpers/free-port.mjs';
import { whileTheOsHandsOut } from '../helpers/fake-os-ports.mjs';
import { BUN_BIN, noBun } from '../helpers/bun.mjs';

const TEST_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// What fetch does with a request it has no objection to: it hands it to the
// dispatcher. This one ends it there.
const STOPPED = 'stopped at the dispatcher';
const dispatcher = { dispatch() { throw new Error(STOPPED); } };

// What this Node's fetch makes of a request to `port`.
async function fetchSays(port) {
  try {
    await fetch(`http://127.0.0.1:${port}/`, { dispatcher });
  } catch (err) {
    return err.cause?.message ?? `${err.name}: ${err.message}`;
  }
  return 'an answer';
}

describe('free-port: the list is this Node\'s', () => {
  test('fetch refuses every port on it, before the request goes anywhere', async () => {
    const used = [];
    for (const port of FETCH_REFUSES) {
      const says = await fetchSays(port);
      if (says !== 'bad port') { used.push(`${port}: ${says}`); }
    }
    assert.deepEqual(used, [], 'on the list, and this Node\'s fetch does not refuse them');
  });

  test('and none of the ports next to them, nor an everyday one', async () => {
    const beside = FETCH_REFUSES.flatMap((port) => [port - 2, port - 1, port + 1, port + 2]);
    const everyday = [80, 443, 3000, 8080, 32768, 49152, 65535];
    const ports = [...new Set([...beside, ...everyday])].filter((port) => port >= 1 && !fetchRefuses(port));
    assert.ok(ports.length > FETCH_REFUSES.length, 'there are ports to ask about');

    const refused = [];
    const lost = [];
    for (const port of ports) {
      const says = await fetchSays(port);
      if (says === 'bad port') { refused.push(port); } else if (says !== STOPPED) { lost.push(`${port}: ${says}`); }
    }
    assert.deepEqual(refused, [], 'this Node\'s fetch refuses these, and the list in src/util/fetch-ports.js does not have them');
    assert.deepEqual(lost, [],
      'these requests were not handed to the stand-in dispatcher, so this cannot tell what fetch made of them');
  });

  test('the list is in order, with nothing twice and nothing that is not a port', () => {
    assert.deepEqual([...FETCH_REFUSES], [...new Set(FETCH_REFUSES)].sort((a, b) => a - b));
    assert.ok(FETCH_REFUSES.every((port) => Number.isInteger(port) && port >= 1 && port <= 65535));
    assert.equal(fetchRefuses(6000), true);
    assert.equal(fetchRefuses('6000'), true, 'a port read from a URL is a string');
    assert.equal(fetchRefuses(6001), false);
  });
});

const shut = (server) => new Promise((resolve) => server.close(() => resolve()));

function listenOn(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
}

describe('free-port: a port fetch refuses is handed back', () => {
  // Every listener a test here starts is closed when the test is over, passed
  // or not: one left listening would keep this file from ever ending.
  const started = [];
  const tracked = (server) => { started.push(server); return server; };
  afterEach(() => Promise.all(started.splice(0).map(shut)));

  test('findFreePort asks again until the port is one fetch will use, and leaves nothing open', async () => {
    const { result: port, handed } = await whileTheOsHandsOut([4045, 5060, 5061], () => findFreePort());

    assert.equal(fetchRefuses(port), false, `it settled on ${port}`);
    assert.deepEqual(handed.map((h) => h.said), [4045, 5060, 5061], 'it was handed all three first');
    assert.ok(handed.every((h) => h.closed), 'and gave each of them back');

    // The port is free for the server it was found for.
    const server = tracked(net.createServer());
    await listenOn(server, port);
    assert.equal(server.address().port, port);
  });

  test('listenOnFreePort moves the listener, and fetch reaches it where it ends up', async () => {
    const server = tracked(http.createServer((req, res) => res.end('here')));
    const { result: port, handed } = await whileTheOsHandsOut([6000, 6665, 6666], () => listenOnFreePort(server));

    assert.equal(fetchRefuses(port), false, `it settled on ${port}`);
    assert.deepEqual(handed.map((h) => h.said), [6000, 6665, 6666]);
    assert.ok(handed.every((h) => h.closed), 'it was closed on each of them');
    assert.equal(server.listening, true);
    assert.equal(server.address().port, port, 'the port it resolves with is the one the server has');
    assert.equal(await (await fetch(`http://127.0.0.1:${port}/`)).text(), 'here');
  });

  test('a port fetch will use is taken as it comes: the server is not closed on the way', async () => {
    const server = tracked(http.createServer((req, res) => res.end('here')));
    let closes = 0;
    server.on('close', () => { closes += 1; });

    const { result: port, real } = await whileTheOsHandsOut([], () => listenOnFreePort(server));
    assert.equal(server.address().port, port);
    assert.equal(server.address().address, '127.0.0.1');
    assert.equal(real.at(-1), port, 'the port the OS gave it');
    // None, unless this machine's OS really did hand out a listed port.
    assert.equal(closes, real.filter(fetchRefuses).length, `the OS gave out ${real.join(', ')}`);
    assert.equal(await (await fetch(`http://127.0.0.1:${port}/`)).text(), 'here');
  });

  test('an OS that hands out nothing but refused ports: it gives up, and says what it was handed', async () => {
    const server = tracked(net.createServer());
    const twenty = Array.from({ length: 20 }, (_, i) => FETCH_REFUSES[FETCH_REFUSES.length - 1 - i]);
    const { result: err, handed } = await whileTheOsHandsOut(twenty, () => listenOnFreePort(server).then(
      () => assert.fail('it settled on a port'),
      (e) => e,
    ));

    assert.match(err.message, /^the OS handed out 16 ports in a row that fetch refuses \(the last was \d+\)$/);
    assert.equal(handed.length, 16, 'it stopped asking');
    assert.equal(server.listening, false, 'and left the server closed');
  });

  test('a listener that cannot listen is reported, and the server is left without the helper\'s listeners', async () => {
    // Listening already: listen() throws this one.
    const busy = tracked(net.createServer());
    await listenOnFreePort(busy);
    await assert.rejects(listenOnFreePort(busy), { code: 'ERR_SERVER_ALREADY_LISTEN' });
    assert.equal(busy.listenerCount('error') + busy.listenerCount('listening'), 0);

    // An address that cannot be bound: listen() emits that one. Played, for
    // which addresses a machine will bind is a setting of the machine's.
    const stray = tracked(net.createServer());
    const refusal = Object.assign(new Error('listen EADDRNOTAVAIL: address not available'), { code: 'EADDRNOTAVAIL' });
    const realListen = net.Server.prototype.listen;
    net.Server.prototype.listen = function listen() {
      process.nextTick(() => this.emit('error', refusal));
      return this;
    };
    try {
      await assert.rejects(listenOnFreePort(stray), (err) => err === refusal);
    } finally {
      net.Server.prototype.listen = realListen;
    }
    assert.equal(stray.listenerCount('error') + stray.listenerCount('listening'), 0);
    assert.equal(stray.listening, false);
  });
});

// The compiled server runs on Bun, and the listener's way of handing a port
// back (close, then listen again on the same server) is the runtime's. The
// fixture does it there on a net.Server that answers HTTP, as the federation
// client's bridge is one, and calls it with that runtime's fetch. Node runs
// the same fixture, so the two are held to one answer.
const LISTENER_FIXTURE = path.join(TEST_ROOT, 'fixtures', 'fetch-ports-listener.mjs');

function runListenerFixture(execPath) {
  const r = spawnSync(execPath, [LISTENER_FIXTURE], { encoding: 'utf8', timeout: 60_000, windowsHide: true });
  assert.equal(r.status, 0, `the fixture exited ${r.status} (${r.error?.message ?? r.signal ?? ''}):\n${r.stderr}`);
  return JSON.parse(r.stdout.trim().split('\n').pop());
}

const LISTENER_DOES = {
  moved: { said: [6665, 6666, 6667], closedOnEach: true, refusedPort: false, listening: true, portIsTheServers: true, fetched: 'here' },
  gaveUp: { message: 'the OS handed out 16 ports in a row that fetch refuses (the last was N)', asked: 16, leftListening: false },
};

describe('free-port: the listener in a process of its own', () => {
  test('node: handed listed ports it moves, and fetch reaches it; handed nothing else it gives up', () => {
    assert.deepEqual(runListenerFixture(process.execPath), { runtime: 'node', ...LISTENER_DOES });
  });

  test('bun: the same', { skip: noBun }, () => {
    assert.deepEqual(runListenerFixture(BUN_BIN), { runtime: 'bun', ...LISTENER_DOES });
  });
});

// A server boot, as the suites write it: the wrapper spawned with a config
// (the pattern harness-ffmpeg-offline.test.mjs finds them by).
const BOOTS_A_SERVER = /cli-boot-wrapper\.js['"],\s*['"]-j['"]/;
const IMPORTS_THE_FINDER = /import\s*\{[^}]*\bfindFreePort\b[^}]*\}\s*from\s*['"]\.\.\/helpers\/free-port\.mjs['"]/;
const ASKS_THE_OS_ITSELF = /\.listen\(\s*0\b/;

test('every suite that boots its own server takes its ports from the helper', () => {
  const suites = fs.readdirSync(TEST_ROOT, { recursive: true })
    .filter((file) => file.endsWith('.test.mjs'))
    .map((file) => ({ file: file.split(path.sep).join('/'), source: fs.readFileSync(path.join(TEST_ROOT, file), 'utf8') }))
    .filter(({ source }) => BOOTS_A_SERVER.test(source));
  assert.ok(suites.length > 0, 'no suite matches the server-boot pattern any more: the pattern has to follow how they spawn');

  const own = suites
    .filter(({ source }) => !IMPORTS_THE_FINDER.test(source) || ASKS_THE_OS_ITSELF.test(source))
    .map(({ file }) => file);
  assert.deepEqual(own, [],
    'these boot a server without findFreePort() from test/helpers/free-port.mjs, or call listen(0, ...) themselves (listenOnFreePort() is for that)');
});
