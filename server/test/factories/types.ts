import type { Selectable } from 'kysely';
import type { OAuthProfile } from 'src/repositories/oauth.repository.js';
import type { ActivityTable } from 'src/schema/tables/activity.table.js';
import type { AlbumUserTable } from 'src/schema/tables/album-user.table.js';
import type { AlbumTable } from 'src/schema/tables/album.table.js';
import type { ApiKeyTable } from 'src/schema/tables/api-key.table.js';
import type { AssetEditTable } from 'src/schema/tables/asset-edit.table.js';
import type { AssetExifTable } from 'src/schema/tables/asset-exif.table.js';
import type { AssetFaceTable } from 'src/schema/tables/asset-face.table.js';
import type { AssetFileTable } from 'src/schema/tables/asset-file.table.js';
import type { AssetTable } from 'src/schema/tables/asset.table.js';
import type { ClusterGroupTable } from 'src/schema/tables/cluster-group.table.js';
import type { MemoryTable } from 'src/schema/tables/memory.table.js';
import type { PartnerTable } from 'src/schema/tables/partner.table.js';
import type { PersonGroupTable } from 'src/schema/tables/person-group.table.js';
import type { PersonTable } from 'src/schema/tables/person.table.js';
import type { SessionTable } from 'src/schema/tables/session.table.js';
import type { SharedLinkTable } from 'src/schema/tables/shared-link.table.js';
import type { StackTable } from 'src/schema/tables/stack.table.js';
import type { UserTable } from 'src/schema/tables/user.table.js';

type RowPatch<Table> = Partial<Selectable<Table>>;

export type FactoryBuilder<T, R extends T = T> = (factory: T) => R;

// Asset & media rows
export type AssetLike = RowPatch<AssetTable>;
export type AssetExifLike = RowPatch<AssetExifTable>;
export type AssetEditLike = RowPatch<AssetEditTable>;
export type AssetFileLike = RowPatch<AssetFileTable>;
export type StackLike = RowPatch<StackTable>;

// Album & sharing rows
export type AlbumLike = RowPatch<AlbumTable>;
export type AlbumUserLike = RowPatch<AlbumUserTable>;
export type SharedLinkLike = RowPatch<SharedLinkTable>;
export type ActivityLike = RowPatch<ActivityTable>;
export type PartnerLike = RowPatch<PartnerTable>;
export type MemoryLike = RowPatch<MemoryTable>;

// People & clustering rows
export type AssetFaceLike = RowPatch<AssetFaceTable>;
export type PersonLike = RowPatch<PersonTable>;
export type PersonGroupLike = RowPatch<PersonGroupTable>;
export type ClusterGroupLike = RowPatch<ClusterGroupTable>;

// User & authentication rows
export type UserLike = Partial<Omit<Selectable<UserTable>, 'email'> & { email: string }>;
export type ApiKeyLike = RowPatch<ApiKeyTable>;
export type SessionLike = RowPatch<SessionTable>;
export type OAuthProfileLike = Partial<OAuthProfile>;
