# herald-publish

Publishes a plugin ZIP to [Herald](https://github.com/stellarwp/herald), the service customers
download paid plugins from. The action uploads the ZIP. If the product does not have the version
yet, the action creates the version. Then it sets the ZIP and the status of the version.

A person does the same by hand in the Herald dashboard for a paid release. They click New Version,
upload the ZIP, check the changelog and the release date, create the version and publish it.

In a deploy (the workflow run that releases a version), run the action after the build and before
[release-publish](../release-publish/README.md). If the upload to Herald fails, the deploy stops
before the GitHub release is published:

```yaml
- uses: stellarwp/plugin-toolbox/.github/actions/release-merge@v1
  id: merge
  with:
    branch: ${{ inputs.branch }}
    version: ${{ inputs.version }}

- uses: actions/checkout@v6
  with:
    ref: ${{ steps.merge.outputs.base-sha }}

# Build the plugin here, from the merged commit. In this example the build writes
# build/my-plugin.zip.

- uses: stellarwp/plugin-toolbox/.github/actions/herald-publish@v1
  if: steps.merge.outputs.already-published == 'no'
  with:
    herald-url: https://herald.example.com
    product-slug: my-plugin
    version: ${{ inputs.version }}
    zip: build/my-plugin.zip
    api-key: ${{ secrets.HERALD_API_KEY }}

- uses: stellarwp/plugin-toolbox/.github/actions/release-publish@v1
  with:
    version: ${{ inputs.version }}
    target: ${{ steps.merge.outputs.base-sha }}
    files: |
      build/my-plugin.zip
```

Three of the inputs are different in each workflow:

- `herald-url` is the address of the Herald instance. The action has no default for it: the workflow
  says where the release goes.
- `product-slug` is the slug of the product in Herald. It is not always the repository's name. The
  product must already exist: the action creates versions, never products.
- `zip` is the path of the ZIP that the build step wrote, from the root of the checkout. The action
  builds nothing and searches for no file. `build/my-plugin.zip` is only the path in this example.
  Pass the path your build writes, which is the same file that release-publish gets in `files`.

## Setting it up

Herald needs the product and a key before the step can run.

1. **Check that the product exists in Herald.** On the Products page, the slug is under the
   product's name. That slug is the `product-slug` input. If the product is missing, create it.
   Creating a product needs the contributor role or above (`create_product` in
   [`products.rs`](https://github.com/stellarwp/herald/blob/main/crates/herald-server/src/routes/products.rs)).
2. **Create a key of scope `ci`.** In Herald, open API Keys, click New API Key and choose the CI
   scope. Copy the key: Herald
   [shows it only once](https://github.com/stellarwp/herald/blob/main/docs/github-actions.md#1-create-a-ci-api-key).
   Only an administrator of the Herald instance sees API Keys
   ([`sidebar.tsx`](https://github.com/stellarwp/herald/blob/main/dashboard/components/layout/sidebar.tsx)).
3. **Store the key as the `HERALD_API_KEY` secret.**
   - **For an organization**, which is how a production key is meant to be kept. An organization
     owner opens the organization's Settings → Secrets and variables → Actions → New organization
     secret, and selects the repositories that release to Herald. With the CLI:
     `gh secret set HERALD_API_KEY --org <org> --visibility selected --repos <repo>,<repo>`.
   - **For one repository**, to try the step out. Open its Settings → Secrets and variables →
     Actions → New repository secret. With the CLI:
     `gh secret set HERALD_API_KEY -R <owner>/<repo>`.
4. **Add the step to the deploy workflow**, as in the example above, with `herald-url`,
   `product-slug` and `zip`.

If the repository does not have the secret, the step fails with `No api-key was given`. It fails
before anything is sent to Herald and before the GitHub release is published. Add the secret and
run the deploy again.

To try the step before a real release, use a staging Herald. Put its address in `herald-url`,
create a key there, and create a product for the test. A key works only in the Herald instance that
created it.

### A workflow shared by several repositories

A reusable workflow can serve repositories that release to Herald and repositories that do not.
In such a workflow, the step has to be skipped in a repository that has no secret. A step's `if`
[cannot read a secret](https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/use-secrets#using-secrets-in-a-workflow),
so the job sets a value that the step's `if` reads:

```yaml
jobs:
  release:
    env:
      HERALD_CONFIGURED: ${{ secrets.HERALD_API_KEY != '' }}
    steps:
      - uses: stellarwp/plugin-toolbox/.github/actions/herald-publish@v1
        if: env.HERALD_CONFIGURED == 'true' && steps.merge.outputs.already-published == 'no'
```

Use `HERALD_CONFIGURED` only in a shared workflow, and check that every repository that releases
to Herald has the secret. With it, a repository without the secret deploys with no error and its
release never reaches Herald. Adding the secret and running the deploy again does not send it
either: the GitHub release exists by then, so `already-published == 'no'` is false and the step is
skipped. Someone then has to upload the ZIP in the Herald dashboard.

## What it does

1. Checks the inputs. A missing or malformed input fails the step before anything is sent to
   Herald.
2. Opens the ZIP and reads the `Version:` header of the plugin's main file. If the header does not
   match the `version` input, the step fails before anything is sent to Herald.
3. Looks up the version in Herald (`GET /api/v1/products/{product-slug}/versions/{version}`). A bad
   API key or an unknown product slug fails here, before the ZIP is uploaded.
4. Uploads the ZIP (`POST /api/v1/zips/upload`). If Herald already has a ZIP with the same
   contents, Herald refuses the upload and names that ZIP, and the step uses it.
5. Creates the version in Herald if it does not exist yet
   (`POST /api/v1/products/{product-slug}/versions`). Herald
   [creates new versions as drafts](https://github.com/stellarwp/herald/blob/main/docs/github-actions.md#notes).
6. Updates the version with one `PATCH` to the address from step 3. The `PATCH` sends the ZIP id,
   the status and, when needed, the changelog and the release date. Herald saves these fields
   together (`update_version` in
   [`routes/versions.rs`](https://github.com/stellarwp/herald/blob/main/crates/herald-server/src/routes/versions.rs)).
   So when Herald refuses the update, nothing in the version changes: an existing version keeps its
   ZIP and status, and a new version stays a draft.
7. Checks Herald's response to the `PATCH`. If the response shows another status or another ZIP,
   the step fails.

The run log and the job summary show the ZIP id, the SHA-256 of the ZIP and a link to the product's
versions page in the Herald dashboard. Herald has no page for a single version. The versions page
lists the versions of the product, newest first.

In step 2, the main file is the file
[WordPress reads the header from](https://developer.wordpress.org/plugins/plugin-basics/header-requirements/):
a `.php` file directly inside the top folder that has a `Plugin Name` header. For a theme, it is
the `style.css` in the top folder.

If the action cannot read the `Version:` header in step 2, it compares the `version` input with
the `Version:` header that Herald read from the ZIP in step 4. If they differ, the step fails. The
ZIP is in Herald by then, and no version was changed. If Herald read no `Version:` header either,
the run continues with a warning.

## The changelog and the release date

When Herald creates a version, it fills the changelog and the release date from the ZIP
(`fill_from_zip_meta` in
[`repo/versions.rs`](https://github.com/stellarwp/herald/blob/main/crates/herald-core/src/repo/versions.rs)).
Herald takes them from the block of that version in `changelog.txt`, if the ZIP has that file with
version lines such as `= 4.17.0 =`. Otherwise Herald takes them from the Changelog section of
`readme.txt` (`enrich_with_readme` in
[`zip/meta.rs`](https://github.com/stellarwp/herald/blob/main/crates/herald-core/src/zip/meta.rs)).

So the action sends no changelog and no release date when it creates the version. In the update of
step 6, the action corrects two things in what Herald filled:

- **The changelog.** Herald writes a version line above the entries, such as
  `= 4.17.0 | 2026-11-25 =` (`format_changelog_entries` in
  [`zip/meta.rs`](https://github.com/stellarwp/herald/blob/main/crates/herald-core/src/zip/meta.rs)).
  The changelog field is meant to hold entries only: Herald's own check reports a version line in
  it as an error (`validate` in
  [`changelog/validate.rs`](https://github.com/stellarwp/herald/blob/main/crates/herald-core/src/changelog/validate.rs)).
  The action removes the version line and keeps the entries. If nothing is under the version line,
  the action leaves the changelog empty.
- **The release date.** If Herald found no release date for the version, the action sets today's
  date in UTC.

A changelog with no version line stays as it is. So does a release date that the version already
has.

To send a different changelog, pass `changelog-file`: a file with the entries of this version, one
per line. Each line starts with `* `, and the file has no version line and no date. If a line of
the file is not an entry, the step fails before anything is sent to Herald.

```text
* Fix - Resolved an error when the fee is disabled for the gateway.
* New - Added a setting for the maximum fee.
```

A repository that writes its changelog with the
[changelogger](https://github.com/stellarwp/changelogger) can get that file from it. This command
prints the entries of one version, without the version line:

```yaml
- name: Write the changelog entries of this version to a file
  env:
    VERSION: ${{ inputs.version }}
  run: npx @stellarwp/changelogger get-changelog-contents --version="$VERSION" > herald-changelog.txt
```

Write the option with `=`, as `--version=4.17.0`. With a space (`--version 4.17.0`), the command
prints the version of the changelogger itself instead of the entries.

## Inputs

| Input | Required | Default | What it is |
|---|---|---|---|
| `herald-url` | yes | | The address of the Herald instance to publish to. HTTPS, or plain HTTP for a Herald that runs on the runner itself (`localhost`). |
| `product-slug` | yes | | The slug of the product in Herald. |
| `version` | yes | | The version being released: three or four numeric parts, such as `4.17.0` or `4.17.0.1`, with no pre-release suffix. |
| `zip` | yes | | The build to upload, a `.zip` path relative to the checkout. A step before this one builds it. |
| `status` | no | `published` | The status to leave the version in: `draft`, `review` or `published`. Herald serves only a published version to customers. |
| `changelog-file` | no | | A file with the entries of this version. When empty, the version keeps the entries Herald read from the ZIP, without the version line. |
| `api-key` | yes | | A Herald API key of scope `ci`, from a secret. |

## Outputs

| Output | What it is |
|---|---|
| `zip-id` | The id of the ZIP in Herald. |
| `sha256` | The SHA-256 of the ZIP. Herald computes it for a ZIP it stores. For a ZIP Herald already held, the action computes it from the file. |
| `status` | The status the version was left in. |
| `created` | `true` when the version was created, `false` when it existed and was updated. |
| `versions-url` | The page of the Herald dashboard that lists the product's versions, newest first. |

## Running it again

The action can run again for the same version, for example after a later step of the deploy
failed:

- **If the version exists in Herald**, the action updates it to use the ZIP of this run. It does
  not create a second version. Herald does not read the changelog and the release date from the ZIP
  again: it does that only when it creates the version (`create_version` in
  [`routes/versions.rs`](https://github.com/stellarwp/herald/blob/main/crates/herald-server/src/routes/versions.rs)).
  The action's two corrections still apply. To change the changelog of an existing version, pass
  `changelog-file`.
- **If the build came out identical**, Herald already stores those bytes. Herald refuses the
  upload, and its refusal names the ZIP id (`upload_zip` in
  [`zip_upload.rs`](https://github.com/stellarwp/herald/blob/main/crates/herald-server/src/routes/zip_upload.rs)).
  The action uses that id and continues. The refusal has no hash, so the action shows the SHA-256
  of the file. Herald found the ZIP by that hash, so the hash in Herald is the same. The exception
  is a ZIP with macOS files (`__MACOSX/`, `.DS_Store`): Herald removes those files before it
  computes the hash, so the hash in Herald differs from the hash of the file.
- **If another run created the version** after this run looked it up (step 3) and before this run
  tried to create it (step 5), Herald refuses the create as a duplicate. The action reads the
  version that the other run created and continues to the update. If that read fails, the action
  still runs the update, and warns that the version line of the changelog and the release date were
  not corrected.

When Herald refuses a call (an HTTP 4xx), the call changed nothing, and the error says what Herald
holds at that point: nothing, the ZIP with no version changed, or a new version that is still a
draft.

When Herald does not answer a write, or answers with a server error, the action cannot tell whether
the write was applied. The error says so.

The log line `<product> <version> is <status> in Herald with the ZIP <id>` means Herald confirmed
the update. A failure after that line, such as the job summary not being written, does not undo the
update.

Skip the Herald step when the GitHub release of the version already exists, as the example at the
top does with release-merge's [`already-published`](../release-merge/README.md#outputs) output. A
rerun of that deploy builds the ZIP again. Without `already-published == 'no'`, the Herald step
would replace a ZIP that customers are already downloading.

`already-published` is about the GitHub release only. If the Herald step passed and a later step
failed, the GitHub release does not exist yet, so the rerun runs the Herald step again. If the
build comes out identical, the Herald step reuses the ZIP. If the build differs, the Herald step
replaces the ZIP of the version, which is already published in Herald.

## The key, and who can publish

The key is a Herald API key of scope `ci`. That scope
[can upload ZIPs and create, read and update versions](https://github.com/stellarwp/herald/blob/main/docs/github-actions.md#what-ci-tokens-can-do),
and nothing else. It cannot delete a version or change products, brands or other keys.

With `status: published`, the version is live in Herald when the step ends. So whoever can start
the deploy can publish.

On GitHub, starting a workflow by hand
[needs write access to the repository](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow).
Give that access only to the people who release and to the app that dispatches for the release
dashboard. The review and the QA approval happen in the release dashboard, before the deploy.

Each repository chooses how much more to add:

- Keep the key as a secret of an environment whose branch policy accepts only release branches.
  Then no run on another branch can read the key.
- Give that environment required reviewers, so that someone approves on GitHub before the job
  starts.
- Pass `status: review`, so that someone publishes the version in Herald by hand.

## What it leaves to do

- **The catalogue of the Portal (`software.liquidweb.com`).** The Portal copies the latest
  published version from Herald once a day (`SyncService` in
  [`SyncService.php`](https://github.com/stellarwp/software.liquidweb.com/blob/develop/content/themes/commerce-portal-theme/src/SLW/CommercePortal/CatalogFeature/SyncService.php)).
  To show a release in the Portal sooner, a Portal administrator opens the product under
  Products → Catalog Features, clicks **Refresh from Herald** and then **Update**. After that, the
  administrator clicks **Flush Catalog Cache** on the Catalog Features list. The Portal keeps each
  product's list of versions for 5 minutes. If the Portal still shows the previous version, wait 5
  minutes and refresh again.
- **Customers on legacy licenses.** They do not get updates through Herald. Releasing to the
  brand's own licensing site is still a separate step.

## How it runs

The logic is in [`herald-publish.js`](./herald-publish.js), run by `actions/github-script`. It has
no dependency to install. The calls to Herald use the runtime's `fetch`, and
[`lib/zip.js`](../../lib/zip.js) reads the ZIP.

The action fails on a redirect instead of following it, because a redirect would send the key to
another address. The upload may take up to ten minutes, and every other call up to thirty seconds.
A request that takes longer fails the step.

Tests are in
[`tests/actions/herald-publish`](../../../tests/actions/herald-publish/herald-publish.test.js), with
Herald's answers recorded. Run them with `npm test`.
