import fs from 'fs/promises';
import path from 'path';
import express from 'express';
import * as auth from './auth.js';
import * as config from '../state/config.js';
import * as mStreamServer from '../server.js';
import * as transcode from '../api/transcode.js';
import { dirIdentity, defaultFfmpegDir } from './ffmpeg-bootstrap.js';
import * as dbQueue from '../db/task-queue.js';
import * as logger from '../logger.js';
import * as db from '../db/manager.js';
import { cleanupOrphans } from '../db/orphan-cleanup.js';
import * as vpathAccessCache from '../torrent/vpath-access-cache.js';
import * as managedTorrents from '../torrent/managed-torrents.js';
import { sweepVpathsForActiveClient } from '../torrent/vpath-sweep.js';
import winston from 'winston';
import * as dlnaSsdp from '../dlna/ssdp.js';
import * as dlnaServer from '../dlna/dlna-server.js';
import { getDirname } from './esm-helpers.js';
import { launchWorker } from './worker-process.js';
import { invalidateWhitelistCache } from './admin-network.js';
import { updateJsonAtomic, completedWrites, readJsonFile } from './atomic-json.js';
import WebError from './web-error.js';

const __dirname = getDirname(import.meta.url);

// ── Config file helpers (for server-level settings) ─────────────────────────

// Every setting editor below is a read-modify-write: loadFile -> mutate ->
// saveFile. Two of them in flight together (two admin tabs, two quick saves,
// the smoke's concurrent POSTs) used to be last-writer-wins on disk — both
// loaded the same document, and the second save silently threw away the
// first's change (a trustProxy flip lost under a maxRequestSize save, both
// answered 200). And the writes were plain fs.writeFile, so the soft reboot's
// config re-read, now microseconds after the save that triggered it, could
// see a truncated file and exit the process.
//
// So: loadFile remembers the document it handed out (a deep snapshot, keyed by
// the returned object), and saveFile writes through util/atomic-json.js —
// atomic (temp + rename: no reader ever sees a partial document), serialized
// per file, and MERGING when another write landed in between: only the paths
// the caller actually changed since its load are applied onto the file's
// current content, so concurrent saves of different settings both survive
// (same path: the later save wins, as before). Callers need no change.
const loaded = new WeakMap();   // returned object -> { file, base (deep clone), writes }

export async function loadFile(file) {
  const doc = await readJsonFile(file);
  if (doc && typeof doc === 'object') {
    loaded.set(doc, { file: path.resolve(file), base: structuredClone(doc), writes: completedWrites(file) });
  }
  return doc;
}

export function saveFile(saveData, file) {
  const origin = (saveData && typeof saveData === 'object') ? loaded.get(saveData) : undefined;
  return updateJsonAtomic(file, (current) => {
    // No snapshot (not from loadFile), a different file, nothing landed since
    // the load, or nothing to merge onto: write the caller's document as is.
    if (!origin || origin.file !== path.resolve(file) || completedWrites(file) === origin.writes || !current || typeof current !== 'object') {
      return saveData;
    }
    return mergeChanges(current, origin.base, saveData);
  });
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// Apply to `current` every path where `mine` differs from `base` (what this
// caller loaded); paths the caller didn't touch keep `current`'s value.
function mergeChanges(current, base, mine) {
  const out = { ...current };
  for (const key of new Set([...Object.keys(base || {}), ...Object.keys(mine || {})])) {
    const inMine = Object.prototype.hasOwnProperty.call(mine, key);
    const inBase = Object.prototype.hasOwnProperty.call(base || {}, key);
    if (!inMine && inBase) { delete out[key]; continue; }          // caller deleted it
    if (!inMine) { continue; }
    if (isPlainObject(mine[key]) && isPlainObject(base?.[key]) && isPlainObject(out[key])) {
      out[key] = mergeChanges(out[key], base[key], mine[key]);      // descend: sibling sub-keys survive
    } else if (!inBase || JSON.stringify(mine[key]) !== JSON.stringify(base[key])) {
      out[key] = mine[key];                                         // caller changed (or added) it
    }
  }
  return out;
}

// ── One-time onboarding marker ───────────────────────────────────────────────

// Written the moment the FIRST library or FIRST user lands (both call this;
// it self-no-ops after the first write). The launcher reads the raw config
// file for this flag to decide whether to auto-open the setup wizard, and
// the boot log's setup invitation keys off it too — one source of truth the
// SERVER owns; the wizard itself never touches the config. updateJsonAtomic
// so a racing settings save can't resurrect a pre-write document. The
// in-memory mirror keeps this boot's invitation logic coherent without a
// reboot; no reboot is requested — nothing running consumes the flag live.
export async function markSetupComplete() {
  if (config.program.setupComplete) { return; }
  config.program.setupComplete = true;
  await updateJsonAtomic(config.configFile, (current) => {
    current.setupComplete = true;
    return current;
  });
  winston.info('First-run setup marker written (setupComplete: true)');
}

// ── Directory / Library management (now in SQLite) ──────────────────────────

export async function addDirectory(directory, vpath, autoAccess, isAudioBooks, followSymlinks, mstream) {
  const stat = await fs.stat(directory);
  if (!stat.isDirectory()) { throw new Error(`${directory} is not a directory`); }

  // A name collision is the caller's request, not a crash. A WebError is
  // answered with its status + message (and logged as a warn-level
  // rejection); the plain Error this used to be surfaced as an unhandled
  // 500 "Server Error" with the reason only in the server log. Same for
  // the two unknown-library throws below (404).
  const existing = db.getLibraryByName(vpath);
  if (existing) { throw new WebError(`'${vpath}' already exists`, 409); }

  const d = db.getDB();
  const type = isAudioBooks ? 'audio-books' : 'music';
  // follow_symlinks is set explicitly (0 or 1, never omitted) rather
  // than relying on the column default: dev hosts that ran an earlier
  // V21 variant (nullable column, no DEFAULT) would otherwise get NULL
  // on new INSERTs. Reader code in task-queue.js is null-safe (`=== 1`)
  // but we'd rather not leave dangling NULLs in the table. Taking the
  // flag at creation (not via a follow-up edit) matters because the
  // caller queues the first scan immediately after this returns.
  const result = d.prepare(
    'INSERT INTO libraries (name, root_path, type, follow_symlinks) VALUES (?, ?, ?, ?)'
  ).run(vpath, directory, type, followSymlinks === true ? 1 : 0);
  const libraryId = Number(result.lastInsertRowid);

  if (autoAccess === true) {
    const users = db.getAllUsers();
    const insertUL = d.prepare('INSERT OR IGNORE INTO user_libraries (user_id, library_id) VALUES (?, ?)');
    for (const user of users) {
      insertUL.run(user.id, libraryId);
    }
  }

  db.invalidateCache();
  await markSetupComplete();

  // Add to express routing
  mstream.use(`/media/${vpath}/`, express.static(directory));

  // Kick off a torrent-client vpath-access probe for the new library
  // in the background. Awaiting would make addDirectory block on a
  // daemon round-trip (potentially 30s+ if the daemon is slow or
  // unreachable), and a daemon-down case must not fail the library-
  // add — those are independent features. The sweep itself is a
  // no-op when no torrent client is active, so this is safe to call
  // unconditionally. We pull the library row back from the cache
  // because the sweep wants a hydrated lib object, not the raw inputs.
  const newLib = db.getLibraryByName(vpath);
  if (newLib) {
    sweepVpathsForActiveClient([newLib]).catch(err => {
      // Sweep already swallows per-vpath errors into the cache row's
      // verification reason. Any throw that reaches here is an
      // unexpected programming error in the sweep itself — log but
      // don't surface to the admin, who already got their 200.
      winston.warn(`[torrent] background vpath probe failed for '${vpath}': ${err.message}`);
    });
  }
}

/**
 * Set the per-library followSymlinks flag.
 *
 *   followSymlinks === true   → scanner follows symlinks in this library
 *   followSymlinks === false  → scanner skips symlink entries (default)
 *
 * Takes effect on the next scan of this library. Does NOT trigger
 * a rescan on its own — the operator should click "Rescan" manually
 * if they want existing tracks re-evaluated under the new rule.
 * (Running an auto-rescan would be surprising for libraries that
 * don't actually contain any symlinks.)
 */
export async function setLibraryFollowSymlinks(vpath, followSymlinks) {
  const library = db.getLibraryByName(vpath);
  if (!library) { throw new WebError(`'${vpath}' not found`, 404); }
  db.getDB().prepare(
    'UPDATE libraries SET follow_symlinks = ? WHERE id = ?'
  ).run(followSymlinks ? 1 : 0, library.id);
  db.invalidateCache();
}

// Delete a library's rows: tracks first in bounded chunks, then the
// libraries row. The single cascading DELETE used to remove 20k+ track
// rows (each firing the FTS5 sync triggers) in ONE statement — 5.7 s of
// synchronous main-thread work holding the writer lock past other
// writers' 5 s busy_timeout (2026-07 audit H2). Chunking bounds each lock
// hold AND each event-loop block to one chunk; the yield between chunks
// lets queued handlers (and other writers) interleave. Total work is
// unchanged — the FTS triggers still fire per row.
//
// Mid-delete visibility: a browser hitting this library sees it shrink
// for a few seconds instead of vanishing atomically. Acceptable for an
// admin-initiated delete that reboots the server at the end anyway; a
// crash mid-way leaves a partial library the re-run (or next scan)
// handles like any other library.
//
// Exported separately from removeDirectory (which also cancels backups
// and reboots the server) so the delete mechanics are testable on a bare
// DB.
export async function deleteLibraryRows(d, libraryId) {
  const deleteChunk = d.prepare(
    'DELETE FROM tracks WHERE id IN (SELECT id FROM tracks WHERE library_id = ? LIMIT 500)');
  for (;;) {
    const { changes } = deleteChunk.run(libraryId);
    if (changes === 0) { break; }
    await new Promise((resolve) => setImmediate(resolve));
  }
  // The plug-in download records key on the library NAME (plugin_downloads,
  // V75), not the id, so they would outlive the library and match a library
  // re-added under the same name at another root — where "Remove" would
  // reach a stranger's file. They go to history with the library.
  const lib = d.prepare('SELECT name FROM libraries WHERE id = ?').get(libraryId);
  if (lib) {
    d.prepare('UPDATE plugin_downloads SET removed_at = ?, removed_by = NULL WHERE vpath = ? AND removed_at IS NULL')
      .run(Date.now(), lib.name);
  }
  // CASCADE handles what's left: user_libraries, backup_destinations +
  // their backup_history.
  d.prepare('DELETE FROM libraries WHERE id = ?').run(libraryId);
}

export async function removeDirectory(vpath) {
  const library = db.getLibraryByName(vpath);
  if (!library) { throw new WebError(`'${vpath}' not found`, 404); }

  // Cancel this library's backups BEFORE the cascade below destroys
  // their backup_destinations rows. Without this, an in-flight backup
  // worker became a phantom: it kept mirroring for hours, held the
  // strictly-serial queue slot (blocking the rescan an admin typically
  // runs right after re-adding a library), and was fully invisible —
  // the status endpoint reports idle once the destination row is gone
  // and the worker's history updates land on a cascade-deleted row.
  // Same failure mode the destination-DELETE route guards against;
  // this is the second path to it.
  try {
    for (const dest of db.getBackupDestinationsByLibrary(library.id, { enabledOnly: false })) {
      const killed = dbQueue.cancelBackupsForDestination(dest.id);
      if (killed) {
        winston.info(`Backup: library '${vpath}' deleted with a run in flight for destination #${dest.id} — worker killed`);
      }
    }
  } catch (err) {
    winston.error(`Backup: failed to cancel backups for deleted library '${vpath}'`, { stack: err });
  }

  const d = db.getDB();
  await deleteLibraryRows(d, library.id);

  // Clean up orphan albums / artists / genres left over after the
  // tracks cascade. Chunked + commits per chunk so the multi-second
  // 4-way NOT IN on artists doesn't bust busy_timeout for concurrent
  // API writes — see src/db/orphan-cleanup.js for the design notes.
  // Worse here than in the scanner because this runs INSIDE the main
  // Node process — a multi-second sync DELETE would block every other
  // request handler too.
  cleanupOrphans(d);

  // Drop the per-(client, vpath) path-mapping cache rows so an admin
  // who deleted this library because its mapping was wrong doesn't
  // see stale rows for it after a re-add. The cache table has no FK
  // to libraries (vpath_name is matched by string), so the cascade
  // wouldn't catch this on its own.
  //
  // Done after the cascade so a failure here doesn't strand a
  // partially-deleted library; the worst case is leftover cache rows
  // that get overwritten on next probe of a same-named re-added vpath.
  try { vpathAccessCache.deleteByVpath(vpath); }
  catch (_err) { /* cache is advisory; never block library delete on it */ }

  // Drop managed_torrents rows tied to this vpath. Same TEXT-not-FK
  // story as the access cache — the rows would otherwise stick
  // around with a dangling vpath name and the admin list would
  // demote them to "external" badges on the next refresh.
  try {
    const dropped = managedTorrents.deleteByVpath(vpath);
    if (dropped > 0) {
      winston.info(`[admin] removeDirectory '${vpath}': dropped ${dropped} managed_torrents row(s) (daemon-side torrents untouched)`);
    }
  } catch (err) {
    winston.warn(`[admin] removeDirectory '${vpath}': managed_torrents cleanup failed: ${err.message}`);
  }

  db.invalidateCache();

  // Reboot to remove the static route
  mStreamServer.reboot();
}

// ── User management (now in SQLite) ─────────────────────────────────────────

export async function addUser(username, password, admin, vpaths, allowMkdir, allowUpload, allowServerAudio = false) {
  const existing = db.getUserByUsername(username);
  // A name collision is the caller's request, not a crash: 409, like the
  // library-name collision in addDirectory. The six `does not exist` guards
  // below are 404 for the same reason; as plain Errors all of them surfaced
  // as an unhandled 500 "Server Error" with the reason only in the log.
  if (existing) { throw new WebError(`'${username}' already exists`, 409); }

  const hash = await auth.hashPassword(password);
  const d = db.getDB();

  const result = d.prepare(
    `INSERT INTO users (username, password, salt, is_admin, allow_upload, allow_mkdir, allow_server_audio)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(username, hash.hashPassword, hash.salt, admin ? 1 : 0, allowUpload ? 1 : 0, allowMkdir ? 1 : 0, allowServerAudio ? 1 : 0);

  const userId = Number(result.lastInsertRowid);

  // Link vpaths
  if (vpaths && vpaths.length > 0) {
    const insertUL = d.prepare('INSERT OR IGNORE INTO user_libraries (user_id, library_id) VALUES (?, ?)');
    for (const vpathName of vpaths) {
      const lib = db.getLibraryByName(vpathName);
      if (lib) { insertUL.run(userId, lib.id); }
    }
  }

  db.invalidateCache();
  await markSetupComplete();
}

export async function deleteUser(username) {
  const user = db.getUserByUsername(username);
  if (!user) { throw new WebError(`'${username}' does not exist`, 404); }

  const d = db.getDB();
  // The account's discovery plug-in jobs stop: a queued one now, a running
  // one at its next cancel poll (the plug-ins also check the account before
  // each song). Its rows stay, with user_id going NULL below.
  const { cancelAllForUser } = await import('../db/discovery-plugin-jobs.js');
  const stopped = cancelAllForUser(user.id);
  if (stopped > 0) { winston.info(`deleting user ${username}: cancelled ${stopped} live discovery job(s)`); }
  // CASCADE will delete user_metadata, playlists, playlist_tracks, user_libraries
  d.prepare('DELETE FROM users WHERE id = ?').run(user.id);

  db.invalidateCache();
}

export async function editUserPassword(username, password) {
  const user = db.getUserByUsername(username);
  if (!user) { throw new WebError(`'${username}' does not exist`, 404); }

  const hash = await auth.hashPassword(password);
  db.getDB().prepare(
    'UPDATE users SET password = ?, salt = ? WHERE id = ?'
  ).run(hash.hashPassword, hash.salt, user.id);

  db.invalidateCache();
}

export async function editUserVPaths(username, vpaths) {
  const user = db.getUserByUsername(username);
  if (!user) { throw new WebError(`'${username}' does not exist`, 404); }

  const d = db.getDB();
  // Clear existing and re-add
  d.prepare('DELETE FROM user_libraries WHERE user_id = ?').run(user.id);
  const insertUL = d.prepare('INSERT OR IGNORE INTO user_libraries (user_id, library_id) VALUES (?, ?)');
  for (const vpathName of vpaths) {
    const lib = db.getLibraryByName(vpathName);
    if (lib) { insertUL.run(user.id, lib.id); }
  }

  db.invalidateCache();
}

// allowFileModify left undefined keeps the user's stored value (NULL into
// the COALESCE below).
export async function editUserAccess(username, admin, allowMkdir, allowUpload, allowFileModify, allowServerAudio = false) {
  const user = db.getUserByUsername(username);
  if (!user) { throw new WebError(`'${username}' does not exist`, 404); }

  const fileModify = allowFileModify === undefined ? null : (allowFileModify ? 1 : 0);
  db.getDB().prepare(
    'UPDATE users SET is_admin = ?, allow_mkdir = ?, allow_upload = ?, allow_file_modify = COALESCE(?, allow_file_modify), allow_server_audio = ? WHERE id = ?'
  ).run(admin ? 1 : 0, allowMkdir ? 1 : 0, allowUpload ? 1 : 0, fileModify, allowServerAudio ? 1 : 0, user.id);

  db.invalidateCache();
}

// Set a user's stored Last.fm credentials — the V1 lastfm_user/lastfm_password
// columns that live directly on the users row. Same lookup-then-UPDATE shape as
// editUserPassword. Registering the creds with the in-process Scribble session
// map (warmScrobbleUser) is the route handler's job — that singleton lives in
// the api layer, so util/ stays out of it.
export async function setUserLastFM(username, lastfmUser, lastfmPassword) {
  const user = db.getUserByUsername(username);
  if (!user) { throw new WebError(`'${username}' does not exist`, 404); }

  db.getDB().prepare(
    'UPDATE users SET lastfm_user = ?, lastfm_password = ? WHERE id = ?'
  ).run(lastfmUser, lastfmPassword, user.id);

  db.invalidateCache();
}

// ── Config file settings (server-level, stay in JSON) ───────────────────────

export async function editPort(port) {
  if (config.program.port === port) { return; }
  const loadConfig = await loadFile(config.configFile);
  loadConfig.port = port;
  await saveFile(loadConfig, config.configFile);
  mStreamServer.reboot();
}

export async function editMaxRequestSize(maxRequestSize) {
  if (config.program.maxRequestSize === maxRequestSize) { return; }
  const loadConfig = await loadFile(config.configFile);
  loadConfig.maxRequestSize = maxRequestSize;
  await saveFile(loadConfig, config.configFile);
  mStreamServer.reboot();
}

// Cap on bulk-download (zip) size (size string, '0' = unlimited). The
// /api/v1/download/* routes read config.program.downloadSizeLimit fresh on
// each request, so no reboot — persist to config and mutate the in-memory
// value so the next download observes it.
export async function editDownloadSizeLimit(val) {
  if (config.program.downloadSizeLimit === val) { return; }
  const loadConfig = await loadFile(config.configFile);
  loadConfig.downloadSizeLimit = val;
  await saveFile(loadConfig, config.configFile);
  config.program.downloadSizeLimit = val;
}

// Flip one discovery plug-in on or off — live: the registry reads
// config.program on every call, so the next GET /api/v1/discovery/plugins
// (and the ping flag) already reflects it. The caller has validated `name`
// against the registry; this only persists. Other settings the plug-in
// keeps under the same key survive the write.
export async function editDiscoveryPlugin(name, enabled) {
  const loadConfig = await loadFile(config.configFile);
  loadConfig.discoveryPlugins = loadConfig.discoveryPlugins || {};
  loadConfig.discoveryPlugins[name] = { ...(loadConfig.discoveryPlugins[name] || {}), enabled };
  await saveFile(loadConfig, config.configFile);
  config.program.discoveryPlugins = config.program.discoveryPlugins || {};
  config.program.discoveryPlugins[name] = { ...(config.program.discoveryPlugins[name] || {}), enabled };
}

// A discovery plug-in's own settings (yt-dlp's binary, the iTunes storefront)
// — live: plug-ins read config.program per call. The caller has validated
// `settings` against the plug-in's config schema and stripped `enabled`
// (that is the switch above); only the keys it names are written.
export async function editDiscoveryPluginSettings(name, settings) {
  const loadConfig = await loadFile(config.configFile);
  loadConfig.discoveryPlugins = loadConfig.discoveryPlugins || {};
  loadConfig.discoveryPlugins[name] = { ...(loadConfig.discoveryPlugins[name] || {}), ...settings };
  await saveFile(loadConfig, config.configFile);
  config.program.discoveryPlugins = config.program.discoveryPlugins || {};
  config.program.discoveryPlugins[name] = { ...(config.program.discoveryPlugins[name] || {}), ...settings };
}

// Patch the discovery job runner's settings (gate, concurrency, retention)
// — live: the gate is read per request, the cap per runner tick, the clock
// per retention pass. The caller has Joi-validated `patch`; this persists
// only the keys it names.
export async function editDiscoveryJobs(patch) {
  const loadConfig = await loadFile(config.configFile);
  loadConfig.discoveryJobs = { ...(loadConfig.discoveryJobs || {}), ...patch };
  await saveFile(loadConfig, config.configFile);
  config.program.discoveryJobs = { ...(config.program.discoveryJobs || {}), ...patch };
}

// Per-user half of the discovery acquisition gate (V74 users.allow_discovery_jobs).
export async function editUserAllowDiscoveryJobs(username, allow) {
  const user = db.getUserByUsername(username);
  if (!user) { throw new WebError(`'${username}' does not exist`, 404); }
  db.getDB().prepare('UPDATE users SET allow_discovery_jobs = ? WHERE id = ?').run(allow ? 1 : 0, user.id);
  db.invalidateCache();
}

export async function editUpload(val) {
  const loadConfig = await loadFile(config.configFile);
  loadConfig.noUpload = val;
  await saveFile(loadConfig, config.configFile);
  config.program.noUpload = val;
}

export async function editMkdir(val) {
  const loadConfig = await loadFile(config.configFile);
  loadConfig.noMkdir = val;
  await saveFile(loadConfig, config.configFile);
  config.program.noMkdir = val;
}

export async function editFileModify(val) {
  const loadConfig = await loadFile(config.configFile);
  loadConfig.noFileModify = val;
  await saveFile(loadConfig, config.configFile);
  config.program.noFileModify = val;
}

export async function editAddress(val) {
  const loadConfig = await loadFile(config.configFile);
  loadConfig.address = val;
  await saveFile(loadConfig, config.configFile);
  mStreamServer.reboot();
}

// trustProxy is consumed once at boot (server.js sets Express' 'trust proxy'
// before any routes mount), so flipping it requires the soft reboot — just
// mutating config.program wouldn't affect the running app. No-op when the
// value is unchanged so a redundant POST doesn't bounce the server.
export async function editTrustProxy(val) {
  if (config.program.trustProxy === val) { return; }
  const loadConfig = await loadFile(config.configFile);
  loadConfig.trustProxy = val;
  await saveFile(loadConfig, config.configFile);
  mStreamServer.reboot();
}

export async function editSecret(val) {
  const loadConfig = await loadFile(config.configFile);
  loadConfig.secret = val;
  await saveFile(loadConfig, config.configFile);
  config.program.secret = val;
}

export async function editScanInterval(val) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.scanOptions) { loadConfig.scanOptions = {}; }
  loadConfig.scanOptions.scanInterval = val;
  await saveFile(loadConfig, config.configFile);
  config.program.scanOptions.scanInterval = val;
  dbQueue.resetScanInterval();
}

export async function editSkipImg(val) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.scanOptions) { loadConfig.scanOptions = {}; }
  loadConfig.scanOptions.skipImg = val;
  await saveFile(loadConfig, config.configFile);
  config.program.scanOptions.skipImg = val;
}

export async function editBootScanDelay(val) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.scanOptions) { loadConfig.scanOptions = {}; }
  loadConfig.scanOptions.bootScanDelay = val;
  await saveFile(loadConfig, config.configFile);
  config.program.scanOptions.bootScanDelay = val;
}

export async function editCompressImages(val) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.scanOptions) { loadConfig.scanOptions = {}; }
  loadConfig.scanOptions.compressImage = val;
  await saveFile(loadConfig, config.configFile);
  config.program.scanOptions.compressImage = val;
}

export async function editScanCommitInterval(val) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.scanOptions) { loadConfig.scanOptions = {}; }
  loadConfig.scanOptions.scanCommitInterval = val;
  await saveFile(loadConfig, config.configFile);
  config.program.scanOptions.scanCommitInterval = val;
}

export async function editScanThreads(val) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.scanOptions) { loadConfig.scanOptions = {}; }
  loadConfig.scanOptions.scanThreads = val;
  await saveFile(loadConfig, config.configFile);
  config.program.scanOptions.scanThreads = val;
}

export async function editGenerateWaveforms(val) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.scanOptions) { loadConfig.scanOptions = {}; }
  loadConfig.scanOptions.generateWaveforms = val;
  await saveFile(loadConfig, config.configFile);
  config.program.scanOptions.generateWaveforms = val;
}

// essentia BPM + musical-key analysis toggle. Mirrors the
// generateWaveforms pattern above: persist to config.json on disk
// so the new value survives restart, then mutate config.program
// in-memory so the post-scan audio-analysis pass (gated on this flag
// in task-queue.js) and its run-time re-check pick up the change
// without waiting for a process restart. The api route enqueues an
// immediate pass when this flips on.
export async function editAnalyzeBpm(val) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.scanOptions) { loadConfig.scanOptions = {}; }
  loadConfig.scanOptions.analyzeBpm = val;
  await saveFile(loadConfig, config.configFile);
  config.program.scanOptions.analyzeBpm = val;
}

// Dot-entry ignore toggles (scanOptions.ignoreDotFiles/ignoreDotFolders,
// default false). Same live pattern: task-queue reads config.program
// when it builds each scan's jsonLoad, so a flip takes effect on the
// next scan with no reboot — and the sweep's convergence rule then
// removes (or a rescan re-adds) the affected rows.
export async function editIgnoreDotFiles(val) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.scanOptions) { loadConfig.scanOptions = {}; }
  loadConfig.scanOptions.ignoreDotFiles = val;
  await saveFile(loadConfig, config.configFile);
  config.program.scanOptions.ignoreDotFiles = val;
}

export async function editIgnoreDotFolders(val) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.scanOptions) { loadConfig.scanOptions = {}; }
  loadConfig.scanOptions.ignoreDotFolders = val;
  await saveFile(loadConfig, config.configFile);
  config.program.scanOptions.ignoreDotFolders = val;
}

// V73: artist names never delimiter-split (scanOptions.artistSplitExceptions).
// Same live pattern — task-queue reads config.program when it builds each
// scan's jsonLoad, so the next scan honours the new list.
export async function editArtistSplitExceptions(list) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.scanOptions) { loadConfig.scanOptions = {}; }
  loadConfig.scanOptions.artistSplitExceptions = list;
  await saveFile(loadConfig, config.configFile);
  config.program.scanOptions.artistSplitExceptions = list;
}

// Filesystem-watcher toggle. Persist + in-memory like the others; the
// API route starts/stops the watchers through dbQueue so the flip is
// live (no reboot). watcherWait stays config-file-only for now and is
// read when the watchers (re)start.
export async function editWatcherEnabled(val) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.scanOptions) { loadConfig.scanOptions = {}; }
  loadConfig.scanOptions.watcherEnabled = val;
  await saveFile(loadConfig, config.configFile);
  config.program.scanOptions.watcherEnabled = val;
}

// Tracks analysed per essentia pass. Same live-update pattern as
// editAutoAlbumArtPerRun — the worker reads it fresh when task-queue builds
// the pass's jsonLoad, so a change takes effect on the next pass with no reboot.
export async function editAnalyzeBpmPerRun(val) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.scanOptions) { loadConfig.scanOptions = {}; }
  loadConfig.scanOptions.analyzeBpmPerRun = val;
  await saveFile(loadConfig, config.configFile);
  config.program.scanOptions.analyzeBpmPerRun = val;
}

// BPM estimation method ('multifeature' | 'degara') for the analysis pass.
// Same live-update pattern as editAnalyzeBpmPerRun — task-queue reads it when
// it builds the pass's jsonLoad, so it applies on the next pass, no reboot.
export async function editAnalyzeBpmMethod(val) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.scanOptions) { loadConfig.scanOptions = {}; }
  loadConfig.scanOptions.analyzeBpmMethod = val;
  await saveFile(loadConfig, config.configFile);
  config.program.scanOptions.analyzeBpmMethod = val;
}

// Mid-track analysis window in seconds (0 = whole file) for the analysis
// pass. Same live-update pattern as editAnalyzeBpmPerRun.
export async function editAnalyzeBpmWindowSec(val) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.scanOptions) { loadConfig.scanOptions = {}; }
  loadConfig.scanOptions.analyzeBpmWindowSec = val;
  await saveFile(loadConfig, config.configFile);
  config.program.scanOptions.analyzeBpmWindowSec = val;
}

// Toggle the AcoustID identification pass (fingerprint → MusicBrainz
// recording MBID for tag-less tracks). Same live-update pattern as
// editAnalyzeBpm; the api route enqueues an immediate pass when this
// flips on.
export async function editAnalyzeAcoustid(val) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.scanOptions) { loadConfig.scanOptions = {}; }
  loadConfig.scanOptions.analyzeAcoustid = val;
  await saveFile(loadConfig, config.configFile);
  config.program.scanOptions.analyzeAcoustid = val;
}

// Tracks identified per AcoustID pass — live like editAnalyzeBpmPerRun.
export async function editAcoustidPerRun(val) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.scanOptions) { loadConfig.scanOptions = {}; }
  loadConfig.scanOptions.acoustidPerRun = val;
  await saveFile(loadConfig, config.configFile);
  config.program.scanOptions.acoustidPerRun = val;
}

// Music-discovery data collection toggle (the separate discovery.db —
// src/db/discovery-db.js). Same live-update pattern as editAnalyzeBpm:
// persist to config.json, then mutate config.program in-memory so no reboot
// is needed. The api route initializes the discovery DB when this flips on;
// flipping it off stops future collection but keeps the existing data
// (deleting {dbDirectory}/discovery.db is the operator's explicit purge).
export async function editCollectDiscoveryData(val) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.scanOptions) { loadConfig.scanOptions = {}; }
  loadConfig.scanOptions.collectDiscoveryData = val;
  await saveFile(loadConfig, config.configFile);
  config.program.scanOptions.collectDiscoveryData = val;
}

// Tracks embedded per discovery pass. Same live-update pattern as
// editAnalyzeBpmPerRun — task-queue reads it fresh when it builds the
// pass's jsonLoad, so a change takes effect on the next pass, no reboot.
export async function editDiscoveryPerRun(val) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.scanOptions) { loadConfig.scanOptions = {}; }
  loadConfig.scanOptions.discoveryPerRun = val;
  await saveFile(loadConfig, config.configFile);
  config.program.scanOptions.discoveryPerRun = val;
}

// Which embedding engine the discovery pass runs (a key into the registry
// in src/db/discovery-features-lib.js — the route Joi-validates against
// it). Live: the next pass picks it up and starts re-embedding rows pinned
// to the previous model, migrating the dataset in place.
export async function editDiscoveryModel(val) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.scanOptions) { loadConfig.scanOptions = {}; }
  loadConfig.scanOptions.discoveryModel = val;
  await saveFile(loadConfig, config.configFile);
  config.program.scanOptions.discoveryModel = val;
}

// The blurb our signed catalog announcements carry (discoveryP2p
// .serverDescription). Live: the api route re-announces after saving, so
// peers hear the new text within one gossip hop instead of on next reboot.
export async function editDiscoveryServerDescription(val) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.discoveryP2p) { loadConfig.discoveryP2p = {}; }
  loadConfig.discoveryP2p.serverDescription = val;
  await saveFile(loadConfig, config.configFile);
  config.program.discoveryP2p.serverDescription = val;
}

// The display name in our signed catalog announcements. Same live +
// re-announce contract as the description above.
export async function editDiscoveryServerName(val) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.discoveryP2p) { loadConfig.discoveryP2p = {}; }
  loadConfig.discoveryP2p.serverName = val;
  await saveFile(loadConfig, config.configFile);
  config.program.discoveryP2p.serverName = val;
}

// Cap (MB) on how much disk fetched peer snapshots may use. Live: the
// auto-fetch reconciler and the manual fetch route both read it fresh per
// fetch, so a change applies to the very next download. Lowering it below
// current usage blocks new fetches but evicts nothing — the operator
// removes snapshots explicitly from the Discovery page.
export async function editMaxPeerDbStorageMb(val) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.discoveryP2p) { loadConfig.discoveryP2p = {}; }
  loadConfig.discoveryP2p.maxPeerDbStorageMb = val;
  await saveFile(loadConfig, config.configFile);
  config.program.discoveryP2p.maxPeerDbStorageMb = val;
}

export async function editAutoFetchCount(val) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.discoveryP2p) { loadConfig.discoveryP2p = {}; }
  loadConfig.discoveryP2p.autoFetchCount = val;
  await saveFile(loadConfig, config.configFile);
  config.program.discoveryP2p.autoFetchCount = val;
}

export async function editRotationDays(val) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.discoveryP2p) { loadConfig.discoveryP2p = {}; }
  loadConfig.discoveryP2p.rotationDays = val;
  await saveFile(loadConfig, config.configFile);
  config.program.discoveryP2p.rotationDays = val;
}

// RSS ceiling (MB) for the sidecar memory watchdog (0 = watchdog off).
// Live: the mesh-health watch reads the config fresh every tick, so the
// next tick enforces the new ceiling — no restart, no stack bounce.
export async function editSidecarMaxRssMb(val) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.discoveryP2p) { loadConfig.discoveryP2p = {}; }
  loadConfig.discoveryP2p.sidecarMaxRssMb = val;
  await saveFile(loadConfig, config.configFile);
  config.program.discoveryP2p.sidecarMaxRssMb = val;
}

// Append a bootstrap peer (deduplicated) so a friend joined through the
// UI survives restarts — the join RPC itself is session-only.
export async function editAddBootstrapPeer(val) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.discoveryP2p) { loadConfig.discoveryP2p = {}; }
  const list = loadConfig.discoveryP2p.bootstrapPeers || [];
  if (!list.includes(val)) { list.push(val); }
  loadConfig.discoveryP2p.bootstrapPeers = list;
  await saveFile(loadConfig, config.configFile);
  config.program.discoveryP2p.bootstrapPeers = list;
}

// The abuse lever, runtime edition. Live everywhere it matters: record()
// checks the list per announcement, fetch/holds paths per call, and the
// hourly prune drops any lingering entry — no restart, no stack bounce.
export async function editAddBlockedPeer(val) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.discoveryP2p) { loadConfig.discoveryP2p = {}; }
  const list = loadConfig.discoveryP2p.blockedPeers || [];
  if (!list.includes(val)) { list.push(val); }
  loadConfig.discoveryP2p.blockedPeers = list;
  await saveFile(loadConfig, config.configFile);
  config.program.discoveryP2p.blockedPeers = list;
}

export async function editRemoveBlockedPeer(val) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.discoveryP2p) { loadConfig.discoveryP2p = {}; }
  const list = (loadConfig.discoveryP2p.blockedPeers || []).filter((p) => p !== val);
  loadConfig.discoveryP2p.blockedPeers = list;
  await saveFile(loadConfig, config.configFile);
  config.program.discoveryP2p.blockedPeers = list;
}

// Days a silent catalog peer is kept before the hourly prune pass forgets
// it (0 = keep forever). Live: pruneStalePeers reads the config fresh on
// every pass, so the next pass honors the new value — no restart.
export async function editPeerRetentionDays(val) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.discoveryP2p) { loadConfig.discoveryP2p = {}; }
  loadConfig.discoveryP2p.peerRetentionDays = val;
  await saveFile(loadConfig, config.configFile);
  config.program.discoveryP2p.peerRetentionDays = val;
}

// The p2p master switch. Persisting the flag is all this does — the api
// route owns starting/stopping the runtime stack (and rolls this back if
// the stack fails to come up), so the config file never claims a state the
// process didn't reach.
export async function editDiscoveryP2pEnabled(val) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.discoveryP2p) { loadConfig.discoveryP2p = {}; }
  loadConfig.discoveryP2p.enabled = val;
  await saveFile(loadConfig, config.configFile);
  config.program.discoveryP2p.enabled = val;
}

export async function editAutoAlbumArt(val) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.scanOptions) { loadConfig.scanOptions = {}; }
  loadConfig.scanOptions.autoAlbumArt = val;
  await saveFile(loadConfig, config.configFile);
  config.program.scanOptions.autoAlbumArt = val;
}

export async function editAutoAlbumArtMode(val) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.scanOptions) { loadConfig.scanOptions = {}; }
  loadConfig.scanOptions.autoAlbumArtMode = val;
  await saveFile(loadConfig, config.configFile);
  config.program.scanOptions.autoAlbumArtMode = val;
}

export async function editAutoAlbumArtWriteToFolder(val) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.scanOptions) { loadConfig.scanOptions = {}; }
  loadConfig.scanOptions.autoAlbumArtWriteToFolder = val;
  await saveFile(loadConfig, config.configFile);
  config.program.scanOptions.autoAlbumArtWriteToFolder = val;
}

export async function editAutoAlbumArtPerRun(val) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.scanOptions) { loadConfig.scanOptions = {}; }
  loadConfig.scanOptions.autoAlbumArtPerRun = val;
  await saveFile(loadConfig, config.configFile);
  config.program.scanOptions.autoAlbumArtPerRun = val;
}

export async function editAlbumArtWriteToFolder(val) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.scanOptions) { loadConfig.scanOptions = {}; }
  loadConfig.scanOptions.albumArtWriteToFolder = val;
  await saveFile(loadConfig, config.configFile);
  config.program.scanOptions.albumArtWriteToFolder = val;
}

export async function editAlbumArtWriteToFile(val) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.scanOptions) { loadConfig.scanOptions = {}; }
  loadConfig.scanOptions.albumArtWriteToFile = val;
  await saveFile(loadConfig, config.configFile);
  config.program.scanOptions.albumArtWriteToFile = val;
}

export async function editAlbumArtServices(val) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.scanOptions) { loadConfig.scanOptions = {}; }
  loadConfig.scanOptions.albumArtServices = val;
  await saveFile(loadConfig, config.configFile);
  config.program.scanOptions.albumArtServices = val;
}

// Lyrics backfill knobs live under config.lyrics (not scanOptions).
// Both are LIVE — the backfill worker reads them fresh per pass, so no
// reboot is needed.
// ── Listening-history settings (config.stats; live, no reboot) ──
// The retention sweep and the ingest's counted rule both read
// config.program.stats at run time, so a saved value applies to the next
// sweep / the next batch of plays without a restart.
export async function editStatsRetention(retentionMonths) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.stats) { loadConfig.stats = {}; }
  loadConfig.stats.retentionMonths = retentionMonths;
  await saveFile(loadConfig, config.configFile);
  if (!config.program.stats) { config.program.stats = {}; }
  config.program.stats.retentionMonths = retentionMonths;
}

export async function editStatsThresholds({ playThresholdMs, playThresholdFraction }) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.stats) { loadConfig.stats = {}; }
  loadConfig.stats.playThresholdMs = playThresholdMs;
  loadConfig.stats.playThresholdFraction = playThresholdFraction;
  await saveFile(loadConfig, config.configFile);
  if (!config.program.stats) { config.program.stats = {}; }
  config.program.stats.playThresholdMs = playThresholdMs;
  config.program.stats.playThresholdFraction = playThresholdFraction;
}

export async function editLyricsBackfill(val) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.lyrics) { loadConfig.lyrics = {}; }
  loadConfig.lyrics.backfill = val;
  await saveFile(loadConfig, config.configFile);
  if (!config.program.lyrics) { config.program.lyrics = {}; }
  config.program.lyrics.backfill = val;
}

export async function editLyricsProviders(val) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.lyrics) { loadConfig.lyrics = {}; }
  loadConfig.lyrics.providers = val;
  await saveFile(loadConfig, config.configFile);
  if (!config.program.lyrics) { config.program.lyrics = {}; }
  config.program.lyrics.providers = val;
}

export async function editLyricsWriteSidecar(val) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.lyrics) { loadConfig.lyrics = {}; }
  loadConfig.lyrics.writeSidecar = val;
  await saveFile(loadConfig, config.configFile);
  if (!config.program.lyrics) { config.program.lyrics = {}; }
  config.program.lyrics.writeSidecar = val;
}

export async function editWriteLogs(val) {
  const loadConfig = await loadFile(config.configFile);
  loadConfig.writeLogs = val;
  await saveFile(loadConfig, config.configFile);
  config.program.writeLogs = val;
  if (val === false) { logger.reset(); }
  else { logger.addFileLogger(config.program.storage.logsDirectory); }
}

// Resize the in-memory live-log ring buffer that backs the admin panel's
// live-log viewer. Persisted to config.json so it survives restart, then
// applied to the running logger immediately — no reboot needed (the buffer
// keeps its most recent entries that still fit under the new capacity).
export async function editLogBufferSize(val) {
  const loadConfig = await loadFile(config.configFile);
  loadConfig.logBufferSize = val;
  await saveFile(loadConfig, config.configFile);
  config.program.logBufferSize = val;
  logger.setBufferCapacity(val);
}

export async function editDefaultCodec(val) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.transcode) { loadConfig.transcode = {}; }
  loadConfig.transcode.defaultCodec = val;
  await saveFile(loadConfig, config.configFile);
  config.program.transcode.defaultCodec = val;
}

export async function editDefaultBitrate(val) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.transcode) { loadConfig.transcode = {}; }
  loadConfig.transcode.defaultBitrate = val;
  await saveFile(loadConfig, config.configFile);
  config.program.transcode.defaultBitrate = val;
}

// Toggle weekly auto-update of the managed ffmpeg build. Persisted to the
// config file and reflected in the running config immediately — the bootstrap
// reads config.program.transcode.autoUpdate at each check, so no reboot needed.
export async function editAutoUpdate(val) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.transcode) { loadConfig.transcode = {}; }
  loadConfig.transcode.autoUpdate = val;
  await saveFile(loadConfig, config.configFile);
  config.program.transcode.autoUpdate = val;
}

// Point transcode.ffmpegDirectory somewhere else (the admin panel's FFmpeg
// Directory). Live, no soft reboot: persisted, then ffmpeg is resolved again
// from the new directory (transcode.reinit). Resolves { changed } once the
// change is in place; the resolution goes on in the background, since a
// directory with no ffmpeg in it means a download that can take minutes (the
// panel follows it through GET /api/v1/admin/transcode).
//
// Changes run one at a time, each deciding "unchanged" against the one before
// it. Run side by side, a change back to the current directory could look
// unchanged while another change was still saving, and answer `changed:
// false` for a directory that was then replaced. `dir` has been checked by
// the caller: an absolute path to a directory that exists.
//
// The same directory spelled differently (case on Windows, a symlink) is no
// change (dirIdentity). The default directory is stored as no setting at all,
// so the config keeps following dataRoot if that ever moves (a relocated
// portable install).
let ffmpegDirectoryChange = Promise.resolve();

export function editFfmpegDirectory(dir) {
  const run = ffmpegDirectoryChange.then(async () => {
    const previous = config.program.transcode.ffmpegDirectory;
    if (previous && dirIdentity(previous) === dirIdentity(dir)) { return { changed: false }; }
    const isDefault = dirIdentity(dir) === dirIdentity(defaultFfmpegDir());
    const next = isDefault ? defaultFfmpegDir() : dir;
    const loadConfig = await loadFile(config.configFile);
    if (isDefault) {
      if (loadConfig.transcode) { delete loadConfig.transcode.ffmpegDirectory; }
    } else {
      if (!loadConfig.transcode) { loadConfig.transcode = {}; }
      loadConfig.transcode.ffmpegDirectory = dir;
    }
    await saveFile(loadConfig, config.configFile);
    config.program.transcode.ffmpegDirectory = next;
    winston.info(`[admin] transcode.ffmpegDirectory changed from ${previous} to ${next}${isDefault ? ' (the default)' : ''}: resolving ffmpeg again`);
    transcode.reinit().catch((err) => {
      winston.error(`[admin] ffmpeg could not be resolved from ${next}`, { stack: err });
    });
    return { changed: true };
  });
  ffmpegDirectoryChange = run.catch(() => {});
  return run;
}

// Release auto-update settings (util/update-check.js). Same live-effect
// contract as editAutoUpdate above: the checker reads config.program.updates
// at each firing, so no reboot is needed. Written through updateJsonAtomic —
// the read and the write are ONE serialized step, so a settings POST racing
// any other config save can't resurrect the document it read before that
// save landed (the plain load-then-save shape loses that race).
async function editUpdatesField(field, val) {
  await updateJsonAtomic(config.configFile, (doc) => {
    // updateJsonAtomic hands us null for ANY read failure — absent file,
    // but also a transiently locked or momentarily unparsable one. The
    // config file always exists on a booted server, so null here means
    // "could not read it": throwing 500s the settings POST and leaves the
    // file intact, instead of replacing the operator's whole config with
    // just an updates block.
    if (doc === null) { throw new Error('config file unreadable - not overwriting it'); }
    if (!doc.updates) { doc.updates = {}; }
    doc.updates[field] = val;
    return doc;
  });
  config.program.updates[field] = val;
}

export function editUpdatesCheck(val) { return editUpdatesField('check', val); }
export function editUpdatesMode(val) { return editUpdatesField('mode', val); }
export function editUpdatesSkipVersion(val) { return editUpdatesField('skipVersion', val); }

// Set the SQLite synchronous mode for the main DB connection (FULL | NORMAL).
// Persisted to config and applied to the live connection immediately —
// PRAGMA synchronous is per-connection and takes effect on the next
// transaction, so no reboot is needed.
export async function editDbSynchronous(val) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.db) { loadConfig.db = {}; }
  loadConfig.db.synchronous = val;
  await saveFile(loadConfig, config.configFile);
  config.program.db.synchronous = val;
  db.setSynchronous(val);
}

// Set the SQLite page-cache size (MB) for the main DB connection. Persisted to
// config and applied to the live connection immediately — PRAGMA cache_size is
// per-connection and governs subsequent queries, so no reboot is needed.
export async function editDbCacheSize(mb) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.db) { loadConfig.db = {}; }
  loadConfig.db.cacheSizeMb = mb;
  await saveFile(loadConfig, config.configFile);
  config.program.db.cacheSizeMb = mb;
  db.setCacheSize(mb);
}

// Set the HTTP response-compression mode (none | gzip | brotli). Persisted to
// config; no reboot needed because the compression middleware reads
// config.program.compression.mode fresh on every request, so the change takes
// effect on the next response.
export async function editCompression(mode) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.compression) { loadConfig.compression = {}; }
  loadConfig.compression.mode = mode;
  await saveFile(loadConfig, config.configFile);
  if (!config.program.compression) { config.program.compression = {}; }
  config.program.compression.mode = mode;
}

// Persist the admin-access security setting (mode + optional whitelist).
// Mirrors the other live-read editX helpers: write to config.json, then
// mutate config.program in-memory so the gate (util/admin-network.js) and
// the lockAdmin-derived guards observe the change on the next request — no
// reboot, all four modes are live middleware reads. We also re-derive the
// legacy lockAdmin flag (mode==='none') here so the historical readers stay
// in sync, and invalidate the network module's cached BlockList so a new
// whitelist takes effect immediately.
//
// `whitelist` is optional: when omitted we leave the persisted/in-memory
// whitelist untouched (a mode-only change shouldn't wipe a configured list).
export async function editAdminAccess({ mode, whitelist }) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.adminAccess) { loadConfig.adminAccess = {}; }
  loadConfig.adminAccess.mode = mode;
  if (whitelist !== undefined) { loadConfig.adminAccess.whitelist = whitelist; }
  // Keep the persisted legacy flag consistent with the mode so the on-disk
  // config never shows a contradictory lockAdmin alongside adminAccess.mode
  // (the in-memory derive below is what actually drives behavior).
  loadConfig.lockAdmin = (mode === 'none');
  await saveFile(loadConfig, config.configFile);

  if (!config.program.adminAccess) { config.program.adminAccess = {}; }
  config.program.adminAccess.mode = mode;
  if (whitelist !== undefined) { config.program.adminAccess.whitelist = whitelist; }
  // Keep the derived legacy flag in lockstep — every reader of lockAdmin
  // (auth.js, server.js, admin.js) depends on this.
  config.program.lockAdmin = (mode === 'none');
  // The whitelist BlockList is cached in admin-network.js; rebuild it.
  invalidateWhitelistCache();
}

export async function editDlnaBrowse(browse) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.dlna) { loadConfig.dlna = {}; }
  loadConfig.dlna.browse = browse;
  await saveFile(loadConfig, config.configFile);
  config.program.dlna.browse = browse;
}

// DLNA friendly name. It's read live by the device-description XML
// (src/api/dlna.js) and the root-container title, so no reboot is needed —
// but renderers cache the description from discovery time, so when DLNA is
// active we re-announce (SSDP byebye + alive under the SAME uuid) to nudge
// them into re-fetching it. No SSDP socket runs when mode === 'disabled', so
// we just persist in that case.
export async function editDlnaName(name) {
  if (config.program.dlna.name === name) { return; }
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.dlna) { loadConfig.dlna = {}; }
  loadConfig.dlna.name = name;
  await saveFile(loadConfig, config.configFile);
  config.program.dlna.name = name;
  if (config.program.dlna.mode !== 'disabled') {
    dlnaSsdp.stop();
    dlnaSsdp.start();
  }
}

// DLNA device UUID — the identity every renderer keys its device list on.
// Changing it while DLNA is active needs care: the byebye for the OLD uuid
// must go out BEFORE we overwrite it, or renderers keep the stale device
// until its cache expires and the new uuid shows up as a duplicate.
// ssdp.stop() snapshots the current uuid synchronously when it builds the
// byebye batch, so stop() → mutate → start() sends byebye(old)+alive(new).
export async function editDlnaUuid(uuid) {
  if (config.program.dlna.uuid === uuid) { return; }
  const active = config.program.dlna.mode !== 'disabled';
  if (active) { dlnaSsdp.stop(); } // byebye under the OLD uuid
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.dlna) { loadConfig.dlna = {}; }
  loadConfig.dlna.uuid = uuid;
  await saveFile(loadConfig, config.configFile);
  config.program.dlna.uuid = uuid;
  if (active) { dlnaSsdp.start(); } // alive under the NEW uuid
}

export async function enableDlna(mode, port) {
  const effectivePort = port !== undefined ? port : config.program.dlna.port;
  if (mode === config.program.dlna.mode && effectivePort === config.program.dlna.port) { return; }

  const prevMode = config.program.dlna.mode;

  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.dlna) { loadConfig.dlna = {}; }
  loadConfig.dlna.mode = mode;
  if (port !== undefined) { loadConfig.dlna.port = port; }
  await saveFile(loadConfig, config.configFile);
  config.program.dlna.mode = mode;
  if (port !== undefined) { config.program.dlna.port = port; }

  // same-port registers routes on the main Express app, which requires a full
  // reboot — Express doesn't support adding/removing middleware dynamically.
  if (mode === 'same-port' || prevMode === 'same-port') {
    mStreamServer.reboot();
    return;
  }

  // disabled ↔ separate-port: just manage SSDP and the separate server directly
  dlnaSsdp.stop();
  dlnaServer.stop();
  if (mode !== 'disabled') { dlnaSsdp.start(); }
  if (mode === 'separate-port') { dlnaServer.start(); }
}

export async function removeSSL() {
  const loadConfig = await loadFile(config.configFile);
  delete loadConfig.ssl;
  await saveFile(loadConfig, config.configFile);
  delete config.program.ssl;
  mStreamServer.reboot();
}

function testSSL(jsonLoad) {
  return new Promise((resolve, reject) => {
    const worker = launchWorker('ssl-test', path.join(__dirname, './ssl-test.js'), JSON.stringify(jsonLoad));
    // A spawn that fails asynchronously (EMFILE/ENOMEM/exec policy) emits
    // 'error' and never 'close'. Unhandled, that's an EventEmitter throw
    // that takes the whole server down — and this promise would hang
    // regardless. Every task-queue worker guards this; these sites didn't.
    worker.on('error', (err) => {
      winston.error(`SSL test worker failed to start: ${err.message}`);
      reject('SSL Failure');
    });
    worker.on('close', (code) => {
      if (code !== 0) { return reject('SSL Failure'); }
      resolve();
    });
  });
}

export async function setSSL(cert, key) {
  const sslObj = { key, cert };
  await testSSL(sslObj);
  const loadConfig = await loadFile(config.configFile);
  loadConfig.ssl = sslObj;
  await saveFile(loadConfig, config.configFile);
  config.program.ssl = sslObj;
  mStreamServer.reboot();
}

export async function editAutoBootServerAudio(val) {
  const loadConfig = await loadFile(config.configFile);
  loadConfig.autoBootServerAudio = val;
  await saveFile(loadConfig, config.configFile);
  config.program.autoBootServerAudio = val;
}

export async function editRustPlayerPort(val) {
  const loadConfig = await loadFile(config.configFile);
  loadConfig.rustPlayerPort = val;
  await saveFile(loadConfig, config.configFile);
  config.program.rustPlayerPort = val;
}

// ── Torrent (UX-layer settings; no daemon connection yet) ───────────────────
// `client` is the active backend identifier; v1 supports 'disabled' and
// 'transmission'. `enabledFor` is the access policy: 'all' or 'whitelist'.
// Both are persisted to the config file and reflected immediately in
// config.program so the next request observes the new value without a
// reboot.

export async function editTorrentClient(val) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.torrent) { loadConfig.torrent = {}; }
  loadConfig.torrent.client = val;
  await saveFile(loadConfig, config.configFile);
  config.program.torrent.client = val;
}

export async function editTorrentEnabledFor(val) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.torrent) { loadConfig.torrent = {}; }
  loadConfig.torrent.enabledFor = val;
  await saveFile(loadConfig, config.configFile);
  config.program.torrent.enabledFor = val;
}

// Persist Transmission RPC credentials. Pass a falsy or empty-host
// object to clear them ("disconnect" semantics — the next status probe
// will return `configured: false`).
//
// We rewrite the whole `transmission` subobject rather than merging:
// "Connect" is an atomic operation that supplies host, port, username,
// password, etc. all together, and merging would silently leak a
// previous run's stale field if the admin shrinks the form.
export async function editTorrentTransmission(creds) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.torrent) { loadConfig.torrent = {}; }

  if (!creds || !creds.host) {
    // Clear path. Match the in-memory shape to the on-disk one so
    // subsequent reads observe the cleared state.
    loadConfig.torrent.transmission = {
      host:     '',
      port:     9091,
      username: '',
      password: '',
      rpcPath:  '/transmission/rpc',
      useHttps: false,
    };
  } else {
    loadConfig.torrent.transmission = {
      host:     creds.host,
      port:     creds.port,
      username: creds.username || '',
      password: creds.password || '',
      rpcPath:  creds.rpcPath  || '/transmission/rpc',
      useHttps: !!creds.useHttps,
    };
  }
  await saveFile(loadConfig, config.configFile);
  config.program.torrent.transmission = { ...loadConfig.torrent.transmission };
}

// Deluge counterpart. Same atomic-write semantics. Like qBittorrent,
// Deluge's creds shape is a strict subset of Transmission's: there's
// no rpcPath and no separate username (password is the only auth).
export async function editTorrentDeluge(creds) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.torrent) { loadConfig.torrent = {}; }

  if (!creds || !creds.host) {
    loadConfig.torrent.deluge = {
      host:     '',
      port:     8112,
      password: '',
      useHttps: false,
    };
  } else {
    loadConfig.torrent.deluge = {
      host:     creds.host,
      port:     creds.port,
      password: creds.password || '',
      useHttps: !!creds.useHttps,
    };
  }
  await saveFile(loadConfig, config.configFile);
  config.program.torrent.deluge = { ...loadConfig.torrent.deluge };
}

// qBittorrent counterpart. Same atomic-write semantics as
// editTorrentTransmission. Lives in its own helper rather than a
// generic "editTorrentClient(type, creds)" because the two clients'
// credential shapes diverge (no rpcPath on qBittorrent) and a typed
// surface catches "wrong client" mistakes at the call site.
export async function editTorrentQbittorrent(creds) {
  const loadConfig = await loadFile(config.configFile);
  if (!loadConfig.torrent) { loadConfig.torrent = {}; }

  if (!creds || !creds.host) {
    loadConfig.torrent.qbittorrent = {
      host:     '',
      port:     8080,
      username: '',
      password: '',
      useHttps: false,
    };
  } else {
    loadConfig.torrent.qbittorrent = {
      host:     creds.host,
      port:     creds.port,
      username: creds.username || '',
      password: creds.password || '',
      useHttps: !!creds.useHttps,
    };
  }
  await saveFile(loadConfig, config.configFile);
  config.program.torrent.qbittorrent = { ...loadConfig.torrent.qbittorrent };
}

// Per-user whitelist flag. Only consulted when
// config.program.torrent.enabledFor === 'whitelist'; in 'all' mode every
// authenticated user has access regardless. Default at row-creation is
// 0 (fail-closed) — see SCHEMA_V36.
export async function editUserAllowTorrent(username, allowTorrent) {
  const user = db.getUserByUsername(username);
  if (!user) { throw new WebError(`'${username}' does not exist`, 404); }

  db.getDB().prepare(
    'UPDATE users SET allow_torrent = ? WHERE id = ?'
  ).run(allowTorrent ? 1 : 0, user.id);

  db.invalidateCache();
}
