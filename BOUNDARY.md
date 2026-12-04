# Benchmark boundary

This is an orphan benchmark branch. It is not a Mebular product worktree.

## Allowed paths

- `bench/memoryarena/**`
- `tests/memoryarena/**`
- `docs/quality/0.3.8-memoryarena/**`
- `docs/quality/0.3.8.1-memoryarena/**`
- `docs/quality/0.3.9-memoryarena/**`
- `.github/workflows/memoryarena-smoke.yml`
- Root benchmark metadata only:
  - `package.json`
  - `package-lock.json`
  - `jest.config.mjs`
  - `README.md`
  - `BOUNDARY.md`
  - `.gitignore`

## Forbidden in this branch

- `src/**`, `packages/**`, `apps/**`
- Mebular implementation imports
- Workspace or `file:` dependencies pointing at a Mebular checkout
- Source runtime entrypoints such as `packages/mcp/bin/mebular.mjs`
- Production `~/.mebular` writes
- Model weights or downloaded datasets committed to the repository
- Fake judges, mock product paths, fabricated scores or hand-edited results

## Runtime rule

The only supported product runtime is an exact published release installed into
a temporary npm prefix. The bridge must verify the release package versions and
start the installed CLI and sidecar from that prefix.
