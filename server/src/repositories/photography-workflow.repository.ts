import { ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Kysely, type Transaction, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { randomUUID } from 'node:crypto';
import type { PhotographyBulkRow } from 'src/dtos/photography-bulk.dto.js';
import type {
  PhotographyInquiry,
  PhotographySite,
  PhotographyStudioPreset,
} from 'src/dtos/photography-workflow.dto.js';
import type { StoredShoot } from 'src/dtos/photography-workspace.dto.js';

import type { PhotographyWorkflow } from 'src/services/photography-workflow.service.js';
import type { BulkGalleryBatch } from 'src/utils/photography-bulk.js';
import {
  AlbumUserRole,
  AssetFileType,
  AssetStatus,
  AssetType,
  AssetVisibility,
  UserMetadataKey,
  UserStatus,
} from 'src/enum.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { DB } from 'src/schema/index.js';
import { PHOTOGRAPHY_INTAKE_CREDITS_KEY } from 'src/utils/capture-details.js';
import { hiddenByOwnerRules } from 'src/utils/database.js';
import { displayPathSql } from 'src/utils/library-path.js';
import { isNotLocked, lockedAssetIdExists } from 'src/utils/locked.js';
import { savedDevelopId } from 'src/utils/saved-develop.js';
import { calendarDayInZone } from 'src/utils/server-time-zone.js';

/** One site-owned copy of a portfolio photograph at each width (FL-702). */
export type StudioSiteMedia = {
  revisionId: string | null;
  assetId?: string;
  version: string;
  width: number;
  height: number;
  files: { width: number; path: string }[];
};
/** `photography_studio_site.value`: the website, watermark presets, the site's photo copies and inquiries. */
export type StudioRecord = {
  site: PhotographySite | null;
  presets: PhotographyStudioPreset[];
  media?: Record<string, StudioSiteMedia>;
  inquiries?: PhotographyInquiry[];
  bulkGalleries?: BulkGalleryBatch[];
};

export type WorkflowRow = {
  id: string;
  ownerId: string;
  albumId: string;
  revision: string;
  value: PhotographyWorkflow;
};
const TABLE = sql`public.photography_workflow`;
@Injectable()
export class PhotographyWorkflowRepository {
  constructor(
    @InjectKysely()
    private db: Kysely<DB>,
  ) {}
  async list(ownerId: string, ids: string[]) {
    if (ids.length === 0) return [];
    const { rows } = await sql<{
      shootId: string;
      albumId: string;
      revision: string;
      title: string;
      mode: string;
      selectionDeadline: string | null;
      expiresAt: string | null;
      published: boolean;
      submittedRounds: number;
      unpaidOrders: number;
      outstanding: number;
      currency: string;
      invited: number;
      readyCount: number;
      pendingEdits: number;
    }>`
      SELECT workflow.id AS "shootId",workflow."albumId",workflow.revision,workflow.value->'config'->>'title' AS title,workflow.value->'config'->>'mode' AS mode,
      workflow.value->'config'->>'selectionDeadline' AS "selectionDeadline",workflow.value->'config'->>'expiresAt' AS "expiresAt",
      (workflow.value->'published' IS NOT NULL AND workflow.value->'published' <> 'null'::jsonb) AS published,
      jsonb_array_length(workflow.value->'rounds') AS "submittedRounds",
      (SELECT count(*)::int FROM jsonb_array_elements(workflow.value->'orders') orders WHERE orders->>'status' IN ('quoted','accepted')) AS "unpaidOrders",
      (SELECT COALESCE(sum((orders->>'total')::bigint),0)::float8 FROM jsonb_array_elements(workflow.value->'orders') orders WHERE orders->>'status' IN ('quoted','accepted')) AS outstanding,
      workflow.value->'config'->>'currency' AS currency,
      (SELECT count(*)::int FROM jsonb_array_elements(COALESCE(workflow.value->'recipients','[]'::jsonb)) recipient WHERE NOT COALESCE((recipient->>'revoked')::boolean,false) AND (recipient->>'expiresAt' IS NULL OR (recipient->>'expiresAt')::timestamptz > now())) AS invited,
      (SELECT count(*)::int FROM jsonb_array_elements(workflow.value->'orders') orders,jsonb_array_elements(orders->'items') item WHERE orders->>'status' IN ('settled','free') AND item->>'approved'='true' AND item->>'finalPath' IS NOT NULL) AS "readyCount",
      (SELECT count(DISTINCT item->>'captureId')::int FROM jsonb_array_elements(workflow.value->'orders') orders,jsonb_array_elements(orders->'items') item WHERE orders->>'status' IN ('accepted','settled','free') AND (orders->>'paymentTiming' <> 'before-editing' OR orders->>'status' IN ('settled','free')) AND (CASE WHEN item ? 'outputs' THEN EXISTS(SELECT 1 FROM jsonb_array_elements(item->'outputs') output WHERE output->>'approved' <> 'true' OR output->>'revisionId' IS NULL) ELSE item->>'approved' <> 'true' OR item->>'revisionId' IS NULL END)) AS "pendingEdits"
      FROM public.photography_workflow workflow JOIN public.album album ON album.id=workflow."albumId"
      JOIN public.album_user membership ON membership."albumId"=album.id AND membership."userId"=workflow."ownerId" AND membership.role='owner'
      JOIN public."user" studio ON studio.id=workflow."ownerId"
      WHERE workflow."ownerId"=${ownerId}::uuid AND workflow.id=ANY(${ids}::uuid[]) AND album."deletedAt" IS NULL AND studio."deletedAt" IS NULL AND studio.status='active' ORDER BY workflow."updatedAt" DESC LIMIT 200`.execute(
      this.db,
    );
    return rows;
  }
  async get(id: string): Promise<WorkflowRow | undefined> {
    const { rows } = await sql<WorkflowRow>`SELECT * FROM ${TABLE} WHERE id=${id}::uuid`.execute(this.db);
    return rows[0];
  }
  /** STUDIO-P1: the studio owner's name, which stands for the studio name until Branding is saved. */
  async ownerName(ownerId: string): Promise<string | null> {
    const { rows } = await sql<{ name: string }>`SELECT name FROM public."user" WHERE id=${ownerId}::uuid`.execute(
      this.db,
    );
    return rows[0]?.name || null;
  }
  /**
   * The studio owner's edit: changes the workflow under its lock and gives it a new `revision`. The
   * revision is what the owner edits against, so only the owner's own edits change it (FL-423).
   */
  mutate<T>(
    id: string,
    ownerId: string,
    albumId: string,
    expected: string | null | undefined,
    initial: PhotographyWorkflow,
    change: (value: PhotographyWorkflow, tx: Transaction<DB>) => Promise<T> | T,
  ) {
    return this.write(id, ownerId, albumId, expected, initial, change, false);
  }
  /**
   * FL-423: everything that is not the owner's edit (a client's sign-in, choices, approvals, orders,
   * downloads and payments, and the background work they start) changes the workflow under the same
   * lock and keeps its `revision`, so it never makes the owner's next save stale. A workflow's first
   * write still gets a revision.
   */
  mutateKeepingRevision<T>(
    id: string,
    ownerId: string,
    albumId: string,
    expected: string | null | undefined,
    initial: PhotographyWorkflow,
    change: (value: PhotographyWorkflow, tx: Transaction<DB>) => Promise<T> | T,
  ) {
    return this.write(id, ownerId, albumId, expected, initial, change, true);
  }
  private async write<T>(
    id: string,
    ownerId: string,
    albumId: string,
    expected: string | null | undefined,
    initial: PhotographyWorkflow,
    change: (value: PhotographyWorkflow, tx: Transaction<DB>) => Promise<T> | T,
    keepRevision: boolean,
  ): Promise<{
    row: WorkflowRow;
    result: T;
  }> {
    return this.db.transaction().execute(async (tx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${id}, 0))`.execute(tx);
      const owner = await tx
        .selectFrom('album')
        .innerJoin('album_user', 'album.id', 'album_user.albumId')
        .innerJoin('user', 'user.id', 'album_user.userId')
        .select('album.id')
        .where('album.id', '=', albumId)
        .where('album.deletedAt', 'is', null)
        .where('album_user.userId', '=', ownerId)
        .where('album_user.role', '=', AlbumUserRole.Owner)
        .where('user.deletedAt', 'is', null)
        .where('user.status', '=', UserStatus.Active)
        .forShare()
        .executeTakeFirst();
      if (!owner) throw new ForbiddenException('Shoot is unavailable');
      const { rows } = await sql<WorkflowRow>`SELECT * FROM ${TABLE} WHERE id=${id}::uuid FOR UPDATE`.execute(tx);
      const current = rows[0];
      if (current && (current.ownerId !== ownerId || current.albumId !== albumId)) throw new ForbiddenException();
      if (expected !== undefined && (current?.revision ?? null) !== expected)
        throw new ConflictException('Workflow changed; reload before saving');
      const value = current?.value ?? structuredClone(initial);
      const result = await change(value, tx);
      const revision = keepRevision && current ? current.revision : randomUUID();
      const encoded = JSON.stringify(value);
      if (Buffer.byteLength(encoded) > 20_000_000)
        throw new ConflictException('Workflow history storage limit reached');
      await sql`INSERT INTO ${TABLE} (id,"ownerId","albumId",revision,value)
        VALUES (${id}::uuid,${ownerId}::uuid,${albumId}::uuid,${revision}::uuid,${encoded}::text::jsonb)
        ON CONFLICT (id) DO UPDATE SET revision=EXCLUDED.revision,value=EXCLUDED.value,"updatedAt"=clock_timestamp()`.execute(
        tx,
      );
      return { row: { id, ownerId, albumId, revision, value }, result };
    });
  }
  /**
   * Rewrites only the stored guest sessions, keeping the workflow revision, so the studio's and guests'
   * pending saves do not conflict with a session they cannot see.
   */
  async mutateSessions(
    id: string,
    ownerId: string,
    albumId: string,
    change: (sessions: PhotographyWorkflow['sessions']) => PhotographyWorkflow['sessions'],
  ) {
    await this.db.transaction().execute(async (tx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${id}, 0))`.execute(tx);
      const { rows } = await sql<{
        ownerId: string;
        albumId: string;
        sessions: PhotographyWorkflow['sessions'] | null;
      }>`SELECT "ownerId","albumId",value->'sessions' AS sessions FROM ${TABLE} WHERE id=${id}::uuid FOR UPDATE`.execute(
        tx,
      );
      const current = rows[0];
      if (!current || current.ownerId !== ownerId || current.albumId !== albumId)
        throw new ForbiddenException('Shoot is unavailable');
      const sessions = change(current.sessions ?? []);
      await sql`UPDATE ${TABLE} SET value=jsonb_set(value,'{sessions}',${JSON.stringify(sessions)}::text::jsonb) WHERE id=${id}::uuid`.execute(
        tx,
      );
    });
  }
  async addIntakeCreditDefaults(
    tx: Transaction<DB>,
    ownerId: string,
    albumId: string,
    ids: string[],
    defaults: { artist?: string; copyright?: string },
  ) {
    if (ids.length === 0 || (!defaults.artist && !defaults.copyright)) return [];
    const rows = await tx
      .selectFrom('asset')
      .innerJoin('album_asset', 'asset.id', 'album_asset.assetId')
      .select('asset.id')
      .where('asset.id', 'in', ids)
      .where('asset.ownerId', '=', ownerId)
      .where('asset.type', '=', AssetType.Image)
      .where('asset.status', '=', AssetStatus.Active)
      .where('asset.deletedAt', 'is', null)
      .where('asset.isOffline', '=', false)
      .where('album_asset.albumId', '=', albumId)
      .where(isNotLocked())
      .where(sql<boolean>`not ${hiddenByOwnerRules()}`)
      .orderBy('asset.id')
      .forUpdate('asset')
      .execute();
    if (rows.length === 0) return [];
    // Metadata extraction may still be queued. Record defaults without touching the source EXIF.
    // The next scan applies them only after reading the original and sidecar.
    return tx
      .insertInto('asset_metadata')
      .values(
        rows.map(({ id }) => ({
          assetId: id,
          key: PHOTOGRAPHY_INTAKE_CREDITS_KEY,
          value: defaults,
        })),
      )
      .onConflict((oc) => oc.columns(['assetId', 'key']).doNothing())
      .returning('assetId')
      .execute();
  }

  async assets(ownerId: string, albumId: string, ids?: string[]) {
    let query = this.db
      .selectFrom('asset')
      .innerJoin('album_asset', 'asset.id', 'album_asset.assetId')
      .leftJoin('asset_exif', 'asset.id', 'asset_exif.assetId')
      .select([
        'asset.id',
        'asset.ownerId',
        'asset.stackId',
        'asset.checksum',
        'asset.originalFileName',
        'asset.originalPath',
        'asset.fileCreatedAt',
        'asset.libraryId',
        'asset.isOffline',
        'asset.width',
        'asset.height',
        'asset_exif.make',
        'asset_exif.artist',
        'asset_exif.copyright',
        'asset_exif.model',
        'asset_exif.dateTimeOriginal',
        'asset_exif.rating',
        'asset_exif.autoStackId',
        'asset.duplicateId',
        sql<boolean>`EXISTS (SELECT 1 FROM public.asset_file proof WHERE proof."assetId"=asset.id AND proof.type='preview' AND NOT proof."isEdited")`.as(
          'baseProofReady',
        ),
      ])
      .where('asset.ownerId', '=', ownerId)
      .where('album_asset.albumId', '=', albumId)
      .where('asset.type', '=', AssetType.Image)
      .where(isNotLocked())
      // FL-446: what the owner's Locked rules hide reaches partners only, never a gallery or portfolio
      .where(sql<boolean>`not ${hiddenByOwnerRules()}`)
      .where('asset.status', '=', AssetStatus.Active)
      .where('asset.deletedAt', 'is', null)
      .orderBy('asset.fileCreatedAt')
      .orderBy('asset.id')
      .limit(10_001);
    if (ids) {
      if (ids.length === 0) return [];
      query = query.where('asset.id', 'in', ids);
    }
    return query.execute();
  }
  async missingGalleryFaceDetection(assetIds: string[]) {
    if (assetIds.length === 0) return [];
    const rows = await this.db
      .selectFrom('asset')
      .leftJoin('asset_job_status', 'asset.id', 'asset_job_status.assetId')
      .select('asset.id')
      .where('asset.id', 'in', assetIds)
      .where('asset_job_status.facesRecognizedAt', 'is', null)
      .execute();
    return rows.map(({ id }) => id);
  }

  async logo(ownerId: string, id: string) {
    return this.db
      .selectFrom('asset')
      .innerJoin('user', 'user.id', 'asset.ownerId')
      .leftJoin('asset_exif', 'asset.id', 'asset_exif.assetId')
      .select(['asset.id', 'asset.originalPath', 'asset.isOffline'])
      .where('user.status', '=', UserStatus.Active)
      .where('user.deletedAt', 'is', null)
      .where('asset.id', '=', id)
      .where('asset.ownerId', '=', ownerId)
      .where('asset.type', '=', AssetType.Image)
      .where('asset.isOffline', '=', false)
      .where(isNotLocked())
      .where(sql<boolean>`not ${hiddenByOwnerRules()}`)
      .where('asset.status', '=', AssetStatus.Active)
      .where('asset.deletedAt', 'is', null)
      .where('asset_exif.fileSizeInByte', '<=', 512_000)
      .execute();
  }
  async eligibleRevisions(row: WorkflowRow, ids: string[]) {
    if (ids.length === 0) return new Set<string>();
    const { rows } = await sql<{
      id: string;
    }>`SELECT revision.id FROM public.asset_develop_revision revision
      JOIN public.asset asset ON asset.id=revision."assetId"
      JOIN public.album_asset membership ON membership."assetId"=asset.id
      WHERE revision.id=ANY(${ids}::uuid[]) AND revision."ownerId"=${row.ownerId}::uuid
      AND asset."ownerId"=${row.ownerId}::uuid AND membership."albumId"=${row.albumId}::uuid
      AND ${isNotLocked()} AND NOT ${hiddenByOwnerRules()} AND asset.status='active' AND asset."deletedAt" IS NULL AND NOT asset."isOffline"
      AND revision.status='rendered' AND revision."masterPath" IS NOT NULL
      AND (revision."sourceChecksum" IS NULL OR revision."sourceChecksum"=asset.checksum)`.execute(this.db);
    return new Set(rows.map((r) => r.id));
  }
  async proofSource(assetId: string) {
    return (
      this.db
        .selectFrom('asset_file')
        // FL-2099: a client is shown the owner's saved version, like everyone else the photo is shared with
        .select(
          sql<string>`coalesce((
          SELECT saved."previewPath" FROM public.asset_develop_revision saved
          WHERE saved.id = ${savedDevelopId(sql`${assetId}::uuid`)} AND saved.status = 'rendered'
        ), asset_file.path)`.as('path'),
        )
        .where('assetId', '=', assetId)
        .where('type', '=', AssetFileType.Preview)
        .where('isEdited', '=', false)
        .where(sql<boolean>`not ${lockedAssetIdExists(sql.ref('asset_file.assetId'))}`)
        .executeTakeFirst()
    );
  }
  async live(row: WorkflowRow) {
    const owner = await this.db
      .selectFrom('album')
      .innerJoin('album_user', 'album.id', 'album_user.albumId')
      .innerJoin('user', 'user.id', 'album_user.userId')
      .select('album.id')
      .where('album.id', '=', row.albumId)
      .where('album.deletedAt', 'is', null)
      .where('user.deletedAt', 'is', null)
      .where('user.status', '=', UserStatus.Active)
      .where('album_user.userId', '=', row.ownerId)
      .where('album_user.role', '=', AlbumUserRole.Owner)
      .executeTakeFirst();
    if (!owner) throw new NotFoundException('Gallery unavailable');
  }
  async paymentOrder(orderId: string) {
    const { rows } = await sql<WorkflowRow>`SELECT * FROM ${TABLE} WHERE value->'orders' @>
      ${JSON.stringify([{ id: orderId }])}::text::jsonb LIMIT 1`.execute(this.db);
    return rows[0];
  }
  async studioLive(ownerId: string) {
    const user = await this.db
      .selectFrom('user')
      .select('id')
      .where('id', '=', ownerId)
      .where('status', '=', UserStatus.Active)
      .where('deletedAt', 'is', null)
      .executeTakeFirst();
    if (!user) throw new NotFoundException('Studio unavailable');
  }
  async site(ownerId: string) {
    const { rows } = await sql<{
      revision: string;
      value: PhotographySite | null;
    }>`SELECT revision,CASE WHEN value ? 'site' THEN value->'site' ELSE value END AS value FROM public.photography_studio_site WHERE "ownerId"=${ownerId}::uuid`.execute(
      this.db,
    );
    return rows[0];
  }
  async studioPresets(ownerId: string) {
    await this.studioLive(ownerId);
    const { rows } = await sql<{
      revision: string;
      presets: PhotographyStudioPreset[];
    }>`SELECT revision,CASE WHEN value ? 'site' THEN COALESCE(value->'presets','[]'::jsonb) ELSE '[]'::jsonb END AS presets FROM public.photography_studio_site WHERE "ownerId"=${ownerId}::uuid`.execute(
      this.db,
    );
    return rows[0] ?? { revision: null, presets: [] };
  }
  async pinnedStudioPreset(tx: Kysely<DB>, ownerId: string, expected: string, presetId: string) {
    const { rows } = await sql<{
      revision: string;
      presets: PhotographyStudioPreset[];
    }>`SELECT revision,COALESCE(value->'presets','[]'::jsonb) AS presets FROM public.photography_studio_site WHERE "ownerId"=${ownerId}::uuid FOR SHARE`.execute(
      tx,
    );
    if (rows[0]?.revision !== expected) throw new ConflictException('Studio preset changed; reload');
    const preset = rows[0].presets.find((preset) => preset.id === presetId);
    if (!preset) throw new NotFoundException('Studio preset unavailable');
    return preset;
  }
  /**
   * `expected` undefined (FL-702): a write that is not the owner's edit, such as a website inquiry or the
   * site's own photo copies, keeps the revision so it never makes the owner's open editor reload.
   */
  async mutateStudio<T>(
    ownerId: string,
    expected: string | null | undefined,
    change: (record: StudioRecord, tx: Transaction<DB>) => Promise<T> | T,
  ) {
    return this.db.transaction().execute(async (tx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${ownerId},0))`.execute(tx);
      const owner = await tx
        .selectFrom('user')
        .select('id')
        .where('id', '=', ownerId)
        .where('status', '=', UserStatus.Active)
        .where('deletedAt', 'is', null)
        .forShare()
        .executeTakeFirst();
      if (!owner) throw new ForbiddenException('Studio unavailable');
      const { rows } = await sql<{
        revision: string;
        value: PhotographySite | StudioRecord;
      }>`SELECT revision,value FROM public.photography_studio_site WHERE "ownerId"=${ownerId}::uuid FOR UPDATE`.execute(
        tx,
      );
      if (expected !== undefined && (rows[0]?.revision ?? null) !== expected)
        throw new ConflictException('Studio settings changed; reload');
      const stored = rows[0]?.value;
      const record: StudioRecord = stored && 'site' in stored ? stored : { site: stored ?? null, presets: [] };
      const result = await change(record, tx);
      const encoded = JSON.stringify(record);
      if (Buffer.byteLength(encoded) > 20_000_000) throw new ConflictException('Studio settings storage limit reached');
      const revision = expected === undefined && rows[0] ? rows[0].revision : randomUUID();
      await sql`INSERT INTO public.photography_studio_site ("ownerId",revision,value) VALUES (${ownerId}::uuid,${revision}::uuid,${encoded}::text::jsonb) ON CONFLICT ("ownerId") DO UPDATE SET revision=EXCLUDED.revision,value=EXCLUDED.value`.execute(
        tx,
      );
      return { revision, record, result };
    });
  }
  async createBulkShoot(
    tx: Transaction<DB>,
    ownerId: string,
    id: string,
    row: PhotographyBulkRow,
    date = calendarDayInZone('UTC'),
  ) {
    const owner = await tx
      .selectFrom('user_metadata')
      .select(['value', 'updateId'])
      .where('userId', '=', ownerId)
      .where('key', '=', UserMetadataKey.PhotographyWorkspace)
      .forUpdate()
      .executeTakeFirst();
    const shoots = (owner?.value as { shoots?: StoredShoot[] } | undefined)?.shoots ?? [];
    const existing = shoots.find((shoot) => shoot.id === id);
    if (existing) return existing.albumId;
    if (shoots.length >= 200) throw new ConflictException('Shoot limit reached');
    const assets = await tx
      .selectFrom('asset')
      .leftJoin('asset_exif', 'asset.id', 'asset_exif.assetId')
      .select('asset.id')
      .where('asset.ownerId', '=', ownerId)
      .where('asset.status', '=', AssetStatus.Active)
      .where('asset.type', '=', AssetType.Image)
      .where('asset.isOffline', '=', false)
      .where('asset.deletedAt', 'is', null)
      .where('asset.visibility', 'in', [AssetVisibility.Timeline, AssetVisibility.Archive])
      .where((eb) => eb.or([eb('asset_exif.rating', 'is', null), eb('asset_exif.rating', '!=', -1)]))
      .where(isNotLocked())
      .where(sql<boolean>`not ${hiddenByOwnerRules()}`)
      .$if(!!row.assetIds, (query) => query.where('asset.id', 'in', row.assetIds!))
      .$if(!!row.folderPath, (query) =>
        query.where(
          sql<string>`regexp_replace(${displayPathSql()}, '/[^/]*$', '')`,
          '=',
          row.folderPath!.replace(/\/$/, ''),
        ),
      )
      .$if(!row.assetIds && !row.folderPath, (query) => query.where(sql<boolean>`false`))
      .orderBy('asset.id')
      .limit(1001)
      .forShare('asset')
      .execute();
    if (
      assets.length > 1000 ||
      (row.assetIds && assets.length !== row.assetIds.length) ||
      (row.folderPath && assets.length === 0)
    ) {
      return;
    }
    const album = await new AlbumRepository(tx).create(
      { albumName: row.title, albumThumbnailAssetId: assets[0]?.id ?? null, parentId: null },
      assets.map((asset) => asset.id),
      [{ userId: ownerId, role: AlbumUserRole.Owner }],
      ownerId,
    );
    const shoot: StoredShoot = {
      id,
      albumId: album.id,
      name: row.title,
      client: row.clientName,
      type: 'Event',
      date,
      stage: 'Imported',
    };
    const value = { shoots: [...shoots, shoot] };
    const saved = await tx
      .insertInto('user_metadata')
      .values({ userId: ownerId, key: UserMetadataKey.PhotographyWorkspace, value })
      .onConflict((oc) =>
        oc
          .columns(['userId', 'key'])
          .doUpdateSet({
            value: sql`user_metadata.value || ${JSON.stringify(value)}::text::jsonb`,
          })
          .where('user_metadata.updateId', '=', owner?.updateId ?? '00000000-0000-0000-0000-000000000000'),
      )
      .returning('updateId')
      .executeTakeFirst();
    if (!saved) throw new ConflictException('Shoots changed; retry the gallery');
    return album.id;
  }
  /** FL-702: the whole studio record, for the site's photo copies and inquiries. */
  async studioRecord(ownerId: string) {
    const { rows } = await sql<{
      revision: string;
      value: PhotographySite | StudioRecord;
    }>`SELECT revision,value FROM public.photography_studio_site WHERE "ownerId"=${ownerId}::uuid`.execute(this.db);
    const stored = rows[0]?.value;
    const record: StudioRecord = stored && 'site' in stored ? stored : { site: stored ?? null, presets: [] };
    return { revision: rows[0]?.revision ?? null, record };
  }
  /** FL-702: the studio whose website answers at /studio/<slug>. */
  async siteOwnerBySlug(slug: string) {
    const { rows } = await sql<{ ownerId: string }>`SELECT "ownerId" FROM public.photography_studio_site
      WHERE value->'site'->>'slug' = ${slug} LIMIT 1`.execute(this.db);
    return rows[0]?.ownerId;
  }
  /** FL-702: the description a photographer gave each photograph, used as the website's alt text. */
  async assetDescriptions(ownerId: string, ids: string[]) {
    if (ids.length === 0) return new Map<string, string>();
    const rows = await this.db
      .selectFrom('asset_exif')
      .innerJoin('asset', 'asset.id', 'asset_exif.assetId')
      .select(['asset.id', 'asset_exif.description'])
      .where('asset.ownerId', '=', ownerId)
      .where('asset.id', 'in', ids)
      .execute();
    return new Map(rows.filter((row) => row.description?.trim()).map((row) => [row.id, row.description!.trim()]));
  }
  async studioOwner(ownerId: string) {
    return this.db
      .selectFrom('user')
      .select([sql<string>`coalesce(email, '')`.as('email'), 'name'])
      .where('id', '=', ownerId)
      .where('status', '=', UserStatus.Active)
      .where('deletedAt', 'is', null)
      .executeTakeFirst();
  }
  /**
   * Galleries with a reminder switched on, a page at a time. Only live ones (FL-1234), as `live()` checks: the
   * album is not deleted and the studio still owns it and is active, so a removed gallery or a deactivated
   * studio sends no more reminders.
   */
  async remindable(cursor: string | null = null) {
    const { rows } = await sql<WorkflowRow>`SELECT workflow.* FROM ${TABLE} workflow
      JOIN public.album album ON album.id=workflow."albumId"
      JOIN public.album_user membership ON membership."albumId"=album.id AND membership."userId"=workflow."ownerId" AND membership.role='owner'
      JOIN public."user" studio ON studio.id=workflow."ownerId"
      WHERE (workflow.value->'config'->'reminders'->>'selection' = 'true' OR workflow.value->'config'->'reminders'->>'paymentAndExpiry' = 'true')
        AND album."deletedAt" IS NULL AND studio."deletedAt" IS NULL AND studio.status='active'
        AND (${cursor}::uuid IS NULL OR workflow.id > ${cursor}::uuid) ORDER BY workflow.id LIMIT 200`.execute(this.db);
    return rows;
  }
  async unfinished(cursor: string | null = null) {
    const { rows } = await sql<WorkflowRow>`SELECT * FROM ${TABLE}
      WHERE value->'publication'->>'status' IN ('queued','rendering') AND (${cursor}::uuid IS NULL OR id > ${cursor}::uuid) ORDER BY id LIMIT 200`.execute(
      this.db,
    );
    return rows;
  }
}
