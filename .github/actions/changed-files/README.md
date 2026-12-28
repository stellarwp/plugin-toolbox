# changed-files

Says whether a pull request changes files you care about, so a workflow can skip work the change
cannot affect. A pull request that changes none of the files you list is not `changed`, and a push or
a manual run always is, so the work it guards still runs. It needs no checkout: the files of a pull
request come from the API.

[`phpstan.yml`](../../workflows/phpstan.yml) uses it with the globs of the files PHPStan reads, and
consolidated workflows like [`code-extra-validations.yml`](../../workflows/code-extra-validations.yml)
and [`code-standards.yml`](../../workflows/code-standards.yml) pass named `groups` to decide which
steps run using a single paginated pull request file listing:

```yaml
- name: Check for changes that matter
  id: changes
  uses: stellarwp/plugin-toolbox/.github/actions/changed-files@v1
  with:
    groups: |
      views:
        - src/views/*
        - src/admin_views/*
      scripts:
        - *.sh

- name: Validate scripts
  if: fromJson(steps.changes.outputs.groups).scripts
  run: shellcheck **/*.sh
```

Inside this repository, call it as `uses: $/.github/actions/changed-files`.

## Inputs

| Input | Required | Default | What it does |
|---|---|---|---|
| `changed-files` | no | empty | Globs, one per line. Prefix a line with `!` to exclude paths (`.php` files under `.github/` or `*/.github/` are never excluded). An empty string (`''`) is always `changed` when `groups` is also empty. |
| `groups` | no | empty | Named glob groups as JSON (`{"views":["src/views/*"]}`) or simple YAML mapping (`name:` followed by `- glob` lines). Evaluated in one API call. |
| `token` | no | `github.token` | Lists the files of the pull request. See [Permissions](#permissions). |

## Outputs

| Output | Example | What it is |
|---|---|---|
| `changed` | `true` | `true` when the pull request changes a matching file (or any group matches), on non-PR events, and when the API fails or truncates. `false` when the work can be skipped. |
| `groups` | `{"views":true,"scripts":false}` | JSON object mapping each declared group name to a boolean. `{}` when `groups` is not set. |

## The rules

The first row that fits decides:

| Situation | `changed` | `groups` |
|---|---|---|
| Anything but a pull request, such as a push or a manual run | `true` | every group `true` |
| Neither `changed-files` nor `groups` is given | `true` | `{}` |
| The pull request changes 3,000 files or more, or the API fails / times out / returns an incomplete list | `true` | every group `true` |
| The pull request changes the caller workflow file | `true` | every group `true` |
| Files match `changed-files` or one or more groups | `true` | per-group match |
| Nothing matches | `false` | every group `false` |

## The globs

The matching is `globToRegExp` in [`.github/lib/glob.js`](../../lib/glob.js). A glob is matched against the whole path, and `*` also matches `/`, so `*.php` is every PHP file, in any directory. Prefixing a line with `!` excludes matching paths, except `.php` files under `.github/` or nested `*/.github/` directories which are never exempted. A renamed file counts under its old name too.

## Permissions

The job needs `pull-requests: read`:

```yaml
jobs:
  phpstan:
    permissions:
      contents: read
      pull-requests: read
```

`github.token` is the token of the workflow that runs this action, so a repo calling it needs no secret.

## Tests

`tests/actions/changed-files/changes.test.js` covers the rules above against the real Octokit with the network replaced. Run `npm install` once, then `node --test`.
