// Child-process fixture for test/unit/free-port.test.mjs. Runs under Node OR
// Bun: src/util/fetch-ports.js's listener on the runtime's own net.Server,
// handed listed ports by a played OS (helpers/fake-os-ports.mjs), and then
// called with the runtime's own fetch. The listener is a net.Server that
// answers HTTP itself, which is what the federation client's bridge is (and
// Bun's http.Server is not a net.Server).
//
// Prints ONE JSON line:
//   moved:   the ports the listener was handed, whether it was closed on
//            each, whether it listens where it says it does, and what fetch
//            got from it there;
//   gaveUp:  what it said of an OS that hands out nothing else, how many
//            ports it asked for, and whether it was left listening.
import net from 'node:net';
import { FETCH_REFUSES, fetchRefuses, listenOnFetchablePort } from '../../src/util/fetch-ports.js';
import { whileTheOsHandsOut } from '../helpers/fake-os-ports.mjs';

const answering = () => net.createServer((socket) => {
  socket.on('error', () => {});
  socket.once('data', () => socket.end('HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\nhere'));
});
const shut = (server) => new Promise((resolve) => { if (server.listening) { server.close(() => resolve()); } else { resolve(); } });

const out = { runtime: process.versions.bun ? 'bun' : 'node' };

{
  const server = answering();
  const { result: port, handed } = await whileTheOsHandsOut([6665, 6666, 6667], () => listenOnFetchablePort(server));
  out.moved = {
    said: handed.map((h) => h.said),
    closedOnEach: handed.every((h) => h.closed),
    refusedPort: fetchRefuses(port),
    listening: server.listening,
    portIsTheServers: server.address().port === port,
    fetched: await (await fetch(`http://127.0.0.1:${port}/`)).text(),
  };
  await shut(server);
}

{
  const server = answering();
  const { result: message, handed } = await whileTheOsHandsOut(FETCH_REFUSES.slice(-20), () => listenOnFetchablePort(server).then(
    (port) => `it settled on ${port}`,
    (err) => err.message.replace(/\d+\)$/, 'N)'),
  ));
  out.gaveUp = { message, asked: handed.length, leftListening: server.listening };
  await shut(server);
}

console.log(JSON.stringify(out));
