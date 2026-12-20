# Contributing to Frameleaf

Thank you for your interest in contributing to Frameleaf. Every bug report, documentation improvement, translation update, and code change helps make the project better.

## Development setup

Start with the [development setup guide](https://help.frameleaf.app/developer/setup) or use the provided [Devcontainers configuration](https://help.frameleaf.app/developer/devcontainers).
For system layout, database schema migrations, OpenAPI generation, and service conventions, refer to the [developer architecture docs](https://help.frameleaf.app/developer/architecture).

## Pull request guidelines

Keep each pull request tightly scoped to a single change so reviews stay clear and fast. Before undertaking substantial architectural changes or new feature work, open a topic in [GitHub Discussions](https://github.com/Frameleaf/frameleaf-app/discussions) to align on design and scope. Complete all sections of the pull request template when submitting changes.

## Choosing tasks and filing issues

Browse open issues and discussions tagged `good-first-issue` for well-defined starter tasks, or ask in [GitHub Discussions](https://github.com/Frameleaf/frameleaf-app/discussions) for recommendations.

Issues are generally not pre-assigned to new contributors. If you plan to invest significant effort on an issue, comment first to avoid duplicate work.

### Reporting defects

If you discover a bug that is not yet tracked, submit a new report in [GitHub Issues](https://github.com/Frameleaf/frameleaf-app/issues) and complete every section of the bug report form so maintainers can reproduce the problem.

## Generative AI policy

Do not submit pull requests authored with an LLM unless you completely understand, review, and verify every line changed. Even small edits can carry subtle side effects, and PRs whose authors cannot explain or validate their changes will not be reviewed.

Using an LLM strictly to translate a pull request title or description is acceptable, provided you follow the PR template and keep the summary brief.

Automated or LLM-generated submissions targeting `good-first-issue` items are not accepted; those issues are reserved for contributors learning the codebase and automated PRs against them will be closed.

Concealing LLM usage, low-effort contribution farming, or repeated violations of repository automation policies may result in a block at maintainer discretion.

## Other ways to help

Code is only one part of the project:

### Localization and translations

Localization catalogues live under `i18n/`. Pull requests with fixes or expanded translations are always welcome.

### Community help

Answering setup and usage questions in [GitHub Discussions](https://github.com/Frameleaf/frameleaf-app/discussions) is a direct and valuable contribution.

## Repository and commit hygiene

Keep agent skills, plugins, local caches, session state, plans, audit reports, handoffs, private exports, credentials, and user media outside Git or in ignored local paths. Never force-add ignored files. Application code, tests, reviewed documentation, and required license/provenance notices belong in source control.

Before creating a commit, check `git diff --cached --name-status` and run `bash .github/check-repository-hygiene.sh`. CI enforces the same hygiene check and rejects tracked ignored files (including force-added files). Review `AGENTS.md` for full repository rules.
