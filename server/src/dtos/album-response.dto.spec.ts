import { mapAlbum } from 'src/dtos/album.dto.js';
import { AlbumFactory } from 'test/factories/album.factory.js';
import { getForAlbum } from 'test/mappers.js';

describe('mapAlbum', () => {
  it('derives earliest startDate and latest endDate across album assets', () => {
    const earliest = new Date('2023-02-22T05:06:29.716Z');
    const latest = new Date('2025-01-01T01:02:03.456Z');
    const record = AlbumFactory.from()
      .asset({ localDateTime: latest }, (assetBuilder) => assetBuilder.exif())
      .asset({ localDateTime: earliest }, (assetBuilder) => assetBuilder.exif())
      .build();

    const mapped = mapAlbum(getForAlbum(record));

    expect(mapped.startDate).toBe(earliest.toISOString());
    expect(mapped.endDate).toBe(latest.toISOString());
  });

  it('omits startDate and endDate when an album contains no assets', () => {
    const mapped = mapAlbum(getForAlbum(AlbumFactory.create()));

    expect(mapped.startDate).toBeUndefined();
    expect(mapped.endDate).toBeUndefined();
  });

  it('redacts member email addresses while keeping assigned avatar colors', () => {
    const record = AlbumFactory.from().albumUser().build();
    expect(record.albumUsers.every((member) => member.user.email !== '')).toBe(true);

    const mapped = mapAlbum(getForAlbum(record));

    expect(mapped.albumUsers).toHaveLength(2);
    expect(mapped.albumUsers.map((member) => member.user.email)).toEqual(['', '']);
    expect(mapped.albumUsers.every((member) => member.user.avatarColor)).toBe(true);
  });
});
