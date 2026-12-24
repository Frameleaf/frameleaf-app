import {
  isWhatsAppChatFile,
  parseWhatsAppChat,
  whatsappChatName,
  whatsappFileNameDate,
  whatsappMediaKind,
} from 'src/import-connectors/whatsapp-export.js';

/**
 * FL-1048: every chat here is made up for the test. No real export, names or messages.
 */

const LRM = '\u{200E}';
const NNBSP = '\u{202F}';
const lines = (...rows: string[]) => rows.join('\r\n');

describe('WhatsApp chat export', () => {
  describe('the chat file', () => {
    it('knows the chat file by its name on either phone', () => {
      expect(isWhatsAppChatFile('_chat.txt')).toBe(true);
      expect(isWhatsAppChatFile('WhatsApp Chat with Book Club.txt')).toBe(true);
      expect(isWhatsAppChatFile('WhatsApp-Chat mit Anna.txt')).toBe(true);
      expect(isWhatsAppChatFile('notes.txt')).toBe(false);
      expect(isWhatsAppChatFile('IMG-20240131-WA0001.jpg')).toBe(false);
    });

    it('reads the chat’s name from the file name, and has none for _chat.txt', () => {
      expect(whatsappChatName('WhatsApp Chat with Book Club.txt')).toBe('Book Club');
      expect(whatsappChatName('WhatsApp Chat with Zoë & 家族.txt')).toBe('Zoë & 家族');
      expect(whatsappChatName('WhatsApp-Chat mit Anna.txt')).toBe('Anna');
      expect(whatsappChatName('_chat.txt')).toBeUndefined();
    });
  });

  describe('what an attachment is', () => {
    it.each([
      ['IMG-20240131-WA0001.jpg', 'photo'],
      ['VID-20240131-WA0002.mp4', 'video'],
      ['00000012-PHOTO-2024-01-31-21-05-12.jpg', 'photo'],
      ['00000013-VIDEO-2024-01-31-21-05-12.mp4', 'video'],
      ['holiday.HEIC', 'photo'],
      ['PTT-20240131-WA0003.opus', 'voice'],
      ['00000014-AUDIO-2024-01-31-21-06-00.opus', 'voice'],
      ['AUD-20240131-WA0004.mp3', 'audio'],
      ['song.m4a', 'audio'],
      ['STK-20240131-WA0005.webp', 'sticker'],
      ['00000015-STICKER-2024-01-31-21-07-00.webp', 'sticker'],
      ['DOC-20240131-WA0006.pdf', 'document'],
      ['DOC-20240131-WA0007.jpg', 'document'],
      ['minutes.docx', 'document'],
      ['GIF-20240131-WA0008.mp4', 'video'],
      ['00000016-GIF-2024-01-31-21-08-00.mp4', 'video'],
      ['no-extension', 'document'],
    ])('%s is a %s', (name, kind) => {
      expect(whatsappMediaKind(name)).toBe(kind);
    });
  });

  describe('the date in a file name', () => {
    it('reads the day from an Android name, at noon so it stays that day', () => {
      expect(whatsappFileNameDate('IMG-20240131-WA0001.jpg')).toBe('2024-01-31T12:00:00.000Z');
      expect(whatsappFileNameDate('VID-20231224-WA0042.mp4')).toBe('2023-12-24T12:00:00.000Z');
    });

    it('reads the full time from an iPhone name', () => {
      expect(whatsappFileNameDate('00000012-PHOTO-2024-01-31-21-05-12.jpg')).toBe('2024-01-31T21:05:12.000Z');
    });

    it('has no date for other names or impossible days', () => {
      expect(whatsappFileNameDate('holiday.jpg')).toBeUndefined();
      expect(whatsappFileNameDate('IMG-20240231-WA0001.jpg')).toBeUndefined();
      expect(whatsappFileNameDate('IMG-00000000-WA0001.jpg')).toBeUndefined();
    });
  });

  describe('timestamp formats', () => {
    it('reads an iPhone export with the year first and a 12-hour clock', () => {
      const chat = parseWhatsAppChat(
        lines(
          `[2024-01-31, 9:05:12${NNBSP}PM] Anna: ${LRM}<attached: 00000012-PHOTO-2024-01-31-21-05-12.jpg>`,
          `[2024-02-01, 12:00:05${NNBSP}AM] Ben: ${LRM}<attached: 00000013-VIDEO-2024-02-01-00-00-05.mp4>`,
          `[2024-02-01, 12:30:00${NNBSP}PM] Ben: lunch?`,
        ),
      );

      expect(chat.dateOrder).toBe('ymd');
      expect(chat.messages).toBe(3);
      expect(chat.media).toEqual({
        '00000012-PHOTO-2024-01-31-21-05-12.jpg': { takenAt: '2024-01-31T21:05:12.000Z', sender: 'Anna' },
        '00000013-VIDEO-2024-02-01-00-00-05.mp4': { takenAt: '2024-02-01T00:00:05.000Z', sender: 'Ben' },
      });
    });

    it('reads a day-first export in brackets with a 24-hour clock', () => {
      const chat = parseWhatsAppChat(
        lines(
          `[31/01/2024, 21:05:12] Anna: ${LRM}<attached: IMG-20240131-WA0001.jpg>`,
          `[01/02/2024, 08:00:00] Ben: ${LRM}<attached: IMG-20240201-WA0002.jpg>`,
        ),
      );

      expect(chat.dateOrder).toBe('dmy');
      expect(chat.media['IMG-20240131-WA0001.jpg']).toEqual({ takenAt: '2024-01-31T21:05:12.000Z', sender: 'Anna' });
      // The second line alone could be either; the file is day first, so it is February 1.
      expect(chat.media['IMG-20240201-WA0002.jpg'].takenAt).toBe('2024-02-01T08:00:00.000Z');
    });

    it('reads an Android export with dots, a two-digit year and no seconds', () => {
      const chat = parseWhatsAppChat(
        lines(
          '31.01.24, 21:05 - Anna: IMG-20240131-WA0001.jpg (file attached)',
          '01.02.24, 07:30 - Ben: VID-20240201-WA0002.mp4 (Datei angehängt)',
        ),
      );

      expect(chat.dateOrder).toBe('dmy');
      expect(chat.media).toEqual({
        'IMG-20240131-WA0001.jpg': { takenAt: '2024-01-31T21:05:00.000Z', sender: 'Anna' },
        'VID-20240201-WA0002.mp4': { takenAt: '2024-02-01T07:30:00.000Z', sender: 'Ben' },
      });
    });

    it('reads a month-first Android export with a 12-hour clock', () => {
      const chat = parseWhatsAppChat(
        lines(
          `1/31/24, 9:05${NNBSP}PM - Anna: IMG-20240131-WA0001.jpg (file attached)`,
          '2/1/24, 12:15 AM - Ben: IMG-20240201-WA0002.jpg (file attached)',
        ),
      );

      expect(chat.dateOrder).toBe('mdy');
      expect(chat.media).toEqual({
        'IMG-20240131-WA0001.jpg': { takenAt: '2024-01-31T21:05:00.000Z', sender: 'Anna' },
        'IMG-20240201-WA0002.jpg': { takenAt: '2024-02-01T00:15:00.000Z', sender: 'Ben' },
      });
    });
  });

  describe('day and month order', () => {
    it('is decided for the whole file, never line by line', () => {
      // Only the last line settles it. Read line by line, the first two would be March and April.
      const chat = parseWhatsAppChat(
        lines(
          '03/04/2024, 10:00 - Anna: holiday-a.jpg (file attached)',
          '05/06/2024, 11:00 - Anna: holiday-b.jpg (file attached)',
          '25/06/2024, 12:00 - Ben: ok',
        ),
      );

      expect(chat.dateOrder).toBe('dmy');
      expect(chat.media['holiday-a.jpg'].takenAt).toBe('2024-04-03T10:00:00.000Z');
      expect(chat.media['holiday-b.jpg'].takenAt).toBe('2024-06-05T11:00:00.000Z');
    });

    it('is month first for the whole file when one line says so', () => {
      const chat = parseWhatsAppChat(
        lines(
          '3/4/24, 10:00 AM - Anna: holiday-a.jpg (file attached)',
          '6/25/24, 12:00 PM - Ben: ok',
          '7/8/24, 1:00 PM - Anna: holiday-b.jpg (file attached)',
        ),
      );

      expect(chat.dateOrder).toBe('mdy');
      expect(chat.media['holiday-a.jpg'].takenAt).toBe('2024-03-04T10:00:00.000Z');
      expect(chat.media['holiday-b.jpg'].takenAt).toBe('2024-07-08T13:00:00.000Z');
    });

    it('falls back to the dates in the attachments’ names when no line settles it', () => {
      const monthFirst = parseWhatsAppChat(
        lines(
          '3/4/24, 10:00 AM - Anna: IMG-20240304-WA0001.jpg (file attached)',
          '5/6/24, 10:00 AM - Anna: holiday.jpg (file attached)',
        ),
      );
      expect(monthFirst.dateOrder).toBe('mdy');
      expect(monthFirst.media['holiday.jpg'].takenAt).toBe('2024-05-06T10:00:00.000Z');

      const dayFirst = parseWhatsAppChat(
        lines(
          `[03/04/2024, 10:00:00] Anna: ${LRM}<attached: IMG-20240403-WA0001.jpg>`,
          `[05/06/2024, 10:00:00] Anna: ${LRM}<attached: holiday.jpg>`,
        ),
      );
      expect(dayFirst.dateOrder).toBe('dmy');
      expect(dayFirst.media['holiday.jpg'].takenAt).toBe('2024-06-05T10:00:00.000Z');
    });

    it('is day first when nothing in the file says', () => {
      const chat = parseWhatsAppChat(lines('03/04/2024, 10:00 - Anna: holiday.jpg (file attached)'));

      expect(chat.dateOrder).toBe('dmy');
      expect(chat.media['holiday.jpg'].takenAt).toBe('2024-04-03T10:00:00.000Z');
    });

    it('is not swayed by a name whose day and month are the same', () => {
      const chat = parseWhatsAppChat(
        lines(
          '4/4/24, 10:00 AM - Anna: IMG-20240404-WA0001.jpg (file attached)',
          '3/4/24, 10:00 AM - Anna: IMG-20240304-WA0002.jpg (file attached)',
        ),
      );

      expect(chat.dateOrder).toBe('mdy');
    });
  });

  describe('messages', () => {
    it('keeps a message that runs over several lines as one message', () => {
      const chat = parseWhatsAppChat(
        lines(
          '31/01/2024, 21:05 - Anna: IMG-20240131-WA0001.jpg (file attached)',
          'Look at this one',
          '',
          '12/01/2024, 10:00 - this line is part of the caption? No: it starts a message',
          'and a last line',
          '31/01/2024, 21:06 - Ben: IMG-20240131-WA0002.jpg (file attached)',
        ),
      );

      expect(chat.messages).toBe(3);
      expect(Object.keys(chat.media)).toEqual(['IMG-20240131-WA0001.jpg', 'IMG-20240131-WA0002.jpg']);
      expect(chat.media['IMG-20240131-WA0002.jpg']).toEqual({ takenAt: '2024-01-31T21:06:00.000Z', sender: 'Ben' });
    });

    it('keeps the caption sent with a photo, and never the text of any other message', () => {
      const chat = parseWhatsAppChat(
        lines(
          '31/01/2024, 21:05 - Anna: IMG-20240131-WA0001.jpg (file attached)',
          'the pier at dusk',
          'second line',
          '31/01/2024, 21:06 - Ben: a private message',
          '31/01/2024, 21:07 - Ben: IMG-20240131-WA0002.jpg (file attached)',
        ),
      );

      expect(chat.media['IMG-20240131-WA0001.jpg']).toEqual({
        takenAt: '2024-01-31T21:05:00.000Z',
        sender: 'Anna',
        caption: 'the pier at dusk\nsecond line',
      });
      expect(chat.media['IMG-20240131-WA0002.jpg']).not.toHaveProperty('caption');
      expect(JSON.stringify(chat)).not.toContain('private');
    });

    it('keeps an iPhone caption, before or after the attachment', () => {
      const chat = parseWhatsAppChat(
        lines(
          `[31/01/2024, 21:05:00] Anna: ${LRM}<attached: 00000001-PHOTO-2024-01-31-21-05-00.jpg>`,
          'the pier at dusk',
          `[31/01/2024, 21:06:00] Ben: ${LRM}<attached: 00000002-VIDEO-2024-01-31-21-06-00.mp4> on the way`,
          `[31/01/2024, 21:07:00] Ben: ${LRM}<attached: 00000003-PHOTO-2024-01-31-21-07-00.jpg>`,
        ),
      );

      expect(chat.media['00000001-PHOTO-2024-01-31-21-05-00.jpg'].caption).toBe('the pier at dusk');
      expect(chat.media['00000002-VIDEO-2024-01-31-21-06-00.mp4'].caption).toBe('on the way');
      expect(chat.media['00000003-PHOTO-2024-01-31-21-07-00.jpg']).not.toHaveProperty('caption');
    });

    it('reads a caption line with a very long run of spaces quickly', () => {
      const started = performance.now();
      const chat = parseWhatsAppChat(
        `31/01/2024, 21:05 - Anna: <attached: 00000001-PHOTO-2024-01-31-21-05-00.jpg>${' '.repeat(200_000)}x`,
      );
      expect(chat.media['00000001-PHOTO-2024-01-31-21-05-00.jpg'].caption).toBe('x');
      expect(performance.now() - started).toBeLessThan(2000);
    });

    it('strips deeply nested angle-bracket tokens in linear time without confusing sender colons', () => {
      const started = performance.now();
      const nested = `${'<'.repeat(32_000)}nested: value${'>'.repeat(32_000)}`;
      const chat = parseWhatsAppChat(
        lines(
          `[31/01/2024, 21:05:00] Alice: ${nested}`,
          `[31/01/2024, 21:06:00] Alice: ${LRM}<attached: 00000001-PHOTO-2024-01-31-21-06-00.jpg>`,
        ),
      );
      expect(chat.media['00000001-PHOTO-2024-01-31-21-06-00.jpg'].sender).toBe('Alice');
      expect(performance.now() - started).toBeLessThan(2000);
    });

    it('keeps a caption no longer than 2000 characters', () => {
      const chat = parseWhatsAppChat(
        lines('31/01/2024, 21:05 - Anna: IMG-20240131-WA0001.jpg (file attached)', 'a'.repeat(2500)),
      );

      expect(chat.media['IMG-20240131-WA0001.jpg'].caption).toHaveLength(2000);
    });

    it('reads a sender whose name holds a colon', () => {
      const chat = parseWhatsAppChat(
        lines(
          '31/01/2024, 21:05 - Mum: Home: IMG-20240131-WA0001.jpg (file attached)',
          '31/01/2024, 21:06 - Mum: Home: on my way',
          `[31/01/2024, 21:07:00] Anna: one: two`,
          `[31/01/2024, 21:08:00] Anna: plain`,
          '31/01/2024, 21:09 - Anna: IMG-20240131-WA0002.jpg (file attached)',
        ),
      );

      expect(chat.media['IMG-20240131-WA0001.jpg'].sender).toBe('Mum: Home');
      // Anna also writes without a second colon, so hers is not part of the name.
      expect(chat.media['IMG-20240131-WA0002.jpg'].sender).toBe('Anna');
    });

    it('reads an iPhone sender whose name holds a colon', () => {
      const chat = parseWhatsAppChat(
        lines(
          `[31/01/2024, 21:05:00] Dr: Who: ${LRM}<attached: 00000001-PHOTO-2024-01-31-21-05-00.jpg>`,
          `[31/01/2024, 21:06:00] Dr: Who: hello`,
        ),
      );

      expect(chat.media['00000001-PHOTO-2024-01-31-21-05-00.jpg'].sender).toBe('Dr: Who');
    });

    it('has no sender for a line that is not from anyone', () => {
      const chat = parseWhatsAppChat(
        lines(
          '31/01/2024, 21:04 - Messages and calls are end-to-end encrypted.',
          '31/01/2024, 21:05 - Anna: IMG-20240131-WA0001.jpg (file attached)',
        ),
      );

      expect(chat.messages).toBe(2);
      expect(chat.media).toEqual({
        'IMG-20240131-WA0001.jpg': { takenAt: '2024-01-31T21:05:00.000Z', sender: 'Anna' },
      });
    });

    it('dates a file by the first message that names it', () => {
      const chat = parseWhatsAppChat(
        lines(
          '31/01/2024, 21:05 - Anna: IMG-20240131-WA0001.jpg (file attached)',
          '15/02/2024, 09:00 - Ben: IMG-20240131-WA0001.jpg (file attached)',
        ),
      );

      expect(chat.media['IMG-20240131-WA0001.jpg']).toEqual({ takenAt: '2024-01-31T21:05:00.000Z', sender: 'Anna' });
    });

    it('falls back to the file name’s date when a line’s date is impossible', () => {
      const chat = parseWhatsAppChat(lines('31/02/2024, 21:05 - Anna: IMG-20240301-WA0001.jpg (file attached)'));

      expect(chat.media['IMG-20240301-WA0001.jpg'].takenAt).toBe('2024-03-01T12:00:00.000Z');
    });

    it('reads text that is not a chat as no messages', () => {
      expect(parseWhatsAppChat('Shopping list\nmilk\neggs')).toMatchObject({ messages: 0, media: {} });
      expect(parseWhatsAppChat('')).toMatchObject({ messages: 0, media: {} });
    });
  });

  describe('what is left out', () => {
    it('skips and counts voice notes, audio, stickers and documents', () => {
      const chat = parseWhatsAppChat(
        lines(
          '31/01/2024, 21:00 - Anna: IMG-20240131-WA0001.jpg (file attached)',
          '31/01/2024, 21:01 - Anna: PTT-20240131-WA0002.opus (file attached)',
          '31/01/2024, 21:02 - Ben: AUD-20240131-WA0003.mp3 (file attached)',
          '31/01/2024, 21:03 - Ben: STK-20240131-WA0004.webp (file attached)',
          '31/01/2024, 21:04 - Ben: STK-20240131-WA0005.webp (file attached)',
          '31/01/2024, 21:05 - Anna: DOC-20240131-WA0006.pdf (file attached)',
          '31/01/2024, 21:06 - Anna: GIF-20240131-WA0007.mp4 (file attached)',
          '31/01/2024, 21:07 - Anna: VID-20240131-WA0008.mp4 (file attached)',
        ),
      );

      expect(Object.keys(chat.media)).toEqual([
        'IMG-20240131-WA0001.jpg',
        'GIF-20240131-WA0007.mp4',
        'VID-20240131-WA0008.mp4',
      ]);
      expect(chat.skipped).toEqual({
        stickers: 2,
        voiceNotes: 1,
        audio: 1,
        documents: 1,
        other: 0,
        notIncluded: 0,
      });
    });

    it('skips and counts them in an iPhone export too', () => {
      const chat = parseWhatsAppChat(
        lines(
          `[2024-01-31, 21:00:00] Anna: ${LRM}<attached: 00000001-PHOTO-2024-01-31-21-00-00.jpg>`,
          `[2024-01-31, 21:01:00] Anna: ${LRM}<attached: 00000002-AUDIO-2024-01-31-21-01-00.opus>`,
          `[2024-01-31, 21:02:00] Ben: ${LRM}<attached: 00000003-STICKER-2024-01-31-21-02-00.webp>`,
          `[2024-01-31, 21:03:00] Ben: ${LRM}<attached: 00000004-Minutes.pdf>`,
        ),
      );

      expect(Object.keys(chat.media)).toEqual(['00000001-PHOTO-2024-01-31-21-00-00.jpg']);
      expect(chat.skipped).toMatchObject({ stickers: 1, voiceNotes: 1, documents: 1 });
    });

    it('counts media an export without media left out', () => {
      const chat = parseWhatsAppChat(
        lines(
          '31/01/2024, 21:00 - Anna: <Media omitted>',
          `[31/01/2024, 21:01:00] Ben: ${LRM}image omitted`,
          `[31/01/2024, 21:02:00] Ben: ${LRM}sticker omitted`,
          '31/01/2024, 21:03 - Anna: hello',
        ),
      );

      expect(chat.media).toEqual({});
      expect(chat.skipped).toMatchObject({ notIncluded: 2, stickers: 1 });
    });
  });
});
