import path from 'node:path';
import type { TakeoutMetadata } from 'src/utils/takeout.js';

/**
 * What WhatsApp and Telegram chat exports have in common (FL-1048), kept free of the database and
 * the filesystem: what the scan keeps of a chat's own list of messages, and how the photos and videos
 * staged from an export are joined to it.
 *
 * Only photos and videos are imported. Of the message that sent one, its time, its sender's name and
 * its caption (the text sent with that photo or video) are kept: the caption becomes the photo's
 * description, and the sender's name is written there only when the owner asks. The text of any other
 * message is never read into the library. Everything else a chat holds (voice notes, stickers,
 * documents, audio) is skipped and counted.
 */

export type ChatFormat = 'whatsapp' | 'telegram';

/** What an export held that the import leaves out, as counts for the import's report. */
export type ChatSkipped = {
  stickers: number;
  voiceNotes: number;
  audio: number;
  documents: number;
  other: number;
  /** Photos and videos the chat mentions that the export does not contain. */
  notIncluded: number;
};

export const emptyChatSkipped = (): ChatSkipped => ({
  stickers: 0,
  voiceNotes: 0,
  audio: 0,
  documents: 0,
  other: 0,
  notIncluded: 0,
});

/** What an attachment is, as far as the import cares. */
export type ChatMediaKind = 'photo' | 'video' | 'sticker' | 'voice' | 'audio' | 'document' | 'other';

/** Count one attachment the import leaves out. */
export const countSkipped = (skipped: ChatSkipped, kind: Exclude<ChatMediaKind, 'photo' | 'video'>) => {
  const field = {
    sticker: 'stickers',
    voice: 'voiceNotes',
    audio: 'audio',
    document: 'documents',
    other: 'other',
  } as const;
  skipped[field[kind]]++;
};

/** What a chat says about one photo or video: when it was sent, by whom, and the text sent with it. */
export type ChatMedia = { takenAt?: string; sender?: string; caption?: string };

/** Text as the database can hold it: at most `max` long, without NUL or half an emoji (where one was cut). */
export const chatText = (value: string, max: number) =>
  value
    .replaceAll('\0', '')
    .slice(0, max)
    .toWellFormed()
    .replace(/\u{FFFD}$/u, '');

/** The longest caption kept as a description. */
export const CHAT_CAPTION_MAX_LENGTH = 2000;

/** A caption as it is kept: trimmed, at most `CHAT_CAPTION_MAX_LENGTH` long; undefined when empty. */
export const chatCaption = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed ? chatText(trimmed, CHAT_CAPTION_MAX_LENGTH).trim() || undefined : undefined;
};

/** One chat: its name when the export gives one, and its photos and videos by their path beside the chat's file. */
export type ChatManifest = { name?: string; media: Record<string, ChatMedia> };

/** What the scan keeps for a staged chat file (`_chat.txt`, `result.json`). */
export type ChatStaged = TakeoutMetadata & {
  chat: { format: ChatFormat; chats: ChatManifest[]; skipped: ChatSkipped };
};

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

/** Paths and names compare in one Unicode form, without the direction marks chat apps add. */
export const chatKey = (value: string) =>
  value
    .toWellFormed()
    .normalize('NFC')
    .replaceAll('\0', '')
    .replaceAll(/[\u{200E}\u{200F}\u{202A}-\u{202E}\u{FEFF}]/gu, '');

export type ChatJoinFile = {
  id: string;
  sourceId: string;
  /** The entry in its source; `Anna.zip!/_chat.txt` for one of an archive inside a server folder. */
  entryName: string;
  name: string;
  relativePath: string;
  folder: string;
  kind: 'image' | 'video' | 'sidecar';
  metadata: TakeoutMetadata | null;
};

export type ChatJoinedItem = {
  fileId: string;
  name: string;
  /** The chat it was sent in; the album it joins. */
  chat: string;
  metadata: TakeoutMetadata;
  /** The chat file that names it, when one does. */
  sidecarId: string | null;
  /** No message names this file, so it has no time or sender from the chat. */
  missing: boolean;
};

export type ChatJoinOptions = {
  /** Each source's display name (an uploaded ZIP's file name, a server folder's name). */
  sourceNames: Map<string, string>;
  /** The import's own name, for a chat nothing else names. */
  fallbackName: string;
  /** The time a file's own name records, for a file no message names. */
  fileNameDate: (name: string) => string | undefined;
  /**
   * Whether a staged file that no message names is still a photo or video of the chat. `covered` is
   * true when a chat file was found for the folder it is in.
   */
  importsUnlisted: (file: ChatJoinFile, covered: boolean) => boolean;
  /** The folder that names the chat of a file no chat file covers; the file's own folder unless given. */
  chatFolder?: (file: ChatJoinFile) => string;
};

/** A chat's name from the archive or folder it came in: `WhatsApp Chat - Anna.zip` is "Anna". */
export const chatNameFromSource = (name: string): string | undefined => {
  const base = name.replace(/\.(?:zip|tgz|tar\.gz)$/iu, '').trim();
  const titled = base.match(/^WhatsApp Chat\s*(?:-|–|with)\s*(.+)$/iu)?.[1]?.trim();
  return titled || base || undefined;
};

/** The archive inside a server folder that holds a file, by its path there; '' for any other file. */
const archiveOf = (file: ChatJoinFile) => /^(.+?\.(?:zip|tgz|tar\.gz))!\//iu.exec(file.entryName)?.[1] ?? '';

/** What a chat file can speak for: one upload, one server folder, or one archive inside a folder. */
const containerOf = (file: ChatJoinFile) => `${file.sourceId}\n${archiveOf(file)}`;

/**
 * Join the photos and videos staged for an import to the chats that sent them. `files` is everything
 * staged, in any order. A chat file speaks for the files beside and below it in the same source; of
 * several, the nearest one. A photo two chats both hold is returned once for each: the importer
 * brings the same bytes in once and adds it to each chat's album.
 *
 * `unused` lists staged media that is not imported (a video's thumbnail, a sticker), so its staged
 * copy can be removed.
 */
export function joinChatExport(
  files: ChatJoinFile[],
  options: ChatJoinOptions,
): { items: ChatJoinedItem[]; unused: string[] } {
  const media = new Map<string, ChatJoinFile>();
  const manifests: Array<{ file: ChatJoinFile; staged: ChatStaged['chat'] }> = [];
  for (const file of files) {
    if (file.kind === 'sidecar') {
      const staged = record(record(file.metadata)?.chat);
      if (staged && Array.isArray(staged.chats)) {
        manifests.push({ file, staged: staged as unknown as ChatStaged['chat'] });
      }
    } else {
      media.set(`${containerOf(file)}\n${chatKey(file.relativePath)}`, file);
    }
  }
  // Deepest chat files first, so a chat inside a folder of chats claims its own files.
  manifests.sort((a, b) => b.file.folder.length - a.file.folder.length || a.file.id.localeCompare(b.file.id));

  const sourceChat = (file: ChatJoinFile, folder: string) =>
    (folder && path.posix.basename(folder)) ||
    chatNameFromSource(path.posix.basename(archiveOf(file)) || (options.sourceNames.get(file.sourceId) ?? '')) ||
    options.fallbackName;
  const chatName = (manifest: ChatManifest, file: ChatJoinFile) =>
    chatText(manifest.name?.trim() || sourceChat(file, file.folder), 255);

  const items: ChatJoinedItem[] = [];
  const claimed = new Set<string>();
  for (const { file: manifest, staged } of manifests) {
    for (const chat of staged.chats) {
      const name = chatName(chat, manifest);
      for (const [key, details] of Object.entries(record(chat.media) ?? {})) {
        const relative = chatKey(manifest.folder ? `${manifest.folder}/${key}` : key);
        const file = media.get(`${containerOf(manifest)}\n${relative}`);
        if (!file || claimed.has(file.id)) {
          continue;
        }
        claimed.add(file.id);
        const { takenAt, sender, caption } = record(details) ?? {};
        items.push({
          fileId: file.id,
          name: file.name,
          chat: name,
          metadata: {
            title: file.name,
            ...(typeof caption === 'string' && caption !== '' && { description: caption }),
            ...(typeof takenAt === 'string' && { takenAt }),
            ...(typeof sender === 'string' && sender !== '' && { sender: chatText(sender, 255) }),
          },
          sidecarId: manifest.id,
          missing: false,
        });
      }
    }
  }

  const unused: string[] = [];
  for (const file of media.values()) {
    if (claimed.has(file.id)) {
      continue;
    }
    const covering = manifests.find(
      ({ file: manifest }) =>
        containerOf(manifest) === containerOf(file) &&
        (manifest.folder === '' || file.folder === manifest.folder || file.folder.startsWith(`${manifest.folder}/`)),
    );
    if (!options.importsUnlisted(file, !!covering)) {
      unused.push(file.id);
      continue;
    }
    const named = covering?.staged.chats.length === 1 ? covering.staged.chats[0] : undefined;
    const takenAt = options.fileNameDate(file.name);
    items.push({
      fileId: file.id,
      name: file.name,
      chat:
        named && covering
          ? chatName(named, covering.file)
          : chatText(
              sourceChat(file, covering ? covering.file.folder : (options.chatFolder?.(file) ?? file.folder)),
              255,
            ),
      metadata: { title: file.name, ...(takenAt && { takenAt }) },
      sidecarId: null,
      missing: true,
    });
  }
  return { items, unused };
}
