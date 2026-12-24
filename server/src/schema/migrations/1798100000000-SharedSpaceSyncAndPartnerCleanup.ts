import { Kysely, sql } from 'kysely';

/**
 * Recipient-side partner copy cleanup and per-member shared space library sync (assets, linked albums,
 * and editable person copies linked to the same physical files).
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    CREATE TABLE public.partner_copy_cleanup (
      "ownerId" uuid NOT NULL,
      "partnerSharedById" uuid NOT NULL,
      state text NOT NULL DEFAULT 'pending',
      cursor uuid,
      total integer NOT NULL DEFAULT 0,
      done integer NOT NULL DEFAULT 0,
      "updatedAt" timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
      CONSTRAINT partner_copy_cleanup_pkey PRIMARY KEY ("ownerId", "partnerSharedById"),
      CONSTRAINT "partner_copy_cleanup_ownerId_fkey" FOREIGN KEY ("ownerId")
        REFERENCES public."user" (id) ON UPDATE CASCADE ON DELETE CASCADE,
      CONSTRAINT partner_copy_cleanup_state_check CHECK (state = ANY (ARRAY['pending'::text, 'running'::text, 'done'::text, 'failed'::text]))
    )
  `.execute(db);

  await sql`
    CREATE TABLE public.shared_space_sync (
      "spaceId" uuid NOT NULL,
      "userId" uuid NOT NULL,
      "syncAlbums" boolean NOT NULL DEFAULT true,
      state text NOT NULL DEFAULT 'pending',
      cursor uuid,
      total integer NOT NULL DEFAULT 0,
      done integer NOT NULL DEFAULT 0,
      "createdAt" timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
      "updatedAt" timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
      CONSTRAINT shared_space_sync_pkey PRIMARY KEY ("spaceId", "userId"),
      CONSTRAINT "shared_space_sync_spaceId_userId_fkey" FOREIGN KEY ("spaceId", "userId")
        REFERENCES public.album_user ("albumId", "userId") ON UPDATE CASCADE ON DELETE CASCADE,
      CONSTRAINT shared_space_sync_state_check CHECK (state = ANY (ARRAY['pending'::text, 'running'::text, 'done'::text, 'stopped'::text]))
    )
  `.execute(db);

  await sql`
    CREATE TABLE public.shared_space_copy_cleanup (
      "ownerId" uuid NOT NULL,
      "sharedSpaceId" uuid NOT NULL,
      state text NOT NULL DEFAULT 'pending',
      cursor uuid,
      total integer NOT NULL DEFAULT 0,
      done integer NOT NULL DEFAULT 0,
      "updatedAt" timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
      CONSTRAINT shared_space_copy_cleanup_pkey PRIMARY KEY ("ownerId", "sharedSpaceId"),
      CONSTRAINT "shared_space_copy_cleanup_ownerId_fkey" FOREIGN KEY ("ownerId")
        REFERENCES public."user" (id) ON UPDATE CASCADE ON DELETE CASCADE,
      CONSTRAINT shared_space_copy_cleanup_state_check CHECK (state = ANY (ARRAY['pending'::text, 'running'::text, 'done'::text, 'failed'::text]))
    )
  `.execute(db);

  await sql`
    ALTER TABLE public.asset_origin
      ALTER COLUMN "partnerSharedById" DROP NOT NULL,
      ADD COLUMN "sharedSpaceId" uuid,
      ADD CONSTRAINT asset_origin_channel_check CHECK ("partnerSharedById" IS NOT NULL OR "sharedSpaceId" IS NOT NULL)
  `.execute(db);
  await sql`
    CREATE INDEX asset_origin_space_idx ON public.asset_origin USING btree ("sharedSpaceId", "ownerId")
    WHERE ("sharedSpaceId" IS NOT NULL)
  `.execute(db);

  await sql`
    ALTER TABLE public.album_origin
      ALTER COLUMN "partnerSharedById" DROP NOT NULL,
      ADD COLUMN "sharedSpaceId" uuid,
      ADD CONSTRAINT album_origin_channel_check CHECK ("partnerSharedById" IS NOT NULL OR "sharedSpaceId" IS NOT NULL)
  `.execute(db);
  await sql`
    CREATE INDEX album_origin_space_idx ON public.album_origin USING btree ("sharedSpaceId", "ownerId")
    WHERE ("sharedSpaceId" IS NOT NULL)
  `.execute(db);

  await sql`
    ALTER TABLE public.person_origin
      ALTER COLUMN "partnerSharedById" DROP NOT NULL,
      ADD COLUMN "sharedSpaceId" uuid,
      ADD CONSTRAINT person_origin_channel_check CHECK ("partnerSharedById" IS NOT NULL OR "sharedSpaceId" IS NOT NULL)
  `.execute(db);
  await sql`
    CREATE INDEX person_origin_space_idx ON public.person_origin USING btree ("sharedSpaceId", "ownerId")
    WHERE ("sharedSpaceId" IS NOT NULL)
  `.execute(db);

  await sql`
    ALTER TABLE public.partner_person_link
      ALTER COLUMN "partnerSharedById" DROP NOT NULL,
      ADD COLUMN "sharedSpaceId" uuid,
      ADD COLUMN "sourceOwnerId" uuid,
      ADD CONSTRAINT partner_person_link_channel_check CHECK ("partnerSharedById" IS NOT NULL OR "sharedSpaceId" IS NOT NULL)
  `.execute(db);
  await sql`
    CREATE INDEX partner_person_link_space_idx ON public.partner_person_link USING btree ("sharedSpaceId", "ownerId")
    WHERE ("sharedSpaceId" IS NOT NULL)
  `.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP INDEX IF EXISTS public.partner_person_link_space_idx`.execute(db);
  await sql`
    ALTER TABLE public.partner_person_link
      DROP CONSTRAINT IF EXISTS partner_person_link_channel_check,
      DROP COLUMN IF EXISTS "sourceOwnerId",
      DROP COLUMN IF EXISTS "sharedSpaceId",
      ALTER COLUMN "partnerSharedById" SET NOT NULL
  `.execute(db);

  await sql`DROP INDEX IF EXISTS public.person_origin_space_idx`.execute(db);
  await sql`
    ALTER TABLE public.person_origin
      DROP CONSTRAINT IF EXISTS person_origin_channel_check,
      DROP COLUMN IF EXISTS "sharedSpaceId",
      ALTER COLUMN "partnerSharedById" SET NOT NULL
  `.execute(db);

  await sql`DROP INDEX IF EXISTS public.album_origin_space_idx`.execute(db);
  await sql`
    ALTER TABLE public.album_origin
      DROP CONSTRAINT IF EXISTS album_origin_channel_check,
      DROP COLUMN IF EXISTS "sharedSpaceId",
      ALTER COLUMN "partnerSharedById" SET NOT NULL
  `.execute(db);

  await sql`DROP INDEX IF EXISTS public.asset_origin_space_idx`.execute(db);
  await sql`
    ALTER TABLE public.asset_origin
      DROP CONSTRAINT IF EXISTS asset_origin_channel_check,
      DROP COLUMN IF EXISTS "sharedSpaceId",
      ALTER COLUMN "partnerSharedById" SET NOT NULL
  `.execute(db);

  await sql`DROP TABLE IF EXISTS public.shared_space_copy_cleanup`.execute(db);
  await sql`DROP TABLE IF EXISTS public.shared_space_sync`.execute(db);
  await sql`DROP TABLE IF EXISTS public.partner_copy_cleanup`.execute(db);
}
