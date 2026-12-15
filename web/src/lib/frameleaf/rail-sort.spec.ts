import { AlbumKind, type AlbumResponseDto } from '@frameleaf/sdk';
import { planRailSort } from '$lib/frameleaf/rail-sort';

// FL-2142: Sort albums… reorders every group of siblings; spaces and unchanged groups are left alone.
describe('planRailSort', () => {
  const named = (id: string, parentId: string | null, assetCount = 0, extra: Partial<AlbumResponseDto> = {}) =>
    ({ id, albumName: id, parentId, assetCount, kind: AlbumKind.Album, ...extra }) as AlbumResponseDto;
  const shown = [
    named('trips', null, 0, { kind: AlbumKind.Collection }),
    named('japan', 'trips', 5),
    named('italy', 'trips', 9),
    named('Hikes', null, 30),
    named('family', null, 2, { kind: AlbumKind.Space }),
    named('album 10', null, 4),
    named('album 2', null, 4),
  ];

  it('sorts each level by name, ignoring case and reading numbers as numbers', () => {
    expect(planRailSort(shown, 'name')).toEqual([
      {
        parentId: null,
        albumIds: ['album 2', 'album 10', 'Hikes', 'trips'],
        previousIds: ['trips', 'Hikes', 'album 10', 'album 2'],
      },
      { parentId: 'trips', albumIds: ['italy', 'japan'], previousIds: ['japan', 'italy'] },
    ]);
  });

  it('leaves out a group already in order, and every shared space', () => {
    // the sidebar already shows both levels Z to A
    expect(planRailSort(shown, 'name-desc')).toEqual([]);
    expect(planRailSort(shown, 'name').flatMap(({ albumIds }) => albumIds)).not.toContain('family');
    expect(planRailSort(planRailSortInput(), 'name')).toEqual([]);
  });

  it('sorts by item count, then by the date each album was made', () => {
    expect(planRailSort(shown, 'items')[0].albumIds).toEqual(['Hikes', 'album 2', 'album 10', 'trips']);
    const made = new Map([
      ['japan', '2026-03-01T00:00:00.000Z'],
      ['italy', '2024-03-01T00:00:00.000Z'],
    ]);
    expect(
      planRailSort(shown, 'oldest', { createdAt: made }).find(({ parentId }) => parentId === 'trips')?.albumIds,
    ).toEqual(['italy', 'japan']);
    expect(planRailSort(shown, 'newest', { createdAt: made }).some(({ parentId }) => parentId === 'trips')).toBe(false);
  });

  it('counts bookmarks as items, and compares names in the app language', () => {
    const links = [named('photos', null, 2), named('links', null, 0, { bookmarkCount: 20 })];
    expect(planRailSort(links, 'items')[0].albumIds).toEqual(['links', 'photos']);
    const swedish = [named('Öland', null), named('Zebra', null)];
    expect(planRailSort(swedish, 'name', { locale: 'sv' })[0].albumIds).toEqual(['Zebra', 'Öland']);
    expect(planRailSort(swedish, 'name', { locale: 'en' })).toEqual([]);
  });

  function planRailSortInput() {
    return [named('a', null), named('b', null), named('c', 'a')];
  }
});
