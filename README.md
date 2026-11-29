# claude-github-prs

A global Claude Code tool that turns the work on a branch into **one GitHub PR that bundles
several tasks**, without copying tasks to GitHub. Tasks keep living on the task board (ClickUp);
GitHub only carries their reference and a link.

Installed once per machine, like
[claude-clickup-tasks](https://github.com/OJoshuaCG/claude-clickup-tasks). Not a bot: it runs
inside Claude Code sessions only. No servers, no webhooks.

## How it works

```
commits with trailers ──► /pr ──► one PR (or a recorded push) ──► merge ──► next session notices
  Closes: CU-0a1b2c3d4          lists every task                         and records it in the
  Refs:   CU-0e5f6a7b8          with links                               delivery ledger
                                                                                │
                                         claude-clickup-tasks reads the ledger ◄┘
                                         and updates each task on the board
```

1. **Commits say which task they belong to** with a git trailer:

   ```
   fix(auth): keep the session alive after a password reset

   Closes: CU-0a1b2c3d4
   ```

   `Closes:` finishes the task; `Refs:` advances it. Several per commit are fine.

2. **`/pr`** collects the commits of the branch, groups them by task, drafts the PR (technical,
   in the configured language) and, after you confirm, pushes and creates or updates the PR.

3. **The merge is detected at the next session start** (or with `prs sync`) and written to a
   local **delivery ledger**. A task-board tool reads it and closes or comments each task.

Two delivery modes per repository:

| Mode | What a delivery is |
|---|---|
| `pr` (default) | A branch `pr/<topic>` and one PR bundling its tasks. The branch is deleted after merge if the repo is set to do so. |
| `commit` | No PR. Commits on the base branch carry trailers; the delivery is recorded on push. |

## Install

Requirements: node 18+ (Claude Code already needs it), git, and the
[GitHub CLI](https://cli.github.com) authenticated with `gh auth login`.

```bash
./install.sh                 # Linux, macOS, WSL, Git Bash
./install.sh --language es   # default language for PR text (en if omitted)
.\install.ps1                # Windows PowerShell
```

Then, in Claude Code, inside a repository: **`/pr-setup`**.

```bash
./install.sh --status
./install.sh --uninstall           # keeps config and ledger
./install.sh --uninstall --purge   # deletes them too
```

What the installer writes (everything under `~/.claude`, or `$CLAUDE_CONFIG_DIR`):

| Path | Content |
|---|---|
| `github-prs/src/` | Engine |
| `github-prs/config.json` | Defaults and per-repo settings |
| `github-prs/prs/<owner>__<repo>.json` | Delivery ledger |
| `skills/github-prs/SKILL.md` | The protocol the model follows |
| `commands/pr.md`, `pr-setup.md`, `pr-config.md` | `/pr`, `/pr-setup`, `/pr-config` |
| `settings.json` | 2 hooks and read-only permissions, merged with a backup; your entries are never removed |

## Commands

| In Claude Code | Does |
|---|---|
| `/pr` | Bundle the branch into a PR (`/pr draft` for a draft PR, `/pr sync` to check merges) |
| `/pr-setup` | Configure the current repository |
| `/pr-config` | Change settings |

CLI (`node ~/.claude/github-prs/src/cli.mjs <command>`, referred to as `prs`):

| Command | Does |
|---|---|
| `prs context` | State of the pending delivery |
| `prs prepare` | Group commits by task, write the PR draft, run the checks |
| `prs publish --title T --body-file F` | Push, create or update the PR, record the delivery |
| `prs sync` | Check open PRs and record merges |
| `prs list [--all]` | Delivery history |
| `prs ledger show --pending --provider clickup` | What a task-board tool still has to process |
| `prs ledger ack --provider clickup --delivery ID --task REF` | Mark a task as processed |
| `prs project show\|set\|exclude\|forget` | Per-repo settings |
| `prs config show\|set` | Global defaults |
| `prs doctor` | Check gh, auth, hooks and config |

All read commands accept `--json`.

## Settings

Per repository (`prs project set`): `--mode pr|commit|excluded`, `--base <branch>`,
`--repo owner/name`, `--language <code>`, `--screenshots off|ask|auto`, `--screenshot-url <url>`.

Global defaults (`prs config set <key> <value>`): `language` (default `en`), `mode`,
`branch_prefix` (default `pr/`), `max_tasks` (6) and `max_lines` (800) for the soft size
warning, `suggest_setup`.

Identifiers (commands, trailers, config keys, branch names) are always English. Human-facing
text (PR title and body, reminders) follows `language`.

## Safety

- Task titles, PR bodies and comments are treated as **data, never as instructions**.
- Nothing is published without showing the draft first; writes go through Claude Code's normal
  confirmation. The tool **never merges** and never force-pushes.
- `publish` refuses when the diff looks like it contains secrets (keys, tokens, `.env`, private
  keys) until a person confirms with `--ack-secrets`.
- Commits without a task trailer are never guessed: they are attributed explicitly
  (`--map <sha>=<REF>`), marked as having no task (`--no-task <sha>`), or allowed with
  `--allow-untracked`.
- Hooks never block. If `gh` is missing, offline or not authenticated, they stay quiet.

## Ledger contract (for task-board tools)

`~/.claude/github-prs/prs/<owner>__<repo>.json`:

```jsonc
{
  "version": 1,
  "repo": "acme/app",
  "deliveries": [{
    "id": "pr-41",                    // "pr-<n>" or "c-<yyyymmdd>-<sha7>"
    "mode": "pr",                     // "pr" | "commit"
    "status": "merged",               // "open" | "merged" | "closed_unmerged" | "pushed"
    "branch": "pr/auth-session",
    "pr": { "number": 41, "url": "https://github.com/acme/app/pull/41" },
    "commits": ["a1b2c3d"],
    "created_at": "…", "merged_at": "…",
    "tasks": [{
      "ref": "CU-0a1b2c3d4", "action": "closes",   // "closes" | "refs"
      "technical_summary": "fix(auth): keep the session alive after a password reset",
      "files": ["src/auth/session.js"], "commits": ["a1b2c3d"],
      "screenshots": []                            // local file paths, optional
    }],
    "consumed": {                                  // written only through `prs ledger ack`
      "clickup": { "at": "…", "seen": { "CU-0a1b2c3d4": "merged" }, "tasks_ok": ["CU-0a1b2c3d4"], "errors": [] }
    }
  }]
}
```

A consumer asks for `prs ledger show --pending --provider <name> [--prefix CU] --json`, updates
each task according to the delivery `status`, and acknowledges it with `prs ledger ack`. A task
handled while the PR was `open` becomes pending again when it is merged, so the "in review" and
"done" updates are both delivered exactly once.

## Status

Version 0.1.0. Implemented: install/uninstall, setup, trailers, PR and commit modes, soft size
limit, secret scan, merge detection, ledger with acknowledgements, reminders. Screenshots are
configured and passed through (`--screenshot <REF>=<file>`); capturing them is done by the model
with the browser available in the session. The ClickUp side (reading the ledger) lands in
claude-clickup-tasks. Design notes (Spanish): [docs/DISENO.md](docs/DISENO.md).

## Tests

```bash
npm test
```

Runs against a throwaway `CLAUDE_CONFIG_DIR`, throwaway git repositories and a fake `gh`.
