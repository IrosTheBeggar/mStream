# JSON config

By default, mStream generates a config at `save/conf/default.json` when run
from source or npm. The standalone binary bundles instead keep it in your user
data directory (`%LOCALAPPDATA%\mStream`, `~/Library/Application Support/mStream`,
or `~/.local/share/mstream` — see [install.md](install.md)), and generate it
with Quick Connect enabled unless launched with `--quick-connect-off-by-default`.
You can set the config file explicitly with the `-j` flag.

```
mstream -j /path/to/config.json
```

# Example Config

All config params have default values. A newly generated config will be empty json object:

```
{ }
```

A heavily edited config would look like:

```json
{
  "port": 3030,
  "webAppDirectory": "public",
  "secret": "b6j7j5e6u5g36ubn536uyn536unm5m67u5365vby435y54ymn",
  "writeLogs": true,
  "noUpload": false,
  "scanOptions": {
    "skipImg": true,
    "scanInterval": 1.5,
    "pause": 50,
    "saveInterval": 500,
    "bootScanDelay": 15
  },
  "storage": {
    "albumArtDirectory": "/media/album-art",
    "dbDirectory": "/media/db",
    "logsDirectory": "/media/logs"
  },
  "folders": {
    "rock": { "root": "/media/music/rock"},
    "blues": { "root": "/media/music/blues"}
  },
  "users": {
    "paul": {
      "password": "bKD6We4x40qcA2sDqVV0EHz1yiu5XDhnFlL6+JRrvMw=",
      "salt": "PMsisJwG3F3m7atHtny40Q==",
      "vpaths": ["blues", "rock"]
    },
    "james": {
     "password": "qBg8vlOcqrhFpgVDd/2jVHgHamvb6xspjhxrpl5m3Is=",
      "salt": "6cm1jPJ1Xl/ocLbaNijpJg==",
      "vpaths": "rock",
      "lastfm-user": "username",
      "lastfm-password": "password"
    }
  },
  "transcode": {
    "ffmpegDirectory": "/path/to/ffmpeg-dir",
    "defaultCodec": "opus",
    "defaultBitrate": "128k",
    "autoUpdate": true,
    "bulkConcurrency": 2
  },
  "updates": {
    "check": true,
    "mode": "stage"
  },
  "ssl": {
    "key": "/path/to/key.pem",
    "cert": "/path/to/cert.pem"
  }
}
```

## Port

Defaults to 3000 if not set

## Address

The address the web server listens on. Defaults to `::`, every interface
(IPv4 too, on a dual-stack host). Set one IP to listen on that interface
alone: `127.0.0.1` behind a reverse proxy on the same machine, or a LAN
address.

```json
  "address": "192.168.1.20"
```

Quick Connect and federation do not depend on it: they reach the web server
through a listener of their own on `127.0.0.1` (a random port, plain HTTP;
the iroh connection around it is end-to-end encrypted), whatever `address`
and `ssl` are set to. mStream opens that listener the first time either
feature starts and keeps it until it exits. Programs on this machine can
reach the web server there too, as they can at the default address, and an
`adminAccess.mode` of `localhost` treats them as local.

## Folders

Folders are set by key value pairs.  The key is used later to give access to folders on a per user basis.  (more info in the users section)

```json
  "folders": {
    "blues": { "root": "/media/music/blues" },
    "rock": { "root": "/media/music/rock"},
    "nas": { "root": "/media/music/nas-mirror", "followSymlinks": true }
  }
```

Each folder accepts optional keys: `type` (`music` or `audio-books`, default `music`) and `followSymlinks` (default `false`). `followSymlinks` is applied when the library is created, so its very first scan follows symlinks inside the folder — flipping it later from the admin Directories page requires a rescan to pick up linked content.

If this is not set, the cwd will be used

## Users

If there is no users object, the login system will not be enabled and anyone will be abe to access the server.  All folders will be accessible

A basic user example.

Note that the hashed password and salt can be generated automatically by creating a new user via the admin ui.

```json
{
  "folders": {
    "media": {"root":"/media/music"}
  },
  "users": {
    "paul": {
      "password": "bKD6We4x40qcA2sDqVV0EHz1yiu5XDhnFlL6+JRrvMw=",
      "salt": "PMsisJwG3F3m7atHtny40Q==",
      "vpaths": "media"
    }
  }
}
```

A user with multiple folders

```json
{
  "folders": {
    "music": { "root":"/media/music" },
    "audiobooks": { "root":"/media/books/audio" }
  },
  "users": {
    "paul": {
      "password":"p@ssword",
      "vpaths": ["music", "audiobooks"]
    }
  }
}
```

Multiple users with multiple directories

```json
{
  "folders": {
    "jake-music": {"root":"/media/jake/music"},
    "finn-music": {"root":"/media/finn/music"},
    "audiobooks": {"root":"/media/books/audio"}
  },
  "users": {
    "jake": {
      "password":"p@ssword",
      "vpaths": ["jake-music", "audiobooks"]
    },
    "finn": {
      "password":"p@ssword",
      "vpaths": ["finn-music", "audiobooks"]
    }
  }
}
```

## Transcoding

Transcoding is always available (ffmpeg is downloaded automatically on first
boot) and is configured with the following

```json
  "transcode": {
    "ffmpegDirectory": "/path/to/ffmpeg-dir",
    "defaultCodec": "opus",
    "defaultBitrate": "128k",
    "autoUpdate": true,
    "bulkConcurrency": 2
  },
```

The `defaultCodec` accepts the values `aac`, `mp3`, `opus`.

The `defaultBitrate` accepts the values, `192k` `128k`, `96k`, `64k`. (A
client may still ask for `256k` or `320k` MP3 per request; the default
applies to every codec, so it stays within what they all take.)

`ffmpegDirectory` is where mStream downloads and manages its ffmpeg/ffprobe
binaries (weekly auto-update; set `autoUpdate` to `false` to pin the current
build). If you place your own binaries in a custom `ffmpegDirectory`, mStream
uses them as-is and never auto-updates them. It never deletes or downloads over
them either. If they are older than ffmpeg 6, or will not run, mStream logs a
warning, leaves them in place, and downloads its own build into its default
location (`bin/ffmpeg` under the data directory) instead. Debian 12's
`/usr/bin`, which holds ffmpeg 5, is the usual case. To have mStream manage
the directory you configured, empty it.

The default location also takes the download when the configured directory
holds no ffmpeg and mStream cannot write to it. The boot log names both
directories either way. It stands in, too, for a configured directory that
cannot be created at boot (a drive that is not mounted, say): mStream logs a
warning and starts anyway.

When a download into an empty configured directory fails (an offline host,
say), mStream does not try a second download in its default location, but it
does use a working ffmpeg already there.

`ffmpegDirectory` can also be changed from the admin panel's Transcode page
(`POST /api/v1/admin/transcode/ffmpeg-directory`). The change is saved here and
takes effect at once, without a restart: mStream looks for ffmpeg in the new
directory, or downloads its own build into it when it holds none, and the
Transcode page shows the binary in use once that settles. The directory it
leaves is not emptied. Choosing the default location removes
`ffmpegDirectory` from this file, so the default keeps following the data
directory.

`bulkConcurrency` (default `2`, 1-64) is how many transcodes flagged as bulk
work (`?bulk=1`: one file of a long job, such as a library converted onto a
portable player's card) run at once, server-wide. More wait in a queue, and
bulk output never fills the transcode cache. Listeners' streams are never
counted against it or held back by it.

Note: older configs may contain `"enabled": true` here — that key is ignored;
transcoding no longer has an on/off switch.

## Updates

Controls the daily release-update check and what happens when one is found
(see the "Automatic updates" section of `install.md` for the full story):

```json
  "updates": {
    "check": true,
    "mode": "stage",
    "skipVersion": ""
  },
```

* `check`: (boolean, default `true`) poll the release feed once a day. Set
  `false` to never phone home — the admin panel's "check now" still works.
* `mode`: `"notify"` (report only), `"stage"` (default — download in the
  background; applying takes a restart or a click), or `"auto"` (also
  restart into the update when the server is idle; headless installs need a
  process supervisor that restarts mStream after it exits).
* `skipVersion`: hold one version back — never download or restart into it.
  Set it (from the admin panel's skip link, or by hand) after rolling back a
  bad release, or the next daily check would silently re-stage it. Clear
  with `""`; a newer release supersedes it naturally.

All of these are editable live from the admin panel's About page — no reboot needed.

## Secret

Sets the secret key used for the login system.  If this is not set, mStream will generate a different secret key on each boot and all previous login sessions will be voided

## Scan Options

* `skipImg`: (boolean) whether to skip scanning for album art.  Speeds up the scan time and saves disk space
* `bootScanDelay`: delay between server boot and first file scan (in seconds)
* `scanInterval`: The interval which controls how often file system will be scanned for changes (in hours). Set to 0 if you want to disable scanning
* `saveInterval`: interval which to refresh the DB on scan.  Defaults to 250.  Can be set to a higher number for large collections to avoid hogging the CPU thread
* `pause` (in milliseconds): During the scan, there is an optional pause that is aded between file parsing.   This can prevent mStream from hogging system resources during the initial scan

```json
{
  "scanOptions":{
    "skipImg": true,
    "scanInterval": 1.5,
    "pause": 50,
    "saveInterval": 500,
    "bootScanDelay": 15
  }
}
```

## SSL

mStream comes with SSL support built in.  Just add your key and cert and the server will take care of the rest

```json
  "ssl": {
    "key": "/path/to/key.pem",
    "cert": "/path/to/cert.pem"
  }
```

Quick Connect and federation keep working with SSL on (see [Address](#address)).

## Disable Uploading

```
  "noUpload": true
```

## LastFM Scrobbling

Each user can have their own lastFM credentials

```json
{
  "folders": {
    "jake-music": "/media/jake/music",
    "finn-music": "/media/finn/music",
    "audiobooks": "/media/books/audio"
  },
  "users": {
    "jake": {
      "password":"p@ssword",
      "vpaths": ["jake-music", "audiobooks"],
      "lastfm-user": "username",
      "lastfm-password": "password"
    },
    "finn": {
      "password":"p@ssword",
      "vpaths": ["finn-music", "audiobooks"],
      "lastfm-user": "username2",
      "lastfm-password": "password2"
    }
  }
}
```

## Listening Stats

How a play is counted, and how far back one may be reported. Clients (the
mobile app, the web player) send complete plays to `POST /api/v1/stats/plays`
after they happen; the server judges each one against these settings, stores
the verdict with the play, and only counted plays move a track's play count.
For a user who linked a Last.fm account (admin panel → Users → Last.fm), each
counted play is also scrobbled to Last.fm with the play's own start time —
Last.fm takes nothing older than 14 days or shorter than 30 seconds.

```json
  "stats": {
    "playThresholdMs": 30000,
    "playThresholdFraction": 0.5,
    "retentionMonths": 24
  }
```

- `playThresholdMs` — listening at least this long counts as a play (default 30 s).
- `playThresholdFraction` — or at least this fraction of the track, when its length is known (default half). `0` disables the fraction rule.
- `retentionMonths` — plays that started earlier than this many months ago are refused as `bad-time`, and a daily sweep prunes stored plays older than that (their totals survive in the per-track counters and the hourly rollup). `0` keeps everything and accepts anything since 2000.

## Storage

mStream will write, logs, DB files, and album art to the filesystem.  By default these will be written in the mStream project folder tothe `save` and `image-cache` folders.  Use the `storage` object to choose where to save these files

The `albumArtDirectory` will be publicly available

```json
{
  "storage": {
    "albumArtDirectory": "/media/album-art",
    "dbDirectory": "/media/db",
    "logsDirectory": "/media/logs"
  }
}
```

The database in `dbDirectory` is shared by several mStream processes (the server, the scanner and the background workers), so its filesystem has to keep their file locks apart. Local disks and Docker named volumes do. On Linux, including inside Docker containers, mStream checks any other filesystem at boot. Where a lock taken by one process can be invisible to another, as on Docker Desktop bind mounts from macOS, it switches SQLite from WAL to the slower DELETE journal and logs why. Native macOS and Windows installs aren't checked. For full speed, keep `dbDirectory` on a local disk or a Docker named volume.

`db.journalMode` skips that check: `"WAL"` or `"DELETE"` (default `"auto"`).

```json
{
  "db": {
    "journalMode": "DELETE"
  }
}
```

## Logs

set `writeLogs` to `true` to enable writing logs to the filesystem

```
  "writeLogs": true,
```

## UI

Folder that contains the frontend for mStream.  Defaults to `public` if not set

If you point this at a frontend of your own, keep its file and folder names to
letters, digits, `-`, `_`, `.` and `@`. A caller that `adminAccess` keeps out
of the admin panel is served this folder only for paths written with those
characters.

## Supported Files

```json
{
  "supportedAudioFiles": {
    "mp3": true,
    "m3u": false,
  }
}
```

The object key is the file extension and the value is true/false.

If true, the file will be scanned and saved the db as an audio file. If false, the file will not be scanned but still be viewable in the file explorer

## Trust Proxy

Set `trustProxy` to `true` to get correct client IPs in logs when behind a reverse proxy. This defaults to `false`.  It should be `false` on directly exposed instances to prevent trivial spoofing.

```
  "trustProxy": true,
```
