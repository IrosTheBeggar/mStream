// One HTTP request down a socket, its request line sent as it is written:
// fetch, like every HTTP client, tidies a path before it sends it.
//
//   await rawRequest(port, '/admin//')                       -> { status, location }
//   await rawRequest(port, '/admin//', { method: 'HEAD' })
//   await rawRequest(port, '/admin/index.js', {
//     headers: { 'X-Forwarded-For': '8.8.8.8' },
//     bodyBytes: 512,                                         -> { status, location, body }
//   })
//
// `location` is the Location header, or undefined. `body` is there when
// `bodyBytes` asks for it: the first bytes of the body, one character a byte.
//
// It answers as soon as the response head is in (and those first bytes of the
// body), without waiting for the server to hang up, which bun does not always
// do once it has answered. A server may hang up without a word on a request
// line it cannot read: that is { status: null }. No answer at all in ten
// seconds is a failure.

import net from 'node:net';

export function rawRequest(port, target, { method = 'GET', headers = {}, bodyBytes = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let sent = false;
    let settled = false;
    let quiet;
    const settle = (fn, value) => {
      if (settled) { return; }
      settled = true;
      clearTimeout(deadline);
      clearTimeout(quiet);
      sock.destroy();
      fn(value);
    };
    const answer = (status, location, body) => (bodyBytes > 0 ? { status, location, body } : { status, location });

    const sock = net.connect(port, '127.0.0.1', () => {
      sent = true;
      sock.write([
        `${method} ${target} HTTP/1.1`,
        'Host: localhost',
        'Accept-Encoding: identity',
        ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
        'Connection: close',
        '', '',
      ].join('\r\n'), 'latin1');
    });
    const deadline = setTimeout(
      () => settle(reject, new Error(`no answer to ${method} ${JSON.stringify(target)} within 10s`)), 10_000);

    // Settles once enough is in; `over` says nothing more will come.
    const look = (over) => {
      const all = Buffer.concat(chunks).toString('latin1');
      const end = all.indexOf('\r\n\r\n');
      if (end === -1) {
        if (over) { settle(resolve, answer(null, undefined, '')); }
        return;
      }
      const lines = all.slice(0, end).split('\r\n');
      const header = (name) => {
        const line = lines.slice(1).find((l) => l.toLowerCase().startsWith(`${name}:`));
        return line === undefined ? undefined : line.slice(name.length + 1).trim();
      };
      const body = all.slice(end + 4);
      const length = header('content-length');
      const wanted = method === 'HEAD' ? 0 : Math.min(bodyBytes, length === undefined ? bodyBytes : Number(length));
      if (body.length < wanted && !over) {
        // A body of unknown length on a connection left open: what has come
        // by the time it goes quiet is the answer.
        if (length === undefined) {
          clearTimeout(quiet);
          quiet = setTimeout(() => look(true), 500);
        }
        return;
      }
      settle(resolve, answer(Number(lines[0].split(' ')[1]), header('location'), body.slice(0, bodyBytes)));
    };

    sock.on('data', (chunk) => { chunks.push(chunk); look(false); });
    // A server that is not there is a failure; a connection it dropped is not.
    sock.on('error', (err) => (sent ? look(true) : settle(reject, err)));
    sock.on('close', () => look(true));
  });
}
