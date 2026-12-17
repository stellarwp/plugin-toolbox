# release-merge

Merges a release through the GitHub API: the release branch into the base branch, then the base
branch back into develop. The action first makes both merges on temporary branches. If either of
these merges conflicts, the base and develop stay as they were.

For a release with no pull request, the base and develop both get their merge in one run, or
neither does.

When the release branch has an open pull request into the base branch, the action merges that
pull request. GitHub then applies the rules of the base branch to the pull request. So a base
branch that only accepts pull requests receives the release too. See
[A release with a pull request](#a-release-with-a-pull-request).

After the merge of the pull request, the merge into develop can still conflict. The base then has
the release, and develop does not. See
[A conflict when the release has a pull request](#a-conflict-when-the-release-has-a-pull-request).

**The base branch is `main` by default.** Set `base-branch: master` where that is the
repository's name for it.

A deploy workflow uses the action like this:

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

The caller is the workflow that uses this action. The action leaves the release on the base branch,
at the commit in the `base-sha` output. The caller checks out that commit and builds the plugin
from it.

[release-publish](../release-publish/README.md) publishes the GitHub release, after this action
and after the caller's build. It tags `base-sha`, so the release is published only after the build
exists, and the build can be attached to it. GiveWP's deploy workflow has this order:
release-merge, the build, the wordpress.org deploy, then release-publish with the zip attached.

The action is the part of a deploy that is the same for every plugin repository. It works for a
repository with a base branch and a `develop` branch. It also works for a repository with a base
branch alone, where `develop-branch: ''` skips the merge of the base back into develop. Building
the plugin, uploading it and announcing the release are steps of the caller. They run after the
action, on a checkout of `base-sha`.

The example above is the minimum.
[`templates/workflows/release.yml`](../../../templates/workflows/release.yml) is the complete deploy
workflow, ready to copy into a plugin repository. It runs this action, the checkout, the build,
then release-publish. It also passes `head`, and sets the `concurrency` group and the permissions
that this README describes.

## What it does

The step that runs the action goes through five stages, in order, and stops at the first failure.

1. Checks the inputs. Then looks for a tag and a published release of the version. A tag without
   a published release is refused. See [Versions it refuses](#versions-it-refuses).
2. Checks that the release branch, the base branch and develop exist, and reads the tip of each
   one, once. Every later stage uses those three commits. If `head` is set, the release branch's
   tip has to be that commit.

   Then checks that every version file holds the version. The release branch's `.puprc` lists the
   version files. `.puprc` is the configuration file of [pup](https://github.com/stellarwp/pup).

   If the version is already published, its tag has to contain the release branch. A commit
   contains a branch when the commit is the branch's tip or descends from it. The run is then a
   retry of this release, and the action goes on. If the tag does not contain the release branch,
   the version was published from another commit, and the action refuses it.
3. Merges the release branch into the base branch, with the commit message
   `Merge release/… into main` (or `into master`). The merge goes through GitHub's merge endpoint,
   `POST /repos/{owner}/{repo}/merges`. The action makes the merge on a temporary branch, so the
   base branch does not change yet. Then it checks the version files in the merge commit too. See
   [Versions it refuses](#versions-it-refuses).

   If the base already contains the release branch, nothing is merged into the base. The run is
   a retry, and `base-sha` is one of these commits:

   - The commit that the tag points at, when the version is already published.
   - The base's tip, when the version is not published and the tip is the commit that merged the
     release branch. That commit is a merge commit whose second parent is the release branch's tip.
   - The base's tip, when the version is not published and the tip is the release branch's own
     tip. A fast-forward by hand leaves that tip on the base.
   - The merge commit of the release's pull request, when the version is not published and the
     base received other commits after the pull request was merged. The action checks that this
     commit merged the release branch and that the base contains it. See
     [Running it again](#running-it-again).

   In any other case, the action fails. The action also checks the version files in `base-sha`,
   unless the version is published or `base-sha` is the release branch's tip. See
   [Versions it refuses](#versions-it-refuses).
4. Merges `base-sha` into develop, with the commit message
   `Merge main back into develop (release/…)`. The action makes this merge on a second temporary
   branch.

   The action merges the base into develop, not the release branch, so that develop always
   contains the base. The next release branch, cut from develop, then contains the base too.

   For a repository without a develop branch, the caller leaves `develop-branch` empty, and the
   action skips this stage.
5. Moves the base and develop to their merge commits, in one update. The update is a GraphQL
   [`updateRefs`](https://docs.github.com/en/graphql/reference/git#mutation-updaterefs) mutation,
   and GitHub applies it to both branches or to neither. Then the action deletes the temporary
   branches. See [Both merges or neither](#both-merges-or-neither).

When the action merges, the `base-sha` output is the merge commit on the base branch. On a retry,
`base-sha` is the commit that stage 3 names. The caller checks out `base-sha` and builds from it,
and release-publish tags it.

GitHub makes both merge commits under the identity of `token`, and signs them. That identity is
`github-actions[bot]` for the default token. The merge endpoint always writes a merge commit and
never fast-forwards. So each release that the action merges is one merge commit on the base.

Stages 3 to 5 are the stages of a release that has no pull request. The next section has the
stages of a release that has one.

## A release with a pull request

Some repositories accept changes to the base branch only through a pull request. In such a
repository, GitHub refuses the update of stage 5, because that update moves the base with no pull
request.

So after stage 2, if the base does not contain the release branch yet, the action looks for the
pull request of the release. That pull request is open, comes from the release branch of this
repository and targets the base.

- If the release has that pull request, the action merges the pull request. The action does this
  also in a repository where the base has no rule.
- If the release has no pull request, the action reads the rulesets that apply to the base, with
  `GET /repos/{owner}/{repo}/rules/branches/{branch}`. When a ruleset requires a pull request,
  the step fails before it creates a temporary branch, and the message says to open the pull
  request. When no ruleset requires one, the action goes on with stages 3 to 5.

Whether the release has a pull request decides how the action merges the release. A run that a
person starts by hand merges the release the same way as a run that the release dashboard starts.

With a pull request, the action does the following in place of stages 3 to 5:

1. **The trial merges.** The action makes both merges on temporary branches, as stages 3 and 4
   do. If either merge conflicts, the step fails before any branch changes, and the pull request
   stays open. See [When a merge conflicts](#when-a-merge-conflicts).
2. **The merge of the pull request.** The action sends
   `PUT /repos/{owner}/{repo}/pulls/{number}/merge`. The request asks for a merge commit, never a
   squash or a rebase. The request also carries the release branch's tip that the action read.
   GitHub refuses the merge if the release branch received a commit after that. `base-sha` is
   the merge commit that GitHub answers with.

   GitHub merges the pull request into the branch that the pull request targets at that moment,
   at the tip that this branch has at that moment. So the action reads the pull request and its
   merge commit again, and checks these things:

   - The pull request still targets the base.
   - The second parent of the merge commit is the release branch's tip that the action read.
   - The first parent of the merge commit is the base's tip that the action read, or a commit
     that descends from it.
   - The base still contains the merge commit.

   If a check fails, the step fails before it changes develop. The message says what GitHub
   merged and where.
3. **The merge into develop.** The action merges `base-sha` into develop on a third temporary
   branch, then moves develop to that merge commit. If this fails, the base has the release and
   develop does not. See [Both merges or neither](#both-merges-or-neither). For a repository
   without a develop branch, the action skips this merge.
4. The action deletes the temporary branches.

GitHub makes the merge commit of the pull request under the identity of `token`, as it does for
the other merges. The token needs no place on a bypass list, because the pull request itself
meets the rules of the base. A person approves the pull request where the base requires that.

### When GitHub refuses to merge the pull request

GitHub applies the rules of the base to the pull request. When GitHub refuses the merge, the step
fails, and the base and develop stay as they were. The message of the step depends on GitHub's
answer:

| GitHub's answer | The message of the step |
|---|---|
| An approving review is required. | Says to approve the pull request on GitHub, and links the pull request. |
| One required check has no result yet, or is failing. GitHub names the check. | Names the check, and says to run the step again once the check passes. |
| Several required checks have not passed. GitHub counts them and names none. | Says that required checks have not passed, and links the pull request, which lists them. |
| Anything else. | Gives GitHub's answer and links the pull request. |

Every one of these messages also includes GitHub's answer as GitHub sent it, because GitHub can
change its wording.

GitHub does not merge a pull request that is a draft, whether or not the base has rules. The
action refuses a draft before it creates a temporary branch. Before the deploy, mark the pull
request as ready for review or close it.

The repository has to allow merge commits, because the action asks for no other kind of merge.

The action merges the pull request directly, and cannot add it to a merge queue. A base whose rules
require a merge queue refuses that merge, and the step fails with GitHub's answer. For such a base,
add the pull request to the merge queue with merge commits as the merge method. Once the queue
merges the pull request, run the step again. The base then contains the release branch, and the
step goes on as [Running it again](#running-it-again) describes. A queue that squashes or rebases
leaves no merge commit of the release branch on the base. The step cannot go on from such a base.

### The `pr` input

Without `pr`, the action looks for the pull request by the release branch. That fits a run that
is started on the release branch.

A run can also be started on the base branch. Such a run cannot rely on the release branch,
because a repository can delete the release branch when the pull request is merged. So the run
passes the number of the pull request in `pr`.

With `pr`, the action reads that pull request and checks three things. If one of them is not
true, the step fails before it merges anything.

- The pull request targets `base-branch`.
- The pull request comes from a branch of this repository, not from a fork.
- That branch is the one in `branch`. `branch` stays required.

With `pr`, the action never reads the release branch by name. The action reads the version files
at the head commit of the pull request, and merges the pull request at that commit.

In a run that is started on the base branch, leave `head` empty. `github.sha` is then a commit of
the base, so the action would refuse the pull request. The merge is still made only at the commit
that the action read.

- If the pull request is open, the action goes on as the numbered list in
  [A release with a pull request](#a-release-with-a-pull-request) describes.
- If the pull request is already merged, the run is a retry. The action checks that the base
  contains the head commit of the pull request. Then the action follows the retry rules of
  stage 3 of [What it does](#what-it-does). The retry works after the repository deleted the
  release branch.
  - If someone merged the pull request with a squash or a rebase, the base does not contain the
    head commit, and the action refuses the retry.
  - For a version that is not published yet, the action reads the merge commit that the pull
    request records. When that commit merged the release branch, the base has to contain it, and
    `base-sha` is that commit. If the base does not contain it, the base was reset or rewritten
    after the merge. The action then refuses the retry, also when the base's tip merged the
    release branch again.
  - For a published version, `base-sha` is the commit that the tag points at, as for any retry.
- If the pull request was closed without a merge, the action refuses the pull request.

## Both merges or neither

The merge endpoint has no dry run. It writes the merge commit straight to the branch that it is
given.

Suppose the action gave the merge endpoint the base, and then develop. A conflict on develop
would leave the release on the base, with no tag and no build. A hotfix branch cut from the base
at that moment would include the release, and would publish it.

To prevent that, the action makes each merge on a temporary branch. Each temporary branch starts
at the tip that the action read in stage 2, for the base or for develop. For a base branch named
`main`, the two temporary branches are:

- `release-merge/<run id>-<attempt>/main`
- `release-merge/<run id>-<attempt>/develop`

The base and develop do not move until both merge commits exist. Then the update of stage 5 moves
both branches. Each branch moves from the tip that the action read to its merge commit. The merge
commit descends from that tip, so the move is a fast-forward and needs no force.

If the base or develop received a commit after the action read its tip, GitHub refuses the
update, and neither branch moves. The step fails with a message that says to run the step again.

The merge endpoint is given the temporary branch by name, not as a commit. If someone else pushes
a commit to the temporary branch before the merge, GitHub makes the merge on top of that commit.
The update would then move the base, or develop, to a merge commit that contains that commit.

The step checks for that after each merge. It fails before it moves the base or develop in these
two cases:

- The first parent of the merge commit is not the tip that the action read.
- GitHub answers that the temporary branch already contains the commit to merge. The action asks
  for a merge only after it has checked that the tip does not contain that commit. So this answer
  means that the temporary branch received a commit.

In both cases, the message says to run the step again.

When the update fails, GitHub's error does not always say why. So the step reads the base and
develop again, and its message says which of these cases it found:

- One branch received a commit before the update, and neither branch has moved. The message names
  the branch that received the commit. Run the step again.
- Both branches are where the action read them. GitHub refused the update, because of a branch
  rule or of the token's permissions, and the message includes GitHub's answer. If the answer
  says that the base branch only accepts pull requests, the message says to open the pull request
  of the release. For any other answer, change the rule or the token before you run the step
  again.
- Both branches contain their merge commits, as their tip or with newer commits on top. GitHub
  applied the update, and the request failed after that. The step logs a warning and passes.
- One branch could not be read, or could not be compared with its merge commit. The message says
  what the action found for each branch. Check both branches by hand before you run the step
  again.
- One branch contains its merge commit and the other does not. The update moves both branches or
  neither, so something else changed a branch. The message says what the action found for each
  branch. Check both branches by hand before you run the step again.

With no develop branch, the first four cases apply to the base alone.

With a pull request, the base and develop change in two writes, and GitHub cannot apply the two
writes together. First GitHub merges the pull request, which moves the base. Then the action
moves develop. What a failure leaves depends on when it happens:

- Before the merge of the pull request, the action tries both merges on temporary branches. A
  conflict there stops the run, and the base and develop stay as they were.
- If the move of develop fails after the pull request is merged, the base has the release and
  develop does not. The message of the step says so. The next run finds the release on the base
  and merges only into develop, even when the base received another commit first. See
  [Running it again](#running-it-again).

The merge of a pull request does not check that the base is still at the tip that the action
read. GitHub merges the pull request into the tip that the base has when the request arrives. If
the base received a commit after the action read it, `base-sha` contains that commit too.

The action deletes the temporary branches when the step ends, whether the step passed or failed.
If a temporary branch cannot be deleted, the step logs a warning. A run that is cancelled during
the few seconds that the temporary branches exist can also leave them behind. Nothing reads the
temporary branches, so they can be deleted by hand.

A repository cannot have the temporary branches if it also has a branch named `release-merge`.
Git cannot store a branch named `release-merge/...` next to a branch named `release-merge`. In
that repository, the step fails before it makes any merge.

The action works through the API and uses no checkout. The job needs no checkout before the
action, and a checkout that the job already has stays as it was. Check out `base-sha` after the
action, for the steps that build the release.

## Running it again

To run the step again, re-run the failed job on GitHub, or start the deploy again. Retry in the
[release dashboard](https://github.com/stellarwp/nexcess-one) starts the deploy again.

After a failure, in this step or in a later step of the caller, the action needs nothing undone:
no merge to revert and no branch to reset. When the error message names something to change,
change that first. Then run the step again. The next run handles these cases:

- The action skips a merge when the branch already contains the commit to merge. The action
  checks this before it creates a temporary branch. When the base and develop both contain their
  commit, the run writes nothing. It creates no temporary branch, makes no merge and sends no
  update. The caller then builds and publishes `base-sha`, the commit that stage 3 of
  [What it does](#what-it-does) names for a retry.
- A run for a version that is already published is a retry only when the version's tag contains
  the release branch. See [Versions it refuses](#versions-it-refuses). release-publish then finds
  the release published and does nothing.
- After a conflict is resolved by hand and both branches are pushed, the base contains the
  release branch and develop contains the base. The next run finds nothing to merge and passes,
  and the caller goes on to the build. See [When a merge conflicts](#when-a-merge-conflicts).
- If the base contains the release branch and develop does not contain the base, the next run
  merges the base into develop and moves only develop. A merge by hand that stopped after the
  base leaves this state. So does a run that merged the pull request and then failed to move
  develop.
- After the action or a person merged the pull request, the base contains the release branch.
  The next run without `pr` looks for no open pull request, and merges nothing into the base.
- Another pull request can reach the base after the release's pull request is merged and before
  the next run. The base's tip is then not the merge commit of the release's pull request. The
  next run reads that merge commit from the pull request:
  - With `pr`, from the pull request that `pr` names.
  - Without `pr`, from the merged pull request among the closed pull requests from the release
    branch into the base. That pull request has to come from a branch of this repository and be
    at the release branch's tip.
- The action uses the merge commit of the release's pull request when the second parent of that
  commit is the release branch's tip and the base contains it. `base-sha` is then that commit,
  and the action merges it into develop. If a check fails, or the token may not list the pull
  requests, the action fails. See [Versions it refuses](#versions-it-refuses).

A repository with "Automatically delete head branches" turned on deletes the release branch right
after the merge of the pull request. The rest of that run is not affected, because the action and
the caller use commits, not the name of the release branch. A new run cannot be started on the
release branch while the branch is gone. A re-run of the failed job fails in this step, because
the step reads the branch. Click **Restore branch** on the pull request first
([GitHub docs](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-branches-in-your-repository/deleting-and-restoring-branches-in-a-pull-request)).
A run that is started on the base branch and passes `pr` needs no restore.

## When a merge conflicts

GitHub refuses the merge. The step fails, and its message names the branch that could not receive
the merge: the base or develop. When the conflict is in the merges that the action tries first,
neither the base nor develop changes, whichever merge conflicted. The one exception is a conflict
on develop after the merge of a pull request. The base then has the release. See
[A conflict when the release has a pull request](#a-conflict-when-the-release-has-a-pull-request).

The rest of this section, down to the next heading, is for a release with no pull request. To
resolve the conflict, merge the release by hand, in this order:

1. Merge the release branch into the base. If this merge conflicts, resolve the conflict.
2. Merge the base into develop. If this merge conflicts, resolve the conflict.
3. Push both branches.
4. If GitHub deleted the release branch after the push, restore the release branch on its pull
   request.
5. Run the step again right after the push. Until that run, the base contains the release branch
   with no tag and no build.

The next run finds that the base contains the release branch and that develop contains the base,
and merges nothing. The caller then builds and publishes the base's tip, which is the commit that
the merge by hand left on the base.

The list is the same for a conflict on the base and for a conflict on develop. It is also the same
for a hotfix cut from the base and for a release cut from develop. The API does not say which
files conflict. The merge by hand shows them.

The merge by hand into the base can be a merge commit or a fast-forward. Git fast-forwards when
the release branch already contains the base. These two release branches contain the base:

- a hotfix branch cut from the base;
- a release branch cut from develop, when the base was merged back into develop before that.

Do not squash or rebase the release branch into the base. A squash or a rebase puts new commits
on the base, not the commits of the release branch. The base then does not contain the release
branch, and the next run merges the release branch again.

In item 2, merge the base into develop. If the release branch was merged into develop in place of
the base, nothing has to be redone: the next run merges the base into develop.

Item 4 is for a repository that has "Automatically delete head branches" turned on. The push of
item 3 marks the pull request of the release branch as merged, and GitHub then deletes the
release branch. A deploy from the release dashboard is started on the release branch, so the
deploy cannot start until the release branch is back.
Click **Restore branch** on the pull request
([GitHub docs](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-branches-in-your-repository/deleting-and-restoring-branches-in-a-pull-request))
to bring the release branch back at its last commit.

### A conflict when the release has a pull request

The base accepts the release only through the pull request, so the conflict is not resolved on
the base. The branch to change depends on the merge that conflicted:

- **The release branch into the base.** Merge the base into the release branch, resolve the
  conflict and push the release branch. The pull request then has no conflict. If the rules of
  the base drop an approval when a commit is pushed, approve the pull request again. Then start
  the deploy again, as a new run. A re-run of the failed job would still use the commit from
  before the push.
- **The base into develop.** The base did not change. The trial merge brings both the base and
  the release branch into develop, and the conflict can come from either one. So merge the base
  into develop by hand, then the release branch into develop. Resolve the conflict and push
  develop. Develop then has every line that the trial merge brings, so the next run's merge into
  develop has no conflict. Then run the step again.
- **The base into develop, after the pull request is merged.** This happens when the base
  received a commit between the trial merge and the merge of the pull request. The base then has
  the release, and the message of the step says so. Merge the base into develop by hand, resolve
  the conflict and push develop. Then run the step again.

The message of the step gives the instruction for the merge that conflicted.

### The message in the log

When a merge conflicts, the step prints this message to the log. It is one line, wrapped here:

```
MERGE_CONFLICT: merging main into develop conflicted. Merge release/M26.test into main by hand,
then main into develop, resolve the conflict and push both branches. If GitHub then deletes
release/M26.test, because its pull request is marked as merged, restore the branch on the pull
request. Then run this step again: it finds the merges done and goes on with the release. Nothing
was merged: main and develop are as they were.
```

The `conflict` output names the branch that could not receive the merge. In the example above,
that branch is `develop`.

The release dashboard uses that line to classify the run as a merge conflict. In the job log, the
runner puts a timestamp before every line. The dashboard looks for the marker `MERGE_CONFLICT`
right after that timestamp.

The action prints the marker, and the workflow file does not contain it. So the log has the
marker only when a merge conflicted, and never where the runner prints the step's inputs.

Every other failure prints no marker, and the action moves neither branch. The one exception is
a failure after the merge of a pull request, which leaves the release on the base. The message
says so. Examples of other failures:

- The action refused the version or a branch.
- A branch received a commit while the merges were being made.
- A branch rule refused the update.
- The base requires a pull request, and the release has none.
- GitHub refused to merge the pull request.
- GitHub refused a merge for a reason that is not a conflict.

The error message of the step says which one happened, and whether running the step again is
enough. See [Versions it refuses](#versions-it-refuses) and
[Both merges or neither](#both-merges-or-neither).

## Versions it refuses

- **Anything but three or four numbers separated by dots.** `4.17.0` and `4.17.0.1` are accepted.
  A pre-release such as `4.17.0-beta.1` and a leading `v` are refused. The version becomes the
  tag and the title of the published release, and this action does not release a beta or an RC.
  The release dashboard validates versions with the same rule, so a version that the dashboard
  sends has already passed it. [release-prep](../release-prep/README.md) validates the version
  too, under the stellarwp changelog versioning.
- **A version the branch does not hold.** Under `paths.versions`, the release branch's `.puprc`
  lists the files that carry the version, with the regex that finds the version in each file.
  release-prep writes the version to the same files.

  The action reads each of those files on the release branch. If a file holds a different
  version, the action refuses and names the file. The version becomes the tag, so the tag has to
  be the version that release-prep wrote to the branch. The action also refuses a branch without
  a `.puprc`, and a file where the regex finds nothing. In both cases the action cannot read the
  version of the branch.
- **A merge that holds another version.** A merge takes a version line from the base when the
  base changed that line after the release branch was prepared, and the release branch did not.
  So the action reads the version files again in the commit that the caller builds:

  - the merge of the release branch into the base, before any branch moves;
  - the merge commit of the pull request, before develop changes;
  - on a retry of a version that is not published, the commit that stage 3 names, unless it is
    the release branch's own tip.

  If a file holds another version, the action refuses and names the file. What to do depends on
  when the action refuses:

  - If the action refuses the merge of the release branch into the base, no branch has changed.
    Merge the base into the release branch, prepare the version again and start the deploy
    again. Or release another version.
  - If the action refuses the merge commit of the pull request, the message says that the base
    has the release. A retry builds that merge commit again and refuses it again. So finish the
    release by hand, or release another version.
  - If the action refuses the commit of a retry, finish the release by hand, or release another
    version.
- **An empty version.** A release tool can dispatch the workflow for a release that has no version
  set. The tool then sends an empty version. If the workflow declares its own `version` input as
  required, GitHub refuses the dispatch. If that input is optional, the action fails the run
  before it merges.
- **A version whose tag exists without a published release.** release-publish would publish the
  commit that the tag points at, whatever that commit is. Delete the tag or release another
  version.
- **A version already published from another commit.** The version's tag has a published release,
  and the tag does not contain the release branch. So the version was published from other code,
  and the release branch still holds that version. For example, a branch cut from `main` right
  after a release still holds that release's version.

  Merging the branch would publish other changes under a version that is already published. The
  action refuses and leaves the branches as they were. Give the release a new version and prepare
  the branch again. If the tag does contain the release branch, the run is a retry of this
  release, and the action goes on.
- **A retry of an unpublished version when the base has other commits.** When the base already
  contains the release branch, nothing is merged into the base, and the caller builds and
  publishes `base-sha`.

  Suppose the publish of this release failed after the wordpress.org deploy. Then the base
  received another release, or a commit pushed straight to it. Then this release is retried. The
  retry would build those other changes and publish them under this version, and nothing after
  this action would stop that. The wordpress.org deploy skips the tag that it finds there and
  zips the current trunk. release-publish tags the commit that it is given.

  So when the base already contains the release branch and the version is not published, the
  action builds one of these commits:

  - The base's tip, when it is the commit that merged the release branch. That is a merge commit
    whose second parent is the release branch's tip.
  - The base's tip, when it is the release branch's own tip. The base was then fast-forwarded to
    the release branch.
  - The merge commit of the release's merged pull request, when its second parent is the release
    branch's tip and the base contains it.

  The action refuses any other tip, even a commit that only bumps the version. To finish the
  release by hand, build and publish outside this workflow, from the commit that merged the
  release branch into the base. Or release another version.

  A version that is already published is not refused. The `already-published` output is then
  `yes`, and the caller skips the steps that it guards with that output. The retry builds the
  commit that the tag points at, which is the commit that was published. The wordpress.org deploy
  and release-publish skip what is already done.

### The branches and the commit that is merged

The action also checks the branches:

- Each branch has to exist in the repository. With `pr`, the release branch does not have to
  exist, because the action reads the release at the pull request.
- The base and develop have to be two different branches, when there is a develop branch.
- The release branch cannot be the base or develop.

The action reads the release branch's tip once, in stage 2, and every later stage uses that
commit. The action reads the version files at that commit, checks whether a published tag
contains it, and merges it into the base. If a commit is pushed to the release branch after that,
the run does not merge it. A new deploy merges it, as long as the version is not published yet.

The action sends that commit's hash to the API, not the release branch's name. The name is used
only in the merge commit message and in the log.

The action reads the tip when the step runs. In a deploy that waits for an approval, the step can
run long after the run started. Pass `head` to refuse a release branch that moved in that time.
`head` is the commit that the run was started on, which is `github.sha` in a `workflow_dispatch`
run started on the release branch.

If the release branch's tip is not `head`, the action refuses before it merges anything. The commit
that was reviewed and approved is no longer the tip. Start the deploy again, so that the new run
starts on the new tip. [The template](../../../templates/workflows/release.yml) passes `head`.
Without `head`, the action merges the tip that it reads when the step runs.

## Inputs

| Input | Required | Default | What it is |
|---|---|---|---|
| `branch` | yes | | The release branch to merge, e.g. `release/M26.jigglypuff`. A branch name, not a commit hash. |
| `head` | no | | The commit that the release branch has to be at, as a full hash. Pass `github.sha`, the commit that the run was started on. When it is empty, the action does not compare the tip with anything. Leave it empty in a run that is started on the base branch. See [The branches and the commit that is merged](#the-branches-and-the-commit-that-is-merged). |
| `pr` | no | | The number of the pull request that merges `branch` into `base-branch`. Pass it in a run that is started on the base branch. When it is empty, the action looks for the open pull request of `branch`. See [The `pr` input](#the-pr-input). |
| `version` | yes | | The version being released: three or four numbers separated by dots. |
| `base-branch` | no | `main` | The branch that the release is merged into. It is `main`, or `master` where that is the repository's name for it. |
| `develop-branch` | no | `develop` | The branch that the base is merged back into. Leave it empty for a repository without a develop branch, and only the first merge is made. Write `develop-branch: ''` in the caller's workflow file, and do not pass it through a `workflow_dispatch` input. A dispatch input that is left empty takes the default of that dispatch input, so the action would not receive the empty value. |
| `token` | no | `github.token` | The token for the merges, the temporary branches, the update and the reads. The job needs the `contents: write` permission. To merge a release through its pull request, the job also needs `pull-requests: read`. See [The token](#the-token). |

## Outputs

| Output | What it is |
|---|---|
| `version` | The version, as the action validated it. |
| `branch` | The release branch that was merged. |
| `base-sha` | The commit on the base branch that contains the release branch. When the action merges, this is the merge commit. On a retry that finds the merge done, this is the commit that the tag points at if the version is published. Otherwise, it is the base's tip, or the merge commit of the release's pull request when the base received other commits after that merge. Stage 3 of [What it does](#what-it-does) lists the cases. Check out this commit and build from it, and pass it to release-publish as `target`. |
| `conflict` | The branch that could not receive a merge because of a conflict, or empty. A conflict on either branch leaves both as they were. The one exception is a conflict on develop after the pull request is merged, which leaves the release on the base. A conflict fails the step, so read this output with `continue-on-error`, or in a later step with `if: failure()`. |
| `already-published` | `yes` when the GitHub release of the version already existed at the start of the step, that is, on a retry of a published release. `no` otherwise. See [Reading `already-published`](#reading-already-published). |

### Reading `already-published`

release-publish skips a version that is already published, so the caller does not have to guard
it. Read `already-published` to guard steps of your own that must not run for a version that is
already published. A step that copies the zip to a site, or writes the version number to that
site, is one. On a retry of an older version, that step would overwrite a newer version:

```yaml
if: steps.merge.outputs.already-published == 'no'
```

When the merge step runs under `continue-on-error`, check its outcome too:

```yaml
if: steps.merge.outcome == 'success' && steps.merge.outputs.already-published == 'no'
```

- Compare with `no`, not with `yes`. The action writes `already-published` at the end. If the
  step fails before that, the output is empty, and your steps do not run.
- The `outcome` check covers a step that fails after the action has written its outputs, while
  the runner finishes the step.
- `conflict` is the only output that the action writes before it fails.

A retry after a failed publish is not a published version, so it runs your steps again with `no`.
Make each of those steps safe to repeat for the same version, for example by copying the same zip
again or writing the same version again. Keep them before release-publish, so the release is
published only after they are done.

## One deploy at a time

Two release branches can be prepared with the same version. If they are deployed close together,
both can be merged before the version is published. The changes of the second release then land
on the base under a version that the first release publishes. The publish of the second release
is skipped, because the version is already published.

The action cannot prevent that by itself. Its only guard is the tag, and both runs start before
the version has one. The caller prevents it with a `concurrency` group that every deploy of the
repository shares:

```yaml
concurrency:
  group: ${{ github.workflow }}
  cancel-in-progress: false
```

The second run then waits for the first. If the first run published the version, the version's
tag does not contain the release branch of the second run, and the action refuses the second run
before merging.

A repository that also deploys from another workflow gives both workflows the same group. The two
then write the same name as the group, because `github.workflow` is different in each workflow.

GitHub keeps one run waiting per group. If a third deploy starts while one is already waiting,
GitHub cancels the waiting run, and the cancelled deploy has to be started again. The `queue: max`
setting of a concurrency group would keep every waiting run. The example does not use it, because
the plugin repositories lint their workflows with actionlint 1.7, which does not know that key.

## The token

With the default token, the job needs two permissions:

```yaml
permissions:
  contents: write
  pull-requests: read
```

Another token needs write access to the repository's contents and read access to its pull
requests. The action uses the token for:

- the two merges, and the temporary branches that they are made on;
- the update that moves the base and develop;
- the merge of the release's pull request. GitHub asks for `contents: write` for that merge, not
  for `pull-requests: write`;
- the reads of the branches, the tag, the release, the files and the rulesets of the base;
- the read of the release's pull request. A private repository asks for `pull-requests: read`
  for that read.

A job with `contents: write` and without `pull-requests: read` cannot find the pull request in a
private repository. The step then logs a warning, and merges the release as it merges a release
with no pull request. That works where the base accepts a merge with no pull request. If a
ruleset of the base requires a pull request, the step fails, and the message names the missing
permission.

The action gives the token only to the API client of
[actions/github-script](https://github.com/actions/github-script). It never passes the token to
git, never puts it on a command line and never prints it to the log. The action uses no git
credentials, so a checkout in the caller's job can set `persist-credentials: false`.

The default `github.token` is enough when the repository's rules allow two things:

- moving the base and develop forward to a merge commit, or merging the release's pull request
  into the base;
- creating and deleting branches under `release-merge/`.

The repository's rules are its rulesets and its branch protection rules. This is how they apply
to the action:

- If a rule makes the base branch accept only pull requests, the release needs a pull request
  from the release branch into the base. The action merges that pull request and opens none
  itself. `github.token` can merge a pull request that meets the rules, with no bypass list. That
  merge was tested under a ruleset that requires an approval, and under a ruleset that requires a
  status check.
- The action does not take a bypass list into account. The rulesets that the action reads do not
  say who can bypass them. So if a ruleset requires a pull request on the base, the release needs
  its pull request, also when the actor behind the token is on the bypass list of that ruleset.
  With no pull request, the step stops before it tries the update. Open the pull request, and the
  token merges it.
- If a ruleset requires a pull request on develop, pass `develop-branch: ''`, and bring the
  release into develop with a pull request from the base after the release. With a pull request
  for the release, the action reads the rulesets of develop too. If one of them requires a pull
  request, or the rulesets cannot be read, the step fails before any branch changes. Run the step
  again when the read failed.
- The action reads the rulesets, and not the branch protection rules. If a branch protection rule
  makes the base accept only pull requests and the release has none, GitHub refuses the update of
  stage 5. The message of the step then says to open the pull request.
- A rule that restricts who creates branches stops the action from creating the temporary
  branches, unless the actor behind the token is on that rule's bypass list.
- A rule that requires signed commits is satisfied, because GitHub signs the merge commits that
  it makes.
- GiveWP's rules are an example that works. Its base and develop branches cannot be deleted or
  force-pushed, and `github.token` writes the merges.
- A release branch can change files under `.github/workflows/`. `github.token` can still write
  that release to the temporary branches, and move the base and develop to it.
- A push made with `github.token` starts no workflow run. A push made with another token does.
  With such a token, a workflow that runs on every pushed branch also runs on the temporary
  branches, for the few seconds that they exist. Exclude `release-merge/**` in that workflow's
  branch filter.

The token does not approve the release. A person approves the pull request on GitHub, where the
base requires that. The caller can also put the job in an environment with required reviewers. The
release branch reaches this step after its review and its QA approval.

Pass a GitHub App installation token that is created in the run when the repository's rules need
another actor, for example to create the temporary branches. Do not pass a personal access token.
With any actor, a base that requires a pull request still needs the release's pull request.

release-publish creates the tag. What its token needs is in
[release-publish → The token](../release-publish/README.md#the-token).

## How it runs

One [actions/github-script](https://github.com/actions/github-script) step runs
[`release-merge.js`](./release-merge.js). The script makes the checks, the merges and the update
that moves the two branches, all through github-script's Octokit. The inputs reach the script as
environment variables and are never interpolated into it. So a crafted value stays data and does
not become part of the program.

To run the tests, use `node --test` from the repository root. The tests run the action against a
client that answers from prepared responses and records each request. They assert the requests
that the action sends and the ones that it does not send. They use no git and no network.
