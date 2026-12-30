import { Injectable } from '@nestjs/common';
import { Kysely, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import type { HiddenContentFilter } from 'src/utils/hidden-content.js';
import type { InterchangeCandidate } from 'src/utils/studio-interchange/media.js';
import { AssetStatus, AssetType, AssetVisibility, MediaOperationKind } from 'src/enum.js';
import { DB } from 'src/schema/index.js';
import { hiddenContentAssetIdExists } from 'src/utils/database.js';
import { isLocked, isNotLocked } from 'src/utils/locked.js';
import { TERMINAL_MEDIA_OPERATION_STATUSES } from 'src/utils/media-operation.js';
import { sourceTimecodeSeconds } from 'src/utils/source-timecode.js';

const kindOf = (type: string): InterchangeCandidate['kind'] =>
  type === AssetType.Video
    ? 'video'
    : type === AssetType.Audio
      ? 'audio'
      : type === AssetType.Image
        ? 'image'
        : 'other';

/**
 * Library lookups for the editor import (FL-1543). Only the owner's own active items in the timeline
 * or the archive are ever offered: a Locked item, a hidden part of a live photo or anything in the
 * trash is never revealed as a match.
 */
@Injectable()
export class StudioEditorImportRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  /**
   * FL-2042: movies of the original whose import is over. Every build that named the movie has
   * ended (completed, failed for good or cancelled, whether or not a worker ran it), and the last was
   * queued over a minute ago, so the builds of one start are never judged before all are queued.
   */
  // ponytail: scans the import jobs for each kept movie; there are a handful per owner per day
  getFinishedMovieUploads(limit = 100): Promise<{ id: string; ownerId: string }[]> {
    const named = (status: boolean) => sql<boolean>`exists (
      select 1 from media_operation o
      where o.kind = ${MediaOperationKind.StudioEditorImport}
        and o."ownerId" = u."ownerId"
        and o.snapshot->>'movieUploadId' = u.id::text
        ${status ? sql`and (o.status not in (${sql.join([...TERMINAL_MEDIA_OPERATION_STATUSES])}) or o."createdAt" > now() - interval '1 minute')` : sql``}
    )`;
    return this.db
      .selectFrom('studio_bundle_upload as u')
      .select(['u.id', 'u.ownerId'])
      .where(sql<boolean>`u.manifest->>'kind' = 'studio-editor-import'`)
      .where(named(false))
      .where((eb) => eb.not(named(true)))
      .limit(limit)
      .execute();
  }

  /**
   * FL-2043: copies of projects made for a comparison whose import has ended, left by a server that
   * stopped without removing them.
   */
  async getAbandonedMatchProjects(limit = 100): Promise<string[]> {
    const { rows } = await sql<{ id: string }>`
      SELECT project.id FROM studio_project project
      WHERE project."createRequestKey" LIKE 'editor-import-match:%'
        AND NOT EXISTS (
          SELECT 1 FROM media_operation o
          WHERE o."ownerId" = project."ownerId"
            AND o.id::text = split_part(project."createRequestKey", ':', 2)
            AND o.status NOT IN (${sql.join([...TERMINAL_MEDIA_OPERATION_STATUSES])})
        )
      LIMIT ${limit}
    `.execute(this.db);
    return rows.map(({ id }) => id);
  }

  private owned(ownerId: string) {
    return this.db
      .selectFrom('asset')
      .leftJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
      .leftJoin('asset_video', 'asset_video.assetId', 'asset.id')
      .select([
        'asset.id',
        'asset.originalFileName',
        'asset.type',
        'asset.duration',
        'asset_exif.exifImageWidth',
        'asset_exif.exifImageHeight',
        'asset_exif.fps',
        'asset_video.sourceTimecode',
      ])
      .where('asset.ownerId', '=', ownerId)
      .where('asset.deletedAt', 'is', null)
      .where('asset.status', '=', AssetStatus.Active)
      .where('asset.visibility', 'in', [AssetVisibility.Timeline, AssetVisibility.Archive])
      .where(isNotLocked('asset'));
  }

  private static toCandidate(row: {
    id: string;
    originalFileName: string;
    type: string;
    duration: number | null;
    exifImageWidth: number | null;
    exifImageHeight: number | null;
    fps: number | null;
    sourceTimecode: string | null;
  }): InterchangeCandidate {
    return {
      id: row.id,
      name: row.originalFileName,
      kind: kindOf(row.type),
      durationSeconds: typeof row.duration === 'number' && row.duration > 0 ? row.duration / 1000 : null,
      width: row.exifImageWidth,
      height: row.exifImageHeight,
      startSeconds: sourceTimecodeSeconds(row.sourceTimecode, row.fps),
    };
  }

  /** The owner's items named like any of these files, with or without the extension. */
  async getCandidates(ownerId: string, names: readonly string[]): Promise<InterchangeCandidate[]> {
    const stems = [...new Set(names.map((name) => name.replace(/\.[^./\\]+$/, '').toLowerCase()))].filter(Boolean);
    if (stems.length === 0) {
      return [];
    }
    const rows = await this.owned(ownerId)
      .where(sql<boolean>`lower(regexp_replace(asset."originalFileName", '\\.[^.]*$', '')) in (${sql.join(stems)})`)
      .limit(20_000)
      .execute();
    return rows.map((row) => StudioEditorImportRepository.toCandidate(row));
  }

  /** The owner's items with exactly these bytes (SHA-256), by checksum in hex. */
  async getByChecksums(ownerId: string, checksums: readonly Buffer[]): Promise<Map<string, string>> {
    if (checksums.length === 0) {
      return new Map();
    }
    const rows = await this.owned(ownerId)
      .select('asset.checksum')
      .where('asset.checksum', 'in', [...checksums])
      .execute();
    return new Map(rows.map((row) => [row.checksum.toString('hex'), row.id]));
  }

  /** Which of these items the owner can still use as a match (theirs, active, not Locked), with what is known of them. */
  async getUsableFacts(ownerId: string, ids: readonly string[]): Promise<Map<string, InterchangeCandidate>> {
    if (ids.length === 0) {
      return new Map();
    }
    const rows = await this.owned(ownerId)
      .where('asset.id', 'in', [...ids])
      .execute();
    return new Map(rows.map((row) => [row.id, StudioEditorImportRepository.toCandidate(row)]));
  }

  /**
   * FL-1566: the same usable items with where each original file is and how large, for sending a
   * project to another editor. A Locked, hidden or trashed item is never among them.
   */
  async getOriginals(
    ownerId: string,
    ids: readonly string[],
  ): Promise<Map<string, { name: string; kind: InterchangeCandidate['kind']; path: string; sizeBytes: number }>> {
    if (ids.length === 0) {
      return new Map();
    }
    const rows = await this.owned(ownerId)
      .select(['asset.originalPath', 'asset_exif.fileSizeInByte'])
      .where('asset.id', 'in', [...ids])
      .execute();
    return new Map(
      rows.map((row) => [
        row.id,
        {
          name: row.originalFileName,
          kind: kindOf(row.type),
          path: row.originalPath,
          sizeBytes: Number(row.fileSizeInByte ?? 0),
        },
      ]),
    );
  }

  /**
   * FL-1566: which of these are the owner's Locked items, or matched by the owner's Locked rules
   * (`ruleMatches`), whatever the session may see. Their clips are left out of a file made for another
   * editor, so not even a clip's label leaves with it.
   */
  async getLocked(ownerId: string, ids: readonly string[], ruleMatches?: HiddenContentFilter): Promise<Set<string>> {
    if (ids.length === 0) {
      return new Set();
    }
    const rows = await this.db
      .selectFrom('asset')
      .select('asset.id')
      .where('asset.ownerId', '=', ownerId)
      .where('asset.id', 'in', [...ids])
      .where((eb) =>
        ruleMatches
          ? eb.or([isLocked('asset'), hiddenContentAssetIdExists(sql.ref('asset.id'), ruleMatches)])
          : isLocked('asset'),
      )
      .execute();
    return new Set(rows.map((row) => row.id));
  }

  async getUsable(ownerId: string, ids: readonly string[]): Promise<Set<string>> {
    return new Set((await this.getUsableFacts(ownerId, ids)).keys());
  }
}
