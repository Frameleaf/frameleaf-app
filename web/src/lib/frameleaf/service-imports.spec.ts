import type { TakeoutResponseDto } from '@frameleaf/sdk';
import {
  chatSkipped,
  emptyExport,
  exportFormatOf,
  exportPageUrl,
  flickrMissingPart,
  isFlickrPhotoPart,
  isGoogleTakeout,
} from '$lib/frameleaf/service-imports';

type Checked = Pick<TakeoutResponseDto, 'counts' | 'albums' | 'report'>;
const checked = (items: number, albums = 0, notIncluded = 0) =>
  ({
    counts: { items },
    albums: Array.from({ length: albums }, (_, index) => ({ folder: `c${index}` })),
    report: { notIncluded },
  }) as unknown as Checked;

describe('Flickr and chat exports (FL-1045, FL-1048)', () => {
  it('addresses each page, and names the app only when it is not WhatsApp', () => {
    expect(exportPageUrl('flickr')).toBe('/user-settings?area=backup&section=flickr');
    expect(exportPageUrl('chat-export', { import: 'i1', app: 'telegram' })).toBe(
      '/user-settings?area=backup&section=chat-export&import=i1&app=telegram',
    );
    expect(exportPageUrl('chat-export', { app: 'whatsapp' })).toBe('/user-settings?area=backup&section=chat-export');
  });

  it('tells an export of these pages from a Google Photos Takeout', () => {
    const run = (format?: string) => ({ options: { format } }) as unknown as TakeoutResponseDto;
    expect(exportFormatOf(run('flickr'))).toBe('flickr');
    expect(exportFormatOf(run('telegram'))).toBe('telegram');
    expect(exportFormatOf(run('something-new'))).toBeUndefined();
    expect(isGoogleTakeout(run())).toBe(true);
    expect(isGoogleTakeout(run('whatsapp'))).toBe(false);
  });

  it('finds a gap in the numbered Flickr photo files, and nothing past the highest', () => {
    expect(isFlickrPhotoPart('data-download-12.zip')).toBe(true);
    expect(isFlickrPhotoPart('72157720_abc_part1.zip')).toBe(false);
    expect(flickrMissingPart(['data-download-1.zip', 'data-download-2.zip', 'data-download-4.zip'])).toBe(3);
    expect(flickrMissingPart(['data-download-1.zip', 'data-download-2.zip', 'meta.zip'])).toBeUndefined();
    expect(flickrMissingPart(['meta.zip'])).toBeUndefined();
  });

  it('adds up what a chat export held that is not imported', () => {
    expect(chatSkipped(undefined)).toBe(0);
    expect(
      chatSkipped({ skippedStickers: 3, skippedVoiceNotes: 2, skippedDocuments: 1 } as TakeoutResponseDto['report']),
    ).toBe(6);
  });

  it('says why a checked export holds nothing to import', () => {
    expect(emptyExport(checked(5), 'flickr')).toBeUndefined();
    expect(emptyExport(checked(0, 0, 40), 'telegram')).toBe('nofiles');
    expect(emptyExport(checked(0, 1), 'whatsapp')).toBe('nomedia');
    expect(emptyExport(checked(0), 'whatsapp')).toBe('wrong');
    expect(emptyExport(checked(0), 'flickr')).toBe('wrong');
  });
});
