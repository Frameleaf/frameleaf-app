# Pull Request Checklist

Before opening a pull request against `main`, run the checks corresponding to every subsystem you touched. If you prefer not to install local toolchains, you can execute most commands inside the repository's [Dev Container](./devcontainers.md) (note that nested Docker `mise` tasks like `mise dev` still require a host Docker daemon).

## Web Frontend Checks {#web-checks}

- [ ] `mise //web:lint` (ESLint)
- [ ] `mise //web:format` (Prettier)
- [ ] `mise //web:check-svelte` (SvelteKit type check)
- [ ] `mise //web:check-typescript` (`tsc`)
- [ ] `mise //web:test` (Vitest unit suite)

:::tip Run all web checks at once
Run `mise //web:checklist` to execute the full web verification suite, or use `mise //web:lint-fix` and `mise //web:format-fix` to auto-fix style issues.
:::

## Web UI State Conventions {#web-empty-loading-saved-and-failed-states}

All Frameleaf web views must share consistent empty, loading, saving, and error primitives from `web/src/lib/components/frameleaf/` instead of introducing one-off markup:

| UI State                                 | Required Component / Pattern                                                                                     |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Empty full page                          | `EmptyState`: icon, concise explanation of what appears here and how to populate it, at most one primary action. |
| Empty page section                       | `EmptyRow`: single-line message with at most one action, keeping surrounding layout stable.                      |
| Loading list or grid                     | `ListSkeleton`, `GridSkeleton`, or `Skeleton`—never a bare spinner or `"Loading…"` string.                       |
| Active button submission                 | Disable the button and pass `loading` on `@frameleaf/ui`'s `Button` without shifting surrounding layout.         |
| Saved field or setting                   | Inline `StatusLine` beside the control (`Saving…` → `Saved` or failure explanation)—no toast.                    |
| Background completion or undoable action | Toast via `toastManager` (or `toastUndo` from `$lib/frameleaf/toast` when undo is supported).                    |
| Failed data fetch for a page or section  | `InlineError` with `onRetry` replacing the failed region—never a toast or blank container.                       |
| Failed user action                       | Toast describing both what failed and why using `handleError(error, $t('…'))`—never fail silently.               |

- [ ] Every new or updated view uses the shared state components above.
- [ ] Layout spacing uses `--fl-space-*` tokens (`1–6`, `8`, `10`, `12`, `16`) and colors use `--fl-*` semantic role tokens rather than hardcoded hex values.

## Documentation Checks {#documentation}

- [ ] `mise //docs:format` (Prettier formatting check; auto-fix with `mise //docs:format-fix`)
- [ ] Add redirect entries in `docs/static/_redirects` whenever a documentation page is moved, renamed, or removed.

## Server Checks {#server-checks}

- [ ] `mise //server:lint` (ESLint)
- [ ] `mise //server:format` (Prettier)
- [ ] `mise //server:check` (TypeScript type check)
- [ ] `mise //server:test` (unit tests)

:::tip Run all server checks at once
Use `mise //server:checklist`, and auto-fix formatting or lint issues with `mise //server:lint-fix` and `mise //server:format-fix`.
:::

## Machine Learning Checks {#machine-learning-checklist}

- [ ] `mise //machine-learning:lint` (`ruff`)
- [ ] `mise //machine-learning:format` (`ruff`)
- [ ] `mise //machine-learning:check` (`mypy`)
- [ ] `mise //machine-learning:test` (`pytest`)

:::tip Run all ML checks at once
Run `mise //machine-learning:checklist` to execute every Python check sequentially.
:::

## OpenAPI Specification and SDK {#openapi}

Whenever server routes or DTOs change, rebuild the server and regenerate `open-api/frameleaf-openapi.json` and the TypeScript SDK rather than editing generated files by hand. See [API Reference and SDK Generation](/api.md).

## Database Migrations {#database-migrations}

Any change under `server/src/schema` requires a matching migration and updated `ORDER` manifest. See [Database Migrations](/developer/database-migrations.md).
