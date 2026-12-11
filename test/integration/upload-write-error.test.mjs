/**
 * An upload whose destination cannot be written (here: the name of an
 * existing directory, so createWriteStream fails with EISDIR) used to emit
 * an unhandled 'error' on the write stream and take the whole server down.
 * It must fail that one request and keep serving.
 *
 * Runs under this Node, and under bun where installed: the shipped binaries
 * are Bun builds.
 */

import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../helpers/server.mjs';
import { BUN_BIN, noBun } from '../helpers/bun.mjs';

function scenario(execPath) {
  let server, token, uploadRoot;

  before(async () => {
    uploadRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mstream-upload-'));
    await fs.mkdir(path.join(uploadRoot, 'clash'));
    server = await startServer({
      execPath,
      dlnaMode: 'disabled',
      waitForScan: false,
      extraFolders: { uploads: uploadRoot },
      users: [{ username: 'paul', password: 'p', admin: true, vpaths: ['uploads'] }],
    });
    const r = await fetch(`${server.baseUrl}/api/v1/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'paul', password: 'p' }),
    });
    token = (await r.json()).token;
  });

  after(async () => {
    if (server) { await server.stop(); }
    await fs.rm(uploadRoot, { recursive: true, force: true }).catch(() => {});
  });

  test('uploading onto a directory name does not crash the server', async () => {
    const fd = new FormData();
    fd.append('file', new Blob(['hello']), 'clash');
    const up = await fetch(`${server.baseUrl}/api/v1/file-explorer/upload`, {
      method: 'POST',
      headers: { 'x-access-token': token, 'data-location': 'uploads' },
      body: fd,
    }).catch(() => null); // the connection is dropped when the server dies

    assert.equal(up?.status, 500, 'the failed upload gets an error response');
    assert.equal(server.proc.exitCode, null, 'server process must still be running');
    const alive = await fetch(`${server.baseUrl}/api/v1/file-explorer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-access-token': token },
      body: JSON.stringify({ directory: 'uploads' }),
    });
    assert.equal(alive.status, 200);
  });
}

describe('upload write errors (node)', { timeout: 60_000 }, () => scenario(process.execPath));
describe('upload write errors (bun)', { skip: noBun, timeout: 60_000 }, () => scenario(BUN_BIN));
