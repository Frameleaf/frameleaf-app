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

  async upsert(assetId: string, credential: ExtractedContentCredentials): Promise<void> {
    const manifestJson = JSON.stringify(credential.activeManifest);
    const errors = credential.validationErrors.length > 0 ? credential.validationErrors : null;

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

  async deleteByAssetId(assetId: string): Promise<void> {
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
    const extPattern =
      String.raw`\.(` + CONTENT_CREDENTIALS_SUPPORTED_EXTENSIONS.map((ext) => ext.slice(1)).join('|') + ')$';
    const result = await sql<ContentCredentialBackfillCandidate>`
      SELECT
        a.id,
        a."originalPath",
        a."originalFileName"
      FROM asset a
      LEFT JOIN asset_content_credential acc ON acc."assetId" = a.id
      WHERE a."deletedAt" IS NULL
        AND a."isOffline" = false
        AND a."originalPath" IS NOT NULL
        AND a."originalPath" <> ''
        AND a."originalPath" ~* ${extPattern}
        AND (acc."assetId" IS NULL OR acc."readVersion" < ${readVersion})
        ${afterId ? sql`AND a.id > ${afterId}::uuid` : sql``}
      ORDER BY a.id ASC
      LIMIT ${limit}
    `.execute(this.db);

    return result.rows;
  }
}
