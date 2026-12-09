/**
 * Waiting for a spawned server's federation endpoint (startServer helper).
 *
 * src/server.js starts the endpoint (state/federation.js start()) among the
 * chores it runs AFTER the server is listening, so startServer() can return
 * before the endpoint is up. Until it is, a key minted over the admin API
 * comes back with `ticket: null` (ticketForKey, api/admin-federation.js), and
 * the server cannot dial a peer (connectToPeer, state/federation.js, throws).
 * The boot scan the harness waits for usually covers that gap. On a slow or
 * busy machine it does not: federation-dial's before hook failed that way on
 * windows-latest (2026-12-09, the whole suite done in 1.9 s).
 *
 * Up means `running` in the admin status route: the endpoint is bound, so a
 * mint carries a ticket and the server can dial. Not `online` as well: that
 * waits for a relay, which needs the internet, and these suites dial over
 * loopback. start() goes on waiting up to 8 s for that relay before it
 * accepts; a peer's dial meanwhile is held, not refused, and goes through
 * once it does.
 */

const STATUS_ROUTE = '/api/v1/admin/federation';

// A ceiling, not a wait: on an idle machine the endpoint is bound a few
// hundred ms after the server answers. Generous for the loaded CI runners the
// harness's 90 s boot ceiling is for; the discovery-federation suites'
// readiness gates allow 60 s as well.
const ENDPOINT_TIMEOUT_MS = 60_000;

// A request left unanswered this long says something about the server; one
// the deadline cut sooner than that does not (the harness's waitForReady
// goes by the same rule).
const UNANSWERED_TELLS_MS = 1000;

const sleep = ms => new Promise(r => setTimeout(r, ms));

// The start of a response body on one line, for an error message.
function excerpt(text) {
  const line = text.replace(/\s+/g, ' ').trim();
  return line ? `: ${line.slice(0, 300)}` : '';
}

// One look at the status route: the status when it answered 200 with JSON,
// else null; `said` is what it answered, or how the request failed; `cut`
// when the deadline cut the request off.
async function askStatus(srv, headers, ms) {
  try {
    const r = await fetch(`${srv.baseUrl}${STATUS_ROUTE}`, { headers, signal: AbortSignal.timeout(ms) });
    const text = await r.text();
    let status = null;
    if (r.ok) { try { status = JSON.parse(text); } catch { /* not JSON: `said` has it */ } }
    return { status, code: r.status, said: `HTTP ${r.status}${excerpt(text)}`, cut: false };
  } catch (err) {
    const why = err.cause?.code || err.cause?.message;
    return { status: null, code: null, said: `${err.message}${why ? ` (${why})` : ''}`, cut: err.name === 'TimeoutError' };
  }
}

/**
 * Resolve, with the status the server answered, once `srv`'s federation
 * endpoint is running. Asks the status route, which mints nothing. Rejects
 * at once when waiting cannot help (the server has exited, refuses the
 * request, or says federation is off or unavailable), and otherwise after
 * `timeoutMs`, saying how long it waited and what the server last answered.
 *
 * @param {{ baseUrl: string, proc?: import('node:child_process').ChildProcess }} srv
 *   what startServer() returned
 * @param {Object} [opts]
 * @param {string} [opts.token]       an admin token, for a server with users
 * @param {string} [opts.name]        what an error calls the server ('server A')
 * @param {number} [opts.timeoutMs=60000]
 */
export async function waitForFederationEndpoint(srv, { token, name, timeoutMs = ENDPOINT_TIMEOUT_MS } = {}) {
  const headers = token ? { 'x-access-token': token } : {};
  const which = name ? `${name} (${srv.baseUrl})` : srv.baseUrl;
  const start = Date.now();
  const waited = () => Date.now() - start;
  let last = null;
  for (;;) {
    const asked = Date.now();
    const { status, code, said, cut } = await askStatus(srv, headers, Math.max(1, Math.ceil(timeoutMs - waited())));
    if (status?.running === true) { return status; }
    const unanswered = Date.now() - asked;
    if (!cut || !last || unanswered >= UNANSWERED_TELLS_MS) {
      last = cut ? `a request went ${unanswered} ms without an answer` : said;
    }

    const exited = srv.proc ? (srv.proc.exitCode ?? srv.proc.signalCode) : null;
    if (exited != null) {
      const how = typeof exited === 'number' ? `code ${exited}` : exited;
      throw new Error(`${which} exited (${how}) before its federation endpoint was up (GET ${STATUS_ROUTE}, last: ${last})`);
    }
    if (code >= 400 && code < 500) {
      throw new Error(`${which} refused GET ${STATUS_ROUTE}: ${said}`);
    }
    if (status && (status.enabled === false || status.available === false)) {
      throw new Error(`${which} has no federation endpoint to wait for (GET ${STATUS_ROUTE}: ${said})`);
    }
    if (waited() >= timeoutMs) {
      throw new Error(`the federation endpoint of ${which} was not up after ${waited()} ms (GET ${STATUS_ROUTE}, last: ${last})`);
    }
    await sleep(50);
  }
}
