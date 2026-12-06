/**
 * A free port for a test: one that fetch will talk to.
 *
 * A test gets a port by asking the OS for a free one. Node's fetch refuses to
 * use some ports, the Fetch standard's "bad ports", which belong to other
 * protocols (FTP, SMTP, IRC, X11, SIP and so on). A request to one fails
 * before any connection is made, as `TypeError: fetch failed` with the cause
 * `bad port`. The ranges an OS hands ports out of by default hold none of
 * them. A range that starts low does: some Windows machines hand out 1024 to
 * 15000, which has nineteen, about one port in 700. A server started on one
 * boots, and no fetch of the test's ever reaches it. The harness waited out
 * its ninety seconds on such a server and reported it as not ready.
 *
 * So whatever a fetch will be pointed at takes its port from here: a server
 * about to be started (findFreePort) and a listener in the test's own process
 * (listenOnFreePort). That covers a WebSocket, which Node opens through
 * fetch, and a stand-in for a service that the server under test calls with
 * fetch.
 *
 * Kept apart from server.mjs for the reason server-env.mjs is: importing
 * server.mjs registers a root-level after().
 */

import net from 'node:net';

// The ports Node's fetch refuses: the Fetch standard's list
// (https://fetch.spec.whatwg.org/#port-blocking) as Node 24 has it, which is
// without the standard's port 0. test/unit/free-port.test.mjs holds each of
// them, and the ports either side, against the fetch of the Node that runs
// the tests.
export const FETCH_REFUSES = Object.freeze([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79,
  87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137,
  139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532,
  540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723,
  2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669,
  6679, 6697, 10080,
]);

const REFUSED = new Set(FETCH_REFUSES);

/** Whether fetch refuses to use `port`. */
export const fetchRefuses = (port) => REFUSED.has(Number(port));

// How many refused ports in a row are put down to the OS. An OS that counts
// upwards hands out the list's longest run, 6665 to 6669, one after the other.
const ASK_AGAIN_LIMIT = 16;

const closed = (server) => new Promise((resolve) => server.close(() => resolve()));

// Settles once `server` listens on a port of the OS's choosing, or cannot.
function listening(server, host) {
  return new Promise((resolve, reject) => {
    const onListening = () => { server.off('error', onError); resolve(); };
    const onError = (err) => { server.off('listening', onListening); reject(err); };
    server.once('listening', onListening);
    server.once('error', onError);
    try {
      server.listen(0, host);
    } catch (err) {
      // A server that is listening already: thrown, not emitted.
      server.off('listening', onListening);
      server.off('error', onError);
      reject(err);
    }
  });
}

/**
 * Start `server` (net, http or https) on a free port of `host` that fetch
 * will talk to, in place of `server.listen(0, host)`. Resolves with the port.
 *
 * The server is asked to listen exactly as it would be there. Only when the
 * OS hands it a port fetch refuses is it closed and asked again, so a
 * 'listening' or 'close' listener already on it hears of that port as well.
 */
export async function listenOnFreePort(server, host = '127.0.0.1') {
  for (let asked = 1; ; asked++) {
    await listening(server, host);
    const { port } = server.address();
    if (!fetchRefuses(port)) { return port; }
    await closed(server);
    if (asked >= ASK_AGAIN_LIMIT) {
      throw new Error(`the OS handed out ${asked} ports in a row that fetch refuses (the last was ${port})`);
    }
  }
}

/**
 * A free loopback port that fetch will talk to, for a server about to be
 * started on it.
 */
export async function findFreePort() {
  const probe = net.createServer();
  probe.unref();
  const port = await listenOnFreePort(probe);
  await closed(probe);
  return port;
}
