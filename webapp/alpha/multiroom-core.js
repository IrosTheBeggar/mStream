// Multiroom, as the web app talks to it (docs/multiroom-plan.md, section
// 5.1): the HTTP API under /api/v1/multiroom, the state as a long-poll, a
// group's queue mirrored into the list the player's page shows, and what the
// Speakers panel draws. No DOM, no Vue, no storage: the group page's player
// (assets/js/mstream.group-player.js) and the panel (alpha/speakers.js) wire
// it to the app, and the unit test (test/unit/webapp-multiroom-core.test.mjs)
// drives it on node with a fetch and timers of its own.
//
// THE SERVER OWNS THE QUEUE. Several pages and phones may edit one group at
// once, so nothing here is decided locally: a click sends a request, the
// state says a moment later what became of it, and the list is rebuilt from
// the server's. Requests leave in the order they were made, one at a time,
// and tracks queued in one go (a whole album) leave as one request.
//
// Text never leaves here as English: a label is an i18n KEY with its params
// ({ key, params }); the caller translates and escapes. What the SERVER
// refused with is its own sentence, shown as it came, as everywhere in the
// web app.

(function (root, factory) {
  if (typeof module === 'object' && module.exports) { module.exports = factory(); }
  else { root.MULTIROOMCORE = factory(); }
}(typeof self !== 'undefined' ? self : this, function () {
  const PREFIX = 'api/v1/multiroom';
  // A page of the queue, and the most tracks one request may add: the server's
  // own numbers (src/multiroom/groups.js MAX_QUEUE_PAGE, src/api/multiroom-items.js MAX_FILES).
  const QUEUE_PAGE = 500;
  const ADD_AT_ONCE = 1000;
  // After an answer that is not the state: wait, twice as long each time.
  // (The server holds an error back a second as well, and says so in
  // Retry-After. This is for a server that is not there at all.)
  const ERROR_WAIT_MS = 1000;
  const ERROR_WAIT_MAX_MS = 15000;
  // A queue that is edited while it is read is read again, so many times.
  const QUEUE_TRIES = 4;
  // A slider that is dragged says a new value many times a second. One
  // request at a time, the latest value after it.
  const VOLUME_EVERY_MS = 120;
  // The same for a place in the track (a key held down, a bar that is dragged).
  const SEEK_EVERY_MS = 150;
  const REPEAT_AFTER = { off: 'all', all: 'one', one: 'off' };

  function label(key, params) { return params ? { key, params } : { key }; }

  /**
   * Call something of the page's (what it does with a state, a listener) so
   * that a mistake in it stays its own. The loops in here go on for as long
   * as the page lives: one exception out of a callback, left to fly, would
   * end the loop that called it, and the page would stand still on its last
   * state with nothing to say so.
   */
  function tell(fn, ...args) {
    try {
      fn(...args);
    } catch (err) {
      if (typeof console !== 'undefined' && typeof console.error === 'function') { console.error('multiroom: a listener threw', err); }
    }
  }

  // ── the API ───────────────────────────────────────────────────────────────

  /**
   * The multiroom API as a page asks it.
   *   fetch   the browser's
   *   base    () => what comes before "api/v1/…": '' on the server's own page
   *   token   () => the login token, or '' on a server with no accounts
   * call(method, path, body, { signal }) resolves, and never rejects, with
   *   { ok, status, body, error, aborted, retryAfterMs }
   * `status` 0: the request did not get there, or no answer came back.
   * `error` is the server's sentence when it sent one. A body is strict JSON:
   * a number goes as a number.
   */
  function createApi({ fetch, base, token }) {
    async function call(method, path, body, options) {
      const headers = {};
      const key = token();
      if (key) { headers['x-access-token'] = key; }
      const init = { method, headers };
      if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(body);
      }
      if (options && options.signal) { init.signal = options.signal; }
      let response;
      try {
        response = await fetch(`${base()}${PREFIX}${path}`, init);
      } catch (err) {
        return { ok: false, status: 0, body: null, error: null, aborted: !!(err && err.name === 'AbortError'), retryAfterMs: null };
      }
      let parsed = null;
      try { parsed = await response.json(); } catch (_err) { /* not JSON: the status says what it was */ }
      const after = response.headers && typeof response.headers.get === 'function' ? Number(response.headers.get('Retry-After')) : NaN;
      return {
        ok: response.ok === true,
        status: response.status,
        body: parsed,
        error: parsed !== null && typeof parsed === 'object' && typeof parsed.error === 'string' ? parsed.error : null,
        aborted: false,
        retryAfterMs: Number.isFinite(after) && after > 0 ? Math.min(after, 60) * 1000 : null,
      };
    }
    return { call };
  }

  // ── the state, followed ───────────────────────────────────────────────────

  /**
   * Follows the state: asks, is answered when it has changed, asks again.
   *   api        createApi()
   *   timers     { setTimeout, clearTimeout }
   *   clock      () => this page's clock in ms (for how old an answer is)
   *   onState    (answer, receivedAt) for every state: answer = { rev, now, state }
   *   onTrouble  (answer) for every answer that is not a state; (null) when a
   *              state has come again after one
   * start(), stop(), refresh(): ask plainly, now (after a request of our own:
   * the long-poll would tell it too, a moment later). running: is it?
   *
   * The revision is the server's and is only ever sent back, never compared.
   * Which of two answers is the newer is told by the server's clock in them.
   */
  function createFollower({ api, timers, clock, onState, onTrouble }) {
    let generation = 0;     // a stop makes the loop that is running let go
    let running = false;
    let rev = null;
    let newest = -Infinity; // the server's clock in the newest answer taken
    let dropped = false;    // the answer before this one was not taken, as overtaken
    let failures = 0;
    let abort = null;       // of the request the loop has out
    let wake = null;        // ends the wait after a failure

    function take(answer, fromLoop) {
      const body = answer.body;
      if (!answer.ok || body === null || typeof body !== 'object' || typeof body.rev !== 'number'
        || body.state === null || typeof body.state !== 'object' || !Array.isArray(body.state.groups) || !Array.isArray(body.state.speakers)) {
        return false;
      }
      // An answer that was overtaken on its way (the long-poll's, by a plain
      // ask's that came back first; a plain ask's, by one made after it) is
      // not put over a newer one. Of the LOOP's answers, one in a row: the
      // next is taken whatever its clock says. A server whose clock was set
      // back (NTP, a restart) says an earlier time in every answer from then
      // on, and with each of them dropped the loop would ask again at once,
      // for as long as the clock took to catch up. A plain ask's answer never
      // gets that pass: it makes no loop, and with it the state could go
      // back a step (a newer plain answer taken, an older one dropped, and
      // then the long-poll's, older than the first, taken).
      if (typeof body.now === 'number' && body.now < newest && !(fromLoop && dropped)) {
        if (fromLoop) { dropped = true; }
        return true;
      }
      dropped = false;
      if (typeof body.now === 'number') { newest = body.now; }
      rev = body.rev;
      tell(onState, body, clock());
      return true;
    }

    async function loop(mine) {
      while (running && mine === generation) {
        abort = typeof AbortController === 'function' ? new AbortController() : null;
        // After trouble it asks plainly: a server that is back says so at
        // once, and not when something next changes on it (a long-poll that
        // has nothing new to tell is held for most of half a minute).
        const answer = await api.call('GET', rev === null || failures > 0 ? '/state' : `/state?since=${rev}`, undefined, { signal: abort ? abort.signal : undefined });
        abort = null;
        if (!running || mine !== generation) { return; }
        if (take(answer, true)) {
          if (failures > 0) {
            failures = 0;
            tell(onTrouble, null);
          }
          continue;
        }
        failures += 1;
        tell(onTrouble, answer);
        const wait = Math.max(answer.retryAfterMs || 0, Math.min(ERROR_WAIT_MS * 2 ** (failures - 1), ERROR_WAIT_MAX_MS));
        await new Promise((resolve) => {
          const timer = timers.setTimeout(() => { wake = null; resolve(); }, wait);
          wake = () => { timers.clearTimeout(timer); wake = null; resolve(); };
        });
      }
    }

    function start() {
      if (running) { return; }
      running = true;
      generation += 1;
      loop(generation);
    }

    function stop() {
      if (!running) { return; }
      running = false;
      generation += 1;
      if (abort) { abort.abort(); }
      if (wake) { wake(); }
    }

    async function refresh() {
      const answer = await api.call('GET', '/state');
      if (running) { take(answer, false); }
      return answer;
    }

    return { start, stop, refresh, get running() { return running; }, get failures() { return failures; } };
  }

  /**
   * Where a group is in its track, in ms, at `localNow` of this page's clock.
   * A playing group has moved on since its state was taken: by what the
   * server's clock says passed before it answered, and by what this page's
   * clock says passed since the answer came.
   */
  function positionMs(group, answer, receivedAt, localNow) {
    if (!group) { return 0; }
    let ms = Number(group.positionMs) || 0;
    if (group.state === 'playing' && answer && answer.state) {
      ms += Math.max(0, (Number(answer.now) || 0) - (Number(answer.state.at) || 0)) + Math.max(0, localNow - receivedAt);
    }
    const total = group.current && Number(group.current.durationMs) > 0 ? group.current.durationMs : null;
    return total === null ? ms : Math.min(ms, total);
  }

  // ── the queue, mirrored ───────────────────────────────────────────────────

  /**
   * The whole queue of a group, a page at a time. Resolves with
   *   { ok: true, rev, items, current, repeat, shuffle }
   * or { ok: false, answer } with the answer that was not a page (null when
   * the queue would not hold still).
   */
  async function fetchQueue(api, gid) {
    for (let attempt = 0; attempt < QUEUE_TRIES; attempt++) {
      const items = [];
      let first = null;
      let moved = false;
      for (;;) {
        const answer = await api.call('GET', `/groups/${encodeURIComponent(gid)}/queue?from=${items.length}&limit=${QUEUE_PAGE}`);
        const page = answer.body;
        if (!answer.ok || page === null || typeof page !== 'object' || !Array.isArray(page.items)) { return { ok: false, answer }; }
        // Edited between two pages: what was read of it is of a queue that is no more.
        if (first !== null && page.rev !== first.rev) {
          moved = true;
          break;
        }
        if (first === null) { first = page; }
        for (const item of page.items) { items.push(item); }
        if (items.length >= page.size || page.items.length === 0) { break; }
      }
      if (!moved) { return { ok: true, rev: first.rev, items, current: first.current, repeat: first.repeat, shuffle: first.shuffle }; }
    }
    return { ok: false, answer: null };
  }

  /** A library path as the web app keeps it in a song's `filepath`: the three characters a URL would misread are escaped (vp.js addSongWizard). */
  function escapePath(path) {
    return String(path).replace(/%/g, '%25').replace(/#/g, '%23').replace(/\?/g, '%3F');
  }

  /** The library path of a song the web app is queueing: as the server takes it, no leading slash. */
  function pathOfSong(song) {
    const raw = song && (song.rawFilePath || song.filepath);
    if (typeof raw !== 'string' || raw === '') { return null; }
    return raw.charAt(0) === '/' ? raw.slice(1) : raw;
  }

  /** A queue item of the server's as a song of the web app's list. */
  function songFromItem(item, { base, token }) {
    const escaped = escapePath(item.path);
    return {
      url: `${base}media/${escaped}?${token ? `token=${token}` : ''}`,
      rawFilePath: item.path,
      filepath: escaped,
      metadata: {
        title: item.title || null,
        artist: item.artist || null,
        album: item.album || null,
        'album-art': item.art || null,
      },
      authToken: token,
      error: false,
      // Which item of the server's queue this is. Every request about it names it by this.
      groupItem: item.id,
      queuedBy: item.by || null,
      durationMs: Number(item.durationMs) > 0 ? item.durationMs : null,
    };
  }

  /**
   * Make `playlist` the server's queue, in place and in one step (the list is
   * one that Vue watches). A song that is already there for an item is kept as
   * the object it is: the page may have looked up more about it since.
   * Returns the ids, in order.
   */
  function reconcile(playlist, items, make) {
    const have = new Map();
    for (const song of playlist) {
      if (song && typeof song.groupItem === 'string') { have.set(song.groupItem, song); }
    }
    const next = items.map((item) => have.get(item.id) || make(item));
    playlist.splice(0, playlist.length, ...next);
    return items.map((item) => item.id);
  }

  /**
   * What one drag did to the list: { id, to } for the one item that is not
   * where the server has it, `to` its index now. Null when the two orders are
   * the same, and `undefined` when they differ by more than one move (then
   * the server's order is put back).
   */
  function movedItem(serverIds, localIds) {
    if (serverIds.length !== localIds.length) { return undefined; }
    let first = 0;
    while (first < serverIds.length && serverIds[first] === localIds[first]) { first += 1; }
    if (first === serverIds.length) { return null; }
    let last = serverIds.length - 1;
    while (last > first && serverIds[last] === localIds[last]) { last -= 1; }
    const same = (a, from, b, at, n) => { for (let i = 0; i < n; i++) { if (a[from + i] !== b[at + i]) { return false; } } return true; };
    const n = last - first;
    // It came up: what is at `first` now was at `last`, and the rest moved down by one.
    if (localIds[first] === serverIds[last] && same(localIds, first + 1, serverIds, first, n)) { return { id: localIds[first], to: first }; }
    // It went down: what is at `last` now was at `first`, and the rest moved up by one.
    if (localIds[last] === serverIds[first] && same(localIds, first, serverIds, first + 1, n)) { return { id: localIds[last], to: last }; }
    return undefined;
  }

  // ── requests, one after the other ─────────────────────────────────────────

  /**
   * One value that changes fast (a volume slider): `send(value)` is called
   * with one value at a time, and at most every `everyMs`; of what was set
   * meanwhile only the last goes. set(value) says it; idle resolves when
   * nothing is waiting or on its way.
   */
  function createLatest({ send, timers, everyMs = VOLUME_EVERY_MS }) {
    let pending = null;      // { value } set and not sent yet
    let busy = false;
    let settle = [];
    async function pump() {
      if (busy) { return; }
      busy = true;
      while (pending !== null) {
        const { value } = pending;
        pending = null;
        try { await send(value); } catch (_err) { /* what a request made of it is the caller's to say */ }
        await new Promise((resolve) => { timers.setTimeout(resolve, everyMs); });
      }
      busy = false;
      for (const done of settle.splice(0)) { done(); }
    }
    return {
      set(value) { pending = { value }; pump(); },
      get idle() { return busy || pending !== null ? new Promise((resolve) => { settle.push(resolve); }) : Promise.resolve(); },
    };
  }

  /**
   * A group, as the page that plays it holds it: the state followed, the
   * queue mirrored into `playlist`, and every command.
   *
   *   api          createApi()
   *   timers       { setTimeout, clearTimeout }
   *   clock        () => this page's clock, ms
   *   group        the group's id, or 'default' for the account's own
   *   playlist     the array the page shows (kept in place)
   *   makeSong     (item) => a song for the list (songFromItem with this page's base and token)
   *   onChange     () after the state or the queue has been taken: the page copies what it shows
   *   onNotice     (label, { error }) something the user should read; `error`
   *                is the server's own sentence when there is one
   *   onAdded      ({ files, ok, ids, skipped }) what became of one request
   *                to queue tracks, when the server has answered it: for a
   *                page that says "added" (left out: nothing is said)
   *
   * What it holds, for the page to read:
   *   id           the group's id once known, else null
   *   group        the group as the state has it, or null
   *   current      index in `playlist` of the track the group is on, or -1
   *   state        the last state answer ({ rev, now, state }), or null
   *   gone         the group is not there (deleted, or never this account's)
   *   trouble      the last answer that was not a state, or null
   *   ms()         where it is in its track now
   */
  function createGroup({ api, timers, clock, group, playlist, makeSong, onChange, onNotice, onAdded = null }) {
    const self = {
      id: group === 'default' ? null : group,
      group: null,
      current: -1,
      state: null,
      gone: false,
      trouble: null,
    };
    let receivedAt = 0;
    let serverIds = [];        // the queue as the server last gave it
    let loadedRev = null;      // the queue revision `playlist` is
    let loading = null;        // the read of the queue that is on its way
    let chain = Promise.resolve();
    let adding = null;         // tracks to queue, gathered until this tick is over
    let found = null;          // the first try at finding the group: a request made before it is over waits for it
    let queueFailures = 0;     // reads of the queue that failed, one after the other
    let failedSeen;            // the group's last failed track as the state before this one had it (undefined: no state yet)
    let stopped = false;
    const listeners = new Set();
    const NOTHING = Object.freeze({ ok: false, status: 0, body: null, error: null, aborted: false, retryAfterMs: null });

    const notify = () => {
      tell(onChange);
      for (const fn of [...listeners]) { tell(fn); }
    };
    const say = (what, detail) => { tell(onNotice, what, detail); };
    const notice = (key, answer) => { say(label(key), { error: answer && answer.error ? answer.error : null }); };
    const waitFor = (ms) => new Promise((resolve) => { timers.setTimeout(resolve, ms); });
    const backoff = (failures, answer) => Math.max((answer && answer.retryAfterMs) || 0, Math.min(ERROR_WAIT_MS * 2 ** (failures - 1), ERROR_WAIT_MAX_MS));

    /**
     * One request, after those before it, and after the tracks that were
     * queued before it was made. Resolves with its answer; one that was not
     * done is said to the user, with the server's own sentence when it sent one.
     */
    function send(method, path, body, { quiet = false, done = null } = {}) {
      flushAdds();
      const run = async () => {
        // A click in the page's first moment: the group is being found.
        if (self.id === null && found !== null) { await found; }
        if (stopped) { return NOTHING; }
        // (A body that depends on what became of the request before it is made when its turn comes;
        // `done` hears the answer while this one still holds the line, before the next is made.)
        const answer = self.id === null ? NOTHING : await api.call(method, `/groups/${encodeURIComponent(self.id)}${path}`, typeof body === 'function' ? body() : body);
        if (done !== null) { done(answer); }
        // (`quiet` may be asked of the answer: a refusal that was to be expected is not said.)
        const hush = typeof quiet === 'function' ? quiet(answer) === true : quiet;
        if (!answer.ok && !hush && !stopped) { notice(answer.status === 0 ? 'speakers.noticeOffline' : 'speakers.noticeRefused', answer); }
        return answer;
      };
      const result = chain.then(run, run);
      chain = result.then(() => {}, () => {});
      return result;
    }

    /** After a command of our own: what it did, now, not when the long-poll gets round to it. */
    const andLook = (result) => result.then((answer) => {
      if (answer.ok) { follower.refresh(); }
      return answer;
    });

    function indexOfCurrent() {
      const id = self.group && self.group.current ? self.group.current.id : null;
      return id === null ? -1 : serverIds.indexOf(id);
    }

    /** The track the group last failed to play, if it has one: its row says so (`error`, as in a browser's own list). */
    function markFailed() {
      const failed = self.group && self.group.error && typeof self.group.error === 'object' ? self.group.error.item : null;
      for (const song of playlist) {
        if (!song) { continue; }
        const bad = failed !== null && song.groupItem === failed;
        if (song.error !== bad) { song.error = bad; }
      }
    }

    async function loadQueue() {
      if (loading !== null) { return loading; }
      const want = self.group ? self.group.queue.rev : null;
      loading = (async () => {
        const read = await fetchQueue(api, self.id);
        loading = null;
        if (stopped) { return; }
        if (!read.ok) {
          // A group that is gone has no queue to read: the state says that.
          if (read.answer !== null && read.answer.status === 404) { return; }
          // Said once, and asked again by itself: a state may be long in
          // coming (a group that is paused changes nothing).
          queueFailures += 1;
          if (queueFailures === 1) { notice('speakers.noticeQueue', read.answer); }
          await waitFor(backoff(queueFailures, read.answer));
          if (!stopped && self.group !== null && self.group.queue.rev !== loadedRev) { loadQueue(); }
          return;
        }
        queueFailures = 0;
        serverIds = reconcile(playlist, read.items, makeSong);
        loadedRev = read.rev;
        self.current = indexOfCurrent();
        markFailed();
        notify();
        // Edited again while it was read: the state has said so already, and nothing else will.
        if (self.group && self.group.queue.rev !== loadedRev && self.group.queue.rev !== want) { loadQueue(); }
      })();
      return loading;
    }

    function onState(answer, at) {
      self.state = answer;
      receivedAt = at;
      const mine = answer.state.groups.find((entry) => entry.id === self.id) || null;
      const was = self.gone;
      self.gone = mine === null;
      self.group = mine;
      if (mine === null) {
        if (!was) { notice('speakers.noticeGone', null); }
        self.current = -1;
        notify();
        return;
      }
      self.current = indexOfCurrent();
      // A track that could not be played is said once, when it happens: not
      // the one that was there already when this page came.
      const failed = mine.error && typeof mine.error === 'object' ? `${mine.error.item} ${mine.error.message}` : null;
      if (failedSeen !== undefined && failed !== null && failed !== failedSeen) {
        say(label('speakers.noticeTrack'), { error: typeof mine.error.message === 'string' ? mine.error.message : null });
      }
      failedSeen = failed;
      markFailed();
      notify();
      if (mine.queue.rev !== loadedRev) { loadQueue(); }
    }

    const follower = createFollower({
      api, timers, clock, onState,
      onTrouble: (answer) => {
        self.trouble = answer;
        notify();
      },
    });

    /** One try at finding the account's own group, which is made the first time it is asked for. */
    async function find() {
      const answer = await api.call('POST', '/groups/default', {});
      if (stopped) { return answer; }
      if (answer.ok && answer.body !== null && typeof answer.body === 'object' && typeof answer.body.group === 'string') {
        self.id = answer.body.group;
        return answer;
      }
      return Object.assign({}, answer, { ok: false });
    }

    /**
     * Find the group, then follow it. Resolves true once it is followed, and
     * false if the page let go first. A server that does not answer is asked
     * again, further and further apart: said once, and shown as trouble.
     */
    async function begin() {
      if (self.id === null) {
        let attempt = find();
        found = attempt.then(() => {});
        for (let failures = 0; ;) {
          const answer = await attempt;
          if (stopped) { return false; }
          if (self.id !== null) { break; }
          failures += 1;
          self.trouble = answer;
          if (failures === 1) { notice(answer.status === 0 ? 'speakers.noticeOffline' : 'speakers.noticeRefused', answer); }
          notify();
          await waitFor(backoff(failures, answer));
          if (stopped) { return false; }
          attempt = find();
        }
        if (self.trouble !== null) {
          self.trouble = null;
          notify();
        }
      }
      if (stopped) { return false; }
      follower.start();
      return true;
    }

    let begun = null;
    /** Once: a second call is answered with the first one's promise. */
    function start() {
      if (begun === null) { begun = begin(); }
      return begun;
    }

    function stop() {
      stopped = true;
      follower.stop();
    }

    // ── the queue ──

    function flushAdds() {
      const batch = adding;
      adding = null;
      if (batch === null) { return; }
      // "Play the first if nothing was queued": the server's to decide, where
      // the queue is (two pages that queue at once do not start over each
      // other). It is said with each lot until something of this add HAS been
      // queued: a lot of which nothing could be queued leaves the queue empty
      // for the next one. From then on the rest is a plain add. (Said with
      // every lot to the last, a queue that somebody cleared while a long add
      // was on its way started to play again with the lot that came after.)
      let queued = false;
      for (let from = 0; from < batch.files.length; from += ADD_AT_ONCE) {
        const files = batch.files.slice(from, from + ADD_AT_ONCE);
        const body = () => {
          const lot = { files };
          // (A track with a place, or one to play, is a lot of one: add() sees to that.)
          if (batch.play) { lot.play = true; }
          if (batch.at !== undefined) { lot.at = batch.at; }
          if (batch.start && !batch.play && !queued) { lot.start = true; }
          return lot;
        };
        const done = (answer) => {
          if (answer.ok && answer.body && Array.isArray(answer.body.ids) && answer.body.ids.length > 0) { queued = true; }
        };
        andLook(send('POST', '/queue/add', body, { done })).then((answer) => {
          const skipped = answer.ok && answer.body && Array.isArray(answer.body.skipped) ? answer.body.skipped : [];
          if (skipped.length > 0) { say(label('speakers.noticeSkipped', { n: skipped.length }), { error: null, skipped }); }
          // What a page says of it ("added") is said when the server has said so, not at the press.
          if (typeof onAdded === 'function' && !stopped) {
            tell(onAdded, { files, ok: answer.ok, ids: answer.ok && answer.body && Array.isArray(answer.body.ids) ? answer.body.ids : [], skipped });
          }
        });
      }
    }

    /**
     * Queue tracks by library path. Those asked for in one turn of the page
     * (a whole album, added song by song) go as one request, in their order.
     *   at      an index in the queue, or 'next'; left out: at the end
     *   play    play the first of them now
     *   start   play the first of them if nothing was queued (the server decides)
     * A track with a place of its own, or one to play, does not wait for others.
     */
    function add(path, { at = undefined, play = false, start = false } = {}) {
      if (at !== undefined || play) {
        flushAdds();
        adding = { files: [path], at, play, start: false };
        flushAdds();
        return;
      }
      if (adding === null) {
        adding = { files: [], at: undefined, play: false, start: false };
        timers.setTimeout(flushAdds, 0);
      }
      adding.files.push(path);
      if (start) { adding.start = true; }
    }

    const idAt = (index) => (index >= 0 && index < playlist.length && playlist[index] ? playlist[index].groupItem : undefined);

    function remove(index) {
      const id = idAt(index);
      if (typeof id !== 'string') { return false; }
      andLook(send('POST', '/queue/remove', { ids: [id] }));
      return true;
    }

    function playAt(index) {
      const id = idAt(index);
      if (typeof id !== 'string') { return false; }
      andLook(send('POST', '/queue/play', { id }));
      return true;
    }

    /** The list was dragged into another order: say the one move to the server, or put the server's order back. */
    function reordered() {
      const local = playlist.map((song) => (song ? song.groupItem : undefined));
      const move = movedItem(serverIds, local);
      if (move === null) { return; }
      if (move === undefined) {
        loadedRev = null;
        loadQueue();
        return;
      }
      serverIds = local;
      self.current = indexOfCurrent();
      andLook(send('POST', '/queue/move', move)).then((answer) => {
        if (!answer.ok) {
          loadedRev = null;
          loadQueue();
        }
      });
    }

    // ── transport ──

    const command = (path, body) => andLook(send('POST', path, body === undefined ? {} : body));
    const volume = createLatest({ send: (value) => send('POST', '/volume', { volume: value }, { quiet: true }), timers });

    // A seek makes the engine prepare audio anew for every speaker. A key
    // that is held down asks for thirty a second: one at a time, and of what
    // was asked for meanwhile only the last place.
    //
    // A place is a place in a track, and goes with that track's id. A seek
    // that is still on its way when the track ends would land in the next one
    // (a key held down past the end of a track then ran through the queue, a
    // track to a request): the server refuses it, with a 409, and that is
    // nothing to tell anyone. Any other refusal is said like every other.
    const seeking = createLatest({
      send: ({ positionMs, item }) => andLook(send('POST', '/seek', item === null ? { positionMs } : { positionMs, item },
        { quiet: (answer) => item !== null && answer.status === 409 })),
      timers,
      everyMs: SEEK_EVERY_MS,
    });

    /** Go to this place in the track the group is on. Resolves when no seek is waiting or on its way. */
    function seekTo(ms) {
      const current = self.group && self.group.current ? self.group.current : null;
      const total = current !== null && Number(current.durationMs) > 0 ? current.durationMs : null;
      const to = Math.max(0, total === null ? ms : Math.min(ms, total));
      seeking.set({ positionMs: Math.round(to), item: current !== null && typeof current.id === 'string' ? current.id : null });
      return seeking.idle;
    }

    return Object.assign(self, {
      start,
      stop,
      refresh: () => follower.refresh(),
      subscribe(fn) { listeners.add(fn); return () => { listeners.delete(fn); }; },
      ms: () => positionMs(self.group, self.state, receivedAt, clock()),
      add,
      remove,
      playAt,
      reordered,
      clear: () => command('/queue/clear'),
      play: () => command('/play'),
      pause: () => command('/pause'),
      next: () => command('/next'),
      previous: () => command('/previous'),
      seekTo,
      setRepeat: (mode) => command('/repeat', { mode }),
      setShuffle: (on) => command('/shuffle', { on: on === true }),
      setVolume: (value) => { volume.set(Math.round(value)); },
      settled: () => chain,
    });
  }

  // ── this device as a speaker ──────────────────────────────────────────────

  /** Where a speaker of this page connects: /sendspin on the page's own server, with the login and the group it is for. */
  function speakerUrl(pageUrl, base, token, gid) {
    const url = new URL('sendspin', new URL(base || './', pageUrl));
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    url.search = '';
    url.hash = '';
    if (token) { url.searchParams.set('token', token); }
    if (gid) { url.searchParams.set('group', gid); }
    return url.toString();
  }

  /**
   * The link a guest opens: /remote/<code> on the page's own server, wherever
   * that server is mounted. A web address and nothing else: `base` is the
   * server this page is logged in to, and should that ever be something a
   * browser runs (`javascript:`), or nothing a browser can read, the link is
   * made from the page's own address, which is one. '' where even that is
   * none. It is called while the panel is drawn: it never throws.
   */
  function inviteLink(pageUrl, base, code) {
    // (What is no address at all is no web address: null, and the same as any other that is none.)
    const at = (address, from) => {
      try {
        return new URL(address, from);
      } catch (_err) {
        return null;
      }
    };
    const web = (url) => url !== null && (url.protocol === 'http:' || url.protocol === 'https:');
    let from = at(base || './', pageUrl);
    if (!web(from)) { from = at('./', pageUrl); }
    if (!web(from)) { return ''; }
    // (Beside where `from` is, and without what its address carried: a query and a fragment are
    // the address's they were written on, and are not taken over by what is said relative to it.)
    return new URL(`remote/${encodeURIComponent(code)}`, from).toString();
  }

  /**
   * Is this address one that only the machine it was made on can open? A
   * link to it is no use to a guest's phone. localhost, 127.x and ::1 are
   * that machine itself; 0.0.0.0 and :: are "this machine" to a browser on
   * it (a server's own address is sometimes typed that way) and nothing to
   * any other.
   */
  function isLoopback(address) {
    let host;
    try {
      host = new URL(address).hostname.toLowerCase();
    } catch (_err) {
      return false;   // not an address at all: nothing to say about where it leads
    }
    return host === 'localhost' || host.endsWith('.localhost') || /^127(?:\.\d{1,3}){3}$/.test(host) || host === '[::1]' || host === '0.0.0.0' || host === '[::]';
  }

  /**
   * The account a login token is for, as the token itself says (`username`
   * in its payload); '' where it says none, and with no token at all (a
   * server with no accounts, where everyone is the one account it makes up).
   * Read and not checked: it only names which of this browser's kept
   * speakers is this account's. The token is there from the page's first
   * moment, which what the server says of the account is not.
   */
  function userOfToken(token) {
    try {
      const part = String(token || '').split('.')[1];
      if (!part) { return ''; }
      const bytes = Uint8Array.from(atob(part.replace(/-/g, '+').replace(/_/g, '/')), (ch) => ch.charCodeAt(0));
      const payload = JSON.parse(new TextDecoder().decode(bytes));
      return payload !== null && typeof payload === 'object' && typeof payload.username === 'string' ? payload.username : '';
    } catch (_err) {
      // Not a token of ours, or not one at all: no account is named.
      return '';
    }
  }

  /** A name for this browser as a speaker, from what it says of itself: "Chrome on Windows". */
  function deviceName(nav) {
    const ua = String((nav && nav.userAgent) || '');
    const brands = nav && nav.userAgentData && Array.isArray(nav.userAgentData.brands) ? nav.userAgentData.brands.map((b) => b.brand) : [];
    let browser = 'Browser';
    if (/Edg\//.test(ua) || brands.includes('Microsoft Edge')) { browser = 'Edge'; }
    else if (/OPR\//.test(ua)) { browser = 'Opera'; }
    else if (/Firefox\//.test(ua)) { browser = 'Firefox'; }
    else if (/Chrome\//.test(ua) || brands.includes('Google Chrome') || brands.includes('Chromium')) { browser = 'Chrome'; }
    else if (/Safari\//.test(ua)) { browser = 'Safari'; }
    let system = '';
    if (/Android/.test(ua)) { system = 'Android'; }
    else if (/iPhone|iPad|iPod/.test(ua)) { system = 'iOS'; }
    else if (/Windows/.test(ua)) { system = 'Windows'; }
    else if (/Mac OS X|Macintosh/.test(ua)) { system = 'macOS'; }
    else if (/CrOS/.test(ua)) { system = 'ChromeOS'; }
    else if (/Linux/.test(ua)) { system = 'Linux'; }
    return system === '' ? browser : `${browser} (${system})`;
  }

  // ── this device's own controls, while it is one of the group's speakers ──
  //
  // A device that plays shows what it plays where its system shows that: the
  // lock screen, the notification, a headset's buttons. A browser calls that
  // the Media Session. The group tells its speakers what is heard and what
  // may be commanded over their own connection (the Sendspin metadata and
  // controller roles), timed to the audio, and takes a command back the same
  // way: that is what the two functions below turn into what a Media Session
  // takes, and back.

  // What a Media Session calls each thing a device can ask for, and the
  // controller command it stands for. The two keys that seek by a step
  // (seekbackward, seekforward) are left to the browser on purpose: an iPhone
  // that is given those shows them where "previous" and "next" would be.
  const MEDIA_ACTIONS = Object.freeze({ play: 'play', pause: 'pause', previoustrack: 'previous', nexttrack: 'next', seekto: 'seek' });

  /**
   * What this device shows of the group it plays.
   *   serverState   what the Sendspin client holds of the server's state:
   *                 { metadata, controller }, either of which may be missing
   *   progress      where in the track playback is now, by the client's own
   *                 count: { positionMs, durationMs } or null
   * Returns null when nothing is on (no track, or the client has been told
   * nothing yet), else
   *   { title, artist, album,   '' where the track has none
   *     playing,                the group says the track moves: false while
   *                             it rests, also for the moment a start or a
   *                             seek is being prepared
   *     actions,                { play, pause, previoustrack, nexttrack,
   *                               seekto }: true for what the group lets
   *                             this device ask
   *     position }              { duration, position, playbackRate } in
   *                             seconds, or null when the track's length is
   *                             not known
   */
  function mediaView(serverState, progress) {
    const metadata = serverState && serverState.metadata;
    if (!metadata || typeof metadata !== 'object' || !metadata.progress) { return null; }
    const controller = serverState.controller;
    const offered = controller && Array.isArray(controller.supported_commands) ? controller.supported_commands : [];
    const actions = {};
    for (const action of Object.keys(MEDIA_ACTIONS)) { actions[action] = offered.includes(MEDIA_ACTIONS[action]); }
    const text = (value) => (typeof value === 'string' ? value : '');
    let position = null;
    if (progress && Number.isFinite(progress.durationMs) && progress.durationMs > 0 && Number.isFinite(progress.positionMs)) {
      const duration = progress.durationMs / 1000;
      // A Media Session refuses a place past the end, and a speed of nothing: that a track rests is said by `playing`.
      position = { duration, position: Math.min(Math.max(progress.positionMs / 1000, 0), duration), playbackRate: 1 };
    }
    return { title: text(metadata.title), artist: text(metadata.artist), album: text(metadata.album), playing: Number(metadata.progress.playback_speed) > 0, actions, position };
  }

  /**
   * The controller command a Media Session action stands for, as
   * [command, params] (what the Sendspin client's sendCommand takes), or null
   * for an action that is none of ours, or a seek to no place.
   *   details   what the browser hands the action's handler: `seekTime` for
   *             seekto, in seconds
   */
  function mediaCommand(action, details) {
    if (!Object.prototype.hasOwnProperty.call(MEDIA_ACTIONS, action)) { return null; }
    if (action !== 'seekto') { return [MEDIA_ACTIONS[action]]; }
    const seekTime = details && typeof details === 'object' ? details.seekTime : undefined;
    return Number.isFinite(seekTime) && seekTime >= 0 ? ['seek', { position_ms: Math.round(seekTime * 1000) }] : null;
  }

  // ── what the Speakers panel draws ─────────────────────────────────────────

  /**
   * The state as the panel shows it to this account.
   *   state    the state answer's `state`
   *   me       the account's name; admin: is it one
   *   gid      the group this page plays (group mode), or null
   *   here     the speaker id of this device, when it is one, or null
   * Returns { groups, speakers }: plain rows, no text. What a row may do
   * follows the server's rules (src/api/multiroom-control.js), so that the
   * panel does not offer what would be refused.
   */
  function panelView(state, { me, admin = false, gid = null, here = null }) {
    const groups = (state && Array.isArray(state.groups) ? state.groups : []).map((group) => ({
      id: group.id,
      name: group.name,
      owner: group.owner,
      mine: group.owner === me,
      kind: group.kind,
      state: group.state,
      track: group.current ? group.current.title || group.current.path : null,
      speakers: Array.isArray(group.speakers) ? group.speakers.length : 0,
      listening: Number(group.listening) || 0,
      open: group.id === gid,
      // The group an account has without making it is not offered for
      // deleting: the server would delete it, and it would be back, empty,
      // the next time its page asks for it.
      canDelete: group.kind === 'user',
      canRename: true,
      // Guests: an invite is its group's owner's to give (not an admin's: a
      // guest reads the libraries of the account that invited it), and the
      // owner's or an admin's to end.
      invited: group.invited === true,
      canInvite: group.owner === me,
      canEndInvite: group.invited === true && (group.owner === me || admin),
    }));
    const byId = new Map(groups.map((group) => [group.id, group]));
    const speakers = (state && Array.isArray(state.speakers) ? state.speakers : []).map((speaker) => {
      const mine = speaker.user === me;
      const inGroup = speaker.group !== null && speaker.group === gid;
      const settable = Array.isArray(speaker.settable) ? speaker.settable : [];
      const isHere = here !== null && speaker.id === here;
      return {
        id: speaker.id,
        name: speaker.name,
        user: speaker.user,
        mine,
        here: isHere,
        connected: speaker.connected === true,
        away: speaker.away === true,
        playing: speaker.playing === true,
        group: speaker.group,
        groupName: speaker.group !== null && byId.has(speaker.group) ? byId.get(speaker.group).name : null,
        inGroup,
        volume: typeof speaker.volume === 'number' ? speaker.volume : null,
        muted: speaker.muted === true,
        canVolume: speaker.connected === true && settable.includes('volume'),
        canMute: speaker.connected === true && settable.includes('mute'),
        // Into this page's group: its own, or any for an admin. Out of it:
        // whoever commands the group, which this page does. This device is
        // not taken out but stopped ("Stop playing here").
        canAdd: gid !== null && !inGroup && (mine || admin),
        canRemove: gid !== null && inGroup && !isHere,
        canForget: speaker.connected !== true && (mine || admin),
      };
    });
    return { groups, speakers };
  }

  // Every i18n key the group player, this file and the Speakers panel ask
  // for. The unit tests hold it to the three files' own text and to the
  // twelve dictionaries (webapp/locales).
  const KEYS = Object.freeze([
    'nav.speakers', 'panel.speakers',
    // what is said in a toast (the group player, and the panel's requests)
    'speakers.noticeGone', 'speakers.noticeOffline', 'speakers.noticeRefused', 'speakers.noticeQueue', 'speakers.noticeSkipped',
    'speakers.noticeTrack', 'speakers.noticePeer', 'speakers.noticeHere', 'speakers.noticeNobody',
    // the page's badge
    'speakers.badge', 'speakers.loading',
    // the panel: this device
    'speakers.hereTitle', 'speakers.hereHelp', 'speakers.hereStart', 'speakers.hereStop', 'speakers.hereStarting', 'speakers.hereOn',
    'speakers.hereReconnecting', 'speakers.hereElsewhere', 'speakers.hereUnsupported',
    // the panel: speakers
    'speakers.speakersTitle', 'speakers.speakersHelp', 'speakers.speakersHelpGroup', 'speakers.speakersNone',
    'speakers.thisDevice', 'speakers.statePlaying', 'speakers.stateReady', 'speakers.stateAway', 'speakers.stateOffline',
    'speakers.inGroup', 'speakers.noGroup', 'speakers.add', 'speakers.remove', 'speakers.forget', 'speakers.mute', 'speakers.unmute', 'speakers.volume',
    // the panel: groups
    'speakers.groupsTitle', 'speakers.groupsHelp', 'speakers.groupNone', 'speakers.groupOwner', 'speakers.groupOpenHere',
    'speakers.groupPlaying', 'speakers.groupPaused', 'speakers.groupStopped', 'speakers.groupSpeakers',
    'speakers.groupOpen', 'speakers.groupOpenMine', 'speakers.groupRename', 'speakers.groupDelete', 'speakers.groupDeleteAsk',
    'speakers.groupNew', 'speakers.groupNewPlaceholder', 'speakers.groupNewButton', 'speakers.save', 'speakers.cancel',
    'speakers.trouble', 'speakers.backToPlayer',
    // the panel: a group's guests
    'speakers.invite', 'speakers.inviteShow', 'speakers.invited', 'speakers.inviteHelp', 'speakers.inviteQr',
    'speakers.inviteCopy', 'speakers.inviteCopied', 'speakers.inviteCopyFailed', 'speakers.inviteEnd', 'speakers.inviteDone',
    'speakers.inviteEndAsk', 'speakers.inviteLocal',
  ]);

  return {
    PREFIX, QUEUE_PAGE, ADD_AT_ONCE, ERROR_WAIT_MS, ERROR_WAIT_MAX_MS, VOLUME_EVERY_MS, SEEK_EVERY_MS, REPEAT_AFTER, KEYS,
    label,
    createApi, createFollower, positionMs,
    fetchQueue, escapePath, pathOfSong, songFromItem, reconcile, movedItem,
    createLatest, createGroup,
    speakerUrl, inviteLink, isLoopback, userOfToken, deviceName, panelView,
    MEDIA_ACTIONS, mediaView, mediaCommand,
  };
}));
