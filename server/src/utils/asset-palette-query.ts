import { sql } from 'kysely';
import type { ColorFilter } from 'src/dtos/search.dto.js';
import { rgbToOklab } from 'src/utils/asset-palette.js';

/**
 * Shared by state reads and color search: stale derived rows never count as current matches.
 *
 * Only what changes the pixels a palette is taken from, or how they are read: the file's content, its extension (GIF
 * frames, RAW previews), its edits, its orientation, the current develop and a video's cover frame. Metadata re-reads, regenerated thumbnails, renames and storage moves leave it as
 * it was, so an image whose colors are known is never decoded again for them. Migration 1793930000000 holds a frozen
 * copy of this expression: change both together.
 */
export const assetPaletteRevision = (alias = 'asset') => {
  const ref = (column: string) => sql.ref(`${alias}.${column}`);
  return sql<string>`md5(jsonb_build_array(
    ${ref('checksum')}, ${ref('fileModifiedAt')}, ${ref('isEdited')}, lower(substring(${ref('originalFileName')} from '[.]([^.]*)$')),
    (select jsonb_agg(jsonb_build_array(e.action, e.parameters) order by e.sequence, e.id) from asset_edit e where e."assetId" = ${ref('id')}),
    (select x.orientation from asset_exif x where x."assetId" = ${ref('id')}),
    (select jsonb_agg(jsonb_build_array(d.id, d.status) order by d.id) from asset_develop_revision d where d."assetId" = ${ref('id')} and d."ownerId" = ${ref('ownerId')} and d."isCurrent"),
    (select m."coverTimestampMs" from video_moment_index m where m."assetId" = ${ref('id')})
  )::text)`;
};

const currentPalette = (viewerId: string | null | undefined, alias: string) => sql<boolean>`
  p."assetId" = ${sql.ref(`${alias}.id`)} and p.version = 1 and p.status = 'ready'
  and ${sql.ref(`${alias}.deletedAt`)} is null and not ${sql.ref(`${alias}.isOffline`)}
  and ${sql.ref(`${alias}.visibility`)} != 'hidden' and ${sql.ref(`${alias}.type`)} in ('IMAGE', 'VIDEO')
  and p."sourceRevision" = ${assetPaletteRevision(alias)}
  and (not p."ownerOnly" or ${viewerId ? sql`${sql.ref(`${alias}.ownerId`)} = ${viewerId}::uuid` : sql`false`})`;

type Oklab = [number, number, number];

const colorTolerance = { tight: 0.04, normal: 0.08, broad: 0.12 } as const;

/**
 * FL-2340: how far a searched colour may darken and still be that colour. Natural light shades a surface: grass,
 * leaves and forest photograph as a darker, quieter version of "Green" (L 0.3–0.5 where the swatch is L 0.65), the
 * lightness and the colourfulness falling together while the hue stays. So a swatch matches when it is close to the
 * colour or to one of its shades `k · colour` (k from `shadeFloor` up to 1), measured relative to that shade, as the
 * eye compares a shadow with the lit part. Only clearly colourful targets shade: a grey, white or black is its
 * lightness, and a muted target (slate, lake, olive) shaded further would reach every dark photo. No shade goes
 * below `SHADE_MIN_LIGHTNESS`, where a colour is near black and everything would match it.
 */
const SHADE_MIN_FACTOR = 0.55;
const SHADE_MIN_LIGHTNESS = 0.3;
/** Chroma below which a target does not shade, and above which it shades fully. */
const SHADE_CHROMA = [0.06, 0.12] as const;

export type ColorMatchTarget = {
  /** The searched colour in OKLab. */
  oklab: Oklab;
  /** The darkest shade that still counts as the colour, as a factor of it (1: no shading). */
  shadeFloor: number;
  /** The tolerance's radius, measured relative to the shade compared with. */
  radius: number;
};

export const colorMatchTarget = (color: Pick<ColorFilter, 'hex' | 'tolerance'>): ColorMatchTarget => {
  const channels = [1, 3, 5].map((index) => Number.parseInt(color.hex.slice(index, index + 2), 16) / 255);
  const oklab = rgbToOklab(channels[0], channels[1], channels[2]);
  const [l, a, b] = oklab;
  const [quiet, vivid] = SHADE_CHROMA;
  const colourfulness = Math.min(Math.max((Math.hypot(a, b) - quiet) / (vivid - quiet), 0), 1);
  const byChroma = 1 - (1 - SHADE_MIN_FACTOR) * colourfulness;
  const byLightness = l > SHADE_MIN_LIGHTNESS ? SHADE_MIN_LIGHTNESS / l : 1;
  return { oklab, shadeFloor: Math.min(1, Math.max(byChroma, byLightness)), radius: colorTolerance[color.tolerance] };
};

/** The shade of the target nearest a swatch: its projection on the target, kept between the floor and the colour. */
const shadeFactor = ({ oklab: [l, a, b], shadeFloor }: ColorMatchTarget, [sl, sa, sb]: Oklab) =>
  shadeFloor >= 1 ? 1 : Math.min(1, Math.max(shadeFloor, (sl * l + sa * a + sb * b) / (l * l + a * a + b * b)));

/**
 * How far a swatch is from the searched colour, squared, relative to the nearest shade; a match is at most the
 * radius squared. The SQL below computes the same, row by row.
 */
export const colorMatchDistance = (target: ColorMatchTarget, swatch: Oklab): number => {
  const k = shadeFactor(target, swatch);
  const [l, a, b] = target.oklab;
  return ((swatch[0] - k * l) ** 2 + (swatch[1] - k * a) ** 2 + (swatch[2] - k * b) ** 2) / k ** 2;
};

/** `shadeFactor` for the swatch row `s`. */
const shadeFactorSql = ({ oklab: [l, a, b], shadeFloor }: ColorMatchTarget) =>
  shadeFloor >= 1
    ? sql<number>`1.0::float8`
    : sql<number>`greatest(${shadeFloor}::float8, least(1.0::float8,
        (s.l * ${l}::float8 + s.a * ${a}::float8 + s.b * ${b}::float8) / ${l * l + a * a + b * b}::float8))`;

/** `colorMatchDistance` for the swatch row `s` and the `shade.k` the lateral join gives it. */
const colorDistance = ({ oklab: [l, a, b] }: ColorMatchTarget) =>
  sql<number>`(((s.l - shade.k * ${l}::float8)^2 + (s.a - shade.k * ${a}::float8)^2
    + (s.b - shade.k * ${b}::float8)^2) / shade.k^2)`;

/** Swatches with their nearest shade of the target. */
const swatchesWithShade = (viewerId: string | null | undefined, alias: string, target: ColorMatchTarget) => sql`
  asset_palette p join asset_palette_swatch s on s."assetId" = p."assetId"
  cross join lateral (select ${shadeFactorSql(target)} as k) shade
  where ${currentPalette(viewerId, alias)}`;

/** Bounds every match lies within (the colour, its darkest shade and the radius around them), so rows are skipped early. */
const colorBounds = ({ oklab, shadeFloor, radius }: ColorMatchTarget) => {
  const [l, a, b] = oklab.map((value) => [
    Math.min(value, value * shadeFloor) - radius,
    Math.max(value, value * shadeFloor) + radius,
  ]);
  return sql<boolean>`s.l between ${l[0]} and ${l[1]} and s.a between ${a[0]} and ${a[1]} and s.b between ${b[0]} and ${b[1]}`;
};

export const assetColorPredicate = (color: ColorFilter, viewerId?: string | null, alias = 'asset') => {
  const target = colorMatchTarget(color);
  return sql<boolean>`exists (
    select 1 from ${swatchesWithShade(viewerId, alias, target)}
      and s.weight >= ${color.minWeight}
      and ${colorBounds(target)}
      and ${colorDistance(target)} <= ${target.radius ** 2}
  )`;
};

export const assetColorDistance = (color: ColorFilter, viewerId?: string | null, alias = 'asset') => {
  const target = colorMatchTarget(color);
  return sql<number>`(
    select min(${colorDistance(target)}) from ${swatchesWithShade(viewerId, alias, target)}
      and s.weight >= ${color.minWeight}
  )`;
};

export const assetTransparencyPredicate = (
  transparent: boolean,
  viewerId?: string | null,
  alias = 'asset',
) => sql<boolean>`exists (
  select 1 from asset_palette p where ${currentPalette(viewerId, alias)} and p."hasTransparency" = ${transparent}
)`;
