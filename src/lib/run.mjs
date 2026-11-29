// Thin, synchronous wrappers around `git` and `gh` with timeouts. Nothing here throws on a
// non-zero exit: callers get `{ ok, code, stdout, stderr }` and decide what a failure means.

import { spawnSync } from 'node:child_process';
import process from 'node:process';

function exec(bin, args, { cwd, timeoutMs = 15000, input } = {}) {
  const res = spawnSync(bin, args, {
    cwd,
    input,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1', NO_COLOR: '1' },
    windowsHide: true,
  });
  if (res.error) {
    return {
      ok: false,
      code: null,
      stdout: '',
      stderr: res.error.code === 'ETIMEDOUT' ? `timed out after ${timeoutMs} ms` : res.error.message,
      missing: res.error.code === 'ENOENT',
    };
  }
  return {
    ok: res.status === 0,
    code: res.status,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    missing: false,
  };
}

/** `git` binary; tests never override it. */
export function git(args, opts) {
  return exec('git', args, opts);
}

/**
 * `gh` binary. `PRS_GH_BIN` lets the test-suite point this at a fake. When the override names a
 * `.mjs`/`.js` file it is run with the current node, so the fake works on every platform.
 */
export function gh(args, opts) {
  const override = process.env.PRS_GH_BIN;
  if (override && /\.(m?js)$/.test(override)) {
    return exec(process.execPath, [override, ...args], opts);
  }
  return exec(override || 'gh', args, opts);
}

/** Parse JSON from a command result, or return null. */
export function jsonOf(res) {
  if (!res?.ok) return null;
  try {
    return JSON.parse(res.stdout);
  } catch {
    return null;
  }
}
