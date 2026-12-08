// The guest's page of a multiroom group (docs/multiroom-plan.md, section
// 5.2), without the page: what somebody does who was given an invite link
// and has no account here.
//
// The link is /remote/<code>. The code is traded for a guest token, once, and
// from then on this is a group as the page that plays it holds one
// (alpha/multiroom-core.js createGroup): the state followed, the queue
// mirrored, a click sent as a request. Beside it, the library of the account
// that invited, read the way the Jukebox's remote read it before this one.
//
// Two parts. createRemote() is the guest and its group. createBrowser() is
// the library as the page walks through it: which list is shown, what Back
// goes to, and which answer is the one that was asked for last (a slow one
// that comes after the guest has moved on is nobody's, and is dropped).
//
// A guest's token is good for as long as its invite lives. When the server
// answers anything with a 401 the invite has ended (it was ended, its time is
// up, its group is gone): the page says so and asks nothing more.
//
// No DOM, no Vue, no storage: group.html wires this to the page, and the unit
// test (test/unit/webapp-remote.test.mjs) drives it on node with a fetch and
// timers of its own. What is said leaves here as an i18n KEY with its params,
// and the server's own sentence beside it when it sent one. The page's words
// in English are here too (ENGLISH), for the moment before its dictionary
// has come: the page joins without waiting for it.
//
// A guest's phone may be an old one: nothing here that a browser of 2020
// does not have.

(function (root, factory) {
  if (typeof module === 'object' && module.exports) { module.exports = factory(require('../alpha/multiroom-core.js')); }
  else { root.REMOTE = factory(root.MULTIROOMCORE); }
}(typeof self !== 'undefined' ? self : this, function (core) {
  // An invite's code, as the server makes one (src/state/multiroom-invites.js).
  const CODE = /^[abcdefghjkmnpqrstuvwxyz23456789]{12}$/;
  // How long a volume set here stands in for the state's, so that the slider
  // does not jump back under the finger. The request, and the state that
  // follows it, are back well inside this.
  const HELD_MS = 1500;
  // Unmuted from a page that has never seen the group's volume: a quiet one.
  // (It is a whole house that gets louder, not one browser.)
  const QUIET_VOLUME = 20;
  const ERROR_WAIT_MS = 1000;
  const ERROR_WAIT_MAX_MS = 15000;
  const NOTHING = Object.freeze({ ok: false, status: 0, body: null, error: null });
  const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

  /** Call something of the page's so that a mistake in it stays its own. */
  function tell(fn, ...args) {
    try {
      fn(...args);
    } catch (err) {
      if (typeof console !== 'undefined' && typeof console.error === 'function') { console.error('remote: the page threw', err); }
    }
  }

  /** The invite's code in a page's address: the last part of …/remote/<code>. '' when there is none. */
  function codeOf(pathname) {
    const parts = String(pathname || '').split('/').filter((part) => part !== '');
    const last = parts.length >= 2 && parts[parts.length - 2].toLowerCase() === 'remote' ? parts[parts.length - 1] : '';
    return CODE.test(last) ? last : '';
  }

  /** A library path as the multiroom API takes it, from a folder as the file explorer names it ("/Music/Album/") and a name in it. */
  function libraryPath(folder, name) {
    return `${folder || ''}${name}`.replace(/^\/+/, '');
  }

  /** The last part of a library path: what a track is called when its tags say nothing. */
  function fileName(path) {
    return String(path || '').split('/').pop();
  }

  /**
   * A guest of a group.
   *   fetch, timers, clock   the browser's (the test's)
   *   base       what comes before "api/v1/…" from where the page is: '../'
   *   code       the invite's code, or '' when the address holds none
   *   onChange   () after anything the page shows has changed
   *   onNotice   (label, { error }) something to read; `error` is the
   *              server's own sentence when there is one
   *
   * What it holds, for the page to read:
   *   phase      'nocode'   the address has no invite in it
   *              'joining'  the code is being traded for a token
   *              'on'       in: the group is followed
   *              'ended'    the invite is no more
   *              'off'      the server takes no guests (`reason`: its sentence)
   *   trouble    the server is not answering just now (it is asked again by itself)
   *   playlist   the queue, as the page lists it (kept in place)
   *   view()     everything else the page shows
   *   ms()       where the group is in its track now
   */
  function createRemote({ fetch, timers, clock, base = '../', code, onChange = () => {}, onNotice = () => {} }) {
    const playlist = [];
    const self = { phase: code ? 'joining' : 'nocode', trouble: false, reason: null, token: '', gid: null, expiresAt: null, group: null, playlist };
    let stopped = false;
    let held = null;       // { value, until }: the volume this page set a moment ago
    let seen = null;       // the last volume above nothing this page has seen the group at, or set it to
    const titles = new Map();   // library path → what the page called a track it asked to queue

    const changed = () => { tell(onChange); };
    const say = (key, params, error) => { tell(onNotice, core.label(key, params), { error: error || null }); };
    const wait = (ms) => new Promise((resolve) => { timers.setTimeout(resolve, ms); });

    const api = core.createApi({ fetch, base: () => base, token: () => self.token });

    /** The invite is no more: the page says so, and nothing is asked again. (Once: check() comes here from 'on' only.) */
    function ended() {
      self.phase = 'ended';
      self.trouble = false;
      stopped = true;
      if (self.group) { self.group.stop(); }
      changed();
    }

    /** Every answer goes through here: a 401 to a guest that was in means its invite has ended. */
    function check(answer) {
      if (answer.status === 401 && self.phase === 'on') { ended(); }
      return answer;
    }

    /** A request that is not the multiroom API's: the library. Resolves like core's call(), and never rejects. */
    async function post(path, body) {
      const headers = { 'Content-Type': 'application/json' };
      if (self.token) { headers['x-access-token'] = self.token; }
      let response;
      try {
        response = await fetch(`${base}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
      } catch (_err) {
        return NOTHING;
      }
      let parsed = null;
      try { parsed = await response.json(); } catch (_err) { /* not JSON: the status says what it was */ }
      return {
        ok: response.ok === true,
        status: response.status,
        body: parsed,
        error: parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.error === 'string' ? parsed.error : null,
      };
    }

    /**
     * One read of the library. `wanted()` says whether the page still wants
     * the answer when it comes: what could not be read is said only then
     * (a list the guest has left is not complained about).
     */
    async function library(path, body, wanted = () => true) {
      if (self.phase !== 'on') { return NOTHING; }
      const answer = check(await post(path, body));
      if (!answer.ok && self.phase === 'on' && wanted()) { say(answer.status === 0 ? 'speakers.noticeOffline' : 'speakers.noticeRefused', undefined, answer.error); }
      return answer;
    }

    const makeSong = (item) => ({
      groupItem: item.id,
      path: item.path,
      title: item.title || fileName(item.path),
      artist: item.artist || null,
      album: item.album || null,
      art: item.art || null,
      durationMs: Number(item.durationMs) > 0 ? item.durationMs : null,
      error: false,
    });

    function begin() {
      self.group = core.createGroup({
        api: { call: (method, path, body, options) => api.call(method, path, body, options).then(check) },
        timers, clock,
        group: self.gid,
        playlist,
        makeSong,
        onChange: () => {
          const group = self.group ? self.group.group : null;
          if (group && typeof group.volume === 'number' && group.volume > 0) { seen = group.volume; }
          self.trouble = !!self.group && self.group.trouble !== null;
          changed();
        },
        onNotice: (label, detail) => {
          // (A group that is gone is shown where the group was, not said in passing: view().gone.)
          if (label && label.key === 'speakers.noticeGone') { return; }
          tell(onNotice, label, detail || { error: null });
        },
        // "Added" is said when the server has said so, for each track it took: a press is a request.
        onAdded: ({ files, ok, skipped }) => {
          const refused = new Set(ok ? skipped.map((entry) => entry.file) : files);
          // (A track that was pressed twice in one go is in there twice, and is said twice, by its name both times.)
          for (const file of files) {
            if (!refused.has(file)) { say('remote.added', { title: titles.get(file) || fileName(file) }); }
          }
          for (const file of files) { titles.delete(file); }
        },
      });
      self.group.start();
    }

    /** Trade the code for a token, and go in. A server that does not answer is asked again, further and further apart. */
    async function join() {
      for (let failures = 0; !stopped;) {
        const answer = await api.call('POST', '/guest/redeem', { code });
        if (stopped) { return; }
        const body = answer.body;
        if (answer.ok && body !== null && typeof body === 'object' && typeof body.token === 'string' && body.token !== '' && typeof body.group === 'string' && body.group !== '') {
          self.token = body.token;
          self.gid = body.group;
          self.expiresAt = Number(body.expiresAt) > 0 ? Number(body.expiresAt) : null;
          self.trouble = false;
          self.phase = 'on';
          begin();
          changed();
          return;
        }
        if (answer.status === 404 || answer.status === 401) {
          self.phase = 'ended';
          self.trouble = false;
          changed();
          return;
        }
        if (answer.status === 403) {
          self.phase = 'off';
          self.reason = answer.error;
          self.trouble = false;
          changed();
          return;
        }
        failures += 1;
        self.trouble = true;
        changed();
        await wait(Math.max(answer.retryAfterMs || 0, Math.min(ERROR_WAIT_MS * 2 ** (failures - 1), ERROR_WAIT_MAX_MS)));
      }
    }

    let joined = null;
    /** Once: a second call is answered with the first one's promise. */
    function start() {
      if (joined === null) { joined = self.phase === 'joining' ? join() : Promise.resolve(); }
      return joined;
    }

    function stop() {
      stopped = true;
      if (self.group) { self.group.stop(); }
    }

    const live = () => (self.phase === 'on' && self.group ? self.group : null);
    const stateGroup = () => (self.group ? self.group.group : null);

    function volumeNow() {
      if (held !== null && clock() < held.until) { return held.value; }
      const group = stateGroup();
      return group && typeof group.volume === 'number' ? group.volume : null;
    }

    function setVolume(raw) {
      const group = live();
      if (group === null) { return null; }
      const value = Math.max(0, Math.min(100, Math.round(Number(raw) || 0)));
      held = { value, until: clock() + HELD_MS };
      if (value > 0) { seen = value; }
      group.setVolume(value);
      // When the hold is over (and was not begun anew meanwhile) the state's volume is what is
      // shown again: the page is told, since nothing else has changed.
      timers.setTimeout(() => {
        if (!stopped && clock() >= held.until) { changed(); }
      }, HELD_MS);
      changed();
      return value;
    }

    /** What the page shows, besides the queue. */
    function view() {
      const group = stateGroup();
      const current = group && group.current ? group.current : null;
      const volume = volumeNow();
      return {
        phase: self.phase,
        trouble: self.trouble,
        reason: self.reason,
        // The group is not there any more (and the invite, for all this page knows, still is).
        gone: self.phase === 'on' && !!self.group && self.group.gone === true,
        name: group ? group.name : '',
        playing: !!group && group.state === 'playing',
        current: current === null ? null : {
          id: current.id,
          title: current.title || fileName(current.path),
          artist: current.artist || null,
          album: current.album || null,
          art: current.art || null,
          durationMs: Number(current.durationMs) > 0 ? current.durationMs : 0,
        },
        index: self.group ? self.group.current : -1,
        volume,
        // A group none of whose speakers lets the server set its volume has none to set.
        canVolume: !!group && typeof group.volume === 'number',
        listening: group ? Number(group.listening) || 0 : 0,
      };
    }

    return Object.assign(self, {
      start,
      stop,
      view,
      ms: () => (self.group ? self.group.ms() : 0),
      /** The address of a cover, with the token a picture cannot send any other way. */
      artUrl: (file) => (file && self.token ? `${base}album-art/${encodeURIComponent(file)}?compress=s&token=${encodeURIComponent(self.token)}` : null),

      // ── the library, as the account that invited may read it ──
      // (`wanted`: see library(). The browser below passes it; left out, the answer is always wanted.)
      explore: (directory, wanted) => library('api/v1/file-explorer', { directory: directory || '' }, wanted),
      albums: (wanted) => library('api/v1/db/albums', {}, wanted),
      /**
       * The tracks of an album. `albumArtist` is whose album it is, as a list
       * of albums or a search gave it (a compilation's is "Various Artists":
       * no track is BY that, so it is not sent as `artist`). `artist` narrows
       * the album to one artist's tracks on it: where the guest came by that
       * artist's page.
       */
      albumSongs: ({ album, albumArtist = null, artist = null, year = null }, wanted) => {
        const body = { album };
        if (albumArtist) { body.album_artist = albumArtist; }
        if (artist) { body.artist = artist; }
        if (year) { body.year = year; }
        return library('api/v1/db/album-songs', body, wanted);
      },
      artists: (wanted) => library('api/v1/db/artists', {}, wanted),
      artistAlbums: (artist, wanted) => library('api/v1/db/artists-albums', { artist }, wanted),
      search: (query, wanted) => library('api/v1/db/search', { search: query }, wanted),

      // ── the group ──
      /** Queue a track by its library path; in an empty queue it starts by itself (the server decides). */
      add(path, title) {
        const group = live();
        const clean = typeof path === 'string' ? path.replace(/^\/+/, '') : '';
        if (group === null || clean === '') { return false; }
        // (What the page called it, for when the server says it is queued; one it gave no name is
        // called by its file's. Kept for so many: a guest that presses faster than the server
        // answers does not make this grow without end.)
        if (titles.size >= 500) { titles.clear(); }
        if (typeof title === 'string' && title !== '') { titles.set(clean, title); }
        group.add(clean, { start: true });
        return true;
      },
      remove: (index) => (live() ? live().remove(index) : false),
      playAt: (index) => (live() ? live().playAt(index) : false),
      playPause() {
        const group = live();
        if (group === null || !group.group) { return; }
        if (group.group.state === 'playing') { group.pause(); } else { group.play(); }
      },
      next() { if (live()) { live().next(); } },
      previous() { if (live()) { live().previous(); } },
      /** Go to this fraction (0 to 1) of the track the group is on. */
      seekToFraction(fraction) {
        const group = live();
        const total = group && group.group && group.group.current ? Number(group.group.current.durationMs) : 0;
        if (group === null || !(total > 0) || !Number.isFinite(fraction)) { return; }
        group.seekTo(Math.max(0, Math.min(1, fraction)) * total);
      },
      setVolume,
      /** To nothing; and from nothing, back to the last volume this page has seen the group at (a quiet one, where it has seen none). */
      toggleMute() {
        const now = volumeNow();
        if (now === null) { return; }
        setVolume(now > 0 ? 0 : (seen !== null ? seen : QUIET_VOLUME));
      },
    });
  }

  // ── the library, as the page walks through it ─────────────────────────────

  // The lists there are, and which tab each belongs to.
  const TAB_OF = { files: 'files', albums: 'albums', albumSongs: 'albums', artists: 'artists', artistAlbums: 'artists', search: 'search', queue: 'queue' };

  /**
   * Which list of the library the page shows, and how it got there.
   *   remote     createRemote()
   *   onChange   () after anything here has changed
   *
   * What it holds, for the page to read:
   *   view       'files' | 'albums' | 'albumSongs' | 'artists' | 'artistAlbums' | 'search' | 'queue'
   *   items      what the list holds: see each loader
   *   loading    a list has been asked for and has not come
   *   folder     the folders gone into, by name ('files')
   *   album      { name, albumArtist, artist, year } of the album whose tracks are shown
   *   artist     the artist whose albums are shown
   *   results    what a search found: { artists, albums, title, files }, or null
   *   canGoBack, tab, title()
   *
   * ONE list is wanted at a time: the one that was asked for last. An answer
   * that comes after the guest has gone somewhere else is dropped whole. It
   * is not shown, it sets no title, and it says nothing if it failed: shown,
   * a folder's files would stand under "Albums" as albums to be pressed.
   */
  function createBrowser({ remote, onChange = () => {} }) {
    const self = { view: 'files', items: [], loading: false, folder: [], album: null, artist: null, results: null };
    const history = [];   // what Back goes to: { view, items, album, artist, results }
    let asked = 0;        // the number of the list that was asked for last

    const changed = () => { tell(onChange); };

    /** Whatever was on its way is nobody's from here on. */
    function settle() {
      asked += 1;
      self.loading = false;
    }

    /**
     * Ask for a list. Resolves with the answer's body, null when it could not
     * be read, and `undefined` when the page has asked for another list
     * meanwhile: then nothing may be done with it.
     */
    async function load(ask) {
      asked += 1;
      const mine = asked;
      self.loading = true;
      changed();
      const answer = await ask(() => mine === asked);
      if (mine !== asked) { return undefined; }
      self.loading = false;
      return answer.ok ? answer.body : null;
    }

    /** What Back goes to, as it stands now. */
    const here = () => ({ view: self.view, items: self.items, album: self.album, artist: self.artist, results: self.results });

    async function loadFiles() {
      const directory = self.folder.map((name) => `${name}/`).join('');
      const body = await load((wanted) => remote.explore(directory, wanted));
      if (body === undefined) { return; }
      const ok = body !== null && typeof body === 'object' && Array.isArray(body.directories) && Array.isArray(body.files);
      self.items = !ok ? [] : [
        ...body.directories.filter((entry) => entry && typeof entry.name === 'string').map((entry) => ({ type: 'directory', name: entry.name })),
        ...body.files.filter((entry) => entry && typeof entry.name === 'string').map((entry) => ({ type: 'file', name: entry.name, path: libraryPath(body.path, entry.name) })),
      ];
      changed();
    }

    /** A tab was pressed: its first list, with nothing to go back to. */
    function open(view) {
      if (!has(TAB_OF, view) || TAB_OF[view] !== view) { return Promise.resolve(); }
      settle();
      history.length = 0;
      Object.assign(self, { view, items: [], folder: [], album: null, artist: null, results: null });
      changed();
      if (view === 'files') { return loadFiles(); }
      if (view === 'albums' || view === 'artists') {
        return (async () => {
          const body = await load((wanted) => (view === 'albums' ? remote.albums(wanted) : remote.artists(wanted)));
          if (body === undefined) { return; }
          const list = body !== null && typeof body === 'object' ? body[view] : null;
          self.items = Array.isArray(list) ? list : [];
          changed();
        })();
      }
      return Promise.resolve();
    }

    /** Back: out of a folder, or to the list this one was come to from. */
    function back() {
      if (self.view === 'files' && self.folder.length > 0) {
        self.folder = self.folder.slice(0, -1);
        return loadFiles();
      }
      const to = history.pop();
      if (to === undefined) { return Promise.resolve(); }
      settle();
      Object.assign(self, to);
      changed();
      return Promise.resolve();
    }

    /** A folder of the list was pressed. */
    function enter(name) {
      if (self.view !== 'files' || typeof name !== 'string' || name === '') { return Promise.resolve(); }
      self.folder = [...self.folder, name];
      return loadFiles();
    }

    /**
     * An album was pressed: its tracks. `album` is { name, album_artist, year }
     * as a list of albums or a search gave it. From an artist's albums the
     * tracks are that artist's on it, as on the web app's own artist page.
     *
     * An artist's tracks that are on no album are one card with no name
     * (`name: null`, the last of an artist's albums: src/api/db.js). They are
     * asked for as that artist's tracks on no album. Anywhere else a card
     * with no name is no album to open.
     */
    async function openAlbum(album) {
      if (!album) { return; }
      const from = self.view;
      const loose = album.name === null && from === 'artistAlbums';
      if (typeof album.name !== 'string' && !loose) { return; }
      const wanted = loose
        ? { album: null, albumArtist: null, artist: self.artist, year: null }
        : { album: album.name, albumArtist: album.album_artist || null, artist: from === 'artistAlbums' ? self.artist : null, year: album.year || null };
      const was = here();
      const body = await load((still) => remote.albumSongs(wanted, still));
      if (body === undefined) { return; }
      history.push(was);
      self.items = (Array.isArray(body) ? body : []).filter((song) => song && typeof song.filepath === 'string');
      self.album = { name: wanted.album, albumArtist: wanted.albumArtist, artist: wanted.artist, year: wanted.year };
      self.view = 'albumSongs';
      changed();
    }

    /** An artist was pressed: its albums. */
    async function openArtist(artist) {
      if (typeof artist !== 'string' || artist === '') { return; }
      const was = here();
      const body = await load((still) => remote.artistAlbums(artist, still));
      if (body === undefined) { return; }
      history.push(was);
      self.items = body !== null && typeof body === 'object' && Array.isArray(body.albums) ? body.albums : [];
      self.artist = artist;
      self.view = 'artistAlbums';
      changed();
    }

    /** What the server found for these words (src/api/search.js), as the page lists it. */
    async function search(words) {
      const query = typeof words === 'string' ? words.trim() : '';
      if (query === '' || self.view !== 'search') { return; }
      const body = await load((still) => remote.search(query, still));
      if (body === undefined) { return; }
      const rows = (value) => (Array.isArray(value) ? value.filter((row) => row !== null && typeof row === 'object') : []);
      // A song is its library path and a name to show. A file's name there is its whole path: the last part of it is shown.
      const songs = (value, byPath) => rows(value).filter((row) => typeof row.filepath === 'string' && row.filepath !== '')
        .map((row) => ({ path: row.filepath, name: !byPath && typeof row.name === 'string' && row.name !== '' ? row.name : fileName(row.filepath) }));
      self.results = body === null || typeof body !== 'object' ? null : {
        artists: rows(body.artists).map((row) => row.name).filter((name) => typeof name === 'string' && name !== ''),
        albums: rows(body.albums).filter((row) => typeof row.name === 'string').map((row) => ({ name: row.name, album_artist: row.album_artist || null, year: row.year || null })),
        title: songs(body.title, false),
        files: songs(body.files, true),
      };
      changed();
    }

    // (Read as they are now, each time: defined, not copied in with the rest below.)
    Object.defineProperties(self, {
      /** Is there somewhere for Back to go? */
      canGoBack: { get: () => history.length > 0 || (self.view === 'files' && self.folder.length > 0) },
      /** Which tab the list that is shown belongs to: the one the guest came in by, which is where Back ends up. */
      tab: { get: () => TAB_OF[history.length > 0 ? history[0].view : self.view] },
    });
    return Object.assign(self, {
      open,
      back,
      enter,
      openAlbum,
      openArtist,
      search,
      /** The words over the list: { text } as a name says them, or { key } for the page's dictionary. Null where there are none. */
      title() {
        switch (self.view) {
          case 'files': return self.folder.length > 0 ? { text: self.folder[self.folder.length - 1] } : { key: 'nav.fileExplorer' };
          case 'albums': return { key: 'nav.albums' };
          case 'albumSongs': return self.album && self.album.name ? { text: self.album.name } : { key: 'remote.unknownAlbum' };
          case 'artists': return { key: 'nav.artists' };
          case 'artistAlbums': return self.artist ? { text: self.artist } : { key: 'nav.albums' };
          default: return null;
        }
      },
    });
  }

  // Every i18n key the guest's page and this file ask for. The unit test
  // holds it to the two files' own text and to the twelve dictionaries.
  const KEYS = Object.freeze([
    'remote.title', 'remote.joining', 'remote.ended', 'remote.endedHelp', 'remote.noCode', 'remote.off',
    'remote.tabFiles', 'remote.queue', 'remote.unknownAlbum', 'remote.searchPlaceholder', 'remote.searchNone', 'remote.queueEmpty',
    'remote.remove', 'remote.previous', 'remote.play', 'remote.pause', 'remote.next', 'remote.themeLight', 'remote.themeDark',
    'remote.added', 'remote.nobody', 'remote.back',
    // shared with the web app's own pages
    'nav.fileExplorer', 'nav.albums', 'nav.artists', 'nav.search', 'nav.songs',
    'speakers.badge', 'speakers.trouble', 'speakers.noticeGone', 'speakers.noticeOffline', 'speakers.noticeRefused',
    'speakers.volume', 'speakers.mute', 'speakers.unmute',
  ]);

  // Those words in English, as webapp/locales/en.json has them (the unit
  // test holds the two together). The page joins as it starts and asks for
  // its dictionary beside that: what it says before the dictionary has come,
  // and what it would say if none ever came, is this, not the name of a key.
  const ENGLISH = Object.freeze({
    'remote.title': 'mStream Remote',
    'remote.joining': 'Connecting…',
    'remote.ended': 'This invite has ended.',
    'remote.endedHelp': 'Ask whoever invited you for a new link.',
    'remote.noCode': 'This link has no invite in it.',
    'remote.off': 'This server is not taking guests right now.',
    'remote.tabFiles': 'Files',
    'remote.queue': 'Queue',
    'remote.unknownAlbum': 'Unknown album',
    'remote.searchPlaceholder': 'Search music…',
    'remote.searchNone': 'No results found.',
    'remote.queueEmpty': 'The queue is empty. Add something from the other tabs.',
    'remote.remove': 'Remove from the queue',
    'remote.previous': 'Previous',
    'remote.play': 'Play',
    'remote.pause': 'Pause',
    'remote.next': 'Next',
    'remote.themeLight': 'Switch to light mode',
    'remote.themeDark': 'Switch to dark mode',
    'remote.added': 'Added to the queue: {{title}}',
    'remote.nobody': 'No speaker is playing this group right now.',
    'remote.back': 'Back',
    'nav.fileExplorer': 'File Explorer',
    'nav.albums': 'Albums',
    'nav.artists': 'Artists',
    'nav.search': 'Search',
    'nav.songs': 'Songs',
    'speakers.badge': 'Group: {{name}}',
    'speakers.trouble': 'The server is not answering. Trying again…',
    'speakers.noticeGone': 'This group is no longer there.',
    'speakers.noticeOffline': 'The server did not answer.',
    'speakers.noticeRefused': 'That could not be done.',
    'speakers.volume': 'Volume',
    'speakers.mute': 'Mute',
    'speakers.unmute': 'Unmute',
  });

  /**
   * What the page says for a key. `translate` is the dictionary's own
   * (I18N.t), which gives a key back as it is when it has no word for it:
   * then, and when there is no dictionary to ask, the English above, with
   * its params filled in the way the dictionaries fill them.
   */
  function words(translate, key, params) {
    let said = key;
    try {
      said = translate(key, params);
    } catch (_err) {
      // A dictionary that cannot be asked is one that has no word for it.
    }
    if (said !== key || !has(ENGLISH, key)) { return said; }
    return ENGLISH[key].replace(/\{\{(\w+)\}\}/g, (whole, name) => (params && has(params, name) ? String(params[name]) : whole));
  }

  // The languages there is a dictionary for (webapp/locales/languages.json).
  // A browser that speaks another is given English, and the page says that it
  // is English: what is read aloud is read by the rules of the language the
  // page says it is in.
  const LANGUAGES = Object.freeze(['de', 'en', 'es', 'fr', 'it', 'ja', 'ko', 'nl', 'pl', 'pt', 'ru', 'zh']);
  const languageFor = (wanted) => {
    const lang = String(wanted || '').split('-')[0].toLowerCase();
    return LANGUAGES.indexOf(lang) === -1 ? 'en' : lang;
  };

  return { createRemote, createBrowser, codeOf, libraryPath, fileName, words, languageFor, KEYS, ENGLISH, LANGUAGES, HELD_MS, QUIET_VOLUME };
}));
