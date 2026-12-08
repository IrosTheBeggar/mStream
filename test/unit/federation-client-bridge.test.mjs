/**
 * The federation client's loopback bridge to a peer
 * (src/state/federation-client.js) never sits on a port fetch refuses.
 *
 * fedFetch() reaches a peer through a 127.0.0.1 listener on a port of the
 * OS's choosing, with fetch. Node's fetch refuses some ports before it
 * connects (src/util/fetch-ports.js), and an OS whose range of ports to hand
 * out starts low hands those out too. A bridge on one failed its first
 * request with "fetch failed" (cause: bad port). fedFetch dropped it and
 * dialed again, which got the next port: a slow request, and a failed one
 * where the next port was listed too (after 1719, 5060, and 6665 to 6668,
 * on an OS that counts upwards).
 *
 * Held here:
 *  - handed listed ports, the bridge's listener gives each back before the
 *    bridge is used: the first request is answered, over the first dial;
 *  - a port fetch will use is taken as it comes;
 *  - an OS that hands out nothing else is reported as that, the connection
 *    dialed for the bridge is hung up, and nothing is kept;
 *  - a listener error once the bridge is up is logged. Nothing listened for
 *    one before the listener's start-up handler was the helper's to remove.
 *
 * No iroh: helpers/fake-federation-dial.mjs stands in for
 * state/federation.js, and its connection carries each stream over loopback
 * TCP to a stand-in for the peer's web server. The bridge's listener, the
 * byte pumps and fetch are the real ones. The OS is played
 * (helpers/fake-os-ports.mjs): the listener asks the real one for a port,
 * and is then made to report a listed one.
 * test/integration/federation-dial.test.mjs has one case over real iroh.
 */

import { describe, test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import http from 'node:http';
import winston from 'winston';
import { FETCH_REFUSES, fetchRefuses, listenOnFreePort } from '../helpers/free-port.mjs';
import { whileTheOsHandsOut } from '../helpers/fake-os-ports.mjs';

const FAKE_DIAL = new URL('../helpers/fake-federation-dial.mjs', import.meta.url).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    return resolved.url.endsWith('/src/state/federation.js') ? { url: FAKE_DIAL, shortCircuit: true } : resolved;
  },
});

const fedClient = await import('../../src/state/federation-client.js');
const { dials } = await import(FAKE_DIAL);
winston.configure({ transports: [new winston.transports.Console({ silent: true })] });

const HEALTH = '/api/v1/federation/health';

describe('federation client bridge: the port its listener takes', () => {
  // The peer's web server: what a health check gets, and what each request
  // that reached it carried.
  const peerSide = { server: null, port: null, seen: [] };
  before(async () => {
    peerSide.server = http.createServer((req, res) => {
      peerSide.seen.push({ url: req.url, key: req.headers['x-federation-key'] });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ libraries: ['shared'] }));
    });
    peerSide.port = await listenOnFreePort(peerSide.server);
  });
  after(() => new Promise((resolve) => {
    peerSide.server.close(resolve);
    peerSide.server.closeAllConnections();
  }));

  // A peer row as db/federation.js gives one. Each test has its own, so a
  // bridge one test leaves cannot serve the next.
  const peerRow = (id) => ({ id, name: `peer-${id}`, endpoint_ticket: String(peerSide.port), api_key: `fedk_test-${id}` });

  // Every bridge a test built is closed when the test is over, passed or
  // not: a listener left open would keep this file from ending.
  afterEach(() => {
    fedClient.stopAll();
    dials.length = 0;
    peerSide.seen.length = 0;
  });

  for (const [what, ports] of [
    ['a port fetch refuses', [6000]],
    ['the list\'s longest run, where the second dial used to land on a listed port too', [6665, 6666, 6667, 6668, 6669]],
  ]) {
    test(`handed ${what}: the first request is answered, over the first dial`, async () => {
      const peer = peerRow(ports[0]);
      const { result: res, handed } = await whileTheOsHandsOut(ports, () => fedClient.fedFetch(peer, HEALTH));

      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { libraries: ['shared'] });
      assert.deepEqual(handed.map((h) => h.said), ports, 'the listener was handed each of them');
      assert.ok(handed.every((h) => h.closed), 'and gave each of them back');
      assert.equal(dials.length, 1, 'the bridge was not dropped and dialed again');
      assert.equal(dials[0].conn.closed, false);

      const { port, baseUrl } = await fedClient.getPeerBridge(peer);
      assert.equal(fetchRefuses(port), false, `the bridge settled on ${port}`);
      assert.equal(baseUrl, `http://127.0.0.1:${port}`);
      assert.deepEqual(peerSide.seen, [{ url: HEALTH, key: peer.api_key }], 'the peer saw the one request, with the key');
    });
  }

  test('a port fetch will use is taken as it comes', async () => {
    const peer = peerRow(1);
    const { result: res, real } = await whileTheOsHandsOut([], () => fedClient.fedFetch(peer, HEALTH));

    assert.equal(res.status, 200);
    assert.equal(dials.length, 1);
    // One listen, unless this machine's OS really did hand out a listed port.
    assert.equal(real.length, 1 + real.filter(fetchRefuses).length, `the OS gave out ${real.join(', ')}`);
    assert.equal((await fedClient.getPeerBridge(peer)).port, real.at(-1));
  });

  test('an OS that hands out nothing but refused ports: no bridge, the dialed connection hung up, and the reason given', async () => {
    const peer = peerRow(2);
    const twenty = FETCH_REFUSES.slice(-20);
    const { result: err, handed } = await whileTheOsHandsOut(twenty, () => fedClient.fedFetch(peer, HEALTH).then(
      () => assert.fail('the request was answered'),
      (e) => e,
    ));

    assert.match(err.message, /^the OS handed out 16 ports in a row that fetch refuses \(the last was \d+\)$/);
    assert.equal(handed.length, 16, 'it stopped asking');
    assert.ok(handed.every((h) => h.closed), 'and left no listener');
    assert.equal(dials.length, 1, 'a bridge that cannot be had is not dialed for twice');
    assert.equal(dials[0].conn.closed, true, 'the connection dialed for it was hung up');
    assert.deepEqual(peerSide.seen, []);

    // Nothing of it was kept: the next request dials, and is answered.
    const res = await fedClient.fedFetch(peer, HEALTH);
    assert.equal(res.status, 200);
    assert.equal(dials.length, 2);
  });

  test('a listener error once the bridge is up is logged, not thrown', async (t) => {
    const peer = peerRow(3);
    await fedClient.fedFetch(peer, HEALTH);
    const warn = t.mock.method(winston, 'warn', () => {});

    const { server } = await fedClient.getPeerBridge(peer);
    server.emit('error', new Error('accept ENFILE'));
    server.emit('error', new Error('accept ENFILE'));

    assert.deepEqual(warn.mock.calls.map((c) => c.arguments[0]), [
      '[federation] peer bridge 3 listener error: accept ENFILE',
      '[federation] peer bridge 3 listener error: accept ENFILE',
    ]);
    assert.equal((await fedClient.fedFetch(peer, HEALTH)).status, 200, 'and the bridge still answers');
  });
});
