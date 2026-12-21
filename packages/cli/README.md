# @frameleaf/cli

Command-line interface for uploading, inspecting, migrating, and recovering libraries on a self-hosted Frameleaf server.

Full user documentation is available in the [Frameleaf CLI guide](https://help.frameleaf.app/features/command-line-interface).

## Development

Ensure the OpenAPI specification and `@frameleaf/sdk` workspace package are built before compiling the CLI:

```sh
mise //:open-api
```

### Build and run locally

From `packages/cli`:

```sh
pnpm install
pnpm run build
node dist/index.js --help
```

### Install locally from source

```sh
pnpm run build
pnpm install -g .
```

### Debugging in VS Code

Update the `args` array of the CLI launch configuration in `.vscode/launch.json` with the subcommand and flags you want to inspect, for example:

```json
"args": ["upload", "--help"]
```

## Recovering encrypted Locked files

```sh
frameleaf locked decrypt --library /path/to/library --to /path/to/recovered [--user <name or ID>] [--all]
```

This command decrypts Locked files offline from a copy of your library without requiring a server connection or login. It prompts for your PIN, passphrase, or recovery key without echoing input.

Exit codes:

- `0`: every file decrypted successfully
- `1`: one or more files were damaged and skipped
- `2`: wrong secret, missing key file, or invalid arguments

A PIN configured on a server with a Locked pepper (key file format 2 and later) requires both the key file and the server pepper stored in `FRAMELEAF_IDENTITY_DIR` (by default `<media>/frameleaf/identity/locked-pin-pepper.key`). If the library copy includes `frameleaf/identity/locked-pin-pepper.key`, the CLI reads it automatically; otherwise supply `--pepper-file /path/to/locked-pin-pepper.key` or set the `FRAMELEAF_LOCKED_PEPPER` environment variable. Passphrases and recovery keys do not require the pepper.
