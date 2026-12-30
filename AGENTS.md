<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## Before pushing

Run `npm test` before pushing. It also writes `lcov.info`. CI then runs the shared [`Abaniumbay/quality-gate`](https://github.com/Abaniumbay/quality-gate) action, which checks complexity, changed-line coverage, import boundaries and suppressions against the changes since `origin/main` and uploads `quality-report.json`. Its limits and inputs are in `quality/config.toml`; fix every violation the report lists.

## Import boundaries

The `architecture` check of the quality gate runs dependency-cruiser (`.dependency-cruiser.cjs`) over the whole repository, as set in `quality/config.toml`, and fails on these rules:

- `app-not-to-server-side`: `app/` must not import from `pb_hooks/`, `pb_migrations/`, `test/` or `scripts/`.
- `pocketbase-not-to-app`: `pb_hooks/` and `pb_migrations/` must not import from `app/`.
- `non-test-not-to-test-file`: non-test modules must not import test files (`*.test.*`).

PocketBase's ``require(`${__hooks}/...`)`` calls cannot be resolved statically, so these rules only cover imports a static resolver can follow.
