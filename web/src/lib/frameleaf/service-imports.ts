import {
  TakeoutSourceKind,
  TakeoutState,
  type TakeoutResponseDto,
  type TakeoutSourceResponseDto,
} from '@frameleaf/sdk';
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

const DAY = 24 * 60 * 60_000;

/**
 * The import a page opened without one goes back to: the newest that is not finished (one that
 * stopped included, as its files still take up room), or else one that finished within the last day,
 * so the person who closed the browser finds what it came to.
 */
export const exportToReopen = (
  runs: readonly TakeoutResponseDto[],
  page: ExportPage,
  now = Date.now(),
): TakeoutResponseDto | undefined => {
  const own = runs.filter((run) => {
    const format = exportFormatOf(run);
    return page === 'flickr' ? format === 'flickr' : isChatApp(format);
  });
  own.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return (
    own.find((run) => run.state !== TakeoutState.Completed) ?? own.find((run) => now - Date.parse(run.updatedAt) < DAY)
  );
};

export type ExportPartState = 'done' | 'going' | 'waiting' | 'stopped';
/** One uploaded file, and how much of it the server holds. */
export type ExportPart = { name: string; size: number; received: number; state: ExportPartState };
/** Two chats can export files with the same name; the server tells them apart by size, and so do these pages. */
export const partKey = ({ name, size }: { name: string; size: number }) => `${size}/${name}`;
export const partPercent = ({ received, size }: Pick<ExportPart, 'received' | 'size'>) =>
  size > 0 ? Math.min(100, Math.floor((received / size) * 100)) : 100;

/** A Flickr photo file a browser renamed, such as `data-download-1 (1).zip`, is still one of Flickr's. */
const FLICKR_PART = /^data-download-(\d+)(?: ?\(\d+\))?\.zip$/i;
const FLICKR_FILE = /^data-download-\d+.*\.zip$/i;

/** Flickr's photo files are numbered; the other parts hold their titles, tags and albums. */
export const isFlickrPhotoPart = (name: string) => FLICKR_PART.test(name);

/**
 * The first number missing from the Flickr photo files uploaded so far, when the numbers have a gap.
 * A missing last part cannot be seen from the names; nor does the check list its photos.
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
  (report?.skippedOther ?? 0);

export type EmptyExport = 'nomedia' | 'nofiles' | 'wrong';

/**
 * Why a checked export holds nothing to import: a Telegram export saved without its files, a
 * WhatsApp chat exported "Without media" (only the chat's own file is in it; how it names what is
 * missing depends on the phone's language), or not an export of this kind. The server takes any photos in a ZIP, so one with no file Flickr names, no details and
 * no albums is somebody's own photos rather than a Flickr export.
 */
export const emptyExport = (
  run: Pick<TakeoutResponseDto, 'counts' | 'albums' | 'report' | 'sources'>,
  format: ExportFormat,
): EmptyExport | undefined => {
  const { items } = run.counts;
  if (format === 'flickr') {
    const bare = (run.report?.missingMetadata ?? 0) >= items;
    const named = run.sources.some(({ name }) => FLICKR_FILE.test(name));
    return items === 0 || (bare && !named && run.albums.length === 0) ? 'wrong' : undefined;
  }
  if (items > 0) {
    return;
  }
  if (format === 'whatsapp') {
    return run.counts.files > 0 ? 'nomedia' : 'wrong';
  }
  return (run.report?.notIncluded ?? 0) > 0 ? 'nofiles' : 'wrong';
};
