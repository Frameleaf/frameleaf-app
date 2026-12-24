import { Injectable } from '@nestjs/common';
import { Kysely, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { PartnerOriginRepository } from 'src/repositories/partner-origin.repository.js';
import { DB } from 'src/schema/index.js';
import { type ICloudFaceCropRecord, type ICloudPersonRecord, faceBoxIoU } from 'src/utils/icloud-records.js';
import { isNotLocked } from 'src/utils/locked.js';

export const ICLOUD_PEOPLE_MIN_IOU = 0.45;

export type LocalAssetFace = {
  assetId: string;
  personGroupId: string;
  personName: string;
  imageWidth: number;
  imageHeight: number;
  boundingBoxX1: number;
  boundingBoxY1: number;
  boundingBoxX2: number;
  boundingBoxY2: number;
};

/**
 * Resolves unambiguous blank-person name assignments from iCloud People + FaceCrops matched against
 * local Frameleaf `asset_face` bounding boxes via IoU >= 0.45.
 *
 * Guarantees:
 * - Never overwrites a non-blank local `person.name`.
 * - Never merges, splits, or reassigns face clusters.
 * - Evaluates ALL non-deleted crops (including unnamed ones) so a local group is only named when
 *   every matched crop agrees on one single non-empty trimmed name.
 */
export function resolveUnambiguousPersonNames(
  people: readonly ICloudPersonRecord[],
  crops: readonly ICloudFaceCropRecord[],
  assetIdBySource: ReadonlyMap<string, string>,
  localFaces: readonly LocalAssetFace[],
): { matchedCrops: number; assignments: Map<string, string> } {
  const nameByPersonId = new Map<string, string>();
  for (const person of people) {
    if (person.deleted) continue;
    const trimmed = person.fullName.trim();
    if (trimmed) {
      nameByPersonId.set(person.personId, trimmed);
    }
  }
  if (nameByPersonId.size === 0 || crops.length === 0 || localFaces.length === 0) {
    return { matchedCrops: 0, assignments: new Map() };
  }

  const facesByAsset = new Map<string, LocalAssetFace[]>();
  const existingNameByGroup = new Map<string, string>();
  for (const face of localFaces) {
    const bucket = facesByAsset.get(face.assetId) ?? [];
    bucket.push(face);
    facesByAsset.set(face.assetId, bucket);
    if (face.personName.trim()) {
      existingNameByGroup.set(face.personGroupId, face.personName.trim());
    }
  }

  const candidateNamesByGroup = new Map<string, Set<string>>();
  let matchedCrops = 0;

  for (const crop of crops) {
    if (crop.deleted) continue;
    const assetId = assetIdBySource.get(crop.sourceAssetId);
    if (!assetId) continue;
    const faces = facesByAsset.get(assetId);
    if (!faces || faces.length === 0) continue;

    let bestFace: LocalAssetFace | undefined;
    let bestIou = 0;
    let tied = false;

    for (const face of faces) {
      const iou = faceBoxIoU(crop, face);
      if (iou < ICLOUD_PEOPLE_MIN_IOU) continue;
      if (iou > bestIou + 1e-6) {
        bestFace = face;
        bestIou = iou;
        tied = false;
      } else if (Math.abs(iou - bestIou) <= 1e-6) {
        tied = true;
      }
    }

    if (!bestFace || tied) continue;
    matchedCrops++;
    // Record empty string for unnamed/missing persons so mixed named+unnamed crops reject auto-naming.
    const iCloudName = nameByPersonId.get(crop.personId) ?? '';
    const votes = candidateNamesByGroup.get(bestFace.personGroupId) ?? new Set<string>();
    votes.add(iCloudName);
    candidateNamesByGroup.set(bestFace.personGroupId, votes);
  }

  const assignments = new Map<string, string>();
  for (const [personGroupId, votes] of candidateNamesByGroup) {
    if (existingNameByGroup.has(personGroupId)) continue;
    if (votes.size !== 1) continue;
    const [onlyName] = votes;
    if (onlyName) {
      assignments.set(personGroupId, onlyName);
    }
  }

  return { matchedCrops, assignments };
}

@Injectable()
export class ICloudPeopleRepository {
  constructor(
    @InjectKysely()
    private readonly db: Kysely<DB>,
  ) {}

  /**
   * Non-destructively fills blank `person.name` overlays for `ownerId` from one library's complete
   * iCloud `CPLPerson` + `CPLFaceCrop` inventory, matched against current unlocked visible `asset_face` rows.
   * Re-verifies the connection's `importPeopleNames` opt-in inside the write transaction.
   */
  async seedBlankPersonNames(
    connectionId: string,
    ownerId: string,
    libraryKey: string,
    people: readonly ICloudPersonRecord[],
    crops: readonly ICloudFaceCropRecord[],
  ): Promise<{ matchedCrops: number; namedPersonGroupIds: string[] }> {
    const hasNamedPerson = people.some((person) => !person.deleted && person.fullName.trim().length > 0);
    const activeCrops = crops.filter((crop) => !crop.deleted);
    if (!hasNamedPerson || activeCrops.length === 0) {
      return { matchedCrops: 0, namedPersonGroupIds: [] };
    }

    const sourceAssetIds = [...new Set(activeCrops.map((crop) => crop.sourceAssetId))];
    const { rows: mapped } = await sql<{ sourceAssetId: string; assetId: string }>`
      SELECT DISTINCT ON (r."sourceAssetId") r."sourceAssetId", r."assetId"
      FROM public.icloud_resource r
      JOIN asset a ON a.id = r."assetId"
      WHERE r."connectionId" = ${connectionId}::uuid
        AND r."ownerId" = ${ownerId}::uuid
        AND r."libraryKey" = ${libraryKey}
        AND r."auditRequestId" IS NULL
        AND r.role = 'original'
        AND coalesce((r.source->>'current')::boolean, true)
        AND r.status IN ('committed', 'finalized', 'reused')
        AND r."assetId" IS NOT NULL
        AND r."sourceAssetId" = ANY(${sourceAssetIds}::text[])
        AND a."ownerId" = ${ownerId}::uuid
        AND a."deletedAt" IS NULL
        AND ${isNotLocked('a')}
      ORDER BY r."sourceAssetId", r.id
    `.execute(this.db);

    if (mapped.length === 0) {
      return { matchedCrops: 0, namedPersonGroupIds: [] };
    }

    const assetIdBySource = new Map<string, string>();
    const assetIds: string[] = [];
    for (const row of mapped) {
      assetIdBySource.set(row.sourceAssetId, row.assetId);
      assetIds.push(row.assetId);
    }

    const { rows: localFaces } = await sql<LocalAssetFace>`
      SELECT
        f."assetId",
        f."personGroupId",
        coalesce(p.name, '') AS "personName",
        f."imageWidth",
        f."imageHeight",
        f."boundingBoxX1",
        f."boundingBoxY1",
        f."boundingBoxX2",
        f."boundingBoxY2"
      FROM asset_face f
      JOIN person p ON p."personGroupId" = f."personGroupId" AND p."ownerId" = ${ownerId}::uuid
      WHERE f."assetId" = ANY(${assetIds}::uuid[])
        AND f."personGroupId" IS NOT NULL
        AND f."deletedAt" IS NULL
        AND f."isVisible" IS TRUE
    `.execute(this.db);

    const { matchedCrops, assignments } = resolveUnambiguousPersonNames(
      people,
      activeCrops,
      assetIdBySource,
      localFaces,
    );

    if (assignments.size === 0) {
      return { matchedCrops, namedPersonGroupIds: [] };
    }

    const namedPersonGroupIds: string[] = [];
    await this.db.transaction().execute(async (tx) => {
      // Bind the write to the live connection opt-in so a mid-run opt-out stops any late name write.
      const optedIn = await sql`
        SELECT id FROM public.icloud_connection
        WHERE id = ${connectionId}::uuid
          AND "ownerId" = ${ownerId}::uuid
          AND state = 'connected'
          AND coalesce((config->>'importPeopleNames')::boolean, false) IS TRUE
        FOR SHARE
      `.execute(tx);
      if (optedIn.rows.length !== 1) {
        return;
      }

      // a copy's origin row before its person row, the order every other person edit takes them in
      await sql`
        SELECT 1 FROM public.person_origin
        WHERE "ownerId" = ${ownerId}::uuid AND "personGroupId" = ANY(${assignments.keys().toArray()}::uuid[])
        ORDER BY "personGroupId" FOR UPDATE
      `.execute(tx);
      for (const [personGroupId, name] of assignments) {
        const result = await sql`
          UPDATE person
          SET name = ${name}, "updatedAt" = now()
          WHERE "ownerId" = ${ownerId}::uuid
            AND "personGroupId" = ${personGroupId}::uuid
            AND btrim(name) = ''
        `.execute(tx);
        if ((result.numAffectedRows ?? 0n) > 0n) {
          namedPersonGroupIds.push(personGroupId);
        }
      }
      // the name is this owner's own now, so a person copied from a partner no longer follows theirs
      await new PartnerOriginRepository(tx).markPersonOverridden(ownerId, namedPersonGroupIds, ['name']);
    });

    return { matchedCrops, namedPersonGroupIds };
  }
}
