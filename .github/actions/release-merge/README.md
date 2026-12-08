# release-merge

Merges a release: the release branch into the base branch, then the base branch back into develop,
through the GitHub API. Both branches get their merge, or neither does. If either merge conflicts,
the base and develop stay as they were. **The base branch is `main`, or `master` where that is the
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
3. Merges the release branch into the base branch with the commit message
   `Merge release/… into main` (or `into master`). The merge is made on a temporary branch, so the
   base branch itself does not change yet.

   If the base already contains the release branch, the run is a retry and nothing is merged.
   `base-sha` is then:

   - the commit the tag points at, when the version is already published;
   - otherwise the base's current tip. That tip has to be the commit that merged the release
     branch, or the release branch's own tip when the base was fast-forwarded to it. If the base
     has any other commit on top, the step fails. See [Versions it refuses](#versions-it-refuses).
4. Merges the commit from step 3 into develop with the commit message
   `Merge main back into develop (release/…)`. This merge is made on a second temporary branch.
   Develop gets the base branch rather than the release branch so that develop always contains
   the base. Each release then adds its version bump to develop once instead of leaving the two
   branches with separate copies of the same generated lines. A repository without a develop
   branch leaves `develop-branch` empty, and this step is skipped.
5. Moves the base and develop to their merge commits in a single update, so GitHub moves both
   branches or neither. Then deletes the temporary branches. See
   [Both merges or neither](#both-merges-or-neither).

The merge commit on the base branch is the `base-sha` output: what the caller checks out and builds
from, and what release-publish tags. GitHub makes both merge commits under the identity of `token`,
`github-actions[bot]` for the default token, and signs them. The API never fast-forwards, so each
release is one merge commit in the history.

## Both merges or neither

The merge endpoint has no dry run. It writes the merge commit straight to the branch it is given.
If the action merged into the base and then into develop, a conflict on develop would leave the
release on the base with no tag and no build. A hotfix branch cut from the base before the
conflict was resolved would ship the release.

To prevent that, the action makes each merge on a temporary branch. Each temporary branch starts
at the tip that the action read for the base or for develop:

- `release-merge/<run id>-<attempt>/main`
- `release-merge/<run id>-<attempt>/develop`

The base and develop do not move until both merge commits exist. Then one GraphQL
[`updateRefs`](https://docs.github.com/en/graphql/reference/git#mutation-updaterefs) mutation
moves both branches, and GitHub applies every update in it or none of them. Each branch moves
from the tip the action read to its merge commit, which is a fast-forward. If either branch
received a commit after the action read it, GitHub refuses the update and neither branch moves.
The step then fails with a message to run it again.

The merge endpoint takes the temporary branch by name, so someone else could push a commit to the
temporary branch before the merge. That commit would end up in the merge commit, and the update
would carry it to the base. The step fails before it moves either branch in two cases:

- The first parent of the merge commit is not the tip that the action read.
- GitHub answers that the temporary branch already has what is being merged. The action only asks
  for a merge when the tip does not have it, so this answer means the temporary branch received a
  commit.

In both cases the message says to run the step again.

When the update fails, GitHub's error does not say whether a branch moved. Before the step fails,
it reads both branches again and reports what it finds:

- A branch received a commit before the update, and neither branch has its merge commit. The
  message names that branch. Run the step again.
- Both branches are where the action read them. A rule or the token refused the update, and the
  message includes GitHub's answer, such as a base branch that only accepts pull requests. Change
  the rule or the token before running the step again.
- Both branches have their merge commits, as their tip or under a newer commit. GitHub applied
  the update and the request failed after that. The step logs a warning and goes on.
- A branch could not be read or compared with its merge commit, or one branch has its merge
  commit and the other does not. The message says what each branch has. Check both branches by
  hand before running the step again.

The temporary branches are deleted when the step ends, whether it passed or failed. If one cannot
be deleted, the step logs a warning. A run that is cancelled during the few seconds they exist can
also leave them behind. Nothing reads them, so they can be deleted by hand.

A repository that has a branch named `release-merge` cannot have the temporary branches, because
git cannot store a branch named `release-merge/...` next to a branch named `release-merge`. In
that case the step fails before it makes any merge.

The action reads and writes no checkout: it needs none before it, and leaves whatever checkout the
job has as it was. Check out `base-sha` after it for the steps that build the release.

## Running it again

Every step is safe to run again after a late failure, which is what a retry from a release tool
does:

- A branch that already contains what would be merged into it has nothing to merge. The action
  checks this before it creates a temporary branch. A run that finds both branches in that state
  writes nothing. It creates no temporary branch, makes no merge and sends no update. The caller
  then builds and publishes the commit the tag points at. When there is no tag yet, it builds the
  base's tip, which has to be the commit that merged the release branch or the release branch's
  own tip. See [Versions it refuses](#versions-it-refuses).
- A version already published counts as a retry only when its tag contains the release branch,
  that is, when it was published from this branch. See [Versions it refuses](#versions-it-refuses).
  release-publish then skips the release.
- After a conflict is resolved by hand and both branches are pushed, the base and develop have the
  release. The next run finds nothing to merge and goes on with the release. See
  [When a merge conflicts](#when-a-merge-conflicts).
- If the base has the release and develop does not, the next run merges the base into develop and
  moves only develop.

A run that failed in a later step of the caller can be run again as it is. Nothing has to be
undone first.

## When a merge conflicts

GitHub refuses the merge, and the step fails and names the branch that conflicted. Neither the base
nor develop changes, whichever merge conflicted. A conflict in the merge into develop does not
leave the release on the base.

To resolve the conflict, merge the release by hand in this order:

1. Merge the release branch into the base.
2. Merge the base into develop.
3. Resolve the conflict in whichever merge it appears, and push both branches.
4. If GitHub deleted the release branch after the push, restore it on its pull request.
5. Run the step again.

The next run finds the release on both branches and merges nothing. It goes on with the release,
and the caller builds and publishes the commit that the merge by hand left on the base. These steps
are the same whether the conflict is on the base or on develop, and whether the release is a hotfix
cut from the base or a release cut from develop. The API does not say which files conflict. The
merge by hand shows them.

The merge into the base can be a merge commit or a fast-forward. Git fast-forwards when the release
branch already contains the base. That happens with a hotfix cut from the base, and with a release
cut from develop after the base was merged back into develop. A squash merge or a rebase does not
put the release branch's commits on the base, so the next run would merge the release branch
again.

If step 2 merged the release branch into develop instead of the base, the next run merges the base
into develop.

Step 4 applies to a repository that has "Automatically delete head branches" turned on. The push
marks the release branch's pull request as merged, and GitHub then deletes the branch. A deploy
from the release dashboard runs on the release branch, so it cannot start until the branch is back.
Click **Restore branch** on the pull request
([GitHub docs](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-branches-in-your-repository/deleting-and-restoring-branches-in-a-pull-request))
to bring the branch back at its last commit.

Until the next run, the base has the release with no tag and no build. Run the step again right
after the push.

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

A failure that is not a conflict prints no marker and changes neither branch. That includes a
branch that received a commit while the merges were being made, an update that a rule refuses, and
a merge that GitHub refuses for any other reason. The message says which one happened and whether
running the step again is enough. See [Both merges or neither](#both-merges-or-neither).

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
  commit it is given. So when the version has no tag yet, the base's tip has to be the commit that
  merged the branch (a merge commit whose second parent is the branch's tip) or the branch's own
  tip when the base was fast-forwarded to it. Any other tip is refused, whether it is a version
  bump or not. Finish this release by hand at the commit that merged the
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

The default `github.token` is enough when the repository's rules let it fast-forward the base
branch and develop to a merge commit, and create and delete branches under `release-merge/`.

- The merges are made through the API, not opened as pull requests. A base branch that only
  accepts pull requests refuses the update, unless the token is on the rule's bypass list. A rule
  that restricts who creates branches refuses the temporary branches in the same way.
- A rule that requires signed commits is satisfied, because GitHub signs the merge commits it
  makes.
- GiveWP's rules are the model. The branches cannot be deleted or force-pushed, and
  `github.token` writes the merges.
- `github.token` can also write a release that changes files under `.github/workflows/`, to the
  temporary branches and in the update.
- A push made with `github.token` starts no workflow run. A push made with another token does, so
  a workflow that runs on every pushed branch would also run on the temporary branches for the
  few seconds they exist. Leave `release-merge/**` out of that workflow's `branches`.

The token is not the approval step. The caller puts the job in an environment with required
reviewers, and the release branch reaches this step after its review and QA approval. A
repository whose rules need another actor should pass a GitHub App installation token created in
the run, not a personal access token. What the token needs for the tag is in
[release-publish → The token](../release-publish/README.md#the-token).

## How it runs

One [actions/github-script](https://github.com/actions/github-script) step runs
[`release-merge.js`](./release-merge.js): the checks, the merges and the update that moves the two
branches, all through github-script's Octokit. The inputs reach the script through environment
variables, never interpolated into it, so a crafted value is data rather than part of the program.

The tests, `node --test` from the repository root, run the action against a recorded client and
assert the requests it sends and the ones it does not; no git and no network.
