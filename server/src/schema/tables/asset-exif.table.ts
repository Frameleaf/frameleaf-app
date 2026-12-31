import * as sql from '@frameleaf/sql-tools';
import type { ImageEncodingInfo } from 'src/dtos/image-encoding.dto.js';
import { LockableProperty } from 'src/database.js';
import * as schema from 'src/decorators.js';
import * as fn from 'src/schema/functions.js';
import { AssetTable } from 'src/schema/tables/asset.table.js';

const EARTHCOORD_GIST_INDEX: sql.IndexOptions = {
  name: 'IDX_asset_exif_gist_earthcoord',
  using: 'gist',
  expression: 'll_to_earth_public(latitude, longitude)',
  where: 'latitude IS NOT NULL AND longitude IS NOT NULL',
};

/** Partial B-tree index supporting rectangular map viewport queries and located-asset scans. */
const LAT_LON_VIEWPORT_INDEX: sql.IndexOptions = {
  name: 'asset_exif_lat_lon_idx',
  columns: ['latitude', 'longitude', 'assetId'],
  where: 'latitude IS NOT NULL AND longitude IS NOT NULL',
};

/** GIN containment index for media-kind filters and Explore category counts (FL-1284). */
const MEDIA_KINDS_GIN_INDEX: sql.IndexOptions = {
  name: 'asset_exif_mediaKinds_idx',
  using: 'gin',
  columns: ['mediaKinds'],
};

const DESCRIPTION_TRIGRAM_INDEX: sql.IndexOptions = {
  name: 'idx_asset_exif_description_trigram',
  using: 'gin',
  expression: 'f_unaccent("description") gin_trgm_ops',
};

/** Supplies descending rating prefix order before joining capture-time tie-breakers. */
const RATING_ORDER_INDEX: sql.IndexOptions = {
  name: 'asset_exif_rating_order_idx',
  expression: '(COALESCE(rating, 0)) DESC, "assetId"',
};

/** Partial B-tree index accelerating highest-altitude photo lookup in Places highlights. */
const ALTITUDE_INDEX: sql.IndexOptions = {
  name: 'asset_exif_altitude_idx',
  expression: 'altitude DESC, "assetId"',
  where: 'altitude IS NOT NULL',
};

/** Covering partial B-tree index for Places towns/cities grouping and loose index scans. */
const CITY_STATE_COUNTRY_INDEX: sql.IndexOptions = {
  name: 'asset_exif_city_state_country_idx',
  columns: ['city', 'state', 'country', 'assetId'],
  where: 'city IS NOT NULL',
};

const UPDATED_AT_IF_CHANGED_TRIGGER: Omit<sql.TriggerFunctionOptions, 'timing' | 'actions'> = {
  name: 'asset_exif_updatedAt',
  scope: 'row',
  function: fn.updated_at_if_changed,
};

/** Scoped in migration to `UPDATE OF "updatedAt"` so explicit touches advance timestamps while no-ops stay HOT. */
const UPDATED_AT_TOUCH_TRIGGER: Omit<sql.TriggerFunctionOptions, 'timing' | 'actions'> = {
  name: 'asset_exif_updatedAt_touch',
  scope: 'row',
  function: fn.updated_at,
};

const LANDMARK_MATCH_INSERT_TRIGGER: Omit<sql.TriggerFunctionOptions, 'timing' | 'actions'> = {
  name: 'asset_exif_landmark_match_insert',
  scope: 'row',
  function: fn.asset_exif_landmark_match,
};

/** Scoped in migration to `UPDATE OF latitude, longitude` so non-coordinate writes bypass landmark matching. */
const LANDMARK_MATCH_UPDATE_TRIGGER: Omit<sql.TriggerFunctionOptions, 'timing' | 'actions'> = {
  name: 'asset_exif_landmark_match_update',
  scope: 'row',
  function: fn.asset_exif_landmark_match,
};

const COMMUNITY_MATCH_INSERT_TRIGGER: Omit<sql.TriggerFunctionOptions, 'timing' | 'actions'> = {
  name: 'asset_exif_community_match_insert',
  scope: 'row',
  function: fn.asset_exif_community_match,
};

/** Scoped in migration to `UPDATE OF latitude, longitude, city`. */
const COMMUNITY_MATCH_UPDATE_TRIGGER: Omit<sql.TriggerFunctionOptions, 'timing' | 'actions'> = {
  name: 'asset_exif_community_match_update',
  scope: 'row',
  function: fn.asset_exif_community_match,
};

const PHOTO_LOCATION_INVALIDATE_TRIGGER: Omit<sql.TriggerFunctionOptions, 'timing' | 'actions'> = {
  name: 'asset_exif_photo_location_invalidate',
  scope: 'row',
  function: fn.photo_location_invalidate,
};

/** Frameleaf 1.4.0 schema definition for extracted EXIF, camera, geospatial, and descriptive metadata. */
@sql.Table({ name: 'asset_exif' })
@sql.Index(EARTHCOORD_GIST_INDEX)
@sql.Index(LAT_LON_VIEWPORT_INDEX)
@sql.Index(MEDIA_KINDS_GIN_INDEX)
@sql.Index(DESCRIPTION_TRIGRAM_INDEX)
@sql.Index(RATING_ORDER_INDEX)
@sql.Index(ALTITUDE_INDEX)
@sql.Index(CITY_STATE_COUNTRY_INDEX)
@sql.BeforeUpdateTrigger(UPDATED_AT_IF_CHANGED_TRIGGER)
@sql.BeforeUpdateTrigger(UPDATED_AT_TOUCH_TRIGGER)
@sql.AfterInsertTrigger(LANDMARK_MATCH_INSERT_TRIGGER)
@sql.AfterUpdateTrigger(LANDMARK_MATCH_UPDATE_TRIGGER)
@sql.AfterInsertTrigger(COMMUNITY_MATCH_INSERT_TRIGGER)
@sql.AfterUpdateTrigger(COMMUNITY_MATCH_UPDATE_TRIGGER)
@sql.AfterUpdateTrigger(PHOTO_LOCATION_INVALIDATE_TRIGGER)
@schema.TimelineChangeTrigger('asset_exif_timeline_change')
export class AssetExifTable {
  @sql.ForeignKeyColumn(() => AssetTable, { primary: true, onDelete: 'CASCADE' })
  assetId!: string;

  @sql.Column({ type: 'character varying', nullable: true })
  make!: string | null;

  @sql.Column({ type: 'character varying', nullable: true })
  model!: string | null;

  @sql.Column({ type: 'integer', nullable: true })
  exifImageWidth!: number | null;

  @sql.Column({ type: 'integer', nullable: true })
  exifImageHeight!: number | null;

  @sql.Column({ type: 'bigint', nullable: true })
  fileSizeInByte!: sql.Int8 | null;

  @sql.Column({ type: 'character varying', nullable: true })
  orientation!: string | null;

  @sql.Column({ type: 'timestamp with time zone', nullable: true })
  dateTimeOriginal!: sql.Timestamp | null;

  /**
   * Capture timestamp estimated by date healing (FL-1299). The date counts as estimated
   * only while `dateTimeOriginal` remains equal to this value.
   */
  @sql.Column({ type: 'timestamp with time zone', nullable: true })
  estimatedDateTimeOriginal!: sql.Timestamp | null;

  @sql.Column({ type: 'timestamp with time zone', nullable: true })
  modifyDate!: sql.Timestamp | null;

  @sql.Column({ type: 'character varying', nullable: true })
  lensModel!: string | null;

  @sql.Column({ type: 'double precision', nullable: true })
  fNumber!: number | null;

  @sql.Column({ type: 'double precision', nullable: true })
  focalLength!: number | null;

  @sql.Column({ type: 'integer', nullable: true })
  iso!: number | null;

  @sql.Column({ type: 'double precision', nullable: true })
  latitude!: number | null;

  @sql.Column({ type: 'double precision', nullable: true })
  longitude!: number | null;

  @sql.Column({ type: 'double precision', nullable: true })
  gpsAccuracyM!: number | null;

  @sql.Column({ type: 'character varying', nullable: true, index: true })
  city!: string | null;

  @sql.Column({ type: 'character varying', nullable: true })
  state!: string | null;

  @sql.Column({ type: 'character varying', nullable: true })
  country!: string | null;

  /** Asset caption or user-edited description text. */
  @sql.Column({ type: 'text', default: '' })
  description!: sql.Generated<string>;

  @sql.Column({ type: 'double precision', nullable: true })
  fps!: number | null;

  @sql.Column({ type: 'character varying', nullable: true })
  exposureTime!: string | null;

  @sql.Column({ type: 'character varying', nullable: true, index: true })
  livePhotoCID!: string | null;

  @sql.Column({ type: 'character varying', nullable: true })
  timeZone!: string | null;

  /** Raw EXIF `OffsetTimeOriginal` value compared by the Date & Time Doctor (FL-912). */
  @sql.Column({ type: 'text', nullable: true })
  offsetTimeOriginal!: string | null;

  @sql.Column({ type: 'text', nullable: true })
  offsetTime!: string | null;

  @sql.Column({ type: 'character varying', nullable: true })
  projectionType!: string | null;

  @sql.Column({ type: 'character varying', nullable: true })
  profileDescription!: string | null;

  @sql.Column({ type: 'character varying', nullable: true })
  colorspace!: string | null;

  @sql.Column({ type: 'jsonb', nullable: true })
  imageEncoding!: ImageEncodingInfo | null;

  @sql.Column({ type: 'integer', nullable: true })
  bitsPerSample!: number | null;

  @sql.Column({ type: 'character varying', nullable: true, index: true })
  autoStackId!: string | null;

  @sql.Column({ type: 'integer', nullable: true })
  rating!: number | null;

  @sql.Column({ type: 'character varying', array: true, nullable: true })
  tags!: string[] | null;

  /** Capture classifications (slow-motion, panorama, burst, portrait, etc.) from metadata scan (FL-1284). */
  @sql.Column({ type: 'character varying', array: true, nullable: true })
  mediaKinds!: string[] | null;

  /** Elevation in metres above sea level; negative values lie below sea level (FL-1196). */
  @sql.Column({ type: 'double precision', nullable: true })
  altitude!: number | null;

  /** Camera shutter actuation count at capture time when recorded by the manufacturer. */
  @sql.Column({ type: 'integer', nullable: true })
  shutterCount!: number | null;

  @sql.Column({ type: 'double precision', nullable: true })
  focalLengthIn35mm!: number | null;

  /** Exposure bias in EV (for example, -0.7). */
  @sql.Column({ type: 'double precision', nullable: true })
  exposureCompensation!: number | null;

  @sql.Column({ type: 'character varying', nullable: true })
  exposureProgram!: string | null;

  @sql.Column({ type: 'character varying', nullable: true })
  meteringMode!: string | null;

  @sql.Column({ type: 'character varying', nullable: true })
  flash!: string | null;

  @sql.Column({ type: 'character varying', nullable: true })
  whiteBalance!: string | null;

  @sql.Column({ type: 'character varying', nullable: true })
  sceneCaptureType!: string | null;

  /** Distance to the focal plane in metres. */
  @sql.Column({ type: 'double precision', nullable: true })
  focusDistance!: number | null;

  @sql.Column({ type: 'character varying', nullable: true })
  lensMake!: string | null;

  @sql.Column({ type: 'character varying', nullable: true })
  lensSerialNumber!: string | null;

  /** Camera body serial number retained for internal library analytics only. */
  @sql.Column({ type: 'character varying', nullable: true })
  serialNumber!: string | null;

  @sql.Column({ type: 'character varying', nullable: true })
  software!: string | null;

  @sql.Column({ type: 'text', nullable: true })
  title!: string | null;

  @sql.Column({ type: 'character varying', nullable: true })
  artist!: string | null;

  @sql.Column({ type: 'character varying', nullable: true })
  copyright!: string | null;

  /** Compass bearing faced by the camera in degrees clockwise from north. */
  @sql.Column({ type: 'double precision', nullable: true })
  imageDirection!: number | null;

  /** Ground speed recorded by GPS in km/h. */
  @sql.Column({ type: 'double precision', nullable: true })
  gpsSpeed!: number | null;

  @sql.Column({ type: 'timestamp with time zone', default: () => 'clock_timestamp()' })
  updatedAt!: sql.Generated<sql.Timestamp>;

  @schema.UpdateIdColumn({ index: true })
  updateId!: sql.Generated<string>;

  @sql.Column({ type: 'character varying', array: true, nullable: true })
  lockedProperties!: Array<LockableProperty> | null;
}
