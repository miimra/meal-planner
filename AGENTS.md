<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## Before pushing

Run `npm test` and then `npm run quality` before pushing. `npm test` also writes `lcov.info`; `npm run quality` runs the checks in `quality/checks/` against the changes since `origin/main` (override with `QUALITY_BASE`) and writes `quality-report.json`. That file is the result of the run: any check with status `fail` makes the command exit non-zero, and the violations listed there must be fixed before you push.
