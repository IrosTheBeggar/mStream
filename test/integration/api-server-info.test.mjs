/**
 * The layered GET /api/ endpoint (src/api/server-info.js) — the auth matrix.
 *
 * The endpoint sits BEHIND the auth wall, and the tokenless 401 is a
 * CLIENT-FACING CONTRACT: third-party mobile apps probe /api/ (as they
 * always probed ping) with no token and read 401 as "show the login
 * form" / 200 as "public server". This suite pins that plus the full
 * layer matrix against real spawned servers:
 *
 *  - users-server, no credentials  → 401 (the login-detection signal —
 *    NEVER an anonymous 200; #932 briefly broke this);
 *  - present-but-invalid token     → 401;
 *  - plain user                    → base (`server`, the persisted
 *    `instanceId`, `apiVersions`, the capability `features` — no
 *    `subsonic`, removed; `federationProxy: { purpose: true }`, the
 *    stream proxy forwarding X-mStream-Purpose) + `user` (the
 *    caller-scoped half of the ping payload), no `admin`;
 *  - admin user                    → base + `user` + `admin`;
 *  - ping parity                   → /api/'s `user` object equals
 *    /api/v1/ping's body (minus playlists / identity fields) — the
 *    drift-lock on the shared payload builder — and ping carries the same
 *    `instanceId`, but not the /api/-only discoveryReady and
 *    federationProxy;
 *  - share token                   → 401 (shares fetch a playlist, they
 *    are not a session — the wall's path gating covers /api/ like ping);
 *  - federation key                → base + `user` scoped to the key's
 *    grants, `federation: true`, never `admin` — the mobile-app
 *    "version and capabilities over federation" deliverable — plus the
 *    key's own allowance (`federationAllowance`), which no local account
 *    gets;
 *  - federation allowlist          → /api/ allowed, but ping (and every
 *    other unlisted route) still 403s — adding /api loosened nothing;
 *  - bogus federation key          → 401;
 *  - a token of the removed Jukebox → 401 (correctly signed, and naming an
 *    account, is not a login);
 *  - disclosure pins               → users-table columns (password, salt,
 *    scrobbler credentials, …) and the fed user's internal fields are
 *    asserted ABSENT from the response by name;
 *  - public mode (no users)        → user + admin layers, matching how
 *    public mode behaves everywhere else (deliberate — public mode IS
 *    admin on every other route; lockAdmin is the hardening lever) —
 *    and, federation off, `features.federationProxy` is still there (a
 *    version fact);
 *  - public mode + lockAdmin       → demoted user layer, no admin layer;
 *  - REAL admin + lockAdmin        → user.admin stays true (identity),
 *    but a locked admin API serves NO admin params — the layer's absence
 *    beside user.admin=true is how a client tells "locked" from "not an
 *    admin" (two boots on one data dir: the lock refuses the admin API,
 *    so the account must predate it).
 */

import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { findFreePort } from '../helpers/free-port.mjs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import jwt from 'jsonwebtoken';
import { startServer } from '../helpers/server.mjs';
import { DatabaseSync } from 'node:sqlite';
import { NO_DOWNLOADS_ENV } from '../helpers/server-env.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

async function pollReady(base, getExitCode, timeoutMs = 90_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (getExitCode() !== null) { throw new Error(`server exited with code ${getExitCode()}`); }
    try {
      const r = await fetch(`${base}/api/`);
      if (r.status < 500) { return; }
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`server never became ready within ${timeoutMs}ms`);
}

describe('layered /api/ server info', () => {
  let srv;
  let adminToken, userToken;

  const api = (headers = {}) => fetch(`${srv.baseUrl}/api/`, { headers });

  before(async () => {
    srv = await startServer({
      users: [
        { username: 'boss', password: 'pw', admin: true },
        { username: 'pleb', password: 'pw', admin: false },
      ],
      // Federation ON so a minted key can authenticate at the HTTP wall.
      extraConfig: { federation: { enabled: true } },
    });
    const login = async (username) => {
      const r = await fetch(`${srv.baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password: 'pw' }),
      });
      assert.equal(r.status, 200, `login for ${username}`);
      return (await r.json()).token;
    };
    adminToken = await login('boss');
    userToken = await login('pleb');
  });

  after(async () => { await srv?.stop(); });

  test('no credentials on a users-server: 401 — the login-detection contract', async () => {
    // THE contract this endpoint must never lose again: third-party
    // clients probe /api/ tokenless and read 401 as "authenticate first".
    // An anonymous 200 here makes every server look public (#932's
    // regression). Public-access mode is the one place tokenless gets a
    // 200 — pinned in the public-mode suite below.
    const r = await api();
    assert.equal(r.status, 401, 'tokenless on a users-server MUST 401');
  });

  test('a presented-but-invalid token is a 401, not a downgrade', async () => {
    const r = await api({ 'x-access-token': 'not-a-jwt' });
    assert.equal(r.status, 401);
  });

  test('plain user: base + user layer, no admin layer', async () => {
    const r = await api({ 'x-access-token': userToken });
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(typeof j.server, 'string', 'every authenticated response carries the version');
    assert.match(j.server, /^\d+\.\d+\.\d+/);
    // The server's own stable id: the UUID config.js persisted on first
    // boot, the same value mDNS advertises as `id=`.
    const persisted = JSON.parse(await fs.readFile(path.join(srv.tmpDir, 'config.json'), 'utf8'));
    assert.match(j.instanceId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    assert.equal(j.instanceId, persisted.discovery.mdns.instanceId);
    assert.deepEqual(j.apiVersions, ['1']);
    assert.ok(!('subsonic' in j.features), 'no subsonic flag (the Subsonic API is gone)');
    assert.equal(j.features.discoveryReady, false, 'discovery off in this config');
    assert.equal(j.features.discovery, false);
    assert.equal(j.features.discoveryP2p, false);
    assert.equal(j.features.flowOrder, 1, 'flow ordering is a version fact, on with discovery off');
    assert.equal(j.features.moodScores, 1, 'the mood scores read-out is a version fact, on with nothing scored');
    assert.equal(j.features.ytdl, 1, 'the Youtube DL generation (per-account jobs with ids, the 409 name check) is a version fact');
    assert.ok('transcode' in j.features, 'transcode capability is a server fact');
    assert.equal(typeof j.features.supportedAudioFiles, 'object');
    // The peer stream proxy forwards X-mStream-Purpose (federation-stream.js
    // FORWARD_REQ): a client copying through it reads this, exactly.
    assert.deepEqual(j.features.federationProxy, { purpose: true });
    // A version fact (the Auto DJ picker takes negative seeds), advertised
    // with discovery off too — clients gate on it AND discoveryReady.
    assert.equal(j.features.autoDj, 1);
    assert.equal(j.user.username, 'pleb');
    assert.equal(j.user.admin, false);
    assert.equal(j.user.federation, false);
    assert.deepEqual(j.user.vpaths, ['testlib']);
    assert.ok(!('playlists' in j.user), 'playlists are a resource, not a capability');
    assert.ok(!('discoveryPath' in j.user), 'redundant-with-discovery legacy field stays on ping');
    for (const cap of ['transcode', 'supportedAudioFiles', 'discovery', 'discoveryP2p']) {
      assert.ok(!(cap in j.user), `server-wide capability '${cap}' lives in features, not user`);
    }
    assert.equal(typeof j.user.noUpload, 'boolean');
    assert.equal(typeof j.user.noMkdir, 'boolean');
    assert.equal(typeof j.user.noFileModify, 'boolean');
    assert.equal(typeof j.user.federationDiscovery, 'boolean',
      'peer-relationship-derived flag stays caller-scoped');
    assert.ok('testlib' in j.user.vpathMetaData, 'library type metadata rides along');
    assert.ok(!('federationAllowance' in j.user), 'a local account has no key, so no allowance');
    assert.ok(!('admin' in j), 'no admin layer for a non-admin');

    // The disclosure contract: `user` is built ADDITIVELY from explicit
    // fields — the resolved req.user internally spreads the full users-table
    // row (password hash, salt, scrobbler credentials, …) and NONE of it may
    // reach the response. The drift-lock test can't catch a leak introduced
    // inside the shared builder (ping would leak identically), so pin the
    // sensitive columns by name.
    for (const secret of ['password', 'salt', 'token', 'id',
      'lastfm_user', 'lastfm_password']) {
      assert.ok(!(secret in j.user), `users-table column '${secret}' must never reach the response`);
    }
  });

  test('admin user: all three layers', async () => {
    const r = await api({ 'x-access-token': adminToken });
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(typeof j.server, 'string');
    assert.equal(j.user.username, 'boss');
    assert.equal(j.user.admin, true);
    assert.ok(j.admin, 'admin layer present');
    assert.ok(Number.isInteger(j.admin.uptime) && j.admin.uptime >= 0);
    assert.equal(typeof j.admin.nodeVersion, 'string');
    assert.equal(typeof j.admin.platform, 'string');
    assert.ok(Number.isInteger(j.admin.dbSchemaVersion) && j.admin.dbSchemaVersion >= 67,
      'live PRAGMA user_version');
  });

  test('federationInbox: an admin counts the requests waiting on them, a member reads 0', async () => {
    // Fresh boot, federation on, nothing in the inbox: the key is present
    // (this build has the V67 requests feature) and reads 0 for everyone.
    const empty = await (await api({ 'x-access-token': adminToken })).json();
    assert.equal(empty.user.federationInbox, 0);

    // A request that arrived over the discovery mesh and is now waiting on
    // a human — the row the inbound DM handler writes, planted straight
    // into the server's database (the server counts live, per call).
    const dbFile = new DatabaseSync(path.join(srv.tmpDir, 'db', 'mstream.db'), { timeout: 5000 });
    dbFile.prepare(`
      INSERT INTO federation_requests
        (uuid, direction, peer_endpoint_id, peer_name, message, state, expires_at)
      VALUES (?, 'in', ?, ?, ?, 'received', datetime('now', '+7 days'))
    `).run('11111111-2222-4333-8444-555555555555', 'a'.repeat(64), 'Ghost NAS', 'Swap for the vinyl rips?');
    // An outbound request of ours and a settled inbound one never count.
    dbFile.prepare(`
      INSERT INTO federation_requests (uuid, direction, peer_endpoint_id, state, expires_at)
      VALUES (?, 'out', ?, 'pending-delivery', datetime('now', '+7 days')),
             (?, 'in', ?, 'accepted', datetime('now', '+7 days'))
    `).run('11111111-2222-4333-8444-666666666666', 'b'.repeat(64),
      '11111111-2222-4333-8444-777777777777', 'c'.repeat(64));
    try {
      const admin = await (await api({ 'x-access-token': adminToken })).json();
      assert.equal(admin.user.federationInbox, 1, 'only inbound rows still received count');
      const member = await (await api({ 'x-access-token': userToken })).json();
      assert.equal(member.user.federationInbox, 0, 'a member cannot act on requests, so reads 0');
      // Both boot routes carry it (drift-lock below keeps them equal).
      const ping = await (await fetch(`${srv.baseUrl}/api/v1/ping`, { headers: { 'x-access-token': adminToken } })).json();
      assert.equal(ping.federationInbox, 1);
    } finally {
      dbFile.prepare('DELETE FROM federation_requests').run();
      dbFile.close();
    }
  });

  test('drift-lock: ping === /api/ user half + features half (modulo legacy/identity)', async () => {
    const apiJ = await (await api({ 'x-access-token': userToken })).json();
    const pingR = await fetch(`${srv.baseUrl}/api/v1/ping`, { headers: { 'x-access-token': userToken } });
    assert.equal(pingR.status, 200, 'ping unchanged behind the wall');
    const ping = await pingR.json();

    // Ping's frozen flat contract = the caller-scoped half (/api/'s
    // `user` minus identity) + the capabilities half (/api/'s `features`
    // minus the /api/-only discoveryReady) + two legacy fields.
    const { username: _u, admin: _a, federation: _f, federationGuest: _g, ...userHalf } = apiJ.user;
    const { discoveryReady: _dr, federationProxy: _fp, ...capsHalf } = apiJ.features;
    const { playlists, discoveryPath, instanceId, ...pingRest } = ping;
    assert.ok(Array.isArray(playlists), 'ping still carries playlists');
    assert.equal(instanceId, apiJ.instanceId, 'ping carries /api/\'s server id, flat');
    assert.ok(instanceId, 'and it is set');
    assert.ok(!('discoveryReady' in ping) && !('federationProxy' in ping),
      'the /api/-only capabilities stay off ping');
    assert.ok(!('allowYoutubeDownload' in ping),
      'the velvet-only allowYoutubeDownload field left with the velvet UI');
    assert.equal(discoveryPath, ping.discovery,
      'ping still carries discoveryPath, identical to discovery as always');
    assert.deepEqual(pingRest, { ...userHalf, ...capsHalf },
      'ping is exactly the two shared builders flattened — any drift is a bug');
  });

  test('share token: 401 — shares fetch a playlist, they are not a session', async () => {
    const shareR = await fetch(`${srv.baseUrl}/api/v1/share`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-access-token': userToken },
      body: JSON.stringify({ playlist: ['testlib/anything.mp3'] }),
    });
    assert.equal(shareR.status, 200);
    const { token } = await shareR.json();
    assert.ok(token, 'share creation returns its token');

    // The wall's share-token path gating covers /api/ like it covers
    // ping: shares can only fetch their playlist's routes.
    const r = await api({ 'x-access-token': token });
    assert.equal(r.status, 401);
  });

  test('federation key: scoped user layer, never admin — and the allowlist stays tight', async () => {
    const mintR = await fetch(`${srv.baseUrl}/api/v1/admin/federation/keys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-access-token': adminToken },
      body: JSON.stringify({ name: 'matrix-key', vpaths: ['testlib'] }),
    });
    assert.equal(mintR.status, 200, 'admin minted a federation key');
    const { key } = await mintR.json();
    assert.match(key, /^fedk_/);

    // The deliverable: a federated caller reads the version and
    // capabilities with its key, plus its granted-library view.
    const r = await api({ 'x-federation-key': key });
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(typeof j.server, 'string', 'version visible over federation');
    const local = await (await api({ 'x-access-token': userToken })).json();
    assert.equal(j.instanceId, local.instanceId, 'a peer reads the same server id a local user does');
    assert.ok(j.features, 'capabilities visible over federation');
    assert.equal(typeof j.features.discovery, 'boolean');
    assert.deepEqual(j.features.federationProxy, { purpose: true },
      'the same version facts a local user reads');
    assert.equal(j.user.federation, true);
    assert.equal(j.user.admin, false);
    assert.deepEqual(j.user.vpaths, ['testlib'], 'scoped to the key grants');
    assert.ok(!('playlists' in j.user));
    assert.ok(!('admin' in j), 'a federation key can never see the admin layer');
    assert.ok(!('federationLimits' in j.user) && !('federationKeyId' in j.user),
      'the synthetic fed user\'s internal fields stay internal');
    // What the holder IS told about its key: the caps it was minted with
    // (the config defaults here) and today's use — never the key's id.
    const allowance = j.user.federationAllowance;
    assert.deepEqual(
      { streamKbps: allowance.streamKbps, dailyMb: allowance.dailyMb, maxStreams: allowance.maxStreams, allowCopies: allowance.allowCopies },
      { streamKbps: 8000, dailyMb: 2048, maxStreams: 3, allowCopies: true });
    assert.equal(typeof allowance.usedTodayBytes, 'number');
    assert.ok(!('id' in allowance) && !('keyId' in allowance));

    // Adding /api to the allowlist loosened NOTHING else: ping (and every
    // other unlisted route) still refuses the key.
    const ping = await fetch(`${srv.baseUrl}/api/v1/ping`, { headers: { 'x-federation-key': key } });
    assert.equal(ping.status, 403, 'ping stays off the federation allowlist');
  });

  test('a bogus federation key is a 401', async () => {
    const r = await api({ 'x-federation-key': 'fedk_definitely_not_real' });
    assert.equal(r.status, 401);
  });

  test('a token of the removed Jukebox is a 401', async () => {
    // The Jukebox this server used to have signed tokens that named an
    // account and were no login: { username, jukebox }, with no end date.
    // One that is still out there must 401 like the wall does — not answer
    // as the account it names, and not downgrade to the public layer.
    // Signed with the spawned server's own secret, read back from its
    // generated config.
    const { secret } = JSON.parse(
      await fs.readFile(path.join(srv.tmpDir, 'config.json'), 'utf8'));
    for (const claims of [
      { username: 'pleb', jukebox: true },
      { username: 'boss', jukebox: true },
      // Whatever the mark is set to, and whatever else is on the token.
      { username: 'pleb', jukebox: false },
      { username: 'pleb', jukebox: null },
      { username: 'boss', jukebox: true, admin: true },
    ]) {
      const r = await api({ 'x-access-token': jwt.sign(claims, secret) });
      assert.equal(r.status, 401, `${JSON.stringify(claims)} → error, not a layer of anybody's`);
      assert.deepEqual(await r.json(), { error: 'Authentication Error' });
    }
    // (The secret is the server's: without the mark, the same token is the
    // account's own login, and it is the mark that was refused.)
    const plain = await api({ 'x-access-token': jwt.sign({ username: 'pleb' }, secret) });
    assert.equal(plain.status, 200);
    assert.equal((await plain.json()).user.username, 'pleb');
  });
});

describe('layered /api/ in public-access mode', () => {
  test('no users: tokenless callers get user AND admin layers', { timeout: 120000 }, async () => {
    const pub = await startServer({ waitForScan: false });
    try {
      const j = await (await fetch(`${pub.baseUrl}/api/`)).json();
      assert.equal(typeof j.server, 'string',
        'the tokenless probe gets a 200 + version ONLY in public mode — the "no login needed" answer');
      assert.equal(j.user.username, 'mstream-user');
      assert.equal(j.user.admin, true, 'public mode is effectively admin');
      assert.equal(j.user.federation, false);
      assert.ok(j.admin, 'admin layer present in public mode');
      // Federation is off here: the proxy flag is a version fact, not config.
      assert.deepEqual(j.features.federationProxy, { purpose: true });
    } finally {
      await pub.stop();
    }
  });

  test('no users + lockAdmin: demoted user layer, NO admin layer', { timeout: 120000 }, async () => {
    const locked = await startServer({ waitForScan: false, extraConfig: { lockAdmin: true } });
    try {
      const j = await (await fetch(`${locked.baseUrl}/api/`)).json();
      assert.equal(j.user.admin, false, 'lockAdmin demotes the implicit user');
      assert.equal(j.user.noUpload, true, 'write permissions forced off');
      assert.ok(!('admin' in j), 'no admin layer under lockAdmin');
    } finally {
      await locked.stop();
    }
  });

  test('a REAL admin under lockAdmin: identity stays true, NO admin layer', { timeout: 180000 }, async () => {
    // lockAdmin refuses the admin API, so the admin account must exist
    // BEFORE the lock — the real-world shape: a running server gets
    // locked and rebooted. Boot 1 creates the admin; boot 2 reuses the
    // same data dir with the lock on.
    const srv1 = await startServer({
      waitForScan: false,
      users: [{ username: 'boss', password: 'pw', admin: true }],
    });
    const { tmpDir } = srv1;
    // Keep the data dir: kill the child directly (the helper's stop()
    // would delete tmpDir).
    srv1.proc.kill('SIGKILL');
    await new Promise((r) => srv1.proc.once('exit', r));

    const cfgPath = path.join(tmpDir, 'config.json');
    const cfg = JSON.parse(await fs.readFile(cfgPath, 'utf8'));
    cfg.lockAdmin = true;
    // Fresh port — Windows can race re-binding a just-killed listener;
    // the identity lives in the data dir, not the port.
    cfg.port = await findFreePort();
    await fs.writeFile(cfgPath, JSON.stringify(cfg, null, 2));

    const proc2 = spawn(process.execPath, ['cli-boot-wrapper.js', '-j', cfgPath],
      { cwd: REPO_ROOT, stdio: 'ignore', env: { ...process.env, ...NO_DOWNLOADS_ENV } });
    const base = `http://127.0.0.1:${cfg.port}`;
    try {
      await pollReady(base, () => proc2.exitCode);
      const loginR = await fetch(`${base}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'boss', password: 'pw' }),
      });
      assert.equal(loginR.status, 200, 'login still works under lockAdmin');
      const { token } = await loginR.json();

      const j = await (await fetch(`${base}/api/`, { headers: { 'x-access-token': token } })).json();
      assert.equal(j.user.admin, true, 'the identity fact survives the lock');
      assert.ok(!('admin' in j), 'a locked admin API serves no admin params');
      assert.ok(j.user, 'the user layer itself is unaffected');
    } finally {
      try { proc2.kill('SIGKILL'); } catch { /* already gone */ }
      await new Promise((r) => { if (proc2.exitCode !== null) { r(); } else { proc2.once('exit', r); } });
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });
});
