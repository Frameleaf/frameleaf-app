import {
  ICloudRecord,
  faceBoxIoU,
  iCloudAddedBy,
  iCloudContributors,
  iCloudPhotoDetails,
  parseICloudAlbum,
  parseICloudFaceCrop,
  parseICloudPerson,
  parseICloudRelation,
  resourceFingerprint,
  resourcesForICloudAsset,
  sanitizeICloudFields,
  selectBurstPrimary,
} from 'src/utils/icloud-records.js';

// Redacted shapes from rclone v1.75.1 photos_test.go TestBuildPhotos/TestGetAlbums.
const field = (value: unknown) => ({ value });
const resource = (size: number, fileChecksum: string) =>
  field({ size, fileChecksum, downloadURL: 'https://asset.icloud-content.com/ephemeral?token=private' });
const master: ICloudRecord = {
  recordName: 'master-123',
  recordType: 'CPLMaster',
  recordChangeTag: 'master-revision-1',
  fields: {
    filenameEnc: { value: Buffer.from('IMG_0001.HEIC').toString('base64'), type: 'ENCRYPTED_BYTES' },
    itemType: field('public.heic'),
    resOriginalRes: resource(1024, 'original-sha'),
    resOriginalVidComplRes: resource(2048, 'motion-sha'),
    resOriginalAltRes: resource(4096, 'raw-sha'),
    resOriginalAltFileType: field('com.adobe.raw-image'),
  },
};
const asset: ICloudRecord = {
  recordName: 'asset-123',
  recordType: 'CPLAsset',
  recordChangeTag: 'asset-revision-1',
  fields: {
    masterRef: field({ recordName: 'master-123' }),
    assetDate: field(1_700_000_000_000),
    addedDate: field(1_700_000_001_000),
    isFavorite: field(1),
    isHidden: field(true),
    adjustmentType: field('com.apple.photo'),
    resJPEGFullRes: resource(512, 'edited-sha'),
    resJPEGFullFileType: field('public.jpeg'),
    resVidFullRes: resource(1536, 'edited-video-sha'),
    resVidFullFileType: field('public.mpeg-4'),
  },
};

describe('iCloud raw record normalization', () => {
  it('preserves original, motion, RAW and both render identities without source URLs', () => {
    const resources = resourcesForICloudAsset(asset, master);
    expect(resources.map(({ role }) => role)).toEqual(['original', 'motion', 'raw', 'edited-image', 'edited-video']);
    expect(resources.map(({ recordId }) => recordId)).toEqual([
      'master-123',
      'master-123',
      'master-123',
      'asset-123',
      'asset-123',
    ]);
    for (const item of resources) {
      expect(item.sourceAssetId).toBe('asset-123');
      expect(item.source).toMatchObject({
        sourceAssetId: 'asset-123',
        sourceMasterId: 'master-123',
        assetRecordChangeTag: 'asset-revision-1',
        masterRecordChangeTag: 'master-revision-1',
        fileCreatedAt: '2023-11-14T22:13:20.000Z',
        isFavorite: true,
        isHidden: true,
      });
      expect(JSON.stringify(item.source)).not.toContain('https://');
      expect(JSON.stringify(item.source)).not.toContain('private');
    }
    expect(resources.map(({ source }) => source.type)).toEqual(['IMAGE', 'VIDEO', 'IMAGE', 'IMAGE', 'VIDEO']);
    expect(resources.map(({ source }) => source.originalFileName)).toEqual([
      'IMG_0001.HEIC',
      'IMG_0001.MOV',
      'IMG_0001.dng',
      'IMG_0001-edited.jpg',
      'IMG_0001-edited.mp4',
    ]);
    expect(resources[0].expectedSize).toBe(1024);
  });

  it('keeps two assets and their edits distinct even when master and bytes match', () => {
    const sibling = { ...asset, recordName: 'asset-456', recordChangeTag: 'asset-revision-2' };
    const first = resourcesForICloudAsset(asset, master);
    const second = resourcesForICloudAsset(sibling, master);
    expect(first[0].fingerprint).toBe(second[0].fingerprint);
    expect(first[0].sourceAssetId).not.toBe(second[0].sourceAssetId);
    expect(first[3].fingerprint).toBe(second[3].fingerprint);
    expect(first[3].recordId).not.toBe(second[3].recordId);
    expect(second[3].source.assetRecordChangeTag).toBe('asset-revision-2');
  });

  it('defers missing/mismatched masters to the caller database join but keeps known renders', () => {
    expect(resourcesForICloudAsset(asset).map(({ role }) => role)).toEqual(['edited-image', 'edited-video']);
    expect(resourcesForICloudAsset(asset, { ...master, recordName: 'another-master' })).toHaveLength(2);
    expect(resourcesForICloudAsset(asset, master)).toHaveLength(5);
    expect(resourcesForICloudAsset(master)).toEqual([]);
    expect(resourcesForICloudAsset({ ...asset, deleted: true }, master)).toEqual([]);
    expect(resourcesForICloudAsset({ ...asset, fields: { ...asset.fields, isDeleted: field(1) } }, master)).toEqual([]);
  });

  it('retains resource work after signed URL sanitation, rejects invalid size, and does not invent missing metadata', () => {
    const sanitizedMaster = { ...master, fields: sanitizeICloudFields(master.fields) };
    expect(resourcesForICloudAsset(asset, sanitizedMaster)[0].fingerprint).toBe(
      resourcesForICloudAsset(asset, master)[0].fingerprint,
    );
    const minimal: ICloudRecord = {
      recordName: 'asset-minimal',
      recordType: 'CPLAsset',
      fields: { adjustmentType: field('com.apple.photo'), resJPEGFullRes: resource(4, 'sha') },
    };
    const item = resourcesForICloudAsset(minimal)[0];
    expect(item.source).not.toHaveProperty('fileCreatedAt');
    expect(item.source).not.toHaveProperty('originalFileName');
    expect(item.source).not.toHaveProperty('caption');
    expect(
      resourcesForICloudAsset({ ...minimal, fields: { ...minimal.fields, resJPEGFullRes: resource(-1, 'sha') } }),
    ).toEqual([]);
    expect(
      resourcesForICloudAsset({
        ...minimal,
        fields: { ...minimal.fields, adjustmentType: field('com.apple.video.slomo') },
      }),
    ).toEqual([]);
  });

  it('extracts edited Live Photo motion (resVidComplRes) only when paired with an edited still (resJPEGFullRes)', () => {
    const editedLive: ICloudRecord = {
      ...asset,
      fields: {
        ...asset.fields,
        resVidComplRes: resource(1024, 'edited-motion-sha'),
        resVidComplFileType: field('com.apple.quicktime-movie'),
      },
    };
    const resources = resourcesForICloudAsset(editedLive, master);
    const editedMotion = resources.find(({ role }) => role === 'edited-motion');
    expect(editedMotion).toMatchObject({
      recordId: 'asset-123',
      resourceKey: 'resVidComplRes',
      role: 'edited-motion',
      expectedSize: 1024,
      source: {
        type: 'VIDEO',
        originalFileName: 'IMG_0001-edited.MOV',
      },
    });

    // Without resJPEGFullRes, an orphaned resVidComplRes is not emitted.
    const withoutStill: ICloudRecord = {
      recordName: 'asset-orphan-motion',
      recordType: 'CPLAsset',
      fields: {
        adjustmentType: field('com.apple.photo'),
        resVidComplRes: resource(1024, 'edited-motion-sha'),
      },
    };
    expect(resourcesForICloudAsset(withoutStill)).toEqual([]);
  });

  it('strips nested credentials and URL values without losing source references or revisions', () => {
    expect(
      sanitizeICloudFields({
        recordName: 'source-id',
        recordChangeTag: 'revision-1',
        masterRef: field({ recordName: 'master-id' }),
        payload: [{ token: 'secret', fields: { Cookie: 'private', url: 'private', ordinary: 'https://private.test' } }],
        password: 'private',
      }),
    ).toEqual({
      recordName: 'source-id',
      recordChangeTag: 'revision-1',
      masterRef: field({ recordName: 'master-id' }),
      payload: [{ fields: {} }],
    });
  });

  it('matches the Go canonical fixture across JSONB key reordering, nested URL refresh and stable revision changes', () => {
    const descriptor = {
      size: 3,
      nested: { z: 2, a: '<&>\u{2028}', 2: 'two', 10: 'ten', downloadURL: 'old', accessToken: 'secret' },
      fileChecksum: 'abc',
      downloadURL: 'old',
      expiresAt: 100,
      password: 'private',
      cookies: 'private',
      arbitrary: 'https://signed-url.test/private',
    };
    const expected = '8839c995f94ca1d27ae4346d4d5ceb1b4bb2e750637b61864ebc78632f5c7b11';
    expect(resourceFingerprint(descriptor)).toBe(expected);
    expect(resourceFingerprint(sanitizeICloudFields(descriptor))).toBe(expected);
    expect(
      resourceFingerprint({
        fileChecksum: 'abc',
        nested: { 10: 'ten', 2: 'two', a: '<&>\u{2028}', z: 2, downloadURL: 'new' },
        size: 3,
      }),
    ).toBe(expected);
    expect(resourceFingerprint({ ...descriptor, fileChecksum: 'changed' })).not.toBe(expected);
    expect(resourceFingerprint({ ...descriptor, revision: '2' })).not.toBe(expected);
  });

  it('preserves albums with equal names, parent IDs, folders and deleted flags and skips smart pseudo albums', () => {
    const album: ICloudRecord = {
      recordName: 'album-1',
      recordType: 'CPLAlbum',
      recordChangeTag: 'album-revision-1',
      fields: { albumNameEnc: field(Buffer.from('Trip').toString('base64')), parentId: field('folder-1') },
    };
    expect(parseICloudAlbum(album)).toMatchObject({
      sourceId: 'album-1',
      parentSourceId: 'folder-1',
      name: 'Trip',
      deleted: false,
    });
    expect(parseICloudAlbum({ ...album, recordName: 'album-2' })).toMatchObject({ sourceId: 'album-2', name: 'Trip' });
    expect(
      parseICloudAlbum({ ...album, fields: { ...album.fields, albumType: field(3), isDeleted: field(1) } }),
    ).toMatchObject({ deleted: true, source: { isFolder: true } });
    expect(parseICloudAlbum({ ...album, fields: { isDeleted: field(true) } })).toMatchObject({
      sourceId: 'album-1',
      name: '',
      deleted: true,
    });
    expect(parseICloudAlbum({ ...album, deleted: true, fields: {} })).toMatchObject({
      sourceId: 'album-1',
      deleted: true,
    });
    expect(parseICloudAlbum({ ...album, recordType: 'SmartAlbum' })).toBeUndefined();
    expect(parseICloudAlbum({ ...album, recordName: '----Root-Folder----' })).toBeUndefined();
    expect(parseICloudAlbum({ ...album, fields: { albumNameEnc: field('not base64!') } })).toBeUndefined();
    expect(parseICloudAlbum({ ...album, fields: { albumNameEnc: { type: 'STRING', value: 'Café' } } })?.name).toBe(
      'Café',
    );
  });
});

describe('iCloud photo details (FL-1953)', () => {
  const enc = (text: string) => ({ value: Buffer.from(text).toString('base64'), type: 'ENCRYPTED_BYTES' });
  // binary plists: { lat: 51.0447, lon: -114.0719, alt, speed, timestamp } and ['Beach', 'Été', '日本', …]
  const location = {
    value:
      'YnBsaXN0MDDVAQIDBAUGBwgJClNhbHRTbGF0U2xvblVzcGVlZFl0aW1lc3RhbXAjQJBWAAAAAAAjQEmFuLrHEMsjwFyEmgJ1JUYjAAAAAAAAAAAjQcdstEAgAAAIExcbHyUvOEFKUwAAAAAAAAEBAAAAAAAAAAsAAAAAAAAAAAAAAAAAAABc',
    type: 'ENCRYPTED_BYTES',
  };
  const keywords = {
    value:
      'YnBsaXN0MDCkAQIDBFVCZWFjaGMAyQB0AOliZeVnLF8QHWEga2V5d29yZCBsb25nZXIgdGhhbiBmaWZ0ZWVuCA0TGh8AAAAAAAABAQAAAAAAAAAFAAAAAAAAAAAAAAAAAAAAPw==',
    type: 'ENCRYPTED_BYTES',
  };

  it('reads every field', () => {
    expect(
      iCloudPhotoDetails({
        captionEnc: enc('Sunset'),
        extendedDescEnc: enc('Over the bay'),
        locationV2Enc: location,
        timeZoneOffset: field(19_800),
        keywordsEnc: keywords,
        rating: field(4),
      }),
    ).toEqual({
      description: 'Sunset\nOver the bay',
      location: { latitude: 51.0447, longitude: -114.0719 },
      timeZone: 'UTC+5:30',
      keywords: ['Beach', 'Été', '日本', 'a keyword longer than fifteen'],
      rating: 4,
    });
  });

  it('uses whichever of title and caption exists', () => {
    expect(iCloudPhotoDetails({ captionEnc: enc('Only a title') })?.description).toBe('Only a title');
    expect(iCloudPhotoDetails({ extendedDescEnc: enc('Only a caption') })?.description).toBe('Only a caption');
    expect(iCloudPhotoDetails({ captionEnc: enc('  ') })?.description).toBeNull();
  });

  it('falls back from locationV2Enc to locationEnc to the plain coordinate fields', () => {
    expect(iCloudPhotoDetails({ locationEnc: location })?.location).toEqual({
      latitude: 51.0447,
      longitude: -114.0719,
    });
    expect(
      iCloudPhotoDetails({
        locationV2Enc: enc('not a plist'),
        locationLatitude: field(-33.86),
        locationLongitude: field(151.2),
      })?.location,
    ).toEqual({ latitude: -33.86, longitude: 151.2 });
  });

  it('ignores 0,0, out-of-range places, odd offsets and a rating of 0', () => {
    expect(
      iCloudPhotoDetails({
        locationLatitude: field(0),
        locationLongitude: field(0),
        timeZoneOffset: field(61),
        rating: field(0),
      }),
    ).toEqual({ description: null, location: null, timeZone: null, keywords: [], rating: null });
    expect(iCloudPhotoDetails({ locationLatitude: field(91), locationLongitude: field(10) })?.location).toBeNull();
    expect(iCloudPhotoDetails({ timeZoneOffset: field(0) })?.timeZone).toBe('UTC+0');
    expect(iCloudPhotoDetails({ timeZoneOffset: field(-25_200) })?.timeZone).toBe('UTC-7');
    expect(iCloudPhotoDetails(undefined)).toBeUndefined();
  });

  it('keeps every field through sanitizing', () => {
    const fields = { captionEnc: enc('t'), locationV2Enc: location, keywordsEnc: keywords, timeZoneOffset: field(0) };
    expect(sanitizeICloudFields(fields)).toEqual(fields);
  });
});

describe('iCloud photo-in-album changes (FL-1954)', () => {
  it('reads a live, a soft-deleted and a hard-deleted relation', () => {
    const fields = { itemId: { value: 'asset' }, containerId: { value: 'album' } };
    expect(parseICloudRelation({ recordName: 'asset-IN-album', recordType: 'CPLContainerRelation', fields })).toEqual({
      sourceAlbumId: 'album',
      sourceAssetId: 'asset',
      present: true,
    });
    expect(
      parseICloudRelation({
        recordName: 'asset-IN-album',
        recordType: 'CPLContainerRelation',
        fields: { ...fields, isDeleted: { value: 1 } },
      }),
    ).toMatchObject({ present: false });
    // a hard delete has no type or fields: the ids come from the name, the album id after the last -IN-
    expect(parseICloudRelation({ recordName: 'a-IN-b-IN-album', deleted: true, fields: {} })).toEqual({
      sourceAlbumId: 'album',
      sourceAssetId: 'a-IN-b',
      present: false,
    });
  });

  it('ignores other records and names it cannot read', () => {
    expect(parseICloudRelation({ recordName: 'asset', recordType: 'CPLAsset', fields: {} })).toBeUndefined();
    expect(parseICloudRelation({ recordName: 'asset', deleted: true, fields: {} })).toBeUndefined();
    expect(parseICloudRelation({ recordName: '-IN-album', deleted: true, fields: {} })).toBeUndefined();
  });
});

describe('iCloud Shared Library contributors (FL-1957)', () => {
  const reference = (recordName: string) => ({
    recordName,
    action: 'NONE',
    zoneID: { zoneName: 'SharedSync-1', ownerRecordName: '_owner' },
  });
  const contributors = (...ids: string[]) => ({ type: 'REFERENCE_LIST', value: ids.map((id) => reference(id)) });

  it('reads the Apple user record ids, once each, and nothing else', () => {
    expect(iCloudContributors({ contributors: contributors('_me', '_partner', '_me') })).toEqual(['_me', '_partner']);
    expect(iCloudContributors({ contributors: field(['_plain', '', 'no-underscore', 7, null]) })).toEqual(['_plain']);
    expect(iCloudContributors({ contributors: field('_me') })).toEqual([]);
    expect(iCloudContributors({ contributors: contributors('__defaultOwner__', '_me') })).toEqual(['_me']);
    expect(iCloudContributors({})).toEqual([]);
    expect(iCloudContributors(undefined)).toEqual([]);
  });

  it('keeps them on every resource, from the asset or else the master', () => {
    const shared = { ...asset, fields: { ...asset.fields, contributors: contributors('_partner') } };
    const sharedMaster = { ...master, fields: { ...master.fields, contributors: contributors('_me') } };
    const resources = resourcesForICloudAsset(shared, sharedMaster);
    expect(resources.length).toBeGreaterThan(1);
    for (const item of resources) {
      expect(item.source.contributors).toEqual(['_partner']);
    }
    expect(resourcesForICloudAsset(asset, sharedMaster)[0].source.contributors).toEqual(['_me']);
    expect(resourcesForICloudAsset(asset, master)[0].source).not.toHaveProperty('contributors');
  });

  it('survives sanitizing', () => {
    const fields = { contributors: contributors('_me') };
    expect(sanitizeICloudFields(fields)).toEqual(fields);
  });

  it('names only the connected account', () => {
    expect(iCloudAddedBy(['_me'], '_me')).toBe('me');
    expect(iCloudAddedBy(['_partner', '_me'], '_me')).toBe('me');
    expect(iCloudAddedBy(['_partner'], '_me')).toBe('other');
    expect(iCloudAddedBy([], '_me')).toBeUndefined();
    expect(iCloudAddedBy(['_me'], undefined)).toBeUndefined();
    expect(iCloudAddedBy(['_me'], '__defaultOwner__')).toBeUndefined();
  });
});

describe('iCloud burst metadata and primary selection', () => {
  it('extracts burstId and burstFlags onto resources while rejecting invalid values', () => {
    const burstAsset = {
      ...asset,
      fields: {
        ...asset.fields,
        burstId: { type: 'STRING', value: 'BURST-42' },
        burstFlags: { type: 'INT64', value: 6 },
      },
    };
    const items = resourcesForICloudAsset(burstAsset, master);
    expect(items.length).toBeGreaterThan(0);
    for (const item of items) {
      expect(item.source.burstId).toBe('BURST-42');
      expect(item.source.burstFlags).toBe(6);
    }

    const badBurst = {
      ...asset,
      fields: {
        ...asset.fields,
        burstId: { type: 'STRING', value: 'bad\0id' },
        burstFlags: { type: 'INT64', value: -1 },
      },
    };
    const badItems = resourcesForICloudAsset(badBurst, master);
    expect(badItems[0].source).not.toHaveProperty('burstId');
    expect(badItems[0].source).not.toHaveProperty('burstFlags');
  });

  it('picks user-picked (0x02) over auto-picked (0x04) over selected (0x08) over capture date', () => {
    expect(
      selectBurstPrimary([
        { assetId: 'a1', burstFlags: 0x04, fileCreatedAt: '2026-01-01T00:00:00.000Z' },
        { assetId: 'a2', burstFlags: 0x02, fileCreatedAt: '2026-01-01T00:00:01.000Z' },
        { assetId: 'a3', burstFlags: 0x08, fileCreatedAt: '2026-01-01T00:00:02.000Z' },
      ]),
    ).toBe('a2');
    expect(
      selectBurstPrimary([
        { assetId: 'a1', burstFlags: 0x08, fileCreatedAt: '2026-01-01T00:00:00.000Z' },
        { assetId: 'a2', burstFlags: 0x04, fileCreatedAt: '2026-01-01T00:00:01.000Z' },
      ]),
    ).toBe('a2');
    expect(
      selectBurstPrimary([
        { assetId: 'b', fileCreatedAt: '2026-01-01T00:00:02.000Z' },
        { assetId: 'a', fileCreatedAt: '2026-01-01T00:00:01.000Z' },
      ]),
    ).toBe('a');
  });
});

describe('iCloud People and FaceCrop parsing and IoU geometry', () => {
  it('parses CPLPerson and CPLFaceCrop records cleanly', () => {
    expect(
      parseICloudPerson({
        recordName: 'person-1',
        recordType: 'CPLPerson',
        fields: {
          fullName: { type: 'STRING', value: '  Ada Lovelace  ' },
          personType: { type: 'INT64', value: 1 },
          isFavorite: { type: 'INT64', value: 1 },
        },
      }),
    ).toEqual({
      personId: 'person-1',
      fullName: 'Ada Lovelace',
      personType: 1,
      isFavorite: true,
      deleted: false,
    });

    expect(
      parseICloudFaceCrop({
        recordName: 'crop-1',
        recordType: 'CPLFaceCrop',
        fields: {
          personIdentifier: { type: 'STRING', value: 'person-1' },
          assetIdentifier: { type: 'STRING', value: 'asset-1' },
          positionX: { type: 'DOUBLE', value: 0.5 },
          positionY: { type: 'DOUBLE', value: 0.7 },
          size: { type: 'DOUBLE', value: 0.2 },
        },
      }),
    ).toEqual({
      faceCropId: 'crop-1',
      personId: 'person-1',
      sourceAssetId: 'asset-1',
      x: 0.5,
      y: 0.7,
      size: 0.2,
      deleted: false,
    });
  });

  it('computes accurate IoU converting Vision bottom-left center coordinates to pixel boxes', () => {
    const exact = faceBoxIoU(
      { x: 0.5, y: 0.7, size: 0.2 },
      {
        imageWidth: 1000,
        imageHeight: 1000,
        boundingBoxX1: 400,
        boundingBoxY1: 200,
        boundingBoxX2: 600,
        boundingBoxY2: 400,
      },
    );
    expect(exact).toBeCloseTo(1, 5);

    const disjoint = faceBoxIoU(
      { x: 0.1, y: 0.9, size: 0.1 },
      {
        imageWidth: 1000,
        imageHeight: 1000,
        boundingBoxX1: 700,
        boundingBoxY1: 700,
        boundingBoxX2: 900,
        boundingBoxY2: 900,
      },
    );
    expect(disjoint).toBe(0);
  });
});
