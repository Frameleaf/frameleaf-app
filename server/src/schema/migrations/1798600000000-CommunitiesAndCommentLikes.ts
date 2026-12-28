import { Kysely, sql } from 'kysely';

const COMMUNITY_AT = `
    SELECT c.id
    FROM (
      SELECT g.id, g."cityId", public.earth_distance(
        public.ll_to_earth_public($1, $2), public.ll_to_earth_public(g.latitude, g.longitude)) AS distance
      FROM public.geodata_community g
      WHERE public.earth_box(public.ll_to_earth_public($1, $2), 2000)
        OPERATOR(public.@>) public.ll_to_earth_public(g.latitude, g.longitude)
      ORDER BY distance, g.id
      LIMIT 1
    ) c
    CROSS JOIN LATERAL (
      SELECT p.id, p.name, public.earth_distance(
        public.ll_to_earth_public($1, $2), public.ll_to_earth_public(p.latitude, p.longitude)) AS distance
      FROM public.geodata_places p
      WHERE public.earth_box(public.ll_to_earth_public($1, $2), 25000)
        OPERATOR(public.@>) public.ll_to_earth_public(p.latitude, p.longitude)
      ORDER BY distance
      LIMIT 1
    ) town
    WHERE c.distance <= 2000 AND town.name = $3 AND (c."cityId" = town.id OR c.distance < town.distance)
  `;

const COMMUNITY_MATCH = `
    BEGIN
      IF TG_OP = 'UPDATE' AND OLD.latitude IS NOT DISTINCT FROM NEW.latitude
        AND OLD.longitude IS NOT DISTINCT FROM NEW.longitude AND OLD.city IS NOT DISTINCT FROM NEW.city THEN
        RETURN NULL;
      END IF;
      IF TG_OP = 'INSERT' AND (NEW.latitude IS NULL OR NEW.longitude IS NULL OR NEW.city IS NULL) THEN
        RETURN NULL;
      END IF;
      BEGIN
        IF TG_OP <> 'INSERT' THEN
          DELETE FROM public.asset_community WHERE "assetId" = NEW."assetId";
        END IF;
        INSERT INTO public.asset_community ("assetId", "communityId", name)
        SELECT NEW."assetId", g.id, g.name
        FROM public.geodata_community g
        WHERE g.id = public.community_at(NEW.latitude, NEW.longitude, NEW.city)
        ON CONFLICT DO NOTHING;
      EXCEPTION WHEN OTHERS THEN
        RAISE WARNING 'asset_exif_community_match: %', SQLERRM;
      END;
      RETURN NULL;
    END`;

/**
 * FL-2487, the one schema change of Frameleaf 2.0:
 * - `geodata_community` and `asset_community`: the community a photo was taken in, beside its city. Both start empty;
 *   the server fills them in the background after it starts, so nothing here reads or writes a photo's row.
 * - `activity."editedAt"` and `activity_comment_like`: editing and liking a comment, in an album or a shared space.
 * - `idx_asset_folder_trigram`: finding part of a folder's name (FL-2483).
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    CREATE TABLE public.geodata_community (
      id integer NOT NULL,
      name character varying(200) NOT NULL,
      latitude double precision NOT NULL,
      longitude double precision NOT NULL,
      "countryCode" character(2) NOT NULL,
      "admin1Name" character varying,
      "alternateNames" character varying,
      "cityId" integer,
      CONSTRAINT geodata_community_pkey PRIMARY KEY (id)
    )
  `.execute(db);
  await sql`
    CREATE INDEX geodata_community_earthcoord_idx ON public.geodata_community
      USING gist (ll_to_earth_public(latitude, longitude))
  `.execute(db);
  await sql`
    CREATE TABLE public.asset_community (
      "assetId" uuid NOT NULL,
      "communityId" integer NOT NULL,
      name character varying(200) NOT NULL,
      CONSTRAINT asset_community_pkey PRIMARY KEY ("assetId"),
      CONSTRAINT "asset_community_assetId_fkey" FOREIGN KEY ("assetId")
        REFERENCES public.asset (id) ON UPDATE CASCADE ON DELETE CASCADE
    )
  `.execute(db);
  await sql`CREATE INDEX asset_community_name_idx ON public.asset_community (name)`.execute(db);

  await sql
    .raw(
      `CREATE FUNCTION public.community_at(latitude double precision, longitude double precision, city character varying) RETURNS integer LANGUAGE sql STABLE PARALLEL SAFE AS $function$${COMMUNITY_AT}$function$`,
    )
    .execute(db);
  await sql
    .raw(
      `CREATE FUNCTION public.asset_exif_community_match() RETURNS trigger LANGUAGE plpgsql AS $function$${COMMUNITY_MATCH}$function$`,
    )
    .execute(db);
  await sql`
    CREATE TRIGGER asset_exif_community_match_insert AFTER INSERT ON public.asset_exif
      FOR EACH ROW EXECUTE FUNCTION public.asset_exif_community_match()
  `.execute(db);
  await sql`
    CREATE TRIGGER asset_exif_community_match_update AFTER UPDATE OF latitude, longitude, city ON public.asset_exif
      FOR EACH ROW EXECUTE FUNCTION public.asset_exif_community_match()
  `.execute(db);

  await sql`ALTER TABLE public.activity ADD COLUMN "editedAt" timestamp with time zone`.execute(db);
  await sql`
    CREATE TABLE public.activity_comment_like (
      "activityId" uuid NOT NULL,
      "userId" uuid NOT NULL,
      "createdAt" timestamp with time zone NOT NULL DEFAULT now(),
      CONSTRAINT activity_comment_like_pkey PRIMARY KEY ("activityId", "userId"),
      CONSTRAINT "activity_comment_like_activityId_fkey" FOREIGN KEY ("activityId")
        REFERENCES public.activity (id) ON UPDATE CASCADE ON DELETE CASCADE,
      CONSTRAINT "activity_comment_like_userId_fkey" FOREIGN KEY ("userId")
        REFERENCES public."user" (id) ON UPDATE CASCADE ON DELETE CASCADE
    )
  `.execute(db);
  await sql`CREATE INDEX "activity_comment_like_userId_idx" ON public.activity_comment_like ("userId")`.execute(db);

  await sql`
    CREATE INDEX idx_asset_folder_trigram ON public.asset
      USING gin (f_unaccent(regexp_replace(COALESCE("libraryPath", "originalPath"), '[^/]*$', '')) gin_trgm_ops)
  `.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP INDEX IF EXISTS public.idx_asset_folder_trigram`.execute(db);
  await sql`DROP TABLE IF EXISTS public.activity_comment_like`.execute(db);
  await sql`ALTER TABLE public.activity DROP COLUMN IF EXISTS "editedAt"`.execute(db);
  await sql`DROP TRIGGER IF EXISTS asset_exif_community_match_update ON public.asset_exif`.execute(db);
  await sql`DROP TRIGGER IF EXISTS asset_exif_community_match_insert ON public.asset_exif`.execute(db);
  await sql`DROP FUNCTION IF EXISTS public.asset_exif_community_match()`.execute(db);
  await sql`DROP FUNCTION IF EXISTS public.community_at(double precision, double precision, character varying)`.execute(
    db,
  );
  await sql`DROP TABLE IF EXISTS public.asset_community`.execute(db);
  await sql`DROP TABLE IF EXISTS public.geodata_community`.execute(db);
}
