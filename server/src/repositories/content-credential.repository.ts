import { Injectable } from '@nestjs/common';
import { Kysely, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import type {
  AssetContentCredentialsDetailDto,
  AssetContentCredentialsSummaryDto,
} from 'src/dtos/content-credentials.dto.js';
import type { ExtractedContentCredentials, TrimmedContentCredentialManifest } from 'src/utils/content-credentials.js';
import { CONTENT_CREDENTIALS_STEP } from 'src/queue/processing-failure.js';
import { publicationDatabase } from 'src/queue/transaction.js';
import { DB } from 'src/schema/index.js';
import { CONTENT_CREDENTIALS_SUPPORTED_EXTENSIONS, deriveValidationState } from 'src/utils/content-credentials.js';

export type AssetContentCredentialRow = {
  assetId: string;
  activeManifest: TrimmedContentCredentialManifest | null;
  signer: string | null;
  signedAt: Date | string | null;
  claimGenerator: string | null;
  isAiGenerated: boolean;
  isAiEdited: boolean;
  validationOk: boolean;
  validationErrors: string[] | null;
  readVersion: number;
};

export type ContentCredentialBackfillCandidate = {
  id: string;
  originalPath: string;
  originalFileName: string;
  checksum: Buffer;
};

export type ContentCredentialSourceIdentity = {
  checksum: Buffer;
  originalPath: string;
};

const toIsoOrNull = (value: Date | string | null | undefined): string | null => {
  if (!value) {
    return null;
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
};

export const mapContentCredentialsSummary = (row: AssetContentCredentialRow): AssetContentCredentialsSummaryDto => {
  const manifest = row.activeManifest;
  const hasIngredients = Array.isArray(manifest?.ingredients) && manifest.ingredients.length > 0;
  return {
    signer: row.signer,
    signedAt: toIsoOrNull(row.signedAt),
    claimGenerator: row.claimGenerator,
    isAiGenerated: row.isAiGenerated,
    isAiEdited: row.isAiEdited,
    isValid: row.validationOk,
    hasIngredients,
  };
};

export const mapContentCredentialsDetail = (row: AssetContentCredentialRow): AssetContentCredentialsDetailDto => {
  const manifest = row.activeManifest;
  const validationErrors = Array.isArray(row.validationErrors) ? row.validationErrors : [];
  const validationState = manifest?.validationState ?? deriveValidationState(row.validationOk, validationErrors);
  const ingredients = Array.isArray(manifest?.ingredients) ? manifest.ingredients : [];
  const history = Array.isArray(manifest?.history) ? manifest.history : [];

  return {
    signer: row.signer,
    signedAt: toIsoOrNull(row.signedAt),
    claimGenerator: row.claimGenerator,
    isAiGenerated: row.isAiGenerated,
    isAiEdited: row.isAiEdited,
    isValid: row.validationOk,
    validationState,
    validationErrors,
    aiDescription: manifest?.aiDescription ?? null,
    hasIngredients: ingredients.length > 0,
    activeManifest: manifest ? (manifest as unknown as Record<string, unknown>) : null,
    ingredients,
    history,
    originalPreservesCredentials: true,
  };
};

const SUPPORTED_EXT_REGEX =
  String.raw`\.(` + CONTENT_CREDENTIALS_SUPPORTED_EXTENSIONS.map((ext) => ext.slice(1)).join('|') + ')$';

/** An asset (`a`, with its credentials `acc`) in a supported C2PA container without a row at `readVersion`. */
const unreadAt = (readVersion: number) => sql<boolean>`(
  a."originalPath" IS NOT NULL
  AND a."originalPath" <> ''
  AND a."originalPath" ~* ${SUPPORTED_EXT_REGEX}
  AND (acc."assetId" IS NULL OR acc."readVersion" < ${readVersion})
)`;

const keptForRetry = sql<boolean>`EXISTS (
  SELECT 1 FROM asset_processing_failure kept
  WHERE kept."assetId" = a.id AND kept.step = ${CONTENT_CREDENTIALS_STEP}
)`;

@Injectable()
export class ContentCredentialRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {
    this.db = publicationDatabase(this.db);
  }

  async getByAssetId(assetId: string): Promise<AssetContentCredentialRow | null> {
    const result = await sql<AssetContentCredentialRow>`
      SELECT
        "assetId",
        "activeManifest",
        signer,
        "signedAt",
        "claimGenerator",
        "isAiGenerated",
        "isAiEdited",
        "validationOk",
        "validationErrors",
        "readVersion"
      FROM asset_content_credential
      WHERE "assetId" = ${assetId}::uuid
    `.execute(this.db);

    return result.rows[0] ?? null;
  }

  /**
   * Upserts C2PA credentials only while the asset's stored original checksum and path still match
   * what was inspected, preventing a stale read from describing a replaced original. Returns whether they did.
   */
  async upsert(
    assetId: string,
    credential: ExtractedContentCredentials,
    source?: ContentCredentialSourceIdentity,
  ): Promise<boolean> {
    const manifestJson = JSON.stringify(credential.activeManifest);
    const errors = credential.validationErrors.length > 0 ? credential.validationErrors : null;

    if (source) {
      const result = await sql`
        INSERT INTO asset_content_credential (
          "assetId",
          "activeManifest",
          signer,
          "signedAt",
          "claimGenerator",
          "isAiGenerated",
          "isAiEdited",
          "validationOk",
          "validationErrors",
          "readVersion"
        )
        SELECT
          a.id,
          ${manifestJson}::jsonb,
          ${credential.signer},
          ${credential.signedAt},
          ${credential.claimGenerator},
          ${credential.isAiGenerated},
          ${credential.isAiEdited},
          ${credential.validationOk},
          ${errors},
          ${credential.readVersion}
        FROM asset a
        WHERE a.id = ${assetId}::uuid
          AND a.checksum = ${source.checksum}
          AND a."originalPath" = ${source.originalPath}
        ON CONFLICT ("assetId") DO UPDATE SET
          "activeManifest" = EXCLUDED."activeManifest",
          signer = EXCLUDED.signer,
          "signedAt" = EXCLUDED."signedAt",
          "claimGenerator" = EXCLUDED."claimGenerator",
          "isAiGenerated" = EXCLUDED."isAiGenerated",
          "isAiEdited" = EXCLUDED."isAiEdited",
          "validationOk" = EXCLUDED."validationOk",
          "validationErrors" = EXCLUDED."validationErrors",
          "readVersion" = EXCLUDED."readVersion"
        RETURNING "assetId"
      `.execute(this.db);
      return result.rows.length > 0;
    }

    await sql`
      INSERT INTO asset_content_credential (
        "assetId",
        "activeManifest",
        signer,
        "signedAt",
        "claimGenerator",
        "isAiGenerated",
        "isAiEdited",
        "validationOk",
        "validationErrors",
        "readVersion"
      )
      VALUES (
        ${assetId}::uuid,
        ${manifestJson}::jsonb,
        ${credential.signer},
        ${credential.signedAt},
        ${credential.claimGenerator},
        ${credential.isAiGenerated},
        ${credential.isAiEdited},
        ${credential.validationOk},
        ${errors},
        ${credential.readVersion}
      )
      ON CONFLICT ("assetId") DO UPDATE SET
        "activeManifest" = EXCLUDED."activeManifest",
        signer = EXCLUDED.signer,
        "signedAt" = EXCLUDED."signedAt",
        "claimGenerator" = EXCLUDED."claimGenerator",
        "isAiGenerated" = EXCLUDED."isAiGenerated",
        "isAiEdited" = EXCLUDED."isAiEdited",
        "validationOk" = EXCLUDED."validationOk",
        "validationErrors" = EXCLUDED."validationErrors",
        "readVersion" = EXCLUDED."readVersion"
    `.execute(this.db);
    return true;
  }

  /**
   * Deletes a stored credential row; when `source` is given, deletes only while the asset's stored
   * original checksum and path still match what was inspected. Returns whether they did, also without a row.
   */
  async deleteByAssetId(assetId: string, source?: ContentCredentialSourceIdentity): Promise<boolean> {
    if (source) {
      const result = await sql`
        WITH inspected AS (
          SELECT a.id
          FROM asset a
          WHERE a.id = ${assetId}::uuid
            AND a.checksum = ${source.checksum}
            AND a."originalPath" = ${source.originalPath}
        ), cleared AS (
          DELETE FROM asset_content_credential acc
          USING inspected
          WHERE acc."assetId" = inspected.id
            AND NOT (COALESCE(acc."validationErrors", ARRAY[]::text[]) @> ARRAY['frameleaf.signingFailed']::text[])
        )
        SELECT id FROM inspected
      `.execute(this.db);
      return result.rows.length > 0;
    }
    await sql`DELETE FROM asset_content_credential WHERE "assetId" = ${assetId}::uuid`.execute(this.db);
    return true;
  }

  /**
   * Returns one id-ordered slice of active, online assets in supported C2PA containers that have not
   * yet been read at `readVersion`: those after the cursor that nothing keeps for another try or, with
   * `retries`, those kept for another try.
   */
  async getBackfillSlice({
    afterId,
    limit,
    readVersion,
    retries,
  }: {
    afterId: string | null;
    limit: number;
    readVersion: number;
    retries: boolean;
  }): Promise<ContentCredentialBackfillCandidate[]> {
    const result = await sql<ContentCredentialBackfillCandidate>`
      SELECT
        a.id,
        a."originalPath",
        a."originalFileName",
        a.checksum
      FROM asset a
      LEFT JOIN asset_content_credential acc ON acc."assetId" = a.id
      WHERE a."deletedAt" IS NULL
        AND a."isOffline" = false
        AND ${unreadAt(readVersion)}
        AND ${retries ? sql`` : sql`NOT`} ${keptForRetry}
        ${afterId ? sql`AND a.id > ${afterId}::uuid` : sql``}
      ORDER BY a.id ASC
      LIMIT ${limit}
    `.execute(this.db);

    return result.rows;
  }

  /** Keeps an asset whose original could not be read for another try. */
  async keepForRetry(assetIds: string[]): Promise<void> {
    if (assetIds.length === 0) {
      return;
    }
    await sql`
      INSERT INTO asset_processing_failure ("assetId", step, attempts, "lastError", "lastFailedAt")
      SELECT a.id, ${CONTENT_CREDENTIALS_STEP}, 1, 'unreadable', now() FROM asset a WHERE a.id = ANY(${assetIds}::uuid[])
      ON CONFLICT DO NOTHING
    `.execute(this.db);
  }

  /**
   * Keeps the assets a slice passed over for another try: every unread one with an id after `afterId` up to
   * `lastId` that is not in `sliceIds`. It was offline (a library scan also marks it deleted) or in the Trash
   * when the slice was taken, and may be back by now.
   */
  async keepPassedOver({
    afterId,
    lastId,
    sliceIds,
    readVersion,
  }: {
    afterId: string | null;
    lastId: string | null;
    sliceIds: string[];
    readVersion: number;
  }): Promise<void> {
    await sql`
      INSERT INTO asset_processing_failure ("assetId", step, attempts, "lastError", "lastFailedAt")
      SELECT a.id, ${CONTENT_CREDENTIALS_STEP}, 1, 'away', now()
      FROM asset a
      LEFT JOIN asset_content_credential acc ON acc."assetId" = a.id
      WHERE ${unreadAt(readVersion)}
        AND a.id <> ALL(${sliceIds}::uuid[])
        ${afterId ? sql`AND a.id > ${afterId}::uuid` : sql``}
        ${lastId ? sql`AND a.id <= ${lastId}::uuid` : sql``}
      ON CONFLICT DO NOTHING
    `.execute(this.db);
  }

  async stopRetry(assetId: string): Promise<void> {
    await this.db
      .deleteFrom('asset_processing_failure')
      .where('assetId', '=', assetId)
      .where('step', '=', CONTENT_CREDENTIALS_STEP)
      .execute();
  }

  /** True while any asset kept for another try still has not been read at `readVersion`. */
  async hasRetries(readVersion: number): Promise<boolean> {
    const result = await sql<{ exists: boolean }>`
      SELECT EXISTS (
        SELECT 1
        FROM asset a
        LEFT JOIN asset_content_credential acc ON acc."assetId" = a.id
        WHERE ${unreadAt(readVersion)} AND ${keptForRetry}
      ) AS exists
    `.execute(this.db);

    return result.rows[0]?.exists ?? false;
  }
}
