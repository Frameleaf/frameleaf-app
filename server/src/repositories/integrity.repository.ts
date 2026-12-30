import { Injectable } from '@nestjs/common';
import { type Insertable, type Kysely, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import type { InteractiveAdmissionSource } from 'src/repositories/studio-source-admission.js';
import { EXTERNAL_SCAN_CHECKSUM } from 'src/constants.js';
import { DummyValue, GenerateSql } from 'src/decorators.js';
import { AuthDto } from 'src/dtos/auth.dto.js';
import { AssetFileType, AssetStatus, ChecksumAlgorithm, IntegrityReport, MediaHealthCategory } from 'src/enum.js';
import { AssetLocalEffectRepository } from 'src/repositories/asset-local-effect.repository.js';
import { KEPT_STATUSES, recentlyVerified, unreadableWhenAdded } from 'src/repositories/media-health.repository.js';
import { countPathReferences } from 'src/repositories/physical-file.repository.js';
import { DB } from 'src/schema/index.js';
import { IntegrityReportTable } from 'src/schema/tables/integrity-report.table.js';
import { IntegrityVerificationResult } from 'src/schema/tables/safety-proof.table.js';
import { isMotionOfLockedStill, withHiddenContentFilter } from 'src/utils/database.js';
import { isNotLocked } from 'src/utils/locked.js';

export type ReportPaginationOptions = {
  cursor?: string;
  limit: number;
};

type VerificationRecordInput = {
  assetId: string;
  originalPath: string;
  expectedChecksum: Buffer;
  checksumAlgorithm: string | null;
  actualSha256: string | null;
  result: IntegrityVerificationResult;
};

type MissingFileRow = {
  path: string;
  reportId: string | null;
} & ({ assetId: string; fileAssetId: null } | { assetId: null; fileAssetId: string });

type UnifiedScanRow = MissingFileRow & { libraryId: string | null };

/**
 * Excludes integrity reports for assets whose owner explicitly kept the matching missing/corrupt
 * health finding as-is (`fixState = 'left-as-is'`) while guarded by `KEPT_STATUSES`.
 */
const excludeKeptReport = (tableAlias: 'r' | 'integrity_report') => sql<boolean>`NOT EXISTS (
  SELECT 1 FROM public.asset_health kept
  WHERE kept."assetId" = ${sql.ref(`${tableAlias}.assetId`)}
    AND kept.category = CASE ${sql.ref(`${tableAlias}.type`)}
      WHEN ${sql.lit(IntegrityReport.MissingFile)} THEN 'missing'
      WHEN ${sql.lit(IntegrityReport.ChecksumFail)} THEN 'corrupt'
    END
    AND kept.evidence->>'fixState' = 'left-as-is'
    AND kept."resolvedAt" IS NULL
    AND kept."dismissedAt" IS NULL
    AND kept.status IN (${sql.join(KEPT_STATUSES.map((status) => sql.lit(status)))})
)`;

const resolvedAssetSha256 = () => sql<string | null>`CASE
  WHEN asset."checksumAlgorithm" = ${ChecksumAlgorithm.sha256File} THEN encode(asset.checksum, 'hex')
  WHEN asset."checksumAlgorithm" = ${ChecksumAlgorithm.sha1File} THEN (
    SELECT encode(c.sha256, 'hex') FROM public.asset_checksum c
    WHERE c."assetId" = asset.id
      AND c.sha1 = asset.checksum
      AND asset."originalPath" = ANY(c."verifiedPaths")
  )
  WHEN asset."checksumAlgorithm" = ${ChecksumAlgorithm.sha1Path} THEN (
    SELECT encode(c.sha256, 'hex') FROM public.asset_checksum c
    WHERE c."assetId" = asset.id
      AND asset."originalPath" = ANY(c."verifiedPaths")
      AND c.evidence ->> 'source' IN (${EXTERNAL_SCAN_CHECKSUM}, 'recovery')
  )
  ELSE NULL
END`;

const deduplicateReports = (
  dto: Insertable<IntegrityReportTable> | Insertable<IntegrityReportTable>[],
): Insertable<IntegrityReportTable> | Insertable<IntegrityReportTable>[] => {
  if (!Array.isArray(dto)) {
    return dto;
  }
  const latestByKey = new Map<string, Insertable<IntegrityReportTable>>();
  for (const entry of dto) {
    latestByKey.set(JSON.stringify([entry.type, entry.path]), entry);
  }
  return latestByKey.values().toArray();
};

@Injectable()
export class IntegrityRepository {
  constructor(
    @InjectKysely()
    private db: Kysely<DB>,
  ) {}

  /** Returns source-owner revocation epochs independently of the requesting account. */
  sourceEpochs(ids: string[]) {
    return AssetLocalEffectRepository.sourceEpochs(this.db, ids);
  }

  /** Snapshots owner and local-effect stream coordinates together before async admission checks. */
  async interactiveAdmissionViews(ids: string[]): Promise<InteractiveAdmissionSource[]> {
    if (ids.length === 0) {
      return [];
    }

    const sortedIds = [...new Set(ids)].sort();
    const { rows } = await sql<InteractiveAdmissionSource>`
      SELECT
        a.id AS "assetId",
        a."ownerId",
        s."streamEpoch",
        coalesce(s."nextSequence" - 1, 0)::text AS sequence
      FROM asset a
      LEFT JOIN asset_local_effect_stream s ON s."ownerId" = a."ownerId"
      WHERE a.id = ANY(${sortedIds}::uuid[])
      ORDER BY a.id
    `.execute(this.db);

    return rows;
  }

  /** Active owned-library safety query applying lock and hidden-content access rules. */
  getSafetyQuery(auth: AuthDto, hashes?: string[]) {
    return this.getLifecycleSafetyQuery(auth, AssetStatus.Active, hashes);
  }

  /** Lifecycle safety query supporting both active and trashed scopes with owner privacy filters. */
  getLifecycleSafetyQuery(auth: AuthDto, status: AssetStatus.Active | AssetStatus.Trashed, hashes?: string[]) {
    const privacyPref = auth.hiddenContent ?? auth.hideNsfwAssets;
    const filterConfig =
      typeof privacyPref === 'object' ? { hiddenContent: privacyPref } : privacyPref ? { excludeNsfw: true } : {};

    return this.getOwnedOriginalSafetyQuery(auth.user.id, hashes, status)
      .$if(!auth.session?.hasElevatedPermission, (qb) =>
        qb.where(isNotLocked('asset')).where((eb) => eb.not(isMotionOfLockedStill(eb))),
      )
      .$call((qb) => withHiddenContentFilter(qb, filterConfig));
  }

  /** Structural ownership and integrity query without viewer privacy predicates. */
  getOwnedOriginalSafetyQuery(
    ownerId: string,
    hashes?: string[],
    status: AssetStatus.Active | AssetStatus.Trashed = AssetStatus.Active,
  ) {
    const sha256Expr = resolvedAssetSha256();

    return this.db
      .selectFrom('asset')
      .leftJoin('library', 'library.id', 'asset.libraryId')
      .leftJoin('asset_integrity_verification as integrity', (join) =>
        join
          .onRef('integrity.assetId', '=', 'asset.id')
          .onRef('integrity.originalPath', '=', 'asset.originalPath')
          .onRef('integrity.expectedChecksum', '=', 'asset.checksum')
          .on(sql<boolean>`integrity."checksumAlgorithm" IS NOT DISTINCT FROM asset."checksumAlgorithm"::text`),
      )
      .where('asset.ownerId', '=', ownerId)
      .where('asset.deletedAt', status === AssetStatus.Active ? 'is' : 'is not', null)
      .where('asset.status', '=', status)
      .where('library.deletedAt', 'is', null)
      .$if(hashes !== undefined, (qb) => qb.where(sha256Expr, 'in', hashes!))
      .select([
        'asset.id',
        'asset.createdAt as onServerSince',
        'asset.isOffline',
        'integrity.checkedAt as lastIntegrityAt',
        'integrity.result as integrityResult',
        sha256Expr.as('sha256'),
      ]);
  }

  /** Records a checksum verification only if the asset's stored path, checksum, and algorithm still match. */
  @GenerateSql({
    params: [
      {
        assetId: DummyValue.UUID,
        originalPath: DummyValue.STRING,
        expectedChecksum: DummyValue.BUFFER,
        checksumAlgorithm: 'sha256-file',
        actualSha256: DummyValue.STRING,
        result: 'passed',
      },
    ],
  })
  async recordVerification(input: VerificationRecordInput): Promise<boolean> {
    return this.db.transaction().execute(async (tx) => {
      const current = await tx
        .selectFrom('asset')
        .select(['originalPath', 'checksum', 'checksumAlgorithm'])
        .where('id', '=', input.assetId)
        .forShare()
        .executeTakeFirst();

      const identityMatches =
        current !== undefined &&
        current.originalPath === input.originalPath &&
        current.checksum.equals(input.expectedChecksum) &&
        current.checksumAlgorithm === input.checksumAlgorithm;

      if (!identityMatches) {
        return false;
      }

      await tx
        .insertInto('asset_integrity_verification')
        .values(input)
        .onConflict((oc) => oc.column('assetId').doUpdateSet({ ...input, checkedAt: sql<Date>`clock_timestamp()` }))
        .execute();

      return true;
    });
  }

  create(dto: Insertable<IntegrityReportTable> | Insertable<IntegrityReportTable>[]) {
    const rows = deduplicateReports(dto);
    return this.db
      .insertInto('integrity_report')
      .values(rows)
      .onConflict((oc) =>
        oc.columns(['path', 'type']).doUpdateSet({
          assetId: (eb) => eb.ref('excluded.assetId'),
          fileAssetId: (eb) => eb.ref('excluded.fileAssetId'),
        }),
      )
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  @GenerateSql({ params: [DummyValue.STRING] })
  getById(id: string) {
    return this.db
      .selectFrom('integrity_report')
      .selectAll('integrity_report')
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
  }

  /** FL-2458: the account whose photo a report is about: its original, or another file of it. */
  async getReportPhotoOwner(id: string): Promise<string | null> {
    const row = await this.db
      .selectFrom('integrity_report')
      .leftJoin('asset_file', 'asset_file.id', 'integrity_report.fileAssetId')
      .innerJoin('asset', (join) =>
        join.on((eb) =>
          eb.or([
            eb('asset.id', '=', eb.ref('integrity_report.assetId')),
            eb('asset.id', '=', eb.ref('asset_file.assetId')),
          ]),
        ),
      )
      .select('asset.ownerId')
      .where('integrity_report.id', '=', id)
      .executeTakeFirst();
    return row?.ownerId ?? null;
  }

  /**
   * FL-2458: a page of the photos whose own original a check reported missing or changed and that Library care has
   * no finding of yet, in id order after `cursor`; among `assetIds` when given. Not a Locked or external photo, one
   * in the Trash, one whose original is elsewhere by now, or one a person dismissed.
   */
  getReportedWithoutFinding(
    type: IntegrityReport.MissingFile | IntegrityReport.ChecksumFail,
    options: { assetIds?: string[]; cursor?: string; limit: number },
  ): Promise<{ id: string; originalPath: string }[]> {
    const category = type === IntegrityReport.MissingFile ? MediaHealthCategory.Missing : MediaHealthCategory.Corrupt;
    return this.db
      .selectFrom('integrity_report')
      .innerJoin('asset', (join) =>
        join
          .onRef('asset.id', '=', 'integrity_report.assetId')
          .onRef('asset.originalPath', '=', 'integrity_report.path'),
      )
      .select(['asset.id', 'asset.originalPath'])
      .where('integrity_report.type', '=', type)
      .$if(!!options.assetIds, (qb) => qb.where(sql<boolean>`asset.id = any(${options.assetIds}::uuid[])`))
      .$if(!!options.cursor, (qb) => qb.where('asset.id', '>', options.cursor!))
      .where('asset.deletedAt', 'is', null)
      .where('asset.status', '=', AssetStatus.Active)
      .where('asset.libraryId', 'is', null)
      .where('asset.isExternal', '=', false)
      .where(isNotLocked('asset'))
      .where((eb) => eb.not(isMotionOfLockedStill(eb)))
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('asset_health')
              .select('asset_health.id')
              .whereRef('asset_health.assetId', '=', 'asset.id')
              .where('asset_health.category', '=', category)
              .where((or) => or.or([or('resolvedAt', 'is', null), or('dismissedAt', 'is not', null)])),
          ),
        ),
      )
      .orderBy('asset.id')
      .limit(options.limit)
      .execute();
  }

  @GenerateSql({ params: [] })
  async getIntegrityReportSummary() {
    const grouped = await this.db
      .selectFrom('integrity_report')
      .select(['type', this.db.fn.countAll<number>().as('count')])
      .where(excludeKeptReport('integrity_report'))
      .groupBy('type')
      .execute();

    const totals = new Map(grouped.map(({ type, count }) => [type, count]));
    return Object.fromEntries(
      Object.values(IntegrityReport).map((reportType) => [reportType, totals.get(reportType) || 0]),
    ) as Record<IntegrityReport, number>;
  }

  /**
   * Computes deduplicated finding counts across file integrity reports and asset health records,
   * excluding kept-as-is items and separating unreadable-on-add damage and RAW originals to match.
   */
  async getFindingsOverview(rawExtensions: readonly string[]) {
    const rawPatterns = rawExtensions.length > 0 ? rawExtensions.map((ext) => `%${ext.toLowerCase()}`) : ['%.\0'];

    const { rows } = await sql<{
      missing: number;
      damaged: number;
      unreadable: number;
      stray: number;
      rawToMatch: number;
      missingKinds: { originals: number; sidecars: number; remakeable: number };
    }>`
      WITH kept AS (
        SELECT h."assetId", h.category
        FROM public.asset_health h
        WHERE h.evidence->>'fixState' = 'left-as-is' AND h."resolvedAt" IS NULL AND h."dismissedAt" IS NULL
          AND h.status IN ('missing', 'candidate', 'found', 'corrupt_suspect', 'corrupt_confirmed', 'trash_queued')
      ),
      missing AS (
        SELECT coalesce(r."assetId"::text, 'file:' || r."fileAssetId"::text, 'path:' || r.path) AS key, r."assetId",
          CASE WHEN r."assetId" IS NULL THEN r."fileAssetId" END AS "fileAssetId"
        FROM public.integrity_report r
        WHERE r.type = ${IntegrityReport.MissingFile}
          AND NOT EXISTS (SELECT 1 FROM kept k WHERE k."assetId" = r."assetId" AND k.category = 'missing')
        UNION
        SELECT h."assetId"::text AS key, h."assetId", NULL::uuid AS "fileAssetId"
        FROM public.asset_health h
        JOIN public.asset a ON a.id = h."assetId"
        WHERE h.category = 'missing'
          AND h.status IN ('missing', 'candidate', 'found')
          AND a."deletedAt" IS NULL
          AND (h.evidence->>'fixState') IS DISTINCT FROM 'left-as-is'
      ),
      damaged AS (
        SELECT coalesce(r."assetId"::text, 'path:' || r.path) AS key, false AS unreadable
        FROM public.integrity_report r
        WHERE r.type = ${IntegrityReport.ChecksumFail}
          AND NOT EXISTS (SELECT 1 FROM kept k WHERE k."assetId" = r."assetId" AND k.category = 'corrupt')
        UNION
        SELECT h."assetId"::text AS key, ${unreadableWhenAdded('h')} AS unreadable
        FROM public.asset_health h
        JOIN public.asset a ON a.id = h."assetId"
        WHERE h.category = 'corrupt'
          AND h.status IN ('corrupt_confirmed', 'corrupt_suspect', 'trash_queued')
          AND a."deletedAt" IS NULL
          AND (h.evidence->>'fixState') IS DISTINCT FROM 'left-as-is'
          AND (
            h.status IN ('corrupt_confirmed', 'trash_queued')
            OR (h.evidence->>'fixState') IS DISTINCT FROM 'couldnt-check'
          )
      )
      SELECT
        (SELECT count(*)::int FROM missing) AS missing,
        -- an original belongs to a photo itself; of the other files only an XMP file cannot be made again
        (
          SELECT json_build_object(
            'originals', count(*) FILTER (WHERE m."assetId" IS NOT NULL),
            'sidecars', count(*) FILTER (WHERE m."assetId" IS NULL AND f.type = ${AssetFileType.Sidecar}),
            'remakeable', count(*) FILTER (WHERE m."assetId" IS NULL AND f.type IS DISTINCT FROM ${AssetFileType.Sidecar})
          )
          FROM missing m
          LEFT JOIN public.asset_file f ON f.id = m."fileAssetId"
        ) AS "missingKinds",
        (SELECT count(DISTINCT key)::int FROM damaged) AS damaged,
        (SELECT count(*)::int FROM damaged WHERE unreadable) AS unreadable,
        (SELECT count(*)::int FROM public.integrity_report WHERE type = ${IntegrityReport.UntrackedFile}) AS stray,
        (
          SELECT count(DISTINCT m."assetId")::int
          FROM missing m
          JOIN public.asset a ON a.id = m."assetId"
          WHERE lower(a."originalFileName") LIKE ANY (${rawPatterns}::text[])
        ) AS "rawToMatch"
    `.execute(this.db);

    return rows[0];
  }

  /** Counts non-kept missing-file findings beneath each folder prefix (ending with `/`). */
  async countMissingUnder(folders: readonly string[]): Promise<number[]> {
    if (folders.length === 0) {
      return [];
    }

    const { rows } = await sql<{ folder: string; count: number }>`
      SELECT f.folder, count(r.id)::int AS count
      FROM unnest(${[...folders]}::text[]) AS f(folder)
      LEFT JOIN public.integrity_report r
        ON r.type = ${IntegrityReport.MissingFile}
        AND starts_with(r.path, f.folder)
        AND ${excludeKeptReport('r')}
      GROUP BY f.folder
    `.execute(this.db);

    const countsByFolder = new Map(rows.map((row) => [row.folder, row.count]));
    return folders.map((folder) => countsByFolder.get(folder) ?? 0);
  }

  /**
   * FL-2466: missing previews and playback copies from `integrity_report`, with their owning photo's path and
   * whether the photo's original is missing or damaged in either checker.
   */
  async getRemakeableMissingFiles(): Promise<
    Array<{
      reportId: string;
      fileAssetId: string;
      filePath: string;
      fileType: AssetFileType;
      assetId: string;
      originalPath: string;
      originalTroubled: boolean;
    }>
  > {
    const { rows } = await sql<{
      reportId: string;
      fileAssetId: string;
      filePath: string;
      fileType: AssetFileType;
      assetId: string;
      originalPath: string;
      originalTroubled: boolean;
    }>`
      SELECT
        r.id AS "reportId",
        r."fileAssetId",
        r.path AS "filePath",
        f.type AS "fileType",
        f."assetId",
        a."originalPath",
        (
          a."isOffline" = true
          OR EXISTS (
            SELECT 1 FROM public.asset_health h
            WHERE h."assetId" = a.id
              AND h.category IN ('missing', 'corrupt')
              AND h."resolvedAt" IS NULL
          )
          OR EXISTS (
            SELECT 1 FROM public.integrity_report ir
            WHERE ir."assetId" = a.id
              AND ir.type IN (${IntegrityReport.MissingFile}, ${IntegrityReport.ChecksumFail})
          )
        ) AS "originalTroubled"
      FROM public.integrity_report r
      JOIN public.asset_file f ON f.id = r."fileAssetId"
      JOIN public.asset a ON a.id = f."assetId"
      WHERE r.type = ${IntegrityReport.MissingFile}
        AND r."assetId" IS NULL
        AND r."fileAssetId" IS NOT NULL
        AND f.type IS DISTINCT FROM ${AssetFileType.Sidecar}
        AND a."deletedAt" IS NULL
        AND a.status = ${AssetStatus.Active}
    `.execute(this.db);
    return rows;
  }

  /** Returns up to `limit` non-deleted asset IDs associated with open missing or damaged findings. */
  async getFindingAssetIds(kind: 'missing' | 'damaged', limit: number): Promise<string[]> {
    const reportType = kind === 'missing' ? IntegrityReport.MissingFile : IntegrityReport.ChecksumFail;
    const category = kind === 'missing' ? 'missing' : 'corrupt';
    const statuses =
      kind === 'missing' ? ['missing', 'candidate', 'found'] : ['corrupt_confirmed', 'corrupt_suspect', 'trash_queued'];

    const { rows } = await sql<{ assetId: string }>`
      SELECT DISTINCT ids."assetId"
      FROM (
        SELECT r."assetId"
        FROM public.integrity_report r
        WHERE r.type = ${reportType}
          AND r."assetId" IS NOT NULL
          AND ${excludeKeptReport('r')}
        UNION
        SELECT h."assetId"
        FROM public.asset_health h
        WHERE h.category = ${category}
          AND h.status = ANY (${statuses}::text[])
          AND (h.evidence->>'fixState') IS DISTINCT FROM 'left-as-is'
          AND (
            h.status IN ('corrupt_confirmed', 'trash_queued')
            OR (h.evidence->>'fixState') IS DISTINCT FROM 'couldnt-check'
          )
      ) ids
      JOIN public.asset a ON a.id = ids."assetId"
      WHERE a."deletedAt" IS NULL
      ORDER BY ids."assetId"
      LIMIT ${limit}
    `.execute(this.db);

    return rows.map((row) => row.assetId);
  }

  @GenerateSql({ params: [{ cursor: DummyValue.NUMBER, limit: 100 }, DummyValue.STRING] })
  async getIntegrityReport(pagination: ReportPaginationOptions, type: IntegrityReport) {
    const rows = await this.db
      .selectFrom('integrity_report')
      .leftJoin('asset_file', 'asset_file.id', 'integrity_report.fileAssetId')
      .leftJoin('asset', (join) =>
        join.on((eb) =>
          eb.or([
            eb('asset.id', '=', eb.ref('integrity_report.assetId')),
            eb('asset.id', '=', eb.ref('asset_file.assetId')),
          ]),
        ),
      )
      .select([
        'integrity_report.id',
        'integrity_report.type',
        'integrity_report.path',
        'integrity_report.assetId',
        'integrity_report.fileAssetId',
        'integrity_report.createdAt',
        sql<string | null>`CASE WHEN integrity_report."assetId" IS NOT NULL THEN asset."originalFileName" END`.as(
          'originalFileName',
        ),
        'asset.ownerId as photoOwnerId',
        'asset_file.type as fileAssetType',
      ])
      .where('integrity_report.type', '=', type)
      .where(excludeKeptReport('integrity_report'))
      .$if(pagination.cursor !== undefined, (qb) => qb.where('integrity_report.id', '<=', pagination.cursor!))
      .orderBy('integrity_report.id', 'desc')
      .limit(pagination.limit + 1)
      .execute();

    return {
      items: rows.slice(0, pagination.limit),
      nextCursor: rows.at(pagination.limit)?.id,
    };
  }

  /**
   * Returns paths owned by develop revisions, retained video versions, HDR intermediates,
   * develop artifacts, or photography workflow outputs so untracked-file checks retain them.
   */
  async getDevelopRevisionPathsByPaths(paths: string[]): Promise<{ path: string }[]> {
    if (paths.length === 0) {
      return [];
    }

    const { rows } = await sql<{ path: string }>`
      SELECT "masterPath" AS path FROM public.asset_develop_revision WHERE "masterPath" = ANY(${paths}::text[])
      UNION
      SELECT "previewPath" AS path FROM public.asset_develop_revision WHERE "previewPath" = ANY(${paths}::text[])
      UNION
      SELECT "thumbnailPath" AS path FROM public.asset_develop_revision WHERE "thumbnailPath" = ANY(${paths}::text[])
      UNION
      SELECT "hdrMasterPath" AS path FROM public.asset_develop_revision WHERE "hdrMasterPath" = ANY(${paths}::text[])
      UNION
      SELECT "hdrPreviewPath" AS path FROM public.asset_develop_revision WHERE "hdrPreviewPath" = ANY(${paths}::text[])
      UNION
      SELECT "masterPath" AS path FROM public.video_edit_version WHERE "masterPath" = ANY(${paths}::text[])
      UNION
      SELECT "proxyPath" AS path FROM public.video_edit_version WHERE "proxyPath" = ANY(${paths}::text[])
      UNION
      SELECT file->>'path' AS path
      FROM public.video_edit_version version, jsonb_array_elements(version.files) file
      WHERE file->>'path' = ANY(${paths}::text[])
      UNION
      SELECT "masterPath" || '.lineage.json' AS path
      FROM public.video_edit_version
      WHERE "masterPath" || '.lineage.json' = ANY(${paths}::text[])
      UNION
      SELECT path || '.lineage.json' AS path
      FROM public.asset_file
      WHERE "isEdited" AND type = 'encoded_video' AND path || '.lineage.json' = ANY(${paths}::text[])
      UNION
      SELECT path FROM public.studio_hdr_intermediate WHERE path = ANY(${paths}::text[])
      UNION
      SELECT path FROM public.asset_develop_artifact WHERE path = ANY(${paths}::text[])
      UNION
      SELECT photo->>'previewPath' AS path
      FROM public.photography_workflow workflow,
        jsonb_array_elements(
          COALESCE(workflow.value->'published'->'photos', '[]'::jsonb) ||
          COALESCE(workflow.value->'publication'->'photos', '[]'::jsonb)
        ) photo
      WHERE photo->>'previewPath' = ANY(${paths}::text[])
      UNION
      SELECT photo->>'thumbnailPath' AS path
      FROM public.photography_workflow workflow,
        jsonb_array_elements(
          COALESCE(workflow.value->'published'->'photos', '[]'::jsonb) ||
          COALESCE(workflow.value->'publication'->'photos', '[]'::jsonb)
        ) photo
      WHERE photo->>'thumbnailPath' = ANY(${paths}::text[])
      UNION
      SELECT item->>'finalPath' AS path
      FROM public.photography_workflow workflow,
        jsonb_array_elements(workflow.value->'orders') orders,
        jsonb_array_elements(orders->'items') item
      WHERE item->>'finalPath' = ANY(${paths}::text[])
      UNION
      SELECT output->>'approvalPreviewPath' AS path
      FROM public.photography_workflow workflow,
        jsonb_array_elements(workflow.value->'orders') orders,
        jsonb_array_elements(orders->'items') item,
        jsonb_array_elements(COALESCE(item->'outputs', '[]'::jsonb)) output
      WHERE output->>'approvalPreviewPath' = ANY(${paths}::text[])
      UNION
      SELECT output->>'finalPath' AS path
      FROM public.photography_workflow workflow,
        jsonb_array_elements(workflow.value->'orders') orders,
        jsonb_array_elements(orders->'items') item,
        jsonb_array_elements(COALESCE(item->'outputs', '[]'::jsonb)) output
      WHERE output->>'finalPath' = ANY(${paths}::text[])
      UNION
      SELECT workflow.value->'published'->>'logoPath' AS path
      FROM public.photography_workflow workflow
      WHERE workflow.value->'published'->>'logoPath' = ANY(${paths}::text[])
      UNION
      SELECT workflow.value->'publication'->>'logoPath' AS path
      FROM public.photography_workflow workflow
      WHERE workflow.value->'publication'->>'logoPath' = ANY(${paths}::text[])
    `.execute(this.db);

    return rows;
  }

  /**
   * Resolves which paths from `paths` are tracked by any database table, cascading from fast indexed
   * core lookups to physical_file, develop/in-flight tables, and finally `countPathReferences`.
   */
  @GenerateSql({ params: [DummyValue.STRING] })
  async getTrackedPaths(paths: string[]): Promise<{ path: string }[]> {
    if (paths.length === 0) {
      return [];
    }

    const coreMatches = await this.db
      .selectFrom('asset')
      .select('asset.originalPath as path')
      .where('asset.originalPath', 'in', paths)
      .union((eb) =>
        eb.selectFrom('asset_file').select('asset_file.path as path').where('asset_file.path', 'in', paths),
      )
      .union((eb) =>
        eb
          .selectFrom('person')
          .select((inner) => inner.ref('person.thumbnailPath').$castTo<string>().as('path'))
          .where('person.thumbnailPath', 'in', paths),
      )
      .union((eb) =>
        eb
          .selectFrom('video_moment_frame')
          .select('video_moment_frame.path as path')
          .where('video_moment_frame.path', 'in', paths),
      )
      .execute();

    const tracked = new Set(coreMatches.map(({ path }) => path));
    const unresolvedAfterCore = paths.filter((path) => !tracked.has(path));

    if (unresolvedAfterCore.length > 0) {
      const registered = await this.getRegisteredFilePathsByPaths(unresolvedAfterCore);
      for (const { path } of registered) {
        tracked.add(path);
      }
    }

    const unresolvedAfterRegistered = unresolvedAfterCore.filter((path) => !tracked.has(path));
    if (unresolvedAfterRegistered.length > 0) {
      const [developPaths, inFlightPaths] = await Promise.all([
        this.getDevelopRevisionPathsByPaths(unresolvedAfterRegistered),
        this.getInFlightPathsByPaths(unresolvedAfterRegistered),
      ]);
      for (const { path } of [...developPaths, ...inFlightPaths]) {
        tracked.add(path);
      }
    }

    const remaining = unresolvedAfterRegistered.filter((path) => !tracked.has(path));
    if (remaining.length > 0) {
      await this.db.transaction().execute(async (tx) => {
        for (const candidatePath of remaining) {
          if ((await countPathReferences(tx, candidatePath)) > 0) {
            tracked.add(candidatePath);
          }
        }
      });
    }

    return [...tracked].map((path) => ({ path }));
  }

  /** Returns paths actively referenced by in-flight takeout, health-candidate, or move operations. */
  async getInFlightPathsByPaths(paths: string[]): Promise<{ path: string }[]> {
    if (paths.length === 0) {
      return [];
    }

    const { rows } = await sql<{ path: string }>`
      SELECT "createPath" AS path FROM public.takeout_item WHERE "createPath" = ANY(${paths}::text[])
      UNION
      SELECT "candidatePath" FROM public.asset_health_candidate WHERE "candidatePath" = ANY(${paths}::text[])
      UNION
      SELECT "oldPath" FROM public.move_history WHERE "oldPath" = ANY(${paths}::text[])
      UNION
      SELECT "newPath" FROM public.move_history WHERE "newPath" = ANY(${paths}::text[])
      UNION
      SELECT staged
      FROM public.move_history, LATERAL (SELECT "newPath" || '.' || id::text || '.moving' AS staged) s
      WHERE staged = ANY(${paths}::text[])
    `.execute(this.db);

    return rows;
  }

  /** Returns paths registered in `physical_file` so stored originals are never treated as untracked. */
  async getRegisteredFilePathsByPaths(paths: string[]): Promise<{ path: string }[]> {
    if (paths.length === 0) {
      return [];
    }

    return this.db
      .selectFrom('physical_file')
      .select('physical_file.path')
      .where('physical_file.path', 'in', paths)
      .execute();
  }

  @GenerateSql({ params: [] })
  getAssetCount() {
    return this.db
      .selectFrom('asset')
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .executeTakeFirstOrThrow();
  }

  /** Returns IDs of external libraries whose `library_scan` completed at or after `since`. */
  async getRecentlyScannedLibraryIds(since: Date): Promise<Set<string>> {
    const { rows } = await sql<{ libraryId: string | null }>`
      SELECT DISTINCT snapshot->>'libraryId' AS "libraryId"
      FROM public.media_operation
      WHERE kind = 'library_scan'
        AND status = 'completed'
        AND "finishedAt" >= ${since}
        AND snapshot->>'libraryId' IS NOT NULL
    `.execute(this.db);

    return new Set(rows.map((row) => row.libraryId).filter((id): id is string => Boolean(id)));
  }

  /**
   * Streams active asset and asset_file paths together with `libraryId` and any open MissingFile
   * report ID, sorted in C collation so folder entries stay contiguous.
   */
  streamAssetPathsForUnifiedScan(): AsyncIterableIterator<UnifiedScanRow> {
    return this.db
      .selectFrom((eb) =>
        eb
          .selectFrom('asset')
          .where('asset.deletedAt', 'is', null)
          .select('asset.originalPath as path')
          .select((inner) => [
            inner.ref('asset.id').$castTo<string | null>().as('assetId'),
            sql<string | null>`null::uuid`.as('fileAssetId'),
            inner.ref('asset.libraryId').as('libraryId'),
          ])
          .unionAll(
            eb
              .selectFrom('asset_file')
              .select(['path'])
              .select((inner) => [
                sql<string | null>`null::uuid`.as('assetId'),
                inner.ref('asset_file.id').$castTo<string | null>().as('fileAssetId'),
                sql<string | null>`null::uuid`.as('libraryId'),
              ]),
          )
          .as('allPaths'),
      )
      .leftJoin('integrity_report', (join) =>
        join
          .on('integrity_report.type', '=', IntegrityReport.MissingFile)
          .on((eb) =>
            eb.or([
              eb('integrity_report.assetId', '=', eb.ref('allPaths.assetId')),
              eb('integrity_report.fileAssetId', '=', eb.ref('allPaths.fileAssetId')),
            ]),
          ),
      )
      .select([
        'allPaths.path as path',
        'allPaths.assetId',
        'allPaths.fileAssetId',
        'allPaths.libraryId',
        'integrity_report.id as reportId',
      ])
      .orderBy(sql`"allPaths"."path" collate "C"`)
      .stream() as AsyncIterableIterator<UnifiedScanRow>;
  }

  @GenerateSql({ params: [], stream: true })
  streamAssetPathsForMissingFiles(): AsyncIterableIterator<MissingFileRow> {
    return this.db
      .selectFrom((eb) =>
        eb
          .selectFrom('asset')
          .where('asset.deletedAt', 'is', null)
          .select('asset.originalPath as path')
          .select((inner) => [
            inner.ref('asset.id').$castTo<string | null>().as('assetId'),
            sql<string | null>`null::uuid`.as('fileAssetId'),
          ])
          .unionAll(
            eb
              .selectFrom('asset_file')
              .select(['path'])
              .select((inner) => [
                sql<string | null>`null::uuid`.as('assetId'),
                inner.ref('asset_file.id').$castTo<string | null>().as('fileAssetId'),
              ]),
          )
          .as('allPaths'),
      )
      .leftJoin('integrity_report', (join) =>
        join
          .on('integrity_report.type', '=', IntegrityReport.MissingFile)
          .on((eb) =>
            eb.or([
              eb('integrity_report.assetId', '=', eb.ref('allPaths.assetId')),
              eb('integrity_report.fileAssetId', '=', eb.ref('allPaths.fileAssetId')),
            ]),
          ),
      )
      .select(['allPaths.path as path', 'allPaths.assetId', 'allPaths.fileAssetId', 'integrity_report.id as reportId'])
      .orderBy(sql`"allPaths"."path" collate "C"`)
      .stream() as AsyncIterableIterator<MissingFileRow>;
  }

  @GenerateSql({ params: [DummyValue.DATE], stream: true })
  streamAssetChecksums(startMarker?: Date, { rereadRecent = false }: { rereadRecent?: boolean } = {}) {
    return this.db
      .selectFrom('asset')
      .where('asset.deletedAt', 'is', null)
      .leftJoin('integrity_report', (join) =>
        join
          .onRef('integrity_report.assetId', '=', 'asset.id')
          .on('integrity_report.type', '=', IntegrityReport.ChecksumFail),
      )
      .select([
        'asset.originalPath',
        'asset.checksum',
        'asset.checksumAlgorithm',
        'asset.createdAt',
        'asset.id as assetId',
        'integrity_report.id as reportId',
      ])
      .where('asset.isExternal', '=', sql.lit(false))
      .$if(!rereadRecent, (qb) => qb.where((eb) => eb.not(recentlyVerified(eb))))
      .$if(startMarker !== undefined, (qb) => qb.where('asset.createdAt', '>=', startMarker!))
      .orderBy('asset.createdAt', 'asc')
      .stream();
  }

  /** Fetches a single asset's checksum fields and any existing ChecksumFail report ID. */
  @GenerateSql({ params: [DummyValue.UUID] })
  getAssetChecksum(assetId: string) {
    return this.db
      .selectFrom('asset')
      .where('asset.id', '=', assetId)
      .where('asset.deletedAt', 'is', null)
      .leftJoin('integrity_report', (join) =>
        join
          .onRef('integrity_report.assetId', '=', 'asset.id')
          .on('integrity_report.type', '=', IntegrityReport.ChecksumFail),
      )
      .select([
        'asset.originalPath',
        'asset.checksum',
        'asset.checksumAlgorithm',
        'asset.id as assetId',
        'integrity_report.id as reportId',
      ])
      .executeTakeFirst();
  }

  @GenerateSql({ params: [DummyValue.STRING], stream: true })
  streamIntegrityReports(type: IntegrityReport) {
    return this.db
      .selectFrom('integrity_report')
      .leftJoin('asset_file', 'asset_file.id', 'integrity_report.fileAssetId')
      .leftJoin('asset', (join) =>
        join.onRef(
          'asset.id',
          '=',
          sql`coalesce(${sql.ref('integrity_report.assetId')}, ${sql.ref('asset_file.assetId')})`,
        ),
      )
      .select([
        'integrity_report.id',
        'integrity_report.type',
        'integrity_report.path',
        'integrity_report.assetId',
        'integrity_report.fileAssetId',
        'asset.originalFileName',
      ])
      .where('integrity_report.type', '=', type)
      .orderBy('integrity_report.createdAt', 'desc')
      .stream();
  }

  @GenerateSql({ params: [DummyValue.STRING], stream: true })
  streamIntegrityReportsWithAssetChecksum(type: IntegrityReport) {
    return this.db
      .selectFrom('integrity_report')
      .select(['integrity_report.id as reportId', 'integrity_report.path'])
      .where('integrity_report.type', '=', type)
      .$if(type === IntegrityReport.ChecksumFail, (qb) =>
        qb
          .leftJoin('asset', 'integrity_report.path', 'asset.originalPath')
          .select(['asset.checksum', 'asset.checksumAlgorithm']),
      )
      .stream();
  }

  @GenerateSql({ params: [DummyValue.STRING], stream: true })
  streamIntegrityReportsByProperty(property?: 'assetId' | 'fileAssetId', filterType?: IntegrityReport) {
    return this.db
      .selectFrom('integrity_report')
      .select(['id', 'path', 'assetId', 'fileAssetId'])
      .$if(filterType !== undefined, (qb) => qb.where('type', '=', filterType!))
      .where(excludeKeptReport('integrity_report'))
      .$if(property === undefined, (qb) => qb.where('assetId', 'is', null).where('fileAssetId', 'is', null))
      .$if(property !== undefined, (qb) => qb.where(property!, 'is not', null))
      .stream();
  }

  @GenerateSql({ params: [DummyValue.STRING] })
  deleteById(id: string) {
    return this.db.deleteFrom('integrity_report').where('id', '=', id).execute();
  }

  @GenerateSql({ params: [DummyValue.STRING] })
  deleteByIds(ids: string[]) {
    return this.db.deleteFrom('integrity_report').where('id', 'in', ids).execute();
  }

  /** Removes untracked-file findings for paths that have since been added to a library. */
  async deleteUntrackedByPaths(paths: string[]): Promise<void> {
    if (paths.length === 0) {
      return;
    }

    await this.db
      .deleteFrom('integrity_report')
      .where('type', '=', IntegrityReport.UntrackedFile)
      .where('path', 'in', paths)
      .execute();
  }

  /** Deletes all integrity_report rows of a given type without modifying media or files. */
  @GenerateSql({ params: [IntegrityReport.MissingFile] })
  async deleteByType(type: IntegrityReport) {
    const result = await this.db.deleteFrom('integrity_report').where('type', '=', type).executeTakeFirst();
    return Number(result.numDeletedRows);
  }
}
