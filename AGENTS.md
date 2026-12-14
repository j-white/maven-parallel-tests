# AGENTS.md

Guidance for AI coding agents working in this repo. Humans should read
[`README.md`](README.md) first; this file captures the conventions and
gotchas a code-modifying agent needs to stay correct.

## What this repo is

A trio of GitHub **composite actions** (`setup/`, `execute/`, `merge/`) that
fan out a Maven test suite across N runners by Longest Processing Time first
(LPT) scheduling over historical JUnit timings. The actions use shell and
Node 20. A JDK source-file probe checks JUnit discovery on the Maven
runner when candidates lack reports. There is **no build step** or bundler.

## Layout

| Path                          | Purpose                                                                                |
| ----------------------------- | -------------------------------------------------------------------------------------- |
| `setup/action.yml`            | Composite action — restores timings cache, runs `scripts/split.js`, uploads shards.    |
| `execute/action.yml`          | Composite action — downloads shards, invokes Maven with `-D*.includesFile`.            |
| `merge/action.yml`            | Composite action — downloads results, runs `scripts/merge.js`, saves timings cache.    |
| `scripts/split.js`            | Test discovery + LPT bin-packing. Exports its internals for unit testing.              |
| `scripts/discover.js` and `execute/Discover.java` | Check unreported candidates against a known test using the project's JUnit Platform launcher. |
| `scripts/junit.js`            | Parse JUnit XML and collect readable reports plus diagnostics.                        |
| `scripts/validation.js`       | Validate assignments, execution records, coverage and optional serial evidence.       |
| `scripts/compare.js`          | Compare test identities, outcomes and multiplicity. Measure speedup.                  |
| `scripts/summary.js`          | Render individual failures, validation diagnostics and totals for GitHub Actions.    |
| `scripts/merge.js`            | Publish summaries and write `durations.json` for successful runs.                      |
| `scripts/capture-fixtures.js` | One-off helper to refresh `fixtures/junit-reports/` from a real Maven checkout.        |
| `tests/`                      | Vitest unit + integration tests against `scripts/*.js`.                                |
| `fixtures/junit-reports/`     | Real (stripped) Surefire 3.x XMLs + 2 synthetic fixtures for failure/skip paths.       |
| `fixtures/sample-maven/`      | Minimal Maven project the self-test workflow runs end-to-end against.                  |
| `.github/workflows/ci.yml`    | Unit-test CI (Node 20 & 22 matrix) + `action.yml` schema sanity check.                 |
| `.github/workflows/self-test.yml` | Full `setup -> execute (matrix) -> merge` pipeline against `fixtures/sample-maven/`. |
| `examples/caller-workflow.yml`    | Example integration with PostgreSQL and a deploy gate.                    |

## Testing

Run the same checks CI runs, in this order, before declaring work done:

```bash
npm ci              # use ci, not install — keeps package-lock.json honest
npm run lint        # node --check on scripts/split.js and scripts/merge.js
npm test            # vitest run — unit + fixture-driven integration
```

Optional but recommended when you've touched parsing or bin-packing:

```bash
npm run test:coverage   # vitest with v8 coverage; CI uploads this artifact on Node 20
npm run test:watch      # vitest in watch mode for iterative dev
```

### Test layers, and when each one matters

1. **Unit tests** — [`tests/`](tests/) separates splitting, discovery,
   JUnit parsing, execution, comparison, and merge validation. Run the
   whole suite for changes to `scripts/*.js`.
2. **Fixture-based integration** — `fixtures/junit-reports/` is the source
   of truth for Surefire XML shapes. Put focused regression reports,
   including invalid XML, in `fixtures/validation/`. Don't write hand-rolled
   XML strings inline in tests when a fixture would do; add a new
   fixture if you need a new edge case. Regenerate the realistic
   fixtures with `npm run capture-fixtures -- <path/to/surefire-reports>`
   when bumping `saxes` or chasing a parser regression.
3. **End-to-end self-test** —
   [`.github/workflows/self-test.yml`](.github/workflows/self-test.yml)
   wires all three composite actions against `fixtures/sample-maven/`
   and asserts:
   - `matrix-json` equals `[0,1,2]` for `split-total: 3`
   - `total-tests` equals `7` (six test classes and one filename-matched helper)
   - Each shard emits ≥1 `TEST-*.xml`
   - The merged aggregate reports `total = passed = 11`, `failed = errors = 0`
   If you change action inputs/outputs or shard semantics, update these
   assertions and the `EXPECTED_TOTAL_TESTS` env var in lockstep.

### Local iteration on the GitHub Actions plumbing

For workflow-level changes you can't exercise from vitest, use
[`act`](https://github.com/nektos/act) against the self-test workflow
in a disposable container. A host-mode dry run may execute setup steps and
change local Maven settings.

### Tests that must keep passing on the CI matrix

CI runs vitest on **Node 20 and Node 22**. Don't reach for syntax or APIs
that are unavailable on 20. The composite actions themselves assume
Node 20+ (preinstalled on GitHub-hosted runners) — if you add a new
language feature, verify it works on 20.

## Coding conventions

- **ESM only.** `package.json` is `"type": "module"`. Use `import` /
  `export`, not `require`. Use `node:`-prefixed builtins
  (`import { readFileSync } from 'node:fs'`).
- **2-space indent, LF, final newline, no trailing whitespace.** Enforced
  by `.editorconfig`. Java/XML in fixtures uses 4-space indent.
- **No new runtime dependencies without a very good reason.** The only
  prod dep is `saxes` (and its single transitive `xmlchars`).
  Both are vendored — see the next bullet.
- **`node_modules/` is partially committed on purpose.** `.gitignore`
  uses `/node_modules/*` with `!/node_modules/saxes` and
  `!/node_modules/xmlchars` allowlist entries so the composite actions
  ship with their runtime deps and don't need `npm install` on every
  job. If you add a dep, you must (a) justify it, (b) extend the
  allowlist, and (c) `git add node_modules/<new-dep>` explicitly.
- **Exports exist for testability.** `scripts/split.js` and `scripts/merge.js`
  export their internal helpers (`globToRegex`, `binPack`, `parseDurationsFromXml`,
  etc.). When adding logic, prefer a small exported pure function over
  inlining inside the CLI `main()`.
- **Composite actions only.** Every `action.yml` must declare
  `using: 'composite'`. The `validate-actions` CI job enforces this.
- **No code comments that just narrate.** Comments should explain
  non-obvious intent (e.g. "LPT pre-sort is stable to keep shards
  deterministic across reruns"), not what the next line does.

## When you change action inputs/outputs

Touching `setup/action.yml`, `execute/action.yml`, or `merge/action.yml`
inputs/outputs is a public-API change. Keep these in sync:

- The `Action reference` tables in [`README.md`](README.md).
- [`examples/caller-workflow.yml`](examples/caller-workflow.yml) if the
  default usage shape changed.
- The `e2e-*` jobs in
  [`.github/workflows/self-test.yml`](.github/workflows/self-test.yml).
- Any matching assertion in the unit tests.

## Things to not do

- Don't introduce a build/bundle step. The "read = run" property is a
  deliberate design choice.
- Don't add `npm install` to any `action.yml`. Runtime deps are vendored.
- Don't widen `cache: write` mutation beyond the `merge` action — the
  whole concurrency story relies on shards being read-only against the
  cache.
- Don't replace the includesFile mechanism with command-line `-Dtest=`
  enumeration. The whole point of this action is to dodge command-line
  length limits and shell-escape pitfalls.
- Don't commit captured fixtures with their full `<system-out>` /
  `<properties>` blocks. `scripts/capture-fixtures.js` strips them for a
  reason — keep fixtures small.
