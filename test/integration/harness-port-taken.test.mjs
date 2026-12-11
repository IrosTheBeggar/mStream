/**
 * The test-server harness (test/helpers/server.mjs) starts a server again, on
 * another port, when the port it picked is taken before the server binds it.
 *
 * What went wrong before: findFreePort() asks the OS for a free port and
 * closes its probe, and the server binds that number a second or more later.
 * `node --test` runs files side by side, each starting servers. In a CI run of
 * PR #1180 (2026-12-08) something else held port 39561 by the time a server
 * reached it: the server exited ("mStream fatal: port 39561 already in use")
 * and its suite's 20 tests were cancelled. Before it did, what held the port
 * had passed the harness's readiness and scan waits in its place, which only
 * another mStream server can do. Only the harness's PUT of the suite's user
 * found that out.
 *
 * Here the test holds a port itself and makes it the harness's first pick
 * (startServer's pickPort option), so the race goes the same way every run.
 * It holds it three ways: with a listener that answers like another mStream
 * server, which is what happened in CI; like another mStream server that has
 * users, which answers a request without a token 401; and with one that drops
 * every connection. Each time the harness must give that port up and hand
 * back a server on another one, its own (it answers /api/ with the id it
 * wrote into its config file), with no temp folder left behind by the try
 * that failed. A server of the harness's own that has a user when it boots
 * answers 401 too, and is ready all the same. A port the caller names is not
 * given up for another: a taken one fails with the server's own message.
 *
 * The real server boots in every case, under Node and under Bun: what the
 * harness goes by is what the server writes when its port is taken, the id it
 * answers /api/ with, and what it writes once it is listening.
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../helpers/server.mjs';
import { findFreePort, listenOnFreePort } from '../helpers/free-port.mjs';
import { BUN_BIN, noBun } from '../helpers/bun.mjs';

// What another mStream server answers on /api/: its own instance id.
const ANOTHER_ID = 'another-server';

// Holds a port and answers every request there as another server would.
const anotherServer = () => http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ server: 'another', instanceId: ANOTHER_ID }));
});

// Holds a port and answers every request as another server that has users
// answers one without a token.
const anotherServerWithUsers = () => http.createServer((req, res) => {
  res.writeHead(401, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Authentication Error' }));
});

// Holds a port and drops every connection made to it.
const dropsConnections = () => net.createServer((socket) => socket.destroy());

// Close a holder, with any keep-alive connection a request left open.
const closeHolder = (holder) => new Promise((resolve) => {
  holder.closeAllConnections?.();
  holder.close(() => resolve());
});

// The harness's picks: the held port first, then what findFreePort() finds.
function heldPortFirst(held) {
  const picks = [];
  const pickPort = async () => {
    const port = picks.length === 0 ? held : await findFreePort();
    picks.push(port);
    return port;
  };
  return { pickPort, picks };
}

// The harness's temp folders: one per server it starts, each with the
// config that server was given.
const TMP_PREFIX = 'mstream-test-';
const tmpFolders = () => new Set(fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith(TMP_PREFIX)));

// Folders made since `before` whose server was given `port`. Nothing else
// can be given a port this test holds, so these are the harness's own.
function foldersFor(port, before) {
  return [...tmpFolders()].filter((name) => !before.has(name)).filter((name) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(os.tmpdir(), name, 'config.json'), 'utf8')).port === port;
    } catch {
      return false;   // another file's server, coming or going
    }
  });
}

// The server handed back is the one the harness started: alive, and
// answering /api/ with the id it wrote into its own config file.
async function answersAsItself(server) {
  assert.equal(server.proc.exitCode, null, 'the server handed back is running');
  const r = await fetch(`${server.baseUrl}/api/`);
  assert.equal(r.status, 200);
  const { instanceId } = await r.json();
  const config = JSON.parse(fs.readFileSync(path.join(server.tmpDir, 'config.json'), 'utf8'));
  assert.ok(instanceId, 'it answers with an instance id');
  assert.equal(instanceId, config.discovery.mdns.instanceId, `${server.baseUrl} is the server the harness started`);
}

function scenario(execPath) {
  const boot = (opts) => startServer({ execPath, dlnaMode: 'disabled', waitForScan: false, ...opts });

  for (const [holds, makeHolder] of [
    ['answers like another server', anotherServer],
    ['answers like another server that has users', anotherServerWithUsers],
    ['drops every connection', dropsConnections],
  ]) {
    test(`the port it picked is held by something that ${holds}: it starts the server on another`, { timeout: 120_000 }, async () => {
      const holder = makeHolder();
      const held = await listenOnFreePort(holder);
      const before = tmpFolders();
      const { pickPort, picks } = heldPortFirst(held);
      let server;
      try {
        server = await boot({ pickPort });
        assert.equal(picks.length, 2, `the held port, then one more (picked ${picks.join(', ')})`);
        assert.equal(picks[0], held);
        assert.equal(server.port, picks[1], 'the server is on the second port');
        await answersAsItself(server);
        assert.deepEqual(foldersFor(held, before), [], 'the try on the held port left its temp folder behind');
      } finally {
        await server?.stop();
        await closeHolder(holder);
      }
    });
  }

  test('a server that has a user when it boots answers 401 without a token: it is ready all the same', { timeout: 120_000 }, async () => {
    // A users block in the config goes into the database at the first boot,
    // before the server listens: the same start as a server booted on a state
    // dir that has users (discovery-peer-recs.test.mjs, case 15). Its answer
    // to the harness carries no id; the server's word that it listens is
    // what tells the harness that answer is its own.
    const server = await boot({ extraConfig: { users: { someone: { password: 'not-a-hash', salt: 'not-a-salt', admin: true } } } });
    try {
      assert.equal(server.proc.exitCode, null, 'the server handed back is running');
      assert.equal((await fetch(`${server.baseUrl}/api/`)).status, 401);
    } finally {
      await server.stop();
    }
  });

  test('a port the caller named is not given up for another: taken, it fails with the server\'s own message', { timeout: 120_000 }, async () => {
    const holder = anotherServer();
    const held = await listenOnFreePort(holder);
    const before = tmpFolders();
    const { pickPort, picks } = heldPortFirst(held);
    try {
      const err = await boot({ port: held, pickPort }).then(
        async (server) => {
          await server.stop();
          return assert.fail(`startServer() took what answers on port ${held} for the server it started`);
        },
        (rejected) => rejected);
      assert.match(err.message, /^server exited with code 1\n/);
      assert.match(err.message, new RegExp(`--- server stderr \\(tail\\) ---\\n(.*\\n)*mStream fatal: port ${held} already in use`),
        `the server's own reason:\n${err.message}`);
      assert.deepEqual(picks, [], 'no port was picked: the caller named one');
      assert.deepEqual(foldersFor(held, before), [], 'the failed boot left its temp folder behind');
    } finally {
      await closeHolder(holder);
    }
  });
}

describe('test harness: a port taken before the server binds it (node)', { concurrency: true }, () => {
  scenario(process.execPath);
});

describe('test harness: a port taken before the server binds it (bun)', { concurrency: true, skip: noBun }, () => {
  scenario(BUN_BIN);
});
