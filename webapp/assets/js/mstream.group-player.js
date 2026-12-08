// Group mode player: stands in for mstream.player.js on the page a group is
// played from (/group, src/api/multiroom-page.js). It is the same
// MSTREAMPLAYER the rest of the web app talks to, so every "play" and "add
// to queue" button there is acts on the group; but nothing plays in this
// file. The server owns the queue and the clock (docs/multiroom-plan.md), and
// several pages may hold the same group at once. So every member here sends a
// request and waits to be told what became of it: the list, the place in the
// track and what plays are copied from the group's state, which arrives by
// long-poll (alpha/multiroom-core.js does that part, and is loaded first).
//
// This page can also BE one of the group's speakers: `speaker`, below, runs
// the Sendspin client (assets/js/lib/sendspin.js) against /sendspin on this
// same server. That is audio the group plays to every speaker at once, not
// a player of this page's own.
//
// Not in group mode, as on the server-audio page before it: Auto DJ,
// ReplayGain, playback speed, the visualizer, the live playlist, and a
// track of a connected server (the engine plays this server's library).

const MSTREAMPLAYER = (() => {
  const core = MULTIROOMCORE;
  const mode = typeof groupMode === 'object' && groupMode !== null && typeof groupMode.group === 'string' ? groupMode : { group: 'default' };
  const mstreamModule = {};

  // ── what the page reads ───────────────────────────────────────────────

  mstreamModule.transcodeOptions = {
    serverEnabled: false,
    frontendEnabled: false,
    defaultBitrate: null,
    defaultCodec: null,
    selectedBitrate: null,
    selectedCodec: null,
  };

  mstreamModule.positionCache = { val: -1 };
  mstreamModule.playlist = [];
  mstreamModule.ignoreVPaths = {};

  // The same fields as the browser player's, every one declared: Vue 2 only
  // tracks a field that is there when it first looks.
  mstreamModule.playerStats = {
    playbackRate: 1,
    duration: 0,
    currentTime: 0,
    playing: false,
    shouldLoop: false,
    shouldLoopOne: false,
    shuffle: false,
    volume: 100,
    autoDJ: false,
    metadata: {
      'artist': '',
      'artist-display': '',
      'composer': '',
      'album': '',
      'track': '',
      'title': '',
      'year': '',
      'album-art': '',
      'filepath': '',
      'has-lyrics': false,
      'has-synced-lyrics': false,
      'bpm': null,
      'musical-key': null,
      'replaygain-track-db': '',
    },
    replayGain: false,
    replayGainPreGainDb: 0,
  };

  // ── the server ────────────────────────────────────────────────────────

  function getToken() {
    if (typeof MSTREAMAPI !== 'undefined' && MSTREAMAPI.currentServer && MSTREAMAPI.currentServer.token) {
      return MSTREAMAPI.currentServer.token;
    }
    try {
      const cookies = document.cookie.split(';');
      for (let i = 0; i < cookies.length; i++) {
        const c = cookies[i].trim();
        if (c.indexOf('x-access-token=') === 0) { return c.substring(15); }
      }
    } catch (_err) { /* no cookies to read: a server with no accounts needs none */ }
    return '';
  }

  function getBase() {
    return typeof MSTREAMAPI !== 'undefined' && MSTREAMAPI.currentServer && typeof MSTREAMAPI.currentServer.host === 'string' ? MSTREAMAPI.currentServer.host : '';
  }

  const api = core.createApi({ fetch: (url, init) => fetch(url, init), base: getBase, token: getToken });
  const timers = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (id) => clearTimeout(id) };
  const clock = () => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now());

  // Something the user should read. The same thing twice in a row is said once.
  let lastSaid = { text: '', at: 0 };
  function say(label, detail) {
    const words = typeof t === 'function' ? t(label.key, label.params) : label.key;
    const text = detail && detail.error ? `${words} ${detail.error}` : words;
    const now = Date.now();
    if (text === lastSaid.text && now - lastSaid.at < 4000) { return; }
    lastSaid = { text, at: now };
    if (typeof iziToast !== 'undefined') {
      // (message, not title: iziToast escapes neither, and a server's sentence is text.)
      const escaped = String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      iziToast.warning({ message: escaped, position: 'topCenter', timeout: 4500 });
    }
  }

  const group = core.createGroup({
    api, timers, clock,
    group: mode.group,
    playlist: mstreamModule.playlist,
    makeSong: (item) => core.songFromItem(item, { base: getBase(), token: getToken() }),
    onChange: copyState,
    onNotice: say,
  });

  // ── the state, copied to what the page shows ──────────────────────────

  // The volume is the group's, shared by every page that holds it. While the
  // web app boots it restores "my last volume" from its own storage, which
  // is right for a browser player and wrong here: opening the page on a
  // phone would move the whole house to what that phone last used. Until the
  // group has said what its volume is, nothing is sent.
  let volumeKnown = false;
  // And while the slider is being moved here, a state that is a request
  // behind does not pull it back under the finger: for this long after the
  // last move the page shows what it set, and then the group's again.
  const VOLUME_HELD_MS = 1500;
  let volumeSetAt = null;
  let volumeLetGo = null;
  // The last volume above none that this page has seen the group at, for
  // "unmute" (toggleMute, below), and what it goes to when there is none.
  let lastHeardVolume = null;
  const QUIET_VOLUME = 20;
  // The group was playing with no speaker listening, as of the last state.
  let playsToNobody = false;

  function stubSong() {
    return { url: '', filepath: '', rawFilePath: '', metadata: {}, authToken: getToken() };
  }

  mstreamModule.getCurrentSong = () => {
    const at = mstreamModule.positionCache.val;
    if (at >= 0 && at < mstreamModule.playlist.length && mstreamModule.playlist[at]) { return mstreamModule.playlist[at]; }
    // The list is still on its way: the state names the track all the same.
    const current = group.group && group.group.current;
    return current ? core.songFromItem(current, { base: getBase(), token: getToken() }) : stubSong();
  };

  mstreamModule.resetCurrentMetadata = () => {
    const song = mstreamModule.getCurrentSong();
    const meta = song.metadata || {};
    const shown = mstreamModule.playerStats.metadata;
    shown.artist = meta.artist || '';
    shown['artist-display'] = meta['artist-display'] || '';
    shown.composer = meta.composer || '';
    shown.album = meta.album || '';
    shown.track = meta.track || '';
    shown.title = meta.title || '';
    shown.year = meta.year || '';
    shown['album-art'] = meta['album-art'] || '';
    shown.filepath = song.rawFilePath || song.filepath || '';
    shown['has-lyrics'] = meta['has-lyrics'] === true;
    shown['has-synced-lyrics'] = meta['has-synced-lyrics'] === true;
    shown.bpm = meta.bpm === undefined ? null : meta.bpm;
    shown['musical-key'] = meta['musical-key'] === undefined ? null : meta['musical-key'];
    shown['replaygain-track-db'] = meta['replaygain-track-db'] || '';
  };

  // The queue's rows carry what the engine keeps of a track: its title, its
  // artist, its album, its cover. The now-playing card shows more (the year,
  // the rating, whether there are lyrics), so the track that plays is looked
  // up once, and what the library answers is merged into its row.
  function lookUpCurrent() {
    const at = mstreamModule.positionCache.val;
    const song = at >= 0 ? mstreamModule.playlist[at] : null;
    if (!song || song.lookedUp === true || typeof MSTREAMAPI === 'undefined' || typeof MSTREAMAPI.lookupMetadata !== 'function') { return; }
    song.lookedUp = true;
    MSTREAMAPI.lookupMetadata(song.rawFilePath).then((response) => {
      if (!response || !response.metadata) { return; }
      song.metadata = Object.assign({}, song.metadata, response.metadata);
      if (mstreamModule.getCurrentSong() === song) { mstreamModule.resetCurrentMetadata(); }
    }).catch(() => { /* the row keeps what the engine said of it */ });
  }

  // A seek shows at once where it is going, and the bar stays there until the
  // group says it has got there, or a moment has passed. Until the answer is
  // back the group still reports the old place, and the bar would jump back
  // to it. Steps asked for meanwhile (a key that is held down) are counted
  // from where the last one was going, not from where the group still is.
  const SEEK_HELD_MS = 1500;
  let seekHeld = null;    // { seconds, at, item }: where the last seek is going, when it was asked for, and in which track
  const itemNow = () => (group.group && group.group.current ? group.group.current.id : null);

  /** Where a seek that is still on its way is going by now, in seconds; null when none is. */
  function heldSeek() {
    if (seekHeld === null) { return null; }
    const age = clock() - seekHeld.at;
    // Over: a moment has passed, or the group is on another track by now. A
    // place is a place in the track it was asked for. Kept across a change
    // of track, a key that was held down past the end went on from that
    // place in every track that followed, which is its end or near it: the
    // queue ran through, a track to a key repeat.
    if (age >= SEEK_HELD_MS || seekHeld.item !== itemNow()) {
      seekHeld = null;
      return null;
    }
    // (A group that plays has moved on from there meanwhile.)
    return seekHeld.seconds + (mstreamModule.playerStats.playing ? age / 1000 : 0);
  }

  function copyPosition() {
    const reported = group.group ? group.ms() / 1000 : 0;
    const held = heldSeek();
    // Got there: what the group reports is the place again.
    if (held !== null && Math.abs(reported - held) < 1.5) { seekHeld = null; }
    mstreamModule.playerStats.currentTime = seekHeld === null ? reported : held;
  }

  function copyState() {
    const now = group.group;
    const stats = mstreamModule.playerStats;
    mstreamModule.positionCache.val = group.current;
    stats.playing = now !== null && now.state === 'playing';
    stats.shuffle = now !== null && now.shuffle === true;
    stats.shouldLoop = now !== null && now.repeat === 'all';
    stats.shouldLoopOne = now !== null && now.repeat === 'one';
    stats.duration = now !== null && now.current && Number(now.current.durationMs) > 0 ? now.current.durationMs / 1000 : 0;
    if (now !== null && typeof now.volume === 'number') {
      if (volumeSetAt === null || clock() - volumeSetAt >= VOLUME_HELD_MS) { stats.volume = now.volume; }
      if (now.volume > 0) { lastHeardVolume = now.volume; }
      volumeKnown = true;
    }
    copyPosition();
    mstreamModule.resetCurrentMetadata();
    lookUpCurrent();
    showBadge();
    // Playing, and no speaker is listening: it plays to nobody, and the
    // server stops it a little later. Said each time that begins, with
    // where to go; without it, a first press of play is just silence.
    const nobody = now !== null && now.state === 'playing' && Number(now.listening) === 0;
    if (nobody && !playsToNobody && mstreamModule.speaker.state === 'off') { say(core.label('speakers.noticeNobody')); }
    playsToNobody = nobody;
    mstreamModule.speaker.settle();
  }

  // ── the queue ─────────────────────────────────────────────────────────

  function pathToQueue(song) {
    if (!song) { return null; }
    // A track of a connected server plays through that server: the engine has no file of it.
    if (song.federation) {
      say(core.label('speakers.noticePeer'));
      return null;
    }
    return core.pathOfSong(song);
  }

  mstreamModule.addSong = (audioData, forceAutoPlayOff) => {
    const path = pathToQueue(audioData);
    if (path === null) { return false; }
    // Into an empty, silent queue it starts, as it does in a browser's own player.
    group.add(path, { start: forceAutoPlayOff !== true });
    return true;
  };

  mstreamModule.insertSongAt = (song, position, playNow) => {
    const path = pathToQueue(song);
    if (path === null) { return false; }
    // "After what plays" is said as that, not as a number: another page may have moved the queue since.
    const at = position === mstreamModule.positionCache.val + 1 ? 'next' : Math.max(0, Math.round(Number(position) || 0));
    group.add(path, { at, play: playNow === true });
    return true;
  };

  mstreamModule.clearPlaylist = () => {
    group.clear();
    return true;
  };

  mstreamModule.clearAndPlay = (song) => {
    const path = pathToQueue(song);
    if (path === null) { return false; }
    group.clear();
    group.add(path, { play: true });
    return true;
  };

  mstreamModule.nextSong = () => { group.next(); };
  mstreamModule.previousSong = () => { group.previous(); };
  mstreamModule.goToSongAtPosition = (position) => group.playAt(position);

  mstreamModule.removeSongAtPosition = (position, sanityCheckUrl) => {
    const song = mstreamModule.playlist[position];
    if (!song) { return false; }
    if (sanityCheckUrl && sanityCheckUrl != song.url) { return false; }
    return group.remove(position);
  };

  // The list was dragged into another order.
  mstreamModule.resetPositionCache = () => {
    group.reordered();
    mstreamModule.positionCache.val = group.current;
  };

  // (As in the browser player: every row of the same song, by its hash where both have one, else by its path.)
  mstreamModule.editSongMetadata = (key, value, songIndex) => {
    const target = mstreamModule.playlist[songIndex];
    if (!target) { return; }
    const targetHash = target.metadata ? target.metadata.hash : undefined;
    for (const cur of mstreamModule.playlist) {
      if (!cur.metadata) { continue; }
      const hashMatch = targetHash != null && cur.metadata.hash === targetHash;
      if (hashMatch || cur.filepath === target.filepath) { cur.metadata[key] = value; }
    }
  };

  // ── transport ─────────────────────────────────────────────────────────

  mstreamModule.playPause = () => {
    if (mstreamModule.playerStats.playing) { group.pause(); } else { group.play(); }
  };

  mstreamModule.changeVolume = (newVolume) => {
    if (isNaN(newVolume) || newVolume < 0 || newVolume > 100) { return; }
    if (!volumeKnown) { return; }
    mstreamModule.playerStats.volume = newVolume;
    if (newVolume > 0) { lastHeardVolume = newVolume; }
    group.setVolume(newVolume);
    volumeSetAt = clock();
    clearTimeout(volumeLetGo);
    volumeLetGo = setTimeout(() => {
      volumeSetAt = null;
      copyState();
    }, VOLUME_HELD_MS);
  };

  // The bar's speaker button and the mute key (alpha/vp.js toggleMute asks
  // for this where a player has it). In a browser's own player "unmute" goes
  // back to what the page remembers, and a page that remembers nothing goes
  // to 100. Here that would be every room at full volume, from a phone that
  // came to a group somebody else had muted. So: back to the last volume this
  // page has seen the group at, and where it has seen none, to a quiet one.
  mstreamModule.toggleMute = () => {
    if (!volumeKnown) { return; }
    if (mstreamModule.playerStats.volume > 0) { mstreamModule.changeVolume(0); }
    else { mstreamModule.changeVolume(lastHeardVolume === null ? QUIET_VOLUME : lastHeardVolume); }
  };

  function seekToSeconds(seconds) {
    const total = mstreamModule.playerStats.duration;
    let target = Math.max(0, Number(seconds) || 0);
    if (total > 0) { target = Math.min(target, total); }
    seekHeld = { seconds: target, at: clock(), item: itemNow() };
    mstreamModule.playerStats.currentTime = target;
    group.seekTo(target * 1000);
  }
  // Where it is, for a step from there: where the last seek is going while one is on its way.
  const placeNow = () => {
    const held = heldSeek();
    return held === null ? group.ms() / 1000 : held;
  };

  mstreamModule.seek = (seekTime) => { seekToSeconds(seekTime); };
  mstreamModule.goBackSeek = (backBy) => { seekToSeconds(placeNow() - backBy); };
  mstreamModule.goForwardSeek = (forwardBy) => { seekToSeconds(placeNow() + forwardBy); };
  mstreamModule.seekByPercentage = (percentage) => {
    if (percentage < 0 || percentage > 99) { return false; }
    const dur = mstreamModule.playerStats.duration;
    if (!Number.isFinite(dur) || dur <= 0) { return false; }
    seekToSeconds((percentage * dur) / 100);
    return true;
  };

  const repeatNow = () => (mstreamModule.playerStats.shouldLoopOne ? 'one' : (mstreamModule.playerStats.shouldLoop ? 'all' : 'off'));
  mstreamModule.toggleRepeat = () => { group.setRepeat(core.REPEAT_AFTER[repeatNow()]); };
  mstreamModule.setShuffle = (newValue) => {
    if (typeof newValue !== 'boolean') { return; }
    group.setShuffle(newValue);
  };
  mstreamModule.toggleShuffle = () => {
    const next = !mstreamModule.playerStats.shuffle;
    group.setShuffle(next);
    return next;
  };

  // ── what a group does not do ──────────────────────────────────────────

  mstreamModule.changePlaybackRate = () => {};
  mstreamModule.toggleAutoDJ = () => {};
  mstreamModule.autoDjKick = () => {};
  mstreamModule.fillBareSeeds = () => {};
  mstreamModule.onAutoDj = () => () => {};
  mstreamModule.setReplayGainActive = () => {};
  mstreamModule.setReplayGainPreGainDb = () => {};
  mstreamModule.updateReplayGainFromSong = () => {};
  // Plays are counted by the server, for whoever queued the track: this page reports none.
  mstreamModule.statsInit = () => false;
  mstreamModule.stats = {
    enabled: () => false,
    session: () => null,
    outbox: () => null,
  };

  // ── hotkeys ───────────────────────────────────────────────────────────
  //
  // The browser player's own keymap (assets/js/mstream.player.js), word for
  // word: the same bindings in the same storage, so the keys a user chose
  // there work here. A unit test holds the two copies to each other.
  const HOTKEY_STORAGE_KEY = 'playerHotkeys';
  const hotkeyDefaults = {
    playPause: ' ',
    playPauseAlt: 'k',
    seekBack: 'ArrowLeft',
    seekForward: 'ArrowRight',
    bigSeekBack: 'j',
    bigSeekForward: 'l',
    prevTrack: 'ctrl+ArrowLeft',
    nextTrack: 'ctrl+ArrowRight',
    volumeUp: 'ArrowUp',
    volumeDown: 'ArrowDown',
    mute: 'm',
    shuffle: 's',
    repeat: 'r',
    speedDown: '<',
    speedUp: '>',
    percentSeek: '0-9',
  };

  function sanitizeHotkeyConfig(raw) {
    const cfg = { enabled: true, bindings: Object.assign({}, hotkeyDefaults) };
    if (raw && typeof raw === 'object') {
      if (raw.enabled === false) { cfg.enabled = false; }
      if (raw.bindings && typeof raw.bindings === 'object') {
        Object.keys(hotkeyDefaults).forEach((action) => {
          const val = raw.bindings[action];
          if (val === null || typeof val === 'string') { cfg.bindings[action] = val; }
        });
      }
    }
    return cfg;
  }

  let hotkeyConfig = (() => {
    try {
      return sanitizeHotkeyConfig(JSON.parse(localStorage.getItem(HOTKEY_STORAGE_KEY)));
    } catch (err) {
      return sanitizeHotkeyConfig(null);
    }
  })();

  mstreamModule.hotkeys = {
    defaults: Object.assign({}, hotkeyDefaults),
    getConfig: () => ({
      enabled: hotkeyConfig.enabled,
      bindings: Object.assign({}, hotkeyConfig.bindings),
    }),
    saveConfig: (newCfg) => {
      hotkeyConfig = sanitizeHotkeyConfig(newCfg);
      try {
        localStorage.setItem(HOTKEY_STORAGE_KEY, JSON.stringify(hotkeyConfig));
      } catch (err) { /* storage unavailable — config still applies for this session */ }
    },
    resolve: (event) => {
      if (!hotkeyConfig.enabled) { return null; }
      if (event.altKey || event.metaKey) { return null; }
      if (event.key.length > 1 && event.shiftKey) { return null; }
      const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
      const combo = (event.ctrlKey ? 'ctrl+' : '') + key;
      const bindings = hotkeyConfig.bindings;
      const match = Object.keys(bindings).find(
        (action) => action !== 'percentSeek' && bindings[action] === combo
      );
      if (match) { return match; }
      if (bindings.percentSeek && !event.ctrlKey && /^[0-9]$/.test(event.key)) {
        return 'percentSeek';
      }
      return null;
    },
  };

  // ── this page as one of the group's speakers ──────────────────────────

  let sendspin = null;      // the SendspinPlayer, once "Play on this device" was pressed
  const speakerListeners = new Set();
  const speakerChanged = () => {
    for (const fn of [...speakerListeners]) {
      try { fn(); } catch (err) { console.error('multiroom: a listener threw', err); }
    }
  };
  let starts = 0;                       // which press of "Play on this device" this is
  let settling = Promise.resolve();     // the connect before this one, until it is over
  let placed = false;                   // this device has been put into the group, or that was tried

  /** Tell the Sendspin client to stop: its connection, and its trying to get one. */
  function letGo(player) {
    if (player === null) { return; }
    try { player.disconnect('user_request'); } catch (_err) { /* it had nothing open */ }
  }

  /**
   * Where the Sendspin client keeps what makes this device the same speaker
   * next time (its key, the volume it was left at): this browser's storage,
   * under the account's name. One browser that two accounts use is then two
   * speakers. With one identity for the browser, the second account to press
   * "Play on this device" took the first one's speaker: the server gives a
   * speaker that comes back under another account to that account, in no group.
   *
   * Whose it is, is read from the login token, which is there from the page's
   * first moment. What the server says of the account (GET /api) comes a
   * little later: a press before it came kept the speaker under no name,
   * where every account of the browser would have found it.
   */
  function speakerStorage() {
    const prefix = `mstream-speaker:${core.userOfToken(getToken())}:`;
    return {
      getItem: (key) => {
        try { return localStorage.getItem(prefix + key); } catch (_err) { return null; }
      },
      setItem: (key, value) => {
        try { localStorage.setItem(prefix + key, value); } catch (_err) { /* no storage: a speaker for this visit only */ }
      },
    };
  }

  // ── this device's own controls, while it is a speaker ─────────────────
  //
  // A device that plays shows the track where its system shows what plays:
  // the lock screen, the notification, a headset's buttons (the browser's
  // Media Session). While this page is one of the group's speakers the
  // group tells it what is heard, timed to the audio, and what it may
  // command, over the speaker's own connection: it does that for every
  // Sendspin client that asks. A media key's command goes back the same
  // way. (core.mediaView and core.mediaCommand have the how. The page's own
  // buttons stay on the HTTP API: they work on a page that is no speaker.)

  let deviceShown = null;   // what was last put on the device: { texts, keys }. Nothing is set twice

  const mediaSession = () => (typeof navigator !== 'undefined' && navigator.mediaSession ? navigator.mediaSession : null);

  /** A media key was pressed: send what it stands for. */
  function mediaKey(action, details) {
    const asked = core.mediaCommand(action, details);
    // (A key pressed in the moment this device stopped being a speaker is nobody's any more.)
    if (asked === null || sendspin === null || mstreamModule.speaker.state === 'off') { return; }
    try {
      sendspin.sendCommand(asked[0], asked[1]);
    } catch (_err) {
      // The group does not offer that any more: its next word takes the key away.
    }
  }

  /** Take off the device whatever this page put there. */
  function clearDevice() {
    const session = mediaSession();
    if (session === null || deviceShown === null) { return; }
    deviceShown = null;
    for (const action of Object.keys(core.MEDIA_ACTIONS)) {
      try { session.setActionHandler(action, null); } catch (_err) { /* an action this browser does not have */ }
    }
    session.metadata = null;
    session.playbackState = 'none';
  }

  /**
   * Put on the device what the group says of itself. `serverState` is what
   * the Sendspin client holds of the server's state, as it hands it over
   * whenever anything of it changes.
   */
  function showOnDevice(serverState) {
    const session = mediaSession();
    if (session === null) { return; }
    // A word that comes when this device is no speaker (a client that lets go
    // says so as it goes) is not shown. Whatever was shown has been taken off,
    // or is about to be, by what made it stop.
    if (sendspin === null || mstreamModule.speaker.state === 'off') { return; }
    // The client holds nothing of what plays: its connection has dropped, or
    // the group has yet to speak. What is shown stays. The audio it was sent
    // plays on for a moment, and the group speaks again when the connection
    // is back. (A group with nothing on says so, and that is taken off.)
    if (!serverState || !serverState.metadata) { return; }
    let progress = null;
    try { progress = sendspin.trackProgress; } catch (_err) { /* nothing to count from yet */ }
    const view = core.mediaView(serverState, progress);
    if (view === null) {
      clearDevice();
      return;
    }
    const texts = JSON.stringify([view.title, view.artist, view.album]);
    const keys = JSON.stringify(view.actions);
    const was = deviceShown === null ? { texts: null, keys: null } : deviceShown;
    if (texts !== was.texts && typeof MediaMetadata === 'function') {
      session.metadata = new MediaMetadata({ title: view.title, artist: view.artist, album: view.album, artwork: [] });
    }
    if (keys !== was.keys) {
      for (const action of Object.keys(view.actions)) {
        const handler = view.actions[action] ? (details) => { mediaKey(action, details); } : null;
        try { session.setActionHandler(action, handler); } catch (_err) { /* an action this browser does not have */ }
      }
    }
    deviceShown = { texts, keys };
    // Whether it plays or rests, as the group says. (The Sendspin client sets
    // this too, when its stream starts and when it ends, which is not always
    // when the group plays and rests: a seek keeps the stream while the audio
    // is prepared, and a device that joins a group at rest has no stream to
    // end. Left at that, a lock screen counts on through a track that rests.)
    session.playbackState = view.playing ? 'playing' : 'paused';
    // Where in the track it is, each time the group has said something: the device counts on from there.
    if (typeof session.setPositionState === 'function') {
      try {
        if (view.position === null) { session.setPositionState(); } else { session.setPositionState(view.position); }
      } catch (_err) { /* a place this browser will not take */ }
    }
  }

  mstreamModule.speaker = {
    // 'off', 'starting', 'on'. `id` is this device's speaker id once it has connected.
    state: 'off',
    id: null,
    // While 'on': is the connection up? (It finds its own way back when it drops.)
    linked: false,
    /** Can this browser be a speaker at all? (The library is loaded with the page.) */
    get supported() { return typeof SENDSPIN !== 'undefined' && typeof SENDSPIN.SendspinPlayer === 'function' && typeof WebSocket === 'function'; },
    subscribe(fn) { speakerListeners.add(fn); return () => { speakerListeners.delete(fn); }; },

    /**
     * Start playing the group on this device. Call it from the click itself:
     * a browser lets audio start only inside the handler of a click or a tap,
     * so unlocking the output is the first thing done here, before anything
     * is waited for.
     */
    start() {
      const self = mstreamModule.speaker;
      if (!self.supported || group.id === null || self.state !== 'off') { return Promise.resolve(self.state === 'on'); }
      if (sendspin === null) {
        sendspin = new SENDSPIN.SendspinPlayer({
          url: core.speakerUrl(window.location.href, getBase(), getToken(), group.id),
          clientName: core.deviceName(navigator),
          productName: 'mStream',
          manufacturer: 'mStream',
          // AES-GCM is native on the server under Bun as well; FLAC and PCM are what mStream sends.
          suite: 'aesgcm',
          codecs: ['flac', 'pcm'],
          storage: speakerStorage(),
          onStateChange: (state) => {
            speakerChanged();
            showOnDevice(state && state.serverState);
          },
          // The client finds its own way back when its connection drops. It
          // does the same after a connect that FAILED, and for ever: so it is
          // only left to it while this page says it is on. (Every path that
          // says off lets go of the client first. This is the net under them.)
          reconnect: {
            onReconnecting: () => {
              if (self.state !== 'on') {
                // The client calls this and THEN opens its next socket, which
                // arms its trying again: told to stop in here, it would be
                // undone at once. Told right after, it lets go of that socket too.
                const player = sendspin;
                Promise.resolve().then(() => { letGo(player); });
                if (self.linked) {
                  self.linked = false;
                  speakerChanged();
                }
                return;
              }
              self.linked = false;
              speakerChanged();
            },
            onReconnected: () => {
              if (self.state !== 'on') {
                letGo(sendspin);
                return;
              }
              self.linked = true;
              speakerChanged();
            },
          },
        });
      }
      const player = sendspin;
      const mine = ++starts;
      placed = false;
      self.state = 'starting';
      speakerChanged();
      // Stopped, or started again, since this press?
      const stale = () => mine !== starts || self.state !== 'starting';
      // One player, one connect at a time: a connect that was stopped on its
      // way is waited out. The output is unlocked now all the same.
      const attempt = Promise.all([player.unlock(), settling]).then(() => {
        if (stale()) { return false; }
        return player.connect().then(() => {
          if (stale()) {
            // (Unless a later press has the client by now: then it is that press's.)
            if (mine === starts) { letGo(player); }
            return false;
          }
          self.state = 'on';
          self.linked = true;
          self.id = player.clientId;
          speakerChanged();
          self.settle();
          return true;
        });
      }).catch((err) => {
        // A connect that failed is not the end of it for the client: the
        // close of its socket arms another try, and another, with no limit.
        // Left alone it would get through a little later and play, on a page
        // that says it is off. (Unless a later press has the client by now.)
        if (mine === starts) { letGo(player); }
        if (stale()) { return false; }
        self.state = 'off';
        self.linked = false;
        clearDevice();
        speakerChanged();
        say(core.label('speakers.noticeHere'), { error: err && typeof err.message === 'string' && err.message !== '' ? err.message : null });
        return false;
      });
      settling = attempt.then(() => {}, () => {});
      return attempt;
    },

    /** Stop playing on this device. The group plays on, on its other speakers. */
    stop() {
      const self = mstreamModule.speaker;
      self.state = 'off';
      self.linked = false;
      // Whatever it was doing: connected, connecting, or trying again by itself.
      letGo(sendspin);
      // And the device no longer shows a track it does not play.
      clearDevice();
      speakerChanged();
    },

    /**
     * A speaker is put where its address asks only when that group is its own
     * account's, and one the server remembers goes back where it was. This
     * page asked to play ITS group: when the state first shows this device
     * and shows it somewhere else, it is put in (an admin on another
     * account's group, a browser that last played another group). Once: a
     * speaker that is taken out of the group afterwards stays out.
     */
    settle() {
      const self = mstreamModule.speaker;
      if (placed || self.state !== 'on' || self.id === null || group.state === null || group.id === null) { return; }
      const seen = group.state.state.speakers.find((entry) => entry.id === self.id);
      // Only a state that shows it CONNECTED is about this connection. One
      // from before may still show this browser as it last was: offline, in
      // whatever group it then had. Going by that, it was "in this group
      // already" and never put in.
      if (!seen || seen.connected !== true) { return; }
      placed = true;
      if (seen.group === group.id) { return; }
      api.call('POST', `/groups/${encodeURIComponent(group.id)}/speakers`, { add: [self.id] }).then((answer) => {
        if (answer.ok) { group.refresh(); }
        else { say(core.label(answer.status === 0 ? 'speakers.noticeOffline' : 'speakers.noticeRefused'), { error: answer.error }); }
      });
    },
  };

  /**
   * The page is going away. The browser may keep it and show it again (the
   * Back button): it comes back as a page that is not a speaker, with a
   * client to make anew, and not as one that says it plays and does not.
   */
  function leaving() {
    if (sendspin === null) { return; }
    const player = sendspin;
    sendspin = null;
    starts += 1;
    mstreamModule.speaker.state = 'off';
    mstreamModule.speaker.linked = false;
    try { player.destroy('shutdown'); } catch (_err) { /* nothing to release */ }
    clearDevice();
    speakerChanged();
  }

  // ── the group, for the Speakers panel ─────────────────────────────────

  mstreamModule.group = group;
  mstreamModule.multiroomApi = api;

  // ── what this page does not show ──────────────────────────────────────
  //
  // Hidden by a style sheet put in while the page is still being read, so
  // that nothing flashes: the sidebar's Server Audio, Auto DJ and Transcode, the
  // player bar's Auto DJ switch, the visualizer, ReplayGain, playback speed
  // and the live playlist. The server only swaps the scripts
  // (src/api/multiroom-page.js).
  const hideCSS = document.createElement('style');
  hideCSS.textContent =
    '[onclick*="setupServerAudioPanel"],' +
    '[onclick*="autoDjPanel"],' +
    '[onclick*="setupTranscodePanel"]' +
    '{ display: none !important; }' +
    // (the player bar's own Auto DJ switch: a button that would do nothing)
    'svg.auto-dj { display: none !important; }' +
    '#main-overlay { display: none !important; }' +
    '.rpg { display: none !important; }' +
    '[onclick*="openPlaybackModal"] { display: none !important; }' +
    '[onclick*="openLivePlaylistModal"] { display: none !important; }' +
    '#livePlaylist { display: none !important; }';
  document.head.appendChild(hideCSS);

  window.VIZ = {
    toggleDom: () => {},
    connect: () => {},
    get: () => null,
  };

  // The badge where the visualizer's button was: which group this page plays.
  function showBadge() {
    const badge = document.getElementById('group-mode-badge');
    if (!badge) { return; }
    const name = group.group ? group.group.name : '';
    let words = name;
    if (typeof t === 'function') {
      if (group.gone) { words = t('speakers.noticeGone'); }
      else if (group.group === null) { words = t('speakers.loading'); }
      else { words = t('speakers.badge', { name }); }
    }
    if (badge.textContent !== words) { badge.textContent = words; }
  }

  // The badge's press (its markup is the server's, src/api/multiroom-page.js):
  // the Speakers panel. On a phone the column the panel is in may be the one
  // that is not up ("Now Playing" is): then the press would seem to do nothing.
  window.groupBadgePressed = () => {
    if (typeof changeView === 'function' && typeof speakersPanel === 'function') { changeView(speakersPanel, document.getElementById('nav-speakers')); }
    const tab = document.querySelector('.m-tab');
    if (tab && typeof toggleThing === 'function') { toggleThing(tab, true); }
  };

  // ── start ─────────────────────────────────────────────────────────────
  //
  // When the page has been read: the web app's own scripts (alpha/api.js,
  // alpha/m.js) have run by then, so the login token is where getToken()
  // looks for it. Nothing here waits for one: on a server with no accounts
  // there is none, ever.
  let ticking = null;
  function init() {
    group.start();
    // A playing track moves on between two states: four times a second is what the bar shows.
    if (ticking === null) { ticking = setInterval(copyPosition, 250); }
    if (typeof I18N !== 'undefined' && typeof I18N.onChange === 'function') { I18N.onChange(() => { showBadge(); }); }
    if (typeof window.addEventListener === 'function') { window.addEventListener('pagehide', leaving); }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    setTimeout(init, 0);
  }

  return mstreamModule;
})();
