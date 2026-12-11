import {
  FlickrJoinFile,
  flickrPhotoId,
  flickrPhotoIdCandidates,
  joinFlickrExport,
  parseFlickrAlbums,
  parseFlickrDate,
  parseFlickrGeo,
  parseFlickrJson,
  parseFlickrPhoto,
} from 'src/import-connectors/flickr-export.js';
import { TakeoutMetadata } from 'src/utils/takeout.js';

/** A synthetic `photo_<id>.json`, shaped as Flickr's export writes one. Nothing here is real data. */
const photoJson = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  name: `Photo ${id}`,
  description: '',
  count_views: '3',
  date_taken: '2019-05-04 13:22:10',
  date_imported: '2019-05-06 08:00:00',
  photopage: `https://example.invalid/photos/someone/${id}/`,
  original: `https://example.invalid/originals/${id}_o.jpg`,
  license: 'All Rights Reserved',
  geo: [],
  groups: [],
  albums: [],
  tags: [],
  people: [],
  notes: [],
  privacy: 'public',
  comment_permissions: 'public',
  safety: 'safe',
  comments: [],
  ...overrides,
});

/** A staged media file, as the scan records it: `part` stands for the ZIP it arrived in. */
const media = (part: string, name: string): FlickrJoinFile => ({
  id: `${part}:${name}`,
  name,
  relativePath: name,
  kind: /\.(mp4|mov)$/iu.test(name) ? 'video' : 'image',
  metadata: null,
});

/** A staged JSON file, parsed as the scan parses it. */
const json = (part: string, name: string, value: unknown): FlickrJoinFile => ({
  id: `${part}:${name}`,
  name,
  relativePath: name,
  kind: 'sidecar',
  metadata: (parseFlickrJson(name, value) as TakeoutMetadata | undefined) ?? null,
});

const byName = (items: ReturnType<typeof joinFlickrExport>) => new Map(items.map((item) => [item.name, item]));

describe('flickr-export', () => {
  describe('flickrPhotoIdCandidates', () => {
    it('reads the photo id from <title>_<id>_o.<ext>', () => {
      expect(flickrPhotoId('sunset_49213456789_o.jpg')).toBe('49213456789');
      expect(flickrPhotoId('sunset_49213456789_O.JPG')).toBe('49213456789');
    });

    it('reads a video’s id with or without the _o', () => {
      expect(flickrPhotoId('beach-clip_49213456790.mp4')).toBe('49213456790');
      expect(flickrPhotoId('beach-clip_49213456790_o.mov')).toBe('49213456790');
    });

    it('prefers the number nearest the end when the title holds underscores and numbers', () => {
      expect(flickrPhotoIdCandidates('my_trip_2019_05_04_49213456789_o.jpg')).toEqual([
        '49213456789',
        '04',
        '05',
        '2019',
      ]);
      expect(flickrPhotoId('img_1234_49213456789_o.jpg')).toBe('49213456789');
    });

    it('keeps unicode titles and titles with dots apart from the id', () => {
      expect(flickrPhotoId('été-à-la-plage_49213456791_o.jpg')).toBe('49213456791');
      expect(flickrPhotoId('東京タワー_49213456792_o.jpg')).toBe('49213456792');
      expect(flickrPhotoId('v1.2-release_49213456793_o.png')).toBe('49213456793');
    });

    it('finds no id in a name that has none', () => {
      expect(flickrPhotoIdCandidates('holiday.jpg')).toEqual([]);
      expect(flickrPhotoIdCandidates('untitled_o.jpg')).toEqual([]);
      expect(flickrPhotoIdCandidates('zero_0_o.jpg')).toEqual([]);
    });
  });

  describe('parseFlickrDate', () => {
    it('reads the camera’s wall time as UTC', () => {
      expect(parseFlickrDate('2019-05-04 13:22:10')).toBe('2019-05-04T13:22:10.000Z');
      expect(parseFlickrDate('2019-05-04T13:22')).toBe('2019-05-04T13:22:00.000Z');
      expect(parseFlickrDate('2019-05-04')).toBe('2019-05-04T00:00:00.000Z');
    });

    it('reads seconds and milliseconds since 1970, as text or as a number', () => {
      expect(parseFlickrDate('1556976130')).toBe('2019-05-04T13:22:10.000Z');
      expect(parseFlickrDate(1_556_976_130)).toBe('2019-05-04T13:22:10.000Z');
      expect(parseFlickrDate('1556976130000')).toBe('2019-05-04T13:22:10.000Z');
    });

    it('takes Flickr’s unknown date, impossible dates and other types as no date', () => {
      for (const value of ['0000-00-00 00:00:00', '2019-02-31 10:00:00', '2019-13-01', 'yesterday', '', null, {}, []]) {
        expect(parseFlickrDate(value)).toBeUndefined();
      }
    });
  });

  describe('parseFlickrGeo', () => {
    it('reads degrees given as numbers or as text', () => {
      expect(parseFlickrGeo([{ latitude: 37.774929, longitude: -122.419416, accuracy: 16 }])).toEqual({
        latitude: 37.774929,
        longitude: -122.419416,
      });
      expect(parseFlickrGeo([{ latitude: '37.774929', longitude: '-122.419416', accuracy: '16' }])).toEqual({
        latitude: 37.774929,
        longitude: -122.419416,
      });
    });

    it('reads whole numbers of millionths of a degree', () => {
      expect(parseFlickrGeo([{ latitude: 37_774_929, longitude: -122_419_416 }])).toEqual({
        latitude: 37.774929,
        longitude: -122.419416,
      });
      expect(parseFlickrGeo({ latitude: '48858370', longitude: '2294481' })).toEqual({
        latitude: 48.85837,
        longitude: 2.294481,
      });
    });

    it('has no place for an empty list, 0,0, values out of range or odd types', () => {
      for (const value of [
        [],
        undefined,
        null,
        'somewhere',
        [{ latitude: 0, longitude: 0 }],
        [{ latitude: '0', longitude: '0' }],
        [{ latitude: 91.5, longitude: 10.5 }],
        [{ latitude: 'north', longitude: 'west' }],
        [{ latitude: 37.7 }],
        [{ latitude: NaN, longitude: 3 }],
        [42],
      ]) {
        expect(parseFlickrGeo(value)).toBeUndefined();
      }
    });

    it('takes the first usable entry of several', () => {
      expect(parseFlickrGeo([{ latitude: null }, { latitude: 1.5, longitude: 2.5 }])).toEqual({
        latitude: 1.5,
        longitude: 2.5,
      });
    });
  });

  describe('parseFlickrPhoto', () => {
    it('reads the title, description, date, tags, place, privacy and albums', () => {
      const parsed = parseFlickrPhoto(
        photoJson('49213456789', {
          name: 'Sunset over the bay',
          description: 'From the pier.',
          tags: [{ tag: 'sunset', user: '1@N00', date_create: '1556976130' }, { tag: 'bay' }],
          geo: [{ latitude: '37.774929', longitude: '-122.419416', accuracy: '16' }],
          privacy: 'friend & family',
          albums: [{ id: '72157600000000001', title: 'California' }],
        }),
        'photo_49213456789.json',
      );
      expect(parsed).toEqual({
        title: 'Sunset over the bay',
        description: 'From the pier.',
        takenAt: '2019-05-04T13:22:10.000Z',
        latitude: 37.774929,
        longitude: -122.419416,
        tags: ['sunset', 'bay'],
        private: true,
        flickr: { photoId: '49213456789', albums: ['California'], albumIds: [] },
      });
    });

    it('uses the title as the description when Flickr has no description', () => {
      expect(parseFlickrPhoto(photoJson('1', { name: 'Just a title', description: '' }))?.description).toBe(
        'Just a title',
      );
      expect(parseFlickrPhoto(photoJson('1', { name: 'Just a title', description: ' '.repeat(3) }))?.description).toBe(
        'Just a title',
      );
      const untitled = parseFlickrPhoto(photoJson('1', { name: '', description: '' }));
      expect(untitled?.title).toBe('');
      expect(untitled).not.toHaveProperty('description');
    });

    it('keeps unicode titles and descriptions as they are', () => {
      const parsed = parseFlickrPhoto(
        photoJson('2', { name: '東京タワー 🗼', description: 'Été à la plage — «soleil»' }),
      );
      expect(parsed?.title).toBe('東京タワー 🗼');
      expect(parsed?.description).toBe('Été à la plage — «soleil»');
    });

    it('marks everything that is not public as private, and nothing when privacy is not given', () => {
      for (const privacy of ['private', 'friends', 'family', 'friend & family', 'Friends & Family', 'something new']) {
        expect(parseFlickrPhoto(photoJson('3', { privacy }))?.private).toBe(true);
      }
      for (const privacy of ['public', 'Public', ' PUBLIC ', undefined, null, 7, ['private'], { level: 'private' }]) {
        // Only text is read as a privacy level; a number is text too, and is not "public".
        expect(parseFlickrPhoto(photoJson('3', { privacy }))?.private).toBe(privacy === 7 ? true : undefined);
      }
    });

    it('tolerates missing, extra and odd-typed fields', () => {
      const parsed = parseFlickrPhoto(
        {
          id: 49_213_456_789,
          name: 20_190_504,
          description: { text: 'not text' },
          date_taken: ['2019-05-04'],
          tags: ['plain', { tag: 'object' }, { name: 'named' }, { tag: 12 }, null, 5, { tag: '' }, 'plain', 'a/b  c'],
          geo: { latitude: 'x' },
          albums: ['By title', { id: 99 }, { title: 7 }, null, { nothing: true }],
          privacy: null,
          a_field_from_a_newer_export: { nested: [1, 2, 3] },
        },
        'photo_49213456789.json',
      );
      expect(parsed).toEqual({
        title: '20190504',
        description: '20190504',
        tags: ['plain', 'object', 'named', '12', '5', 'a b c'],
        flickr: { photoId: '49213456789', albums: ['By title', '7'], albumIds: ['99'] },
      });
    });

    it('reads tags given as one string, and none when the field is something else', () => {
      expect(parseFlickrPhoto(photoJson('4', { tags: 'holiday' }))?.tags).toEqual(['holiday']);
      expect(parseFlickrPhoto(photoJson('4', { tags: null }))).not.toHaveProperty('tags');
      expect(parseFlickrPhoto(photoJson('4', { tags: {} }))).not.toHaveProperty('tags');
    });

    it('takes the id from the file name when the JSON has none', () => {
      const { id: _id, ...withoutId } = photoJson('5');
      expect(parseFlickrPhoto(withoutId, 'photo_777.json')?.flickr.photoId).toBe('777');
      expect(parseFlickrPhoto(withoutId, 'something.json')).toBeUndefined();
    });

    it('is undefined for JSON that is not an object', () => {
      for (const value of [undefined, null, 'text', 7, [photoJson('6')]]) {
        expect(parseFlickrPhoto(value, 'photo_6.json')).toBeUndefined();
      }
    });
  });

  describe('parseFlickrAlbums', () => {
    it('reads albums with their photos', () => {
      expect(
        parseFlickrAlbums({
          albums: [
            {
              photo_count: '2',
              id: '72157600000000001',
              url: 'https://example.invalid/albums/1',
              title: 'California',
              description: 'West coast',
              photos: ['49213456789', '49213456790', '0'],
            },
          ],
        }),
      ).toEqual([{ id: '72157600000000001', title: 'California', photos: ['49213456789', '49213456790'] }]);
    });

    it('tolerates other shapes: a bare list, numeric ids, photo objects, albums without a title', () => {
      expect(
        parseFlickrAlbums([
          { id: 1, title: 'Numbers', photos: [49_213_456_789, { id: '49213456790' }, null, 'not-an-id'] },
          { id: 2, photos: ['1'] },
          { title: 'No photos' },
          'nonsense',
        ]),
      ).toEqual([
        { id: '1', title: 'Numbers', photos: ['49213456789', '49213456790'] },
        { title: 'No photos', photos: [] },
      ]);
      for (const value of [undefined, null, {}, { albums: 'none' }, 3]) {
        expect(parseFlickrAlbums(value)).toEqual([]);
      }
    });
  });

  describe('parseFlickrJson', () => {
    it('recognises photo and album files by name, in whichever part they are', () => {
      expect(parseFlickrJson('photo_49213456789.json', photoJson('49213456789'))).toMatchObject({
        flickr: { photoId: '49213456789' },
      });
      expect(parseFlickrJson('albums.json', { albums: [{ id: '1', title: 'A', photos: [] }] })).toEqual({
        title: 'albums.json',
        flickr: { albumIndex: [{ id: '1', title: 'A', photos: [] }] },
      });
      expect(parseFlickrJson('albums_part001.json', { albums: [{ id: '1', title: 'A', photos: [] }] })).toMatchObject({
        flickr: { albumIndex: [{ title: 'A' }] },
      });
    });

    it('recognises a photo file by its shape when an export names it differently', () => {
      expect(parseFlickrJson('49213456789.json', photoJson('49213456789'))).toMatchObject({
        flickr: { photoId: '49213456789' },
      });
    });

    it('leaves the export’s other JSON alone', () => {
      expect(
        parseFlickrJson('account_profile.json', { real_name: 'Someone', join_date: '2010-01-01' }),
      ).toBeUndefined();
      expect(parseFlickrJson('contacts_part001.json', { contacts: {} })).toBeUndefined();
      expect(parseFlickrJson('albums.json', { albums: [] })).toBeUndefined();
      expect(parseFlickrJson('photo_1.json', 'broken')).toBeUndefined();
    });
  });

  describe('joinFlickrExport', () => {
    /**
     * An export in three parts: the photos are in `data-1` and `data-2`, and every photo's JSON is in
     * a part other than its photo's: `account` holds most of them and `albums.json`, and one JSON
     * sits in `data-2` beside somebody else's photo.
     */
    const exportParts = (): Record<string, FlickrJoinFile[]> => ({
      'data-1': [
        media('data-1', 'sunset_49213456789_o.jpg'),
        media('data-1', 'my_trip_2019_49213456790_o.jpg'),
        media('data-1', '東京タワー_49213456792_o.jpg'),
      ],
      'data-2': [
        media('data-2', 'beach-clip_49213456791.mp4'),
        media('data-2', 'no-details_49213456799_o.jpg'),
        json('data-2', 'photo_49213456789.json', photoJson('49213456789', { name: 'Sunset', tags: [{ tag: 'sky' }] })),
      ],
      account: [
        json('account', 'account_profile.json', { real_name: 'Someone' }),
        json(
          'account',
          'photo_49213456790.json',
          photoJson('49213456790', {
            name: 'My trip 2019',
            privacy: 'private',
            albums: [{ id: '72157600000000002', title: 'Trips' }],
          }),
        ),
        json('account', 'photo_49213456791.json', photoJson('49213456791', { name: 'Beach clip' })),
        json('account', 'photo_49213456792.json', photoJson('49213456792', { name: '東京タワー' })),
        json('account', 'albums.json', {
          albums: [
            { id: '72157600000000001', title: 'Favourites', photos: ['49213456789', '49213456790', '0'] },
            { id: '72157600000000002', title: 'Trips', photos: ['49213456790', '49213456792'] },
          ],
        }),
      ],
    });

    it('joins photos to JSON that arrived in other parts, and to their albums', () => {
      const parts = exportParts();
      const items = byName(joinFlickrExport([...parts['data-1'], ...parts['data-2'], ...parts.account]));

      expect(items.size).toBe(5);
      expect(items.get('sunset_49213456789_o.jpg')).toEqual({
        fileId: 'data-1:sunset_49213456789_o.jpg',
        name: 'sunset_49213456789_o.jpg',
        candidates: [
          {
            id: 'data-2:photo_49213456789.json',
            path: 'photo_49213456789.json',
            metadata: {
              title: 'Sunset',
              description: 'Sunset',
              takenAt: '2019-05-04T13:22:10.000Z',
              tags: ['sky'],
            },
          },
        ],
        albums: ['Favourites'],
      });
      // The title holds "2019", which is not a photo: the id a JSON names is the one that joins.
      const trip = items.get('my_trip_2019_49213456790_o.jpg')!;
      expect(trip.candidates.map(({ id }) => id)).toEqual(['account:photo_49213456790.json']);
      expect(trip.candidates[0].metadata.private).toBe(true);
      // In two albums; the one its own JSON names and `albums.json` names is listed once.
      expect(trip.albums.toSorted()).toEqual(['Favourites', 'Trips']);
      expect(items.get('beach-clip_49213456791.mp4')!.candidates[0].metadata.title).toBe('Beach clip');
      expect(items.get('東京タワー_49213456792_o.jpg')).toMatchObject({
        candidates: [{ metadata: { title: '東京タワー' } }],
        albums: ['Trips'],
      });
    });

    it('gives the same join whatever order the parts are scanned in', () => {
      const parts = exportParts();
      const orders = [
        ['data-1', 'data-2', 'account'],
        ['account', 'data-2', 'data-1'],
        ['data-2', 'account', 'data-1'],
      ];
      const results = orders.map((order) => {
        const joined = joinFlickrExport(order.flatMap((part) => parts[part]));
        return joined
          .map((item) => ({ ...item, albums: item.albums.toSorted() }))
          .toSorted((a, b) => a.name.localeCompare(b.name));
      });
      expect(results[1]).toEqual(results[0]);
      expect(results[2]).toEqual(results[0]);
    });

    it('still returns a photo whose JSON is missing, without details', () => {
      const parts = exportParts();
      const items = byName(joinFlickrExport(Object.values(parts).flat()));
      expect(items.get('no-details_49213456799_o.jpg')).toEqual({
        fileId: 'data-2:no-details_49213456799_o.jpg',
        name: 'no-details_49213456799_o.jpg',
        candidates: [],
        albums: [],
      });
    });

    it('still finds a photo’s albums when only albums.json knows it', () => {
      const items = joinFlickrExport([
        media('data-1', 'orphan_49213456800_o.jpg'),
        json('account', 'albums.json', { albums: [{ id: '1', title: 'Only here', photos: ['49213456800'] }] }),
      ]);
      expect(items).toEqual([
        {
          fileId: 'data-1:orphan_49213456800_o.jpg',
          name: 'orphan_49213456800_o.jpg',
          candidates: [],
          albums: ['Only here'],
        },
      ]);
    });

    it('resolves an album a photo names only by id through albums.json', () => {
      const items = joinFlickrExport([
        media('data-1', 'a_49213456801_o.jpg'),
        json('account', 'photo_49213456801.json', photoJson('49213456801', { albums: [{ id: '55' }, { id: '56' }] })),
        json('account', 'albums.json', { albums: [{ id: '55', title: 'Resolved', photos: [] }] }),
      ]);
      expect(items[0].albums).toEqual(['Resolved']);
    });

    it('counts the same JSON repeated in two parts once, and keeps both when they disagree', () => {
      const same = joinFlickrExport([
        media('data-1', 'a_49213456802_o.jpg'),
        json('account-1', 'photo_49213456802.json', photoJson('49213456802')),
        json('account-2', 'photo_49213456802.json', photoJson('49213456802')),
      ]);
      expect(same[0].candidates).toHaveLength(1);

      const differing = joinFlickrExport([
        media('data-1', 'a_49213456802_o.jpg'),
        json('account-1', 'photo_49213456802.json', photoJson('49213456802', { name: 'First' })),
        json('account-2', 'photo_49213456802.json', photoJson('49213456802', { name: 'Second' })),
      ]);
      expect(differing[0].candidates.map(({ metadata }) => metadata.title)).toEqual(['First', 'Second']);
    });

    it('joins a name with several numbers to the one the export knows', () => {
      const items = byName(
        joinFlickrExport([
          media('data-1', '20190504_123456_49213456803_o.jpg'),
          media('data-1', '49213456804_2_o.jpg'),
          json('account', 'photo_49213456803.json', photoJson('49213456803', { name: '20190504_123456' })),
          json('account', 'photo_49213456804.json', photoJson('49213456804', { name: 'Second take' })),
        ]),
      );
      expect(items.get('20190504_123456_49213456803_o.jpg')!.candidates[0].metadata.title).toBe('20190504_123456');
      expect(items.get('49213456804_2_o.jpg')!.candidates[0].metadata.title).toBe('Second take');
    });

    it('never gives a photo whose own JSON is missing the details of another photo named in its title', () => {
      const items = byName(
        joinFlickrExport([
          // Titled after another Flickr photo; its own `photo_49213456807.json` is missing.
          media('data-1', 'IMG_49213456806_49213456807_o.jpg'),
          media('data-1', 'other_49213456806_o.jpg'),
          json(
            'account',
            'photo_49213456806.json',
            photoJson('49213456806', { name: 'Other', privacy: 'public', albums: [{ title: 'Trips' }] }),
          ),
          json('account', 'albums.json', { albums: [{ id: '1', title: 'Shared', photos: ['49213456806'] }] }),
        ]),
      );
      expect(items.get('IMG_49213456806_49213456807_o.jpg')).toEqual({
        fileId: 'data-1:IMG_49213456806_49213456807_o.jpg',
        name: 'IMG_49213456806_49213456807_o.jpg',
        candidates: [],
        albums: [],
      });
      expect(items.get('other_49213456806_o.jpg')!.candidates[0].metadata.title).toBe('Other');
      expect(items.get('other_49213456806_o.jpg')!.albums.toSorted()).toEqual(['Shared', 'Trips']);
    });

    it('takes an earlier number in a name only when no other photo’s name ends in it', () => {
      const items = joinFlickrExport([
        media('data-1', 'IMG_49213456808_49213456809_o.jpg'),
        json('account', 'photo_49213456808.json', photoJson('49213456808', { name: 'Only one' })),
      ]);
      expect(items[0].candidates[0].metadata.title).toBe('Only one');
    });

    it('never treats the export’s other JSON, or a file without an id, as a photo’s details', () => {
      const items = joinFlickrExport([
        media('data-1', 'holiday.jpg'),
        json('account', 'account_profile.json', { real_name: 'Someone' }),
        json('account', 'photo_49213456805.json', photoJson('49213456805')),
      ]);
      expect(items).toEqual([{ fileId: 'data-1:holiday.jpg', name: 'holiday.jpg', candidates: [], albums: [] }]);
    });
  });
});
