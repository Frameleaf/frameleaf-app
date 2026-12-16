import { Injectable } from '@nestjs/common';
import { Kysely, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import type {
  AssetContentCredentialsDetailDto,
  AssetContentCredentialsSummaryDto,
} from 'src/dtos/content-credentials.dto.js';
import type { ExtractedContentCredentials, TrimmedContentCredentialManifest } from 'src/utils/content-credentials.js';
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
   * what was inspected, preventing a stale read from describing a replaced original.
   */
  async upsert(
    assetId: string,
    credential: ExtractedContentCredentials,
    source?: ContentCredentialSourceIdentity,
  ): Promise<void> {
    const manifestJson = JSON.stringify(credential.activeManifest);
    const errors = credential.validationErrors.length > 0 ? credential.validationErrors : null;

    if (source) {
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
      `.execute(this.db);
      return;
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
  }

  /**
   * Deletes a stored credential row; when `source` is given, deletes only while the asset's stored
   * original checksum and path still match what was inspected.
   */
  async deleteByAssetId(assetId: string, source?: ContentCredentialSourceIdentity): Promise<void> {
    if (source) {
      await sql`
        DELETE FROM asset_content_credential acc
        USING asset a
        WHERE acc."assetId" = ${assetId}::uuid
          AND a.id = acc."assetId"
          AND a.checksum = ${source.checksum}
          AND a."originalPath" = ${source.originalPath}
      `.execute(this.db);
      return;
    }
    await sql`DELETE FROM asset_content_credential WHERE "assetId" = ${assetId}::uuid`.execute(this.db);
  }

  /**
   * Returns one id-ordered slice of active, online assets in supported C2PA containers that have not
   * yet been read at `readVersion`.
   */
  async getBackfillSlice({
    afterId,
    limit,
    readVersion,
  }: {
    afterId: string | null;
    limit: number;
    readVersion: number;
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
        AND a."originalPath" IS NOT NULL
        AND a."originalPath" <> ''
        AND a."originalPath" ~* ${SUPPORTED_EXT_REGEX}
        AND (acc."assetId" IS NULL OR acc."readVersion" < ${readVersion})
        ${afterId ? sql`AND a.id > ${afterId}::uuid` : sql``}
      ORDER BY a.id ASC
      LIMIT ${limit}
    `.execute(this.db);

    return result.rows;
  }

  /** Fetches specific previously-failed asset IDs that are still active and online for retry. */
  async getBackfillByIds(ids: string[], readVersion: number): Promise<ContentCredentialBackfillCandidate[]> {
    if (ids.length === 0) {
      return [];
    }
    const result = await sql<ContentCredentialBackfillCandidate>`
      SELECT
        a.id,
        a."originalPath",
        a."originalFileName",
        a.checksum
      FROM asset a
      LEFT JOIN asset_content_credential acc ON acc."assetId" = a.id
      WHERE a.id = ANY(${ids}::uuid[])
        AND a."deletedAt" IS NULL
        AND a."isOffline" = false
        AND a."originalPath" IS NOT NULL
        AND a."originalPath" <> ''
        AND a."originalPath" ~* ${SUPPORTED_EXT_REGEX}
        AND (acc."assetId" IS NULL OR acc."readVersion" < ${readVersion})
      ORDER BY a.id ASC
    `.execute(this.db);

    return result.rows;
  }

  /** True when at least one offline asset in a supported C2PA container still lacks a row at `readVersion`. */
  async hasOfflineBackfillCandidates(readVersion: number): Promise<boolean> {
    const result = await sql<{ exists: boolean }>`
      SELECT EXISTS (
        SELECT 1
        FROM asset a
        LEFT JOIN asset_content_credential acc ON acc."assetId" = a.id
        WHERE a."deletedAt" IS NULL
          AND a."isOffline" = true
          AND a."originalPath" IS NOT NULL
          AND a."originalPath" <> ''
          AND a."originalPath" ~* ${SUPPORTED_EXT_REGEX}
          AND (acc."assetId" IS NULL OR acc."readVersion" < ${readVersion})
      ) AS exists
    `.execute(this.db);

    return result.rows[0]?.exists ?? false;
  }
}
