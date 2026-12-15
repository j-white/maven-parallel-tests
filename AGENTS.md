# AGENTS.md

Guidance for AI coding agents working in this repo. Humans should read
[`README.md`](README.md) first; this file captures the conventions and
gotchas a code-modifying agent needs to stay correct.

## What this repo is

A trio of GitHub **composite actions** (`setup/`, `execute/`, `merge/`) that
fan out a Maven test suite across N runners by Longest Processing Time first
(LPT) scheduling over historical JUnit timings. All three actions, including
merge, require Java 17+. Keep the composites thin: they handle GitHub artifacts
and caches, then delegate to `java -jar dist/maven-parallel-tests.jar`.
The reusable workflow uses the CLI's `link-setup` command for local setup
actions. Consumers need neither Node.js nor a POM change.

Ship and use both committed JARs from the same revision. The shaded CLI runs
outside the consumer's test JVM. `dist/junit-listener.jar` supplies only
`sharding/Discover.class` and its `TestExecutionListener` service registration.
Discovery uses the project's JUnit classpath. Workers pass the listener via
`-Dmaven.test.additionalClasspath`; reject conflicting user settings rather
than replacing them. Never copy the listener into `target/test-classes`.

## Layout

| Path                          | Purpose                                                                                |
| ----------------------------- | -------------------------------------------------------------------------------------- |
| `setup/action.yml`            | Restore timings, run `split`, upload the plan and includes files. |
| `execute/action.yml`          | Download the plan, run `execute`, upload worker evidence. |
| `merge/action.yml`            | Download results, run `merge`, save timings only on success. |
| `protocol/`                   | `Protocol.java`: shared compile-time constants for discovery and listener records. |
| `core/`                       | Maven model validation, discovery, LPT planning, worker execution, evidence and XML validation, serial comparison and summaries. |
| `cli/`                        | `Main.java` and `Option.java`: subcommands, flags, environment, GitHub outputs and exit codes. |
| `junit-listener/`             | Package `execute/Discover.java` as both the inventory probe and worker listener, with its ServiceLoader entry. |
| `dist/`, `tests/Distribution.java` | Prebuilt CLI/listener pair and its regeneration and verification tool. |
| `scripts/*.js`, `execute/run.sh` | Legacy reference implementation and test tooling only. Never invoke from consumer actions. |
| `scripts/capture-fixtures.js` | One-off helper to refresh `fixtures/junit-reports/` from a real Maven checkout.        |
| `*/src/test/java/`, `tests/`  | Java tests, Vitest reference tests, mutation checks and Maven harnesses. |
| `fixtures/junit-reports/`     | Real (stripped) Surefire 3.x XMLs + 2 synthetic fixtures for failure/skip paths.       |
| `fixtures/sample-maven/`      | Minimal Maven project the self-test workflow runs end-to-end against.                  |
| `fixtures/framework-maven/` | Quarkus-style logging, Spring extension and full Quarkus probe profiles. |
| `tests/oracle.mjs`, `tests/maven-e2e.mjs` | Independent XML/marker comparisons and Maven fault tests. |
| `.github/workflows/ci.yml`    | Node 20/22, mutations, hosted wiring, pinned Maven compatibility and release gates. |
| `.github/workflows/probes.yml` | Separate exploratory upstream checks. |
| `.github/workflows/self-test.yml` | Full `setup -> execute (matrix) -> merge` pipeline against `fixtures/sample-maven/`. |
| `examples/caller-workflow.yml`    | Example integration with PostgreSQL and a deploy gate.                    |

## Testing

Use the exact Temurin JDK 17 build and Maven version pinned in `java-build`
in `.github/workflows/ci.yml`. Compiler patches change class bytes. From the repository root:

```bash
mvn -B -ntp clean verify
java tests/Distribution.java --write  # only when intentionally regenerating dist/
java tests/Distribution.java          # verify dist/ against the build
```

Commit both generated JARs with their source changes. When verifying an
existing checkout, omit `--write` so a stale distribution fails the check.
Then run the test harnesses with Node 20+ and Maven on `PATH`:

```bash
npm ci              # use ci, not install — keeps package-lock.json honest
npm run lint        # syntax-check scripts/*.js and execute/run.sh
npm test            # vitest run — unit + fixture-driven integration
npm run test:mutations       # JavaScript source mutations in disposable copies
npm run test:maven           # dist/ vs plain Maven, multiple forks, worker and listener faults
npm run test:reference       # legacy JS/shell implementation against Maven
npm run test:java-mutations  # mutate actual Java sources and test the mutants
actionlint .github/workflows/*.yml examples/*.yml
shellcheck execute/run.sh tests/ci-maven.sh
```

Optional but recommended when you've touched parsing or bin-packing:

```bash
npm run test:coverage   # vitest with v8 coverage; CI uploads this artifact on Node 20
npm run test:watch      # vitest in watch mode for iterative dev
```

### Test layers, and when each one matters

1. **Unit tests** — cover production behavior in the relevant Maven module.
   Keep argument and environment handling in `cli/` and test the underlying
   behavior in `core/`. Run the full Vitest suite for `scripts/*.js` changes.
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
   - `total-tests` equals `7` (including the secondary class, excluding helpers)
   - Each shard emits ≥1 `TEST-*.xml`
   - The merged aggregate reports `total = passed = 20`, `failed = errors = 0`
   - CI `verify` expects 24 cases, 23 passed and one explicitly disabled.
   - The separate local Maven regression generates one more compiled-only test.
   If you change action inputs/outputs or shard semantics, update these
   assertions and the `EXPECTED_TOTAL_TESTS` env var in lockstep.
4. **Execution integrity** — keep `tests/oracle.mjs` independent of production
   parsing, validation and discovery. Every active sample invocation writes
   a distinct marker, listed in `fixtures/sample-maven/expected.json`. Include
   duplicate display names, not just unique ones. Never predict the number of
   runtime registrations in consumer projects. A listener I/O failure must
   invalidate the plan even if JUnit catches the exception.
5. **Regression testing** — rerun property cases with `MPT_SEED=<integer> npm test`.
   Both mutation suites must start with a passing baseline, mutate only copies,
   and require the intended test to catch each bypass. JS mutations do not
   exercise Java. Update mutation targets when refactoring, not the expected
   failure away.

Protocol 3 uses explicit parent IDs, owner classes and kinds. An empty parent
identifies the top-level owner; only `generator` nodes register children. Treat
IDs as opaque outside the JUnit helper. Keep `Protocol.VERSION` and the JS
reference in `scripts/identity.js` in sync. Rebuild both JARs after protocol
changes: the listener inlines compile-time constants. Test incompatible headers,
malformed trees, missing records and stale artifacts.

Use the pinned combinations and reproduction commands in [README.md](README.md).
Run `MPT_FRAMEWORK=quarkus npm run test:maven` on JDK 25 for the optional runtime
probe. Require hosted wiring (including the verified SHA) and full supported
matrix on the tagged revision before release. Never promote a nightly probe to
supported status based on a single successful local run.

### Local iteration on the GitHub Actions plumbing

For workflow-level changes you can't exercise from vitest, use
[`act`](https://github.com/nektos/act) against the self-test workflow
in a disposable container. A host-mode dry run may execute setup steps and
change local Maven settings.

### Tests that must keep passing on the CI matrix

Keep production Java compatible with release 17, even when testing newer
JDKs. CI targets **Node 20 and Node 22** for Vitest. Keep reference and
test scripts compatible with Node 20.

## Coding conventions

- **Prefer named constants** for protocol fields, flags, environment
  variables and filenames. Define shared wire values once in
  [`Protocol.java`](protocol/src/main/java/io/github/mavenparallel/Protocol.java).
  Use compile-time primitive and String constants there: the listener must
  not depend on the protocol JAR at runtime.
- **JavaScript is ESM only.** `package.json` is `"type": "module"`. Use `import` /
  `export`, not `require`. Use `node:`-prefixed builtins
  (`import { readFileSync } from 'node:fs'`).
- **2-space indent, LF, final newline, no trailing whitespace.** Enforced
  by `.editorconfig`. Java and XML use 4-space indent.
- **Keep dependencies isolated.** Justify new CLI runtime dependencies.
  Keep JUnit and `protocol` as `provided` in `junit-listener/`; never shade
  the CLI or its libraries into the listener.
- **Keep logic testable.** Prefer small pure functions over inlining
  behavior inside the CLI `main()`.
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

- Don't build the distribution in consumer jobs, install npm dependencies in
  `action.yml`, or fall back to the JS reference if a JAR is missing.
- Don't widen `cache: write` mutation beyond the `merge` action — the
  whole concurrency story relies on shards being read-only against the
  cache.
- Don't replace the includesFile mechanism with command-line `-Dtest=`
  enumeration. The whole point of this action is to dodge command-line
  length limits and shell-escape pitfalls.
- Don't infer eligibility from timing data, absence in serial XML or source filenames.
  Missing inventory, listener records, Maven completion or XML evidence must
  fail even with serial comparison disabled. Keep all three actions on the
  same manifest schema. Re-run all jobs when the run attempt changes.
- Don't commit captured fixtures with their full `<system-out>` /
  `<properties>` blocks. `scripts/capture-fixtures.js` strips them for a
  reason — keep fixtures small.
