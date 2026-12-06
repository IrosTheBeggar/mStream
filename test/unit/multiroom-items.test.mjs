/**
 * src/api/multiroom-items.js: a library path becomes a queue item. The
 * library, the disk and the list of playable kinds are the test's own here;
 * the same thing against a scanned library on a real server is in
 * test/integration/multiroom-api.test.mjs.
 *
 * What these pin:
 *
 *   - an item is where the file is, its library path, what the library knows
 *     of it and who queued it; a file that has not been scanned plays under
 *     its own name
 *   - the items come back in the order asked, a path named twice is two items
 *   - a path in a library the account may not read, one that does not exist,
 *     one that is a folder and one that has gone since are all left out as
 *     "not-found", with nothing to tell them apart; a kind of file the server
 *     does not play is "unsupported", and is never looked at on disk
 *   - what is left out is named as it was sent
 *   - a tag too long for the queue is cut between characters, not refused; a
 *     control character in one becomes a space; a duration that is not one is
 *     no duration; a path longer than the queue takes is left out
 *   - what the items hold is what the engine's queue takes
 *   - a file that is simply not there is no news; what the disk says of one
 *     it cannot look at is logged once for the whole request
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import winston from 'winston';
import WebError from '../../src/util/web-error.js';
import { resolveItems, MAX_FILES, SKIPPED } from '../../src/api/multiroom-items.js';
import { cleanItem, MAX_DURATION_MS, MAX_PATH_BYTES, MAX_TEXT_BYTES } from '../../src/multiroom/queue.js';

// A time limit on every suite here. These tests wait for answers, and an answer that never
// comes (the very thing some of them are about) would otherwise hold the run up for ever:
// Node's test runner does not give up on a promise that is never settled. With a limit, that
// is a test that fails.
const LIMIT = { timeout: 30_000 };

const ROOT = path.resolve('/srv/music');
const PAUL = { username: 'paul', vpaths: ['Music'] };

/**
 * A library "Music" at ROOT, and "Private", which paul may not read.
 *   files   what is on disk under ROOT: relative path → 'file' | 'dir'
 *   tags    what has been scanned: library path → metadata
 */
function world({ files = {}, tags = {}, supported = { flac: true, mp3: true, m3u: false } } = {}) {
  const looked = [];
  const deps = {
    // As src/util/vpath.js: a WebError for a library that is not there or not this account's, a plain Error for a path that leaves its library.
    vpathInfo: (file, user) => {
      const clean = file.replace(/^\/+/, '');
      const [vpath, ...rest] = clean.split('/');
      if (vpath !== 'Music' && vpath !== 'Private') { throw new WebError(`Library '${vpath}' not found`, 404); }
      if (!user.vpaths.includes(vpath)) { throw new WebError(`User does not have access to path ${vpath}`, 404); }
      if (rest.includes('..')) { throw new Error('Path escapes library root'); }
      return { vpath, relativePath: rest.join('/'), fullPath: path.join(ROOT, ...rest) };
    },
    stat: (full) => {
      looked.push(full);
      const rel = path.relative(ROOT, full).replace(/\\/g, '/');
      if (rel.startsWith('forbidden')) { return Promise.reject(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })); }
      if (rel.startsWith('under-a-file')) { return Promise.reject(Object.assign(new Error('ENOTDIR'), { code: 'ENOTDIR' })); }
      if (rel.startsWith('too-long')) { return Promise.reject(Object.assign(new Error('ENAMETOOLONG'), { code: 'ENAMETOOLONG' })); }
      // (What Node says of a name with a NUL in it, before the disk is asked.)
      if (rel.startsWith('nul')) { return Promise.reject(Object.assign(new TypeError('The argument "path" must be a string, Uint8Array, or URL without null bytes'), { code: 'ERR_INVALID_ARG_VALUE' })); }
      if (!Object.hasOwn(files, rel)) { return Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })); }
      return Promise.resolve({ isFile: () => files[rel] === 'file' });
    },
    metadata: (paths, user) => {
      deps.asked.push([paths, user.username]);
      return new Map(paths.map((p) => [p, { filepath: p, metadata: Object.hasOwn(tags, p) ? tags[p] : null }]));
    },
    supported: () => supported,
    asked: [],
    looked,
  };
  return deps;
}

describe('multiroom items: a library path becomes a queue item', LIMIT, () => {
  test('where it is, its library path, what the library knows of it, and who queued it', async () => {
    const deps = world({
      files: { 'Album/01 Song.flac': 'file' },
      tags: { 'Music/Album/01 Song.flac': { title: 'Song', artist: 'Someone', album: 'Album', duration: 215.4, 'album-art': 'abc123.jpg', year: 1999 } },
    });
    const { items, skipped } = await resolveItems(['Music/Album/01 Song.flac'], PAUL, deps);
    assert.deepEqual(skipped, []);
    assert.deepEqual(items, [{
      file: path.join(ROOT, 'Album', '01 Song.flac'),
      path: 'Music/Album/01 Song.flac',
      title: 'Song', artist: 'Someone', album: 'Album', durationMs: 215400, art: 'abc123.jpg', by: 'paul',
    }]);
    assert.ok(path.isAbsolute(items[0].file));
    assert.deepEqual(deps.asked, [[['Music/Album/01 Song.flac'], 'paul']], 'the library is asked once, as the account that queued it');
    // And it is what the engine's queue takes, as it is.
    assert.deepEqual(cleanItem(items[0]), items[0]);
    // A leading slash is the same path, and the same track: what the library knows of it is found.
    assert.deepEqual((await resolveItems(['/Music/Album/01 Song.flac'], PAUL, deps)).items, items);
  });

  test('a file that has not been scanned plays under its own name; a leading slash is the same path', async () => {
    const deps = world({ files: { 'New/Just Copied.mp3': 'file' } });
    const { items, skipped } = await resolveItems(['/Music/New/Just Copied.mp3'], PAUL, deps);
    assert.deepEqual(skipped, []);
    assert.deepEqual(items, [{
      file: path.join(ROOT, 'New', 'Just Copied.mp3'), path: 'Music/New/Just Copied.mp3',
      title: 'Just Copied', artist: null, album: null, durationMs: null, art: null, by: 'paul',
    }]);
  });

  test('in the order asked, and a path named twice is two items', async () => {
    const deps = world({ files: { 'b.flac': 'file', 'a.flac': 'file', 'c.flac': 'file' } });
    const { items } = await resolveItems(['Music/b.flac', 'Music/a.flac', 'Music/b.flac', 'Music/c.flac'], PAUL, deps);
    assert.deepEqual(items.map((item) => item.path), ['Music/b.flac', 'Music/a.flac', 'Music/b.flac', 'Music/c.flac']);
  });

  test('what cannot be queued is left out and named as it was sent, with a reason that gives nothing away', async () => {
    const deps = world({ files: { 'there.flac': 'file', 'Folder': 'dir', 'list.m3u': 'file', 'notes.txt': 'file', 'noext': 'file', 'forbidden.flac': 'file' } });
    const asked = [
      'Music/there.flac',
      'Private/secret.flac',        // a library this account may not read
      'Nowhere/x.flac',             // no such library
      'Music/gone.flac',            // not on disk
      'Music/Folder',               // no extension: not a kind of file at all
      'Music/list.m3u',             // a kind the server knows and does not play
      'Music/notes.txt',            // a kind it does not know
      'Music/noext',
      'Music/forbidden.flac',       // there, but this server may not read it
      '/Music/there.flac',
      '/Music/gone too.flac',       // not on disk, and sent with a slash in front
    ];
    const { items, skipped } = await resolveItems(asked, PAUL, deps);
    assert.deepEqual(items.map((item) => item.path), ['Music/there.flac', 'Music/there.flac']);
    assert.deepEqual(skipped, [
      { file: 'Private/secret.flac', reason: 'not-found' },
      { file: 'Nowhere/x.flac', reason: 'not-found' },
      { file: 'Music/Folder', reason: 'unsupported' },
      { file: 'Music/list.m3u', reason: 'unsupported' },
      { file: 'Music/notes.txt', reason: 'unsupported' },
      { file: 'Music/noext', reason: 'unsupported' },
      { file: 'Music/gone.flac', reason: 'not-found' },
      { file: 'Music/forbidden.flac', reason: 'not-found' },
      { file: '/Music/gone too.flac', reason: 'not-found' },
    ]);
    assert.deepEqual(SKIPPED, { notFound: 'not-found', unsupported: 'unsupported' });
    // A library it may not read and one that does not exist answer alike, and neither is looked for on disk.
    assert.ok(deps.looked.every((full) => !/secret|Nowhere|m3u|txt|noext|Folder/.test(full)), 'nothing but a playable file in a readable library is looked at');
  });

  test('a folder with a playable name is not a file', async () => {
    const deps = world({ files: { 'Album.flac': 'dir' } });
    assert.deepEqual(await resolveItems(['Music/Album.flac'], PAUL, deps), { items: [], skipped: [{ file: 'Music/Album.flac', reason: 'not-found' }] });
    assert.deepEqual(deps.asked, [], 'and with nothing to queue the library is not asked');
  });

  test('the kinds that play are the server\'s own list, whatever the case of the extension', async () => {
    // A list that has `wav: true` only by way of what it was made from: not its own, so not on the list.
    const supported = Object.assign(Object.create({ wav: true }), { flac: true, mp3: false, aac: 1, opus: 'true', '': true });
    const files = { 'LOUD.FLAC': 'file', 'x.mp3': 'file', 'y.ogg': 'file', 'z.wav': 'file', 'a.aac': 'file', 'b.opus': 'file', '__proto__.constructor': 'file', noext: 'file' };
    const deps = world({ files, supported });
    const { items, skipped } = await resolveItems(Object.keys(files).map((name) => `Music/${name}`), PAUL, deps);
    assert.deepEqual(items.map((item) => item.path), ['Music/LOUD.FLAC']);
    assert.deepEqual(skipped.map((entry) => [entry.file, entry.reason]), [
      ['Music/x.mp3', 'unsupported'],                     // switched off
      ['Music/y.ogg', 'unsupported'],                     // not listed
      ['Music/z.wav', 'unsupported'],                     // listed only by inheritance
      ['Music/a.aac', 'unsupported'],                     // on means `true`, and nothing that only looks like it
      ['Music/b.opus', 'unsupported'],
      ['Music/__proto__.constructor', 'unsupported'],     // a name that is every object's
      ['Music/noext', 'unsupported'],                     // no kind at all, though the list has an entry for that
    ]);
    assert.deepEqual(deps.looked, [path.join(ROOT, 'LOUD.FLAC')], 'and none of those was looked for on disk');
  });

  test('where the file is, is a whole path whatever the library gave', async () => {
    const deps = world({ files: { 'a.flac': 'file' } });
    deps.vpathInfo = () => ({ vpath: 'Music', relativePath: 'a.flac', fullPath: path.join('relative', 'music', 'a.flac') });
    deps.stat = (full) => { deps.looked.push(full); return Promise.resolve({ isFile: () => true }); };
    const { items } = await resolveItems(['Music/a.flac'], PAUL, deps);
    assert.equal(items[0].file, path.resolve('relative', 'music', 'a.flac'), 'what goes to ffmpeg as an argument cannot be read as anything but a file');
    assert.deepEqual(deps.looked, [items[0].file]);
    assert.deepEqual(cleanItem(items[0]), items[0]);
  });

  test('a tag longer than the queue takes is cut between characters, and a duration that is not one is none', async () => {
    const long = 'é'.repeat(300);   // 600 bytes
    const deps = world({
      files: { 'a.flac': 'file', 'b.flac': 'file', 'c.flac': 'file', 'd.flac': 'file' },
      tags: {
        'Music/a.flac': { title: long, artist: long, album: long, duration: 12, 'album-art': `${long}.jpg` },
        'Music/b.flac': { title: '', artist: 7, album: null, duration: 0, 'album-art': '' },
        'Music/c.flac': { title: 'C', duration: MAX_DURATION_MS / 1000 + 1 },
        'Music/d.flac': { title: 'D', duration: Number.NaN },
      },
    });
    const { items } = await resolveItems(['Music/a.flac', 'Music/b.flac', 'Music/c.flac', 'Music/d.flac'], PAUL, deps);
    for (const key of ['title', 'artist', 'album', 'art']) {
      assert.equal(Buffer.byteLength(items[0][key]), 512, key);
      assert.equal(items[0][key], 'é'.repeat(256), `${key}: whole characters only`);
    }
    assert.deepEqual([items[1].title, items[1].artist, items[1].album, items[1].durationMs, items[1].art], ['b', null, null, null, null], 'an empty title is no title: the file\'s name stands in');
    assert.deepEqual([items[2].durationMs, items[3].durationMs], [null, null], 'longer than any track, and not a number');
    for (const item of items) { assert.deepEqual(cleanItem(item), item, 'the queue takes every one of them as it is'); }

    // At the edge of each limit: a tag of exactly what the queue takes is left whole, one byte more is cut;
    // a track as long as the longest there can be has that length, and half a millisecond is rounded.
    const edge = world({
      files: { 'e.flac': 'file', 'f.flac': 'file' },
      tags: {
        'Music/e.flac': { title: 'x'.repeat(MAX_TEXT_BYTES), artist: `${'x'.repeat(MAX_TEXT_BYTES - 1)}é`, duration: MAX_DURATION_MS / 1000 },
        'Music/f.flac': { title: `${'x'.repeat(MAX_TEXT_BYTES)}y`, duration: 1.0005 },
        'Music/g.flac': { title: 'G', duration: '12' },
        'Music/h.flac': { title: 'H', duration: Number.POSITIVE_INFINITY },
      },
    });
    edge.stat = () => Promise.resolve({ isFile: () => true });
    const { items: [e, f, g, h] } = await resolveItems(['Music/e.flac', 'Music/f.flac', 'Music/g.flac', 'Music/h.flac'], PAUL, edge);
    assert.deepEqual([g.durationMs, h.durationMs], [null, null], 'the text of a number, and a length without end');
    assert.deepEqual([e.title.length, e.artist, e.durationMs], [MAX_TEXT_BYTES, 'x'.repeat(MAX_TEXT_BYTES - 1), MAX_DURATION_MS], 'a character that would end past the limit is left off whole');
    assert.deepEqual([f.title, f.durationMs], ['x'.repeat(MAX_TEXT_BYTES), 1001]);
    assert.deepEqual([cleanItem(e), cleanItem(f)], [e, f]);
  });

  test('a control character in a tag becomes a space: it is not text, and on its way to the engine each would be six bytes', async () => {
    const deps = world({
      files: { 'a.flac': 'file', 'b.flac': 'file', 'c.flac': 'file' },
      tags: {
        'Music/a.flac': { title: 'Two\r\nLines\tand a tab', artist: '\u0000Hidden\u001b[31m', album: '  Spaces at the ends  ', 'album-art': 'abc\u007f.jpg' },
        'Music/b.flac': { title: '\n\t\u0007', artist: '\u0085', album: 'Café – déjà vu' },
        'Music/c.flac': { title: '\u0001'.repeat(1400), artist: `${'\u0001x'.repeat(600)}` },
      },
    });
    const { items } = await resolveItems(['Music/a.flac', 'Music/b.flac', 'Music/c.flac'], PAUL, deps);
    assert.deepEqual([items[0].title, items[0].artist, items[0].album, items[0].art], ['Two Lines and a tab', 'Hidden [31m', 'Spaces at the ends', 'abc .jpg']);
    assert.deepEqual([items[1].title, items[1].artist, items[1].album], ['b', null, 'Café – déjà vu'], 'a tag of nothing else is no tag, and what is text is left as it is');
    assert.deepEqual([items[2].title, items[2].artist.length], ['c', MAX_TEXT_BYTES], 'made plain first, cut after');
    for (const item of items) {
      assert.deepEqual(cleanItem(item), item);
      // (The strings themselves: as JSON a control character is six plain ones, and a test of that finds nothing.)
      assert.equal(/\p{Cc}/u.test([item.title, item.artist, item.album, item.art].join('')), false);
    }
  });

  test('a path longer than the queue takes is left out, not looked for, and does not cost the request its other tracks', async () => {
    const deps = world({ files: { 'a.flac': 'file' } });
    const far = `${'d'.repeat(200)}/`.repeat(21);   // 4221 bytes of folders
    const exact = `${'e'.repeat(MAX_PATH_BYTES - 'Music/'.length - '.flac'.length)}.flac`;
    deps.vpathInfo = (file) => {
      const rest = file.slice('Music/'.length);
      // The library's root is short here, so that it is the library path that is at its limit.
      return { vpath: 'Music', relativePath: rest, fullPath: rest.startsWith('e') ? `/m/${rest.slice(3)}` : path.join(ROOT, rest) };
    };
    const { items, skipped } = await resolveItems([`Music/${far}x.flac`, 'Music/a.flac', `Music/${exact}`, `Music/${exact.slice(1)}`, `Music/e${exact}`], PAUL, deps);
    assert.equal(Buffer.byteLength(`Music/${exact}`), MAX_PATH_BYTES);
    assert.deepEqual(skipped.map((entry) => [entry.file.length, entry.reason]), [
      [`Music/${far}x.flac`.length, 'not-found'],      // longer than a path can be: as if it were not there
      [MAX_PATH_BYTES + 1, 'not-found'],                // one byte too long as a library path, though where the file would be is not
      [MAX_PATH_BYTES, 'not-found'],                    // exactly as long as the queue takes, and looked for: it is not on disk
      [MAX_PATH_BYTES - 1, 'not-found'],
    ]);
    assert.deepEqual(items.map((item) => item.path), ['Music/a.flac']);
    assert.equal(deps.looked.length, 3, 'the one that is too long was never looked for');
    assert.ok(deps.looked.every((full) => Buffer.byteLength(full) <= MAX_PATH_BYTES));
    // Where the file is, too: a library path under the limit in a library that is far down the disk.
    deps.vpathInfo = (file) => ({ vpath: 'Music', relativePath: file.slice('Music/'.length), fullPath: path.join(ROOT, far, file.slice('Music/'.length)) });
    assert.deepEqual(await resolveItems(['Music/a.flac'], PAUL, deps), { items: [], skipped: [{ file: 'Music/a.flac', reason: 'not-found' }] });
    assert.equal(deps.looked.length, 3);
  });

  test('a file that is not there is no news; what else the disk says of one is logged, once for the whole request', async (t) => {
    const lines = [];
    t.mock.method(winston, 'warn', (line) => { lines.push(['warn', line]); });
    t.mock.method(winston, 'debug', (line) => { lines.push(['debug', line]); });
    const deps = world({ files: { 'there.flac': 'file' } });
    // Not there, in one way or another, or not this account's: nothing an admin has to hear of.
    const quiet = await resolveItems(['Music/gone.flac', 'Music/under-a-file/x.flac', 'Music/too-long.flac', 'Music/nul.flac', 'Private/secret.flac', 'Nowhere/x.flac', 'Music/there.flac'], PAUL, deps);
    assert.deepEqual([quiet.items.length, quiet.skipped.length], [1, 6]);
    assert.deepEqual(lines.filter(([level]) => level === 'warn'), []);
    assert.equal(lines.filter(([level]) => level === 'debug').length, 2, 'a library that is not there, and one that is not this account\'s');
    // A file this server may not read, and a path that leaves its library: said once, with the first and how many.
    lines.length = 0;
    const loud = await resolveItems(['Music/forbidden.flac', 'Music/there.flac', 'Music/../../etc/passwd.flac', 'Music/forbidden-too.flac'], PAUL, deps);
    assert.deepEqual(loud.items.map((item) => item.path), ['Music/there.flac']);
    assert.deepEqual(loud.skipped.map((entry) => entry.reason), ['not-found', 'not-found', 'not-found'], 'and the client is told no more than for a file that is not there');
    assert.deepEqual(lines, [['warn', '[multiroom] 3 of the 4 paths to be queued could not be looked at; the first: "Music/../../etc/passwd.flac": Path escapes library root']]);
  });

  test('files are looked at sixteen at a time: not one after the other, and not all at once', async () => {
    const names = Array.from({ length: 100 }, (_unused, i) => `t${i}.flac`);
    const deps = world({ files: Object.fromEntries(names.map((name) => [name, 'file'])) });
    let looking = 0;
    let most = 0;
    deps.stat = async () => {
      looking += 1;
      most = Math.max(most, looking);
      await new Promise((resolve) => { setImmediate(resolve); });
      looking -= 1;
      return { isFile: () => true };
    };
    const { items } = await resolveItems(names.map((name) => `Music/${name}`), PAUL, deps);
    assert.deepEqual([items.length, most], [100, 16]);
    // Fewer than that are simply all looked at.
    most = 0;
    await resolveItems(['Music/t1.flac', 'Music/t2.flac', 'Music/t3.flac'], PAUL, deps);
    assert.equal(most, 3);
  });

  test('many at once: every one is looked at, and the answer is in the order asked', async () => {
    const files = Object.fromEntries(Array.from({ length: MAX_FILES }, (_unused, i) => [`t${i}.flac`, i % 7 === 3 ? 'dir' : 'file']));
    const deps = world({ files });
    const asked = Array.from({ length: MAX_FILES }, (_unused, i) => `Music/t${i}.flac`);
    const { items, skipped } = await resolveItems(asked, PAUL, deps);
    assert.equal(MAX_FILES, 1000);
    assert.equal(items.length + skipped.length, MAX_FILES);
    assert.deepEqual(items.map((item) => item.path), asked.filter((_file, i) => i % 7 !== 3));
    assert.deepEqual(skipped.map((entry) => entry.file), asked.filter((_file, i) => i % 7 === 3));
    assert.equal(deps.looked.length, MAX_FILES);
  });
});
