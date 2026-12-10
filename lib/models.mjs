import { readFileSync } from 'node:fs'
import { deflateSync } from 'node:zlib'
import { runRemote } from './ssh.mjs'

const MARKER = '__QODER_MODELS__'
const ERRORS = {
  invalid_request: '模型管理请求格式无效',
  invalid_settings: '远端 settings.json 格式或结构无效，未覆盖原文件',
  unsafe_path: '配置路径包含符号链接或非普通文件，已拒绝操作',
  config_io: '无法安全读写远端配置文件',
  provider_missing: '远端尚未配置 magpie provider，请先配置 qoderclicn',
  revision_required: '应用前必须重新读取配置版本',
  revision_conflict: '远端配置已更改，请重新读取后再应用',
  locked: '远端模型配置正被另一任务修改，请稍后重新读取',
  catalog_url: '网关地址无效或包含不支持的凭据参数',
  catalog_http: '网关目录请求失败，请检查网关与认证配置',
  catalog_unavailable: '无法读取网关模型目录，请检查远端到网关的连接',
  catalog_invalid: '网关模型目录为空或格式无效，未修改配置',
  unknown_model: '选择包含重复、无效或未知模型，请重新读取目录',
  default_required: '删除原默认模型时必须明确选择有效的替代模型',
  global_default_confirmation: '需明确确认全局默认模型的替代模型后再应用',
  empty_confirmation: '清空模型需要显式确认',
  backup_failed: '无法完整保存原配置备份，未修改配置',
  internal_error: '模型管理操作失败，未返回敏感诊断信息',
  remote_failed: '远端模型管理命令未成功完成，请重新读取配置',
  invalid_response: '远端模型管理响应无效，请重新读取配置',
}
const PRIVATE_KEYS = new Set(['apikey', 'gatewaykey', 'deploykey', 'password', 'passwd', 'authorization',
  'accesstoken', 'refreshtoken', 'token', 'secret', 'credential', 'credentials', 'headers', 'raw', 'rawsettings', 'settings'])
const privateKey = key => PRIVATE_KEYS.has(key.toLowerCase().replace(/[^a-z]/g, '')) || ['__proto__', 'prototype', 'constructor'].includes(key)
const fail = code => ({ ok: false, code, error: ERRORS[code] })

function safeUrl(value) {
  if (typeof value !== 'string' || !value) return ''
  try {
    const url = new URL(value)
    if (!['http:', 'https:'].includes(url.protocol)) return ''
    url.username = ''; url.password = ''; url.search = ''; url.hash = ''
    return url.toString().replace(/\/$/, '')
  } catch { return '' }
}

function clean(value, secrets) {
  if (Array.isArray(value)) return value.map(item => clean(item, secrets))
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).filter(([key]) => !privateKey(key)).map(([key, item]) => [key, clean(item, secrets)]))
  }
  if (typeof value === 'string') {
    if (/^https?:\/\//.test(value)) value = safeUrl(value)
    for (const secret of secrets) {
      if (value === secret) value = '[REDACTED]'
      else if (secret.length >= 4) value = value.split(secret).join('[REDACTED]')
    }
  }
  return value
}

function response(out, connection) {
  const lines = String(out || '').split(/\r?\n/).filter(line => line.startsWith(MARKER))
  if (lines.length !== 1) return fail('invalid_response')
  let parsed
  try { parsed = JSON.parse(lines[0].slice(MARKER.length)) } catch { return fail('invalid_response') }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fail('invalid_response')
  if (parsed.ok === false) return fail(Object.hasOwn(ERRORS, parsed.code) ? parsed.code : 'remote_failed')
  if (parsed.ok !== true || typeof parsed.revision !== 'string' || !parsed.revision ||
      !Array.isArray(parsed.configured) || !Array.isArray(parsed.available) ||
      typeof parsed.defaultModel !== 'string' || typeof parsed.globalDefault !== 'string' ||
      typeof parsed.providerExists !== 'boolean' || typeof parsed.catalogOk !== 'boolean' ||
      typeof parsed.catalogError !== 'string' || typeof parsed.baseUrl !== 'string' ||
      ![...parsed.configured, ...parsed.available].every(model => model && typeof model === 'object' && !Array.isArray(model) && typeof model.model === 'string')) {
    return fail('invalid_response')
  }
  const keys = [connection.gatewayKey].filter(value => typeof value === 'string' && value)
  // 模型名字段不做密钥子串脱敏：默认网关 key 是 "magpie"，会把 magpie/xxx
  // 模型名误伤成 [REDACTED]/xxx。它们只做 URL 安全化（clean 内仍会处理 URL）。
  const NO_KEYS = []
  const result = { ok: true, revision: parsed.revision,
    configured: clean(parsed.configured, NO_KEYS), available: clean(parsed.available, NO_KEYS),
    defaultModel: clean(parsed.defaultModel, NO_KEYS), globalDefault: clean(parsed.globalDefault, NO_KEYS),
    providerExists: parsed.providerExists, catalogOk: parsed.catalogOk,
    catalogError: parsed.catalogOk ? '' : '无法读取有效网关模型目录，请检查远端网关与认证配置',
    baseUrl: safeUrl(parsed.baseUrl) }
  if (typeof parsed.changed === 'boolean') result.changed = parsed.changed
  for (const field of ['backup', 'path']) if (typeof parsed[field] === 'string') result[field] = clean(parsed[field], keys)
  for (const field of ['added', 'removed']) if (Array.isArray(parsed[field]) && parsed[field].every(value => typeof value === 'string')) result[field] = clean(parsed[field], NO_KEYS)
  return result
}

async function invoke(srv, action, job, connection, runner) {
  try {
    connection = connection || {}
    const request = { action, gatewayUrl: connection.gatewayUrl ?? '', gatewayKey: connection.gatewayKey ?? '' }
    if (action === 'apply') {
      for (const key of ['selectedIds', 'defaultModel', 'expectedRevision', 'allowEmpty', 'allowGlobalDefaultChange']) request[key] = job?.[key]
    }
    const payload = Buffer.from(JSON.stringify(request), 'utf8').toString('base64')
    // 压缩后走 stdin：内联进命令会让 Windows OpenSSH 超过命令行长度限制，
    // 远端收到被截断的命令并报 "Unterminated quoted string"（模型目录永远读不到）。
    const source = deflateSync(readFileSync(new URL('./remote-models.py', import.meta.url))).toString('base64')
    const command = `python3 -c 'import sys,base64,zlib;exec(compile(zlib.decompress(base64.b64decode(sys.stdin.read())),"<qoder-models>","exec"))' '${payload}'`
    const result = await runner(srv, command, { timeoutMs: 60000, stdin: source })
    if (!result?.ok) return fail('remote_failed')
    return response(result.out, connection)
  } catch {
    return fail('remote_failed')
  }
}

export function readRemoteModels(srv, connection = {}, runner = runRemote) {
  return invoke(srv, 'read', null, connection, runner)
}

export function applyRemoteModels(srv, job, connection = {}, runner = runRemote) {
  return invoke(srv, 'apply', job, connection, runner)
}

export function initializeRemoteModels(srv, connection = {}, runner = runRemote) {
  return invoke(srv, 'initialize', null, connection, runner)
}
