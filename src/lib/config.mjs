// Global config and per-project settings.
//
// Projects are keyed by their git top-level directory. That makes the "container folder" problem
// of the ClickUp tool impossible by construction: `~/code` is not a repo, so it can never be a
// project and can never pass a decision down to the repos inside it. Worktrees of the same repo
// have different top-levels, so a second lookup by `owner/repo` lets them share one entry.

import fs from 'node:fs';
import { configPath, canonicalKey, readJsonStrict, writeJsonAtomic, withLock } from './paths.mjs';
import { git } from './run.mjs';

export const MODES = ['pr', 'commit', 'excluded'];
export const SCREENSHOT_MODES = ['off', 'ask', 'auto'];

export const DEFAULTS = Object.freeze({
  language: 'en',
  mode: 'pr',
  branch_prefix: 'pr/',
  max_tasks: 6,
  max_lines: 800,
  suggest_setup: true,
});

/** Keys `prs config set` accepts, with a validator/coercer each. */
export const DEFAULT_KEYS = {
  language: (v) => validateLanguage(v),
  mode: (v) => (['pr', 'commit'].includes(v) ? v : bad(`mode must be pr or commit`)),
  branch_prefix: (v) => (/^[A-Za-z0-9._/-]*$/.test(v) ? v : bad('invalid branch prefix')),
  max_tasks: (v) => positiveInt(v, 'max_tasks'),
  max_lines: (v) => positiveInt(v, 'max_lines'),
  suggest_setup: (v) => bool(v, 'suggest_setup'),
};

/** Keys `prs project set` accepts. */
export const PROJECT_KEYS = {
  mode: (v) => (MODES.includes(v) ? v : bad(`mode must be one of ${MODES.join(', ')}`)),
  repo: (v) => (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(v) ? v : bad('repo must be owner/name')),
  base: (v) => (/^[A-Za-z0-9._/-]+$/.test(v) ? v : bad('invalid base branch')),
  language: (v) => validateLanguage(v),
  screenshots: (v) =>
    SCREENSHOT_MODES.includes(v) ? v : bad(`screenshots must be one of ${SCREENSHOT_MODES.join(', ')}`),
  screenshot_url: (v) => (/^https?:\/\/\S+$/.test(v) ? v : bad('screenshot_url must be an http(s) URL')),
};

function bad(msg) {
  throw new Error(msg);
}
function positiveInt(v, name) {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : bad(`${name} must be a positive integer`);
}
function bool(v, name) {
  if (v === true || v === 'true') return true;
  if (v === false || v === 'false') return false;
  return bad(`${name} must be true or false`);
}
/** Any BCP-47-ish language code: en, es, pt-BR… The model writes in that language. */
export function validateLanguage(v) {
  const s = String(v ?? '').trim();
  return /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(s) ? s : bad('language must be a code like en, es or pt-BR');
}

function emptyConfig() {
  return { version: 1, defaults: { ...DEFAULTS }, projects: {} };
}

/** Load the config. A corrupt file is reported, never silently replaced. */
export function loadConfig() {
  const { data, error } = readJsonStrict(configPath());
  if (error) return { config: emptyConfig(), error };
  const cfg = data && typeof data === 'object' && !Array.isArray(data) ? data : emptyConfig();
  cfg.defaults = { ...DEFAULTS, ...(cfg.defaults && typeof cfg.defaults === 'object' ? cfg.defaults : {}) };
  if (!cfg.projects || typeof cfg.projects !== 'object' || Array.isArray(cfg.projects)) cfg.projects = {};
  cfg.version = 1;
  return { config: cfg, error: null };
}

/**
 * Read-modify-write under a lock. `mutate` receives a fresh copy read inside the lock, so two
 * sessions changing different keys at the same time both keep their change.
 */
export function updateConfig(mutate) {
  return withLock(configPath(), () => {
    const { config, error } = loadConfig();
    if (error) throw new Error(`config.json is not valid JSON (${error}); fix or delete ${configPath()}`);
    const result = mutate(config);
    writeJsonAtomic(configPath(), config);
    return result;
  });
}

/** `owner/repo` from a GitHub remote URL (https, ssh, or git@ forms). Null for anything else. */
export function parseGithubRepo(url) {
  if (!url) return null;
  const m = String(url)
    .trim()
    .match(/github\.com[:/]+([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/);
  return m ? `${m[1]}/${m[2]}` : null;
}

/** Facts about the git repository around `cwd`, without touching the network. */
export function repoFacts(cwd) {
  const top = git(['rev-parse', '--show-toplevel'], { cwd, timeoutMs: 5000 });
  if (!top.ok) return { isGit: false, toplevel: null, remoteUrl: null, repo: null };
  const toplevel = top.stdout.trim();
  const remote = git(['remote', 'get-url', 'origin'], { cwd: toplevel, timeoutMs: 5000 });
  const remoteUrl = remote.ok ? remote.stdout.trim() : null;
  return { isGit: true, toplevel, remoteUrl, repo: parseGithubRepo(remoteUrl) };
}

/**
 * Resolve the project for `cwd`: exact top-level key, then its realpath, then any entry with the
 * same `owner/repo` (worktrees). Returns the merged effective settings too.
 */
export function resolveProject(cwd, config) {
  const facts = repoFacts(cwd);
  if (!facts.isGit) return { ...facts, key: null, project: null, matchedBy: null, effective: null };
  const key = canonicalKey(facts.toplevel);
  let matchedBy = null;
  let entryKey = null;
  if (config.projects[key]) {
    entryKey = key;
    matchedBy = 'path';
  } else {
    let real = null;
    try {
      real = canonicalKey(fs.realpathSync.native(facts.toplevel));
    } catch {
      /* ignore */
    }
    if (real && config.projects[real]) {
      entryKey = real;
      matchedBy = 'realpath';
    } else if (facts.repo) {
      const hit = Object.entries(config.projects).find(([, p]) => p?.repo === facts.repo);
      if (hit) {
        entryKey = hit[0];
        matchedBy = 'repo';
      }
    }
  }
  const project = entryKey ? config.projects[entryKey] : null;
  return {
    ...facts,
    key,
    entryKey,
    project,
    matchedBy,
    effective: project ? effectiveSettings(project, config, facts) : null,
  };
}

/** Project settings with defaults filled in. */
export function effectiveSettings(project, config, facts = {}) {
  const d = config.defaults;
  return {
    mode: project.mode ?? d.mode,
    repo: project.repo ?? facts.repo ?? null,
    base: project.base ?? null,
    language: project.language ?? d.language,
    screenshots: project.screenshots ?? 'off',
    screenshot_url: project.screenshot_url ?? null,
    branch_prefix: d.branch_prefix,
    max_tasks: d.max_tasks,
    max_lines: d.max_lines,
  };
}
