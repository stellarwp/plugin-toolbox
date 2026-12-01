# herald-publish

Publishes a plugin ZIP to [Herald](https://github.com/stellarwp/herald), the service customers
download paid plugins from. It uploads the ZIP and creates the version when the product does not
have it yet. It then points the version at the ZIP and sets its status.

It is what a person does by hand in the Herald dashboard for a paid release. They click New Version,
upload the ZIP, check the changelog and the release date, create the version and publish it.

In a deploy, the action runs after the build and before
[release-publish](../release-publish/README.md), so a failed upload leaves no GitHub release behind:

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

Each workflow sets three of these values for itself:

- `herald-url` is the address of the Herald instance. The action has no default for it: the workflow
  says where the release goes.
- `product-slug` is the slug of the product in Herald, which is not always the repository's name.
  The product has to exist: the action creates versions, never products.
- `zip` is the path of the ZIP the build step wrote, from the root of the checkout. The action
  builds nothing and looks for no file. `build/my-plugin.zip` is the path of this example: pass the
  one your build writes, the same file release-publish gets in `files`.

## Setting it up

Herald is set up once, and then each workflow gets the step.

1. **The product exists in Herald.** On the Products page, check the slug under the product's name,
   or create the product. That slug is the `product-slug` input. Creating a product
   [needs the contributor role](https://github.com/stellarwp/herald/blob/e324034b3f18acc4c2ea806ac7d5ee2fdd6f0870/crates/herald-server/src/routes/products.rs#L118-L123)
   or above.
2. **Create a key of scope `ci`.** In Herald, open API Keys, click New API Key and choose the CI
   scope. Copy the key: Herald
   [shows it once](https://github.com/stellarwp/herald/blob/e324034b3f18acc4c2ea806ac7d5ee2fdd6f0870/docs/github-actions.md#1-create-a-ci-api-key).
   Only an administrator of the Herald instance
   [sees API Keys](https://github.com/stellarwp/herald/blob/e324034b3f18acc4c2ea806ac7d5ee2fdd6f0870/dashboard/components/layout/sidebar.tsx#L51).
3. **Store the key as the `HERALD_API_KEY` secret.**
   - **For an organization,** which is how a production key is meant to be kept. An organization
     owner opens the organization's Settings → Secrets and variables → Actions → New organization
     secret, and chooses the repositories that release to Herald. With the CLI:
     `gh secret set HERALD_API_KEY --org <org> --visibility selected --repos <repo>,<repo>`.
   - **For one repository,** to try the step out. Open its Settings → Secrets and variables →
     Actions → New repository secret. With the CLI:
     `gh secret set HERALD_API_KEY -R <owner>/<repo>`.
4. **Add the step to the deploy workflow,** as in the example above, with `herald-url`,
   `product-slug` and `zip`.
If the repository does not have the secret, the step fails with `No api-key was given`. It fails
before anything is sent to Herald and before the GitHub release is published. Add the secret and
run the deploy again.

To try the step out before a real release, use a staging Herald: its address in `herald-url`, a key
created there, and a product made for the test. A key works only in the instance that created it.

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

1. Checks every input before any call.
2. Reads the version in the plugin header inside the ZIP and compares it with `version`. A ZIP of
   another version, or of another plugin on another version, stops here, before anything is sent.
3. Reads the version of the product (`GET /api/v1/products/{product-slug}/versions/{version}`). A key
   Herald refuses and a product it does not have stop here too, with no ZIP left in Herald.
4. Uploads the ZIP (`POST /api/v1/zips/upload`). Herald stores it and computes its SHA-256.
5. Creates the version when it is missing (`POST /api/v1/products/{product-slug}/versions`). A new
   version is
   [always a draft](https://github.com/stellarwp/herald/blob/e324034b3f18acc4c2ea806ac7d5ee2fdd6f0870/docs/github-actions.md#notes).
6. Updates the version in one call, a `PATCH` on the address of step 3. It sends the ZIP, the status
   and, when they need a change, the changelog and the release date. Herald
   [writes them together](https://github.com/stellarwp/herald/blob/e324034b3f18acc4c2ea806ac7d5ee2fdd6f0870/crates/herald-server/src/routes/versions.rs#L316-L334),
   so a refused update never leaves the version published with the old ZIP.
7. Checks that Herald's answer shows the status and the ZIP it asked for, and fails when it does
   not.

The run log and the job summary show the ZIP id, its SHA-256 and a link to the product's versions in
the Herald dashboard. Herald has no page per version; that page lists them newest first.

The version of step 2 is read where
[WordPress finds it](https://developer.wordpress.org/plugins/plugin-basics/header-requirements/).
That is a `.php` right inside the top folder with a `Plugin Name` header, or the `style.css` of a
theme.

When the action cannot read that version, it compares the one Herald read from the ZIP in step 4.
When Herald read none either, the run goes on with a warning.

## The changelog and the release date

Herald
[fills both](https://github.com/stellarwp/herald/blob/e324034b3f18acc4c2ea806ac7d5ee2fdd6f0870/crates/herald-core/src/repo/versions.rs#L694-L718)
for a new version, from the entry of that version in the ZIP. It reads the entry in `changelog.txt`
when the ZIP has one with version headers such as `= 4.17.0 =`. Otherwise it reads
[the Changelog section of `readme.txt`](https://github.com/stellarwp/herald/blob/e324034b3f18acc4c2ea806ac7d5ee2fdd6f0870/crates/herald-core/src/zip/meta.rs#L315-L320).

The action sends neither when it creates the version, and then makes two corrections:

- **The changelog.** Herald
  [writes the entry with a header line above it](https://github.com/stellarwp/herald/blob/e324034b3f18acc4c2ea806ac7d5ee2fdd6f0870/crates/herald-core/src/zip/meta.rs#L665-L687),
  such as `= 4.17.0 | 2026-11-25 =`. The changelog field takes entries only: Herald's own check
  [reports a version header in it as an error](https://github.com/stellarwp/herald/blob/e324034b3f18acc4c2ea806ac7d5ee2fdd6f0870/crates/herald-core/src/changelog/validate.rs#L72-L78).
  The action takes the header line out and keeps the entries. An entry with nothing under its header
  leaves the changelog empty.
- **The release date.** A version Herald found no date for gets today's date in UTC.

A changelog with no header line, and a version that already has a date, are left as they are.

To send another changelog, pass `changelog-file`: a file with the entries of this version, one per
line, each starting with `* `, with no version and no date. The action refuses a file with a line
that is not an entry.

```text
* Fix - Resolved an error when the fee is disabled for the gateway.
* New - Added a setting for the maximum fee.
```

A repository that writes its changelog with the
[changelogger](https://github.com/stellarwp/changelogger) can get that file from it. The command
prints the entries of one version, without the header:

```yaml
- name: Write the changelog entries of this version to a file
  env:
    VERSION: ${{ inputs.version }}
  run: npx @stellarwp/changelogger get-changelog-contents --version="$VERSION" > herald-changelog.txt
```

Write the version with `=`. With a space (`--version 4.17.0`), the command prints the changelogger's
own version instead of the entries.

## Inputs

| Input | Required | Default | What it is |
|---|---|---|---|
| `herald-url` | yes | | The address of the Herald instance to publish to. HTTPS, or plain HTTP for a Herald on the same machine. |
| `product-slug` | yes | | The slug of the product in Herald. |
| `version` | yes | | The version being released: three or four numeric parts. |
| `zip` | yes | | The build to upload, a `.zip` path relative to the checkout. A step before this one builds it. |
| `status` | no | `published` | `draft`, `review` or `published`. Only a published version is served to customers. |
| `changelog-file` | no | | A file with the entries of this version. Empty keeps what Herald read from the ZIP, without the header. |
| `api-key` | yes | | A Herald API key of scope `ci`, from a secret. |

## Outputs

| Output | What it is |
|---|---|
| `zip-id` | The id of the ZIP record in Herald. |
| `sha256` | The SHA-256 of the ZIP. Herald computes it for a ZIP it stores. For a ZIP Herald already held, the action computes it from the file. |
| `status` | The status the version was left in. |
| `created` | `true` when the version was created, `false` when it existed and was updated. |
| `versions-url` | The page of the Herald dashboard that lists the product's versions, newest first. |

## Running it again

A run can be repeated after a late failure, for the same version:

- **The version exists.** It is updated to point at the ZIP of this run. No second version is
  created. Its changelog and release date stay as they are: Herald reads them from the ZIP
  [only when it creates the version](https://github.com/stellarwp/herald/blob/e324034b3f18acc4c2ea806ac7d5ee2fdd6f0870/crates/herald-server/src/routes/versions.rs#L198-L218).
  To change the changelog of a version that exists, pass `changelog-file`.
- **The build came out identical.** Herald
  [refuses bytes it already stores](https://github.com/stellarwp/herald/blob/e324034b3f18acc4c2ea806ac7d5ee2fdd6f0870/crates/herald-server/src/routes/zip_upload.rs#L73-L79)
  and names the record in the refusal. The action takes that id and goes on. The refusal has no
  hash, so the action shows the SHA-256 of the file. Herald found the record by that hash, so it is
  the same one, unless the ZIP has macOS files (`__MACOSX/`, `.DS_Store`): Herald removes those
  before it computes the hash.
- **Another run created the version in between.** The create is refused as a duplicate. The action
  reads the version the other run created and goes on to the update. When that read fails, the
  update still runs, with a warning that the changelog header and the release date were not
  corrected.

When a call to Herald fails, the error says what Herald holds at that point. That is nothing, the ZIP
with no version changed, or a new version left as a draft.

Only a refusal from Herald (an HTTP 4xx) shows that a write was not applied. When Herald did not
answer a write, or answered with a server error, the error says that what Herald holds is not known.

The log line `<product> <version> is <status> in Herald with the ZIP <id>` means Herald confirmed
the update. A failure after that line, such as the job summary not being written, does not undo it:
the version is in Herald as the line says.

Skip the step for a version whose GitHub release already exists, as the example at the top does with
release-merge's
[`already-published`](../release-merge/README.md#outputs) output. The rerun of a published version
builds the ZIP again, and without the condition it would replace a ZIP customers are already
downloading.

`already-published` is about the GitHub release only. When the Herald step passed and a later step
failed, the rerun runs the Herald step again. A build that comes out identical reuses the ZIP. Any
other build replaces the ZIP of the version, which is published in Herald by then.

## The key, and who can publish

The key is a Herald API key of scope `ci`. That scope
[can upload ZIPs and create, read and update versions](https://github.com/stellarwp/herald/blob/e324034b3f18acc4c2ea806ac7d5ee2fdd6f0870/docs/github-actions.md#what-ci-tokens-can-do),
and nothing else: it cannot delete a version or touch products, brands or other keys.

With `status: published`, the version is live in Herald when the step ends, with no second click
there. So whoever can start the deploy can publish.

On GitHub, starting a workflow by hand
[needs write access to the repository](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow).
Keep that access to the people who release and to the app that dispatches for the release dashboard.
The review and the QA approval happen in the release dashboard, before the deploy.

How much more to add is each repository's choice:

- Keep the key as a secret of an environment whose branch policy accepts only release branches, so
  no run on another branch can read it.
- Give that environment required reviewers, for an approval on GitHub before the job starts.
- Pass `status: review`, to leave the last click in Herald.

## What it leaves to do

- **The Portal's catalogue.** `software.liquidweb.com` copies the latest published version from
  Herald once a day
  ([`SyncService.php`](https://github.com/stellarwp/software.liquidweb.com/blob/82dd6de40ec9253afef2cf227ba250f7d961829f/content/themes/commerce-portal-theme/src/SLW/CommercePortal/CatalogFeature/SyncService.php#L18-L53)).
  To show a release there at once, an administrator clicks **Sync All From Herald** and then
  **Flush Catalog Cache** under Products → Catalog Features.
- **Customers on legacy licenses.** They do not get updates through Herald. The release to the
  brand's own licensing site stays a step of its own.

## How it runs

The logic is in [`herald-publish.js`](./herald-publish.js), run by `actions/github-script`, with no
dependency to install. The calls use the runtime's `fetch`.

A redirect is refused rather than followed, since it would send the key to another address. The
upload is given ten minutes and every other call thirty seconds, so a request that hangs does not
hold the deploy.

Tests are in
[`tests/actions/herald-publish`](../../../tests/actions/herald-publish/herald-publish.test.js), with
Herald's answers recorded: `npm test`.
