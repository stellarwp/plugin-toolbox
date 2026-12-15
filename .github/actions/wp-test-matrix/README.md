# wp-test-matrix

Lists the newest WordPress X.Y releases as a JSON array for a test workflow's `strategy.matrix`.
Each release is at its latest patch. The default `count` of 3 gives the latest release and the
two before it. When WordPress ships a new X.Y, that release joins the matrix and the oldest one
leaves. No one has to edit a workflow.

```yaml
jobs:
  wp-versions:
    runs-on: blacksmith-2vcpu-ubuntu-2404
    permissions: {}
    outputs:
      versions: ${{ steps.matrix.outputs.versions }}
    steps:
      - id: matrix
        uses: stellarwp/plugin-toolbox/.github/actions/wp-test-matrix@v1

  test:
    needs: wp-versions
    runs-on: blacksmith-2vcpu-ubuntu-2404
    # The version in the job name says which WordPress a failing job ran on.
    name: ${{ matrix.suite }} (WP ${{ matrix.wp }})
    strategy:
      # One WordPress version failing does not cancel the others.
      fail-fast: false
      matrix:
        suite: [unit, wpunit]
        wp: ${{ fromJSON(needs.wp-versions.outputs.versions) }}
    steps:
      - uses: actions/checkout@v6
        with:
          persist-credentials: false

      - uses: stellarwp/plugin-toolbox/.github/actions/setup-slic@v1
        with:
          target: my-plugin
          wp-version: ${{ matrix.wp }}

      - uses: stellarwp/plugin-toolbox/.github/actions/run-slic-suite@v1
        with:
          suite: ${{ matrix.suite }}
```

Inside this repository, call it as `uses: $/.github/actions/wp-test-matrix`.

The job needs no token, so `permissions: {}` keeps the repository's default token away from it.

An artifact uploaded from a matrix job has to carry the version in its name, or the jobs for one
suite collide on the same name. A name such as `output ${{ matrix.suite }} wp-${{ matrix.wp }}`
does that.

## Inputs

| Input | Required | Default | What it does |
|---|---|---|---|
| `count` | no | `3` | How many X.Y releases to list, newest first. Fewer releases offered than asked for fails the step |

## Outputs

| Output | Example | What it is |
|---|---|---|
| `versions` | `["7.1.5","7.0.9","6.9.12"]` | JSON array of full versions, newest first, for `fromJSON()` in `strategy.matrix` |

## Testing fewer versions on some runs

Each version runs every suite again, so three versions cost three times the runner minutes of one.
A workflow that wants the full matrix only on some runs passes a `count` expression. For example,
the latest release only, except on pull requests from a `release/` branch into `main`:

```yaml
- id: matrix
  uses: stellarwp/plugin-toolbox/.github/actions/wp-test-matrix@v1
  with:
    count: ${{ startsWith(github.head_ref, 'release/') && github.base_ref == 'main' && 3 || 1 }}
```

## Where the versions come from

The action asks [`https://api.wordpress.org/core/version-check/1.7/`](https://api.wordpress.org/core/version-check/1.7/).
WordPress itself calls this endpoint for updates. The endpoint offers the latest patch of every X.Y
branch that still gets security fixes.

The action keeps the highest patch of each X.Y. A duplicate offer or an answer in another order
does not change the result. The action skips anything that is not a release, such as a beta or an
RC.

The versions are exact releases, such as `7.0.9`. The first release of a new X.Y has no patch
number, so it appears as `7.2`. An exact release makes setup-slic's `wp-version` install that
release and makes the job name say exactly what ran.

The action sends the request up to three times, with a 10-second timeout on each attempt. It waits
2 seconds before the second attempt and 4 seconds before the third.

The step fails rather than run a smaller matrix in two cases:

- Every attempt fails.
- WordPress.org offers fewer releases than `count`.

## How it runs

The logic is in `wp-test-matrix.js`. [actions/github-script](https://github.com/actions/github-script)
runs it, so there is nothing to install and no bundle to build.

The `count` input reaches the script through `process.env`, never by being interpolated into it.

`tests/actions/wp-test-matrix/wp-test-matrix.test.js` covers the rules above against a stand-in for
the WordPress.org answer. Run `npm install` once, then `node --test`.
