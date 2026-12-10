import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applyRemoteModels, initializeRemoteModels, readRemoteModels } from '../lib/models.mjs'

const python = process.env.QODER_TEST_PYTHON || 'python3'
const marker = '__QODER_MODELS__'

// Windows 上测试需要 Git Bash 来同时提供 bash 语义和 Windows Python 路径。
// PortableGit 的版本目录会随环境升级（1.2.0 -> 1.3.0），不能写死。
function resolveBash() {
  if (process.platform !== 'win32') return 'bash'
  if (process.env.QODER_TEST_BASH) return process.env.QODER_TEST_BASH
  const home = process.env.USERPROFILE || process.env.HOME || ''
  const versions = join(home, '.workbuddy', 'binaries', 'PortableGit', 'versions')
  const candidates = []
  try {
    for (const name of readdirSync(versions)) {
      if (name === 'current') continue
      candidates.push({ name, path: join(versions, name, 'usr', 'bin', 'bash.exe') })
    }
  } catch {}
  candidates.sort((a, b) => b.name.localeCompare(a.name, undefined, { numeric: true }))
  for (const candidate of candidates) if (existsSync(candidate.path)) return candidate.path
  for (const fallback of ['C:/Program Files/Git/bin/bash.exe', 'C:/Program Files/Git/usr/bin/bash.exe']) {
    if (existsSync(fallback)) return fallback
  }
  return 'bash'
}

const bash = resolveBash()

function localRunner(home) {
  return async (_srv, command, { timeoutMs, stdin } = {}) => {
    assert.ok(timeoutMs > 0)
    const localCommand = command.replace(/^python3(?=\s)/, `'${python}'`)
    return await new Promise((resolve, reject) => {
      const child = spawn(bash, ['-s'], {
        env: { ...process.env, HOME: home, USERPROFILE: home },
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      // 真实 ssh.mjs：命令走参数、源码走 stdin。这里模拟同样的分工。
      if (typeof stdin === 'string') {
        child.stdin.end(localCommand + '\n' + stdin + '\n')
      } else {
        child.stdin.end(localCommand + '\n')
      }
      let out = '', err = ''
      const timer = setTimeout(() => child.kill(), timeoutMs)
      child.stdout.on('data', chunk => { out += chunk.toString('utf8') })
      child.stderr.on('data', chunk => { err += chunk.toString('utf8') })
      child.on('error', error => { clearTimeout(timer); reject(error) })
      child.on('close', code => { clearTimeout(timer); resolve({ ok: code === 0, out, err, code }) })
    })
  }
}

function startCatalog({ status = 200, body, key = 'shell-safe-token' } = {}) {
  const requests = []
  const server = http.createServer((req, res) => {
    requests.push({ url: req.url, authorization: req.headers.authorization })
    if (req.headers.authorization !== `Bearer ${key}`) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end('{"error":"unauthorized"}')
      return
    }
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body ?? { data: [{ id: 'alpha', name: 'Alpha', contextWindow: 8192,
      capabilities: { thinking: true, toolCall: true } }] }))
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const address = server.address()
    resolve({ server, requests, url: `http://127.0.0.1:${address.port}` })
  }))
}

async function closeServer(server) {
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
}

test('readRemoteModels parses only the marked safe response and ignores unrelated output', async () => {
  const runner = async () => ({ ok: true, code: 0, err: '', out: `noise\n${marker}{"ok":true,"revision":"missing","configured":[],"available":[],"defaultModel":"","globalDefault":"","providerExists":false,"catalogOk":true,"catalogError":"","baseUrl":"http://127.0.0.1/v1","apiKey":"secret","settings":{"apiKey":"secret"}}\n` })
  const result = await readRemoteModels({ id: 'one' }, { gatewayUrl: 'http://127.0.0.1', gatewayKey: 'secret' }, runner)
  assert.equal(result.ok, true)
  assert.equal(result.catalogOk, true)
  assert.equal('apiKey' in result, false)
  assert.equal('settings' in result, false)
})

test('remote command stays short and carries the Python source via stdin (Windows OpenSSH limit)', async () => {
  let captured = ''
  let capturedStdin = ''
  const result = await readRemoteModels({ id: 'one' }, { gatewayUrl: 'http://127.0.0.1:1234', gatewayKey: 'magpie' }, async (_srv, command, opt) => {
    captured = command
    capturedStdin = opt?.stdin || ''
    return { ok: true, code: 0, err: '', out: `${marker}{"ok":false,"error":"offline","code":"catalog"}` }
  })
  assert.equal(result.ok, false)
  // 命令体必须远小于 Windows OpenSSH 的命令行长度上限；源码必须走 stdin。
  assert.ok(captured.length < 1000, `command too long: ${captured.length}`)
  assert.ok(captured.includes('sys.stdin.read()'))
  assert.ok(capturedStdin.length > 1000, 'python source should be passed via stdin')
})

test('model names are not redacted when the gateway key is a common word like magpie', async () => {
  const out = `${marker}${JSON.stringify({ok:true,revision:'r',configured:[{model:'magpie/group/trae-deepseekv4.1flash'}],available:[],defaultModel:'magpie/group/trae-deepseekv4.1flash',globalDefault:'magpie/group/trae-deepseekv4.1flash',providerExists:true,catalogOk:true,catalogError:'',baseUrl:'http://127.0.0.1:23425/v1'})}`
  const result = await readRemoteModels({ id: 'one' }, { gatewayUrl: 'http://127.0.0.1:23425', gatewayKey: 'magpie' }, async () => ({ ok: true, code: 0, err: '', out }))
  assert.equal(result.ok, true)
  assert.equal(result.configured[0].model, 'magpie/group/trae-deepseekv4.1flash')
  assert.equal(result.defaultModel, 'magpie/group/trae-deepseekv4.1flash')
  assert.equal(result.globalDefault, 'magpie/group/trae-deepseekv4.1flash')
  assert.equal(JSON.stringify(result).includes('[REDACTED]'), false)
})

test('readRemoteModels contains gateway credentials outside shell text', async () => {
  let captured = ''
  const secret = "k'; touch /tmp/qoder-model-command-injection #"
  const result = await readRemoteModels({ id: 'one' }, { gatewayUrl: 'http://127.0.0.1:1234', gatewayKey: secret }, async (_srv, command) => {
    captured = command
    return { ok: true, code: 0, err: '', out: `${marker}{"ok":false,"error":"offline","code":"catalog"}` }
  })
  assert.equal(result.ok, false)
  assert.equal(captured.includes(secret), false)
  assert.equal(captured.includes('http://127.0.0.1:1234'), false)
  assert.equal(captured.includes('python3'), true)
})

test('initializeRemoteModels runs the generated command against a temporary HOME and authenticated loopback catalog', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'qoder-models-home-'))
  const markerFile = join(home, 'injected')
  const key = `k'; touch '${markerFile.replace(/\\/g, '/')}' #`
  const catalog = await startCatalog({ key })
  t.after(async () => { await closeServer(catalog.server); rmSync(home, { recursive: true, force: true }) })
  const result = await initializeRemoteModels({ id: 'server-one' }, { gatewayUrl: catalog.url, gatewayKey: key }, localRunner(home))
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(catalog.requests.length, 1)
  assert.equal(catalog.requests[0].url, '/v1/models')
  assert.equal(catalog.requests[0].authorization, `Bearer ${key}`)
  assert.equal(existsSync(markerFile), false)
  const settingsPath = join(home, '.qoder-cn', 'settings.json')
  const saved = JSON.parse(readFileSync(settingsPath, 'utf8'))
  assert.equal(saved.providers.magpie.apiKey, key)
  assert.equal(saved.providers.magpie.models[0].model, 'alpha')
  assert.deepEqual(saved.providers.magpie.models[0].capabilities, {
    thinking: { modes: ['enabled'], requiresBudgetForEnabled: false, supportedEffortLevels: [], supportsEffort: false },
    tools: true, vision: false,
  })
  assert.equal('apiKey' in result, false)
  assert.equal(JSON.stringify(result).includes(key), false)
})

test('applyRemoteModels preserves server-local state, adds catalog model, and reports stale revision safely', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'qoder-models-home-'))
  const catalog = await startCatalog({ body: { data: [
    { id: 'alpha', name: 'Alpha', contextWindow: 8192, capabilities: { thinking: true } },
    { id: 'beta', name: 'Beta', contextWindow: 16384, capabilities: { toolCall: true } },
  ] } })
  t.after(async () => { await closeServer(catalog.server); rmSync(home, { recursive: true, force: true }) })
  const init = await initializeRemoteModels({ id: 'server-two' }, { gatewayUrl: catalog.url, gatewayKey: 'shell-safe-token' }, localRunner(home))
  assert.equal(init.ok, true, JSON.stringify(init))
  const before = JSON.parse(readFileSync(join(home, '.qoder-cn', 'settings.json'), 'utf8'))
  before.providers.other = { baseUrl: 'http://other.invalid', apiKey: 'other-secret' }
  before.model = { name: 'magpie/alpha', preferences: { 'magpie/alpha': { temperature: 0.3 }, 'other/x': { topP: 0.8 } } }
  before.providers.magpie.models = [{ ...before.providers.magpie.models[0], capabilities: { custom: 'retained' } }]
  const fs = await import('node:fs/promises')
  await fs.writeFile(join(home, '.qoder-cn', 'settings.json'), JSON.stringify(before))
  const current = await readRemoteModels({ id: 'server-two' }, { gatewayUrl: catalog.url, gatewayKey: 'shell-safe-token' }, localRunner(home))
  const applied = await applyRemoteModels({ id: 'server-two' }, {
    selectedIds: ['alpha', 'beta'], defaultModel: 'alpha', expectedRevision: current.revision, allowEmpty: false,
  }, { gatewayUrl: catalog.url, gatewayKey: 'shell-safe-token' }, localRunner(home))
  assert.equal(applied.ok, true, JSON.stringify(applied))
  assert.deepEqual(applied.added, ['beta'])
  const saved = JSON.parse(readFileSync(join(home, '.qoder-cn', 'settings.json'), 'utf8'))
  assert.deepEqual(saved.providers.magpie.models[0].capabilities, { custom: 'retained' })
  assert.equal(saved.providers.magpie.models[1].contextWindow, 16384)
  assert.deepEqual(saved.providers.other, { baseUrl: 'http://other.invalid', apiKey: 'other-secret' })
  assert.deepEqual(saved.model.preferences, { 'magpie/alpha': { temperature: 0.3 }, 'other/x': { topP: 0.8 } })
  assert.equal(JSON.stringify(applied).includes('shell-safe-token'), false)
  assert.equal(JSON.stringify(applied).includes('other-secret'), false)
  const bytes = readFileSync(join(home, '.qoder-cn', 'settings.json'))
  const stale = await applyRemoteModels({ id: 'server-two' }, {
    selectedIds: ['alpha'], defaultModel: 'alpha', expectedRevision: current.revision, allowEmpty: false,
  }, {}, localRunner(home))
  assert.equal(stale.ok, false)
  assert.equal(stale.code, 'revision_conflict')
  assert.deepEqual(readFileSync(join(home, '.qoder-cn', 'settings.json')), bytes)
})

test('删除全局 magpie 默认必须显式确认，且通过真实命令透传确认与错误', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'qoder-global-default-'))
  const catalog = await startCatalog({ body: { data: [{ id: 'alpha' }, { id: 'beta' }] } })
  t.after(async () => { await closeServer(catalog.server); rmSync(home, { recursive: true, force: true }) })
  const runner = localRunner(home)
  const connection = { gatewayUrl: catalog.url, gatewayKey: 'shell-safe-token' }
  const initialized = await initializeRemoteModels({ id: 'one' }, connection, runner)
  assert.equal(initialized.ok, true, JSON.stringify(initialized))
  const settingsPath = join(home, '.qoder-cn', 'settings.json')
  const settings = JSON.parse(readFileSync(settingsPath, 'utf8'))
  settings.model.name = 'magpie/beta'
  const fs = await import('node:fs/promises')
  await fs.writeFile(settingsPath, JSON.stringify(settings))
  const current = await readRemoteModels({ id: 'one' }, connection, runner)
  assert.equal(current.ok, true, JSON.stringify(current))
  const before = readFileSync(settingsPath)
  const job = { selectedIds: ['alpha'], defaultModel: 'alpha', expectedRevision: current.revision, allowEmpty: false }
  for (const extra of [{}, { allowGlobalDefaultChange: false }]) {
    const refused = await applyRemoteModels({ id: 'one' }, { ...job, ...extra }, connection, runner)
    assert.equal(refused.ok, false, JSON.stringify(refused))
    assert.equal(refused.code, 'global_default_confirmation')
    assert.match(refused.error, /确认.*全局默认.*替代/)
    assert.deepEqual(readFileSync(settingsPath), before)
  }
  for (const value of ['true', 1, null]) {
    const invalid = await applyRemoteModels({ id: 'one' }, { ...job, allowGlobalDefaultChange: value }, connection, runner)
    assert.equal(invalid.ok, false, JSON.stringify(invalid))
    assert.equal(invalid.code, 'invalid_request')
    assert.deepEqual(readFileSync(settingsPath), before)
  }
  const applied = await applyRemoteModels({ id: 'one' }, { ...job, allowGlobalDefaultChange: true }, connection, runner)
  assert.equal(applied.ok, true, JSON.stringify(applied))
  assert.equal(applied.globalDefault, 'magpie/alpha')
  assert.equal(applied.defaultModel, 'alpha')
  assert.deepEqual(readFileSync(applied.backup), before)
  const cleared = await applyRemoteModels({ id: 'one' }, {
    selectedIds: [], defaultModel: '', expectedRevision: applied.revision, allowEmpty: true,
  }, connection, runner)
  assert.equal(cleared.ok, true, JSON.stringify(cleared))
  assert.equal(cleared.globalDefault, '')
})

test('同一个执行器根据服务器隔离 HOME、网关和模型选择', async (t) => {
  const homes = { one: mkdtempSync(join(tmpdir(), 'qoder-server-one-')), two: mkdtempSync(join(tmpdir(), 'qoder-server-two-')) }
  const first = await startCatalog({ key: 'server-one-key', body: { data: [{ id: 'one-model' }] } })
  const second = await startCatalog({ key: 'server-two-key', body: { data: [{ id: 'two-model' }] } })
  t.after(async () => {
    await closeServer(first.server); await closeServer(second.server)
    Object.values(homes).forEach(home => rmSync(home, { recursive: true, force: true }))
  })
  const runner = (srv, ...args) => localRunner(homes[srv.id])(srv, ...args)
  const one = await initializeRemoteModels({ id: 'one' }, { gatewayUrl: first.url, gatewayKey: 'server-one-key' }, runner)
  const two = await initializeRemoteModels({ id: 'two' }, { gatewayUrl: second.url, gatewayKey: 'server-two-key' }, runner)
  assert.equal(one.ok, true); assert.equal(two.ok, true)
  assert.deepEqual(one.configured.map(x => x.model), ['one-model'])
  assert.deepEqual(two.configured.map(x => x.model), ['two-model'])
  const bytes = readFileSync(join(homes.two, '.qoder-cn', 'settings.json'))
  const cleared = await applyRemoteModels({ id: 'one' }, { selectedIds: [], defaultModel: '', expectedRevision: one.revision, allowEmpty: true }, {}, runner)
  assert.equal(cleared.ok, true)
  assert.deepEqual(cleared.configured, [])
  assert.deepEqual(readFileSync(join(homes.two, '.qoder-cn', 'settings.json')), bytes)
})

test('malformed marker output and runner failure return a uniform error without leaking stderr', async () => {
  const malformed = await readRemoteModels({}, { gatewayUrl: 'http://127.0.0.1', gatewayKey: 'secret' }, async () => ({
    ok: true, code: 0, out: `${marker}{bad`, err: 'private token secret',
  }))
  assert.equal(malformed.ok, false)
  assert.equal(typeof malformed.error, 'string')
  assert.equal(JSON.stringify(malformed).includes('secret'), false)
  const failed = await applyRemoteModels({}, {}, {}, async () => ({ ok: false, code: 255, out: '', err: 'private token secret' }))
  assert.equal(failed.ok, false)
  assert.equal(typeof failed.error, 'string')
  assert.equal(JSON.stringify(failed).includes('secret'), false)
})
