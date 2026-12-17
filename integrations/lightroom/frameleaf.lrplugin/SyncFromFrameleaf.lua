-- Pull client favorites and star ratings from Frameleaf back into Lightroom Classic
-- as Pick Flags, Color Labels, Keywords, and Star Ratings.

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

local function runSync(library, photos, opts)
  local progress = LrProgressScope { title = LOC '$$$/Frameleaf/Sync/Progress=Syncing picks from Frameleaf' }
  local updated, favorites, failed = 0, 0, 0
  local updates = {}

  local ok, err = LrTasks.pcall(function()
    local conn = Connect.session(library)
    local total = #photos
    for i, photo in ipairs(photos) do
      if progress:isCanceled() then break end
      progress:setPortionComplete((i - 1) / total)
      progress:setCaption(LOC('$$$/Frameleaf/Sync/Item=Checking ^1 of ^2…', tostring(i), tostring(total)))
      local assetId = photo:getPropertyForPlugin(_PLUGIN, 'assetId')
      if type(assetId) == 'string' and assetId ~= '' then
        local aOk, asset = LrTasks.pcall(Connect.getAsset, conn, assetId)
        if aOk and type(asset) == 'table' then
          updates[#updates + 1] = { photo = photo, asset = asset }
        else
          local kind = Connect.kindOf(asset)
          if kind == 'reconnect' or kind == 'forbidden' then error(asset, 0) end
          failed = failed + 1
        end
      end
    end

    if #updates > 0 and not progress:isCanceled() then
      local catalog = LrApplication.activeCatalog()
      local kwText = type(opts.favoriteKeyword) == 'string' and opts.favoriteKeyword:match('^%s*(.-)%s*$') or ''
      catalog:withWriteAccessDo(LOC '$$$/Frameleaf/Sync/Title=Sync Client Picks & Ratings', function()
        local keywordObj = nil
        if kwText ~= '' then
          keywordObj = catalog:createKeyword(kwText, {}, true, nil, true)
        end
        for _, item in ipairs(updates) do
          local photo, asset = item.photo, item.asset
          local changed = false
          if asset.isFavorite then
            favorites = favorites + 1
            if opts.applyPickFlag then
              photo:setRawMetadata('pickStatus', 1)
              changed = true
            end
            if opts.colorLabel and opts.colorLabel ~= '' then
              photo:setRawMetadata('colorNameForLabel', opts.colorLabel)
              changed = true
            end
            if keywordObj then
              photo:addKeyword(keywordObj)
              changed = true
            end
          end
          if opts.syncRatings and type(asset.rating) == 'number' and asset.rating >= 0 and asset.rating <= 5 then
            photo:setRawMetadata('rating', asset.rating)
            changed = true
          end
          if changed then updated = updated + 1 end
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
    LOC '$$$/Frameleaf/Sync/Title=Sync Client Picks & Ratings',
    LOC('$$$/Frameleaf/Sync/Done=Checked ^1 photos: ^2 favorites found, ^3 updated in Lightroom, ^4 failed.', tostring(#updates), tostring(favorites), tostring(updated), tostring(failed)),
    'info'
  )
end

LrTasks.startAsyncTask(function()
  local catalog = LrApplication.activeCatalog()
  local selected = catalog:getTargetPhotos()
  local linked = {}
  for _, photo in ipairs(selected or {}) do
    local assetId = photo:getPropertyForPlugin(_PLUGIN, 'assetId')
    if type(assetId) == 'string' and assetId ~= '' then
      linked[#linked + 1] = photo
    end
  end
  if #linked == 0 then
    LrDialogs.message(
      LOC '$$$/Frameleaf/Sync/Title=Sync Client Picks & Ratings',
      LOC '$$$/Frameleaf/Sync/NoLinked=Select one or more photos that have already been published to or linked with Frameleaf.',
      'warning'
    )
    return
  end

  LrFunctionContext.callWithContext('syncFromFrameleaf', function(context)
    local known = Connect.knownLibraries()
    local libraryItems = {}
    for _, url in ipairs(known) do libraryItems[#libraryItems + 1] = { title = url, value = url } end
    local props = LrBinding.makePropertyTable(context)
    props.libraryUrl = Connect.lastLibrary() or (known[1] or '')
    props.selectedLibrary = props.libraryUrl
    props.libraryItems = libraryItems
    props.applyPickFlag = true
    props.colorLabel = 'green'
    props.favoriteKeyword = ''
    props.syncRatings = true

    props:addObserver('selectedLibrary', function(_, _, value)
      if type(value) == 'string' and value ~= '' then props.libraryUrl = value end
    end)

    local f = LrView.osFactory()
    local rows = {
      bind_to_object = props,
      spacing = f:control_spacing(),
      f:static_text {
        title = LOC('$$$/Frameleaf/Sync/Count=Ready to check ^1 Frameleaf-linked photos.', tostring(#linked)),
      },
    }
    if #libraryItems > 1 then
      rows[#rows + 1] = f:row {
        f:static_text { title = LOC '$$$/Frameleaf/Import/SwitchLibrary=Connected Library:', alignment = 'right', width = LrView.share 'sync_label' },
        f:popup_menu { value = bind 'selectedLibrary', items = bind 'libraryItems', width_in_chars = 32 },
      }
    end
    rows[#rows + 1] = f:row {
      f:static_text { title = LOC '$$$/Frameleaf/Library/Label=Library address:', alignment = 'right', width = LrView.share 'sync_label' },
      f:edit_field { value = bind 'libraryUrl', width_in_chars = 32 },
    }
    rows[#rows + 1] = f:row {
      f:spacer { width = LrView.share 'sync_label' },
      f:checkbox { title = LOC '$$$/Frameleaf/Sync/PickFlag=Mark Frameleaf favorites as Flagged (Pick)', value = bind 'applyPickFlag' },
    }
    rows[#rows + 1] = f:row {
      f:static_text { title = LOC '$$$/Frameleaf/Sync/ColorLabel=Favorite color label:', alignment = 'right', width = LrView.share 'sync_label' },
      f:popup_menu {
        value = bind 'colorLabel',
        items = {
          { title = LOC '$$$/Frameleaf/Sync/ColorNone=Don’t change', value = '' },
          { title = LOC '$$$/Frameleaf/Sync/ColorGreen=Green', value = 'green' },
          { title = LOC '$$$/Frameleaf/Sync/ColorBlue=Blue', value = 'blue' },
          { title = LOC '$$$/Frameleaf/Sync/ColorYellow=Yellow', value = 'yellow' },
          { title = LOC '$$$/Frameleaf/Sync/ColorPurple=Purple', value = 'purple' },
          { title = LOC '$$$/Frameleaf/Sync/ColorRed=Red', value = 'red' },
        },
        width_in_chars = 24,
      },
    }
    rows[#rows + 1] = f:row {
      f:static_text { title = LOC '$$$/Frameleaf/Sync/Keyword=Favorite keyword (optional):', alignment = 'right', width = LrView.share 'sync_label' },
      f:edit_field { value = bind 'favoriteKeyword', width_in_chars = 24 },
    }
    rows[#rows + 1] = f:row {
      f:spacer { width = LrView.share 'sync_label' },
      f:checkbox { title = LOC '$$$/Frameleaf/Sync/Ratings=Sync Frameleaf star ratings to Lightroom', value = bind 'syncRatings' },
    }

    local result = LrDialogs.presentModalDialog {
      title = LOC '$$$/Frameleaf/Sync/Title=Sync Client Picks & Ratings',
      contents = f:column(rows),
      actionVerb = LOC '$$$/Frameleaf/Sync/Action=Sync',
    }
    if result ~= 'ok' then return end
    local library = Util.normalizeLibraryUrl(props.libraryUrl)
    if not library or not Connect.isConnected(library) then
      LrDialogs.message(LOC '$$$/Frameleaf/Title=Frameleaf', LOC '$$$/Frameleaf/Error/NotConnected=Connect Lightroom to your Library in the publish service settings first.', 'warning')
      return
    end
    LrTasks.startAsyncTask(function()
      runSync(library, linked, {
        applyPickFlag = props.applyPickFlag,
        colorLabel = props.colorLabel,
        favoriteKeyword = props.favoriteKeyword,
        syncRatings = props.syncRatings,
      })
    end)
  end)
end)
