/**
 * Federation bandwidth limits end-to-end over plain HTTP (no iroh — the key
 * is the credential, same trick as federation-e2e):
 *
 *  - minting without limit fields applies the config defaults
 *    (federation.limits: 8000 kbps / 2048 MB / 3 streams); explicit fields
 *    (including 0 = unlimited) stick, and the key list exposes them plus a
 *    live usage_today_bytes;
 *  - POST /keys/:id/limits edits live, 404s unknown ids, 400s garbage;
 *  - an unlimited key streams byte-identical content, its usage is counted,
 *    and the accumulator flushes to federation_key_usage on disk
 *    (MSTREAM_TEST_FED_FLUSH_MS shrinks the interval);
 *  - a daily quota 429s the byte-heavy routes with Retry-After while
 *    health/browse keep answering;
 *  - maxStreams 429s a second concurrent stream, and the slot frees on
 *    completion;
 *  - streamKbps paces a download without corrupting it (timing asserted
 *    with WIDE margins — CI runners and Windows clocks are noisy);
 *  - revoking a key with unflushed usage neither errors forever nor leaves
 *    a usage row behind (mStream #940), and a guest of a key shares its
 *    caps — the concurrent-stream slot in particular;
 *  - the key's holder reads its own allowance (caps, today's use, open
 *    streams) in /api/ and federation/health — a guest reads the same
 *    pool, an edit shows on the next read, a local user gets none;
 *  - a HEAD through the parent's stream proxy (relayPeerMedia, with this
 *    server as the peer) answers with the file's size for one byte of the
 *    key's quota — a key may not HEAD a peer's /media, so the proxy asks
 *    for the first byte — and gives the stream slot straight back.
 */

import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startServer } from '../helpers/server.mjs';
import { waitForFederationEndpoint } from '../helpers/federation-endpoint.mjs';
import { listenOnFreePort } from '../helpers/free-port.mjs';
import jwt from 'jsonwebtoken';
import express from 'express';
import { parseFederationTicket } from '../../src/state/federation.js';
import { relayPeerMedia } from '../../src/api/federation-stream.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fedHeaders = (key) => ({ 'x-federation-key': key, 'Content-Type': 'application/json' });

const KiB = 1024;
const FILE_QUOTA = crypto.randomBytes(256 * KiB);   // 4 pulls = exactly 1 MiB
const FILE_THROTTLE = crypto.randomBytes(300 * KiB);
const FILE_CONC = crypto.randomBytes(200 * KiB);

describe('federation bandwidth limits e2e', () => {
  let srv, libDir, adminToken;
  const keys = {}; // name -> mint response json

  async function mintKey(name, extra = {}) {
    const r = await fetch(`${srv.baseUrl}/api/v1/admin/federation/keys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-access-token': adminToken },
      body: JSON.stringify({ name, vpaths: ['shared'], ...extra }),
    });
    const text = await r.text();
    assert.equal(r.status, 200, `mint '${name}' failed: ${text}`);
    return JSON.parse(text);
  }

  async function listKeys() {
    const r = await fetch(`${srv.baseUrl}/api/v1/admin/federation/keys`, {
      headers: { 'x-access-token': adminToken },
    });
    assert.equal(r.status, 200);
    return r.json();
  }

  before(async () => {
    libDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mstream-fedlimits-'));
    await fs.writeFile(path.join(libDir, 'q.bin'), FILE_QUOTA);
    await fs.writeFile(path.join(libDir, 't.bin'), FILE_THROTTLE);
    await fs.writeFile(path.join(libDir, 'c.bin'), FILE_CONC);
    await fs.writeFile(path.join(libDir, 'e.bin'), Buffer.alloc(0));

    srv = await startServer({
      extraFolders: { shared: libDir },
      extraConfig: { federation: { enabled: true } },
      users: [{ username: 'boss', password: 'pw', admin: true, vpaths: ['testlib', 'shared'] }],
      waitForScan: false,
      env: { MSTREAM_TEST_FED_FLUSH_MS: '200' },
    });

    const login = await fetch(`${srv.baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'boss', password: 'pw' }),
    });
    adminToken = (await login.json()).token;

    keys.defaults = await mintKey('defaults');
    keys.open = await mintKey('open', { streamKbps: 0, dailyMb: 0, maxStreams: 0 });
    keys.edit = await mintKey('edit', { streamKbps: 0, dailyMb: 0, maxStreams: 0 });
    keys.quota = await mintKey('quota', { streamKbps: 0, dailyMb: 1, maxStreams: 0 });
    // 800 kbps = 100 KiB/s wire budget with a 1s burst bucket, so the
    // 200 KiB file below holds its stream open for ~1s — long enough for
    // the concurrency probe, short enough for CI.
    keys.throttle = await mintKey('throttle', { streamKbps: 800, dailyMb: 0, maxStreams: 0 });
    keys.conc = await mintKey('conc', { streamKbps: 800, dailyMb: 0, maxStreams: 1 });
  });

  after(async () => {
    await srv?.stop();
    if (libDir) { await fs.rm(libDir, { recursive: true, force: true }).catch(() => {}); }
  });

  test('minting without limit fields applies the config defaults', async () => {
    assert.equal(keys.defaults.streamKbps, 8000);
    assert.equal(keys.defaults.dailyMb, 2048);
    assert.equal(keys.defaults.maxStreams, 3);

    const rows = await listKeys();
    const row = rows.find((k) => k.id === keys.defaults.id);
    assert.equal(row.stream_kbps, 8000);
    assert.equal(row.daily_mb, 2048);
    assert.equal(row.max_streams, 3);
    assert.equal(typeof row.usage_today_bytes, 'number');

    const zero = rows.find((k) => k.id === keys.open.id);
    assert.deepEqual(
      { kbps: zero.stream_kbps, mb: zero.daily_mb, streams: zero.max_streams },
      { kbps: 0, mb: 0, streams: 0 });
  });

  test('a key with copies switched off refuses a request that says it is a copy; playback is untouched; the switch is live', async () => {
    const nocopies = await mintKey('nocopies', { streamKbps: 0, dailyMb: 0, maxStreams: 0, allowCopies: false });
    const row = (await listKeys()).find((k) => k.id === nocopies.id);
    assert.equal(row.allow_copies, 0);
    assert.equal((await listKeys()).find((k) => k.id === keys.open.id).allow_copies, 1, 'on unless said');
    const media = (key, copy) => fetch(`${srv.baseUrl}/media/shared/c.bin`, { headers: { ...fedHeaders(key), ...(copy ? { 'x-mstream-purpose': 'copy' } : {}) } });
    const refused = await media(nocopies.key, true);
    assert.equal(refused.status, 403);
    assert.match((await refused.json()).error, /copies are not allowed/);
    const play = await media(nocopies.key, false);
    assert.equal(play.status, 200, 'a plain stream is a stream');
    await play.arrayBuffer();
    const other = await media(keys.open.key, true);
    assert.equal(other.status, 200, 'a key that allows copies serves one');
    await other.arrayBuffer();
    // A read that is not a file is never refused, whatever it says it is for.
    const meta = await fetch(`${srv.baseUrl}/api/v1/db/metadata`, { method: 'POST', headers: { ...fedHeaders(nocopies.key), 'x-mstream-purpose': 'copy' }, body: JSON.stringify({ filepath: 'shared/c.bin' }) });
    assert.equal(meta.status, 200);
    // Switched on live, without touching the caps.
    const on = await fetch(`${srv.baseUrl}/api/v1/admin/federation/keys/${nocopies.id}/limits`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-access-token': adminToken },
      body: JSON.stringify({ streamKbps: 0, dailyMb: 0, maxStreams: 0, allowCopies: true }),
    });
    assert.equal(on.status, 200);
    assert.equal((await on.json()).allow_copies, 1);
    const now = await media(nocopies.key, true);
    assert.equal(now.status, 200);
    await now.arrayBuffer();
    // Absent = unchanged.
    const caps = await fetch(`${srv.baseUrl}/api/v1/admin/federation/keys/${nocopies.id}/limits`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-access-token': adminToken },
      body: JSON.stringify({ streamKbps: 5, dailyMb: 0, maxStreams: 0 }),
    });
    assert.equal((await caps.json()).allow_copies, 1);
  });

  test('limits edit route updates live, 404s unknown ids, 400s garbage', async () => {
    const ok = await fetch(`${srv.baseUrl}/api/v1/admin/federation/keys/${keys.edit.id}/limits`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-access-token': adminToken },
      body: JSON.stringify({ streamKbps: 1234, dailyMb: 5, maxStreams: 2 }),
    });
    assert.equal(ok.status, 200);
    const row = (await listKeys()).find((k) => k.id === keys.edit.id);
    assert.deepEqual(
      { kbps: row.stream_kbps, mb: row.daily_mb, streams: row.max_streams },
      { kbps: 1234, mb: 5, streams: 2 });

    const missing = await fetch(`${srv.baseUrl}/api/v1/admin/federation/keys/999999/limits`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-access-token': adminToken },
      body: JSON.stringify({ streamKbps: 0, dailyMb: 0, maxStreams: 0 }),
    });
    assert.equal(missing.status, 404);

    const garbage = await fetch(`${srv.baseUrl}/api/v1/admin/federation/keys/${keys.edit.id}/limits`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-access-token': adminToken },
      body: JSON.stringify({ streamKbps: -5, dailyMb: 0, maxStreams: 0 }),
    });
    assert.equal(garbage.status, 400);
  });

  test('unlimited key streams intact, usage is counted live and flushed to disk', async () => {
    const r = await fetch(`${srv.baseUrl}/media/shared/q.bin`, { headers: fedHeaders(keys.open.key) });
    assert.equal(r.status, 200);
    const body = Buffer.from(await r.arrayBuffer());
    assert.equal(body.length, FILE_QUOTA.length);
    assert.ok(body.equals(FILE_QUOTA), 'unthrottled body should be byte-identical');

    // Live figure (includes the not-yet-flushed accumulator).
    const row = (await listKeys()).find((k) => k.id === keys.open.id);
    assert.ok(row.usage_today_bytes >= FILE_QUOTA.length,
      `usage_today_bytes ${row.usage_today_bytes} should cover the ${FILE_QUOTA.length}B download`);

    // Flush proof: the accumulator lands in federation_key_usage on disk
    // (200ms interval via MSTREAM_TEST_FED_FLUSH_MS). WAL allows a
    // read-only peek from this process while the server holds the DB.
    let flushed = 0;
    for (let i = 0; i < 40 && flushed < FILE_QUOTA.length; i++) {
      await sleep(250);
      try {
        const db = new DatabaseSync(path.join(srv.tmpDir, 'db', 'mstream.db'), { readOnly: true });
        try {
          const u = db.prepare('SELECT bytes FROM federation_key_usage WHERE key_id = ?').get(keys.open.id);
          flushed = u ? Number(u.bytes) : 0;
        } finally { db.close(); }
      } catch { /* transient lock — retry */ }
    }
    assert.ok(flushed >= FILE_QUOTA.length,
      `flushed bytes ${flushed} should cover the ${FILE_QUOTA.length}B download`);
  });

  test('daily quota 429s media with Retry-After while browse keeps answering', async () => {
    // dailyMb=1: four 256 KiB pulls land exactly on the 1 MiB quota; the
    // fifth heavy request must be refused before a byte is served.
    for (let i = 0; i < 4; i++) {
      const r = await fetch(`${srv.baseUrl}/media/shared/q.bin`, { headers: fedHeaders(keys.quota.key) });
      assert.equal(r.status, 200, `pull ${i + 1} of 4 should still be inside the quota`);
      await r.arrayBuffer();
    }

    const blocked = await fetch(`${srv.baseUrl}/media/shared/q.bin`, { headers: fedHeaders(keys.quota.key) });
    assert.equal(blocked.status, 429);
    assert.match((await blocked.json()).error, /quota/i);
    const retryAfter = Number(blocked.headers.get('retry-after'));
    assert.ok(Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= 24 * 3600,
      `Retry-After should count down to UTC midnight, got '${blocked.headers.get('retry-after')}'`);

    // The light surface stays up so the peer can see WHY playback stopped.
    const health = await fetch(`${srv.baseUrl}/api/v1/federation/health`, { headers: fedHeaders(keys.quota.key) });
    assert.equal(health.status, 200);

    const stillBlocked = await fetch(`${srv.baseUrl}/media/shared/q.bin`, { headers: fedHeaders(keys.quota.key) });
    assert.equal(stillBlocked.status, 429);
  });

  test('maxStreams caps concurrent media responses and frees on completion', async () => {
    // Stream A: 200 KiB at 800 kbps ≈ 1s on the wire (burst covers the
    // first ~100 KiB). Fire B while A is mid-body.
    const aPromise = fetch(`${srv.baseUrl}/media/shared/c.bin`, { headers: fedHeaders(keys.conc.key) });
    const a = await aPromise; // headers arrive once the slot is taken
    assert.equal(a.status, 200);

    await sleep(150);
    const b = await fetch(`${srv.baseUrl}/media/shared/c.bin`, { headers: fedHeaders(keys.conc.key) });
    assert.equal(b.status, 429);
    assert.match((await b.json()).error, /concurrent/i);

    const aBody = Buffer.from(await a.arrayBuffer());
    assert.ok(aBody.equals(FILE_CONC), 'the throttled first stream should still be byte-identical');

    // Slot freed — the next stream is welcome. The server decrements on
    // res 'close', which can land a beat after the client sees the last
    // byte, so poll briefly instead of asserting the first attempt.
    let cStatus = 0;
    for (let i = 0; i < 20 && cStatus !== 200; i++) {
      await sleep(100);
      const c = await fetch(`${srv.baseUrl}/media/shared/c.bin`, { headers: fedHeaders(keys.conc.key) });
      cStatus = c.status;
      if (cStatus === 200) { await c.arrayBuffer(); }
    }
    assert.equal(cStatus, 200);
  });

  test('expiry: rejected in the past, enforced wall-wide, renewable, clearable', async () => {
    // The ticket read below needs the endpoint up. The server starts it
    // after it starts listening, and this suite does not wait for the scan.
    await waitForFederationEndpoint(srv, { token: adminToken });

    // A past date never mints.
    const past = await fetch(`${srv.baseUrl}/api/v1/admin/federation/keys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-access-token': adminToken },
      body: JSON.stringify({ name: 'past', vpaths: ['shared'], expiresAt: new Date(Date.now() - 60_000).toISOString() }),
    });
    assert.equal(past.status, 400);

    // Mint a key that dies in ~2s (skew between this process and the
    // spawned server is millisecond-scale; the margins here are seconds).
    const iso = new Date(Date.now() + 2000).toISOString();
    const k = await mintKey('shortlived', { streamKbps: 0, dailyMb: 0, maxStreams: 0, expiresAt: iso });
    // Stored form drops sub-seconds; response and ticket both carry it.
    const expectIso = `${iso.slice(0, 19)}Z`;
    assert.equal(k.expiresAt, expectIso);
    assert.equal(parseFederationTicket(k.ticket).expiresAt, expectIso);

    // Alive before the cutoff…
    const alive = await fetch(`${srv.baseUrl}/api/v1/federation/health`, { headers: fedHeaders(k.key) });
    assert.equal(alive.status, 200);

    // …dead everywhere after it: the light surface too, not just media.
    await sleep(4000);
    const deadHealth = await fetch(`${srv.baseUrl}/api/v1/federation/health`, { headers: fedHeaders(k.key) });
    assert.equal(deadHealth.status, 401);
    const deadMedia = await fetch(`${srv.baseUrl}/media/shared/q.bin`, { headers: fedHeaders(k.key) });
    assert.equal(deadMedia.status, 401);
    const row = (await listKeys()).find((r) => r.id === k.id);
    assert.equal(row.expired, 1);

    // Renewal: a new future date through the limits route re-arms the key.
    const renew = await fetch(`${srv.baseUrl}/api/v1/admin/federation/keys/${k.id}/limits`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-access-token': adminToken },
      body: JSON.stringify({ streamKbps: 0, dailyMb: 0, maxStreams: 0, expiresAt: new Date(Date.now() + 3600_000).toISOString() }),
    });
    assert.equal(renew.status, 200);
    const renewed = await fetch(`${srv.baseUrl}/api/v1/federation/health`, { headers: fedHeaders(k.key) });
    assert.equal(renewed.status, 200);

    // Clearing to null = never; omitting the field leaves expiry alone.
    const clear = await fetch(`${srv.baseUrl}/api/v1/admin/federation/keys/${k.id}/limits`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-access-token': adminToken },
      body: JSON.stringify({ streamKbps: 0, dailyMb: 0, maxStreams: 0, expiresAt: null }),
    });
    assert.equal(clear.status, 200);
    const cleared = (await listKeys()).find((r) => r.id === k.id);
    assert.equal(cleared.expires_at, null);
    assert.equal(cleared.expired, 0);
  });

  test('a guest of a key shares its concurrent-stream cap', async () => {
    // Same recipe as the maxStreams test above: 200 KiB at 800 kbps holds
    // the one slot for ~1s, and the guest asks while the key's stream is
    // mid-body. Same pool, not a pool of its own.
    const k = await mintKey('shared-pool', { maxStreams: 1, streamKbps: 800, dailyMb: 0 });
    const secret = JSON.parse(await fs.readFile(path.join(srv.tmpDir, 'config.json'), 'utf8')).secret;
    const guest = jwt.sign({ federationGuest: true, federationKeyId: k.id }, secret, { expiresIn: '1h' });

    const holder = await fetch(`${srv.baseUrl}/media/shared/c.bin`, { headers: fedHeaders(k.key) });
    assert.equal(holder.status, 200);
    await sleep(150);
    const second = await fetch(`${srv.baseUrl}/media/shared/c.bin?token=${guest}`);
    assert.equal(second.status, 429);
    assert.match((await second.json()).error, /concurrent/i);
    assert.ok(Buffer.from(await holder.arrayBuffer()).equals(FILE_CONC), 'the held stream is intact');

    // Slot freed → the guest streams (the decrement lands on 'close', a
    // beat after the last byte, so poll briefly).
    let status = 0;
    for (let i = 0; i < 20 && status !== 200; i++) {
      await sleep(100);
      const r = await fetch(`${srv.baseUrl}/media/shared/c.bin?token=${guest}`);
      status = r.status;
      await r.arrayBuffer();
    }
    assert.equal(status, 200, 'the guest gets the freed slot');
  });

  test('a key\'s holder reads its own caps and today\'s use in /api/ and health; a guest reads the same pool; a local user gets none', async () => {
    const MiB = 1024 * 1024;
    const k = await mintKey('holder', { streamKbps: 1234, dailyMb: 3, maxStreams: 2, allowCopies: false });
    const allowanceOf = async (headers, route = '/api/') => {
      const r = await fetch(`${srv.baseUrl}${route}`, { headers });
      assert.equal(r.status, 200, route);
      const j = await r.json();
      return route === '/api/' ? j.user.federationAllowance : j.allowance;
    };

    const first = await allowanceOf(fedHeaders(k.key));
    assert.deepEqual(Object.keys(first).sort(), ['activeStreams', 'allowCopies', 'dailyMb', 'day', 'maxStreams',
      'remainingTodayBytes', 'resetsInSeconds', 'streamKbps', 'usedTodayBytes'], 'built field by field — nothing internal rides along');
    assert.deepEqual(
      { streamKbps: first.streamKbps, dailyMb: first.dailyMb, maxStreams: first.maxStreams, allowCopies: first.allowCopies },
      { streamKbps: 1234, dailyMb: 3, maxStreams: 2, allowCopies: false });
    assert.match(first.day, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(Number.isInteger(first.usedTodayBytes) && first.usedTodayBytes >= 0);
    assert.equal(first.remainingTodayBytes, 3 * MiB - first.usedTodayBytes);
    assert.ok(first.resetsInSeconds >= 1 && first.resetsInSeconds <= 24 * 3600);
    assert.equal(first.activeStreams, 0);

    // A pull moves the figure, and health tells the same story as /api/.
    const pull = await fetch(`${srv.baseUrl}/media/shared/c.bin`, { headers: fedHeaders(k.key) });
    assert.equal(pull.status, 200);
    await pull.arrayBuffer();
    const later = await allowanceOf(fedHeaders(k.key), '/api/v1/federation/health');
    assert.ok(later.usedTodayBytes >= first.usedTodayBytes + FILE_CONC.length,
      `used ${later.usedTodayBytes} should cover the earlier ${first.usedTodayBytes} plus the ${FILE_CONC.length}B pull`);
    assert.equal(later.remainingTodayBytes, 3 * MiB - later.usedTodayBytes);
    assert.equal(later.dailyMb, 3);

    // A guest of the key draws on the key's pool, so it reads the same one.
    const secret = JSON.parse(await fs.readFile(path.join(srv.tmpDir, 'config.json'), 'utf8')).secret;
    const guest = jwt.sign({ federationGuest: true, federationKeyId: k.id }, secret, { expiresIn: '1h' });
    const viaGuest = await allowanceOf({ 'x-access-token': guest });
    assert.equal(viaGuest.dailyMb, 3);
    assert.ok(viaGuest.usedTodayBytes >= later.usedTodayBytes, 'the key\'s figure, not a pool of the guest\'s own');

    // An edit shows on the next read; a field left out stays as it was.
    const edit = await fetch(`${srv.baseUrl}/api/v1/admin/federation/keys/${k.id}/limits`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-access-token': adminToken },
      body: JSON.stringify({ streamKbps: 0, dailyMb: 0, maxStreams: 0 }),
    });
    assert.equal(edit.status, 200);
    const open = await allowanceOf(fedHeaders(k.key));
    assert.deepEqual(
      { streamKbps: open.streamKbps, dailyMb: open.dailyMb, maxStreams: open.maxStreams, allowCopies: open.allowCopies },
      { streamKbps: 0, dailyMb: 0, maxStreams: 0, allowCopies: false });
    assert.equal(open.remainingTodayBytes, null, 'no daily quota, nothing to count down');

    // A local account has no key: neither route carries an allowance.
    const mine = await (await fetch(`${srv.baseUrl}/api/`, { headers: { 'x-access-token': adminToken } })).json();
    assert.equal(mine.user.federation, false);
    assert.ok(!('federationAllowance' in mine.user));
    const health = await (await fetch(`${srv.baseUrl}/api/v1/federation/health`, { headers: { 'x-access-token': adminToken } })).json();
    assert.ok(!('allowance' in health));
  });

  test('the allowance counts the key\'s open streams while they run', async () => {
    // Same recipe as the maxStreams test: 200 KiB at 800 kbps holds the
    // stream open for about a second.
    const k = await mintKey('holder-live', { streamKbps: 800, dailyMb: 0, maxStreams: 0 });
    const streaming = await fetch(`${srv.baseUrl}/media/shared/c.bin`, { headers: fedHeaders(k.key) });
    assert.equal(streaming.status, 200);
    await sleep(150);
    const during = await (await fetch(`${srv.baseUrl}/api/v1/federation/health`, { headers: fedHeaders(k.key) })).json();
    assert.equal(during.allowance.activeStreams, 1);
    assert.ok(Buffer.from(await streaming.arrayBuffer()).equals(FILE_CONC));
    // The slot is released on 'close', a beat after the last byte.
    let open = 1;
    for (let i = 0; i < 20 && open !== 0; i++) {
      await sleep(100);
      open = (await (await fetch(`${srv.baseUrl}/api/`, { headers: fedHeaders(k.key) })).json()).user.federationAllowance.activeStreams;
    }
    assert.equal(open, 0);
  });

  test('revoking a key with unflushed usage drops it cleanly (no FK error loop, no orphan row)', async () => {
    const k = await mintKey('revoke-me', { streamKbps: 0, dailyMb: 0, maxStreams: 0 });
    const r = await fetch(`${srv.baseUrl}/media/shared/c.bin`, { headers: fedHeaders(k.key) });
    assert.equal(r.status, 200);
    await r.arrayBuffer();
    // Revoke while the accumulator (200ms flush) likely still holds bytes.
    const del = await fetch(`${srv.baseUrl}/api/v1/admin/federation/keys/${k.id}`, {
      method: 'DELETE', headers: { 'x-access-token': adminToken },
    });
    assert.equal(del.status, 200);
    await sleep(800); // several flush intervals
    // The server is still healthy, and nothing was written for the dead key
    // (the usage rows cascade with the key; a late flush must not re-create one).
    const db = new DatabaseSync(path.join(srv.tmpDir, 'db', 'mstream.db'), { readOnly: true });
    try {
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM federation_key_usage WHERE key_id = ?').get(k.id).n, 0);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM federation_keys WHERE id = ?').get(k.id).n, 0);
    } finally { db.close(); }
    const health = await fetch(`${srv.baseUrl}/api/v1/federation/health`, { headers: fedHeaders(k.key) });
    assert.equal(health.status, 401);
  });

  test('a HEAD through the parent\'s stream proxy costs the key one byte, not the file, and gives its slot back', async () => {
    // The parent's byte proxy with this server as the peer, dialed over
    // loopback HTTP with the key — what fedFetch does over the bridge.
    const k = await mintKey('head-probe', { streamKbps: 0, dailyMb: 0, maxStreams: 1 });
    const app = express();
    app.get('/stream/*path', (req, res) => relayPeerMedia(req, res, {
      remotePath: req.params.path.map(encodeURIComponent).join('/'),
      peerLabel: 'peer \'loopback\'',
      fetchMedia: (apiPath, opts) => fetch(srv.baseUrl + apiPath, {
        ...opts, headers: { ...(opts.headers || {}), 'x-federation-key': k.key },
      }),
    }));
    app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));
    const proxy = http.createServer(app);
    await listenOnFreePort(proxy);
    const viaProxy = (file, method = 'GET') => fetch(`http://127.0.0.1:${proxy.address().port}/stream/shared/${file}`, { method });
    const usedToday = async () => (await (await fetch(`${srv.baseUrl}/api/v1/federation/health`, { headers: fedHeaders(k.key) })).json()).allowance.usedTodayBytes;
    try {
      // Why the proxy does not pass a HEAD on: a key may GET /media, not HEAD it.
      const direct = await fetch(`${srv.baseUrl}/media/shared/q.bin`, { method: 'HEAD', headers: fedHeaders(k.key) });
      assert.equal(direct.status, 403);

      const before = await usedToday();
      const probe = await viaProxy('q.bin', 'HEAD');
      assert.equal(probe.status, 200);
      assert.equal(probe.headers.get('content-length'), String(FILE_QUOTA.length), 'the file\'s size');
      assert.equal(probe.headers.get('accept-ranges'), 'bytes');
      assert.ok(probe.headers.get('etag'));
      assert.equal(probe.headers.get('content-range'), null);
      const cost = (await usedToday()) - before;
      assert.ok(cost < 16 * KiB, `the probe cost the key ${cost} bytes; the file is ${FILE_QUOTA.length}`);

      // An empty file has no first byte; its HEAD still says length 0.
      const empty = await viaProxy('e.bin', 'HEAD');
      assert.equal(empty.status, 200);
      assert.equal(empty.headers.get('content-length'), '0');

      // maxStreams 1: the probes' slot came back, so the file streams. The
      // peer frees it on 'close', a beat after the last byte.
      let got = null;
      for (let i = 0; i < 20 && !got; i++) {
        const r = await viaProxy('q.bin');
        if (r.status === 200) { got = Buffer.from(await r.arrayBuffer()); } else { await r.arrayBuffer(); await sleep(100); }
      }
      assert.ok(got?.equals(FILE_QUOTA), 'a GET through the proxy after the probes is the whole file');
    } finally {
      await new Promise((resolve) => proxy.close(resolve));
    }
  });

  test('streamKbps paces the download without corrupting it', async () => {
    // 300 KiB at 800 kbps (100 KiB/s): ~1s of burst + ~2s paced ⇒ expect
    // roughly 2s. Assert only a 1s floor — wide margins on purpose
    // (loaded CI runners stretch time; they never compress it).
    const started = Date.now();
    const r = await fetch(`${srv.baseUrl}/media/shared/t.bin`, { headers: fedHeaders(keys.throttle.key) });
    assert.equal(r.status, 200);
    const body = Buffer.from(await r.arrayBuffer());
    const elapsed = Date.now() - started;

    assert.ok(body.equals(FILE_THROTTLE), 'throttled body should be byte-identical');
    assert.ok(elapsed >= 1000,
      `300 KiB at 100 KiB/s should take well over 1s, finished in ${elapsed}ms`);
  });
});
