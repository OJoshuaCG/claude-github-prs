// The delivery ledger: one JSON file per repository, written by this tool and read by consumers
// such as claude-clickup-tasks. It is the only contract going from GitHub back to the task board.
//
// Ownership rules (see docs/DISENO.md §4.2):
//   * This tool writes every field except `consumed.<provider>`.
//   * A consumer writes only `consumed.<provider>`, through `prs ledger ack`.
// Every write is a locked read-modify-write, so a session publishing a PR and another one
// acknowledging tasks can never overwrite each other.

import fs from 'node:fs';
import path from 'node:path';
import { ledgerDir, readJson, writeJsonAtomic, withLock } from './paths.mjs';

export const STATUSES = ['open', 'merged', 'closed_unmerged', 'pushed'];
const KEEP = 50;

export function ledgerFile(repo) {
  const safe = String(repo).replace(/[^A-Za-z0-9_.-]+/g, '__');
  return path.join(ledgerDir(), `${safe}.json`);
}

function empty(repo) {
  return { version: 1, repo, deliveries: [] };
}

export function readLedger(repo) {
  const data = readJson(ledgerFile(repo), null);
  if (!data || typeof data !== 'object' || !Array.isArray(data.deliveries)) return empty(repo);
  return data;
}

export function updateLedger(repo, mutate) {
  const file = ledgerFile(repo);
  return withLock(file, () => {
    const ledger = readLedger(repo);
    const result = mutate(ledger);
    if (ledger.deliveries.length > KEEP) {
      // Drop the oldest fully-consumed entries first; never drop one still waiting for a consumer.
      const removable = ledger.deliveries.filter((d) => d.status !== 'open' && isFullyConsumed(d));
      while (ledger.deliveries.length > KEEP && removable.length) {
        const victim = removable.shift();
        ledger.deliveries.splice(ledger.deliveries.indexOf(victim), 1);
      }
    }
    writeJsonAtomic(file, ledger);
    return result;
  });
}

function isFullyConsumed(d) {
  const consumed = d.consumed ?? {};
  const providers = Object.keys(consumed);
  if (providers.length === 0) return false;
  return providers.every((p) => {
    const ok = new Set(consumed[p]?.tasks_ok ?? []);
    return (d.tasks ?? []).every((t) => ok.has(t.ref));
  });
}

/** Delivery id: `pr-<n>` for PRs, `c-<yyyymmdd>-<sha7>` for direct pushes. */
export function deliveryId({ mode, prNumber, headSha, now = new Date() }) {
  if (mode === 'pr') return `pr-${prNumber}`;
  const ymd = now.toISOString().slice(0, 10).replace(/-/g, '');
  return `c-${ymd}-${String(headSha).slice(0, 7)}`;
}

/** Insert or replace a delivery by id, preserving what consumers already acknowledged. */
export function upsertDelivery(ledger, delivery) {
  const i = ledger.deliveries.findIndex((d) => d.id === delivery.id);
  if (i === -1) {
    ledger.deliveries.push({ consumed: {}, ...delivery });
    return 'created';
  }
  const prev = ledger.deliveries[i];
  ledger.deliveries[i] = { ...prev, ...delivery, consumed: prev.consumed ?? {}, created_at: prev.created_at };
  return 'updated';
}

/**
 * Deliveries with work left for `provider`: tasks not yet in `tasks_ok`, or a status change the
 * provider has not seen yet. `consumed.<p>.seen` records the last status each task was handled
 * at, so an `open` acknowledgement does not swallow the later `merged` one.
 */
export function pendingFor(ledger, provider, prefix = null) {
  const out = [];
  for (const d of ledger.deliveries) {
    const c = d.consumed?.[provider] ?? {};
    const seen = c.seen ?? {};
    const tasks = (d.tasks ?? []).filter((t) => {
      if (prefix && !t.ref.startsWith(`${prefix}-`)) return false;
      return seen[t.ref] !== d.status;
    });
    if (tasks.length) out.push({ ...d, tasks });
  }
  return out;
}

/** Record that `provider` handled `refs` of a delivery at its current status. */
export function ack(ledger, { id, provider, refs, error = null }) {
  const d = ledger.deliveries.find((x) => x.id === id);
  if (!d) throw new Error(`No delivery ${id} in the ledger for ${ledger.repo}`);
  d.consumed = d.consumed ?? {};
  const c = (d.consumed[provider] = d.consumed[provider] ?? { at: null, tasks_ok: [], seen: {}, errors: [] });
  c.seen = c.seen ?? {};
  c.tasks_ok = c.tasks_ok ?? [];
  c.errors = c.errors ?? [];
  const known = new Set((d.tasks ?? []).map((t) => t.ref));
  for (const ref of refs) {
    if (!known.has(ref)) throw new Error(`${ref} is not part of delivery ${id}`);
    if (error) {
      c.errors.push({ ref, error: String(error).slice(0, 500), at: new Date().toISOString() });
      c.errors = c.errors.slice(-20);
      continue;
    }
    c.seen[ref] = d.status;
    if (d.status !== 'open' && !c.tasks_ok.includes(ref)) c.tasks_ok.push(ref);
  }
  c.at = new Date().toISOString();
  return d;
}

export function listLedgers() {
  try {
    return fs
      .readdirSync(ledgerDir())
      .filter((f) => f.endsWith('.json'))
      .map((f) => readJson(path.join(ledgerDir(), f), null))
      .filter((l) => l && Array.isArray(l.deliveries));
  } catch {
    return [];
  }
}
