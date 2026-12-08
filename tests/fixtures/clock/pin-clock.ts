// A preload that starts a bun process's clock at GSTACK_EVALS_TEST_NOW and lets it run from there. A test passes it to a
// child process, and to every bun process that child starts, with
//   BUN_OPTIONS="--preload <this file>" GSTACK_EVALS_TEST_NOW=<ISO-8601 instant>
// so code that reads a dated price row at the wall clock (src/runner/pricing/prices.ts, chatPrice) reads the row in
// force at that instant. Without the variable it changes nothing. Only `new Date()` and `Date.now()` move; a Date built
// from a value, Date.parse and Date.UTC are untouched.
const start = Date.parse(process.env.GSTACK_EVALS_TEST_NOW ?? "");
if (Number.isFinite(start)) {
  const Real = Date;
  const offset = start - Real.now();
  class Pinned extends Real {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(Real.now() + offset);
      else super(...(args as [number]));
    }
    static override now(): number {
      return Real.now() + offset;
    }
  }
  globalThis.Date = Pinned as DateConstructor;
}
