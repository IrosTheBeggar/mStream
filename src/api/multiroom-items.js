// From what a client names to what the playback engine plays
// (docs/multiroom-plan.md, section 4.3): a library path becomes a queue item.
//
// A client only ever knows library paths ("Music/Album/01 Song.flac": the
// library's name, then the path inside it). The engine never opens the
// database and is told nothing but what to play, so each track is resolved
// here, in the main server, before it is queued:
//
//   file         where it is on disk: for ffmpeg, and for nobody else. It
//                never leaves the engine again (src/multiroom/groups.js)
//   path         the library path, as every client sees it
//   title, artist, album, durationMs, art   from the scanned library, where
//                the track has been scanned; else the file's name and nothing
//   by           the account that queued it: its plays are counted for it
//
// What is asked for is checked the way every other route checks a library
// path: it has to be in a library the account may read, and to stay inside
// it. On top of that it has to be a kind of file this server plays, and to be
// there. A path that fails any of these is left out and named in the answer,
// with one of two reasons that give nothing away: a file in a library the
// account cannot read and one that does not exist are both "not-found".
//
// What an item holds is cut to what the queue takes (src/multiroom/queue.js):
// the queue refuses a request for one item that is not as it wants it, and
// one odd tag must not cost a client the whole album.

import path from 'node:path';
import fsPromises from 'node:fs/promises';
import winston from 'winston';
import * as config from '../state/config.js';
import WebError from '../util/web-error.js';
import { getVPathInfo } from '../util/vpath.js';
import { pullMetaDataBatch } from './db.js';
import { MAX_DURATION_MS, MAX_PATH_BYTES, MAX_TEXT_BYTES } from '../multiroom/queue.js';

// The most tracks one request may queue. A whole album, a long playlist; a
// bound on what one request makes this thread look up. A client with more
// sends them in several requests.
export const MAX_FILES = 1000;
const STAT_AT_ONCE = 16;

export const SKIPPED = Object.freeze({ notFound: 'not-found', unsupported: 'unsupported' });
// What the disk says of a file that is simply not there, or of a path no file can have (one that
// is too long, one with a NUL in it: Node refuses that one before the disk is asked).
const ABSENT = new Set(['ENOENT', 'ENOTDIR', 'ENAMETOOLONG', 'ERR_INVALID_ARG_VALUE']);

const defaultDeps = {
  vpathInfo: (file, user) => getVPathInfo(file, user),
  metadata: (paths, user) => pullMetaDataBatch(paths, user),
  stat: (file) => fsPromises.stat(file),
  supported: () => config.program.supportedAudioFiles || {},
};

const bytes = (text) => Buffer.byteLength(text, 'utf8');

/**
 * `value` as the queue takes a title or a name: plain text of at most `max`
 * bytes of UTF-8, cut between characters. A control character in a tag (a
 * line break, a tab, an escape) becomes a space: it is not text, nothing
 * shows it, and on its way to the engine each one is six bytes. Null for
 * what is not text, or is empty.
 */
function textOf(value, max = MAX_TEXT_BYTES) {
  if (typeof value !== 'string') { return null; }
  const plain = value.replace(/\p{Cc}+/gu, ' ').trim();
  if (plain === '') { return null; }
  if (bytes(plain) <= max) { return plain; }
  let out = '';
  let size = 0;
  for (const ch of plain) {
    size += bytes(ch);
    if (size > max) { break; }
    out += ch;
  }
  return out;
}

/** Run `work` over `list`, at most `atOnce` at a time; the results in the list's order. */
async function mapLimited(list, atOnce, work) {
  const out = new Array(list.length);
  let next = 0;
  const lane = async () => {
    while (next < list.length) {
      const i = next;
      next += 1;
      out[i] = await work(list[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(atOnce, list.length) }, lane));
  return out;
}

/**
 * Queue items for these library paths, in the order given.
 *   files   library paths, as a client sends them
 *   user    the account asking (`username`, and `vpaths`: the libraries it may read)
 * Resolves with
 *   items     one per path that can be played: what the engine's `queue.add` takes
 *   skipped   [{ file, reason }] for the rest, `file` as it was sent
 */
export async function resolveItems(files, user, overrides = {}) {
  const deps = { ...defaultDeps, ...overrides };
  const supported = deps.supported();
  const skipped = [];
  const found = [];
  // What went wrong that is not the request's doing: said once for the whole
  // request, with the first of them, however many paths it named.
  const troubles = [];
  for (const file of files) {
    let info;
    try {
      info = deps.vpathInfo(file, user);
    } catch (err) {
      // No such library, or one this account may not read: which of the two
      // is not said, and neither is news. Anything else that is thrown in
      // there is (a path that leaves its library, a mistake).
      if (err instanceof WebError) {
        winston.debug(`[multiroom] a path could not be queued: ${err.message}`);
      } else {
        troubles.push(`${JSON.stringify(file).slice(0, 200)}: ${err?.message || err}`);
      }
      skipped.push({ file, reason: SKIPPED.notFound });
      continue;
    }
    const extension = path.extname(info.relativePath).slice(1).toLowerCase();
    if (extension === '' || !Object.hasOwn(supported, extension) || supported[extension] !== true) {
      skipped.push({ file, reason: SKIPPED.unsupported });
      continue;
    }
    const libraryPath = `${info.vpath}/${info.relativePath}`;
    const fullPath = path.resolve(info.fullPath);
    // Longer than the queue takes a path, which is longer than a file's can be.
    if (bytes(libraryPath) > MAX_PATH_BYTES || bytes(fullPath) > MAX_PATH_BYTES) {
      skipped.push({ file, reason: SKIPPED.notFound });
      continue;
    }
    found.push({ asked: file, libraryPath, fullPath });
  }

  // Is each one there, and a file? (A folder, a file that has been moved
  // since the client listed it: neither is an error of the request's.)
  const there = await mapLimited(found, STAT_AT_ONCE, async (entry) => {
    try {
      return (await deps.stat(entry.fullPath)).isFile();
    } catch (err) {
      // Not there is no news. A file this server may not read, a disk that does not answer: that is.
      if (!ABSENT.has(err?.code)) { troubles.push(`${JSON.stringify(entry.libraryPath).slice(0, 200)}: ${err?.code || err?.message || err}`); }
      return false;
    }
  });
  if (troubles.length > 0) {
    winston.warn(`[multiroom] ${troubles.length} of the ${files.length} paths to be queued could not be looked at; the first: ${troubles[0]}`);
  }
  const present = found.filter((entry, i) => {
    if (!there[i]) { skipped.push({ file: entry.asked, reason: SKIPPED.notFound }); }
    return there[i];
  });

  const known = present.length === 0 ? new Map() : deps.metadata(present.map((entry) => entry.libraryPath), user);
  const items = present.map((entry) => {
    const tags = known.get(entry.libraryPath)?.metadata ?? null;
    const seconds = tags?.duration;
    // (What is not a number, is not above zero or is longer than any track is no length: NaN and Infinity among them.)
    const durationMs = typeof seconds === 'number' && seconds > 0 && seconds * 1000 <= MAX_DURATION_MS ? Math.round(seconds * 1000) : null;
    return {
      file: entry.fullPath,
      path: entry.libraryPath,
      // A file that has not been scanned yet plays all the same, under its own name.
      title: textOf(tags?.title) ?? textOf(path.basename(entry.libraryPath, path.extname(entry.libraryPath))),
      artist: textOf(tags?.artist),
      album: textOf(tags?.album),
      durationMs,
      art: textOf(tags?.['album-art']),
      by: user.username,
    };
  });
  return { items, skipped };
}
