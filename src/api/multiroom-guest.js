// A guest of a multiroom group (docs/multiroom-plan.md, section 5.2): what
// somebody holds who was given an invite link, and has no account here.
//
//   GET  /remote/<code>                      the guest's page (webapp/remote/group.html)
//   POST /api/v1/multiroom/guest/redeem      { code } → { token, group, expiresAt }
//
// Both are in front of the login wall: a guest has no login to show. The
// page is the same for every code and says nothing about any of them. The
// redeem is the one place that says whether a code is an invite's.
//
// THE TOKEN names the invite and no account: { multiroomGuest: true, invite }.
// That it names no account is the point. Every kind of token this server
// hands out is signed with the one secret, and a login is known by the
// `username` it carries. This one carries none: wherever it is not known for
// what it is, it is a token that names nobody, and gets what nobody gets.
// (The speakers' socket refuses it by name.) Where it IS known (the wall,
// below) it is judged as a guest's and never as anything else.
//
// WHAT A GUEST IS, to the routes behind the wall (authenticate(), below):
// the libraries of the account that invited it, nothing that writes, never
// an admin; no row in the users table (`id: null`), so nothing of that
// account's own shows up in what a guest is shown (its ratings, its plays).
// It carries the account's name, because a track a guest queues is that
// account's play (plan, decision 12), and `guest: true` with the invite it
// came by: the multiroom routes read that, and let a guest do a guest's part
// in that one group (src/api/multiroom-control.js).
//
// WHAT A GUEST MAY ASK FOR is a list, and everything that is not on it is
// refused here, at the wall, before any route sees the request: looking
// through the libraries the way the guest's page does, a cover, and the
// multiroom API. Not a track's audio, not a download, not a playlist, not a
// setting. A route that is added later is closed to guests until somebody
// puts it on the list. (Federation keys are held to a list of their own in
// the same way: src/api/federation-auth.js.)
//
// On a server with no accounts the wall hands every request the one account
// it makes up, before it looks at any token. A guest's token is not looked at
// there either: everyone can do everything on such a server, guests included.

import path from 'node:path';
import fsPromises from 'node:fs/promises';
import jwt from 'jsonwebtoken';
import winston from 'winston';
import * as config from '../state/config.js';
import * as db from '../db/manager.js';
import WebError from '../util/web-error.js';
import { invites, isInviteCode } from '../state/multiroom-invites.js';

export const REDEEM_PATH = '/api/v1/multiroom/guest/redeem';
// What a guest is told when its invite is no more. One sentence for a code
// that never was one, an invite that was ended and one whose time is up.
export const ENDED = 'This invite has ended';

// ── what a guest may ask for ────────────────────────────────────────────────

// "METHOD path", exactly as the guest's page asks (webapp/remote/group.js).
// Each of these reads the libraries of the caller and nothing else.
const ALLOWED_EXACT = new Set([
  'POST /api/v1/file-explorer',
  'POST /api/v1/db/artists',
  'POST /api/v1/db/artists-albums',
  'POST /api/v1/db/albums',
  'POST /api/v1/db/album-songs',
  'POST /api/v1/db/search',
]);
// A cover: one file name, and nothing after it.
const ALBUM_ART = /^\/album-art\/[^/\\]+$/;
// The multiroom API: which of its routes a guest may call is said where each
// is mounted (src/api/multiroom-control.js). Only words and ids are ever in
// its paths, one to a part, and no part is empty.
const MULTIROOM = /^\/api\/v1\/multiroom(?:\/[A-Za-z0-9_-]+)+$/;

/**
 * May a guest make this request at all? Compared with the path as it was
 * sent: the router takes `/API/V1/…` and a trailing slash for the same
 * route, and this does not, so nothing is let through under another spelling.
 */
export function isGuestRouteAllowed(method, urlPath) {
  if (typeof method !== 'string' || typeof urlPath !== 'string') { return false; }
  if (urlPath.split('/').some((segment) => segment === '.' || segment === '..')) { return false; }
  if (ALLOWED_EXACT.has(`${method} ${urlPath}`)) { return true; }
  if (method === 'GET' && ALBUM_ART.test(urlPath)) { return true; }
  return MULTIROOM.test(urlPath);
}

// ── the token ───────────────────────────────────────────────────────────────

const defaultDeps = {
  enabled: () => config.program?.multiroom?.enabled === true,
  secret: () => config.program.secret,
  invites,
  hasUsers: () => db.getAllUsers().length > 0,
  findUser: (username) => db.getUserByUsername(username),
  librariesOf: (user) => {
    const ids = db.getUserLibraryIds(user);
    return db.getAllLibraries().filter((library) => ids.includes(library.id));
  },
  now: () => Date.now(),
  readPage: () => fsPromises.readFile(path.join(config.program.webAppDirectory, 'remote', 'group.html'), 'utf-8'),
};

/**
 * Does this verified token say it is a guest's? Asked of every token at the
 * wall, before the wall takes it for anything else: a token that carries
 * either of a guest's two claims is a guest's or it is nothing.
 */
export function claimsInvite(decoded) {
  return decoded !== null && typeof decoded === 'object' && (decoded.multiroomGuest !== undefined || decoded.invite !== undefined);
}

/**
 * A token for this invite. What ends it is the invite: the wall looks the
 * invite up on every request. Its own time is a second line behind that one,
 * and is up a moment AFTER the invite's (a token's time is counted in whole
 * seconds from the second it was made in: without the one more, it could be
 * up a second before the invite it is for).
 */
export function mintGuestToken(invite, { secret = defaultDeps.secret(), now = Date.now() } = {}) {
  const seconds = Math.max(1, Math.ceil((invite.expiresAt - now) / 1000)) + 1;
  return jwt.sign({ multiroomGuest: true, invite: invite.id }, secret, { expiresIn: seconds });
}

/**
 * The account an invite was made by, if it is still that account: the same
 * row, not only the same name. An account that was removed and made again
 * under its old name is another account, with other libraries, and has
 * invited nobody. Null when it is not (and with no accounts at all, where
 * the wall does not ask).
 */
function hostOf(invite, deps) {
  if (!deps.hasUsers()) { return null; }
  const user = deps.findUser(invite.owner);
  return user && user.id === invite.ownerId ? user : null;
}

/** Multiroom has been switched off: its guests are out, and switching it on again does not let them back in. */
function switchedOff(deps) {
  const ended = deps.invites.endAll();
  if (ended > 0) { winston.info(`[multiroom] ${ended} invite(s) ended: multiroom is switched off`); }
}

/**
 * The user a guest's token stands for (see the top of this file), for the
 * wall. `decoded` has been verified: this server signed it and its time is
 * not up. Throws a 401 for an invite that is no more, and a 403 for a
 * request a guest may not make.
 */
export function authenticate(decoded, req, overrides = {}) {
  const deps = { ...defaultDeps, ...overrides };
  const from = `from ${req.ip} on ${JSON.stringify(String(req.path).slice(0, 200))}`;
  if (!deps.enabled()) { switchedOff(deps); }
  const invite = decoded.multiroomGuest === true && typeof decoded.invite === 'string' && deps.enabled() ? deps.invites.byId(decoded.invite) : null;
  if (invite === null) {
    // No news: a page that was left open over the end of its invite asks once more, and is told.
    winston.debug(`[multiroom] a guest's token for an invite that is no more, ${from}`);
    throw new WebError(ENDED, 401);
  }
  const owner = hostOf(invite, deps);
  if (owner === null) {
    // The account that invited is gone, or is another account by now (or
    // every account is gone: this is not reached then, the wall has let the
    // request in as everybody). Its invite goes with it.
    deps.invites.end(invite.group);
    winston.info(`[multiroom] an invite was ended: the account that made it is no more (${JSON.stringify(invite.owner)})`);
    throw new WebError(ENDED, 401);
  }
  if (!isGuestRouteAllowed(req.method, req.path)) {
    // Somebody is trying what the guest's page never asks for.
    winston.warn(`[multiroom] a guest of ${JSON.stringify(invite.owner)} was refused ${String(req.method).replace(/[^A-Za-z]/g, '').slice(0, 16)}, ${from}`);
    throw new WebError('Forbidden', 403);
  }
  const libraries = deps.librariesOf(owner);
  return {
    id: null,
    username: owner.username,
    guest: true,
    invite: { id: invite.id, group: invite.group },
    admin: false,
    vpaths: libraries.map((library) => library.name),
    // (With no row of its own, which libraries it may read is said here: src/db/manager.js getUserLibraryIds.)
    libraryIds: libraries.map((library) => library.id),
    allow_upload: 0,
    allow_mkdir: 0,
    allow_file_modify: 0,
    allow_server_audio: 0,
    allow_discovery_jobs: 0,
  };
}

// ── in front of the wall ────────────────────────────────────────────────────

/**
 * The two routes a guest reaches with no token. /remote/<code> is this page's
 * address and nothing else's: what gets here and is not shaped like an
 * invite's code names no page, and is answered 404, in front of the wall.
 * (The files the page is drawn from are in the web app's folder of that name,
 * and are served before this route is asked: src/server.js. The remote of the
 * Jukebox this server used to have lived at the same address, with codes of
 * 8 characters; an invite's has 12.)
 */
export function setupBeforeAuth(mstream, overrides = {}) {
  const deps = { ...defaultDeps, ...overrides };

  mstream.get('/remote/:code', async (req, res) => {
    // A code is lower case. One that was typed, or put through a keyboard
    // that begins a word with a capital, is the same code: it is sent to its
    // own address, and not answered with an error.
    const code = typeof req.params.code === 'string' && isInviteCode(req.params.code.toLowerCase()) ? req.params.code.toLowerCase() : null;
    if (code === null) { throw new WebError('Not Found', 404); }
    // The page names its scripts and styles relative to where it is. Under
    // another spelling of this address (`/remote/<code>/`, `/REMOTE/<code>`,
    // which the router takes for the same) they would not be found.
    if (req.path !== `/remote/${code}`) { return res.redirect(302, `${req.path.endsWith('/') ? '../' : ''}../remote/${code}`); }
    let page;
    try {
      page = await deps.readPage();
    } catch (err) {
      winston.warn(`[multiroom] the guest's page could not be read: ${err.message}`);
      throw new WebError('Failed to serve the remote page', 500);
    }
    // The address holds the code: it is not to ride along to wherever the page asks for something, nor to be kept.
    res.set('Referrer-Policy', 'no-referrer');
    res.set('Cache-Control', 'no-store');
    return res.type('html').send(page);
  });

  mstream.post(REDEEM_PATH, (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!deps.enabled()) {
      switchedOff(deps);
      throw new WebError('Multiroom is not enabled on this server', 403);
    }
    const code = req.body !== null && typeof req.body === 'object' ? req.body.code : undefined;
    let invite = isInviteCode(code) ? deps.invites.byCode(code) : null;
    if (invite !== null && deps.hasUsers() && hostOf(invite, deps) === null) {
      deps.invites.end(invite.group);
      winston.info(`[multiroom] an invite was ended: the account that made it is no more (${JSON.stringify(invite.owner)})`);
      invite = null;
    }
    if (invite === null) {
      // The server's own line for a refused request says this one was (src/server.js): that is the
      // line whoever watches for guessing reads. Nothing is added to it here, and never the code
      // itself: one that is nearly right is nearly a secret.
      winston.debug(`[multiroom] a guest code that is not one, or no longer one, was tried from ${req.ip}`);
      throw new WebError(ENDED, 404);
    }
    // Who let whom in is worth a line: whoever runs the server has no other way to know that a link is in use.
    winston.info(`[multiroom] a guest came in by an invite of ${JSON.stringify(invite.owner)}, from ${req.ip}`);
    res.json({ token: mintGuestToken(invite, { secret: deps.secret(), now: deps.now() }), group: invite.group, expiresAt: invite.expiresAt });
  });
}
