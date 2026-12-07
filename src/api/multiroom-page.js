// The page a group is played from (docs/multiroom-plan.md, section 5.1):
//
//   GET /group             the account's own default group
//   GET /group?id=<gid>    one of its groups (any group, for an admin)
//
// It is the web app's own index.html with the browser's player swapped for
// the group player (webapp/assets/js/mstream.group-player.js). That one has
// the same interface, so every "play" and "add to queue" button of the web
// app acts on the group; and it plays nothing itself: the server owns the
// queue, and the page only asks.
//
// WHY THE GROUP IS IN THE QUERY and not in the path (/group/<gid>, as the
// plan first had it): index.html names its scripts, styles and pictures by
// relative address, so that the web app works wherever it is mounted. From
// /group they are found where they are from /. From /group/<gid> every one
// of them would be looked for under /group/.
//
// What this route checks is who is asking, and that what it puts into the
// page is a group id and nothing else. Whether the group is there, and
// whether it is this account's, is the API's to say when the page asks for
// its state: the page shows that. Nothing here starts the engine.

import path from 'node:path';
import fsPromises from 'node:fs/promises';
import jwt from 'jsonwebtoken';
import winston from 'winston';
import * as config from '../state/config.js';
import * as dbManager from '../db/manager.js';
import WebError from '../util/web-error.js';
import { accountOf } from './multiroom-control.js';

// A group's id (src/multiroom/groups.js), or the word for the account's own.
const GROUP_ID = /^[A-Za-z0-9_-]{43}$/;
export const isGroupName = (value) => value === 'default' || (typeof value === 'string' && GROUP_ID.test(value));

/**
 * index.html as the page of the group `gid`. Pure, and exported so that a
 * unit test can hold it against the REAL index.html: every step is an exact
 * match, and one that misses does so without a sound.
 *
 * `gid` goes into the page as a script. Only 'default' or a group id may: a
 * caller checks that first (isGroupName), and this refuses anything else.
 */
export function rewriteIndexForGroup(page, gid) {
  if (!isGroupName(gid)) { throw new TypeError('rewriteIndexForGroup: not a group'); }
  return page
    // The group player in the browser player's place. The group it is for has
    // to be there before that script runs; the Sendspin client is what makes
    // this page one of the group's speakers ("Play on this device"), and is
    // loaded with the page because a browser starts audio only inside a click.
    .replace(
      '<script src="assets/js/mstream.player.js"></script>',
      `<script>var groupMode = { group: ${JSON.stringify(gid)} };</script>\n  <script defer src="assets/js/lib/sendspin.js"></script>\n  <script src="assets/js/mstream.group-player.js"></script>`
    )
    // Scripts with no part in it: the jukebox remote, its QR code, and the
    // visualizer's loader (the group player stands in for VIZ).
    .replace('<script src="assets/js/mstream.jukebox.js"></script>', '')
    .replace('<script defer src="assets/js/lib/qr.js"></script>', '')
    .replace('<script src="assets/js/t.js"></script>', '')
    // Where the visualizer's button was: which group this page plays. The
    // group player fills it in, and pressing it opens the Speakers panel. A
    // real button: the keyboard reaches it and presses it.
    .replace(
      /(<div class="grow flex-center">)\s*<svg v-on:click="fadeOverlay"[^]*?<\/svg>\s*(<\/div>)/,
      '$1<button type="button" id="group-mode-badge" class="group-mode-badge" onclick="groupBadgePressed();"></button>$2'
    );
}

const page = (title, words) => '<!doctype html><html><head><meta charset="utf-8"><title>' + title + '</title>'
  + '<style>body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;'
  + 'display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;'
  + 'background:#1a1a2e;color:#e4e4e4;text-align:center;}'
  + '.box{max-width:440px;padding:40px;}'
  + 'h1{font-size:24px;margin-bottom:12px;color:#7aabdf;}'
  + 'p{color:#999;line-height:1.6;margin-bottom:24px;}'
  + 'a{color:#7aabdf;text-decoration:none;}a:hover{text-decoration:underline;}'
  + '</style></head><body><div class="box">'
  + '<h1>' + title + '</h1><p>' + words + '</p><a href="./">Back to the player</a>'
  + '</div></body></html>';

// What /group answers while multiroom is off, and for an address that names no group.
// (It says where the switch is as things stand: the config file. The admin panel gets its card later.)
export const OFF_PAGE = page('Multiroom is off', 'Playing to several speakers at once is not switched on for this server. Whoever runs it can switch it on in its configuration (multiroom.enabled).');
export const NO_GROUP_PAGE = page('No such group', 'This address does not name a group.');

/**
 * In front of the login wall, as the player's own page and the listening
 * page have theirs (src/server.js). Two things a browser would otherwise be
 * left alone with:
 *
 *   - Somebody with no login is sent to the login page, not answered with
 *     the wall's 401 in JSON. That is also somebody who IS logged in and came
 *     by a link on another site: the login's cookie is SameSite=Strict, and
 *     does not come along on that one request.
 *   - `/group/` (and `/GROUP`, which the router takes for the same) is sent
 *     to `/group`. From under `/group/` every script and style sheet of the
 *     page would be looked for in a folder that is not there.
 *
 * It lets through, it does not let in: the route behind the wall decides who
 * gets the page. A token that comes any other way than the cookie (a header,
 * the address) is the wall's to judge.
 */
export function setupGate(mstream, { hasAccounts = () => dbManager.getAllUsers().length > 0 } = {}) {
  // Where it sends a browser is said relative to where the browser is, like
  // every address in the page: a server behind a proxy that mounts it under a
  // path (/music/group) is not left by a redirect to "/login".
  mstream.get('/group', (req, res, next) => {
    if (req.path !== '/group') {
      const at = req.originalUrl.indexOf('?');
      return res.redirect(302, `${req.path.endsWith('/') ? '../' : ''}group${at === -1 ? '' : req.originalUrl.slice(at)}`);
    }
    // A server with no accounts: everyone is the one account it makes up.
    if (!hasAccounts()) { return next(); }
    if (req.headers['x-access-token'] || req.query?.token) { return next(); }
    const cookie = req.cookies?.['x-access-token'];
    if (!cookie) { return res.redirect(302, 'login'); }
    try {
      jwt.verify(cookie, config.program.secret);
    } catch (err) {
      // (The player's own page says nothing of this. A login that does not verify is worth a line.)
      winston.warn(`[multiroom] the group page was asked for with a login that does not verify, from ${req.ip}: ${String(err.message).split('\n')[0].slice(0, 120)}`);
      return res.redirect(302, 'login');
    }
    return next();
  });
}

export function setup(mstream) {
  // Behind the auth wall, like every page of the web app that is somebody's.
  mstream.get('/group', async (req, res) => {
    if (config.program?.multiroom?.enabled !== true) { return res.status(404).send(OFF_PAGE); }
    accountOf(req);
    const gid = req.query?.id === undefined ? 'default' : req.query.id;
    if (!isGroupName(gid)) { return res.status(404).send(NO_GROUP_PAGE); }
    let index;
    try {
      index = await fsPromises.readFile(path.join(config.program.webAppDirectory, 'index.html'), 'utf-8');
    } catch (err) {
      winston.warn(`[multiroom] the group page could not be read: ${err.message}`);
      throw new WebError('Failed to serve the group page', 500);
    }
    return res.send(rewriteIndexForGroup(index, gid));
  });
}
