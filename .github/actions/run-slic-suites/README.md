# run-slic-suites

Runs multiple Codeception suites sequentially on one booted Slic stack. Companion to
[`setup-slic`](../setup-slic/), which boots the WordPress stack once earlier in the job.

```yaml
- name: Run PHP test suites
  uses: stellarwp/plugin-toolbox/.github/actions/run-slic-suites@v1
  with:
    suites: integration,wpunit,snapshot
```

## What it handles

- **Between-suite isolation:** Exports a clean WordPress database snapshot once before the first
  suite (`slic wp db export`) and resets + imports it (`slic wp db reset --yes && slic wp db import`)
  before every subsequent suite. Also snapshots and restores `wp-content/mu-plugins` using `lstat`
  checks that refuse symlinks.
- **Exact `1x` JUnit reporting:** Passes `--xml` to `slic run` (unless already provided in
  `suite-args`), moves each suite's `tests/_output/report.xml` into a per-invocation
  `$RUNNER_TEMP/slic-batch/<invocation-id>/junit/<suite>/report.xml` directory (exposed as the
  `junit-dir` output), and removes the workspace copy so test parsers never double-count JUnit
  reports across suites.
- **Failure visibility:** Writes a per-suite summary table (`Suite`, `Status`, `Duration`,
  `Exit code`) to `$GITHUB_STEP_SUMMARY`, captures each failing suite's log and `_output` directory
  under `$RUNNER_TEMP/slic-batch/<invocation-id>/failures/<suite>/` (exposed as the `failure-dir`
  output), and uploads them as an artifact when `upload-output-on-failure` is `true` (default).

## Inputs

| Input | Required | Default | Description |
| --- | --- | --- | --- |
| `suites` | yes | — | Comma- or newline-separated list of Codeception suites, e.g. `integration,wpunit,snapshot`. |
| `target` | no | `SLIC_TOOLBOX_TARGET` | Slic target to run against. |
| `suite-args` | no | `''` | Extra arguments appended to `slic run`. |
| `debug` | no | `'false'` | Append `--debug` to `slic run`. |
| `fail-fast` | no | `'false'` | Stop after the first failing suite instead of running the whole batch. |
| `upload-output-on-failure` | no | `'true'` | Upload per-suite failure logs and `_output` artifacts on failure. |
| `output-path` | no | `<project>/tests/_output` | Custom `_output` directory. |
| `output-artifact-name` | no | auto | Custom name for the failure artifact upload. |

## Outputs

| Output | Description |
| --- | --- |
| `failed-suites` | Comma-separated list of failing suite names (empty when all pass). |
| `junit-dir` | Per-invocation directory (`$RUNNER_TEMP/slic-batch/<id>/junit`) holding `<suite>/report.xml`. |
| `failure-dir` | Per-invocation directory (`$RUNNER_TEMP/slic-batch/<id>/failures`) holding per-suite logs and `_output`. |

## Tests

Run `bun test tests/actions/run-slic-suites`.
