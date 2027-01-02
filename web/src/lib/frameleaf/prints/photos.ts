import { AssetMediaSize, AssetTypeEnum, AssetVisibility, type AssetResponseDto } from '@frameleaf/sdk';
import { mayLeave } from '$lib/frameleaf/may-leave';
import { getAssetMediaUrl } from '$lib/utils';

/** A library photo as the print pages need it: the server's own facts, nothing priced. */
export type PrintPhoto = {
  id: string;
  name: string;
  thumb: string;
  image: string;
  width: number;
  height: number;
  isVideo: boolean;
  /** A partner's Locked photo: the server prints none, and refuses an order that has one. */
  partnerLocked?: boolean;
  /** Locked, or hidden by a Locked rule: its name is not kept in this browser. */
  secret?: boolean;
  /** The photo's own date, YYYY-MM-DD. */
  date: string;
  place: string;
};

const pixels = (asset: AssetResponseDto) => {
  const width = asset.width ?? asset.exifInfo?.exifImageWidth ?? 0;
  const height = asset.height ?? asset.exifInfo?.exifImageHeight ?? 0;
  const turned = [5, 6, 7, 8].includes(Number(asset.exifInfo?.orientation));
  return turned && !asset.width ? { width: height, height: width } : { width, height };
};

export function printPhoto(asset: AssetResponseDto): PrintPhoto {
  const { width, height } = pixels(asset);
  return {
    id: asset.id,
    name: asset.originalFileName.replace(/\.[^.]+$/, ''),
    thumb: getAssetMediaUrl({ id: asset.id, size: AssetMediaSize.Thumbnail, cacheKey: asset.thumbhash }),
    image: getAssetMediaUrl({ id: asset.id, size: AssetMediaSize.Preview, cacheKey: asset.thumbhash }),
    width,
    height,
    isVideo: asset.type === AssetTypeEnum.Video,
    ...((asset.partnerLocked || (asset.origin && asset.visibility === AssetVisibility.Locked)) && {
      partnerLocked: true,
    }),
    ...(!mayLeave(asset) && { secret: true }),
    date: (asset.localDateTime ?? asset.fileCreatedAt ?? '').slice(0, 10),
    place: [asset.exifInfo?.city, asset.exifInfo?.state, asset.exifInfo?.country].filter(Boolean).join(', '),
  };
}

/** Whether a photo may be in a design: the server refuses Locked ones, their owner's too. */
export const mayDesign = ({ secret, partnerLocked }: PrintPhoto) => !secret && !partnerLocked;

/** A photo matches a search by its name, its place or its month ("July"). */
export function matchesPhoto(photo: PrintPhoto, query: string, monthNames: string[]): boolean {
  const words = query.trim().toLowerCase();
  if (!words) {
    return true;
  }
  const month = photo.date ? monthNames[Number(photo.date.slice(5, 7)) - 1] : '';
  return `${photo.name} ${photo.place} ${month ?? ''}`.toLowerCase().includes(words);
}
