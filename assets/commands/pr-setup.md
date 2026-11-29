---
description: Set up the current repository for github-prs (delivery mode, base branch, PR language, optional screenshots)
---

Argument: `$ARGUMENTS`

1. Read the current state:

   ```bash
   {{CLI}} project show --json
   {{CLI}} doctor
   ```

   If `gh` is missing or not authenticated, explain how to fix it (`gh auth login`) and stop.

2. Ask the user with **one** AskUserQuestion call containing these questions (skip any already
   answered in `$ARGUMENTS`; put the recommended option first):

   - **How is work integrated in this repository?**
     - *With PRs (recommended)* — one branch per delivery and one PR that bundles its tasks, reviewed before merging.
     - *Direct commits* — no PRs; commits carry task trailers and the delivery is recorded on push.
     - *Not for this repo* — never suggest github-prs here.
   - **Base branch?** — offer `detected.base` first, then `main` / `master` if different.
   - **Language for PR titles and descriptions?** — *English (default)*, *Español*, or another
     code typed by the user.
   - Only if `detected.frontend.frontend` is true: **Attach screenshots of UI changes?**
     - *No (recommended for most repos)*
     - *Ask when delivering*
     - *Always when UI files change*

3. Save the answers:

   ```bash
   {{CLI}} project set --mode <pr|commit> --base <branch> --language <code> [--screenshots off|ask|auto]
   ```

   For "Not for this repo": `{{CLI}} project exclude`.
   If `detected.repo` is empty (no GitHub remote), ask for `owner/name` and add `--repo owner/name`.

4. If screenshots were enabled, ask for the local or staging URL (e.g. `http://localhost:5173`)
   and save it with `--screenshot-url <url>`. Warn: capture only local/staging data, never real
   customer data.

5. **Optional repository settings** — offer them, show the exact command, and run it only after
   an explicit yes (they change the GitHub repository for everyone):
   - Delete branches automatically after merge: `gh repo edit <owner/name> --delete-branch-on-merge`
   - Squash merge only, so each delivery lands as one commit:
     `gh repo edit <owner/name> --enable-squash-merge --enable-merge-commit=false --enable-rebase-merge=false`

6. Confirm the saved settings with `{{CLI}} project show` and explain in two lines how to use it:
   commits end with `Closes: CU-<id>` / `Refs: CU-<id>`, and `/pr` bundles them into a PR.
