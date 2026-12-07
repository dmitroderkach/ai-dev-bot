// .mjs, not TypeScript: preload.mjs loads it into the lane process under test, before any TS tooling (the harness
// installs it in the test's own process too).
/**
 * The scenario clock (tests/README.md, "The clock"): `Date` of the process counts from a pinned instant instead of the
 * wall clock. INTEGRATION_NOW (an ISO instant) is the time at the real moment INTEGRATION_NOW_ORIGIN (epoch ms); time
 * then runs on at its real pace (the lanes' timers and debounces still work), so every process of a test file, the
 * test's own and the lanes', shares one timeline whatever the time of day, the date or the DST offset outside.
 * Without the two variables the process keeps the real clock.
 */
const INSTALLED = Symbol.for('integration.clock');

export function installClock(env = process.env) {
  const pinned = Date.parse(env.INTEGRATION_NOW ?? '');
  const origin = Number(env.INTEGRATION_NOW_ORIGIN);
  if (globalThis[INSTALLED] || Number.isNaN(pinned) || !origin) return;
  const RealDate = Date;
  const offset = pinned - origin;
  const now = () => RealDate.now() + offset;
  globalThis.Date = new Proxy(RealDate, {
    // `new Date()` is now on the pinned timeline; a Date of a given time stays as it is
    construct: (target, args, newTarget) =>
      Reflect.construct(target, args.length > 0 ? args : [now()], newTarget),
    // `Date()` called as a function: the current time as text
    apply: () => new RealDate(now()).toString(),
    get: (target, property) => (property === 'now' ? now : Reflect.get(target, property)),
  });
  globalThis[INSTALLED] = true;
}
