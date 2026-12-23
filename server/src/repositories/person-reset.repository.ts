import { Injectable } from '@nestjs/common';
import { Kysely, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import type { PersonResetItems, PersonResetMode, PersonResetStatus } from 'src/schema/tables/person-reset.table.js';
import type { PersonRelationshipEdge } from 'src/utils/person-relationship.js';
import { publicationDatabase } from 'src/queue/transaction.js';
import { MERGE_CENTRE_FACES } from 'src/repositories/internal/person-helpers.js';
import { DB } from 'src/schema/index.js';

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
  };
  profile: {
    deathDate: string | null;
    notes: string | null;
    birthDatePrecision: string | null;
    deathDatePrecision: string | null;
  } | null;
  categoryIds: string[];
  relationships: PersonRelationshipEdge[];
  partnerLinks: Array<{ sourcePersonGroupId: string; kind: string; correctionId: string | null }>;
};

export type MergeEntry = {
  id: string;
  fromPersonId: string;
  fromPersonName: string;
  toPersonId: string;
  undoneAt: Date | null;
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

/** FL-2385: undoing merges, sorting a person's faces again, and the count behind the merge limit. */
@Injectable()
export class PersonResetRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {
    this.db = publicationDatabase(this.db);
  }

  /** Read inside the merge's transaction, before anything moves. */
  async getMergeDetails(ownerId: string, personGroupId: string): Promise<MergeDetails> {
    const { rows } = await sql<{ details: MergeDetails }>`
      SELECT jsonb_build_object(
        'faceIds', COALESCE((
          SELECT jsonb_agg(face.id) FROM asset_face face JOIN asset ON asset.id = face."assetId"
          WHERE face."personGroupId" = person."personGroupId" AND asset."ownerId" = person."ownerId"), '[]'),
        'videoFaceIds', COALESCE((
          SELECT jsonb_agg(face.id) FROM video_face face JOIN asset ON asset.id = face."assetId"
          WHERE face."personGroupId" = person."personGroupId" AND asset."ownerId" = person."ownerId"), '[]'),
        'person', jsonb_build_object('birthDate', person."birthDate", 'isHidden', person."isHidden",
          'isFavorite', person."isFavorite", 'color', person.color, 'linkedUserId', person."linkedUserId"),
        'profile', (
          SELECT jsonb_build_object('deathDate', profile."deathDate", 'notes', profile.notes,
            'birthDatePrecision', profile."birthDatePrecision", 'deathDatePrecision', profile."deathDatePrecision")
          FROM person_profile profile
          WHERE profile."ownerId" = person."ownerId" AND profile."personId" = person."personGroupId"),
        'categoryIds', COALESCE((
          SELECT jsonb_agg(member."categoryId") FROM person_category_member member
          WHERE member."ownerId" = person."ownerId" AND member."personId" = person."personGroupId"), '[]'),
        'relationships', COALESCE((
          SELECT jsonb_agg(jsonb_build_object('personGroupId', edge."personGroupId",
            'relatedPersonGroupId', edge."relatedPersonGroupId", 'kind', edge.kind, 'parentRole', edge."parentRole"))
          FROM person_relationship edge
          WHERE edge."ownerId" = person."ownerId"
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
      SELECT to_char(entry."createdAt" AT TIME ZONE ${timeZone}::text, 'YYYY-MM-DD') AS day,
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
        ${days ? sql`AND to_char(entry."createdAt" AT TIME ZONE ${timeZone}::text, 'YYYY-MM-DD') = ANY(${days}::text[])` : sql``}
        ${mergedIds ? sql`AND entry."fromPersonId" = ANY(${mergedIds}::uuid[])` : sql``}
      ORDER BY entry."createdAt" DESC, entry.id DESC
    `.execute(this.db);
    return rows.map(({ id }) => id);
  }

  async getMerge(ownerId: string, id: string): Promise<MergeEntry | undefined> {
    const { rows } = await sql<MergeEntry>`
      SELECT id, "fromPersonId", COALESCE("fromPersonName", '') AS "fromPersonName", "toPersonId", "undoneAt",
        "mergeDetails" AS details
      FROM public.face_correction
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
   * Returns the photos that changed; null when there was nobody to put back.
   */
  async undoMerge(ownerId: string, entry: MergeEntry, pastFaceIds: string[]): Promise<string[] | null> {
    const { details, fromPersonId, toPersonId } = entry;
    await sql`UPDATE public.face_correction SET "undoneAt" = clock_timestamp() WHERE id = ${entry.id}::uuid`.execute(
      this.db,
    );
    const { rows: faces } = await sql<{ id: string; assetId: string }>`
      SELECT face.id, face."assetId" FROM asset_face face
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
      return null;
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
    return [...new Set(faces.map(({ assetId }) => assetId))];
  }

  private async restoreDetails(ownerId: string, personId: string, mergedInto: string, details: MergeDetails) {
    const { profile } = details;
    await sql`
      UPDATE video_face SET "personGroupId" = ${personId}::uuid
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
    for (const edge of details.relationships) {
      // relatives who are gone by now are left out
      await sql`
        INSERT INTO person_relationship ("ownerId", "personGroupId", "relatedPersonGroupId", kind, "parentRole")
        SELECT ${ownerId}::uuid, ${edge.personGroupId}::uuid, ${edge.relatedPersonGroupId}::uuid, ${edge.kind},
          ${edge.parentRole}
        WHERE (SELECT count(*) FROM person WHERE "ownerId" = ${ownerId}::uuid
          AND "personGroupId" IN (${edge.personGroupId}::uuid, ${edge.relatedPersonGroupId}::uuid)) = 2
        ON CONFLICT DO NOTHING
      `.execute(this.db);
    }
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

  /** Takes faces off a person and lets recognition decide about them again. Returns their photos. */
  async releaseFaces(personId: string, faceIds: string[]): Promise<string[]> {
    const { rows } = await sql<{ assetId: string }>`
      UPDATE asset_face SET "personGroupId" = NULL, "correctedAt" = NULL
      WHERE id = ANY(${faceIds}::uuid[]) AND "personGroupId" = ${personId}::uuid
      RETURNING "assetId"
    `.execute(this.db);
    return [...new Set(rows.map(({ assetId }) => assetId))];
  }

  /** Puts sorted faces back on the person, except those the owner has decided about since. */
  async returnFaces(personId: string, faces: NonNullable<PersonResetItems['faces']>): Promise<string[]> {
    const { rows } = await sql<{ assetId: string }>`
      UPDATE asset_face face SET "personGroupId" = ${personId}::uuid, "correctedAt" = back."correctedAt"
      FROM unnest(${faces.map(({ id }) => id)}::uuid[], ${faces.map(({ correctedAt }) => correctedAt)}::timestamptz[])
        AS back(id, "correctedAt")
      WHERE face.id = back.id AND face."correctedAt" IS NULL
      RETURNING face."assetId"
    `.execute(this.db);
    return [...new Set(rows.map(({ assetId }) => assetId))];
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

  /** Starts a reset, or returns nothing when this person already has one under way. */
  async createReset(input: {
    ownerId: string;
    personId: string;
    mode: PersonResetMode;
    total: number;
    items: PersonResetItems;
  }): Promise<PersonResetRow | undefined> {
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

  /** Begins an undo of a person's latest finished reset; false when it cannot be undone (any more). */
  async startUndo(ownerId: string, id: string): Promise<boolean> {
    const { numAffectedRows } = await sql`
      UPDATE public.person_reset reset SET status = 'undoing', done = 0
      WHERE id = ${id}::uuid AND "ownerId" = ${ownerId}::uuid AND status IN ('done', 'failed')
        AND NOT EXISTS (SELECT 1 FROM public.person_reset later
          WHERE later."ownerId" = reset."ownerId" AND later."personId" = reset."personId"
            AND later."createdAt" > reset."createdAt" AND later.status <> 'undone')
    `.execute(this.db);
    return (numAffectedRows ?? 0n) > 0n;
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
