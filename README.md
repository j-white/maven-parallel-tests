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
| `show-java-annotations: true` | Show Java compiler warnings, errors and uncaught exceptions as GitHub annotations. Off by default. |
| `working-directory: backend` | Run from a subdirectory containing `pom.xml`. |
| `test-args: verify` | Include integration tests when Failsafe is configured. |
| `setup-action: .github/actions/test-setup` | Run your repo’s composite action after Java setup on each Maven runner. |
| `compare-serial: true` | Run one extra unfiltered job alongside the shards. Fail if test names, counts or outcomes differ. |
| `enabled: false` | Run Maven once with your setup action, without sharding or comparison. |

Use [a local setup action](examples/with-setup.yml) for credentials or [starting services](examples/test-setup/action.yml). Its path is relative to your repository root. For [OIDC](https://docs.github.com/en/actions/reference/security/oidc#workflow-permissions-for-the-requesting-the-oidc-token), grant `id-token: write` in the calling job.

Source patterns can match helpers such as `TestClientFactory`. For missing reports, merge requires evidence from JUnit Platform discovery or a successful serial baseline. Empty shards and missing tests still fail. Only complete, passing runs update timings.

With `compare-serial`, the summary and `speedup` output show serial Maven time divided by the time from the first shard’s Maven start to the last finish.

For custom jobs or service containers, see the [three-action example](examples/caller-workflow.yml).

<details>
<summary>Action reference</summary>

Use the same `working-directory` and `maven-args` for setup and execute. Discovery assumes Java package paths under `src/test/java` and standard Maven report directories. The discovery check uses JDK 11+ and the project's locally resolved JUnit Platform launcher. If unavailable, use `compare-serial` to check helper classes. Method filters can still exclude individual cases.

| Action | Inputs | Outputs |
| --- | --- | --- |
| [setup](setup/action.yml) | `split-total` (default 5), `test-source-dirs`, `test-globs` (Surefire), `failsafe-globs` | `matrix-json`, `total-tests` (candidates), `new-tests`, `shards-artifact-name` |
| [execute](execute/action.yml) | `split-index` (index or `serial`), `maven-extra-args`, `build-artifact-name`, `apply-failsafe-shard`, `results-artifact-prefix` | `shard-file`, `results-artifact-name` |
| [merge](merge/action.yml) | `results-artifact-pattern`, `serial-artifact-name` (outside the shard pattern), `fail-on-failure`, `publish-check` (off by default, requires `checks: write`), `report-name` | `total`, `passed`, `failed`, `errors`, `skipped`, `speedup` |

Match `shards-artifact-name` across all three actions. Setup and merge share `cache-key-prefix` and `durations-dir`. Setup can also override `default-branch`.

</details>

[MIT License](LICENSE)
