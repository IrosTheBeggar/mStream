// Fixture for test/integration/harness-boot-failure.test.mjs — NOT a test
// file itself (no .test.mjs suffix, so `npm test` never collects it).
//
// The test loads this into the process the harness spawns as its server
// (NODE_OPTIONS=--import), ahead of cli-boot-wrapper.js, which it never lets
// run. Each mode stands in for one way a boot goes wrong, with the same two
// lines written first so the test can look for them in the harness's report:
//
//   never-listens     alive, and nothing on the port
//   answers-503       on the port, answering 503 to everything
//   accepts-only      on the port, taking requests and never answering them
//   exits             gone at once, with exit code 3
//   dies-mid-request  ready as far as a GET can tell, and gone with exit code
//                     3, nothing sent back, on the first request that is not
//                     one (the harness's first is the PUT that creates a user).
//                     Ready to the harness means the server's own instance id
//                     on /api/: this mode writes one into its config file
//                     before it listens, as config.js does, and answers with it
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';

const mode = process.env.HARNESS_STAND_IN;
const configPath = process.argv[process.argv.indexOf('-j') + 1];
const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
const { port, address } = config;

console.log(`stand-in (${mode}): a line on stdout`);
console.error(`stand-in (${mode}): a line on stderr`);

if (mode === 'exits') {
  process.exit(3);
}

if (mode === 'answers-503') {
  http.createServer((req, res) => {
    res.writeHead(503, { 'Content-Type': 'text/plain' });
    res.end('stand-in: still\nstarting up\n');
  }).listen(port, address);
} else if (mode === 'accepts-only') {
  const held = new Set();
  net.createServer((socket) => { held.add(socket); socket.on('error', () => held.delete(socket)); }).listen(port, address);
} else if (mode === 'dies-mid-request') {
  const instanceId = crypto.randomUUID();
  config.discovery = { ...config.discovery, mdns: { ...config.discovery?.mdns, instanceId } };
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
  http.createServer((req, res) => {
    if (req.method !== 'GET') { process.exit(3); }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ instanceId }));
  }).listen(port, address);
} else {
  // never-listens: something has to keep the process alive.
  setInterval(() => {}, 60_000);
}

// Never settles, so the entry point (the real server) is never loaded. The
// harness ends this process when it gives up on it.
await new Promise(() => {});
