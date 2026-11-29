#!/usr/bin/env node
// A fake `gh` for the test-suite. State lives in the JSON file named by FAKE_GH_STATE:
//   { "prs": [{ number, head, base, title, body, state, mergedAt, isDraft, repo }], "auth": true }
// Only the subcommands the tool uses are implemented.

import fs from 'node:fs';
import process from 'node:process';

const file = process.env.FAKE_GH_STATE;
const load = () => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return { prs: [], auth: true };
  }
};
const save = (s) => fs.writeFileSync(file, JSON.stringify(s, null, 2));
const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? undefined : args[i + 1];
};
const die = (msg, code = 1) => {
  process.stderr.write(`${msg}\n`);
  process.exit(code);
};

const state = load();
const [a, b, c] = args;

if (a === '--version') {
  process.stdout.write('gh version 0.0.0-fake\n');
} else if (a === 'auth' && b === 'status') {
  if (!state.auth) die('You are not logged into any GitHub hosts.');
  process.stdout.write('github.com\n  ✓ Logged in to github.com account tester (keyring)\n');
} else if (a === 'pr' && b === 'view') {
  const repo = flag('repo');
  const pr = /^\d+$/.test(c)
    ? state.prs.find((p) => p.number === Number(c) && p.repo === repo)
    : [...state.prs].reverse().find((p) => p.head === c && p.repo === repo);
  if (!pr) die(`no pull requests found for branch "${c}"`);
  process.stdout.write(
    JSON.stringify({
      number: pr.number,
      url: `https://github.com/${repo}/pull/${pr.number}`,
      state: pr.state,
      title: pr.title,
      isDraft: pr.isDraft,
      mergedAt: pr.mergedAt ?? null,
      closedAt: pr.closedAt ?? null,
    }),
  );
} else if (a === 'pr' && b === 'create') {
  const repo = flag('repo');
  const number = (state.prs.reduce((m, p) => Math.max(m, p.number), 0) || 40) + 1;
  state.prs.push({
    number,
    repo,
    head: flag('head'),
    base: flag('base'),
    title: flag('title'),
    body: fs.readFileSync(flag('body-file'), 'utf8'),
    isDraft: args.includes('--draft'),
    state: 'OPEN',
  });
  save(state);
  process.stdout.write(`https://github.com/${repo}/pull/${number}\n`);
} else if (a === 'pr' && b === 'edit') {
  const repo = flag('repo');
  const pr = state.prs.find((p) => p.number === Number(c) && p.repo === repo);
  if (!pr) die('not found');
  pr.title = flag('title') ?? pr.title;
  if (flag('body-file')) pr.body = fs.readFileSync(flag('body-file'), 'utf8');
  save(state);
  process.stdout.write(`https://github.com/${repo}/pull/${pr.number}\n`);
} else {
  die(`fake gh: unsupported ${args.join(' ')}`, 4);
}
