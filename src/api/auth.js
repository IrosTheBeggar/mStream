import jwt from 'jsonwebtoken';
import Joi from 'joi';
import winston from 'winston';
import * as auth from '../util/auth.js';
import * as config from '../state/config.js';
import * as db from '../db/manager.js';
import * as shared from '../api/shared.js';
import * as federationAuth from './federation-auth.js';
import * as federationGuest from '../state/federation-guest.js';
import * as multiroomGuest from './multiroom-guest.js';
import WebError from '../util/web-error.js';
import { quoteForLog, quoteNameForLog } from '../util/log-text.js';

export function setup(mstream) {
  // When admin API is locked, force all server-level write permissions off.
  // This prevents any write operations even in public mode (no users).
  if (config.program.lockAdmin === true) {
    config.program.noUpload = true;
    config.program.noMkdir = true;
    config.program.noFileModify = true;
  }

  mstream.post('/api/v1/auth/login', async (req, res) => {
    try {
      const schema = Joi.object({
        username: Joi.string().required(),
        password: Joi.string().required()
      }).required();   // a request with no JSON body has no req.body at all
      await schema.validateAsync(req.body);

      const user = db.getUserByUsername(req.body.username);
      if (!user) { throw new Error('user not found'); }

      await auth.authenticateUser(user.password, user.salt, req.body.password);

      const token = jwt.sign({ username: req.body.username }, config.program.secret);

      res.cookie('x-access-token', token, {
        maxAge: 157784630000, // 5 years in ms
        sameSite: 'Strict',
      });

      // Get user's library names for the response
      const libIds = db.getUserLibraryIds(user);
      const libraries = db.getAllLibraries().filter(l => libIds.includes(l.id));
      const vpaths = libraries.map(l => l.name);

      res.json({ vpaths, token });
    } catch (err) {
      // Failing a login takes no login, so the name and the reason are text
      // anybody can choose (Joi's message quotes the keys it was sent): both
      // are quoted for the log, and stay on this line.
      const name = typeof req.body?.username === 'string' ? quoteNameForLog(req.body.username) : '(none)';
      const refused = loginRefusal(err);
      if (refused !== null) {
        // A wrong name or password is the caller's doing: the reason, no stack.
        winston.warn(`Failed login attempt from ${req.ip}. Username: ${name} (${quoteForLog(refused)})`);
      } else {
        winston.error(`Login could not be checked for ${req.ip}. Username: ${name}`, { stack: err });
      }
      setTimeout(() => { res.status(401).json({ error: 'Login Failed' }); }, 800);
    }
  });

  mstream.use((req, res, next) => {
    // Handle federation keys FIRST — ordering is load-bearing. On a no-users
    // server the public-mode branch below hands EVERY request a full-access
    // user, so a federation request that reached it would silently escape its
    // library scoping. The key is a raw `fedk_…` credential (not a JWT), so
    // it rides its own header and never touches jwt.verify.
    const fedKey = req.headers['x-federation-key'];
    if (typeof fedKey === 'string' && fedKey.length > 0) {
      req.user = federationAuth.authenticateFederationKey(fedKey, req);
      return next();
    }

    // Federation GUEST tokens next — the same ordering reason. A guest is a
    // device of a key holder carrying a short-lived JWT this server signed
    // for the key (state/federation-guest.js); it rides the ordinary token
    // slots so clients need no special header. Routed by CLAIM (a plain
    // decode) so ordinary user tokens are still verified exactly once,
    // below; a token that claims to be a guest is verified for real in the
    // guest branch, and a bad one is a 401 there — never a fall-through to
    // public mode.
    const token = readToken(req);
    if (token && federationGuest.looksLikeGuestToken(token)) {
      req.token = token;
      req.user = federationAuth.authenticateGuestToken(token, req);
      return next();
    }

    // Handle No Users (public access mode)
    if (db.getAllUsers().length === 0) {
      req.user = buildPublicModeUser();
      return next();
    }

    if (!token) { throw new WebError('Authentication Error', 401); }
    req.token = token;

    const decoded = verifyToken(token, req);

    // A guest of a multiroom group (api/multiroom-guest.js). Its token names
    // an invite and no account, and is judged as a guest's or not at all:
    // asked BEFORE anything below could take it for a login, and whatever
    // else it carries. What a guest may ask for is decided in there too.
    if (multiroomGuest.claimsInvite(decoded)) {
      req.user = multiroomGuest.authenticate(decoded, req);
      return next();
    }

    // A token of the Jukebox this server used to have: { username, jukebox }.
    // One was handed to whoever opened a session's remote page, and it names
    // an account, so the line below would take it for that account's login.
    // It was never one, and the sessions it was good for are gone: refused,
    // whatever else it carries. (They were signed with no end date, so this
    // stays for as long as the server's secret does.)
    if (decoded.jukebox !== undefined) {
      winston.debug(`Rejected a token of the removed Jukebox from ${req.ip} on ${req.path}`);
      throw new WebError('Authentication Error', 401);
    }

    req.user = buildRealUser(decoded);

    // Handle Shared Tokens
    if (decoded.shareToken && decoded.shareToken === true) {
      const playlistItem = shared.lookupPlaylist(decoded.playlistId);

      const refused = shareRefusal(req, playlistItem.playlist);
      if (refused !== null) {
        // The reason and where it came from; never the token or the share's
        // id, which is all it takes to fetch the token.
        winston.warn(`Refused a share link's ${req.method} ${req.path} from ${req.ip}: ${refused}`);
        throw new WebError('Authentication Error', 401);
      }

      req.sharedPlaylistId = decoded.playlistId;
    }

    next();
  });
}

// Why a login was turned down, when that is the caller's doing: a body the
// schema refuses, a name that is no account's, a wrong password (the string
// util/auth.js rejects with). Null for anything else, which is a failure of
// the server's own and is logged as one.
function loginRefusal(err) {
  if (err instanceof Joi.ValidationError) { return err.message; }
  if (err instanceof Error) { return err.message === 'user not found' ? err.message : null; }
  return typeof err === 'string' && err.startsWith('Authentication Error') ? err : null;
}

// What a share link's token may ask for, given the playlist it was made for:
// null, or why not. The request runs as the account that shared (the user
// is built above), so everything let through here is read with that
// account's eyes, and a share is meant to open one playlist.
//   - the playlist's files under /media/, by the path as the playlist has it;
//   - the metadata of one of those files. The shared page asks for each
//     entry by the string the playlist holds, so that string is what is
//     compared. Without this the route answered for any file the account
//     can see, with the account's own rating of it;
//   - the playlist as a download: the route takes the files from the share
//     itself (api/download.js);
//   - cover art by file name. A name is the hash of the image, learned from
//     a track's metadata, so it is not something to guess or list.
function shareRefusal(req, playlist) {
  if (req.path === '/api/v1/download/shared' || req.path.startsWith('/album-art/')) { return null; }
  if (req.path === '/api/v1/db/metadata') {
    const filepath = req.body?.filepath;
    if (typeof filepath !== 'string') { return 'metadata with no file named'; }
    return playlist.includes(filepath) ? null : `the metadata of a file that is not in its playlist (${quoteNameForLog(filepath)})`;
  }
  // decodeURIComponent throws for an escape that does not decode: the
  // terminal handler answers that with 400, as it does for any such address.
  return playlist.includes(decodeURIComponent(req.path).slice(7)) ? null : 'not one of its playlist\'s files';
}

// The token slots, in precedence order.
function readToken(req) {
  return req.body?.token || req.query?.token || req.headers?.['x-access-token'] || req.cookies?.['x-access-token'];
}

// ── User builders ───────────────────────────────────────────────────────────
// Shared by the wall above and resolveOptionalUser below — ONE source of
// truth for what each credential kind resolves to. Behavior here is the
// wall's original inline logic, moved verbatim.

// The public-access-mode user (no real users in the DB).
function buildPublicModeUser() {
  const allLibs = db.getAllLibraries();
  const adminLocked = config.program.lockAdmin === true;
  // Spread the sentinel's actual users-table row first so per-user
  // columns (lastfm_user, lastfm_password, …) are present on req.user
  // exactly the way they are for real-user requests. Endpoints that
  // read those columns off req.user (scrobbler.js /lastfm/status and
  // the scrobble routes) then work
  // in public mode without per-endpoint DB lookups. Permission
  // flags below override whatever the sentinel row stored — the
  // sentinel's own allow_* defaults are 0 (see ensureAnonymousUser),
  // and we want them driven by adminLocked instead.
  const sentinel = db.getAnonymousUser() || {};
  return {
    ...sentinel,
    vpaths: allLibs.map(l => l.name),
    username: PUBLIC_MODE_USERNAME,
    admin: !adminLocked,
    // Pin to the always-present anonymous sentinel row in the
    // users table. Per-user tables (user_metadata, playlists,
    // shared_playlists, …) all FK on users(id) NOT NULL, so a null id
    // here meant every write endpoint crashed in public mode.
    // The sentinel is filtered out of getAllUsers() so the
    // empty-check still means "no real users".
    id: db.getAnonymousUserId(),
    allow_upload: adminLocked ? 0 : 1,
    allow_mkdir: adminLocked ? 0 : 1,
    allow_file_modify: adminLocked ? 0 : 1,
    // Mirrors the other permission flags: when the admin API is
    // locked, the single implicit user is demoted and loses the
    // write permissions AND this one. (It was Server Audio's. Server
    // Audio is gone and nothing asks for the flag today; it is kept
    // for the shared speakers that are to come: api/admin.js.) When
    // unlocked, they're effectively admin, so a gate on it is bypassed
    // anyway — the value here only matters in the locked case.
    allow_server_audio: adminLocked ? 0 : 1
  };
}

// jwt.verify throws on a token we can't trust (malformed, bad signature,
// expired). That's a 401, not an unhandled error that falls through to a
// generic 500. Log the cause — an invalid token at the auth wall is a
// probing signal.
function verifyToken(token, req) {
  try {
    return jwt.verify(token, config.program.secret);
  } catch (err) {
    // A guest's token whose own time is up is an invite that has ended, and
    // that is no news: a guest's page left open overnight asks once more and
    // is told, in the words it is told every other way an invite ends. (The
    // library says "expired" only of a token whose signature it has checked,
    // so what the token claims to be can be read.)
    if (err?.name === 'TokenExpiredError' && multiroomGuest.claimsInvite(jwt.decode(token))) {
      winston.debug(`Rejected a guest's token whose time is up, from ${req.ip} on ${req.path}`);
      throw new WebError(multiroomGuest.ENDED, 401);
    }
    // Not the message as it comes. For a payload that is not JSON it is the
    // JSON parser's own, which quotes the sender's text back, line breaks and
    // all: quoted for the log, it stays on this line.
    winston.warn(`Rejected invalid token from ${req.ip} on ${req.path}: ${quoteForLog(err.message)}`);
    throw new WebError('Authentication Error', 401);
  }
}

// A real user token → user object with vpaths.
function buildRealUser(decoded) {
  if (!decoded.username) {
    throw new WebError('Authentication Error', 401);
  }
  const user = db.getUserByUsername(decoded.username);
  if (!user) {
    throw new WebError('Authentication Error', 401);
  }
  return withLibraries(user);
}

// A users-table row as the routes see an account: its libraries by name, and
// whether it is an admin.
function withLibraries(user) {
  const libIds = db.getUserLibraryIds(user);
  const libraries = db.getAllLibraries().filter(l => libIds.includes(l.id));
  return {
    ...user,
    vpaths: libraries.map(l => l.name),
    admin: user.is_admin === 1
  };
}

// The name requests carry while the server has no accounts.
export const PUBLIC_MODE_USERNAME = 'mstream-user';

// The account a name stands for, exactly as the wall above builds it for
// that account's own token. For work the server does on an account's behalf
// when there is no request of that account's to read it from: multiroom
// counts a play for whoever queued the track, who may have logged off long
// before the track ends (src/state/multiroom-plays.js). Null when there is
// no such account. While the server has no accounts, the one name requests
// carry then stands for everybody, as it does at the wall.
export function accountNamed(username) {
  if (typeof username !== 'string' || username === '') { return null; }
  if (db.getAllUsers().length === 0) {
    return username === PUBLIC_MODE_USERNAME ? buildPublicModeUser() : null;
  }
  const user = db.getUserByUsername(username);
  return user ? withLibraries(user) : null;
}

// NOTE (history, do not repeat): #932 briefly exported an optional-auth
// resolver here so GET /api/ could serve an anonymous public layer from
// before the wall. That broke third-party clients, which probe /api/
// tokenless and read the 401 as "this server requires login". The
// endpoint lives behind the wall again; if some future route genuinely
// needs optional auth, it must not be one that clients auth-probe.
