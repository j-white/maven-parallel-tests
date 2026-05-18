# parallel-maven-tests

Timing-based parallel test execution for Maven projects on GitHub Actions.

Splits your `mvn test` (and optional `mvn verify`) suite across N runners using
**First-Fit Decreasing bin-packing** over historical JUnit XML timings. Tests
are partitioned by class and routed via Maven Surefire/Failsafe's native
[`includesFile`](https://maven.apache.org/surefire/maven-surefire-plugin/test-mojo.html#includesFile)
mechanism, so command-line length limits and shell-escaping pitfalls never come
up.

Works with any Maven project whose tests emit standard JUnit XML — plain
JUnit 5, Quarkus (`@QuarkusTest` / `@QuarkusIntegrationTest`), Spring Boot,
TestNG via the Surefire provider, Kotlin/Groovy on the JVM, etc. The action
suite itself is JVM-language-agnostic: defaults match Java conventions and
every assumption is configurable.

The suite is delivered as **three composite actions** that you wire into your
own workflow's `init → test → merge` shape. This intentionally keeps you in
control of service containers, AWS deploy steps, and other repo-specific glue
that a monolithic reusable workflow would obscure.

```mermaid
flowchart LR
  Init["init job<br/>mvn package -DskipTests<br/>setup action"] --> Test["test matrix job<br/>execute action per shard"]
  Test --> Merge["merge job<br/>aggregate + cache timings"]
```

## Quickstart

```yaml
jobs:
  init:
    runs-on: ubuntu-latest
    outputs:
      matrix-json: ${{ steps.split.outputs.matrix-json }}
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-java@v4
        with:
          distribution: temurin
          java-version: '21'
          cache: maven
      - run: mvn --batch-mode package -DskipTests=true
      - uses: actions/upload-artifact@v4
        with:
          name: built-target
          path: target
      - id: split
        uses: j-white/maven-parallel-tests/setup@v1
        with:
          split-total: 5

  test:
    needs: init
    runs-on: ubuntu-latest
    strategy:
      fail-fast: false
      matrix:
        split-index: ${{ fromJson(needs.init.outputs.matrix-json) }}
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-java@v4
        with:
          distribution: temurin
          java-version: '21'
          cache: maven
      - uses: j-white/maven-parallel-tests/execute@v1
        with:
          split-index: ${{ matrix.split-index }}
          build-artifact-name: built-target

  merge:
    needs: test
    if: always()
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: j-white/maven-parallel-tests/merge@v1
```

See [`examples/caller-workflow.yml`](examples/caller-workflow.yml) for a fuller
example including a Postgres service container and an AWS deploy gate.

## How it works

1. **setup** restores the timings cache (with fallback to the default branch),
   recursively globs your test sources to discover every class, parses prior
   `TEST-*.xml` reports to look up per-class durations, applies the
   **mean-duration heuristic** for new tests (so a sudden burst of new tests
   never piles into one shard), and runs FFD bin-packing into N buckets. Each
   bucket is written as a one-pattern-per-line text file and uploaded as the
   `parallel-test-shards` artifact, while the matrix JSON `[0,1,...,N-1]` is
   emitted as a job output.
2. **execute** runs on every matrix node. It downloads `parallel-test-shards`,
   optionally pulls a pre-built `target/` artifact (to avoid recompiling on
   every shard), then runs Maven with `-Dsurefire.includesFile` and
   `-Dfailsafe.includesFile` pointing at its assigned shard file. JUnit reports
   are uploaded as `test-results-<index>` on `if: always()` so failures never
   suppress reporting.
3. **merge** downloads every `test-results-*` artifact with `merge-multiple: true`,
   publishes a unified GitHub Check via
   [`mikepenz/action-junit-report`](https://github.com/mikepenz/action-junit-report),
   re-parses the XMLs into a consolidated `durations.json`, and saves it back
   to the cache with a `<ref>-<sha>` key. Cache mutation happens **only here**
   so concurrent shards can't race to clobber each other's contributions.

## Action reference

### `setup`

| Input                  | Default                                  | Description                                                                       |
| ---------------------- | ---------------------------------------- | --------------------------------------------------------------------------------- |
| `split-total`          | `5`                                      | Number of shards to partition across.                                             |
| `test-globs`           | Surefire + Failsafe defaults             | Comma-/newline-separated Maven include patterns.                                  |
| `test-source-dirs`     | `src/test/java,src/integrationTest/java` | Directories to walk relative to `working-directory`.                              |
| `working-directory`    | `${{ github.workspace }}`                | Project root containing `pom.xml`.                                                |
| `cache-key-prefix`     | `maven-test-timings`                     | Cache key prefix; keep consistent between setup and merge for chaining to work.   |
| `default-branch`       | repo default branch                      | Fallback branch when no current-branch timings exist.                             |
| `shards-artifact-name` | `parallel-test-shards`                   | Artifact name uploaded for downstream consumption.                                |

| Output                 | Description                                                                       |
| ---------------------- | --------------------------------------------------------------------------------- |
| `matrix-json`          | `"[0,1,...,N-1]"` — feed into `strategy.matrix.split-index: ${{ fromJson(...) }}` |
| `total-tests`          | Number of discovered test classes.                                                |
| `new-tests`            | Number of tests assigned the mean-duration estimate.                              |
| `shards-artifact-name` | Pass-through of the input above.                                                  |

### `execute`

| Input                     | Default          | Description                                                                                          |
| ------------------------- | ---------------- | ---------------------------------------------------------------------------------------------------- |
| `split-index`             | _(required)_     | This runner's zero-based shard index, from `matrix.split-index`.                                     |
| `shards-artifact-name`    | `parallel-test-shards` | Must match the setup action's output.                                                          |
| `maven-args`              | `test`           | Maven goal(s). Use `verify` to include Failsafe; the includesFile properties are appended for you.   |
| `maven-extra-args`        | `''`             | Extra flags appended verbatim (e.g. `-Dquarkus.container-image.build=false`).                        |
| `working-directory`       | workspace        | Project root containing `pom.xml`.                                                                   |
| `build-artifact-name`     | `''`             | If set, downloads a pre-built `target/` from this artifact before running mvn.                       |
| `results-artifact-prefix` | `test-results`   | Uploaded artifacts get `<prefix>-<index>`.                                                           |
| `apply-failsafe-shard`    | `'true'`         | If `true`, also passes `-Dfailsafe.includesFile`.                                                    |

### `merge`

| Input                      | Default                | Description                                                                                          |
| -------------------------- | ---------------------- | ---------------------------------------------------------------------------------------------------- |
| `results-artifact-pattern` | `test-results-*`       | Glob matched against artifact names.                                                                 |
| `cache-key-prefix`         | `maven-test-timings`   | Must match the setup action.                                                                         |
| `durations-dir`            | `test-durations`       | Directory under workspace used to read/write the consolidated `durations.json`.                      |
| `report-name`              | `Test Results`         | Display name for the unified GitHub Check.                                                           |
| `fail-on-failure`          | `'true'`               | If `true`, exits non-zero when any test failed/errored.                                              |
| `publish-check`            | `'true'`               | If `false`, skips the `mikepenz/action-junit-report` step (useful when you publish reports yourself).|

| Output    | Description                          |
| --------- | ------------------------------------ |
| `total`   | Total test count across all shards.  |
| `passed`  | Pass count.                          |
| `failed`  | Failure count.                       |
| `errors`  | Error count.                         |
| `skipped` | Skip count.                          |

## Tuning

- **Picking `split-total`**: aim for 30–60s per shard once Maven warm-up is
  amortized. For a suite that runs in 5 minutes serially, 5 shards is a good
  start. Beyond ~10 shards diminishing returns kick in because Maven boot
  dominates.
- **Skip recompilation on shards**: do `mvn package -DskipTests` once in the
  init job, upload `target/`, then point each shard at it via
  `build-artifact-name`. Each shard becomes a pure execution engine.
- **Service containers**: each shard runner gets its own ephemeral services
  block, so Postgres/Redis/Keycloak isolation is automatic — no shared-DB
  contention.
- **First run on a new branch**: the `restore-keys` chain falls back to the
  default branch's timings, so PRs benefit from main's history immediately.
- **Drift handling**: tests that are present in your source tree but missing
  from the cache get assigned `mean(established_durations)`, never `0`. This
  prevents new test bursts from piling into a single shard. As they execute
  and contribute to the cache, the FFD distribution self-corrects.
- **Kotlin / Groovy / Scala on Maven**: override `test-globs` (e.g.
  `'**/*Test.kt'`) and `test-source-dirs` (e.g. `src/test/kotlin`). FQCN
  conversion is identical.

## Recipe: Using with Quarkus

Quarkus is just a Maven project, so the defaults work out of the box. Two
extra tweaks make the most of it:

- **Build the container image once in the init job, not on every shard.** Run
  `mvn package -DskipTests=true -Dquarkus.container-image.build=true` in init,
  `docker save` the resulting image, and ship it as a separate artifact for
  your deploy job. Pass `-Dquarkus.container-image.build=false` via
  `maven-extra-args` on the test shards so they don't re-trigger the build.
- **Dev Services + Testcontainers per shard.** Because each matrix runner is a
  fresh VM, Quarkus Dev Services spin up isolated Postgres/Kafka/Keycloak
  containers per shard automatically — no DB contention, no shared state.
  If you still need a hardcoded `services:` block (e.g. for Surefire-managed
  Postgres outside Dev Services), drop it in the `test` job; it's per-runner
  too.

See [`examples/caller-workflow.yml`](examples/caller-workflow.yml) for both
patterns wired into a full `init → test → merge → deploy` pipeline.

## Contributing & testing

This repo dogfoods itself.

```bash
npm install
npm test                # vitest unit tests
npm run test:coverage   # with coverage report
npm run lint            # node --check on scripts/
```

Testing has three layers:

1. **Unit tests** ([`tests/split.test.js`](tests/split.test.js),
   [`tests/merge.test.js`](tests/merge.test.js)) cover bin-packing balance,
   drift heuristic, orphan discard, XML parsing edge cases, and CLI
   integration. Run via `npm test` and in [`.github/workflows/ci.yml`](.github/workflows/ci.yml)
   across Node 20 and 22.
2. **Fixture-based integration**: `fixtures/junit-reports/` contains real
   Surefire 3.x XMLs captured from a production Quarkus project, plus two
   synthetic fixtures for the failure/skipped paths. Re-capture with
   `npm run capture-fixtures -- <path/to/surefire-reports>`.
3. **End-to-end self-test** ([`.github/workflows/self-test.yml`](.github/workflows/self-test.yml))
   runs the full setup → execute (matrix) → merge pipeline against the minimal
   Maven project in [`fixtures/sample-maven/`](fixtures/sample-maven/) and
   asserts the matrix shape, per-shard XML production, and final aggregate
   counters. This is the canonical "does the action triad actually wire
   together correctly" check.

To iterate locally without pushing, [`act`](https://github.com/nektos/act) can
run the self-test workflow against the same job graph.

## Why composite actions (not TypeScript)?

- No build step — the scripts you read are the scripts that run.
- Only one runtime dependency ([`fast-xml-parser`](https://github.com/NaturalIntelligence/fast-xml-parser)),
  vendored into `node_modules/` so the action is truly plug-and-play without
  `npm install` at the start of every job.
- Node 20+ is preinstalled on every GitHub-hosted runner.

## License

MIT. See [`LICENSE`](LICENSE).
