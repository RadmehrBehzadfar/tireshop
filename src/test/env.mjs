/**
 * Process-wide knobs a test sometimes has to turn: environment variables and
 * the clock. Both are restored however the function ends.
 *
 * Tests in one file run one at a time (node:test's default), which is what
 * makes changing process-wide state safe. Do not use these inside tests that
 * set `concurrency`.
 */

/**
 * Runs `fn` with the given environment variables; `undefined` unsets one.
 *
 *   await withEnv({ SALES_MODE: "standalone", KAISSA_STOREFRONT_URL: undefined }, () => submit());
 */
export async function withEnv(vars, fn) {
  const saved = new Map();
  for (const [name, value] of Object.entries(vars)) {
    saved.set(name, Object.hasOwn(process.env, name) ? process.env[name] : undefined);
    if (value === undefined) delete process.env[name];
    else process.env[name] = String(value);
  }
  try {
    return await fn();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

/**
 * Runs `fn` with Date.now() reporting `at` (ms) — or, given a function, what
 * it returns each call. For token and session expiry, backoff windows and
 * anything else the code reads from Date.now().
 *
 * Only Date.now() moves. `new Date()` without arguments, timers and the
 * database's own now() keep real time, so pass times explicitly where the
 * code under test accepts them, and use this for the code that does not.
 */
export async function withFrozenTime(at, fn) {
  const realNow = Date.now;
  Date.now = typeof at === "function" ? () => Number(at()) : () => Number(at);
  try {
    return await fn();
  } finally {
    Date.now = realNow;
  }
}
