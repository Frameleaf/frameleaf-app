-- Copy the active Frameleaf published collection's album URL (or selected photo's URL)
-- to the system clipboard and optionally open it in the browser.

local LrApplication = import 'LrApplication'
local LrDialogs = import 'LrDialogs'
local LrFileUtils = import 'LrFileUtils'
local LrHttp = import 'LrHttp'
local LrPathUtils = import 'LrPathUtils'
local LrTasks = import 'LrTasks'

local Connect = require 'Connect'
local Util = require 'Util'

local function copyToClipboard(text)
  local tmp = LrFileUtils.chooseUniqueFileName(LrPathUtils.child(LrPathUtils.getStandardFilePath('temp'), 'frameleaf-url.txt'))
  local f = io.open(tmp, 'wb')
  if not f then return false end
  f:write(text)
  f:close()
  local cmd
  if WIN_ENV then
    cmd = '"clip < "' .. tmp .. '""'
  else
    cmd = "/usr/bin/pbcopy < '" .. tmp:gsub("'", "'\\''") .. "'"
  end
  local status = LrTasks.execute(cmd)
  LrFileUtils.delete(tmp)
  return status == 0
end

LrTasks.startAsyncTask(function()
  local catalog = LrApplication.activeCatalog()
  local url = nil

  for _, source in ipairs(catalog:getActiveSources() or {}) do
    if type(source) == 'table' and source.getRemoteId and source.getService then
      local svcOk, svc = pcall(function() return source:getService() end)
      if svcOk and svc and svc.getPluginId and svc:getPluginId() == _PLUGIN.id then
        local remoteId = source:getRemoteId()
        if type(remoteId) == 'string' and remoteId ~= '' then
          local ps = svc:getPublishSettings()
          local lib = Util.normalizeLibraryUrl(ps and ps.libraryUrl) or Connect.lastLibrary()
          if lib then
            url = lib .. '/albums/' .. remoteId
            break
          end
        end
      end
    end
  end

  if not url then
    local photo = catalog:getTargetPhoto()
    local photoUrl = photo and photo:getPropertyForPlugin(_PLUGIN, 'photoUrl') or nil
    if type(photoUrl) == 'string' and photoUrl ~= '' then
      url = photoUrl
    end
  end

  if not url then
    LrDialogs.message(
      LOC '$$$/Frameleaf/CopyLink/Title=Copy Frameleaf Album Link',
      LOC '$$$/Frameleaf/CopyLink/None=Select a published Frameleaf collection or a published photo first.',
      'warning'
    )
    return
  end

  local copied = copyToClipboard(url)
  local choice = LrDialogs.confirm(
    copied and LOC '$$$/Frameleaf/CopyLink/Copied=Link copied to clipboard' or LOC '$$$/Frameleaf/CopyLink/Title=Copy Frameleaf Album Link',
    url,
    LOC '$$$/Frameleaf/CopyLink/Open=Open in Browser',
    LOC '$$$/Frameleaf/CopyLink/Close=Close'
  )
  if choice == 'ok' then
    LrHttp.openUrlInBrowser(url)
  end
end)
