---
description: Show or change github-prs settings for this repository or the global defaults
---

Argument: `$ARGUMENTS`

1. Show the current settings:

   ```bash
   {{CLI}} project show --json
   {{CLI}} config show --json
   ```

2. If `$ARGUMENTS` already says what to change, do it; otherwise ask what to change.

   - This repo: `{{CLI}} project set [--mode pr|commit|excluded] [--base <branch>] [--language <code>] [--screenshots off|ask|auto] [--screenshot-url <url>] [--repo owner/name]`
   - Forget this repo: `{{CLI}} project forget`
   - Global defaults: `{{CLI}} config set <key> <value>` with keys `language`, `mode`,
     `branch_prefix`, `max_tasks`, `max_lines`, `suggest_setup`.

3. Show the result with `{{CLI}} project show`.
