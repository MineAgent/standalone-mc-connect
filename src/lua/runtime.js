// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MineAgent
// 移植自 dsh-mc-connect 的 lua.js（GPL-3.0-only）；已去除 DSH 品牌与路径耦合。
/**
 * MineAgent MC Agent — advanced 订阅与一次性脚本的 Lua 运行时。
 *
 * 每个 advanced 订阅对应一个常驻 system-lua 子进程。事件通过 stdin 以 JSON
 * 行送入，脚本用 stdout 上带每进程随机 `@@MINEAGENT_MC:<token>@@` 前缀的 JSON 行回传命令：
 *
 *   host → lua   {"type":"event","event":...,"meta":...}
 *                {"type":"mc_result","id":1,"ok":true,"status":200,...}
 *                {"type":"end","reason":"max-events"}
 *   lua → host   {"cmd":"ready"}
 *                {"cmd":"send","text":"..."}
 *                {"cmd":"forward","event":...}
 *                {"cmd":"mc","id":1,"request":{...}}
 *                {"cmd":"log","text":"..."}
 *                {"cmd":"error","message":"..."}
 *
 * 会话模式（advanced 订阅）让同一会话的事件处理 chunk 共用一个常驻进程和
 * 全局环境；一次性脚本则每次通过 `runLuaOnce` 使用独立进程。
 * `print` 写日志，`send` 立即发消息，最终结果用 `result(value)` 或顶层
 * `return` 回传。
 *
 * 本模块只负责进程、协议与临时脚本；`send`/`forward`/`mc` 的语义由
 * 调用方通过回调提供。用户脚本运行在 `build_environment` 构造的白名单
 * 环境里：没有 io/os/package/debug/load/require，stdout 只由 prelude 使用，
 * 且协议前缀带随机 token，脚本无法伪造宿主命令。
 *
 * @module mineagent-mc/lua
 */

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** prelude 中等待替换为每进程随机协议前缀的占位符。 */
const PROTOCOL_PREFIX_PLACEHOLDER = '@@MINEAGENT_MC_PREFIX_PLACEHOLDER@@';

/** 等待脚本加载并发出 ready 的最长时间。 */
const START_TIMEOUT_MS = 5_000;

/** 自动结束时等待脚本退出的最长时间。 */
const END_TIMEOUT_MS = 3_000;

/** 终止进程时每阶段的等待时间。 */
const KILL_TIMEOUT_MS = 1_000;

/** 单行协议/日志上限；超过视为脚本异常输出并终止。 */
const MAX_LINE_CHARS = 1024 * 1024;

/** stderr 只保留尾部这么多字符，用于启动失败诊断。 */
const MAX_STDERR_CHARS = 8_000;

/** 内联 Lua 脚本的最大字符数（advanced 与一次性脚本共用）。 */
export const MAX_LUA_SCRIPT_CHARS = 64 * 1024;

/** 一次性脚本的最长运行时间。 */
const LUA_SCRIPT_TIMEOUT_MS = 300_000;

/** 一次性脚本投递回 Agent 的输出上限。 */
const MAX_LUA_OUTPUT_CHARS = 20_000;

/** 一次性脚本最终结果（JSON 编码后）的上限。 */
const MAX_LUA_RESULT_CHARS = 20_000;

/**
 * Lua 前置代码。保持 Lua 5.1+ 兼容：不使用 goto、位运算与 5.2 专有语法。
 *
 * 提供 JSON 编解码、stdin/stdout 协议、`send`/`forward`/`log`/`mc.*`，
 * 以及 `on_event` / `on_end` 分发循环。用户脚本以独立 chunk 加载：事件模式下
 * 顶层 `return` 不会跳过分发循环；一次性模式下顶层 `return` 就是最终结果。
 *
 * `build_environment` 构造只含白名单 API 的 sandbox 环境；`buildSource` 在
 * 加载用户脚本前清除宿主 io/os/package/debug/load 等全局，防止脚本逃逸。
 */
const LUA_PRELUDE = String.raw`
-- mineagent-mc generated prelude
local PROTOCOL_PREFIX = "${PROTOCOL_PREFIX_PLACEHOLDER}"
local json = {}

local function decode_error(message)
  error("JSON decode error: " .. tostring(message), 0)
end

local function skip_space(text, index)
  local _, last = string.find(text, "^[ \t\r\n]*", index)
  return (last or index - 1) + 1
end

local function utf8_char(code)
  if code < 0x80 then
    return string.char(code)
  elseif code < 0x800 then
    return string.char(0xC0 + math.floor(code / 0x40), 0x80 + (code % 0x40))
  elseif code < 0x10000 then
    return string.char(
      0xE0 + math.floor(code / 0x1000),
      0x80 + (math.floor(code / 0x40) % 0x40),
      0x80 + (code % 0x40)
    )
  end
  return string.char(
    0xF0 + math.floor(code / 0x40000),
    0x80 + (math.floor(code / 0x1000) % 0x40),
    0x80 + (math.floor(code / 0x40) % 0x40),
    0x80 + (code % 0x40)
  )
end

local function decode_string(text, index)
  local parts = {}
  local position = index + 1
  while true do
    local char = string.sub(text, position, position)
    if char == "" then decode_error("unterminated string") end
    if char == '"' then
      return table.concat(parts), position + 1
    elseif char == "\\" then
      local escape = string.sub(text, position + 1, position + 1)
      local simple = ({
        ['"'] = '"',
        ['\\'] = '\\',
        ['/'] = '/',
        b = '\b',
        f = '\f',
        n = '\n',
        r = '\r',
        t = '\t',
      })[escape]
      if simple ~= nil then
        parts[#parts + 1] = simple
        position = position + 2
      elseif escape == "u" then
        local hex = string.sub(text, position + 2, position + 5)
        local code = tonumber(hex, 16)
        if code == nil or #hex < 4 then decode_error("invalid unicode escape") end
        position = position + 6
        if code >= 0xD800 and code <= 0xDBFF then
          local marker = string.sub(text, position, position + 1)
          local low = tonumber(string.sub(text, position + 2, position + 5), 16)
          if marker == "\\u" and low ~= nil and low >= 0xDC00 and low <= 0xDFFF then
            code = 0x10000 + (code - 0xD800) * 0x400 + (low - 0xDC00)
            position = position + 6
          end
        end
        parts[#parts + 1] = utf8_char(code)
      else
        decode_error("invalid escape sequence")
      end
    else
      parts[#parts + 1] = char
      position = position + 1
    end
  end
end

local function decode_number(text, index)
  local literal = string.match(text, "^-?%d+%.?%d*[eE]?[+-]?%d*", index)
  if literal == nil then decode_error("invalid number") end
  local value = tonumber(literal)
  if value == nil then decode_error("invalid number") end
  return value, index + #literal
end

json.decode = function(text)
  if type(text) ~= "string" then decode_error("input must be a string") end
  local parse_value

  local function parse(index)
    index = skip_space(text, index)
    local char = string.sub(text, index, index)
    if char == '"' then
      return decode_string(text, index)
    elseif char == "{" then
      local object = {}
      local position = skip_space(text, index + 1)
      if string.sub(text, position, position) == "}" then return object, position + 1 end
      while true do
        position = skip_space(text, position)
        if string.sub(text, position, position) ~= '"' then
          decode_error("expected an object key")
        end
        local key
        key, position = decode_string(text, position)
        position = skip_space(text, position)
        if string.sub(text, position, position) ~= ":" then decode_error("expected ':'") end
        local value
        value, position = parse(position + 1)
        object[key] = value
        position = skip_space(text, position)
        local delimiter = string.sub(text, position, position)
        if delimiter == "}" then return object, position + 1 end
        if delimiter ~= "," then decode_error("expected ',' or '}'") end
        position = position + 1
      end
    elseif char == "[" then
      local array = {}
      local position = skip_space(text, index + 1)
      if string.sub(text, position, position) == "]" then return array, position + 1 end
      while true do
        local value
        value, position = parse(position)
        array[#array + 1] = value
        position = skip_space(text, position)
        local delimiter = string.sub(text, position, position)
        if delimiter == "]" then return array, position + 1 end
        if delimiter ~= "," then decode_error("expected ',' or ']'") end
        position = position + 1
      end
    elseif string.sub(text, index, index + 3) == "true" then
      return true, index + 4
    elseif string.sub(text, index, index + 4) == "false" then
      return false, index + 5
    elseif string.sub(text, index, index + 3) == "null" then
      return nil, index + 4
    elseif char == "-" or string.find(char, "%d") then
      return decode_number(text, index)
    end
    decode_error("unexpected character at byte " .. tostring(index))
  end

  parse_value = parse
  local value, index = parse_value(1)
  index = skip_space(text, index)
  if index <= #text then decode_error("trailing characters") end
  return value
end

local escape_map = {
  ['"'] = '\\"',
  ['\\'] = '\\\\',
  ['\b'] = '\\b',
  ['\f'] = '\\f',
  ['\n'] = '\\n',
  ['\r'] = '\\r',
  ['\t'] = '\\t',
}

local function encode_string(value)
  local escaped = string.gsub(value, '[%c"\\]', function(char)
    local replacement = escape_map[char]
    if replacement ~= nil then return replacement end
    return string.format("\\u%04x", string.byte(char))
  end)
  return '"' .. escaped .. '"'
end

local function is_array(value)
  local count = #value
  if count == 0 then return false end
  local keys = 0
  for key in pairs(value) do
    if type(key) ~= "number" or key < 1 or key > count or key % 1 ~= 0 then
      return false
    end
    keys = keys + 1
  end
  return keys == count
end

local function encode_value(value, seen)
  local kind = type(value)
  if value == nil then
    return "null"
  elseif kind == "boolean" then
    return value and "true" or "false"
  elseif kind == "number" then
    if value ~= value or value == math.huge or value == -math.huge then return "null" end
    return string.format("%.17g", value)
  elseif kind == "string" then
    return encode_string(value)
  elseif kind == "table" then
    if seen[value] then error("cannot encode a cyclic table", 0) end
    seen[value] = true
    local parts = {}
    if is_array(value) then
      for index = 1, #value do
        parts[#parts + 1] = encode_value(value[index], seen)
      end
      seen[value] = nil
      return "[" .. table.concat(parts, ",") .. "]"
    end
    for key, item in pairs(value) do
      local key_name = type(key) == "string" and key or tostring(key)
      parts[#parts + 1] = encode_string(key_name) .. ":" .. encode_value(item, seen)
    end
    seen[value] = nil
    return "{" .. table.concat(parts, ",") .. "}"
  end
  return "null"
end

json.encode = function(value)
  return encode_value(value, {})
end

local stdin_stream = io.stdin
local stdout_stream = io.stdout

local function emit(message)
  stdout_stream:write(PROTOCOL_PREFIX, json.encode(message), "\n")
  stdout_stream:flush()
end

local pending = {}

local function read_message()
  local line = stdin_stream:read("*l")
  if line == nil then return nil end
  local ok, value = pcall(json.decode, line)
  if not ok or type(value) ~= "table" then
    emit({ cmd = "error", message = "cannot decode a host message: " .. tostring(value) })
    return read_message()
  end
  return value
end

local next_request_id = 0
local mc = {}

local function mc_request(spec)
  if type(spec) ~= "table" then error("mc.request expects a table", 0) end
  local path = spec.path or spec.url or "/"
  if type(path) ~= "string" or string.sub(path, 1, 1) ~= "/" then
    error("mc.request path must start with '/'", 0)
  end
  local method = string.upper(tostring(spec.method or "GET"))
  local body = spec.body
  if type(body) == "table" then body = json.encode(body) end
  next_request_id = next_request_id + 1
  local id = next_request_id
  emit({
    cmd = "mc",
    id = id,
    request = { method = method, path = path, body = body, headers = spec.headers },
  })
  while true do
    local message = read_message()
    if message == nil then
      error("the Lua host closed while waiting for an mc response", 0)
    end
    if message.type == "mc_result" and message.id == id then
      return message
    end
    if message.type == "event" or message.type == "end" then
      pending[#pending + 1] = message
      if #pending > 200 then table.remove(pending, 1) end
    end
  end
end

local function mc_get(path, headers)
  return mc_request({ method = "GET", path = path, headers = headers })
end

local function mc_post(path, body, headers)
  return mc_request({ method = "POST", path = path, body = body, headers = headers })
end

mc.request = mc_request
mc.get = mc_get
mc.post = mc_post

local current_mode = nil

local function send(text)
  emit({ cmd = "send", text = tostring(text) })
end

local function forward(event)
  if current_mode == "once" then
    error("forward is only available in advanced event handlers", 0)
  end
  if type(event) ~= "table" then error("forward expects an event table", 0) end
  emit({ cmd = "forward", event = event })
end

local function log(text)
  emit({ cmd = "log", text = tostring(text) })
end

local function print_log(...)
  local parts = {}
  for index = 1, select("#", ...) do
    parts[#parts + 1] = tostring(select(index, ...))
  end
  log(table.concat(parts, "\t"))
end

local checkpoint_id = 0
local function checkpoint(name, data, options)
  if type(name) ~= 'string' or #name > 256 then error('invalid checkpoint name', 0) end
  if data ~= nil and #json.encode(data) > 2048 then error('checkpoint data exceeds 2048 bytes', 0) end
  checkpoint_id = checkpoint_id + 1
  local id = checkpoint_id
  emit({ cmd = 'checkpoint', id = id, name = name, data = data, pause = options ~= nil and options.pause == true })
  local message = read_message()
  if not message or message.type ~= 'checkpoint_result' or message.id ~= id then
    error('missing checkpoint response', 0)
  end
  if not message.ok then error(message.error, 0) end
end

local sleep_request_id = 0
local function os_sleep(seconds)
  if type(seconds) ~= "number" or seconds ~= seconds or seconds < 0 or seconds == math.huge then
    error("os.sleep expects a non-negative finite number of seconds", 0)
  end
  if seconds == 0 then return true end
  sleep_request_id = sleep_request_id + 1
  local id = sleep_request_id
  emit({ cmd = "sleep", id = id, seconds = seconds })
  while true do
    local message = read_message()
    if message == nil then
      error("the Lua host closed while sleeping", 0)
    end
    if message.type == "sleep_result" and message.id == id then
      if message.ok == false then
        error(message.error or "sleep failed", 0)
      end
      return true
    end
    if message.type == "event" or message.type == "end" then
      pending[#pending + 1] = message
      if #pending > 200 then table.remove(pending, 1) end
    end
  end
end

-- 一次性脚本：print 收集到结果消息，result(value) 设置最终值。
local MAX_PRINT_CHARS = 8000
local __declared_result
local __result_set = false

local function capture_print(...)
  local parts = {}
  for index = 1, select("#", ...) do
    parts[#parts + 1] = tostring(select(index, ...))
  end
  local text = table.concat(parts, "\t")
  if #text > MAX_PRINT_CHARS then
    text = string.sub(text, 1, MAX_PRINT_CHARS) .. "... (print truncated)"
  end
  emit({ cmd = "print", text = text })
end

local function set_result(value)
  __declared_result = value
  __result_set = true
end

-- ── 白名单 sandbox ─────────────────────────────────────────────────────────

local STRING_NAMES = {
  "byte", "char", "find", "format", "gmatch", "gsub", "len", "lower",
  "match", "rep", "reverse", "sub", "upper", "pack", "packsize", "unpack",
}

local TABLE_NAMES = {
  "concat", "insert", "move", "pack", "remove", "sort", "unpack",
}

local MATH_NAMES = {
  "abs", "acos", "asin", "atan", "atan2", "ceil", "cos", "cosh", "deg",
  "exp", "floor", "fmod", "frexp", "huge", "ldexp", "log", "log10", "max",
  "maxinteger", "min", "mininteger", "modf", "pi", "pow", "rad", "random",
  "randomseed", "sin", "sinh", "sqrt", "tan", "tanh", "tointeger", "type",
  "ult",
}

local UTF8_NAMES = {
  "char", "charpattern", "codes", "codepoint", "len", "offset",
}

local OS_NAMES = {
  "clock", "date", "difftime", "time",
}

local function copy_allowed(module, names)
  local copy = {}
  if type(module) ~= "table" then return copy end
  for _, name in ipairs(names) do
    local value = module[name]
    if value ~= nil then copy[name] = value end
  end
  return copy
end

local function build_environment()
  local env = {
    assert = assert,
    error = error,
    ipairs = ipairs,
    pairs = pairs,
    next = next,
    select = select,
    tonumber = tonumber,
    tostring = tostring,
    type = type,
    pcall = pcall,
    xpcall = xpcall,
    rawget = rawget,
    rawset = rawset,
    rawequal = rawequal,
    _VERSION = _VERSION,
  }
  if rawlen ~= nil then env.rawlen = rawlen end
  if unpack ~= nil then env.unpack = unpack end
  if type(table) == "table" and type(table.unpack) == "function" then
    env.unpack = table.unpack
  end
  env.string = copy_allowed(string, STRING_NAMES)
  env.table = copy_allowed(table, TABLE_NAMES)
  env.math = copy_allowed(math, MATH_NAMES)
  if type(utf8) == "table" then env.utf8 = copy_allowed(utf8, UTF8_NAMES) end
  env.os = copy_allowed(os, OS_NAMES)
  env.os.sleep = os_sleep
  env.log = log
  env.mc = copy_allowed(mc, { "request", "get", "post" })
  env.send = send
  env.forward = forward
  env.print = print_log
  env.result = set_result

  local raw_setmetatable = setmetatable
  local raw_getmetatable = getmetatable
  env.setmetatable = function(target, meta)
    if type(target) ~= "table" then
      error("setmetatable is only allowed on tables", 2)
    end
    if meta ~= nil and type(meta) ~= "table" then
      error("setmetatable expects a table or nil", 2)
    end
    return raw_setmetatable(target, meta)
  end
  env.getmetatable = function(target)
    if type(target) ~= "table" then return nil end
    return raw_getmetatable(target)
  end
  return env
end

local function main(env)
  emit({ cmd = "ready" })
  while true do
    local message
    if #pending > 0 then
      message = table.remove(pending, 1)
    else
      message = read_message()
    end
    if message == nil then break end
    if message.type == "end" then
      local on_end = env.on_end
      if type(on_end) == "function" then
        local ok, err = pcall(on_end, tostring(message.reason or "ended"))
        if not ok then
          emit({ cmd = "error", message = "on_end failed: " .. tostring(err) })
        end
      end
      break
    elseif message.type == "event" then
      local on_event = env.on_event
      if type(on_event) == "function" then
        local ok, err = pcall(on_event, message.event, message.meta or {})
        if not ok then
          emit({ cmd = "error", message = "on_event failed: " .. tostring(err) })
        end
      end
    end
  end
end
`;

/**
 * 生成一段不会提前结束的 Lua 长括号字符串。
 * @param {string} text - 用户脚本。
 * @returns {string} Lua 字面量。
 */
function luaLongString(text) {
  let equals = '';
  while (text.includes(`]${equals}]`)) equals += '=';
  return `[${equals}[${text}]${equals}]`;
}

/**
 * 拼出临时脚本内容：prelude + 独立加载的用户脚本 + 对应的执行尾部。
 *
 * @param {string} script - 用户脚本。
 * @param {string} protocolPrefix - 本次进程的随机协议前缀。
 * @param {'events' | 'once'} [mode] - `events` 常驻事件分发；`once` 执行一次后退出。
 * @returns {string} 完整 Lua 源码。
 */
function buildSource(script, protocolPrefix, mode = 'events') {
  const prelude = LUA_PRELUDE.replace(PROTOCOL_PREFIX_PLACEHOLDER, protocolPrefix);
  const runOnce = mode === 'once';
  const tail = runOnce
    ? `
emit({ cmd = "ready" })
local __ok, __value = pcall(__chunk)
if not __ok then
  emit({ cmd = "done", ok = false, error = tostring(__value) })
  return
end
if not __result_set then __declared_result = __value end
if __result_set or __value ~= nil then
  local __encode_ok, __encoded = pcall(json.encode, __declared_result)
  if not __encode_ok then
    emit({ cmd = "done", ok = false, error = "cannot encode result: " .. tostring(__encoded) })
    return
  end
  if #__encoded > ${MAX_LUA_RESULT_CHARS} then
    emit({ cmd = "done", ok = false, error = "result exceeds ${MAX_LUA_RESULT_CHARS} characters" })
    return
  end
  emit({ cmd = "result", json = __encoded })
end
emit({ cmd = "done", ok = true })
`
    : `
local __ok, __script_error = pcall(__chunk)
if not __ok then error(__script_error, 0) end
main(__env)
`;
  return `${prelude}
-- user script
local __loadstring = loadstring
local __setfenv = setfenv
local __load = load
local __env = build_environment(${runOnce ? 'true' : 'false'})
-- The user chunk only sees __env; remove the host globals it must never reach.
io = nil
os = nil
package = nil
debug = nil
require = nil
dofile = nil
loadfile = nil
load = nil
loadstring = nil
getfenv = nil
setfenv = nil
module = nil
newproxy = nil
coroutine = nil
collectgarbage = nil
print = nil
local __script = ${luaLongString(script)}
if string.sub(__script, 1, 1) == "\\27" then
  error("binary Lua chunks are not allowed", 0)
end
local __chunk, __load_error
if type(__loadstring) == "function" then
  if type(__setfenv) ~= "function" then
    error("the Lua sandbox cannot set the script environment", 0)
  end
  __chunk, __load_error = __loadstring(__script, "=mineagent_mc_lua_script")
  if __chunk ~= nil then __setfenv(__chunk, __env) end
else
  __chunk, __load_error = __load(__script, "=mineagent_mc_lua_script", "t", __env)
end
if __chunk == nil then error(__load_error, 0) end
${tail}
`;
}

/**
 * 生成会话级持久 Lua 的启动脚本：只加载前置代码，用户脚本通过 `run` 消息送入。
 * 所有用户 chunk 共用同一个 `__env`，因此顶层全局变量在多次执行之间保留。
 *
 * @param {string} protocolPrefix - 本次进程的随机协议前缀。
 * @returns {string} 完整 Lua 源码。
 */
function buildSessionSource(protocolPrefix) {
  const prelude = LUA_PRELUDE.replace(PROTOCOL_PREFIX_PLACEHOLDER, protocolPrefix);
  return `${prelude}
local __loadstring = loadstring
local __setfenv = setfenv
local __load = load
local __env = build_environment()
-- The user chunk only sees __env; remove the host globals it must never reach.
io = nil
os = nil
package = nil
debug = nil
require = nil
dofile = nil
loadfile = nil
load = nil
loadstring = nil
getfenv = nil
setfenv = nil
module = nil
newproxy = nil
coroutine = nil
collectgarbage = nil
print = nil

local function __load_chunk(script)
  if type(script) ~= "string" then
    return nil, "script must be a string"
  end
  if string.sub(script, 1, 1) == "\\27" then
    return nil, "binary Lua chunks are not allowed"
  end
  local chunk, load_error
  if type(__loadstring) == "function" then
    if type(__setfenv) ~= "function" then
      return nil, "the Lua sandbox cannot set the script environment"
    end
    chunk, load_error = __loadstring(script, "=mineagent_mc_lua_script")
    if chunk ~= nil then __setfenv(chunk, __env) end
  else
    chunk, load_error = __load(script, "=mineagent_mc_lua_script", "t", __env)
  end
  return chunk, load_error
end

local function __reset_result()
  __declared_result = nil
  __result_set = false
end

local function __session_loop()
  emit({ cmd = "ready" })
  while true do
    local message
    if #pending > 0 then
      message = table.remove(pending, 1)
    else
      message = read_message()
    end
    if message == nil then break end
    if message.type == "run" then
      local once = message.once == true
      current_mode = once and "once" or "advanced"
      __env.checkpoint = once and checkpoint or nil
      local chunk, load_error = __load_chunk(message.script)
      if chunk == nil then
        emit({ cmd = "run_done", id = message.id, ok = false, error = tostring(load_error) })
      else
        if once then __reset_result() end
        local ok, value = pcall(chunk)
        if not ok then
          emit({ cmd = "run_done", id = message.id, ok = false, error = tostring(value) })
        elseif once then
          local has_result = __result_set or value ~= nil
          local result_value = __result_set and __declared_result or value
          if has_result then
            local encode_ok, encoded = pcall(json.encode, result_value)
            if not encode_ok then
              emit({
                cmd = "run_done",
                id = message.id,
                ok = false,
                error = "cannot encode result: " .. tostring(encoded),
              })
            elseif #encoded > ${MAX_LUA_RESULT_CHARS} then
              emit({
                cmd = "run_done",
                id = message.id,
                ok = false,
                error = "result exceeds ${MAX_LUA_RESULT_CHARS} characters",
              })
            else
              emit({
                cmd = "run_done",
                id = message.id,
                ok = true,
                hasResult = true,
                result = result_value,
              })
            end
          else
            emit({ cmd = "run_done", id = message.id, ok = true })
          end
        else
          emit({ cmd = "run_done", id = message.id, ok = true })
        end
      end
      current_mode = nil
    elseif message.type == "event" then
      current_mode = "advanced"
      local handler = __env.on_event
      local ok = true
      local err
      if type(handler) == "function" then
        ok, err = pcall(handler, message.event, message.meta or {})
      end
      emit({
        cmd = "event_done",
        id = message.id,
        ok = ok,
        error = ok and nil or tostring(err),
      })
      current_mode = nil
    elseif message.type == "end" then
      current_mode = "advanced"
      local handler = __env.on_end
      local ok = true
      local err
      if type(handler) == "function" then
        ok, err = pcall(handler, tostring(message.reason or "ended"))
      end
      emit({
        cmd = "end_done",
        id = message.id,
        ok = ok,
        error = ok and nil or tostring(err),
      })
      current_mode = nil
    end
  end
end

__session_loop()
`;
}

/**
 * 等待一段时间。
 * @param {number} ms - 毫秒。
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * 一个常驻 Lua 脚本进程。
 */
export class LuaRuntime {
  /**
   * @param {object} options - 运行时选项。
   * @param {string} options.command - Lua 可执行文件。
   * @param {string} options.script - 用户脚本源码。
   * @param {object} [options.logger] - 调用方 logger。
   * @param {(request: object) => Promise<object>} options.executeRequest - 执行 `mc.request`。
   * @param {(text: string) => Promise<void> | void} [options.onSend] - `send` 回调。
   * @param {(event: object) => Promise<void> | void} [options.onForward] - `forward` 回调。
   * @param {(info: object) => void} [options.onExit] - 非主动退出回调。
   * @param {'events' | 'once' | 'session'} [options.mode] - 常驻事件模式、一次性执行模式或会话共享模式。
   * @param {(text: string) => void} [options.onPrint] - 旧一次性模式的 `print` 回调（兼容保留）。
   * @param {(value: unknown) => void} [options.onResult] - 一次性脚本的最终结果。
   * @param {(info: { ok: boolean, error?: string }) => void} [options.onDone] - 一次性脚本完成。
   */
  constructor(options) {
    this.command = options.command;
    this.script = options.script;
    this.mode = options.mode === 'once' || options.mode === 'session' ? options.mode : 'events';
    this.logger = options.logger;
    this.executeRequest = options.executeRequest;
    this.onSend = options.onSend;
    this.onForward = options.onForward;
    this.onExit = options.onExit;
    this.onPrint = options.onPrint;
    this.onResult = options.onResult;
    this.onDone = options.onDone;

    this.child = undefined;
    this.protocolToken = randomBytes(16).toString('hex');
    this.protocolPrefix = `@@MINEAGENT_MC:${this.protocolToken}@@`;
    this.tempDir = undefined;
    this.scriptPath = undefined;
    this.stderr = '';
    this.stdoutBuffer = '';
    this.ready = false;
    this.exited = false;
    this.exitHandled = false;
    this.stopping = false;
    this.startTimer = undefined;
    this.resolveReady = undefined;
    this.rejectReady = undefined;
    this.commandChain = Promise.resolve();
    this.nextOperationId = 0;
    this.pendingOperations = new Map();
    this.sleepWaiters = new Set();
  }

  /**
   * 写入临时脚本并启动子进程，等待脚本发出 ready。
   * @returns {Promise<void>} ready 时 resolve。
   */
  async start() {
    if (this.ready) return;
    this.tempDir = mkdtempSync(join(tmpdir(), 'mineagent-mc-lua-'));
    this.scriptPath = join(this.tempDir, 'handler.lua');
    try {
      const source =
        this.mode === 'session'
          ? buildSessionSource(this.protocolPrefix)
          : buildSource(this.script, this.protocolPrefix, this.mode);
      writeFileSync(this.scriptPath, source, {
        encoding: 'utf8',
        mode: 0o600,
      });
    } catch (error) {
      this.cleanup();
      throw new Error(
        `mineagent-mc: cannot write the Lua script: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }

    const readyPromise = new Promise((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });

    const childEnv = {
      PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    };
    if (process.env.LANG !== undefined) childEnv.LANG = process.env.LANG;
    if (process.env.LC_ALL !== undefined) childEnv.LC_ALL = process.env.LC_ALL;
    if (process.platform === 'win32') {
      for (const key of ['SystemRoot', 'ComSpec', 'PATHEXT', 'WINDIR', 'TEMP', 'TMP']) {
        if (process.env[key] !== undefined) childEnv[key] = process.env[key];
      }
    }

    try {
      this.child = spawn(this.command, [this.scriptPath], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        cwd: this.tempDir,
        env: childEnv,
      });
    } catch (error) {
      this.cleanup();
      throw new Error(
        `mineagent-mc: cannot start Lua (${this.command}): ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }

    const child = this.child;
    child.once('error', (error) => this.failStart(error));
    child.once('close', (code, signal) => this.handleExit(code, signal));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => this.handleStdout(chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      this.stderr = `${this.stderr}${chunk}`.slice(-MAX_STDERR_CHARS);
      this.logger?.debug?.(`mineagent-mc lua stderr: ${String(chunk).trim()}`);
    });
    child.stdin.on('error', (error) => {
      if (!this.stopping) {
        this.logger?.warn?.(`mineagent-mc: Lua stdin error: ${String(error)}`);
      }
    });

    this.startTimer = setTimeout(() => {
      this.failStart(new Error(`Lua did not become ready within ${START_TIMEOUT_MS} ms`));
    }, START_TIMEOUT_MS);
    this.startTimer.unref?.();

    return readyPromise;
  }

  /**
   * 在会话共享运行时里执行一段用户脚本。
   * @param {string} script - Lua 源码。
   * @param {boolean} once - `true` 为一次性脚本，返回最终结果；`false` 为 advanced 脚本。
   * @returns {Promise<object>} `run_done` 命令对象。
   */
  async runScript(script, once) {
    const id = ++this.nextOperationId;
    const pending = new Promise((resolve, reject) => {
      this.pendingOperations.set(id, { resolve, reject });
    });
    const written = await this.writeLine(
      `${JSON.stringify({ type: 'run', id, script, once: once === true })}\n`,
    );
    if (!written) {
      this.pendingOperations.delete(id);
      throw new Error('mineagent-mc: Lua stdin is not writable');
    }
    return pending;
  }

  /**
   * 把一个事件送入会话共享运行时，并等待处理完成。
   * @param {object} event - 事件表。
   * @param {object} meta - 订阅元数据。
   * @returns {Promise<object>} `event_done` 命令对象。
   */
  async dispatchEvent(event, meta) {
    const id = ++this.nextOperationId;
    const pending = new Promise((resolve, reject) => {
      this.pendingOperations.set(id, { resolve, reject });
    });
    const written = await this.writeLine(
      `${JSON.stringify({ type: 'event', id, event, meta })}\n`,
    );
    if (!written) {
      this.pendingOperations.delete(id);
      throw new Error('mineagent-mc: Lua stdin is not writable');
    }
    return pending;
  }

  /**
   * 调用共享环境里的 `on_end`，不退出进程。
   * @param {string} reason - 结束原因。
   * @returns {Promise<object>} `end_done` 命令对象。
   */
  async endHandler(reason) {
    const id = ++this.nextOperationId;
    const pending = new Promise((resolve, reject) => {
      this.pendingOperations.set(id, { resolve, reject });
    });
    const written = await this.writeLine(
      `${JSON.stringify({ type: 'end', id, reason })}\n`,
    );
    if (!written) {
      this.pendingOperations.delete(id);
      throw new Error('mineagent-mc: Lua stdin is not writable');
    }
    return pending;
  }

  /**
   * host 侧睡眠；可被取消。
   * @param {number} ms - 毫秒。
   * @returns {Promise<void>}
   */
  sleepFor(ms) {
    return new Promise((resolve) => {
      const entry = { timer: undefined, resolve };
      entry.timer = setTimeout(() => {
        this.sleepWaiters.delete(entry);
        resolve();
      }, ms);
      entry.timer.unref?.();
      this.sleepWaiters.add(entry);
    });
  }

  /**
   * 取消所有尚未完成的 host 侧睡眠。
   */
  cancelSleepWaiters() {
    for (const entry of this.sleepWaiters) {
      clearTimeout(entry.timer);
      entry.resolve();
    }
    this.sleepWaiters.clear();
  }

  /**
   * 拒绝所有等待 Lua 应答的调用。
   * @param {Error} error - 失败原因。
   */
  rejectPendingOperations(error) {
    for (const pending of this.pendingOperations.values()) pending.reject(error);
    this.pendingOperations.clear();
  }

  /**
   * 等待已经收到的 Lua 命令全部处理完。
   * @returns {Promise<void>}
   */
  async whenIdle() {
    await this.commandChain.catch(() => {});
  }

  /**
   * 把一条事件写入 Lua stdin。
   * @param {object} event - 事件表。
   * @param {object} meta - 订阅元数据。
   * @returns {Promise<boolean>} 是否写入成功。
   */
  writeEvent(event, meta) {
    return this.writeLine(`${JSON.stringify({ type: 'event', event, meta })}\n`);
  }

  /**
   * 自动结束：先让脚本处理已排队的事件，再发送 end 并等待退出。
   * @param {string} reason - 结束原因。
   * @returns {Promise<void>}
   */
  async end(reason) {
    if (this.exited) {
      this.cleanup();
      return;
    }
    this.stopping = true;
    clearTimeout(this.startTimer);
    await this.writeLine(`${JSON.stringify({ type: 'end', reason })}\n`);
    await this.waitExit(END_TIMEOUT_MS);
    if (!this.exited) await this.terminate();
    this.cleanup();
  }

  /**
   * 立即终止：结束 stdin，必要时 SIGTERM / SIGKILL。
   * @returns {Promise<void>}
   */
  async terminate() {
    this.stopping = true;
    clearTimeout(this.startTimer);
    this.cancelSleepWaiters();
    if (this.exited) {
      this.cleanup();
      return;
    }
    this.kill('SIGTERM');
    await this.waitExit(KILL_TIMEOUT_MS);
    if (!this.exited) {
      this.kill('SIGKILL');
      await this.waitExit(KILL_TIMEOUT_MS);
    }
    this.cleanup();
  }

  /**
   * 写入一行；处理 `drain` 与 `error`。
   * @param {string} line - 完整行。
   * @returns {Promise<boolean>} 是否写入。
   */
  writeLine(line) {
    const stdin = this.child?.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable || this.exited) {
      return Promise.resolve(false);
    }
    return new Promise((resolve) => {
      let settled = false;
      let timer;
      const cleanup = () => {
        stdin.off('drain', finish);
        stdin.off('error', fail);
        if (timer !== undefined) clearTimeout(timer);
      };
      const finish = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(true);
      };
      const fail = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(false);
      };
      try {
        if (stdin.write(line)) {
          finish();
          return;
        }
        stdin.once('drain', finish);
        stdin.once('error', fail);
        timer = setTimeout(fail, 5_000);
        timer.unref?.();
      } catch {
        fail();
      }
    });
  }

  /**
   * 处理 stdout 数据，按行分发。
   * @param {string} chunk - 文本块。
   */
  handleStdout(chunk) {
    this.stdoutBuffer += chunk;
    let index = this.stdoutBuffer.indexOf('\n');
    while (index >= 0) {
      const line = this.stdoutBuffer.slice(0, index).replace(/\r$/, '');
      this.stdoutBuffer = this.stdoutBuffer.slice(index + 1);
      if (line.length > MAX_LINE_CHARS) {
        this.logger?.warn?.('mineagent-mc: Lua produced an oversized output line; terminating the script');
        void this.terminate();
        return;
      }
      this.handleLine(line);
      index = this.stdoutBuffer.indexOf('\n');
    }
    if (this.stdoutBuffer.length > MAX_LINE_CHARS) {
      this.logger?.warn?.('mineagent-mc: Lua produced an oversized output line; terminating the script');
      void this.terminate();
    }
  }

  /**
   * 处理一行 Lua 输出。
   * @param {string} line - 去掉换行的一行。
   */
  handleLine(line) {
    if (line.startsWith(this.protocolPrefix)) {
      let command;
      try {
        command = JSON.parse(line.slice(this.protocolPrefix.length));
      } catch (error) {
        this.logger?.warn?.(`mineagent-mc: cannot parse a Lua command: ${String(error)}`);
        return;
      }
      if (command === null || typeof command !== 'object' || typeof command.cmd !== 'string') {
        this.logger?.warn?.('mineagent-mc: Lua sent a malformed command');
        return;
      }
      this.commandChain = this.commandChain
        .then(() => this.dispatchCommand(command))
        .catch((error) => {
          this.logger?.warn?.(`mineagent-mc: Lua command failed: ${String(error)}`);
        });
      return;
    }
    const text = line.trim();
    if (text.length > 0) {
      this.logger?.info?.(`mineagent-mc lua: ${text.slice(0, 2_000)}`);
    }
  }

  /**
   * 执行一条 Lua 回传命令。
   * @param {object} command - 命令对象。
   * @returns {Promise<void>}
   */
  async dispatchCommand(command) {
    if (command.cmd === 'ready') {
      this.ready = true;
      clearTimeout(this.startTimer);
      const resolve = this.resolveReady;
      this.resolveReady = undefined;
      this.rejectReady = undefined;
      resolve?.();
      return;
    }
    if (command.cmd === 'send') {
      await this.onSend?.(typeof command.text === 'string' ? command.text : String(command.text ?? ''));
      return;
    }
    if (command.cmd === 'forward') {
      await this.onForward?.(command.event);
      return;
    }
    if (command.cmd === 'print') {
      this.onPrint?.(typeof command.text === 'string' ? command.text : String(command.text ?? ''));
      return;
    }
    if (command.cmd === 'result') {
      try {
        this.onResult?.(JSON.parse(command.json));
      } catch (error) {
        this.logger?.warn?.(`mineagent-mc: cannot parse the Lua result: ${String(error)}`);
      }
      return;
    }
    if (command.cmd === 'done') {
      this.onDone?.({
        ok: command.ok === true,
        ...(typeof command.error === 'string' ? { error: command.error } : {}),
      });
      return;
    }
    if (
      command.cmd === 'run_done' ||
      command.cmd === 'event_done' ||
      command.cmd === 'end_done'
    ) {
      const pending = this.pendingOperations.get(command.id);
      if (pending !== undefined) {
        this.pendingOperations.delete(command.id);
        pending.resolve(command);
      }
      return;
    }
    if (command.cmd === 'checkpoint') {
      const reply = (error) => this.writeLine(`${JSON.stringify({
        type: 'checkpoint_result', id: command.id, ok: !error, error,
      })}\n`);
      try {
        if (!this.onCheckpoint) return reply('Checkpoint control unavailable');
        if (!this.onCheckpoint(command, reply)) return reply();
      } catch (error) {
        return reply(String(error));
      }
      return;
    }
    if (command.cmd === 'sleep') {
      const seconds = Number(command.seconds);
      const id = command.id;
      if (!Number.isFinite(seconds) || seconds < 0) {
        await this.writeLine(
          `${JSON.stringify({
            type: 'sleep_result',
            id,
            ok: false,
            error: 'os.sleep expects a non-negative finite number of seconds',
          })}\n`,
        );
        return;
      }
      const milliseconds = Math.min(seconds * 1000, 2_147_483_647);
      await this.sleepFor(milliseconds);
      await this.writeLine(
        `${JSON.stringify({ type: 'sleep_result', id, ok: true })}\n`,
      );
      return;
    }
    if (command.cmd === 'log') {
      this.logger?.info?.(`mineagent-mc lua: ${String(command.text ?? '')}`);
      return;
    }
    if (command.cmd === 'error') {
      this.logger?.warn?.(`mineagent-mc lua: ${String(command.message ?? 'unknown script error')}`);
      return;
    }
    if (command.cmd === 'mc') {
      const id = command.id;
      const request =
        command.request !== null && typeof command.request === 'object' ? command.request : {};
      let result;
      try {
        result = await this.executeRequest(request);
        if (result === null || typeof result !== 'object') {
          result = { ok: false, error: 'empty response' };
        }
      } catch (error) {
        result = {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
      await this.writeLine(`${JSON.stringify({ type: 'mc_result', id, ...result })}\n`);
      return;
    }
    this.logger?.warn?.(`mineagent-mc: unknown Lua command "${String(command.cmd)}"`);
  }

  /**
   * 启动失败：清理并 reject ready promise。
   * @param {Error} error - 失败原因。
   */
  failStart(error) {
    if (this.ready || this.exited) return;
    this.stopping = true;
    clearTimeout(this.startTimer);
    const detail = this.stderr.trim();
    const reject = this.rejectReady;
    this.rejectReady = undefined;
    this.resolveReady = undefined;
    reject?.(
      new Error(
        `mineagent-mc: cannot start Lua (${this.command}): ${error instanceof Error ? error.message : String(error)}` +
          (detail.length > 0 ? `\n${detail}` : ''),
        { cause: error },
      ),
    );
    this.kill('SIGKILL');
    this.cleanup();
  }

  /**
   * 子进程退出。
   * @param {number | null} code - 退出码。
   * @param {string | null} signal - 信号。
   */
  handleExit(code, signal) {
    if (this.exitHandled) return;
    this.exitHandled = true;
    this.exited = true;
    clearTimeout(this.startTimer);
    this.cleanup();
    if (!this.ready) {
      const reject = this.rejectReady;
      this.rejectReady = undefined;
      this.resolveReady = undefined;
      const detail = this.stderr.trim();
      reject?.(
        new Error(
          `mineagent-mc: Lua exited before it became ready (code ${String(code)}, signal ${String(signal)})` +
            (detail.length > 0 ? `\n${detail}` : ''),
        ),
      );
      return;
    }
    this.cancelSleepWaiters();
    // 先排空 stdout 上已经收到的命令（尤其是 run_done/result/done），再报告退出。
    void this.commandChain.then(() => {
      this.rejectPendingOperations(
        new Error(
          `mineagent-mc: Lua exited unexpectedly (code ${String(code)}, signal ${String(signal)})`,
        ),
      );
      if (this.stopping) return;
      try {
        this.onExit?.({ code, signal, stderr: this.stderr.trim() });
      } catch (error) {
        this.logger?.warn?.(`mineagent-mc: Lua exit handler failed: ${String(error)}`);
      }
    });
  }

  /**
   * 结束 stdin 并发送信号。
   * @param {NodeJS.Signals} signal - 信号。
   */
  kill(signal) {
    const child = this.child;
    if (child === undefined) return;
    try {
      child.stdin?.end();
    } catch {
      // 忽略：进程可能已经退出。
    }
    try {
      child.kill(signal);
    } catch {
      // 忽略：进程可能已经退出。
    }
  }

  /**
   * 等待进程退出。
   * @param {number} timeoutMs - 最长等待毫秒数。
   * @returns {Promise<void>}
   */
  async waitExit(timeoutMs) {
    const started = Date.now();
    while (!this.exited && Date.now() - started < timeoutMs) {
      await sleep(10);
    }
  }

  /**
   * 删除临时脚本目录。
   */
  cleanup() {
    if (this.tempDir === undefined) return;
    const directory = this.tempDir;
    this.tempDir = undefined;
    try {
      rmSync(directory, { recursive: true, force: true });
    } catch (error) {
      this.logger?.warn?.(`mineagent-mc: cannot remove the Lua temp directory: ${String(error)}`);
    }
  }
}

/**
 * 创建一个 Lua 运行时实例。
 * @param {object} options - 见 {@link LuaRuntime}。
 * @returns {LuaRuntime} 运行时。
 */
export function createLuaRuntime(options) {
  return new LuaRuntime(options);
}

/**
 * 一次性执行一段 Lua 脚本，收集 `print` 与最终结果后退出。
 *
 * 与 {@link LuaRuntime} 的常驻事件模式不同：脚本顶层 `return` 就是最终结果，
 * 也可用 `result(value)` 显式设置；`print` 不再写日志，而是随结果消息返回。
 *
 * @param {object} options - 执行选项。
 * @param {string} options.command - Lua 可执行文件。
 * @param {string} options.script - 用户脚本源码。
 * @param {(request: object) => Promise<object>} options.executeRequest - `mc.request` 实现。
 * @param {object} [options.logger] - 调用方 logger。
 * @param {AbortSignal} [options.signal] - 取消信号。
 * @param {number} [options.timeoutMs] - 覆盖默认的脚本执行上限（测试用）。
 * @returns {Promise<{
 *   ok: boolean,
 *   hasResult: boolean,
 *   value: unknown,
 *   output: string,
 *   error: string | undefined,
 *   stderr: string,
 *   durationMs: number,
 *   timedOut: boolean,
 *   aborted: boolean,
 * }>} 执行结果；不会向调用方抛异常。
 */
/**
 * 会话级共享 Lua 运行时：同一 session 的所有脚本共用同一个 Lua 进程和全局环境。
 *
 * 操作按 FIFO 串行执行；一次操作失败不会销毁共享状态，但超时/取消/进程退出会重置。
 */
export class SessionLua {
  /**
   * @param {object} options - 运行时选项。
   * @param {string} options.command - Lua 可执行文件。
   * @param {object} [options.logger] - 调用方 logger。
   */
  constructor(options) {
    this.command = options.command;
    this.logger = options.logger;
    this.runtime = undefined;
    this.starting = undefined;
    this.chain = Promise.resolve();
    this.generation = 0;
    this.exitListeners = new Set();
    this.disposed = false;
  }

  /**
   * 关注共享 Lua 进程的退出或重置。
   * @param {(info: object) => void} listener - 回调。
   * @returns {() => void} 取消关注。
   */
  onExit(listener) {
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  /**
   * 通知关注者。
   * @param {object} info - 退出/重置信息。
   */
  notifyExit(info) {
    for (const listener of [...this.exitListeners]) {
      try {
        listener(info);
      } catch (error) {
        this.logger?.warn?.(`mineagent-mc: session Lua exit listener failed: ${String(error)}`);
      }
    }
  }

  /**
   * 确保进程存在并 ready。
   * @param {AbortSignal} [signal] - 启动期间可取消的信号；触发后终止刚启动的进程。
   * @returns {Promise<LuaRuntime>} 运行时。
   */
  async ensureRuntime(signal) {
    if (this.disposed) throw new Error('mineagent-mc: the session Lua runtime is disposed');
    if (this.runtime !== undefined && !this.runtime.exited) return this.runtime;
    if (signal?.aborted === true) throw new Error('Lua script execution was cancelled');
    if (this.starting !== undefined) return this.starting;
    const runtime = new LuaRuntime({ command: this.command, logger: this.logger, mode: 'session' });
    runtime.onExit = (info) => this.handleRuntimeExit(runtime, info);
    const startPromise = runtime.start();
    const abortStart = () => {
      void runtime.terminate();
    };
    signal?.addEventListener('abort', abortStart, { once: true });
    const starting = startPromise.then(
      () => {
        signal?.removeEventListener('abort', abortStart);
        if (this.starting === starting) this.starting = undefined;
        if (this.disposed) {
          void runtime.terminate();
          throw new Error('mineagent-mc: the session Lua runtime is disposed');
        }
        this.runtime = runtime;
        return runtime;
      },
      (error) => {
        signal?.removeEventListener('abort', abortStart);
        if (this.starting === starting) this.starting = undefined;
        throw error;
      },
    );
    this.starting = starting;
    return starting;
  }

  /**
   * 处理非主动的进程退出。
   * @param {LuaRuntime} runtime - 运行时。
   * @param {object} info - 退出信息。
   */
  handleRuntimeExit(runtime, info) {
    if (this.runtime === runtime) this.runtime = undefined;
    if (this.disposed) return;
    this.generation += 1;
    this.notifyExit({ kind: 'exit', ...info });
  }

  /**
   * 终止当前进程并清空共享全局状态。
   * @param {string} reason - 重置原因。
   * @returns {Promise<void>}
   */
  async resetRuntime(reason) {
    const runtime = this.runtime;
    this.runtime = undefined;
    this.generation += 1;
    if (runtime !== undefined) {
      try {
        await runtime.terminate();
      } catch (error) {
        this.logger?.warn?.(`mineagent-mc: cannot stop the session Lua process: ${String(error)}`);
      }
    }
    if (!this.disposed) this.notifyExit({ kind: 'reset', reason });
  }

  /**
   * 把操作排进会话队列；若等待期间共享状态被重置，操作失败。
   * @param {() => Promise<unknown>} operation - 操作。
   * @returns {Promise<unknown>} 操作结果。
   */
  enqueue(operation) {
    const generation = this.generation;
    const run = async () => {
      if (this.disposed) throw new Error('mineagent-mc: the session Lua runtime is disposed');
      if (generation !== this.generation) {
        throw new Error('mineagent-mc: the session Lua state was reset; retry the script');
      }
      return operation();
    };
    const result = this.chain.then(run, run);
    this.chain = result.catch(() => {});
    return result;
  }

  /**
   * 在这个运行时内执行一次脚本。
   * @param {object} options - 执行选项。
   * @returns {Promise<object>} 与旧 runLuaOnce 相同形状的结果。
   */
  async runOnce(options) {
    const {
      script,
      executeRequest,
      signal,
      onSend,
      timeoutMs = LUA_SCRIPT_TIMEOUT_MS,
    } = options;
    return this.enqueue(async () => {
      const startedAt = Date.now();
      if (signal?.aborted === true) {
        return {
          ok: false,
          hasResult: false,
          value: undefined,
          error: 'Lua script execution was cancelled',
          stderr: '',
          durationMs: 0,
          timedOut: false,
          aborted: true,
        };
      }
      let runtime;
      try {
        runtime = await this.ensureRuntime(signal);
      } catch (error) {
        if (signal?.aborted === true) {
          return {
            ok: false,
            hasResult: false,
            value: undefined,
            error: 'Lua script execution was cancelled',
            stderr: '',
            durationMs: Date.now() - startedAt,
            timedOut: false,
            aborted: true,
          };
        }
        return {
          ok: false,
          hasResult: false,
          value: undefined,
          error: error instanceof Error ? error.message : String(error),
          stderr: '',
          durationMs: Date.now() - startedAt,
          timedOut: false,
          aborted: false,
        };
      }
      if (signal?.aborted === true) {
        try {
          await runtime.terminate();
        } catch (error) {
          this.logger?.warn?.(`mineagent-mc: cannot stop the cancelled Lua process: ${String(error)}`);
        }
        return {
          ok: false,
          hasResult: false,
          value: undefined,
          error: 'Lua script execution was cancelled',
          stderr: runtime.stderr.trim(),
          durationMs: Date.now() - startedAt,
          timedOut: false,
          aborted: true,
        };
      }
      runtime.executeRequest = executeRequest;
      runtime.onSend = onSend;
      runtime.onForward = undefined;
      let timedOut = false;
      let aborted = false;
      let timeoutTimer;
      let abortListener;
      let remaining = timeoutMs;
      let runningSince;
      const runPromise = runtime.runScript(script, true);
      const guard = new Promise((_resolve, reject) => {
        if (signal !== undefined) {
          abortListener = () => {
            aborted = true;
            reject(new Error('Lua script execution was cancelled'));
          };
          signal.addEventListener('abort', abortListener, { once: true });
        }
        const expire = () => {
          timedOut = true;
          reject(new Error(`Lua script exceeded ${timeoutMs} ms and was terminated`));
        };
        const arm = () => {
          if (timeoutMs <= 0) return;
          runningSince = performance.now();
          timeoutTimer = setTimeout(expire, remaining);
          timeoutTimer.unref?.();
        };
        arm();
        runtime.onCheckpoint = (command, reply) => {
          if (aborted || timedOut || runtime.exited) return true;
          const paused = options.checkpoints?.arrive(command, () => {
            if (aborted || timedOut || runtime.exited) return;
            arm();
            void reply();
          });
          if (!paused) return false;
          if (timeoutMs > 0) {
            clearTimeout(timeoutTimer);
            remaining -= performance.now() - runningSince;
            if (remaining <= 0) { expire(); return true; }
          }
          try {
            options.onPause?.(options.checkpoints.status(0));
          } catch (error) {
            this.logger?.warn?.(`Lua pause notification failed: ${String(error)}`);
          }
          return true;
        };
      });
      try {
        const command = await Promise.race([runPromise, guard]);
        return {
          ok: command.ok === true,
          hasResult: command.hasResult === true,
          value: command.result,
          error: typeof command.error === 'string' ? command.error : undefined,
          stderr: runtime.stderr.trim(),
          durationMs: Date.now() - startedAt,
          timedOut: false,
          aborted: false,
        };
      } catch (error) {
        if (timedOut || aborted) {
          const message = error instanceof Error ? error.message : String(error);
          await this.resetRuntime(timedOut ? 'timeout' : 'aborted');
          await runPromise.catch(() => {});
          return {
            ok: false,
            hasResult: false,
            value: undefined,
            error: message,
            stderr: runtime.stderr.trim(),
            durationMs: Date.now() - startedAt,
            timedOut,
            aborted,
          };
        }
        await runPromise.catch(() => {});
        return {
          ok: false,
          hasResult: false,
          value: undefined,
          error: error instanceof Error ? error.message : String(error),
          stderr: runtime.stderr.trim(),
          durationMs: Date.now() - startedAt,
          timedOut: false,
          aborted: false,
        };
      } finally {
        if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
        if (abortListener !== undefined) signal?.removeEventListener('abort', abortListener);
        runtime.onCheckpoint = undefined;
        if (options.checkpoints) options.checkpoints.held = null;
        runtime.onSend = undefined;
        runtime.onForward = undefined;
      }
    });
  }

  /**
   * 在共享环境里加载 advanced 脚本。
   * @param {object} options - 选项。
   * @returns {Promise<{ok: boolean, error?: string}>} 加载结果。
   */
  async startHandler(options) {
    const { script, executeRequest, onSend, onForward } = options;
    return this.enqueue(async () => {
      const runtime = await this.ensureRuntime();
      runtime.executeRequest = executeRequest;
      runtime.onSend = onSend;
      runtime.onForward = onForward;
      const command = await runtime.runScript(script, false);
      return {
        ok: command.ok === true,
        ...(typeof command.error === 'string' ? { error: command.error } : {}),
      };
    });
  }

  /**
   * 在共享环境里处理一条事件。
   * @param {object} options - 选项。
   * @returns {Promise<{ok: boolean, error?: string}>} 处理结果。
   */
  async dispatchEvent(options) {
    const { event, meta, executeRequest, onSend, onForward } = options;
    return this.enqueue(async () => {
      const runtime = await this.ensureRuntime();
      runtime.executeRequest = executeRequest;
      runtime.onSend = onSend;
      runtime.onForward = onForward;
      const command = await runtime.dispatchEvent(event, meta);
      return {
        ok: command.ok === true,
        ...(typeof command.error === 'string' ? { error: command.error } : {}),
      };
    });
  }

  /**
   * 在共享环境里调用 on_end，不终止进程。
   * @param {object} options - 选项。
   * @returns {Promise<{ok: boolean, error?: string}>} 处理结果。
   */
  async endHandler(options) {
    const { reason, executeRequest, onSend, onForward } = options;
    return this.enqueue(async () => {
      if (this.runtime === undefined) return { ok: true };
      const runtime = this.runtime;
      runtime.executeRequest = executeRequest;
      runtime.onSend = onSend;
      runtime.onForward = onForward;
      const command = await runtime.endHandler(reason);
      return {
        ok: command.ok === true,
        ...(typeof command.error === 'string' ? { error: command.error } : {}),
      };
    });
  }

  /**
   * 终止进程并释放监听者。
   * @returns {Promise<void>}
   */
  async dispose() {
    this.disposed = true;
    this.generation += 1;
    if (this.starting !== undefined) {
      try {
        await this.starting;
      } catch {
        // 启动已失败，无需处理。
      }
    }
    const runtime = this.runtime;
    this.runtime = undefined;
    this.exitListeners.clear();
    if (runtime !== undefined) {
      try {
        await runtime.terminate();
      } catch (error) {
        this.logger?.warn?.(`mineagent-mc: cannot stop the session Lua process: ${String(error)}`);
      }
    }
  }
}

/**
 * 一次性执行一段 Lua 脚本（独立的临时 session，不复用会话全局）。
 *
 * @param {object} options - 执行选项。
 * @param {string} options.command - Lua 可执行文件。
 * @param {string} options.script - 用户脚本源码。
 * @param {(request: object) => Promise<object>} options.executeRequest - `mc.request` 实现。
 * @param {object} [options.logger] - 调用方 logger。
 * @param {AbortSignal} [options.signal] - 取消信号。
 * @param {number} [options.timeoutMs] - 覆盖默认的脚本执行上限（测试用）。
 * @param {(text: string) => Promise<void> | void} [options.onSend] - send 回调。
 * @returns {Promise<object>} 执行结果；不会向调用方抛异常。
 */
export async function runLuaOnce(options) {
  const session = new SessionLua({ command: options.command, logger: options.logger });
  try {
    return await session.runOnce({
      script: options.script,
      executeRequest: options.executeRequest,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      checkpoints: options.checkpoints,
      onPause: options.onPause,
      onSend: options.onSend,
    });
  } finally {
    await session.dispose();
  }
}
