import {
  ChatJoinFile,
  ChatJoinOptions,
  ChatManifest,
  chatKey,
  chatNameFromSource,
  chatText,
  countSkipped,
  emptyChatSkipped,
  joinChatExport,
} from 'src/import-connectors/chat-export.js';

/**
 * FL-1048: joining staged photos and videos to their chats. Every file and name is made up.
 */

let next = 0;
const media = (relativePath: string, sourceId = 'source-1', archive = ''): ChatJoinFile => {
  const slash = relativePath.lastIndexOf('/');
  return {
    id: `file-${++next}`,
    sourceId,
    entryName: archive ? `${archive}!/${relativePath}` : relativePath,
    relativePath,
    folder: slash === -1 ? '' : relativePath.slice(0, slash),
    name: relativePath.slice(slash + 1),
    kind: /\.(mp4|mov)$/u.test(relativePath) ? 'video' : 'image',
    metadata: null,
  };
};
const chatFile = (relativePath: string, chats: ChatManifest[], sourceId = 'source-1', archive = ''): ChatJoinFile => ({
  ...media(relativePath, sourceId, archive),
  kind: 'sidecar',
  metadata: { chat: { format: 'whatsapp', chats, skipped: emptyChatSkipped() } } as never,
});

const options = (overrides: Partial<ChatJoinOptions> = {}): ChatJoinOptions => ({
  sourceNames: new Map([
    ['source-1', 'WhatsApp Chat - Anna.zip'],
    ['source-2', 'WhatsApp Chat - Book Club.zip'],
  ]),
  fallbackName: 'My import',
  fileNameDate: () => {},
  importsUnlisted: () => true,
  ...overrides,
});

describe('chat exports', () => {
  beforeEach(() => {
    next = 0;
  });

  it('counts what is left out', () => {
    const skipped = emptyChatSkipped();
    countSkipped(skipped, 'sticker');
    countSkipped(skipped, 'sticker');
    countSkipped(skipped, 'voice');
    countSkipped(skipped, 'other');
    expect(skipped).toEqual({
      stickers: 2,
      voiceNotes: 1,
      audio: 0,
      documents: 0,
      other: 1,
      notIncluded: 0,
    });
  });

  it('compares names in one Unicode form, without direction marks', () => {
    expect(chatKey('‎café.jpg')).toBe('café.jpg');
  });

  it('keeps text the database can hold: no NUL, and no half of an emoji where it is cut', () => {
    expect(chatText('a\0b', 10)).toBe('ab');
    expect(chatText('abc😀', 4)).toBe('abc');
    expect(chatText('a\u{D83D}b', 10)).toBe('a\u{FFFD}b');
    expect(chatKey('photos/\0a.jpg')).toBe('photos/a.jpg');
  });

  it('names a chat after the archive it came in', () => {
    expect(chatNameFromSource('WhatsApp Chat - Anna.zip')).toBe('Anna');
    expect(chatNameFromSource('WhatsApp Chat with Book Club.ZIP')).toBe('Book Club');
    expect(chatNameFromSource('ChatExport_2024-01-31')).toBe('ChatExport_2024-01-31');
    expect(chatNameFromSource('')).toBeUndefined();
  });

  it('joins each file to the message that sent it', () => {
    const photo = media('IMG-20240131-WA0001.jpg');
    const video = media('VID-20240131-WA0002.mp4');
    const chat = chatFile('WhatsApp Chat with Book Club.txt', [
      {
        name: 'Book Club',
        media: {
          'IMG-20240131-WA0001.jpg': { takenAt: '2024-01-31T21:05:00.000Z', sender: 'Anna', caption: 'the pier' },
          'VID-20240131-WA0002.mp4': { takenAt: '2024-01-31T21:06:00.000Z' },
          'IMG-20240131-WA0003.jpg': { takenAt: '2024-01-31T21:07:00.000Z', sender: 'Ben' },
        },
      },
    ]);

    const { items, unused } = joinChatExport([video, chat, photo], options());

    expect(unused).toEqual([]);
    expect(items).toEqual([
      {
        fileId: photo.id,
        name: 'IMG-20240131-WA0001.jpg',
        chat: 'Book Club',
        // The caption sent with the photo is its description.
        metadata: {
          title: 'IMG-20240131-WA0001.jpg',
          description: 'the pier',
          takenAt: '2024-01-31T21:05:00.000Z',
          sender: 'Anna',
        },
        sidecarId: chat.id,
        missing: false,
      },
      {
        fileId: video.id,
        name: 'VID-20240131-WA0002.mp4',
        chat: 'Book Club',
        metadata: { title: 'VID-20240131-WA0002.mp4', takenAt: '2024-01-31T21:06:00.000Z' },
        sidecarId: chat.id,
        missing: false,
      },
    ]);
  });

  it('names a chat without a name of its own after its archive, then after the import', () => {
    const first = media('a.jpg');
    const second = media('b.jpg', 'source-3');
    const { items } = joinChatExport(
      [
        first,
        chatFile('_chat.txt', [{ media: { 'a.jpg': {} } }]),
        second,
        chatFile('_chat.txt', [{ media: { 'b.jpg': {} } }], 'source-3'),
      ],
      options(),
    );

    expect(items.map((item) => [item.name, item.chat])).toEqual([
      ['a.jpg', 'Anna'],
      ['b.jpg', 'My import'],
    ]);
  });

  it('keeps chats apart: a chat file speaks for its own archive and folder only', () => {
    const anna = media('IMG-1.jpg');
    const club = media('IMG-1.jpg', 'source-2');
    const nested = media('Chats/Family/IMG-1.jpg', 'source-2');
    const { items } = joinChatExport(
      [
        anna,
        club,
        nested,
        chatFile('_chat.txt', [{ media: { 'IMG-1.jpg': { sender: 'Anna' } } }]),
        chatFile('_chat.txt', [{ media: { 'IMG-1.jpg': { sender: 'Ben' } } }], 'source-2'),
        chatFile('Chats/Family/_chat.txt', [{ media: { 'IMG-1.jpg': { sender: 'Mum' } } }], 'source-2'),
      ],
      options(),
    );

    expect(Object.fromEntries(items.map((item) => [item.fileId, [item.chat, item.metadata.sender]]))).toEqual({
      [anna.id]: ['Anna', 'Anna'],
      [club.id]: ['Book Club', 'Ben'],
      [nested.id]: ['Family', 'Mum'],
    });
  });

  it('keeps the archives of one server folder apart, and names each chat after its own', () => {
    const name = 'IMG-20240131-WA0001.jpg';
    const [annaZip, benZip] = ['2024/WhatsApp Chat - Anna.zip', '2024/WhatsApp Chat - Ben.zip'];
    const anna = media(name, 'folder', annaZip);
    const ben = media(name, 'folder', benZip);
    const loose = media(name, 'folder');
    const unlisted = media('IMG-20240131-WA0002.jpg', 'folder', benZip);
    const { items, unused } = joinChatExport(
      [
        anna,
        ben,
        loose,
        unlisted,
        chatFile('_chat.txt', [{ media: { [name]: { sender: 'Anna' } } }], 'folder', annaZip),
        chatFile('_chat.txt', [{ media: { [name]: { sender: 'Ben' } } }], 'folder', benZip),
      ],
      options({ sourceNames: new Map([['folder', 'Exports']]) }),
    );

    expect(Object.fromEntries(items.map((item) => [item.fileId, [item.chat, item.metadata.sender]]))).toEqual({
      [anna.id]: ['Anna', 'Anna'],
      [ben.id]: ['Ben', 'Ben'],
      [loose.id]: ['Exports', undefined],
      [unlisted.id]: ['Ben', undefined],
    });
    expect(unused).toEqual([]);
  });

  it('gives a file in two chats of one export to the first that names it', () => {
    const photo = media('chats/chat_01/photos/photo_1.jpg');
    const { items } = joinChatExport(
      [
        photo,
        chatFile('result.json', [
          { name: 'Family', media: { 'chats/chat_01/photos/photo_1.jpg': { sender: 'Anna' } } },
          { name: 'Work', media: { 'chats/chat_01/photos/photo_1.jpg': { sender: 'Ben' } } },
        ]),
      ],
      options(),
    );

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ chat: 'Family', metadata: { sender: 'Anna' } });
  });

  it('matches names whatever Unicode form the archive and the chat wrote them in', () => {
    const photo = media('café.jpg');
    const { items } = joinChatExport([photo, chatFile('_chat.txt', [{ media: { 'café.jpg': {} } }])], options());

    expect(items).toMatchObject([{ fileId: photo.id, missing: false }]);
  });

  it('still brings in a file no message names, dated by its name', () => {
    const listed = media('IMG-20240131-WA0001.jpg');
    const unlisted = media('IMG-20240201-WA0002.jpg');
    const chat = chatFile('WhatsApp Chat with Book Club.txt', [
      { name: 'Book Club', media: { 'IMG-20240131-WA0001.jpg': {} } },
    ]);

    const { items } = joinChatExport(
      [listed, unlisted, chat],
      options({ fileNameDate: (name) => (name.includes('20240201') ? '2024-02-01T12:00:00.000Z' : undefined) }),
    );

    expect(items[1]).toEqual({
      fileId: unlisted.id,
      name: 'IMG-20240201-WA0002.jpg',
      chat: 'Book Club',
      metadata: { title: 'IMG-20240201-WA0002.jpg', takenAt: '2024-02-01T12:00:00.000Z' },
      sidecarId: null,
      missing: true,
    });
  });

  it('brings in an archive that has no chat file at all', () => {
    const photo = media('IMG-20240131-WA0001.jpg');
    const inFolder = media('Trip/IMG-20240131-WA0002.jpg');

    const { items } = joinChatExport([photo, inFolder], options());

    expect(items.map((item) => [item.chat, item.missing])).toEqual([
      ['Anna', true],
      ['Trip', true],
    ]);
  });

  it('leaves out an unlisted file when the format says so, and reports its staged copy', () => {
    const listed = media('video_files/clip.mp4');
    const skippedClip = media('video_files/funny.mp4');
    const stray = media('photos/photo_9.jpg', 'source-2');
    const importsUnlisted = vi.fn((_file: ChatJoinFile, covered: boolean) => !covered);

    const { items, unused } = joinChatExport(
      [
        listed,
        skippedClip,
        stray,
        chatFile('result.json', [{ name: 'Family', media: { 'video_files/clip.mp4': {} } }]),
      ],
      options({ importsUnlisted, chatFolder: (file) => file.folder.replace(/(^|\/)photos$/u, '') }),
    );

    expect(unused).toEqual([skippedClip.id]);
    expect(items.map((item) => [item.fileId, item.chat, item.missing])).toEqual([
      [listed.id, 'Family', false],
      // No chat file covers the second archive: the file is imported, named after the archive.
      [stray.id, 'Book Club', true],
    ]);
    expect(importsUnlisted).toHaveBeenCalledWith(skippedClip, true);
    expect(importsUnlisted).toHaveBeenCalledWith(stray, false);
  });

  it('ignores a chat file whose stored details are not what the scan writes', () => {
    const photo = media('a.jpg');
    const broken = { ...chatFile('_chat.txt', []), metadata: { chat: { chats: 'none' } } as never };
    const empty = { ...chatFile('other/_chat.txt', []), metadata: null };

    const { items } = joinChatExport([photo, broken, empty], options());

    expect(items).toMatchObject([{ fileId: photo.id, chat: 'Anna', missing: true }]);
  });

  it('keeps a very long chat name within what an album name holds', () => {
    const photo = media('a.jpg');
    const { items } = joinChatExport(
      [photo, chatFile('_chat.txt', [{ name: 'x'.repeat(400), media: { 'a.jpg': { sender: 'y'.repeat(400) } } }])],
      options(),
    );

    expect(items[0].chat).toHaveLength(255);
    expect(items[0].metadata.sender).toHaveLength(255);
  });
});
