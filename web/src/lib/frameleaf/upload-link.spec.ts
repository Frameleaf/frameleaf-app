import { AssetTypeEnum } from '@frameleaf/sdk';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { groupUploadVisits, uploadThroughLink } from '$lib/frameleaf/upload-link';
import { ApiError, uploadRequest } from '$lib/utils';

vi.mock('$lib/utils', async (original) => ({
  ...(await original<typeof import('$lib/utils')>()),
  uploadRequest: vi.fn(),
}));

const file = (name: string) => new File(['x'], name, { type: 'image/jpeg', lastModified: Date.UTC(2026, 11, 1) });

beforeEach(() => {
  vi.clearAllMocks();
  void sdkMock;
});

describe('uploadThroughLink (FL-887)', () => {
  it('sends each file with the visitor name through the link', async () => {
    vi.mocked(uploadRequest).mockResolvedValue({ data: {}, status: 201 });
    const sent: number[] = [];

    const result = await uploadThroughLink([file('a.jpg'), file('b.jpg')], {
      key: 'the-key',
      uploaderName: 'Ruth',
      onSent: (count) => {
        sent.push(count);
      },
    });

    expect(result).toEqual({ sent: 2, failed: [], full: false, expired: false });
    expect(sent).toEqual([1, 2]);
    const [{ url, data }] = vi.mocked(uploadRequest).mock.calls[0];
    expect(url).toMatch(/\/assets\?key=the-key$/);
    expect((data as FormData).get('uploaderName')).toBe('Ruth');
    expect((data as FormData).get('fileCreatedAt')).toBe('2026-12-01T00:00:00.000Z');
  });

  it('stops once the link is full or has ended, and keeps other failures to try again', async () => {
    vi.mocked(uploadRequest)
      .mockRejectedValueOnce(new ApiError('Bad gateway', 502, ''))
      .mockRejectedValue(new ApiError('Forbidden', 403, { reason: 'upload_limit' } as never));
    const files = ['a', 'b', 'c', 'd', 'e', 'f'].map((name) => file(`${name}.jpg`));

    const result = await uploadThroughLink(files, { slug: 'grandpa' });

    expect(result.full).toBe(true);
    expect(result.failed).toEqual([files[0]]);
    // three at a time: nothing after the refusal was started
    expect(vi.mocked(uploadRequest).mock.calls.length).toBeLessThan(files.length);

    vi.mocked(uploadRequest)
      .mockReset()
      .mockRejectedValue(new ApiError('Unauthorized', 401, ''));
    await expect(uploadThroughLink([file('g.jpg')], { slug: 'grandpa' })).resolves.toMatchObject({ expired: true });
  });
});

describe('groupUploadVisits (FL-887)', () => {
  const at = (minutes: number) => new Date(Date.UTC(2026, 11, 8, 15, 0) - minutes * 60_000).toISOString();

  it('groups a visitor’s items added close together, newest first, counting photos and videos', () => {
    const visits = groupUploadVisits([
      { assetId: '1', uploaderName: 'Ruth', createdAt: at(0), type: AssetTypeEnum.Image },
      { assetId: '2', uploaderName: 'Ruth', createdAt: at(5), type: AssetTypeEnum.Video },
      { assetId: '3', uploaderName: null, createdAt: at(10), type: AssetTypeEnum.Image },
      { assetId: '4', uploaderName: 'Ruth', createdAt: at(15), type: AssetTypeEnum.Image },
      { assetId: '5', uploaderName: 'Ruth', createdAt: at(120), type: AssetTypeEnum.Image },
    ]);

    expect(visits.map(({ name, assetIds, photos, videos }) => ({ name, assetIds, photos, videos }))).toEqual([
      { name: 'Ruth', assetIds: ['1', '2'], photos: 1, videos: 1 },
      { name: null, assetIds: ['3'], photos: 1, videos: 0 },
      { name: 'Ruth', assetIds: ['4'], photos: 1, videos: 0 },
      { name: 'Ruth', assetIds: ['5'], photos: 1, videos: 0 },
    ]);
  });
});
