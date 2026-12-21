import * as sql from '@frameleaf/sql-tools';
import {
  AlbumUserRole,
  AssetStatus,
  AssetVisibility,
  ChecksumAlgorithm,
  LibraryScope,
  SourceType,
  VideoCodec,
} from 'src/enum.js';

/**
 * Frameleaf 1.4.0 PostgreSQL enum catalog registrations.
 * Value ordering matches the PostgreSQL enum definitions in the desired schema.
 */
const definePgEnum = (name: string, values: readonly string[]) =>
  sql.registerEnum({
    name,
    values: [...values],
  });

export const album_user_role_enum = definePgEnum('album_user_role_enum', [
  AlbumUserRole.Owner,
  AlbumUserRole.Editor,
  AlbumUserRole.Viewer,
]);

export const assets_status_enum = definePgEnum('assets_status_enum', Object.values(AssetStatus));

export const asset_face_source_type = definePgEnum('sourcetype', Object.values(SourceType));

export const asset_visibility_enum = definePgEnum('asset_visibility_enum', Object.values(AssetVisibility));

export const asset_checksum_algorithm_enum = definePgEnum(
  'asset_checksum_algorithm_enum',
  Object.values(ChecksumAlgorithm),
);

export const video_stream_variant_codec_enum = definePgEnum('video_stream_variant_codec_enum', [
  VideoCodec.Av1,
  VideoCodec.Hevc,
  VideoCodec.H264,
]);

export const library_scope_enum = definePgEnum('library_scope_enum', Object.values(LibraryScope));
