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
 * The list of those ports and the listener that hands one back are the
 * server's (src/util/fetch-ports.js), which has such a listener of its own:
 * the loopback bridge to a federation peer. There is one list, and
 * test/unit/free-port.test.mjs holds it against Node's fetch.
 *
 * Kept apart from server.mjs for the reason server-env.mjs is: importing
 * server.mjs registers a root-level after().
 */

import net from 'node:net';
import { listenOnFetchablePort } from '../../src/util/fetch-ports.js';

export { FETCH_REFUSES, fetchRefuses } from '../../src/util/fetch-ports.js';

/**
 * Start `server` (net, http or https) on a free port of `host` that fetch
 * will talk to, in place of `server.listen(0, host)`. Resolves with the port.
 *
 * The server is asked to listen exactly as it would be there. Only when the
 * OS hands it a port fetch refuses is it closed and asked again, so a
 * 'listening' or 'close' listener already on it hears of that port as well.
 */
export const listenOnFreePort = listenOnFetchablePort;

const closed = (server) => new Promise((resolve) => server.close(() => resolve()));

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
