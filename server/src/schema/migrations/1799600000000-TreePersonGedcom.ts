import { Kysely, sql } from 'kysely';

/**
 * FL-985: add `tree_person` for family tree individuals without faces (imported from GEDCOM) and extend
 * `person_relationship` so either side may reference a `tree_person` instead of a library `person`.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    CREATE TABLE public."tree_person" (
      "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
      "ownerId" uuid NOT NULL,
      "name" text NOT NULL DEFAULT '',
      "birthDate" date,
      "birthDatePrecision" text,
      "deathDate" date,
      "deathDatePrecision" text,
      "gedcomId" text,
      "createdAt" timestamp with time zone NOT NULL DEFAULT now(),
      "updatedAt" timestamp with time zone NOT NULL DEFAULT now(),
      CONSTRAINT "tree_person_pkey" PRIMARY KEY ("id"),
      CONSTRAINT "tree_person_ownerId_id_uq" UNIQUE ("ownerId", "id"),
      CONSTRAINT "tree_person_ownerId_fkey" FOREIGN KEY ("ownerId")
        REFERENCES public."user" ("id") ON UPDATE CASCADE ON DELETE CASCADE
    )
  `.execute(db);

  await sql`
    CREATE UNIQUE INDEX "tree_person_ownerId_gedcomId_uq"
      ON public."tree_person" ("ownerId", "gedcomId")
      WHERE "gedcomId" IS NOT NULL
  `.execute(db);

  await sql`
    ALTER TABLE public."person_relationship"
      ALTER COLUMN "personGroupId" DROP NOT NULL,
      ALTER COLUMN "relatedPersonGroupId" DROP NOT NULL,
      ADD COLUMN "treePersonId" uuid,
      ADD COLUMN "relatedTreePersonId" uuid
  `.execute(db);

  await sql`
    ALTER TABLE public."person_relationship"
      DROP CONSTRAINT "person_relationship_not_self_chk",
      DROP CONSTRAINT "person_relationship_order_chk"
  `.execute(db);

  await sql`DROP INDEX IF EXISTS public."person_relationship_pair_uq"`.execute(db);

  await sql`
    ALTER TABLE public."person_relationship"
      ADD CONSTRAINT "person_relationship_ownerId_treePersonId_fkey"
        FOREIGN KEY ("ownerId", "treePersonId")
        REFERENCES public."tree_person" ("ownerId", "id") ON UPDATE CASCADE ON DELETE CASCADE,
      ADD CONSTRAINT "person_relationship_ownerId_relatedTreePersonId_fkey"
        FOREIGN KEY ("ownerId", "relatedTreePersonId")
        REFERENCES public."tree_person" ("ownerId", "id") ON UPDATE CASCADE ON DELETE CASCADE,
      ADD CONSTRAINT "person_relationship_side_chk"
        CHECK (("personGroupId" IS NOT NULL) <> ("treePersonId" IS NOT NULL)),
      ADD CONSTRAINT "person_relationship_related_side_chk"
        CHECK (("relatedPersonGroupId" IS NOT NULL) <> ("relatedTreePersonId" IS NOT NULL)),
      ADD CONSTRAINT "person_relationship_not_self_chk"
        CHECK (COALESCE("personGroupId", "treePersonId") <> COALESCE("relatedPersonGroupId", "relatedTreePersonId")),
      ADD CONSTRAINT "person_relationship_order_chk"
        CHECK ("kind" = 'parent' OR COALESCE("personGroupId", "treePersonId") < COALESCE("relatedPersonGroupId", "relatedTreePersonId"))
  `.execute(db);

  await sql`
    CREATE UNIQUE INDEX "person_relationship_pair_uq"
      ON public."person_relationship" (
        "ownerId",
        LEAST(COALESCE("personGroupId", "treePersonId"), COALESCE("relatedPersonGroupId", "relatedTreePersonId")),
        GREATEST(COALESCE("personGroupId", "treePersonId"), COALESCE("relatedPersonGroupId", "relatedTreePersonId"))
      )
  `.execute(db);

  await sql`
    CREATE INDEX "person_relationship_ownerId_treePersonId_idx"
      ON public."person_relationship" ("ownerId", "treePersonId")
  `.execute(db);

  await sql`
    CREATE INDEX "person_relationship_ownerId_relatedTreePersonId_idx"
      ON public."person_relationship" ("ownerId", "relatedTreePersonId")
  `.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`
    DELETE FROM public."person_relationship"
      WHERE "treePersonId" IS NOT NULL OR "relatedTreePersonId" IS NOT NULL
  `.execute(db);

  await sql`DROP INDEX IF EXISTS public."person_relationship_ownerId_relatedTreePersonId_idx"`.execute(db);
  await sql`DROP INDEX IF EXISTS public."person_relationship_ownerId_treePersonId_idx"`.execute(db);
  await sql`DROP INDEX IF EXISTS public."person_relationship_pair_uq"`.execute(db);

  await sql`
    ALTER TABLE public."person_relationship"
      DROP CONSTRAINT IF EXISTS "person_relationship_ownerId_treePersonId_fkey",
      DROP CONSTRAINT IF EXISTS "person_relationship_ownerId_relatedTreePersonId_fkey",
      DROP CONSTRAINT IF EXISTS "person_relationship_side_chk",
      DROP CONSTRAINT IF EXISTS "person_relationship_related_side_chk",
      DROP CONSTRAINT IF EXISTS "person_relationship_not_self_chk",
      DROP CONSTRAINT IF EXISTS "person_relationship_order_chk",
      DROP COLUMN IF EXISTS "treePersonId",
      DROP COLUMN IF EXISTS "relatedTreePersonId",
      ALTER COLUMN "personGroupId" SET NOT NULL,
      ALTER COLUMN "relatedPersonGroupId" SET NOT NULL
  `.execute(db);

  await sql`
    ALTER TABLE public."person_relationship"
      ADD CONSTRAINT "person_relationship_not_self_chk" CHECK ("personGroupId" <> "relatedPersonGroupId"),
      ADD CONSTRAINT "person_relationship_order_chk" CHECK ("kind" = 'parent' OR "personGroupId" < "relatedPersonGroupId")
  `.execute(db);

  await sql`
    CREATE UNIQUE INDEX "person_relationship_pair_uq"
      ON public."person_relationship" (
        "ownerId",
        LEAST("personGroupId", "relatedPersonGroupId"),
        GREATEST("personGroupId", "relatedPersonGroupId")
      )
  `.execute(db);

  await sql`DROP TABLE IF EXISTS public."tree_person"`.execute(db);
}
