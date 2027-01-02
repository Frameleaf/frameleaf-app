# One-time offline Immich import

This reader accepts Immich 2.0.0 or later, including 4.0. Stable 3.0.0–3.0.3, 3.1.0 and
3.2.0–3.2.4 are frozen and checked exactly. Every stable 2.x release is frozen from
a replay of its own upstream migrations (see "Immich 2.x and data fixes" below).
Later releases are read through the newest frozen shape (see `preflight` below).
It is not an upgrade path, migration runner or upstream synchronization service.
Frameleaf requires its own fresh PostgreSQL 19
canonical public schema and pgvector HNSW indexes.

## Before starting

1. Stop every source Immich API, worker, upload client and maintenance writer.
   Keep them stopped until verification completes. The importer rejects other
   source database client sessions at each preflight, but the operator must also
   prevent reconnects. The `writersStopped` configuration is an explicit offline
   attestation, not a substitute for stopping services.
2. Use a dedicated source role with SELECT on source public tables, no ownership,
   write privileges, superuser/BYPASSRLS membership, or ability to assume such a
   role. Grant that role read access to `pg_control_system()` so the source cluster
   identity can be bound to the journal. It also needs effective `pg_read_all_stats`
   access to distinguish autovacuum from client sessions. This is cluster-wide
   read-only statistics visibility, including session activity text, not a grant
   limited to the source database. For a new dedicated role, set `INHERIT` before
   `GRANT pg_read_all_stats TO role_name` (PostgreSQL 14 compatible), and verify
   `pg_has_role(current_user, 'pg_read_all_stats', 'USAGE')` on its connection.
   Existing non-inheriting memberships on PostgreSQL 16+ must be revoked and
   regranted after setting `INHERIT`. Unknown/client sessions still block import;
   do not disable autovacuum to bypass the check. Revoke membership or disable the
   reader when no further resume is needed. Manager provisions this access and
   disables its reader's login after import or cancellation. Connections enforce
   `default_transaction_read_only=on`. The importer never runs source writes or DDL.
3. Bootstrap a fresh Frameleaf destination. The migration owner installs
   `IMMICH_IMPORT_SCHEMA_SQL`; this command does not adopt an existing library.
   Every content and operational table must be empty. Only the canonical migration
   ledger, seeded queue configuration, import journal and documented reference
   tables may already exist. Start neither the API nor workers during import.
4. Choose the media policy below. For unmanaged imports, make original files
   available read-only at the source roots. Independently copy
   the corresponding files into separate Frameleaf media roots. Read-only source
   mounts are an operator prerequisite; the importer does not inspect mount flags.
   Identical resolved paths, overlapping source/destination trees, and
   hardlinked destination files are refused with
   `DESTINATION_MEDIA_MUST_BE_INDEPENDENT_COPY`. The importer checks every file
   using device/inode identity, link count, resolved containment, complete content
   hashes, and nanosecond modification/change times before and after reading. It never moves, renames, deduplicates, deletes,
   or rewrites files. Library paths need explicit mappings too. Keep destination
   files and root mappings unchanged while importing and verifying; never replace
   them with source bind mounts or hardlinks after activation. Subsequent managed
   storage operations may move or trash destination files, so independent copies
   are required to preserve the offline source as a recovery copy.
5. Inject source credentials as `FRAMELEAF_IMPORT_SOURCE_URL` and destination
   credentials as `DB_URL` through the process environment. Do not put URLs in
   command-line arguments or configuration JSON. This command emits only bounded
   status and classified failures, never raw database errors or source records.

Default and explicit `independent-copy` imports validate every media root before
preflight and again before activation, even with no current media rows. Roots must
be absolute normalized directory paths with unambiguous mappings. Resolved source
and destination trees must be disjoint across all mappings; symlink aliases and
nesting are refused. Existing per-file checksum and independent-inode checks remain.
The separate Manager policy below retains same-path and nested-mount behavior.

## Manager-authoritative in-place imports

Manager uses the same frozen source reader and canonical destination bootstrap.
Its configuration includes `media: {"mode":"manager-in-place", "authority":"frameleaf-manager",
"operationId":"<stable import operation>", "deploymentId":"<managed deployment>"}`.
Every `mediaRoots` entry must use exactly the same absolute normalized `source`
and `target` path. Nested Manager roots select the most specific mount, matching
Docker mount precedence; duplicate destinations are refused. Manager mounts the existing media at those exact container
paths, read-only during import; it does not copy or back up media. Before the import, Manager checks with the
server image and its live mounts that every writable media root is writable by the server (FL-414):
after activation the identical-files run moves extra copies to the file trash and recovers orphans in
place. A folder that is not writable stops the operation before any source grant, naming the folder. Root mappings,
media mode, deployment and operation identity are included in the existing
configuration fingerprint. They cannot change on resume or verification.

Manager must fence all source and destination writers, close its source admin
connection before import, and retain the fence across interrupted operations.
Set `FRAMELEAF_IMPORT_MANAGER_OPERATION_ID` to the same operation identity in the
one-shot importer container. This is an explicit orchestration contract, not a
credential or proof that fencing occurred. Source database read-only-role,
session, structure and content checks still apply unchanged.

In-place verification requires identical resolved paths and device/inode identity,
checks containment, regular-file type and before/after file metadata, and reads no file
content (FL-1146): Manager has stopped Immich and mounts the media read-only, so the
library opens as soon as its rows are in. The source fingerprint includes each present
referenced file's size and nanosecond modification time, so changed media still
invalidates a resumed operation. Device and inode numbers stay out of it because a remount
after a host restart can renumber them; they are compared only within each verification
read, so a replacement with the same size and modification time made between reads is
left to the background checksum scan. Original checksums are compared after activation by
Library Care's full health scan, which first setup runs for every account: a mismatch
is kept and listed there, and smart search, faces and identical-file merging wait for
that scan while metadata and thumbnails start at once (setup bar in the web app).
Independent-copy imports keep full content hashes and checksum verification.
Missing regenerable files are recorded consistently. An original Immich had already lost
(shown there as unavailable), one whose bytes no longer match Immich's checksum, or one
outside every mapped root is still imported, never dropped and never a reason to stop:
verification lists pre-activation findings and notifies the owner (and every administrator,
with the per-account list) with the file name, paths, dates, size, camera and checksum.
For in-place `sha1` and `sha256` originals, content mismatches are detected and listed
by Library Care after activation instead. External `sha1-path` references still have
their recorded path identity checked before activation. An empty or absent root reads
as unmounted and still stops the import, as do copy-safety
failures (symlink escape, shared inode, a file present in Immich but not copied). After
setup, Library Care's full scan covers every account, relinks a lost original to an
untracked file with the same bytes in the owner's own storage, and brings other untracked
media back; uploading the same file again restores a lost original under its photo.
The importer never writes media. After activation Frameleaf becomes the media
writer; restarting Immich against these originals is not a safe rollback.

Invoke `frameleaf-admin import-immich preflight --config /private/import.json`,
then `run` (or `resume` for a partial journal), then `verify`, in the offline
container. The existing admin module initializes the canonical PostgreSQL 19
schema with inactive imports allowed, without starting ordinary API/workers.
Verification retains all six derived-work snapshots (FL-414 adds identical files) and activates the journal before
Manager starts the app. In a Manager `new_import`, all six snapshots commit held in
`enumerating` state, including empty snapshots. Their stable fingerprint-derived run
records `selection.managerSetup` with installation and operation identity,
`preparedAt` after the complete manifest audit, and `startedAt: null`. No worker can
admit this retained work before first setup explicitly releases it. The setup service
requires an admin, the chosen and validated initial ML settings, the matching activated
journal, and all six captured stages; it stamps `startedAt` and releases the held
snapshots atomically. A resumed import preserves that start and never revives cancelled
or attention-required stages.

Manager preparation requires `FRAMELEAF_MANAGER_ORIGIN=new_import`, a valid 12-hex-character
`FRAMELEAF_MANAGER_INSTALLATION`, a non-empty `FRAMELEAF_IMPORT_MANAGER_OPERATION_ID`,
and a supplied configuration whose digest matches the import journal. Default and explicit
independent-copy imports use that same private setup authority and commit their work held.
The in-place policy additionally requires its deployment and operation IDs to match the environment.
First preparation retains that authority; retry requires the same marker and cannot retrofit
one onto previously admitted work. Outside the Manager import profile, default and explicit
independent-copy imports keep their standalone ready-work behavior. `status` requires only
`DB_URL` and reports the journal state for restart reconciliation.

Example configuration (write it to a private file):

```json
{
  "version": "3.2.4",
  "sourceId": "my-offline-library-2026-10",
  "writersStopped": true,
  "mediaRoots": [
    { "source": "/offline/immich/upload", "target": "/frameleaf/upload" },
    { "source": "/offline/external", "target": "/frameleaf/external" }
  ]
}
```

The optional legacy `embeddings` configuration is accepted for restart compatibility
but cannot authorize transfer. Each preflight inspects actual source/destination
vector dimensions and stored selected CLIP/face model names. Stable Immich 3.0–3.2.4
rows do not record their producing model, and selected configuration can differ
from those rows or be overridden by a configuration file. The importer therefore
skips all source CLIP/face vectors and records durable regeneration work, reporting
`SOURCE_PRODUCER_MODEL_UNRECORDED`. This also avoids inserting 512-dimensional CLIP
vectors into a destination configured for 768 dimensions. Face vectors are rebuilt
under the destination's current model too. No source
extension, index, sessions, API keys, migration history, server configuration,
plugin credentials, temporary stream state, or queues are copied. User password
and PIN hashes, IDs, ownership, locked/hidden state, soft deletion, albums and
album roles, partner permissions, shared links, tags, memories, edits and media
metadata are preserved. Instance-level plugin/workflow definitions, notification
history and source audit/sync history are outside this content import.

This is a regenerate-only production path for all frozen releases, not compatible
vector-value transfer. Their `smart_search` rows contain only `assetId, embedding`,
and `face_search` rows only `faceId, embedding`. A compatible dimensionality or
selected model name cannot establish which model produced an old row. Transferring
those values would require independently verifiable provenance tied to the actual
rows and source snapshot; the current frozen sources supply none.

## Commands

Run these through the Frameleaf administration CLI with the offline importer
command module registered:

```text
import-immich preflight --config /private/import.json
import-immich run --config /private/import.json
import-immich status
import-immich resume --config /private/import.json
import-immich verify --config /private/import.json
```

`preflight` selects the newest frozen release at or below the configured version.
When the source migration ledger equals that release's, it compares the
frozen public table/column/type, nullability, default, identity/generated-column,
enum, primary-key, foreign-key, check and unique-index catalog. It rejects dropped,
added or changed structure with `UNKNOWN_SOURCE_SCHEMA`. The one explicit variable
shape is CLIP vector dimension: upstream changes that typmod when its configured
model changes; the actual dimension is inspected and bound to the restart
fingerprint. Vector values still require independent producer evidence to transfer.
Bookkeeping ledgers are checked separately, and only their catalog definitions
are excluded from structural equality. Physical index fillfactor does not alter
constraint semantics and is ignored. Source instance identities, content rows,
structural catalogs and the import configuration are bound to every restart.

A later release (for example 3.3.x) must have a ledger containing every migration
of the selected frozen release, and that release must be the newest frozen one the
ledger contains; otherwise `UNKNOWN_SOURCE_MIGRATIONS`. Every column the importer
reads must still exist with its frozen type or the one Immich 4.0 gave it (see
"Immich 4.0" below), or `UNKNOWN_SOURCE_SCHEMA`. Added
tables, columns, constraints and indexes are not read; the canonical destination
enforces its own constraints. Data the newer release keeps only in added tables is
not imported (3.3 `person_user` person sharing). 3.3 GeoNames country names in
`asset_exif.country` are mapped back to the names Frameleaf's geocoder produces.

### Immich 4.0

Immich 4.0.x is read through the 3.2.4 shape (FL-2556). It changed the type of seven
columns the importer checks. Each is accepted only as the exact type below
(`V4_TYPES` in `schema.ts`), and only for a release that is not frozen; any other
type is still `UNKNOWN_SOURCE_SCHEMA`.

| Column | Frozen type | Immich 4.0 | How its values arrive |
| --- | --- | --- | --- |
| `asset_keyframe.pts`, `accDuration` | `integer[]` | `bigint[]` | exactly; the destination is `bigint[]` |
| `asset_keyframe.totalDuration` | `integer` | `bigint` | exactly; the destination is `bigint` |
| `asset_keyframe.ownDuration` | `integer[]` | `bigint[]` | exactly; a row with a packet duration over the integer limit is not kept |
| `asset_video.bitrate` | `integer` | `bigint` | exactly; over the integer limit becomes 0 (unknown), as Frameleaf's own probe stores it |
| `smart_search.embedding` | `vector(n)` | `halfvec(n)` | never transferred; regenerated |
| `face_search.embedding` | `vector(512)` | `halfvec(512)` | never transferred; regenerated |

- `bigint` values leave the source as text. As JSON numbers, those past 2^53 would lose digits.
- A keyframe row that is not kept is rebuilt by the metadata work every imported video gets.
- Immich 4.0 normalizes an embedding as it converts it, so the values differ from the
  ones its model produced. Regenerating them, as for every other source, avoids that.
- Not read: `album.isPinned`, `asset_video.timeBaseNum` and `isFragmented` (the metadata work
  probes each video again), and unfinished uploads in `asset_upload`.

Manager makes the same check on the running source (`manager/src/gallery-required.ts`, held
equal by `gallery.spec.ts`) and refuses in the review, before it stops Immich, when no importer
can read the source or when the chosen Frameleaf release is too old for Immich 4.0.

### Immich 2.x and data fixes

Older releases are read through read-only SELECT views (`legacy.ts`) that present
their rows in the Immich 3.0.0 column shape and apply the upstream data migrations
the release has not run. Each rule is keyed by the upstream migration that made the
change, so a release that already ran it reads that table directly. The views cover:

- 2.3 junction renames (`albumsId`, `assetsId`, `usersId`, `tagsId`, `sharedLinksId`);
- 2.4/2.6 sidecar and transcoded-video paths moved from `asset` into `asset_file`
  rows, with ids derived from the asset so restarts agree;
- 2.5 width/height from EXIF with orientation swap, and default `isEdited`,
  `isVisible`, `isProgressive`, `isTransparent`, EXIF `tags` and `lockedProperties`;
- 2.6 zero ratings as unrated; 2.6.2 album links without per-asset rows;
- 2.7 `checksumAlgorithm` (`sha1-path` for external assets, otherwise `sha1`);
- 3.0 album owner from `album.ownerId` into `album_user`, text roles, video
  duration from `HH:MM:SS.mmm` to milliseconds, and cross-owner faces dropped
  with their embeddings (a person featuring one loses that cover face);
- 3.0.3 hidden Live Photo stills made visible again;
- 3.2 empty passwords and album descriptions as NULL, ownerless 3.0/3.1 albums and
  their members, assets, activity and links dropped, cross-owner memory assets dropped;
- 3.3 empty OAuth ids as NULL.

### Pre-Frameleaf fork libraries

A library from the fork Frameleaf grew out of has the upstream ledger plus the fork's own
migrations, so it is read like a newer release. When the source has them with their fork types,
the importer also reads album nesting (`album.parentId`, `icon`, `sortOrder`) and smart albums
(`smart_album`, `smart_album_asset`, `smart_album_exclusion`). After the copy it builds
`album_closure` for every album and turns albums that hold other albums into collections unless
a smart album fills them, as `2100000000080-AddAlbumKind` did for an in-place upgrade.

For every source, assets in the upstream Locked folder become `asset_lock` records with stored
visibility `timeline` (`hidden` for a live photo's video), the fork's Mark Sensitive review
becomes a `marked` lock, whole stacks and live photos lock together, and locked media stops being
an album cover or a person's face thumbnail, as in `2100000000320-AddAssetLock`. Verification
accepts exactly those rewrites. The fork-only `asset.is_nsfw` is rebuilt from the copied metadata with the server's own rule
(`deriveIsNsfwFromMetadata`: a review decides, else a successful detection or a high-confidence
description with strong indicators), and
detections become `detected` locks when the source had "hide sensitive detections from the library" switched on, and stay unlocked
otherwise, since only then did the fork hide them.

Tables a release predates (edits before 2.5, OCR before 2.2, the 3.0 audio/video/
keyframe metadata) are skipped and regenerated by the derived-work pass. 2.x sources
are admitted when their ledger and every column the views read match the replayed
catalog; their exact constraint catalogs are not compared. 1.x releases are refused:
upgrade Immich to 2.0 or later first.

Destination admission separately compares the complete live public catalog with
the pinned Frameleaf desired schema, using the owned reader with overrides disabled.
It also independently checks exact PostgreSQL constraint and trigger definitions.
Missing artifacts, reader warnings, missing or extra application objects, and
constraint/trigger drift fail closed with `DESTINATION_SCHEMA_NOT_CANONICAL` even
when the Frameleaf ledger is intact. The check never repairs the destination and
runs again immediately before activation.

The fixtures retain the existing exact-tag 3.1.0 PostgreSQL dump, pinned upstream
migration text and hashes, extracted structural SQL and three complete catalogs.
3.0.x reverses the sole session-column difference; 3.2.x applies the pinned column,
nullability/default and relationship migrations. Hosted PostgreSQL 19 tests restore
this immutable DDL and compare the resulting catalogs for all ten accepted pins.
These tests are authored but were not run locally; their hosted result is required
before claiming qualification.

`run` refuses any existing journal; `resume` requires one and refuses a different
source or changed configuration. Each batch commits rows and its last source key
in the same transaction. A process crash rolls back the active batch. Previously
committed batches are skipped, and deferred nullable cyclic relationships are
restored after their endpoints have been imported. No conflict clause overwrites
existing target content.

`verify` rereads mapped rows and checks exact content/permission values, row
counts, canonical foreign-key relationships, original checksums and mapped file
bytes and independent destination file identities. External `sha1-path` values are
verified against the original source path, then recalculated using the mapped
destination path; the external/library classification stays intact. It checks the source fingerprint again, persists missing derived work,
transfers that journal into one durable run with frozen per-stage selections, and rebuilds
the destination HNSW indexes. `status` reports the retained `derivedRunId`. Journal acknowledgements
are bounded to 250 rows per transaction and require matching retained memberships; a restart
reuses the same run and snapshots, including empty stages. Legacy acknowledgements without
that proof fail closed. Verification creates no hot queue executions and does not wait for workers.
Missing person thumbnails have their own persisted stage, keyed by owner and person
group, alongside the four asset stages. It reuses the canonical thumbnail selector,
retains its selected face and asset root, and verifies that payload on handoff resume.
Ineligible faces remain excluded, and the ordinary thumbnail worker retains its
featured-face, protected-content and publication checks. An empty person stage does
not prevent the run completing. This handoff promises durable repair ownership, not
that rendering has already finished.
FL-414: the run also holds one `IdenticalFilesCheck` item (`itemKey` `identical-files`, payload
`importRunId`), frozen at verify with the other stages and admitted with them, so the importer
still changes no files. Once admitted it starts the identical-files run (FL-413) for this import:
every managed original is read again, SHA-1 records are upgraded, identical files are stored once
(the oldest copy across people; the oldest photo inside one library, the other to the Trash through
a duplicate decision), orphans are recovered into each owner's Recovered Media album, and extra
copies wait in the file trash ("Unused files"). A retried item after that run finished changes
nothing. An empty library still holds this item, because orphans can exist without any asset.
After activation, the coordinator admits manifest work in batches of 250 up to 1,000 live
jobs per queue, refilling when that queue reaches 500. It activates only when every gate has passed;
derived jobs need to be durably retained, not already executed. Worker/API startup must call
`assertImmichImportActivated()` so partial or abandoned imports stay inaccessible.
The integration owner must also keep the CLI bootstrap from starting normal
workers or ordinary user-registration logic.

`import-immich abandon --config /private/import.json` marks a partial destination
permanently inactive. It does not remove content or touch source files. Reclaim an
abandoned destination through an explicit operator database disposal and a fresh
canonical bootstrap; never clear the journal to reuse partial content.

## Noodle Gallery sources

A source with a `gallery_migrations` table, or one Manager names as Noodle Gallery, is read through
the Immich base its upstream migration ledger contains; Gallery's own release number is not used.
`preflight` then reports `sourceKind: "gallery"` and `gallery`: how many rows each read below will carry
(`spaces`, `members` as people in at least one Space, `memberships`, `spacePhotos`, `people`, `favourites`,
`pets`), counted through the read's own SELECT, with `null` for a read this release does not offer (FL-1742).
`run`, `resume` and `verify` end with the same three fields beside the import's status. Manager's review
counts the running source with its copy of these reads (`manager/src/gallery-reads.ts`, held equal by
`gallery.spec.ts`). After the standard library is copied and Locked
media converted, `gallery.ts` reads what Gallery adds (FL-995), each through one read-only SELECT
that is part of the source fingerprint and has its own checkpoint:

| Gallery data                                                             | Becomes in Frameleaf                                                                                                                                                                     |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `shared_space`                                                           | an `album` of kind `space` with its closure row; the cover is the newest photo the Space may show                                                                                        |
| `shared_space_member`                                                    | `album_user`: one owner (Gallery's owner member, its creator first, else its creator), other owners and editors as `editor`, everyone else as `viewer`                                   |
| `shared_space_asset`                                                     | `album_asset`                                                                                                                                                                            |
| `shared_space_person` (named, visible, not a pet)                        | a `shared_space_person` link to the person group most of its faces belong to, under a member of the Space who has that person, with the Space's name for them and a cover from the Space |
| `asset_favorite` on somebody else's photo                                | `asset_favorite`; the owner's own favourite is `asset."isFavorite"`, copied with the photo                                                                                               |
| a named pet (`person_pet`, or `person.type = 'pet'` before Gallery 5.11) | a `pet` with name, species and birthday, a confirmed `pet_observation` for each of the owner's photos Gallery found it in, and its entry among the people hidden                         |

A read is offered only when the source has every column it names. Otherwise that data stays in
the source and is named in `notImported`, with the Gallery data that has no Frameleaf counterpart
yet: albums and libraries linked to Spaces, people shared between accounts, user groups,
Gallery-only adjustments and trims, and clean-up decisions. Verification names those to each
administrator in a notification, and refuses activation unless every Space, member, Space photo,
favourite and pet read from the source has its row. Gallery releases that dropped
`asset."isFavorite"` (between its migrations `1794100000000` and `1798800000000`) are refused as
an unknown schema; updating Gallery restores the column.

`fixtures/structure/gallery-5.11.1.sql` transcribes the Gallery tables read or reported from the
table declarations at tag `v5.11.1`. It is not a dump of a running install.
`test/medium/specs/immich-import/gallery.spec.ts` restores it over the 3.2.0 structure and imports
it end to end through the read-only source role.

## Frozen provenance and tests

`fixtures/frozen-sources.json` records upstream commit IDs for every accepted tag,
deduplicated source table declarations (including multiple tables declared in one
file), explicit column/key/type maps, structural-catalog selectors and exact migration
filename sets. `fixtures/structure/provenance.json` records the base dump, immutable
migration commits and content hashes. No source DDL executes during an import. The
adapter imports only the `CONTENT_TABLES` allowlist and only each table's frozen
columns. Older people become deterministic owner-scoped cluster groups; person
IDs become person-group IDs and face references are remapped accordingly.

Unit tests cover frozen version bounds, legacy conversion, vector model/dimension
checks, read-only admission, schema drift, checksum/path-hash remapping and independent
file/symlink/hardlink failures. `source-schema.spec.ts` qualifies the real PostgreSQL
catalog and rejects constraint/default/nullability mutations.
`test/medium/specs/immich-import/restart.spec.ts` replays the pinned baseline and
ORDER-listed migrations into fresh hosted PG19 databases. Its ten-pin adapter
matrix checks passwords/PINs, album roles, partner and shared-link permissions,
locked/soft-deleted ownership, legacy/current people mappings and independently
copied media. It also exercises a real PostgreSQL transaction failure, durable
checkpoint recovery, inactive/abandoned gates and missing FK/trigger refusal with
the ledger intact, including drift during dispatch. The matrix uses deterministic
source transport/fingerprints and a dispatcher acknowledgement stand-in; it does
not prove real source-role admission, production queue dispatch, password login or
completed ML regeneration. Separate source catalog/admission tests remain required.
These tests require the reviewed frozen artifact bundle and PostgreSQL 19. Source
coverage is distinct from executed validation; retain exact-candidate test results
under the repository validation policy.
