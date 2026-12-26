-- Frameleaf Connect client: discovery, OAuth (PKCE S256), token storage and resumable uploads.
-- Never log tokens, codes, authorization headers, transfer URLs or file names.

local LrFileUtils = import 'LrFileUtils'
local LrHttp = import 'LrHttp'
local LrLogger = import 'LrLogger'
local LrPasswords = import 'LrPasswords'
local LrPathUtils = import 'LrPathUtils'
local LrPrefs = import 'LrPrefs'
local LrTasks = import 'LrTasks'
local LrUUID = import 'LrUUID'

local Util = require 'Util'

local log = LrLogger('Frameleaf')
log:enable('logfile')

local Connect = {}

Connect.CALLBACK = 'lightroom://net.frameleaf.connect/oauth/callback'
Connect.CLIENT_NAME = 'Frameleaf for Lightroom Classic'
local TIMEOUT = 60
local PENDING_SECONDS = 15 * 60

local prefs = LrPrefs.prefsForPlugin()

---------------------------------------------------------------------------
-- Errors carry a user-facing message; callers show them with LrDialogs.
---------------------------------------------------------------------------

local ConnectError = {}
ConnectError.__index = ConnectError
ConnectError.__tostring = function(e) return e.message end

local function fail(message, kind)
  error(setmetatable({ message = message, kind = kind }, ConnectError), 0)
end
Connect.fail = fail

function Connect.messageOf(err)
  if type(err) == 'table' and err.message then return err.message end
  return tostring(err)
end

function Connect.kindOf(err)
  return type(err) == 'table' and err.kind or nil
end

---------------------------------------------------------------------------
-- HTTP
---------------------------------------------------------------------------

local function header(headers, name)
  if type(headers) ~= 'table' then return nil end
  name = name:lower()
  for _, h in ipairs(headers) do
    if type(h) == 'table' and h.field and h.field:lower() == name then return h.value end
  end
  return nil
end

local function decode(body)
  if type(body) ~= 'string' or body == '' then return nil end
  local ok, value = pcall(Util.decodeJson, body)
  return ok and value or nil
end

-- One HTTP exchange. Returns status, decoded JSON (or nil), raw headers. Network failures raise.
local function exchange(method, url, body, headers)
  local resBody, resHeaders
  if method == 'GET' then
    resBody, resHeaders = LrHttp.get(url, headers, TIMEOUT)
  else
    resBody, resHeaders = LrHttp.post(url, body or '', headers, method, TIMEOUT, body and #body or 0)
  end
  if type(resHeaders) ~= 'table' or not resHeaders.status then
    local reason = type(resHeaders) == 'table' and resHeaders.error and resHeaders.error.name or 'no response'
    log:warn(method .. ' failed: ' .. tostring(reason))
    fail(LOC('$$$/Frameleaf/Error/Network=Frameleaf couldn’t reach your Library. Check the address and that this computer can reach it.'), 'network')
  end
  return resHeaders.status, decode(resBody), resHeaders
end

local function serverMessage(status, data)
  local detail = type(data) == 'table' and (data.error_description or data.message) or nil
  if type(detail) == 'table' then detail = detail[1] end
  if type(detail) == 'string' and detail ~= '' then return detail end
  return LOC('$$$/Frameleaf/Error/Server=Frameleaf answered with error ^1.', tostring(status))
end

---------------------------------------------------------------------------
-- Connection storage: secrets in the OS keychain via LrPasswords, nothing secret in prefs.
---------------------------------------------------------------------------

local function secretKey(library) return 'net.frameleaf.connect:' .. library end

function Connect.load(library)
  if not library then return nil end
  local raw = LrPasswords.retrieve(secretKey(library))
  local conn = decode(raw)
  if type(conn) ~= 'table' or not conn.refreshToken then return nil end
  conn.library = library
  return conn
end

local function save(conn)
  LrPasswords.store(secretKey(conn.library), Util.encodeJson({
    clientId = conn.clientId,
    accessToken = conn.accessToken,
    refreshToken = conn.refreshToken,
    expiresAt = conn.expiresAt,
    resource = conn.resource,
    scope = conn.scope,
    tokenEndpoint = conn.tokenEndpoint,
    revocationEndpoint = conn.revocationEndpoint,
  }))
  prefs.lastLibraryUrl = conn.library
  local known = decode(prefs.knownLibraries) or {}
  prefs.knownLibraries = Util.encodeJson(Util.mergeKnownLibraries(known, conn.library, false))
end

function Connect.lastLibrary()
  return Util.normalizeLibraryUrl(prefs.lastLibraryUrl)
end

function Connect.knownLibraries()
  local list = decode(prefs.knownLibraries) or {}
  local last = Connect.lastLibrary()
  if last then list = Util.mergeKnownLibraries(list, last, false) end
  local out = {}
  for _, url in ipairs(list) do
    if Connect.isConnected(url) then out[#out + 1] = url end
  end
  return out
end

local function forget(library)
  LrPasswords.store(secretKey(library), '')
  local known = decode(prefs.knownLibraries) or {}
  prefs.knownLibraries = Util.encodeJson(Util.mergeKnownLibraries(known, library, true))
end

function Connect.isConnected(library)
  return Connect.load(library) ~= nil
end

---------------------------------------------------------------------------
-- Discovery and registration
---------------------------------------------------------------------------

local function listContains(list, target)
  if type(list) ~= 'table' then return false end
  for _, v in ipairs(list) do
    if v == target then return true end
  end
  return false
end

local function discover(library)
  local notLibrary = LOC('$$$/Frameleaf/Error/NotLibrary=This address isn’t a Frameleaf Library that supports Lightroom. Check the address, and ask your administrator to update Frameleaf if it is.')
  local status, resource = exchange('GET', library .. '/.well-known/oauth-protected-resource/api/connect', nil, {})
  if status ~= 200 or type(resource) ~= 'table' or type(resource.resource) ~= 'string' or not Util.sameOrigin(library, resource.resource) then
    fail(notLibrary)
  end
  local status2, server = exchange('GET', library .. '/.well-known/oauth-authorization-server', nil, {})
  if status2 ~= 200 or type(server) ~= 'table' or not server.authorization_endpoint or not server.token_endpoint then
    fail(notLibrary)
  end
  local issuer = type(server.issuer) == 'string' and server.issuer:gsub('/+$', '') or nil
  if issuer ~= library:gsub('/+$', '') then
    fail(notLibrary)
  end
  if not listContains(server.code_challenge_methods_supported, 'S256') then
    fail(notLibrary)
  end
  if not Util.sameOrigin(library, server.authorization_endpoint) or not Util.sameOrigin(library, server.token_endpoint) then
    fail(notLibrary)
  end
  if server.registration_endpoint ~= nil and not Util.sameOrigin(library, server.registration_endpoint) then
    fail(notLibrary)
  end
  if server.revocation_endpoint ~= nil and not Util.sameOrigin(library, server.revocation_endpoint) then
    fail(notLibrary)
  end
  return resource.resource, server
end

local function clientIds()
  return decode(prefs.clientIds) or {}
end

local function register(library, server)
  local known = clientIds()[library]
  if known then return known end
  if not server.registration_endpoint then
    fail(LOC('$$$/Frameleaf/Error/Registration=This Library doesn’t let apps register themselves. Ask its administrator to register Lightroom, then enter the app ID they give you.'))
  end
  local body = Util.encodeJson({
    client_name = Connect.CLIENT_NAME,
    redirect_uris = { Connect.CALLBACK },
    grant_types = { 'authorization_code', 'refresh_token' },
    response_types = { 'code' },
    token_endpoint_auth_method = 'none',
  })
  local status, data = exchange('POST', server.registration_endpoint, body, { { field = 'Content-Type', value = 'application/json' } })
  if status == 403 then
    fail(LOC('$$$/Frameleaf/Error/Registration=This Library doesn’t let apps register themselves. Ask its administrator to register Lightroom, then enter the app ID they give you.'))
  end
  if (status ~= 200 and status ~= 201) or type(data) ~= 'table' or not data.client_id then
    fail(serverMessage(status, data))
  end
  local ids = clientIds()
  ids[library] = data.client_id
  prefs.clientIds = Util.encodeJson(ids)
  return data.client_id
end

---------------------------------------------------------------------------
-- Sign-in: open the consent page; URLHandler.lua finishes it.
---------------------------------------------------------------------------

local function scopes(wantTags, wantDownloads, wantReplace)
  local list = 'library:read albums:write photos:upload'
  if wantTags then list = list .. ' tags:write' end
  if wantDownloads then list = list .. ' library:download' end
  if wantReplace then list = list .. ' photos:replace' end
  return list
end

function Connect.beginSignIn(library, manualClientId, wantTags, wantDownloads, wantReplace)
  local resource, server = discover(library)
  local clientId = (manualClientId and manualClientId:match('%S') and manualClientId:match('^%s*(.-)%s*$')) or register(library, server)
  -- Two v4 UUIDs: 64 characters of OS randomness, within PKCE's unreserved set.
  local verifier = (LrUUID.generateUUID() .. LrUUID.generateUUID()):gsub('-', '')
  local state = LrUUID.generateUUID()
  local requestedScope = scopes(wantTags, wantDownloads, wantReplace)
  prefs.pendingSignIn = Util.encodeJson({
    library = library,
    clientId = clientId,
    resource = resource,
    scope = requestedScope,
    tokenEndpoint = server.token_endpoint,
    revocationEndpoint = server.revocation_endpoint,
    issuer = server.issuer,
    verifier = verifier,
    state = state,
    startedAt = os.time(),
  })
  prefs.signInStatus = 'waiting'
  local url = server.authorization_endpoint .. '?' .. Util.formEncode({
    response_type = 'code',
    client_id = clientId,
    redirect_uri = Connect.CALLBACK,
    scope = requestedScope,
    resource = resource,
    state = state,
    code_challenge = Util.pkceChallenge(verifier),
    code_challenge_method = 'S256',
  })
  LrHttp.openUrlInBrowser(url)
end

-- Called from URLHandler with the callback URL. Returns true, or false and a message.
function Connect.finishSignIn(url)
  local pending = decode(prefs.pendingSignIn)
  local q = Util.parseQuery(url)
  local expired = LOC('$$$/Frameleaf/Error/State=That sign-in has expired. Start connecting again from Lightroom.')
  if type(pending) ~= 'table' or q.state ~= pending.state or os.time() - (pending.startedAt or 0) > PENDING_SECONDS then
    return false, expired
  end
  -- Single use: a replayed callback finds nothing pending.
  prefs.pendingSignIn = nil
  prefs.signInStatus = 'exchanging'
  local ok, err = LrTasks.pcall(function()
    if q.iss and pending.issuer and q.iss ~= pending.issuer then fail(expired) end
    if q.error == 'access_denied' then
      fail(LOC('$$$/Frameleaf/Error/Denied=Lightroom wasn’t connected because access wasn’t allowed.'))
    end
    if q.error then fail(LOC('$$$/Frameleaf/Error/Consent=Frameleaf didn’t connect: ^1', q.error_description or q.error)) end
    if not q.code then fail(expired) end
    local status, data = exchange('POST', pending.tokenEndpoint, Util.formEncode({
      grant_type = 'authorization_code',
      code = q.code,
      redirect_uri = Connect.CALLBACK,
      client_id = pending.clientId,
      code_verifier = pending.verifier,
      resource = pending.resource,
    }), { { field = 'Content-Type', value = 'application/x-www-form-urlencoded' } })
    if status ~= 200 or type(data) ~= 'table' or not data.access_token or not data.refresh_token then
      fail(serverMessage(status, data))
    end
    save({
      library = pending.library,
      clientId = pending.clientId,
      accessToken = data.access_token,
      refreshToken = data.refresh_token,
      expiresAt = os.time() + (tonumber(data.expires_in) or 300),
      resource = pending.resource,
      scope = data.scope or pending.scope,
      tokenEndpoint = pending.tokenEndpoint,
      revocationEndpoint = pending.revocationEndpoint,
    })
  end)
  prefs.signInStatus = ok and ('connected:' .. pending.library) or 'failed'
  if not ok then return false, Connect.messageOf(err) end
  return true
end

-- Yields until URLHandler finishes; true when connected, false on failure or timeout.
function Connect.waitForSignIn(library)
  local deadline = os.time() + PENDING_SECONDS
  while os.time() < deadline do
    local status = prefs.signInStatus
    if status == 'connected:' .. library then prefs.signInStatus = nil; return true end
    if status ~= 'waiting' and status ~= 'exchanging' then return false end
    LrTasks.sleep(1)
  end
  return false
end

function Connect.disconnect(library)
  local conn = Connect.load(library)
  forget(library)
  if conn and conn.revocationEndpoint then
    -- Revocation accepts a consumed refresh token for the same grant; failures still leave Lightroom signed out.
    LrTasks.pcall(exchange, 'POST', conn.revocationEndpoint, Util.formEncode({ client_id = conn.clientId, token = conn.refreshToken }),
      { { field = 'Content-Type', value = 'application/x-www-form-urlencoded' } })
  end
end

---------------------------------------------------------------------------
-- Tokens. Refresh tokens rotate and reuse revokes the grant, so refreshes are serialized
-- and always start from the newest stored pair.
---------------------------------------------------------------------------

local refreshing = false

local function refresh(conn)
  while refreshing do LrTasks.sleep(0.2) end
  local stored = Connect.load(conn.library)
  if not stored then fail(LOC('$$$/Frameleaf/Error/Reconnect=Your connection to Frameleaf has ended. Open the publish service settings and connect again.'), 'reconnect') end
  if stored.refreshToken ~= conn.refreshToken then
    for k, v in pairs(stored) do conn[k] = v end
    return
  end
  refreshing = true
  local ok, err = LrTasks.pcall(function()
    local status, data = exchange('POST', conn.tokenEndpoint, Util.formEncode({
      grant_type = 'refresh_token',
      refresh_token = conn.refreshToken,
      client_id = conn.clientId,
      resource = conn.resource,
    }), { { field = 'Content-Type', value = 'application/x-www-form-urlencoded' } })
    if status == 400 or status == 401 then
      forget(conn.library)
      fail(LOC('$$$/Frameleaf/Error/Reconnect=Your connection to Frameleaf has ended. Open the publish service settings and connect again.'), 'reconnect')
    end
    if status ~= 200 or type(data) ~= 'table' or not data.access_token or not data.refresh_token then
      fail(serverMessage(status, data))
    end
    conn.accessToken = data.access_token
    conn.refreshToken = data.refresh_token
    conn.expiresAt = os.time() + (tonumber(data.expires_in) or 300)
    save(conn)
  end)
  refreshing = false
  if not ok then error(err, 0) end
end

function Connect.session(library)
  local conn = Connect.load(library)
  if not conn then
    fail(LOC('$$$/Frameleaf/Error/NotConnected=Connect Lightroom to your Library in the publish service settings first.'), 'reconnect')
  end
  return conn
end

-- A request ID the Library has closed: canceled, expired, its photo gone, or used for something else. Waiting can't help.
local SPENT_REQUEST = {
  ['Request ID payload changed'] = true,
  ['Connect operation unavailable'] = true,
}

-- Authenticated Connect API call. path is relative to /api/connect.
function Connect.api(conn, method, path, body, extraHeaders, rawBody)
  if (conn.expiresAt or 0) - 30 < os.time() then refresh(conn) end
  local payload = rawBody or (body ~= nil and Util.encodeJson(body) or nil)
  for attempt = 1, 6 do
    local headers = { { field = 'Authorization', value = 'Bearer ' .. conn.accessToken } }
    if body ~= nil then headers[#headers + 1] = { field = 'Content-Type', value = 'application/json' } end
    for _, h in ipairs(extraHeaders or {}) do headers[#headers + 1] = h end
    local status, data, resHeaders = exchange(method, conn.library .. '/api/connect/' .. path, payload, headers)
    if status == 401 and attempt == 1 then
      refresh(conn)
    elseif status == 409 and type(data) == 'table' and SPENT_REQUEST[data.message] then
      fail(data.message, 'conflict')
    elseif (status == 409 or status == 429 or status == 502 or status == 503 or status == 504) and attempt < 6 then
      -- Album hierarchy/access is changing, rate-limited, or proxy blip; retry the same idempotent request.
      local wait = (status == 429 or status == 503) and Util.retryAfterSeconds(header(resHeaders, 'Retry-After'), 15) or nil
      LrTasks.sleep(wait or (2 * attempt))
    else
      if status == 401 then
        fail(LOC('$$$/Frameleaf/Error/Reconnect=Your connection to Frameleaf has ended. Open the publish service settings and connect again.'), 'reconnect')
      end
      if status == 403 then
        fail(LOC('$$$/Frameleaf/Error/Forbidden=This connection isn’t allowed to do that: ^1', serverMessage(status, data)), 'forbidden')
      end
      if status >= 400 then fail(serverMessage(status, data), 'http') end
      return data, status, resHeaders
    end
  end
  fail(LOC('$$$/Frameleaf/Error/Busy=Frameleaf is busy. Try again in a moment.'), 'busy')
end

function Connect.writableAlbums(conn)
  local data = Connect.api(conn, 'GET', 'albums')
  local out = {}
  for _, album in ipairs(type(data) == 'table' and data.items or {}) do
    if album.canWrite and (album.workspace == 'photo' or album.workspace == 'both') then out[#out + 1] = album end
  end
  table.sort(out, function(a, b) return (a.name or ''):lower() < (b.name or ''):lower() end)
  return out
end

function Connect.readableAlbums(conn)
  local data = Connect.api(conn, 'GET', 'albums')
  local out = {}
  for _, album in ipairs(type(data) == 'table' and data.items or {}) do
    if album.canRead then out[#out + 1] = album end
  end
  table.sort(out, function(a, b) return (a.name or ''):lower() < (b.name or ''):lower() end)
  return out
end

function Connect.albumAssets(conn, albumId, page, size)
  local query = Util.formEncode({
    albumId = albumId,
    page = tostring(page or 1),
    size = tostring(size or 100),
  })
  return Connect.api(conn, 'GET', 'assets?' .. query)
end

-- Downloads a binary rendition (display, preview, thumbnail, or original) to destPath.
-- Returns the Content-Type header, and the extension of the file the Library sent when it says.
function Connect.downloadRendition(conn, assetId, variant, destPath)
  if (conn.expiresAt or 0) - 30 < os.time() then refresh(conn) end
  local path = 'assets/' .. assetId .. '/rendition?' .. Util.formEncode({ variant = variant or 'display' })
  for attempt = 1, 4 do
    local headers = { { field = 'Authorization', value = 'Bearer ' .. conn.accessToken } }
    local resBody, resHeaders = LrHttp.get(conn.library .. '/api/connect/' .. path, headers, TIMEOUT)
    if type(resHeaders) ~= 'table' or not resHeaders.status then
      fail(LOC('$$$/Frameleaf/Error/Network=Frameleaf couldn’t reach your Library. Check the address and that this computer can reach it.'), 'network')
    end
    local status = resHeaders.status
    if status == 401 and attempt == 1 then
      refresh(conn)
    elseif (status == 429 or status == 502 or status == 503 or status == 504) and attempt < 4 then
      local wait = Util.retryAfterSeconds(header(resHeaders, 'Retry-After'), 15)
      LrTasks.sleep(wait or (2 * attempt))
    elseif status == 401 then
      fail(LOC('$$$/Frameleaf/Error/Reconnect=Your connection to Frameleaf has ended. Open the publish service settings and connect again.'), 'reconnect')
    elseif status == 403 then
      fail(LOC('$$$/Frameleaf/Error/Forbidden=This connection isn’t allowed to do that: ^1', serverMessage(status, decode(resBody))), 'forbidden')
    elseif status >= 400 then
      fail(serverMessage(status, decode(resBody)), 'http')
    else
      local f = io.open(destPath, 'wb')
      if not f then fail(LOC('$$$/Frameleaf/Error/WriteFile=Lightroom couldn’t save the downloaded file.')) end
      f:write(resBody or '')
      f:close()
      local name = header(resHeaders, 'Content-Disposition') or ''
      return header(resHeaders, 'Content-Type') or 'image/jpeg', name:match('%.(%w+)"?%s*$')
    end
  end
  fail(LOC('$$$/Frameleaf/Error/Busy=Frameleaf is busy. Try again in a moment.'), 'busy')
end

function Connect.createAlbum(conn, name, collectionId, folder, parentAlbumId)
  local body = {
    requestId = Util.albumRequestId(collectionId, folder),
    name = name,
    workspace = 'photo',
  }
  if parentAlbumId and parentAlbumId ~= '' then body.parentAlbumId = parentAlbumId end
  local ok, album = LrTasks.pcall(Connect.api, conn, 'POST', 'albums', body)
  if not ok and Connect.kindOf(album) == 'conflict' then
    -- The album this ID made was deleted in Frameleaf, which never makes it again for the same ID: ask as a new request.
    body.requestId = body.requestId .. '-' .. LrUUID.generateUUID():sub(1, 8)
    ok, album = LrTasks.pcall(Connect.api, conn, 'POST', 'albums', body)
  end
  if not ok then error(album, 0) end
  if type(album) ~= 'table' or not album.id then fail(serverMessage(500, album)) end
  return album
end

function Connect.updateAlbum(conn, albumId, fields)
  return Connect.api(conn, 'PATCH', 'albums/' .. albumId, fields)
end

function Connect.getAsset(conn, assetId)
  return Connect.api(conn, 'GET', 'assets/' .. assetId)
end

function Connect.updateAsset(conn, assetId, fields)
  return Connect.api(conn, 'PATCH', 'assets/' .. assetId, fields)
end

function Connect.assetComments(conn, assetId)
  local data = Connect.api(conn, 'GET', 'assets/' .. assetId .. '/comments')
  return type(data) == 'table' and data.items or {}
end

function Connect.createAssetComment(conn, assetId, albumId, comment)
  return Connect.api(conn, 'POST', 'assets/' .. assetId .. '/comments', {
    albumId = albumId,
    comment = comment,
  })
end

---------------------------------------------------------------------------
-- Upload
---------------------------------------------------------------------------

-- Adds photos already in the Library to an album.
function Connect.addAssets(conn, albumId, assetIds)
  return Connect.api(conn, 'POST', 'albums/' .. albumId .. '/assets', { assetIds = assetIds })
end

-- SHA-256 of a file using the OS (shasum on macOS, certutil on Windows).
function Connect.fileSha256(path)
  -- Uploads run side by side: each needs a file of its own.
  local out = LrPathUtils.child(LrPathUtils.getStandardFilePath('temp'), 'frameleaf-sha-' .. LrUUID.generateUUID() .. '.txt')
  local cmd
  if WIN_ENV then
    if not Util.isSafeWindowsPath(path) or not Util.isSafeWindowsPath(out) then
      fail(LOC('$$$/Frameleaf/Error/Hash=Lightroom couldn’t check the exported file.'))
    end
    cmd = '"certutil -hashfile "' .. path .. '" SHA256 > "' .. out .. '""'
  else
    cmd = "/usr/bin/shasum -a 256 '" .. path:gsub("'", "'\\''") .. "' > '" .. out:gsub("'", "'\\''") .. "'"
  end
  local status = LrTasks.execute(cmd)
  local text = LrFileUtils.readFile(out)
  LrFileUtils.delete(out)
  local digest = status == 0 and Util.parseDigest(text) or nil
  if not digest then fail(LOC('$$$/Frameleaf/Error/Hash=Lightroom couldn’t check the exported file.')) end
  return digest
end

local function readChunk(path, offset, length)
  local f = io.open(path, 'rb')
  if not f then fail(LOC('$$$/Frameleaf/Error/Hash=Lightroom couldn’t check the exported file.')) end
  f:seek('set', offset)
  local data = f:read(length)
  f:close()
  return data or ''
end

-- Uploads one rendered photo (JPEG/PNG) or video (MP4) into albumId. Returns the receipt { assetId, status }.
function Connect.upload(conn, opts)
  local path, limits = opts.path, opts.limits or {}
  local contentType = Util.uploadContentType(path)
  if not contentType then
    fail(LOC('$$$/Frameleaf/Error/UnsupportedFormat=Frameleaf accepts JPEG, PNG, and MP4 (H.264) files. Check your export format and video settings.'))
  end
  local attrs = LrFileUtils.fileAttributes(path)
  local size = attrs and attrs.fileSize
  if not size then
    fail(LOC('$$$/Frameleaf/Error/Hash=Lightroom couldn’t check the exported file.'))
  end
  if limits.maxUploadBytes and size > limits.maxUploadBytes then
    fail(LOC('$$$/Frameleaf/Error/TooLarge=This photo is larger than your Library accepts. Export it smaller and try again.'))
  end
  local sha = Connect.fileSha256(path)
  local target = (opts.replaceAssetId and opts.replaceAssetId ~= '' and opts.replaceAssetId) or opts.stackOverAssetId
  local requestId = Util.requestId(opts.localIdentifier, sha, opts.albumId, target)
  local created = opts.capturedAt or Util.isoUtc(os.time())
  local uploadBody = {
    requestId = requestId,
    albumId = opts.albumId,
    workspace = 'photo',
    filename = Util.uploadFilename(path, contentType),
    size = size,
    sha256 = sha,
    contentType = contentType,
    fileCreatedAt = created,
    -- The same for the same photo, not the time of this render: a retry has to be the same request.
    fileModifiedAt = created,
  }
  if opts.replaceAssetId and opts.replaceAssetId ~= '' then
    uploadBody.replaceAssetId = opts.replaceAssetId
  elseif opts.stackOverAssetId and opts.stackOverAssetId ~= '' then
    uploadBody.stackOverAssetId = opts.stackOverAssetId
  end
  local ok, state = LrTasks.pcall(Connect.api, conn, 'POST', 'uploads', uploadBody)
  if not ok and Connect.kindOf(state) == 'conflict' then
    -- The Library knows a file by its bytes, so a new request for one it has doesn't add it twice.
    requestId = requestId .. '-' .. LrUUID.generateUUID():sub(1, 8)
    uploadBody.requestId = requestId
    ok, state = LrTasks.pcall(Connect.api, conn, 'POST', 'uploads', uploadBody)
  end
  if not ok then error(state, 0) end
  if state.receipt then return state.receipt end

  local chunkSize = math.min(tonumber(limits.maxAppendBytes) or 8388608, 8388608)
  local offset, failures = tonumber(state.offset) or 0, 0
  while offset < size and state.state == 'receiving' do
    if opts.isCanceled and opts.isCanceled() then
      LrTasks.pcall(Connect.api, conn, 'DELETE', 'uploads/' .. state.id)
      fail(LOC('$$$/Frameleaf/Error/Canceled=Publishing was canceled.'), 'canceled')
    end
    local length = math.min(chunkSize, size - offset)
    local last = offset + length >= size
    local ok, result = LrTasks.pcall(Connect.api, conn, 'PATCH', 'uploads/' .. state.id, nil, {
      { field = 'Content-Type', value = 'application/partial-upload' },
      { field = 'Upload-Draft-Interop-Version', value = '9' },
      { field = 'Upload-Offset', value = string.format('%d', offset) },
      { field = 'Upload-Complete', value = last and '?1' or '?0' },
    }, readChunk(path, offset, length))
    if ok and type(result) == 'table' then
      state = result
      failures = 0
    else
      local kind = Connect.kindOf(result)
      failures = failures + 1
      if kind == 'reconnect' or kind == 'forbidden' or failures > 3 then error(result, 0) end
      LrTasks.sleep(2 * failures)
      -- Resume from the server's durable offset.
      state = Connect.api(conn, 'GET', 'uploads/' .. state.id)
    end
    offset = tonumber(state.offset) or offset
    if opts.progress then opts.progress(offset / size) end
  end
  if state.receipt then return state.receipt end
  local receipt = Connect.api(conn, 'POST', 'uploads/' .. state.id .. '/commit', { requestId = requestId, sha256 = sha })
  if type(receipt) ~= 'table' or not receipt.assetId then fail(serverMessage(500, receipt)) end
  return receipt
end

function Connect.addTags(conn, assetId, tags)
  for _, batch in ipairs(Util.chunk(tags, 20)) do
    Connect.api(conn, 'POST', 'assets/' .. assetId .. '/tags', { tags = batch })
  end
end

-- Replace the full tag set on an asset (so removed Lightroom keywords are also removed in Frameleaf).
-- Falls back to additive POST /tags on older Frameleaf servers that do not expose PUT /assets/:id/tags.
function Connect.replaceTags(conn, assetId, tags)
  local list = type(tags) == 'table' and tags or {}
  local payload = { tags = #list > 0 and list or Util.emptyArray }
  local ok, err = LrTasks.pcall(Connect.api, conn, 'PUT', 'assets/' .. assetId .. '/tags', payload)
  if ok then return err end
  local kind = Connect.kindOf(err)
  if kind == 'reconnect' or kind == 'forbidden' then error(err, 0) end
  if #list > 0 then Connect.addTags(conn, assetId, list) end
end

-- The photos imported from an album, so "only new" also finds older photos added to it later.
function Connect.importedAssetIds(library, albumId)
  local all = decode(prefs.importedAssets) or {}
  return all[tostring(library) .. '|' .. tostring(albumId)] or {}
end

function Connect.addImportedAssetIds(library, albumId, assetIds)
  local all = decode(prefs.importedAssets) or {}
  local key, seen, ids = tostring(library) .. '|' .. tostring(albumId), {}, {}
  for _, list in ipairs({ all[key] or {}, assetIds }) do
    for _, id in ipairs(list) do
      if not seen[id] then
        seen[id] = true
        ids[#ids + 1] = id
      end
    end
  end
  if #ids == 0 then return end
  all[key] = ids
  prefs.importedAssets = Util.encodeJson(all)
end

-- Non-intrusive plugin update check (cached for 7 days). Never raises on network failure.
local UPDATE_CHECK_INTERVAL = 7 * 24 * 60 * 60
function Connect.checkPluginUpdate(currentVersion, force)
  if type(currentVersion) ~= 'string' or currentVersion == '' or currentVersion == 'development' then
    return nil
  end
  local now = os.time()
  local lastCheck = tonumber(prefs.lastUpdateCheckAt) or 0
  if not force and (now - lastCheck) < UPDATE_CHECK_INTERVAL then
    local cached = prefs.latestPluginVersion
    if cached and Util.compareVersions(currentVersion, cached) == -1 then
      return { version = cached, url = prefs.latestPluginUrl or 'https://github.com/Frameleaf/frameleaf-app/releases/latest' }
    end
    return nil
  end
  local ok, result = LrTasks.pcall(function()
    local status, data = exchange('GET', 'https://api.github.com/repos/Frameleaf/frameleaf-app/releases/latest', nil, {
      { field = 'Accept', value = 'application/vnd.github+json' },
      { field = 'User-Agent', value = 'Frameleaf-Lightroom-Plugin' },
    })
    prefs.lastUpdateCheckAt = now
    if status ~= 200 or type(data) ~= 'table' or type(data.tag_name) ~= 'string' then return nil end
    local latest = data.tag_name:gsub('^v', '')
    prefs.latestPluginVersion = latest
    prefs.latestPluginUrl = data.html_url or 'https://github.com/Frameleaf/frameleaf-app/releases/latest'
    if Util.compareVersions(currentVersion, latest) == -1 then
      return { version = latest, url = prefs.latestPluginUrl }
    end
    return nil
  end)
  return ok and result or nil
end

function Connect.capabilities(conn)
  return Connect.api(conn, 'GET', 'capabilities')
end

return Connect
