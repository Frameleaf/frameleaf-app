# Database Migrations

Frameleaf maintains a canonical PostgreSQL 19 schema inside the `public` namespace. Clean databases initialize from `server/src/schema/migrations/0000000000000-FrameleafBaseline.ts`, with execution order defined in `server/src/schema/migrations/ORDER`. Applied revisions are tracked exclusively in `public.frameleaf_migrations` and serialized through `public.frameleaf_migrations_lock`.

Frameleaf Library 1.2.3 establishes the first supported migration baseline: deploy 1.2.3 onto an empty database, and every subsequent release preserves that baseline while providing forward migrations for 1.2.3+ installations.

The canonical baseline consolidates core media tables, Frameleaf feature tables previously held in separate schemas, durable job queue tables, offline-import journals, and transient coordination tables. The schema catalog snapshotter captures all canonical PostgreSQL objects, including standalone SQL helpers not represented by model decorators. Source import copies selected data; it does not copy an Immich migration history or indexes.

Schema generation and verification rely on the vendored `@frameleaf/sql-tools` workspace package—no external runtime download or separate build step is needed. Point `DB_URL` at a disposable PostgreSQL 19 database from an installed checkout and run:

```sh
pnpm --dir server migrations:run
pnpm --dir server migrations:verify-order
pnpm --dir server exec tsx scripts/snapshot-frameleaf-schema-catalog.ts /absolute/path/frameleaf-schema-catalog.json
```

Never alter released migration filenames or shipped SQL in place. Every schema change requires a new migration file, an entry in `ORDER`, and updated generated query/catalog artifacts where applicable. CI enforces both migration ordering and generated SQL parity. Always run schema-generation and reset commands against an isolated test database, as reset commands drop the target schema.

Never edit `public.frameleaf_migrations` manually or roll back the baseline on a live server to mask a schema mismatch—restore a verified backup into a fresh database instead. Treat generated catalog diffs as inputs to review alongside hosted CI checks, not as standalone proof of recovery readiness.
