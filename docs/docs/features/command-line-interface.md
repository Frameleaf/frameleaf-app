# Command-Line Interface

Frameleaf ships a command-line tool (`frameleaf`) for scripting bulk imports, inspecting server status, and migrating user libraries directly from your terminal.

## Capabilities

- Batch-upload photo and video directories to a Frameleaf server
- Query server version and status details
- Transfer a user's full library between two Frameleaf instances using `frameleaf migrate` (see [Server migration](/administration/server-migration))

:::tip[Importing from Google Photos Takeout]
For Google Photos Takeout archives, use the built-in [Import Google Photos](/features/google-photos-import) workflow in the Frameleaf web interface rather than uploading the archive with the CLI.
:::

## Prerequisites

- Node.js 22 or newer
- `pnpm` or `npm` (alternatively, run the prebuilt Docker image documented below)

## Building the CLI from source

The CLI lives in the repository's `@frameleaf/cli` workspace package. Inside a checkout of `frameleaf-app`, build the SDK and CLI packages:

```bash
pnpm install --frozen-lockfile && \
  pnpm --filter @frameleaf/sdk build && \
  pnpm --filter @frameleaf/cli build
node packages/cli/bin/frameleaf --help
```

Once built, `@frameleaf/cli` exposes the `frameleaf` executable.

## Running with Docker

When Node.js is not installed locally, use the published container image instead.

Store your server endpoint and API key in a dedicated environment file so credentials never appear in shell history or process listings. Place `frameleaf-cli.env` outside any Git repository (or add it to `.gitignore` beforehand) and lock down its permissions with `chmod 600 frameleaf-cli.env`:

```env
FRAMELEAF_INSTANCE_URL=https://your-frameleaf-server/api
FRAMELEAF_API_KEY=your-api-key
```

Mount your media folder read-only and pass the environment file to the container:

```bash
docker run --rm -it \
  -v "$(pwd)":/import:ro \
  --env-file frameleaf-cli.env \
  ghcr.io/frameleaf/frameleaf-cli:latest
```

The container entrypoint invokes `frameleaf` directly, so any subcommand and flags can be appended to the command:

```bash
docker run --rm -it \
  -v "$(pwd)":/import:ro \
  --env-file frameleaf-cli.env \
  ghcr.io/frameleaf/frameleaf-cli:latest \
  upload --album --concurrency 5 --recursive /import/directory/
```

## Command reference

<details>
<summary>Top-level options and subcommands</summary>

```text
frameleaf [options] [command]

Global options:
  -V, --version                       Print the CLI version
  -d, --config-directory <directory>  Folder for auth.yml (default: "~/.config/frameleaf/", env: FRAMELEAF_CONFIG_DIR)
  -u, --url [url]                     Target Frameleaf API URL (env: FRAMELEAF_INSTANCE_URL)
  -k, --key [key]                     Account API key (env: FRAMELEAF_API_KEY)
  -h, --help                          Show command help

Subcommands:
  login|login-key <url> <key>         Save an API key for the target server
  logout                              Delete saved CLI credentials
  server-info                         Print server build and version metadata
  upload [options] [paths...]         Upload files or folders to the library
  migrate [options]                   Copy a user library from one Frameleaf server to another
  help [command]                      Show help for a specific subcommand
```

</details>

Give `--url` and `--key` together, or neither to use the saved sign-in. With only one of them, the command stops with an error.

### Upload flags and environment variables

Every `frameleaf upload` flag can also be supplied through a matching `FRAMELEAF_*` environment variable.

<details>
<summary>All upload options</summary>

```text
frameleaf upload [paths...] [options]

Positional arguments:
  paths                       File or directory paths to import

Flags:
  -r, --recursive             Traverse nested folders (default: false, env: FRAMELEAF_RECURSIVE)
  -i, --ignore <pattern>      Skip paths matching glob pattern(s) (env: FRAMELEAF_IGNORE_PATHS)
  --skip-hash                 Skip local pre-upload hashing (default: false, env: FRAMELEAF_SKIP_HASH)
  -H, --include-hidden        Include dotfiles and hidden directories (default: false, env: FRAMELEAF_INCLUDE_HIDDEN)
  -a, --album                 Create albums named after each parent folder (default: false, env: FRAMELEAF_AUTO_CREATE_ALBUM)
  -A, --album-name <name>     Assign all uploaded items to one album (env: FRAMELEAF_ALBUM_NAME)
  --visibility <visibility>   Initial visibility: archive, timeline, hidden, or locked (env: FRAMELEAF_VISIBILITY)
  -n, --dry-run               Preview actions without uploading (default: false, env: FRAMELEAF_DRY_RUN)
  -c, --concurrency <number>  Parallel upload count (default: 4, env: FRAMELEAF_UPLOAD_CONCURRENCY)
  -j, --json-output           Emit structured JSON summary (default: false, env: FRAMELEAF_JSON_OUTPUT)
  --delete                    Remove local files once uploaded (env: FRAMELEAF_DELETE_ASSETS)
  --delete-duplicates         Remove local files already present on the server (env: FRAMELEAF_DELETE_DUPLICATES)
  --no-progress               Disable terminal progress bars (env: FRAMELEAF_PROGRESS_BAR)
  --watch                     Monitor paths and upload newly added files (default: false, env: FRAMELEAF_WATCH_CHANGES)
  --help                      Show upload help
```

</details>

## Common workflows

### Authenticate with your server

Save your server URL and API key locally:

```bash
frameleaf login http://192.168.1.216:2283/api YOUR_API_KEY
```

Credentials are written to `auth.yml` inside `~/.config/frameleaf/` (override with `-d` or `FRAMELEAF_CONFIG_DIR`). Protect this file and run `frameleaf logout` or delete `auth.yml` when finished on shared machines.

### Upload files and directories

Upload specific files:

```bash
frameleaf upload photo-1.jpg photo-2.jpg
```

Include subdirectories recursively with `--recursive`:

```bash
frameleaf upload --recursive ./photos/
```

Preview what would be uploaded without modifying the server using `--dry-run`:

```bash
frameleaf upload --dry-run --recursive ./photos/
```

### Deduplication and hashing

By default the CLI hashes each file locally before sending it so duplicates are skipped early. On fast local networks with brand-new files, `--skip-hash` bypasses client-side hashing while still relying on Frameleaf's server-side hash deduplication:

```bash
frameleaf upload --skip-hash --recursive ./photos/
```

### Album assignment

Automatically create an album for each subfolder using `--album`:

```bash
frameleaf upload --album --recursive ./trips/
```

Or place every uploaded item into one named album with `--album-name`:

```bash
frameleaf upload --album-name "Summer Holiday" --recursive ./holiday-photos/
```

### Filtering, hidden files, and visibility

Skip unwanted files using one or more glob patterns via `--ignore` (see [External Libraries](/features/libraries) for glob syntax details):

```bash
frameleaf upload --ignore "**/Raw/**" --recursive ./photos/
frameleaf upload --ignore "**/Raw/**" "**/*.tif" --recursive ./photos/
```

Hidden files and folders are omitted unless `--include-hidden` is passed:

```bash
frameleaf upload --include-hidden --recursive ./photos/
```

Control where uploaded items land by setting `--visibility` to `archive`, `timeline`, `hidden`, or `locked`:

```bash
frameleaf upload --visibility archive --recursive ./old-scans/
```

### Scripting with JSON output

Passing `--json-output` prints a JSON payload with `newFiles`, `duplicates`, and `newAssets`. Because startup log lines precede the JSON block, strip the leading lines before piping to `jq`:

```bash
frameleaf upload --dry-run --json-output ./photos | tail -n +6 | jq '.newFiles[]'
```

## Generating an API key

Create a scoped API key in the Frameleaf web interface:

1. Navigate to **Settings → Access & security → API keys**.
2. Choose **Create API key**.
3. Enter a descriptive name and grant either full access or the minimal permissions needed for your CLI tasks.
4. Confirm and copy the generated token immediately, as it is displayed only once.
