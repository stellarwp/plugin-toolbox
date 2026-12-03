# release-merge

Merges a release: the release branch into the base branch, then the base branch back into develop,
through the GitHub API. The two merges are written together or not at all: a conflict in either one
leaves both branches as they were. **The base branch is `main`, or `master` where that is the
repository's name for it**, set with `base-branch`:

```yaml
- uses: stellarwp/plugin-toolbox/.github/actions/release-merge@v1
  id: merge
  with:
    branch: ${{ inputs.branch }}
    version: ${{ inputs.version }}

# The merged commit, to build the release from:
- uses: actions/checkout@v6
  with:
    ref: ${{ steps.merge.outputs.base-sha }}

# Build the plugin here, then publish the release at the merged commit:
- uses: stellarwp/plugin-toolbox/.github/actions/release-publish@v1
  with:
    version: ${{ inputs.version }}
    target: ${{ steps.merge.outputs.base-sha }}
```

Publishing the GitHub release is [release-publish](../release-publish/README.md)'s, run after this
action and after the caller's build, at the commit this action leaves on the base branch
(`base-sha`), so the release can carry the build and is published only once it exists. GiveWP's
deploy workflow is that chain: release-merge, the build, the wordpress.org deploy, then
release-publish with the zip attached.

It is the part of a deploy that is the same for every plugin repository, on a base branch plus
`develop` model or on a base branch alone (`develop-branch: ''` skips the merge back). Building the
plugin, uploading it anywhere and announcing it are the caller's steps, after the action, on a
checkout of `base-sha`.
[`templates/workflows/release.yml`](../../../templates/workflows/release.yml) is the complete deploy
workflow, this action, the checkout, the build, then release-publish, ready to copy into a plugin
repository.

## What it does

In this order, stopping at the first failure:

1. Checks the inputs, and the version against the repository's tags. See
   [Versions it refuses](#versions-it-refuses).
2. Checks that the release branch, the base branch and develop exist, then that every version file
   the branch's `.puprc` lists holds the version and, when the version is already tagged, that the
   tag contains the branch: a retry of this release goes on, a tag made from another commit is
   refused.
3. Makes the merge of the release branch into the base branch, a merge commit `Merge release/… into
   main` (or `into master`), on a temporary branch: the base is not written yet. When the base
   already holds the branch, a retry, nothing is merged: the commit to build is then the one the
   tag points at when the version is already published, and otherwise the base's tip. That tip has
   to be the commit that merged the branch, or the branch's own tip when the base was
   fast-forwarded to it. A base that has moved on since, by any commit, is refused.
   See [Versions it refuses](#versions-it-refuses).
4. Makes the merge of that **merged commit** into develop, a merge commit `Merge main back into
   develop (release/…)`, on a second temporary branch. The base branch rather than the release
   branch, so develop descends from the base and consecutive releases bring one version bump each
   instead of divergent copies of the same generated lines. Skipped when `develop-branch` is empty,
   for a repository that has no develop branch.
5. Moves the base and develop to their merge commits in one update, then deletes the temporary
   branches. See [Both merges or neither](#both-merges-or-neither).

The merge commit on the base branch is the `base-sha` output: what the caller checks out and builds
from, and what release-publish tags. GitHub makes both merge commits under the identity of `token`,
`github-actions[bot]` for the default token, and signs them. The API never fast-forwards, so each
release is one merge commit in the history.

## Both merges or neither

The merge endpoint has no dry run: it writes the merge commit to the branch it is given. Asked for
the base and then for develop, a conflict on develop would leave the release on the base with no
tag and no build, and a hotfix branch cut from the base in that window would ship it.

So each merge is made on a temporary branch, created at the tip the action read:
`release-merge/<run id>-<attempt>/main` and `release-merge/<run id>-<attempt>/develop`. Only when
both merge commits exist do the branches move, with the GraphQL mutation
[`updateRefs`](https://docs.github.com/en/graphql/reference/git#mutation-updaterefs), which applies
every update or none. Each branch moves from the tip its merge was made on to the merge commit, a
fast-forward. A branch that received a commit in the meantime is no longer at that tip: GitHub
refuses the update, neither branch moves, and the step fails with a message to run it again.

The merge endpoint takes the temporary branch by name. A commit that someone else pushes to that
branch before the merge would end up under the merge commit, and the update would carry it to the
base. So the step checks that each merge commit was made on the tip the action read: its first
parent is that tip. When it is not, the step fails before it moves a branch, with a message to run
it again. The step fails the same way when GitHub answers that the temporary branch already holds
what is merged: the action only asks for a merge that the tip does not hold, so that answer means
the temporary branch moved.

GitHub's answer to an update it does not make gives no reason for a branch that moved, so the step
reads the two branches again before it fails, and the message says what it found:

- A branch received a commit before the update, and neither holds its merge commit. The message
  names the branch. Run the step again.
- Both branches are where they were. A rule or the token refused the update, and GitHub's answer
  names it, such as a base branch that only takes pull requests. Change that first.
- Both branches hold their merge commits, at their tip or under a commit that reached them since.
  The request failed after GitHub applied it: the step warns and goes on.
- One of them could not be read or compared with its merge commit, or holds it while the other
  does not. The message says what each one holds, to check by hand.

The temporary branches are deleted when the step ends, whatever it did. One that could not be deleted
is a warning in the log; a run cancelled in the few seconds they exist can leave them too. Nothing
reads them, and they can be deleted by hand. A repository with a branch named `release-merge` cannot
hold them, since git keeps no branch under the name of another: the step fails before any merge.

The action reads and writes no checkout: it needs none before it, and leaves whatever checkout the
job has as it was. Check out `base-sha` after it for the steps that build the release.

## Running it again

Every step is safe to run again after a late failure, which is what a retry from a release tool
does:

- A branch that already holds the other has nothing to merge. The action asks GitHub that before it
  makes the temporary branch, so a run that finds both branches that way writes nothing: no temporary
  branch, no merge, no update. What the caller then builds and publishes is the commit the tag
  points at, or the base's tip when there is no tag yet. That tip has to be the commit that merged
  the branch, or the branch's own tip; see [Versions it refuses](#versions-it-refuses).
- A version already published counts as a retry only when its tag contains the release branch,
  that is, when it was published from this branch. See [Versions it refuses](#versions-it-refuses).
  release-publish then skips the release.
- A conflict resolved by hand, then pushed, is not found again. The base and develop then hold the
  release, and the next run goes on from there. See
  [When a merge conflicts](#when-a-merge-conflicts).
- A release that is on the base and not on develop, which a deploy stopped by a conflict left
  before the two merges were written together, gets the merge it lacks: only develop moves.

So a run that failed in a later step of the caller is rerun as it is; nothing has to be undone
first.

## When a merge conflicts

GitHub refuses the merge and the step fails with the branch named. Neither the base nor develop is
written, whichever merge conflicted: a conflict merging the base into develop does not leave the
release on the base.

To resolve it, merge the release by hand, in the order of a release that is merged by hand:

1. Merge the release branch into the base.
2. Merge the base into develop.
3. Resolve the conflict where it shows, and push both branches.
4. If GitHub deleted the release branch after the push, restore it on its pull request.
5. Run the step again.

The next run finds the release on both branches and merges nothing. It goes on with the release,
and the caller builds and publishes the commit that the merge by hand left on the base. The steps
are the same for a conflict on the base and for a conflict on develop. They are also the same for a
hotfix cut from the base and for a release cut from develop. The API does not say which files
conflict; the merge done by hand shows them.

The merge into the base can be a merge commit or a fast-forward. A fast-forward is what git does
when the release branch already contains the base: a hotfix cut from the base, or a release cut
from a develop that the base was merged back into. A squash or a rebase does not put the commits
of the release branch on the base, so the next run would merge the branch again.

If step 2 merged the release branch into develop, not the base, the next run merges the base into
develop itself.

Step 4 is for a repository that has "Automatically delete head branches" on. The push marks the
pull request of the release branch as merged, and GitHub then deletes the branch. A run that is
started on the release branch, as a deploy from the release dashboard is, has no branch to start
on. Click **Restore branch** on the pull request
([GitHub docs](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-branches-in-your-repository/deleting-and-restoring-branches-in-a-pull-request)):
the branch comes back at its last commit.

Between the push and the next run, the base holds the release with no tag and no build. Run the
step again right after the push.

The log carries this line, on one line:

```
MERGE_CONFLICT: merging main into develop conflicted. Merge release/M26.test into main by hand,
then main into develop, resolve the conflict and push both branches. If GitHub then deletes
release/M26.test, because its pull request is marked as merged, restore the branch on the pull
request. Then run this step again: it finds the merges done and goes on with the release. Nothing
was merged: main and develop are as they were.
```

and the `conflict` output names the branch. The [release
dashboard](https://github.com/stellarwp/nexcess-one) classifies the run from that line: it reads the
marker `MERGE_CONFLICT` at the start of an output line of the job log, every line of which the
runner prefixes with a timestamp. The marker is printed from the script, not written in the
workflow, so it is not in the step's echoed inputs and only appears when a merge did conflict.

A failure that is not a conflict has no marker and writes neither branch: a branch that received a
commit while the merges were being made, an update a rule refuses, or a merge GitHub refuses for any
other reason. The message says which, and whether running the step again is enough; see
[Both merges or neither](#both-merges-or-neither).

## Versions it refuses

- **Anything but three or four numeric parts**, such as `4.17.0` or `4.17.0.1`. A pre-release such
  as `4.17.0-beta.1` and a leading `v` are refused: the version becomes the tag and the title of the
  published release, and a beta or an RC is not released this way. The release dashboard validates
  versions with the same rule, so a version it dispatches has passed it already; release-prep
  does under the stellarwp changelog versioning.
- **A version the branch does not hold.** The release branch's `.puprc` lists the files that carry the
  version under `paths.versions`, with the regex that finds it in each, the same entries release-prep
  bumps. The action reads every one of them on the branch and refuses when any holds a different
  version, naming the file: the version becomes the tag, so it has to be the one the branch was
  prepared with. A branch without a `.puprc`, or with a file where the regex finds nothing, is
  refused too, since the version it holds cannot be read.
- **An empty version.** A tool that dispatches the workflow for a release with no version set sends
  an empty one. When the workflow declares `version` as required, GitHub refuses the dispatch
  itself; when it is optional, the action fails the run before merging.
- **A version whose tag exists without a published release.** release-publish would release
  whatever commit the tag points at. Delete the tag or release another version.
- **A version already released from another commit.** When the tag exists with a published release
  and does not contain the release branch, the version went out before this branch, and the branch
  was never bumped past it: a branch cut from `main` right after a release still carries that
  release's version. Merging it would put a second set of changes under a version that is already
  out, so the action refuses, with the branches untouched. Give the release a new version and
  prepare the branch again. A tag that does contain the branch is a retry of this release, and the
  action goes on.
- **An unpublished retry after the base has moved on.** When the base already holds the release
  branch, nothing is merged, and what the caller builds and publishes is `base-sha`. A publish that
  failed after the deploy, then another release or a commit pushed straight to the base, then a
  retry of this one would build those changes and publish them under this version: a deploy skips
  the tag it finds on wordpress.org and zips the current trunk, and release-publish tags whatever
  commit it is given. So when the version has no tag yet, the base's tip has to be one of two
  commits: the commit that merged the branch (the merge commit whose second parent is the branch's
  tip), or the branch's own tip, when the base was fast-forwarded to it. A tip that is any other
  commit, bump or not, is refused. Finish this release by hand at the commit that merged the
  branch into the base, or release another version. A version already published is not refused
  (the `already-published` output says so, for the caller's own steps):
  its retry builds the commit the tag points at, what was published, and deploy and publish skip
  what they find.

The branches are checked too: each has to exist in the repository, the base and develop have to be
two different branches (when there is a develop), and the release branch cannot be either of them.

The release branch's tip is read once, and that commit is what the version files are read at, what
a published tag is compared against, and what is merged into the base. A commit pushed to the branch
after the check is not merged by that run; run the step again for it. The branch name appears in
the merge message and in the messages, not in what the API is asked.

The tip is read when the step runs, which in a deploy that waits for an approval is later than the
run started. Pass `head`, the commit the run was started on (`github.sha` in a `workflow_dispatch`
run), and a branch whose tip is another commit is refused before anything is merged: the commit
that was built and reviewed is no longer the tip, so the deploy is started again. The template does
this; without `head`, the tip at that moment is what merges.

## Inputs

| Input | Required | Default | What it is |
|---|---|---|---|
| `branch` | yes | | The release branch to merge, e.g. `release/M26.jigglypuff`. A branch name. |
| `head` | no | | The commit the release branch has to be at, as a full hash: `github.sha`, the commit the run was started on. Empty checks nothing. See [Versions it refuses](#versions-it-refuses). |
| `version` | yes | | The version being released: three or four numeric parts. |
| `base-branch` | no | `main` | The branch the release is merged into: `main`, or `master` where that is the repository's name for it. |
| `develop-branch` | no | `develop` | The branch the base is merged back into. Empty for a repository without one: only the first merge is made. Write `develop-branch: ''` in the caller itself; a `workflow_dispatch` input left empty takes its default, so the empty value cannot be passed through one. |
| `token` | no | `github.token` | The token for the merges, the temporary branches and the reads. Needs `contents: write`. See [The token](#the-token). |

## Outputs

| Output | What it is |
|---|---|
| `version` | The version released. |
| `branch` | The release branch merged. |
| `base-sha` | The commit on the base branch that holds the release: the merge commit, or the base's tip on a retry that found the merge done. The commit to check out and build from; pass it to release-publish as `target`. |
| `conflict` | The branch a merge conflicted on, or empty. A conflict on either branch leaves both as they were. It fails the step, so read it with `continue-on-error` or in a later `if: failure()` step. |
| `already-published` | `yes` when the version's GitHub release already existed when the step started (a retry of a published release), `no` otherwise. release-publish skips a published version by itself; read this to skip the steps of your own that write somewhere a retry of an older version must not touch, such as a zip copied to a site or a version written there: `if: steps.merge.outputs.already-published == 'no'`, or `if: steps.merge.outcome == 'success' && steps.merge.outputs.already-published == 'no'` when the merge step runs under `continue-on-error`. Compare with `no`, not with `yes`: `already-published` is among the outputs written last, so a step that failed before them leaves it empty; the `outcome` check covers a failure after them, in the runner's own wrap-up of the step. `conflict` is the one output a failure sets. It says nothing about whether those steps ran: keep them before release-publish, so the release is published only once they are done, and make each one safe to repeat for the same version (the same zip copied again, the same version written again), since a retry after a failed publish runs them again with `no`. |

## One deploy at a time

Two releases prepared with the same version, deployed at the same time, would merge side by side:
the second's changes would land on the base under a version the first had just published, and its
publish would be skipped as already done. The action cannot stop that on its own, since both runs
start before either has a tag to find. The caller does, with a `concurrency` group shared by every
deploy of the repository:

```yaml
concurrency:
  group: ${{ github.workflow }}
  cancel-in-progress: false
```

The second run then waits for the first, finds the version tagged from another branch, and is
refused before merging. A repository that also deploys from another workflow gives it the same
group. GitHub keeps one run waiting per group: a third deploy started while one is already waiting
cancels the waiting one, which is started again. (`queue: max` would keep every waiting run, but
actionlint 1.7 does not know the key and the plugin repositories lint their workflows with it.)

## The token

The job needs `contents: write`, and the token is used for the two merges, the temporary branches
they are made on, the update that moves the base and develop, and the branch, tag, release and file
reads. It only ever reaches github-script's client: it is never handed to git, never on a command
line and never in the log. The caller's checkout, when there is one, can use
`persist-credentials: false`.

The default `github.token` is enough when the repository's rules allow what the action does: a
fast-forward of the base branch and of develop to a merge commit, and branches created and deleted
under `release-merge/`. The merges are made through the API, not opened as pull requests, so a base
branch that only accepts pull requests refuses the update, with any token that is not on the rule's
bypass list, and so does a rule that restricts who creates branches, for the temporary ones; a rule
that requires signed commits is satisfied, since GitHub signs the merge commits it makes. GiveWP's
rules are the reference shape: the branches are protected from deletion and non-fast-forward pushes,
and `github.token` writes the merges. It also writes a release that changes files under
`.github/workflows/`: the temporary branches and the update take them. What `github.token` writes
starts no workflow run. Another token does, so a workflow that runs on every pushed branch would
run on the temporary branches for the seconds they exist; leave `release-merge/**` out of its
branches then. The human gate is not the token: the caller puts the job in an environment with
required reviewers, and the release branch reached this step after its review and QA approval. A
repository whose rules still need another actor should pass a GitHub App installation token minted
in the run rather than a personal access token. What the token needs for the tag is in
[release-publish → The token](../release-publish/README.md#the-token).

## How it runs

One [actions/github-script](https://github.com/actions/github-script) step runs
[`release-merge.js`](./release-merge.js): the checks, the merges and the update that moves the two
branches, all through github-script's Octokit. The inputs reach the script through environment
variables, never interpolated into it, so a crafted value is data rather than part of the program.

The tests, `node --test` from the repository root, run the action against a recorded client and
assert the requests it sends and the ones it does not; no git and no network.
