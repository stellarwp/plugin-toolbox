# linear-release

Records a release in Linear: a release in a **continuous** release pipeline, holding the Linear
issues referenced between the previous release tag and this one. Issues are found in commit messages
and in the branch names merge commits carry (`Merge pull request #12 from org/soft-123-…`). Each
issue's sidebar then shows the release it shipped in. A branch that merely points at a commit in the
range is not read, so an issue is never added without work for it.

It runs once per release, after [release-publish](../release-publish/). There is no in-flight release
fed on every push, and no scheduled pipeline.

The `release` job has to pass the version and the release page on. The release URL comes from the
`release-publish` step's `release-url` output; in the template that step has the id `release`:

```yaml
release:
  # ...the job as in templates/workflows/release.yml, plus:
  outputs:
    version: ${{ inputs.version }}
    release-url: ${{ steps.release.outputs.release-url }}

linear-release:
  runs-on: ubuntu-24.04
  needs: release
  # A Linear outage fails this job but not the run, so a published release never reads as a failed deploy.
  continue-on-error: true
  permissions:
    contents: read
  steps:
    - uses: stellarwp/plugin-toolbox/.github/actions/linear-release@v1
      with:
        access-key: ${{ secrets.LINEAR_ACCESS_KEY }}
        version: ${{ needs.release.outputs.version }}
        name: My Plugin ${{ needs.release.outputs.version }}
        release-url: ${{ needs.release.outputs.release-url }}
```

Run it in a job of its own with `continue-on-error: true`. It checks out the whole history into the
workspace, and GitHub concludes a run as failed when any job fails, which the release dashboard would
show as a failed deploy. With the setting the job still shows as failed, and the run passes.

## Inputs

| Input | Required | Default | What it is |
|---|---|---|---|
| `access-key` | yes | | The Linear release pipeline's access key, from a secret. A personal API key does not work. |
| `version` | yes | | The version released, which is also its tag, such as `1.2.0`. |
| `name` | no | the version | The release name Linear shows, such as `My Plugin 1.2.0`. |
| `linear-version` | no | the version | The release's version in Linear, unique within the pipeline. See [Several plugins in one pipeline](#several-plugins-in-one-pipeline). |
| `release-url` | no | | The GitHub release page, linked from the Linear release. |

## Outputs

| Output | What it is |
|---|---|
| `base-ref` | The previous release tag the scan started from. |
| `linear-release-url` | The page of the release in Linear. |

The step also adds the Linear release and the range it read to the job summary.

## Setup

1. In Linear, open Settings, then Releases, and create a pipeline of type **continuous**.
2. Generate the pipeline's access key and save it as a secret. A personal API key does not work.

## Several plugins in one pipeline

A pipeline's versions have to be unique. To record a family of plugins in one pipeline with one key,
give each its own `linear-version`, such as `my-addon@1.2.0`, and keep `name` readable. The scan range
is always the plugin's own previous tag, never the pipeline's last release, so plugins sharing a
pipeline never pick up each other's issues.

## The range

The range starts at the newest tag before the release commit's first parent, so a hotfix cut from a
tag holds only its own changes. Pre-release tags such as `2.20.0-rc.1` are skipped, so the range of
`2.20.0` starts at `2.19.8` and holds every issue since that release. A version with no earlier tag
fails the step: there is no range to read.

Inside this repository, call it as `uses: $/.github/actions/linear-release`.
