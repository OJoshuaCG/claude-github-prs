---
description: Bundle this branch's task commits into one GitHub PR (or a recorded push in commit mode), following the github-prs protocol
---

Argument: `$ARGUMENTS`

Follow the **github-prs** skill, section "Delivering (`/pr`)". Start with:

```bash
{{CLI}} context --json
```

- If the repo is not configured, offer `/pr-setup` and stop.
- If `$ARGUMENTS` contains `draft`, publish the PR as a draft (`--draft`).
- If `$ARGUMENTS` contains `sync`, only run `{{CLI}} sync` and report merges.
- Never publish without showing the title and body to the user and getting a yes.
