import path from 'path';
import fs from 'fs/promises';
import Joi from 'joi';
import { nanoid } from 'nanoid';
import jwt from 'jsonwebtoken';
import { WebSocketServer } from 'ws';
import winston from 'winston';
import * as config from '../state/config.js';
import * as db from '../db/manager.js';
import { joiValidate } from '../util/validation.js';
import WebError from '../util/web-error.js';
import { isSendspinPath } from '../multiroom/relay-protocol.js';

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
// The public listener and the 'upgrade' handler this module put on it, so
// stop() can take the handler off again: a soft reboot may keep the listener.
let attached = null;

export function stop() {
  if (attached) { attached.server.off('upgrade', attached.onUpgrade); attached = null; }
  if (!wss) { return; }
  try {
    // Gracefully ask every open connection to close, then terminate
    // any stragglers after a short grace period so reboot isn't
    // blocked by a misbehaving client.
    for (const client of wss.clients) {
      try { client.close(); } catch (err) { winston.debug(`WebSocket client did not close cleanly: ${err.message}`); }
    }
    wss.close();
  } catch (err) {
    winston.warn(`WebSocket server did not stop cleanly: ${err.message}`);
  }
  wss = null;
}

export function setupAfterAuth(mstream, server) {
  // noServer: this module routes the upgrades itself (below), because the
  // public listener now has two WebSocket endpoints. Handed the listener, ws
  // would answer every upgrade on it, the multiroom relay's included.
  wss = new WebSocketServer({ noServer: true, verifyClient: (info, cb) => {
    try {
      let decoded;
      const allUsers = db.getAllUsers ? db.getAllUsers() : [];
      // A request target (`/?token=…&code=…`) needs a base to parse. Not
      // url.parse(): it is deprecated (DEP0169), and Bun 1.4.4 warns at runtime.
      const query = new URL(info.req.url, 'http://localhost').searchParams;
      if (allUsers.length !== 0) {
        const token = query.get('token');
        if (!token) { throw new Error('Token Not Found'); }
        decoded = jwt.verify(token, config.program.secret);
      }

      info.req.code = query.get('code');
      if (info.req.code in clients) { throw new Error('Code In Use'); }

      info.req.jwt = jwt.sign({
        username: decoded !== undefined ? decoded.username : 'mstream-user',
        jukebox: true
      }, config.program.secret);
      cb(true);
    }catch (err) {
      winston.error('WS Connection Failed', { stack: err })
      cb(false, 401, 'Unauthorized');
    }
  }});

  // An 'error' on the wss with no listener would throw mid-dispatch and kill
  // the process. Log only: fatal server errors are the HTTP handler's job.
  wss.on('error', (err) => {
    winston.error(`WebSocket server error: ${err.message}`);
  });

  // Every WebSocket upgrade on the public listener is the jukebox's, except
  // /sendspin, which belongs to the multiroom relay (src/api/multiroom.js) and
  // is left untouched here for its handler to take.
  if (attached) { attached.server.off('upgrade', attached.onUpgrade); }   // never two handlers for one upgrade
  const active = wss;
  const onUpgrade = (req, socket, head) => {
    if (isSendspinPath(req.url)) { return; }
    active.handleUpgrade(req, socket, head, (connection) => { active.emit('connection', connection, req); });
  };
  server.on('upgrade', onUpgrade);
  attached = { server, onUpgrade };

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
