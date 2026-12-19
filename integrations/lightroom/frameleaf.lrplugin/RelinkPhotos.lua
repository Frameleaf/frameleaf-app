-- Relink existing local Lightroom photos to already-uploaded Frameleaf assets
-- by matching filename stem and capture date, avoiding duplicate re-uploads.

local LrApplication = import 'LrApplication'
local LrBinding = import 'LrBinding'
local LrDialogs = import 'LrDialogs'
local LrFunctionContext = import 'LrFunctionContext'
local LrProgressScope = import 'LrProgressScope'
local LrTasks = import 'LrTasks'
local LrView = import 'LrView'

local Connect = require 'Connect'
local Util = require 'Util'

local bind = LrView.bind

local function relinkAlbum(library, albumId, albumName, photos)
  local progress = LrProgressScope { title = LOC '$$$/Frameleaf/Relink/Progress=Relinking Frameleaf photos' }
  local matched, unmatched = 0, 0

  local ok, err = LrTasks.pcall(function()
    local conn = Connect.session(library)
    local byKey, byStem, stemCounts = {}, {}, {}
    local page = 1
    while true do
      if progress:isCanceled() then break end
      local res = Connect.albumAssets(conn, albumId, page, 100)
      local items = type(res) == 'table' and res.items or {}
      for _, asset in ipairs(items) do
        local name = asset.originalFileName or asset.title or asset.id
        local key = Util.relinkMatchKey(name, asset.createdAt)
        if key and not byKey[key] then byKey[key] = asset end
        local stem = Util.filenameStem(name)
        if stem ~= '' then
          stemCounts[stem] = (stemCounts[stem] or 0) + 1
          byStem[stem] = asset
        end
      end
      if #items < 100 then break end
      page = page + 1
    end

    local toStamp = {}
    local total = #photos
    for i, photo in ipairs(photos) do
      if progress:isCanceled() then break end
      progress:setPortionComplete((i - 1) / total)
      local fileName = photo:getFormattedMetadata('fileName') or photo:getRawMetadata('path') or ''
      local captured = photo:getRawMetadata('dateTimeOriginal') or photo:getRawMetadata('dateTimeDigitized')
      local iso = captured and Util.isoFromCocoa(captured) or nil
      local key = Util.relinkMatchKey(fileName, iso)
      local asset = key and byKey[key] or nil
      if not asset then
        local stem = Util.filenameStem(fileName)
        if stem ~= '' and stemCounts[stem] == 1 then
          asset = byStem[stem]
        end
      end
      if asset then
        toStamp[#toStamp + 1] = {
          photo = photo,
          assetId = asset.id,
          developHash = Util.developHash(photo:getDevelopSettings()),
        }
        matched = matched + 1
      else
        unmatched = unmatched + 1
      end
    end

    if #toStamp > 0 and not progress:isCanceled() then
      local catalog = LrApplication.activeCatalog()
      local syncedAt = Util.isoUtc(os.time())
      catalog:withPrivateWriteAccessDo(function()
        for _, rec in ipairs(toStamp) do
          rec.photo:setPropertyForPlugin(_PLUGIN, 'assetId', rec.assetId)
          rec.photo:setPropertyForPlugin(_PLUGIN, 'albumName', albumName or '')
          rec.photo:setPropertyForPlugin(_PLUGIN, 'photoUrl', library .. '/photos/' .. rec.assetId)
          rec.photo:setPropertyForPlugin(_PLUGIN, 'publishedAt', syncedAt)
          rec.photo:setPropertyForPlugin(_PLUGIN, 'syncStatus', 'published')
          rec.photo:setPropertyForPlugin(_PLUGIN, 'publishRecords', Util.withPublishRecord(
            rec.photo:getPropertyForPlugin(_PLUGIN, 'publishRecords'),
            'link',
            { library = library, asset = rec.assetId, develop = rec.developHash }
          ))
          if rec.developHash then
            rec.photo:setPropertyForPlugin(_PLUGIN, 'developHash', rec.developHash)
          end
        end
      end)
    end
  end)

  progress:done()
  if not ok then
    LrDialogs.message(LOC '$$$/Frameleaf/Title=Frameleaf', Connect.messageOf(err), 'critical')
    return
  end
  LrDialogs.message(
    LOC '$$$/Frameleaf/Relink/Title=Relink Existing Frameleaf Photos',
    LOC('$$$/Frameleaf/Relink/Done=Linked ^1 photos to Frameleaf assets (^2 unmatched).', tostring(matched), tostring(unmatched)),
    'info'
  )
end

LrTasks.startAsyncTask(function()
  local catalog = LrApplication.activeCatalog()
  local photos = catalog:getTargetPhotos()
  if not photos or #photos == 0 then
    LrDialogs.message(
      LOC '$$$/Frameleaf/Relink/Title=Relink Existing Frameleaf Photos',
      LOC '$$$/Frameleaf/Relink/NoSelection=Select one or more photos in Lightroom to relink against a Frameleaf album.',
      'warning'
    )
    return
  end

  LrFunctionContext.callWithContext('relinkFrameleaf', function(context)
    local known = Connect.knownLibraries()
    local libraryItems = {}
    for _, url in ipairs(known) do libraryItems[#libraryItems + 1] = { title = url, value = url } end
    local props = LrBinding.makePropertyTable(context)
    props.libraryUrl = Connect.lastLibrary() or (known[1] or '')
    props.selectedLibrary = props.libraryUrl
    props.libraryItems = libraryItems
    props.albumId = ''
    props.albumItems = {}
    props.status = ''
    local albumNames = {}

    local function loadLibrary()
      LrTasks.startAsyncTask(function()
        local library = Util.normalizeLibraryUrl(props.libraryUrl)
        if not library or not Connect.isConnected(library) then
          props.status = LOC '$$$/Frameleaf/Status/NotConnected=Not connected'
          props.albumItems = {}
          return
        end
        props.status = LOC '$$$/Frameleaf/Import/Loading=Loading albums…'
        local ok, albums = LrTasks.pcall(function() return Connect.readableAlbums(Connect.session(library)) end)
        if not ok then
          props.status = Connect.messageOf(albums)
          return
        end
        local items = {}
        albumNames = {}
        for _, album in ipairs(albums) do
          items[#items + 1] = { title = album.name, value = album.id }
          albumNames[album.id] = album.name
        end
        props.albumItems = items
        if #items > 0 and (props.albumId == '' or not albumNames[props.albumId]) then
          props.albumId = items[1].value
        end
        props.status = LOC('$$$/Frameleaf/Status/Connected=Connected to ^1', library)
      end)
    end

    props:addObserver('selectedLibrary', function(_, _, value)
      if type(value) == 'string' and value ~= '' and value ~= props.libraryUrl then
        props.libraryUrl = value
        loadLibrary()
      end
    end)

    loadLibrary()

    local f = LrView.osFactory()
    local rows = {
      bind_to_object = props,
      spacing = f:control_spacing(),
      f:static_text {
        title = LOC('$$$/Frameleaf/Relink/Count=Match ^1 selected Lightroom photos against a Frameleaf album.', tostring(#photos)),
      },
    }
    if #libraryItems > 1 then
      rows[#rows + 1] = f:row {
        f:static_text { title = LOC '$$$/Frameleaf/Import/SwitchLibrary=Connected Library:', alignment = 'right', width = LrView.share 'rel_label' },
        f:popup_menu { value = bind 'selectedLibrary', items = bind 'libraryItems', width_in_chars = 34 },
      }
    end
    rows[#rows + 1] = f:row {
      f:static_text { title = LOC '$$$/Frameleaf/Library/Label=Library address:', alignment = 'right', width = LrView.share 'rel_label' },
      f:edit_field { value = bind 'libraryUrl', width_in_chars = 34 },
      f:push_button { title = LOC '$$$/Frameleaf/Import/Refresh=Refresh', action = loadLibrary },
    }
    rows[#rows + 1] = f:row {
      f:spacer { width = LrView.share 'rel_label' },
      f:static_text { title = bind 'status', width_in_chars = 42, size = 'small' },
    }
    rows[#rows + 1] = f:row {
      f:static_text { title = LOC '$$$/Frameleaf/Album/Label=Frameleaf album:', alignment = 'right', width = LrView.share 'rel_label' },
      f:popup_menu { value = bind 'albumId', items = bind 'albumItems', width_in_chars = 34 },
    }

    local result = LrDialogs.presentModalDialog {
      title = LOC '$$$/Frameleaf/Relink/Title=Relink Existing Frameleaf Photos',
      contents = f:column(rows),
      actionVerb = LOC '$$$/Frameleaf/Relink/Action=Relink',
    }
    if result ~= 'ok' then return end
    local library = Util.normalizeLibraryUrl(props.libraryUrl)
    if not library or props.albumId == '' then
      LrDialogs.message(LOC '$$$/Frameleaf/Title=Frameleaf', LOC '$$$/Frameleaf/Relink/Missing=Choose a connected Library and Frameleaf album first.', 'warning')
      return
    end
    LrTasks.startAsyncTask(function()
      relinkAlbum(library, props.albumId, albumNames[props.albumId], photos)
    end)
  end)
end)
