# Maven Parallel Tests

Run Maven tests across GitHub Actions runners. The first run splits classes evenly. Later runs use JUnit timings to balance the work.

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

The workflow uses Java 21 and `mvn test`. No npm setup is needed. For production, replace `@main` with a commit SHA.

| Option | Use it to |
| --- | --- |
| `java-version: '17'` | Choose a different JDK. |
| `working-directory: backend` | Run from a subdirectory containing `pom.xml`. |
| `test-args: verify` | Include integration tests when Failsafe is configured. |
| `enabled: false` | Run Maven once without sharding. |

Merge checks every assigned class against its shard’s XML reports. Missing results, duplicate suites, unreadable XML and failures stop the job. JUnit skips count as reported. Only complete, passing runs update timings.

For custom jobs or service containers, see the [three-action example](examples/caller-workflow.yml).

<details>
<summary>Action reference</summary>

Use the same `working-directory` and `maven-args` for setup and execute. Discovery assumes Java package paths under `src/test/java` and standard Maven report directories. Validation checks class coverage. Method filters can still exclude individual cases.

| Action | Inputs | Outputs |
| --- | --- | --- |
| [setup](setup/action.yml) | `split-total` (default 5), `test-source-dirs`, `test-globs` (Surefire), `failsafe-globs` | `matrix-json`, `total-tests` (classes), `new-tests`, `shards-artifact-name` |
| [execute](execute/action.yml) | `split-index` (required), `maven-extra-args`, `build-artifact-name`, `apply-failsafe-shard`, `results-artifact-prefix` | `shard-file`, `results-artifact-name` |
| [merge](merge/action.yml) | `results-artifact-pattern`, `fail-on-failure`, `publish-check` (off by default, requires `checks: write`), `report-name` | `total`, `passed`, `failed`, `errors`, `skipped` |

Match `shards-artifact-name` across all three actions. Setup and merge share `cache-key-prefix` and `durations-dir`. Setup can also override `default-branch`.

</details>

[MIT License](LICENSE)
