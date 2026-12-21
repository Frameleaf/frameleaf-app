import type { SyncAck } from 'src/types.js';
import { SyncAssetV2, SyncItem } from 'src/dtos/sync.dto.js';
import { AssetVisibility, SyncEntityType } from 'src/enum.js';
import { hexOrBufferToBase64 } from 'src/utils/bytes.js';

type ForbiddenKeys<K extends keyof any> = {
  [P in K]: never;
};

type StrictShape<T, U extends T = T> = U & ForbiddenKeys<Exclude<keyof U, keyof T>>;

export type SerializeOptions<T extends keyof SyncItem, D extends SyncItem[T]> = {
  type: T;
  data: StrictShape<SyncItem[T], D>;
  ids: [string] | [string, string];
  ackType?: SyncEntityType;
};

type SyncAssetRow = Omit<SyncAssetV2, 'checksum' | 'thumbhash' | 'partnerOriginOwnerId'> & {
  checksum: Buffer<ArrayBufferLike>;
  thumbhash: Buffer<ArrayBufferLike> | null;
  partnerOriginOwnerId?: string | null;
};

export const fromAck = (ack: string): SyncAck => {
  const [type, updateId, extraId] = ack.split('|', 3);
  return { type: type as SyncEntityType, updateId, extraId };
};

export const toAck = ({ type, updateId, extraId }: SyncAck): string =>
  [type, updateId, extraId].filter((part) => part !== undefined).join('|');

export const mapJsonLine = (object: unknown): string => `${JSON.stringify(object)}\n`;

export const serialize = <T extends keyof SyncItem, D extends SyncItem[T]>({
  type,
  data,
  ids,
  ackType,
}: SerializeOptions<T, D>): string => {
  const ack = toAck({ type: ackType ?? type, updateId: ids[0], extraId: ids[1] });
  return mapJsonLine({ type, data, ack });
};

export const withPartnerOrigin = <T extends { partnerOriginOwnerId?: string | null }>({
  partnerOriginOwnerId,
  ...rest
}: T) => ({
  ...rest,
  ...(partnerOriginOwnerId ? { partnerOriginOwnerId } : {}),
});

export const mapSyncAssetV2 = ({ checksum, thumbhash, ...rest }: SyncAssetRow): SyncAssetV2 => ({
  ...withPartnerOrigin(rest),
  checksum: hexOrBufferToBase64(checksum),
  thumbhash: thumbhash ? hexOrBufferToBase64(thumbhash) : null,
});

const redactLockedAsset = <T extends SyncAssetRow>(asset: T): T => ({
  ...asset,
  originalFileName: '',
  thumbhash: null,
  checksum: Buffer.alloc(0),
  fileCreatedAt: null,
  fileModifiedAt: null,
  createdAt: null,
  localDateTime: null,
  duration: null,
  deletedAt: null,
  isFavorite: false,
  visibility: AssetVisibility.Locked,
  livePhotoVideoId: null,
  stackId: null,
  libraryId: null,
  width: null,
  height: null,
  isEdited: false,
  partnerOriginOwnerId: null,
});

const stripPartnerLockedFields = <T extends SyncAssetRow>(asset: T): T => ({
  ...asset,
  originalFileName: '',
  thumbhash: null,
  livePhotoVideoId: null,
});

export const mapOwnSyncAsset = ({
  lockWithheld,
  ...asset
}: SyncAssetRow & { lockWithheld: boolean | null }): SyncAssetV2 =>
  mapSyncAssetV2(lockWithheld ? redactLockedAsset(asset) : asset);

export const mapAlbumSyncAsset = (
  asset: SyncAssetRow & { lockWithheld: boolean | null },
  userId: string,
): SyncAssetV2 => {
  const isForeignTrashed = Boolean(asset.deletedAt && asset.ownerId !== userId);
  if (!isForeignTrashed) {
    return mapOwnSyncAsset(asset);
  }
  return mapOwnSyncAsset({
    ...redactLockedAsset(asset),
    visibility: asset.visibility,
    deletedAt: asset.deletedAt,
  });
};

export const mapPartnerAsset = ({ isLocked, ...asset }: SyncAssetRow & { isLocked: boolean }): SyncAssetV2 =>
  mapSyncAssetV2(isLocked ? stripPartnerLockedFields(asset) : asset);
