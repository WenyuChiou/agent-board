// A promise that settles after `ms` milliseconds, for tests that must let real time pass. Prefer waiting for the state a
// test expects over waiting for the clock.
export const pause = ms => new Promise(done => setTimeout(done, ms))
