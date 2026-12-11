# Archive note

The raw `opencode.log`, `mcp.log` and `proxy.log` files are intentionally **not** part of this
self-contained evidence set. They are ignored by `.gitignore` (`*.log`) and are not listed in
`SHA256SUMS`; `opencode.log` may contain host auth material. Nothing in this directory depends on
those local logs. `SHA256SUMS` covers tracked evidence files only and verifies from a clean git
archive of the commit.
