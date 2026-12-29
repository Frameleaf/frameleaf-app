import { coverAssetOf } from './project-cover';

const id = (digit: string) => `${digit.repeat(8)}-0000-4000-8000-000000000000`;

describe('coverAssetOf', () => {
  it('is the lowest picture at the start of the film, from the library', () => {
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
    ];
    expect(coverAssetOf({ timeline: { items, tracks } })).toBe(id('c'));
  });

  it('is nothing for a project without pictures', () => {
    expect(coverAssetOf({ timeline: { items: [{ type: 'text', from: 0 }], tracks: [] } })).toBeNull();
    expect(coverAssetOf(null)).toBeNull();
  });
});
