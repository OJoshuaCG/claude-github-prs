// Every path the tool touches, plus small file-system helpers (atomic JSON writes and a
// cross-process lock). The installer, the CLI and the hooks all import this one module so they
// can never disagree about where something lives.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

/** Root of the Claude Code configuration. `CLAUDE_CONFIG_DIR` is respected (tests rely on it). */
export function claudeHome() {
  const override = process.env.CLAUDE_CONFIG_DIR;
  if (override && override.trim()) return path.resolve(override.trim());
  return path.join(os.homedir(), '.claude');
}

/** Self-contained tool directory: engine, config, ledger and state. */
export function toolHome() {
  return path.join(claudeHome(), 'github-prs');
}

export const configPath = () => path.join(toolHome(), 'config.json');
export const ledgerDir = () => path.join(toolHome(), 'prs');
export const stateDir = () => path.join(toolHome(), 'state');
export const backupsDir = () => path.join(toolHome(), 'backups');
export const engineDir = () => path.join(toolHome(), 'src');
export const manifestPath = () => path.join(toolHome(), 'manifest.json');
export const settingsPath = () => path.join(claudeHome(), 'settings.json');
export const skillsDir = () => path.join(claudeHome(), 'skills');
export const commandsDir = () => path.join(claudeHome(), 'commands');

/** POSIX-style path: works inside hook commands on sh, cmd and PowerShell alike. */
export function forwardSlash(p) {
  return String(p).replace(/\\/g, '/');
}

/** The installed CLI entry point. */
export function installedCliPath() {
  return path.join(engineDir(), 'cli.mjs');
}

/**
 * How the model should invoke the CLI, as a shell-ready string. Written into the skill and the
 * commands at install time, so nothing depends on a shim being on PATH.
 */
export function cliInvocation(cliPath = installedCliPath()) {
  return `node "${forwardSlash(cliPath)}"`;
}

/** Canonical key for a directory: forward slashes, no trailing slash, lowercase drive letter. */
export function canonicalKey(dir) {
  if (!dir) return '';
  let p = String(dir).replace(/\\/g, '/');
  const unc = p.startsWith('//') ? '//' : '';
  p = unc + p.slice(unc.length).replace(/\/{2,}/g, '/');
  if (p.length > 1 && p.endsWith('/') && !/^[A-Za-z]:\/$/.test(p)) p = p.slice(0, -1);
  return p.replace(/^([A-Za-z]):\//, (_m, d) => `${d.toLowerCase()}:/`);
}

/** Read a JSON file. Missing, empty or corrupt files yield `fallback` (fail-open by design). */
export function readJson(file, fallback) {
  try {
    let raw = fs.readFileSync(file, 'utf8');
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
    if (!raw.trim()) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

/** Like readJson, but reports a parse error instead of hiding it (used where data loss matters). */
export function readJsonStrict(file) {
  if (!fs.existsSync(file)) return { data: null, existed: false, error: null };
  try {
    let raw = fs.readFileSync(file, 'utf8');
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
    if (!raw.trim()) return { data: null, existed: true, error: null };
    return { data: JSON.parse(raw), existed: true, error: null };
  } catch (err) {
    return { data: null, existed: true, error: err instanceof Error ? err.message : String(err) };
  }
}

const RETRYABLE = new Set(['EPERM', 'EACCES', 'EBUSY']);

/** Atomic JSON write: temp file + rename, retried on Windows sharing violations. */
export function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  try {
    for (let i = 0; ; i++) {
      try {
        fs.renameSync(tmp, file);
        break;
      } catch (err) {
        if (i >= 11 || !RETRYABLE.has(err?.code)) throw err;
        sleep(5 + i * 10);
      }
    }
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* the original error is the one that matters */
    }
    throw err;
  }
  return file;
}

export function sleep(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      /* SharedArrayBuffer disabled: busy-wait as a last resort */
    }
  }
}

/**
 * Run `fn` while holding a lock on `file`, implemented as an exclusive `mkdir`. Read-modify-write
 * cycles on the config and the ledger go through this so concurrent sessions never lose updates.
 * A lock older than `staleMs` is considered abandoned (a crashed process) and broken.
 */
export function withLock(file, fn, { timeoutMs = 5000, staleMs = 15000 } = {}) {
  const lock = `${file}.lock`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const start = Date.now();
  for (;;) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const age = Date.now() - fs.statSync(lock).mtimeMs;
        if (age > staleMs) {
          fs.rmSync(lock, { recursive: true, force: true });
          continue;
        }
      } catch {
        continue; // vanished between mkdir and stat: retry immediately
      }
      if (Date.now() - start > timeoutMs) {
        throw new Error(`Timed out waiting for lock ${lock}`);
      }
      sleep(10 + Math.floor(Math.random() * 20));
    }
  }
  try {
    return fn();
  } finally {
    try {
      fs.rmSync(lock, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
}
