# release-announce

Posts a release to Slack: a title line, the version's changelog entry from `readme.txt` in a code
block, and a link to the GitHub release. The pull requests stay on the release page behind the link,
since Slack shows GitHub's markdown as raw text.

Run it after [release-publish](../release-publish/), with its `release-url`:

```yaml
- uses: stellarwp/plugin-toolbox/.github/actions/release-publish@v1
  id: release
  with:
    version: ${{ inputs.version }}
    target: ${{ steps.merge.outputs.base-sha }}

- uses: stellarwp/plugin-toolbox/.github/actions/release-announce@v1
  if: steps.release.outputs.published == 'true'
  with:
    webhook: ${{ secrets.SLACK_RELEASE_WEBHOOK }}
    version: ${{ inputs.version }}
    release-url: ${{ steps.release.outputs.release-url }}
    emoji: ':my-plugin:'
```

The condition posts only when this run published the release, so a rerun after a late failure does
not announce it twice. For a workflow that runs on a published `release` event, pass
`github.event.release.tag_name` and `github.event.release.html_url` instead.

The message reads:

````
:my-plugin: *my-plugin 4.17.0 has just been released! 🎉*
```
* Fix - Resolved an issue where …
```
<https://github.com/…/releases/tag/4.17.0|View the release and its pull requests>
````

## The changelog entry

Entries headed `= [4.17.0] 2026-12-10 =` and `= 4.17.0: December 10th, 2026 =` are both read. The
entry runs to the next header, another version or a section such as `== Upgrade Notice ==`. When the
file has a `== Changelog ==` section, only that section is searched. Point `changelog-file` at a
`changelog.txt` when the readme keeps only the latest entries.

Other header forms are not read: `### [4.17.0] date` from the changelogger's `stellarwp-changelog`
strategy, or `## [4.17.0] - date` in a keepachangelog `changelog.md`. For those, pass the entry in
with `entry`. The changelogger's action returns it as its `changelog` output with
`command: get-changelog-contents`, in the strategy of the file, custom strategies included. No file
is read then.

A version with no entry still posts the title and the link, with a warning in the run.

## When the post fails

A post Slack refuses, one the network drops, or one Slack does not answer within 30 seconds is a
warning and sets `posted` to `false`. So is an input that is wrong: no webhook, no name, a version
that is not three or four numeric parts, or a working directory that is not one. The step does not
fail: by then the release is out, and a deploy marked failed over a Slack message sends someone
looking for a problem that is not there. A rerun would not help either, since it finds the release
published and skips the step.

Either way the job summary gets one item that says whether the release was announced.

## Inputs

| Input | Required | Default | What it is |
|---|---|---|---|
| `webhook` | yes | | The Slack incoming webhook, from a secret. Anyone with the URL can post to its channel. |
| `version` | yes | | The version released: three or four numeric parts. A leading `v` is dropped. |
| `release-url` | yes | | The GitHub release page: release-publish's `release-url` output, or `github.event.release.html_url`. |
| `name` | no | the repository name | The name the title shows, before the version. |
| `emoji` | no | | An emoji code to lead the title with, such as `:my-plugin:`. |
| `entry` | no | | The changelog entry itself. When set, no file is read. See [The changelog entry](#the-changelog-entry). |
| `changelog-file` | no | `readme.txt` | The file the entry is read from, relative to the checkout. |
| `working-directory` | no | the workspace | Where the repository is checked out. |

## Outputs

| Output | What it is |
|---|---|
| `posted` | `true` when Slack accepted the message, `false` when the post failed or an input was wrong. |

Inside this repository, call it as `uses: $/.github/actions/release-announce`.
