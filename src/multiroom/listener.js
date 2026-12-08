// The playback engine's own WebSocket listener: where Sendspin connections
// arrive (docs/multiroom-plan.md, sections 4.1 and 4.8).
//
// It listens on 127.0.0.1 only, on a port the system picks. Browsers never
// reach it: they connect to the main server's /sendspin, which checks the
// login and relays to here (src/api/multiroom.js). A loopback port is open to
// every program on the machine though, so the listener takes a connection only
// when it carries the secret this engine made at start and told its own server
// over their pipe. Everything else is refused before a WebSocket exists.
//
// For each connection it accepts it creates a connection.js and passes the
// socket's messages to it. It keeps the list of who is connected, which is
// what the engine reports to the main server, and tells the groups
// (groups.js) what happens to each: that it said hello, that it reported its
// state, that it asked to leave, that it sent a command for its group, that
// it has gone.

import http from 'node:http';
import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';
import { createConnection } from './connection.js';
import { SENDSPIN_PATH, SECRET_HEADER, USER_HEADER, GROUP_HEADER, MAX_MESSAGE_BYTES, refuseUpgrade } from './relay-protocol.js';

// More than any household of speakers; a bound, so that a fault in the relay
// cannot open connections without limit.
export const MAX_CONNECTIONS = 256;
// How long close() waits for the speakers to answer the closing handshake
// before it cuts them off.
export const CLOSE_GRACE_MS = 500;
// And how long it then waits to hear that the ones it cut off have gone.
const CUT_OFF_WAIT_MS = 1000;
const MAX_HEADER_TEXT = 512;

const sha256 = (text) => crypto.createHash('sha256').update(text).digest();

/** A percent-encoded header as text, or null when it is missing, empty, too long or not valid. */
function headerText(value) {
  if (typeof value !== 'string' || value === '' || value.length > MAX_HEADER_TEXT * 3) { return null; }
  try {
    const text = decodeURIComponent(value);
    return text === '' || text.length > MAX_HEADER_TEXT ? null : text;
  } catch (_err) {
    return null;   // a malformed escape: the caller refuses the upgrade and says so
  }
}

/** What a WebSocket library hands over for one message, as a Buffer. */
function toBuffer(data) {
  if (Buffer.isBuffer(data)) { return data; }
  if (Array.isArray(data)) { return Buffer.concat(data); }
  return typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);
}

/**
 * Start listening.
 *   identity, serverName, clock, log   passed on to every connection
 *   maxConnections                     the most connections at once
 *   closeGraceMs                       how long close() waits for the speakers
 *   speakers                           the groups' side (groups.js `speakers`):
 *                                      join(connection, requestedGroup) says
 *                                      which group a client is in, and
 *                                      activated, changed, left and gone are
 *                                      told what became of it; command is
 *                                      handed what a controller asks for.
 *                                      Without it every client sits alone in
 *                                      a stopped group
 * Resolves with
 *   { port, secret, size, snapshot(), close() }
 *     port, secret   what the relay needs to reach this listener
 *     snapshot()     one entry per connection (connection.js snapshot())
 *     close()        drop every connection and stop listening; when it has
 *                    resolved, size is 0
 * Rejects when it cannot listen.
 */
export async function startListener({
  identity, serverName = 'mStream', clock, log = () => {},
  maxConnections = MAX_CONNECTIONS, handshakeTimeoutMs, closeGraceMs = CLOSE_GRACE_MS, onChange = () => {},
  speakers = null,
}) {
  const secret = crypto.randomBytes(32).toString('base64url');
  const secretDigest = sha256(secret);
  const live = new Map();   // connection id → { connection, ws }
  let closing = false;
  let closed = null;        // the promise close() gave out, once it has been called
  let whenEmpty = null;     // what a close() in progress wants told when a speaker has been forgotten

  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES, perMessageDeflate: false });
  wss.on('error', (err) => log('warn', `speaker listener: ${err.message}`));

  // Nothing but the Sendspin endpoint lives here.
  const server = http.createServer((req, res) => {
    res.writeHead(404, { 'content-length': '0', connection: 'close' });
    res.end();
  });

  function refuse(socket, status, text, why) {
    if (why) { log('warn', `speaker listener: refused a connection: ${why}`); }
    refuseUpgrade(socket, status, text);
  }

  // The group of a client nobody has grouped: alone, stopped. Every client is
  // in exactly one group, and the spec has the server say which.
  const soloGroup = (connection) => ({
    id: crypto.randomBytes(32).toString('base64url'),
    name: connection.snapshot().name,
    playbackState: 'stopped',
  });

  /**
   * Tell the groups what became of a connection. Some of these calls come from
   * a socket's own events, where anything thrown would end the engine: a
   * mistake in there costs a log line, and this one speaker its place.
   */
  function tell(what, connection) {
    if (speakers === null) { return; }
    try {
      speakers[what](connection);
    } catch (err) {
      log('error', `speaker #${connection.id}: the groups could not be told it had ${what}: ${err?.stack || err}`);
    }
  }

  /**
   * Hand the groups a controller's command. Like tell(), it is called from a
   * socket's own event. (A listener with no groups never gets here: a
   * connection passes on only what it was offered, and it is the groups that
   * offer.)
   */
  function command(connection, asked) {
    try {
      speakers.command(connection, asked);
    } catch (err) {
      log('error', `speaker #${connection.id}: its ${asked.command} command failed: ${err?.stack || err}`);
    }
  }

  function adopt(ws, { user, group }) {
    const connection = createConnection({
      transport: {
        sendText: (text) => ws.send(text),
        sendBinary: (bytes) => ws.send(bytes, { binary: true }),
        close: (code) => ws.close(code),
        // What the socket has taken and the relay has not read yet. The
        // scheduler holds back for a speaker that reads slowly, long before
        // this reaches what the relay would let wait (relay-protocol.js).
        buffered: () => ws.bufferedAmount,
      },
      identity, serverName, clock, log, user,
      // The main server checked this account's login before it relayed the
      // connection. That is the operator's approval to play to it unpaired.
      approved: true,
      joinGroup: (joining) => {
        if (speakers === null) { return soloGroup(joining); }
        try {
          return speakers.join(joining, group);
        } catch (err) {
          log('error', `speaker #${joining.id}: could not be given a group: ${err?.stack || err}`);
          return soloGroup(joining);
        }
      },
      handshakeTimeoutMs,
      onActive: (active) => {
        tell('activated', active);
        onChange();
      },
      onState: (reported) => {
        tell('changed', reported);
        onChange();
      },
      onLeave: (leaving) => tell('left', leaving),
      onCommand: command,
      onClosed: (gone) => {
        live.delete(gone.id);
        tell('gone', gone);
        onChange();
        if (whenEmpty !== null) { whenEmpty(); }   // a close() is waiting for the last of them
      },
    });
    live.set(connection.id, { connection, ws, requestedGroup: group });
    ws.on('message', (data, isBinary) => connection.receive(toBuffer(data), isBinary === true));
    ws.on('close', () => connection.closed());
    // An error on a socket is followed by its close, which is what ends the connection.
    ws.on('error', (err) => log('debug', `speaker #${connection.id}: socket error: ${err.message}`));
  }

  server.on('upgrade', (req, socket, head) => {
    if (closing) { return refuse(socket, 503, 'Service Unavailable'); }
    let pathname = null;
    try {
      pathname = new URL(req.url, 'http://localhost').pathname;
    } catch (_err) {
      // not a request target at all: refused below, like any other wrong path
    }
    if (pathname !== SENDSPIN_PATH) { return refuse(socket, 404, 'Not Found'); }

    // Compared as digests of equal length, in constant time, so the answer
    // says nothing about how much of a guess was right.
    const given = req.headers[SECRET_HEADER];
    if (typeof given !== 'string' || !crypto.timingSafeEqual(sha256(given), secretDigest)) {
      return refuse(socket, 401, 'Unauthorized', 'it did not come from this server\'s relay (another program on this machine tried the port)');
    }
    const user = headerText(req.headers[USER_HEADER]);
    if (user === null) { return refuse(socket, 400, 'Bad Request', 'the relay named no account'); }
    const group = req.headers[GROUP_HEADER] === undefined ? null : headerText(req.headers[GROUP_HEADER]);
    if (live.size >= maxConnections) { return refuse(socket, 503, 'Service Unavailable', `${maxConnections} speakers are connected already`); }

    wss.handleUpgrade(req, socket, head, (ws) => adopt(ws, { user, group }));
    return undefined;
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      server.on('error', (err) => log('warn', `speaker listener: ${err.message}`));
      resolve();
    });
  });
  // The engine lives as long as the server that started it keeps its input
  // pipe open (engine.js), not as long as it has a port: an idle listener must
  // not be what keeps a process running.
  server.unref();

  /**
   * Drop every connection and stop listening. Resolves once the port is closed
   * AND every speaker has been forgotten, so `size` is 0 from then on. The two
   * do not happen in a fixed order: a socket's end reaches the port's count of
   * connections and this listener's own list by different routes. A second
   * call gets the same promise.
   */
  function close() {
    if (closed !== null) { return closed; }
    closing = true;
    // 1001, "going away": the relay passes it on to the browser as a restart.
    for (const { connection } of live.values()) { connection.close('the engine is stopping', 1001); }
    closed = new Promise((resolve) => {
      let portClosed = false;
      let lastWait = null;
      const finish = () => {
        clearTimeout(giveUp);
        clearTimeout(lastWait);
        whenEmpty = null;
        resolve();
      };
      const settle = () => { if (portClosed && live.size === 0) { finish(); } };
      whenEmpty = settle;
      // A peer that does not answer the closing handshake must not hold the
      // engine up: after the grace period it is cut off. Its socket's end is
      // then waited for like any other, but not for long.
      const giveUp = setTimeout(() => {
        for (const { ws } of live.values()) {
          try { ws.terminate(); } catch (_err) { /* already gone, which is what was wanted */ }
        }
        server.closeAllConnections?.();
        lastWait = setTimeout(finish, CUT_OFF_WAIT_MS);
        lastWait.unref?.();
      }, closeGraceMs);
      giveUp.unref?.();
      wss.close();
      server.close(() => { portClosed = true; settle(); });
    });
    return closed;
  }

  return {
    port: server.address().port,
    secret,
    get size() { return live.size; },
    snapshot: () => [...live.values()].map(({ connection, requestedGroup }) => ({ ...connection.snapshot(), requestedGroup })),
    close,
  };
}
