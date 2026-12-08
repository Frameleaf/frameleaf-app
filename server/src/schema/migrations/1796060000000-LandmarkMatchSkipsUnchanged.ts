import { Kysely, sql } from 'kysely';

/**
 * The landmark trigger returns before its exception block when there is nothing to change, so an import's exif
 * writes no longer open a subtransaction each (see `asset_exif_landmark_match`).
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql
    .raw(
      `CREATE OR REPLACE FUNCTION asset_exif_landmark_match() RETURNS TRIGGER LANGUAGE plpgsql AS $function$${UP_BODY}$function$`,
    )
    .execute(db);
}

/** The body with every write inside the exception block again. */
export async function down(db: Kysely<any>): Promise<void> {
  await sql
    .raw(
      `CREATE OR REPLACE FUNCTION asset_exif_landmark_match() RETURNS TRIGGER LANGUAGE plpgsql AS $function$${DOWN_BODY}$function$`,
    )
    .execute(db);
}

// copied, not imported: a migration keeps the SQL it shipped with
const UP_BODY = `
    BEGIN
      IF TG_OP = 'UPDATE' AND OLD.latitude IS NOT DISTINCT FROM NEW.latitude
        AND OLD.longitude IS NOT DISTINCT FROM NEW.longitude THEN
        RETURN NULL;
      END IF;
      IF TG_OP = 'INSERT' AND (NEW.latitude IS NULL OR NEW.longitude IS NULL)
        AND NOT EXISTS (SELECT FROM public.asset_landmark WHERE "assetId" = NEW."assetId") THEN
        RETURN NULL;
      END IF;
      BEGIN
        DELETE FROM public.asset_landmark WHERE "assetId" = NEW."assetId";
        IF NEW.latitude IS NOT NULL AND NEW.longitude IS NOT NULL THEN
          INSERT INTO public.asset_landmark ("assetId", "landmarkId")
          SELECT NEW."assetId", l.id
          FROM public.landmark l
          WHERE public.earth_box(public.ll_to_earth_public(NEW.latitude, NEW.longitude), 200000)
              OPERATOR(public.@>) public.ll_to_earth_public(l.latitude, l.longitude)
            AND public.earth_distance(
              public.ll_to_earth_public(NEW.latitude, NEW.longitude),
              public.ll_to_earth_public(l.latitude, l.longitude)) <= l."radiusM"
            AND (NOT EXISTS (SELECT FROM public.landmark_area a WHERE a."landmarkId" = l.id)
              OR EXISTS (SELECT FROM public.landmark_area a
                WHERE a."landmarkId" = l.id AND a.area @> point(NEW.longitude, NEW.latitude)))
          ON CONFLICT DO NOTHING;
        END IF;
      EXCEPTION WHEN OTHERS THEN
        RAISE WARNING 'asset_exif_landmark_match: %', SQLERRM;
      END;
      RETURN NULL;
    END`;

const DOWN_BODY = `
    BEGIN
      IF TG_OP = 'UPDATE' AND OLD.latitude IS NOT DISTINCT FROM NEW.latitude
        AND OLD.longitude IS NOT DISTINCT FROM NEW.longitude THEN
        RETURN NULL;
      END IF;
      DELETE FROM public.asset_landmark WHERE "assetId" = NEW."assetId";
      IF NEW.latitude IS NOT NULL AND NEW.longitude IS NOT NULL THEN
        INSERT INTO public.asset_landmark ("assetId", "landmarkId")
        SELECT NEW."assetId", l.id
        FROM public.landmark l
        WHERE public.earth_box(public.ll_to_earth_public(NEW.latitude, NEW.longitude), 200000)
            OPERATOR(public.@>) public.ll_to_earth_public(l.latitude, l.longitude)
          AND public.earth_distance(
            public.ll_to_earth_public(NEW.latitude, NEW.longitude),
            public.ll_to_earth_public(l.latitude, l.longitude)) <= l."radiusM"
          AND (NOT EXISTS (SELECT FROM public.landmark_area a WHERE a."landmarkId" = l.id)
            OR EXISTS (SELECT FROM public.landmark_area a
              WHERE a."landmarkId" = l.id AND a.area @> point(NEW.longitude, NEW.latitude)))
        ON CONFLICT DO NOTHING;
      END IF;
      RETURN NULL;
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'asset_exif_landmark_match: %', SQLERRM;
      RETURN NULL;
    END`;
