import { Injectable } from '@nestjs/common';
import { Kysely, type Transaction, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import type { PersonResetItems, PersonResetMode, PersonResetStatus } from 'src/schema/tables/person-reset.table.js';
import type { PersonRelationshipEdge, StoredRelationship } from 'src/utils/person-relationship.js';
import { publicationDatabase } from 'src/queue/transaction.js';
import { MERGE_CENTRE_FACES } from 'src/repositories/internal/person-helpers.js';
import { DB } from 'src/schema/index.js';
import { refuseRelationship } from 'src/utils/person-relationship.js';

/** FL-2385: everything a merge takes away with the merged person, kept on its history entry so undo can restore it. */
export type MergeDetails = {
  faceIds: string[];
  videoFaceIds: string[];
  person: {
    birthDate: string | null;
    isHidden: boolean;
    isFavorite: boolean;
    color: string | null;
    linkedUserId: string | null;
    /** Only a photo the owner picked; any other is chosen afresh */
    featuredFaceId: string | null;
  };
  profile: {
    deathDate: string | null;
    notes: string | null;
    birthDatePrecision: string | null;
    deathDatePrecision: string | null;
  } | null;
  categoryIds: string[];
  relationships: StoredRelationship[];
  /** What the person who stayed gained of those */
  gainedRelationships: StoredRelationship[];
  partnerLinks: Array<{ sourcePersonGroupId: string; kind: string; correctionId: string | null }>;
  /** Only on a merge made again by undoing a reset: when it was first made */
  mergedAt?: string;
};

export type MergeEntry = {
  id: string;
  fromPersonId: string;
  fromPersonName: string;
  toPersonId: string;
  undoneAt: Date | null;
  mergedAt: Date;
  details: MergeDetails | null;
};

export type MergeDay = { day: string; count: number };

export type PersonResetRow = {
  id: string;
  ownerId: string;
  personId: string;
  mode: PersonResetMode;
  status: PersonResetStatus;
  total: number;
  done: number;
  skipped: number;
  createdAt: Date;
};

const RESET_COLUMNS = sql.raw(`id, "ownerId", "personId", mode, status, total, done, skipped, "createdAt"`);

/** A merge's history entry was written seconds after its faces moved; a face stamped longer before is not its own. */
const MERGE_RECORD_LAG_US = 10 * 60 * 1_000_000;

/**
 * Which past merge moved each face. Before FL-2385 the history did not say, but a merge stamps the faces it moves
 * and then writes its entry, so a face belongs to the first merge recorded after its stamp. Both lists are in time
 * order, in microseconds. A face whose first later merge went to someone else, or kept its own list, is left out.
 * ponytail: two merges made at the same moment can swap faces; merges were made one at a time in the app.
 */
export const matchFacesToMerges = (
  faces: Array<{ id: string; at: number }>,
  merges: Array<{ id: string; at: number; candidate: boolean }>,
): Map<string, string[]> => {
  const matched = new Map<string, string[]>();
  let index = 0;
  for (const face of faces) {
    while (index < merges.length && merges[index].at < face.at) {
      index++;
    }
    const merge = merges[index];
    if (merge?.candidate && merge.at - face.at <= MERGE_RECORD_LAG_US) {
      const list = matched.get(merge.id);
      if (list) {
        list.push(face.id);
      } else {
        matched.set(merge.id, [face.id]);
      }
    }
  }
  return matched;
};

const splitAssets = (rows: Array<{ id: string; video: boolean }>) => ({
  photos: rows.filter(({ video }) => !video).map(({ id }) => id),
  videos: rows.filter(({ video }) => video).map(({ id }) => id),
});

/** The time a merge was first made. Undoing a reset records the merge anew, and keeps the first time in its details. */
const MERGED_AT = sql.raw(`COALESCE((entry."mergeDetails"->>'mergedAt')::timestamptz, entry."createdAt")`);

/** FL-2385: undoing merges, sorting a person's faces again, and the count behind the merge limit. */
@Injectable()
export class PersonResetRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {
    this.db = publicationDatabase(this.db);
  }

  /** Read inside the merge's transaction, before anything moves; the merge itself says which faces it moved. */
  async getMergeDetails(
    ownerId: string,
    personGroupId: string,
  ): Promise<Omit<MergeDetails, 'faceIds' | 'videoFaceIds' | 'gainedRelationships'>> {
    const { rows } = await sql<{ details: Omit<MergeDetails, 'faceIds' | 'videoFaceIds' | 'gainedRelationships'> }>`
      SELECT jsonb_build_object(
        'person', jsonb_build_object('birthDate', person."birthDate", 'isHidden', person."isHidden",
          'isFavorite', person."isFavorite", 'color', person.color, 'linkedUserId', person."linkedUserId",
          'featuredFaceId', CASE WHEN person."isFeaturedFaceManual" THEN person."faceAssetId" END),
        'profile', (
          SELECT jsonb_build_object('deathDate', profile."deathDate", 'notes', profile.notes,
            'birthDatePrecision', profile."birthDatePrecision", 'deathDatePrecision', profile."deathDatePrecision")
          FROM person_profile profile
          WHERE profile."ownerId" = person."ownerId" AND profile."personId" = person."personGroupId"),
        'categoryIds', COALESCE((
          SELECT jsonb_agg(member."categoryId") FROM person_category_member member
          WHERE member."ownerId" = person."ownerId" AND member."personId" = person."personGroupId"), '[]'),
        'relationships', COALESCE((
          SELECT jsonb_agg(jsonb_build_object('id', edge.id, 'personGroupId', edge."personGroupId",
            'relatedPersonGroupId', edge."relatedPersonGroupId", 'kind', edge.kind, 'parentRole', edge."parentRole"))
          FROM person_relationship edge
          WHERE edge."ownerId" = person."ownerId"
            AND edge."personGroupId" IS NOT NULL
            AND edge."relatedPersonGroupId" IS NOT NULL
            AND person."personGroupId" IN (edge."personGroupId", edge."relatedPersonGroupId")), '[]'),
        'partnerLinks', COALESCE((
          SELECT jsonb_agg(jsonb_build_object('sourcePersonGroupId', link."sourcePersonGroupId", 'kind', link.kind,
            'correctionId', link."correctionId"))
          FROM partner_person_link link
          WHERE link."ownerId" = person."ownerId" AND link."personGroupId" = person."personGroupId"), '[]')
      ) AS details
      FROM person
      WHERE person."ownerId" = ${ownerId}::uuid AND person."personGroupId" = ${personGroupId}::uuid
    `.execute(this.db);
    return rows[0].details;
  }

  /** How many people stand merged into each person, those merged into them before included. */
  async getMergedCounts(ownerId: string, personIds?: string[]): Promise<Map<string, number>> {
    const { rows } = await sql<{ personId: string; count: number }>`
      SELECT entry."toPersonId" AS "personId", sum(COALESCE(entry."mergedCount", 1))::int AS count
      FROM public.face_correction entry
      JOIN person ON person."ownerId" = entry."ownerId" AND person."personGroupId" = entry."toPersonId"
      WHERE entry."ownerId" = ${ownerId}::uuid AND entry.action = 'merge' AND entry."undoneAt" IS NULL
        ${personIds ? sql`AND entry."toPersonId" = ANY(${personIds}::uuid[])` : sql``}
      GROUP BY entry."toPersonId"
    `.execute(this.db);
    return new Map(rows.map(({ personId, count }) => [personId, count]));
  }

  /** Whether `personId` began as faces split off `fromId`, a split that stands, and got no faces of anybody else since. */
  async isSplitFrom(ownerId: string, personId: string, fromId: string): Promise<boolean> {
    const { rows } = await sql`
      SELECT 1 FROM public.face_correction split
      WHERE split."ownerId" = ${ownerId}::uuid AND split.action = 'new-person' AND split."undoneAt" IS NULL
        AND split."fromPersonId" = ${fromId}::uuid AND split."toPersonId" = ${personId}::uuid
        AND NOT EXISTS (
          SELECT 1 FROM public.face_correction later
          WHERE later."ownerId" = ${ownerId}::uuid AND later.action IN ('merge', 'reassign', 'new-person')
            AND later."undoneAt" IS NULL AND later."toPersonId" = ${personId}::uuid
            AND later."fromPersonId" IS DISTINCT FROM ${fromId}::uuid)
      LIMIT 1
    `.execute(this.db);
    return rows.length > 0;
  }

  async getCheckedCounts(ownerId: string): Promise<Map<string, number>> {
    const { rows } = await sql<{ personId: string; count: number }>`
      SELECT "personId", "mergeCheckedCount" AS count FROM person_profile
      WHERE "ownerId" = ${ownerId}::uuid AND "mergeCheckedCount" IS NOT NULL
    `.execute(this.db);
    return new Map(rows.map(({ personId, count }) => [personId, count]));
  }

  /** The owner looked at everyone merged in and says they are all this person. */
  async setChecked(ownerId: string, personId: string, count: number): Promise<void> {
    await sql`
      INSERT INTO person_profile ("ownerId", "personId", "mergeCheckedCount")
      VALUES (${ownerId}::uuid, ${personId}::uuid, ${count}::int)
      ON CONFLICT ("ownerId", "personId") DO UPDATE SET "mergeCheckedCount" = excluded."mergeCheckedCount"
    `.execute(this.db);
  }

  /** Merges into a person by the owner's calendar day, newest first. */
  async getMergeDays(ownerId: string, personId: string, timeZone: string): Promise<MergeDay[]> {
    const { rows } = await sql<MergeDay>`
      SELECT to_char(${MERGED_AT} AT TIME ZONE ${timeZone}::text, 'YYYY-MM-DD') AS day,
        sum(COALESCE(entry."mergedCount", 1))::int AS count
      FROM public.face_correction entry
      WHERE entry."ownerId" = ${ownerId}::uuid AND entry."toPersonId" = ${personId}::uuid
        AND entry.action = 'merge' AND entry."undoneAt" IS NULL
      GROUP BY 1 ORDER BY 1 DESC
    `.execute(this.db);
    return rows;
  }

  /** The merges a reset undoes, newest first: a later merge may have moved a person merged before it. */
  async getMergeIds(
    ownerId: string,
    personId: string,
    { timeZone, days, mergedIds }: { timeZone: string; days?: string[]; mergedIds?: string[] },
  ): Promise<string[]> {
    const { rows } = await sql<{ id: string }>`
      SELECT entry.id FROM public.face_correction entry
      WHERE entry."ownerId" = ${ownerId}::uuid AND entry."toPersonId" = ${personId}::uuid
        AND entry.action = 'merge' AND entry."undoneAt" IS NULL
        ${days ? sql`AND to_char(${MERGED_AT} AT TIME ZONE ${timeZone}::text, 'YYYY-MM-DD') = ANY(${days}::text[])` : sql``}
        ${mergedIds ? sql`AND entry."fromPersonId" = ANY(${mergedIds}::uuid[])` : sql``}
      ORDER BY entry."createdAt" DESC, entry.id DESC
    `.execute(this.db);
    return rows.map(({ id }) => id);
  }

  async getMerge(ownerId: string, id: string): Promise<MergeEntry | undefined> {
    const { rows } = await sql<MergeEntry>`
      SELECT id, "fromPersonId", COALESCE("fromPersonName", '') AS "fromPersonName", "toPersonId", "undoneAt",
        ${MERGED_AT} AS "mergedAt", "mergeDetails" AS details
      FROM public.face_correction entry
      WHERE "ownerId" = ${ownerId}::uuid AND id = ${id}::uuid AND action = 'merge'
    `.execute(this.db);
    return rows[0];
  }

  /** The faces of merges recorded before the history kept them, by merge (see `matchFacesToMerges`). */
  async getPastMergeFaces(ownerId: string, personId: string): Promise<Map<string, string[]>> {
    const micros = (column: string) => sql.raw(`(extract(epoch FROM ${column}) * 1000000)::float8`);
    const { rows: faces } = await sql<{ id: string; at: number }>`
      SELECT face.id, ${micros('face."correctedAt"')} AS at
      FROM asset_face face
      JOIN asset ON asset.id = face."assetId"
      WHERE face."personGroupId" = ${personId}::uuid AND asset."ownerId" = ${ownerId}::uuid
        AND face."correctedAt" IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM public.face_correction hand
          WHERE hand."faceId" = face.id AND hand.action <> 'merge' AND hand."createdAt" >= face."correctedAt")
      ORDER BY face."correctedAt"
    `.execute(this.db);
    const { rows: merges } = await sql<{ id: string; at: number; candidate: boolean }>`
      SELECT id, ${micros('"createdAt"')} AS at,
        ("toPersonId" = ${personId}::uuid AND "mergeDetails" IS NULL) AS candidate
      FROM public.face_correction
      WHERE "ownerId" = ${ownerId}::uuid AND action = 'merge'
      ORDER BY "createdAt"
    `.execute(this.db);
    return matchFacesToMerges(faces, merges);
  }

  /**
   * Puts the person of one merge back under the id they had, with the faces that merge moved and that are still
   * where it left them. Faces the owner has since put on this person by hand stay. Call it inside `withMergeWrite`.
   * Returns whether there was anybody to put back.
   */
  async undoMerge(ownerId: string, entry: MergeEntry, pastFaceIds: string[]): Promise<boolean> {
    const { details, fromPersonId, toPersonId } = entry;
    await sql`UPDATE public.face_correction SET "undoneAt" = clock_timestamp() WHERE id = ${entry.id}::uuid`.execute(
      this.db,
    );
    const { rows: faces } = await sql<{ id: string }>`
      SELECT face.id FROM asset_face face
      JOIN asset ON asset.id = face."assetId"
      JOIN public.face_correction merge ON merge.id = ${entry.id}::uuid
      WHERE face.id = ANY(${details?.faceIds ?? pastFaceIds}::uuid[]) AND asset."ownerId" = ${ownerId}::uuid
        AND face."personGroupId" = ${toPersonId}::uuid
        AND NOT EXISTS (
          SELECT 1 FROM public.face_correction hand
          WHERE hand."faceId" = face.id AND hand."toPersonId" = ${toPersonId}::uuid
            AND hand.action IN ('reassign', 'new-person') AND hand."undoneAt" IS NULL
            AND hand."createdAt" > merge."createdAt")
    `.execute(this.db);
    if (faces.length === 0 && !details) {
      return false;
    }

    await sql`
      INSERT INTO person_group (id, "clusterGroupId")
      SELECT ${fromPersonId}::uuid, "clusterGroupId" FROM "user" WHERE id = ${ownerId}::uuid
      ON CONFLICT (id) DO NOTHING
    `.execute(this.db);
    const person = details?.person;
    await sql`
      INSERT INTO person ("ownerId", "personGroupId", name, "birthDate", "isHidden", "isFavorite", color, "linkedUserId")
      VALUES (${ownerId}::uuid, ${fromPersonId}::uuid, ${entry.fromPersonName}, ${person?.birthDate ?? null}::date,
        ${person?.isHidden ?? false}, ${person?.isFavorite ?? false}, ${person?.color ?? null},
        (SELECT id FROM "user" WHERE id = ${person?.linkedUserId ?? null}::uuid AND NOT EXISTS (
          SELECT 1 FROM person taken WHERE taken."ownerId" = ${ownerId}::uuid AND taken."linkedUserId" = "user".id)))
      ON CONFLICT DO NOTHING
    `.execute(this.db);
    const faceIds = faces.map(({ id }) => id);
    await sql`
      UPDATE asset_face SET "personGroupId" = ${fromPersonId}::uuid, "correctedAt" = clock_timestamp()
      WHERE id = ANY(${faceIds}::uuid[])
    `.execute(this.db);

    if (details) {
      await this.restoreDetails(ownerId, fromPersonId, toPersonId, details);
    }
    return true;
  }

  private async restoreDetails(ownerId: string, personId: string, mergedInto: string, details: MergeDetails) {
    const { profile, person } = details;
    if (person.featuredFaceId) {
      await sql`
        UPDATE person SET "faceAssetId" = face.id, "isFeaturedFaceManual" = true
        FROM asset_face face JOIN asset ON asset.id = face."assetId"
        WHERE person."ownerId" = ${ownerId}::uuid AND person."personGroupId" = ${personId}::uuid
          AND face.id = ${person.featuredFaceId}::uuid AND face."personGroupId" = ${personId}::uuid
          AND face."deletedAt" IS NULL AND face."isVisible" IS TRUE AND asset."deletedAt" IS NULL
          -- the person may be back already, with a photo the owner chose since
          AND person."isFeaturedFaceManual" IS NOT TRUE
      `.execute(this.db);
    }
    await sql`
      UPDATE video_face SET "personGroupId" = ${personId}::uuid, "matchedAt" = now()
      WHERE id = ANY(${details.videoFaceIds}::uuid[]) AND "personGroupId" = ${mergedInto}::uuid
    `.execute(this.db);
    if (profile) {
      await sql`
        INSERT INTO person_profile ("ownerId", "personId", "deathDate", notes, "birthDatePrecision", "deathDatePrecision")
        VALUES (${ownerId}::uuid, ${personId}::uuid, ${profile.deathDate}::date, ${profile.notes}::text,
          ${profile.birthDatePrecision}::text, ${profile.deathDatePrecision}::text)
        ON CONFLICT DO NOTHING
      `.execute(this.db);
    }
    await sql`
      INSERT INTO person_category_member ("ownerId", "personId", "categoryId")
      SELECT "ownerId", ${personId}::uuid, id FROM person_category
      WHERE "ownerId" = ${ownerId}::uuid AND id = ANY(${details.categoryIds}::uuid[])
      ON CONFLICT DO NOTHING
    `.execute(this.db);
    await this.restoreRelationships(ownerId, details);
    for (const link of details.partnerLinks) {
      await sql`
        UPDATE public.partner_person_link
        SET "personGroupId" = ${personId}::uuid, kind = ${link.kind}, "correctionId" = ${link.correctionId}::uuid
        WHERE "ownerId" = ${ownerId}::uuid AND "sourcePersonGroupId" = ${link.sourcePersonGroupId}::uuid
          AND "personGroupId" = ${mergedInto}::uuid
      `.execute(this.db);
    }
  }

  /**
   * The person who stayed gives back the relatives they gained, unless the owner changed that relationship since, and
   * the merged person gets their own. What the family rules refuse by now (a second mother, a loop) is left out, and
   * so is anyone who is gone. They keep their ids, so an earlier merge into the merged person can be undone next.
   */
  private async restoreRelationships(ownerId: string, { relationships, gainedRelationships }: MergeDetails) {
    if (relationships.length === 0) {
      return;
    }
    // by id: one the owner removed and recorded again is theirs, even if it says the same
    await sql`
      DELETE FROM person_relationship WHERE "ownerId" = ${ownerId}::uuid
        AND id = ANY(${gainedRelationships.map(({ id }) => id)}::uuid[])
    `.execute(this.db);
    const { rows: edges } = await sql<PersonRelationshipEdge>`
      SELECT "personGroupId", "relatedPersonGroupId", kind, "parentRole" FROM person_relationship
      WHERE "ownerId" = ${ownerId}::uuid
        AND "personGroupId" IS NOT NULL
        AND "relatedPersonGroupId" IS NOT NULL
    `.execute(this.db);
    for (const edge of relationships) {
      if (refuseRelationship(edges, edge)) {
        continue;
      }
      const { numAffectedRows } = await sql`
        INSERT INTO person_relationship (id, "ownerId", "personGroupId", "relatedPersonGroupId", kind, "parentRole")
        SELECT ${edge.id}::uuid, ${ownerId}::uuid, ${edge.personGroupId}::uuid, ${edge.relatedPersonGroupId}::uuid, ${edge.kind},
          ${edge.parentRole}
        WHERE (SELECT count(*) FROM person WHERE "ownerId" = ${ownerId}::uuid
          AND "personGroupId" IN (${edge.personGroupId}::uuid, ${edge.relatedPersonGroupId}::uuid)) = 2
        ON CONFLICT DO NOTHING
      `.execute(this.db);
      if (numAffectedRows) {
        edges.push(edge);
      }
    }
  }

  /** The people these merges took in. */
  async getMergedPeople(ownerId: string, mergeIds: string[]): Promise<string[]> {
    const { rows } = await sql<{ id: string }>`
      SELECT "fromPersonId" AS id FROM public.face_correction
      WHERE "ownerId" = ${ownerId}::uuid AND id = ANY(${mergeIds}::uuid[]) AND action = 'merge'
    `.execute(this.db);
    return rows.map(({ id }) => id);
  }

  /** The photos these faces are in. */
  async getFaceAssets(faceIds: string[]): Promise<string[]> {
    const { rows } = await sql<{ id: string }>`
      SELECT DISTINCT "assetId" AS id FROM asset_face WHERE id = ANY(${faceIds}::uuid[])
    `.execute(this.db);
    return rows.map(({ id }) => id);
  }

  /** The photos and videos these people are in. */
  async getPeopleAssets(ownerId: string, personIds: string[]): Promise<{ photos: string[]; videos: string[] }> {
    const { rows } = await sql<{ id: string; video: boolean }>`
      SELECT DISTINCT face."assetId" AS id, face.video FROM (
        SELECT "assetId", false AS video FROM asset_face WHERE "personGroupId" = ANY(${personIds}::uuid[])
        UNION ALL
        SELECT "assetId", true FROM video_face WHERE "personGroupId" = ANY(${personIds}::uuid[])
      ) face JOIN asset ON asset.id = face."assetId" WHERE asset."ownerId" = ${ownerId}::uuid
    `.execute(this.db);
    return splitAssets(rows);
  }

  /** The photos and videos moved by the merges of these people into `personId` that stand. */
  async getMergedAssets(
    ownerId: string,
    personId: string,
    fromIds: string[],
  ): Promise<{ photos: string[]; videos: string[] }> {
    const { rows } = await sql<{ id: string; video: boolean }>`
      WITH merge AS (
        SELECT "mergeDetails" AS details FROM public.face_correction
        WHERE "ownerId" = ${ownerId}::uuid AND action = 'merge' AND "undoneAt" IS NULL
          AND "toPersonId" = ${personId}::uuid AND "fromPersonId" = ANY(${fromIds}::uuid[])
          AND "mergeDetails" IS NOT NULL)
      SELECT face."assetId" AS id, false AS video FROM asset_face face WHERE face.id IN (
        SELECT item::uuid FROM merge, jsonb_array_elements_text(details->'faceIds') item)
      UNION
      SELECT face."assetId", true FROM video_face face WHERE face.id IN (
        SELECT item::uuid FROM merge, jsonb_array_elements_text(details->'videoFaceIds') item)
    `.execute(this.db);
    return splitAssets(rows);
  }

  /**
   * The faces "Sort the faces again" takes off a person. The featured face always stays: recognition then brings the
   * faces that look like it back, and the person keeps their name. Faces drawn by hand have nothing to compare.
   */
  async getSortableFaces(
    ownerId: string,
    personId: string,
    keepTagged: boolean,
  ): Promise<Array<{ id: string; correctedAt: string | null }>> {
    const { rows } = await sql<{ id: string; correctedAt: string | null }>`
      SELECT face.id, face."correctedAt"::text AS "correctedAt"
      FROM asset_face face
      JOIN asset ON asset.id = face."assetId"
      JOIN person ON person."ownerId" = asset."ownerId" AND person."personGroupId" = face."personGroupId"
      WHERE face."personGroupId" = ${personId}::uuid AND asset."ownerId" = ${ownerId}::uuid
        AND face."sourceType" = 'machine-learning' AND face."deletedAt" IS NULL AND face."isVisible" IS TRUE
        AND face.id IS DISTINCT FROM person."faceAssetId"
        AND EXISTS (SELECT 1 FROM face_search WHERE face_search."faceId" = face.id)
        ${
          keepTagged
            ? sql`AND NOT EXISTS (
                SELECT 1 FROM public.face_correction hand
                WHERE hand."faceId" = face.id AND hand."toPersonId" = ${personId}::uuid
                  AND hand.action IN ('reassign', 'new-person') AND hand."undoneAt" IS NULL)`
            : sql``
        }
    `.execute(this.db);
    return rows;
  }

  /**
   * Takes faces off a person and lets recognition decide about them again. Faces the owner decided about, or made the
   * featured one, since the reset was asked for stay.
   */
  async releaseFaces(ownerId: string, personId: string, faces: NonNullable<PersonResetItems['faces']>): Promise<void> {
    await sql`
      UPDATE asset_face face SET "personGroupId" = NULL, "correctedAt" = NULL
      FROM unnest(${faces.map(({ id }) => id)}::uuid[], ${faces.map(({ correctedAt }) => correctedAt)}::timestamptz[])
        AS picked(id, "correctedAt")
      WHERE face.id = picked.id AND face."personGroupId" = ${personId}::uuid
        AND face."correctedAt" IS NOT DISTINCT FROM picked."correctedAt"
        AND NOT EXISTS (SELECT 1 FROM person WHERE person."ownerId" = ${ownerId}::uuid
          AND person."personGroupId" = ${personId}::uuid AND person."faceAssetId" = face.id)
    `.execute(this.db);
  }

  /** Puts sorted faces back on the person, except those the owner has decided about since. */
  async returnFaces(personId: string, faces: NonNullable<PersonResetItems['faces']>): Promise<void> {
    await sql`
      UPDATE asset_face face SET "personGroupId" = ${personId}::uuid, "correctedAt" = back."correctedAt"
      FROM unnest(${faces.map(({ id }) => id)}::uuid[], ${faces.map(({ correctedAt }) => correctedAt)}::timestamptz[])
        AS back(id, "correctedAt")
      WHERE face.id = back.id AND face."correctedAt" IS NULL
    `.execute(this.db);
  }

  /** Those of these people whose featured face is missing or no longer theirs. */
  async getPeopleWithoutOwnFeaturePhoto(ownerId: string, personIds: string[]): Promise<string[]> {
    const { rows } = await sql<{ id: string }>`
      SELECT person."personGroupId" AS id FROM person
      LEFT JOIN asset_face face ON face.id = person."faceAssetId" AND face."deletedAt" IS NULL
      WHERE person."ownerId" = ${ownerId}::uuid AND person."personGroupId" = ANY(${personIds}::uuid[])
        AND face."personGroupId" IS DISTINCT FROM person."personGroupId"
    `.execute(this.db);
    return rows.map(({ id }) => id);
  }

  /** Those of these people who have a featured face but no picture of it: they were put back with their own choice. */
  async getPeopleWithoutThumbnail(ownerId: string, personIds: string[]): Promise<string[]> {
    const { rows } = await sql<{ id: string }>`
      SELECT "personGroupId" AS id FROM person
      WHERE "ownerId" = ${ownerId}::uuid AND "personGroupId" = ANY(${personIds}::uuid[])
        AND "faceAssetId" IS NOT NULL AND "thumbnailPath" = ''
    `.execute(this.db);
    return rows.map(({ id }) => id);
  }

  /** Pairs of these people whose faces look alike, by the measure merge suggestions use. */
  async getAlikePairs(ownerId: string, personIds: string[], maxDistance: number): Promise<Array<[string, string]>> {
    const { rows } = await sql<{ a: string; b: string }>`
      WITH centre AS MATERIALIZED (
        SELECT person."personGroupId" AS id, l2_normalize(sample.embedding) AS embedding
        FROM person
        CROSS JOIN LATERAL (
          SELECT avg(member.embedding) AS embedding FROM (
            SELECT face_search.embedding FROM asset_face
            JOIN face_search ON face_search."faceId" = asset_face.id
            WHERE asset_face."personGroupId" = person."personGroupId"
              AND asset_face."deletedAt" IS NULL AND asset_face."isVisible" IS TRUE
            ORDER BY asset_face."assetId", asset_face.id
            LIMIT ${sql.lit(MERGE_CENTRE_FACES)}
          ) member
        ) sample
        WHERE person."ownerId" = ${ownerId}::uuid AND person."personGroupId" = ANY(${personIds}::uuid[])
          AND sample.embedding IS NOT NULL AND vector_norm(sample.embedding) > 0
      )
      SELECT a.id AS a, b.id AS b FROM centre a JOIN centre b ON b.id > a.id
      WHERE 1 + (a.embedding <#> b.embedding) < ${maxDistance}
    `.execute(this.db);
    return rows.map(({ a, b }) => [a, b]);
  }

  // --------------------------------------------------------------------------
  // Runs
  // --------------------------------------------------------------------------

  /**
   * Starts a reset, or returns nothing when this person already has one under way. Its job is queued in the same
   * transaction, so a reset never waits for a job that does not exist.
   */
  async createReset(
    input: { ownerId: string; personId: string; mode: PersonResetMode; total: number; items: PersonResetItems },
    queue: (tx: Transaction<DB>, id: string) => Promise<void>,
  ): Promise<PersonResetRow | undefined> {
    return this.db.transaction().execute(async (tx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`person-reset:${input.personId}`}, 0))`.execute(tx);
      const { rows } = await sql<PersonResetRow>`
        INSERT INTO public.person_reset ("ownerId", "personId", mode, total, items)
        SELECT ${input.ownerId}::uuid, ${input.personId}::uuid, ${input.mode}, ${input.total}::int, ${input.items}::jsonb
        WHERE NOT EXISTS (
          SELECT 1 FROM public.person_reset
          WHERE "personId" = ${input.personId}::uuid AND "ownerId" = ${input.ownerId}::uuid
            AND status IN ('running', 'undoing'))
        RETURNING ${RESET_COLUMNS}
      `.execute(tx);
      if (rows[0]) {
        await queue(tx, rows[0].id);
      }
      return rows[0];
    });
  }

  async getReset(id: string): Promise<(PersonResetRow & { items: PersonResetItems }) | undefined> {
    const { rows } = await sql<PersonResetRow & { items: PersonResetItems }>`
      SELECT ${RESET_COLUMNS}, items FROM public.person_reset WHERE id = ${id}::uuid
    `.execute(this.db);
    return rows[0];
  }

  /** Each person's latest reset, newest first. */
  async getResets(ownerId: string): Promise<PersonResetRow[]> {
    const { rows } = await sql<PersonResetRow>`
      SELECT ${RESET_COLUMNS} FROM (
        SELECT DISTINCT ON ("personId") * FROM public.person_reset
        WHERE "ownerId" = ${ownerId}::uuid ORDER BY "personId", "createdAt" DESC
      ) latest ORDER BY "createdAt" DESC
    `.execute(this.db);
    return rows;
  }

  /** Begins an undo of a person's latest finished reset, with its job; false when it cannot be undone (any more). */
  async startUndo(ownerId: string, id: string, queue: (tx: Transaction<DB>) => Promise<void>): Promise<boolean> {
    return this.db.transaction().execute(async (tx) => {
      const { numAffectedRows } = await sql`
      UPDATE public.person_reset reset SET status = 'undoing', done = 0
      WHERE id = ${id}::uuid AND "ownerId" = ${ownerId}::uuid AND status IN ('done', 'failed')
        AND NOT EXISTS (SELECT 1 FROM public.person_reset later
          WHERE later."ownerId" = reset."ownerId" AND later."personId" = reset."personId"
            AND later."createdAt" > reset."createdAt" AND later.status <> 'undone')
    `.execute(tx);
      if (!numAffectedRows) {
        return false;
      }
      await queue(tx);
      return true;
    });
  }

  async updateReset(id: string, change: { done?: number; skipped?: number; status?: PersonResetStatus }) {
    await sql`
      UPDATE public.person_reset SET
        done = COALESCE(${change.done ?? null}::int, done),
        skipped = COALESCE(${change.skipped ?? null}::int, skipped),
        status = COALESCE(${change.status ?? null}::text, status),
        "finishedAt" = CASE WHEN ${change.status ?? null}::text IN ('done', 'failed', 'undone') THEN now() ELSE "finishedAt" END
      WHERE id = ${id}::uuid
    `.execute(this.db);
  }

  async deleteResetsBefore(date: Date): Promise<void> {
    await sql`
      DELETE FROM public.person_reset WHERE "createdAt" < ${date} AND status NOT IN ('running', 'undoing')
    `.execute(this.db);
  }
}
