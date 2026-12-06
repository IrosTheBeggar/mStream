import Joi from 'joi';
import * as db from '../db/manager.js';
import { buildClientBootPayload, buildFeatures, serverInstanceId } from './server-info.js';
import { joiValidate, resolveId } from '../util/validation.js';
import WebError from '../util/web-error.js';

export function setup(mstream) {
  const d = () => db.getDB();

  // ── Ping (initial app load) ─────────────────────────────────────────────
  //
  // DEPRECATED in favor of the layered GET /api/ (server-info.js). Kept
  // indefinitely: older mobile clients, CI liveness probes, and the
  // torrent webapp still boot off it. Ping's FROZEN flat contract
  // is composed from the same two builders /api/ uses — the caller-scoped
  // half (buildClientBootPayload → /api/'s `user`) and the server-wide
  // capabilities (buildFeatures → /api/'s public `features`) — plus two
  // legacy fields only ping carries. One source of truth, zero drift.

  mstream.get('/api/v1/ping', (req, res) => {
    const boot = buildClientBootPayload(req.user);
    const features = buildFeatures();
    res.json({
      ...boot,
      // Server-wide capabilities: flat here, under `features` on /api/.
      // (features.discoveryReady and features.federationProxy are
      // /api/-only — ping never served them.)
      transcode: features.transcode,
      supportedAudioFiles: features.supportedAudioFiles,
      discovery: features.discovery,
      discoveryP2p: features.discoveryP2p,
      // Whether recommendation rows have plug-in actions (same flag on /api/).
      discoveryPlugins: features.discoveryPlugins,
      // The batched owned lookup (POST /api/v1/discovery/owned) — same
      // flag on /api/; the peer browse gates its marks on it.
      discoveryOwned: features.discoveryOwned,
      // The Discover page's generation (POST /api/v1/discovery/taste) — same
      // fact /api/ carries under features; ping lists keys by hand, so a
      // new capability must be added here too (the drift-lock test checks).
      discoveryTaste: features.discoveryTaste,
      // The Peer Recommendations peer strip + async Add — same generation
      // /api/ carries under features.
      discoveryP2pPeers: features.discoveryP2pPeers,
      // Mood scores to filter by, right now (api/mood-filter.js) — the
      // Discover page's and the song lists' filters gate on it; same flag
      // on /api/.
      moodFilters: features.moodFilters,
      // The Auto DJ picker's generation (negative seeds from 1) — the same
      // fact /api/ carries under features.
      autoDj: features.autoDj,
      // Stats API v2 version — the same fact /api/ carries under features.
      stats: features.stats,
      // Library sync manifest route — same fact, same place on /api/.
      sync: features.sync,
      // Flow ordering (POST /api/v1/db/flow) generation — same fact /api/
      // carries under features; ping lists keys by hand, so it is added
      // here too (the drift-lock test checks).
      flowOrder: features.flowOrder,
      // Mood scores read-out (POST /api/v1/db/mood-scores) generation — the
      // same fact /api/ carries under features (the drift-lock test checks).
      moodScores: features.moodScores,
      // The server's stable id — the same value /api/ carries at its top
      // level, beside the version.
      instanceId: serverInstanceId(),
      // Youtube DL generation (per-account jobs with ids, the 409 name
      // check) — same fact /api/ carries under features; listed by hand
      // here too (the drift-lock test checks).
      ytdl: features.ytdl,
      // Multiroom: false while it is switched off, else the generation of
      // its API — the same fact /api/ carries under features; listed by hand
      // here too (the drift-lock test checks).
      multiroom: features.multiroom,
      // A resource (the playlist routes), not a server capability.
      playlists: getPlaylists(req.user.id),
      // Historical version-gate ("this server has the sonic-path route") —
      // identical to `discovery` on every build carrying this code. The
      // alpha webapp (until it migrates to /api/) and the Flutter app
      // still read it from ping.
      discoveryPath: features.discovery,
    });
  });

  // ── Delete playlist ─────────────────────────────────────────────────────

  mstream.post('/api/v1/playlist/delete', (req, res) => {
    const schema = Joi.object({ playlistname: Joi.string().required() });
    joiValidate(schema, req.body);

    d().prepare(
      'DELETE FROM playlists WHERE name = ? AND user_id = ?'
    ).run(req.body.playlistname, req.user.id);

    res.json({});
  });

  // ── Add song to playlist ────────────────────────────────────────────────

  mstream.post('/api/v1/playlist/add-song', (req, res) => {
    const schema = Joi.object({
      song: Joi.string().required(),
      playlist: Joi.string().required()
    });
    joiValidate(schema, req.body);

    // Ensure playlist exists
    let playlist = d().prepare(
      'SELECT id FROM playlists WHERE name = ? AND user_id = ?'
    ).get(req.body.playlist, req.user.id);

    if (!playlist) {
      const result = d().prepare(
        'INSERT INTO playlists (name, user_id) VALUES (?, ?)'
      ).run(req.body.playlist, req.user.id);
      playlist = { id: Number(result.lastInsertRowid) };
    }

    // Get next position
    const maxPos = d().prepare(
      'SELECT COALESCE(MAX(position), -1) AS max_pos FROM playlist_tracks WHERE playlist_id = ?'
    ).get(playlist.id);

    d().prepare(
      'INSERT INTO playlist_tracks (playlist_id, filepath, position) VALUES (?, ?, ?)'
    ).run(playlist.id, req.body.song, maxPos.max_pos + 1);

    res.json({});
  });

  // ── Remove song from playlist ───────────────────────────────────────────

  mstream.post('/api/v1/playlist/remove-song', (req, res) => {
    const trackId = resolveId(req.body);

    // id maps to playlist_tracks.id
    const track = d().prepare(`
      SELECT pt.id, p.user_id FROM playlist_tracks pt
      JOIN playlists p ON pt.playlist_id = p.id
      WHERE pt.id = ?
    `).get(trackId);

    if (!track || track.user_id !== req.user.id) {
      throw new WebError('Access denied or track not found', 404);
    }

    d().prepare('DELETE FROM playlist_tracks WHERE id = ?').run(trackId);
    res.json({});
  });

  // ── Create playlist ─────────────────────────────────────────────────────

  mstream.post('/api/v1/playlist/new', (req, res) => {
    const schema = Joi.object({ title: Joi.string().required() });
    joiValidate(schema, req.body);

    const existing = d().prepare(
      'SELECT id FROM playlists WHERE name = ? AND user_id = ?'
    ).get(req.body.title, req.user.id);

    if (existing) {
      return res.status(400).json({ error: 'Playlist Already Exists' });
    }

    d().prepare(
      'INSERT INTO playlists (name, user_id) VALUES (?, ?)'
    ).run(req.body.title, req.user.id);

    res.json({});
  });

  // ── Save playlist (overwrite) ───────────────────────────────────────────

  mstream.post('/api/v1/playlist/save', (req, res) => {
    const schema = Joi.object({
      title: Joi.string().required(),
      songs: Joi.array().items(Joi.string()),
      live: Joi.boolean().optional()
    });
    joiValidate(schema, req.body);

    // Find or create playlist
    let playlist = d().prepare(
      'SELECT id FROM playlists WHERE name = ? AND user_id = ?'
    ).get(req.body.title, req.user.id);

    // Overwrite atomically: create-or-clear + re-insert run in one transaction,
    // so a concurrent reader never sees the playlist mid-rewrite (empty between
    // the DELETE and the inserts) and a large save costs one fsync, not one per
    // track.
    db.transaction(() => {
      if (playlist) {
        // Delete existing tracks
        d().prepare('DELETE FROM playlist_tracks WHERE playlist_id = ?').run(playlist.id);
      } else {
        const result = d().prepare(
          'INSERT INTO playlists (name, user_id) VALUES (?, ?)'
        ).run(req.body.title, req.user.id);
        playlist = { id: Number(result.lastInsertRowid) };
      }

      // Insert new tracks with positions
      const insert = d().prepare(
        'INSERT INTO playlist_tracks (playlist_id, filepath, position) VALUES (?, ?, ?)'
      );
      if (req.body.songs) {
        for (let i = 0; i < req.body.songs.length; i++) {
          insert.run(playlist.id, req.body.songs[i], i);
        }
      }
    });

    res.json({});
  });

  // ── Rename playlist ─────────────────────────────────────────────────────

  mstream.post('/api/v1/playlist/rename', (req, res) => {
    const schema = Joi.object({
      oldName: Joi.string().required(),
      newName: Joi.string().required()
    });
    joiValidate(schema, req.body);

    const existing = d().prepare(
      'SELECT id FROM playlists WHERE name = ? AND user_id = ?'
    ).get(req.body.newName, req.user.id);

    if (existing) {
      return res.status(400).json({ error: 'A playlist with that name already exists' });
    }

    d().prepare(
      'UPDATE playlists SET name = ? WHERE name = ? AND user_id = ?'
    ).run(req.body.newName, req.body.oldName, req.user.id);

    res.json({});
  });

  // ── Get all playlists ───────────────────────────────────────────────────

  mstream.get('/api/v1/playlist/getall', (req, res) => {
    res.json(getPlaylists(req.user.id));
  });

  function getPlaylists(userId) {
    if (!userId) { return []; }
    return d().prepare(
      'SELECT name FROM playlists WHERE user_id = ? ORDER BY name COLLATE NOCASE'
    ).all(userId).map(r => ({ name: r.name }));
  }
}
