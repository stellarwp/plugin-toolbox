# push-translations

Pushes a plugin's POT file to the shared GlotPress site, translations.stellarwp.com, and imports
its strings into a project. What the import printed comes back as an output.

A project at the top level of the site:

```yaml
- uses: stellarwp/plugin-toolbox/.github/actions/push-translations@v1
  id: translations
  with:
    project: my-plugin
    remote-folder: my-brand
    host: ${{ secrets.TRANSLATIONS_DEPLOY_HOST }}
    user: ${{ secrets.TRANSLATIONS_DEPLOY_USER }}
    ssh-key: ${{ secrets.TRANSLATIONS_DEPLOY_SSH_KEY }}
    pot-location: ${{ secrets.TRANSLATIONS_DEPLOY_POT_LOCATION }}

- run: echo "$RESULT"
  env:
    RESULT: ${{ steps.translations.outputs.glotpress-result }}
```

A project under a parent project:

```yaml
- uses: stellarwp/plugin-toolbox/.github/actions/push-translations@v1
  with:
    project: my-brand/my-plugin
    remote-folder: my-brand
    host: ${{ secrets.TRANSLATIONS_DEPLOY_HOST }}
    user: ${{ secrets.TRANSLATIONS_DEPLOY_USER }}
    ssh-key: ${{ secrets.TRANSLATIONS_DEPLOY_SSH_KEY }}
    pot-location: ${{ secrets.TRANSLATIONS_DEPLOY_POT_LOCATION }}
```

A composite action cannot read secrets, so the caller passes them. Generate the POT before this
step: the action only sends the file.

With `pot-path` empty, the POT is `<Domain Path>/<Text Domain>.pot`, read from the header of the
plugin file: the first PHP file at the top of the checkout with a `Plugin Name` header in its first
8 KiB. Leading and trailing slashes on `Domain Path` are dropped, so `/languages/` gives
`languages/my-plugin.pot` for a `my-plugin` Text Domain. Pass `pot-path` for a POT that is somewhere else or named differently.

## After generate-pot

[generate-pot](../generate-pot) reports the POT it wrote as its `pot-path` output, relative to its
`working-directory`. Pass both on, so this action sends that file:

```yaml
- id: pot
  uses: stellarwp/plugin-toolbox/.github/actions/generate-pot@v1
  with:
    working-directory: plugin

- if: steps.pot.outputs.changed == 'yes'
  uses: stellarwp/plugin-toolbox/.github/actions/push-translations@v1
  with:
    working-directory: plugin
    pot-path: ${{ steps.pot.outputs.pot-path }}
    project: my-plugin
    remote-folder: my-brand
    host: ${{ secrets.TRANSLATIONS_DEPLOY_HOST }}
    user: ${{ secrets.TRANSLATIONS_DEPLOY_USER }}
    ssh-key: ${{ secrets.TRANSLATIONS_DEPLOY_SSH_KEY }}
    pot-location: ${{ secrets.TRANSLATIONS_DEPLOY_POT_LOCATION }}
```

An empty `pot-path` here names the same file only when generate-pot ran with its `domain` and
`source-path` inputs unset: this action reads the `Text Domain` of the plugin file at the top of the
checkout, and takes no such inputs.

`working-directory` is a directory inside the workspace, relative to it or absolute. `pot-path` and
the plugin file are read there. The copy step runs in a container that sees only the workspace, so a
checkout outside it is refused.

## One run at a time per project

Every run copies the POT to the same path on the server, `<pot-location>/<remote-folder>/<file>.pot`,
and imports that path into the same project. Two runs at once can import each other's file, or
import an older POT after a newer one. A composite action cannot set `concurrency`, so the job that
uses it does, with a group named after the project:

```yaml
jobs:
  translations:
    runs-on: ubuntu-latest
    concurrency:
      group: push-translations-my-plugin
      cancel-in-progress: false
```

GitHub runs the jobs of a group one at a time, so two imports never overlap. It does not order them
by commit: a job that reaches the group later runs later, even when it holds an older POT, and of
the jobs waiting only the one that arrived last is kept. Run the push from the commit you release,
after the steps that generate the POT, so the last job to reach the group holds the newest POT. A
group holds jobs of one repository only, so push a project from one repository.

## What it does

1. Checks every input and names the build: a random id of 32 hex characters.
2. Copies the POT to `<pot-location>/<remote-folder>/` with rsync, under the name it has in the
   repository.
3. Over ssh, in `site-directory`, runs
   `wp glotpress import-originals <project> <pot-location>/<remote-folder>/<file>.pot` and writes
   what it prints to `bot-output/<file>-<build id>`.
4. Reads that file back from `result-url` over https, sets it as `glotpress-result` and adds it to
   the job summary.
5. Deletes the file from the server. This runs even when the import or the read failed.

The file is public while it exists, between steps 3 and 5. Its name ends in a random build id,
which the action masks before any step uses it, so the run log shows `***` in its place and the
job summary does not name the file. It holds only what the import printed: counts of the strings
added, updated, fuzzied and obsoleted.

## What the server needs

- The `user` can log in with `ssh-key`, and its public key is in `authorized_keys`.
- `rsync` on the server, and `<pot-location>` existing and writable. rsync creates
  `<remote-folder>` when it is missing, not the directories above it.
- WP-CLI as `wp` on the path of a non-interactive shell, and the GlotPress site in
  `site-directory`, with the `glotpress import-originals` command.
- The project exists in GlotPress. The import does not create one.
- `site-directory/bot-output/` is served at `result-url`. The action creates the directory.

## What it refuses

Before anything is sent, with the input named in the message:

- An empty `project`, `remote-folder`, `host`, `user`, `ssh-key` or `pot-location`. A
  secret the repository does not have arrives empty, so this is how a missing secret shows.
- Any path whose parts are not letters, digits, `.`, `_` and `-`, or that has a part starting with
  `.` or `-`. That rules out spaces, quotes, `;`, `|`, `$`, backticks, `..`, `~` and a value that
  would be read as a command option.
- `project` or `remote-folder` that starts with `/`.
- `pot-path` that is absolute or does not end in `.pot`, given or read from the plugin header.
- `working-directory` that is not a directory, or is outside the workspace.
- An empty `pot-path` when no plugin file is found, or its header has no `Text Domain` or no
  `Domain Path`.
- `pot-location` that is not absolute.
- `host` that is not a host name or an IPv4 address, and `user` that is not a plain user name.
- `result-url` that is not `https://`, or that has a query, a port or credentials.

A refused `host`, `user` or `pot-location` is named without its value, since it comes from a
secret.

## Inputs

| Input | Required | Default | What it does |
|---|---|---|---|
| `project` | yes | | The GlotPress project path: `my-plugin`, or `my-brand/my-plugin` under a parent |
| `pot-path` | no | `<Domain Path>/<Text Domain>.pot` from the plugin header | The POT file, relative to the checkout |
| `working-directory` | no | the workspace | Where the repository is checked out: a directory inside the workspace, relative to it or absolute, e.g. `plugin` |
| `remote-folder` | yes | | The folder under `pot-location` the POT is copied to, e.g. `my-brand` |
| `host` | yes | | The server to connect to |
| `user` | yes | | The user to connect as |
| `ssh-key` | yes | | The private key of `user` |
| `pot-location` | yes | | The directory on the server that holds the POT folders, absolute |
| `site-directory` | no | `translations.stellarwp.com/html/` | The GlotPress site on the server, absolute or relative to the home of `user` |
| `result-url` | no | `https://translations.stellarwp.com/bot-output/` | The public URL of `bot-output/` in `site-directory` |

A trailing `/` on a folder, a directory or the URL is optional.

## Outputs

| Output | Example | What it is |
|---|---|---|
| `glotpress-result` | `1 new strings added, 0 updated, 0 fuzzied, and 0 obsoleted.` | What `wp glotpress import-originals` printed. Text from the server: pass it to a script through `env`, never inside `run:` |
| `project` | `my-brand/my-plugin` | The project the strings were imported into |

## How it runs

Two [actions/github-script](https://github.com/actions/github-script) steps run
[`push-translations.js`](./push-translations.js). The first checks the inputs and sets the values
the later steps use. The second reads the import output back over https and sets it as the
`glotpress-result` output. Inputs reach both through `process.env`, never by being interpolated.

The copy and the two ssh steps are third-party actions,
[burnett01/rsync-deployments](https://github.com/Burnett01/rsync-deployments) and
[appleboy/ssh-action](https://github.com/appleboy/ssh-action), pinned to a full commit SHA because
they receive the deploy key. The rsync action builds a shell command from the paths, the host and
the user, which is why all of them are checked. The remote script holds no value: the checked
values reach the remote shell as environment variables, through the ssh action's `envs`.

`tests/actions/push-translations/push-translations.test.js` covers the check, with the two shapes
above and the refusals, and the read of the import output. Run `npm install` once, then `node --test`.
