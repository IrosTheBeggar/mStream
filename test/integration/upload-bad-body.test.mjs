/**
 * An upload whose body cannot be read fails that one request, not the server.
 *
 * busboy reports a body it cannot parse with an 'error' event: one that
 * stops before its closing boundary (a client that gave up half way, or sent
 * nothing at all), or a part header it cannot read. It ends the part it was
 * reading with an 'error' of its own as well. Nobody listened for either, so
 * a single such request was an uncaught exception and the server process
 * exited.
 *
 * A connection that closes mid-body crashed nothing, but pipe() does not pass
 * a closed source on: busboy waited for the rest for ever, with the file it
 * was writing held open. That upload is now given up on, which shows as the
 * same line in the log.
 *
 * Giving up on a part ends the file it was being written to. Ends, not
 * destroys: Node reports a write stream destroyed with a write in flight as
 * a failed write, and the handler logged every upload a client abandoned as
 * "Upload write failed", as if the disk were at fault.
 *
 * FormData cannot build a broken body, so every request here is written by
 * hand. The server has no users: that is the configuration where anybody who
 * can reach it may upload.
 *
 * Runs under this Node, and under bun where installed: the shipped binaries
 * are Bun builds, and all of this rests on when a runtime's streams say
 * 'error', 'end' and 'close'.
 */

import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../helpers/server.mjs';
import { BUN_BIN, noBun } from '../helpers/bun.mjs';

const BOUNDARY = 'XBOUNDARY';
const part = (filename, body) =>
  `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n${body}`;
const CLOSING = `\r\n--${BOUNDARY}--\r\n`;
// Larger than one socket write, so "mid-file" is really mid-file.
const BIG = 'x'.repeat(300 * 1024);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(check, what, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const got = await check();
    if (got) { return got; }
    if (Date.now() > deadline) { assert.fail(`timed out waiting for ${what}`); }
    await sleep(50);
  }
}

function scenario(execPath) {
  let server;
  let uploadRoot;

  before(async () => {
    uploadRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mstream-upload-bad-body-'));
    server = await startServer({
      execPath,
      dlnaMode: 'disabled',
      waitForScan: false,
      extraFolders: { uploads: uploadRoot },
    });
  });

  after(async () => {
    if (server) { await server.stop(); }
    if (uploadRoot) { await fs.rm(uploadRoot, { recursive: true, force: true }).catch(() => {}); }
  });

  // One upload request, written by hand. `chunks` is the body as sent;
  // `declaredLength` lets Content-Length promise more than that. `dropWhen`
  // makes the client hang up instead of finishing: the request is cut once
  // that promise resolves.
  function post({ chunks, declaredLength = null, dropWhen = null }) {
    const sent = chunks.reduce((n, c) => n + Buffer.byteLength(c), 0);
    return new Promise((resolve, reject) => {
      const req = http.request(`${server.baseUrl}/api/v1/file-explorer/upload`, {
        method: 'POST',
        headers: {
          'data-location': 'uploads',
          'content-type': `multipart/form-data; boundary=${BOUNDARY}`,
          'content-length': declaredLength ?? sent,
        },
      }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (d) => { body += d; });
        res.on('end', () => resolve({ status: res.statusCode, body }));
      });
      // A server that died shows here, as a reset connection.
      req.on('error', reject);
      req.setTimeout(10_000, () => { req.destroy(new Error('no answer within 10 s')); });
      for (const chunk of chunks) { req.write(chunk); }
      if (!dropWhen) { req.end(); return; }
      dropWhen().then(() => { req.destroy(); resolve({ dropped: true }); }, reject);
    });
  }

  const refused = (res) => {
    assert.equal(res.status, 400, `answered ${res.status} ${res.body}`);
    assert.deepEqual(JSON.parse(res.body), { error: 'Malformed upload' });
    assert.equal(server.proc.exitCode, null, 'the server process is still running');
  };

  // The server's recent log lines that contain `needle`.
  async function logLines(needle) {
    const r = await fetch(`${server.baseUrl}/api/v1/admin/logs/recent`);
    assert.equal(r.status, 200);
    const { entries } = await r.json();
    return entries.map((e) => String(e.message ?? '')).filter((m) => m.includes(needle));
  }
  // The handler's own line about a body it could not read.
  const UNREADABLE = 'could not be read';

  test('a body cut off in the middle of a file is refused', async () => {
    refused(await post({ chunks: [part('cut.bin', BIG)] }));
  });

  test('an empty body is refused', async () => {
    refused(await post({ chunks: [] }));
  });

  test('a body that stops before its first part is refused', async () => {
    refused(await post({ chunks: [`--${BOUNDARY.slice(0, 4)}`] }));
  });

  test('a part header that cannot be parsed is refused', async () => {
    refused(await post({ chunks: [`--${BOUNDARY}\r\nContent Disposition form-data\r\n\r\nbody`, CLOSING] }));
  });

  test('a whole file followed by one cut off: refused, and the whole one is kept', async () => {
    refused(await post({ chunks: [part('whole.txt', 'all of it'), '\r\n', part('second.bin', BIG)] }));
    assert.equal(await fs.readFile(path.join(uploadRoot, 'whole.txt'), 'utf8'), 'all of it');
  });

  test('a connection that drops mid-file: the upload is given up on, not left waiting', async () => {
    const before = (await logLines(UNREADABLE)).length;
    const target = path.join(uploadRoot, 'dropped.bin');
    const res = await post({
      chunks: [part('dropped.bin', BIG)],
      declaredLength: 5 * 1024 * 1024,
      // Hang up once the server has begun writing the file.
      dropWhen: () => waitFor(() => fs.stat(target).then((s) => s.size > 0, () => false), 'the upload to start arriving'),
    });
    assert.deepEqual(res, { dropped: true });

    // Without the handler nothing ever ends busboy here, and nothing is logged.
    await waitFor(async () => (await logLines(UNREADABLE)).length > before, 'the abandoned upload to be given up on');
    assert.equal(server.proc.exitCode, null, 'the server process is still running');
  });

  test('after all of that, a good upload still goes through', async () => {
    const res = await post({ chunks: [part('fine.txt', 'fine'), CLOSING] });
    assert.equal(res.status, 200, `answered ${res.status} ${res.body}`);
    assert.deepEqual(JSON.parse(res.body), {});
    assert.equal(await fs.readFile(path.join(uploadRoot, 'fine.txt'), 'utf8'), 'fine');
  });

  // Last, so that a line about any of the uploads above has had time to land.
  test('and none of them was logged as a failed write', async () => {
    assert.deepEqual(await logLines('Upload write failed'), []);
  });
}

describe('upload: a body that cannot be read (node)', { timeout: 120_000 }, () => scenario(process.execPath));
describe('upload: a body that cannot be read (bun)', { skip: noBun, timeout: 120_000 }, () => scenario(BUN_BIN));
