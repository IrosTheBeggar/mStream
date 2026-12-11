import path from 'path';
import fs from 'fs/promises';
import Joi from 'joi';
import { nanoid } from 'nanoid';
import jwt from 'jsonwebtoken';
import { WebSocketServer } from 'ws';
import winston from 'winston';
import * as config from '../state/config.js';
import * as db from '../db/manager.js';
import { quoteForLog } from '../util/log-text.js';
import { joiValidate } from '../util/validation.js';
import WebError from '../util/web-error.js';

// list of currently connected clients (users)
const clients = {};
// Map code to JWT
const codeTokenMap = {};
// Cache of playlist data pushed from the browser
const playlistCache = {};
// Cache of now-playing state pushed from the browser
const nowPlayingCache = {};

const allowedCommands = [
  'next',
  'previous',
  'playPause',
  'addSong',
  'getPlaylist',
  'getNowPlaying',
  'goToSong',
  'removeSong',
  'setVolume',
];

// Module-level reference so `stop()` can close the server on reboot.
// Leaving it bound keeps the HTTP server alive forever (`server.close()`
// waits for every upgrade/socket to finish) and mStream's UI switcher
// never completes its reboot step — user-visible as "server stopped
// but never came back up".
let wss = null;

export function stop() {
  if (!wss) { return; }
  try {
    // Gracefully ask every open connection to close, then terminate
    // any stragglers after a short grace period so reboot isn't
    // blocked by a misbehaving client.
    for (const client of wss.clients) {
      try { client.close(); } catch (_) {}
    }
    wss.close();
  } catch (_) {}
  wss = null;
}

// Why a connection was turned away at the handshake. The message is the
// reason, for the log, and never holds the token.
class Refused extends Error {}

// The claims of a token that may open a jukebox session on a server with
// accounts: an account's own login token, for an account that still exists.
// Throws Refused, with the reason, for everything else.
//
// That this server signed it is not enough to go on. Every kind of token the
// server hands out carries the same signature: the one in a shared-playlist
// link (api/shared.js), a federation guest's (state/federation-guest.js), and
// the session token this handshake itself answers with, which goes to
// whoever is given the remote. That session token reads everything its
// account can (api/auth.js buildJukeboxUser). While any signed token was
// taken here, a link to one playlist could be traded in for the sharer's
// whole library, and a remote-control guest could open a session of their
// own that outlived the one they were invited to.
function loginClaims(token) {
  if (!token) { throw new Refused('no token'); }
  let claims;
  try {
    claims = jwt.verify(token, config.program.secret);
  } catch (err) {
    // The library's message can quote the token's text: quoted for the log,
    // it stays on the line the refusal is written on.
    throw new Refused(`a token that does not verify (${quoteForLog(err.message)})`);
  }
  if (claims === null || typeof claims !== 'object') { throw new Refused('a token that names nobody'); }
  if (claims.jukebox === true) { throw new Refused('a remote-control guest token'); }
  if (claims.shareToken === true) { throw new Refused('a shared-playlist token'); }
  if (claims.federationGuest === true) { throw new Refused('a federation guest token'); }
  if (typeof claims.username !== 'string' || claims.username === '') { throw new Refused('a token that names nobody'); }
  if (!db.getUserByUsername(claims.username)) { throw new Refused('a token for an account that does not exist'); }
  return claims;
}

export function setupAfterAuth(mstream, server) {
  wss = new WebSocketServer({ server: server, verifyClient: (info, cb) => {
    try {
      let decoded;
      const allUsers = db.getAllUsers ? db.getAllUsers() : [];
      // A request target (`/?token=…&code=…`) needs a base to parse. Not
      // url.parse(): it is deprecated (DEP0169), and Bun 1.4.4 warns at runtime.
      const query = new URL(info.req.url, 'http://localhost').searchParams;
      // A server with no accounts is open to everyone, and so is this door:
      // the token is not looked at.
      if (allUsers.length !== 0) {
        decoded = loginClaims(query.get('token'));
      }

      info.req.code = query.get('code');
      if (info.req.code in clients) { throw new Refused('a code that is in use'); }

      info.req.jwt = jwt.sign({
        username: decoded !== undefined ? decoded.username : 'mstream-user',
        jukebox: true
      }, config.program.secret);
      cb(true);
    }catch (err) {
      if (err instanceof Refused) {
        // Someone turned away at a login gate is a probing signal, as at the
        // auth wall: one line at warn, with the reason and never the token.
        winston.warn(`Jukebox connection refused from ${info.req.socket?.remoteAddress}: ${err.message}`);
      } else {
        winston.error('WS Connection Failed', { stack: err })
      }
      cb(false, 401, 'Unauthorized');
    }
  }});

  // ws forwards the wrapped HTTP server's 'error' events onto the wss (and
  // adds its own). With no listener here, that re-emit throws mid-dispatch —
  // killing the process before server.js's own 'error' handler (registered
  // after this setup runs) ever sees the original event. Log only: fatal
  // server errors are the HTTP handler's job.
  wss.on('error', (err) => {
    winston.error(`WebSocket server error: ${err.message}`);
  });

  wss.on('connection', (connection, req) => {
    const code = nanoid(8);
    // MUST be attached before anything else can throw: ws raises protocol and
    // socket failures (a malformed frame, a reset mid-message) on the
    // individual connection, never on the wss above — and an unhandled
    // EventEmitter 'error' takes the whole server down. Under Node that made
    // one 6-byte bad frame from any client that completed the upgrade a remote
    // process kill; on a fresh install, verifyClient skips auth entirely.
    connection.on('error', (err) => {
      winston.warn(`Websocket connection error (${code}): ${err.message}`);
    });
    winston.info(`Websocket Connection Accepted With Code: ${code}`);
    clients[code] = connection;

    if (req.jwt) { codeTokenMap[code] = req.jwt; }

    connection.send(JSON.stringify({ code: code, token: req.jwt ? req.jwt : false }));

    // user sent message
    connection.on('message', (_message) => {
      connection.send(JSON.stringify({ code: code }));
    });

    connection.on('close', (_connection) => {
      delete clients[code];
      if (codeTokenMap[code]) { delete codeTokenMap[code]; }
      if (playlistCache[code]) { delete playlistCache[code]; }
      if (nowPlayingCache[code]) { delete nowPlayingCache[code]; }
    });
  });

  mstream.post('/api/v1/jukebox/push-to-client', (req, res) => {
    const schema = Joi.object({
      code: Joi.string().required(),
      command: Joi.string().required(),
      file: Joi.string().optional().allow('')
    });
    joiValidate(schema, req.body);

    if (!(req.body.code in clients)) {
      throw new WebError('Code Not Found', 404);
    }

    if (allowedCommands.indexOf(req.body.command) === -1) {
      throw new WebError('Command Not Recognized', 400);
    }

    // Push commands to client
    const msg = { command: req.body.command };
    if (req.body.file !== undefined && req.body.file !== '') {
      msg.file = req.body.file;
    }
    clients[req.body.code].send(JSON.stringify(msg));

    // Send confirmation back to user
    res.json({ });
  });

  // Browser posts its current playlist here so remotes can fetch it
  mstream.post('/api/v1/jukebox/update-playlist', (req, res) => {
    const schema = Joi.object({
      code: Joi.string().required(),
      playlist: Joi.array().required()
    });
    joiValidate(schema, req.body);

    if (!(req.body.code in clients)) {
      throw new WebError('Code Not Found', 404);
    }

    playlistCache[req.body.code] = req.body.playlist;
    res.json({});
  });

  // Browser posts its current now-playing state here so remotes can fetch it
  mstream.post('/api/v1/jukebox/update-now-playing', (req, res) => {
    const schema = Joi.object({
      code: Joi.string().required(),
      nowPlaying: Joi.object({
        title: Joi.string().allow('').optional(),
        artist: Joi.string().allow('').optional(),
        album: Joi.string().allow('').optional(),
        albumArt: Joi.string().allow('').optional(),
        filepath: Joi.string().allow('').optional(),
        playing: Joi.boolean().optional(),
        index: Joi.number().integer().optional(),
        currentTime: Joi.number().optional(),
        duration: Joi.number().optional()
      }).required()
    });
    joiValidate(schema, req.body);

    if (!(req.body.code in clients)) {
      throw new WebError('Code Not Found', 404);
    }

    nowPlayingCache[req.body.code] = req.body.nowPlaying;
    res.json({});
  });
}

// This part is run before the login code
export function setupBeforeAuth(mstream) {
  mstream.post('/api/v1/jukebox/does-code-exist', (req, res) => {
    const clientCode = req.body.code;

    // Check that code exists
    if (!(clientCode in clients) || !(clientCode in codeTokenMap)) {
      return res.json({ status: false });
    }

    res.json({ status: true, token: codeTokenMap[clientCode] });
  });

  // Remote fetches the playlist that the browser last pushed
  mstream.get('/api/v1/jukebox/get-playlist', (req, res) => {
    const code = req.query.code;
    if (!code || !(code in clients)) {
      return res.json({ playlist: [] });
    }
    res.json({ playlist: playlistCache[code] || [] });
  });

  // Remote fetches the now-playing state that the browser last pushed
  mstream.get('/api/v1/jukebox/get-now-playing', (req, res) => {
    const code = req.query.code;
    if (!code || !(code in clients)) {
      return res.json({ nowPlaying: null });
    }
    res.json({ nowPlaying: nowPlayingCache[code] || null });
  });

  mstream.get('/remote/:remoteId', async (req, res) => {
    const clientCode = req.params.remoteId;
    if (!(clientCode in clients) || !(clientCode in codeTokenMap)) {
      throw new WebError('Token Not Found', 404);
    }

    let sharePage = await fs.readFile(path.join(config.program.webAppDirectory, 'remote/index.html'), 'utf-8');
    sharePage = sharePage.replace(/\.\.\//g, '../../');
    sharePage = sharePage.replace(
      '<script></script>',
      `<script>var remoteProperties = ${JSON.stringify({ code: clientCode, error: false, token: codeTokenMap[clientCode] })}</script>`
    );
    res.send(sharePage);
  });
}

// Check if a jukebox JWT token belongs to an active session
export function isActiveJukeboxToken(token) {
  return Object.values(codeTokenMap).includes(token);
}
