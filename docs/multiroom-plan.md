# Multiroom (synced playback on Sendspin): build plan

Written 2026-12-01. The Phase 0 spike has been run (section 11) and the first six PRs of Phase 1 are built (section 7); nothing else is. Choices marked **default** are proposals, not decisions; section 9 lists the ones worth a second look.

## 1. Summary

- **What ships:** the server owns a play queue and sends the same audio, time-stamped, to any number of speakers, which play it in sync. A speaker is a browser tab, the server's own sound card, or (later) a third-party device. The wire protocol is [Sendspin](https://github.com/Sendspin/spec).
- **What it replaces:** Jukebox mode and Server Audio. Both are remote-control layers over a single player; neither can sync two devices. Their code goes: five source files (about 1,900 lines) and eight test files (1,760 lines), plus edits elsewhere. Six things they depend on stay (section 2.4).
- **Shape:**
  - A JavaScript playback engine in its own child process, started on first use.
  - Browsers reach it through the main port. The main server checks the mStream login, then relays messages without reading them.
  - The server's sound card is driven by `mstream-player` in a new `speaker` mode. It plays what the server sends and holds no queue.
  - Decoding and encoding stay in ffmpeg child processes.
- **Why Sendspin even before any third-party device:** the hard part of synced audio is on the client (clock filter, drift correction, scheduling in the browser). `sendspin-js` and `sendspin-rs` already do it. We write the server.
- **Order of work:**

| Phase | What | Estimate |
|---|---|---|
| 0 | Spike: prove browser sync against a minimal server | about 1 week |
| 1 | Engine and protocol core, no UI | 4–6 weeks |
| 2 | Web UI, guest remote, server speaker, then remove the old features | 4–6 weeks |
| 3 | Third-party Sendspin devices (LAN port, mDNS, pairing) | 5–8 weeks |
| 4 | Rest of the spec and playback extras | 3–5 weeks |

  Phases 0–2 are the replacement (9–13 weeks). Phases 3–4 make mStream a full Sendspin server. The estimates are mine, in weeks of focused work, give or take half.

## 2. What exists today

### 2.1 Jukebox

- A browser tab opens a WebSocket to the server (`src/api/remote.js:56`) and gets an 8-character code plus a restricted token (`jukebox: true`).
- Another device opens `/remote/<code>` (`remote.js:224`). It browses the library with the restricted token and posts commands to `/api/v1/jukebox/push-to-client` (`remote.js:123`). The server forwards each command over the WebSocket and the tab runs it on its own player (`webapp/assets/js/mstream.jukebox.js:83-193`).
- To show the queue, the remote asks the tab to post its queue to the server, waits 800 ms, then fetches it (`webapp/remote/index.html`).
- Audio plays in that one tab. The queue lives in the tab and dies with it.

### 2.2 Server audio

- With `autoBootServerAudio` on, the server spawns `mstream-player --port 3333` and proxies 17 routes under `/api/v1/server-playback/*` to its loopback HTTP API (`src/api/server-playback.js:251-269`). The queue lives in the Rust process.
- While the desktop player window is open, the server uses it as the engine instead (`src/state/server-audio.js:280-307`, the `desktop-player.json` claim).
- `/server-remote` serves `index.html` with `mstream.player.js` swapped for `mstream.server-audio.js` (`server-playback.js:181-201`). That file implements the web player's `MSTREAMPLAYER` interface over the API and polls `/status` twice a second.
- Access is per user: `users.allow_server_audio`, admins always.
- Gaps today: no Opus files, no Auto DJ, no ReplayGain, insert-at-position is a TODO, and the client lacks eight members of the interface (among them `hotkeys`, which `webapp/alpha/m.js:1032` calls unguarded).

### 2.3 Who calls these APIs

Only mStream's own web pages. The phone app (`mstream_music`) calls neither; it only mentions jukebox sessions in comments. The terminal player hosts the control API but never calls mStream's.

### 2.4 Is "rip it all out" right?

Yes for the feature code. These stay, because something else needs them:

| Stays | Why |
|---|---|
| `mstream-player` binary delivery (`src/util/mstream-player-bootstrap.js`, `bin/mstream-player/manifest.json`, staging in `scripts/build-bun.mjs`) | The same binary is the setup wizard, the Quick Connect page and the desktop player. It also gets the new speaker mode. |
| The restricted guest token (`buildJukeboxUser`, `src/api/auth.js:187-206`) and `refuseJukebox` on eight route prefixes | A guest with a code still needs a token that can browse but not write. Renamed and tied to a group. |
| The `/remote/<code>` page (`webapp/remote/`) | Same UI, pointed at the new API. |
| The page-swap trick (`rewriteIndexForServerAudio`) and the idea of its test, which pins it against the real `index.html` | Rewritten for group mode. |
| `ws`, `qr.js`, the upgrade forwarding in `src/util/bridge-listener.js` | `ws` carries `/sendspin`; Quick Connect uses `qr.js`. |
| The per-user permission | Renamed. |

### 2.5 Old to new

| Today | After |
|---|---|
| Jukebox: one tab plays, other devices send it commands | A group: the server owns the queue; browsers play it in sync or only control it |
| Jukebox code and `/remote/<code>` | Group invite code and the same page |
| `/server-remote` and `/api/v1/server-playback/*` | Group mode page and `/api/v1/multiroom/*`; the server's sound card is one speaker in a group |
| `mstream-player --port N`, holding the queue | `mstream-player speaker`, holding no queue |
| Desktop player adopted as the engine | Dropped. The desktop player is an ordinary client. |
| `autoBootServerAudio`, `rustPlayerPort` | `multiroom.serverSpeaker`; no port setting |
| `allow_server_audio` | Same column, renamed |

## 3. Decisions

Each is a default this plan builds on.

1. **Protocol.** Sendspin, pinned to one spec commit and to `@sendspin/sendspin-js` 6.1.0. The vendored web client and the server ship in the same mStream release, so our own clients never drift from the server.
2. **Language and process.** JavaScript, in a child process started with `launchWorker` (`src/util/worker-process.js:19`) under a new role `multiroom`. The main thread runs every database query synchronously; a separate process keeps the engine's timers and time stamps out of that.
3. **Names.** "Rooms" already means the terminal player's admin panels, so: feature "Multiroom", outputs "speakers", a set of speakers sharing one queue a "group" (Sendspin's own word). API under `/api/v1/multiroom/`.
4. **Browser path.** Browser → main port → relay → engine. The relay passes whole WebSocket messages, which works on Node and on both Bun versions tested. A raw byte pipe is cheaper for the main thread and works on Node and Bun 1.4.4, but not on Bun 1.3.14 (appendix A); it can replace the relay later if the cost ever matters.
5. **Trust for our own clients.** Sendspin encrypts every connection, and lets a server play to an unpaired client once the server's operator has approved it and the client allows it (`sendspin-js` does by default). For our clients the mStream login is that approval: the relay only carries connections whose token the main server verified. So phases 1–2 need none of Sendspin's pairing, and open no new port.
6. **Audio.** One ffmpeg decodes the current track to PCM. PCM goes to speakers as is, or through one ffmpeg encoder per format in use. FLAC frames are cut out of ffmpeg's output in JavaScript (verified lossless, appendix A). No new encoder dependency.
7. **One sample rate per group in v1:** 44.1 kHz, 16-bit, stereo, since most libraries are CD rips; other rates are resampled at decode. Native-rate and 24-bit streams are phase 4.
8. **Server speaker.** `mstream-player speaker`, built on the `sendspin` Rust crate. See risk 2.
9. **Permissions.** Any account may create a group and add its own browsers. Adding a speaker that is not yours (the server's sound card, later a paired device) needs the renamed flag; admins always pass. Guests control one group and cannot be speakers. (As built in PR 6 this is narrower until there is a speaker that belongs to no account: only an admin places another account's speaker, and the flag does nothing yet. Section 7, the PR 6 notes.)
10. **Clean break.** `/api/v1/jukebox/*` and `/api/v1/server-playback/*` are removed in the release where multiroom becomes the default, with no aliases.
11. **State reaches the UI by long-poll.** `GET /api/v1/multiroom/state?since=<rev>` answers when the revision changes or after 25 s. It replaces the 500 ms poll, needs no second WebSocket, and works through every proxy and tunnel that plain HTTP does.
12. **Play counts** go to the user who queued the track; a guest's go to the group's owner.

## 4. Architecture

### 4.1 Processes

```
 browser tab ── ws/wss ──▶ main server (Express, the normal port)
  sendspin-js               │ verifies the mStream token on the upgrade
                            │ relays whole messages, never reads them
                            ▼ loopback WebSocket
                    playback process   (child, role "multiroom")
                      protocol, groups, queue, scheduler
                      ├─ ffmpeg: track → PCM          one per playing group
                      └─ ffmpeg: PCM → FLAC           one per format in use
                            ▲ loopback WebSocket
 mstream-player speaker ────┘   (child of the main server; the sound card)

 main server ◀── JSON lines on stdin/stdout ──▶ playback process
```

- The child starts on the first `/sendspin` connection or API call, and at boot when the server speaker is on. It exits when its stdin closes, so it cannot outlive the server (as the p2p sidecar does, `src/state/discovery-p2p.js:15`).
- A soft reboot stops it. Groups come back paused with their queues; browsers reconnect by themselves.
- If it crashes, the main server restarts it with backoff and logs why.

### 4.2 Modules

| File | Job |
|---|---|
| `src/state/multiroom.js` | Main side: start, stop, restart, the request/reply client, event fan-out |
| `src/state/multiroom-speaker.js` | Main side: spawn and watch `mstream-player speaker` (takes over the binary lookup from `server-audio.js:200-222`) |
| `src/api/multiroom.js` | The `/sendspin` relay (login check on the upgrade, then whole messages both ways), and nothing else |
| `src/api/multiroom-control.js` | The HTTP routes: what a request may hold, who may ask, and the engine's answer as an HTTP one |
| `src/api/multiroom-items.js` | A library path becomes a queue item: where the file is, what the library knows of it, who queued it |
| `src/state/multiroom-feed.js` | The state as clients follow it: the last one the engine sent, this server's revision of it, and the requests that wait for the next |
| `src/state/multiroom-plays.js` | The engine's play events become plays in the stats |
| `src/multiroom/relay-protocol.js` | What the relay and the engine's listener share: the path, the header names, the largest message |
| `src/multiroom/process.mjs` | Child entry: payload, crash and signal handling, then hands over to the engine |
| `src/multiroom/engine.js` | The engine's top level: commands, state, identity, listener, clean shutdown |
| `src/multiroom/ipc.js` | The main ↔ engine line protocol: framing, requests, replies |
| `src/util/loop-lag.js` | The blocked-thread monitor both processes run |
| `src/multiroom/noise.js` | The Noise KKpsk2 handshake and both cipher suites |
| `src/multiroom/wire.js` | Message encode/decode, fragmentation, the audio chunk header |
| `src/multiroom/listener.js` | The engine's loopback WebSocket listener: takes the relay's connections, keeps the list of speakers |
| `src/multiroom/connection.js` | One client: handshake, hello, activation, time sync, role dispatch |
| `src/multiroom/fields.js` | Checks on the fields of a parsed message: type, range, length in bytes |
| `src/multiroom/clock.js` | The engine's clock: monotonic microseconds |
| `src/multiroom/groups.js` | The groups: who is in which, the commands, the events, what is saved, the group volume rule |
| `src/multiroom/queue.js` | One group's queue: tracks with ids, repeat, shuffle, what follows a track |
| `src/multiroom/scheduler.js` | The timeline: what to send to whom, and when |
| `src/multiroom/pipeline/` | `decoder.js` (a track to the master format), `encoders.js` (the master format to what a speaker asked for, in chunks), `flac-split.js` (FLAC frames out of ffmpeg's output), `formats.js` (what the server can send), `ffmpeg-process.js` (one ffmpeg child) |
| `src/multiroom/roles/` | `player.js` (what a speaker says about itself), `controller.js`, `metadata.js`; later `artwork.js` and the rest |
| `src/multiroom/store.js` | Saved state |
| `src/multiroom/identity.js` | The server's Sendspin key pair and the file that keeps it |

Crypto: X25519, SHA-256 and AES-GCM from `node:crypto`. ChaCha20-Poly1305 from `node:crypto` under Node and from `@noble/ciphers` under Bun, which has no native one. `sendspin-js` (Apache-2.0) has a handshake class for both sides that can be ported.

### 4.3 Main ↔ child messages

- **Requests** (main → child, each answered): create or delete a group, set its speakers, queue add / remove / move / play / clear, play, pause, stop, next, previous, seek, repeat, shuffle, group volume, speaker volume / mute / rename / forget, get state.
- **Events** (child → main): `ready` (its loopback port and the secret the relay must show there), `state` (revision + snapshot, debounced), `track-started` and `track-finished` (for play counts and scrobbling), `log`.
- **The child never opens the database.** The main server resolves each queue item before sending it: file path, library path, title, artist, album, duration, art file, who queued it. Clients only ever see library paths.

### 4.4 A connection, start to finish

1. The upgrade arrives on `/sendspin?token=…&group=…`. The main server turns the token into a user and refuses guest, federation and shared-playlist tokens. It opens the loopback leg as a request of its own, with the engine's secret (a new one at every engine start) and the user's name in headers, so no header the client sent reaches the engine. A WebSocket outlives the request that opened it, so the login is looked at again at every heartbeat: a speaker whose account is gone is dropped.
2. The client sends `client/init` (its public key and cipher choice). The child answers `server/init` and the first handshake message. The client answers the second. Everything after is encrypted.
3. `server/hello`, `client/hello` (roles, formats, buffer size), `server/activate`, `group/update`.
4. The client measures the clock offset in bursts of `client/time`, then sends `client/state`.
5. When the group plays: `stream/start` (format, FLAC header), then audio chunks, each `[4][time to play, µs][lead, µs][audio]`.
6. Pause ends the stream. Seek and skip clear it. A track change sends nothing: the stream continues, so playback is gapless.

### 4.5 Rules the scheduler must follow

From the spec's player role:

- A chunk is 15–150 ms. FLAC: one 4096-sample frame, 93 ms. PCM: 50 ms (the server's cost is per message, so not 20 ms).
- After a start or a clear, the first chunk is stamped at least `min_buffer_ms + output_delay_ms` ahead; a group uses the largest value among its speakers.
- Never send more than a speaker's `buffer_capacity` holds, counting every chunk whose play time has not passed.
- A speaker that joins late gets only chunks stamped in the future. So the engine keeps the next 30 s of PCM and encoded frames in memory per group (under 10 MB).
- Time stamps come from sample counts on the group's timeline, not from when data arrived.
- `client/time` is stamped first thing in the message handler and answered before other work.
- Filling a buffer is sliced: at most about 2 ms of work per tick. Unsliced, 30 s to 10 speakers blocked the thread for 133 ms.
- Group volume moves every speaker it can set by the same amount, spreading what a clamped speaker could not take.
- Scheduled metadata (a `server/state` stamped in the future) goes out one update at a time: a client holds one pending update and a second replaces it. Send the next only after the previous one's time has passed. (Found in Phase 0.)

### 4.6 Groups and saved state

- Every connected client is in exactly one group. One that nobody grouped sits alone in a stopped group.
- A group has a name, members, a queue of items with stable ids, a position, repeat, shuffle, and a state. On the wire there are only "playing" and "stopped"; a paused group reports stopped.
- Each user gets a default group on first use.
- Saved by the child to `<dbDirectory>/multiroom/state.json` through `src/util/atomic-json.js`: groups, queues, positions, known speakers. The server's Sendspin identity key sits beside it, owner-readable only. Losing that key makes the server look new to every client, which matters once devices are paired (phase 3).

### 4.7 HTTP API (as built in PR 6)

All under `/api/v1/multiroom`, behind the auth wall unless noted.

| Route | Does |
|---|---|
| `GET /state?since=<rev>` | The groups and speakers the caller may see; with `since`, a long-poll |
| `POST /groups`, `DELETE /groups/:gid` | Create (`{name}`), delete |
| `POST /groups/default` | The caller's own default group, made the first time. The word `default` also stands for it in `:gid` on every route below |
| `POST /groups/:gid/rename` | `{name}` |
| `POST /groups/:gid/speakers` | `{add, remove}` |
| `POST /groups/:gid/play`, `pause`, `stop`, `next`, `previous` | Transport; `play` takes `{positionMs?}` |
| `POST /groups/:gid/seek` | `{positionMs}` |
| `POST /groups/:gid/repeat`, `shuffle`, `volume` | `{mode}`, `{on}`, `{volume}` (the group's, 0–100) |
| `GET /groups/:gid/queue?from=&limit=` | A page of the queue |
| `POST /groups/:gid/queue/add` | `{files, at?, play?}`; answers `{ids, skipped}` |
| `POST /groups/:gid/queue/remove`, `move`, `play`, `clear` | By item id, not index |
| `POST /speakers/:sid/volume`, `mute`, `forget` | One speaker. (`rename` waits for the engine's `set_name`.) |
| `GET /api/v1/admin/multiroom/status` | The engine and the relay, for an admin |
| `POST /groups/:gid/invite` | A guest code (PR 8, not built) |
| `POST /guest/redeem` (before the auth wall) | Code → guest token (PR 8, not built) |

Queue items carry ids because several remotes edit one queue; index-based calls race.

### 4.8 Limits and hardening

- Size caps from the spec: `client/hello` at most 16,384 bytes and 10 levels deep; a small cap on the cleartext handshake messages; a cap on reassembled fragments; 30 s handshake timeouts. A protocol error closes the connection.
- Images are never decoded in the server process (the rule in `src/util/image-thumbs.js`). Artwork is scaled by ffmpeg.
- The child's loopback listener accepts only the relay's secret or the speaker's token.
- Caps on connections per user and on groups playing at once.
- The relay bounds what one speaker can cost the main process, which is the process everything else runs in: how much a speaker may send, how much may wait for a side that has stopped reading, and how long a socket it has given up on may linger. An upgrade it refuses keeps no socket. (The numbers are in the PR 3 notes, section 7.)
- A blocked-thread monitor in both processes: a timer that measures its own lateness and logs past a threshold. `monitorEventLoopDelay` is no use on Windows; in the earlier benchmarks it read back the 15.6 ms timer tick.

## 5. Clients

### 5.1 Web

- `webapp/assets/js/mstream.group-player.js` implements `MSTREAMPLAYER` over the API, replacing `mstream.server-audio.js`. A unit test compares its public member names with `mstream.player.js` so the two cannot drift apart again.
- `/group/<gid>` serves `index.html` with that script swapped in, the way `/server-remote` does today. Every existing "play" and "add to queue" button then targets the group.
- A Speakers panel replaces the Jukebox sidebar item: groups, speakers with volume sliders, "Play on this device", the invite code and QR.
- "Play on this device" starts a `SendspinPlayer` from `sendspin-js` on `/sendspin`, with the AES-GCM suite (native on the server under Bun). The click handler must call `unlock()` first or the browser will not start audio.
- `sendspin-js` is an ES module with four dependencies and the webapp has no build step. A script bundles the pinned version into `webapp/assets/js/lib/sendspin.js`, committed with its licence notice; a test checks the file matches the pin.
- Not in v1, as in server-audio mode today: Auto DJ, ReplayGain, playback rate, visualizer, live playlist. New in v1: Opus files play, insert-at-position works, the queue survives a restart.

### 5.2 Guest remote

- The group's owner creates an invite; the code and QR open `/remote/<code>`.
- The page redeems the code for a guest token: the owner's libraries, no writes, never admin, valid while the invite lives. This is today's jukebox token under a new name, with `refuseJukebox` renamed on the same eight route prefixes.
- A guest can browse, add, play, pause, skip, jump, remove and set volume, as now. The 800 ms round trips go; the state is on the server.

### 5.3 Server speaker (player repo)

- New subcommand `mstream-player speaker --url ws://127.0.0.1:<port>/sendspin --name <name>`, token in the environment. Player role only, PCM, its identity key under the data home.
- The main server spawns it when `multiroom.serverSpeaker` is on, restarts it with backoff, and kills it on exit.
- Needs a player release, then the pin PR from `update-mstream-player-manifest.yml`.
- Unavailable where the player cannot run: musl and Docker images, and headless Linux without ALSA. The admin card says which.
- The launcher stops passing `--serve-port`. The desktop player's lock and `desktop-player.json` stay; the launcher uses them to focus the window.

### 5.4 Admin

One card: multiroom on/off, server speaker on/off with its status, the list of known speakers (rename, forget), and the per-user permission as a translated label (today's is hard-coded English).

### 5.5 Later

- Phone app: remote control first (plain HTTP, cheap). Being a speaker needs native Sendspin libraries on Android and iOS; there is no Dart one.
- Desktop player as a speaker.

## 6. Removal inventory

### 6.1 Delete

| File | Lines |
|---|---|
| `src/api/remote.js` | 243 |
| `src/api/server-playback.js` | 302 |
| `src/state/server-audio.js` | 663 |
| `webapp/assets/js/mstream.jukebox.js` | 218 |
| `webapp/assets/js/mstream.server-audio.js` | 492 |
| `test/integration/jukebox-ws-handshake.test.mjs`, `server-audio-admin.test.mjs`, `server-playback-routes.test.mjs` | 336 |
| `test/unit/server-playback-routes.test.mjs`, `server-playback-vpath.test.mjs`, `server-remote-rewrite.test.mjs`, `server-audio-client.test.mjs`, `server-audio-lifecycle.test.mjs` | 1,424 |

### 6.2 Edit

- **Server:** `src/server.js` (two imports, five call sites); `src/api/auth.js:92-95` and `:187-206` (jukebox → guest); `refuseJukebox` in `src/api/discovery-plugin-jobs.js` and its eight callers; three admin endpoints and the user fields in `src/api/admin.js`; two helpers in `src/util/admin.js`.
- **Web:** `webapp/index.html:73` and the sidebar item at `:651-654`; the jukebox panel in `webapp/alpha/m.js:9421-9475` and the `serverAudioMode` check at `:896`; `webapp/remote/`; the server-audio card, port modal and user checkbox in `webapp/admin/index.js`.
- **Locales:** about 17 keys in each of the 12 files. They must change together; a test pins every locale to `en.json`.
- **Docs:** in `docs/openapi.yaml` the Server Playback and Jukebox blocks (≈ lines 7586–7993), three admin endpoints (≈ 9204–9279), and "jukebox session" wording on about 16 other routes; `docs/install.md:216-224`; the Jukebox bullet in `README.md:107` and nine translations.
- **Launcher:** the `--serve-port` plumbing in `rust-launcher/src/paths.rs:408-450`, `platform.rs:1435` and `tray_app.rs`, with their tests; `test/smoke/player-open-smoke.sh:254`, `:332`, `:363` expect the flag.
- **CI:** `.github/workflows/build-bun.yml:945` starts the staged player with `--port 3391`. Replace with a check of the speaker mode.
- **Tests that mint a jukebox token over the WebSocket:** `api-server-info`, `discovery-owned`, `discovery-peer-recs`, `discovery-plugin-jobs`, `discovery-taste`, `ytdl-jobs`. They mint a guest token from an invite instead. Also `framework-rejections.test.mjs:88`, `test/db/render-metadata-by-ids.test.mjs:78`, `test/helpers/server.mjs`, `test/smoke/api-error-codes-smoke.mjs:254`.

### 6.3 Migrations

- **Config.** The loader validates with unknown keys allowed and already strips retired settings (`src/state/config.js`, the block near line 1018). Add: `autoBootServerAudio: true` becomes `multiroom.serverSpeaker: true`; both old keys are removed with one log line.
- **Database, V81.** `ALTER TABLE users RENAME COLUMN allow_server_audio TO allow_shared_speakers`. Values carry over. The column is named in `src/db/manager.js:535-539`, `src/api/auth.js:164` and `:203`, `src/api/federation-auth.js:195`, `src/util/admin.js` (`addUser`, `editUserAccess`) and the admin user routes.
- **Changelog.** A "Removed" entry for both features and both API families, and an upgrade note.

## 7. Phases

### Phase 0: spike (about 1 week)

Throwaway branch, engine inside the main process, one track, PCM only. It answers:

1. Does `sendspin-js` 6.1.0 finish the handshake against our server and play?
2. How closely do two browsers and a phone stay together, by ear and by recording both with one microphone? Does a phone keep playing with its screen locked (iOS Safari, Android Chrome)?
3. Does the `sendspin` crate's example player stay in sync with the browsers, on Windows and Linux?
4. Does the relay work over Quick Connect, through `bridge-listener.js`?
5. Do the relay and the JavaScript ChaCha fallback behave on Bun 1.4.4 as on 1.3.14? (Needs the 1.4.4 download, about 115 MB.)

Out: written results and a go or no-go. A bad answer to 2 or 3 changes the plan before any real code exists.

### Phase 1: engine and protocol core (4–6 weeks)

Lands dark: `multiroom.enabled` off, no UI.

Since 2026-12-03 the work is on a feature branch, `feat/multiroom`: each PR below targets that branch, not master. No workflow runs on a push to it. A PR's test matrix runs when the PR is given the `full-ci` label, whatever its base.

| PR | Contents |
|---|---|
| 1 | Worker role, lifecycle, main ↔ child messages, saved state, blocked-thread monitor |
| 2 | Noise handshake (both suites), message codec, fragmentation, with published test vectors |
| 3 | Connection state machine, time sync, the `/sendspin` relay |
| 4 | Decoder, PCM chunks, FLAC encoder and frame splitter |
| 5 | Groups, queue, scheduler: start, pause, seek, skip, gapless track change, late join, buffer accounting |
| 6 | HTTP API, long-poll, permissions, OpenAPI, play-count events |

**PR 1 is built** (2026-12-01, branch `claude/multiroom-playback-worker`). What it settled beyond the table:

- The engine is the worker role `multiroom`, off unless `multiroom.enabled` is set, and even then started by the first request, not at boot. It leaves when its input pipe closes, so it cannot outlive the server; a test kills the owning process the hard way and watches the engine go.
- Restart rule: an engine that was running and died comes back on a ladder (1, 2, 5, 15, 30 s; reset after a minute of uptime). A first start that fails is just the caller's 503, and the next request tries again. That keeps a broken install from retrying forever.
- The main thread's stall monitor runs only while multiroom is on, so nothing changes for anyone else. Each report says how much CPU the process used during the gap, which separates a busy thread from a slow disk or a laptop that slept.
- No route reaches the engine yet. Its commands are `ping`, `status`, `state.get` and `shutdown`; the state document is defined (`version`, `groups`, `speakers`) and nothing fills it until PR 5.
- Merged into `feat/multiroom` on 2026-12-03 (#1141). Checked by hand before that: the scenarios of `test/integration/multiroom-engine.test.mjs` against `bun build --compile` binaries on Windows instead of `node` or `bun` running the source tree, 6 of 6. Not covered by that check: a compiled server starting the engine itself, and Linux and macOS binaries.

**PR 2 is built** (2026-12-03, branch `claude/multiroom-noise-wire`, on top of PR 1). It is `src/multiroom/noise.js` and `src/multiroom/wire.js` with their tests; nothing calls them yet. What it settled beyond the table:

- "Published test vectors" are the cacophony project's KKpsk2 vectors for both suites, kept in `test/fixtures/noise-kkpsk2-vectors.json`. `noise.js` reproduces them byte for byte in both roles, on Node and on Bun, with the runtime's own ChaCha20-Poly1305 and with the JavaScript one.
- One new dependency, `@noble/ciphers` (MIT, no dependencies of its own), for ChaCha20-Poly1305 where the runtime has none. It is imported on every runtime, so the tests can run Bun's code path on Node.
- Reading message 2 has two forms: under one pre-shared key, or under a key with a named fallback, and then it says whether it fell back. The spec's Sentinel fallback needs the second: a client that lost its pairing answers with the Sentinel key, and the server has to check for that before giving up. A session that fell back is an unpaired one.
- Everything read from the wire is strict. An id or a handshake message must be the one unpadded base64url spelling of its bytes, and JSON must be valid UTF-8 with no byte-order mark. What a peer gets wrong surfaces as a `NoiseError` or a `WireError` and means "close the connection"; anything else thrown is a mistake of ours. After one such error the session and the reassembler refuse everything.
- What goes out as WebSocket text is returned as a string and what goes out as binary as Buffers, so the default way of sending each is the right one. (`ws.send(buffer)` sends a binary message, which a client must refuse during the handshake.)
- Limits where the spec leaves the choice to us: 4,096 bytes for a cleartext handshake message, 1 MiB for a message reassembled from a client's fragments, and 64 levels of JSON nesting. A `client/init` is parsed up to 65,536 bytes to find its version, so a later version's larger message is still answered `unsupported_version`.
- Private keys are held in `node:crypto` key objects. The few byte copies the handshake needs are made outside the shared Buffer pool and zeroed after use, so no key sits in memory next to an outgoing message.
- The spec renamed the first byte of a binary message from its "ID" to its "type" on 2026-12-03. Only the word changed; `wire.js` uses the new one.
- Reviewed, as section 8 asks, by two independent passes, one per file. They found no error in the cryptography or the framing. They did find a way to exhaust memory (a peer's endless empty fragments were all kept) and several traps for the code that will call these modules. All are fixed and tested, except two left as they are on purpose: a `version` written `1.0` counts as 1, and the client-side audio decoder refuses a timestamp a JavaScript number cannot hold exactly.
- Checked by hand, not by the test suite: the real `sendspin-js` 6.1.0 against these modules, at the Noise layer in both roles and end to end through the spike's server on Node, Bun 1.3.14 and Bun 1.4.4; and a `bun build --compile` binary, which writes the same handshake bytes as Node.
- Building and encrypting one 9.6 kB audio chunk costs what it cost in the spike: about 37 µs on Node with either suite, and on Bun about 14 µs with AES-GCM and about 290 µs with ChaCha20-Poly1305 (measured on a busy machine).
- For PR 3, which makes the first calls: check that phase 1 messages arrived as text and phase 2 as binary; answer a `NoiseError` from `createHandshake` (a client key no handshake can be made with) as `server/error` `malformed`; look at `fellBack`; and set the WebSocket listener's `maxPayload` to 65,535 (`MAX_WEBSOCKET_MESSAGE_BYTES`), because the checks in `wire.js` only see what the listener let through.
- Merged into `feat/multiroom` on 2026-12-03 (#1143). Checked by hand before that: the Rust crate's example player (`Sendspin/sendspin-rs` at e9a2cdb) through the spike's server with these modules in place of the spike's own, on Node and on Bun 1.4.4. It handshakes and plays as it did against the spike.

**PR 3 is built** (2026-12-03, branch `claude/multiroom-connection`, on `feat/multiroom`). A Sendspin client that connects to `/sendspin` gets as far as an activated, clock-synced, idle speaker. There is no audio yet, and `/sendspin` is the only way anything reaches the engine. What it settled beyond the table:

- Where the pieces are. The relay is in the main process (`src/api/multiroom.js`). The engine listens on a loopback port the system picks (`listener.js`) and runs one `connection.js` per client; `relay-protocol.js` is what the two sides share. The remote-control WebSocket (`src/api/remote.js`) used to answer every upgrade on the public listener; it now routes its own and leaves `/sendspin` alone.
- The login is checked on the upgrade, by the auth wall's rules and in its order: a federation key or guest token is refused first, then a server with no accounts takes anyone, then the token has to verify and name an account that exists. Remote-control guest tokens and shared-playlist tokens are refused. The token is read from `?token=` only. While multiroom is off the endpoint answers 404.
- The login is checked again at every heartbeat (30 s). A speaker whose account has been removed is dropped, and so is one that connected while the server had no accounts, once it has one.
- The relay proves itself to the engine with a secret the engine makes at each start and reports in its `ready` event, and names the account in a header. The engine refuses everything else that tries its port.
- What one speaker can cost the main process is bounded in the relay. It may send 400 messages or 1 MB at once and then 100 messages or 256 kB a second; 8 messages or 64 kB before the engine leg is open; 16 MB may wait for a side that has stopped reading; 32 connections per account, 200 in all, and a socket the relay has given up on counts until it has closed. (On a server with no accounts every speaker is the same account, so there the limit is 32 in all.) A speaker over its allowance, or one that has stopped reading, is cut off rather than asked to close. A ping has to be answered with its own payload: a pong nobody asked for proves nothing.
- A refused upgrade is answered with a plain HTTP status and its socket destroyed once the answer is out. Ending the socket is not enough. A refused peer that kept its own end open kept a socket on the server for as long as it liked, with no login, and with multiroom off as well.
- Close codes are ours to choose, since the spec names none: 1000 when the engine closed the connection (it closes without a word on a protocol error), 1012 when the engine stops or dies, 1013 when it cannot be had, 1008 for a login that is gone or a speaker that sent too much before the engine could take it, 1001 when the server stops or reboots or the speaker stops answering pings. `sendspin-js` reconnects after any of them.
- The identity is a file of its own, `identity.json`, written through a temporary file with mode 0600. A file with no usable key in it is set aside as `.bad`. A file that is there but cannot be read is never written over, because it may hold the key: that run uses a key that is not saved.
- The connection follows the spec at `daf681a5` (2026-12-03), strictly. An unusable `client/init` is answered with `server/error`, a first message sent as binary included; every later failure closes the connection without a word, with the reason in the server's log. A value outside its range closes the connection whether or not the role it belongs to ends up active. A message type the spec does not define is ignored, whatever its prefix; one the spec defines for the server to send closes the connection.
- Only `player@v1` is implemented, and it is activated only for a client that lists a format the server can send (FLAC at 16 or 24 bits or PCM at 16, mono or stereo, 44.1 or 48 kHz). `server/activate` declares no activity yet. Until PR 5 has groups, each speaker is alone in a stopped group named after it. `client/leave` and `client/command` are accepted and do nothing.
- Pairing is not here. Every connection uses the published Sentinel key, and a browser that came through the relay counts as approved by the operator (decision 5). The handshake's other paths, a named key and a client that falls back from it to the Sentinel key, are implemented and tested, but nothing passes a named key yet.
- The engine's clock is `process.hrtime` in whole microseconds. A clock request is stamped before anything else is done with the message, and its answer right before it is encrypted.
- An engine that died comes back on the ladder, and a caller no longer jumps it (a change to PR 1's controller). Browsers reconnect within a second of losing the engine, and each reconnect used to start one at once, so an engine that kept crashing was restarted as fast as it could die. While the restart is waiting, a request is a 503 and a speaker is told to come back (1013).
- An engine that does not report ready in time is killed with SIGKILL. On Linux and macOS it used to get a signal it only makes a note of while it is still starting, so one stuck in its start-up was never killed.
- The engine's new `speakers` command returns one entry per speaker: under a kilobyte for an ordinary one, and bounded at a few kilobytes whatever the client sent. Nothing in the main server asks for it yet.
- Checked by hand, not by the test suite: the real `sendspin-js` 6.1.0, headless in Node, through a real server's `/sendspin` with the server and engine on Node 24 and on Bun 1.4.4. Both cipher suites handshake, sync, stay connected through several heartbeats, and a volume change reaches the engine. The Rust crate's example player (e9a2cdb) completes the handshake and is then dropped at its first `client/state`, which still has the pre-release shape (section 11, point 8). The choice left open there, an upstream fix or a server that takes both shapes, is still open, and is due before the server speaker (PR 9).
- Reviewed, as section 8 asks, by four independent passes: conformance to the spec, the security of the relay and the listener, start-up, shutdown and failure paths, and the tests themselves. They found no way past the login and no way to crash either process. What they did find is fixed and tested: the refused upgrade that kept its socket, the missing limit on what a speaker may send (one account could starve the engine and fill the main server's memory), a speaker outliving its login, a key file that could not be read being replaced by a new key, the restart ladder being skipped, a token that could not be decoded reaching the log as a stack trace, and several smaller departures from the spec. The pass over the tests changed the source in memory, one line at a time, and ran the suites against each change: 83 changes, of which 76 now fail a test. Six change nothing a test could see on Windows: four checks that something else makes as well, one guard that cannot be reached, and the key file's mode, which the Linux and macOS legs check. One no longer applied after the code it changed was rewritten. The pass also found tests that failed when the machine was busy for a moment. The heartbeat tests are now driven by the test, not by a timer, and every wait has a limit, so a regression fails a test instead of holding the run.
- For the PRs that follow. PR 5: the relay's 16 MB limit has to stay above what the engine sends ahead to one speaker; the engine does not yet look at what is queued towards the relay; the `group` parameter of the address reaches the engine and is not used; and the automatic update's idle check (`src/util/update-check.js`) cannot see speakers, so a server that has played to speakers for ten minutes with no other request would count as idle and restart into an update. It has to ask whether a group is playing. Phase 4: the allowance for what a speaker may send has to be looked at again for the source role, which sends audio.

**PR 4 is built** (2026-12-05, branch `claude/multiroom-pipeline`, on top of PR 3). It is `src/multiroom/pipeline/` with its tests. Nothing calls it yet: the scheduler of PR 5 will. What it settled beyond the table:

- Where the pieces are. `decoder.js` turns one track into the master format (16-bit stereo at 44.1 kHz) through one ffmpeg. `encoders.js` turns the master format into what a speaker asked for and cuts it into chunks. `flac-split.js` cuts ffmpeg's FLAC output into the codec header and whole frames. `formats.js` is the one table of what this server can send, and the player role now asks it. `ffmpeg-process.js` is the one way an ffmpeg is started, watched and ended.
- The decoder is read from; it does not push. The scheduler asks for the next N frames and gets exactly those, at the end of the track what is left, and then nothing. ffmpeg decodes several hundred times faster than music plays, so once three seconds of audio wait unread the decoder stops reading ffmpeg's pipe, and the full pipe stops ffmpeg: a group that has stopped asking costs half a megabyte and no CPU. A position in a track is a count of frames of the master format, kept by the caller. A start position is a seek inside the file, so starting at minute 50 costs what starting at minute 0 does.
- What comes out is the file's own audio wherever that is possible. A 16-bit stereo file at 44.1 kHz comes through bit for bit. A mono file is copied to both sides at its own level: ffmpeg's own way from mono to stereo gives each side 0.707 of the signal, which would play every mono track 3 dB quieter than the stereo tracks around it (measured). More than two channels are mixed down by ffmpeg's rules. Another sample rate is resampled, and the resampler keeps time: a click stays on the frame it belongs to (measured, from a seek as well).
- Left as ffmpeg does it, all measured. A seek lands on the sample in WAV and FLAC; in MP3 on the right place, with the first 30 ms differing while the decoder settles; in AAC and Vorbis a few hundred frames late or early (349 and 128 in the files tried). So a position counted from a seek is good to about ten milliseconds in a lossy file, not to the frame. A file with one channel that is labelled as a left or right speaker still comes out 3 dB down, and one with two channels labelled as anything but left and right (a left and a centre, a pair of surrounds) is refused by ffmpeg's mixer and cannot be decoded; both are rare. Sources of 24 bits and lossy sources are rounded to 16 bits without dither. ReplayGain is not applied anywhere yet: whether it belongs in the decoder's filter chain or with the speaker is a question for PR 5.
- One encoder per format in use. The master format needs no process: it is cut into 50 ms chunks. Every other format is one ffmpeg, fed on its stdin. Other PCM is cut the same way after it; FLAC goes through the splitter, and each frame (4096 samples: 93 ms at 44.1 kHz, 85 ms at 48) is a chunk. A chunk carries its place in the encoder's output as a count of frames at that format's own rate. That count is all a time stamp needs, because the resampler keeps time; nothing is stamped by when it turned up.
- FLAC frames are found without decoding them. The splitter keeps a CRC-16 running over the frame it is collecting, and takes a sync code for the start of the next frame only where that checksum has come to zero, the header there passes its own CRC-8, and its frame number is the one that has to follow. What that cannot rule out is stated in the file and pinned by a test: audio would have to carry a correct checksum of everything before it and then a correct header with the right number, about one byte position in 2^48 by chance, and a file built to do it costs its own listeners two chunks. Two checks stand behind the splitter in the encoder: the stream's STREAMINFO must say the format that was asked for, and every frame but a stream's last must be exactly one block. Either failing ends that format's stream with an error rather than sending audio with wrong time stamps.
- ffmpeg keeps the newest audio to itself: up to two blocks, about 190 ms, come out only when more audio follows or its input ends (measured; silence too, which FLAC stores in 14 bytes a frame). So the end of a queue needs the encoder ended, and a seek or a skip needs it stopped and a new one started: there is no way to make ffmpeg forget what it holds.
- How things fail. A track that cannot be decoded is a `DecodeError` carrying ffmpeg's last words, raised only after what was decoded has been read, so a damaged file plays as far as it goes. A format's stream that breaks (ffmpeg would not start, stopped, stopped reading, or wrote what cannot be followed) is an `EncodeError` to every waiting and later write, and its ffmpeg is killed. Stopping either is never an error. Nothing in the pipeline throws into the engine's event loop, where anything uncaught is fatal: every pipe has an error handler, the promises that report an end resolve and never reject, a logger that throws is ignored, and a callback of the scheduler's that throws breaks the one stream it was called for, as an `EncodeError` with what was thrown as its cause.
- What the pipeline asks of the scheduler. Every decoder and encoder has to be ended: read to its end, ended, or stopped. One that is merely dropped keeps its ffmpeg waiting for as long as the engine runs, and a decoder's keeps the track's file open. `runningFfmpeg()` counts the ffmpeg processes that have not gone, so that a leak shows as a number that only grows. Every `read()` and `write()` has to be waited for or caught, because a rejection nobody handles is fatal in the engine too; a decoder that has been stopped never rejects.
- An ffmpeg does not outlive the engine. On Windows the runtime ends its children with itself. Elsewhere it is the pipes: an ffmpeg that is writing to a dead engine fails on its next write, one that is reading from it sees the end of its input. A test kills the owning process the hard way, as Node and as Bun, and watches both kinds go.
- Node and Bun 1.4.4 give out the same bytes. Two differences reach the caller. On Windows, Bun reports an exit code in 8 bits where Node reports all 32. And Bun answers the first `write()` to an encoder at once, where Node answers when ffmpeg's pipe has the audio: under Bun a failure can be told to the write after the one that met it, and one write more can be on its way.
- Measured here: five minutes of noise to FLAC in 0.6 s; ten minutes of FLAC decoded in under a second; a decoder that is held back keeps about 300 kB at a mark of 256 kB, with ffmpeg's CPU time flat while it waits.
- The tests. The splitter is tested against streams from a FLAC writer of the tests' own (`test/helpers/flac-writer.mjs`), which shares no code with it and whose output ffmpeg decodes back to the audio it was given. Decoder and encoders are tested against a stand-in for ffmpeg, and then against the real one, on Node and on Bun: 141 tests, 17 of them with the real ffmpeg. Those start 26 ffmpeg processes in a run (19 without the Bun leg), together, because one start costs about 15 s on the Windows runners; each piece of that work has its own time limit, because a `describe` timeout does not reach its `before` hook.
- Reviewed by three independent passes: the FLAC format and the splitter, processes and pipes, and the tests themselves. The first checked the splitter against RFC 9639 field by field and against the real ffmpeg, in all eight FLAC formats with fourteen signals each and with the stream cut at every position, and found no defect in it; it did find a test that built FLAC no decoder accepts (frame numbers past 31 bits), and the splitter now refuses such a header as a decoder does. The second found no crash, hang or leak in the pipeline's own logic on either runtime. What it found is fixed: a callback that threw was fatal to the engine or made a promise reject that must not, and the comments promised more exactness of a seek and of the channel mix than ffmpeg delivers. The third changed the source one line at a time, 189 changes, and ran the suites against each. 143 failed a test. Of the 46 that did not, seventeen were gaps, now closed (the frame header's fields, the table of block sizes, the two size limits to the byte, the shortest frame, a track's last frame, the list of protocols), and the rest change nothing a test could see. After the fixes the changes were run again, with the dozen whose lines had been rewritten written anew and two dozen more aimed at the new code. What still passes is twelve changes that alter nothing a caller can observe, and ffmpeg arguments whose effect the bundled build hides; the unit suites pin those as arguments. It also found tests that passed for the wrong reason: one for `stop()` that passed with the kill removed, and a stand-in for ffmpeg that behaved unlike the real one when a write was on its way as ffmpeg went. Seventy runs of the suites, plain and on a machine kept busy, had no failure.
- Not covered: `-map 0:a:0` against a file with two audio streams, and every ffmpeg build but the one on this machine. The macOS runners use another build than Linux and Windows, and the build here is older than the one the manifest pins, so the first matrix run is the first run against the pinned builds.
- For PR 5. The engine has no ffmpeg path yet: the main server resolves it (`ffmpegBin()`), and at boot it can still be downloading, so it has to travel with the request, not with the payload. An encoder whose ffmpeg stops reading makes `write()` wait for as long as it does; the scheduler needs the limit on that. Keep one encoder across a gapless track change: ending it at each track would put a short frame in the middle of a stream. Choose, where a speaker allows it, a format at the master's rate, which costs no resampling. Pausing can keep the decoder (cheap, but it holds the file open) or stop it and start another at the same frame.

**PR 5 is built** (2026-12-06, branch `claude/multiroom-scheduler`, on top of PR 4). A group plays a queue to its speakers, in sync: start, pause, seek, skip, a gapless track change, a speaker that joins late. It is still dark. No route reaches it (PR 6's will), so it is driven by its tests and, by hand, over the engine's pipe. What it settled beyond the table:

- Where the pieces are. `queue.js` is a group's queue and nothing else: ids, repeat, shuffle, what follows a track. `scheduler.js` is one group's audio while it plays: what is decoded, encoded and sent to whom, and with which time stamp. `groups.js` is everything around it: the groups, which group each client is in, the commands, the events, what is saved. (The module table called that `group.js`; it now has both files.) `connection.js` gained what a group and a scheduler tell a client with, each message behind the condition the spec sets for it; `listener.js` tells the groups what becomes of each connection; `engine.js` passes the commands on.
- One timeline. While a group plays there is one stream of frames, counted from zero at 44.1 kHz, and one pin: the server time at which frame zero plays. Every time stamp is the pin plus a count of frames, rounded once. A start, a seek and a skip each make a new timeline. The pin is set only once every format in use has its first chunk (FLAC cannot even be announced before its header exists), so the audio is prepared first and timed second. A decoder that is slow to start holds the pin for as long as it takes; a slow encoder holds it for 2.5 s, after which its speakers join as a late one does. On a seek or a skip the old audio goes on being sent until the new is ready. Measured here, on Node and on Bun: from the command to the first new audio on its way to the speakers takes 100 to 220 ms, and that audio is stamped 250 to 400 ms ahead.
- How far ahead the first chunk is stamped: the larger of a speaker's `required_lead_time_ms` and `min_buffer_ms`, plus its `output_delay_ms`, plus 150 ms for the network and this thread; never under 250 ms, and what a speaker asks for counts for 10 s at most. A group uses the largest among its speakers.
- What a speaker is sent. `stream/start` goes out right before the first chunk of its stream, not earlier, and again on a stream that goes on only when what it would say has changed (another format, or an encoder whose FLAC header differs). After its lead a speaker gets two seconds at once, and then its buffer fills at four times the speed it plays, up to 30 s ahead. What has been sent cannot be overtaken: a volume change waits behind it, and the next seek throws it away. The engine also holds back while a speaker's own socket has more than 256 KiB unsent. Each tick deals one chunk to each speaker in turn for 2 ms at most, so every buffer fills at the same pace.
- A speaker's buffer is counted as the spec counts it: a chunk in full, with its 13-byte header, until it has finished playing, which is its end on the timeline less the speaker's output delay; a changed delay moves every one of those moments, also for chunks that had been counted out. A speaker with nothing buffered is never sent a chunk that is due sooner than its `min_buffer_ms` plus its output delay plus 50 ms: it is caught up from its full lead ahead, as a late speaker is, and the engine counts each time that happens. A speaker whose buffer cannot hold one chunk is sent nothing, and the log says so once.
- Which format. The one a speaker says it prefers now, else the first it listed that the server can make. `sendspin-js` lists 48 kHz before 44.1 kHz for every codec; when the first choice is not at the master's rate and the speaker listed the same thing at 44.1 kHz, it gets that, so nothing is resampled and what it plays is the file's own samples. One encoder per format in use; speakers of one format share its chunks. A format nobody had yet starts its lead and 400 ms ahead of now. A speaker that changes format in the middle of a stream goes on exactly where its audio ended: on the encoder the others of that format share when a chunk of it begins at that very frame, and otherwise on one of its own. (One whose audio has run out has nothing to go on from: it joins the others, as a late speaker does.) An encoder that breaks is started again, three times at most for a format, where the speaker that has had least goes on, so nobody gets anything twice. A speaker that still holds audio goes on at the frame where it ends: when that is not where a block of the new encoder begins, it gets an encoder of its own from there, so nobody is left with a hole either. A speaker whose audio has run out goes on a little ahead of now. After the third time its speakers go without until playback is started again; a change of their state in between does not start a stream the server has ended.
- From one track to the next. The next track is taken from the queue five seconds before the playing one ends, and from then on its first seconds are in the speakers' buffers. The same encoders run on, so a track change is told to nobody and is heard as nothing. An edit to the queue that changes what was already taken (something put next, the next track removed, shuffle or repeat changed, all in those last seconds) cannot be made quietly without clearing part of a speaker's buffer, which the spec allows (`stream/clear` with `from_timestamp`) and this version does not use: the audio is prepared again from where it is, the speakers drop what they hold, and playback goes on after a short gap. Every other edit is not heard. With shuffle on, a track added in those seconds lands after the one that was taken.
- The end of a queue. Each encoder is told the audio is over, so ffmpeg gives up the frames it was holding, and the streams end when the last frame has played, not when it was sent. Something queued before that moment follows without a gap, on new encoders that begin at the same frame, after the old ones have given up their last frames. An old one that has not finished in 15 s has hung: it is ended, and the new one starts without its last frames.
- What goes wrong, and what then. A track that cannot be decoded is skipped and reported, and plays as far as it goes if it breaks in the middle. A file with no audio in it counts as one that could not be played, or a queue of such files with repeat on would be gone round for ever. Three tracks in a row with nothing played end the playback with the reason, once what was already on its way to the speakers has played. An ffmpeg that gives or takes nothing for 15 s is given up on (60 s for its first audio: a start can take that long on a busy machine). The audio an encoder has not taken yet is kept for it, up to 30 s behind what is playing; an encoder further behind than that is started again from what plays now, so a slow or stuck ffmpeg cannot make the engine keep every second that plays. Nothing that runs from a timer, a microtask or a promise nobody waits for can throw into the engine's event loop: a mistake in the scheduler, or in the group's code that it calls, ends that group's playback, tells its speakers, and is logged; the engine and the other groups go on.
- Groups. Every client is in exactly one group and is told which. One that belongs to no group sits alone in a stopped group that exists for that connection only. Each account has a group that is made the first time it is asked for; more are made by hand. A speaker's address may name a group (`?group=`), and gets it only when the group is its own account's. Which group a speaker belongs to is remembered under the id its key gives it, so it is back there when it reconnects; one that belongs to no group is known only while it is connected. A speaker may have several connections (two tabs of one browser share a key): each is played to, commands for the speaker go to all of them, and all of them are in the group the newest one asked for. Limits: 64 groups; of the speakers that are not connected, 64 remembered for one account and 512 in all, the longest gone forgotten first; 16 groups playing at once; 10,000 tracks in a queue.
- Belonging and sitting. A speaker that reports `available: false`, or sends `client/leave`, is taken out of its group's playback and sits alone; it still belongs to the group. Being free again does not put it back, as the spec forbids. The next start of playback does, unless it is in use by something else at that moment, and so does putting it in a group by hand. When it was the only one listening there is nobody to go on playing to: the group is paused, and the speaker stays where it is, which is what the spec asks for a client that is alone in its group.
- Playback is declared on a connection (`server/activate`) before its group is said to play, and dropped only after its stream has ended. A speaker that connects to a group that is playing has it declared in the first `server/activate` it gets. Pause ends the streams and every ffmpeg; play starts a new stream from the same frame. A paused group reports stopped on the wire.
- A group that plays to nobody is paused after 30 s, at the place its last listener heard, and at once if what it was playing runs out before that. Nobody means no speaker that can hear it: one that has connected counts from the moment it has said what state it is in and that nothing else is using it. A page reload or an engine restart is back long before the 30 s are over and finds the music where it would have been. A command that reaches the group meanwhile (from a remote, say) acts on where the group has got to, which is what its state shows: a pause rests there, and after a seek or a skip the 30 s start again from the new place. Without all this a forgotten group on repeat would keep the automatic update from ever finding the server idle.
- Plays. `track-started` and `track-finished` are about plays, for the play counts of PR 6. A play begins when a track's first frame leaves the speakers. A pause and a seek go on with the same play. A skip, a stop, or leaving a paused track for another ends it, with how much of it was heard. A track that plays out completes it. Each time round under repeat is a play of its own. What plays to nobody is not a play: the events are held back while nobody listens and sent as they happened if a listener is back in time. In every other case they are dropped and the play ends at what was heard of it: when nobody comes, when what was playing runs out, and when a command stops or moves the group first.
- What the main server sees. A `state` event follows every change by 100 ms, with a revision number and the whole state: the groups (state, current track, position, modes, who belongs, how many are listening, volume, the last error) and the speakers. The queue's tracks are not in it, only their count and a number that changes with every edit; they are fetched a page at a time (`queue.get`, 500 tracks), so an event stays small whatever is queued. Where a file is on disk never leaves the engine: not in the state, not in an event, not in `queue.get`, and not in an error. A track that could not be played is shown with one of a few fixed reasons; ffmpeg's own words, which name the file and where ffmpeg is, go to the server's log and nowhere else.
- What is saved. The groups with their queues (the engine never opens the database, so each track is saved with its file) and where each speaker belongs. The place of a playing group is written down every ten seconds and at every change; a queue's tracks are copied for that only when the queue has changed. A group that was playing when the engine went comes back paused: a test kills the engine the hard way and starts another on the same data. Saved state that does not hold together loses what cannot be used and nothing else. Stopping the engine the polite way pauses what plays first.
- Volume. A group's volume is the mean of the speakers it can set: one that only reports where its knob is (the spec allows that) is shown with the speaker and is not counted, or a group set to 60 would show something else. Setting it moves every speaker by the same amount and shares out what a speaker at 0 or 100 could not take, as in the spike. A speaker's volume is what it last reported, not what it was last told.
- The main server's side. Every request tells the engine where ffmpeg is, because at boot the server may still be fetching it. `playing()` says whether a group is playing, from the engine's last `state` event, and the automatic update asks it before it calls the server idle. The protocol between the two is version 2: `state.get` now answers with the live state.
- The engine's commands: `state.get`; `group.create`, `group.default`, `group.rename`, `group.delete`, `group.speakers`; `queue.get`, `queue.add` (`at`, `play`), `queue.remove`, `queue.move`, `queue.clear`, `queue.play`; `play` (`positionMs`), `pause`, `stop`, `seek`, `next`, `previous`, `repeat`, `shuffle`; `group.volume`, `speaker.volume`, `speaker.mute`, `speaker.forget`. `status` also says whether anything plays and how many ffmpeg processes are running, which is zero whenever nothing plays. `speakers` now shows, for each, how many bytes its socket has taken and not sent.
- The tests. The scheduler, the groups and the queue are tested on a clock the test moves, with stand-ins for ffmpeg and for the speakers (`test/helpers/multiroom-fakes.mjs`): 82, 75 and 25 tests. The stand-ins answer as the real things do: a stopped decoder's read gives nothing, a stopped encoder's write is refused, a speaker's volume changes when it reports it. A stand-in speaker refuses what a real connection refuses (audio outside a stream, a `stream/start` it is not ready for, anything after its socket has closed) and notes it, and every test ends by checking that nothing was noted. `test/integration/multiroom-playback.test.mjs` is the same thing for real: the engine as a process of its own on Node and on Bun, the real ffmpeg, a PCM and a FLAC speaker over real sockets. It checks the order of the messages, that both speakers start on the same instant, that the PCM is the two files bit for bit with nothing between them, that the FLAC frames decode to the same bytes, the buffer count against a speaker with a small buffer, pause, play, seek, skip and previous, a late join, a speaker that is in use or leaves, an engine that is killed and comes back paused with its queue, and a polite stop. With the Bun legs: 834 unit tests in the multiroom suites and the update check, 24 in the two integration files.
- Checked by hand, not by the test suite: the real `sendspin-js` 6.1.0 against the engine behind the relay module, with the engine on Node 24 and on Bun 1.4.4. Headless in Node (PCM; it has no FLAC decoder there): the formats it is given, the track change inside one stream, a seek to the frame, volume and group volume, `client/leave`, pause and play, both suites, sync error within a millisecond. In a browser (Chromium, the Claude app's pane): FLAC made by ffmpeg and decoded by the browser is the file's own 16-bit samples, from the start and after a seek, with the PCM speaker beside it on the same instant; 14 checks, all passed on both runtimes.
- Reviewed by four independent passes: conformance to the spec, the scheduler, the groups and what leaves the engine, and the tests themselves. None found a way to crash the engine. What they found is fixed and tested. Against the spec: a speaker that was alone in its group and stepped out was moved instead of the group being paused; a speaker whose encoder had been given up on was given a new stream by its next state message; a format asked for while a seek was being prepared was ignored until the seek had landed; a speaker changing to a format others were on could be left with a hole of up to a chunk; playback was declared a message late for a speaker joining a playing group. In the groups: ffmpeg's words, with the file's path in them, reached the state as a track's error; the limit on remembered speakers was global, so one account could push out another's, and a key that belonged nowhere was remembered for ever; tracks added to an empty queue with shuffle on could land before the current one in the play order and never be reached; plays that nobody heard were reported; a seek past any possible length was accepted. In the scheduler: when three tracks in a row could not be played, the last seconds of the one before them, already in the speakers' buffers, were cut off; two encoders that began at different frames could stamp the same frame a microsecond apart; a new encoder for a revived queue could find its audio gone. The pass over the tests changed the source one line at a time and ran the suites against each change: 396 changes, of which 144 failed no test. The tests of the scheduler and of the groups let about four changes in ten through, and some of them passed for the wrong reason: an assertion made before the engine could have reacted, a comparison that could not fail, and stand-ins for ffmpeg and for a speaker that were more forgiving than the real ones. Closing those gaps found four more faults, all fixed: a group's volume counted speakers it cannot set; the audio kept for an encoder that fell behind had no limit; an old encoder that never finished kept its format waiting for ever; and a queue that ran out while nobody listened reported the unheard rest as played. At the very end the changes were run again, those whose lines had been rewritten written anew and 86 more aimed at the new code: 478 changes, of which 433 fail a unit test and three more fail the integration suite. The 42 that fail nothing are checks that cannot be reached or that another check makes as well (most of them, several kept on purpose as guards against a state the engine should never be in), differences only a test of the number itself could see (the size of a slice of decoded audio, one block more or less kept, a millisecond of rounding), a wake-up that the next tick gives anyway, and the two lines of wiring named below.
- Read a second time, after those fixes, by two more passes (the scheduler, and the groups), because by then neither file was the one the first passes had read. In the scheduler: an encoder that had fallen behind was started again at audio that was about to be let go, so an ffmpeg that took a second to start failed again, and after three times its speakers were given up on; after a queue had been revived at its end, a second failure of the encoder could cost one of two speakers part of a block; and a speaker whose audio had run out got an encoder to itself for changing format. In the groups: a command to a group that was playing to nobody (a pause from a remote) reported the plays nobody had heard; a speaker's second connection could pull its first, which was in use by something else, into a group that was playing, and it then joined in by itself when it was free; a track boundary that fell between two ticks made a track that was heard to its end count for nothing, or one that nobody heard count as begun; and what was written down while nobody listened could pair one track with another track's position. All are fixed, each with a test, and both passes then read the fixes and ran their own scripts against them again: nothing more. One more of the same family turned up while the tests for those were written: a command that came within a tick of a track's end acted on the track that had ended, so "next" started the track that had just begun again. Every command now has the scheduler report what is due before it looks at the group. Left as designed from that look: a speaker that was given up on stays out when it asks for another format, until the next start; and a fault that breaks a format's shared encoder and one a speaker has to itself counts twice against that format's three tries.
- Found by the test matrix, not by a review. Its first run failed on macOS under Bun: after a skip to a short last track the FLAC speaker began one block (93 ms) after the PCM speaker. A track short enough to be decoded whole while the start is prepared (under three seconds) is handed to the encoders and declared over before ffmpeg has made its first frame of it, and the start took an encoder that had been told the audio is over for one with nothing to give. It went ahead without that format, whose speakers then joined as late ones do, a block or more into the track. Which came first, the end of the decoder's file or the encoder's first frame, was a matter of milliseconds on any system (7 to 33 ms apart in eight runs here, on Node and on Bun). The start now waits for the first chunk of such a lane too, up to the same time limit; only an encoder that was given no audio at all, which is an empty program, is not waited for. Two unit tests pin both. A script with the real pipeline, with the end of the file held back behind the encoder's first frame, showed the same 92,880 microseconds before the fix and none after it. Of six one-line changes to the fix five fail a test; the sixth, dropping "was told the audio is over", changes nothing a test can see, because nothing else leaves an encoder without audio once there is some.
- Left as they are, on purpose. What has been sent to a speaker cannot be called back, so on a connection slower than the music a command waits behind audio: the engine sees only its own socket to the relay, which the relay empties at once, and the relay does not say how much it is holding for a speaker. Two seconds at once and four times the playing speed keep that small on any connection that can play at all. When a queue is revived at its end, the old encoder's last frame is a short one in the middle of the stream, and the new encoder's FLAC frames count from zero again under the same header with no new `stream/start`: `sendspin-js` decodes each chunk by itself and does not mind, and no other client has been tried. A speaker that left with `client/leave` and reconnects is back in its group. A seek or a skip does not bring back a speaker that is sitting out; only a start from rest does. A page of `queue.get` is bounded by its count, not by its bytes. And two lines of wiring have no test of their own: the hook in `src/server.js` that asks the engine whether it is playing, and the default for it.
- Not in this PR. Renaming a speaker (`set_name`), which waits for the admin UI. The controller and metadata roles (PR 10). ReplayGain (Phase 4). Clearing part of a buffer (above). Who may command which group: the engine does what the main server asks, and PR 6 decides who may ask. Nothing consumes the play events yet.
- For PR 6. Resolve each queue item in the main server before it is sent: file, library path, title, artist, album, duration, art, who queued it; the engine refuses a file that is not an absolute path. Decide who may command which group, and who may see it. Feed the long-poll from the `state` events and their revision, and the queue from `queue.get` with its own number. Count a play from `track-finished` (`completed`, `playedMs`); a pause and a seek do not end one. A request the engine refuses comes back as a sentence that is safe to show; one that fails through a mistake of the engine's own comes back as that error's message, which the route should not pass on as it is. Have the relay tell the engine how much it holds for a speaker, or stop reading the engine's leg while a speaker's is full, so that the engine's hold-back works across both legs. Still not checked by hand: a compiled server that starts the engine itself and plays.

**PR 6 is built** (2026-12-06, branch `claude/multiroom-http-api`, cut from the feature branch with PRs 1 to 5 in it). The engine can be reached: an HTTP API under `/api/v1/multiroom`, the state as a long-poll, and plays counted in the stats. With `multiroom.enabled` on, a queue can be filled, played, paused, sought and skipped with curl, and browsers that connect to `/sendspin` play it in sync. There is still no page for it. What it settled beyond the table:

- Where the pieces are. `src/api/multiroom-control.js` is the routes: what a request may hold, who may ask, and the engine's answer turned into an HTTP one. `src/api/multiroom-items.js` turns a library path into what the engine plays. `src/state/multiroom-feed.js` is the state as clients follow it. `src/state/multiroom-plays.js` counts plays. `src/api/multiroom.js` stays the relay and nothing else. (The module table had all of this in one file.)
- The routes are in section 4.7, as built. Beyond the working shape: `POST /groups/default`, and the word `default` in a group's place on every other route, for the group each account has without making it; `POST /groups/:gid/rename`; `GET /groups/:gid/queue`, a page of the queue; `GET /api/v1/admin/multiroom/status`. Not there: renaming a speaker (the engine has no `set_name` yet) and the two guest routes, which are PR 8's.
- Who may do what (decision 9, as built, and narrower than it reads). A group is its owner's and an admin's. To every other account it answers `no such group`, word for word what an id that never was one answers, so ids cannot be tried out. A speaker belongs to the account whose login connected it, and an account puts its own speakers into its own groups. Another account's speaker is an admin's to place, and nobody else's. Decision 9 gives that to holders of the per-user permission as well, and names the server's sound card and paired devices as what it is for: speakers that belong to no account. There are none of those before PR 9, so the permission does nothing here yet. Read the other way, every account that was once allowed server audio could have started music on other people's phones the day this shipped. Nobody is kept in a group: an account can always take its own speaker out of a group it does not command, and can turn it down; it is then told which of its own speakers are still in there, and nothing of who else is. What an account sees of the state is its own groups, its own speakers and the speakers in its groups; an admin sees all of it. A remote-control guest and a shared-playlist link get 403 on every route, and a federation credential never reaches them.
- Limits an account cannot use against the others. The default group every account has is outside the engine's limit of 64 groups (it has one of its own, 1024), and an account makes eight more at most; an admin, who can delete anyone's, is held to the server's limit only. How many an account may make is said by the main server and counted by the engine, in the same step that makes the group: counted in the main server first, twelve requests at once would each have been the eighth.
- The permission check is made against the engine's state at that moment (`state.get`, then the command), not against what the main server last heard: a group made a moment ago is there, one deleted a moment ago is not. Two questions to the engine for a command, about a millisecond each.
- The state. `GET /state` asked plainly answers with the state as the engine holds it that moment. With `?since=<rev>` it is a long-poll: answered at once when the revision is another by now, else at the next change, or after 25 s as things stand. The revision is the main server's own number, not the engine's: it begins at the clock and goes up by one with every change, so it does not go back when the engine restarts and counts from zero, nor when the server does. A client sends back what it was given and never compares two. The answer carries the server's time beside the state's own, because a playing group's position has moved on by the difference. Sixteen requests of one account may wait the 25 s, and 256 of everyone's; one that comes on top waits two seconds at most instead. (It was first built to answer the oldest waiter at once, which made seventeen tabs of one account answer each other in a circle as fast as the network allowed. With no accounts every caller is the same account.) An engine that goes or comes is a change. An error to a client that waits, whether the engine is away or has made a mistake, is held back a second and carries `Retry-After`, so a client that does not wait by itself cannot ask in a loop for as long as the trouble lasts. A 503 among them is answered by the route itself and is not logged as a server error each time: why the engine is away is logged once a minute. When the server stops or reboots, whoever waits is answered with a 503 first, and at once.
- Queue items. A client names tracks by library path. Each is checked the way every route checks one (a library the account may read, and inside it), has to be a kind of file the server plays, and has to be there on disk. Title, artist, album, length and art come from the scanned library; a file that has not been scanned plays under its own name. What fails is left out and named in the answer with one of two reasons, `not-found` and `unsupported`, and a file in a library the account cannot read answers like one that does not exist. A thousand paths to a request, and six megabytes of them as they go to the engine: its line is eight. A tag is cut to what the queue takes, and a control character in one becomes a space. Where a file is on disk goes to the engine and comes back in nothing.
- A request is done whole or not at all. `queue.add` with `play` is refused before anything is queued when it could not be played (no ffmpeg yet, sixteen groups playing already): it used to queue the tracks and then answer with an error, and a client that tried again had them twice. A body is strict JSON: a number is a number and a yes or no is `true` or `false`, not the text of one.
- Refusals. The engine now says of a reply whether the request was refused (no such group, an empty queue) or failed through a mistake of its own, and of what kind a refusal is: `invalid`, `not-found`, `conflict`, `unavailable` (400, 404, 409, 503). A refusal's sentence was written to be shown and is passed on. A mistake's message goes to the log, and the client is told `The multiroom engine could not do that` with a 500. An engine that is off, down or silent is a 503 with one fixed sentence: the reason, which can name where a program is on disk, stays in the log. Only what the queue itself refuses counts as a refusal of the queue's; a RangeError from anywhere else is a mistake. Protocol version 3.
- Plays. One `track-finished` is one play, written through the same door as a client's (`src/stats/ingest.js`): the same threshold decides whether it counts, the same history and counters get it, and a linked Last.fm account gets the scrobble. It is the play of the account that queued the track, whoever the group belongs to (decision 12). The engine now says how a play ended: `completed`, `skipped` (left for another track: a skip, a jump in the queue, its own removal) or `stopped`; what ended while nobody listened is `stopped`. An account that has been removed since, or that can no longer read the track's library, gets nothing. A play began when its first frame was heard, also when it was paused on the way. On a server with no accounts the plays are those of the one account it makes up, as a browser's are. What counts them listens for as long as the server process lives, not for as long as one boot of the app: a soft reboot stops the engine, which ends every open play as it goes, and those ends used to arrive when nobody was listening for them.
- The feature flag: `features.multiroom` on `GET /api/` (and flat on the old `/api/v1/ping`) is `false` while multiroom is off and the API's generation, 1, while it is on. While it is off every route answers 403, as other features that are switched off do, and `/sendspin` answers 404 as before.
- `docs/openapi.yaml` has a Multiroom section with every route; a test compares it with the routes that are mounted, both ways.
- Tests. Unit, all with no ffmpeg and no sockets: `test/unit/multiroom-control` (the routes, over the engine's real groups behind the real line protocol in one process), `-feed`, `-items`, `-plays` (the real stats write, on a database in memory with every migration applied), `-openapi` (the routes against the document, both ways), and more in `-groups`, `-queue` and `-ipc`. The multiroom unit suites are 888 tests. Integration: `test/integration/multiroom-api` drives a real server over HTTP with Sendspin clients on `/sendspin`, 16 tests on Node and the same 16 on Bun: a queue from library paths, ownership, the group limit with twelve requests at once, an admin placing another account's speaker, play to a PCM and a FLAC speaker on the same instant, pause, seek and skip, the plays in the stats, the long-poll (its timeout, and seventeen requests waiting at once), the engine killed and back by itself, a soft reboot that does not lose the play it ends, and a server with no accounts. On this machine with nothing else running: play to first audio 96 ms on Node and 137 ms on Bun, a pause 4 ms, play after a pause 80 ms, a seek 80 ms, a skip 83 ms. With another test run loading every core the same steps took up to 1.3 s, and the suite still passed.
- A test that waits for an answer now has a time limit. Node's test runner waits for ever on a test whose promise is never settled, and an answer that never comes is the very thing some of these tests are about: a regression there would have held a CI run up instead of failing it. (Found when two deliberate breakages of the long-poll made a unit run hang.)
- The tests were tested as well, by breaking the code on purpose: one small breakage at a time, made in memory as Node loads the file, so nothing in the repo is changed. 430 breakages of the final code were each run against the unit suites, and 415 are noticed. Of the 15 that are not, 12 change nothing that can be observed (a guard that is passed twice, a limit that a later check repeats), and 3 are in `src/api/auth.js`, which no unit test loads: the integration suite covers both of its branches, an account and a server with none. Nine more breakages, each one of the fixes below taken out again, were run against the integration suite on a real server: all nine are noticed, two of them only after those tests were made stricter. Several dozen assertions were added on the way.
- By hand, as far as a script is a hand: three real `sendspin-js` 6.1.0 clients, headless in Node, log in and connect through `/sendspin` of a real server, and everything else is asked over the API. On Node and on Bun: an album of three tracks reaches all three bit for bit, the same frames for the same server time, with no gap at either track change; their ideas of the server's clock stay within 0.24 ms of each other on Node and 0.08 ms on Bun; five rounds of pause, play, seek, skip and previous, each timed from the request to the last of the three speakers, were at worst 8, 117, 120, 141 and 142 ms on Node and 10, 158, 207, 177 and 159 ms on Bun; the plays are in the account's history. In Chromium, the real `sendspin-js` in a page of the server's own: all 17 checks pass against a Node server and against a Bun one, among them that what the browser decoded from FLAC is the file sample for sample, on two speakers, and from PCM on a third, from the start and again after a seek. With the server's main thread held for one second in every four: the audio that is playing is never late (11.3 s in hand at the worst), the clocks stay within 0.38 ms, and the simplest request took up to 1,079 ms. Not checked: by ear, on real devices, and a compiled server.
- Reviewed by three independent passes (the routes and who may do what; the feed, the plays and the engine's side of it; the tests, by the breakages above), and after the fixes by a fourth that read only what the fixes had changed. None found a way for one account to command another's group, or for a guest, a shared link or a federation credential to get in. What they found is fixed and tested. In who may do what: one account could make all 64 groups, after which no other account could have even its default group; holders of the server-audio permission could see every account's speakers and move them into their own groups; leaving a group that is not yours answered with everyone who was in it; these routes did not themselves refuse a shared-playlist link, and left that to the wall in front of them. In the long-poll: the limit on waiting requests answered the one that had waited longest, so one more tab than the limit made the tabs of an account answer each other in a circle; an error reached a waiting client at once, so a client that asks again at once asked in a loop for as long as the engine was restarting. In what an answer says: a 503 passed on the controller's own sentence, which can name where a program is on disk. In the plays: a soft reboot stopped listening for them before it stopped the engine, and lost every play that was open. In the queue: `queue.add` with `play` queued the tracks and then refused; any RangeError inside the queue was taken for the request's fault; a skip that nobody heard ended the play before it as skipped; a thousand tracks with the longest paths were more than the engine's line takes, and such a request was never answered. The fourth pass found nothing serious and four small things: a second counted down for a client that had gone while the engine was being asked; a path with a NUL in it wrote a warning for every request that sent one; a mistake of the engine's reached a waiting client with no hold; and one assertion that could not fail. Left as it is from that pass: a 503 on any route but the long-poll is logged by the server's error handler like every 5xx, one line a request.
- Left as they are, on purpose. A group and a speaker belong to an account by its name: an account that is removed and made again under the same name has the old one's groups, and its queued tracks count for it. Naming `default` makes the default group, also on the one GET there is for a group. `queue.play` of the track that is playing ends its play and begins another, while `previous` and a seek to its start go on with the same one, which can then have been heard for longer than the track is. A start or a seek whose first audio is on its way while the main server's thread is stalled reaches the speaker late by what is left of the stall (measured, with the thread held for one second in every four: 2 of 48 seeks by 0.65 s in one run, 1 of 48 by 0.69 s in another); what is already playing is not touched, because it is seconds ahead. And what PR 5 left: commands behind audio on a link slower than the music, and FLAC frame numbers after a revived queue.
- Not in this PR. The relay telling the engine how much it holds for a speaker (above): it wants a design of its own, because stopping to read the engine's leg only moves the wait into the kernel's buffers. Guest invites and the guest token (PR 8). Renaming a speaker. "Now playing" for the stats, and Last.fm's own now-playing notice. Any page.
- For PR 7. The group mode page holds a revision and waits on `GET /state?since=`; on any error it waits before it asks again (`Retry-After`). The queue is fetched from `GET /groups/:gid/queue` when `queue.rev` in the state has changed. A playing group's position is `positionMs + (now - at)` from the answer, plus the time since the answer came. `features.multiroom >= 1` is the gate. An account that is not an admin cannot place another account's speaker: the Speakers panel should not offer it. Bodies are strict JSON: send numbers as numbers.

Done when, driven by curl and a test page:
- three browsers play an album in sync;
- pause, seek and skip take under a second;
- killing the child brings the group back paused with its queue;
- with the main thread blocked 1 s in every 4, nothing is audible;
- every test passes on the Node and Bun legs.

Where that stands with PR 6 built (2026-12-06), by script and not yet by ear. Three browser speakers, two on FLAC and one on PCM, play the same samples for the same instant. Pause, seek and skip take under a quarter of a second. A killed engine is back by itself with the group paused and its queue. With the main thread blocked, what is playing keeps eleven seconds in hand; a start or a seek that falls into a stall is late by what is left of it (the PR 6 notes). The tests pass on Node and on Bun here: the whole suite ran once on this branch with the Bun legs on, 6,751 tests, of which 6,713 passed and 32 were skipped; the other six are one file's (`db-stats`), cancelled because its test server was given a port that `fetch` refuses, a known fault of the test helper with a fix of its own in review, and that file passes when it is run again. The CI matrix has not run on this branch.

### Phase 2: replace Jukebox and Server Audio (4–6 weeks)

| PR | Contents |
|---|---|
| 7 | Group mode page, Speakers panel, vendored `sendspin-js` |
| 8 | Guest invites, the remote page, the guest token rename |
| 9 | Player repo: `speaker` subcommand, release, pin bump. Server: spawner and admin card |
| 10 | Controller and metadata roles |
| 11 | Removal: Jukebox |
| 12 | Removal: Server Audio, launcher flag, CI step, config and database migration, docs, locales |

PRs 11 and 12 merge only after this checklist passes on Windows, Linux and the big server:

| Was possible | Now |
|---|---|
| Control a browser's playback from a phone with a code | Guest remote on a group that browser plays |
| Guest adds, plays, pauses, skips, jumps, removes, sets volume | Same |
| Play through the server's sound card from any device | Server speaker in a group |
| Per-user permission for that | Renamed flag |
| Desktop player takes over as the engine | Gone, and stated in the changelog |

### Phase 3: third-party Sendspin devices (5–8 weeks)

Start when the spec is final. It was tagged 1.0.0-rc1 in September, then took about 25 normative changes between late October and late November.

- A plain `ws://` LAN listener in the child (default port 8927), advertised over mDNS as `_sendspin-server._tcp`; browsing `_sendspin._tcp` and dialling out to devices that advertise themselves. `src/discovery/mdns.js` already has the packet helpers.
- An approval screen for unpaired devices, and the three pairing methods (token, fixed code, one-time code), pairing records and the key switch that follows pairing.
- The artwork role; every required format (44.1 and 48 kHz, 16 and 24-bit, mono and stereo) with per-format resampling; group switching; devices that go busy.
- The Sendspin conformance suite.
- Docker needs host networking or a published port plus mDNS, as DLNA does.

### Phase 4: rest of the spec, playback extras (3–5 weeks, by demand)

- Opus streams for remote and mobile data; native-rate and 24-bit streams; ReplayGain at decode; crossfade; Auto DJ run by the server.
- Source (line-in), visualizer and colour roles. The spec requires a server to implement all seven roles, so full compliance needs these.
- Phone app remote; desktop player as a speaker; switching output inside the web app without a reload.

## 8. Testing

- **Unit:** Noise against published KKpsk2 vectors for both suites; message codec and fragmentation; the FLAC splitter (round trip back to PCM); the group volume rule; the scheduler on a fake clock; buffer accounting.
- **Integration, Node and Bun legs:** boot the server, create a group through the API, connect a test client built from the same `noise.js` and `wire.js` in the client role. Check the handshake, time replies, chunk time stamps across pause, seek, skip, track change and late join, and recovery after the child is killed.
- **Interop:** the real `sendspin-js` in headless Chrome as a gated smoke, not on every run.
- **By hand, each phase:** two browsers and a phone; the server speaker with a browser; the main thread blocked on purpose.
- **Review:** this is a new network-facing parser plus hand-written crypto plumbing. PRs 2, 3 and 8 warrant an adversarial review pass; the UI PRs do not.

## 9. Open questions

Each has the default the plan builds on.

1. **Names.** "Multiroom", "speakers", "groups", `/api/v1/multiroom/`, `allow_shared_speakers`. All working names.
2. **Removal timing.** Default: remove the old features in the release where multiroom turns on by default. Alternative: one release with both.
3. **Old API.** Default: clean break. Alternative: keep `/api/v1/server-playback/*` for one release as aliases onto the caller's default group, for anyone scripting against it.
4. **Sample rate.** Default: 44.1 kHz per group, resample the rest.
5. **Who may do what.** Decision 9 is a guess at what a household wants.
6. **Phase 3 timing.** Default: wait for the final spec.
7. **The player's `serve` mode.** mStream stops using it. Whether the player repo keeps it as a standalone feature is a separate call.

## 10. Risks

1. **The spec is still moving.** In phases 0–2 we ship both ends, so a spec change is a choice of when to update, not a break. Phase 3 is where it bites, hence the wait.
2. **The Rust crate behind the server speaker is unfinished.** Its README says work in progress; encryption reached its main branch on 2026-11-30 and no published version has it. Phase 0 ran it on Windows: it handshakes, plays without underruns and corrects itself well under 1 ms by its own log, but one of its messages still has pre-release field names (section 11, point 8). The real engine (PR 3) takes the spec's shape only, so it drops today's crate at that message; upstream had not changed by 2026-12-03. Not yet done: listening to it next to a browser, and Linux (ALSA). If it disappoints there, the fallback is writing the timed output on the player's own audio engine, which is more work (that engine is paced by the sound device, not by time stamps).
3. **Browser sync and phone background playback are unverified.** Phase 0, questions 2.
4. **The scheduler is the hard part.** Queue edits after audio has been sent, speakers joining mid-track, and per-speaker formats all meet there. The Python reference server's stream module alone is 158 KB.
5. **A blocked main thread.** Browser audio crosses the main thread in the relay. Measured: sync holds with the thread blocked 1 s in every 4, and breaks only when it is blocked almost continuously; audio is buffered many seconds ahead. mStream has had blocks of 20 s and more, since fixed. The monitor makes the next one visible.
6. **Bun differences.** No native ChaCha20-Poly1305 (still missing in the pinned 1.4.4; the pure-JavaScript fallback costs about 200 µs per 9.6 kB chunk against 25 µs for native AES-GCM, so our own clients ask for AES-GCM); no raw upgrade pipe before 1.4.4; and a 1.5 ms pause on the first allocation after an idle on Windows (reuse buffers). Phase 0 ran the handshake, the relay and the fallback on 1.3.14 and 1.4.4.
7. **Small servers.** Nothing here is measured on a Raspberry Pi. The JavaScript cost is per message and small, and ffmpeg does the heavy work, but it needs a real run.
8. **Two repos.** The server speaker needs a player release before the server PR can merge.
9. **A documented API disappears.** Anyone scripting against `/api/v1/server-playback/*` breaks at the removal release.

## 11. Phase 0 results (2026-12-01)

The spike is throwaway code and is not on this branch: it is commit `a2b84a0c` on the branch `claude/snapcast-mstream-integration-a47a18`, under `spike/multiroom/` (about 2,500 lines; its README has the run steps). It is a real, if minimal, Sendspin server: handshake, clock replies, one group, PCM and FLAC, pause / seek, group volume, metadata.

**Verdict so far: go on the protocol and on the architecture.** The two answers that need ears are still open.

| # | Question | Answer |
|---|---|---|
| 1 | Does `sendspin-js` 6.1.0 finish the handshake against our server and play? | **Yes.** Both cipher suites; headless in Node and in real Chromium tabs; server on Node 24, Bun 1.3.14 and Bun 1.4.4. |
| 2 | How closely do browsers and a phone stay together? Does a locked phone keep playing? | **Open: needs listening.** What scripts could measure is below. |
| 3 | Does the Rust crate's example player work against our server? | **Yes, with one catch.** It completes the encrypted handshake, obeys a volume command and plays steadily (below). But it still sends `client/state` in a shape the spec has since changed, so a strict server would send it no audio. How it sounds next to a browser is open. |
| 4 | Does the relay work over Quick Connect? | **The mechanism does.** A WebSocket whose upgrade arrived on a second listener and was forwarded to the main one is accepted on Node and both Bun versions. A real Quick Connect tunnel was not run. |
| 5 | Do the relay and the JavaScript ChaCha fallback behave on Bun 1.4.4? | **Yes**, as on 1.3.14. And the raw byte pipe, which fails on 1.3.14, works on 1.4.4. |

### What the scripts checked

All with the real `sendspin-js` client code, not a stand-in:

- Our handshake against `sendspin-js`'s own implementation, each side in each role, both suites; a wrong key and a changed init message are both rejected.
- Two clients, one per suite: clocks sync, audio arrives gap-free in 50 ms chunks, a client that joins late gets only future-stamped audio, and both receive identical audio for identical time stamps.
- Pause, resume, seek, the looping track, metadata position, and the spec's group volume rule (40 and 80, asked for 90, gives 80 and 100).
- The server keeps each client 29.9 s ahead, inside the 5.76 MB buffer it advertises.
- Browser tabs reconnect by themselves after a server restart and resume in time.
- FLAC the way decision 6 proposes: ffmpeg encodes, `lib/flac.mjs` cuts the frames. A browser tab played the FLAC stream in the same group as a PCM tab, and Chromium decoded single frames from the start, middle and end of the stream (header plus one frame, as the client does it) to exactly 4,800 samples matching the source to within one 16-bit step. Firefox is untested; Safari has no FLAC.

### What the scripts measured

| Measurement | Result |
|---|---|
| Two clients' estimates of the server clock | within 0.04–0.07 ms of each other (headless); 0.06 ms between two browser tabs |
| Server reply to a clock ping | under 0.3 ms on Node, under 2.2 ms on Bun |
| Clock of a relayed client against a direct one, relay idle | worst 0.22 ms across Node and both Bun versions |
| Same, relay thread blocked 1 s in every 4 | worst 0.15 ms; audio still arrives 28.9 s before it is due |
| Same, relay thread blocked 3 s in every 5 | worst 0.11 ms; audio still 26.8 s early; two clock pings timed out and were skipped |
| Browser tab in front, server thread blocked 1 s in every 4, 60 s | played throughout, no hard resync |
| Building and encrypting one 9.6 kB chunk | Node: 60–70 µs with either suite. Bun: 24–28 µs with AES-GCM (native), 200–230 µs with ChaCha (JavaScript) |
| The SDK's own estimate of its playback error, quiet machine, 100 s | Front tab: 87% of samples within 2 ms (10th to 90th percentile −1.2 to +2.8 ms), no hard resync. Background tab, timers throttled: 61% within 2 ms (−5.3 to +4.4 ms), no hard resync. Both tabs were silent, and this is the SDK grading itself; it is not a measurement of sound. |
| The Rust player's own log, 90 s, quiet machine | No underruns. One correction of 0.85 ms at start, settled to 0.09 ms within 4 s, none after. Output delay measured at 49 ms. |

### What changes in the plan

1. **Scheduled metadata goes out one update at a time.** A client holds one pending scheduled update; a second replaces it. My first draft sent "the loop restarts in 4 s" before "audio starts in 0.5 s" had taken effect, and the track position froze after every resume. The rule is in the spec; it is now in section 4.5.
2. **The raw byte pipe is available on the pinned Bun** (decision 4, updated).
3. **Our web client asks for AES-GCM.** Already the plan; the cost difference on Bun is now measured.
4. **A silent background tab is not a fair test.** Chromium throttles its timers to once a second, and the SDK then resyncs hard. Background and locked-screen behaviour has to be judged with sound on.
5. **A busy client machine resyncs.** One tab logged 23 hard resyncs while the same laptop compiled Rust on every core. Worth knowing for a server that also runs a browser speaker.
6. **Slice the buffer fill finer.** Sending 8 chunks per speaker per 20 ms pass cost 1–5 ms per pass with two speakers. The real engine should cap a pass by time, as section 4.5 says.
7. **`SendspinCore` runs headless in Node**, so Phase 1's integration tests can use the real client instead of a hand-written one. (PCM only: its FLAC path needs a browser.)
8. **The Rust crate is behind the spec in one message.** Its `client/state` (git main, 2026-11-30) sends `"state": "synchronized"` where the spec now has `"available": true`, leaves it out of later updates where the spec requires it every time, uses `static_delay_ms` / `set_static_delay` for `output_delay_ms` / `set_output_delay`, and lists volume and mute support in `client/hello` instead. `sendspin-js` 6.1.0 uses the current names. For the server speaker this means either a small upstream fix or a server that accepts both; the spike does the latter in about ten lines. It is also the spec churn of risk 1, seen first-hand.
9. **Hold audio until a speaker confirms its volume.** The spike's `--start-volume` sends nothing to a speaker until its own state report shows the requested volume. The real server speaker should start the same way, so a restart never plays at whatever level the device was left on.

### Still to do in Phase 0

These need a person and real devices; the spike's `README.md` lists the steps.

- Two browsers and a phone, by ear; a locked phone; a background tab with sound on.
- The Rust player next to a browser, by ear. A built copy is at `%TEMP%\ss-target\release\examples\player.exe` (from `Sendspin/sendspin-rs` at e9a2cdb).
- A real Quick Connect tunnel, and a Linux run.

## Appendix A: measurements

All on one Windows laptop (i7-8650U), loopback, synthetic clients, Node 24.13 and Bun 1.3.14.

**Send path, share of one thread (Node).** Build, encrypt and send, per player:

| Players | FLAC, 93 ms frames | 20 ms chunks |
|---|---|---|
| 1 | 0.4% | about 1% |
| 10 | 1.1% | about 3% |
| 50 | 2.8% | 8–9% |
| 200 | 9.3% | 25–33% |

**Sync error between two rooms against a stalled server thread** (2 ms network delay each way):

| Server thread | Worst error |
|---|---|
| Idle | 0.015 ms |
| 100 ms stalls a third of the time | 0.010 ms |
| 1 s stall every 4 s | 0.009 ms |
| Blocked 99%, 50 ms stalls | 0.97 ms |
| Blocked about 100%, 500 ms stalls | 13.6 ms |

**Passing a browser's WebSocket to the child process** (2026-12-01):

| Method | Node 24 | Bun 1.3.14 | Bun 1.4.4 (pinned) |
|---|---|---|---|
| Raw byte pipe from the `upgrade` event | Works | Fails: bytes written to the upgraded socket never reach the client | Works |
| Relay whole messages over a second loopback WebSocket | Works | Works | Works |

Relay round trip, client → main → child → main → client: median 0.14–0.28 ms. Frames from 1 byte to 300 kB arrive intact and in order.

**FLAC out of an ffmpeg pipe** (2026-12-01, the pinned ffmpeg): 60 s of audio at 44.1 and 48 kHz was cut into frames by sync code, header CRC-8 and frame CRC-16. Header plus frames decoded back to the original PCM, byte for byte. The header is 42 bytes; the largest frame was 15.9 kB against a 65.5 kB message limit. Cutting costs 0.1% of one thread per stream. Fed at real-time rate, the encoder runs one frame (85 ms) behind.
