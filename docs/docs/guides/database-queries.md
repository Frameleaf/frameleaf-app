# Useful PostgreSQL Queries

:::danger[Back up before touching the database]
Direct SQL modifications can corrupt library state. Prefer read-only queries whenever possible and keep a verified backup on hand before running any write statement.
:::

:::tip[Opening an interactive `psql` shell]
Connect straight to the database container using the `DB_DATABASE_NAME` and `DB_USERNAME` values from your [`.env` file](/install/environment-variables#database):

```bash
docker exec -it frameleaf_postgres psql --dbname=<DB_DATABASE_NAME> --username=<DB_USERNAME>
```

:::

## Asset lookups

### By original filename or storage path

`"originalFileName"` records the uploaded filename including its extension.

```sql title="Search by original filename"
SELECT * FROM "asset" WHERE "originalFileName" = 'IMG_20250614_184210.jpg';
SELECT * FROM "asset" WHERE "originalFileName" LIKE 'PXL_%';
SELECT * FROM "asset" WHERE "originalFileName" LIKE '%_2023_%';
```

```sql title="Search by storage path"
SELECT * FROM "asset" WHERE "originalPath" = '/data/library/admin/2023/2023-09-03/PXL_2023.jpg';
SELECT * FROM "asset" WHERE "originalPath" LIKE '/data/library/admin/2023/%';
```

### By asset UUID

```sql title="Exact or partial UUID lookup"
SELECT * FROM "asset" WHERE "id" = '3c4d5e6f-7a8b-4c9d-8e1f-2a3b4c5d6e7f';
SELECT * FROM "asset" WHERE "id"::text LIKE '%4c9d8e1f%';
```

### By SHA-1 checksum

Compute a local file's SHA-1 digest with `sha1sum <filename>` before querying:

```sql title="Match or inspect SHA-1 digests"
SELECT encode("checksum", 'hex') AS sha1_hex FROM "asset";
SELECT * FROM "asset" WHERE "checksum" = decode('2fd4e1c67a2d28fced849ee1bb76e7391b93eb12', 'hex');
SELECT * FROM "asset" WHERE "checksum" = '\x2fd4e1c67a2d28fced849ee1bb76e7391b93eb12';
```

```sql title="Find active assets sharing an identical checksum"
SELECT a1."checksum", array_agg(a2."id") AS duplicate_ids
FROM "asset" a1
INNER JOIN "asset" a2
  ON a1."checksum" = a2."checksum"
  AND a1."id" <> a2."id"
  AND a2."deletedAt" IS NULL
WHERE a1."deletedAt" IS NULL
GROUP BY a1."checksum";
```

### By EXIF metadata and size

```sql title="Assets paired with Live Photo video"
SELECT * FROM "asset" WHERE "livePhotoVideoId" IS NOT NULL;
```

```sql title="Assets with descriptions"
SELECT a.*, e."description"
FROM "asset_exif" e
JOIN "asset" a ON a."id" = e."assetId"
WHERE TRIM(e."description") <> '';

SELECT a.*, e."description"
FROM "asset_exif" e
JOIN "asset" a ON a."id" = e."assetId"
WHERE e."description" ILIKE '%keyword%';
```

```sql title="Assets missing EXIF rows"
SELECT a.*
FROM "asset" a
LEFT JOIN "asset_exif" e ON a."id" = e."assetId"
WHERE e."assetId" IS NULL;
```

```sql title="Small files under 100 KB"
SELECT *
FROM "asset" a
JOIN "asset_exif" e ON a."id" = e."assetId"
WHERE e."fileSizeInByte" < 100000
ORDER BY e."fileSizeInByte" ASC;
```

### By media type

```sql title="Filter and aggregate by asset type"
SELECT * FROM "asset" WHERE "type" = 'VIDEO';
SELECT * FROM "asset" WHERE "type" = 'IMAGE';

SELECT "type", COUNT(*) AS total
FROM "asset"
GROUP BY "type";

SELECT u."email", a."type", COUNT(*) AS total
FROM "asset" a
JOIN "user" u ON a."ownerId" = u."id"
GROUP BY a."type", u."email"
ORDER BY u."email";
```

## Tag counts

```sql title="Visible assets per tag (global and per user)"
SELECT t."value" AS tag_name, COUNT(*) AS asset_count
FROM "tag" t
JOIN "tag_asset" ta ON t."id" = ta."tagId"
JOIN "asset" a ON ta."assetId" = a."id"
WHERE a."visibility" <> 'hidden'
GROUP BY t."value"
ORDER BY asset_count DESC;

SELECT t."value" AS tag_name, u."email" AS user_email, COUNT(*) AS asset_count
FROM "tag" t
JOIN "tag_asset" ta ON t."id" = ta."tagId"
JOIN "asset" a ON ta."assetId" = a."id"
JOIN "user" u ON a."ownerId" = u."id"
WHERE a."visibility" <> 'hidden'
GROUP BY t."value", u."email"
ORDER BY asset_count DESC;
```

## User accounts and ownership

```sql title="Inspect users and asset owners"
SELECT * FROM "user";

SELECT u.*
FROM "user" u
JOIN "asset" a ON u."id" = a."ownerId"
WHERE a."id" = 'fa310b01-2f26-4b7a-9042-d578226e021f';
```

## Removing a person cluster

Because person names are not globally unique across accounts, look up the exact `personGroupId` and `ownerId` before deleting:

```sql title="Locate and remove a specific person cluster"
SELECT p."personGroupId", p."ownerId", u."email", p."name"
FROM "person" p
JOIN "user" u ON u."id" = p."ownerId"
WHERE p."name" = 'PersonNameHere';

DELETE FROM "person"
WHERE "personGroupId" = 'person-group-id-from-above'
  AND "ownerId" = 'owner-id-from-above';
```

## System state and files

```sql title="Inspect stored system configuration (when not using config-file)"
SELECT "key", "value" FROM "system_metadata" WHERE "key" = 'system-config';
```

_(Applies only when not managing settings via a [configuration file](/install/config-file).)_

```sql title="Timeline assets missing thumbnails or previews"
SELECT *
FROM "asset" a
WHERE (
  NOT EXISTS (
    SELECT 1 FROM "asset_file" af
    WHERE af."assetId" = a."id" AND af."type" = 'thumbnail'
  )
  OR NOT EXISTS (
    SELECT 1 FROM "asset_file" af
    WHERE af."assetId" = a."id" AND af."type" = 'preview'
  )
)
AND a."visibility" = 'timeline';
```

```sql title="Check failed storage-template moves"
SELECT * FROM "move_history";
```

## Rotating the PostgreSQL password

```sql title="Update database role password"
ALTER USER <DB_USERNAME> WITH ENCRYPTED PASSWORD 'new-strong-password';
```
