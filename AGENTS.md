# Agent instructions

## GitHub PR creation (Mebular)

- This machine has **no `gh` CLI**. Never ask the user for a GitHub token and never open a secret card for GitHub auth.
- OpenChamber GitHub auth is already configured at `~/.config/openchamber/github-auth.json` (active credential).
- Preferred command:

  ```bash
  node ~/.config/openchamber/pr-create.mjs \
    --repo Windsander/Mebular \
    --head <branch> \
    --base main \
    --title <title> \
    --body-file <body-file>
  ```

  The script is idempotent: it opens the PR or returns the existing one, and never prints the token.
- If the script is unavailable, use the active credential from `~/.config/openchamber/github-auth.json` through the GitHub API. Never print, echo, log, or commit the token.
- Execution sessions: push the branch, open the PR, report the URL/commit/tests, then stop. Do not merge, do not change branch protection, and do not wait for CI unless the task explicitly says so.
- PR descriptions are the record; do not add `docs/` files unless the task asks.
