import jwt from 'jsonwebtoken';
import Joi from 'joi';
import winston from 'winston';
import * as auth from '../util/auth.js';
import * as config from '../state/config.js';
import * as db from '../db/manager.js';
import * as shared from '../api/shared.js';
import { isActiveJukeboxToken } from '../api/remote.js';
import * as federationAuth from './federation-auth.js';
import * as federationGuest from '../state/federation-guest.js';
import * as multiroomGuest from './multiroom-guest.js';
import WebError from '../util/web-error.js';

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
      });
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
      winston.warn(`Failed login attempt from ${req.ip}. Username: ${req.body.username}`, { stack: err });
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

    // Handle jukebox tokens
    if (decoded.jukebox === true && decoded.username) {
      req.user = buildGuestUser(decoded, token);
      return next();
    }

    req.user = buildRealUser(decoded);

    // Handle Shared Tokens
    if (decoded.shareToken && decoded.shareToken === true) {
      const playlistItem = shared.lookupPlaylist(decoded.playlistId);

      if (
        req.path !== '/api/v1/download/shared' &&
        req.path !== '/api/v1/db/metadata' &&
        req.path.substring(0, 11) !== '/album-art/' &&
        playlistItem.playlist.indexOf(decodeURIComponent(req.path).slice(7)) === -1
      ) {
        throw new WebError('Authentication Error', 401);
      }

      req.sharedPlaylistId = decoded.playlistId;
    }

    next();
  });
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
    // write permissions AND server-audio access. When unlocked,
    // they're effectively admin, so the gate is bypassed anyway —
    // the value here only matters in the locked case.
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
    winston.warn(`Rejected invalid token from ${req.ip} on ${req.path}: ${err.message}`);
    throw new WebError('Authentication Error', 401);
  }
}

// A jukebox session's restricted user: real user's libraries, no writes,
// never admin. Verifies the token belongs to an ACTIVE jukebox session.
// `guest: true` marks it for the routes that act on the account itself
// (the Discover plug-ins, whose jobs write files and whose removals delete
// them) — those refuse a remote-control guest outright, whatever the
// owner's own rights are. (A guest of a multiroom group carries the same
// mark, with the invite it came by: api/multiroom-guest.js. This one has no
// invite, and the multiroom routes take it for no guest of theirs.)
function buildGuestUser(decoded, token) {
  if (!isActiveJukeboxToken(token)) {
    throw new WebError('Jukebox session expired', 401);
  }
  const user = db.getUserByUsername(decoded.username);
  if (!user) { throw new WebError('Authentication Error', 401); }
  const libIds = db.getUserLibraryIds(user);
  const libraries = db.getAllLibraries().filter(l => libIds.includes(l.id));
  return {
    ...user,
    vpaths: libraries.map(l => l.name),
    admin: false,
    guest: true,
    allow_upload: 0,
    allow_mkdir: 0,
    allow_file_modify: 0,
    allow_server_audio: 0,
    allow_discovery_jobs: 0
  };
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
