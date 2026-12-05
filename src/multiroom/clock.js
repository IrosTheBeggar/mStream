// The playback engine's clock (docs/multiroom-plan.md, section 4.5).
//
// Every time a Sendspin server puts on the wire is a whole number of
// microseconds on ONE monotonic clock of its own: when an audio chunk is to
// play, when a clock request arrived, when its answer left. It is not the time
// of day. A client never needs to know what the numbers mean, only how far its
// own clock is from them, which it measures with client/time and server/time.
//
// The time of day would be the wrong clock: it jumps when the machine syncs
// its clock or its user changes it, and every speaker would jump with it.
//
// The count starts near zero when the process does, so it stays far inside the
// whole numbers JSON can carry exactly: 2^53 microseconds is 285 years.

/** A clock reading microseconds off `hrtime` (process.hrtime.bigint, or a test's own). */
export function createClock(hrtime = process.hrtime.bigint) {
  return { now: () => Number(hrtime() / 1000n) };
}

export const clock = createClock();
