// Merging into ~/.claude/settings.json — the only file this tool edits that the user owns.
//
//   * Every write is preceded by a timestamped backup (the newest 10 are kept).
//   * Only entries this tool added are ever removed; ours are recognised by HOOK_MARKER in the
//     command string, never by a custom JSON field a future Claude Code could strip.
//   * Install is idempotent: re-running replaces our hooks instead of accumulating them.
//
// Adapted from claude-clickup-tasks/src/lib/settings.mjs, which carries the test history.

import fs from 'node:fs';
import path from 'node:path';
import { settingsPath, backupsDir, forwardSlash, writeJsonAtomic, readJsonStrict } from './paths.mjs';

export const HOOK_MARKER = 'github-prs/src/cli.mjs';

/** The hooks this tool installs. Neither blocks: this tool removes friction, it adds none. */
export function hookSpecs(cliPath) {
  const invoke = (sub) => `node "${forwardSlash(cliPath)}" ${sub}`;
  return [
    {
      event: 'SessionStart',
      matcher: null,
      command: invoke('session-start'),
      why: 'Detects merged PRs and announces open deliveries for the current repo.',
    },
    {
      event: 'Stop',
      matcher: null,
      command: invoke('stop-hook'),
      why: 'Reminds once per session about task commits that are not in a PR yet. Never blocks.',
    },
  ];
}

export const HOOK_COUNT = 2;

/**
 * Read-only commands pre-allowed so the protocol does not prompt for every lookup. Anything that
 * writes (git push, gh pr create/edit, gh repo edit, prs publish) keeps the normal confirmation.
 */
export function readonlyPermissions(cliPath) {
  const cli = `node "${forwardSlash(cliPath)}"`;
  return [
    'Bash(gh pr view:*)',
    'Bash(gh pr list:*)',
    'Bash(gh repo view:*)',
    'Bash(gh auth status:*)',
    ...['context', 'prepare', 'sync', 'list', 'doctor', 'project show', 'config show', 'ledger show'].map(
      (sub) => `Bash(${cli} ${sub}:*)`,
    ),
  ];
}

export function readSettings() {
  const { data, existed, error } = readJsonStrict(settingsPath());
  if (error) return { settings: null, existed, error };
  if (data !== null && (typeof data !== 'object' || Array.isArray(data))) {
    return { settings: null, existed, error: 'settings.json root is not an object' };
  }
  return { settings: data ?? {}, existed, error: null };
}

const KEEP_BACKUPS = 10;

export function backupSettings() {
  const file = settingsPath();
  if (!fs.existsSync(file)) return null;
  fs.mkdirSync(backupsDir(), { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = path.join(backupsDir(), `settings-${stamp}.json`);
  fs.copyFileSync(file, dest);
  try {
    const mine = fs
      .readdirSync(backupsDir())
      .filter((f) => /^settings-.*\.json$/.test(f))
      .sort();
    for (const stale of mine.slice(0, Math.max(0, mine.length - KEEP_BACKUPS))) {
      fs.rmSync(path.join(backupsDir(), stale), { force: true });
    }
  } catch {
    /* pruning is a courtesy */
  }
  return dest;
}

export function writeSettings(settings) {
  return writeJsonAtomic(settingsPath(), settings);
}

function isOurHook(h) {
  return typeof h?.command === 'string' && h.command.includes(HOOK_MARKER);
}

export function installHooks(settings, cliPath) {
  const usable = settings.hooks && typeof settings.hooks === 'object' && !Array.isArray(settings.hooks);
  settings.hooks = usable ? settings.hooks : {};
  removeHooks(settings);
  const specs = hookSpecs(cliPath);
  for (const spec of specs) {
    if (!Array.isArray(settings.hooks[spec.event])) settings.hooks[spec.event] = [];
    const groups = settings.hooks[spec.event];
    const want = spec.matcher ?? undefined;
    let group = groups.find((g) => g && Array.isArray(g.hooks) && (g.matcher === '' ? undefined : g.matcher) === want);
    if (!group) {
      group = spec.matcher ? { matcher: spec.matcher, hooks: [] } : { hooks: [] };
      groups.push(group);
    }
    group.hooks.push({ type: 'command', command: spec.command });
  }
  return specs;
}

export function removeHooks(settings) {
  if (!settings.hooks || typeof settings.hooks !== 'object' || Array.isArray(settings.hooks)) return 0;
  let removed = 0;
  for (const [event, groups] of Object.entries(settings.hooks)) {
    if (!Array.isArray(groups)) continue;
    let here = 0;
    for (const g of groups) {
      if (!g || !Array.isArray(g.hooks)) continue;
      const before = g.hooks.length;
      g.hooks = g.hooks.filter((h) => !isOurHook(h));
      here += before - g.hooks.length;
    }
    if (here === 0) continue; // untouched events stay exactly as the user wrote them
    removed += here;
    settings.hooks[event] = groups.filter((g) => !g || !Array.isArray(g.hooks) || g.hooks.length > 0);
    if (settings.hooks[event].length === 0) delete settings.hooks[event];
  }
  return removed;
}

export function mergePermissions(settings, entries) {
  const usable = settings.permissions && typeof settings.permissions === 'object' && !Array.isArray(settings.permissions);
  settings.permissions = usable ? settings.permissions : {};
  const raw = settings.permissions.allow;
  const allow = Array.isArray(raw) ? raw : typeof raw === 'string' && raw.trim() ? [raw] : [];
  const present = new Set(allow);
  const added = [];
  for (const e of entries) {
    if (!present.has(e)) {
      allow.push(e);
      present.add(e);
      added.push(e);
    }
  }
  settings.permissions.allow = allow;
  return added;
}

export function unmergePermissions(settings, entries) {
  const allow = settings?.permissions?.allow;
  if (!Array.isArray(allow)) return 0;
  const drop = new Set(entries);
  const before = allow.length;
  settings.permissions.allow = allow.filter((e) => !drop.has(e));
  return before - settings.permissions.allow.length;
}

/** Remove every permission that points at our CLI, whatever path it was installed at. */
export function unmergeOurPermissions(settings) {
  const allow = settings?.permissions?.allow;
  if (!Array.isArray(allow)) return 0;
  const before = allow.length;
  settings.permissions.allow = allow.filter((e) => !(typeof e === 'string' && e.includes(HOOK_MARKER)));
  return before - settings.permissions.allow.length;
}

export function inspectInstalled(settings) {
  const found = [];
  const hooks = settings?.hooks;
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return found;
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    for (const g of groups) {
      if (!g || !Array.isArray(g.hooks)) continue;
      for (const h of g.hooks) if (isOurHook(h)) found.push({ event, command: h.command });
    }
  }
  return found;
}
