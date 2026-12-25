-- Connect.lua against a fake Lightroom SDK and a fake Library.
package.path = 'frameleaf.lrplugin/?.lua;' .. package.path
local Util = require('Util')

local logged, passwords, prefs, opened, server
local uuids = 0

_G.LOC = function(s, ...)
  local args = { ... }
  return (s:gsub('^%$%$%$/[^=]*=', ''):gsub('%^(%d)', function(n) return tostring(args[tonumber(n)]) end))
end

local function headerValue(headers, name)
  for _, h in ipairs(headers or {}) do
    if h.field:lower() == name:lower() then return h.value end
  end
end

local sdk = {
  LrHttp = {
    get = function(url, headers) return server('GET', url, nil, headers) end,
    post = function(url, body, headers, method) return server(method or 'POST', url, body, headers) end,
    openUrlInBrowser = function(url) opened = url end,
  },
  LrPasswords = {
    store = function(k, v) passwords[k] = v end,
    retrieve = function(k) return passwords[k] end,
  },
  LrPrefs = { prefsForPlugin = function() return prefs end },
  LrTasks = {
    sleep = function() end,
    pcall = pcall,
    execute = function(cmd) return os.execute(cmd) == true and 0 or 0 end,
  },
  LrUUID = { generateUUID = function() uuids = uuids + 1; return string.format('%08x-aaaa-4bbb-8ccc-%012d', uuids, uuids) end },
  LrLogger = function()
    return { enable = function() end, warn = function(_, m) logged[#logged + 1] = m end }
  end,
  LrFileUtils = {
    chooseUniqueFileName = function(p) return p end,
    readFile = function(p) local f = io.open(p, 'rb'); if not f then return nil end; local t = f:read('*a'); f:close(); return t end,
    delete = function(p) os.remove(p) end,
    fileAttributes = function(p) local f = io.open(p, 'rb'); local n = f:seek('end'); f:close(); return { fileSize = n } end,
  },
  LrPathUtils = {
    child = function(a, b) return a .. '/' .. b end,
    getStandardFilePath = function() return os.getenv('TMPDIR') or '/tmp' end,
  },
}
_G.import = function(name) return assert(sdk[name], name) end

local function respond(status, body, extra)
  local headers = extra or {}
  headers.status = status
  return body and Util.encodeJson(body) or '', headers
end

local LIB = 'https://photos.example.test'

local function reload()
  package.loaded.Connect = nil
  passwords, prefs, logged = {}, {}, {}
  return require('Connect')
end

describe('Connect', function()
  local Connect, tokens, refreshes

  local function connected()
    passwords['net.frameleaf.connect:' .. LIB] = Util.encodeJson({
      clientId = 'client-1', accessToken = 'access-0', refreshToken = 'refresh-0', expiresAt = os.time() + 600,
      resource = LIB .. '/api/connect', tokenEndpoint = LIB .. '/api/oauth/apps/token',
    })
  end

  before_each(function()
    Connect = reload()
    tokens, refreshes = { access = 'access-0', refresh = 'refresh-0' }, 0
  end)

  -- Token endpoint shared by the tests: rotates on every refresh, rejects reuse.
  local function tokenEndpoint(body)
    local q = Util.parseQuery('?' .. body)
    if q.grant_type == 'refresh_token' then
      if q.refresh_token ~= tokens.refresh then return respond(400, { error = 'invalid_grant' }) end
      refreshes = refreshes + 1
      tokens.access, tokens.refresh = 'access-' .. refreshes, 'refresh-' .. refreshes
      return respond(200, { access_token = tokens.access, refresh_token = tokens.refresh, expires_in = 600 })
    end
    return respond(200, { access_token = 'access-0', refresh_token = 'refresh-0', expires_in = 600, scope = q.scope })
  end

  it('signs in with PKCE, rejects a replayed callback and never logs secrets', function()
    local seen
    server = function(method, url, body)
      if url == LIB .. '/.well-known/oauth-protected-resource/api/connect' then
        return respond(200, { resource = LIB .. '/api/connect' })
      elseif url == LIB .. '/.well-known/oauth-authorization-server' then
        return respond(200, {
          issuer = LIB,
          code_challenge_methods_supported = { 'S256' },
          authorization_endpoint = LIB .. '/api/oauth/apps/authorize',
          token_endpoint = LIB .. '/api/oauth/apps/token',
          registration_endpoint = LIB .. '/api/oauth/apps/register',
          revocation_endpoint = LIB .. '/api/oauth/apps/revoke',
        })
      elseif url:find('/register$') then
        local reg = Util.decodeJson(body)
        assert.are.same({ Connect.CALLBACK }, reg.redirect_uris)
        assert.are.equal('none', reg.token_endpoint_auth_method)
        return respond(201, { client_id = 'client-1' })
      elseif url:find('/token$') then
        seen = Util.parseQuery('?' .. body)
        return tokenEndpoint(body)
      end
      error('unexpected ' .. method .. ' ' .. url)
    end

    Connect.beginSignIn(LIB, '', true)
    local auth = Util.parseQuery(opened)
    assert.are.equal('S256', auth.code_challenge_method)
    assert.are.equal(Connect.CALLBACK, auth.redirect_uri)
    assert.are.equal(LIB .. '/api/connect', auth.resource)
    assert.truthy(auth.scope:find('tags:write', 1, true))

    local ok = Connect.finishSignIn(Connect.CALLBACK .. '?code=abc&state=' .. auth.state .. '&iss=' .. Util.urlEncode(LIB))
    assert.is_true(ok)
    assert.are.equal(auth.code_challenge, Util.pkceChallenge(seen.code_verifier))
    assert.are.equal('client-1', seen.client_id)
    assert.is_true(Connect.isConnected(LIB))
    assert.is_true(Connect.waitForSignIn(LIB))

    local replay = Connect.finishSignIn(Connect.CALLBACK .. '?code=abc&state=' .. auth.state)
    assert.is_false(replay)
    for _, line in ipairs(logged) do assert.is_nil(line:find('access-', 1, true)) end
  end)

  it('rejects a callback with the wrong state', function()
    prefs.pendingSignIn = Util.encodeJson({ state = 'expected', startedAt = os.time() })
    local ok, message = Connect.finishSignIn(Connect.CALLBACK .. '?code=x&state=other')
    assert.is_false(ok)
    assert.truthy(message:find('expired', 1, true))
    assert.is_not_nil(prefs.pendingSignIn)
  end)

  it('refreshes once on 401, stores the rotated pair and retries', function()
    connected()
    server = function(method, url, body, headers)
      if url:find('/token$') then return tokenEndpoint(body) end
      if headerValue(headers, 'Authorization') ~= 'Bearer ' .. tokens.access then return respond(401, { message = 'expired' }) end
      return respond(200, { items = { { id = 'a1', name = 'B', workspace = 'photo', canWrite = true }, { id = 'a2', name = 'a', workspace = 'both', canWrite = false } } })
    end
    tokens.access = 'access-server-side-changed'
    local albums = Connect.writableAlbums(Connect.session(LIB))
    assert.are.equal(1, #albums)
    assert.are.equal(1, refreshes)
    local stored = Util.decodeJson(passwords['net.frameleaf.connect:' .. LIB])
    assert.are.equal('refresh-1', stored.refreshToken)
  end)

  it('drops the connection when the refresh token is refused', function()
    connected()
    tokens.refresh = 'someone-else'
    server = function(_, url, body)
      if url:find('/token$') then return tokenEndpoint(body) end
      return respond(401, {})
    end
    local ok, err = pcall(Connect.api, Connect.session(LIB), 'GET', 'albums')
    assert.is_false(ok)
    assert.are.equal('reconnect', Connect.kindOf(err))
    assert.is_false(Connect.isConnected(LIB))
  end)

  it('uploads in chunks, resumes from the durable offset after a failure, then commits', function()
    connected()
    local path = os.tmpname()
    local content = string.rep('0123456789', 5) -- 50 bytes
    local f = io.open(path, 'wb'); f:write(content); f:close()
    local received, failedOnce, start, commit = '', false, nil, nil

    server = function(method, url, body, headers)
      local state = function() return { id = 'u1', offset = #received, size = #content, state = 'receiving', expiresAt = 'x' } end
      if method == 'POST' and url:find('/uploads$') then
        start = Util.decodeJson(body)
        return respond(201, state())
      elseif method == 'PATCH' then
        assert.are.equal(tostring(#received), headerValue(headers, 'Upload-Offset'))
        assert.are.equal('application/partial-upload', headerValue(headers, 'Content-Type'))
        if #received == 20 and not failedOnce then
          failedOnce = true
          received = received .. body:sub(1, 5) -- server kept part of the chunk
          return '', { error = { name = 'timedOut' } }
        end
        received = received .. body
        return respond(200, state())
      elseif method == 'GET' and url:find('/uploads/u1$') then
        return respond(200, state())
      elseif method == 'POST' and url:find('/commit$') then
        commit = Util.decodeJson(body)
        return respond(200, { assetId = 'asset-1', status = 'created', sha256 = commit.sha256 })
      end
      error('unexpected ' .. method .. ' ' .. url)
    end

    local receipt = Connect.upload(Connect.session(LIB), {
      path = path, albumId = 'album-1', localIdentifier = 77, limits = { maxAppendBytes = 10 },
      capturedAt = '2024-05-01T10:00:00Z',
    })
    os.remove(path)
    assert.is_true(failedOnce)
    assert.are.equal('asset-1', receipt.assetId)
    assert.are.equal(content, received)
    assert.are.equal(Util.sha256Hex(content), start.sha256)
    assert.are.equal('lr-77-' .. start.sha256 .. '-album-1', start.requestId)
    assert.are.equal('2024-05-01T10:00:00Z', start.fileModifiedAt)
    assert.are.same({ requestId = start.requestId, sha256 = start.sha256 }, commit)
    assert.are.equal('image/jpeg', start.contentType)
    assert.are.equal('photo', start.workspace)
  end)

  it('reuses a committed receipt when the same bytes are published again', function()
    connected()
    local path = os.tmpname()
    local f = io.open(path, 'wb'); f:write('same'); f:close()
    local calls = 0
    server = function(method)
      calls = calls + 1
      assert.are.equal('POST', method)
      return respond(201, { id = 'u1', offset = 4, size = 4, state = 'published', expiresAt = 'x', receipt = { assetId = 'asset-9', status = 'duplicate', sha256 = 'x' } })
    end
    local receipt = Connect.upload(Connect.session(LIB), { path = path, albumId = 'a', localIdentifier = 1 })
    os.remove(path)
    assert.are.equal('asset-9', receipt.assetId)
    assert.are.equal(1, calls)
  end)

  it('asks again under a new request ID when the Library has closed the old one, and waits for nothing', function()
    connected()
    local path = os.tmpname()
    local f = io.open(path, 'wb'); f:write('same'); f:close()
    local ids = {}
    server = function(_, _, body)
      ids[#ids + 1] = Util.decodeJson(body).requestId
      if #ids == 1 then return respond(409, { message = 'Connect operation unavailable' }) end
      return respond(201, { id = 'u2', offset = 4, size = 4, state = 'published', receipt = { assetId = 'asset-9' } })
    end
    local receipt = Connect.upload(Connect.session(LIB), { path = path, albumId = 'a', localIdentifier = 1 })
    os.remove(path)
    assert.are.equal('asset-9', receipt.assetId)
    assert.are.equal(2, #ids)
    assert.are.equal(ids[1], ids[2]:sub(1, #ids[1]))
    assert.are_not.equal(ids[1], ids[2])
  end)

  it('hashes files side by side in files of their own', function()
    local outputs = {}
    local execute = sdk.LrTasks.execute
    sdk.LrTasks.execute = function(cmd) outputs[#outputs + 1] = cmd:match("> '([^']+)'$"); return execute(cmd) end
    local path = os.tmpname()
    local f = io.open(path, 'wb'); f:write('x'); f:close()
    Connect.fileSha256(path)
    Connect.fileSha256(path)
    sdk.LrTasks.execute = execute
    os.remove(path)
    assert.are.equal(2, #outputs)
    assert.are_not.equal(outputs[1], outputs[2])
  end)

  it('rejects discovery responses with mismatched issuer, missing S256, or cross-origin/downgraded endpoints', function()
    local badCases = {
      {
        issuer = 'https://evil.example.test',
        code_challenge_methods_supported = { 'S256' },
        authorization_endpoint = LIB .. '/api/oauth/apps/authorize',
        token_endpoint = LIB .. '/api/oauth/apps/token',
      },
      {
        issuer = LIB,
        code_challenge_methods_supported = { 'plain' },
        authorization_endpoint = LIB .. '/api/oauth/apps/authorize',
        token_endpoint = LIB .. '/api/oauth/apps/token',
      },
      {
        issuer = LIB,
        code_challenge_methods_supported = { 'S256' },
        authorization_endpoint = 'https://evil.example.test/authorize',
        token_endpoint = LIB .. '/api/oauth/apps/token',
      },
      {
        issuer = LIB,
        code_challenge_methods_supported = { 'S256' },
        authorization_endpoint = 'http://photos.example.test/api/oauth/apps/authorize',
        token_endpoint = LIB .. '/api/oauth/apps/token',
      },
      {
        issuer = LIB,
        code_challenge_methods_supported = { 'S256' },
        authorization_endpoint = LIB .. '/api/oauth/apps/authorize',
        token_endpoint = 'https://evil.example.test/token',
      },
      {
        issuer = LIB,
        code_challenge_methods_supported = { 'S256' },
        authorization_endpoint = LIB .. '/api/oauth/apps/authorize',
        token_endpoint = LIB .. '/api/oauth/apps/token',
        registration_endpoint = 'https://evil.example.test/register',
      },
      {
        issuer = LIB,
        code_challenge_methods_supported = { 'S256' },
        authorization_endpoint = LIB .. '/api/oauth/apps/authorize',
        token_endpoint = LIB .. '/api/oauth/apps/token',
        revocation_endpoint = 'https://evil.example.test/revoke',
      },
    }
    for _, metadata in ipairs(badCases) do
      opened = nil
      server = function(_, url)
        if url == LIB .. '/.well-known/oauth-protected-resource/api/connect' then
          return respond(200, { resource = LIB .. '/api/connect' })
        elseif url == LIB .. '/.well-known/oauth-authorization-server' then
          return respond(200, metadata)
        end
        error('unexpected ' .. url)
      end
      local ok = pcall(Connect.beginSignIn, LIB, '', false)
      assert.is_false(ok)
      assert.is_nil(opened)
    end
  end)

  it('refuses cmd.exe metacharacters in Windows fileSha256 paths without spawning a shell', function()
    local executed = false
    local origExecute = sdk.LrTasks.execute
    local origWin = _G.WIN_ENV
    _G.WIN_ENV = true
    sdk.LrTasks.execute = function() executed = true; return 0 end
    local ok = pcall(Connect.fileSha256, 'C:\\temp\\photo"&calc.exe&.jpg')
    _G.WIN_ENV = origWin
    sdk.LrTasks.execute = origExecute
    assert.is_false(ok)
    assert.is_false(executed)
  end)

  it('lists writable photo and mixed-workspace albums sorted by name', function()
    connected()
    server = function(method, url)
      assert.are.equal('GET', method)
      assert.are.equal(LIB .. '/api/connect/albums', url)
      return respond(200, {
        items = {
          { id = 'a3', name = 'Zebra', workspace = 'photo', canWrite = true },
          { id = 'a1', name = 'alpha', workspace = 'both', canWrite = true },
          { id = 'a2', name = 'Design Only', workspace = 'design', canWrite = true },
          { id = 'a4', name = 'Read Only', workspace = 'photo', canWrite = false },
        },
      })
    end
    local albums = Connect.writableAlbums(Connect.session(LIB))
    assert.are.equal(2, #albums)
    assert.are.equal('a1', albums[1].id)
    assert.are.equal('a3', albums[2].id)
  end)

  it('sends more than 20 tags in batches of 20 and retries 429 responses', function()
    connected()
    local batches, attempts = {}, 0
    server = function(method, url, body)
      attempts = attempts + 1
      assert.are.equal('POST', method)
      assert.are.equal(LIB .. '/api/connect/assets/asset-1/tags', url)
      if attempts == 1 then
        return respond(429, { message = 'Too many requests' }, { { field = 'Retry-After', value = '2' } })
      end
      batches[#batches + 1] = Util.decodeJson(body).tags
      return respond(200, { tagIds = {} })
    end
    local tags = {}
    for i = 1, 25 do tags[i] = 'tag-' .. i end
    Connect.addTags(Connect.session(LIB), 'asset-1', tags)
    assert.are.equal(3, attempts)
    assert.are.equal(2, #batches)
    assert.are.equal(20, #batches[1])
    assert.are.equal(5, #batches[2])
  end)

  it('lists readable albums, pages album assets, and downloads binary renditions', function()
    connected()
    local dest = os.tmpname()
    server = function(method, url)
      assert.are.equal('GET', method)
      if url == LIB .. '/api/connect/albums' then
        return respond(200, {
          items = {
            { id = 'r2', name = 'Zoo', workspace = 'photo', canRead = true, canWrite = false },
            { id = 'r1', name = 'Alps', workspace = 'photo', canRead = true, canWrite = true },
            { id = 'r3', name = 'WriteOnly', workspace = 'photo', canRead = false, canWrite = true },
          },
        })
      elseif url:find('/api/connect/assets%?') then
        return respond(200, { items = { { id = 'asset-1', title = 'Peak' } }, total = 1, page = 1, size = 100 })
      elseif url:find('/api/connect/assets/asset%-1/rendition%?variant=original') then
        return 'RAWBYTES', {
          status = 200,
          { field = 'Content-Type', value = 'image/x-raw' },
          { field = 'Content-Disposition', value = "inline; filename*=UTF-8''asset-1.cr3" },
        }
      end
      error('unexpected ' .. url)
    end
    local conn = Connect.session(LIB)
    local albums = Connect.readableAlbums(conn)
    assert.are.equal(2, #albums)
    assert.are.equal('r1', albums[1].id)
    local page = Connect.albumAssets(conn, 'r1', 1, 100)
    assert.are.equal(1, #page.items)
    local ct, extension = Connect.downloadRendition(conn, 'asset-1', 'original', dest)
    assert.are.equal('image/x-raw', ct)
    assert.are.equal('cr3', extension)
    local fh = assert(io.open(dest, 'rb'))
    assert.are.equal('RAWBYTES', fh:read('*a'))
    fh:close()
    os.remove(dest)
  end)

  it('rejects unsupported export formats before uploading', function()
    connected()
    local path = os.tmpname() .. '.mov'
    local f = io.open(path, 'wb'); f:write('mov'); f:close()
    assert.has_error(function()
      Connect.upload(Connect.session(LIB), { path = path, albumId = 'a', localIdentifier = 1 })
    end)
    os.remove(path)
  end)

  it('supports stackOverAssetId, nested parentAlbumId, album/asset updates, and two-way comments', function()
    connected()
    local seen = {}
    server = function(method, url, body)
      local payload = body and body ~= '' and Util.decodeJson(body) or nil
      if method == 'POST' and url == LIB .. '/api/connect/albums' then
        seen.albumCreate = payload
        return respond(201, { id = 'child-1', name = payload.name, workspace = 'photo', parentAlbumId = payload.parentAlbumId, canRead = true, canWrite = true })
      elseif method == 'PATCH' and url == LIB .. '/api/connect/albums/child-1' then
        seen.albumUpdate = payload
        return respond(200, { id = 'child-1', name = payload.name, workspace = 'photo', canRead = true, canWrite = true })
      elseif method == 'PATCH' and url == LIB .. '/api/connect/assets/asset-1' then
        seen.assetUpdate = payload
        return respond(200, { id = 'asset-1', description = payload.description, rating = payload.rating, isFavorite = payload.isFavorite })
      elseif method == 'GET' and url == LIB .. '/api/connect/assets/asset-1/comments' then
        return respond(200, { items = { { id = 'c1', albumId = 'child-1', authorName = 'Client', comment = 'Love this!', isLiked = false, createdAt = '2026-12-17T00:00:00Z' } } })
      elseif method == 'POST' and url == LIB .. '/api/connect/assets/asset-1/comments' then
        seen.commentCreate = payload
        return respond(201, { id = 'c2', albumId = payload.albumId, authorName = 'AJ', comment = payload.comment, isLiked = false, createdAt = '2026-12-17T00:01:00Z' })
      end
      error('unexpected ' .. method .. ' ' .. url)
    end
    local conn = Connect.session(LIB)
    local created = Connect.createAlbum(conn, 'Sub', 10, nil, 'parent-1')
    assert.are.equal('parent-1', seen.albumCreate.parentAlbumId)
    assert.are.equal('child-1', created.id)
    Connect.updateAlbum(conn, 'child-1', { name = 'Renamed', assetOrder = { 'asset-1' }, albumThumbnailAssetId = 'asset-1' })
    assert.are.equal('Renamed', seen.albumUpdate.name)
    Connect.updateAsset(conn, 'asset-1', { description = 'Caption', rating = 5, isFavorite = true })
    assert.is_true(seen.assetUpdate.isFavorite)
    local comments = Connect.assetComments(conn, 'asset-1')
    assert.are.equal(1, #comments)
    assert.are.equal('Love this!', comments[1].comment)
    Connect.createAssetComment(conn, 'asset-1', 'child-1', 'Thanks!')
    assert.are.equal('Thanks!', seen.commentCreate.comment)
  end)

  it('makes the album again under a new request ID when the one it made was deleted in Frameleaf', function()
    connected()
    local ids = {}
    server = function(_, _, body)
      ids[#ids + 1] = Util.decodeJson(body).requestId
      if #ids == 1 then return respond(409, { message = 'Connect operation unavailable' }) end
      return respond(201, { id = 'album-2', name = 'Trip' })
    end
    assert.are.equal('album-2', Connect.createAlbum(Connect.session(LIB), 'Trip', 10).id)
    assert.are.equal(2, #ids)
    assert.are_not.equal(ids[1], ids[2])
    assert.are.equal(ids[1], ids[2]:sub(1, #ids[1]))
  end)

  it('replaces tags via PUT and falls back to POST on older servers', function()
    connected()
    local calls = {}
    server = function(method, url, body)
      calls[#calls + 1] = { method = method, url = url, body = body }
      if method == 'PUT' and url == LIB .. '/api/connect/assets/asset-1/tags' then
        return respond(200, { tagIds = { 't1' } })
      elseif method == 'PUT' and url == LIB .. '/api/connect/assets/asset-old/tags' then
        return respond(404, { message = 'Not Found' })
      elseif method == 'POST' and url == LIB .. '/api/connect/assets/asset-old/tags' then
        return respond(200, { tagIds = { 't2' } })
      end
      error('unexpected ' .. method .. ' ' .. url)
    end
    local conn = Connect.session(LIB)
    Connect.replaceTags(conn, 'asset-1', {})
    assert.are.equal('{"tags":[]}', calls[1].body)
    Connect.replaceTags(conn, 'asset-old', { 'Kyoto' })
    assert.are.equal('PUT', calls[2].method)
    assert.are.equal('POST', calls[3].method)
  end)

  it('sends replaceAssetId when replacing in place and tracks imported photos', function()
    connected()
    local path = os.tmpname() .. '.jpg'
    local f = assert(io.open(path, 'wb'))
    f:write('jpeg-bytes')
    f:close()
    local startBody
    server = function(method, url, body)
      if method == 'POST' and url == LIB .. '/api/connect/uploads' then
        startBody = Util.decodeJson(body)
        return respond(200, { id = 'u1', state = 'committed', receipt = { assetId = 'target-1', status = 'created' } })
      end
      error('unexpected ' .. method .. ' ' .. url)
    end
    local receipt = Connect.upload(Connect.session(LIB), {
      path = path,
      albumId = 'a1',
      localIdentifier = 7,
      replaceAssetId = 'target-1',
      stackOverAssetId = 'ignored-stack',
    })
    os.remove(path)
    assert.are.equal('target-1', receipt.assetId)
    assert.are.equal('target-1', startBody.replaceAssetId)
    assert.is_nil(startBody.stackOverAssetId)
    Connect.addImportedAssetIds(LIB, 'a1', { 'p1', 'p2' })
    Connect.addImportedAssetIds(LIB, 'a1', { 'p2', 'p3' })
    Connect.addImportedAssetIds(LIB, 'a2', { 'p9' })
    assert.are.same({ 'p1', 'p2', 'p3' }, Connect.importedAssetIds(LIB, 'a1'))
  end)
end)
