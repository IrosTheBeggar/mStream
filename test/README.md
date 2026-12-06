# Tests

The suite runs on the built-in [Node test runner](https://nodejs.org/api/test.html)
(`node:test`). `npm test` discovers every `test/**/*.test.mjs` file via a glob —
there is no hand-maintained file list, so a new test runs as soon as it lands in
one of the folders below.

## Layout

Tests are grouped by subsystem. Pick the folder that matches what you're testing:

| Folder           | What lives here                                                        |
| ---------------- | --------------------------------------------------------------------- |
| `unit/`          | Pure / in-process module tests — no server boot (e.g. `parse-size`).   |
| `db/`            | Schema, migrations and FTS5 (direct `node:sqlite`, no server).         |
| `scanner/`       | Scanner invocation, parity (JS vs Rust), waveform, provenance.         |
| `torrent/`       | Torrent subsystem — unit helpers through to the admin routes.          |
| `integration/`   | Everything else that boots a full mStream server or spans subsystems.  |

Non-test support code lives alongside but is **not** picked up by the runner
(it doesn't match `*.test.mjs`):

| Folder        | What lives here                                                          |
| ------------- | ----------------------------------------------------------------------- |
| `helpers/`    | Shared harness: server spawner, fixtures, scanner runner, DB snapshot…   |
| `fixtures/`   | Generated media library (built lazily by ffmpeg, gitignored).            |
| `smoke/`      | Manual live-daemon smoke harnesses (`test:smoke:*`) — see [smoke/README.md](smoke/README.md). |

## Running

```bash
npm test               # everything
npm run test:unit      # one folder — also: test:db, test:scanner,
                       # test:torrent, test:integration
npm run test:dlna      # a single file
node --test "test/db/**/*.test.mjs"   # ad-hoc glob
node --test --watch "test/unit/**/*.test.mjs"
```

`npm test` first runs a `pretest` check ([helpers/ensure-prereqs.mjs](helpers/ensure-prereqs.mjs))
that pre-builds the fixture library once and fails fast with a clear message when
a prerequisite is missing — rather than a cryptic error deep into the run.

`unit/` and `db/` need nothing but Node. The `scanner/` and `integration/`
folders boot a server and/or generate fixtures, so they need:

- **ffmpeg** at `bin/ffmpeg/` — used to synthesize the fixture library. A fresh
  git worktree won't have it; copy `bin/ffmpeg/` from your main checkout.
  Test servers use that pair as it is, and download no other binary either: the
  harness ([helpers/server.mjs](helpers/server.mjs)) and the suites that spawn
  their own server point every installer's download base (ffmpeg, yt-dlp, the
  sidecar, the player) at a dead local port
  ([helpers/server-env.mjs](helpers/server-env.mjs)), so no binary is fetched or
  swapped in during a run. The update check's release feed points at the same
  dead port: a test server that stays up half a minute does not ask GitHub
  whether a newer mStream is out. A test server also has no yt-dlp, whatever
  the machine has, unless the suite brings a stand-in (`MSTREAM_YTDLP_BIN`). A
  new suite that spawns `cli-boot-wrapper.js` itself has to spread
  `NO_DOWNLOADS_ENV` into its `env` too.
- **rust-parser** (optional) at `bin/rust-parser/` or `rust-parser/target/release/`.
  Scanner-parity tests skip cleanly when it's absent and fall back to the JS scanner.

A test that needs a port takes it from [helpers/free-port.mjs](helpers/free-port.mjs):
`findFreePort()` for a server it is about to start, `listenOnFreePort(server)`
for a listener of its own, in place of `server.listen(0, '127.0.0.1')`. Node's
`fetch` refuses to send a request to some ports, and an OS whose range of ports
to hand out starts low hands those out too: the server boots, and the test
cannot reach it. A listener that only `node:http` or a raw socket talks to is
not affected. The list of those ports is the server's own, in
`src/util/fetch-ports.js`: its loopback bridge to a federation peer is called
with `fetch` too.

## Manual harnesses (opt-in)

These exercise real external systems, so they're **not** part of `npm test` —
run them deliberately:

```bash
npm run test:smoke:docker   # mStream + torrent daemons, all in Docker
npm run test:smoke:windows  # native-Windows Transmission / qBittorrent
```

The two `test:smoke:*` harnesses need their daemons brought up first — see
[smoke/README.md](smoke/README.md).

## Writing to a running server's database

A test that writes to the database of a server it has booted opens its
connection as the server opens its own, with a 5 s busy timeout:

```js
const db = new DatabaseSync(path.join(server.tmpDir, 'db', 'mstream.db'), { timeout: 5000 });
```

`node:sqlite` does not wait for a lock unless told to. The server, its scanner
and its workers write when they have something to write, and a test's INSERT
that meets their write lock fails at once with `database is locked`: rarely,
and in whichever test happens to be writing at that moment.

A transaction that reads before it writes also has to begin with
`BEGIN IMMEDIATE`. Once a transaction has read, SQLite does not let it wait
for the write lock: its first write fails at once, whatever the timeout, when
another process holds the lock or has committed since the read (`transaction()`
in [src/db/manager.js](../src/db/manager.js) follows the same rule).

A connection that only reads is not exposed this way: a test server's
databases are in WAL mode, where a reader does not wait for a writer. It says
so with `{ readOnly: true }`. A connection opened on a harness server's
`tmpDir` with neither option fails
[unit/server-db-connections.test.mjs](unit/server-db-connections.test.mjs).
