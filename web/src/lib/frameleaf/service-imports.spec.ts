import { TakeoutPhase, TakeoutState, type TakeoutResponseDto } from '@frameleaf/sdk';
import {
  chatSkipped,
  emptyExport,
  exportFormatOf,
  exportPageUrl,
  exportToReopen,
  flickrMissingPart,
  isFlickrPhotoPart,
  isGoogleTakeout,
} from '$lib/frameleaf/service-imports';
import { driveRun } from '@test-data/frameleaf/cloud-drives';

type Checked = Pick<TakeoutResponseDto, 'counts' | 'albums' | 'report' | 'sources'>;
const checked = (items: number, report: object = {}, name = 'holiday-backup.zip', files = items) =>
  ({
    counts: { items, files },
    albums: [],
    report,
    sources: [{ name }],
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

  it('goes back to the newest import under way, or one finished within the day', () => {
    const now = Date.parse('2026-12-13T12:00:00.000Z');
    const run = (id: string, createdAt: string, completed?: string) =>
      driveRun({
        id,
        createdAt,
        options: { albums: true, format: 'telegram' },
        ...(completed && { state: TakeoutState.Completed, phase: TakeoutPhase.Completed, updatedAt: completed }),
      });
    const waiting = run('waiting', '2026-12-01T00:00:00.000Z');
    const today = run('today', '2026-12-13T08:00:00.000Z', '2026-12-13T09:00:00.000Z');
    const old = run('old', '2026-12-10T08:00:00.000Z', '2026-12-10T09:00:00.000Z');
    expect(exportToReopen([today, waiting, old], 'chat-export', now)?.id).toBe('waiting');
    const halted = driveRun({ ...old, id: 'halted', state: TakeoutState.Cancelled, phase: TakeoutPhase.Importing });
    expect(exportToReopen([today, halted], 'chat-export', now)?.id).toBe('halted');
    expect(exportToReopen([old, today], 'chat-export', now)?.id).toBe('today');
    expect(exportToReopen([old], 'chat-export', now)).toBeUndefined();
    expect(exportToReopen([waiting], 'flickr', now)).toBeUndefined();
  });

  it('finds a gap in the numbered Flickr photo files, and nothing past the highest', () => {
    expect(isFlickrPhotoPart('data-download-12.zip')).toBe(true);
    expect(isFlickrPhotoPart('72157720_abc_part1.zip')).toBe(false);
    expect(flickrMissingPart(['data-download-1.zip', 'data-download-2.zip', 'data-download-4.zip'])).toBe(3);
    expect(flickrMissingPart(['data-download-1.zip', 'data-download-2.zip', 'meta.zip'])).toBeUndefined();
    expect(flickrMissingPart(['data-download-1 (1).zip', 'data-download-2.zip'])).toBeUndefined();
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
    expect(emptyExport(checked(0, { notIncluded: 40 }), 'telegram')).toBe('nofiles');
    expect(emptyExport(checked(0, {}, 'chat.zip', 1), 'whatsapp')).toBe('nomedia');
    expect(emptyExport(checked(0, {}, 'chat.zip', 1), 'telegram')).toBe('wrong');
    // Somebody's own photos, and Flickr's photo files added without the part that describes them.
    expect(emptyExport(checked(5, { missingMetadata: 5 }), 'flickr')).toBe('wrong');
    expect(emptyExport(checked(5, { missingMetadata: 5 }, 'data-download-1 (1).zip'), 'flickr')).toBeUndefined();
    expect(emptyExport(checked(0), 'whatsapp')).toBe('wrong');
    expect(emptyExport(checked(0), 'flickr')).toBe('wrong');
  });
});
