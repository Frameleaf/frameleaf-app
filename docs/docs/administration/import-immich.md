# One-time offline Immich import

The importer copies content from a stopped Immich installation into a fresh canonical Frameleaf PostgreSQL 19 database. Supported sources are Immich 2.0.0 or later, including Immich 4.0. Older releases are converted as they are read, with the same data fixes later Immich upgrades apply. Releases after 3.2.4 are accepted when the importer knows the type of every column it reads; importing Immich 4.0 needs Frameleaf 2.0.2 or later. Search and face data is always rebuilt by Frameleaf; person sharing added in 3.3 is not imported. Upgrade Immich 1.x to 2.0 or later before importing. This is a one-way data import. Keep the original source database and media as a recovery point.

## Prepare the source and destination

Stop every source writer: API servers, workers, upload clients and maintenance jobs. Keep them stopped through final verification. Use a dedicated source role with SELECT-only privileges and read access to `pg_control_system()` for cluster identity. The role must not own source objects, have write privileges, superuser/BYPASSRLS access or be able to assume a role with those powers. Set its default transaction policy to read-only.

Give this dedicated role effective `pg_read_all_stats` access so preflight can distinguish PostgreSQL autovacuum workers from client sessions. This grants **cluster-wide read-only statistics visibility, including other sessions' activity text**; it is not limited to the imported database. It grants no content-writing authority. Manager provisions this access automatically. For a newly created CLI import role, set `INHERIT` before granting membership (compatible with PostgreSQL 14 and later):

```sql
ALTER ROLE frameleaf_import_reader INHERIT;
GRANT pg_read_all_stats TO frameleaf_import_reader;
```

Use your actual dedicated role name. Verify effective access with `SELECT pg_has_role(current_user, 'pg_read_all_stats', 'USAGE')` on its connection. If an existing PostgreSQL 16+ membership was granted without inheritance, revoke that membership and grant it again after setting `INHERIT`. Client sessions and unknown backend types still block admission; do not disable autovacuum or retry past the refusal. Revoke the statistics membership or disable the dedicated reader when no further import or resume is needed. Manager disables its reader's login after import or cancellation.

Create a fresh Frameleaf PostgreSQL 19 database with the canonical baseline. Do not run destination API or job workers during import. Content tables must be empty; seeded configuration, queue, import-journal and reference tables are handled by the importer.

Pre-copy original and external-library media to distinct destination roots. Target files must be independent verified copies, not aliases or hardlinks to source files. The importer verifies paths, bytes and hashes and does not move, delete, rename or rewrite source media. Make source roots read-only and keep them available until verification completes.

Damaged or incomplete source libraries still import. A photo whose original the source had already lost (shown there as unavailable), whose file changed since the source recorded it, or whose file is outside the mapped folders is kept with its albums, faces and history. Each owner gets a notification listing those files with what the database knows about them, and administrators get the list for every account. After setup, Library Care checks every account: an untracked file in the owner's own upload or library folder with the same bytes becomes the photo's original again, and other untracked photos and videos are added back to their owner's library. Uploading a missing file again also restores it under the same photo instead of being refused as a duplicate. The import still stops when a media folder is empty or missing (usually an unmounted drive) or when a file exists in the source but was not copied.

Credentials belong in environment variables, not configuration files, command arguments or support logs:

- `DB_URL`: fresh Frameleaf destination.
- `FRAMELEAF_IMPORT_SOURCE_URL`: stopped Immich source using the read-only role.

A configuration file identifies the immutable source version, operator source ID, stopped-writer assertion and root mappings:

```json
{
  "version": "3.2.4",
  "sourceId": "offline-library-2026-10",
  "writersStopped": true,
  "mediaRoots": [
    { "source": "/read-only-source/upload", "target": "/frameleaf-copy/upload" },
    { "source": "/read-only-source/external", "target": "/frameleaf-copy/external" }
  ]
}
```

`writersStopped` records your assertion; it does not shut down a source server. Preflight also checks version, migration/catalog shape and a source fingerprint. Restore the source's normal access only after deciding that no further import/resume is needed.

## Run and verify

The current admin CLI exposes:

```sh
frameleaf-admin import-immich preflight --config /path/config.json
frameleaf-admin import-immich run --config /path/config.json
frameleaf-admin import-immich status
frameleaf-admin import-immich resume --config /path/config.json
frameleaf-admin import-immich verify --config /path/config.json
frameleaf-admin import-immich abandon --config /path/config.json
```

Import-changing commands must run with the same destination URL, read-only source URL and configuration. `status` reads the destination journal without source access. `run` refuses an existing journal; `resume` requires the exact original source identity and configuration. Batch rows and checkpoints commit in the same transaction, so interruption does not justify clearing the journal or overwriting destination rows.

The importer preserves source IDs, ownership, password/PIN hashes, locked/hidden and soft-deleted state, albums and roles, partners, shared links, tags, memories, edits and media relationships. It does not copy source migration history, extension indexes, sessions, API keys, server configuration, plugin credentials, temporary streams or job queues. Workflow/plugin definitions, audit/sync history and notifications are outside this content import.

Embedding reuse requires finite values, matching source and destination dimensions, and evidence of the model that produced each stored vector. The supported source schemas do not record that producer identity, so these imports record durable regeneration work for search and face embeddings. Selected model names and optional `embeddings` configuration fields do not establish producer identity. Content and media relationships still import. The fresh Frameleaf baseline uses 768-dimensional search vectors and 512-dimensional face vectors, with its own pgvector HNSW indexes.

`verify` checks mapped rows, permissions, foreign keys, original-file checksums and bytes, the source fingerprint, derived-work journal and index rebuilds before activating the destination. Keep API and worker writers stopped until activation is confirmed. A successful copy phase is not an activated installation.

For an import performed by Frameleaf Manager, offline verification prepares a durable regeneration run for imported metadata, thumbnails, search and face data, including person thumbnails. The first Manager setup releases that run once an application administrator and processing settings are ready. Manager shows its progress and work that needs attention. Processing continues in the background: finishing setup does not mean regeneration is complete. Restarts reuse the same run and its saved progress; canonical Manager recovery retains the original run and recorded import lineage. Failed or cancelled work is not automatically retried just because setup or the server restarts, and unsafe external work is not automatically replayed on recovery. A standalone `import-immich` CLI import does not require Manager setup.

## After the import: identical files, orphans and unused copies

The import keeps the source library's folders as they are. Once it is activated, Frameleaf checks the whole library in the background as one more part of the same run:

- Every original is read again from disk. Older SHA-1 records are upgraded to SHA-256, and your devices keep matching against the SHA-1.
- Identical files are stored once. Files are identical when their SHA-256 and size match. Across people, everyone keeps their own photo, and all of them use the oldest copy. Inside one library, two identical photos become one: the oldest is kept, and the other goes to the Trash, where you can restore it.
- Orphaned files are recovered. These are media files in the storage folders that no photo points at, such as the files the source server listed as untracked. A file that belongs to a missing photo goes back to that photo, and a photo no library has is added for the owner of its folder, in an album called **Recovered Media**. When **Put found photos back by themselves** is off, these files wait under **Photos found on the drive** for a person to decide. Spare copies, damaged files and files in a folder no account uses are not imported.
- Extra copies wait in Unused files until the server owner empties it. Nothing is deleted.

While this runs, **Settings > Library care** shows **Checking your imported library**: files checked, photos merged, photos recovered into Recovered Media and the space moved to Unused files, with Pause and Resume.

External libraries are never touched. In independent-copy mode the source media is not touched either. For an in-place import, Manager first checks that the Frameleaf server can write to every media folder. If one isn't writable, Manager stops before importing anything and names the folder.

A changed source or configuration requires diagnosis, not forcing a checkpoint. Abandoning an import permanently marks that destination inactive. Preserve the journal for diagnosis; dispose of the partial destination explicitly and bootstrap another fresh one if starting over. Source files and database remain unchanged throughout.
