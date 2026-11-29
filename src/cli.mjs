#!/usr/bin/env node
//
// prs — runtime CLI of claude-github-prs.
//
// Subcommands used by hooks never fail loudly: a missing `gh`, no network or a broken config
// must not stand between the user and their session (fail-open). Subcommands the model calls
// print JSON with `--json` so the skill never has to scrape prose.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { claudeHome, stateDir, readJson, writeJsonAtomic, withLock, cliInvocation, configPath, settingsPath } from './lib/paths.mjs';
import {
  loadConfig,
  updateConfig,
  resolveProject,
  repoFacts,
  PROJECT_KEYS,
  DEFAULT_KEYS,
  MODES,
  effectiveSettings,
} from './lib/config.mjs';
import {
  detectBase,
  baseRef,
  mergeBase,
  collectCommits,
  groupByTask,
  sizeOf,
  scanSecrets,
  currentBranch,
  headSha,
  upstreamOf,
  normalizeRef,
  detectFrontend,
  UI_FILE_RE,
} from './lib/git.mjs';
import { git, gh, jsonOf } from './lib/run.mjs';
import { readLedger, updateLedger, upsertDelivery, deliveryId, pendingFor, ack, listLedgers } from './lib/ledger.mjs';
import { bodySkeleton, templateWords, hasPlaceholders, withMarker, message } from './lib/text.mjs';
import { readSettings, inspectInstalled, HOOK_COUNT } from './lib/settings.mjs';

const SELF = fileURLToPath(import.meta.url);
const CLI = cliInvocation(SELF);

// ---------------------------------------------------------------------------------------------
// small utilities

function parseFlags(argv) {
  const flags = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const key = eq === -1 ? a.slice(2) : a.slice(2, eq);
      let val = eq === -1 ? undefined : a.slice(eq + 1);
      if (val === undefined) {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          val = next;
          i++;
        } else {
          val = true;
        }
      }
      if (flags[key] === undefined) flags[key] = val;
      else flags[key] = [].concat(flags[key], val);
    } else {
      flags._.push(a);
    }
  }
  return flags;
}

const asList = (v) => (v === undefined ? [] : [].concat(v));

function out(flags, data, human) {
  if (flags.json) process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
  else process.stdout.write(`${typeof human === 'function' ? human(data) : human}\n`);
}

class UserError extends Error {}
const fail = (msg) => {
  throw new UserError(msg);
};

/** Read hook input from stdin with a timeout and a size cap; never throws. */
function readHookInput() {
  try {
    if (process.stdin.isTTY) return {};
    const chunks = [];
    let total = 0;
    const fd = 0;
    const buf = Buffer.alloc(65536);
    const deadline = Date.now() + 2000;
    for (;;) {
      let n = 0;
      try {
        n = fs.readSync(fd, buf, 0, buf.length, null);
      } catch (err) {
        if (err.code === 'EAGAIN' && Date.now() < deadline) continue;
        break;
      }
      if (n === 0) break;
      chunks.push(Buffer.from(buf.subarray(0, n)));
      total += n;
      if (total > 1024 * 1024) break;
    }
    const raw = Buffer.concat(chunks).toString('utf8');
    return raw.trim() ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function now() {
  return new Date().toISOString();
}

// ---------------------------------------------------------------------------------------------
// project context shared by several commands

/**
 * Everything the commands need about the current repo, computed once. `requireProject` makes a
 * missing configuration an error; hooks pass false and bail out quietly instead.
 */
function projectContext(cwd, { requireProject = true } = {}) {
  const { config, error } = loadConfig();
  if (error && requireProject) fail(`config.json is not valid JSON (${error}). Fix or delete ${configPath()}.`);
  const p = resolveProject(cwd, config);
  if (!p.isGit) {
    if (requireProject) fail('Not inside a git repository.');
    return null;
  }
  if (!p.project || p.effective?.mode === 'excluded') {
    if (requireProject) {
      fail(
        p.project
          ? 'This repository is excluded from github-prs. Use `prs project set --mode pr` to include it.'
          : 'This repository is not set up for github-prs yet. Run /pr-setup (or `prs project set --mode pr`).',
      );
    }
    return { config, p, eff: null };
  }
  const eff = p.effective;
  const base = detectBase(p.toplevel, eff.base);
  return { config, p, eff, base, cwd: p.toplevel };
}

/** The commit range of the pending delivery. PR mode: base..HEAD. Commit mode: unpushed commits. */
function deliveryRange(ctx) {
  const { cwd, eff, base } = ctx;
  if (eff.mode === 'commit') {
    const up = upstreamOf(cwd);
    if (up) return { range: `${up}..HEAD`, from: up };
  }
  const ref = baseRef(cwd, base);
  if (!ref) return { range: null, from: null, error: `Base branch "${base ?? '?'}" not found. Set it with \`prs project set --base <branch>\`.` };
  const mb = mergeBase(cwd, ref);
  if (!mb) return { range: null, from: ref, error: `No common ancestor between HEAD and ${ref}.` };
  return { range: `${mb}..HEAD`, from: ref };
}

function parseMappings(flags) {
  const mapping = {};
  for (const m of asList(flags.map)) {
    // --map <sha>=<REF>  |  --map <sha>=closes:<REF>  |  --map <sha>=refs:<REF>
    const mm = String(m).match(/^([0-9a-f]{4,40})=(?:(closes|refs):)?(.+)$/i);
    if (!mm) fail(`Invalid --map "${m}". Use <sha>=<REF> or <sha>=closes:<REF>.`);
    const ref = normalizeRef(mm[3]);
    if (!ref) fail(`Invalid task reference "${mm[3]}" in --map.`);
    mapping[mm[1].toLowerCase()] = { ref, action: (mm[2] ?? 'refs').toLowerCase() };
  }
  for (const s of asList(flags['no-task'])) {
    if (!/^[0-9a-f]{4,40}$/i.test(String(s))) fail(`Invalid --no-task "${s}".`);
    mapping[String(s).toLowerCase()] = { none: true };
  }
  return mapping;
}

function existingPr(ctx, branch) {
  const r = gh(['pr', 'view', branch, '--repo', ctx.eff.repo, '--json', 'number,url,state,title,isDraft'], {
    cwd: ctx.cwd,
    timeoutMs: 15000,
  });
  const data = jsonOf(r);
  if (data && data.state === 'OPEN') return data;
  return null;
}

/** Build the delivery analysis shared by `context`, `prepare` and `publish`. */
function analyze(ctx, flags) {
  const branch = currentBranch(ctx.cwd);
  const rng = deliveryRange(ctx);
  if (!rng.range) return { branch, error: rng.error, commits: [], tasks: [], untracked: [] };
  const col = collectCommits(ctx.cwd, rng.range);
  if (!col.ok) return { branch, error: col.error, commits: [], tasks: [], untracked: [] };
  const mapping = parseMappings(flags);
  const { tasks, untracked } = groupByTask(col.commits, mapping);
  const size = sizeOf(col.commits);
  const warnings = [];
  if (tasks.length > ctx.eff.max_tasks) {
    warnings.push(`This delivery has ${tasks.length} tasks (soft limit ${ctx.eff.max_tasks}). Consider splitting it.`);
  }
  if (size.lines > ctx.eff.max_lines) {
    warnings.push(`This delivery changes ${size.lines} lines (soft limit ${ctx.eff.max_lines}). Consider splitting it.`);
  }
  if (size.areas.length > 3) {
    warnings.push(`This delivery touches ${size.areas.length} top-level areas (${size.areas.join(', ')}). Consider splitting it.`);
  }
  const invalid = col.commits.flatMap((c) => c.invalid.map((v) => ({ sha: c.short, value: v })));
  const uiTouched = col.commits.some((c) => c.files.some((f) => UI_FILE_RE.test(f.path)));
  return {
    branch,
    range: rng.range,
    from: rng.from,
    commits: col.commits,
    tasks,
    untracked: untracked.map((c) => ({ sha: c.short, subject: c.subject })),
    invalid_trailers: invalid,
    size,
    warnings,
    ui_touched: uiTouched,
  };
}

// ---------------------------------------------------------------------------------------------
// commands

function cmdContext(flags) {
  const ctx = projectContext(process.cwd(), { requireProject: false });
  if (!ctx) fail('Not inside a git repository.');
  if (!ctx.eff) {
    const facts = ctx.p;
    return out(
      flags,
      {
        configured: false,
        excluded: Boolean(ctx.p.project),
        repo: facts.repo,
        toplevel: facts.toplevel,
        frontend: detectFrontend(facts.toplevel),
        detected_base: detectBase(facts.toplevel, null),
        hint: ctx.p.project ? 'excluded' : 'Run /pr-setup to configure this repository.',
      },
      (d) =>
        d.excluded
          ? `github-prs: ${d.toplevel} is excluded.`
          : `github-prs: ${d.toplevel} is not configured. Run /pr-setup.`,
    );
  }
  const a = analyze(ctx, flags);
  const ledger = ctx.eff.repo ? readLedger(ctx.eff.repo) : { deliveries: [] };
  const openForBranch = ledger.deliveries.find((d) => d.status === 'open' && d.branch === a.branch) ?? null;
  const data = {
    configured: true,
    toplevel: ctx.cwd,
    repo: ctx.eff.repo,
    mode: ctx.eff.mode,
    base: ctx.base,
    language: ctx.eff.language,
    screenshots: ctx.eff.screenshots,
    branch: a.branch,
    on_base: a.branch === ctx.base,
    branch_prefix: ctx.eff.branch_prefix,
    range: a.range ?? null,
    error: a.error ?? null,
    commits: a.commits.length,
    tasks: a.tasks.map((t) => ({ ref: t.ref, action: t.action, commits: t.commits.length })),
    untracked: a.untracked,
    open_delivery: openForBranch ? { id: openForBranch.id, pr: openForBranch.pr ?? null } : null,
    warnings: a.warnings ?? [],
  };
  out(flags, data, (d) =>
    [
      `repo ${d.repo}  mode ${d.mode}  base ${d.base}  branch ${d.branch}  language ${d.language}`,
      d.error ? `error: ${d.error}` : `${d.commits} commit(s), ${d.tasks.length} task(s), ${d.untracked.length} without a task`,
      ...d.tasks.map((t) => `  ${t.action.padEnd(6)} ${t.ref} (${t.commits} commit(s))`),
      ...d.untracked.map((u) => `  ?      ${u.sha} ${u.subject}`),
      d.open_delivery ? `open delivery: ${d.open_delivery.id} ${d.open_delivery.pr?.url ?? ''}` : '',
      ...d.warnings.map((w) => `warning: ${w}`),
    ]
      .filter(Boolean)
      .join('\n'),
  );
}

function cmdPrepare(flags) {
  const ctx = projectContext(process.cwd());
  if (!ctx.eff.repo) fail('Unknown GitHub repository. Set it with `prs project set --repo owner/name`.');
  const a = analyze(ctx, flags);
  if (a.error) fail(a.error);
  if (a.commits.length === 0) fail(ctx.eff.mode === 'commit' ? 'No unpushed commits.' : `No commits between ${a.from} and HEAD.`);
  const secrets = scanSecrets(ctx.cwd, a.range);
  const words = templateWords(ctx.eff.language);
  const draftDir = path.join(stateDir(), 'drafts');
  fs.mkdirSync(draftDir, { recursive: true });
  const draftFile = path.join(draftDir, `${ctx.eff.repo.replace('/', '__')}__${(a.branch ?? 'HEAD').replace(/[^A-Za-z0-9._-]+/g, '_')}.md`);
  let draft = null;
  if (ctx.eff.mode === 'pr') {
    draft = bodySkeleton(a.tasks, ctx.eff.language);
    fs.writeFileSync(draftFile, `${draft}\n`, 'utf8');
  }
  const data = {
    mode: ctx.eff.mode,
    repo: ctx.eff.repo,
    base: ctx.base,
    branch: a.branch,
    on_base: a.branch === ctx.base,
    suggested_branch_prefix: ctx.eff.branch_prefix,
    language: ctx.eff.language,
    translate_template_words: words.translate,
    commits: a.commits.map((c) => ({ sha: c.short, subject: c.subject, closes: c.closes, refs: c.refs })),
    tasks: a.tasks,
    untracked: a.untracked,
    invalid_trailers: a.invalid_trailers,
    size: a.size,
    warnings: a.warnings,
    secrets: secrets.findings,
    screenshots: {
      mode: ctx.eff.screenshots,
      ui_touched: a.ui_touched,
      offer: ctx.eff.screenshots !== 'off' && a.ui_touched,
      url: ctx.eff.screenshot_url,
    },
    draft_file: draft ? draftFile : null,
    existing_pr: ctx.eff.mode === 'pr' && a.branch && a.branch !== ctx.base ? existingPr(ctx, a.branch) : null,
  };
  out(flags, data, (d) =>
    [
      `${d.commits.length} commit(s) → ${d.tasks.length} task(s)` + (d.untracked.length ? `, ${d.untracked.length} without a task` : ''),
      ...d.tasks.map((t) => `  ${t.action.padEnd(6)} ${t.ref}  ${t.technical_summary}`),
      ...d.untracked.map((u) => `  ?      ${u.sha} ${u.subject}`),
      ...d.warnings.map((w) => `warning: ${w}`),
      ...d.secrets.map((s) => `SECRET? ${s.kind} in ${s.file}`),
      d.draft_file ? `draft: ${d.draft_file}` : '',
    ]
      .filter(Boolean)
      .join('\n'),
  );
}

function cmdPublish(flags) {
  const ctx = projectContext(process.cwd());
  if (!ctx.eff.repo) fail('Unknown GitHub repository. Set it with `prs project set --repo owner/name`.');
  const a = analyze(ctx, flags);
  if (a.error) fail(a.error);
  if (a.commits.length === 0) fail('Nothing to publish.');
  if (a.untracked.length && !flags['allow-untracked']) {
    fail(
      `${a.untracked.length} commit(s) have no task trailer: ${a.untracked.map((u) => u.sha).join(', ')}. ` +
        'Attribute them with --map <sha>=<REF>, mark them with --no-task <sha>, or pass --allow-untracked.',
    );
  }
  const secrets = scanSecrets(ctx.cwd, a.range);
  if (secrets.findings.length && !flags['ack-secrets']) {
    fail(
      `Possible secrets in the diff: ${secrets.findings.map((s) => `${s.kind} (${s.file})`).join('; ')}. ` +
        'Remove them, or pass --ack-secrets after a human confirmed they are not secrets.',
    );
  }
  const screenshots = parseScreenshots(flags, a.tasks);
  const head = headSha(ctx.cwd);

  if (ctx.eff.mode === 'commit') {
    if (a.branch !== ctx.base && !flags['any-branch']) {
      fail(`Commit mode publishes from ${ctx.base}, but you are on ${a.branch}. Pass --any-branch to push this branch anyway.`);
    }
    const push = git(['push', 'origin', 'HEAD'], { cwd: ctx.cwd, timeoutMs: 120000 });
    if (!push.ok) fail(`git push failed: ${push.stderr.trim()}`);
    const id = deliveryId({ mode: 'commit', headSha: head });
    const delivery = {
      id,
      mode: 'commit',
      branch: a.branch,
      pr: null,
      commits: a.commits.map((c) => c.short),
      status: 'pushed',
      created_at: now(),
      merged_at: now(),
      tasks: attachScreenshots(a.tasks, screenshots),
    };
    updateLedger(ctx.eff.repo, (l) => upsertDelivery(l, delivery));
    return out(flags, { id, status: 'pushed', tasks: delivery.tasks.map(publicTask) }, `Pushed and recorded ${id} (${delivery.tasks.length} task(s)).`);
  }

  // PR mode
  if (!a.branch || a.branch === 'HEAD') fail('Detached HEAD: create a branch first.');
  if (a.branch === ctx.base) {
    fail(`You are on the base branch (${ctx.base}). Create a delivery branch first, e.g. \`git switch -c ${ctx.eff.branch_prefix}<short-topic>\`.`);
  }
  const bodyFile = flags['body-file'];
  if (!bodyFile || bodyFile === true) fail('--body-file <path> is required (start from the draft written by `prs prepare`).');
  let body;
  try {
    body = fs.readFileSync(String(bodyFile), 'utf8');
  } catch (err) {
    fail(`Cannot read --body-file: ${err.message}`);
  }
  if (hasPlaceholders(body) && !flags['allow-placeholders']) {
    fail('The PR body still has template placeholders. Fill in Changes / How to test / Risks first.');
  }
  body = withMarker(body);
  const title = flags.title;
  if (!title || title === true) fail('--title is required.');

  const push = git(['push', '-u', 'origin', 'HEAD'], { cwd: ctx.cwd, timeoutMs: 120000 });
  if (!push.ok) fail(`git push failed: ${push.stderr.trim()}`);

  const tmpBody = path.join(os.tmpdir(), `prs-body-${process.pid}.md`);
  fs.writeFileSync(tmpBody, body, 'utf8');
  let pr;
  let action;
  try {
    const existing = existingPr(ctx, a.branch);
    if (existing) {
      const r = gh(['pr', 'edit', String(existing.number), '--repo', ctx.eff.repo, '--title', String(title), '--body-file', tmpBody], {
        cwd: ctx.cwd,
        timeoutMs: 60000,
      });
      if (!r.ok) fail(`gh pr edit failed: ${r.stderr.trim()}`);
      pr = { number: existing.number, url: existing.url };
      action = 'updated';
    } else {
      const args = ['pr', 'create', '--repo', ctx.eff.repo, '--base', ctx.base, '--head', a.branch, '--title', String(title), '--body-file', tmpBody];
      if (flags.draft) args.push('--draft');
      const r = gh(args, { cwd: ctx.cwd, timeoutMs: 60000 });
      if (!r.ok) fail(`gh pr create failed: ${r.stderr.trim()}`);
      const url = (r.stdout.match(/https:\/\/\S+\/pull\/\d+/) ?? [])[0];
      if (!url) fail(`gh pr create did not print a PR URL: ${r.stdout.trim()}`);
      pr = { number: Number(url.split('/').pop()), url };
      action = 'created';
    }
  } finally {
    fs.rmSync(tmpBody, { force: true });
  }

  const id = deliveryId({ mode: 'pr', prNumber: pr.number });
  const delivery = {
    id,
    mode: 'pr',
    branch: a.branch,
    pr,
    commits: a.commits.map((c) => c.short),
    status: 'open',
    created_at: now(),
    merged_at: null,
    tasks: attachScreenshots(a.tasks, screenshots),
  };
  updateLedger(ctx.eff.repo, (l) => upsertDelivery(l, delivery));
  out(
    flags,
    { id, action, pr, status: 'open', tasks: delivery.tasks.map(publicTask) },
    `PR ${action}: ${pr.url} (${delivery.tasks.length} task(s), recorded as ${id}).`,
  );
}

function publicTask(t) {
  return { ref: t.ref, action: t.action, screenshots: t.screenshots.length };
}

/** --screenshot <REF>=<path> (repeatable). Missing files are dropped with a warning, never fatal. */
function parseScreenshots(flags, tasks) {
  const map = {};
  const known = new Set(tasks.map((t) => t.ref));
  for (const s of asList(flags.screenshot)) {
    const m = String(s).match(/^([^=]+)=(.+)$/);
    if (!m) continue;
    const ref = normalizeRef(m[1]);
    const file = path.resolve(m[2]);
    if (!ref || !known.has(ref)) {
      process.stderr.write(`warning: screenshot for unknown task ${m[1]} ignored\n`);
      continue;
    }
    if (!fs.existsSync(file)) {
      process.stderr.write(`warning: screenshot ${file} not found, skipped\n`);
      continue;
    }
    (map[ref] = map[ref] ?? []).push(file);
  }
  return map;
}

function attachScreenshots(tasks, map) {
  return tasks.map((t) => ({
    ref: t.ref,
    action: t.action,
    technical_summary: t.technical_summary,
    files: t.files,
    commits: t.commits.map((c) => c.short),
    screenshots: map[t.ref] ?? [],
  }));
}

/**
 * Check open deliveries against GitHub. Bounded: at most `limit` PRs, each with a short timeout,
 * and a delivery checked less than `minAgeMs` ago is skipped. Returns the transitions.
 */
function syncRepo(repo, { cwd, limit = 10, timeoutMs = 8000, minAgeMs = 0 } = {}) {
  const ledger = readLedger(repo);
  const candidates = ledger.deliveries
    .filter((d) => d.status === 'open' && d.pr?.number)
    .filter((d) => !d.checked_at || Date.now() - Date.parse(d.checked_at) >= minAgeMs)
    .slice(0, limit);
  const results = [];
  for (const d of candidates) {
    const r = gh(['pr', 'view', String(d.pr.number), '--repo', repo, '--json', 'state,mergedAt,closedAt,url'], {
      cwd,
      timeoutMs,
    });
    const data = jsonOf(r);
    if (!data) {
      results.push({ id: d.id, error: (r.stderr || 'gh failed').trim().slice(0, 200) });
      if (r.missing) break; // no gh at all: stop trying
      continue;
    }
    let status = 'open';
    if (data.state === 'MERGED') status = 'merged';
    else if (data.state === 'CLOSED') status = 'closed_unmerged';
    results.push({ id: d.id, branch: d.branch, status, changed: status !== 'open', merged_at: data.mergedAt ?? null });
  }
  if (results.length) {
    updateLedger(repo, (l) => {
      for (const res of results) {
        const d = l.deliveries.find((x) => x.id === res.id);
        if (!d || res.error) continue;
        d.checked_at = now();
        if (res.changed) {
          d.status = res.status;
          d.merged_at = res.merged_at;
          d.closed_at = now();
        }
      }
    });
  }
  return results;
}

function cmdSync(flags) {
  const ctx = projectContext(process.cwd());
  if (!ctx.eff.repo) fail('Unknown GitHub repository.');
  const results = syncRepo(ctx.eff.repo, { cwd: ctx.cwd });
  out(flags, { repo: ctx.eff.repo, results }, (d) =>
    d.results.length
      ? d.results.map((r) => (r.error ? `${r.id}: error ${r.error}` : `${r.id}: ${r.status}`)).join('\n')
      : 'No open deliveries.',
  );
}

function cmdList(flags) {
  let ledgers;
  if (flags.all) ledgers = listLedgers();
  else {
    const repo = typeof flags.repo === 'string' ? flags.repo : projectContext(process.cwd()).eff.repo;
    ledgers = [readLedger(repo)];
  }
  const limit = Number(flags.limit ?? 20);
  const rows = ledgers.flatMap((l) =>
    l.deliveries.map((d) => ({
      repo: l.repo,
      id: d.id,
      status: d.status,
      branch: d.branch,
      pr: d.pr?.url ?? null,
      tasks: (d.tasks ?? []).map((t) => `${t.action}:${t.ref}`),
      created_at: d.created_at,
    })),
  );
  rows.sort((x, y) => String(y.created_at).localeCompare(String(x.created_at)));
  const shown = rows.slice(0, limit);
  out(flags, shown, (d) =>
    d.length
      ? d.map((r) => `${r.created_at?.slice(0, 10) ?? ''}  ${r.repo}  ${r.id.padEnd(16)} ${r.status.padEnd(16)} ${r.tasks.join(' ')}  ${r.pr ?? ''}`).join('\n')
      : 'No deliveries recorded.',
  );
}

function cmdLedger(flags) {
  const sub = flags._[1];
  const provider = typeof flags.provider === 'string' ? flags.provider : null;
  let repo = typeof flags.repo === 'string' ? flags.repo : null;
  if (!repo) {
    const ctx = projectContext(process.cwd(), { requireProject: false });
    repo = ctx?.eff?.repo ?? ctx?.p?.repo ?? null;
  }
  if (!repo) fail('--repo owner/name is required outside a configured repository.');
  if (sub === 'show' || sub === undefined) {
    const ledger = readLedger(repo);
    if (flags.pending) {
      if (!provider) fail('--pending needs --provider <name> (e.g. clickup).');
      const prefix = typeof flags.prefix === 'string' ? flags.prefix.toUpperCase() : null;
      return out(flags, { repo, provider, pending: pendingFor(ledger, provider, prefix) }, (d) =>
        d.pending.length
          ? d.pending.map((p) => `${p.id} ${p.status}: ${p.tasks.map((t) => `${t.action}:${t.ref}`).join(' ')}`).join('\n')
          : 'Nothing pending.',
      );
    }
    return out(flags, ledger, (l) => JSON.stringify(l, null, 2));
  }
  if (sub === 'ack') {
    if (!provider) fail('--provider is required.');
    const id = flags.delivery;
    if (!id || id === true) fail('--delivery <id> is required.');
    const refs = asList(flags.task).map((r) => normalizeRef(r) ?? fail(`Invalid task ref ${r}`));
    if (!refs.length) fail('At least one --task <REF> is required.');
    const error = typeof flags.error === 'string' ? flags.error : null;
    updateLedger(repo, (l) => ack(l, { id: String(id), provider, refs, error }));
    return out(flags, { repo, id, provider, refs, error }, `${error ? 'Recorded error for' : 'Acknowledged'} ${refs.join(', ')} in ${id}.`);
  }
  fail(`Unknown ledger subcommand "${sub}". Use show or ack.`);
}

function cmdProject(flags) {
  const sub = flags._[1] ?? 'show';
  const cwd = process.cwd();
  const facts = repoFacts(cwd);
  if (!facts.isGit) fail('Not inside a git repository.');
  const { config } = loadConfig();
  const resolved = resolveProject(cwd, config);
  const key = resolved.entryKey ?? resolved.key;

  if (sub === 'show') {
    const data = {
      toplevel: facts.toplevel,
      key,
      matched_by: resolved.matchedBy,
      configured: Boolean(resolved.project),
      project: resolved.project,
      effective: resolved.project ? effectiveSettings(resolved.project, config, facts) : null,
      detected: { repo: facts.repo, base: detectBase(facts.toplevel, null), frontend: detectFrontend(facts.toplevel) },
    };
    return out(flags, data, (d) => JSON.stringify(d, null, 2));
  }
  if (sub === 'set' || sub === 'exclude') {
    const changes = {};
    if (sub === 'exclude') changes.mode = 'excluded';
    for (const [k, validate] of Object.entries(PROJECT_KEYS)) {
      const flagName = k.replace(/_/g, '-');
      const v = flags[flagName] ?? flags[k];
      if (v === undefined || v === true) continue;
      try {
        changes[k] = validate(String(v));
      } catch (err) {
        fail(err.message);
      }
    }
    if (Object.keys(changes).length === 0) fail(`Nothing to set. Keys: ${Object.keys(PROJECT_KEYS).map((k) => `--${k.replace(/_/g, '-')}`).join(' ')}`);
    const saved = updateConfig((cfg) => {
      const entry = cfg.projects[key] ?? { repo: facts.repo ?? undefined, configured_at: now() };
      Object.assign(entry, changes, { updated_at: now() });
      if (!entry.repo) delete entry.repo;
      if (!entry.mode) entry.mode = cfg.defaults.mode;
      cfg.projects[key] = entry;
      return entry;
    });
    return out(flags, { key, project: saved }, `Saved ${key}: ${JSON.stringify(saved)}`);
  }
  if (sub === 'forget') {
    const removed = updateConfig((cfg) => {
      const had = Boolean(cfg.projects[key]);
      delete cfg.projects[key];
      return had;
    });
    return out(flags, { key, removed }, removed ? `Forgot ${key}.` : `${key} was not configured.`);
  }
  fail(`Unknown project subcommand "${sub}". Use show, set, exclude or forget.`);
}

function cmdConfig(flags) {
  const sub = flags._[1] ?? 'show';
  if (sub === 'show') {
    const { config, error } = loadConfig();
    return out(flags, { path: configPath(), error, defaults: config.defaults, projects: config.projects }, (d) => JSON.stringify(d, null, 2));
  }
  if (sub === 'set') {
    const [k, v] = [flags._[2], flags._[3]];
    if (!k || v === undefined) fail(`Usage: prs config set <key> <value>. Keys: ${Object.keys(DEFAULT_KEYS).join(', ')}`);
    const validate = DEFAULT_KEYS[k];
    if (!validate) fail(`Unknown key "${k}". Keys: ${Object.keys(DEFAULT_KEYS).join(', ')}`);
    let value;
    try {
      value = validate(v);
    } catch (err) {
      fail(err.message);
    }
    updateConfig((cfg) => {
      cfg.defaults[k] = value;
    });
    return out(flags, { key: k, value }, `defaults.${k} = ${JSON.stringify(value)}`);
  }
  fail(`Unknown config subcommand "${sub}". Use show or set.`);
}

function cmdDoctor(flags) {
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok, detail });
  const ghv = gh(['--version'], { timeoutMs: 5000 });
  add('gh installed', ghv.ok, ghv.ok ? ghv.stdout.split('\n')[0] : 'Install GitHub CLI: https://cli.github.com');
  if (ghv.ok) {
    const auth = gh(['auth', 'status'], { timeoutMs: 10000 });
    const txt = `${auth.stdout}\n${auth.stderr}`;
    const acct = (txt.match(/account (\S+)/) ?? [])[1];
    add('gh authenticated', auth.ok, auth.ok ? `as ${acct ?? '?'}` : 'Run `gh auth login`.');
  }
  const gv = git(['--version'], { timeoutMs: 5000 });
  add('git installed', gv.ok, gv.stdout.trim());
  const { error } = loadConfig();
  add('config readable', !error, error ?? configPath());
  const { settings, error: sErr } = readSettings();
  const hooks = settings ? inspectInstalled(settings) : [];
  add('hooks installed', hooks.length === HOOK_COUNT, sErr ? `settings.json: ${sErr}` : `${hooks.length}/${HOOK_COUNT} in ${settingsPath()}`);
  const facts = repoFacts(process.cwd());
  if (facts.isGit) {
    const { config } = loadConfig();
    const p = resolveProject(process.cwd(), config);
    add('current repo', true, p.project ? `${p.effective.repo ?? '?'} (${p.effective.mode})` : `${facts.repo ?? facts.toplevel} — not configured`);
  }
  const ok = checks.every((c) => c.ok);
  out(flags, { ok, checks }, (d) => d.checks.map((c) => `${c.ok ? '✔' : '✖'} ${c.name}: ${c.detail}`).join('\n'));
  if (!ok) process.exitCode = 1;
}

// ---------------------------------------------------------------------------------------------
// hooks (never throw, never block)

function cmdSessionStart() {
  const input = readHookInput();
  const cwd = input.cwd || process.cwd();
  let ctx;
  try {
    ctx = projectContext(cwd, { requireProject: false });
  } catch {
    return;
  }
  if (!ctx) return;
  if (!ctx.eff) {
    if (!ctx.p.project && ctx.p.repo && ctx.config.defaults.suggest_setup) {
      process.stdout.write(
        `github-prs: ${ctx.p.repo} is not set up. If the user wants PRs that bundle task commits, offer /pr-setup; ` +
          `to stop this hint for this repo run \`${CLI} project exclude\`.\n`,
      );
    }
    return;
  }
  const lines = [`github-prs: ${ctx.eff.repo ?? ctx.cwd} · mode ${ctx.eff.mode} · base ${ctx.base ?? '?'} · language ${ctx.eff.language}.`];
  if (ctx.eff.repo) {
    let results = [];
    try {
      results = syncRepo(ctx.eff.repo, { cwd: ctx.cwd, limit: 5, timeoutMs: 3000, minAgeMs: 60 * 1000 });
    } catch {
      /* fail-open */
    }
    const current = currentBranch(ctx.cwd);
    for (const r of results.filter((x) => x.changed)) {
      lines.push(`PR ${r.id} is now ${r.status}.`);
      // A PR merged or closed on github.com leaves its local branch behind. Suggest the cleanup
      // (never do it): `-d` refuses to delete unmerged work, so the suggestion is always safe.
      const branch = r.branch;
      if (branch && branch !== current && git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: ctx.cwd }).ok) {
        lines.push(
          `Its local branch ${branch} can be removed: \`git branch -d ${branch}\`` +
            (r.status === 'merged' ? ' (use -D if the PR was squash-merged and git reports it as unmerged).' : '.'),
        );
      }
    }
    try {
      const ledger = readLedger(ctx.eff.repo);
      const open = ledger.deliveries.filter((d) => d.status === 'open');
      if (open.length) lines.push(`Open deliveries: ${open.map((d) => `${d.id} (${d.tasks.length} task(s))`).join(', ')}.`);
      // Only worth saying when a consumer exists; otherwise it is noise in every session.
      const consumerInstalled = fs.existsSync(path.join(claudeHome(), 'clickup-flow', 'src', 'cli.mjs'));
      const pending = consumerInstalled ? pendingFor(ledger, 'clickup', 'CU') : [];
      if (pending.length) {
        lines.push(
          `Task-board updates waiting: ${pending.length} delivery(ies). A task-board tool (e.g. claude-clickup-tasks) reads them with ` +
            `\`${CLI} ledger show --pending --provider clickup --json\`.`,
        );
      }
    } catch {
      /* fail-open */
    }
  }
  lines.push(`Use /pr to bundle task commits into a PR. Commits carry trailers: "Closes: CU-<id>" or "Refs: CU-<id>".`);
  process.stdout.write(`${lines.join('\n')}\n`);
}

function cmdStopHook() {
  const input = readHookInput();
  try {
    if (input.stop_hook_active) return;
    const cwd = input.cwd || process.cwd();
    const ctx = projectContext(cwd, { requireProject: false });
    if (!ctx?.eff) return;
    const sessionId = String(input.session_id ?? 'unknown');
    const stateFile = path.join(stateDir(), 'reminded.json');
    const already = readJson(stateFile, {});
    const key = `${sessionId}|${ctx.cwd}`;
    if (already[key]) return;
    const a = analyze(ctx, {});
    if (a.error || a.tasks.length === 0) return;
    if (ctx.eff.mode === 'pr') {
      const ledger = readLedger(ctx.eff.repo ?? '');
      const open = ledger.deliveries.find((d) => d.status === 'open' && d.branch === a.branch);
      const head = headSha(ctx.cwd)?.slice(0, 7);
      if (open && open.commits?.includes(head)) return; // everything is already in the PR
    }
    const refs = a.tasks.map((t) => t.ref).join(', ');
    const msg =
      ctx.eff.mode === 'pr'
        ? message(ctx.eff.language, 'stopReminder', a.commits.length, refs)
        : message(ctx.eff.language, 'stopReminderCommit', a.commits.length, refs);
    withLock(stateFile, () => {
      const cur = readJson(stateFile, {});
      cur[key] = now();
      const entries = Object.entries(cur).sort((x, y) => String(y[1]).localeCompare(String(x[1]))).slice(0, 200);
      writeJsonAtomic(stateFile, Object.fromEntries(entries));
    });
    process.stdout.write(`${JSON.stringify({ systemMessage: msg })}\n`);
  } catch {
    /* never block a stop */
  }
}

// ---------------------------------------------------------------------------------------------

const USAGE = `prs — claude-github-prs runtime CLI

  context [--json]                     State of the current repo's pending delivery
  prepare [--json] [--map ...]         Collect commits and trailers, write the PR draft
  publish --title T --body-file F      Push and create/update the PR, record the delivery
          [--draft] [--map <sha>=[closes:]<REF>] [--no-task <sha>] [--allow-untracked]
          [--screenshot <REF>=<file>] [--ack-secrets] [--any-branch]
  sync [--json]                        Check open PRs and record merges
  list [--repo o/r | --all] [--json]   Delivery history
  ledger show [--pending --provider P [--prefix CU]] [--repo o/r] [--json]
  ledger ack --provider P --delivery ID --task REF [--task REF...] [--error MSG]
  project show|set|exclude|forget      Per-repo settings (--mode pr|commit, --base, --repo,
                                       --language, --screenshots off|ask|auto, --screenshot-url)
  config show | config set <key> <v>   Global defaults (${Object.keys(DEFAULT_KEYS).join(', ')})
  doctor [--json]                      Check gh, auth, hooks and config

Hooks: session-start, stop-hook (installed by the installer; never block).
Modes: ${MODES.join(', ')}.`;

export function main(argv = process.argv.slice(2)) {
  const flags = parseFlags(argv);
  const cmd = flags._[0];
  try {
    switch (cmd) {
      case 'context':
        return cmdContext(flags);
      case 'prepare':
        return cmdPrepare(flags);
      case 'publish':
        return cmdPublish(flags);
      case 'sync':
        return cmdSync(flags);
      case 'list':
        return cmdList(flags);
      case 'ledger':
        return cmdLedger(flags);
      case 'project':
        return cmdProject(flags);
      case 'config':
        return cmdConfig(flags);
      case 'doctor':
        return cmdDoctor(flags);
      case 'session-start':
        return cmdSessionStart();
      case 'stop-hook':
        return cmdStopHook();
      case undefined:
      case 'help':
      case '--help':
      case '-h':
        process.stdout.write(`${USAGE}\n`);
        return;
      default:
        fail(`Unknown command "${cmd}".\n\n${USAGE}`);
    }
  } catch (err) {
    if (flags.json) process.stdout.write(`${JSON.stringify({ error: err.message })}\n`);
    else process.stderr.write(`prs: ${err.message}\n`);
    process.exitCode = err instanceof UserError ? 2 : 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF) main();
