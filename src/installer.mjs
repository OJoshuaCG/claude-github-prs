#!/usr/bin/env node
//
// claude-github-prs installer. Installs once per machine, globally, under ~/.claude:
//
//   ~/.claude/github-prs/src/        engine (copied from this repo)
//   ~/.claude/github-prs/config.json global defaults and per-repo settings
//   ~/.claude/github-prs/prs/        delivery ledger, one file per repo
//   ~/.claude/skills/github-prs/     the skill
//   ~/.claude/commands/pr*.md        /pr, /pr-setup, /pr-config
//   ~/.claude/settings.json          2 hooks + read-only permissions (merged, backed up)
//
// Usage: node src/installer.mjs [--language <code>] | --uninstall [--purge] | --status

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import {
  toolHome,
  engineDir,
  installedCliPath,
  cliInvocation,
  skillsDir,
  commandsDir,
  manifestPath,
  claudeHome,
  readJson,
  writeJsonAtomic,
  forwardSlash,
} from './lib/paths.mjs';
import {
  readSettings,
  backupSettings,
  writeSettings,
  installHooks,
  removeHooks,
  mergePermissions,
  unmergeOurPermissions,
  unmergePermissions,
  readonlyPermissions,
  inspectInstalled,
  HOOK_COUNT,
} from './lib/settings.mjs';
import { updateConfig, validateLanguage, loadConfig } from './lib/config.mjs';
import { gh } from './lib/run.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const ASSETS = path.join(REPO, 'assets');

const SKILL_NAME = 'github-prs';
const COMMAND_FILES = ['pr.md', 'pr-setup.md', 'pr-config.md'];

function version() {
  return readJson(path.join(REPO, 'package.json'), {}).version ?? '0.0.0';
}

function log(msg = '') {
  process.stdout.write(`${msg}\n`);
}

function parseArgs(argv) {
  const args = { mode: 'install', language: null, purge: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--uninstall') args.mode = 'uninstall';
    else if (a === '--status') args.mode = 'status';
    else if (a === '--purge') args.purge = true;
    else if (a === '--language') args.language = argv[++i];
    else if (a.startsWith('--language=')) args.language = a.slice('--language='.length);
    else if (a === '-h' || a === '--help') args.mode = 'help';
    else throw new Error(`Unknown argument ${a}`);
  }
  return args;
}

/** Copy `from` into `to`, then delete files in `to` that `from` no longer ships. */
function syncDir(from, to) {
  fs.mkdirSync(to, { recursive: true });
  const wanted = new Set();
  const walk = (src, dst) => {
    for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
      const s = path.join(src, ent.name);
      const d = path.join(dst, ent.name);
      if (ent.isDirectory()) {
        fs.mkdirSync(d, { recursive: true });
        walk(s, d);
      } else if (ent.isFile()) {
        fs.copyFileSync(s, d);
        wanted.add(path.resolve(d));
      }
    }
  };
  walk(from, to);
  const prune = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        prune(p);
        if (fs.readdirSync(p).length === 0) fs.rmdirSync(p);
      } else if (!wanted.has(path.resolve(p))) {
        fs.rmSync(p, { force: true });
      }
    }
  };
  prune(to);
}

/** Render an asset, replacing {{CLI}} with the absolute invocation of the installed CLI. */
function renderAsset(src, dest, manifest) {
  const content = fs.readFileSync(src, 'utf8').replaceAll('{{CLI}}', cliInvocation(installedCliPath()));
  const rel = forwardSlash(path.relative(claudeHome(), dest));
  // A same-named file we did not install belongs to the user: back it up, never clobber it.
  if (fs.existsSync(dest) && !manifest.files?.includes(rel)) {
    const current = fs.readFileSync(dest, 'utf8');
    if (current !== content) {
      const backup = `${dest}.bak-${Date.now()}`;
      fs.copyFileSync(dest, backup);
      log(`  ! ${rel} existed and was not ours; backed up to ${path.basename(backup)}`);
    }
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, content, 'utf8');
  return rel;
}

function install(args) {
  const [major] = process.versions.node.split('.').map(Number);
  if (major < 18) throw new Error(`node ${process.version} is too old; 18+ is required.`);
  if (args.language) validateLanguage(args.language);

  const { settings, error } = readSettings();
  if (error) throw new Error(`~/.claude/settings.json is not valid JSON (${error}). Fix it first; nothing was changed.`);

  log(`claude-github-prs ${version()} → ${toolHome()}`);

  // 1. engine
  syncDir(path.join(REPO, 'src'), engineDir());
  log('  ✔ engine copied');

  // 2. assets
  const previous = readJson(manifestPath(), { files: [] });
  const files = [];
  files.push(renderAsset(path.join(ASSETS, 'skills', SKILL_NAME, 'SKILL.md'), path.join(skillsDir(), SKILL_NAME, 'SKILL.md'), previous));
  for (const f of COMMAND_FILES) {
    files.push(renderAsset(path.join(ASSETS, 'commands', f), path.join(commandsDir(), f), previous));
  }
  for (const stale of (previous.files ?? []).filter((f) => !files.includes(f))) {
    fs.rmSync(path.join(claudeHome(), stale), { force: true });
    log(`  ✔ removed stale ${stale}`);
  }
  log(`  ✔ skill and ${COMMAND_FILES.length} commands installed (/pr, /pr-setup, /pr-config)`);

  // 3. config
  updateConfig((cfg) => {
    if (args.language) cfg.defaults.language = args.language;
  });
  log(`  ✔ config ready (language: ${loadConfig().config.defaults.language})`);

  // 4. settings.json
  const backup = backupSettings();
  installHooks(settings, installedCliPath());
  unmergeOurPermissions(settings); // drop entries from an older install path
  const added = mergePermissions(settings, readonlyPermissions(installedCliPath()));
  // Remember which permissions WE added, so uninstall removes those and never one the user had.
  const wanted = new Set(readonlyPermissions(installedCliPath()));
  const ownedPermissions = [...new Set([...(previous.permissions ?? []), ...added])].filter((p) => wanted.has(p));
  writeSettings(settings);
  writeJsonAtomic(manifestPath(), { version: version(), installed_at: new Date().toISOString(), files, permissions: ownedPermissions });
  log(`  ✔ ${HOOK_COUNT} hooks and ${added.length} read-only permissions merged into settings.json${backup ? ` (backup: ${path.basename(backup)})` : ''}`);

  // 5. gh
  const v = gh(['--version'], { timeoutMs: 5000 });
  if (!v.ok) log('  ! GitHub CLI (gh) not found. Install it from https://cli.github.com — the tool stays inactive until then.');
  else {
    const auth = gh(['auth', 'status'], { timeoutMs: 10000 });
    log(auth.ok ? '  ✔ gh is installed and authenticated' : '  ! gh is installed but not authenticated: run `gh auth login`.');
  }

  log('');
  log('Next: open Claude Code in a repository and run /pr-setup.');
  log(`Check the install any time with: ${cliInvocation(installedCliPath())} doctor`);
}

function uninstall(args) {
  const { settings, error } = readSettings();
  if (error) throw new Error(`settings.json is not valid JSON (${error}); not touching it.`);
  const manifest = readJson(manifestPath(), { files: [], permissions: [] });
  const backup = backupSettings();
  const hooks = removeHooks(settings);
  const perms = unmergeOurPermissions(settings) + unmergePermissions(settings, manifest.permissions ?? []);
  writeSettings(settings);
  log(`  ✔ removed ${hooks} hook(s) and ${perms} permission(s) from settings.json${backup ? ` (backup: ${path.basename(backup)})` : ''}`);

  for (const f of manifest.files ?? []) fs.rmSync(path.join(claudeHome(), f), { force: true });
  try {
    fs.rmdirSync(path.join(skillsDir(), SKILL_NAME));
  } catch {
    /* not empty or already gone */
  }
  log(`  ✔ removed ${manifest.files?.length ?? 0} skill/command file(s)`);

  fs.rmSync(engineDir(), { recursive: true, force: true });
  fs.rmSync(manifestPath(), { force: true });
  if (args.purge) {
    fs.rmSync(toolHome(), { recursive: true, force: true });
    log('  ✔ purged config, ledger and state');
  } else {
    log(`  ✔ engine removed; config and ledger kept in ${toolHome()} (use --purge to delete them)`);
  }
}

function status() {
  const { settings, error } = readSettings();
  const hooks = settings ? inspectInstalled(settings) : [];
  const manifest = readJson(manifestPath(), null);
  log(`engine:   ${fs.existsSync(installedCliPath()) ? installedCliPath() : 'not installed'}`);
  log(`version:  ${manifest?.version ?? '-'}`);
  log(`hooks:    ${error ? `settings.json error: ${error}` : `${hooks.length}/${HOOK_COUNT}`}`);
  log(`assets:   ${(manifest?.files ?? []).join(', ') || '-'}`);
}

const USAGE = `claude-github-prs installer

  node src/installer.mjs [--language <code>]   install or update (default language: en)
  node src/installer.mjs --status              show what is installed
  node src/installer.mjs --uninstall [--purge] remove hooks, skill, commands and engine
                                               (--purge also deletes config and ledger)`;

function main() {
  try {
    const args = parseArgs(process.argv.slice(2));
    if (args.mode === 'help') return log(USAGE);
    if (args.mode === 'status') return status();
    if (args.mode === 'uninstall') return uninstall(args);
    return install(args);
  } catch (err) {
    process.stderr.write(`✖ ${err.message}\n`);
    process.exitCode = 1;
  }
}

main();
