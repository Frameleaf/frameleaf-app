import { getFrameleafSchema } from 'src/schema/frameleaf-schema.js';

describe('large-library schema, trigger, and index hygiene', () => {
  const schema = getFrameleafSchema();
  const table = (name: string) => {
    const found = schema.tables.find((entry) => entry.name === name);
    expect(found).toBeDefined();
    return found!;
  };
  const fn = (name: string) => {
    const found = schema.functions.find((entry) => entry.name === name);
    expect(found).toBeDefined();
    return found!;
  };

  it('adds partial Trash, map viewport, queue holdsDirty, and producerAdmissionKey FK indexes', () => {
    const assetIndexes = table('asset').indexes;
    expect(assetIndexes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'asset_owner_deleted_at_idx',
          columnNames: ['ownerId', 'deletedAt', 'id'],
          where: '("deletedAt" IS NOT NULL)',
        }),
        expect.objectContaining({
          name: 'asset_status_non_active_idx',
          columnNames: ['status', 'ownerId', 'id'],
          where: "(status <> 'active'::assets_status_enum)",
        }),
      ]),
    );

    expect(table('asset_exif').indexes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'asset_exif_lat_lon_idx',
          columnNames: ['latitude', 'longitude', 'assetId'],
          where: '((latitude IS NOT NULL) AND (longitude IS NOT NULL))',
        }),
      ]),
    );

    expect(table('job_run').indexes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'job_run_holds_dirty_idx',
          columnNames: ['createdAt', 'id'],
          where: "((selection ->> 'holdsDirty'::text) = 'true'::text)",
        }),
      ]),
    );

    for (const [tableName, indexName] of [
      ['smart_search', 'smart_search_producer_admission_key_idx'],
      ['smart_search_description', 'smart_search_description_producer_admission_key_idx'],
      ['video_moment_frame_embedding', 'video_moment_frame_embedding_producer_admission_key_idx'],
    ] as const) {
      expect(table(tableName).indexes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: indexName,
            columnNames: ['producerAdmissionKey'],
          }),
        ]),
      );
    }
  });

  it('prunes strictly prefix-redundant indexes and partializes NULL-heavy indexes', () => {
    expect(table('asset_file').indexes.map((i) => i.name)).not.toContain('asset_file_assetId_idx');
    expect(table('album_asset').indexes.map((i) => i.name)).not.toContain('album_asset_albumId_idx');
    expect(table('tag_asset').indexes.map((i) => i.name)).not.toContain('tag_asset_assetId_tagId_idx');
    expect(table('tag_asset').indexes.map((i) => i.name)).not.toContain('tag_asset_assetId_idx');
    expect(table('asset').indexes.map((i) => i.name)).not.toContain('asset_ownerId_idx');

    for (const [tableName, indexName, where] of [
      ['asset', 'asset_duplicateId_idx', '("duplicateId" IS NOT NULL)'],
      ['asset', 'asset_stackId_idx', '("stackId" IS NOT NULL)'],
      ['asset', 'asset_livePhotoVideoId_idx', '("livePhotoVideoId" IS NOT NULL)'],
      ['asset', 'asset_physicalOriginalFileId_idx', '("physicalOriginalFileId" IS NOT NULL)'],
      ['asset_face', 'asset_face_correctedAt_idx', '("correctedAt" IS NOT NULL)'],
      ['asset_exif', 'IDX_asset_exif_gist_earthcoord', '((latitude IS NOT NULL) AND (longitude IS NOT NULL))'],
    ] as const) {
      expect(table(tableName).indexes).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: indexName, where })]),
      );
    }
  });

  it('scopes hot triggers to inspected columns and avoids avoidable writes/locks in trigger functions', () => {
    expect(table('asset_job_status').triggers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'connect_event_metadata_ready',
          definition:
            'CREATE TRIGGER connect_event_metadata_ready AFTER INSERT OR UPDATE OF "metadataExtractedAt" ON public.asset_job_status FOR EACH ROW EXECUTE FUNCTION connect_event_asset_ready()',
        }),
      ]),
    );
    expect(table('asset_file').triggers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'connect_event_asset_file_ready',
          definition:
            'CREATE TRIGGER connect_event_asset_file_ready AFTER INSERT OR UPDATE OF "assetId", type, path, "isEdited" ON public.asset_file FOR EACH ROW EXECUTE FUNCTION connect_event_asset_ready()',
        }),
      ]),
    );
    expect(table('asset_exif').triggers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'asset_exif_landmark_match_update',
          definition:
            'CREATE TRIGGER asset_exif_landmark_match_update AFTER UPDATE OF latitude, longitude ON public.asset_exif FOR EACH ROW EXECUTE FUNCTION asset_exif_landmark_match()',
        }),
      ]),
    );

    expect(fn('connect_event_asset_ready').expression).toContain(
      'IF EXISTS (SELECT 1 FROM connect_asset_ready WHERE "assetId"=NEW."assetId") THEN RETURN NEW; END IF;',
    );
    expect(fn('connect_event_append').expression).toContain('IF NOT FOUND THEN');
    expect(fn('connect_event_album_added').expression).toContain('IF NOT FOUND THEN');
    expect(fn('asset_exif_landmark_match').expression).toContain("IF TG_OP <> 'INSERT' THEN");
  });
});
