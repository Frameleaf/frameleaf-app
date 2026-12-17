local LrDialogs = import 'LrDialogs'
local LrHttp = import 'LrHttp'
local LrTasks = import 'LrTasks'

local Connect = require 'Connect'

LrTasks.startAsyncTask(function()
  local library = Connect.lastLibrary()
  if not library then
    LrDialogs.message(
      LOC '$$$/Frameleaf/Title=Frameleaf',
      LOC '$$$/Frameleaf/Error/NotConnected=Connect Lightroom to your Library in the publish service settings first.',
      'info'
    )
    return
  end
  LrHttp.openUrlInBrowser(library)
end)
