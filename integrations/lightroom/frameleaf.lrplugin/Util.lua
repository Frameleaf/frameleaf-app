-- Pure helpers with no Lightroom imports, so they run under busted (see spec/).
-- Lightroom Classic runs Lua 5.1; everything here also runs on 5.2-5.4.

local Util = {}

local floor = math.floor

---------------------------------------------------------------------------
-- JSON (only what the Connect protocol needs)
---------------------------------------------------------------------------

Util.null = setmetatable({}, { __tostring = function() return 'null' end })
Util.emptyArray = setmetatable({}, { __tostring = function() return '[]' end })

local escapes = { ['"'] = '\\"', ['\\'] = '\\\\', ['\b'] = '\\b', ['\f'] = '\\f', ['\n'] = '\\n', ['\r'] = '\\r', ['\t'] = '\\t' }

local function encodeString(s)
  return '"' .. s:gsub('[%c"\\]', function(c)
    return escapes[c] or string.format('\\u%04x', c:byte())
  end) .. '"'
end

local function isArray(t)
  if t == Util.emptyArray then return true end
  local n = #t
  if n == 0 then return false end
  for k in pairs(t) do
    if type(k) ~= 'number' or k < 1 or k > n or k ~= floor(k) then return false end
  end
  return true
end

function Util.encodeJson(value)
  local kind = type(value)
  if value == nil or value == Util.null then return 'null' end
  if kind == 'boolean' then return tostring(value) end
  if kind == 'number' then
    if value ~= value or value == math.huge or value == -math.huge then error('JSON cannot hold ' .. tostring(value)) end
    if value == floor(value) and math.abs(value) < 2 ^ 53 then return string.format('%d', value) end
    return string.format('%.17g', value)
  end
  if kind == 'string' then return encodeString(value) end
  if kind ~= 'table' then error('JSON cannot hold a ' .. kind) end
  local parts = {}
  if isArray(value) then
    for i = 1, #value do parts[i] = Util.encodeJson(value[i]) end
    return '[' .. table.concat(parts, ',') .. ']'
  end
  local keys = {}
  for k in pairs(value) do
    if type(k) ~= 'string' then error('JSON object keys must be strings') end
    keys[#keys + 1] = k
  end
  table.sort(keys)
  for i, k in ipairs(keys) do parts[i] = encodeString(k) .. ':' .. Util.encodeJson(value[k]) end
  return '{' .. table.concat(parts, ',') .. '}'
end

local function utf8char(code)
  if code < 0x80 then return string.char(code) end
  if code < 0x800 then return string.char(0xC0 + floor(code / 0x40), 0x80 + code % 0x40) end
  if code < 0x10000 then
    return string.char(0xE0 + floor(code / 0x1000), 0x80 + floor(code / 0x40) % 0x40, 0x80 + code % 0x40)
  end
  return string.char(0xF0 + floor(code / 0x40000), 0x80 + floor(code / 0x1000) % 0x40,
    0x80 + floor(code / 0x40) % 0x40, 0x80 + code % 0x40)
end

function Util.decodeJson(text)
  if type(text) ~= 'string' then error('JSON text expected') end
  local pos = 1
  local function fail(msg) error(string.format('Bad JSON at %d: %s', pos, msg), 0) end
  local function skip() pos = text:find('[^ \t\r\n]', pos) or #text + 1 end
  local value

  local function str()
    pos = pos + 1
    local out = {}
    while true do
      local c = text:sub(pos, pos)
      if c == '' then fail('unterminated string') end
      if c == '"' then pos = pos + 1; return table.concat(out) end
      if c == '\\' then
        local e = text:sub(pos + 1, pos + 1)
        local simple = { ['"'] = '"', ['\\'] = '\\', ['/'] = '/', b = '\b', f = '\f', n = '\n', r = '\r', t = '\t' }
        if simple[e] then
          out[#out + 1] = simple[e]; pos = pos + 2
        elseif e == 'u' then
          local code = tonumber(text:sub(pos + 2, pos + 5), 16) or fail('bad \\u escape')
          pos = pos + 6
          if code >= 0xD800 and code <= 0xDBFF and text:sub(pos, pos + 1) == '\\u' then
            local low = tonumber(text:sub(pos + 2, pos + 5), 16)
            if low and low >= 0xDC00 and low <= 0xDFFF then
              code = 0x10000 + (code - 0xD800) * 0x400 + (low - 0xDC00)
              pos = pos + 6
            end
          end
          out[#out + 1] = utf8char(code)
        else
          fail('bad escape')
        end
      else
        local stop = text:find('["\\]', pos) or #text + 1
        out[#out + 1] = text:sub(pos, stop - 1)
        pos = stop
      end
    end
  end

  function value()
    skip()
    local c = text:sub(pos, pos)
    if c == '{' then
      pos = pos + 1
      local obj = {}
      skip()
      if text:sub(pos, pos) == '}' then pos = pos + 1; return obj end
      while true do
        skip()
        if text:sub(pos, pos) ~= '"' then fail('key expected') end
        local k = str()
        skip()
        if text:sub(pos, pos) ~= ':' then fail('colon expected') end
        pos = pos + 1
        local v = value()
        if v ~= Util.null then obj[k] = v end
        skip()
        local d = text:sub(pos, pos)
        pos = pos + 1
        if d == '}' then return obj end
        if d ~= ',' then fail('comma expected') end
      end
    elseif c == '[' then
      pos = pos + 1
      local arr = {}
      skip()
      if text:sub(pos, pos) == ']' then pos = pos + 1; return arr end
      while true do
        local v = value()
        arr[#arr + 1] = v ~= Util.null and v or nil
        skip()
        local d = text:sub(pos, pos)
        pos = pos + 1
        if d == ']' then return arr end
        if d ~= ',' then fail('comma expected') end
      end
    elseif c == '"' then
      return str()
    elseif text:sub(pos, pos + 3) == 'true' then pos = pos + 4; return true
    elseif text:sub(pos, pos + 4) == 'false' then pos = pos + 5; return false
    elseif text:sub(pos, pos + 3) == 'null' then pos = pos + 4; return Util.null
    end
    local num = text:match('^-?%d+%.?%d*[eE]?[-+]?%d*', pos)
    if not num or num == '' or num == '-' then fail('value expected') end
    pos = pos + #num
    return tonumber(num) or fail('bad number')
  end

  local result = value()
  skip()
  if pos <= #text then fail('trailing text') end
  if result == Util.null then return nil end
  return result
end

---------------------------------------------------------------------------
-- SHA-256 for short strings (PKCE). Files are hashed by the OS; see Connect.
-- ponytail: arithmetic bit ops are slow (~ms per block), fine for a 64-byte verifier.
---------------------------------------------------------------------------

local MOD = 2 ^ 32

local function bitop(a, b, fn)
  local r, bitv = 0, 1
  for _ = 1, 32 do
    local x, y = a % 2, b % 2
    if fn(x, y) then r = r + bitv end
    a, b, bitv = floor(a / 2), floor(b / 2), bitv * 2
  end
  return r
end
local function band(a, b) return bitop(a, b, function(x, y) return x == 1 and y == 1 end) end
local function bxor(a, b) return bitop(a, b, function(x, y) return x ~= y end) end
local function bnot(a) return MOD - 1 - a end
local function rrot(a, n) local p = 2 ^ n; return floor(a / p) + (a % p) * (MOD / p) end
local function rshift(a, n) return floor(a / 2 ^ n) end

local K = {
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
}

function Util.sha256Hex(msg)
  local len = #msg
  msg = msg .. '\128' .. string.rep('\0', (55 - len) % 64)
  local bits = len * 8
  local tail = {}
  for i = 8, 1, -1 do tail[i] = string.char(bits % 256); bits = floor(bits / 256) end
  msg = msg .. table.concat(tail)

  local h = { 0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19 }
  for chunk = 1, #msg, 64 do
    local w = {}
    for i = 0, 15 do
      local a, b, c, d = msg:byte(chunk + i * 4, chunk + i * 4 + 3)
      w[i] = ((a * 256 + b) * 256 + c) * 256 + d
    end
    for i = 16, 63 do
      local s0 = bxor(bxor(rrot(w[i - 15], 7), rrot(w[i - 15], 18)), rshift(w[i - 15], 3))
      local s1 = bxor(bxor(rrot(w[i - 2], 17), rrot(w[i - 2], 19)), rshift(w[i - 2], 10))
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) % MOD
    end
    local a, b, c, d, e, f, g, hh = h[1], h[2], h[3], h[4], h[5], h[6], h[7], h[8]
    for i = 0, 63 do
      local S1 = bxor(bxor(rrot(e, 6), rrot(e, 11)), rrot(e, 25))
      local ch = bxor(band(e, f), band(bnot(e), g))
      local t1 = (hh + S1 + ch + K[i + 1] + w[i]) % MOD
      local S0 = bxor(bxor(rrot(a, 2), rrot(a, 13)), rrot(a, 22))
      local maj = bxor(bxor(band(a, b), band(a, c)), band(b, c))
      local t2 = (S0 + maj) % MOD
      hh, g, f, e, d, c, b, a = g, f, e, (d + t1) % MOD, c, b, a, (t1 + t2) % MOD
    end
    local add = { a, b, c, d, e, f, g, hh }
    for i = 1, 8 do h[i] = (h[i] + add[i]) % MOD end
  end
  local out = {}
  for i = 1, 8 do out[i] = string.format('%08x', h[i]) end
  return table.concat(out)
end

---------------------------------------------------------------------------
-- Encoding helpers
---------------------------------------------------------------------------

local B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'

-- base64url without padding, from a hex string
function Util.base64urlFromHex(hex)
  local bytes = {}
  for i = 1, #hex, 2 do bytes[#bytes + 1] = tonumber(hex:sub(i, i + 1), 16) end
  local out = {}
  for i = 1, #bytes, 3 do
    local a, b, c = bytes[i], bytes[i + 1], bytes[i + 2]
    local n = a * 65536 + (b or 0) * 256 + (c or 0)
    local chars = 2 + (b and 1 or 0) + (c and 1 or 0)
    for j = 1, chars do
      local idx = floor(n / 2 ^ (6 * (4 - j))) % 64
      out[#out + 1] = B64:sub(idx + 1, idx + 1)
    end
  end
  return table.concat(out)
end

function Util.pkceChallenge(verifier)
  return Util.base64urlFromHex(Util.sha256Hex(verifier))
end

function Util.urlEncode(s)
  return (tostring(s):gsub('[^%w%-%._~]', function(c) return string.format('%%%02X', c:byte()) end))
end

function Util.formEncode(fields)
  local keys = {}
  for k in pairs(fields) do keys[#keys + 1] = k end
  table.sort(keys)
  local parts = {}
  for i, k in ipairs(keys) do parts[i] = Util.urlEncode(k) .. '=' .. Util.urlEncode(fields[k]) end
  return table.concat(parts, '&')
end

function Util.parseQuery(url)
  local out = {}
  local query = url:match('%?([^#]*)')
  if not query then return out end
  for pair in query:gmatch('[^&]+') do
    local k, v = pair:match('^([^=]*)=?(.*)$')
    local function dec(s) return (s:gsub('+', ' '):gsub('%%(%x%x)', function(h) return string.char(tonumber(h, 16)) end)) end
    out[dec(k)] = dec(v)
  end
  return out
end

-- "https://Photos.Example.com:2283/" -> "https://photos.example.com:2283"; nil if not http(s)
function Util.normalizeLibraryUrl(input)
  if type(input) ~= 'string' then return nil end
  local s = input:match('^%s*(.-)%s*$')
  if s == '' then return nil end
  if not s:find('://', 1, true) then s = 'https://' .. s end
  local scheme, host, rest = s:match('^(%a[%w+.-]*)://([^/?#]+)(.*)$')
  if not scheme then return nil end
  scheme = scheme:lower()
  if scheme ~= 'http' and scheme ~= 'https' then return nil end
  if host:find('@', 1, true) then return nil end
  local path = (rest:match('^([^?#]*)') or ''):gsub('/+$', '')
  return scheme .. '://' .. host:lower() .. path
end

-- Extract normalized scheme://host[:port] origin from an http(s) URL, rejecting credentials and fragments.
function Util.urlOrigin(input)
  if type(input) ~= 'string' then return nil end
  if input:find('#', 1, true) or input:find('[%c%s]') then return nil end
  local scheme, authority = input:match('^(%a[%w+.-]*)://([^/?#]+)')
  if not scheme or not authority then return nil end
  scheme = scheme:lower()
  if scheme ~= 'http' and scheme ~= 'https' then return nil end
  if authority:find('@', 1, true) then return nil end
  authority = authority:lower()
  if scheme == 'https' then
    authority = authority:gsub(':443$', '')
  elseif scheme == 'http' then
    authority = authority:gsub(':80$', '')
  end
  return scheme .. '://' .. authority
end

-- True when endpoint is an http(s) URL sharing the exact scheme and origin of library (never downgrading https to http).
function Util.sameOrigin(library, endpoint)
  local expected = Util.urlOrigin(library)
  local actual = Util.urlOrigin(endpoint)
  return expected ~= nil and actual ~= nil and expected == actual
end

-- True when a Windows file path contains no cmd.exe metacharacters or control characters.
function Util.isSafeWindowsPath(path)
  return type(path) == 'string' and path ~= '' and not path:find('["&|<>^%%\r\n!%c]')
end

---------------------------------------------------------------------------
-- Publish mapping
---------------------------------------------------------------------------

-- Same rendered bytes to the same album, over the same earlier photo -> same request ID, so a retried export reuses
-- the server receipt. An edited photo renders new bytes and becomes a new copy; earlier copies stay.
function Util.requestId(localIdentifier, sha256, albumId, targetAssetId)
  local id = 'lr-' .. tostring(localIdentifier) .. '-' .. sha256
  if albumId and albumId ~= '' then id = id .. '-' .. tostring(albumId) end
  if targetAssetId and targetAssetId ~= '' then id = id .. '-' .. tostring(targetAssetId) end
  return id
end

-- One request ID per collection, or per collection and folder name for folder albums.
-- ponytail: folder names are hashed (32-bit djb2 plus length) to stay under the 200-character limit; a
-- collision only matters for two new folders in one collection, since existing albums are matched by name first.
function Util.albumRequestId(collectionLocalIdentifier, folder)
  local id = 'lr-collection-' .. tostring(collectionLocalIdentifier)
  if not folder then return id end
  local h = 5381
  for i = 1, #folder do h = (h * 33 + folder:byte(i)) % 4294967296 end
  return id .. '-folder-' .. string.format('%08x', h) .. '-' .. #folder
end

-- First 64 hex characters in shasum/certutil output.
function Util.parseDigest(output)
  if type(output) ~= 'string' then return nil end
  for line in output:gmatch('[^\r\n]+') do
    local compact = line:gsub('%s', ''):lower()
    local hex = compact:match('^(%x+)')
    if hex and #hex >= 64 then return hex:sub(1, 64) end
  end
  return nil
end

-- Lightroom's "keywordTagsForExport" is comma separated.
-- Connect's tag endpoint rejects '/' and tags over 100 characters, and accepts up to 20 tags per request.
function Util.keywordTags(formatted, limit)
  local tags, seen = {}, {}
  if type(formatted) ~= 'string' then return tags end
  for raw in formatted:gmatch('[^,]+') do
    local tag = raw:gsub('/', '-'):match('^%s*(.-)%s*$')
    local key = tag:lower()
    if tag ~= '' and #tag <= 100 and not seen[key] then
      seen[key] = true
      tags[#tags + 1] = tag
      if limit and #tags == limit then break end
    end
  end
  return tags
end

-- Split a list into chunks of at most `size` elements (for Connect's 20-tag batch limit).
function Util.chunk(list, size)
  local batches = {}
  if type(list) ~= 'table' or #list == 0 then return batches end
  size = size or 20
  for i = 1, #list, size do
    local batch = {}
    for j = i, math.min(i + size - 1, #list) do
      batch[#batch + 1] = list[j]
    end
    batches[#batches + 1] = batch
  end
  return batches
end

-- Parse numeric Retry-After header seconds, clamped to [1, maxSeconds].
function Util.retryAfterSeconds(value, maxSeconds)
  local n = tonumber(tostring(value or ''):match('^%s*(%d+)%s*$'))
  if not n then return nil end
  if n < 1 then return 1 end
  local cap = maxSeconds or 15
  if n > cap then return cap end
  return n
end

-- Seconds since the epoch (UTC) -> RFC 3339 with a Z offset.
function Util.isoUtc(epochSeconds)
  return os.date('!%Y-%m-%dT%H:%M:%SZ', floor(epochSeconds))
end

-- Lightroom dates count seconds from 2001-01-01 UTC.
Util.COCOA_EPOCH_OFFSET = 978307200

function Util.isoFromCocoa(cocoaSeconds)
  return Util.isoUtc(cocoaSeconds + Util.COCOA_EPOCH_OFFSET)
end

-- Parse RFC 3339 UTC timestamp ("2026-12-17T12:34:56Z") into Lightroom Cocoa epoch seconds.
function Util.cocoaFromIso(iso)
  if type(iso) ~= 'string' then return nil end
  local y, m, d, H, M, S = iso:match('^(%d%d%d%d)%-(%d%d)%-(%d%d)[T ](%d%d):(%d%d):(%d%d)')
  if not y then return nil end
  -- Compute UTC epoch seconds without local-timezone drift.
  local t = { year = tonumber(y), month = tonumber(m), day = tonumber(d), hour = tonumber(H), min = tonumber(M), sec = tonumber(S) }
  local localEpoch = os.time(t)
  local utcFromLocal = os.time(os.date('!*t', localEpoch))
  local offset = os.difftime(localEpoch, utcFromLocal)
  return localEpoch + offset - Util.COCOA_EPOCH_OFFSET
end

-- Canonical SHA-256 fingerprint of a photo's develop settings table (for metadata-only republish detection).
local function sanitizeForHash(value, depth)
  if (depth or 0) > 8 then return nil end
  local kind = type(value)
  if kind == 'boolean' or kind == 'string' then return value end
  if kind == 'number' then
    if value ~= value or value == math.huge or value == -math.huge then return nil end
    return value
  end
  if kind ~= 'table' then return nil end
  local out = {}
  local isArr = true
  local n = #value
  if n == 0 then
    isArr = false
  else
    for k in pairs(value) do
      if type(k) ~= 'number' or k < 1 or k > n or k ~= floor(k) then isArr = false; break end
    end
  end
  if isArr then
    for i = 1, n do out[i] = sanitizeForHash(value[i], (depth or 0) + 1) end
    return out
  end
  for k, v in pairs(value) do
    if type(k) == 'string' then
      local clean = sanitizeForHash(v, (depth or 0) + 1)
      if clean ~= nil then out[k] = clean end
    end
  end
  return out
end

function Util.developHash(developSettings)
  if type(developSettings) ~= 'table' then return nil end
  return Util.sha256Hex(Util.encodeJson(sanitizeForHash(developSettings, 0)))
end

-- The export settings that change the rendered file.
local RENDER_SETTINGS = {
  'LR_format', 'LR_jpeg_quality', 'LR_jpeg_useLimitSize', 'LR_jpeg_limitSize', 'LR_png_bitDepth', 'LR_export_bitDepth',
  'LR_export_colorSpace', 'LR_export_videoFormat', 'LR_export_videoPreset', 'LR_enableHDRDisplay',
  'LR_maximumCompatibility', 'LR_size_doConstrain', 'LR_size_doNotEnlarge', 'LR_size_resizeType', 'LR_size_maxWidth',
  'LR_size_maxHeight', 'LR_size_megapixels', 'LR_size_percentage', 'LR_size_units', 'LR_size_resolution',
  'LR_size_resolutionUnits', 'LR_outputSharpeningOn', 'LR_outputSharpeningMedia', 'LR_outputSharpeningLevel',
  'LR_useWatermark', 'LR_watermarking_id', 'includeLocation',
}

-- Fingerprint of a rendered file: the photo's edits and the settings it is exported with. The same one means the file
-- already in Frameleaf is still right.
function Util.renderHash(developHash, settings)
  if not developHash then return nil end
  local parts = { developHash = developHash }
  for _, key in ipairs(RENDER_SETTINGS) do parts[key] = settings[key] end
  return Util.developHash(parts)
end

-- What one published collection last sent for a photo, kept on the photo as JSON by collection:
-- { [collection] = { asset = id, render = renderHash, fields = { caption etc. = fingerprint, '' when blank } } }.
function Util.publishRecord(text, collectionId, assetId)
  local ok, all = pcall(Util.decodeJson, text)
  local record = ok and type(all) == 'table' and all[tostring(collectionId)] or nil
  if type(record) ~= 'table' or record.asset ~= assetId then return nil end
  return record
end

function Util.withPublishRecord(text, collectionId, record)
  local ok, all = pcall(Util.decodeJson, text)
  if not ok or type(all) ~= 'table' then all = {} end
  all[tostring(collectionId)] = record
  return Util.encodeJson(all)
end

-- A photo linked to a Frameleaf photo of this Library and not published since, else nil.
function Util.linkedRecord(text, library)
  local ok, all = pcall(Util.decodeJson, text)
  local link = ok and type(all) == 'table' and all.link or nil
  if type(link) ~= 'table' or link.library ~= library then return nil end
  return link
end

-- Only what changed since `sent` (the fields of publishRecord) goes to Frameleaf, so nothing written there is replaced
-- by what Lightroom has had all along. A blank value is sent, as a clear, only for a field published with a value.
-- `values` holds { present = boolean, patch = fields to send, clear = fields that empty it, or nil } by name; with
-- `inFile`, the first value came with the uploaded file and only a later one is sent.
-- Returns the patch and the fields to remember.
function Util.metadataPatch(values, sent)
  local patch, fields = {}, {}
  for name, mark in pairs(type(sent) == 'table' and sent or {}) do fields[name] = mark end
  for name, value in pairs(values) do
    local mark = value.present and Util.sha256Hex(Util.encodeJson(value.patch)):sub(1, 12) or ''
    local before = fields[name] or (value.inFile and mark) or ''
    if mark ~= before then
      for k, v in pairs((value.present and value.patch) or value.clear or {}) do patch[k] = v end
    end
    fields[name] = mark
  end
  return patch, fields
end

-- Content type for a rendered Lightroom file path.
-- Extensionless temp files default to JPEG; explicit unsupported extensions (e.g. .mov, .tif) return nil.
function Util.uploadContentType(path)
  local ext = tostring(path or ''):match('%.([^./\\]+)$')
  if not ext then return 'image/jpeg' end
  ext = ext:lower()
  if ext == 'png' then return 'image/png' end
  if ext == 'mp4' or ext == 'm4v' then return 'video/mp4' end
  if ext == 'jpg' or ext == 'jpeg' then return 'image/jpeg' end
  return nil
end

-- Rendered file name for the upload: keep the stem, force a Connect-valid extension, drop path separators/control chars.
function Util.uploadFilename(path, contentType)
  local leaf = tostring(path):match('([^/\\]+)$') or 'photo.jpg'
  local stem = leaf:gsub('%.[^.]*$', ''):gsub('[%c/\\]', '')
  if stem == '' then stem = 'photo' end
  local ext = '.jpg'
  if contentType == 'image/png' then
    ext = '.png'
  elseif contentType == 'video/mp4' then
    ext = '.mp4'
  end
  return stem:sub(1, 240) .. ext
end

-- Build a folder album name from a photo's folder path and leaf name.
-- mode 'leaf' (default): "Summer"; mode 'parent_leaf': "2026 - Summer" when a parent folder exists.
function Util.folderAlbumName(folderPath, folderName, mode, fallback)
  local leaf = type(folderName) == 'string' and folderName:match('^%s*(.-)%s*$') or ''
  if leaf == '' and type(folderPath) == 'string' then
    local trimmed = folderPath:gsub('[/\\]+$', '')
    leaf = trimmed:match('([^/\\]+)$') or ''
  end
  if leaf == '' then return fallback or 'Frameleaf' end
  if mode == 'parent_leaf' and type(folderPath) == 'string' then
    local trimmed = folderPath:gsub('[/\\]+$', '')
    local parent = trimmed:match('([^/\\]+)[/\\][^/\\]+$')
    if parent and parent ~= '' and not parent:match('^%a:$') then
      return parent .. ' - ' .. leaf
    end
  end
  return leaf
end

-- Extract up to `maxDepth` (default 3, clamped to 1..5) nested folder segments from a folder path.
-- Skips drive letters (e.g. "C:") and common OS root segments ("Users", "home", "Volumes").
local IGNORED_ROOTS = { users = true, home = true, volumes = true, mnt = true }
function Util.folderPathSegments(folderPath, folderName, maxDepth, fallback)
  local depth = tonumber(maxDepth) or 3
  if depth < 1 then depth = 1 elseif depth > 5 then depth = 5 end
  local raw = {}
  if type(folderPath) == 'string' then
    local trimmed = folderPath:gsub('[/\\]+$', '')
    for part in trimmed:gmatch('[^/\\]+') do
      if part ~= '' and not part:match('^%a:$') then
        raw[#raw + 1] = part
      end
    end
  end
  -- Drop leading OS root + username pair (e.g. /Users/alice/... or /home/alice/...)
  if #raw >= 3 and IGNORED_ROOTS[raw[1]:lower()] then
    local stripped = {}
    for i = 3, #raw do stripped[#stripped + 1] = raw[i] end
    raw = stripped
  elseif #raw >= 2 and IGNORED_ROOTS[raw[1]:lower()] then
    local stripped = {}
    for i = 2, #raw do stripped[#stripped + 1] = raw[i] end
    raw = stripped
  end
  if #raw == 0 then
    local leaf = Util.folderAlbumName(folderPath, folderName, 'leaf', fallback)
    return { leaf }
  end
  local start = math.max(1, #raw - depth + 1)
  local out = {}
  for i = start, #raw do out[#out + 1] = raw[i] end
  return out
end

-- Compare two semver strings (e.g. "1.3.16" vs "v1.3.17"). Returns -1, 0, 1, or nil if unparseable.
local function parseSemver(v)
  if type(v) ~= 'string' then return nil end
  local maj, min, pat = v:match('(%d+)%.(%d+)%.(%d+)')
  if not maj then return nil end
  return tonumber(maj), tonumber(min), tonumber(pat)
end

function Util.compareVersions(a, b)
  local a1, a2, a3 = parseSemver(a)
  local b1, b2, b3 = parseSemver(b)
  if not a1 or not b1 then return nil end
  if a1 ~= b1 then return a1 < b1 and -1 or 1 end
  if a2 ~= b2 then return a2 < b2 and -1 or 1 end
  if a3 ~= b3 then return a3 < b3 and -1 or 1 end
  return 0
end

-- Lowercase filename stem without directory or extension (for relinking existing Frameleaf photos).
function Util.filenameStem(name)
  if type(name) ~= 'string' then return '' end
  local leaf = name:match('([^/\\]+)$') or name
  local stem = leaf:gsub('%.[^.]*$', ''):match('^%s*(.-)%s*$') or ''
  return stem:lower()
end

-- Normalized matching key combining filename stem and capture day ("YYYY-MM-DD").
function Util.relinkMatchKey(filename, isoDate)
  local stem = Util.filenameStem(filename)
  if stem == '' then return nil end
  local day = type(isoDate) == 'string' and isoDate:match('^(%d%d%d%d%-%d%d%-%d%d)') or ''
  return stem .. '|' .. day
end

-- Days since a fixed date for the start of an ISO date, or nil. Not os.time: on Windows it refuses years before 1970.
local function dayNumber(iso)
  if type(iso) ~= 'string' then return nil end
  local y, m, d = iso:match('^(%d%d%d%d)%-(%d%d)%-(%d%d)')
  if not y then return nil end
  y, m, d = tonumber(y), tonumber(m), tonumber(d)
  if m <= 2 then y, m = y - 1, m + 12 end
  return 365 * y + floor(y / 4) - floor(y / 100) + floor(y / 400) + floor((153 * (m - 3) + 2) / 5) + d
end

-- Pairs photos ({ name, date, virtualCopy }) with Frameleaf assets by filename stem and capture day. Returns the
-- matched asset by photo index. A wrong link would publish onto someone else's picture, so whatever is ambiguous stays
-- unmatched, and an asset goes to one photo only.
function Util.relinkMatches(photos, assets)
  local byKey, byStem, seen = {}, {}, {}
  local function add(index, key, asset)
    index[key] = index[key] or {}
    table.insert(index[key], asset)
  end
  for _, asset in ipairs(assets) do
    local name = asset.originalFileName or asset.title or asset.id
    local stem = Util.filenameStem(name)
    -- A page boundary can move while the album is read and list an asset twice.
    if stem ~= '' and not seen[asset.id] then
      seen[asset.id] = true
      add(byStem, stem, asset)
      if dayNumber(asset.createdAt) then add(byKey, Util.relinkMatchKey(name, asset.createdAt), asset) end
    end
  end

  local claims = {}
  for i, photo in ipairs(photos) do
    local day = dayNumber(photo.date)
    local found = day and byKey[Util.relinkMatchKey(photo.name, photo.date)]
    local exact = found ~= nil
    if not exact then
      found = {}
      for _, asset in ipairs(byStem[Util.filenameStem(photo.name)] or {}) do
        local other = dayNumber(asset.createdAt)
        -- One day apart is the same moment in two time zones; further apart is another photo.
        if not (day and other and math.abs(day - other) > 1) then found[#found + 1] = asset end
      end
    end
    if #found > 1 then
      -- A RAW and its JPEG share name and day: the one with the very same filename is meant.
      local own = photo.name:match('[^/\\]+$')
      local same = {}
      for _, asset in ipairs(found) do
        if own and (asset.originalFileName or ''):lower() == own:lower() then same[#same + 1] = asset end
      end
      found = same
    end
    if #found == 1 then
      local id = found[1].id
      claims[id] = claims[id] or { asset = found[1] }
      table.insert(claims[id], { index = i, exact = exact, virtualCopy = photo.virtualCopy })
    end
  end

  local matches = {}
  for _, claim in pairs(claims) do
    -- An exact match beats a stem-only one, then the master photo beats its virtual copies.
    local best, bestRank, tied
    for _, c in ipairs(claim) do
      local rank = (c.exact and 2 or 0) + (c.virtualCopy and 0 or 1)
      if not best or rank > bestRank then
        best, bestRank, tied = c, rank, false
      elseif rank == bestRank then
        tied = true
      end
    end
    if not tied then matches[best.index] = claim.asset end
  end
  return matches
end

-- Maintain a deduplicated MRU list of normalized Library URLs (up to 10).
function Util.mergeKnownLibraries(list, url, remove)
  local target = Util.normalizeLibraryUrl(url)
  local out, seen = {}, {}
  if target and not remove then
    out[#out + 1] = target
    seen[target] = true
  end
  for _, item in ipairs(type(list) == 'table' and list or {}) do
    local norm = Util.normalizeLibraryUrl(item)
    if norm and not seen[norm] and (not remove or norm ~= target) then
      seen[norm] = true
      out[#out + 1] = norm
      if #out >= 10 then break end
    end
  end
  return out
end

-- Check whether a scope list (array of strings or space-separated string) contains `wanted`.
function Util.hasScope(scopes, wanted)
  if type(wanted) ~= 'string' or wanted == '' then return false end
  if type(scopes) == 'table' then
    for _, s in ipairs(scopes) do
      if s == wanted then return true end
    end
    return false
  end
  if type(scopes) == 'string' then
    for s in scopes:gmatch('%S+') do
      if s == wanted then return true end
    end
  end
  return false
end

-- File name for saving a downloaded Frameleaf asset to disk: the photo's own name (its ID from a Library that doesn't
-- say) with the extension of the file that was sent, or the one its content type has. `distinct` adds part of the ID,
-- for a photo whose name another one already has.
function Util.downloadFilename(asset, contentType, extension, distinct)
  local base = type(asset) == 'table' and (asset.originalFileName or asset.title or asset.id) or tostring(asset or 'photo')
  base = tostring(base):gsub('[%c/\\:*?"<>|]', '_'):match('^%s*(.-)%s*$') or ''
  if base == '' then base = 'photo' end
  base = base:gsub('%.[^.]+$', '')
  if base == '' then base = 'photo' end
  local ext = '.jpg'
  local ct = type(contentType) == 'string' and contentType:lower() or ''
  if ct:find('png', 1, true) then
    ext = '.png'
  elseif ct:find('quicktime', 1, true) then
    ext = '.mov'
  elseif ct:find('tiff', 1, true) then
    ext = '.tif'
  elseif ct:find('mp4', 1, true) or ct:find('video', 1, true) then
    ext = '.mp4'
  elseif ct:find('webp', 1, true) then
    ext = '.webp'
  elseif ct:find('heic', 1, true) or ct:find('heif', 1, true) then
    ext = '.heic'
  end
  if type(extension) == 'string' and extension:match('^%w+$') then ext = '.' .. extension end
  return base:sub(1, 180) .. (distinct and '-' .. tostring(asset.id):sub(1, 8) or '') .. ext
end

-- Only metadata Frameleaf receives marks a published photo for republishing. Lightroom's default (every
-- field, other plug-ins' fields included) kept photos flagged and each republish added another copy.
-- Develop edits always trigger it.
function Util.republishTriggers(settings)
  settings = settings or {}
  return {
    default = false,
    title = true,
    caption = true,
    copyright = true,
    dateCreated = true,
    keywords = settings.addKeywordTags == true,
    gps = settings.includeLocation == true,
    gpsAltitude = settings.includeLocation == true,
    rating = settings.syncRatings == true,
  }
end

-- Export settings for Lightroom Classic.
-- Preserves user-chosen JPEG/PNG format and sRGB/DisplayP3 color space, and defaults video exports to H.264/MP4.
-- When LR_removeFaceMetadata is true alongside keywords = true in metadataThatTriggersRepublish, Lightroom
-- strips Person keywords during export and immediately flags those photos as "Modified Photos to Re-Publish".
-- Keeping person metadata when addKeywordTags is enabled avoids that loop and matches keywordTagsForExport.
function Util.applyExportSettings(settings)
  if settings.LR_format ~= 'JPEG' and settings.LR_format ~= 'PNG' then
    settings.LR_format = 'JPEG'
  end
  if settings.LR_export_colorSpace ~= 'sRGB' and settings.LR_export_colorSpace ~= 'DisplayP3' then
    settings.LR_export_colorSpace = 'sRGB'
  end
  if not settings.LR_export_videoFormat or settings.LR_export_videoFormat == '' then
    settings.LR_export_videoFormat = '4e49434b-4832-3634-fbfb-fbfbfbfbfbfb'
  end
  settings.LR_embeddedMetadataOption = 'all'
  settings.LR_removeLocationMetadata = settings.includeLocation ~= true
  settings.LR_removeFaceMetadata = settings.addKeywordTags ~= true
  return settings
end

return Util
