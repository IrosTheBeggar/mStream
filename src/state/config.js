import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import Joi from 'joi';
import winston from 'winston';
import { appRoot, dataRoot } from '../util/esm-helpers.js';
import { readJsonFile } from '../util/atomic-json.js';
import { getTransCodecs, getTransBitrates } from '../api/transcode.js';
import { CLIENT_TYPE, ENABLED_FOR } from '../torrent/constants.js';
import { EMBEDDING_MODELS, DEFAULT_EMBEDDING_MODEL, RETIRED_EMBEDDING_MODELS }
  from '../db/discovery-features-lib.js';

// Writable state hangs off dataRoot, not appRoot: they are the same directory
// unless the app itself is read-only (a translocated/quarantined macOS .app —
// see resolveDataRoot in util/esm-helpers.js). Shipped assets below (ffmpeg,
// rpn, webapp) stay on appRoot, which is where they actually ship.
const DEFAULT_DB_DIRECTORY = path.join(dataRoot, 'save/db');

/**
 * Default for storage.modelCacheDirectory when the config doesn't set it:
 * a SIBLING of the (resolved or default) dbDirectory. The previous default,
 * appRoot/model-cache, broke every container image whose config template
 * points storage at a writable mount but predates this key — the app dir is
 * root-owned there (e.g. linuxserver.io's /app/mstream under PUID), so the
 * first embed run died with EACCES. dbDirectory is writable by construction
 * (the server can't boot otherwise), and container templates keep all
 * storage dirs siblings under one mount (/config/db, /config/album-art,
 * ...), so its parent is the right home: /config/db → /config/model-cache.
 * There is deliberately NO migration from the old default: the cache holds
 * only sha256-pinned re-downloadable weights (~18 MB EffNet) — embeddings
 * live in discovery.db, keyed by model, so nothing is rebuilt. The next
 * pass re-fetches into the derived location; a leftover appRoot/model-cache
 * is unused and safe to delete.
 * Exported for tests.
 */
export function deriveModelCacheDirectory(dbDirectory) {
  return path.join(path.dirname(dbDirectory || DEFAULT_DB_DIRECTORY), 'model-cache');
}

const storageJoi = Joi.object({
  albumArtDirectory: Joi.string().default(path.join(dataRoot, 'image-cache')),
  dbDirectory: Joi.string().default(DEFAULT_DB_DIRECTORY),
  logsDirectory: Joi.string().default(path.join(dataRoot, 'save/logs')),
  waveformCacheDirectory: Joi.string().default(path.join(dataRoot, 'waveform-cache')),
  // Where ML model weights download/cache (currently just the discovery
  // embedding model, ~18 MB EffNet). Deliberately OUTSIDE node_modules: the
  // ML runtimes default to a cache in there, and every update/reinstall
  // would silently re-download. Defaults next to dbDirectory (see
  // deriveModelCacheDirectory above).
  modelCacheDirectory: Joi.string().default((parent) => deriveModelCacheDirectory(parent && parent.dbDirectory)),
});

// Shared with the admin setter (src/api/admin.js) so the two never drift.
export const artistSplitExceptionsSchema = Joi.array().items(Joi.string().trim().min(1).max(200)).max(500);

const scanOptions = Joi.object({
  skipImg: Joi.boolean().default(false),
  scanInterval: Joi.number().min(0).default(24),
  bootScanDelay: Joi.number().default(3),
  // Skip dot-hidden entries during the scan walk: ignoreDotFiles covers
  // files (.hidden.mp3), ignoreDotFolders covers directories
  // (.hiddenalbum/). "Dot-hidden" means a SINGLE leading dot — names
  // starting with '..' ('..WeirdAlbum') are ordinary names that stay
  // indexed. Separate from these flags, both scanners ALWAYS prune a
  // hardcoded NAS-recycle/system-dir blocklist ($RECYCLE.BIN, #recycle,
  // @Recycle, #snapshot, .git, System Volume Information, ...) — see
  // src/db/scan-ignore.js. The stale sweep applies the same predicate,
  // so flipping a flag converges already-indexed rows out of (or a
  // rescan brings them back into) the index on the next scan.
  // Default OFF: an upgrade must not silently delete dot-named tracks
  // users already have indexed — opting in is an admin toggle
  // (/api/v1/admin/db/params/ignore-dot-*).
  ignoreDotFiles: Joi.boolean().default(false),
  ignoreDotFolders: Joi.boolean().default(false),
  // Artist names the scanners must never split on the artist delimiters
  // (" / ", " feat. ", " ft. ", "; " …) when they appear in a single-valued
  // ARTIST / ALBUMARTIST / COMPOSER … tag. Exact spelling as tagged, applied
  // in list order (put a longer name before one it contains). Multi-valued
  // tags are never split anyway. Live: the next scan reads the list; run a
  // rescan to re-read files already indexed. Both scanners honour it
  // (src/db/artist-extraction.js, rust-parser split_artist_string).
  artistSplitExceptions: artistSplitExceptionsSchema.default([]),
  // Filesystem watcher: near-instant targeted scans when library files
  // change (src/util/library-watcher.js). Default OFF (opt-in): change
  // events don't fire on most CIFS/NFS mounts, so the scanInterval loop
  // stays the delivery mechanism there — the watcher is an accelerator
  // for local disks, never a replacement. watcherWait is the debounce in
  // seconds: events coalesce until the library has been quiet that long
  // (a torrent writing 200 files becomes one subtree scan), tripled
  // while a scan is already running. Applied when the watcher (re)starts
  // — boot, reboot, or the admin toggle.
  watcherEnabled: Joi.boolean().default(false),
  watcherWait: Joi.number().integer().min(1).max(600).default(10),
  compressImage: Joi.boolean().default(true),
  // Tracks scanned per SQLite COMMIT — also gates how often the scanner
  // emits progress updates. Lower = more responsive UI + shorter
  // write-lock holds (concurrent API readers stall less); higher =
  // fewer commits, slightly more raw throughput. Soft-capped at 1000:
  // anything above that holds the write lock for ~10s+ at typical scan
  // rates and starves concurrent reads without buying meaningful speed.
  // We clamp + log rather than reject because a too-large value in the
  // config file would otherwise prevent server boot — better to nudge
  // the operator with a warning and keep running than to fail closed.
  scanCommitInterval: Joi.number().integer().min(1).default(25).custom((value) => {
    if (value > 1000) {
      winston.warn(`scanCommitInterval=${value} exceeds the 1000 cap; clamping to 1000. Higher values hold the SQLite write lock too long without measurable throughput gain.`);
      return 1000;
    }
    return value;
  }),
  // Number of worker threads the Rust scanner uses for parallel
  // file extraction. 0 (default) = auto: half the available CPU
  // cores, clamped to [1, 8]. The 8-thread cap protects against
  // monster-core boxes spinning up dozens of workers that mostly
  // idle on the single SQLite writer thread; explicit positive
  // values bypass the cap for operators who really want it to rip
  // (at the cost of higher peak memory — ~256 MB per worker for
  // large files). The Rust binary resolves the actual count; this
  // field just sets the policy. The JS fallback scanner
  // (src/db/scanner.mjs) ignores it — it stays single-threaded
  // because it's the slow-path for hosts without a Rust binary
  // anyway.
  scanThreads: Joi.number().integer().min(0).default(0),
  // Run the waveform enrichment pass after each scan. Waveform decode
  // no longer happens inside the scan itself — the scan finishes at
  // tag-parse speed and task-queue.js chains a separate read-only
  // `--waveform-scan` pass that generates the .bin for every track
  // missing one (see runWaveformTask). Default true keeps the end
  // state of the old behaviour (every track gets a cached waveform)
  // with a much faster time-to-browsable library. When false, the
  // pass never runs and the on-demand GET /api/v1/db/waveform
  // endpoint generates waveforms lazily via ffmpeg on first playback
  // (this is how .opus files have always worked, since symphonia 0.5
  // has no Opus decoder) — a few hundred ms of latency the first
  // time each track's waveform is requested.
  generateWaveforms: Joi.boolean().default(true),
  // Run the post-scan essentia BPM/key analysis pass (src/db/audio-analysis-
  // backfill.mjs): decode each tag-less track via ffmpeg and estimate tempo +
  // musical key, filling tracks.bpm / musical_key (bpm_source='essentia') for
  // the Auto-DJ continuity/harmonic-mixing waterfall. Tag-sourced BPM/key
  // (TBPM / TKEY etc.) is read during the scan regardless of this flag and is
  // never overwritten by the pass. The flag is also still sent to the scanners
  // so a stale prebuilt rust binary (pre-split) honours its own no-op handling
  // until CI rebuilds.
  //
  // Default ON so Auto-DJ's harmonic/tempo mixing works out of the box. The
  // pass is CPU-heavy (a full decode + analysis per track) but self-bounds:
  // analyzeBpmPerRun tracks per batch, a wall-clock budget, and it re-enqueues
  // while a backlog remains, yielding the task slot between batches. ⚠ It pulls
  // in essentia.js (AGPL-3.0) — already a bundled dependency, but this makes it
  // run by default; set false to skip the pass entirely (e.g. on very weak
  // hardware or to avoid exercising the AGPL code path).
  analyzeBpm: Joi.boolean().default(true),
  // Tracks analysed per pass. Each holds the serial task slot while it decodes
  // + analyses (seconds per track), so the worker also caps wall-clock at its
  // runBudget and re-enqueues while a backlog remains — this just bounds one
  // batch. Mirrors autoAlbumArtPerRun.
  analyzeBpmPerRun: Joi.number().integer().min(1).max(10000).default(200),
  // BPM estimation method (RhythmExtractor2013). 'multifeature' (default) is
  // the committee estimator: most accurate and the only method that emits the
  // confidence the pass gates on — but ~6× the CPU of 'degara'. 'degara' is
  // the fast mode for large libraries / weak hardware; it has no confidence
  // output, so every in-range estimate is written.
  analyzeBpmMethod: Joi.string().valid('multifeature', 'degara').default('multifeature'),
  // Seconds of audio analysed per track, decoded from the MIDDLE of the file
  // (BPM and key both run on this window). Published tempo/key benchmarks use
  // 30 s excerpts, so the 60 s default is a 2× margin — and a mid-track window
  // skips intros/outros. 0 = whole-file mode (the head, up to the worker's
  // 600 s cap): the pre-window behaviour, several times slower.
  analyzeBpmWindowSec: Joi.alternatives().try(
    Joi.number().integer().min(30).max(600),
    Joi.number().valid(0),
  ).default(60),
  // AcoustID identification: fingerprint tracks with no MusicBrainz
  // recording MBID (rust-parser --fingerprint, chromaprint) and resolve
  // them via api.acoustid.org into tracks.mbz_recording_id / acoustid_id
  // (mbz_id_source='acoustid'; tag-sourced ids are never overwritten).
  // Default OFF: opt-in by design — it sends acoustic fingerprints of the
  // library to an external service.
  analyzeAcoustid: Joi.boolean().default(false),
  // Tracks identified per pass. Network-bound (one rate-limited API request
  // each, ~3/s); the worker also caps wall-clock at its runBudget and
  // re-enqueues while a backlog remains.
  acoustidPerRun: Joi.number().integer().min(1).max(10000).default(200),
  // The AcoustID application key. Client app keys are not secrets (the
  // Picard convention) — the mStream project key ships as the default;
  // forks register their own at acoustid.org/new-application.
  acoustidApiKey: Joi.string().allow('').default('BOJOtheMHU'),
  // Lookup endpoint — overridable so tests can stub the service. Not an
  // admin surface.
  acoustidApiUrl: Joi.string().uri().default('https://api.acoustid.org/v2/lookup'),
  // Collect per-track music-discovery data (audio embeddings + external IDs
  // + filter metadata) into the SEPARATE discovery.db (src/db/discovery-db.js)
  // — deliberately isolated from mstream.db so the dataset stays a single
  // shareable/deletable file (see discovery-export.js). Gates DB creation,
  // the admin export surface, the LOCAL similarity APIs (/api/v1/discovery/
  // local/*, the Discover panel, Auto-DJ sonic mode), and the post-scan
  // embedding worker (discovery-backfill.mjs) that fills the DB once a scan
  // finishes.
  //
  // Default ON. This is LOCAL analysis only — nothing leaves the machine;
  // PUBLISHING a snapshot to the discovery network is a separate opt-in
  // (discoveryP2p.enabled, still default OFF), so a fresh install gets the
  // local recommendation features without ever exposing its library. The
  // pass is CPU-heavy but bounded (discoveryPerRun tracks per batch,
  // re-enqueued while a backlog remains) and downloads its model weights
  // once (~18 MB EffNet). The model runs on ONNX Runtime — native where the
  // optional onnxruntime-node addon loads, otherwise the WebAssembly build
  // shipped with mStream (embeddingRuntime below) — so it works on every
  // install method; only if no runtime loads at all does the worker degrade
  // once, loudly, and stop. Set false to skip discovery collection entirely.
  collectDiscoveryData: Joi.boolean().default(true),
  // Which embedding engine the discovery pass runs — a key into the model
  // registry in src/db/discovery-features-lib.js. Deliberately swappable:
  // rows are pinned per-model and the worker re-embeds rows whose pin
  // differs, so changing this migrates the dataset in place over the next
  // passes. Real models download their weights on first use (into
  // storage.modelCacheDirectory).
  discoveryModel: Joi.string().valid(...Object.keys(EMBEDDING_MODELS)).default(DEFAULT_EMBEDDING_MODEL),
  // Tracks embedded per pass. Each decode+inference takes seconds and holds
  // the serial task slot, so the worker also caps wall-clock at its
  // runBudget and re-enqueues while a backlog remains — this just bounds
  // one batch. Mirrors analyzeBpmPerRun.
  discoveryPerRun: Joi.number().integer().min(1).max(10000).default(50),
  // Which ONNX Runtime build the embedding worker uses (src/db/embedding-
  // runtime.js). 'auto': the native onnxruntime-node addon where it loads,
  // else the WebAssembly build shipped with mStream; standalone bundles
  // always use the WebAssembly build (nothing native ships there). 'native'
  // / 'wasm' force one and fail instead of falling back — the switch to
  // flip when diagnosing speed (wasm is a few times slower per track) or a
  // broken native install. The worker logs the runtime it ended up on.
  embeddingRuntime: Joi.string().valid('auto', 'native', 'wasm').default('auto'),
  // Inference threads for the embedding worker, either runtime. Unset = two,
  // or one on machines with 2 GB of memory or less — enough to keep a
  // background backfill from monopolising a Pi (native ONNX Runtime would
  // otherwise take every core). Raise it on a big box that should chew
  // through its first backfill faster.
  embeddingThreads: Joi.number().integer().min(1).max(64).optional(),
  // Run the discovery model's mood heads in the same pass (src/db/discovery-
  // features-lib.js): danceable, happy, sad, relaxed, aggressive, party,
  // acoustic and instrumental scores per track, mirrored into track_moods
  // (src/db/mood-sync.js). Nearly free per track — the heads read the
  // inference the embedding already runs — but a library embedded before
  // they existed is re-analysed once to catch up, at the cost of its first
  // embedding pass. Turning it off stops that and empties track_moods.
  analyzeMoods: Joi.boolean().default(true),
  // Feed the discovery model's style predictions (discovery_tracks.
  // genre_tags) into the real genre tables as track_genres rows with
  // source='model' (src/db/genre-sync.js) — genre browse / filtering /
  // Auto-DJ genre mode all start working on untagged libraries. Default
  // ON; does nothing while collectDiscoveryData is off. The flag exists
  // for users who want embeddings/network WITHOUT the model touching
  // their genre vocabulary — turning it off removes the model's links.
  modelGenres: Joi.boolean().default(true),
  // Which tracks get model genres. 'all' (default): every analysed track,
  // next to its tag genres (up to five styles plus their parent genres
  // each). 'untagged': only tracks whose files carry no genre tag, so a
  // tagged library's genres stay the user's.
  modelGenresMode: Joi.string().valid('all', 'untagged').default('all'),
  autoAlbumArt: Joi.boolean().default(true),
  // What the post-scan album-art downloader targets. 'missing' (default):
  // only albums with no cover at all — the fill-in-the-blanks pass.
  // 'all': every album; ones that already have a cover get the fetched
  // image ADDED to their gallery (album_art junction) without touching
  // the existing default — nothing is ever overwritten, and the V50
  // hash dedupe skips images the album already carries.
  autoAlbumArtMode: Joi.string().valid('missing', 'all').default('missing'),
  // When the downloader fetches a cover, also write it as cover.jpg into
  // each folder holding the album's tracks (existing covers and identical
  // content are never overwritten — hash-checked). Default false: this
  // writes into the user's library tree as a bulk automatic side effect,
  // distinct from the manual albumArtWriteToFolder below which only
  // fires on a user's deliberate set-art action.
  autoAlbumArtWriteToFolder: Joi.boolean().default(false),
  // Albums attempted per downloader run. Each run holds the serial task
  // slot for ~perRun seconds (one throttled service lookup per album), so
  // the cap bounds how long a queued scan/backup can wait; the task
  // re-enqueues itself while a backlog remains, yielding between batches.
  autoAlbumArtPerRun: Joi.number().integer().min(1).max(10000).default(100),
  albumArtWriteToFolder: Joi.boolean().default(false),
  albumArtWriteToFile: Joi.boolean().default(false),
  albumArtServices: Joi.array().items(
    Joi.string().valid('musicbrainz', 'itunes', 'deezer')
  ).default(['musicbrainz', 'itunes', 'deezer']),
  // Which source wins when a track has BOTH an embedded picture and a
  // folder image (cover.jpg etc.). 'metadata' (default) keeps the embedded
  // art — the long-standing behaviour; 'folder' lets the folder image win.
  // The other source is the fallback when the preferred one is absent.
  // Consumed by both scanners (rust-parser + src/db/scanner.mjs); flipping
  // it takes effect on the next scan of a file whose tags are re-read
  // (a force-rescan backfills existing TRACK rows; album-level covers are
  // fill-NULL-only — the scanner never overwrites an album's existing
  // cover, so album defaults keep their original election). config.json-
  // only for now — the admin UI toggle ships with the manual-art PR.
  albumArtPriority: Joi.string().valid('metadata', 'folder').default('metadata'),
});

const dbOptions = Joi.object({
  clearSharedInterval: Joi.number().integer().min(0).default(24),
  // SQLite synchronous mode for the main server connection. FULL (default)
  // fsyncs the WAL on every commit, so no user write (scrobble, rating,
  // playlist save) can be lost on a power cut. NORMAL skips the per-commit
  // fsync for faster writes and is still crash-safe under WAL (the DB never
  // corrupts), but a hard power loss can lose transactions committed since the
  // most recent WAL checkpoint. Runtime-changeable via the admin API/UI.
  // Applies under WAL only: on the DELETE journal (journalMode below) the
  // server always uses FULL, since NORMAL could corrupt there.
  synchronous: Joi.string().valid('FULL', 'NORMAL').default('FULL'),
  // SQLite journal mode for mstream.db and discovery.db. 'auto' (default)
  // uses WAL unless, on Linux, the dbDirectory's filesystem can't keep the
  // server, scanner and workers' locks apart — a Docker Desktop bind mount,
  // say — and then DELETE (src/db/journal-mode.js; boot logs the reason).
  // Local Linux filesystems and other platforms aren't checked. 'WAL' or
  // 'DELETE' skips that check. Applied at boot; every other process follows.
  journalMode: Joi.string().valid('auto', 'WAL', 'DELETE').default('auto'),
  // SQLite page-cache size for the main server connection, in MEBIBYTES.
  // Applied as `PRAGMA cache_size = -(cacheSizeMb*1024)` — a negative cache_size
  // means "this many KiB of memory" rather than a page count. A larger cache
  // keeps more of the DB + its indexes resident, cutting disk reads under heavy
  // browse/search/stats load on big libraries, at the cost of that much process
  // RAM. 64 (MB) preserves the previously hard-coded value. Runtime-changeable
  // via the admin API/UI (per-connection PRAGMA, effective immediately). Capped
  // at 2048 MB as a fat-finger guard — a multi-GB page cache on a NAS box would
  // OOM long before it helped.
  cacheSizeMb: Joi.number().integer().min(1).max(2048).default(64)
});

// HTTP response compression for text-ish payloads (API JSON, HTML, JS, CSS,
// SVG/XML). `mode` selects the codec the server will use:
//   'none'   — compression disabled (default for now; opt in once validated).
//   'gzip'   — gzip only, even for clients that also advertise brotli (widest
//              compatibility, lowest CPU).
//   'brotli' — brotli for clients that advertise `br`, falling back to gzip for
//              clients that only do gzip (best ratio with broad reach).
// Audio/*, image/* (except SVG), video/* and range/seek (HTTP 206) responses
// are NEVER compressed regardless of mode, so playback + seeking are unaffected.
// The middleware reads this fresh on every request, so the admin API/UI can
// switch it live with no reboot.
const compressionOptions = Joi.object({
  mode: Joi.string().valid('none', 'gzip', 'brotli').default('none')
});

// Admin-surface access control. `mode` selects how the admin API + /admin
// page are reachable; the gate itself is an application-level req.ip check
// in src/util/admin-network.js, read live on every request (no reboot).
//   'all'       — reachable from anywhere (the historical lockAdmin=false).
//   'none'      — admin disabled entirely (the historical lockAdmin=true):
//                 405 on the admin API, /admin page disabled, public-mode
//                 write perms demoted. config.program.lockAdmin is DERIVED
//                 from this value in setup() so every existing reader of
//                 lockAdmin (auth.js, server.js, admin.js) keeps working
//                 unchanged.
//   'localhost' — reachable only from loopback IPs (127.0.0.0/8 + ::1).
//   'whitelist' — reachable only from IPs/CIDRs in `whitelist`.
// `whitelist` accepts single IPs ('127.0.0.1') or CIDRs ('192.168.0.0/16');
// the default covers loopback + the RFC1918 private ranges (the common
// "LAN-only" intent). Only consulted when mode='whitelist'.
// Single adminAccess whitelist entry: a valid IP or CIDR, but a /0 range is
// rejected. '0.0.0.0/0' and '::/0' pass Joi's ip() check yet match every
// address, silently turning 'whitelist' mode into allow-all — an operator who
// genuinely wants that should set mode='all' explicitly. Exported so the admin
// API endpoint (src/api/admin.js) validates POSTed whitelists identically.
export const adminWhitelistEntry = Joi.string().ip({ cidr: 'optional' }).custom((value, helpers) => {
  const slash = value.indexOf('/');
  if (slash !== -1 && Number(value.slice(slash + 1)) === 0) {
    return helpers.message(`adminAccess whitelist entry '${value}' is a /0 (allow-all) range — use mode='all' instead`);
  }
  return value;
});

const adminAccessOptions = Joi.object({
  mode: Joi.string().valid('all', 'none', 'localhost', 'whitelist').default('all'),
  whitelist: Joi.array().items(adminWhitelistEntry).default([
    '127.0.0.0/8', '::1/128', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'
  ]),
});

const transcodeOptions = Joi.object({
  // dataRoot, not appRoot: nothing ships ffmpeg inside the bundle — this is the
  // directory mStream DOWNLOADS into and auto-updates, so it has to be
  // writable. Must stay in step with BUNDLED_FFMPEG_DIR in
  // util/ffmpeg-bootstrap.js, which compares against it to tell "the install we
  // manage" from "a custom directory the user pointed us at".
  ffmpegDirectory: Joi.string().default(path.join(dataRoot, 'bin/ffmpeg')),
  defaultCodec: Joi.string().valid(...getTransCodecs()).default('opus'),
  defaultBitrate: Joi.string().valid(...getTransBitrates()).default('96k'),
  // Refresh the managed ffmpeg build when the committed pins change
  // (bin/ffmpeg/manifest.json — the check is local, no upstream polling).
  // Default on so codec/security fixes shipped as manifest bumps land without
  // operator action. Set false to freeze the current binary even across pin
  // changes — useful when a build regresses, or for air-gapped / reproducible
  // installs. No effect when running off system ffmpeg (managed by the OS).
  autoUpdate: Joi.boolean().default(true),
  // How many transcodes flagged `?bulk=1` (one file of a long job — a
  // library converted onto a portable player's card) may run at once,
  // server-wide; more wait in a queue (api/transcode.js). Listeners' streams
  // are never counted or capped.
  bulkConcurrency: Joi.number().integer().min(1).max(64).default(2),
});

const updatesOptions = Joi.object({
  // Daily poll of the release feed (manifest.json on the latest GitHub
  // release; MSTREAM_RELEASE_BASE overrides it, exactly as for the install
  // scripts). false = never phone home - the admin "Check now" button still
  // works, it is only the schedule that stops.
  check: Joi.boolean().default(true),
  // notify: report only, download nothing until a human clicks.
  // stage: background-download the new version - managed installs stage it
  //   behind $ROOT/current, Windows setup.exe and macOS .pkg installs
  //   download the verified installer - but applying still takes a restart
  //   or a click.
  // auto (default): additionally apply once the server is genuinely idle
  //   (never a .pkg: Installer.app needs a human, so that one waits for the
  //   click however idle the server is)
  //   (no busy connections, no scan, and a quiet window since the last user
  //   request): under the tray launcher by asking it to restart into the
  //   staged version; headless by exiting 0 - but only when a supervisor
  //   that restarts on a clean exit is detectable (pm2, systemd with
  //   Restart=always/on-success, or MSTREAM_SUPERVISED=1) - otherwise auto
  //   behaves like stage. Default flipped to auto only after the full
  //   recovery ladder shipped: the installers' pre-flip --boot-probe
  //   refusal, and the launcher/headless boot watchdogs that roll a
  //   crash-at-boot release back and hold it until a fixed release ships -
  //   a bad release self-heals to the next good one with no operator
  //   action. A config that pins mode keeps its choice (Joi defaults never
  //   override an explicit value); .pkg installs stay download-only under
  //   auto by design (Installer.app needs a human).
  mode: Joi.string().valid('notify', 'stage', 'auto').default('auto'),
  // Hold one version back: report it, never stage or apply it. The
  // companion of a manual rollback (docs/install.md) — without it the next
  // daily check would silently re-stage the very release the operator just
  // backed out of. Cleared (set '') to resume normal updates.
  skipVersion: Joi.string().pattern(/^\d+\.\d+\.\d+$/).allow('').default(''),
});

const rpnOptions = Joi.object({
  iniFile: Joi.string().default(path.join(appRoot, 'bin/rpn/frps.ini')),
  apiUrl: Joi.string().default('https://api.mstream.io'),
  email: Joi.string().allow('').optional(),
  password: Joi.string().allow('').optional(),
  token: Joi.string().optional(),
  url: Joi.string().optional()
});

// Listening stats (Stats API v2). What counts as a play, and how far back a
// client may report one. Clients send complete plays to POST
// /api/v1/stats/plays; the server judges each against these, stores the
// verdict on the row, and only counted plays move play_count. The sweep that
// prunes raw events past retentionMonths is a separate job; ingest already
// refuses anything older, so the log's age is bounded from the first row.
const statsOptions = Joi.object({
  playThresholdMs: Joi.number().integer().min(0).default(30000),
  playThresholdFraction: Joi.number().min(0).max(1).default(0.5),
  retentionMonths: Joi.number().integer().min(0).default(24)
});

const lastFMOptions = Joi.object({
  apiKey: Joi.string().default('25627de528b6603d6471cd331ac819e0'),
  apiSecret: Joi.string().default('a9df934fc504174d4cb68853d9feb143')
});

// Iroh P2P remote-access tunnel. When enabled, mStream binds an Iroh endpoint
// that proxies incoming QUIC connections to the local HTTP server, so a paired
// device can reach the server from anywhere by dialing its EndpointId — no
// port-forwarding/DDNS/reverse-proxy. Opt-in (default off).
//   secretKey     — base64 of 32 random bytes; the endpoint's identity. The
//                   EndpointId (and therefore every issued QR) is derived from
//                   it, so it's auto-generated once and persisted (like
//                   `secret`). Losing it changes the EndpointId
//                   and breaks every previously-issued QR/ticket.
//   connectSecret — base64 shared secret carried inside the QR. The tunnel only
//                   completes a connection after the client proves knowledge of
//                   it (constant-time handshake over the encrypted QUIC stream),
//                   so merely knowing the EndpointId is not enough to open the
//                   pipe. Rotatable from the admin panel (invalidates old QRs).
// Both are sensitive; they live in the config file in plaintext like the other
// secrets, and the admin surface that exposes the QR is admin-only.
const irohOptions = Joi.object({
  enabled: Joi.boolean().default(false),
  secretKey: Joi.string().optional(),
  connectSecret: Joi.string().optional(),
  // Expose the pairing code on the NON-admin API (GET /api/v1/iroh/code) so the
  // web player can show it to ordinary users. The code carries the connect
  // secret, so this is OFF by default (the code stays admin-only); it's meant
  // for public/demo servers that WANT anyone to be able to test an Iroh
  // connection. Still sits behind the auth wall, so a private server with users
  // only exposes it to logged-in users.
  shareCodePublic: Joi.boolean().default(false),
});

// Federation: ticket-paired read-only library sharing between mStream servers
// over a dedicated iroh endpoint (ALPN mstream/federation/1). A THIRD iroh
// persona, independent of the `iroh` tunnel above and the discovery sidecar —
// its own secretKey, so the three EndpointIds stay unlinkable and each feature
// toggles on its own. No discovery/gossip: pairing is ticket-swap only.
//   secretKey  — base64 of 32 random bytes; the federation endpoint's identity.
//                Auto-generated once and persisted (same precedent as the
//                iroh block). Losing it changes the EndpointId and breaks
//                every previously-issued federation ticket.
//   serverName — display name embedded in minted tickets so the friend's
//                add-peer UI can label this server; '' falls back to
//                os.hostname() at mint time.
// Default bandwidth limits for newly minted federation keys (0 = unlimited).
// These only PRE-FILL the mint dialog — the actual limits live per key in
// federation_keys, so editing these never changes an already-minted key.
// Defaults are sized for "a friend streaming music": 8 Mbps is comfortable
// FLAC + seeking headroom, 2 GB/day and 3 concurrent streams are hostile to
// bulk mirroring without getting in the way of listening.
const federationLimitsOptions = Joi.object({
  streamKbps: Joi.number().integer().min(0).max(10000000).default(8000),
  dailyMb: Joi.number().integer().min(0).max(100000000).default(2048),
  maxStreams: Joi.number().integer().min(0).max(1000).default(3),
});

const federationOptions = Joi.object({
  enabled: Joi.boolean().default(false),
  secretKey: Joi.string().optional(),
  serverName: Joi.string().max(64).allow('').default(''),
  limits: federationLimitsOptions.default(federationLimitsOptions.validate({}).value),
  // The federation-requests inbox: whether OTHER discovery peers may send
  // this server pairing requests over the DM transport. Opt-in (default
  // off) — the sidecar's DM handler is fail-closed until the stack pushes
  // this flag down via setDmAccept. Gates NEW inbound requests only:
  // replies to this server's own outbound requests always pass (see
  // pushAcceptPolicy in state/federation-requests.js).
  acceptRequests: Joi.boolean().default(false),
});

// The music-discovery P2P layer (p2p-sidecar: iroh-blobs snapshot sharing
// now, the gossip catalog next phase). Distinct from `iroh` above — that's
// the remote-access tunnel with its own keypair; the sidecar keeps a
// separate identity at {dbDirectory}/discovery-p2p/identity.key so the two
// personas stay unlinkable. Default OFF: sharing a discovery snapshot
// publishes library metadata to whoever holds the ticket, so it's opt-in
// (and useless anyway until collectDiscoveryData has built a dataset).
const discoveryP2pOptions = Joi.object({
  enabled: Joi.boolean().default(false),
  // Catalog-topic bootstrap: endpoint tickets (from a friend's status route —
  // dialable with zero external discovery) and/or bare endpoint ids (resolved
  // via n0 DNS). Empty = this server waits to BE bootstrapped (it still joins
  // the topic so peers holding OUR ticket can find the mesh through us).
  bootstrapPeers: Joi.array().items(Joi.string().min(16).max(4096)).default([]),
  // Display name carried in our signed catalog announcements. Pipe is
  // reserved as the announcement signing-string separator.
  serverName: Joi.string().max(64).pattern(/^[^|]*$/).default('mStream'),
  // Operator-written blurb carried alongside the name so users browsing the
  // catalog can tell which DB is worth downloading. 180-char abuse cap; no
  // pipe (signing separator) or control chars — the sidecar enforces the
  // same rules and would refuse to announce otherwise.
  serverDescription: Joi.string().allow('').max(180).pattern(/^[^|\p{Cc}]*$/u).default(''),
  // Auto-fetch: keep a local shelf of the most useful catalog peers'
  // snapshots (model-compatible first, then online, then biggest) and
  // refresh a copy when its announced monotonic snapshotSeq moves ahead.
  // On by default WITHIN the opt-in feature: downloading metadata-only
  // snapshots is the product working. The count is admin-editable live
  // (POST /api/v1/admin/discovery/p2p/auto-fetch-count); the storage cap
  // below still applies — the shelf stops at whichever limit hits first.
  autoFetch: Joi.boolean().default(true),
  autoFetchCount: Joi.number().integer().min(0).max(50).default(6),
  // Auto-fetch only pulls snapshots whose announced embedding model matches
  // ours — the similarity search reads nothing else, so an incompatible
  // snapshot is dead weight that still costs disk and a download. Flip on
  // to opt back in (migration readiness, or seeding the swarm with blobs
  // you can't search); the manual admin fetch always works regardless.
  autoFetchIncompatibleModels: Joi.boolean().default(false),
  maxPeerDbStorageMb: Joi.number().integer().min(10).max(100000).default(500),
  // Sidecar memory watchdog: when the p2p-sidecar's resident set exceeds
  // this many MB, the mesh-health watch kills it and lets crash recovery
  // replay the stack — a planned ~6s blip with a loud log line, instead of
  // the container's OOM killer choosing a victim hours later (the #880
  // outage: a leaking sidecar quietly out-grew the entire server on a
  // ~102-hour fuse). A healthy sidecar sits at 20–30MB, so the default is
  // ~10x headroom. 0 disables the watchdog (rotationDays' 0=off
  // convention). Deliberately no minimum above that: tests force a breach
  // by setting it to 1, and an operator picking a too-small ceiling gets a
  // visible restart-per-watch-tick, not a silent failure.
  sidecarMaxRssMb: Joi.number().integer().min(0).max(100000).default(256),
  // Rotation: once a full shelf's snapshot has been held this many days,
  // the hourly pass may SWAP it (never just drop it) for a catalog peer we
  // don't hold yet, so network suggestions cycle instead of freezing on
  // the first peers ever heard. 0 = off. Pinned entries (admin manual
  // downloads, or the per-peer Pin action) are never rotated. Live-editable
  // (POST /api/v1/admin/discovery/p2p/rotation).
  rotationDays: Joi.number().integer().min(0).max(3650).default(7),
  // Auto-forget: drop a catalog entry once the peer hasn't been heard from in
  // this many days (0 = keep forever). Peers whose snapshot is on the local
  // shelf are exempt — forgetting them would orphan the downloaded file
  // invisibly. See discovery-catalog.pruneStalePeers for the guardrails.
  peerRetentionDays: Joi.number().integer().min(0).max(3650).default(30),
  // Endpoint ids whose announcements are ignored and whose snapshots are
  // never fetched — the v1 spam/abuse lever.
  blockedPeers: Joi.array().items(Joi.string().hex().length(64)).default([]),
  // Community seed nodes: well-known always-on mesh members whose tickets
  // ship with mStream (baked defaults + the remote list below), so a fresh
  // server joins the PUBLIC discovery network with zero manual peer
  // exchange — the Bitcoin DNS-seeds model. Default ON because discoveryP2p
  // itself is the opt-in: enabling the feature means joining the network.
  // Off = only your own bootstrapPeers are used (friend-to-friend mode).
  useCommunitySeeds: Joi.boolean().default(true),
  // Where the updatable seed list lives (rotating seeds = a commit to the
  // mStream repo, no release needed). Fetched at most ~daily, cached at
  // {dbDirectory}/discovery-p2p/seeds-cache.json, and every failure falls
  // back cache → baked defaults — boot never depends on this URL.
  seedListUrl: Joi.string().uri().default(
    'https://raw.githubusercontent.com/IrosTheBeggar/mStream/master/seeds/discovery-seeds.json'),
});

const dlnaOptions = Joi.object({
  mode: Joi.string().valid('disabled', 'same-port', 'separate-port').default('disabled'),
  name: Joi.string().default('mStream Music'),
  uuid: Joi.string().optional(),
  port: Joi.number().integer().min(1).max(65535).default(3011),
  browse: Joi.string().valid('flat', 'dirs', 'artist', 'album', 'genre').default('dirs'),
  // The DLNA control surface is unauthenticated, but the smart containers
  // (Recently Played / Most Played / Favorites) and Playlists aggregate data
  // across ALL user accounts. Default true preserves the single-user/family
  // behaviour; set false on multi-user servers to hide those per-user surfaces
  // so anyone on the network can't read everyone's history, ratings, and lists.
  shareUserData: Joi.boolean().default(true),
});

// LAN service discovery. Advertises the API as a `_mstream._tcp` mDNS/DNS-SD
// service so zero-config clients (the portable mStream player) can find the
// server without typing an IP. Advertise-only: it exposes metadata, not the
// library, and touches no routes or auth.
//   name       — friendly instance name shown to clients. Empty => os.hostname().
//   instanceId — stable id (dedupe across IP changes, device-registry later).
//                Auto-generated + persisted on first boot, like dlna.uuid.
const mdnsOptions = Joi.object({
  enabled: Joi.boolean().default(true),
  name: Joi.string().allow('').default(''),
  instanceId: Joi.string().optional(),
});

const discoveryOptions = Joi.object({
  mdns: mdnsOptions.default(mdnsOptions.validate({}).value),
});

// Torrent client integration. v1 supports exactly two states for
// `client`:
//   'disabled'     — feature off; no UI surface, no routes, no DB writes.
//   'transmission' — talk to a Transmission daemon via RPC.
// Future clients (qBittorrent, Deluge, rTorrent) will extend the valid()
// list. `enabledFor` gates which users see the feature:
//   'all'       — every authenticated user can add torrents.
//   'whitelist' — only users with `users.allow_torrent = 1` can.
//
// `transmission` holds the saved RPC credentials for the Transmission
// backend. Empty `host` means "no credentials saved" (the admin UI
// shows the login form rather than the status card). Plaintext on
// purpose — matches the existing pattern for `lastFM` and
// `rpn.password`; encrypting these would be inconsistent and would
// require a key-rotation story we don't have. Anyone who can read the
// config file can also read the .torrent files; threat-modelling the
// disk-at-rest case is the operator's job.
const transmissionCredsOptions = Joi.object({
  host:     Joi.string().allow('').default(''),
  port:     Joi.number().integer().min(1).max(65535).default(9091),
  username: Joi.string().allow('').default(''),
  password: Joi.string().allow('').default(''),
  rpcPath:  Joi.string().default('/transmission/rpc'),
  useHttps: Joi.boolean().default(false),
});

// qBittorrent WebAPI v2. The protocol mounts everywhere under
// /api/v2/<group>/<action>; the mount point itself isn't user-
// configurable in the same way Transmission's `rpcPath` is, so there
// is no `rpcPath` field here. Default port 8080 matches qBittorrent's
// out-of-box WebUI port.
//
// Both clients keep their credentials independently. Switching the
// `client` field between 'transmission' and 'qbittorrent' doesn't
// erase the other's saved creds — operators can toggle back and forth
// (e.g. during a migration) without re-entering passwords.
const qbittorrentCredsOptions = Joi.object({
  host:     Joi.string().allow('').default(''),
  port:     Joi.number().integer().min(1).max(65535).default(8080),
  username: Joi.string().allow('').default(''),
  password: Joi.string().allow('').default(''),
  useHttps: Joi.boolean().default(false),
});

// Deluge WebUI JSON-RPC. Unlike Transmission's Basic auth or
// qBittorrent's username+password, Deluge's WebUI auth is
// password-only (the daemon is single-user). Default port 8112 is
// Deluge's stock WebUI port.
const delugeCredsOptions = Joi.object({
  host:     Joi.string().allow('').default(''),
  port:     Joi.number().integer().min(1).max(65535).default(8112),
  password: Joi.string().allow('').default(''),
  useHttps: Joi.boolean().default(false),
});

// Discovery plug-ins — what a user may DO with a recommendation the
// discovery network surfaced (src/discovery-plugins/). One entry per
// built-in, declared explicitly: the registry treats a plug-in with no
// entry as OFF, so a plug-in cannot switch itself on by shipping. `links`
// (URLs built from the recommendation, no network, no credentials) is the
// base plug-in and defaults ON; anything that talks to a catalogue or lands
// files will default OFF and carry its own settings here. Flipped live by
// POST /api/v1/admin/config/discovery-plugins — no reboot.
const discoveryPluginsOptions = Joi.object({
  links: Joi.object({
    enabled: Joi.boolean().default(true),
  }).default({ enabled: true }),
  // 30-second previews. Each sends the recommendation's artist + title (or
  // ISRC) to the catalogue's public search API — only when a user asks for
  // that provider's preview, never on menu open — the same services the
  // album-art downloader already queries by default.
  deezer: Joi.object({
    enabled: Joi.boolean().default(true),
  }).default({ enabled: true }),
  itunes: Joi.object({
    enabled: Joi.boolean().default(true),
    // Storefront for the search (two-letter country code); previews and
    // store links differ per storefront.
    country: Joi.string().length(2).uppercase().default('US'),
  }).default({ enabled: true, country: 'US' }),
  // Full-length playback of a paired peer's recommendation through this
  // server's federation stream proxy. Nothing leaves the federation.
  'federation-play': Joi.object({
    enabled: Joi.boolean().default(true),
  }).default({ enabled: true }),
  // "Add to your collection": copies a paired peer's file into a folder of
  // the user's own library as a job (through the same stream proxy playback
  // uses, so the peer's key limits apply). Runs only for accounts that may
  // upload and may start jobs (discoveryJobs.enabledFor); the destination
  // is a per-user setting (library · base folder · layout template).
  'federation-copy': Joi.object({
    enabled: Joi.boolean().default(true),
  }).default({ enabled: true }),
  // "Get it" from YouTube: search, score, download with yt-dlp into the
  // user's collection destination, the way a peer copy lands (so the same
  // upload rules apply). Lands files from outside the federation, so OFF by
  // default; listed only while yt-dlp and ffmpeg are present. `binary` is
  // also where the Youtube DL route looks for yt-dlp. Its default, `yt-dlp`,
  // means: the copy on this server's PATH while it is no more than a month
  // behind the newest release, otherwise a copy mStream downloads itself
  // (verified against the pins in bin/yt-dlp/manifest.json) and keeps
  // current with a daily check (src/util/yt-dlp-bootstrap.js). Any other
  // value — a command name or a path — is used as it is. It is a config-file
  // setting only — the admin API never edits an executable path (that would
  // hand an admin session command execution on the host); a change needs a
  // restart. `autoUpdate: false` freezes mStream's own copy at the build it
  // has (air-gapped hosts, a release that regressed); the server's own copy
  // is then measured against the pinned release alone.
  youtube: Joi.object({
    enabled: Joi.boolean().default(false),
    binary: Joi.string().min(1).default('yt-dlp'),
    autoUpdate: Joi.boolean().default(true),
    codec: Joi.string().valid('mp3', 'm4a', 'aac', 'opus', 'ogg', 'flac', 'wav').default('mp3'),
    maxFilesizeMb: Joi.number().integer().min(1).max(4096).default(100),
    searchResults: Joi.number().integer().min(1).max(20).default(8),
  }).default({ enabled: false, binary: 'yt-dlp', autoUpdate: true, codec: 'mp3', maxFilesizeMb: 100, searchResults: 8 }),
});

// One plug-in's config schema, for the admin panel's settings editor: the
// panel validates with the schema the config file is held to, so the two can
// never disagree. null = a plug-in this build keeps no config for.
export function discoveryPluginSchema(name) {
  const known = discoveryPluginsOptions.describe().keys || {};
  return Object.prototype.hasOwnProperty.call(known, String(name)) ? discoveryPluginsOptions.extract(String(name)) : null;
}

// The discovery plug-in JOB runner (acquire / hand-off plug-ins —
// src/discovery-plugins/jobs.js). `enabledFor` is the acquisition gate,
// mirroring torrent.enabledFor: 'all' lets every user start jobs,
// 'whitelist' only users with users.allow_discovery_jobs = 1 (V74).
// Flipped live by POST /api/v1/admin/config/discovery-jobs.
const discoveryJobsOptions = Joi.object({
  enabledFor: Joi.string().valid('all', 'whitelist').default('all'),
  // Jobs in flight at once across every plug-in (each plug-in also caps
  // itself). Small on purpose: these are catalogue fetches and downloads.
  maxConcurrent: Joi.number().integer().min(1).max(16).default(2),
  // One account's share of the queue: jobs queued or running at once. Past
  // it the job route answers 429 — an artist copy is one job however many
  // songs it holds, so this is about how many asks, not how much work. The
  // runner also takes turns between accounts (src/discovery-plugins/jobs.js).
  maxQueuedPerUser: Joi.number().integer().min(1).max(500).default(20),
  // The most songs one folder copy from a paired server may take (the
  // federation-copy plug-in's folder scope): a folder holding more fails
  // at once with the count, and the user adds its folders one at a time.
  // One folder job holds the copy slot for as long as it runs, so this is
  // how long one press may keep the others waiting.
  maxFolderSongs: Joi.number().integer().min(1).max(100000).default(1000),
  // Finished rows (done / failed / cancelled) older than this are pruned.
  retentionDays: Joi.number().integer().min(1).max(3650).default(30),
  // Where a download is assembled before it enters a library
  // (src/discovery-plugins/staging.js): one folder per job, removed when the
  // job ends; a folder a crash left behind goes at the next retention pass.
  // A config-file setting only — put it on the same drive as the libraries
  // and the finished file is moved into place, not copied.
  stagingDir: Joi.string().default(path.join(dataRoot, 'save', 'discover-staging')),
});

const torrentOptions = Joi.object({
  // Pulled from CLIENT_TYPE / ENABLED_FOR — adding a new backend or
  // policy extends the validator automatically. Defaults stay
  // explicit (rather than CLIENT_TYPE.DISABLED) so the wire-format
  // expectations remain visible at the Joi-schema level.
  client:       Joi.string().valid(...Object.values(CLIENT_TYPE)).default(CLIENT_TYPE.DISABLED),
  enabledFor:   Joi.string().valid(...Object.values(ENABLED_FOR)).default(ENABLED_FOR.ALL),
  transmission: transmissionCredsOptions.default(transmissionCredsOptions.validate({}).value),
  qbittorrent:  qbittorrentCredsOptions.default(qbittorrentCredsOptions.validate({}).value),
  deluge:       delugeCredsOptions.default(delugeCredsOptions.validate({}).value),
});

// Lyrics config. Two historically-distinct paths share this block:
//
//   * Reactive LRCLib cache (DEPRECATED) — the original on-demand
//     fallback that fetched lyrics the first time a client asked for a
//     lyric-less track. Removed in favour of the proactive backfill
//     below; the `lrclib`, `concurrency`, and `fetchTimeoutMs` keys are
//     now INERT — kept only so existing config files still validate.
//   * Proactive backfill (active) — `backfill` + `providers`, a
//     post-scan pass that fills lyric-less tracks before anyone asks.
//
// The `lyrics_cache` table the reactive path created lives on as the
// backfill worker's cooldown/dedup ledger, so the `cacheTtl*Ms` keys
// are STILL live: they gate how long a cached row is treated as fresh
// by the read-only serving fallback (lyrics-cache.js#getCached).
//   cacheTtlHitsMs   — cached 'hit' freshness window (7 days default).
//   cacheTtlMissesMs — cached 'miss' freshness window (1 day default).
//   cacheTtlErrorsMs — cached 'error' freshness window (1 hour default).
const lyricsOptions = Joi.object({
  lrclib:           Joi.boolean().default(false),   // DEPRECATED/inert — reactive fetch removed; no auto-map to `backfill` (setup() warns instead)
  cacheTtlHitsMs:   Joi.number().integer().min(0).default(7 * 24 * 60 * 60 * 1000),
  cacheTtlMissesMs: Joi.number().integer().min(0).default(    24 * 60 * 60 * 1000),
  cacheTtlErrorsMs: Joi.number().integer().min(0).default(         60 * 60 * 1000),
  concurrency:      Joi.number().integer().min(1).max(16).default(2),   // DEPRECATED/inert
  fetchTimeoutMs:   Joi.number().integer().min(500).max(60000).default(8000),   // DEPRECATED/inert
  // When true, successful LRCLib fetches ALSO write a sibling
  // `<basename>.lrc` (or `.txt` for plain-only hits) next to the
  // audio file. Default off: the SQLite cache already serves lyrics
  // instantly, and operators running off read-only storage (cloud
  // shares, Docker volumes with ro mounts) can't write sidecars.
  //
  // Safety: never clobbers an existing `.lrc` / `.txt` sibling — user
  // curation always wins. Silently skipped if the audio file moved
  // or the parent dir isn't writable. A future scan picks up the
  // written sidecar and populates tracks.lyrics_synced_lrc naturally,
  // at which point the cache entry becomes redundant (still free to
  // serve either side).
  writeSidecar:     Joi.boolean().default(false),

  // ── Proactive backfill (separate from the reactive `lrclib` cache) ──
  // Master switch for the post-scan lyrics backfill pass that fills
  // lyric-less tracks before anyone asks. Off by default. `providers`
  // is the ordered list of sources to try (first usable hit wins):
  // LRCLib is the clean, no-auth default; NetEase and Kugou are
  // unofficial/reverse-engineered third-party APIs (better CJK/Asian
  // coverage) and are opt-in — leave them out unless you want them.
  backfill:  Joi.boolean().default(false),
  providers: Joi.array()
    .items(Joi.string().valid('lrclib', 'netease', 'kugou'))
    .min(1).default(['lrclib']),
  // Max tracks attempted per backfill pass before the worker yields the serial
  // task slot (the queue re-enqueues while it keeps hitting the cap). Mirrors
  // autoAlbumArtPerRun; read by runLyricsTask in task-queue.js. Without this
  // key the nested-object value was stripped by validation → locked at 100.
  backfillMaxPerRun: Joi.number().integer().min(1).max(10000).default(100),
});

// Multiroom: synced playback to several speakers at once, being built in
// stages (docs/multiroom-plan.md). Off by default until it is usable; while
// off, nothing of it runs (src/state/multiroom.js), its API answers 403 and
// /sendspin answers 404. Turning it on today gives the engine, the speaker
// endpoint and the HTTP API (src/api/multiroom-control.js); no page uses them
// yet.
const multiroomOptions = Joi.object({
  enabled: Joi.boolean().default(false),
});

const schema = Joi.object({
  address: Joi.string().ip({ cidr: 'forbidden' }).default('::'),
  port: Joi.number().default(3000),
  supportedAudioFiles: Joi.object().pattern(
    Joi.string(), Joi.boolean()
  ).default({
    "mp3": true, "flac": true, "wav": true,
    "ogg": true, "aac": true, "m4a": true, "m4b": true,
    "opus": true, "m3u": false
  }),
  lastFM: lastFMOptions.default(lastFMOptions.validate({}).value),
  stats: statsOptions.default(statsOptions.validate({}).value),
  scanOptions: scanOptions.default(scanOptions.validate({}).value),
  noUpload: Joi.boolean().default(false),
  noMkdir: Joi.boolean().default(false),
  noFileModify: Joi.boolean().default(false),
  writeLogs: Joi.boolean().default(false),
  // Number of recent log lines kept in an in-memory ring buffer that
  // backs the admin panel's live-log viewer (GET /api/v1/admin/logs/recent).
  // Independent of `writeLogs`: the buffer is always populated so the live
  // view works even when on-disk logging is off. 0 disables it entirely.
  // Memory is bounded — each entry's text is capped at ~4 KB, so the
  // absolute worst case is roughly `logBufferSize × 4 KB` (≈2 MB at the
  // 500 default), though typical entries are ~200 B → ~100 KB. Capped at
  // 10000 so a fat-fingered config can't eat hundreds of MB.
  logBufferSize: Joi.number().integer().min(0).max(10000).default(500),
  // Legacy boolean kept in the schema so old config files still parse.
  // It is OVERWRITTEN by a value derived from adminAccess.mode in setup()
  // (lockAdmin = adminAccess.mode === 'none'); existing readers of
  // config.program.lockAdmin keep behaving correctly with no change.
  lockAdmin: Joi.boolean().default(false),
  adminAccess: adminAccessOptions.default(adminAccessOptions.validate({}).value),
  storage: storageJoi.default(storageJoi.validate({}).value),
  webAppDirectory: Joi.string().default(path.join(appRoot, 'webapp')),
  rpn: rpnOptions.default(rpnOptions.validate({}).value),
  transcode: transcodeOptions.default(transcodeOptions.validate({}).value),
  updates: updatesOptions.default(updatesOptions.validate({}).value),
  lyrics: lyricsOptions.default(lyricsOptions.validate({}).value),
  secret: Joi.string().optional(),
  maxRequestSize: Joi.string().pattern(/[0-9]+(KB|MB)/i).default('1MB'),
  // Cap on the total uncompressed size of a bulk zip download
  // (/api/v1/download/*). The source files are summed before any bytes are
  // streamed, so an over-limit request gets a clean 413 instead of a
  // truncated archive. '0' (default) means unlimited — kept as the default
  // for now so an upgrade doesn't silently start blocking large downloads;
  // switching the default to a finite cap (e.g. 1GB) is planned for the next
  // major. Otherwise a size string: a whole or decimal number + KB|MB|GB
  // (1024-based, case-insensitive), e.g. '500MB', '1.5GB'. Read live per
  // request, so the admin API/UI can change it with no reboot. Does NOT apply
  // to single-file playback/streaming (/media, transcode) — only the zip
  // bundlers.
  downloadSizeLimit: Joi.string().pattern(/^(0|[0-9]+(\.[0-9]+)?(KB|MB|GB))$/i).default('0'),
  db: dbOptions.default(dbOptions.validate({}).value),
  compression: compressionOptions.default(compressionOptions.validate({}).value),
  // One-time onboarding marker: the launcher auto-opens the setup wizard
  // while this is false/absent, and the server's boot log prints the setup
  // invitation. Written true by util/admin.js markSetupComplete() the moment
  // the FIRST library or FIRST user lands (and backfilled at boot for
  // installs that predate the flag — see serveIt). Never unset: deleting
  // every folder later must not resurrect first-run behavior.
  setupComplete: Joi.boolean().default(false),
  folders: Joi.object().pattern(
    Joi.string(),
    Joi.object({
      root: Joi.string().required(),
      type: Joi.string().valid('music', 'audio-books').default('music'),
      // Honored at library creation (the config→SQLite migration), so
      // the FIRST scan already follows symlinks — config-managed
      // installs get the same at-birth semantics as the admin API's
      // followSymlinks parameter. Editable later per library from the
      // admin Directories page.
      followSymlinks: Joi.boolean().default(false),
    })
  ).default({}),
  users: Joi.object().pattern(
    Joi.string(),
    Joi.object({
      password: Joi.string().required(),
      admin: Joi.boolean().default(false),
      salt: Joi.string().required(),
      vpaths: Joi.array().items(Joi.string()),
      allowMkdir: Joi.boolean().default(true),
      allowUpload: Joi.boolean().default(true),
      'lastfm-user': Joi.string().optional(),
      'lastfm-password': Joi.string().optional(),
    })
  ).default({}),
  ssl: Joi.object({
    key: Joi.string().allow('').optional(),
    cert: Joi.string().allow('').optional()
  }).optional(),
  iroh: irohOptions.default(irohOptions.validate({}).value),
  federation: federationOptions.default(federationOptions.validate({}).value),
  discoveryP2p: discoveryP2pOptions.default(discoveryP2pOptions.validate({}).value),
  discoveryPlugins: discoveryPluginsOptions.default(discoveryPluginsOptions.validate({}).value),
  discoveryJobs: discoveryJobsOptions.default(discoveryJobsOptions.validate({}).value),
  dlna: dlnaOptions.default(dlnaOptions.validate({}).value),
  discovery: discoveryOptions.default(discoveryOptions.validate({}).value),
  torrent: torrentOptions.default(torrentOptions.validate({}).value),
  multiroom: multiroomOptions.default(multiroomOptions.validate({}).value),
  // true  - trust X-Forwarded-For header for client IP address
  // false - default behavior
  trustProxy: Joi.boolean().default(false),
});

export let program;
export let configFile;

export function asyncRandom(numBytes) {
  return new Promise((resolve, reject) => {
    crypto.randomBytes(numBytes, (err, salt) => {
      if (err) { return reject('Failed to generate random bytes'); }
      resolve(salt.toString('base64'));
    });
  });
}

export async function setup(configFileArg) {
  // Create config if none exists
  try {
    await fs.access(configFileArg);
  } catch (_err) {
    winston.info('Config File does not exist. Attempting to create file');
    // The default config lives at appRoot/save/conf/default.json, and a freshly
    // extracted standalone bundle has no save/conf/ yet — writeFile won't create
    // parent dirs, so create them before the first write (else a bare/default
    // boot dies with ENOENT, misreported as "Failed to validate config file").
    await fs.mkdir(path.dirname(configFileArg), { recursive: true });
    await fs.writeFile(configFileArg, JSON.stringify({}), 'utf8');
  }

  const programData = await readJsonFile(configFileArg);
  configFile = configFileArg;

  // Verify paths are real
  for (const folder in programData.folders) {
    if (!(await fs.stat(programData.folders[folder].root)).isDirectory()) {
      throw new Error('Path does not exist: ' + programData.folders[folder].root);
    }
  }

  // Setup Secret for JWT
  if (!programData.secret) {
    winston.info('Config file does not have secret.  Generating a secret and saving');
    programData.secret = await asyncRandom(128);
    await fs.writeFile(configFileArg, JSON.stringify(programData, null, 2), 'utf8');
  }

  // Settings that no longer exist. `ui` picked the web UI back when there
  // were three of them; the bundled Subsonic client left with the Subsonic
  // API and the velvet UI was removed (schema V69), so the default UI is the
  // only one and the key means nothing — whatever its value. The admin panel
  // wrote `"ui": "default"` into most config files for years, so the plain
  // value is expected and gets an info line; a retired value ('velvet',
  // 'subsonic') gets a warning, because that operator's users will see a
  // different UI than they used to. `discogs` configured the velvet-only
  // Discogs art lookup. Both keys are inert under allowUnknown; they are
  // removed from the file and the result persisted, so the note appears
  // exactly once (the lockAdmin -> adminAccess precedent).
  {
    const retired = [];
    let retiredUi = null;
    if (programData.ui !== undefined) {
      retiredUi = programData.ui;
      retired.push(retiredUi === 'default' ? 'ui' : `ui='${retiredUi}'`);
      delete programData.ui;
    }
    if (programData.discogs !== undefined) { retired.push('discogs'); delete programData.discogs; }
    if (retired.length > 0) {
      const msg = `[config] Removing retired setting(s) ${retired.join(', ')} from the config file — `
        + 'the default web UI is the only UI, and the Discogs art lookup went with the velvet UI.';
      if (retiredUi !== null && retiredUi !== 'default') { winston.warn(msg); } else { winston.info(msg); }
      await fs.writeFile(configFileArg, JSON.stringify(programData, null, 2), 'utf8');
    }
  }

  // The Subsonic API, its per-user secrets and the bundled Subsonic web
  // client were removed (docs/subsonic-deprecation.md). Two leftovers can
  // sit in an existing config file (the third, ui: 'subsonic', is handled
  // with the other retired settings above):
  //   subsonic: {...}  — inert (validation runs with allowUnknown), but an
  //                      operator who had the API on deserves one clear log
  //                      line about why their clients stopped connecting.
  //   subsonicSecret   — key material for the dropped password column;
  //                      nothing can read those ciphertexts any more.
  // Both are removed from the file and the result persisted, so the notice
  // appears exactly once.
  {
    const stale = [];
    if (programData.subsonic !== undefined) {
      const mode = programData.subsonic && programData.subsonic.mode;
      stale.push(mode && mode !== 'disabled' ? `subsonic.mode='${mode}'` : 'subsonic');
      delete programData.subsonic;
    }
    if (programData.subsonicSecret !== undefined) { stale.push('subsonicSecret'); delete programData.subsonicSecret; }
    if (stale.length > 0) {
      winston.warn(`[config] The Subsonic API was removed in mStream 6.26 (see docs/subsonic-deprecation.md); `
        + `dropping ${stale.join(', ')} from the config file. Subsonic clients can no longer connect `
        + 'to this server — the first-party mStream apps are the supported clients.');
      await fs.writeFile(configFileArg, JSON.stringify(programData, null, 2), 'utf8');
    }
  }

  // Server Audio was removed (docs/multiroom-plan.md, section 6): its
  // engine, the /server-remote page and /api/v1/server-playback. Two of its
  // settings can sit in an existing config file:
  //   autoBootServerAudio — its on/off switch
  //   rustPlayerPort      — the loopback port its engine listened on
  // Both are inert (validation runs with allowUnknown). They are removed
  // from the file and the result persisted, so the notice appears exactly
  // once: a warning for an operator who had it switched on, because a page
  // they used is gone, and an info line for everybody else. ("On" as the
  // schema it had read it: `true`, and "true" in quotes as well.)
  {
    const gone = [];
    const wasOn = Joi.boolean().validate(programData.autoBootServerAudio).value === true;
    if (programData.autoBootServerAudio !== undefined) {
      gone.push(wasOn ? 'autoBootServerAudio=true' : 'autoBootServerAudio');
      delete programData.autoBootServerAudio;
    }
    if (programData.rustPlayerPort !== undefined) { gone.push('rustPlayerPort'); delete programData.rustPlayerPort; }
    if (gone.length > 0) {
      const msg = `[config] Server Audio was removed from mStream; dropping ${gone.join(', ')} from the config file. `
        + 'The /server-remote page and /api/v1/server-playback are gone with it.';
      if (wasOn) { winston.warn(msg); } else { winston.info(msg); }
      await fs.writeFile(configFileArg, JSON.stringify(programData, null, 2), 'utf8');
    }
  }

  // Iroh tunnel identity (secretKey -> stable EndpointId) and the pipe secret
  // (connectSecret). Generated once and persisted up-front — same generate-and-
  // persist precedent as secret/dlna.uuid — so the EndpointId and
  // any issued QR stay stable across reboots, and so enabling the feature later
  // from the admin panel doesn't need a key-generation round-trip. secretKey is
  // base64 of exactly 32 bytes (the size Iroh's SecretKey expects).
  if (!programData.iroh) { programData.iroh = {}; }
  if (!programData.iroh.secretKey || !programData.iroh.connectSecret) {
    winston.info('Config file missing iroh secrets. Generating and saving');
    if (!programData.iroh.secretKey) { programData.iroh.secretKey = await asyncRandom(32); }
    if (!programData.iroh.connectSecret) { programData.iroh.connectSecret = await asyncRandom(32); }
    await fs.writeFile(configFileArg, JSON.stringify(programData, null, 2), 'utf8');
  }

  // Federation endpoint identity — same generate-and-persist pattern as the
  // iroh tunnel above, and deliberately a DIFFERENT key so the tunnel and
  // federation EndpointIds stay unlinkable personas.
  if (!programData.federation) { programData.federation = {}; }
  if (!programData.federation.secretKey) {
    winston.info('Config file missing federation secret. Generating and saving');
    programData.federation.secretKey = await asyncRandom(32);
    await fs.writeFile(configFileArg, JSON.stringify(programData, null, 2), 'utf8');
  }

  // Back-compat migration for the lockAdmin -> adminAccess rename. A config
  // file that predates adminAccess and had lockAdmin=true meant "admin
  // disabled", which is now adminAccess.mode='none'. Coerce + persist before
  // validation so the upgrade is sticky (matches the secret/dlna.uuid
  // generate-and-persist precedents in this function). A pre-existing
  // adminAccess always wins; a missing/false lockAdmin needs no migration
  // (adminAccess defaults to mode='all', which is the lockAdmin=false meaning).
  if (programData.adminAccess === undefined && programData.lockAdmin === true) {
    winston.info("Migrating legacy lockAdmin=true to adminAccess.mode='none' and saving");
    programData.adminAccess = { mode: 'none' };
    await fs.writeFile(configFileArg, JSON.stringify(programData, null, 2), 'utf8');
  }

  // The reactive `lyrics.lrclib` switch was removed (replaced by the proactive
  // `lyrics.backfill` pass). An operator who had reactive lyrics ON (lrclib=true)
  // but never set the new `backfill` key would otherwise silently lose all lyrics
  // fetching on upgrade. We deliberately do NOT auto-enable backfill: it runs a
  // background pass that queries EXTERNAL providers, so turning it on is an
  // explicit opt-in (matches the feature's default-off design + the plan's
  // deferral of an auto-mapping). Instead, warn once — the notice stops as soon
  // as the operator sets `lyrics.backfill` either way. Read the RAW programData
  // (pre-Joi-defaults) so `undefined` reliably means "never set".
  if (programData.lyrics && programData.lyrics.lrclib === true
      && programData.lyrics.backfill === undefined) {
    winston.warn('[config] lyrics.lrclib no longer does anything — the reactive '
      + 'LRCLib fetch was removed. To keep fetching lyrics, set lyrics.backfill=true '
      + '(a post-scan pass that queries external providers); set lyrics.backfill=false '
      + 'to silence this notice.');
  }

  // A retired embedding-model id in the config would fail Joi's .valid()
  // enum and THROW — i.e. an upgrade that silently bricks the server for
  // anyone who ever tried that model and left the line in. Coerce to the
  // default and persist, same generate-and-persist shape as the lockAdmin
  // migration above, so the fix is sticky and the warning appears once.
  // Vectors already stored under the retired pin are NOT deleted: every row
  // carries its own (model_id, model_version), so the discovery worker
  // re-embeds them against the new model on its next pass, exactly as it
  // does for any deliberate model swap.
  const retiredModel = programData.scanOptions && programData.scanOptions.discoveryModel;
  if (retiredModel && Object.hasOwn(RETIRED_EMBEDDING_MODELS, retiredModel)) {
    winston.warn(`[config] scanOptions.discoveryModel='${retiredModel}' is no longer available — `
      + `${RETIRED_EMBEDDING_MODELS[retiredModel]}. Falling back to '${DEFAULT_EMBEDDING_MODEL}' `
      + 'and saving; tracks embedded with the old model will be re-embedded on the next '
      + 'discovery pass.');
    programData.scanOptions.discoveryModel = DEFAULT_EMBEDDING_MODEL;
    await fs.writeFile(configFileArg, JSON.stringify(programData, null, 2), 'utf8');
  }

  program = await schema.validateAsync(programData, { allowUnknown: true });

  // Derive the legacy lockAdmin flag from adminAccess.mode. Every existing
  // reader of config.program.lockAdmin (auth.js, server.js page guards,
  // admin.js guard) keeps behaving correctly off this value;
  // only mode='none' fully disables the admin surface, the other three modes
  // are application-level IP gates layered on top via util/admin-network.js.
  program.lockAdmin = (program.adminAccess.mode === 'none');

  // The IP-based modes gate on req.ip. With trustProxy=true, req.ip is taken
  // from X-Forwarded-For, which a client can forge unless a TRUSTED reverse
  // proxy overwrites it. Warn the operator so a localhost/whitelist gate
  // isn't mistaken for airtight when it's actually trusting a spoofable header.
  if ((program.adminAccess.mode === 'localhost' || program.adminAccess.mode === 'whitelist') && program.trustProxy === true) {
    winston.warn(
      `[config] adminAccess.mode='${program.adminAccess.mode}' with trustProxy=true: the admin IP gate ` +
      `trusts X-Forwarded-For, which clients can spoof unless a trusted reverse proxy overwrites it. ` +
      `Ensure your proxy strips/sets X-Forwarded-For, or the gate can be bypassed.`
    );
  }

  // Persist a stable DLNA UUID so renderers recognise the server across reboots
  if (!program.dlna.uuid) {
    program.dlna.uuid = crypto.randomUUID();
    const rawConfig = await readJsonFile(configFileArg);
    if (!rawConfig.dlna) { rawConfig.dlna = {}; }
    rawConfig.dlna.uuid = program.dlna.uuid;
    await fs.writeFile(configFileArg, JSON.stringify(rawConfig, null, 2), 'utf8');
  }

  // Ensure the writable storage directories exist before anything opens them.
  // Nothing else creates them, so a fresh run with
  // default (or freshly-pointed) paths would fail when SQLite tries to open
  // <dbDirectory>/mstream.db in a directory that doesn't exist (SQLITE_CANTOPEN),
  // or when the logger/caches first write. mkdir recursive is idempotent, so
  // this is a no-op when Electron (or a prior run) already created them.
  for (const dir of [
    program.storage.dbDirectory,
    program.storage.albumArtDirectory,
    program.storage.logsDirectory,
    program.storage.waveformCacheDirectory,
    program.transcode.ffmpegDirectory,
  ]) {
    if (dir) { await fs.mkdir(dir, { recursive: true }); }
  }

  // The model cache is created best-effort, OUTSIDE the fatal loop above: a
  // server that can't write model weights must still boot and stream music
  // (the discovery pass degrades on its own). But surface the problem NOW,
  // at boot, with the key that fixes it — otherwise the first symptom is a
  // bare EACCES from the embedding worker, mid-pass, hours later.
  try {
    if (program.storage.modelCacheDirectory) {
      await fs.mkdir(program.storage.modelCacheDirectory, { recursive: true });
    }
  } catch (err) {
    winston.warn(
      `[config] storage.modelCacheDirectory '${program.storage.modelCacheDirectory}' is not creatable `
      + `(${err.code || err.message}). The discovery-embedding pass cannot download model weights until `
      + `it points at a writable path (on Docker, somewhere under your writable config mount, `
      + `e.g. '/config/model-cache').`);
  }

  // Persist a stable mDNS instance id so discovery clients can dedupe the
  // server across IP/interface changes and restarts. Same generate-and-persist
  // pattern as dlna.uuid above.
  if (!program.discovery.mdns.instanceId) {
    program.discovery.mdns.instanceId = crypto.randomUUID();
    const rawConfig = await readJsonFile(configFileArg);
    if (!rawConfig.discovery) { rawConfig.discovery = {}; }
    if (!rawConfig.discovery.mdns) { rawConfig.discovery.mdns = {}; }
    rawConfig.discovery.mdns.instanceId = program.discovery.mdns.instanceId;
    await fs.writeFile(configFileArg, JSON.stringify(rawConfig, null, 2), 'utf8');
  }
}

export function getDefaults() {
  const { value } = schema.validate({});
  return value;
}

export async function testValidation(validateThis) {
  await schema.validateAsync(validateThis, { allowUnknown: true });
}

let isHttps = false;
export function getIsHttps() {
  return isHttps;
}

export function setIsHttps(isIt) {
  isHttps = isIt;
}
