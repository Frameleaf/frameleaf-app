-- Publishing, linking, importing and commenting against a fake Lightroom SDK and a recording Connect client.
package.path = 'frameleaf.lrplugin/?.lua;' .. package.path

local LIB = 'https://photos.example.test'
local DIR = 'frameleaf.lrplugin/'

describe('the plug-in in Lightroom', function()
  local Util, calls, uploads, files, catalog, saved, tasks, assets, refuse, choices

  local function photo(fields)
    local p = { raw = {}, formatted = {}, props = {}, develop = { Exposure = 0 }, localIdentifier = fields.id or 1 }
    for k, v in pairs(fields) do p[k] = v end
    function p:getRawMetadata(key) return self.raw[key] end
    function p:getFormattedMetadata(key) return self.formatted[key] end
    function p:getPropertyForPlugin(_, key) return self.props[key] end
    function p:setPropertyForPlugin(_, key, value) self.props[key] = value end
    function p:getDevelopSettings() return self.develop end
    return p
  end

  local function runTasks()
    while #tasks > 0 do table.remove(tasks, 1)() end
  end

  before_each(function()
    calls, uploads, files, tasks, assets, refuse, choices = {}, {}, {}, {}, {}, nil, {}
    _G.LOC = function(s) return (s:gsub('^%$%$%$/[^=]*=', '')) end
    _G._PLUGIN = { id = 'net.frameleaf.lightroom' }
    catalog = { photos = {}, sources = {} }
    function catalog:withPrivateWriteAccessDo(fn) fn() end
    function catalog:withWriteAccessDo(_, fn) fn() end
    function catalog:getActiveSources() return self.sources end
    function catalog:getTargetPhotos() return self.photos end
    function catalog:findPhotosWithProperty() return self.photos end
    function catalog:findPhotoByPath(path)
      for _, p in ipairs(self.photos) do if p.raw.path == path then return p end end
    end
    function catalog:addPhoto(path)
      local added = photo({ raw = { path = path } })
      self.photos[#self.photos + 1] = added
      return added
    end
    local dialog = { addObserver = function() end }
    local view = setmetatable({}, { __index = function() return function() return {} end end })
    local progress = { isCanceled = function() return false end }
    for _, name in ipairs({ 'setPortionComplete', 'setCaption', 'done' }) do progress[name] = function() end end
    local sdk = {
      LrApplication = { activeCatalog = function() return catalog end },
      LrBinding = { makePropertyTable = function() return dialog end },
      LrDialogs = {
        message = function(_, text) calls[#calls + 1] = { 'message', text } end,
        -- The dialog loads the albums, then the person chooses.
        presentModalDialog = function()
          runTasks()
          for k, v in pairs(choices) do dialog[k] = v end
          return 'ok'
        end,
      },
      LrFileUtils = {
        delete = function(path) files[path] = nil end,
        exists = function(path) return files[path] ~= nil end,
        move = function(from, to) files[to], files[from] = files[from], nil end,
        chooseUniqueFileName = function(path) return path end,
        fileAttributes = function() return { fileModificationDate = 0 } end,
      },
      LrFunctionContext = { callWithContext = function(_, fn) fn({}) end },
      LrHttp = {},
      LrPathUtils = { child = function(a, b) return a .. '/' .. b end, parent = function() return '/' end, getStandardFilePath = function() return '/' end },
      LrProgressScope = function() return progress end,
      LrTasks = { pcall = pcall, sleep = function() end, startAsyncTask = function(fn) tasks[#tasks + 1] = fn end },
      LrView = { bind = function(v) return v end, share = function(v) return v end, osFactory = function() return view end },
    }
    _G.import = function(name) return assert(sdk[name], name) end
    package.loaded.Util = nil
    Util = require('Util')
    saved = package.loaded.Connect
    local Connect = {
      isConnected = function() return true end,
      session = function() return {} end,
      capabilities = function() return { scopes = { 'tags:write', 'photos:replace' } } end,
      kindOf = function() end,
      messageOf = tostring,
      knownLibraries = function() return { LIB } end,
      lastLibrary = function() return LIB end,
      writableAlbums = function() return { { id = 'first', name = 'A' }, { id = 'album-2', name = 'B' } } end,
      readableAlbums = function() return { { id = 'album-1', name = 'A' } } end,
      importedAssetIds = function() return { 'deleted-since' } end,
      addImportedAssetIds = function(_, _, ids) calls[#calls + 1] = { 'imported', ids } end,
      albumAssets = function() return { items = assets } end,
      downloadRendition = function(_, id, _, path)
        files[path] = id
        return 'application/octet-stream', 'cr3'
      end,
      upload = function(_, opts)
        uploads[#uploads + 1] = opts
        return { assetId = opts.replaceAssetId or ('asset-' .. #uploads) }
      end,
    }
    for _, name in ipairs({ 'updateAsset', 'addAssets', 'replaceTags', 'addTags', 'createAssetComment' }) do
      Connect[name] = function(_, ...)
        if refuse and refuse(name, ...) then error('refused', 0) end
        calls[#calls + 1] = { name, ... }
      end
    end
    package.loaded.Connect = Connect
  end)

  after_each(function() package.loaded.Connect = saved end)

  local function called(name)
    local out = {}
    for _, call in ipairs(calls) do if call[1] == name then out[#out + 1] = call end end
    return out
  end

  -- Publishes `p` in `collection` as Lightroom does, and returns what was uploaded and the metadata that was sent.
  local function publish(p, collection, extra)
    package.loaded.PublishServiceProvider = nil
    local provider = require('PublishServiceProvider')
    local settings = {
      libraryUrl = LIB, republishMode = 'replace', metadataOnlyRepublish = true, maxConcurrentUploads = 1,
      LR_format = 'JPEG', LR_jpeg_quality = 0.8,
    }
    for k, v in pairs(extra or {}) do settings[k] = v end
    local rendition = { photo = p, publishedPhotoId = collection.published }
    function rendition:skipRender() self.skipped = true end
    function rendition:waitForRender() return true, '/tmp/render.jpg' end
    function rendition:recordPublishedPhotoId(id) collection.published = id end
    function rendition:recordPublishedPhotoUrl() end
    function rendition:uploadFailed(message) error('upload failed: ' .. tostring(message)) end
    local session = {
      countRenditions = function() return 1 end,
      renditions = function()
        local done = false
        return function() if not done then done = true; return 1, rendition end end
      end,
      recordRemoteCollectionId = function() end,
      recordRemoteCollectionUrl = function() end,
    }
    local before, sent = #uploads, #called('updateAsset')
    provider.processRenderedPhotos(nil, {
      exportSession = session,
      propertyTable = settings,
      publishedCollection = {
        localIdentifier = collection.id,
        getCollectionInfoSummary = function() return { collectionSettings = { albumId = collection.album } } end,
      },
      publishedCollectionInfo = { name = 'C' },
      configureProgress = function() return import('LrProgressScope')() end,
    })
    assert.are.equal(0, #called('message'))
    local patches = called('updateAsset')
    return uploads[before + 1], patches[sent + 1]
  end

  it('renders again for another collection and for other export settings, and not for metadata alone', function()
    local p = photo({ formatted = { caption = 'Boat' } })
    local web, print = { id = 1, album = 'album-1' }, { id = 2, album = 'album-2' }
    assert.truthy(publish(p, web))
    assert.truthy(publish(p, print))
    assert.is_nil((publish(p, web)))
    assert.is_nil((publish(p, print)))
    assert.truthy(publish(p, web, { LR_jpeg_quality = 1 }))
    assert.is_nil((publish(p, web, { LR_jpeg_quality = 1 })))
    assert.truthy(publish(p, print, { LR_jpeg_quality = 1 }))
    p.develop = { Exposure = 1 }
    assert.truthy(publish(p, web, { LR_jpeg_quality = 1 }))
  end)

  it('sends only what changed since the last publish, and clears only what it published', function()
    local p = photo({ formatted = { caption = '', title = 'Harbour' }, raw = { rating = 0 } })
    local c, sync = { id = 1, album = 'album-1' }, { syncRatings = true }
    local _, patch = publish(p, c, sync)
    assert.are.same({ title = 'Harbour' }, patch[3])
    _, patch = publish(p, c, sync)
    assert.is_nil(patch)

    p.formatted.caption, p.formatted.copyright, p.raw.rating = 'Boat', 'AJ', 5
    _, patch = publish(p, c, sync)
    assert.are.same({ description = 'Boat', copyright = 'AJ', rating = 5, isFavorite = true }, patch[3])

    p.formatted.caption, p.raw.rating = '', nil
    _, patch = publish(p, c, sync)
    assert.are.equal('{"description":null,"isFavorite":false,"rating":null}', Util.encodeJson(patch[3]))
  end)

  it('uploads the photo when an older Library refuses a title on its own', function()
    local p = photo({ formatted = { title = 'Harbour' } })
    local c = { id = 1, album = 'album-1' }
    publish(p, c)
    refuse = function(name, _, patch) return name == 'updateAsset' and patch.title ~= nil end
    p.formatted.title, p.formatted.caption = 'Port', 'Boat'
    local upload, patch = publish(p, c)
    assert.are.equal('asset-1', upload.replaceAssetId)
    assert.are.same({ description = 'Boat' }, patch[3])
    assert.is_nil((publish(p, c)))
  end)

  it('continues from a linked photo: no new copy, and never in place of its file', function()
    local p = photo({ raw = { dateTimeOriginal = 0 }, formatted = { fileName = 'IMG_1.CR3' } })
    catalog.photos = { p }
    assets = { { id = 'linked-1', originalFileName = 'IMG_1.JPG', createdAt = '2001-01-01T00:00:00Z' } }
    dofile(DIR .. 'RelinkPhotos.lua')
    runTasks()
    assert.are.equal('linked-1', p.props.assetId)
    calls = {}

    local other = photo({ props = { publishRecords = p.props.publishRecords } })
    assert.is_nil((publish(p, { id = 1, album = 'album-2' })))
    assert.are.same({ 'addAssets', 'album-2', { 'linked-1' } }, called('addAssets')[1])
    assert.is_nil(Util.linkedRecord(p.props.publishRecords, LIB))

    other.develop = { Exposure = 2 }
    local upload = publish(other, { id = 1, album = 'album-2' })
    assert.is_nil(upload.replaceAssetId)
    assert.are.equal('linked-1', upload.stackOverAssetId)
  end)

  it('writes a comment in the album on screen first', function()
    package.loaded.PublishServiceProvider = nil
    local provider = require('PublishServiceProvider')
    catalog.sources = {
      { getRemoteId = function() return 'album-2' end, type = function() return 'LrPublishedCollection' end },
    }
    assert.is_true(provider.addCommentToPublishedCollection({ libraryUrl = LIB }, 'asset-1', 'Nice'))
    catalog.sources = {}
    assert.is_true(provider.addCommentToPublishedCollection({ libraryUrl = LIB }, 'asset-1', 'Nice'))
    local posted = called('createAssetComment')
    assert.are.equal('album-2', posted[1][3])
    assert.are.equal('first', posted[2][3])
    assert.are.equal(2, #posted)
  end)

  it('imports what is not here yet under its own name, whenever it was taken', function()
    catalog.photos = { photo({ raw = { path = '/in/IMG_1.cr3' }, props = { assetId = 'here' } }) }
    files['/in/IMG_1.cr3'] = 'here'
    assets = {
      { id = 'here', originalFileName = 'IMG_1.CR3', createdAt = '2020-01-01T00:00:00Z' },
      { id = 'deleted-since', originalFileName = 'IMG_0.CR3', createdAt = '2020-01-01T00:00:00Z' },
      { id = 'old-but-new-here', originalFileName = 'IMG_1.CR3', createdAt = '1999-01-01T00:00:00Z' },
    }
    choices = { variant = 'original', destFolder = '/in', onlyNew = true }
    dofile(DIR .. 'ImportFromFrameleaf.lua')
    runTasks()
    assert.are.same({ { 'imported', { 'old-but-new-here' } } }, called('imported'))
    assert.are.equal('old-but-new-here', files['/in/IMG_1-old-but-.cr3'])
    assert.are.equal('here', files['/in/IMG_1.cr3'])
  end)
end)
