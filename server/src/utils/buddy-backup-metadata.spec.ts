import { describe, expect, it } from 'vitest';
import type { BuddyAlbum, BuddyMetadata } from 'src/utils/buddy-backup-metadata.js';
import { buddyAlbumTree, readBuddyMetadata, selectBuddyAlbumIds } from 'src/utils/buddy-backup-metadata.js';

const uuid = (value: number) => `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`;
const owner = uuid(100);
const other = uuid(101);
const [a, b, c, d] = [uuid(1), uuid(2), uuid(3), uuid(4)];

const album = (parentId: string | null, extra: Partial<BuddyAlbum> = {}): BuddyAlbum => ({
  ownerId: owner,
  name: 'Album',
  description: '',
  coverAssetId: null,
  order: 'desc',
  sharedUsers: [],
  parentId,
  kind: 'album',
  icon: null,
  sortOrder: null,
  ...extra,
});
const metadata = (albums: Record<string, BuddyAlbum>): BuddyMetadata => ({ version: 1, peopleByOwner: {}, albums });

describe('Buddy album nesting (FL-2073)', () => {
  it.each([
    ['album > album > album', { [c]: album(b), [b]: album(a), [a]: album(null) }],
    [
      'collection > collection > album',
      { [a]: album(null, { kind: 'collection' }), [b]: album(a, { kind: 'collection' }), [c]: album(b) },
    ],
    ['album > collection', { [a]: album(null), [b]: album(a, { kind: 'collection' }) }],
    ['a parent that is not in the backup', { [a]: album(d) }],
  ])('reads %s', (_, albums) => {
    const value = metadata(albums);
    expect(readBuddyMetadata(value)).toBe(value);
  });

  it.each([
    ['a shared space as parent', { [a]: album(null, { kind: 'space' }), [b]: album(a) }],
    ['a shared space as child', { [a]: album(null), [b]: album(a, { kind: 'space' }) }],
    ['an album inside itself', { [a]: album(a) }],
    ['a cycle', { [a]: album(c), [b]: album(a), [c]: album(b) }],
    ['an album below a cycle', { [a]: album(b), [b]: album(c), [c]: album(b) }],
  ])('refuses %s', (_, albums) => {
    expect(() => readBuddyMetadata(metadata(albums))).toThrow('Invalid Buddy album');
  });

  it('restores an album with every own album below it and the albums above it', () => {
    const saved = metadata({
      [a]: album(null),
      [b]: album(a),
      [c]: album(b),
      [d]: album(c),
      [uuid(5)]: album(a),
      [uuid(6)]: album(b, { ownerId: other }),
    });
    expect(selectBuddyAlbumIds(saved, { scope: 'album', albumId: b }, {}, owner, false)).toEqual([a, b, c, d]);
    // the album above comes back as structure only: its own items were not chosen
    expect(buddyAlbumTree(saved, b)).toEqual(new Set([b, c, d]));
  });
});
