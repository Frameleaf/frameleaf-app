import { TakeoutSourceKind, type TakeoutResponseDto, type TakeoutSourceResponseDto } from '@frameleaf/sdk';
import { commandCenterUrl } from '$lib/frameleaf/settings-areas';

/**
 * Flickr account exports (FL-1045) and WhatsApp and Telegram chat exports (FL-1048), as the approved
 * prototype draws them (`PhotoServiceImports.jsx`): uploaded files that take the Google Photos
 * import's Upload, Check and Import, each on a page of its own. The server reads them as a staged
 * import with a `format`, chosen when the import is created and never changed.
 */
export type ExportPage = 'flickr' | 'chat-export';
export type ChatApp = 'whatsapp' | 'telegram';
export const CHAT_APPS: readonly ChatApp[] = ['whatsapp', 'telegram'];
export type ExportFormat = 'flickr' | ChatApp;

export const isChatApp = (value: string | null | undefined): value is ChatApp => CHAT_APPS.includes(value as ChatApp);

/** One export page: `?area=backup&section=flickr|chat-export&import=…&app=…`. */
export const exportPageUrl = (page: ExportPage, params: { import?: string; app?: ChatApp } = {}) =>
  commandCenterUrl('backup', page, {
    import: params.import,
    app: page === 'chat-export' && params.app !== 'whatsapp' ? params.app : undefined,
  });

/** The kind of export an import reads; an import without one is a Google Photos Takeout. */
export const exportFormatOf = (run: Pick<TakeoutResponseDto, 'options'>): ExportFormat | undefined => {
  const format = run.options.format;
  return format === 'flickr' || isChatApp(format) ? format : undefined;
};

/** A Google Photos Takeout, as opposed to an export these pages read. */
export const isGoogleTakeout = (run: Pick<TakeoutResponseDto, 'options'>) => !run.options.format;

const FLICKR_PART = /^data-download-(\d+)\.zip$/i;

/** Flickr's photo files are numbered; the other parts hold their titles, tags and albums. */
export const isFlickrPhotoPart = (name: string) => FLICKR_PART.test(name);

/**
 * The first number missing from the Flickr photo files uploaded so far, when the numbers have a gap.
 * A missing last part cannot be seen from the names; the check lists its photos in the report.
 */
export const flickrMissingPart = (names: readonly string[]): number | undefined => {
  const numbers = new Set(names.flatMap((name) => FLICKR_PART.exec(name)?.[1] ?? []).map(Number));
  if (numbers.size === 0) {
    return;
  }
  const highest = Math.max(...numbers);
  for (let part = 1; part < highest; part++) {
    if (!numbers.has(part)) {
      return part;
    }
  }
};

/** Every byte of an archive is on the server. */
export const isPartUploaded = (source: Pick<TakeoutSourceResponseDto, 'kind' | 'received' | 'size'>) =>
  source.kind === TakeoutSourceKind.Directory || source.received >= source.size;

/** What a chat export held that is not imported, added up for "Skipped". */
export const chatSkipped = (report: TakeoutResponseDto['report']) =>
  (report?.skippedStickers ?? 0) +
  (report?.skippedVoiceNotes ?? 0) +
  (report?.skippedAudio ?? 0) +
  (report?.skippedDocuments ?? 0) +
  (report?.skippedAnimations ?? 0) +
  (report?.skippedOther ?? 0);

export type EmptyExport = 'nomedia' | 'nofiles' | 'wrong';

/**
 * Why a checked export holds nothing to import, when it holds no photo or video at all: a Telegram
 * export saved without its files, a WhatsApp chat exported "Without media", or not an export of this
 * kind. A Flickr export without photos is never one Flickr made.
 */
export const emptyExport = (
  run: Pick<TakeoutResponseDto, 'counts' | 'albums' | 'report'>,
  format: ExportFormat,
): EmptyExport | undefined => {
  if (run.counts.items > 0) {
    return;
  }
  if (format === 'telegram' && (run.report?.notIncluded ?? 0) > 0) {
    return 'nofiles';
  }
  if (format === 'whatsapp' && run.albums.length > 0) {
    return 'nomedia';
  }
  return 'wrong';
};
