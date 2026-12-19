return {
  schemaVersion = 3,
  metadataFieldsForPhotos = {
    {
      id = 'assetId',
      title = LOC '$$$/Frameleaf/Metadata/AssetId=Frameleaf Asset ID',
      dataType = 'string',
      searchable = true,
      browsable = true,
      readOnly = true,
    },
    {
      id = 'albumName',
      title = LOC '$$$/Frameleaf/Metadata/Album=Frameleaf Album',
      dataType = 'string',
      searchable = true,
      browsable = true,
      readOnly = true,
    },
    {
      id = 'photoUrl',
      title = LOC '$$$/Frameleaf/Metadata/Url=Frameleaf URL',
      dataType = 'url',
      searchable = true,
      readOnly = true,
    },
    {
      id = 'publishedAt',
      title = LOC '$$$/Frameleaf/Metadata/PublishedAt=Last Synced',
      dataType = 'string',
      searchable = true,
      readOnly = true,
    },
    {
      id = 'syncStatus',
      title = LOC '$$$/Frameleaf/Metadata/SyncStatus=Frameleaf Status',
      dataType = 'enum',
      searchable = true,
      browsable = true,
      readOnly = true,
      values = {
        { value = nil, title = LOC '$$$/Frameleaf/Metadata/Status/None=Not synced' },
        { value = 'published', title = LOC '$$$/Frameleaf/Metadata/Status/Published=Published' },
        { value = 'imported', title = LOC '$$$/Frameleaf/Metadata/Status/Imported=Imported' },
      },
    },
    {
      id = 'developHash',
      dataType = 'string',
      searchable = false,
      browsable = false,
      readOnly = true,
    },
    -- What each published collection last sent for the photo (Util.publishRecord).
    {
      id = 'publishRecords',
      dataType = 'string',
      searchable = false,
      browsable = false,
      readOnly = true,
    },
  },
}
