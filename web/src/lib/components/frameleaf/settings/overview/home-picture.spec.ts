import { MediaOperationStatus, type ICloudConnectionResponseDto, type LibraryResponseDto } from '@frameleaf/sdk';
import { driveParts, foldersArrival, icloudArrival, UNREAD } from './home-picture';

const connection = (state: string, run: object | null = null) =>
  ({ id: state, state, authenticated: true, run }) as unknown as ICloudConnectionResponseDto;
const done = { status: MediaOperationStatus.Completed, finishedAt: '2027-01-01T02:00:00.000Z' };
const folder = (o: object) =>
  ({
    name: 'Scans',
    importPaths: ['/photos'],
    deletedAt: null,
    refreshedAt: null,
    scan: null,
    ...o,
  }) as unknown as LibraryResponseDto;

describe('the Overview picture (FL-2540)', () => {
  it('never lets a source that could not be read look fine', () => {
    expect(icloudArrival(null)).toBe(UNREAD);
    expect(foldersArrival(null)).toBe(UNREAD);
    expect(UNREAD.tone).toBe('off');
  });

  it('says the worst of several iCloud connections', () => {
    const answer = icloudArrival({
      enabled: true,
      connections: [connection('connected', done), connection('reauthentication-required')],
    });
    expect(answer).toMatchObject({ tone: 'warn', status: { key: 'frameleaf_icloud_status_sign_in_again' } });
    expect(icloudArrival({ enabled: true, connections: [connection('connected', done)] })).toEqual({
      tone: 'good',
      status: { key: 'frameleaf_overview_up_to_date' },
      at: done.finishedAt,
    });
  });

  it('names a folder that could not be checked, and never calls an unchecked one up to date', () => {
    const failed = folder({ scan: { status: MediaOperationStatus.Failed, retrying: false, finishedAt: null } });
    expect(foldersArrival([folder({ refreshedAt: done.finishedAt }), failed])).toMatchObject({
      tone: 'warn',
      name: 'Scans',
      status: { values: { count: 1 } },
    });
    expect(foldersArrival([folder({ refreshedAt: done.finishedAt }), folder({})]).tone).toBe('off');
    expect(foldersArrival([folder({ refreshedAt: done.finishedAt })]).tone).toBe('good');
    expect(foldersArrival([folder({ importPaths: [] })]).status.key).toBe('frameleaf_folders_empty_title');
  });

  it('splits the drive only when the parts fit in what is used', () => {
    expect(driveParts({ used: 60, free: 40 }, { photos: 40, previews: 5 }).map(({ bytes }) => bytes)).toEqual([
      40, 5, 15, 40,
    ]);
    for (const known of [{}, { photos: 40, previews: null }, { photos: 400, previews: 5 }]) {
      expect(driveParts({ used: 60, free: 40 }, known).map(({ id }) => id)).toEqual(['other', 'free']);
    }
  });
});
