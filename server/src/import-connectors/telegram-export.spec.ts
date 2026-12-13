import {
  isTelegramMediaPath,
  isTelegramSkippedPath,
  parseTelegramDate,
  parseTelegramExport,
  telegramExportFolder,
  telegramFileKind,
  telegramMessageText,
} from 'src/import-connectors/telegram-export.js';

/**
 * FL-1048: every export here is made up for the test. No real export, names or messages.
 */

const NOT_INCLUDED = '(File not included. Change data exporting settings to download.)';

const message = (overrides: Record<string, unknown> = {}) => ({
  id: 1,
  type: 'message',
  date: '2024-01-31T21:05:12',
  date_unixtime: '1706735112',
  from: 'Anna',
  from_id: 'user1',
  text: '',
  ...overrides,
});

describe('Telegram Desktop export', () => {
  describe('dates', () => {
    it('prefers the unix time, at the offset the wall time shows', () => {
      const at = (date: string) => parseTelegramDate({ date, date_unixtime: '1706735112' });
      expect(at('2024-01-31T23:05:12')).toBe('2024-01-31T23:05:12.000+02:00');
      expect(at('2024-01-31T14:05:12')).toBe('2024-01-31T14:05:12.000-07:00');
      expect(at('2024-02-01T02:50')).toBe('2024-02-01T02:50:12.000+05:45');
      // Two times that cannot be one moment: the unix time alone.
      expect(at('2024-01-25T21:05:12')).toBe('2024-01-31T21:05:12.000Z');
      expect(at('2024-01-31T21:12:12')).toBe('2024-01-31T21:05:12.000Z');
      expect(parseTelegramDate({ date_unixtime: 1_706_735_112 })).toBe('2024-01-31T21:05:12.000Z');
    });

    it('reads the wall time as UTC when there is no unix time', () => {
      expect(parseTelegramDate({ date: '2024-01-31T21:05:12' })).toBe('2024-01-31T21:05:12.000Z');
      expect(parseTelegramDate({ date: '2024-01-31 21:05' })).toBe('2024-01-31T21:05:00.000Z');
    });

    it('has no date for anything else', () => {
      expect(parseTelegramDate({})).toBeUndefined();
      expect(parseTelegramDate({ date: 'yesterday', date_unixtime: 'soon' })).toBeUndefined();
      expect(parseTelegramDate({ date: '2024-02-31T10:00:00' })).toBeUndefined();
      expect(parseTelegramDate({ date: { year: 2024 } })).toBeUndefined();
    });
  });

  describe('what a file is', () => {
    it.each([
      [{ media_type: 'video_file', mime_type: 'video/mp4' }, 'video'],
      [{ media_type: 'video_message', mime_type: 'video/mp4' }, 'video'],
      [{ media_type: 'animation', mime_type: 'video/mp4' }, 'video'],
      [{ media_type: 'sticker', mime_type: 'image/webp' }, 'sticker'],
      [{ media_type: 'voice_message', mime_type: 'audio/ogg' }, 'voice'],
      [{ media_type: 'audio_file', mime_type: 'audio/mpeg' }, 'audio'],
      [{ mime_type: 'image/jpeg' }, 'photo'],
      [{ mime_type: 'IMAGE/HEIC' }, 'photo'],
      [{ mime_type: 'video/quicktime' }, 'video'],
      [{ mime_type: 'image/gif' }, 'photo'],
      [{ mime_type: 'image/webp' }, 'sticker'],
      [{ mime_type: 'application/pdf' }, 'document'],
      [{}, 'document'],
      [{ media_type: 'something_new', mime_type: 'video/mp4' }, 'other'],
    ])('%j is a %s', (fields, kind) => {
      expect(telegramFileKind(fields)).toBe(kind);
    });
  });

  describe('paths', () => {
    it('knows the folders that never hold a photo or video to import, and thumbnails', () => {
      expect(isTelegramSkippedPath('stickers/sticker.webp')).toBe(true);
      expect(isTelegramSkippedPath('Export/voice_messages/audio_1.ogg')).toBe(true);
      expect(isTelegramSkippedPath('video_files/clip.mp4_thumb.jpg')).toBe(true);
      expect(isTelegramSkippedPath('photos/photo_1@31-01-2024_21-05-12_thumb.jpg')).toBe(true);
      expect(isTelegramSkippedPath('photos/photo_1@31-01-2024_21-05-12.jpg')).toBe(false);
      expect(isTelegramSkippedPath('files/holiday.heic')).toBe(false);
    });

    it('knows the media folders, for an export without its result.json', () => {
      expect(isTelegramMediaPath('photos/photo_1.jpg')).toBe(true);
      expect(isTelegramMediaPath('ChatExport_2024-01-31/video_files/clip.mp4')).toBe(true);
      expect(isTelegramMediaPath('round_video_messages/round.mp4')).toBe(true);
      expect(isTelegramMediaPath('files/holiday.heic')).toBe(false);
      expect(isTelegramMediaPath('video_files/clip.mp4_thumb.jpg')).toBe(false);
      expect(isTelegramMediaPath('holiday.jpg')).toBe(false);
    });

    it('finds the export’s own folder from a media folder', () => {
      expect(telegramExportFolder('ChatExport_2024-01-31/photos')).toBe('ChatExport_2024-01-31');
      expect(telegramExportFolder('photos')).toBe('');
      expect(telegramExportFolder('Family')).toBe('Family');
    });
  });

  describe('one chat', () => {
    it('keeps each photo and video with when it was sent and by whom', () => {
      const parsed = parseTelegramExport({
        name: 'Family: 2024 ✈️',
        type: 'private_group',
        id: 42,
        messages: [
          message({ photo: 'photos/photo_1@31-01-2024_21-05-12.jpg', width: 1280, height: 960 }),
          message({
            id: 2,
            from: 'Ben: work',
            date: '2024-02-01T08:00:00',
            date_unixtime: undefined,
            file: 'video_files/clip.mp4',
            thumbnail: 'video_files/clip.mp4_thumb.jpg',
            media_type: 'video_file',
            mime_type: 'video/mp4',
          }),
          message({ id: 3, from: 'Ben: work', file: 'files/original.heic', mime_type: 'image/heic' }),
          message({ id: 4 }),
        ],
      });

      expect(parsed).toEqual({
        chats: [
          {
            name: 'Family: 2024 ✈️',
            media: {
              'photos/photo_1@31-01-2024_21-05-12.jpg': { takenAt: '2024-01-31T21:05:12.000Z', sender: 'Anna' },
              'video_files/clip.mp4': { takenAt: '2024-02-01T08:00:00.000Z', sender: 'Ben: work' },
              'files/original.heic': { takenAt: '2024-01-31T21:05:12.000Z', sender: 'Ben: work' },
            },
          },
        ],
        skipped: { stickers: 0, voiceNotes: 0, audio: 0, documents: 0, other: 0, notIncluded: 0 },
      });
    });

    it('keeps the caption sent with a photo, and never the text of any other message', () => {
      const parsed = parseTelegramExport({
        name: 'Family',
        messages: [
          message({ photo: 'photos/photo_1.jpg', text: '  the pier at dusk  ' }),
          message({ text: 'a private message' }),
          message({
            id: 3,
            photo: 'photos/photo_2.jpg',
            text: ['look ', { type: 'link', text: 'https://example.com' }, { type: 'bold' }],
          }),
          message({
            id: 4,
            photo: 'photos/photo_3.jpg',
            text: '',
            text_entities: [{ type: 'plain', text: 'from entities' }],
          }),
          message({ id: 5, photo: 'photos/photo_4.jpg', text: 'a'.repeat(2500) }),
        ],
      });

      const media = parsed!.chats[0].media;
      expect(media['photos/photo_1.jpg'].caption).toBe('the pier at dusk');
      expect(media['photos/photo_2.jpg'].caption).toBe('look https://example.com');
      expect(media['photos/photo_3.jpg'].caption).toBe('from entities');
      expect(media['photos/photo_4.jpg'].caption).toHaveLength(2000);
      expect(JSON.stringify(parsed)).not.toContain('private');
    });

    it('reads a message’s text as a string, or a list of pieces', () => {
      expect(telegramMessageText({ text: 'hello' })).toBe('hello');
      expect(telegramMessageText({ text: ['a', { text: 'b' }, 3] })).toBe('ab');
      expect(telegramMessageText({ text: ' '.repeat(3) })).toBeUndefined();
      expect(telegramMessageText({})).toBeUndefined();
    });

    it('skips and counts stickers, voice messages, audio and documents', () => {
      const parsed = parseTelegramExport({
        name: 'Family',
        messages: [
          message({ photo: 'photos/photo_1.jpg' }),
          message({ file: 'stickers/sticker.webp', media_type: 'sticker', mime_type: 'image/webp' }),
          message({ file: 'stickers/sticker (1).webp', media_type: 'sticker', mime_type: 'image/webp' }),
          message({ file: 'voice_messages/audio_1.ogg', media_type: 'voice_message', mime_type: 'audio/ogg' }),
          message({ file: 'files/song.mp3', media_type: 'audio_file', mime_type: 'audio/mpeg' }),
          message({ file: 'files/minutes.pdf', mime_type: 'application/pdf' }),
          message({ file: 'files/unknown.bin' }),
          message({ file: 'video_files/funny.mp4', media_type: 'animation', mime_type: 'video/mp4' }),
          message({ file: 'files/thing', media_type: 'something_new' }),
        ],
      });

      expect(Object.keys(parsed!.chats[0].media)).toEqual(['photos/photo_1.jpg', 'video_files/funny.mp4']);
      expect(parsed!.skipped).toEqual({
        stickers: 2,
        voiceNotes: 1,
        audio: 1,
        documents: 2,
        other: 1,
        notIncluded: 0,
      });
    });

    it('counts a photo or video the export left out, and does not fail', () => {
      const parsed = parseTelegramExport({
        name: 'Family',
        messages: [
          message({ photo: NOT_INCLUDED }),
          message({ file: NOT_INCLUDED, media_type: 'video_file', mime_type: 'video/mp4' }),
          // A sticker that was left out is a sticker, not a missing photo.
          message({ file: NOT_INCLUDED, media_type: 'sticker' }),
          message({ photo: 'photos/photo_2.jpg' }),
        ],
      });

      expect(Object.keys(parsed!.chats[0].media)).toEqual(['photos/photo_2.jpg']);
      expect(parsed!.skipped).toMatchObject({ notIncluded: 2, stickers: 1 });
    });

    it('lists a forwarded file once, by the first message that has it', () => {
      const parsed = parseTelegramExport({
        name: 'Family',
        messages: [
          message({ photo: 'photos/photo_1.jpg' }),
          message({
            id: 2,
            from: 'Ben',
            forwarded_from: 'Anna',
            date_unixtime: '1706821512',
            photo: 'photos/photo_1.jpg',
          }),
          message({ id: 3, from: 'Ben', forwarded_from: 'Anna', photo: 'photos/photo_2.jpg' }),
        ],
      });

      expect(parsed!.chats[0].media).toEqual({
        'photos/photo_1.jpg': { takenAt: '2024-01-31T21:05:12.000Z', sender: 'Anna' },
        'photos/photo_2.jpg': { takenAt: '2024-01-31T21:05:12.000Z', sender: 'Ben' },
      });
    });

    it('never reads a path that leaves the export', () => {
      const parsed = parseTelegramExport({
        name: 'Family',
        messages: [
          message({ photo: '../photos/photo_1.jpg' }),
          message({ photo: '/etc/photo.jpg' }),
          message({ photo: String.raw`C:\photos\photo.jpg` }),
          message({ photo: './photos//photo_3.jpg' }),
        ],
      });

      expect(Object.keys(parsed!.chats[0].media)).toEqual(['photos/photo_3.jpg']);
      expect(parsed!.skipped.notIncluded).toBe(3);
    });

    it('reads odd-typed fields without failing', () => {
      const parsed = parseTelegramExport({
        name: 12_345,
        messages: [
          null,
          'text',
          7,
          [],
          { photo: 'photos/photo_1.jpg' },
          { photo: 42, from: { name: 'Anna' } },
          { type: 'service', actor: 'Anna', action: 'edit_group_photo', photo: 'photos/photo_2.jpg', date: 17 },
          { file: ['a'], media_type: 5, mime_type: null },
        ],
      });

      expect(parsed!.chats[0].name).toBe('12345');
      expect(parsed!.chats[0].media).toEqual({
        'photos/photo_1.jpg': {},
        'photos/photo_2.jpg': { sender: 'Anna' },
      });
      // `photo: 42` is not a path; a file of a type this does not know is counted as other.
      expect(parsed!.skipped).toMatchObject({ notIncluded: 1, other: 1 });
    });
  });

  describe('a whole-account export', () => {
    it('reads every chat in the list', () => {
      const parsed = parseTelegramExport({
        about: 'Here is the data you requested.',
        chats: {
          about: 'This page lists all chats.',
          list: [
            { name: 'Family', messages: [message({ photo: 'chats/chat_01/photos/photo_1.jpg' })] },
            {
              name: 'Work',
              messages: [
                message({ photo: 'chats/chat_02/photos/photo_1.jpg', from: 'Ben' }),
                message({ file: NOT_INCLUDED, media_type: 'video_file' }),
              ],
            },
            // A saved-messages chat has no name.
            { type: 'saved_messages', messages: [message({ photo: 'chats/chat_03/photos/photo_1.jpg' })] },
            'not a chat',
          ],
        },
        left_chats: { list: [{ name: 'Old group', messages: [] }] },
      });

      expect(parsed!.chats.map((chat) => chat.name)).toEqual(['Family', 'Work', undefined, 'Old group']);
      expect(parsed!.chats[1].media).toEqual({
        'chats/chat_02/photos/photo_1.jpg': { takenAt: '2024-01-31T21:05:12.000Z', sender: 'Ben' },
      });
      expect(parsed!.skipped.notIncluded).toBe(1);
    });
  });

  it('reads JSON that is not an export as nothing', () => {
    expect(parseTelegramExport(undefined)).toBeUndefined();
    expect(parseTelegramExport([])).toBeUndefined();
    expect(parseTelegramExport('result')).toBeUndefined();
    expect(parseTelegramExport({ name: 'Family' })).toBeUndefined();
    expect(parseTelegramExport({ messages: 'none' })).toBeUndefined();
    expect(parseTelegramExport({ chats: { list: [] } })).toBeUndefined();
  });
});
