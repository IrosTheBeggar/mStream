import { nanoid } from 'nanoid';
import jwt from 'jsonwebtoken';
import winston from 'winston';
import path from 'path';
import fs from 'fs/promises';
import Joi from 'joi';
import * as config from '../state/config.js';
import * as db from '../db/manager.js';
import { joiValidate } from '../util/validation.js';
import WebError from '../util/web-error.js';

function lookupShared(playlistId) {
  const d = db.getDB();
  const row = d.prepare(
    'SELECT * FROM shared_playlists WHERE share_id = ?'
  ).get(playlistId);

  if (!row) { throw new WebError('Playlist Not Found', 404); }

  // Verify the token is still valid. An expired or forged share token is a
  // 401, not an unhandled error that falls through to a generic 500.
  try {
    jwt.verify(row.token, config.program.secret);
  } catch (err) {
    winston.warn(`Rejected invalid share token for playlist '${playlistId}': ${err.message}`);
    throw new WebError('Share Link Expired', 401);
  }

  return {
    token: row.token,
    playlist: JSON.parse(row.playlist_json)
  };
}

export function lookupPlaylist(playlistId) {
  return lookupShared(playlistId);
}

export function setupBeforeSecurity(mstream) {
  mstream.get('/shared/:playlistId', async (req, res) => {
    // the page is at the path without a slash at the end
    if (req.path.endsWith('/')) {
      // the query string goes along as it came
      const queryStart = req.url.indexOf('?');
      const queryString = queryStart === -1 ? '' : req.url.slice(queryStart);
      return res.redirect(301, req.path.slice(0, -1) + queryString);
    }

    if (!req.params.playlistId) { throw new WebError('Validation Error', 400); }
    let sharePage = await fs.readFile(path.join(config.program.webAppDirectory, 'shared/index.html'), 'utf-8');
    sharePage = sharePage.replace(
      '<script></script>',
      `<script>const sharedPlaylist = ${JSON.stringify(lookupShared(req.params.playlistId))}</script>`
    );
    res.send(sharePage);
  });

  mstream.get('/api/v1/shared/:playlistId', (req, res) => {
    if (!req.params.playlistId) { throw new WebError('Validation Error', 400); }
    res.json(lookupShared(req.params.playlistId));
  });
}

export function setupAfterSecurity(mstream) {
  const d = () => db.getDB();

  mstream.post('/api/v1/share', (req, res) => {
    const schema = Joi.object({
      // Bounded at the producer (2026-07 audit M3): share blobs are
      // written by NON-admin users but read back in bulk by admin
      // surfaces, so an unbounded array here is someone else's memory
      // problem later. 5000 tracks is far past any real shared playlist;
      // the per-item cap rejects degenerate megabyte "paths".
      playlist: Joi.array().items(Joi.string().max(4096)).max(5000).required(),
      time: Joi.number().integer().positive().optional()
    });
    joiValidate(schema, req.body);

    const shareId = nanoid(10);

    const tokenData = {
      playlistId: shareId,
      shareToken: true,
      username: req.user.username
    };

    const jwtOptions = {};
    if (req.body.time) { jwtOptions.expiresIn = `${req.body.time}d`; }
    const token = jwt.sign(tokenData, config.program.secret, jwtOptions);

    const expires = req.body.time ? jwt.verify(token, config.program.secret).exp : null;

    d().prepare(`
      INSERT INTO shared_playlists (share_id, playlist_json, user_id, expires, token)
      VALUES (?, ?, ?, ?, ?)
    `).run(shareId, JSON.stringify(req.body.playlist), req.user.id, expires, token);

    res.json({
      playlistId: shareId,
      playlist: req.body.playlist,
      user: req.user.username,
      expires: expires,
      token: token
    });
  });
}
