// The /sendspin relay: how a browser reaches the multiroom playback engine
// (docs/multiroom-plan.md, sections 4.1 and 4.4).
//
//   browser ── ws ──▶ this server, on its normal port ── loopback ws ──▶ engine
//
// A speaker in a browser tab speaks Sendspin to the playback engine, which is
// a separate process on a loopback port. The browser cannot reach that port
// and should not: so it connects here, to /sendspin on the port everything
// else uses, and this module does two things.
//
//   1. It checks the login on the WebSocket upgrade, by the rules of the HTTP
//      auth wall (src/api/auth.js): a logged-in account, or anyone when the
//      server has no accounts. A group's guest, a shared-playlist link and a
//      federation peer are refused: a speaker belongs to an account.
//   2. It passes whole WebSocket messages both ways and never looks inside
//      one. It could not read them anyway: everything after the first two is
//      encrypted between the browser and the engine.
//
// The login IS the trust decision. Sendspin lets a server play to a client it
// has not been paired with once the server's operator approves it; for a
// browser that came through here, having logged in is that approval (plan,
// decision 5). The engine takes a connection only from this relay, which
// proves itself with a secret the engine handed over at start, and it is told
// the account's name in a header. Nothing the browser sends reaches the engine
// as a header: the loopback leg is a new request with headers of our own.
//
// A WebSocket outlives the request that opened it, so the login is looked at
// again for as long as the speaker stays: at every heartbeat, a speaker whose
// account has been removed is dropped, and so is one that came in while the
// server had no accounts once it has some.
//
// Opening no new port is the point. /sendspin works wherever the web app
// works: behind a reverse proxy, through Quick Connect, over TLS.
//
// The engine starts when the first speaker connects, like for any other
// request (src/state/multiroom.js). While multiroom is off this endpoint does
// not exist: the upgrade is refused with 404. So is an upgrade for any other
// address, always: /sendspin is the one WebSocket endpoint this server has,
// and a socket nobody answers would stay open for as long as its sender likes.
//
// WHAT A SPEAKER CAN COST THIS PROCESS is bounded here, because this is the
// process everything else runs in. A speaker may send only so much (the
// engine answers what it is sent, so a flood in is a flood out); what waits
// to be written to a side that has stopped reading is capped; and a speaker
// that is given up on for either reason is cut off, not asked to close, so
// what was queued for it goes with it.

import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import winston from 'winston';
import { WebSocketServer, WebSocket } from 'ws';
import * as config from '../state/config.js';
import * as db from '../db/manager.js';
import * as multiroom from '../state/multiroom.js';
import * as federationGuest from '../state/federation-guest.js';
import { SENDSPIN_PATH, SECRET_HEADER, USER_HEADER, GROUP_HEADER, MAX_MESSAGE_BYTES, isSendspinPath, refuseUpgrade } from '../multiroom/relay-protocol.js';

// One account's browsers and phones, and all of them together. A socket this
// side has given up on counts until it has really closed. The engine has its
// own, higher limit (src/multiroom/listener.js).
export const MAX_PER_USER = 32;
export const MAX_CONNECTIONS = 200;
// What a client may send before the engine leg is open: its client/init, and
// little else. More than this and it is not a Sendspin client.
export const MAX_PENDING_MESSAGES = 8;
export const MAX_PENDING_BYTES = 64 * 1024;
// What a speaker may send: this many messages and bytes at once, and then
// this many a second. A speaker sends clock requests in short bursts, its
// state when that changes and commands when someone presses something, which
// is a small fraction of this. (A speaker never sends audio. The source role
// would, and these numbers are to be looked at again when it arrives.)
export const CLIENT_BURST_MESSAGES = 400;
export const CLIENT_MESSAGES_PER_SECOND = 100;
export const CLIENT_BURST_BYTES = 1024 * 1024;
export const CLIENT_BYTES_PER_SECOND = 256 * 1024;
// A side that stops reading while the other keeps sending makes this process
// hold the difference. Past this much, the connection is cut. It has to stay
// above what the engine may send ahead to one speaker (its buffer_capacity,
// about 6 MB for a browser), which a slow link takes a while to carry.
export const MAX_BUFFERED_BYTES = 16 * 1024 * 1024;
// WebSocket pings are how Sendspin tells a live connection from a dead one. A
// browser that vanished without closing (a phone out of range) stops
// answering, and is dropped after at most two of these. (The variable is a
// test override, same pattern as MSTREAM_TEST_FED_FLUSH_MS: production
// installs should never set it.)
export const PING_INTERVAL_MS = Number(process.env.MSTREAM_TEST_SENDSPIN_PING_MS) || 30000;
export const ENGINE_CONNECT_TIMEOUT_MS = 10000;
// How long a socket that was asked to close gets to finish the closing
// handshake before it is cut off.
export const CLOSE_TIMEOUT_MS = 5000;
const MAX_GROUP_TEXT = 128;

// The name requests carry when the server has no accounts (src/api/auth.js).
const PUBLIC_MODE_USER = 'mstream-user';

class Refused extends Error {}

const defaultDeps = {
  enabled: () => config.program?.multiroom?.enabled === true,
  target: () => multiroom.relayTarget(),
  secret: () => config.program.secret,
  hasUsers: () => db.getAllUsers().length > 0,
  findUser: (username) => db.getUserByUsername(username),
  looksLikeGuestToken: (token) => federationGuest.looksLikeGuestToken(token),
  WebSocket,
  maxPerUser: MAX_PER_USER,
  maxConnections: MAX_CONNECTIONS,
  maxBufferedBytes: MAX_BUFFERED_BYTES,
  clientBurstMessages: CLIENT_BURST_MESSAGES,
  clientMessagesPerSecond: CLIENT_MESSAGES_PER_SECOND,
  clientBurstBytes: CLIENT_BURST_BYTES,
  clientBytesPerSecond: CLIENT_BYTES_PER_SECOND,
  pingIntervalMs: PING_INTERVAL_MS,
  engineConnectTimeoutMs: ENGINE_CONNECT_TIMEOUT_MS,
  closeTimeoutMs: CLOSE_TIMEOUT_MS,
  // Milliseconds on a clock that only goes forward, for the send budget.
  now: () => performance.now(),
  // Run `beat` every `ms` milliseconds; returns what stops it. (The tests
  // pass their own, to say when a heartbeat happens.)
  every: (beat, ms) => {
    const timer = setInterval(beat, ms);
    timer.unref?.();
    return () => clearInterval(timer);
  },
};

/** Cut a socket off: no closing handshake, and nothing queued on it is kept. */
function cut(ws) {
  try {
    if (ws.readyState !== WebSocket.CLOSED) { ws.terminate(); }
  } catch (err) {
    winston.debug(`[multiroom] relay: cutting a socket off failed: ${err.message}`);
  }
}

/** Ask a socket to close, and cut it off if it has not closed in `timeoutMs`. */
function closeSocket(ws, code, timeoutMs) {
  try {
    // A socket still connecting has no closing handshake to run.
    if (ws.readyState === WebSocket.CONNECTING) { ws.terminate(); return; }
    if (ws.readyState === WebSocket.CLOSED) { return; }
    if (ws.readyState === WebSocket.OPEN) { ws.close(code); }
    const timer = setTimeout(() => cut(ws), timeoutMs);
    timer.unref?.();
    ws.once('close', () => clearTimeout(timer));
  } catch (err) {
    winston.debug(`[multiroom] relay: closing a socket failed: ${err.message}`);
  }
}

const sameBytes = (data, expected) => {
  try {
    return (Buffer.isBuffer(data) ? data : Buffer.from(data)).equals(expected);
  } catch (_err) {
    return false;   // not bytes at all, so not the bytes that were sent
  }
};

export function createRelay(overrides = {}) {
  const deps = { ...defaultDeps, ...overrides };
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES, perMessageDeflate: false });
  wss.on('error', (err) => { winston.warn(`[multiroom] relay: ${err.message}`); });
  // Every speaker whose socket this process still holds, the ones it has
  // given up on included, until their sockets have closed.
  const links = new Set();
  let stopHeartbeat = null;

  /** Does this text claim to be a federation guest's token? A plain decode, as in the auth wall. */
  function claimsToBeGuest(token) {
    try {
      return deps.looksLikeGuestToken(token) === true;
    } catch (_err) {
      // The decode itself gave up on it, so it is no token of any kind. It is
      // refused, and logged as a refusal, when it fails to verify below.
      return false;
    }
  }

  /**
   * The account behind an upgrade request: { username, publicMode }. Throws
   * Refused, with the reason for the log, for everyone this endpoint does not
   * take. The order is the auth wall's: a federation credential is turned
   * away BEFORE the no-accounts rule, which would otherwise let it in as
   * everybody.
   */
  function identify(req, url) {
    if (typeof req.headers['x-federation-key'] === 'string' && req.headers['x-federation-key'] !== '') { throw new Refused('a federation key'); }
    const token = url.searchParams.get('token');
    if (token && claimsToBeGuest(token)) { throw new Refused('a federation guest token'); }
    if (!deps.hasUsers()) { return { username: PUBLIC_MODE_USER, publicMode: true }; }
    if (!token) { throw new Refused('no token'); }
    let claims;
    try {
      claims = jwt.verify(token, deps.secret());
    } catch (err) {
      // The library's message can quote the token. Its first line, as JSON, cannot break out of a log line.
      throw new Refused(`a token that does not verify (${JSON.stringify(String(err.message).split('\n')[0].slice(0, 120))})`);
    }
    if (claims === null || typeof claims !== 'object') { throw new Refused('a token that names nobody'); }
    // A token of the Jukebox this server used to have. It names an account and was never a login (src/api/auth.js).
    if (claims.jukebox !== undefined) { throw new Refused('a token of the removed Jukebox'); }
    // A guest of a multiroom group controls it and is no speaker in it (plan, decision 9). Its token
    // names no account, so the line below would turn it away as well: this one says what it was.
    if (claims.multiroomGuest !== undefined || claims.invite !== undefined) { throw new Refused('a multiroom guest token'); }
    if (claims.shareToken === true) { throw new Refused('a shared-playlist token'); }
    if (claims.federationGuest === true) { throw new Refused('a federation guest token'); }
    if (typeof claims.username !== 'string' || claims.username === '') { throw new Refused('a token that names nobody'); }
    const user = deps.findUser(claims.username);
    if (!user) { throw new Refused('a token for an account that does not exist'); }
    return { username: user.username, publicMode: false };
  }

  // ── the heartbeat: one timer for every speaker ────────────────────────────

  function beat() {
    let anyAccounts = null;
    const accounts = new Map();   // username → is it still an account?
    for (const link of [...links]) {
      if (link.closed) { continue; }
      if (!link.alive) { link.drop(1001, 'it stopped answering'); continue; }

      // The login, again: what let this speaker in may no longer hold.
      try {
        if (anyAccounts === null) { anyAccounts = deps.hasUsers(); }
        let allowed;
        if (link.publicMode) {
          allowed = !anyAccounts;
        } else {
          if (!accounts.has(link.username)) { accounts.set(link.username, Boolean(deps.findUser(link.username))); }
          allowed = accounts.get(link.username);
        }
        if (!allowed) {
          link.drop(1008, link.publicMode ? 'this server has accounts now, and it never logged in to one' : 'its account has been removed', { level: 'info' });
          continue;
        }
      } catch (err) {
        // The accounts could not be read just now. That is not the speaker's doing; look again at the next beat.
        winston.warn(`[multiroom] relay: could not check a speaker's login again: ${err.message}`);
      }

      // Only an answer to THIS ping counts. A pong nobody asked for proves
      // that the peer can send, not that it is reading.
      link.alive = false;
      link.pingToken = crypto.randomBytes(8);
      try {
        link.client.ping(link.pingToken);
      } catch (err) {
        link.drop(1011, `it could not be pinged: ${err.message}`);
      }
    }
  }

  function forget(link) {
    links.delete(link);
    if (links.size === 0 && stopHeartbeat !== null) { stopHeartbeat(); stopHeartbeat = null; }
  }

  // ── one speaker ───────────────────────────────────────────────────────────

  function relay(client, who, group) {
    const { username } = who;
    const link = {
      username, publicMode: who.publicMode, client, upstream: null,
      pending: [], pendingBytes: 0,
      closed: false,          // this side has decided to end it; the socket may still be closing
      alive: true, pingToken: null,
      messageBudget: deps.clientBurstMessages, byteBudget: deps.clientBurstBytes, budgetAt: deps.now(),
      up: 0, down: 0, since: Date.now(), drop: null,
    };
    links.add(link);
    if (stopHeartbeat === null) { stopHeartbeat = deps.every(beat, deps.pingIntervalMs); }

    /**
     * End this speaker's connection. `hard` cuts the browser off instead of
     * asking it to close: for one that has stopped reading, or is sending more
     * than it may, a closing handshake would keep the socket and all that is
     * queued on it for as long as the peer cared to take.
     */
    const drop = (clientCode, why, { level = 'debug', hard = false } = {}) => {
      if (link.closed) { return; }
      link.closed = true;
      link.pending.length = 0;
      link.pendingBytes = 0;
      if (hard) { cut(client); } else { closeSocket(client, clientCode, deps.closeTimeoutMs); }
      if (link.upstream) { closeSocket(link.upstream, 1000, deps.closeTimeoutMs); }
      winston[level](`[multiroom] relay: a speaker of ${JSON.stringify(username)} is gone: ${why}`);
    };
    link.drop = drop;

    // Is this message within what a speaker may send? Spends from two
    // buckets, each refilled by the time that has passed.
    const withinBudget = (bytes) => {
      const now = deps.now();
      const seconds = Math.max(0, now - link.budgetAt) / 1000;
      link.budgetAt = now;
      link.messageBudget = Math.min(deps.clientBurstMessages, link.messageBudget + (seconds * deps.clientMessagesPerSecond)) - 1;
      link.byteBudget = Math.min(deps.clientBurstBytes, link.byteBudget + (seconds * deps.clientBytesPerSecond)) - bytes;
      return link.messageBudget >= 0 && link.byteBudget >= 0;
    };

    // One whole message, on to the other side, as the kind it arrived as.
    const pass = (to, data, isBinary, from) => {
      if (to.readyState !== WebSocket.OPEN) { return; }
      const reader = from === 'client' ? 'the engine' : 'the speaker';
      to.send(data, { binary: isBinary }, (err) => { if (err) { drop(1011, `sending to ${reader} failed: ${err.message}`); } });
      if (to.bufferedAmount > deps.maxBufferedBytes) {
        drop(1011, `${reader} stopped reading with ${to.bufferedAmount} bytes waiting`, { level: 'warn', hard: true });
      }
    };

    client.on('message', (data, isBinary) => {
      if (link.closed) { return; }
      link.up += 1;
      if (!withinBudget(data.length)) {
        drop(1008, 'it sent more than a speaker has any reason to', { level: 'warn', hard: true });
        return;
      }
      if (link.upstream !== null && link.upstream.readyState === WebSocket.OPEN) { pass(link.upstream, data, isBinary, 'client'); return; }
      // The client speaks first, and the engine leg may not be open yet (the
      // very first connection also starts the engine). Hold what it says.
      link.pendingBytes += data.length;
      if (link.pending.length >= MAX_PENDING_MESSAGES || link.pendingBytes > MAX_PENDING_BYTES) {
        drop(1008, 'it sent too much before the engine could take it', { level: 'warn' });
        return;
      }
      link.pending.push([data, isBinary]);
    });
    client.on('close', () => { forget(link); drop(1000, 'it left'); });
    client.on('error', (err) => drop(1011, `its socket failed: ${err.message}`));
    client.on('pong', (data) => {
      if (link.pingToken !== null && sameBytes(data, link.pingToken)) { link.alive = true; link.pingToken = null; }
    });

    const connect = (target) => {
      const headers = { [SECRET_HEADER]: target.secret, [USER_HEADER]: encodeURIComponent(username) };
      if (group !== null) { headers[GROUP_HEADER] = encodeURIComponent(group); }
      const upstream = new deps.WebSocket(`ws://${target.host}:${target.port}${SENDSPIN_PATH}`, {
        headers, maxPayload: MAX_MESSAGE_BYTES, perMessageDeflate: false, handshakeTimeout: deps.engineConnectTimeoutMs,
      });
      link.upstream = upstream;
      upstream.on('open', () => {
        if (link.closed) { return; }
        for (const [data, isBinary] of link.pending) { pass(upstream, data, isBinary, 'client'); }
        link.pending.length = 0;
        link.pendingBytes = 0;
      });
      upstream.on('message', (data, isBinary) => {
        if (link.closed) { return; }
        link.down += 1;
        pass(client, data, isBinary, 'engine');
      });
      // The engine closes a connection without a word, and without a code,
      // when the client breaks the protocol: the client sees a plain close.
      // When the engine stops it says it is going away, and when it dies it
      // says nothing at all; both reach the client as 1012, a restart.
      upstream.on('close', (code) => drop(code === 1000 || code === 1005 ? 1000 : 1012, `the engine closed it (${code})`));
      upstream.on('error', (err) => drop(1012, `the engine could not be reached: ${err.message}`, { level: 'warn' }));
    };

    // Every way this can go wrong ends in drop(): a rejection nobody handled
    // would take the whole server down.
    let target;
    try {
      target = Promise.resolve(deps.target());
    } catch (err) {
      target = Promise.reject(err);
    }
    target.then((where) => {
      if (link.closed) { return; }
      try {
        connect(where);
      } catch (err) {
        drop(1011, `the engine leg could not be opened: ${err.message}`, { level: 'error' });
      }
    }, (err) => {
      drop(1013, `the engine is not available: ${err?.message || err}`, { level: 'warn' });
    });
  }

  /**
   * Take a WebSocket upgrade if it is for /sendspin. Returns false, having
   * touched nothing, when it is for something else.
   */
  function handleUpgrade(req, socket, head) {
    if (!isSendspinPath(req.url)) { return false; }
    if (!deps.enabled()) { refuseUpgrade(socket, 404, 'Not Found'); return true; }
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch (err) {
      winston.debug(`[multiroom] relay: refused an upgrade with an unreadable address: ${err.message}`);
      refuseUpgrade(socket, 400, 'Bad Request');
      return true;
    }

    let who;
    try {
      who = identify(req, url);
    } catch (err) {
      if (err instanceof Refused) {
        // An invalid credential at a login gate is a probing signal: log it, as the auth wall does.
        winston.warn(`[multiroom] relay: refused a speaker from ${req.socket?.remoteAddress}: ${err.message}`);
        refuseUpgrade(socket, 401, 'Unauthorized');
      } else {
        // The check itself failed (the accounts could not be read, say). Nobody gets in on that.
        winston.error(`[multiroom] relay: could not check a speaker's login: ${JSON.stringify(String(err?.message || err).slice(0, 300))}`);
        refuseUpgrade(socket, 500, 'Internal Server Error');
      }
      return true;
    }

    let mine = 0;
    for (const link of links) { if (link.username === who.username) { mine += 1; } }
    if (links.size >= deps.maxConnections || mine >= deps.maxPerUser) {
      winston.warn(`[multiroom] relay: refused a speaker of ${JSON.stringify(who.username)}: ${mine >= deps.maxPerUser ? `that account has ${mine} connected already` : `${links.size} are connected already`}`);
      refuseUpgrade(socket, 503, 'Service Unavailable');
      return true;
    }

    const asked = url.searchParams.get('group');
    const group = asked !== null && asked !== '' && asked.length <= MAX_GROUP_TEXT ? asked : null;
    wss.handleUpgrade(req, socket, head, (client) => relay(client, who, group));
    return true;
  }

  /** Drop every connection: the server is stopping or rebooting. */
  function closeAll() {
    for (const link of [...links]) { link.drop(1001, 'the server is stopping or rebooting'); }
  }

  /**
   * The speakers connected now: how many, how many per account, and how many
   * have yet to answer the last ping. One being closed is not counted.
   */
  function status() {
    const byUser = {};
    let open = 0;
    let unanswered = 0;
    for (const link of links) {
      if (link.closed) { continue; }
      open += 1;
      if (!link.alive) { unanswered += 1; }
      byUser[link.username] = (byUser[link.username] || 0) + 1;
    }
    return { open, byUser, unanswered };
  }

  return { handleUpgrade, closeAll, status };
}

// ── The server's own relay ─────────────────────────────────────────────────

let relay = null;
let attached = null;   // { server, listener }

/**
 * Start taking /sendspin upgrades on `server`, and refusing every other. Called
 * at every boot and soft reboot; the listener the previous call added is
 * removed first, because a soft reboot can keep the same http.Server.
 */
export function setup(server) {
  stop();
  relay = createRelay();
  const active = relay;
  const listener = (req, socket, head) => {
    try {
      // Not for /sendspin: there is nothing else here to upgrade to. (Node hands
      // an upgrade's socket to whoever listens for them, and closes nothing by itself.)
      if (!active.handleUpgrade(req, socket, head)) { refuseUpgrade(socket, 404, 'Not Found'); }
    } catch (err) {
      // Never let one bad upgrade take the server down with an uncaught error.
      winston.error(`[multiroom] relay: an upgrade failed: ${err.stack || err.message}`);
      socket.destroy();
    }
  };
  server.on('upgrade', listener);
  attached = { server, listener };
}

/** Stop taking upgrades and drop the speakers. Safe to call when not set up. */
export function stop() {
  if (attached) { attached.server.off('upgrade', attached.listener); attached = null; }
  if (relay) { relay.closeAll(); relay = null; }
}

export const status = () => (relay ? relay.status() : { open: 0, byUser: {}, unanswered: 0 });
