/**
 * An OS that hands out the ports a test names, for what a listener does when
 * it is given one fetch refuses (src/util/fetch-ports.js).
 *
 * Binding the listed ports themselves would depend on the machine: most are
 * below 1024, and any of them may be taken. So the OS is played: a listener
 * that asks for any port gets a real one from the real listen(), and is then
 * made to report a listed one.
 */

import net from 'node:net';

// The OS, handing out `ports` first, for as long as `fn` runs. A listener
// that asks for any port gets a real one from the real listen(), and reports
// the next of `ports` in its place until it is closed. Resolves with what
// `fn` did, with each listener that was handed one of `ports`, and with the
// ports the OS really gave out, in order.
export async function whileTheOsHandsOut(ports, fn) {
  const queue = [...ports];
  const handed = [];
  const real = [];
  const realListen = net.Server.prototype.listen;
  const realAddress = net.Server.prototype.address;
  net.Server.prototype.listen = function listen(...args) {
    if (args[0] === 0) {
      this.once('listening', () => real.push(realAddress.call(this).port));
      if (queue.length > 0) {
        const entry = { said: queue.shift(), closed: false };
        handed.push(entry);
        this.address = () => ({ ...realAddress.call(this), port: entry.said });
        this.once('close', () => { delete this.address; entry.closed = true; });
      }
    }
    return realListen.apply(this, args);
  };
  try {
    return { result: await fn(), handed, real };
  } finally {
    net.Server.prototype.listen = realListen;
  }
}
