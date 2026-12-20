# Frameleaf Help Center

This directory holds the Docusaurus source for Frameleaf's online documentation (`help.frameleaf.app`).

## Setup and Preview

Install workspace dependencies from the repository or `docs/` directory:

```bash
pnpm install
```

Start the local development server on port `3005` with hot reload:

```bash
pnpm run start
```

## Building Static Output

Export the OpenAPI specification into `static/openapi.json` and compile the production site into `build/`:

```bash
pnpm run build
```

## Formatting Verification

Pull requests targeting `main` run the **Docs build** CI workflow, which checks formatting via `pnpm format` and verifies a clean Docusaurus build. Run `pnpm format:fix` before committing documentation edits.
