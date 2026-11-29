#!/usr/bin/env node
//
// End-to-end tests for claude-github-prs. Everything runs against a throwaway CLAUDE_CONFIG_DIR,
// throwaway git repositories (with a local bare "origin") and a fake `gh`, so the suite never
// touches the real Claude Code configuration or GitHub.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { parseRefList, normalizeRef, groupByTask } from '../src/lib/git.mjs';
import { parseGithubRepo } from '../src/lib/config.mjs';
import { bodySkeleton, hasPlaceholders, withMarker, MARKER, templateWords } from '../src/lib/text.mjs';
import { pendingFor, ack, upsertDelivery } from '../src/lib/ledger.mjs';
import { HOOK_COUNT, HOOK_MARKER } from '../src/lib/settings.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const CLI = path.join(REPO, 'src', 'cli.mjs');
const INSTALLER = path.join(REPO, 'src', 'installer.mjs');
const FAKE_GH = path.join(HERE, 'fake-gh.mjs');

let passed = 0;
const failures = [];
async function test(name, fn) {
  try {
    await fn();
    passed++;
    process.stdout.write(`  ✔ ${name}\n`);
  } catch (err) {
    failures.push({ name, err });
    process.stdout.write(`  ✖ ${name}\n    ${err.stack?.split('\n').slice(0, 3).join('\n    ')}\n`);
  }
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}
function eq(a, b, msg) {
  const x = JSON.stringify(a);
  const y = JSON.stringify(b);
  if (x !== y) throw new Error(`${msg}\n      expected ${y}\n      got      ${x}`);
}

// ---------------------------------------------------------------------------------------------
// sandbox helpers

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prs-test-'));
  const env = {
    ...process.env,
    CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
    PRS_GH_BIN: FAKE_GH,
    FAKE_GH_STATE: path.join(root, 'gh.json'),
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
    GIT_CONFIG_GLOBAL: path.join(root, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
  };
  fs.writeFileSync(env.GIT_CONFIG_GLOBAL, '[init]\n\tdefaultBranch = main\n[commit]\n\tgpgsign = false\n');
  fs.writeFileSync(env.FAKE_GH_STATE, JSON.stringify({ prs: [], auth: true }));
  return { root, env };
}

function sh(cmd, args, { cwd, env, input } = {}) {
  const r = spawnSync(cmd, args, { cwd, env, input, encoding: 'utf8' });
  return { code: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

function gitOk(sb, cwd, ...args) {
  const r = sh('git', args, { cwd, env: sb.env });
  if (r.code !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

function prs(sb, cwd, args, input) {
  return sh(process.execPath, [CLI, ...args], { cwd, env: sb.env, input });
}

function prsJson(sb, cwd, args) {
  const r = prs(sb, cwd, [...args, '--json']);
  try {
    return { ...r, data: JSON.parse(r.stdout) };
  } catch {
    throw new Error(`not JSON (code ${r.code}): ${r.stdout}\n${r.stderr}`);
  }
}

/** A repo with a bare origin and one commit on main, configured for github-prs. */
function makeRepo(sb, { mode = 'pr', configure = true } = {}) {
  const bare = path.join(sb.root, 'origin.git');
  gitOk(sb, sb.root, 'init', '--bare', '-b', 'main', bare);
  const work = path.join(sb.root, 'app');
  gitOk(sb, sb.root, 'clone', bare, work);
  fs.writeFileSync(path.join(work, 'README.md'), '# app\n');
  gitOk(sb, work, 'add', '.');
  gitOk(sb, work, 'commit', '-m', 'init');
  gitOk(sb, work, 'push', '-u', 'origin', 'main');
  if (configure) {
    const r = prs(sb, work, ['project', 'set', '--mode', mode, '--repo', 'acme/app', '--base', 'main']);
    if (r.code !== 0) throw new Error(`project set failed: ${r.stderr}`);
  }
  return work;
}

function commit(sb, cwd, file, content, message) {
  fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  fs.writeFileSync(path.join(cwd, file), content);
  gitOk(sb, cwd, 'add', '.');
  gitOk(sb, cwd, 'commit', '-m', message);
  return gitOk(sb, cwd, 'rev-parse', '--short=7', 'HEAD');
}

function ghState(sb) {
  return JSON.parse(fs.readFileSync(sb.env.FAKE_GH_STATE, 'utf8'));
}
function setGhState(sb, s) {
  fs.writeFileSync(sb.env.FAKE_GH_STATE, JSON.stringify(s));
}
function ledgerOf(sb) {
  return JSON.parse(fs.readFileSync(path.join(sb.env.CLAUDE_CONFIG_DIR, 'github-prs', 'prs', 'acme__app.json'), 'utf8'));
}

function fillBody(file) {
  const body = fs
    .readFileSync(file, 'utf8')
    .replace(/<!-- One bullet[^>]*-->/, '- `src/auth/session.js`: keep the session.')
    .replace(/<!-- Steps a reviewer[^>]*-->/, '1. Run the cron.')
    .replace(/<!-- What could break[^>]*-->/, 'None known.');
  fs.writeFileSync(file, body);
}

// ---------------------------------------------------------------------------------------------

console.log('unit');

await test('normalizeRef uppercases the prefix and keeps the id', () => {
  eq(normalizeRef('cu-0a1b2c3d4'), 'CU-0a1b2c3d4', 'clickup');
  eq(normalizeRef('JIRA-ENG-123'), 'JIRA-ENG-123', 'jira-like');
  eq(normalizeRef('not a ref'), null, 'junk');
  eq(normalizeRef('#123'), null, 'github issue syntax is not a task ref');
});

await test('parseRefList splits on commas and spaces and reports junk', () => {
  eq(parseRefList('CU-a1, CU-b2  CU-c3'), { refs: ['CU-a1', 'CU-b2', 'CU-c3'], invalid: [] }, 'list');
  eq(parseRefList('CU-a1, ???'), { refs: ['CU-a1'], invalid: ['???'] }, 'junk');
});

await test('groupByTask: closes wins over refs, mapping attributes trailer-less commits', () => {
  const commits = [
    { sha: 'aaaaaaa1', short: 'aaaaaaa', subject: 'one', closes: [], refs: ['CU-x'], invalid: [], files: [{ path: 'a.js', added: 1, deleted: 0 }] },
    { sha: 'bbbbbbb2', short: 'bbbbbbb', subject: 'two', closes: ['CU-x'], refs: [], invalid: [], files: [{ path: 'b.js', added: 1, deleted: 0 }] },
    { sha: 'ccccccc3', short: 'ccccccc', subject: 'three', closes: [], refs: [], invalid: [], files: [] },
    { sha: 'ddddddd4', short: 'ddddddd', subject: 'four', closes: [], refs: [], invalid: [], files: [] },
  ];
  const { tasks, untracked } = groupByTask(commits, { ccccccc: { ref: 'CU-y', action: 'refs' } });
  eq(tasks.map((t) => [t.ref, t.action, t.commits.length]), [['CU-x', 'closes', 2], ['CU-y', 'refs', 1]], 'tasks');
  eq(tasks[0].files, ['a.js', 'b.js'], 'files');
  eq(untracked.map((c) => c.short), ['ddddddd'], 'untracked');
  const none = groupByTask(commits, { ddddddd: { none: true }, ccccccc: { none: true } });
  eq(none.untracked.length, 0, '--no-task removes commits from untracked');
});

await test('sizeOf ignores root files when counting areas', async () => {
  const { sizeOf } = await import('../src/lib/git.mjs');
  const c = [{ files: [{ path: 'README.md', added: 1, deleted: 0 }, { path: 'src/a.js', added: 2, deleted: 1 }, { path: 'test/a.mjs', added: 1, deleted: 0 }] }];
  const s = sizeOf(c);
  eq([s.areas, s.lines, s.files], [['src', 'test'], 5, 3], 'areas without the root');
});

await test('parseGithubRepo handles ssh, https and non-GitHub remotes', () => {
  eq(parseGithubRepo('git@github.com:acme/app.git'), 'acme/app', 'ssh');
  eq(parseGithubRepo('https://github.com/acme/app'), 'acme/app', 'https');
  eq(parseGithubRepo('ssh://git@github.com/acme/app.git'), 'acme/app', 'ssh url');
  eq(parseGithubRepo('/tmp/origin.git'), null, 'local');
  eq(parseGithubRepo('git@gitlab.com:acme/app.git'), null, 'gitlab');
});

await test('PR template: language words, placeholders and a single marker', () => {
  const tasks = [{ ref: 'CU-abc', action: 'closes' }, { ref: 'JIRA-1', action: 'refs' }];
  const en = bodySkeleton(tasks, 'en');
  assert(en.includes('## Tasks') && en.includes('✅ Closes [CU-abc](https://app.clickup.com/t/abc)'), 'english body');
  assert(en.includes('🔄 Refs JIRA-1'), 'unknown provider has no link');
  assert(hasPlaceholders(en), 'skeleton has placeholders');
  const es = bodySkeleton(tasks, 'es-MX');
  assert(es.includes('## Tareas') && es.includes('Cierra') && es.includes('Avanza'), 'spanish words');
  eq(templateWords('pt').translate, true, 'unknown language asks the model to translate');
  const twice = withMarker(withMarker('body'));
  eq(twice.split(MARKER).length - 1, 1, 'marker appears once');
});

await test('ledger: an open ack does not hide the later merged state', () => {
  const ledger = { repo: 'acme/app', deliveries: [] };
  upsertDelivery(ledger, { id: 'pr-41', status: 'open', tasks: [{ ref: 'CU-a', action: 'closes' }, { ref: 'JIRA-1', action: 'refs' }] });
  eq(pendingFor(ledger, 'clickup', 'CU').map((d) => d.tasks.map((t) => t.ref)), [['CU-a']], 'prefix filter');
  ack(ledger, { id: 'pr-41', provider: 'clickup', refs: ['CU-a'] });
  eq(pendingFor(ledger, 'clickup', 'CU').length, 0, 'nothing pending after ack at open');
  ledger.deliveries[0].status = 'merged';
  eq(pendingFor(ledger, 'clickup', 'CU').length, 1, 'pending again after merge');
  ack(ledger, { id: 'pr-41', provider: 'clickup', refs: ['CU-a'] });
  eq(pendingFor(ledger, 'clickup', 'CU').length, 0, 'done');
  eq(ledger.deliveries[0].consumed.clickup.tasks_ok, ['CU-a'], 'tasks_ok only after a final status');
  let threw = false;
  try {
    ack(ledger, { id: 'pr-41', provider: 'clickup', refs: ['CU-zzz'] });
  } catch {
    threw = true;
  }
  assert(threw, 'acking a ref outside the delivery is refused');
});

// ---------------------------------------------------------------------------------------------

console.log('installer');

await test('install keeps user settings, adds our hooks once, renders the CLI path', () => {
  const sb = sandbox();
  const settingsFile = path.join(sb.env.CLAUDE_CONFIG_DIR, 'settings.json');
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  const user = {
    model: 'opus',
    permissions: { allow: ['Bash(ls:*)'], deny: ['Bash(rm -rf:*)'] },
    hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo mine' }] }], PreToolUse: [] },
  };
  fs.writeFileSync(settingsFile, JSON.stringify(user));
  for (let i = 0; i < 2; i++) {
    const r = sh(process.execPath, [INSTALLER, '--language', 'es'], { env: sb.env });
    assert(r.code === 0, `install failed: ${r.stderr}`);
  }
  const s = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  eq(s.model, 'opus', 'unknown keys kept');
  assert(s.permissions.allow.includes('Bash(ls:*)') && s.permissions.deny.includes('Bash(rm -rf:*)'), 'user permissions kept');
  assert(Array.isArray(s.hooks.PreToolUse) && s.hooks.PreToolUse.length === 0, 'user empty event kept');
  const all = JSON.stringify(s.hooks);
  assert(all.includes('echo mine'), 'user hook kept');
  eq((all.match(new RegExp(HOOK_MARKER.replace(/[/.]/g, '\\$&'), 'g')) ?? []).length, HOOK_COUNT, 'our hooks installed exactly once');
  const skill = fs.readFileSync(path.join(sb.env.CLAUDE_CONFIG_DIR, 'skills', 'github-prs', 'SKILL.md'), 'utf8');
  assert(!skill.includes('{{CLI}}') && skill.includes('github-prs/src/cli.mjs'), 'skill rendered with CLI path');
  assert(fs.existsSync(path.join(sb.env.CLAUDE_CONFIG_DIR, 'commands', 'pr.md')), '/pr installed');
  const cfg = JSON.parse(fs.readFileSync(path.join(sb.env.CLAUDE_CONFIG_DIR, 'github-prs', 'config.json'), 'utf8'));
  eq(cfg.defaults.language, 'es', 'language saved');
});

await test('install backs up a same-named command it did not install', () => {
  const sb = sandbox();
  const cmd = path.join(sb.env.CLAUDE_CONFIG_DIR, 'commands', 'pr.md');
  fs.mkdirSync(path.dirname(cmd), { recursive: true });
  fs.writeFileSync(cmd, 'my own /pr');
  const r = sh(process.execPath, [INSTALLER], { env: sb.env });
  assert(r.code === 0, r.stderr);
  const backups = fs.readdirSync(path.dirname(cmd)).filter((f) => f.startsWith('pr.md.bak-'));
  eq(backups.length, 1, 'one backup');
  eq(fs.readFileSync(path.join(path.dirname(cmd), backups[0]), 'utf8'), 'my own /pr', 'backup content');
});

await test('uninstall removes only our entries; --purge removes data', () => {
  const sb = sandbox();
  const settingsFile = path.join(sb.env.CLAUDE_CONFIG_DIR, 'settings.json');
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  fs.writeFileSync(settingsFile, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo bye' }] }] }, permissions: { allow: ['Bash(ls:*)', 'Bash(gh pr view:*)'] } }));
  sh(process.execPath, [INSTALLER], { env: sb.env }); // twice: the second run must not claim the user's entry
  sh(process.execPath, [INSTALLER], { env: sb.env });
  const r = sh(process.execPath, [INSTALLER, '--uninstall'], { env: sb.env });
  assert(r.code === 0, r.stderr);
  const s = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  eq(s.hooks, { Stop: [{ hooks: [{ type: 'command', command: 'echo bye' }] }] }, 'only user hook left');
  eq(s.permissions.allow, ['Bash(ls:*)', 'Bash(gh pr view:*)'], 'user permissions left, including one we would also add');
  assert(!fs.existsSync(path.join(sb.env.CLAUDE_CONFIG_DIR, 'commands', 'pr.md')), 'command removed');
  assert(fs.existsSync(path.join(sb.env.CLAUDE_CONFIG_DIR, 'github-prs', 'config.json')), 'config kept without --purge');
  sh(process.execPath, [INSTALLER, '--uninstall', '--purge'], { env: sb.env });
  assert(!fs.existsSync(path.join(sb.env.CLAUDE_CONFIG_DIR, 'github-prs')), 'purged');
});

await test('install refuses to touch an invalid settings.json', () => {
  const sb = sandbox();
  const settingsFile = path.join(sb.env.CLAUDE_CONFIG_DIR, 'settings.json');
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  fs.writeFileSync(settingsFile, '{ broken');
  const r = sh(process.execPath, [INSTALLER], { env: sb.env });
  assert(r.code !== 0, 'should fail');
  eq(fs.readFileSync(settingsFile, 'utf8'), '{ broken', 'file untouched');
});

// ---------------------------------------------------------------------------------------------

console.log('PR mode');

await test('full flow: trailers → prepare → publish → merge → sync → ledger ack', () => {
  const sb = sandbox();
  const work = makeRepo(sb);
  gitOk(sb, work, 'switch', '-c', 'pr/auth-session');
  commit(sb, work, 'src/auth/session.js', 'x=1\n', 'fix: keep session\n\nCloses: CU-0a1b2c3d4');
  commit(sb, work, 'src/reports/filters.js', 'y=1\n', 'feat: remember filter\n\nRefs: CU-0e5f6a7b8');

  const ctx = prsJson(sb, work, ['context']).data;
  eq([ctx.mode, ctx.base, ctx.branch, ctx.commits], ['pr', 'main', 'pr/auth-session', 2], 'context');

  const prep = prsJson(sb, work, ['prepare']).data;
  eq(prep.tasks.map((t) => [t.ref, t.action]), [['CU-0a1b2c3d4', 'closes'], ['CU-0e5f6a7b8', 'refs']], 'tasks');
  eq(prep.untracked, [], 'no untracked');
  assert(fs.existsSync(prep.draft_file), 'draft written');

  const early = prs(sb, work, ['publish', '--title', 'Auth fixes', '--body-file', prep.draft_file]);
  assert(early.code === 2 && /placeholders/.test(early.stderr), 'placeholders block publishing');

  fillBody(prep.draft_file);
  const pub = prsJson(sb, work, ['publish', '--title', 'Auth fixes', '--body-file', prep.draft_file]).data;
  eq([pub.id, pub.action, pub.pr.number], ['pr-41', 'created', 41], 'published');
  const gs = ghState(sb);
  assert(gs.prs[0].body.trimEnd().endsWith(MARKER), 'body has the marker');
  eq([gs.prs[0].head, gs.prs[0].base], ['pr/auth-session', 'main'], 'head and base');
  assert(gitOk(sb, work, 'ls-remote', 'origin', 'pr/auth-session').length > 0, 'branch pushed');

  let ledger = ledgerOf(sb);
  eq([ledger.deliveries[0].status, ledger.deliveries[0].tasks.length], ['open', 2], 'ledger open');

  // A second publish updates the same PR instead of opening another one.
  commit(sb, work, 'src/reports/filters.js', 'y=2\n', 'fix: filter\n\nCloses: CU-0e5f6a7b8');
  const prep2 = prsJson(sb, work, ['prepare']).data;
  eq(prep2.existing_pr?.number, 41, 'prepare sees the existing PR');
  fillBody(prep2.draft_file);
  const pub2 = prsJson(sb, work, ['publish', '--title', 'Auth fixes', '--body-file', prep2.draft_file]).data;
  eq([pub2.action, ghState(sb).prs.length], ['updated', 1], 'updated, not duplicated');
  eq(ledgerOf(sb).deliveries[0].tasks.map((t) => t.action), ['closes', 'closes'], 'refs became closes');

  const pendingOpen = prsJson(sb, work, ['ledger', 'show', '--pending', '--provider', 'clickup', '--prefix', 'CU']).data;
  eq(pendingOpen.pending[0].status, 'open', 'pending while open');
  prs(sb, work, ['ledger', 'ack', '--provider', 'clickup', '--delivery', 'pr-41', '--task', 'CU-0a1b2c3d4', '--task', 'CU-0e5f6a7b8']);
  eq(prsJson(sb, work, ['ledger', 'show', '--pending', '--provider', 'clickup']).data.pending, [], 'acked at open');

  const s = ghState(sb);
  s.prs[0].state = 'MERGED';
  s.prs[0].mergedAt = '2026-11-30T12:00:00Z';
  setGhState(sb, s);
  const sync = prsJson(sb, work, ['sync']).data;
  eq(sync.results[0].status, 'merged', 'sync sees the merge');
  ledger = ledgerOf(sb);
  eq([ledger.deliveries[0].status, ledger.deliveries[0].merged_at], ['merged', '2026-11-30T12:00:00Z'], 'ledger merged');
  const pendingMerged = prsJson(sb, work, ['ledger', 'show', '--pending', '--provider', 'clickup']).data;
  eq(pendingMerged.pending[0].tasks.length, 2, 'merge makes tasks pending again');
});

await test('publish refuses the base branch and trailer-less commits; --map fixes attribution', () => {
  const sb = sandbox();
  const work = makeRepo(sb);
  commit(sb, work, 'a.txt', 'a', 'feat: a\n\nCloses: CU-aaa');
  const onBase = prs(sb, work, ['publish', '--title', 't', '--body-file', 'x']);
  assert(onBase.code === 2 && /base branch/.test(onBase.stderr), 'base branch refused');
  gitOk(sb, work, 'switch', '-c', 'pr/a');
  const sha = commit(sb, work, 'b.txt', 'b', 'feat: forgot the trailer');
  const prep = prsJson(sb, work, ['prepare']).data;
  eq(prep.untracked.map((u) => u.sha), [sha], 'untracked reported');
  fillBody(prep.draft_file);
  const refused = prs(sb, work, ['publish', '--title', 't', '--body-file', prep.draft_file]);
  assert(refused.code === 2 && /no task trailer/.test(refused.stderr), 'untracked refused');
  const ok = prsJson(sb, work, ['publish', '--title', 't', '--body-file', prep.draft_file, '--map', `${sha}=refs:CU-bbb`]).data;
  eq(ok.tasks.map((t) => `${t.action}:${t.ref}`), ['closes:CU-aaa', 'refs:CU-bbb'], 'mapped');
});

await test('possible secrets block publishing until acknowledged', () => {
  const sb = sandbox();
  const work = makeRepo(sb);
  gitOk(sb, work, 'switch', '-c', 'pr/s');
  commit(sb, work, 'cfg.js', "const k = 'AKIAABCDEFGHIJKLMNOP';\n", 'feat: cfg\n\nCloses: CU-sss');
  const prep = prsJson(sb, work, ['prepare']).data;
  eq(prep.secrets.map((s) => s.kind), ['AWS access key'], 'detected');
  fillBody(prep.draft_file);
  const r = prs(sb, work, ['publish', '--title', 't', '--body-file', prep.draft_file]);
  assert(r.code === 2 && /secrets/.test(r.stderr), 'blocked');
  eq(ghState(sb).prs.length, 0, 'no PR created');
  const ok = prs(sb, work, ['publish', '--title', 't', '--body-file', prep.draft_file, '--ack-secrets']);
  assert(ok.code === 0, ok.stderr);
});

await test('soft size limit warns but does not block', () => {
  const sb = sandbox();
  const work = makeRepo(sb);
  prs(sb, work, ['config', 'set', 'max_tasks', '1']);
  gitOk(sb, work, 'switch', '-c', 'pr/big');
  commit(sb, work, 'a.txt', 'a', 'a\n\nCloses: CU-1a');
  commit(sb, work, 'b.txt', 'b', 'b\n\nCloses: CU-2b');
  const prep = prsJson(sb, work, ['prepare']).data;
  assert(prep.warnings.some((w) => /soft limit 1/.test(w)), 'warned');
  fillBody(prep.draft_file);
  assert(prs(sb, work, ['publish', '--title', 't', '--body-file', prep.draft_file]).code === 0, 'still publishes');
});

// ---------------------------------------------------------------------------------------------

console.log('commit mode');

await test('commit mode pushes the base branch and records a pushed delivery', () => {
  const sb = sandbox();
  const work = makeRepo(sb, { mode: 'commit' });
  commit(sb, work, 'a.txt', 'a', 'fix: a\n\nCloses: CU-c1');
  const prep = prsJson(sb, work, ['prepare']).data;
  eq([prep.mode, prep.draft_file, prep.tasks.length], ['commit', null, 1], 'no draft in commit mode');
  const pub = prsJson(sb, work, ['publish']).data;
  eq(pub.status, 'pushed', 'pushed');
  eq(gitOk(sb, work, 'rev-parse', 'HEAD'), gitOk(sb, work, 'rev-parse', 'origin/main'), 'origin updated');
  const pending = prsJson(sb, work, ['ledger', 'show', '--pending', '--provider', 'clickup']).data.pending;
  eq([pending[0].status, pending[0].tasks[0].ref], ['pushed', 'CU-c1'], 'pending for the board');
  const again = prs(sb, work, ['prepare']);
  assert(again.code === 2 && /No unpushed commits/.test(again.stderr), 'nothing left');
});

// ---------------------------------------------------------------------------------------------

console.log('hooks');

await test('session-start: hint for an unconfigured GitHub repo, silence elsewhere', () => {
  const sb = sandbox();
  const work = makeRepo(sb, { configure: false });
  gitOk(sb, work, 'remote', 'set-url', 'origin', 'git@github.com:acme/app.git');
  const r = prs(sb, work, ['session-start'], JSON.stringify({ cwd: work, session_id: 's1' }));
  assert(r.code === 0 && /not set up/.test(r.stdout), `hint expected: ${r.stdout}`);
  const plain = prs(sb, sb.root, ['session-start'], JSON.stringify({ cwd: sb.root }));
  eq([plain.code, plain.stdout], [0, ''], 'not a repo: silent');
  prs(sb, work, ['project', 'exclude']);
  const ex = prs(sb, work, ['session-start'], JSON.stringify({ cwd: work }));
  eq(ex.stdout, '', 'excluded: silent');
});

await test('session-start: detects a merge and announces pending board updates', () => {
  const sb = sandbox();
  const work = makeRepo(sb);
  gitOk(sb, work, 'switch', '-c', 'pr/x');
  commit(sb, work, 'a.txt', 'a', 'a\n\nCloses: CU-m1');
  const prep = prsJson(sb, work, ['prepare']).data;
  fillBody(prep.draft_file);
  prs(sb, work, ['publish', '--title', 't', '--body-file', prep.draft_file]);
  const s = ghState(sb);
  s.prs[0].state = 'MERGED';
  setGhState(sb, s);
  gitOk(sb, work, 'switch', 'main');
  const r = prs(sb, work, ['session-start'], JSON.stringify({ cwd: work }));
  assert(/PR pr-41 is now merged/.test(r.stdout), `merge announced: ${r.stdout}`);
  assert(/git branch -d pr\/x/.test(r.stdout), `branch cleanup suggested: ${r.stdout}`);
  assert(!/Task-board updates waiting/.test(r.stdout), 'no board hint without a board tool installed');
  const fakeConsumer = path.join(sb.env.CLAUDE_CONFIG_DIR, 'clickup-flow', 'src');
  fs.mkdirSync(fakeConsumer, { recursive: true });
  fs.writeFileSync(path.join(fakeConsumer, 'cli.mjs'), '');
  const r2 = prs(sb, work, ['session-start'], JSON.stringify({ cwd: work }));
  assert(/Task-board updates waiting/.test(r2.stdout), 'pending announced when the board tool is installed');
});

await test('session-start never fails when gh is missing', () => {
  const sb = sandbox();
  const work = makeRepo(sb);
  gitOk(sb, work, 'switch', '-c', 'pr/x');
  commit(sb, work, 'a.txt', 'a', 'a\n\nCloses: CU-m1');
  const prep = prsJson(sb, work, ['prepare']).data;
  fillBody(prep.draft_file);
  prs(sb, work, ['publish', '--title', 't', '--body-file', prep.draft_file]);
  const env = { ...sb.env, PRS_GH_BIN: path.join(sb.root, 'no-such-gh') };
  const r = sh(process.execPath, [CLI, 'session-start'], { cwd: work, env, input: JSON.stringify({ cwd: work }) });
  eq(r.code, 0, 'exit 0');
  assert(/github-prs:/.test(r.stdout), 'brief still printed');
});

await test('stop-hook reminds once per session, in the configured language, never blocks', () => {
  const sb = sandbox();
  const work = makeRepo(sb);
  prs(sb, work, ['project', 'set', '--language', 'es']);
  gitOk(sb, work, 'switch', '-c', 'pr/r');
  commit(sb, work, 'a.txt', 'a', 'a\n\nCloses: CU-r1');
  const input = JSON.stringify({ cwd: work, session_id: 'sess-1' });
  const first = prs(sb, work, ['stop-hook'], input);
  eq(first.code, 0, 'exit 0');
  const msg = JSON.parse(first.stdout).systemMessage;
  assert(/todavía no están en un PR/.test(msg) && /CU-r1/.test(msg), `spanish reminder: ${msg}`);
  eq(prs(sb, work, ['stop-hook'], input).stdout, '', 'second time silent');
  assert(prs(sb, work, ['stop-hook'], JSON.stringify({ cwd: work, session_id: 'sess-2' })).stdout.length > 0, 'new session reminded');
  const active = prs(sb, work, ['stop-hook'], JSON.stringify({ cwd: work, session_id: 'sess-3', stop_hook_active: true }));
  eq(active.stdout, '', 'no reminder inside a stop-hook continuation');
});

await test('stop-hook is silent when everything is already in the open PR', () => {
  const sb = sandbox();
  const work = makeRepo(sb);
  gitOk(sb, work, 'switch', '-c', 'pr/done');
  commit(sb, work, 'a.txt', 'a', 'a\n\nCloses: CU-d1');
  const prep = prsJson(sb, work, ['prepare']).data;
  fillBody(prep.draft_file);
  prs(sb, work, ['publish', '--title', 't', '--body-file', prep.draft_file]);
  eq(prs(sb, work, ['stop-hook'], JSON.stringify({ cwd: work, session_id: 'z' })).stdout, '', 'silent');
});

// ---------------------------------------------------------------------------------------------

console.log('config and concurrency');

await test('project set validates values; worktrees share the entry by repo', () => {
  const sb = sandbox();
  const work = makeRepo(sb);
  const bad = prs(sb, work, ['project', 'set', '--mode', 'yolo']);
  assert(bad.code === 2 && /mode must be/.test(bad.stderr), 'invalid mode refused');
  const badLang = prs(sb, work, ['project', 'set', '--language', 'español']);
  assert(badLang.code === 2, 'invalid language refused');
  const wt = path.join(sb.root, 'wt');
  gitOk(sb, work, 'worktree', 'add', '-b', 'pr/wt', wt);
  // the worktree's origin is a local path, so only the explicit repo field can link it
  const show = prsJson(sb, wt, ['project', 'show']).data;
  eq(show.configured, false, 'local-path origin cannot be matched by repo');
  gitOk(sb, work, 'remote', 'set-url', 'origin', 'git@github.com:acme/app.git');
  const show2 = prsJson(sb, wt, ['project', 'show']).data;
  eq([show2.configured, show2.matched_by], [true, 'repo'], 'matched by owner/repo');
});

await test('20 concurrent ledger acks lose nothing', async () => {
  const sb = sandbox();
  const work = makeRepo(sb, { mode: 'commit' });
  const refs = Array.from({ length: 20 }, (_, i) => `CU-t${i}`);
  for (const ref of refs) commit(sb, work, `${ref}.txt`, ref, `x\n\nCloses: ${ref}`);
  prs(sb, work, ['publish']);
  const id = ledgerOf(sb).deliveries[0].id;
  await Promise.all(
    refs.map(
      (ref) =>
        new Promise((resolve) => {
          const p = spawn(process.execPath, [CLI, 'ledger', 'ack', '--repo', 'acme/app', '--provider', 'clickup', '--delivery', id, '--task', ref], { env: sb.env });
          p.on('exit', resolve);
        }),
    ),
  );
  eq(ledgerOf(sb).deliveries[0].consumed.clickup.tasks_ok.sort(), [...refs].sort(), 'all acks kept');
});

// ---------------------------------------------------------------------------------------------

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) process.exit(1);
