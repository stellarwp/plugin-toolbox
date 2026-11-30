# herald-publish

Publishes a plugin ZIP to [Herald](https://github.com/stellarwp/herald), the service customers
download paid plugins from. It uploads the ZIP, creates the version when the product does not have
it yet, then points the version at the ZIP and sets its status, release date and changelog.

It is what a person does by hand in the Herald dashboard for a paid release: New Version, Upload
new, the release date and the changelog, Create, then Publish. In a deploy it runs after the build
and before [release-publish](../release-publish/README.md), so a failed upload leaves no GitHub
release behind:

```yaml
- uses: stellarwp/plugin-toolbox/.github/actions/release-merge@v1
  id: merge
  with:
    branch: ${{ inputs.branch }}
    version: ${{ inputs.version }}

- uses: actions/checkout@v6
  with:
    ref: ${{ steps.merge.outputs.base-sha }}

# Build the plugin here, from the merged commit.

- uses: stellarwp/plugin-toolbox/.github/actions/herald-publish@v1
  with:
    herald-url: ${{ vars.HERALD_URL }}
    product: my-plugin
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

`product` is the slug of the product in Herald, which is not always the repository's name. The
product has to exist: the action creates versions, never products.

## What it does

1. Checks every input before any call: the address, the slug, the version, the status, the ZIP and
   the changelog file.
2. Uploads the ZIP (`POST /api/v1/zips/upload`). Herald stores it, computes its SHA-256 and reads the
   plugin header inside.
3. Compares the version Herald read from the ZIP with `version`, and stops when they differ. A ZIP of
   another version, or of another plugin on another version, is not published under this one.
4. Reads the version of the product (`GET /api/v1/products/{product}/versions/{version}`) and
   creates it when it is missing (`POST /api/v1/products/{product}/versions`). A new version is a
   draft.
5. Updates the version in one call (`PATCH` on the same address): the ZIP, the status, and the
   changelog and the release date when they were given. Herald writes them together, so a refused
   update never leaves the version published with the old ZIP.

The run log and the job summary show the ZIP id and its SHA-256.

## Inputs

| Input | Required | Default | What it is |
|---|---|---|---|
| `herald-url` | yes | | The address of the Herald instance. HTTPS only. |
| `product` | yes | | The slug of the product in Herald. |
| `version` | yes | | The version being released: three or four numeric parts. |
| `zip` | yes | | The build to upload, a `.zip` path relative to the checkout. |
| `status` | no | `published` | `draft`, `review` or `published`. Only a published version is served to customers. |
| `changelog-file` | no | | A file with the entries of this version, one per line, each starting with `* `. Empty keeps the changelog Herald has. |
| `release-date` | no | | `YYYY-MM-DD`. Empty gives a new version today's date in UTC and leaves an existing version's date alone. |
| `api-key` | yes | | A Herald API key of scope `ci`, from a secret. |

The changelog file holds entries only, with no version and no date:

```text
* Fix - Resolved an error when the fee is disabled for the gateway.
* New - Added a setting for the maximum fee.
```

Herald shows the field as it is, and a header in it breaks the page the changelog appears on. The
action refuses a file with a line that is not an entry.

A repository that writes its changelog with the
[changelogger](https://github.com/stellarwp/changelogger) gets the file from it. The command prints
the entries of one version, without the header, in the form above:

```yaml
- name: Write the changelog entries of this version to a file
  env:
    VERSION: ${{ inputs.version }}
  run: npx @stellarwp/changelogger get-changelog-contents --version="$VERSION" > herald-changelog.txt

- uses: stellarwp/plugin-toolbox/.github/actions/herald-publish@v1
  with:
    # ...
    changelog-file: herald-changelog.txt
```

Write the version with `=`. With a space (`--version 4.17.0`), the command prints the changelogger's
own version instead of the entries.

## Outputs

| Output | What it is |
|---|---|
| `zip-id` | The id of the ZIP record in Herald. |
| `sha256` | The SHA-256 Herald computed for the ZIP. Empty when Herald already held the same bytes. |
| `status` | The status the version was left in. |
| `created` | `true` when the version was created, `false` when it existed and was updated. |

## Running it again

A run can be repeated after a late failure, for the same version:

- **The version exists.** It is updated to point at the ZIP of this run. No second version is
  created.
- **The build came out identical.** Herald refuses bytes it already stores and names the record in
  the refusal. The action takes that id and goes on. It cannot read that ZIP's plugin header with a
  `ci` key, so the version check of step 3 is skipped for a reused ZIP.
- **Another run created the version in between.** The create is refused as a duplicate, and the
  action goes on to the update.

When a step fails, the error says what Herald holds at that point: nothing, the ZIP with no version
pointing at it, or a new version left as a draft.

## The key, and who can publish

The key is a Herald API key of scope `ci`. That scope can upload ZIPs and create, read and update
versions, and nothing else: it cannot delete a version or touch products, brands or other keys.
Herald's `docs/github-actions.md` says how to create one.

With `status: published`, the version is live in Herald when the step ends, with no second click
there. So whoever can start the deploy can publish. On GitHub, starting a workflow by hand
[needs write access to the repository](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow):
keep that access to the people who release and to the app that dispatches for the release
dashboard, where the review and the QA approval come before the deploy.

How much more to add is each repository's choice:

- Keep the key as a secret of an environment whose branch policy accepts only release branches, so
  no run on another branch can read it.
- Give that environment required reviewers, for an approval on GitHub before the job starts.
- Pass `status: review`, to leave the last click in Herald.

## What it leaves to do

- **The Portal's catalogue.** `software.liquidweb.com` copies the latest published version from
  Herald once a day
  ([`SyncService.php`](https://github.com/stellarwp/software.liquidweb.com/blob/develop/content/themes/commerce-portal-theme/src/SLW/CommercePortal/CatalogFeature/SyncService.php)).
  To show a release there at once, an administrator clicks **Sync All From Herald** and then
  **Flush Catalog Cache** under Products → Catalog Features.
- **Customers on legacy licenses.** They do not get updates through Herald. The release to the
  brand's own licensing site stays a step of its own.

## How it runs

The logic is in [`herald-publish.js`](./herald-publish.js), run by `actions/github-script`, with no
dependency to install. The calls use the runtime's `fetch`. A redirect is refused rather than
followed, since it would send the key to another address. The upload is given ten minutes and every
other call thirty seconds, so a request that hangs does not hold the deploy.

Tests are in
[`tests/actions/herald-publish`](../../../tests/actions/herald-publish/herald-publish.test.js), with
Herald's answers recorded: `npm test`.
