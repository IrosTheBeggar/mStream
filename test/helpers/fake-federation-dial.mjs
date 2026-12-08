/**
 * A stand-in for src/state/federation.js as state/federation-client.js uses
 * it: connectToPeer(), without iroh. The connection it returns opens each
 * bi-stream as a TCP connection to a loopback port, so the client's bridge
 * pumps real bytes to whatever listens there (a stand-in for the peer's web
 * server), and every dial is kept. The peer's "ticket" is that port.
 * Map the module here with module.registerHooks before federation-client.js
 * is first imported (federation-client-bridge.test.mjs).
 */

import net from 'node:net';

// Every dial, in order: { ticket, apiKey, conn }. conn.closed says whether
// the client hung it up.
export const dials = [];

// One stream over one TCP connection, in the shapes iroh's halves have:
// read() resolves with a byte array, empty at the end, and writeAll() takes
// one.
function biOver(hop) {
  const incoming = hop[Symbol.asyncIterator]();
  const destroyed = () => { hop.destroy(); return Promise.resolve(); };
  return {
    recv: {
      async read() {
        const { value, done } = await incoming.next();
        return done ? [] : Array.from(value);
      },
      stop: destroyed,
    },
    send: {
      writeAll: (bytes) => new Promise((resolve, reject) => {
        hop.write(Buffer.from(bytes), (err) => (err ? reject(err) : resolve()));
      }),
      finish() { hop.end(); return Promise.resolve(); },
      reset: destroyed,
    },
  };
}

class Connection {
  constructor(port) {
    this.port = port;
    this.closed = false;
    this.hops = new Set();
  }

  openBi() {
    if (this.closed) { return Promise.reject(new Error('connection closed')); }
    return new Promise((resolve, reject) => {
      const hop = net.connect({ host: '127.0.0.1', port: this.port });
      hop.once('error', reject);
      hop.once('connect', () => {
        hop.off('error', reject);
        // From here a failure reaches the pumps through read() and writeAll().
        hop.on('error', () => {});
        this.hops.add(hop);
        hop.once('close', () => this.hops.delete(hop));
        resolve(biOver(hop));
      });
    });
  }

  // As closing a QUIC connection does, this ends every stream on it.
  close() {
    this.closed = true;
    for (const hop of this.hops) { hop.destroy(); }
  }
}

export function connectToPeer(ticket, apiKey) {
  const conn = new Connection(Number(ticket));
  dials.push({ ticket, apiKey, conn });
  return Promise.resolve(conn);
}
