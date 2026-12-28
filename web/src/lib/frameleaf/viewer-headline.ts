/**
 * The short technical line the Frameleaf viewer shows under the file name (FL-35).
 *
 * Ported from `design/frameleaf/template/src/media-viewer.mjs` (`viewerHeadline` and the
 * formatters it uses), adapted to the production `AssetResponseDto`/`ExifResponseDto`.
 * Pure: it reads the metadata the detail panel already receives and renders no markup.
 */
import { AssetTypeEnum, type AssetResponseDto, type ExifResponseDto } from '@frameleaf/sdk';
import type { DateTime } from 'luxon';
import { get } from 'svelte/store';
import { formatApproximateDate } from '$lib/frameleaf/approximate-date';
import { formatLuxon } from '$lib/frameleaf/date-format';
import { locale } from '$lib/stores/preferences.store';
import { placeNames } from '$lib/utils/place-names';
import { fromISODateTime, fromISODateTimeUTC } from '$lib/utils/timeline-util';

export const formatFileSize = (bytes: number | null | undefined): string | null => {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) {
    return null;
  }
  if (bytes >= 1e9) {
    return `${(bytes / 1e9).toFixed(2)} GB`;
  }
  if (bytes >= 1e6) {
    return `${(bytes / 1e6).toFixed(1)} MB`;
  }
  if (bytes >= 1e3) {
    return `${Math.round(bytes / 1e3)} KB`;
  }
  return `${Math.round(bytes)} B`;
};

export const megapixels = (width: number | null | undefined, height: number | null | undefined): string | null => {
  if ([width, height].some((value) => !(typeof value === 'number' && Number.isFinite(value) && value > 0))) {
    return null;
  }
  const value = (width! * height!) / 1e6;
  return `${value >= 10 ? Math.round(value) : value.toFixed(1)} MP`;
};

/** `duration` on the asset DTO is milliseconds; the prototype formats whole seconds. */
export const formatDuration = (milliseconds: number | null | undefined): string | null => {
  if (typeof milliseconds !== 'number' || !Number.isFinite(milliseconds) || milliseconds < 0) {
    return null;
  }
  const whole = Math.floor(milliseconds / 1000);
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const seconds = String(whole % 60).padStart(2, '0');
  return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${seconds}` : `${minutes}:${seconds}`;
};

/** The size of the picture as shown: a saved version's own (FL-2102), never the original's beside it. */
export const assetDimensions = (asset: AssetResponseDto): { width: number | null; height: number | null } =>
  asset.width && asset.height
    ? { width: asset.width, height: asset.height }
    : { width: asset.exifInfo?.exifImageWidth ?? null, height: asset.exifInfo?.exifImageHeight ?? null };

export const dimensionsLabel = (asset: AssetResponseDto): string | null => {
  const { width, height } = assetDimensions(asset);
  return typeof width === 'number' && typeof height === 'number' && width > 0 && height > 0
    ? `${width.toLocaleString(get(locale))} × ${height.toLocaleString(get(locale))}`
    : null;
};

export const cameraLabel = (exif: ExifResponseDto | undefined): string | null => {
  const make = exif?.make?.trim() ?? '';
  const model = exif?.model?.trim() ?? '';
  return model.toLowerCase().startsWith(make.toLowerCase()) ? model || null : [make, model].filter(Boolean).join(' ');
};

const exposureSeconds = (value: string | null | undefined): string | null => {
  if (typeof value !== 'string' || !value.trim()) {
    return null;
  }
  const text = value.trim();
  return text.endsWith('s') ? text : `${text} s`;
};

export const exposureParts = (exif: ExifResponseDto | undefined): string[] => {
  if (!exif) {
    return [];
  }
  return [
    exif.fNumber ? `ƒ/${exif.fNumber}` : null,
    exposureSeconds(exif.exposureTime),
    exif.iso ? `ISO ${exif.iso}` : null,
    exif.focalLength ? `${exif.focalLength} mm` : null,
  ].filter((part): part is string => !!part);
};

/** `29.97 fps`, or null when the frame rate is unknown. */
export const frameRateLabel = (fps: number | null | undefined): string | null =>
  typeof fps === 'number' && Number.isFinite(fps) && fps > 0 ? `${Number(fps.toFixed(2))} fps` : null;

/**
 * The lens, unless it only says the camera again (FL-1870): a phone names its built-in lens
 * "iPhone 16 Pro back triple camera 6.765mm f/1.78", which repeats the camera before it and the
 * aperture and focal length after it. An interchangeable lens ("XF 23mm F1.4") is always shown.
 */
export const lensLabel = (exif: ExifResponseDto | undefined): string | null => {
  const lens = exif?.lensModel?.trim() ?? '';
  const model = exif?.model?.trim() ?? '';
  return lens && !(model && lens.toLowerCase().includes(model.toLowerCase())) ? lens : null;
};

/**
 * The headline parts, in the template's order (`viewerHeadline`, media-viewer.mjs:265-277): camera,
 * lens, exposure (stills only), dimensions, frame rate and duration (video only), file size (V-26).
 */
export function viewerHeadline(asset: AssetResponseDto): string[] {
  const exif = asset.exifInfo;
  const isVideo = asset.type === AssetTypeEnum.Video;

  return [
    cameraLabel(exif),
    lensLabel(exif),
    ...(isVideo ? [] : exposureParts(exif)),
    dimensionsLabel(asset),
    isVideo ? frameRateLabel(exif?.fps) : null,
    isVideo ? formatDuration(asset.duration) : null,
    formatFileSize(exif?.fileSizeInByte),
  ].filter((part): part is string => !!part);
}

/**
 * When the photo was taken, on the clock of the place it was taken in: the capture time in the
 * photo's own zone when it has one, else the server's local date and time. The Information panel's
 * date row and the viewer's title read the same value.
 */
export const captureDateTime = (asset: AssetResponseDto): DateTime | null => {
  const timeZone = asset.exifInfo?.timeZone;
  const value =
    timeZone && asset.exifInfo?.dateTimeOriginal
      ? fromISODateTime(asset.exifInfo.dateTimeOriginal, timeZone)
      : asset.localDateTime
        ? fromISODateTimeUTC(asset.localDateTime)
        : null;
  return value?.isValid ? value : null;
};

/** When and where, in the parts a title is made of. Both follow the person's date and time format (FL-783). */
export const viewerTitleParts = (
  asset: AssetResponseDto,
  dateLocale: string | undefined = get(locale),
  /** FL-1019: the place this person named: it comes before the town, which then stands alone. */
  namedPlace?: string | null,
): { date: string; time: string; places: string[] } => {
  const captured = captureDateTime(asset);
  // FL-936: a date known only to a year or a decade is titled with that, and has no time
  const approximate = formatApproximateDate(asset.localDateTime, asset.dateAccuracy, dateLocale, {
    heading: true,
    detail: asset.dateDetail,
  });
  const names = placeNames(asset.exifInfo);
  return {
    date:
      approximate ??
      (captured
        ? formatLuxon(captured, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }, dateLocale)
        : ''),
    time: captured && !approximate ? formatLuxon(captured, { hour: 'numeric', minute: '2-digit' }, dateLocale) : '',
    places: [namedPlace, [names.city, namedPlace ? null : names.state].filter(Boolean).join(', ')].filter(
      (place): place is string => !!place,
    ),
  };
};

/**
 * The viewer's title (FL-1392, UI review 2026-11-10 B3; prototype `heading` in `MediaViewer.jsx`):
 * when and where ("Sun, Aug 16, 2026 · Banff, Alberta"), not the camera's file name. A photo with no
 * place is titled with its date alone; one with neither is titled with its file name. `time` leads
 * the line under the title.
 */
export const viewerWhenWhere = (
  asset: AssetResponseDto,
  dateLocale: string | undefined = get(locale),
  namedPlace?: string | null,
): { title: string; time: string } => {
  const { date, time, places } = viewerTitleParts(asset, dateLocale, namedPlace);
  return { title: [date, ...places].filter(Boolean).join(' · ') || asset.originalFileName, time };
};

/** The folder an offline original was last seen in, for the relink action. */
export const folderOf = (path: string | null | undefined): string | null => {
  if (typeof path !== 'string' || !path.includes('/')) {
    return null;
  }
  return path.slice(0, path.lastIndexOf('/')) || '/';
};
