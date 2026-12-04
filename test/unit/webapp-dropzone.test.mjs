/**
 * A file dropped on the page (m.js's Dropzone, on document.body): it is
 * uploaded into the explorer's folder, so it is taken only while the
 * column shows that folder (dropzoneOnExplorer), and an upload's end
 * redraws the folder only then.
 *
 * What is pinned:
 *   - a folder on screen takes the drop into its path (a dropped folder's
 *     own path under it), and its upload's end draws the folder again,
 *     every file sent or some;
 *   - the explorer's root list still says it cannot take one;
 *   - refused, with the file let go: a list that is not the explorer
 *     (Albums); a page opened over a folder (an album, from the
 *     now-playing card or the song window's View album); an open .m3u (a
 *     playlist's songs, in the explorer: "add to a folder"); a view that
 *     keeps the stack it found and hides the bar (Auto DJ, Transcode …),
 *     over a folder or over an open .m3u; a connected server's folder (the
 *     upload would land in this server's folder at the same path: "cannot
 *     upload here");
 *   - an upload that ends on one of those says so and draws no folder
 *     over it;
 *   - the check is dropzoneOnExplorer(), right after the Dropzone is made;
 *   - the bar's Upload and Create Folder, which write into that folder
 *     too, show only while it is on screen: a page opened over it (an
 *     album from the now-playing card, an open .m3u) hides them, their
 *     windows stay shut, and a Create Folder window left open makes
 *     nothing in the folder under it and closes, saying so; back on the
 *     folder they show again and open on it, a pick going into it; as
 *     before, neither at the root list, Create Folder off by the
 *     server's switch, and neither on a connected server's folder or
 *     under a view that hides the bar;
 *   - Back from a page opened over the folder (an album, an artist; on a
 *     connected server's folder too) lists that folder again where it
 *     was left, not its parent, and the next Back goes up one; from an
 *     album over an open .m3u, the .m3u's songs again, its entry as it
 *     was, and this server's: from a page that followed a song onto a
 *     connected server the app comes home first (that page's late answer
 *     dropped); from a folder or an .m3u, the folder holding it, as before;
 *   - Back lists a folder on its own server, the one its entry on the
 *     stack names: from a page that followed a song onto a connected
 *     server, over this server's folder or library list, the app comes
 *     home first (Sam answered this server's path with a 404, and Back
 *     stayed on the page); from a page that followed a song home, over a
 *     connected server's folder, the app moves onto that server again;
 *     within one server it never moves, however the folder was opened
 *     (the explorer's root, the library '~' opened, a row);
 *   - from an artist's page (titled Albums), the column's title is the
 *     explorer's again on the folder or the .m3u under it, after the
 *     connected server's name on that server's folder;
 *   - Back draws a list or a page on its own server too: the Albums,
 *     Artists, Genres and Playlists lists, a search, an artist's, a
 *     genre's and an album's page. From a page that followed a song onto a
 *     connected server the app comes home first, and the list is asked of
 *     this server and titled as its own (Sam was asked, and it read "Sam ·
 *     Albums"); the other way round, onto that server again. An album's
 *     page, which titles nothing itself, takes the albums' title on its
 *     own server. Within one server Back never moves;
 *   - Back onto Rated, Recently Played, Most Played or Recently Added,
 *     which had no branch (the page left stayed on screen over a stack
 *     with nothing under it, and Back went nowhere), draws the list again
 *     as its nav entry opens it, under its own title and on its own
 *     server (this server's, but for Recently Added), and puts its scroll
 *     back once it is drawn; onto a playlist's page, the playlist is read
 *     again, its entry as it was, then the Playlists under it.
 *
 * m.js's own Dropzone block runs over a stub Dropzone that keeps its
 * handlers, as webapp-transfer-toasts.test.mjs runs its 'error' handler.
 * For the bar, the column's own code runs with it (makeColumn): the
 * explorer's listing, the pages opened over a folder, Back, the bar's
 * refresh, the two windows and the app's moves between servers (a row's
 * data-peer followed), over server stubs that answer at once, each from
 * its own libraries.
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8').replace(/\r\n/g, '\n');
const SRC = read('webapp', 'alpha', 'm.js');
const EN = JSON.parse(read('webapp', 'locales', 'en.json'));
const BLOCK = SRC.slice(0, SRC.indexOf('////////////////////////////// Global Variables'));

const tEn = (k, p) => {
  let s = typeof EN[k] === 'string' ? EN[k] : k;
  for (const [n, v] of Object.entries(p || {})) { s = s.split(`{{${n}}}`).join(String(v)); }
  return s;
};

const FOLDER = { state: 'fileExplorer', previousScroll: 0, previousSearch: '' };
const ROOT_ENTRY = { state: 'fileExplorer' };
const SAM = { id: 7, name: 'Sam' };

// The page as a drop finds it: the Back stack, the explorer's path,
// whether the bar is up (a view that keeps the stack hides it), and the
// connected server browsed (peerContext), if any.
function makeZone({ stack, dirs = ['demo', 'Boukmanflow'], bar = '', peer = null }) {
  const on = {};
  const seen = { toasts: [], removed: [], drawn: 0 };
  const dz = { files: [], on: (type, fn) => { on[type] = fn; }, removeFile: (f) => seen.removed.push(f), removeAllFiles: () => { dz.files = []; } };
  const els = { directory_bar: { style: { display: bar } }, 'upload-progress-inner': { style: {} } };
  const toast = (kind) => (o) => seen.toasts.push([kind, o.title]);
  new Function('Dropzone', 'document', 'iziToast', 't', 'senddir', 'MSTREAMAPI', 'escapeHtml', 'peerContext', `
    'use strict';
    let programState = ${JSON.stringify(stack)};
    let fileExplorerArray = ${JSON.stringify(dirs)};
    function getFileExplorerPath() { return fileExplorerArray.join('/') + '/'; }
    ${BLOCK}
  `)(function Dropzone() { return dz; }, { body: {}, getElementById: (id) => els[id] || null },
    { error: toast('error'), success: toast('success'), warning: toast('warning') }, tEn,
    () => { seen.drawn++; }, { currentServer: { token: 'TOK' } }, (s) => s, peer);
  const drop = (file = { name: 'zz-drop.txt' }) => { on.addedfile(file); return file; };
  const end = (...statuses) => { dz.files = statuses.map((status) => ({ status })); on.queuecomplete(); };
  return { seen, drop, end };
}

// m.js's top-level functions as they stand (webapp-ytdl-ui.test.mjs's
// findFn).
function findFn(name) {
  const lines = SRC.split('\n');
  const header = (l) => l.split(' (').join('(');
  const start = lines.findIndex((l) => header(l).startsWith(`function ${name}(`) || header(l).startsWith(`async function ${name}(`));
  assert.ok(start >= 0, `m.js no longer defines ${name}() at top level — update this test`);
  for (let i = start; i < lines.length; i++) { if (lines[i] === '}') { return lines.slice(start, i + 1).join('\n'); } }
  throw new Error(`could not find the end of ${name}()`);
}

// …and its top-level object consts (webapp-panel-title.test.mjs's
// sliceConst).
function findConst(name) {
  const lines = SRC.split('\n');
  const start = lines.findIndex((l) => l.startsWith(`const ${name} = {`));
  assert.ok(start >= 0, `m.js no longer defines const ${name} at top level — update this test`);
  return lines.slice(start, lines.indexOf('};', start) + 1).join('\n');
}

const settle = async () => { for (let i = 0; i < 5; i++) { await new Promise((r) => setImmediate(r)); } };
const IN_FOLDER = ['demo', 'ALM', 'Free Instrumentals Vol.1'];
const elWith = (attrs) => ({ getAttribute: (n) => (n in attrs ? attrs[n] : null), hasAttribute: (n) => n in attrs });
// The now-playing card's album and artist links (vp.js goToAlbum,
// goToArtist), which carry the playing song's server when it is a
// connected one's (`peer`) — as the song window's View album and View
// artist always do; an .m3u's row.
const onPeer = (peer) => (peer ? { 'data-peer': String(peer.id) } : {});
const nowPlayingAlbum = (peer) => elWith({ 'data-album': 'Free Instrumentals Vol.1', 'data-year': '2014', ...onPeer(peer) });
const nowPlayingArtist = (peer) => elWith({ 'data-artist': 'ALM', ...onPeer(peer) });
const m3uRow = () => elWith({ 'data-directory': 'mix.m3u' });
// the column's title over a panel (setBrowserRootPanel): the explorer, or
// an artist's albums
const columnTitle = (key, peer) => `${peer ? `${peer.name} &middot; ` : ''}<span data-i18n="${key}">${tEn(key)}</span>`;
const explorerTitle = (peer) => columnTitle('panel.fileExplorer', peer);

// The bar's ways into the folder, hidden until a folder shows them
// (index.html), and every element the column's code below reaches.
const WAYS_IN = ['upload_btn', 'mkdir_btn', 'ytdl_btn', 'ytdl_strip'];
const COLUMN_IDS = ['directory_bar', 'directoryName', 'filelist', 'localSearchBar', 'search_folders', 'upload-progress-inner',
  'upload_filepath', 'upload_file_input', 'torrent_file_input', 'torrent_magnet', 'torrent_directory', 'torrent_file_name',
  'torrent_destination_preview', 'torrent_preflight_msg', 'torrent_rename_root', 'mkdir_filepath', 'mkdir_name', 'mkdir_submit',
  'local_search_btn', 'browse-head', 'pop-f', 'live-playlist-select', 'search-term', 'recently-played-limit', 'most-played-limit',
  'recently-added-limit', 'playlist_name', ...WAYS_IN];
const COLUMN_FNS = ['peerOf', 'adoptPeer', 'browseApi', 'setBrowserRootPanel', 'loadFileExplorer', 'getFileExplorerPath', 'senddir', 'handleDirClick',
  'onFilePlaylistClick', 'getAlbumsOnClick', 'getAlbumSongs', 'getArtistz', 'getArtistsAlbums', 'getGenreSongsList', 'getGenreSongs', 'getAllAlbums',
  'getAllArtists', 'getAllGenres', 'getAllPlaylists', 'onPlaylistClick', 'getRatedSongs', 'getRecentlyPlayed', 'redoRecentlyPlayed', 'getMostPlayed',
  'redoMostPlayed', 'getRecentlyAdded', 'redoRecentlyAdded', 'setupSearchPanel', 'federatedSearchOffered', 'onBackButton', 'ytdlServerAllows',
  'ytdlAllowed', 'ytdlExplorerFolder', 'ytdlRefreshExplorer', 'openUploadModal', 'handleFileUpload', 'openMkdirModal', 'submitMkdir'];
// What a browse call answers (m.js's browseApi, this server's or a
// connected one's): an empty list of its kind.
const BROWSE_ANSWERS = { albums: { albums: [] }, artists: { artists: [] }, genres: { genres: [] }, artistAlbums: { albums: [] }, albumSongs: [], genreSongs: [] };
// Each server's libraries: this one's two, which its '~' lists, and Sam's
// one, which its '~' opens (as a server answers an account with a single
// library).
const LIBRARIES = { 'this server': ['demo', 'other'], [SAM.name]: ['music'] };

// The column on m.js's own code: the Dropzone block, the explorer's
// listing (senddir), the pages a folder can have opened over it, Back,
// the bar's refresh (ytdlRefreshExplorer: the ping, a job's change and
// every listing call it too), the Upload and Create Folder windows, and
// the app's moves between servers (adoptPeer follows a row's data-peer;
// setBrowserRootPanel draws the column's chrome), with the lists and
// pages Back draws again (the Albums, Artists, Genres and Playlists lists,
// a search, an artist's, a genre's and an album's page). It starts on
// `dirs` (this server's, or `peer`'s, each entry on the stack saying
// whose, as the app's do), the bar up; the servers answer at once (a
// browse call, `slow`, only at land()), a folder's listing as the server
// asked has it (LIBRARIES: another server's path is a 404), and what is
// asked of them is kept in order (`asked`: a folder's listing, an .m3u's
// songs, a browse call by name, a new folder), every browse call (and the
// playlists, a search) with the server it went to (`answered`), every
// window opened (`opened`), each move by the server it lands on (`moves`:
// what applyServerContext syncs the switcher and the side-nav to) and
// each folder listing by the server it is drawn as (`drawn`: printdir
// marks every row with the server browsed, data-peer, and tops a
// connected server's folder with its Keep a copy header,
// browseFolderPage).
function makeColumn({ dirs = IN_FOLDER, peer = null, server = {}, slow = false } = {}) {
  const asked = [];
  const answered = [];
  const opened = [];
  const moves = [];
  const drawn = [];
  const late = [];
  const seen = { toasts: [], removed: [], closed: 0 };
  const node = () => {
    const classes = new Set();
    return {
      classes, style: { display: '' }, value: '', textContent: '', innerHTML: '', scrollTop: 0, dataset: {},
      classList: {
        add: (...c) => c.forEach((x) => classes.add(x)), remove: (...c) => c.forEach((x) => classes.delete(x)),
        contains: (c) => classes.has(c), toggle: (c, on) => { if (on) { classes.add(c); } else { classes.delete(c); } },
      },
      dispatchEvent() {},
    };
  };
  const els = Object.fromEntries(COLUMN_IDS.map((id) => [id, node()]));
  WAYS_IN.forEach((id) => els[id].classes.add('super-hide'));
  // the lists' "Get last" fields, as their pages write them
  ['recently-played-limit', 'most-played-limit', 'recently-added-limit'].forEach((id) => { els[id].value = '100'; });
  // a connected server's page header (#browse-head), and the column's
  // title: the h5 and the phone's tab (panel_one_name)
  els['browse-head'].classes.add('super-hide');
  const titles = [node(), node()];
  titles.forEach((el) => { el.innerHTML = explorerTitle(peer); });
  // a folder's listing, as the server asked (by name) answers it: its own
  // libraries and their folders, and a path in another server's library
  // with a 404
  const listing = (server, dir) => {
    const libraries = LIBRARIES[server] || [];
    if (dir === '~' && libraries.length === 1) { return Promise.resolve({ path: `/${libraries[0]}/`, directories: [], files: [] }); }
    if (dir === '~' || dir === '/') { return Promise.resolve({ path: '/', directories: libraries.map((name) => ({ name })), files: [] }); }
    if (!libraries.includes(dir.split('/')[0])) {
      return Promise.reject(Object.assign(new Error(`${server} has no folder ${dir}: a 404`), { status: 404, body: { error: 'Not Found' } }));
    }
    return Promise.resolve({ path: `/${dir}`, directories: [], files: [] });
  };
  // a browse call, as the server asked (by name) answers it
  const serve = (name, by) => {
    asked.push([name]);
    answered.push([name, by]);
    const answer = structuredClone(BROWSE_ANSWERS[name]);
    return slow ? new Promise((done) => late.push(() => done(answer))) : Promise.resolve(answer);
  };
  const peerName = (id) => (id === SAM.id ? SAM.name : `peer ${id}`);
  // a list that is not a browse call (the ratings and plays, this
  // server's alone; Recently Added, either server's), answered empty
  const list = (name, by) => {
    answered.push([name, by]);
    return slow ? new Promise((done) => late.push(() => done([]))) : Promise.resolve([]);
  };
  const dz = { files: [], on: (type, fn) => { dz.handlers[type] = fn; }, handlers: {} };
  // as Dropzone's own addFile: the file is taken, then 'addedfile'
  dz.addFile = (file) => { dz.files.push(file); dz.handlers.addedfile(file); };
  dz.removeFile = (file) => { seen.removed.push(file); };
  dz.removeAllFiles = () => { dz.files = []; };
  const toast = (kind) => (o) => seen.toasts.push([kind, o.title]);
  const noop = () => {};
  // a connected server's page header (#browse-head) up or down
  const showHead = (on) => els['browse-head'].classList.toggle('super-hide', !on);
  const globals = {
    Dropzone: function Dropzone() { return dz; },
    document: { body: {}, getElementById: (id) => els[id] || null, getElementsByClassName: (c) => (c === 'panel_one_name' ? titles : []) },
    knownPeers: new Map([[SAM.id, SAM]]),
    asked, answered, moves, drawn, showHead,
    iziToast: { error: toast('error'), success: toast('success'), warning: toast('warning') },
    t: tEn,
    escapeHtml: (s) => String(s),
    MSTREAMAPI: {
      currentServer: { token: 'TOK', ytdl: 1, noUpload: false, transcode: true, vpaths: ['demo', 'other'], noMkdir: false, ...server },
      dirparser: (dir) => { asked.push(['folder', dir]); return listing('this server', dir); },
      loadFileplaylist: (dir) => { asked.push(['m3u', dir]); return Promise.resolve({ files: [], skipped: 0 }); },
      mkdir: (dir) => { asked.push(['mkdir', dir]); return Promise.resolve({}); },
      // the playlists are this server's alone
      getAllPlaylists: () => { answered.push(['playlists', 'this server']); return Promise.resolve([]); },
      loadPlaylist: (name) => { asked.push(['playlist', name]); return list('playlist', 'this server'); },
      getRated: () => list('rated', 'this server'),
      getRecentlyPlayed: () => list('recentlyPlayed', 'this server'),
      getMostPlayed: () => list('mostPlayed', 'this server'),
      getRecentlyAdded: () => list('recentlyAdded', 'this server'),
      ...Object.fromEntries(Object.keys(BROWSE_ANSWERS).map((name) => [name, () => serve(name, 'this server')])),
      peer: {
        dirparser: (id, dir) => { asked.push(['folder', dir]); return listing(peerName(id), dir); },
        recentlyAdded: (id) => list('recentlyAdded', peerName(id)),
        ...Object.fromEntries(Object.keys(BROWSE_ANSWERS).map((name) => [name, (id) => serve(name, peerName(id))])),
      },
    },
    myModal: { open: (id) => { opened.push(id); }, close: () => { seen.closed++; } },
    // a call that failed is the test's own failure
    boilerplateFailure: (err) => { throw err; },
    getLoadingSvg: () => 'LOADING',
    // a new page's load takes the header down; a connected server's album
    // page draws its own
    browseKeepReset: () => showHead(false), browseAlbumHead: () => showHead(true),
    switchUploadTab: noop, browseKeepDrawn: noop, browseKeepBack: () => false, keepGateFor: () => Promise.resolve(),
    discoveryHideHead: noop, hideMoodFilters: noop, albumSongsBody: () => ({}), createMusicFileHtml: () => '',
    // the lists' own rows and helpers, drawn as nothing; a connected
    // server's artist page draws its header
    renderAlbum: () => '', renderArtist: () => '', renderGenre: () => '', renderPlaylist: () => '',
    albumCredit: () => ({ albumArtist: null, line: null }), artistsBody: () => ({}), moodFilterBody: () => null, showMoodFilters: noop,
    localIgnoreVPaths: () => undefined, preferredGenreSource: () => 'tag', showGenreSourceSwitch: noop, browseKeepCards: noop,
    browseKeepObserve: noop, browseArtistHead: () => showHead(true), VUEPLAYERCORE: { playlists: [] }, searchToggles: {},
    artImgAttr: () => '', moodSorted: (_list, songs) => songs, songListMoods: () => false, renderFileWithMetadataHtml: () => '',
    browseKeepHold: noop, MSTREAMPLAYER: { ignoreVPaths: {} },
    YTDLUI: { renderStrip: noop, unmountPanel: noop },
    Event: class { constructor(type) { this.type = type; } },
  };
  const S = new Function(...Object.keys(globals), `
    'use strict';
    let peerContext = ${JSON.stringify(peer)};
    let programState = ${JSON.stringify([ROOT_ENTRY, ...dirs.map(() => FOLDER)].map((entry) => ({ ...entry, peer })))};
    let fileExplorerArray = ${JSON.stringify(dirs)};
    let currentBrowsingList = [];
    let browseGeneration = 0;
    function applyServerContext() { moves.push(peerContext ? peerContext.name : 'this server'); }
    // a list drawn, at its top (a connected server's folder below its
    // library list under its own header)
    function printdir() {
      const server = peerContext ? peerContext.name : 'this server';
      drawn.push(server);
      if (peerContext && fileExplorerArray.length >= 2) { showHead(true); }
      document.getElementById('filelist').innerHTML = 'the rows, ' + server + '\\'s';
      document.getElementById('filelist').scrollTop = 0;
    }
    // a search's submit (the search box's words): run on the server
    // browsed, remembered on the panel's entry for Back, as m.js's does
    function submitSearchForm() {
      answered.push(['search', peerContext ? peerContext.name : 'this server']);
      if (programState[0].state === 'searchPanel') { programState[0].searchTerm = document.getElementById('search-term').value; }
    }
    ${BLOCK}
    ${COLUMN_FNS.map(findFn).join('\n')}
    ${findConst('PANELS_BY_STATE')}
    return {
      ${COLUMN_FNS.join(', ')},
      peer: () => peerContext,
      dirs: () => fileExplorerArray.slice(),
      state: () => programState.map((s) => s.state + (s.m3u === true ? ' .m3u' : '')),
      top: () => structuredClone(programState[programState.length - 1]),
    };
  `)(...Object.values(globals));
  // the bar's Upload and Create Folder that show; the column's last list;
  // its title (the phone's tab says the same); whether a connected
  // server's page header is up
  const shown = () => ['upload_btn', 'mkdir_btn'].filter((id) => !els[id].classes.has('super-hide'));
  const listed = () => asked.filter(([kind]) => kind === 'folder' || kind === 'm3u').pop();
  const title = () => titles[0].innerHTML;
  const headerUp = () => !els['browse-head'].classes.has('super-hide');
  const land = () => late.splice(0).forEach((answer) => answer());
  return { S, els, asked, answered, opened, moves, drawn, seen, shown, listed, title, headerUp, land };
}

describe('a file dropped on the page', () => {
  test('a folder on screen takes it, into its own path; the upload\'s end draws the folder again', () => {
    const zone = makeZone({ stack: [ROOT_ENTRY, FOLDER] });
    assert.equal(zone.drop().directory, 'demo/Boukmanflow/');
    assert.equal(zone.drop({ name: 'b.mp3', fullPath: 'Live/b.mp3' }).directory, 'demo/Boukmanflow/Live/', 'a dropped folder under it');
    assert.deepEqual(zone.seen.removed, []);
    zone.end('success', 'success');
    assert.deepEqual([zone.seen.toasts, zone.seen.drawn], [[['success', 'Files Uploaded']], 1]);
    zone.end('success', 'error');
    assert.deepEqual([zone.seen.toasts[1], zone.seen.drawn], [['warning', '1 out of 2 were uploaded successfully'], 2]);
    const deeper = makeZone({ stack: [ROOT_ENTRY, FOLDER, FOLDER], dirs: ['demo', 'Boukmanflow', 'Live'] });
    assert.equal(deeper.drop().directory, 'demo/Boukmanflow/Live/');
  });

  test('the explorer\'s root list: it cannot take one, as before', () => {
    const zone = makeZone({ stack: [ROOT_ENTRY], dirs: [] });
    const file = zone.drop();
    assert.equal(file.directory, undefined);
    assert.deepEqual([zone.seen.toasts, zone.seen.removed], [[['error', 'Cannot Upload File Here']], [file]]);
  });

  test('refused where the column shows no folder: the file let go, the toast says where files go', () => {
    const cases = [
      ['Albums', { stack: [{ state: 'allAlbums' }] }, EN['toast.filesExplorerOnly']],
      ['an album opened over the folder', { stack: [ROOT_ENTRY, FOLDER, { state: 'album', name: 'Stim Pack', previousScroll: 0, previousSearch: '' }] }, EN['toast.filesExplorerOnly']],
      ['an artist\'s albums over the folder', { stack: [ROOT_ENTRY, FOLDER, { state: 'artist', name: 'Boukmanflow' }] }, EN['toast.filesExplorerOnly']],
      ['an open .m3u', { stack: [ROOT_ENTRY, FOLDER, { state: 'fileExplorer', m3u: true, previousScroll: 0, previousSearch: '' }], dirs: ['demo', 'Boukmanflow', 'mix.m3u'] }, EN['toast.filesFolderOnly']],
      ['Auto DJ over the folder (the bar hidden)', { stack: [ROOT_ENTRY, FOLDER], bar: 'none' }, EN['toast.filesExplorerOnly']],
      ['Auto DJ over an open .m3u (the bar hidden)', { stack: [ROOT_ENTRY, FOLDER, { state: 'fileExplorer', m3u: true }], dirs: ['demo', 'Boukmanflow', 'mix.m3u'], bar: 'none' }, EN['toast.filesExplorerOnly']],
      ['a connected server\'s folder', { stack: [ROOT_ENTRY, FOLDER, FOLDER], dirs: ['music', 'Rock'], peer: SAM }, EN['toast.cannotUploadHere']],
    ];
    // every page checked, each one that went wrong named
    const wrong = cases.filter(([, page, says]) => {
      const zone = makeZone(page);
      const file = zone.drop();
      const toasts = JSON.stringify(zone.seen.toasts);
      return file.directory !== undefined || toasts !== JSON.stringify([['error', says]]) || zone.seen.removed.length !== 1 || zone.seen.removed[0] !== file;
    }).map(([where, page]) => {
      const zone = makeZone(page);
      const file = zone.drop();
      return `${where}: into ${file.directory}, toasts ${JSON.stringify(zone.seen.toasts)}`;
    });
    assert.deepEqual(wrong, [], 'each refused (no folder for it), the file let go, the toast its page\'s');
    assert.equal(EN['toast.filesFolderOnly'], 'Files can only be added to a folder', 'the .m3u\'s words (en.json)');
  });

  test('an upload that ends where the column shows no folder: said, and no folder drawn over the page', () => {
    for (const page of [
      { stack: [ROOT_ENTRY, FOLDER, { state: 'album', name: 'Stim Pack' }] },
      { stack: [ROOT_ENTRY, FOLDER, { state: 'fileExplorer', m3u: true }], dirs: ['demo', 'Boukmanflow', 'mix.m3u'] },
      { stack: [ROOT_ENTRY, FOLDER], bar: 'none' },
      { stack: [ROOT_ENTRY, FOLDER, FOLDER], dirs: ['music', 'Rock'], peer: SAM },
    ]) {
      const zone = makeZone(page);
      zone.end('success');
      zone.end('success', 'error');
      zone.end('error');
      assert.deepEqual([zone.seen.toasts, zone.seen.drawn],
        [[['success', 'Files Uploaded'], ['warning', '1 out of 2 were uploaded successfully']], 0], JSON.stringify(page));
    }
  });

  test('the check: dropzoneOnExplorer(), right after the Dropzone is made, and every handler asks it', () => {
    assert.match(BLOCK, /^\/\/ Dropzone\nconst myDropzone = new Dropzone\(document\.body, \{[^}]*\n\}\);\n\n(?:\/\/[^\n]*\n)*function dropzoneOnExplorer\(\) \{\n/);
    assert.equal((BLOCK.match(/dropzoneOnExplorer\(\)/g) || []).length, 4, 'defined once, asked by the drop and by both of the end\'s redraws');
    assert.ok(!/programState\[0\]\.state/.test(BLOCK.slice(BLOCK.indexOf('myDropzone.on('))), 'no handler reads the root alone');
  });
});

describe('the bar\'s Upload and Create Folder', () => {
  test('a page opened over the folder hides them, their windows stay shut, and Create Folder\'s left open makes nothing in the folder under it and closes; back on the folder they show again and open on it', async () => {
    const pages = [
      ['an album from the now-playing card', (c) => c.S.getAlbumsOnClick(nowPlayingAlbum())],
      ['an open .m3u', (c) => c.S.onFilePlaylistClick(m3uRow())],
    ];
    for (const [page, open] of pages) {
      for (const [server, ways] of [[{}, ['upload_btn', 'mkdir_btn']], [{ noMkdir: true }, ['upload_btn']]]) {
        const where = `${page}${server.noMkdir ? ', Create Folder switched off' : ''}`;
        const c = makeColumn({ server });
        await c.S.senddir();
        assert.deepEqual(c.shown(), ways, `${where}: the folder on screen`);
        await open(c);
        await settle();
        assert.deepEqual(c.shown(), [], `${where}: over it, neither`);
        c.asked.length = 0;
        c.S.openUploadModal();
        c.S.openMkdirModal();
        assert.deepEqual(c.opened, [], `${where}: neither window opens`);
        // Create Folder's window left open from the folder (a toast's
        // Details takes the column from under it): its Create
        c.els.mkdir_name.value = 'Live';
        await c.S.submitMkdir();
        assert.deepEqual([c.asked, c.seen.closed, c.seen.toasts], [[], 1, [['error', EN['toast.folderCreateFailed']]]],
          `${where}: Create makes no folder in the folder under it nor draws one over the page, and its window closes, saying so`);
        c.seen.toasts.length = 0;

        await c.S.onBackButton();
        assert.deepEqual(c.shown(), ways, `${where}: back on the folder, they show again`);
        if (server.noMkdir) { continue; }
        const [, folder] = c.listed();
        c.S.openUploadModal();
        assert.deepEqual([c.opened.pop(), c.els.upload_filepath.textContent], ['#uploadModal', folder], `${where}: Upload opens on the folder on screen`);
        const pick = { name: 'zz-pick.mp3' };
        c.S.handleFileUpload([pick]);
        assert.deepEqual([pick.directory, c.seen.removed, c.seen.toasts], [folder, [], []], `${where}: its pick goes into that folder`);
        c.S.openMkdirModal();
        assert.deepEqual([c.opened.pop(), c.els.mkdir_filepath.textContent], ['#mkdirModal', folder], `${where}: Create Folder too`);
        c.asked.length = 0;
        c.els.mkdir_name.value = 'Live';
        await c.S.submitMkdir();
        assert.deepEqual(c.asked, [['mkdir', `${folder}Live`], ['folder', folder]], `${where}: made in it, and the folder listed again`);
      }
    }
  });

  test('as before: neither at the root list, on a connected server\'s folder (a page over it, Back to it) or under a view that hides the bar', async () => {
    const root = makeColumn({ dirs: [] });
    await root.S.senddir(true);
    assert.deepEqual([root.listed(), root.shown()], [['folder', '~'], []], 'the root list: the libraries');

    const sam = makeColumn({ dirs: ['music', 'Rock'], peer: SAM });
    const writes = () => WAYS_IN.slice(0, 3).filter((id) => !sam.els[id].classes.has('super-hide'));
    await sam.S.senddir();
    assert.deepEqual([sam.listed(), writes()], [['folder', 'music/Rock/'], []], 'a connected server\'s folder takes no writes: no Upload, Create Folder or Add from YouTube here');
    sam.S.getAlbumsOnClick(nowPlayingAlbum(SAM));
    await settle();
    assert.deepEqual(writes(), [], 'an album over it');
    await sam.S.onBackButton();
    assert.deepEqual([writes(), sam.S.peer()], [[], SAM], 'back on its folder');

    // Auto DJ, Transcode and the like keep the stack and hide the bar,
    // its buttons with it (setBrowserRootPanel(…, false)); the ping or a
    // job's change refreshes the bar meanwhile.
    const dj = makeColumn();
    await dj.S.senddir();
    dj.els.directory_bar.style.display = 'none';
    WAYS_IN.forEach((id) => dj.els[id].classes.add('super-hide'));
    dj.S.ytdlRefreshExplorer();
    assert.deepEqual(dj.shown(), [], 'a view that hides the bar');
  });
});

describe('Back from a page opened over the folder', () => {
  const FOLDER_LISTED = ['folder', 'demo/ALM/Free Instrumentals Vol.1/'];
  // the song's server, when a connected one's: `peer`
  const openAlbum = async (c, peer) => { c.S.getAlbumsOnClick(nowPlayingAlbum(peer)); await settle(); };
  const openArtist = async (c, peer) => { c.S.getArtistz(nowPlayingArtist(peer)); await settle(); };

  test('lists that folder again where it was left, not its parent, and the next Back goes up one', async () => {
    const pages = [
      ['an album from the now-playing card', openAlbum, 1],
      ['an artist\'s page (its link)', openArtist, 1],
      ['an artist\'s page from the album\'s, Back twice', async (c) => { await openAlbum(c); await openArtist(c); }, 2],
    ];
    for (const [page, open, backs] of pages) {
      const c = makeColumn();
      await c.S.senddir();
      c.els.filelist.scrollTop = 130;
      await open(c);
      for (let i = 0; i < backs; i++) { await c.S.onBackButton(); }
      assert.deepEqual([c.listed(), c.S.dirs(), c.S.state(), c.els.filelist.scrollTop],
        [FOLDER_LISTED, IN_FOLDER, ['fileExplorer', 'fileExplorer', 'fileExplorer', 'fileExplorer'], 130], `${page}: the folder, where it was left`);
      assert.deepEqual(c.shown(), ['upload_btn', 'mkdir_btn'], `${page}: its Upload and Create Folder`);
      await c.S.onBackButton();
      assert.deepEqual([c.listed(), c.S.dirs(), c.S.state().length], [['folder', 'demo/ALM/'], ['demo', 'ALM'], 3], `${page}: the next Back, one folder up`);
    }
    // a connected server's folder, the album its own
    const sam = makeColumn({ dirs: ['music', 'Rock'], peer: SAM });
    await sam.S.senddir();
    await openAlbum(sam, SAM);
    await sam.S.onBackButton();
    assert.deepEqual([sam.listed(), sam.S.dirs(), sam.S.peer(), sam.drawn.at(-1)], [['folder', 'music/Rock/'], ['music', 'Rock'], SAM, 'Sam'],
      'a connected server\'s folder, listed on it');
  });

  test('from an album opened over an open .m3u: the .m3u\'s songs again, its entry as it was; then its folder', async () => {
    const c = makeColumn();
    await c.S.senddir();
    c.els.filelist.scrollTop = 130;
    await c.S.onFilePlaylistClick(m3uRow());
    c.els.filelist.scrollTop = 40;
    await openAlbum(c);
    await c.S.onBackButton();
    assert.deepEqual([c.listed(), c.S.dirs(), c.S.state().pop(), c.els.filelist.scrollTop],
      [['m3u', 'demo/ALM/Free Instrumentals Vol.1/mix.m3u/'], [...IN_FOLDER, 'mix.m3u'], 'fileExplorer .m3u', 40], 'the playlist read again, where it was left — never its file listed as a folder');
    assert.deepEqual(c.shown(), [], 'an .m3u on screen: no Upload or Create Folder');
    await c.S.onBackButton();
    assert.deepEqual([c.listed(), c.S.dirs(), c.S.state().length, c.els.filelist.scrollTop], [FOLDER_LISTED, IN_FOLDER, 4, 130],
      'Back from the .m3u: its folder, where the .m3u was opened from');
    assert.deepEqual(c.shown(), ['upload_btn', 'mkdir_btn']);
  });

  test('from a page that followed a song onto a connected server, over an open .m3u: home first, the .m3u\'s songs this server\'s again', async () => {
    const M3U_LISTED = ['m3u', 'demo/ALM/Free Instrumentals Vol.1/mix.m3u/'];
    const pages = [
      // [page, open, Backs to the .m3u, the moves the page made]
      ['this server\'s song\'s album (the now-playing card)', (c) => openAlbum(c), 1, []],
      ['Sam\'s song\'s album (the now-playing card, the song window\'s View album)', (c) => openAlbum(c, SAM), 1, ['Sam']],
      ['Sam\'s song\'s artist (the now-playing card, the song window\'s View artist)', (c) => openArtist(c, SAM), 1, ['Sam']],
      ['Sam\'s artist from Sam\'s album, Back twice', async (c) => { await openAlbum(c, SAM); await openArtist(c, SAM); }, 2, ['Sam']],
    ];
    for (const [page, open, backs, followed] of pages) {
      const c = makeColumn();
      await c.S.senddir();
      await c.S.onFilePlaylistClick(m3uRow());
      c.els.filelist.scrollTop = 40;
      await open(c);
      const onSam = followed.length > 0;
      assert.deepEqual([c.S.peer(), c.moves, c.headerUp()], [onSam ? SAM : null, followed, onSam], `${page}: the page, on the song's server`);
      for (let i = 0; i < backs; i++) { await c.S.onBackButton(); }
      assert.deepEqual([c.S.peer(), c.moves, c.listed(), c.drawn.at(-1), c.S.state().pop(), c.els.filelist.scrollTop],
        [null, onSam ? ['Sam', 'this server'] : [], M3U_LISTED, 'this server', 'fileExplorer .m3u', 40],
        `${page}: Back moves the app home (the switcher, the side-nav) before the .m3u is read, its rows this server's, where they were left`);
      assert.deepEqual([c.title(), c.headerUp(), c.shown()], [explorerTitle(null), false, []],
        `${page}: the column's title the explorer's, this server's; no Keep a copy header; no Upload or Create Folder on an .m3u`);
      await c.S.onBackButton();
      assert.deepEqual([c.S.peer(), c.listed(), c.drawn.at(-1), c.shown()], [null, FOLDER_LISTED, 'this server', ['upload_btn', 'mkdir_btn']],
        `${page}: the next Back, its folder on this server`);
    }

    // Back while Sam's album still loads: its answer, landing after the
    // app came home, draws nothing over the .m3u (the move home starts a
    // new browse generation)
    const c = makeColumn({ slow: true });
    await c.S.senddir();
    await c.S.onFilePlaylistClick(m3uRow());
    c.S.getAlbumsOnClick(nowPlayingAlbum(SAM));
    await settle();
    await c.S.onBackButton();
    assert.equal(c.els.filelist.innerHTML, 'the rows, this server\'s', 'the .m3u read again');
    c.land();
    await settle();
    assert.deepEqual([c.S.peer(), c.els.filelist.innerHTML, c.headerUp(), c.S.state().pop()], [null, 'the rows, this server\'s', false, 'fileExplorer .m3u'],
      'Sam\'s album answering late: dropped, the .m3u stays');
  });

  // The explorer opened at its root (loadFileExplorer), then a folder's
  // row at a time: each entry on the stack made as the app makes it.
  const browse = async (c, rows, peer) => {
    c.S.loadFileExplorer();
    await settle();
    for (const dir of rows) {
      c.S.handleDirClick(elWith({ 'data-directory': dir, ...onPeer(peer) }));
      await settle();
    }
  };

  test('from a page that followed a song onto a connected server, over this server\'s folder: home first, the folder listed on this server', async () => {
    const pages = [
      // [page, open, Backs to the folder]
      ['Sam\'s song\'s album (the now-playing card, the song window\'s View album)', (c) => openAlbum(c, SAM), 1],
      ['Sam\'s song\'s artist (the now-playing card, the song window\'s View artist)', (c) => openArtist(c, SAM), 1],
      ['Sam\'s artist from Sam\'s album, Back twice', async (c) => { await openAlbum(c, SAM); await openArtist(c, SAM); }, 2],
    ];
    for (const [page, open, backs] of pages) {
      const c = makeColumn({ dirs: [] });
      await browse(c, IN_FOLDER);
      c.els.filelist.scrollTop = 130;
      await open(c);
      assert.deepEqual([c.S.peer(), c.moves], [SAM, ['Sam']], `${page}: the page, on Sam`);
      for (let i = 0; i < backs; i++) { await c.S.onBackButton(); }
      assert.deepEqual([c.S.peer(), c.moves, c.listed(), c.drawn.at(-1), c.S.dirs(), c.S.state(), c.els.filelist.scrollTop],
        [null, ['Sam', 'this server'], FOLDER_LISTED, 'this server', IN_FOLDER, ['fileExplorer', 'fileExplorer', 'fileExplorer', 'fileExplorer'], 130],
        `${page}: Back moves the app home (the switcher, the side-nav), then lists the folder on this server where it was left — never asks Sam, who has no such folder (a 404)`);
      assert.deepEqual([c.title(), c.headerUp(), c.shown()], [explorerTitle(null), false, ['upload_btn', 'mkdir_btn']],
        `${page}: the column's title the explorer's, this server's; no Keep a copy header; the folder's Upload and Create Folder`);
      await c.S.onBackButton();
      assert.deepEqual([c.S.peer(), c.moves.length, c.listed(), c.drawn.at(-1)], [null, 2, ['folder', 'demo/ALM/'], 'this server'],
        `${page}: the next Back, one folder up, on this server`);
    }
    // the explorer's root, this server's libraries
    const root = makeColumn({ dirs: [] });
    await browse(root, []);
    await openAlbum(root, SAM);
    await root.S.onBackButton();
    assert.deepEqual([root.S.peer(), root.moves, root.listed(), root.drawn.at(-1), root.S.state()],
      [null, ['Sam', 'this server'], ['folder', '/'], 'this server', ['fileExplorer']], 'over the library list: this server\'s libraries again, never Sam\'s');
  });

  test('from a page that followed a song home, over a connected server\'s folder: onto that server again, the folder listed there', async () => {
    const pages = [
      ['this server\'s song\'s album (the now-playing card)', (c) => openAlbum(c), 1],
      ['this server\'s song\'s artist (the now-playing card)', (c) => openArtist(c), 1],
      ['this server\'s artist from its album, Back twice', async (c) => { await openAlbum(c); await openArtist(c); }, 2],
    ];
    for (const [page, open, backs] of pages) {
      // Sam's '~' opens its one library, music
      const c = makeColumn({ dirs: [], peer: SAM });
      await browse(c, ['Rock'], SAM);
      await open(c);
      assert.deepEqual([c.S.peer(), c.moves], [null, ['this server']], `${page}: the page, home`);
      for (let i = 0; i < backs; i++) { await c.S.onBackButton(); }
      assert.deepEqual([c.S.peer(), c.moves, c.listed(), c.drawn.at(-1), c.S.dirs(), c.title(), c.shown()],
        [SAM, ['this server', 'Sam'], ['folder', 'music/Rock/'], 'Sam', ['music', 'Rock'], explorerTitle(SAM), []],
        `${page}: Back moves the app onto Sam, then lists its folder there — never asks this server, which has no such folder (a 404); no Upload or Create Folder on Sam's`);
    }
  });

  test('Back within one server never moves the app, whichever way its folder was opened: the explorer\'s root, the library \'~\' opened, a row', async () => {
    const c = makeColumn({ dirs: [], peer: SAM });
    await browse(c, ['Rock'], SAM);
    await openAlbum(c, SAM);
    await c.S.onBackButton();
    assert.deepEqual([c.listed(), c.drawn.at(-1)], [['folder', 'music/Rock/'], 'Sam'], 'Sam\'s album over its folder: the folder, on Sam');
    await c.S.onBackButton();
    assert.deepEqual([c.listed(), c.drawn.at(-1)], [['folder', 'music/'], 'Sam'], 'the library Sam\'s \'~\' opened');
    await c.S.onBackButton();
    assert.deepEqual([c.listed(), c.drawn.at(-1), c.S.state()], [['folder', '/'], 'Sam', ['fileExplorer']], 'Sam\'s root: its libraries');
    assert.deepEqual([c.S.peer(), c.moves], [SAM, []], 'never a move');
    // Sam's root under a page of this server's: onto Sam again
    await openAlbum(c);
    await c.S.onBackButton();
    assert.deepEqual([c.S.peer(), c.moves, c.listed(), c.drawn.at(-1)], [SAM, ['this server', 'Sam'], ['folder', '/'], 'Sam'], 'the root\'s entry is Sam\'s too');
  });

  test('from an artist\'s page, titled Albums: the column\'s title the explorer\'s again on the folder or the .m3u under it', async () => {
    const pages = [
      // [page, the column, open, Backs to the folder]
      ['this server\'s artist (the now-playing card)', {}, (c) => openArtist(c), 1],
      ['an artist from the album\'s page (its window\'s View artist), Back twice', {}, async (c) => { await openAlbum(c); await openArtist(c); }, 2],
      ['Sam\'s artist over Sam\'s folder', { dirs: ['music', 'Rock'], peer: SAM }, (c) => openArtist(c, SAM), 1],
    ];
    for (const [page, column, open, backs] of pages) {
      const c = makeColumn(column);
      await c.S.senddir();
      await open(c);
      assert.equal(c.title(), columnTitle('panel.albums', column.peer), `${page}: the artist's page`);
      for (let i = 0; i < backs; i++) { await c.S.onBackButton(); }
      assert.deepEqual([c.title(), c.S.state().pop(), c.moves], [explorerTitle(column.peer), 'fileExplorer', []],
        `${page}: back on the folder, the explorer's title (the server's name before it, a connected server's)`);
    }
    // an .m3u's songs under this server's artist
    const c = makeColumn();
    await c.S.senddir();
    await c.S.onFilePlaylistClick(m3uRow());
    await openArtist(c);
    await c.S.onBackButton();
    assert.deepEqual([c.title(), c.S.state().pop(), c.shown()], [explorerTitle(null), 'fileExplorer .m3u', []],
      'back on the .m3u\'s songs, the explorer\'s title; no Upload or Create Folder');
  });

  test('as before: Back from a folder or from an .m3u lists the folder holding it', async () => {
    const c = makeColumn();
    await c.S.senddir();
    c.S.handleDirClick(elWith({ 'data-directory': 'Live' }));
    await settle();
    assert.deepEqual(c.listed(), ['folder', 'demo/ALM/Free Instrumentals Vol.1/Live/']);
    await c.S.onBackButton();
    assert.deepEqual([c.listed(), c.S.dirs(), c.S.state().length], [FOLDER_LISTED, IN_FOLDER, 4], 'a folder');
    await c.S.onFilePlaylistClick(m3uRow());
    await c.S.onBackButton();
    assert.deepEqual([c.listed(), c.S.dirs(), c.S.state().length], [FOLDER_LISTED, IN_FOLDER, 4], 'an .m3u');
  });
});

describe('Back onto a list or a page, across servers', () => {
  // the now-playing card's album and artist (vp.js goToAlbum,
  // goToArtist), Sam's when the playing song is (`peer`)
  const openAlbum = async (c, peer) => { c.S.getAlbumsOnClick(nowPlayingAlbum(peer)); await settle(); };
  const openArtist = async (c, peer) => { c.S.getArtistz(nowPlayingArtist(peer)); await settle(); };
  // Each list or page Back draws again, as its nav entry, its row (a
  // connected server's carries its data-peer) or the search box opens it:
  // [what, open, what Back asks for it, its title's key, its state]
  const UNDER = [
    ['the Albums list', (c) => c.S.getAllAlbums(), 'albums', 'panel.albums', 'allAlbums'],
    ['the Artists list', (c) => c.S.getAllArtists(), 'artists', 'panel.artists', 'allArtists'],
    ['the Genres list', (c) => c.S.getAllGenres(), 'genres', 'panel.genres', 'allGenres'],
    // the search box's words, run (setupSearchPanel submits a term)
    ['a search', (c) => { c.els['search-term'].value = 'ALM'; c.S.setupSearchPanel('ALM'); }, 'search', 'panel.searchDB', 'searchPanel'],
    ['an artist\'s page', (c, peer) => c.S.getArtistz(elWith({ 'data-artist': 'ALM', ...onPeer(peer) })), 'artistAlbums', 'panel.albums', 'artist'],
    ['a genre\'s page', (c, peer) => c.S.getGenreSongsList(elWith({ 'data-genre': 'Jazz', ...onPeer(peer) })), 'genreSongs', 'panel.songs', 'genre'],
  ];
  // this server's alone: a connected server's are never browsed
  const PLAYLISTS = ['the Playlists', (c) => c.S.getAllPlaylists(), 'playlists', 'panel.playlists', 'allPlaylists'];

  test('from a page that followed a song onto a connected server: home first, the list or page under it drawn on this server under its own title', async () => {
    for (const [under, open, asks, key, state] of [...UNDER, PLAYLISTS]) {
      for (const [page, follow] of [['Sam\'s album', (c) => openAlbum(c, SAM)], ['Sam\'s artist', (c) => openArtist(c, SAM)]]) {
        const where = `${page} over ${under}`;
        const c = makeColumn({ dirs: [] });
        await open(c);
        await settle();
        await follow(c);
        assert.deepEqual([c.S.peer(), c.moves], [SAM, ['Sam']], `${where}: the page, on Sam`);
        await c.S.onBackButton();
        await settle();
        assert.deepEqual([c.S.peer(), c.moves, c.answered.at(-1), c.title(), c.S.state().at(-1), c.headerUp()],
          [null, ['Sam', 'this server'], [asks, 'this server'], columnTitle(key, null), state, false],
          `${where}: Back moves the app home (the switcher, the side-nav), then asks this server for it, titled as its own — never Sam`);
      }
    }
  });

  test('from a page that followed a song home, over a connected server\'s list or page: onto that server again, drawn there under its name', async () => {
    for (const [under, open, asks, key, state] of UNDER) {
      for (const [page, follow] of [['this server\'s album', (c) => openAlbum(c)], ['this server\'s artist', (c) => openArtist(c)]]) {
        const where = `${page} over Sam's ${under.replace(/^the |^an? /, '')}`;
        const c = makeColumn({ dirs: [], peer: SAM });
        await open(c, SAM);
        await settle();
        await follow(c);
        assert.deepEqual([c.S.peer(), c.moves], [null, ['this server']], `${where}: the page, home`);
        await c.S.onBackButton();
        await settle();
        assert.deepEqual([c.S.peer(), c.moves, c.answered.at(-1), c.title(), c.S.state().at(-1)],
          [SAM, ['this server', 'Sam'], [asks, 'Sam'], columnTitle(key, SAM), state],
          `${where}: Back moves the app onto Sam, then asks Sam for it, under Sam's name`);
      }
    }
  });

  test('an album\'s page under a page of another server\'s: drawn again on its own server, titled the albums\' under that server\'s name', async () => {
    // this server's album (from its Albums list), Sam's artist over it
    const c = makeColumn({ dirs: [] });
    await c.S.getAllAlbums();
    await settle();
    await openAlbum(c);
    await openArtist(c, SAM);
    assert.equal(c.title(), columnTitle('panel.albums', SAM), 'Sam\'s artist page');
    await c.S.onBackButton();
    await settle();
    assert.deepEqual([c.S.peer(), c.moves, c.answered.at(-1), c.title(), c.S.state()],
      [null, ['Sam', 'this server'], ['albumSongs', 'this server'], columnTitle('panel.albums', null), ['allAlbums', 'album']],
      'this server\'s album again, home, its title no longer Sam\'s');
    // Sam's album (from Sam's Albums list), this server's artist over it
    const sam = makeColumn({ dirs: [], peer: SAM });
    await sam.S.getAllAlbums();
    await settle();
    await openAlbum(sam, SAM);
    await openArtist(sam);
    await sam.S.onBackButton();
    await settle();
    assert.deepEqual([sam.S.peer(), sam.moves, sam.answered.at(-1), sam.title(), sam.S.state()],
      [SAM, ['this server', 'Sam'], ['albumSongs', 'Sam'], columnTitle('panel.albums', SAM), ['allAlbums', 'album']],
      'Sam\'s album again, on Sam');
  });

  test('as before: Back within one server never moves the app', async () => {
    for (const peer of [null, SAM]) {
      const by = peer ? peer.name : 'this server';
      for (const [under, open, asks, key, state] of peer ? UNDER : [...UNDER, PLAYLISTS]) {
        const c = makeColumn({ dirs: [], peer });
        await open(c, peer);
        await settle();
        await openAlbum(c, peer);
        await c.S.onBackButton();
        await settle();
        assert.deepEqual([c.moves, c.answered.at(-1), c.title(), c.S.state().at(-1)], [[], [asks, by], columnTitle(key, peer), state],
          `${by}'s album over ${under} on ${by}`);
      }
    }
  });
});

describe('Back onto Rated, Recently Played, Most Played, Recently Added or a playlist\'s page', () => {
  const openAlbum = async (c, peer) => { c.S.getAlbumsOnClick(nowPlayingAlbum(peer)); await settle(); };
  const openArtist = async (c, peer) => { c.S.getArtistz(nowPlayingArtist(peer)); await settle(); };
  // Each list as its nav entry opens it: [the list, open, what it asks,
  // its title's key, its state]
  const LISTS = [
    ['Rated', (c) => c.S.getRatedSongs(), 'rated', 'panel.starred', 'allRated'],
    ['Recently Played', (c) => c.S.getRecentlyPlayed(), 'recentlyPlayed', 'panel.recentlyPlayed', 'recentlyPlayed'],
    ['Most Played', (c) => c.S.getMostPlayed(), 'mostPlayed', 'panel.mostPlayed', 'mostPlayed'],
    ['Recently Added', (c) => c.S.getRecentlyAdded(), 'recentlyAdded', 'panel.recentlyAdded', 'recentlyAdded'],
  ];
  // The column's list as a browser keeps it: drawing it again starts it
  // at the top (the spinner is short), and each draw and scroll is logged.
  const watchList = (c) => {
    const log = [];
    let html = c.els.filelist.innerHTML;
    let top = c.els.filelist.scrollTop;
    Object.defineProperty(c.els.filelist, 'innerHTML', { get: () => html, set: (v) => { html = v; top = 0; log.push('draw'); } });
    Object.defineProperty(c.els.filelist, 'scrollTop', { get: () => top, set: (v) => { top = v; log.push(`scroll ${v}`); } });
    return log;
  };

  test('the list under the page left (an album or an artist from the now-playing card) drawn again as its nav entry opens it, where it was left — Back no longer stays on the page', async () => {
    for (const [list, open, asks, key, state] of LISTS) {
      for (const [page, follow] of [['an album', (c) => openAlbum(c)], ['an artist', (c) => openArtist(c)]]) {
        const where = `${page} over ${list}`;
        const c = makeColumn({ dirs: [] });
        await open(c);
        await settle();
        c.els.filelist.scrollTop = 130;
        await follow(c);
        await c.S.onBackButton();
        await settle();
        assert.deepEqual([c.answered.at(-1), c.title(), c.S.state(), c.els.filelist.scrollTop, c.moves],
          [[asks, 'this server'], columnTitle(key, null), [state], 130, []], `${where}: Back asks for the list again and draws it under its own title, where it was left`);
        await c.S.onBackButton();
        assert.deepEqual(c.S.state(), [state], `${where}: the list is the root; a further Back stays on it`);
      }
    }
  });

  test('Back waits for the list before it puts the list\'s scroll back', async () => {
    for (const [list, open] of LISTS) {
      const c = makeColumn({ dirs: [], slow: true });
      open(c);
      await settle();
      c.land();
      await settle();
      c.els.filelist.scrollTop = 130;
      c.S.getAlbumsOnClick(nowPlayingAlbum());
      await settle();
      c.land();
      await settle();
      const log = watchList(c);
      const back = c.S.onBackButton();
      await settle();
      c.land();
      await back;
      assert.deepEqual([c.els.filelist.scrollTop, log.slice(log.lastIndexOf('draw'))], [130, ['draw', 'scroll 130']],
        `${list}: the list drawn, then its scroll put back (${log.join(', ')})`);
    }
  });

  test('from a page that followed a song onto a connected server: home first for this server\'s own lists; Recently Added on its own server', async () => {
    for (const [list, open, asks, key, state] of LISTS) {
      const c = makeColumn({ dirs: [] });
      await open(c);
      await settle();
      await openAlbum(c, SAM);
      await c.S.onBackButton();
      await settle();
      assert.deepEqual([c.S.peer(), c.moves, c.answered.at(-1), c.title(), c.S.state()],
        [null, ['Sam', 'this server'], [asks, 'this server'], columnTitle(key, null), [state]],
        `Sam's album over ${list}: Back moves the app home, then draws this server's ${list}`);
    }
    // Sam's Recently Added (a connected server's own list), this server's
    // album over it
    const sam = makeColumn({ dirs: [], peer: SAM });
    await sam.S.getRecentlyAdded();
    await settle();
    await openAlbum(sam);
    await sam.S.onBackButton();
    await settle();
    assert.deepEqual([sam.S.peer(), sam.moves, sam.answered.at(-1), sam.title()],
      [SAM, ['this server', 'Sam'], ['recentlyAdded', 'Sam'], columnTitle('panel.recentlyAdded', SAM)], 'Sam\'s Recently Added again, on Sam');
  });

  test('a playlist\'s page under the page left: read again, its entry as it was (this server\'s); the next Back, the Playlists where they were left', async () => {
    for (const [page, follow, moves] of [['this server\'s album', (c) => openAlbum(c), []], ['Sam\'s album', (c) => openAlbum(c, SAM), ['Sam', 'this server']]]) {
      const c = makeColumn({ dirs: [] });
      await c.S.getAllPlaylists();
      await settle();
      c.els.filelist.scrollTop = 70;
      await c.S.onPlaylistClick(elWith({ 'data-playlistname': encodeURIComponent('Road trip') }));
      await settle();
      const entry = c.S.top();
      assert.deepEqual([entry.state, entry.name, entry.peer, entry.previousScroll], ['playlist', 'Road trip', null, 70], 'the playlist\'s entry, this server\'s');
      c.els.filelist.scrollTop = 40;
      await follow(c);
      await c.S.onBackButton();
      await settle();
      assert.deepEqual([c.S.peer(), c.moves, c.asked.filter(([kind]) => kind === 'playlist'), c.els.directoryName.innerHTML, c.S.state(), c.S.top(), c.els.filelist.scrollTop],
        [null, moves, [['playlist', 'Road trip'], ['playlist', 'Road trip']], 'Playlist: Road trip', ['allPlaylists', 'playlist'], entry, 40],
        `${page} over the playlist: Back reads the playlist again (on this server), its entry as it was, where it was left`);
      await c.S.onBackButton();
      await settle();
      assert.deepEqual([c.answered.at(-1), c.title(), c.S.state(), c.els.filelist.scrollTop],
        [['playlists', 'this server'], columnTitle('panel.playlists', null), ['allPlaylists'], 70], `${page}: the next Back, the Playlists, where they were left`);
    }
  });
});
