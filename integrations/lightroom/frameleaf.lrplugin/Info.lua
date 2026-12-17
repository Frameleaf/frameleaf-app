return {
  LrSdkVersion = 13.0,
  LrSdkMinimumVersion = 13.0,
  LrToolkitIdentifier = 'net.frameleaf.connect',
  LrPluginName = LOC '$$$/Frameleaf/PluginName=Frameleaf',
  LrPluginInfoUrl = 'https://frameleaf.app/docs/using/lightroom/',
  LrExportServiceProvider = {
    title = LOC '$$$/Frameleaf/ServiceTitle=Frameleaf',
    file = 'PublishServiceProvider.lua',
  },
  LrMetadataProvider = 'MetadataDefinition.lua',
  LrMetadataTagsetFactory = 'MetadataTagset.lua',
  LrLibraryMenuItems = {
    {
      title = LOC '$$$/Frameleaf/Menu/Import=Import from Frameleaf…',
      file = 'ImportFromFrameleaf.lua',
    },
    {
      title = LOC '$$$/Frameleaf/Menu/SyncPicks=Sync Client Picks & Ratings…',
      file = 'SyncFromFrameleaf.lua',
    },
    {
      title = LOC '$$$/Frameleaf/Menu/Relink=Relink Existing Frameleaf Photos…',
      file = 'RelinkPhotos.lua',
    },
    {
      title = LOC '$$$/Frameleaf/Menu/CopyAlbumLink=Copy Frameleaf Album Link',
      file = 'CopyAlbumLink.lua',
    },
    {
      title = LOC '$$$/Frameleaf/Menu/OpenLibrary=Open Frameleaf Library',
      file = 'OpenLibrary.lua',
    },
  },
  -- Receives lightroom://net.frameleaf.connect/oauth/callback after consent.
  URLHandler = 'URLHandler.lua',
  -- Stamped by scripts/package.sh from the repository version.
  VERSION = { major = 0, minor = 0, revision = 0, display = 'development' },
}
