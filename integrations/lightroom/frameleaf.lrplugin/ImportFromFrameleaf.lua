local LrApplication = import 'LrApplication'
local LrBinding = import 'LrBinding'
local LrDialogs = import 'LrDialogs'
local LrFileUtils = import 'LrFileUtils'
local LrFunctionContext = import 'LrFunctionContext'
local LrPathUtils = import 'LrPathUtils'
local LrProgressScope = import 'LrProgressScope'
local LrTasks = import 'LrTasks'
local LrView = import 'LrView'

local Connect = require 'Connect'
local Util = require 'Util'

local bind = LrView.bind

local function importAlbum(library, albumId, albumName, variant, destFolder, onlyNew)
  local progress = LrProgressScope { title = LOC '$$$/Frameleaf/Import/Progress=Importing from Frameleaf' }
  local imported, skipped, failed = 0, 0, 0
  local sinceIso = onlyNew and Connect.lastImportTime(library, albumId) or nil
  local ok, err = LrTasks.pcall(function()
    local conn = Connect.session(library)
    local allAssets, page = {}, 1
    while true do
      if progress:isCanceled() then break end
      local res = Connect.albumAssets(conn, albumId, page, 100)
      local items = type(res) == 'table' and res.items or {}
      for _, item in ipairs(items) do
        local ts = item.createdAt or item.updatedAt
        if not sinceIso or not ts or ts > sinceIso then
          allAssets[#allAssets + 1] = item
        else
          skipped = skipped + 1
        end
      end
      if #items < 100 then break end
      page = page + 1
    end

    local total = #allAssets
    local syncedAt = Util.isoUtc(os.time())
    if total == 0 then
      Connect.setLastImportTime(library, albumId, syncedAt)
      return
    end
    local catalog = LrApplication.activeCatalog()

    for i, asset in ipairs(allAssets) do
      if progress:isCanceled() then break end
      progress:setPortionComplete((i - 1) / total)
      progress:setCaption(LOC('$$$/Frameleaf/Import/Item=Importing ^1 of ^2…', tostring(i), tostring(total)))
      local tempPath = LrFileUtils.chooseUniqueFileName(LrPathUtils.child(destFolder, 'frameleaf-' .. asset.id .. '.tmp'))
      local dlOk, contentType = LrTasks.pcall(Connect.downloadRendition, conn, asset.id, variant, tempPath)
      if not dlOk then
        LrFileUtils.delete(tempPath)
        local kind = Connect.kindOf(contentType)
        if kind == 'reconnect' or kind == 'forbidden' then error(contentType, 0) end
        failed = failed + 1
      else
        local filename = Util.downloadFilename(asset, contentType)
        local finalPath = LrPathUtils.child(destFolder, filename)
        if LrFileUtils.exists(finalPath) then
          LrFileUtils.delete(tempPath)
          skipped = skipped + 1
        else
          LrFileUtils.move(tempPath, finalPath)
          local added
          catalog:withWriteAccessDo(LOC '$$$/Frameleaf/Import/Title=Import from Frameleaf', function()
            added = catalog:addPhoto(finalPath)
            if added then
              added:setPropertyForPlugin(_PLUGIN, 'assetId', asset.id)
              added:setPropertyForPlugin(_PLUGIN, 'albumName', albumName or '')
              added:setPropertyForPlugin(_PLUGIN, 'photoUrl', library .. '/photos/' .. asset.id)
              added:setPropertyForPlugin(_PLUGIN, 'publishedAt', syncedAt)
              added:setPropertyForPlugin(_PLUGIN, 'syncStatus', 'imported')
            end
          end)
          if added then imported = imported + 1 else failed = failed + 1 end
        end
      end
    end
    if not progress:isCanceled() and failed == 0 then
      Connect.setLastImportTime(library, albumId, syncedAt)
    end
  end)
  progress:done()
  if not ok then
    LrDialogs.message(LOC '$$$/Frameleaf/Title=Frameleaf', Connect.messageOf(err), 'critical')
    return
  end
  LrDialogs.message(
    LOC '$$$/Frameleaf/Import/Title=Import from Frameleaf',
    LOC('$$$/Frameleaf/Import/Done=Imported ^1, skipped ^2 existing, ^3 failed.', tostring(imported), tostring(skipped), tostring(failed)),
    'info'
  )
end

LrTasks.startAsyncTask(function()
  LrFunctionContext.callWithContext('importFromFrameleaf', function(context)
    local known = Connect.knownLibraries()
    local libraryItems = {}
    for _, url in ipairs(known) do libraryItems[#libraryItems + 1] = { title = url, value = url } end
    local props = LrBinding.makePropertyTable(context)
    props.libraryUrl = Connect.lastLibrary() or (known[1] or '')
    props.selectedLibrary = props.libraryUrl
    props.libraryItems = libraryItems
    props.albumId = ''
    props.albumItems = {}
    props.variant = 'display'
    props.variantItems = {
      { title = LOC '$$$/Frameleaf/Import/Quality/Display=Display JPEG (1920px)', value = 'display' },
    }
    props.destFolder = LrPathUtils.getStandardFilePath('pictures') or ''
    props.onlyNew = false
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
        local ok, res = LrTasks.pcall(function()
          local conn = Connect.session(library)
          return { caps = Connect.capabilities(conn), albums = Connect.readableAlbums(conn) }
        end)
        if not ok then
          props.status = Connect.messageOf(res)
          return
        end
        local items = {}
        albumNames = {}
        for _, album in ipairs(res.albums) do
          items[#items + 1] = { title = album.name, value = album.id }
          albumNames[album.id] = album.name
        end
        props.albumItems = items
        if #items > 0 and (props.albumId == '' or not albumNames[props.albumId]) then
          props.albumId = items[1].value
        end
        local variants = {
          { title = LOC '$$$/Frameleaf/Import/Quality/Display=Display JPEG (1920px)', value = 'display' },
        }
        if res.caps and res.caps.limits and res.caps.limits.originalsAllowed then
          table.insert(variants, 1, { title = LOC '$$$/Frameleaf/Import/Quality/Original=Original file', value = 'original' })
          props.variant = 'original'
        else
          props.variant = 'display'
        end
        props.variantItems = variants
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
    }
    if #libraryItems > 1 then
      rows[#rows + 1] = f:row {
        f:static_text { title = LOC '$$$/Frameleaf/Import/SwitchLibrary=Connected Library:', alignment = 'right', width = LrView.share 'imp_label' },
        f:popup_menu { value = bind 'selectedLibrary', items = bind 'libraryItems', width_in_chars = 34 },
      }
    end
    rows[#rows + 1] = f:row {
      f:static_text { title = LOC '$$$/Frameleaf/Library/Label=Library address:', alignment = 'right', width = LrView.share 'imp_label' },
      f:edit_field { value = bind 'libraryUrl', width_in_chars = 34 },
      f:push_button { title = LOC '$$$/Frameleaf/Import/Refresh=Refresh', action = loadLibrary },
    }
    rows[#rows + 1] = f:row {
      f:spacer { width = LrView.share 'imp_label' },
      f:static_text { title = bind 'status', width_in_chars = 42, size = 'small' },
    }
    rows[#rows + 1] = f:row {
      f:static_text { title = LOC '$$$/Frameleaf/Album/Label=Frameleaf album:', alignment = 'right', width = LrView.share 'imp_label' },
      f:popup_menu { value = bind 'albumId', items = bind 'albumItems', width_in_chars = 34 },
    }
    rows[#rows + 1] = f:row {
      f:static_text { title = LOC '$$$/Frameleaf/Import/Quality=Quality:', alignment = 'right', width = LrView.share 'imp_label' },
      f:popup_menu { value = bind 'variant', items = bind 'variantItems', width_in_chars = 34 },
    }
    rows[#rows + 1] = f:row {
      f:static_text { title = LOC '$$$/Frameleaf/Import/Folder=Save to folder:', alignment = 'right', width = LrView.share 'imp_label' },
      f:edit_field { value = bind 'destFolder', width_in_chars = 34 },
      f:push_button {
        title = LOC '$$$/Frameleaf/Import/Choose=Choose…',
        action = function()
          local chosen = LrDialogs.runOpenPanel {
            title = LOC '$$$/Frameleaf/Import/Folder=Save to folder:',
            canChooseFiles = false,
            canChooseDirectories = true,
            allowsMultipleSelection = false,
          }
          if chosen and chosen[1] then props.destFolder = chosen[1] end
        end,
      },
    }
    rows[#rows + 1] = f:row {
      f:spacer { width = LrView.share 'imp_label' },
      f:checkbox { title = LOC '$$$/Frameleaf/Import/OnlyNew=Import only new photos since last sync', value = bind 'onlyNew' },
    }
    local contents = f:column(rows)

    local result = LrDialogs.presentModalDialog {
      title = LOC '$$$/Frameleaf/Import/Title=Import from Frameleaf',
      contents = contents,
      actionVerb = LOC '$$$/Frameleaf/Import/Action=Import',
    }
    if result ~= 'ok' then return end
    local library = Util.normalizeLibraryUrl(props.libraryUrl)
    if not library or props.albumId == '' or props.destFolder == '' then
      LrDialogs.message(LOC '$$$/Frameleaf/Title=Frameleaf', LOC '$$$/Frameleaf/Import/Missing=Choose a connected Library, album, and destination folder first.', 'warning')
      return
    end
    LrTasks.startAsyncTask(function()
      importAlbum(library, props.albumId, albumNames[props.albumId], props.variant, props.destFolder, props.onlyNew)
    end)
  end)
end)
