import { DateTime, FixedOffsetZone } from 'luxon';
import {
  ChatManifest,
  ChatMediaKind,
  ChatSkipped,
  chatCaption,
  chatKey,
  chatText,
  countSkipped,
  emptyChatSkipped,
} from 'src/import-connectors/chat-export.js';

/**
 * Telegram Desktop exports (FL-1048), kept free of the database and the filesystem.
 *
 * "Export chat history" writes a folder with `result.json` (`name`, and `messages` with `date` or
 * `date_unixtime`, `from`, and `photo` or `file` paths) and the files under `photos/`,
 * `video_files/` and so on. A whole-account export nests the same under `chats.list`.
 *
 * - **Only photos and videos are imported**: a message's `photo`, and a `file` whose `media_type` is
 *   `video_file` or `video_message`, or which has no `media_type` and an image or video `mime_type`
 *   (a photo or video sent as a file, which is the original). Stickers, voice messages, audio files
 *   and other documents are skipped and counted. Animations (`media_type: animation`, Telegram's
 *   GIFs) come in as the short videos they are, as the approved mock has it.
 * - **A file the export left out** has a note in place of its path ("(File not included. Change data
 *   exporting settings to download.)"). It is counted, and nothing fails.
 * - **The date** is the message's: `date_unixtime` when present, with the offset `date` (the exporting
 *   computer's wall time) shows, so an evening photo stays on its day; `date` alone is kept as UTC.
 * - **Only a photo's or video's own caption is kept.** The `text` of the message that sent the file is
 *   its caption; the text of every other message never leaves this module.
 *
 * Field names and shapes vary between Telegram versions; everything is read best-effort.
 */

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

const text = (value: unknown): string | undefined => {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  if (typeof value !== 'string') {
    return;
  }
  return chatText(value.trim(), 1000) || undefined;
};

/**
 * A message's text as one string. Telegram writes it as a string, or as a list of strings and
 * `{ type, text }` pieces (links, bold, mentions); `text_entities` holds the same pieces in newer
 * versions.
 */
export const telegramMessageText = (message: Record<string, unknown>): string | undefined => {
  const join = (value: unknown): string | undefined => {
    if (typeof value === 'string') {
      return value;
    }
    if (!Array.isArray(value)) {
      return;
    }
    return value
      .map((piece) => (typeof piece === 'string' ? piece : (record(piece)?.text ?? '')))
      .filter((piece): piece is string => typeof piece === 'string')
      .join('');
  };
  return chatCaption(join(message.text) || join(message.text_entities));
};

/** The folders of a Telegram export that never hold a photo or video to import, and its thumbnails. */
export const isTelegramSkippedPath = (relativePath: string) =>
  /(?:^|\/)(?:stickers|voice_messages|contacts|profile_pictures|stories|css|js|images)\//iu.test(relativePath) ||
  /_thumb\.[A-Za-z0-9]+$/iu.test(relativePath);

/** The folders a Telegram export keeps its photos and videos in, for an export whose `result.json` is missing. */
export const isTelegramMediaPath = (relativePath: string) =>
  /(?:^|\/)(?:photos|video_files|round_video_messages)\/[^/]+$/iu.test(relativePath) &&
  !isTelegramSkippedPath(relativePath);

/** The export's own folder for a file kept in one of its media folders: `Export/photos/a.jpg` is in `Export`. */
export const telegramExportFolder = (folder: string) =>
  folder.replace(/(?:^|\/)(?:photos|video_files|round_video_messages|files)$/iu, '');

/** A message's time: `date_unixtime` at the offset `date` shows, or `date` read as UTC wall time. */
export function parseTelegramDate(message: Record<string, unknown>): string | undefined {
  const wall = wallTime(message);
  const unix = text(message.date_unixtime);
  if (unix && /^\d{1,11}$/u.test(unix)) {
    const date = new Date(Number(unix) * 1000);
    if (!Number.isNaN(date.getTime())) {
      // Offsets are whole quarter hours, at most 14 hours; `date` may leave the seconds out.
      const offset = wall ? Math.round((wall.getTime() - date.getTime()) / 900_000) * 15 : 0;
      const stated = wall && Math.abs(wall.getTime() - date.getTime() - offset * 60_000) < 60_000;
      return stated && Math.abs(offset) <= 14 * 60
        ? DateTime.fromJSDate(date, { zone: FixedOffsetZone.instance(offset) }).toISO()!
        : date.toISOString();
    }
  }
  return wall?.toISOString();
}

/** `date`, the exporting computer's wall time, read as if it were UTC. */
function wallTime(message: Record<string, unknown>): Date | undefined {
  const match = text(message.date)?.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/u);
  if (!match) {
    return;
  }
  const [year, month, day, hour, minute, second] = match.slice(1).map((part) => (part ? Number(part) : 0));
  if (year < 1990 || month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return;
  }
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  return date.getUTCMonth() === month - 1 ? date : undefined;
}

/** What a message's `file` is, by its `media_type` and then its `mime_type`. */
export const telegramFileKind = (message: Record<string, unknown>): ChatMediaKind => {
  const mediaType = text(message.media_type)?.toLowerCase();
  const mime = text(message.mime_type)?.toLowerCase() ?? '';
  switch (mediaType) {
    case 'video_file':
    case 'video_message': {
      return 'video';
    }
    case 'animation': {
      // Telegram's GIFs: a short clip without sound, or a real `.gif`.
      return mime === 'image/gif' ? 'photo' : 'video';
    }
    case 'sticker': {
      return 'sticker';
    }
    case 'voice_message': {
      return 'voice';
    }
    case 'audio_file': {
      return 'audio';
    }
    case undefined: {
      // Sent "as a file": Telegram kept the original, and gives it no media type.
      if (mime.startsWith('image/')) {
        return mime === 'image/webp' ? 'sticker' : 'photo';
      }
      return mime.startsWith('video/') ? 'video' : 'document';
    }
    default: {
      return 'other';
    }
  }
};

/**
 * A path inside the export, as Telegram wrote it, or undefined when the file was not exported (a
 * note in brackets stands in its place) or the value is not a path that stays inside the export.
 */
const exportedPath = (value: unknown): string | undefined => {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw || /^\(.*\)$/su.test(raw) || raw.includes('\\') || raw.startsWith('/') || /^[a-z]:/iu.test(raw)) {
    return;
  }
  const segments = raw.split('/').filter((part) => part !== '' && part !== '.');
  return segments.length === 0 || segments.includes('..') ? undefined : chatKey(segments.join('/'));
};

const readChat = (value: unknown, skipped: ChatSkipped): ChatManifest | undefined => {
  const chat = record(value);
  if (!chat || !Array.isArray(chat.messages)) {
    return;
  }
  const media: ChatManifest['media'] = {};
  const add = (filePath: string, message: Record<string, unknown>) => {
    if (Object.hasOwn(media, filePath)) {
      return;
    }
    const takenAt = parseTelegramDate(message);
    const sender = text(message.from) ?? text(message.actor);
    const caption = telegramMessageText(message);
    media[filePath] = { ...(takenAt && { takenAt }), ...(sender && { sender }), ...(caption && { caption }) };
  };
  for (const entry of chat.messages) {
    const message = record(entry);
    if (!message) {
      continue;
    }
    if (message.photo !== undefined && message.photo !== null) {
      const filePath = exportedPath(message.photo);
      if (filePath) {
        add(filePath, message);
      } else {
        skipped.notIncluded++;
      }
    }
    if (message.file !== undefined && message.file !== null) {
      const kind = telegramFileKind(message);
      if (kind !== 'photo' && kind !== 'video') {
        countSkipped(skipped, kind);
        continue;
      }
      const filePath = exportedPath(message.file);
      if (filePath) {
        add(filePath, message);
      } else {
        skipped.notIncluded++;
      }
    }
  }
  const name = text(chat.name);
  return { ...(name && { name }), media };
};

/**
 * `result.json` of one exported chat, or of a whole-account export (`chats.list`, `left_chats.list`);
 * undefined for JSON that is neither.
 */
export function parseTelegramExport(value: unknown): { chats: ChatManifest[]; skipped: ChatSkipped } | undefined {
  const root = record(value);
  if (!root) {
    return;
  }
  const skipped = emptyChatSkipped();
  const chats: ChatManifest[] = [];
  const single = readChat(root, skipped);
  if (single) {
    chats.push(single);
  }
  for (const key of ['chats', 'left_chats']) {
    const listed = record(root[key])?.list;
    for (const entry of Array.isArray(listed) ? listed : []) {
      const chat = readChat(entry, skipped);
      if (chat) {
        chats.push(chat);
      }
    }
  }
  return chats.length > 0 ? { chats, skipped } : undefined;
}
