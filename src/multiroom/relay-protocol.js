// What the main server's relay (src/api/multiroom.js) and the playback
// engine's listener (listener.js) agree on. Its own file so the main server
// can import it without loading the engine.
//
//   browser ── ws ──▶ main server ── loopback ws ──▶ engine
//                     /sendspin?token=…               /sendspin
//
// The main server checks the login on the browser's upgrade, then opens the
// loopback leg with these headers. They are how the engine knows the
// connection came from its own server and for which account: a loopback port
// is open to every program on the machine, and the secret is what tells the
// relay from all of them.

// The WebSocket path, on the public port and on the engine's alike. It is the
// path the Sendspin spec recommends.
export const SENDSPIN_PATH = '/sendspin';

// The engine makes this secret when it starts and reports it to the main
// server over their pipe, in the ready event. It never appears on a command
// line, where other accounts on the machine could read it.
export const SECRET_HEADER = 'x-mstream-relay-secret';
// The account's name, percent-encoded: a header holds Latin-1 only.
export const USER_HEADER = 'x-mstream-user';
// The group the browser asked to join (the `group` parameter of its URL),
// percent-encoded, when it named one.
export const GROUP_HEADER = 'x-mstream-group';

// One WebSocket message is one Noise message, which is at most this long.
// Both legs of the relay and the engine's listener refuse anything longer.
// (Equal to wire.js's MAX_WEBSOCKET_MESSAGE_BYTES; a unit test holds them together.)
export const MAX_MESSAGE_BYTES = 65535;

/**
 * Answer a WebSocket upgrade that is not being taken with a plain HTTP status,
 * and let go of its socket. `socket` is what the 'upgrade' event handed over.
 *
 * The socket is destroyed as soon as the answer is out. Ending it is not
 * enough: an upgrade's socket has no HTTP timeout any more, and one whose
 * peer never closes its own side would stay open for as long as the peer
 * liked. That peer has not logged in to anything.
 */
export function refuseUpgrade(socket, status, text) {
  socket.on('error', () => { /* the caller hung up first; there is nobody left to answer */ });
  socket.once('finish', () => socket.destroy());
  // And if the answer never gets out (a peer that takes nothing), not for ever either.
  const giveUp = setTimeout(() => socket.destroy(), REFUSAL_FLUSH_MS);
  giveUp.unref?.();
  socket.once('close', () => clearTimeout(giveUp));
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}
const REFUSAL_FLUSH_MS = 5000;

/** Is this upgrade request for the Sendspin endpoint? The query does not matter. */
export function isSendspinPath(url) {
  if (typeof url !== 'string') { return false; }
  const q = url.indexOf('?');
  return (q < 0 ? url : url.slice(0, q)) === SENDSPIN_PATH;
}
