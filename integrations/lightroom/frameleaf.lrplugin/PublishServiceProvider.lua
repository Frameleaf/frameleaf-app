local LrApplication = import 'LrApplication'
local LrBinding = import 'LrBinding'
local LrDialogs = import 'LrDialogs'
local LrFileUtils = import 'LrFileUtils'
local LrPathUtils = import 'LrPathUtils'
local LrTasks = import 'LrTasks'
local LrView = import 'LrView'

local Connect = require 'Connect'
local Util = require 'Util'

local bind = LrView.bind

local provider = {}

provider.supportsIncrementalPublish = true
provider.supportsCustomSortOrder = true
provider.canAddCommentsToService = true
provider.allowFileFormats = { 'JPEG', 'PNG' }
provider.allowColorSpaces = { 'sRGB', 'DisplayP3' }
provider.canExportVideo = true
-- Metadata is set below so title, caption and copyright travel, location is opt-in, and people follow keyword sync.
provider.hideSections = { 'exportLocation', 'fileNaming', 'metadata' }

provider.exportPresetFields = {
  { key = 'libraryUrl', default = '' },
  { key = 'clientId', default = '' },
  { key = 'addKeywordTags', default = false },
  { key = 'includeLocation', default = false },
  { key = 'allowDownloads', default = false },
  { key = 'republishMode', default = 'stack' },
  { key = 'metadataOnlyRepublish', default = true },
  { key = 'syncRatings', default = false },
  { key = 'exportAlbumId', default = 'folders' },
  { key = 'exportFolderMode', default = 'leaf' },
}

-- Album IDs are UUIDs, so this value can't clash with one.
local FOLDERS = 'folders'

function provider.metadataThatTriggersRepublish(publishSettings)
  return Util.republishTriggers(publishSettings)
end

function provider.updateExportSettings(settings)
  Util.applyExportSettings(settings)
end

---------------------------------------------------------------------------
-- Settings dialog
---------------------------------------------------------------------------

local function updateScopeWarning(props)
  if props.connected and props.addKeywordTags and props.hasTagsScope == false then
    props.scopeWarning = LOC '$$$/Frameleaf/Warning/ReconnectTags=This connection doesn’t allow tags yet. Disconnect and connect again before publishing.'
  else
    props.scopeWarning = ''
  end
end

local function inspectConnection(props)
  local library = Util.normalizeLibraryUrl(props.libraryUrl)
  if not library or not Connect.isConnected(library) then
    props.hasTagsScope = nil
    props.connectionDetail = ''
    props.exportAlbumItems = {
      { title = LOC '$$$/Frameleaf/Album/Folders=Albums named after folders', value = FOLDERS },
    }
    updateScopeWarning(props)
    return
  end
  LrTasks.startAsyncTask(function()
    local ok, res = LrTasks.pcall(function()
      local conn = Connect.session(library)
      return { caps = Connect.capabilities(conn), albums = Connect.writableAlbums(conn) }
    end)
    if Util.normalizeLibraryUrl(props.libraryUrl) ~= library then return end
    if not ok then
      props.connectionDetail = Connect.messageOf(res)
      return
    end
    local caps = res.caps or {}
    local serverName = caps.server and caps.server.name or library
    local identity = caps.displayIdentity and caps.displayIdentity.name or nil
    if identity and identity ~= '' then
      props.status = LOC('$$$/Frameleaf/Status/ConnectedAs=Connected to ^1 as ^2', serverName, identity)
    else
      props.status = LOC('$$$/Frameleaf/Status/Connected=Connected to ^1', serverName)
    end
    props.hasTagsScope = Util.hasScope(caps.scopes, 'tags:write')
    local perms = {}
    if Util.hasScope(caps.scopes, 'photos:upload') then perms[#perms + 1] = LOC '$$$/Frameleaf/Scope/Upload=Uploads' end
    if Util.hasScope(caps.scopes, 'albums:write') then perms[#perms + 1] = LOC '$$$/Frameleaf/Scope/Albums=Albums' end
    if props.hasTagsScope then perms[#perms + 1] = LOC '$$$/Frameleaf/Scope/Tags=Tags' end
    if Util.hasScope(caps.scopes, 'library:download') then perms[#perms + 1] = LOC '$$$/Frameleaf/Scope/Downloads=Originals' end
    props.connectionDetail = #perms > 0 and LOC('$$$/Frameleaf/Status/Permissions=Permissions: ^1', table.concat(perms, ', ')) or ''
    local items = {
      { title = LOC '$$$/Frameleaf/Album/Folders=Albums named after folders', value = FOLDERS },
    }
    if #res.albums > 0 then items[#items + 1] = { separator = true } end
    for _, album in ipairs(res.albums) do items[#items + 1] = { title = album.name, value = album.id } end
    props.exportAlbumItems = items
    updateScopeWarning(props)
  end)
end

local function refreshStatus(props)
  local library = Util.normalizeLibraryUrl(props.libraryUrl)
  props.connected = library ~= nil and Connect.isConnected(library)
  props.status = props.connected and LOC('$$$/Frameleaf/Status/Connected=Connected to ^1', library)
    or LOC '$$$/Frameleaf/Status/NotConnected=Not connected'
  props.connectionDetail = ''
  props.hasTagsScope = nil
  updateScopeWarning(props)
  inspectConnection(props)
end

local function connect(props)
  LrTasks.startAsyncTask(function()
    local library = Util.normalizeLibraryUrl(props.libraryUrl)
    if not library then
      LrDialogs.message(LOC '$$$/Frameleaf/Title=Frameleaf', LOC '$$$/Frameleaf/Error/NoAddress=Enter your Library address first.', 'warning')
      return
    end
    props.libraryUrl = library
    props.busy = true
    props.status = LOC '$$$/Frameleaf/Status/Waiting=Finish connecting in your browser…'
    local ok, err = LrTasks.pcall(Connect.beginSignIn, library, props.clientId, props.addKeywordTags, props.allowDownloads)
    if ok then Connect.waitForSignIn(library) end
    props.busy = false
    refreshStatus(props)
    if not ok then LrDialogs.message(LOC '$$$/Frameleaf/Title=Frameleaf', Connect.messageOf(err), 'critical') end
  end)
end

local function disconnect(props)
  LrTasks.startAsyncTask(function()
    local library = Util.normalizeLibraryUrl(props.libraryUrl)
    if library then Connect.disconnect(library) end
    refreshStatus(props)
  end)
end

local function syncMetadataSettings(props)
  props.LR_removeLocationMetadata = props.includeLocation ~= true
  props.LR_removeFaceMetadata = props.addKeywordTags ~= true
  updateScopeWarning(props)
end

function provider.startDialog(props)
  props.exportAlbumItems = {
    { title = LOC '$$$/Frameleaf/Album/Folders=Albums named after folders', value = FOLDERS },
  }
  props.scopeWarning = ''
  refreshStatus(props)
  syncMetadataSettings(props)
  props:addObserver('libraryUrl', function() refreshStatus(props) end)
  props:addObserver('includeLocation', function() syncMetadataSettings(props) end)
  props:addObserver('addKeywordTags', function() syncMetadataSettings(props) end)
end

function provider.sectionsForTopOfDialog(f, props)
  local isPublish = props.LR_isExportForPublish ~= false
  local rows = {
    title = LOC '$$$/Frameleaf/Section/Title=Frameleaf Library',
    synopsis = bind { key = 'status', object = props },
    f:row {
      f:static_text { title = LOC '$$$/Frameleaf/Library/Label=Library address:', alignment = 'right', width = LrView.share 'label' },
      f:edit_field { value = bind 'libraryUrl', width_in_chars = 32, immediate = false, enabled = LrBinding.negativeOfKey 'connected' },
    },
    f:row {
      f:spacer { width = LrView.share 'label' },
      f:static_text { title = LOC '$$$/Frameleaf/Library/Hint=For example https://photos.example.com or http://192.168.1.20:2283', size = 'small' },
    },
    f:row {
      f:static_text { title = LOC '$$$/Frameleaf/ClientId/Label=App ID (optional):', alignment = 'right', width = LrView.share 'label' },
      f:edit_field { value = bind 'clientId', width_in_chars = 32, enabled = LrBinding.negativeOfKey 'connected' },
    },
    f:row {
      f:spacer { width = LrView.share 'label' },
      f:static_text { title = LOC '$$$/Frameleaf/ClientId/Hint=Only needed if your administrator registered Lightroom for you.', size = 'small' },
    },
    f:row {
      f:spacer { width = LrView.share 'label' },
      f:checkbox { title = LOC '$$$/Frameleaf/Tags/Checkbox=Add Lightroom keywords as Frameleaf tags', value = bind 'addKeywordTags' },
    },
    f:row {
      f:spacer { width = LrView.share 'label' },
      f:checkbox { title = LOC '$$$/Frameleaf/Location/Checkbox=Include location', value = bind 'includeLocation' },
    },
    f:row {
      f:spacer { width = LrView.share 'label' },
      f:checkbox { title = LOC '$$$/Frameleaf/Downloads/Checkbox=Allow importing original files from Frameleaf', value = bind 'allowDownloads', enabled = LrBinding.negativeOfKey 'connected' },
    },
    f:row {
      f:spacer { width = LrView.share 'label' },
      f:static_text { title = bind 'status', fill_horizontal = 1 },
      f:push_button {
        title = LOC '$$$/Frameleaf/Connect/Button=Connect…',
        enabled = LrView.bind {
          keys = { 'connected', 'busy' },
          operation = function(_, values) return not values.connected and not values.busy end,
        },
        action = function() connect(props) end,
      },
      f:push_button {
        title = LOC '$$$/Frameleaf/Test/Button=Test',
        enabled = LrView.bind {
          keys = { 'connected', 'busy' },
          operation = function(_, values) return values.connected and not values.busy end,
        },
        action = function() inspectConnection(props) end,
      },
      f:push_button {
        title = LOC '$$$/Frameleaf/Disconnect/Button=Disconnect',
        enabled = bind 'connected',
        action = function() disconnect(props) end,
      },
    },
    f:row {
      f:spacer { width = LrView.share 'label' },
      f:static_text { title = bind 'connectionDetail', fill_horizontal = 1, size = 'small' },
    },
    f:row {
      f:spacer { width = LrView.share 'label' },
      f:static_text { title = bind 'scopeWarning', width_in_chars = 48, height_in_lines = 2, size = 'small' },
    },
  }

  if not isPublish then
    rows[#rows + 1] = f:row {
      f:static_text { title = LOC '$$$/Frameleaf/Album/Label=Frameleaf album:', alignment = 'right', width = LrView.share 'label' },
      f:popup_menu { value = bind 'exportAlbumId', items = bind 'exportAlbumItems', width_in_chars = 32 },
    }
    rows[#rows + 1] = f:row {
      f:static_text { title = LOC '$$$/Frameleaf/FolderNaming/Label=Folder album name:', alignment = 'right', width = LrView.share 'label' },
      f:popup_menu {
        value = bind 'exportFolderMode',
        enabled = LrView.bind {
          key = 'exportAlbumId',
          transform = function(v) return v == FOLDERS end,
        },
        items = {
          { title = LOC '$$$/Frameleaf/FolderNaming/Leaf=Folder name', value = 'leaf' },
          { title = LOC '$$$/Frameleaf/FolderNaming/ParentLeaf=Parent folder – Folder name', value = 'parent_leaf' },
        },
        width_in_chars = 32,
      },
    }
  else
    rows[#rows + 1] = f:row {
      f:static_text { title = LOC '$$$/Frameleaf/Republish/Label=When republishing:', alignment = 'right', width = LrView.share 'label' },
      f:popup_menu {
        value = bind 'republishMode',
        items = {
          { title = LOC '$$$/Frameleaf/Republish/Stack=Stack new version over previous photo', value = 'stack' },
          { title = LOC '$$$/Frameleaf/Republish/Keep=Keep every copy separately', value = 'keep' },
        },
        width_in_chars = 32,
      },
    }
    rows[#rows + 1] = f:row {
      f:spacer { width = LrView.share 'label' },
      f:checkbox { title = LOC '$$$/Frameleaf/Republish/MetadataOnly=Update metadata and tags in place when edits haven’t changed', value = bind 'metadataOnlyRepublish' },
    }
    rows[#rows + 1] = f:row {
      f:spacer { width = LrView.share 'label' },
      f:checkbox { title = LOC '$$$/Frameleaf/Ratings/Checkbox=Sync star ratings and picks as Frameleaf favorites', value = bind 'syncRatings' },
    }
    rows[#rows + 1] = f:row {
      f:spacer { width = LrView.share 'label' },
      f:static_text {
        title = LOC '$$$/Frameleaf/Copies/Note=Frameleaf keeps every copy you publish. Republishing an edited photo adds a new copy, and removing a photo from a collection never removes it from Frameleaf.',
        width_in_chars = 48,
        height_in_lines = 3,
        size = 'small',
      },
    }
  end

  return { rows }
end

---------------------------------------------------------------------------
-- Collections map to albums
---------------------------------------------------------------------------

function provider.getCollectionBehaviorInfo()
  return {
    defaultCollectionName = LOC '$$$/Frameleaf/DefaultCollection=Frameleaf',
    defaultCollectionCanBeDeleted = true,
    canAddCollection = true,
    canAddCollectionSet = true,
    maxCollectionSetDepth = 5,
  }
end

function provider.viewForCollectionSettings(f, publishSettings, info)
  local settings = info.collectionSettings
  if settings.albumId == nil then settings.albumId = '' end
  if settings.folderNaming == nil then settings.folderNaming = 'leaf' end
  local function baseItems()
    return {
      { title = LOC '$$$/Frameleaf/Album/CreateNew=Create a new album', value = '' },
      { title = LOC '$$$/Frameleaf/Album/Folders=Albums named after folders', value = FOLDERS },
    }
  end
  settings.albumItems = baseItems()
  LrTasks.startAsyncTask(function()
    local library = Util.normalizeLibraryUrl(publishSettings.libraryUrl)
    local ok, albums = LrTasks.pcall(function() return Connect.writableAlbums(Connect.session(library)) end)
    if not ok then return end
    local items = baseItems()
    if #albums > 0 then items[#items + 1] = { separator = true } end
    for _, album in ipairs(albums) do items[#items + 1] = { title = album.name, value = album.id } end
    settings.albumItems = items
  end)
  return f:column {
    bind_to_object = settings,
    spacing = f:control_spacing(),
    f:row {
      f:static_text { title = LOC '$$$/Frameleaf/Album/Label=Frameleaf album:', alignment = 'right', width = LrView.share 'col_label' },
      f:popup_menu { value = bind 'albumId', items = bind 'albumItems', width_in_chars = 28 },
    },
    f:row {
      f:static_text { title = LOC '$$$/Frameleaf/FolderNaming/Label=Folder album name:', alignment = 'right', width = LrView.share 'col_label' },
      f:popup_menu {
        value = bind 'folderNaming',
        enabled = LrView.bind {
          key = 'albumId',
          transform = function(v) return v == FOLDERS end,
        },
        items = {
          { title = LOC '$$$/Frameleaf/FolderNaming/Leaf=Folder name', value = 'leaf' },
          { title = LOC '$$$/Frameleaf/FolderNaming/ParentLeaf=Parent folder – Folder name', value = 'parent_leaf' },
        },
        width_in_chars = 28,
      },
    },
  }
end

local function collectionSettings(exportContext)
  if not exportContext.publishedCollection then return {} end
  return exportContext.publishedCollection:getCollectionInfoSummary().collectionSettings or {}
end

local function createAlbum(conn, name, collectionId, folder, parentAlbumId)
  local ok, album = LrTasks.pcall(Connect.createAlbum, conn, name, collectionId, folder, parentAlbumId)
  if not ok then
    if Connect.kindOf(album) == 'forbidden' then
      Connect.fail(LOC '$$$/Frameleaf/Error/NoAlbum=This connection can’t create albums. Choose an album in the collection’s settings, or disconnect and connect again allowing new albums.')
    end
    error(album, 0)
  end
  return album.id, album.name or name
end

local function ensureParentAlbumId(conn, collection)
  if not collection or not collection.getParent then return nil end
  local parent = collection:getParent()
  if not parent then return nil end
  local parentRemoteId = parent.getRemoteId and parent:getRemoteId() or nil
  if parentRemoteId and parentRemoteId ~= '' then return parentRemoteId end
  local grandParentId = ensureParentAlbumId(conn, parent)
  local ok, albumId = LrTasks.pcall(createAlbum, conn, parent:getName(), parent.localIdentifier, nil, grandParentId)
  if not ok then return nil end
  local catalog = LrApplication.activeCatalog()
  LrTasks.pcall(function()
    catalog:withWriteAccessDo(LOC '$$$/Frameleaf/Title=Frameleaf', function()
      if parent.setRemoteId then parent:setRemoteId(albumId) end
    end)
  end)
  return albumId
end

local function albumFor(conn, exportContext)
  local info = exportContext.publishedCollectionInfo
  local cs = collectionSettings(exportContext)
  if cs.albumId and cs.albumId ~= '' then return cs.albumId, info.name end
  if info.remoteId then return info.remoteId, info.name end
  local parentAlbumId = ensureParentAlbumId(conn, exportContext.publishedCollection)
  return createAlbum(conn, info.name, exportContext.publishedCollection.localIdentifier, nil, parentAlbumId)
end

-- Folder albums: an allowed album with the folder's computed name, else one created for it.
local function folderAlbums(conn, collectionId, fallbackName, mode)
  local byName = {}
  for _, album in ipairs(Connect.writableAlbums(conn)) do
    if byName[album.name] == nil then byName[album.name] = album.id end
  end
  return function(photo)
    local folderName = photo:getFormattedMetadata('folderName')
    local rawPath = photo:getRawMetadata('path')
    local folderPath = rawPath and LrPathUtils.parent(rawPath) or nil
    local name = Util.folderAlbumName(folderPath, folderName, mode, fallbackName)
    if not byName[name] then byName[name] = createAlbum(conn, name, collectionId, name) end
    return byName[name], name
  end
end

---------------------------------------------------------------------------
-- Publish & Export
---------------------------------------------------------------------------

function provider.processRenderedPhotos(functionContext, exportContext)
  local session = exportContext.exportSession
  local settings = exportContext.propertyTable
  local isPublish = exportContext.publishedCollection ~= nil
  local library = Util.normalizeLibraryUrl(settings.libraryUrl)
  local count = session:countRenditions()
  local progress = exportContext:configureProgress { title = LOC '$$$/Frameleaf/Progress=Publishing to Frameleaf' }

  local ok, err = LrTasks.pcall(function()
    local conn = Connect.session(library)
    local caps = Connect.capabilities(conn)
    local albumOf
    if isPublish then
      local cs = collectionSettings(exportContext)
      if cs.albumId == FOLDERS then
        albumOf = folderAlbums(conn, exportContext.publishedCollection.localIdentifier, exportContext.publishedCollectionInfo.name, cs.folderNaming)
      else
        local albumId, albumName = albumFor(conn, exportContext)
        session:recordRemoteCollectionId(albumId)
        session:recordRemoteCollectionUrl(library .. '/albums/' .. albumId)
        albumOf = function() return albumId, albumName end
      end
    else
      local target = settings.exportAlbumId or FOLDERS
      if target == FOLDERS or target == '' then
        albumOf = folderAlbums(conn, 'export', 'Frameleaf', settings.exportFolderMode)
      else
        local albumName = ''
        for _, album in ipairs(Connect.writableAlbums(conn)) do
          if album.id == target then albumName = album.name; break end
        end
        albumOf = function() return target, albumName end
      end
    end

    local hasTagsScope = Util.hasScope(caps and caps.scopes or conn.scope, 'tags:write')
    local tagFailures, missingTagsScope = 0, false
    local syncedRecords = {}
    local syncedAt = Util.isoUtc(os.time())

    local function metadataPatch(photo, captured)
      local patch = {}
      local caption = photo:getFormattedMetadata('caption')
      if type(caption) == 'string' then patch.description = caption end
      if captured then patch.dateTimeOriginal = Util.isoFromCocoa(captured) end
      if settings.syncRatings then
        local rating = photo:getRawMetadata('rating')
        local pick = photo:getRawMetadata('pickStatus')
        if type(rating) == 'number' then patch.rating = rating end
        patch.isFavorite = (pick == 1) or (rating == 5)
      end
      return patch
    end

    for i, rendition in session:renditions { stopIfCanceled = true } do
      progress:setPortionComplete((i - 1) / count)
      progress:setCaption(LOC('$$$/Frameleaf/Progress/Photo=Publishing ^1 of ^2…', tostring(i), tostring(count)))
      local photo = rendition.photo
      local captured = photo:getRawMetadata('dateTimeOriginal') or photo:getRawMetadata('dateTimeDigitized')
      local currentDevHash = Util.developHash(photo:getDevelopSettings())
      local priorAssetId = isPublish and rendition.publishedPhotoId or nil
      local priorDevHash = priorAssetId and photo:getPropertyForPlugin(_PLUGIN, 'developHash') or nil
      local targetAlbumId, targetAlbumName = albumOf(photo)

      local metadataUpdated = false
      if priorAssetId and settings.metadataOnlyRepublish and currentDevHash and priorDevHash and currentDevHash == priorDevHash then
        local patchOk = LrTasks.pcall(Connect.updateAsset, conn, priorAssetId, metadataPatch(photo, captured))
        if patchOk then
          rendition:skipRender()
          local photoUrl = library .. '/photos/' .. priorAssetId
          rendition:recordPublishedPhotoId(priorAssetId)
          rendition:recordPublishedPhotoUrl(photoUrl)
          syncedRecords[#syncedRecords + 1] = {
            photo = photo,
            assetId = priorAssetId,
            albumName = targetAlbumName or '',
            photoUrl = photoUrl,
            developHash = currentDevHash,
          }
          if settings.addKeywordTags then
            local tags = Util.keywordTags(photo:getFormattedMetadata('keywordTagsForExport'))
            if #tags > 0 then
              if not hasTagsScope then
                missingTagsScope = true
                tagFailures = tagFailures + 1
              elseif not LrTasks.pcall(Connect.addTags, conn, priorAssetId, tags) then
                tagFailures = tagFailures + 1
              end
            end
          end
          metadataUpdated = true
        end
      end

      if not metadataUpdated then
        local rendered, path = rendition:waitForRender()
        if not rendered then
          rendition:uploadFailed(path)
        else
          local uploaded, result = LrTasks.pcall(Connect.upload, conn, {
            path = path,
            albumId = targetAlbumId,
            limits = caps and caps.limits,
            localIdentifier = photo.localIdentifier,
            capturedAt = captured and Util.isoFromCocoa(captured) or nil,
            stackOverAssetId = (priorAssetId and settings.republishMode == 'stack') and priorAssetId or nil,
            isCanceled = function() return progress:isCanceled() end,
            progress = function(done) progress:setPortionComplete((i - 1 + done) / count) end,
          })
          LrFileUtils.delete(path)
          if uploaded then
            local photoUrl = library .. '/photos/' .. result.assetId
            if isPublish then
              rendition:recordPublishedPhotoId(result.assetId)
              rendition:recordPublishedPhotoUrl(photoUrl)
            end
            syncedRecords[#syncedRecords + 1] = {
              photo = photo,
              assetId = result.assetId,
              albumName = targetAlbumName or '',
              photoUrl = photoUrl,
              developHash = currentDevHash,
            }
            if settings.syncRatings then
              LrTasks.pcall(Connect.updateAsset, conn, result.assetId, metadataPatch(photo, captured))
            end
            if settings.addKeywordTags then
              local tags = Util.keywordTags(photo:getFormattedMetadata('keywordTagsForExport'))
              if #tags > 0 then
                if not hasTagsScope then
                  missingTagsScope = true
                  tagFailures = tagFailures + 1
                elseif not LrTasks.pcall(Connect.addTags, conn, result.assetId, tags) then
                  tagFailures = tagFailures + 1
                end
              end
            end
          else
            local kind = Connect.kindOf(result)
            if kind == 'reconnect' or kind == 'canceled' then error(result, 0) end
            rendition:uploadFailed(Connect.messageOf(result))
          end
        end
      end
    end

    if #syncedRecords > 0 then
      local catalog = LrApplication.activeCatalog()
      LrTasks.pcall(function()
        catalog:withPrivateWriteAccessDo(function()
          for _, rec in ipairs(syncedRecords) do
            rec.photo:setPropertyForPlugin(_PLUGIN, 'assetId', rec.assetId)
            rec.photo:setPropertyForPlugin(_PLUGIN, 'albumName', rec.albumName)
            rec.photo:setPropertyForPlugin(_PLUGIN, 'photoUrl', rec.photoUrl)
            rec.photo:setPropertyForPlugin(_PLUGIN, 'publishedAt', syncedAt)
            rec.photo:setPropertyForPlugin(_PLUGIN, 'syncStatus', 'published')
            if rec.developHash then
              rec.photo:setPropertyForPlugin(_PLUGIN, 'developHash', rec.developHash)
            end
          end
        end)
      end)
    end

    if tagFailures > 0 or missingTagsScope then
      LrDialogs.message(LOC '$$$/Frameleaf/Title=Frameleaf',
        LOC('$$$/Frameleaf/Warning/Tags=Photos were published, but keywords couldn’t be added as tags to ^1 of them. Disconnect and connect again allowing tags, then republish.', tostring(tagFailures)),
        'warning')
    end
  end)
  progress:done()
  if not ok and Connect.kindOf(err) ~= 'canceled' then
    LrDialogs.message(LOC '$$$/Frameleaf/Title=Frameleaf', Connect.messageOf(err), 'critical')
  end
end

function provider.renamePublishedCollection(publishSettings, info)
  if not info or not info.remoteId or info.remoteId == '' then return end
  local library = Util.normalizeLibraryUrl(publishSettings.libraryUrl)
  if not library then return end
  LrTasks.pcall(function()
    Connect.updateAlbum(Connect.session(library), info.remoteId, { name = info.name })
  end)
end

function provider.renamePublishedCollectionSet(publishSettings, info)
  provider.renamePublishedCollection(publishSettings, info)
end

function provider.imposeSortOrderOnPublishedCollection(publishSettings, info, remoteIdSequence)
  if not info or not info.remoteId or info.remoteId == '' then return false end
  if type(remoteIdSequence) ~= 'table' or #remoteIdSequence == 0 then return false end
  local library = Util.normalizeLibraryUrl(publishSettings.libraryUrl)
  if not library then return false end
  local ok = LrTasks.pcall(function()
    Connect.updateAlbum(Connect.session(library), info.remoteId, {
      assetOrder = remoteIdSequence,
      albumThumbnailAssetId = remoteIdSequence[1],
    })
  end)
  return ok == true
end

function provider.getCommentsFromPublishedCollection(publishSettings, arrayOfPhotoInfo, commentCallback)
  local library = Util.normalizeLibraryUrl(publishSettings.libraryUrl)
  if not library then return end
  local ok, conn = LrTasks.pcall(Connect.session, library)
  if not ok then return end
  for _, photoInfo in ipairs(arrayOfPhotoInfo or {}) do
    if photoInfo.remoteId and photoInfo.remoteId ~= '' then
      local cOk, items = LrTasks.pcall(Connect.assetComments, conn, photoInfo.remoteId)
      if cOk and type(items) == 'table' then
        local list = {}
        for _, item in ipairs(items) do
          if item.comment and item.comment ~= '' then
            list[#list + 1] = {
              commentId = item.id,
              commentText = item.comment,
              dateCreated = Util.cocoaFromIso(item.createdAt),
              username = item.authorName or 'Frameleaf',
              realname = item.authorName or 'Frameleaf',
            }
          end
        end
        commentCallback { publishedPhoto = photoInfo, comments = list }
      end
    end
  end
end

function provider.addCommentToPublishedCollection(publishSettings, remotePhotoId, commentText)
  if not remotePhotoId or remotePhotoId == '' or not commentText or commentText == '' then return false end
  local library = Util.normalizeLibraryUrl(publishSettings.libraryUrl)
  if not library then return false end
  local ok = LrTasks.pcall(function()
    local conn = Connect.session(library)
    local albums = Connect.writableAlbums(conn)
    for _, album in ipairs(albums) do
      local posted = LrTasks.pcall(Connect.createAssetComment, conn, remotePhotoId, album.id, commentText)
      if posted then return end
    end
    error('no writable album matched', 0)
  end)
  return ok == true
end

function provider.getRatingsFromPublishedCollection(publishSettings, arrayOfPhotoInfo, ratingCallback)
  local library = Util.normalizeLibraryUrl(publishSettings.libraryUrl)
  if not library then return end
  local ok, conn = LrTasks.pcall(Connect.session, library)
  if not ok then return end
  for _, photoInfo in ipairs(arrayOfPhotoInfo or {}) do
    if photoInfo.remoteId and photoInfo.remoteId ~= '' then
      local aOk, asset = LrTasks.pcall(Connect.getAsset, conn, photoInfo.remoteId)
      if aOk and type(asset) == 'table' then
        local rating = type(asset.rating) == 'number' and asset.rating or (asset.isFavorite and 5 or 0)
        ratingCallback { publishedPhoto = photoInfo, rating = rating }
      end
    end
  end
end

-- Removing photos from a collection only forgets them in Lightroom. Frameleaf keeps its copies.
function provider.deletePhotosFromPublishedCollection(publishSettings, photoIds, deletedCallback)
  for _, id in ipairs(photoIds) do deletedCallback(id) end
  LrDialogs.messageWithDoNotShow {
    message = LOC '$$$/Frameleaf/Removed/Message=Removed from this collection only',
    info = LOC '$$$/Frameleaf/Removed/Info=The photos stay in Frameleaf. Remove them there if you no longer want them.',
    actionPrefKey = 'frameleafRemovedKeepsCopies',
  }
end

function provider.deletePublishedCollection(publishSettings, info)
  LrDialogs.messageWithDoNotShow {
    message = LOC '$$$/Frameleaf/Removed/Message=Removed from this collection only',
    info = LOC '$$$/Frameleaf/Removed/Info=The photos stay in Frameleaf. Remove them there if you no longer want them.',
    actionPrefKey = 'frameleafRemovedKeepsCopies',
  }
end

return provider
