# @frameleaf/sql-tools

Frameleaf's Kysely-based PostgreSQL 19 schema management, catalog reader, schema diff engine, and canonical migration tooling.

## Features

- Decorator-driven schema model registration (`@Table`, `@Column`, `@ForeignKeyColumn`, `@Index`, `@Unique`, `@Check`, `@Trigger`, etc.) and Kysely column type helpers (`Generated`, `Timestamp`, `Int8`).
- Live PostgreSQL 19 catalog reader (`schemaFromDatabase`) capturing tables, columns, identity generation, `pgvector` typmod dimensions, sequences, constraints, indexes, triggers, functions, enums, extensions, and parameters.
- Schema comparison and DDL generation (`schemaDiff`, `schemaDiffToSql`, `schemaDiffToHuman`) with topological dependency ordering and PostgreSQL 19 deparser canonicalization.
- Canonical `ORDER`/`RENAMES`-verified Kysely migration provider (`createMigrationProvider`, `adoptMigrationRenames`), `Migrator`, and the `sql-tools` CLI.

## Development

```bash
pnpm run build
pnpm run check
pnpm run test
```
