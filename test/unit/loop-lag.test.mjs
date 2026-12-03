/**
 * src/util/loop-lag.js — the blocked-thread monitor.
 *
 * Driven with a fake clock and by calling tick() by hand, so the thresholds
 * are tested exactly; one test at the end blocks a real thread for real.
 *
 * What these pin:
 *
 *   - a timer that fires on time is not a block, and neither is ordinary jitter
 *   - a gap at or over warnMs is reported with its length and with how much
 *     CPU the process used meanwhile: "busy" when the CPU time covers at least
 *     half the gap, "mostly waiting" otherwise (slow disk, or a suspended
 *     machine, which is not a bug)
 *   - after a report the monitor stays quiet for quietMs, then says in ONE line
 *     how many more blocks there were and the longest
 *   - snapshot() counts every block whether or not it was reported
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { startLoopLagMonitor } from '../../src/util/loop-lag.js';

// A monitor on a clock the test advances. `advance(ms, cpuMs)` moves time
// forward by ms (interval included) with cpuMs of CPU used, then ticks.
function harness(options = {}) {
  let t = 0;
  let cpuMicros = 0;
  const lines = [];
  let stopped = false;
  const monitor = startLoopLagMonitor({
    name: 'test thread', warnMs: 1000, intervalMs: 100, quietMs: 30000,
    log: (line) => lines.push(line),
    now: () => t,
    cpu: () => ({ user: cpuMicros, system: 0 }),
    setIntervalFn: () => ({ unref() {} }),
    clearIntervalFn: () => { stopped = true; },
    ...options,
  });
  const advance = (ms, cpuMs = 0) => { t += ms; cpuMicros += cpuMs * 1000; monitor.tick(); };
  return { monitor, lines, advance, isStopped: () => stopped };
}

describe('loop lag monitor', () => {
  test('on-time ticks and ordinary jitter are not blocks', () => {
    const { monitor, lines, advance } = harness();
    for (let i = 0; i < 50; i++) { advance(100 + (i % 7) * 20); }   // up to 120 ms late
    advance(100 + 999);                                              // just under the threshold
    assert.deepEqual(lines, []);
    assert.deepEqual(monitor.snapshot(), { blocks: 0, worstMs: 0, lastMs: 0 });
  });

  test('a gap at the threshold is reported, with its length', () => {
    const { monitor, lines, advance } = harness();
    advance(100);
    advance(100 + 1000, 1000);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^test thread was blocked for 1000 ms/);
    assert.deepEqual(monitor.snapshot(), { blocks: 1, worstMs: 1000, lastMs: 1000 });
  });

  test('CPU time about as long as the gap reads as busy', () => {
    const { lines, advance } = harness();
    advance(100 + 3200, 3150);
    assert.match(lines[0], /blocked for 3200 ms, busy the whole time \(3150 ms of CPU\)/);
  });

  test('little CPU time during the gap reads as waiting, and names the innocent cause', () => {
    const { lines, advance } = harness();
    advance(100 + 8 * 3600 * 1000, 40);   // a laptop asleep for eight hours
    assert.match(lines[0], /mostly waiting \(40 ms of CPU\)/);
    assert.match(lines[0], /machine was suspended/);
  });

  test('half the gap in CPU time is the dividing line', () => {
    const busy = harness();
    busy.advance(100 + 2000, 1000);
    assert.match(busy.lines[0], /busy the whole time/);
    const waiting = harness();
    waiting.advance(100 + 2000, 999);
    assert.match(waiting.lines[0], /mostly waiting/);
  });

  test('blocks inside the quiet period are held back, then summed up in one line', () => {
    const { monitor, lines, advance } = harness();
    advance(100 + 1500, 1500);                       // reported
    for (let i = 0; i < 5; i++) { advance(100 + 1200, 1200); }
    advance(100 + 4000, 4000);                       // the longest of the held ones
    assert.equal(lines.length, 1, 'still quiet');
    // on-time ticks until the quiet period is over
    while (lines.length === 1) { advance(100); }
    assert.equal(lines.length, 2);
    assert.match(lines[1], /^test thread was blocked 6 more times in the last 30 s, the longest for 4000 ms$/);
    assert.equal(monitor.snapshot().blocks, 7, 'every block is counted, reported or not');
    assert.equal(monitor.snapshot().worstMs, 4000);
    // and nothing is repeated afterwards
    for (let i = 0; i < 400; i++) { advance(100); }
    assert.equal(lines.length, 2);
  });

  test('one held block is "1 more time", not "1 more times"', () => {
    const { lines, advance } = harness({ quietMs: 5000 });
    advance(100 + 1000, 1000);
    advance(100 + 1000, 1000);
    while (lines.length === 1) { advance(100); }
    assert.match(lines[1], /blocked 1 more time in the last 5 s/);
  });

  test('a block after the quiet period is reported in full again', () => {
    const { lines, advance } = harness({ quietMs: 5000 });
    advance(100 + 1000, 1000);
    for (let i = 0; i < 60; i++) { advance(100); }   // 6 s of calm
    advance(100 + 2500, 2500);
    assert.equal(lines.length, 2);
    assert.match(lines[1], /blocked for 2500 ms/);
  });

  test('reset() clears the counters and stop() clears the timer', () => {
    const { monitor, advance, isStopped } = harness();
    advance(100 + 2000, 2000);
    monitor.reset();
    assert.deepEqual(monitor.snapshot(), { blocks: 0, worstMs: 0, lastMs: 0 });
    monitor.stop();
    assert.equal(isStopped(), true);
  });

  test('works without a log function', () => {
    const { monitor, advance } = harness({ log: undefined });
    advance(100 + 5000, 5000);
    assert.equal(monitor.snapshot().blocks, 1);
  });

  test('for real: a busy loop on this thread is noticed', async () => {
    const lines = [];
    const monitor = startLoopLagMonitor({ name: 'this test', warnMs: 150, intervalMs: 20, log: (line) => lines.push(line) });
    await new Promise((r) => setTimeout(r, 60));    // let it tick a few times first
    const until = performance.now() + 400;
    while (performance.now() < until) { /* block the thread */ }
    await new Promise((r) => setTimeout(r, 80));
    monitor.stop();
    assert.equal(lines.length, 1, `expected one report, got: ${JSON.stringify(lines)}`);
    assert.match(lines[0], /^this test was blocked for \d+ ms/);
    const snap = monitor.snapshot();
    assert.equal(snap.blocks, 1);
    assert.ok(snap.worstMs >= 250 && snap.worstMs < 2000, `a 400 ms block measured as ${snap.worstMs} ms`);
  });
});
