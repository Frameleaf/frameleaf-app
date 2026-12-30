import { coverAssetsOf, inCoverTurn, offerCover } from './project-cover';

vi.mock('@frameleaf/sdk', async (original) => ({
  ...(await original<typeof import('@frameleaf/sdk')>()),
  isHttpError: (error: unknown) => error instanceof Error && 'status' in error,
}));

const id = (digit: string) => `${digit.repeat(8)}-0000-4000-8000-000000000000`;

describe('coverAssetsOf', () => {
  it('lists the film from its start, the lowest picture first, each once', () => {
    const tracks = [
      { id: 'over', order: 0 },
      { id: 'film', order: 1 },
    ];
    const items = [
      { type: 'video', from: 90, trackId: 'film', mediaId: id('a') },
      { type: 'image', from: 0, trackId: 'over', mediaId: id('b') },
      { type: 'video', from: 0, trackId: 'film', mediaId: id('c') },
      { type: 'audio', from: 0, trackId: 'sound', mediaId: id('d') },
      { type: 'video', from: 0, trackId: 'film', mediaId: 'restored-1' },
      { type: 'video', from: 120, trackId: 'film', mediaId: id('c') },
    ];
    expect(coverAssetsOf({ timeline: { items, tracks } })).toEqual([id('c'), id('b'), id('a')]);
  });

  it('is nothing for a project without pictures', () => {
    expect(coverAssetsOf({ timeline: { items: [{ type: 'text', from: 0 }], tracks: [] } })).toEqual([]);
    expect(coverAssetsOf(null)).toEqual([]);
  });
});

describe('inCoverTurn', () => {
  it('makes one change after another, also after one that failed', async () => {
    const made: string[] = [];
    let finish = () => {};
    const first = inCoverTurn(() =>
      new Promise<void>((resolve) => (finish = resolve)).then(() => void made.push('left page')),
    );
    void inCoverTurn(() => Promise.reject(new Error('no')));
    const last = inCoverTurn(async () => void made.push('new page'));
    await vi.waitFor(() => expect(finish).toHaveLength(1));
    expect(made).toEqual([]);
    finish();
    await Promise.all([first, last]);
    expect(made).toEqual(['left page', 'new page']);
  });
});

describe('offerCover', () => {
  const refusal = (status: number) => Object.assign(new Error('no'), { status });

  it('offers the next picture when one is refused, and does not offer that one again', async () => {
    const refused = new Set<string>();
    const set = vi.fn(async (assetId: string | null) => {
      if (assetId === 'frozen') {
        throw refusal(400);
      }
    });
    await expect(offerCover(['frozen', 'beach', 'lake'], refused, set)).resolves.toBe('beach');
    await expect(offerCover(['frozen', 'beach', 'lake'], refused, set)).resolves.toBe('beach');
    expect(set.mock.calls).toEqual([['frozen'], ['beach'], ['beach']]);
  });

  it('stops at a dropped connection or a busy server, and offers the same picture next time', async () => {
    const refused = new Set<string>();
    for (const error of [new TypeError('Failed to fetch'), refusal(503)]) {
      const set = vi.fn().mockRejectedValue(error);
      await expect(offerCover(['beach', 'lake'], refused, set)).resolves.toBeNull();
      expect(set.mock.calls).toEqual([['beach']]);
    }
    expect(refused.size).toBe(0);
  });

  it('takes the cover away when the last picture is gone, and tries again after an error', async () => {
    const set = vi.fn().mockRejectedValueOnce(refusal(503)).mockResolvedValue(undefined);
    await expect(offerCover([], new Set(), set)).resolves.toBeNull();
    await expect(offerCover([], new Set(), set)).resolves.toBeUndefined();
    expect(set.mock.calls).toEqual([[null], [null]]);
  });
});
