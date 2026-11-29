// Everything the tool reads from git: the base branch, the commits of a delivery, their task
// trailers, per-file line counts, and a scan of the added lines for secrets.

import fs from 'node:fs';
import path from 'node:path';
import { git } from './run.mjs';

/** Trailer keys and the action each one means. Matching is case-insensitive, like git's. */
export const TRAILER_ACTIONS = { closes: 'closes', refs: 'refs' };

/**
 * A task reference: a provider prefix, a dash, and an id. `CU-0a1b2c3d4`, `JIRA-ENG-123`.
 * The prefix is normalised to upper case; the id keeps its case (ClickUp ids are lower case).
 */
const REF_RE = /^([A-Za-z][A-Za-z0-9]*)-([A-Za-z0-9][A-Za-z0-9._-]*)$/;

export function normalizeRef(raw) {
  const m = String(raw ?? '')
    .trim()
    .match(REF_RE);
  return m ? `${m[1].toUpperCase()}-${m[2]}` : null;
}

/** Split a trailer value (`CU-a, CU-b`) into normalised refs; junk is reported, not guessed. */
export function parseRefList(value) {
  const refs = [];
  const invalid = [];
  for (const part of String(value ?? '').split(/[\s,]+/)) {
    if (!part) continue;
    const ref = normalizeRef(part);
    if (ref) refs.push(ref);
    else invalid.push(part);
  }
  return { refs, invalid };
}

export function currentBranch(cwd) {
  const r = git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd });
  return r.ok ? r.stdout.trim() : null;
}

export function headSha(cwd) {
  const r = git(['rev-parse', 'HEAD'], { cwd });
  return r.ok ? r.stdout.trim() : null;
}

export function upstreamOf(cwd) {
  const r = git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], { cwd });
  return r.ok ? r.stdout.trim() : null;
}

function refExists(cwd, ref) {
  return git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { cwd }).ok;
}

/** The base branch name: configured, else origin's default, else main/master if present. */
export function detectBase(cwd, configured) {
  if (configured) return configured;
  const sym = git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], { cwd });
  if (sym.ok && sym.stdout.trim()) return sym.stdout.trim().replace(/^origin\//, '');
  for (const name of ['main', 'master']) {
    if (refExists(cwd, `refs/remotes/origin/${name}`) || refExists(cwd, `refs/heads/${name}`)) return name;
  }
  return null;
}

/** The ref to diff against: `origin/<base>` when it exists (it is what the PR targets). */
export function baseRef(cwd, base) {
  if (!base) return null;
  if (refExists(cwd, `refs/remotes/origin/${base}`)) return `origin/${base}`;
  if (refExists(cwd, `refs/heads/${base}`)) return base;
  return null;
}

export function mergeBase(cwd, ref) {
  const r = git(['merge-base', ref, 'HEAD'], { cwd });
  return r.ok ? r.stdout.trim() : null;
}

const RS = '\x1e';
const US = '\x1f';
const GS = '\x1d';

/**
 * Commits in `range` (oldest first), with subject, task trailers and numstat. Merge commits are
 * skipped: they carry no work of their own and would double-count lines.
 */
export function collectCommits(cwd, range) {
  const format = `${RS}%H${US}%s${US}%(trailers:key=Closes,valueonly,separator=${GS})${US}%(trailers:key=Refs,valueonly,separator=${GS})`;
  const r = git(['log', '--no-merges', '--reverse', `--format=${format}`, '--numstat', range], {
    cwd,
    timeoutMs: 30000,
  });
  if (!r.ok) return { ok: false, error: r.stderr.trim() || 'git log failed', commits: [] };
  const commits = [];
  for (const record of r.stdout.split(RS)) {
    if (!record.trim()) continue;
    const lines = record.split('\n');
    const [sha, subject, closesRaw, refsRaw] = lines[0].split(US);
    const closes = parseRefList((closesRaw ?? '').split(GS).join(','));
    const refs = parseRefList((refsRaw ?? '').split(GS).join(','));
    const files = [];
    for (const line of lines.slice(1)) {
      const m = line.match(/^(\d+|-)\t(\d+|-)\t(.+)$/);
      if (!m) continue;
      files.push({
        path: m[3],
        added: m[1] === '-' ? 0 : Number(m[1]),
        deleted: m[2] === '-' ? 0 : Number(m[2]),
        binary: m[1] === '-',
      });
    }
    commits.push({
      sha,
      short: sha.slice(0, 7),
      subject: subject ?? '',
      closes: closes.refs,
      refs: refs.refs,
      invalid: [...closes.invalid, ...refs.invalid],
      files,
    });
  }
  return { ok: true, error: null, commits };
}

/**
 * Group commits by task. A task that is `closes` anywhere in the range wins over `refs`.
 * `mapping` attributes trailer-less commits after the fact (`{ sha: { ref, action } }`), so a
 * forgotten trailer never forces a history rewrite.
 */
export function groupByTask(commits, mapping = {}) {
  const tasks = new Map();
  const untracked = [];
  for (const c of commits) {
    const entries = [
      ...c.closes.map((ref) => ({ ref, action: 'closes' })),
      ...c.refs.map((ref) => ({ ref, action: 'refs' })),
    ];
    const mapped = mapping[c.sha] ?? mapping[c.short] ?? findByPrefix(mapping, c.sha);
    if (entries.length === 0 && mapped && mapped.ref) entries.push(mapped);
    if (entries.length === 0) {
      if (!mapped || !mapped.none) untracked.push(c);
      continue;
    }
    for (const { ref, action } of entries) {
      const t = tasks.get(ref) ?? { ref, action: 'refs', commits: [], files: new Map() };
      if (action === 'closes') t.action = 'closes';
      if (!t.commits.some((x) => x.sha === c.sha)) t.commits.push({ sha: c.sha, short: c.short, subject: c.subject });
      for (const f of c.files) {
        const prev = t.files.get(f.path) ?? { path: f.path, added: 0, deleted: 0 };
        prev.added += f.added;
        prev.deleted += f.deleted;
        t.files.set(f.path, prev);
      }
      tasks.set(ref, t);
    }
  }
  return {
    tasks: [...tasks.values()].map((t) => ({
      ref: t.ref,
      action: t.action,
      commits: t.commits,
      files: [...t.files.values()].map((f) => f.path),
      technical_summary: t.commits.map((c) => c.subject).join('; '),
    })),
    untracked,
  };
}

function findByPrefix(mapping, sha) {
  for (const [k, v] of Object.entries(mapping)) {
    if (k.length >= 4 && sha.startsWith(k)) return v;
  }
  return null;
}

/** Totals across commits, and the distinct top-level areas touched (for the soft size limit). */
export function sizeOf(commits) {
  let added = 0;
  let deleted = 0;
  const areas = new Set();
  const files = new Set();
  for (const c of commits) {
    for (const f of c.files) {
      added += f.added;
      deleted += f.deleted;
      files.add(f.path);
      // Root files (README, package.json, lockfiles) ride along with almost every change; counting
      // them as an "area" made the split suggestion fire on ordinary deliveries.
      const parts = f.path.split('/');
      if (parts.length > 1) areas.add(parts[0]);
    }
  }
  return { added, deleted, lines: added + deleted, files: files.size, areas: [...areas].sort() };
}

/** Secret-looking content. Kept conservative: a false positive costs one confirmation. */
const SECRET_PATTERNS = [
  ['AWS access key', /\bAKIA[0-9A-Z]{16}\b/],
  ['private key block', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['GitHub token', /\b(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/],
  ['Stripe live key', /\b[sr]k_live_[A-Za-z0-9]{16,}\b/],
  ['Slack token', /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/],
  ['ClickUp token', /\bpk_\d+_[A-Z0-9]{20,}\b/],
  ['OpenAI/Anthropic key', /\bsk-(ant-)?[A-Za-z0-9_-]{32,}\b/],
  ['hard-coded password', /\b(password|passwd|secret|api_key|apikey)\s*[:=]\s*['"][^'"\s]{8,}['"]/i],
];
const SECRET_FILES = /(^|\/)(\.env(\..+)?|id_rsa|id_ed25519|.+\.pem|.+\.p12|.+\.pfx|credentials\.json)$/i;
const ENV_EXAMPLE = /(^|\/)\.env\.(example|sample|template|dist)$/i;

/** Scan the added lines of `range` for secrets. Returns findings without the secret itself. */
export function scanSecrets(cwd, range) {
  const r = git(['diff', '--unified=0', '--no-color', '--no-ext-diff', range], { cwd, timeoutMs: 30000 });
  if (!r.ok) return { ok: false, findings: [] };
  const findings = [];
  let file = null;
  for (const line of r.stdout.split('\n')) {
    if (line.startsWith('+++ ')) {
      file = line.replace(/^\+\+\+ (b\/)?/, '');
      if (file !== '/dev/null' && SECRET_FILES.test(file) && !ENV_EXAMPLE.test(file)) {
        findings.push({ file, kind: 'sensitive file name' });
      }
      continue;
    }
    if (!line.startsWith('+') || line.startsWith('+++')) continue;
    for (const [kind, re] of SECRET_PATTERNS) {
      if (re.test(line)) {
        findings.push({ file, kind });
        break;
      }
    }
  }
  const seen = new Set();
  return {
    ok: true,
    findings: findings.filter((f) => {
      const k = `${f.file}|${f.kind}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    }),
  };
}

const FRONTEND_DEPS = ['vue', 'react', 'react-dom', 'svelte', 'next', 'nuxt', '@angular/core', 'astro', 'solid-js', 'vite', '@sveltejs/kit'];
export const UI_FILE_RE = /\.(vue|svelte|tsx|jsx|astro|html?|css|scss|sass|less)$/i;

/** Does the repo look like it has a UI worth capturing? Used only to decide whether to ask. */
export function detectFrontend(toplevel) {
  const hits = [];
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(toplevel, 'package.json'), 'utf8'));
    const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
    for (const d of FRONTEND_DEPS) if (deps[d]) hits.push(d);
  } catch {
    /* no package.json */
  }
  return { frontend: hits.length > 0, signals: hits };
}
