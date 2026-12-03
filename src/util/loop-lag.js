// A blocked-thread monitor: notices when this process's JavaScript thread was
// not free to run for a while, and says so.
//
// WHY: everything in a Node/Bun process shares one thread. A slow synchronous
// call (a big SQLite query, a pure-JS image decode, a tight loop) stops ALL of
// it for as long as it runs: every request waits, every timer fires late. In
// mStream that has meant stalls of 20 and 60 seconds, found only after someone
// went looking (the perf-landmine audit). For the multiroom engine a blocked
// thread is also how audio falls behind, so both of its processes run this.
//
// HOW: a repeating timer measures how late it fires. A timer due every 100 ms
// that fires 3 s late means nothing else ran for those 3 s either.
// (perf_hooks.monitorEventLoopDelay is not used: on Windows it reported the
// 15.6 ms system timer tick for an idle loop, which makes its percentiles
// useless at the sizes that matter here.)
//
// The report also carries how much CPU time the process used during the gap.
// That tells the two causes apart: CPU about as long as the gap means the
// thread was busy computing; almost none means it was waiting (slow disk under
// a synchronous call) or the whole machine was suspended, and a laptop waking
// from sleep is not a bug worth chasing.

const DEFAULT_INTERVAL_MS = 100;
const DEFAULT_WARN_MS = 1000;
const DEFAULT_QUIET_MS = 30000;

/**
 * Start watching.
 *   name      what to call this thread in the report ("main thread", "engine")
 *   warnMs    report a gap at least this long
 *   quietMs   after a report, stay silent this long, then report what was
 *             held back as one line (a thread that blocks ten times a second
 *             must not write ten lines a second)
 *   log       receives each report line
 * Returns { stop(), snapshot(), reset() }. The timer never keeps the process
 * alive. `now`, `cpu`, `setIntervalFn` and `clearIntervalFn` are for tests.
 */
export function startLoopLagMonitor({
  name = 'thread',
  warnMs = DEFAULT_WARN_MS,
  intervalMs = DEFAULT_INTERVAL_MS,
  quietMs = DEFAULT_QUIET_MS,
  log,
  now = () => performance.now(),
  cpu = () => process.cpuUsage(),
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
} = {}) {
  let last = now();
  let lastCpu = cpu();
  let lastReportAt = -Infinity;
  let held = { count: 0, worstMs: 0 };
  const stats = { blocks: 0, worstMs: 0, lastMs: 0 };

  const cpuMsSince = (before, after) => ((after.user - before.user) + (after.system - before.system)) / 1000;

  function tick() {
    const t = now();
    const usage = cpu();
    const lateMs = t - last - intervalMs;
    const cpuMs = cpuMsSince(lastCpu, usage);
    last = t;
    lastCpu = usage;

    if (lateMs >= warnMs) {
      stats.blocks += 1;
      stats.lastMs = lateMs;
      if (lateMs > stats.worstMs) { stats.worstMs = lateMs; }
      if (t - lastReportAt >= quietMs) {
        lastReportAt = t;
        const busy = cpuMs >= lateMs / 2
          ? `busy the whole time (${Math.round(cpuMs)} ms of CPU)`
          : `mostly waiting (${Math.round(cpuMs)} ms of CPU): slow disk under a synchronous call, or the machine was suspended`;
        log?.(`${name} was blocked for ${Math.round(lateMs)} ms, ${busy}`);
      } else {
        held.count += 1;
        if (lateMs > held.worstMs) { held.worstMs = lateMs; }
      }
      return;
    }
    if (held.count > 0 && t - lastReportAt >= quietMs) {
      lastReportAt = t;
      log?.(`${name} was blocked ${held.count} more time${held.count === 1 ? '' : 's'} in the last ${Math.round(quietMs / 1000)} s, the longest for ${Math.round(held.worstMs)} ms`);
      held = { count: 0, worstMs: 0 };
    }
  }

  const timer = setIntervalFn(tick, intervalMs);
  timer?.unref?.();

  return {
    stop() { clearIntervalFn(timer); },
    snapshot() { return { blocks: stats.blocks, worstMs: Math.round(stats.worstMs), lastMs: Math.round(stats.lastMs) }; },
    reset() { stats.blocks = 0; stats.worstMs = 0; stats.lastMs = 0; },
    tick,   // exposed for tests that drive the clock by hand
  };
}
