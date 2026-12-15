# Maven Parallel Tests

Run Maven tests across GitHub Actions runners. Setup discovers compiled JUnit Jupiter tests before dividing classes among workers. Timing history changes the balance, never the test inventory. A successful Maven exit alone is not enough to pass.

## Quick start

Save this as `.github/workflows/tests.yml` in a single-module Java project using Maven Surefire.

```yaml
name: Tests
on: [push, pull_request]

jobs:
  test:
    uses: j-white/maven-parallel-tests/.github/workflows/maven-parallel-tests.yml@main
    with:
      split-total: 4
```

The workflow defaults to Java 21 and `mvn test`. All three actions require Java 17 or newer, including merge. You don't need to install Node.js, build the CLI or edit your POM. For production, replace `@main` with a commit SHA.

| Option | Use it to |
| --- | --- |
| `java-version: '17'` | Choose a different JDK. |
| `show-java-annotations: true` | Show Java compiler warnings, errors and uncaught exceptions as GitHub annotations. Off by default. |
| `working-directory: backend` | Run from a subdirectory containing `pom.xml`. |
| `test-args: verify` | Include integration tests when Failsafe is configured. |
| `setup-action: .github/actions/test-setup` | Run your repo’s composite action after Java setup on each Maven runner. |
| `compare-serial: true` | Run one extra unfiltered job alongside the shards. Fail if test names, counts or outcomes differ. |
| `enabled: false` | Run one unfiltered test worker with the same inventory and validation, without an extra serial baseline. |
| `artifact-prefix: api-` | Isolate the plan, target and result artifacts of a second workflow call. Also set a distinct `cache-key-prefix`. |

Use [a local setup action](examples/with-setup.yml) for credentials or [starting services](examples/test-setup/action.yml). Its path is relative to your repository root. For [OIDC](https://docs.github.com/en/actions/reference/security/oidc#workflow-permissions-for-the-requesting-the-oidc-token), grant `id-token: write` in the calling job.

## Before using this as a release gate

Require the **entire reusable workflow** to succeed, not just an individual test job or the presence of an XML report. The workflow exposes `success` as the string `true` only after setup, the matrix and merge have all succeeded. Example downstream job:

```yaml
  deploy:
    needs: test
    if: needs.test.result == 'success' && needs.test.outputs.success == 'true' && github.event_name == 'push' && github.ref == 'refs/heads/main'
    runs-on: ubuntu-latest
    steps:
      - run: echo 'Replace with deployment steps'
```

Start with `compare-serial: true` when onboarding a project or changing test configuration. This runs **additional** tests; it never substitutes for failed discovery. For a stale manifest, rerun **all jobs**. Reusing artifacts from a different attempt, even on the same SHA, fails validation.

### Supported scope

- Use disposable Linux runners, a full JDK 17+, a single Java Maven module and JUnit Platform with only the Jupiter engine. Use Maven Surefire 3.x `test`, or `verify` with Failsafe 3.x integration-test and verify executions. Use standard Maven output paths and naming rules (`Test*`, `*Test`, `*Tests`, `*TestCase`; additionally `IT*`, `*IT`, `*ITCase` for verify). Classes outside Maven's standard selection are not covered.
- Setup invokes `test-compile` and pinned Maven dependency and help plugins to resolve the test classpath and effective POM. If needed it resolves the matching `junit-platform-launcher` from your Maven repositories. Provide Java, settings, services and consistent profiles in setup **and** every worker. Use the same JDK and dependencies across runners. Test generation must complete by `test-compile`. Do not use stale `target/` directories.
- Supported arguments are one goal, settings, profiles and ordinary build properties such as `test -s ci-settings.xml -Pci -Dspotless.check.skip=true`. Arguments are whitespace-separated, not a shell. Custom test selection, retry settings, suppressing failures, nonstandard reports, other engines and multimodule builds are unsupported. Detected incompatible settings fail the run. Do not add filters via Maven environment variables, extensions or custom engine configuration.
- Setup runs the prebuilt discovery helper against your project's JUnit classpath. Workers add only `junit-listener.jar` to Surefire and Failsafe via `-Dmaven.test.additionalClasspath`. JUnit loads it through ServiceLoader without modifying `target/test-classes`. The CLI rejects a caller-supplied `maven.test.additionalClasspath` property or a conflicting `<additionalClasspathElements>` plugin configuration.

### What is checked

1. Jupiter independently discovers test IDs from compiled candidates, including generated and secondary top-level classes. Helpers with no descriptors are recorded as exclusions. A missing launcher, empty inventory or unsupported configuration is an error, not permission to omit a test.
2. The manifest is versioned and tied to the repository, revision, run and attempt. Each worker records its manifest digest, JUnit XML and listener events per test plan. In `execution.json`, `mavenExitCode` is Maven's status and `exitCode` is the worker's status, which also fails on missing reports or listener output. Merge checks assignments, terminal outcomes and counts per outer class. It rejects missing or duplicate IDs, failed or aborted tests, unexpected runtime skips, retry evidence, missing artifacts, and an entirely skipped suite. Explicit `@Disabled` annotations are supported, including disabled containers.
3. A class stays on one worker, including its nested tests, repetitions, templates and factories. Every registered invocation needs exactly one terminal outcome. Active generators must register children and finish successfully. Discovery **cannot predict how many cases runtime data should generate**. Inputs never registered by the factory cannot be inferred. No historical count is required. `compare-serial` compares XML names, outcomes and multiplicities; it uses the same listener and cannot detect a mistake shared by both runs.
4. Only a successful, verified matrix can save timings. Look at the failure summary first, then the worker XML and `events/` files. For a missing ID, check Maven profiles, classpaths and filtering. For missing listener evidence, check service registration, fork configuration and test output cleanup. Fix the cause; there is no automatic serial fallback.

### Breaking changes

If you call the composite actions directly, put Java 17+ on `PATH` in **every job**, including merge. Pin setup, execute and merge to the same revision and rerun all jobs. The manifest, discovery output and listener records use protocol 3. Incompatible protocol versions fail validation. Explicit `@Disabled` skips are allowed; conditional skips, assumption aborts and empty active factories fail even if plain Maven would accept them.

Remove `test-source-dirs`, `test-globs`, `failsafe-globs`, `apply-failsafe-shard` and `fail-on-failure`. There is no reporting-only bypass. `total-tests` now counts discovered executable classes, not matching filenames. Standalone callers must provide `workers-success` to merge, download the same setup artifact even for a serial worker, and allow setup to compile tests.

With `compare-serial`, the summary and `speedup` output show serial Maven time divided by the time from the first shard’s Maven start to the last finish.

For custom jobs or service containers, see the [three-action example](examples/caller-workflow.yml).

<details>
<summary>Action reference</summary>

Use the same `working-directory` and Maven options for setup and execute. When using `maven-extra-args`, include those options in setup's `maven-args` too.

| Action | Inputs | Outputs |
| --- | --- | --- |
| [setup](setup/action.yml) | `split-total` (default 5), `unsharded`, `maven-args` | `matrix-json`, `total-tests`, `new-tests`, `shards-artifact-name` |
| [execute](execute/action.yml) | `split-index` (index or `serial`), `maven-args`, `maven-extra-args`, `build-artifact-name`, `results-artifact-prefix` | `shard-file`, `results-artifact-name` |
| [merge](merge/action.yml) | `workers-success` (required), `results-artifact-pattern`, `serial-artifact-name` (outside the shard pattern), `publish-check` (off by default, requires `checks: write`), `report-name` | `success`, `total`, `passed`, `failed`, `errors`, `skipped`, `speedup` |

Match `shards-artifact-name` across all three actions. Setup and merge share `cache-key-prefix` and `durations-dir`. Setup can also override `default-branch`.

</details>

## Run locally

Keep the two committed JARs from the same revision together: `dist/maven-parallel-tests.jar` is the shaded Java 17 CLI, and `dist/junit-listener.jar` contains the discovery helper and listener. The CLI looks for the listener beside itself. If you move it elsewhere, pass `--listener-jar PATH` to both `split` and `execute`.

From this repository's root, with `java` and `mvn` on `PATH`, try two shards in a fresh copy of the sample project:

```bash
(
  set -e
  cli="$PWD/dist/maven-parallel-tests.jar"
  project=$(mktemp -d)
  cp -R fixtures/sample-maven/{pom.xml,src} "$project/"
  cd "$project"
  java -jar "$cli" split --shards 2 --maven-args test
  for index in 0 1; do
    java -jar "$cli" execute --shard "$index" --maven-args test
  done
  java -jar "$cli" merge --shards-dir shards --reports-dir merged-reports
)
```

`split` writes the plan to `shards/`. Use the indices in its `matrixJson` output: the shard count is capped at the number of discovered classes. Each worker needs a new results directory (default `merged-reports/test-results-<index>`). Run sequentially when sharing a project directory as above; parallel workers need separate checkouts to avoid sharing `target/`.

For a serial comparison, also run `java -jar "$cli" execute --shard serial --maven-args test` before merge and add `--serial-dir baseline-serial` to `merge`. To include integration tests, use `--maven-args verify` for `split` and every `execute`. Run `java -jar dist/maven-parallel-tests.jar --help` for more options.

## How maintainers verify execution

The composite actions call `java -jar` with `split`, `execute` and `merge`. The reusable workflow uses `link-setup` for the optional caller setup action. The Java implementation lives in `protocol/`, `core/`, `cli/` and `junit-listener/`. The listener module builds `execute/Discover.java` with compile-time protocol constants from `Protocol.java`. Only `sharding/Discover.class` and its ServiceLoader registration are needed in the listener JAR; JUnit comes from the project under test.

Build and check the distribution from the repository root with **Temurin 17.0.21.1+2 and Maven 3.9.9**, as pinned in the `java-build` job. Check `mvn -version` first: even JDK patch releases can produce different class bytes. When changing the distribution or compiler, regenerate and commit both JARs with their sources. To check an existing checkout, skip `--write`.

```bash
mvn -B -ntp clean verify
java tests/Distribution.java --write  # regenerate dist/ after changes
java tests/Distribution.java          # check the committed pair against the build
```

Node.js 20+ is for CI and tests only. The legacy JavaScript implementation in `scripts/` and `execute/run.sh` remain as a test reference. The [Maven harness](tests/maven-e2e.mjs) runs plain `mvn test` and `mvn verify` in fresh fixture copies without our wrapper, filters or listener. A [separate reader](tests/oracle.mjs) compares every XML case by provider, class, name, outcome and multiplicity. The sample test bodies also write independent invocation markers, so two dynamic inputs with identical display names cannot silently substitute for one another in the fixture. These checks add no extra run to consumer deployments.

The [CI configurations](.github/workflows/ci.yml) are specific combinations, not every possible cross-product:

- Pull requests: JDK 17, Maven 3.9.9, Jupiter 5.10.3, Surefire/Failsafe 3.5.4; and JDK 25, Maven 3.9.9, Quarkus BOM 3.27.4 with JBoss LogManager and Surefire 3.3.1.
- Nightly and release tags additionally run JDK 21 with Maven 3.9.11 and Jupiter 5.12.2, JDK 21 with Spring 6.2.11, and JDK 25 with Surefire/Failsafe 3.3.1. The [upstream probes](.github/workflows/probes.yml) for Maven 4, JUnit 6, latest dependencies and full Quarkus startup are exploratory, not supported-version gates.

To reproduce, select the matching JDK and Maven on `PATH`, then run:

```bash
npm ci
npm run lint
npm test
npm run test:mutations       # JavaScript mutations
npm run test:maven           # exercise the committed dist/ JARs
npm run test:reference       # exercise the legacy implementation
npm run test:java-mutations  # verify that tests catch mutations to Java sources
# For a specific compatibility row, for example:
MPT_FRAMEWORK=logging npm run test:maven  # JDK 25
MPT_FRAMEWORK=spring npm run test:maven   # JDK 21
MPT_JUNIT_VERSION=5.12.2 npm run test:maven
MPT_PROVIDER_VERSION=3.3.1 npm run test:maven
```

The sample harness deliberately fails a test, loses a method after discovery and interrupts a listener write. It succeeds only if the failures are detected. Reproduce a randomized regression with `MPT_SEED=<reported integer> npm test`. Before rollout require the hosted [self-test](.github/workflows/self-test.yml), all supported compatibility jobs and release checks to pass for the exact commit. Local parity alone does not verify GitHub artifact transport.

[MIT License](LICENSE)
