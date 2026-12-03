// Stand-in for the main server in test/integration/multiroom-engine.test.mjs:
// a process that owns a real multiroom engine through the real controller
// (src/state/multiroom.js) and the real launcher, under whichever runtime runs
// this file. The suite runs it under Node and under Bun.
//
//   <runtime> multiroom-driver.mjs lifecycle <dataDir>
//       start, ask, kill the engine, see it come back, stop. Prints one line:
//       RESULT {...}
//   <runtime> multiroom-driver.mjs hold <dataDir>
//       start the engine, print "ENGINE <pid>", then stay alive until killed.
//       The suite kills THIS process the hard way and checks the engine goes too.
//   <runtime> multiroom-driver.mjs shipped <config file>
//       the module's own controller instance against a real config file:
//       start by asking, stop. Prints RESULT {...}

import { Writable } from 'node:stream';
import winston from 'winston';
import { createController } from '../../src/state/multiroom.js';

const [scenario, dataDir] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; } };
async function until(check, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = check(); if (v) { return v; } await sleep(25); }
  return null;
}

// Collect what the controller logs; the suite asserts on it.
const logs = [];
winston.configure({
  transports: [new winston.transports.Stream({
    stream: new Writable({ write(chunk, _encoding, done) { logs.push(String(chunk).trim()); done(); } }),
    level: 'debug',
    format: winston.format.printf((info) => `${info.level}: ${info.message}`),
  })],
});

const controller = createController({ enabled: () => true, dataDir: () => dataDir, restartDelaysMs: [150], stopWaitMs: 5000 });

if (scenario === 'hold') {
  await controller.start();
  process.stdout.write(`ENGINE ${controller.status().pid}\n`);
  setInterval(() => {}, 1000);   // stay alive; the suite kills us
} else if (scenario === 'lifecycle') {
  const result = { runtime: process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.version}` };
  try {
    const t0 = Date.now();
    const ping = await controller.request('ping');
    result.startMs = Date.now() - t0;
    result.firstPid = ping.pid;
    result.statusPid = controller.status().pid;
    result.state = (await controller.request('state.get')).state;
    result.engineStatus = await controller.request('status');
    try { await controller.request('no.such.command'); } catch (err) { result.unknownCommand = { message: err.message, status: err.status ?? null }; }

    // the engine dies under us
    process.kill(ping.pid);
    result.sawDown = (await until(() => !controller.status().running, 5000)) === true;
    const back = await until(() => controller.status().running && controller.status().pid !== ping.pid, 10000);
    result.cameBack = back === true;
    result.secondPid = controller.status().pid;
    result.pingAfterRestart = (await controller.request('ping')).pid;
    result.statusAfterRestart = controller.status();

    // stop: the engine saves and exits because its input closed
    const t1 = Date.now();
    await controller.stop();
    result.stopMs = Date.now() - t1;
    result.aliveAfterStop = (await until(() => !alive(result.secondPid), 3000)) === true ? false : alive(result.secondPid);
    result.stayedStopped = !controller.status().running && !controller.status().restartPending;
    result.ok = true;
  } catch (err) {
    result.ok = false;
    result.error = err.stack || String(err);
  }
  result.logs = logs;
  process.stdout.write(`RESULT ${JSON.stringify(result)}\n`, () => process.exit(result.ok ? 0 : 1));
} else if (scenario === 'shipped') {
  // The controller exactly as the server uses it: the module's own instance,
  // reading the real config (`dataDir` is a config FILE here).
  const result = {};
  try {
    const config = await import('../../src/state/config.js');
    const multiroom = await import('../../src/state/multiroom.js');
    await config.setup(dataDir);
    result.enabled = multiroom.status().enabled;
    result.engine = await multiroom.request('status');
    result.pid = multiroom.status().pid;
    await multiroom.stop();
    result.goneAfterStop = (await until(() => !alive(result.pid), 3000)) === true;
    result.ok = true;
  } catch (err) {
    result.ok = false;
    result.error = err.stack || String(err);
  }
  result.logs = logs;
  process.stdout.write(`RESULT ${JSON.stringify(result)}\n`, () => process.exit(result.ok ? 0 : 1));
} else {
  process.stderr.write(`unknown scenario: ${scenario}\n`, () => process.exit(2));
}
