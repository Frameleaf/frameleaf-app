import {
  ChatMedia,
  ChatMediaKind,
  ChatSkipped,
  chatCaption,
  chatKey,
  countSkipped,
  emptyChatSkipped,
} from 'src/import-connectors/chat-export.js';

/**
 * WhatsApp "Export chat" archives (FL-1048), kept free of the database and the filesystem.
 *
 * The archive holds the chat as text (`_chat.txt` on iPhone, `WhatsApp Chat with <name>.txt` on
 * Android) beside the files that were sent. A line starts a message with its time and sender; an
 * attachment is named in the message (`<attached: IMG-20240131-WA0001.jpg>` on iPhone,
 * `IMG-20240131-WA0001.jpg (file attached)` on Android). WhatsApp strips a photo's own date, so the
 * message's time is the date a photo gets, when the file carries none.
 *
 * - **Dates are locale-dependent.** `01/02/2024` is January 2 or February 1 depending on the phone
 *   that exported. The order is decided once for the whole file, never per line: a value above 12
 *   settles it; failing that, the dates in the attachments' own names (`IMG-YYYYMMDD-…`) do; failing
 *   that, day first, which most of the world writes.
 * - **Times have no zone.** They are the exporting phone's wall time and are kept as that time in UTC.
 * - **Only photos and videos are imported.** A GIF (`GIF-`) is a short video. Voice notes (`PTT-`),
 *   audio (`AUD-`), stickers (`STK-`, `.webp`) and documents (`DOC-`, any other file) are skipped and counted.
 * - **Only a photo's or video's own caption is kept.** The text sent with an attachment (after it on
 *   the same message) is its caption; the text of every other message never leaves this module.
 */

const IMAGE_EXTENSIONS = new Set([
  'jpg',
  'jpeg',
  'png',
  'heic',
  'heif',
  'bmp',
  'tif',
  'tiff',
  'avif',
  'jxl',
  'dng',
  'gif',
]);
const VIDEO_EXTENSIONS = new Set(['mp4', 'mov', '3gp', '3gpp', 'm4v', 'mkv', 'avi', 'webm', 'mpg', 'mpeg']);
const AUDIO_EXTENSIONS = new Set(['opus', 'ogg', 'oga', 'mp3', 'm4a', 'aac', 'amr', 'wav', 'flac', 'wma']);

/** The chat's text file: `_chat.txt`, or a `.txt` WhatsApp named after the chat. */
export const isWhatsAppChatFile = (fileName: string) => /^(?:_chat|.*whatsapp.*)\.txt$/iu.test(chatKey(fileName));

/** The chat's name from `WhatsApp Chat with <name>.txt`, in the languages WhatsApp writes it; none for `_chat.txt`. */
export const whatsappChatName = (fileName: string): string | undefined => {
  const base = chatKey(fileName).replace(/\.txt$/iu, '');
  const named = base.match(/whatsapp.*?\s(?:with|mit|con|avec|com|met|med|z)\s+(.+)$/iu)?.[1];
  return named?.trim() || undefined;
};

/** What an attachment is, by the name WhatsApp gave it and then by its extension. */
export const whatsappMediaKind = (fileName: string): ChatMediaKind => {
  const name = chatKey(fileName).toUpperCase();
  const extension = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '';
  if (name.startsWith('PTT-') || /-PTT-/u.test(name)) {
    return 'voice';
  }
  if (name.startsWith('AUD-') || /-AUDIO-/u.test(name)) {
    // An iPhone export names a voice note AUDIO too; it is the one recorded as Opus.
    return extension === 'opus' ? 'voice' : 'audio';
  }
  if (name.startsWith('STK-') || /-STICKER-/u.test(name) || extension === 'webp') {
    return 'sticker';
  }
  if (name.startsWith('DOC-')) {
    return 'document';
  }
  if (IMAGE_EXTENSIONS.has(extension)) {
    return 'photo';
  }
  if (VIDEO_EXTENSIONS.has(extension)) {
    return 'video';
  }
  if (AUDIO_EXTENSIONS.has(extension)) {
    return extension === 'opus' ? 'voice' : 'audio';
  }
  return 'document';
};

const instant = (year: number, month: number, day: number, hour = 12, minute = 0, second = 0) => {
  if (year < 1990 || month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return;
  }
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  return date.getUTCMonth() === month - 1 ? date : undefined;
};

/** The year, month and day in a WhatsApp file name: `IMG-20240131-WA0001.jpg`, `00000012-PHOTO-2024-01-31-21-05-12.jpg`. */
const fileNameDay = (fileName: string) => {
  const name = chatKey(fileName);
  const android = name.match(/^[A-Z]{3}-(\d{4})(\d{2})(\d{2})-WA\d+/iu);
  if (android) {
    return { parts: android.slice(1, 4).map(Number), time: undefined };
  }
  const iphone = name.match(/-[A-Z]+-(\d{4})-(\d{2})-(\d{2})-(\d{2})-(\d{2})-(\d{2})(?:\.|$)/iu);
  if (iphone) {
    return { parts: iphone.slice(1, 4).map(Number), time: iphone.slice(4, 7).map(Number) };
  }
};

/**
 * The date a WhatsApp file's own name records: the day (at noon, so it stays that day wherever it is
 * read) for `IMG-YYYYMMDD-WAnnnn`, the full time for an iPhone export's `…-PHOTO-YYYY-MM-DD-HH-MM-SS`.
 */
export const whatsappFileNameDate = (fileName: string): string | undefined => {
  const named = fileNameDay(fileName);
  if (!named) {
    return;
  }
  const [year, month, day] = named.parts;
  const [hour, minute, second] = named.time ?? [12, 0, 0];
  return instant(year, month, day, hour, minute, second)?.toISOString();
};

const DATE = String.raw`(\d{1,4})[./-]\s?(\d{1,2})[./-]\s?(\d{1,4})\.?`;
const TIME = String.raw`(\d{1,2})[:.](\d{2})(?:[:.](\d{2}))?(?:\s?([AaPp])\.?\s?[Mm]\.?)?`;
/** `[2024-01-31, 9:05:12 PM] Name: …` (iPhone) and `31.01.24, 21:05 - Name: …` (Android). */
const BRACKET_LINE = new RegExp(String.raw`^\[${DATE},?\s+${TIME}\]\s?(.*)$`, 'u');
const DASH_LINE = new RegExp(String.raw`^${DATE},?\s+${TIME}\s+[-–]\s(.*)$`, 'u');

type Stamp = { a: number; b: number; c: number; yearFirst: boolean; hour: number; minute: number; second: number };
type Message = { stamp: Stamp; head: string; text: string };

/** One line without the marks and narrow spaces WhatsApp adds around names, times and attachments. */
const clean = (line: string) => chatKey(line).replaceAll(/[\u{A0}\u{202F}]/gu, ' ');

const parseHeader = (line: string): { stamp: Stamp; rest: string } | undefined => {
  const match = BRACKET_LINE.exec(line) ?? DASH_LINE.exec(line);
  if (!match) {
    return;
  }
  const [first, second, third, hours, minutes, seconds, meridiem, rest] = match.slice(1);
  let hour = Number(hours);
  if (meridiem) {
    hour = (hour % 12) + (meridiem.toLowerCase() === 'p' ? 12 : 0);
  }
  return {
    stamp: {
      a: Number(first),
      b: Number(second),
      c: Number(third),
      yearFirst: first.length === 4,
      hour,
      minute: Number(minutes),
      second: seconds ? Number(seconds) : 0,
    },
    rest: rest ?? '',
  };
};

/** The names of the files a message attaches, on either phone and in any language WhatsApp writes the note in. */
const attachmentsOf = (message: Message): string[] => {
  // iPhone: <attached: 00000012-PHOTO-2024-01-31-21-05-12.jpg>
  const names = Array.from(message.text.matchAll(/<[^<>:\n]{1,40}:\s([^<>\n]+\.[A-Za-z0-9]{2,5})>/gu), (match) =>
    match[1].trim(),
  );
  if (names.length === 0) {
    // Android: IMG-20240131-WA0001.jpg (file attached), alone on the message's first line
    const attached = message.head.match(/(?:^|:\s)([^:\n]+\.[A-Za-z0-9]{2,5})\s\([^()\n]+\)$/u);
    if (attached) {
      names.push(attached[1].trim());
    }
  }
  return names;
};

/**
 * The text sent with a message's one attachment: the message without its sender and the attachment's
 * note. A message naming several files has no caption, as it is not clear which file it belongs to.
 */
const captionOf = (message: Message, sender: string | undefined, attachments: string[]): string | undefined => {
  if (attachments.length !== 1 || !sender) {
    return;
  }
  const prefix = `${sender}: `;
  if (!message.text.startsWith(prefix)) {
    return;
  }
  const [first, ...rest] = message.text
    .slice(prefix.length)
    // iPhone: <attached: 00000012-PHOTO-2024-01-31-21-05-12.jpg>, anywhere in the message
    .replaceAll(/<[^<>:\n]{1,40}:\s[^<>\n]+\.[A-Za-z0-9]{2,5}>/gu, '')
    .split('\n');
  // Android: IMG-20240131-WA0001.jpg (file attached), the whole of the first line
  // Trimmed before it is tested: a run of spaces the pattern could also match is slow to rule out.
  const line = first.trim();
  const head = line === attachments[0] || /^[^:\n]+\.[A-Za-z0-9]{2,5}\s\([^()\n]+\)$/u.test(line) ? '' : first;
  return chatCaption([head, ...rest].join('\n'));
};

/** "<Media omitted>" and iPhone's "image omitted": the chat was exported without its media. */
const omittedKind = (message: Message): ChatMediaKind | 'media' | undefined => {
  const body = message.head.replace(/^.*?:\s/u, '').trim();
  if (/^<[^<>:]+>$/u.test(body)) {
    return 'media';
  }
  const kind = body.match(/^(image|video|gif|sticker|audio|document)\somitted$/iu)?.[1]?.toLowerCase();
  switch (kind) {
    case 'image':
    case 'video':
    case 'gif': {
      return 'media';
    }
    case 'sticker': {
      return 'sticker';
    }
    case 'audio': {
      return 'voice';
    }
    case 'document': {
      return 'document';
    }
    case undefined: {
      return;
    }
  }
};

/**
 * Who sent each message. A line reads `Name: text`, and a name can itself hold a colon ("Mum: Home"),
 * so the first colon is not always the end of the name. Decided from the whole file: when every
 * message that starts `Mum: ` goes on `Mum: Home: `, and each such longer name appears more than once,
 * the longer name is the sender.
 */
const stripAngleBracketTokens = (text: string): string => {
  const output: string[] = [];
  const openPositions: number[] = [];
  for (let index = 0; index < text.length; index++) {
    const ch = text[index];
    if (ch === '<') {
      openPositions.push(output.length);
      output.push(ch);
    } else if (ch === '>' && openPositions.length > 0) {
      output.length = openPositions.pop()!;
    } else {
      output.push(ch);
    }
  }
  return output.join('');
};

const sendersOf = (messages: Message[]): Array<string | undefined> => {
  const split = messages.map((message) => {
    // `<attached: file>` holds a colon of its own, which is never part of a name.
    const head = stripAngleBracketTokens(message.head);
    const first = head.indexOf(': ');
    if (first === -1) {
      return;
    }
    const second = head.indexOf(': ', first + 2);
    return { short: head.slice(0, first), long: second === -1 ? undefined : head.slice(0, second) };
  });
  const groups = new Map<string, { total: number; long: Map<string, number>; withLong: number }>();
  for (const names of split) {
    if (!names) {
      continue;
    }
    const group = groups.get(names.short) ?? { total: 0, long: new Map<string, number>(), withLong: 0 };
    group.total++;
    if (names.long) {
      group.withLong++;
      group.long.set(names.long, (group.long.get(names.long) ?? 0) + 1);
    }
    groups.set(names.short, group);
  }
  return split.map((names) => {
    if (!names) {
      return;
    }
    const group = groups.get(names.short)!;
    const longer = group.withLong === group.total && group.long.values().every((count) => count > 1);
    return (longer && names.long ? names.long : names.short).trim() || undefined;
  });
};

/** Whether the file's dates are written day first, decided from every line and attachment in it. */
const isDayFirst = (messages: Message[], attachments: string[][]): boolean => {
  let dayFirst = 0;
  let monthFirst = 0;
  for (const { stamp } of messages) {
    if (stamp.yearFirst) {
      continue;
    }
    if (stamp.a > 12 && stamp.b <= 12) {
      dayFirst++;
    } else if (stamp.b > 12 && stamp.a <= 12) {
      monthFirst++;
    }
  }
  if (dayFirst === 0 && monthFirst === 0) {
    // No line settles it: ask the attachments' own names, which always say year, month, day.
    for (const [index, { stamp }] of messages.entries()) {
      if (stamp.yearFirst || stamp.a === stamp.b) {
        continue;
      }
      for (const name of attachments[index]) {
        const named = fileNameDay(name);
        if (!named) {
          continue;
        }
        const [, month, day] = named.parts;
        if (stamp.a === day && stamp.b === month) {
          dayFirst++;
        } else if (stamp.a === month && stamp.b === day) {
          monthFirst++;
        }
      }
    }
  }
  return monthFirst <= dayFirst;
};

const stampTime = (stamp: Stamp, dayFirst: boolean): string | undefined => {
  const twoDigitYear = (year: number) => (year < 100 ? 2000 + year : year);
  const [year, month, day] = stamp.yearFirst
    ? [stamp.a, stamp.b, stamp.c]
    : dayFirst
      ? [twoDigitYear(stamp.c), stamp.b, stamp.a]
      : [twoDigitYear(stamp.c), stamp.a, stamp.b];
  return instant(year, month, day, stamp.hour, stamp.minute, stamp.second)?.toISOString();
};

export type WhatsAppChat = {
  /** The photos and videos the chat names, by file name, with when each was sent and by whom. */
  media: Record<string, ChatMedia>;
  skipped: ChatSkipped;
  /** How the file writes its dates: `ymd`, `dmy` or `mdy`. */
  dateOrder: 'ymd' | 'dmy' | 'mdy';
  messages: number;
};

/**
 * Read a chat's text. Lines that do not start a message belong to the message before them (a
 * message can run over several lines). The first message naming a file is the one that dates it.
 */
export function parseWhatsAppChat(text: string): WhatsAppChat {
  const messages: Message[] = [];
  for (const raw of text.split(/\r?\n/u)) {
    const line = clean(raw);
    const header = parseHeader(line);
    if (header) {
      messages.push({ stamp: header.stamp, head: header.rest, text: header.rest });
    } else if (messages.length > 0) {
      messages.at(-1)!.text += `\n${line}`;
    }
  }

  const attachments = messages.map((message) => attachmentsOf(message));
  const senders = sendersOf(messages);
  const dayFirst = isDayFirst(messages, attachments);
  const skipped = emptyChatSkipped();
  const media: Record<string, ChatMedia> = {};
  for (const [index, message] of messages.entries()) {
    if (attachments[index].length === 0) {
      const omitted = omittedKind(message);
      if (omitted === 'media') {
        skipped.notIncluded++;
      } else if (omitted && omitted !== 'photo' && omitted !== 'video') {
        countSkipped(skipped, omitted);
      }
      continue;
    }
    const caption = captionOf(message, senders[index], attachments[index]);
    for (const name of attachments[index]) {
      const kind = whatsappMediaKind(name);
      if (kind !== 'photo' && kind !== 'video') {
        countSkipped(skipped, kind);
        continue;
      }
      if (Object.hasOwn(media, name)) {
        continue;
      }
      const takenAt = stampTime(message.stamp, dayFirst) ?? whatsappFileNameDate(name);
      const sender = senders[index];
      media[name] = { ...(takenAt && { takenAt }), ...(sender && { sender }), ...(caption && { caption }) };
    }
  }

  const yearFirst = messages.some(({ stamp }) => stamp.yearFirst);
  return { media, skipped, dateOrder: yearFirst ? 'ymd' : dayFirst ? 'dmy' : 'mdy', messages: messages.length };
}
