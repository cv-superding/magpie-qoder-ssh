import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const managerPath = new URL('../page/model-manager.js', import.meta.url)
const appPath = new URL('../page/app.js', import.meta.url)
const plain = (value) => JSON.parse(JSON.stringify(value))
function loadManager() {
  const context = vm.createContext({ window: {}, Date, Set, Map, Promise })
  if (fs.existsSync(managerPath)) vm.runInContext(fs.readFileSync(managerPath, 'utf8'), context)
  assert.equal(typeof context.window.QoderModelManager?.createController, 'function', '应提供可运行的模型管理 controller')
  return context.window.QoderModelManager
}
function fixture(overrides = {}) {
  return { ok: true, revision: 'rev-1', configured: [{ model: 'alpha', displayName: 'Alpha' }, { model: 'legacy', displayName: '旧模型' }], available: [{ model: 'alpha', displayName: 'Alpha' }, { model: 'beta', displayName: 'Beta' }, { model: 'gamma', displayName: 'Gamma' }], defaultModel: 'alpha', globalDefault: 'magpie/alpha', providerExists: true, catalogOk: true, baseUrl: 'http://localhost/v1', ...overrides }
}
function harness(options = {}) {
  let time = 1000, serial = 0
  const writes = []
  const c = loadManager().createController({ now: () => time, requestId: () => 'r' + ++serial, timeoutMs: 90, optionsAvailable: () => true, saveOptions: async (patch) => { writes.push(plain(patch)) }, ...options })
  async function ready(id = 'one', result = fixture()) {
    await c.open(id)
    const pending = c.state(id).pending
    c.receive({ [id]: { ...result, requestId: pending.requestId, action: 'read', at: time, status: result.ok ? 'ready' : 'error' } })
  }
  return { c, writes, ready, advance: (n) => { time += n; c.tick() } }
}

test('搜索与筛选后的批量勾选仅改变当前结果，跨过滤保留选中', async () => {
  const { c, ready } = harness(); await ready()
  c.setSearch('one', 'beta'); c.bulk('one', true)
  c.setSearch('one', 'Gamma'); c.bulk('one', true)
  assert.deepEqual(plain(c.state('one').selectedIds), ['alpha', 'legacy', 'beta', 'gamma'])
  c.setFilter('one', 'added'); assert.deepEqual(plain(c.visible('one').map(x => x.model)), ['gamma'])
  c.bulk('one', false); c.setSearch('one', ''); c.setFilter('one', 'removed')
  c.select('one', 'legacy', false)
  assert.deepEqual(plain(c.visible('one').map(x => x.model)), ['legacy'])
})

test('删除默认模型后阻断应用且不自动选择替代', async () => {
  const { c, ready, writes } = harness(); await ready()
  c.select('one', 'alpha', false)
  assert.equal(c.state('one').defaultModel, '')
  assert.match(c.guard('one'), /默认/)
  assert.equal(await c.apply('one'), false); assert.equal(writes.length, 1)
  c.setDefault('one', 'legacy'); assert.match(c.guard('one'), /全局默认/)
  c.confirmGlobalDefault('one', true); assert.equal(c.guard('one'), '')
})

test('删除不同于provider默认的全局默认时显示差异并要求显式确认', async () => {
  const { c, ready, writes } = harness()
  await ready('one', fixture({ globalDefault: 'magpie/legacy' }))
  c.select('one', 'legacy', false)
  assert.equal(c.diff('one').previousGlobalDefault, 'magpie/legacy')
  assert.equal(c.diff('one').globalDefault, 'magpie/alpha')
  assert.match(c.guard('one'), /全局默认/)
  assert.equal(await c.apply('one'), false)
  c.confirmGlobalDefault('one', true)
  assert.equal(c.guard('one'), '')
  assert.equal(await c.apply('one'), true)
  assert.equal(writes[1].modelQueue[0].allowGlobalDefaultChange, true)
})

test('清空需要显式确认，取消清空恢复此前草稿', async () => {
  const { c, ready, writes } = harness(); await ready()
  c.select('one', 'beta', true); c.clear('one')
  assert.match(c.guard('one'), /确认/); assert.equal(await c.apply('one'), false)
  c.cancelClear('one'); assert.deepEqual(plain(c.state('one').selectedIds), ['alpha', 'legacy', 'beta'])
  c.clear('one'); c.confirmEmpty('one', true); assert.equal(await c.apply('one'), true)
  assert.deepEqual(writes[1].modelQueue[0].selectedIds, [])
  assert.equal(writes[1].modelQueue[0].allowEmpty, true)
})

test('模型请求仅写modelQueue且重复提交不会产生第二个请求', async () => {
  const { c, ready, writes } = harness(); await ready()
  c.select('one', 'beta', true); await c.apply('one'); await c.apply('one'); await c.read('one', true)
  assert.equal(writes.length, 2)
  assert.deepEqual(Object.keys(writes[1]), ['modelQueue'])
  assert.deepEqual(writes[1].modelQueue[0], { id: 'one', requestId: 'r2', action: 'apply', at: 1000, selectedIds: ['alpha', 'legacy', 'beta'], defaultModel: 'alpha', expectedRevision: 'rev-1', allowEmpty: false })
})

test('read失败解锁并保留已知配置，重试发出全新read', async () => {
  const { c, ready, writes } = harness(); await ready()
  await c.read('one'); c.receive({ one: { ok: false, error: '无法读取', requestId: 'r2', action: 'read', status: 'error' } })
  assert.equal(c.state('one').pending, null); assert.match(c.state('one').error, /无法读取/)
  assert.equal(c.state('one').result.configured.length, 2)
  await c.read('one'); assert.equal(writes[2].modelQueue[0].requestId, 'r3')
})

test('超时解锁且迟到结果不再被识别成成功，apply超时仅可先重读', async () => {
  const { c, ready, advance, writes } = harness(); await ready()
  c.select('one', 'beta', true); await c.apply('one'); advance(91)
  assert.equal(c.state('one').pending, null); assert.match(c.state('one').error, /超时/)
  c.receive({ one: { ...fixture({ revision: 'late' }), requestId: 'r2', action: 'apply', status: 'ready' } })
  assert.equal(c.state('one').result.revision, 'rev-1'); assert.match(c.guard('one'), /重新读取/)
  assert.equal(await c.apply('one'), false)
  await c.read('one', true); assert.equal(writes[2].modelQueue[0].action, 'read')
})

test('只接收exact serverId/requestId/action匹配结果', async () => {
  const { c } = harness(); await c.open('one')
  c.receive({ other: { ...fixture(), requestId: 'r1', action: 'read', status: 'ready' }, one: { ...fixture(), requestId: 'old', action: 'read', status: 'ready' } })
  assert.equal(c.state('one').result, null)
  c.receive({ one: { ...fixture(), requestId: 'r1', action: 'apply', status: 'ready' } })
  assert.equal(c.state('one').result, null)
  c.receive({ one: { ...fixture(), requestId: 'r1', action: 'read', status: 'ready' } })
  assert.equal(c.state('one').result.revision, 'rev-1')
})

test('apply成功更新revision和基线草稿并保留搜索/过滤', async () => {
  const { c, ready } = harness(); await ready()
  c.select('one', 'beta', true); c.setSearch('one', 'be'); c.setFilter('one', 'added'); await c.apply('one')
  c.receive({ one: { ...fixture({ revision: 'rev-2', configured: [{ model: 'alpha' }, { model: 'legacy' }, { model: 'beta' }], backup: '/home/test/settings.bak' }), requestId: 'r2', action: 'apply', status: 'ready' } })
  assert.equal(c.state('one').result.revision, 'rev-2'); assert.equal(c.diff('one').dirty, false)
  assert.equal(c.state('one').search, 'be'); assert.equal(c.state('one').filter, 'added')
  assert.match(c.state('one').notice, /settings.bak/)
})

test('切换服务器隔离草稿且轮询旧结果不覆盖未应用修改', async () => {
  const { c, ready } = harness(); await ready()
  c.select('one', 'beta', true); c.setSearch('one', 'beta'); await ready('two', fixture({ defaultModel: 'legacy' }))
  c.select('two', 'alpha', false); await c.open('one')
  c.receive({ one: { ...fixture(), requestId: 'r1', action: 'read', status: 'ready' } })
  assert.deepEqual(plain(c.state('one').selectedIds), ['alpha', 'legacy', 'beta'])
  assert.deepEqual(plain(c.state('two').selectedIds), ['legacy'])
  assert.equal(c.state('one').search, 'beta'); assert.equal(c.state('two').search, '')
})

test('脏草稿重新读取需要inline确认且取消不写入', async () => {
  const { c, ready, writes } = harness(); await ready()
  c.select('one', 'beta', true); assert.equal(await c.read('one'), false)
  assert.equal(c.state('one').reloadConfirm, true); assert.equal(writes.length, 1)
  c.cancelRead('one'); assert.equal(c.state('one').reloadConfirm, false)
  assert.equal(c.state('one').selectedIds.includes('beta'), true)
  await c.read('one', true); assert.equal(writes.length, 2)
})

test('options bridge不可用时展示已保存快照且无法提交', async () => {
  const { c, writes } = harness({ optionsAvailable: () => false })
  await c.open('one', { one: { ...fixture(), requestId: 'saved', action: 'read', status: 'ready' } })
  assert.equal(c.state('one').result.configured.length, 2)
  assert.match(c.guard('one'), /只读/); assert.equal(await c.read('one'), false)
  assert.equal(await c.apply('one'), false); assert.equal(writes.length, 0)
})

test('apply失败保留草稿且重试不会自动重复apply', async () => {
  const { c, ready, writes } = harness(); await ready(); c.select('one', 'beta', true); await c.apply('one')
  c.receive({ one: { ok: false, error: 'revision冲突', requestId: 'r2', action: 'apply', status: 'error' } })
  assert.equal(c.state('one').selectedIds.includes('beta'), true); assert.equal(c.state('one').pending, null)
  assert.match(c.guard('one'), /重新读取/); assert.equal(await c.apply('one'), false)
  assert.equal(writes.length, 2)
})

test('缺provider或目录失败保留configured但阻断apply，只有确认目录才标缺失', async () => {
  for (const overrides of [{ providerExists: false }, { catalogOk: false, catalogError: '网关不可用' }]) {
    const { c, ready } = harness(); await ready('one', fixture(overrides)); c.select('one', 'beta', true)
    assert.notEqual(c.guard('one'), ''); assert.equal(c.visible('one').find(x => x.model === 'legacy').missing, overrides.catalogOk !== false)
    assert.equal(c.state('one').selectedIds.includes('legacy'), true)
  }
})

test('目录读取失败或缺少catalogOk时模型状态未确认，不推断配置模型缺失', async () => {
  for (const catalogOk of [false, undefined]) {
    const { c, ready } = harness(); await ready('one', fixture({ ok: false, catalogOk, available: [], catalogError: 'fixture catalog unavailable' }))
    assert.deepEqual(plain(c.all('one').map(x => ({ model: x.model, missing: x.missing, catalogUnknown: x.catalogUnknown }))), [
      { model: 'alpha', missing: false, catalogUnknown: true },
      { model: 'legacy', missing: false, catalogUnknown: true },
    ])
    assert.deepEqual(plain(c.state('one').selectedIds), ['alpha', 'legacy'])
    assert.notEqual(c.guard('one'), '')
  }
})
test('仅远端配置读取成功时提示目录待恢复而非完整读取成功', async () => {
  const { c, ready } = harness(); await ready('one', fixture({ catalogOk: false, available: [], catalogError: 'fixture catalog unavailable' }))
  assert.equal(c.state('one').notice, '已读取远端配置；网关目录待恢复')
  assert.doesNotMatch(c.state('one').notice, /配置与网关目录/)
})

test('目录恢复后仅真实未返回的模型变为missing，已返回模型清除未知状态', async () => {
  const { c, ready } = harness(); await ready('one', fixture({ ok: false, catalogOk: false, available: [] }))
  await c.read('one', true)
  c.receive({ one: { ...fixture(), requestId: 'r2', action: 'read', status: 'ready' } })
  assert.deepEqual(plain(c.all('one').map(x => ({ model: x.model, missing: x.missing, catalogUnknown: x.catalogUnknown }))), [
    { model: 'alpha', missing: false, catalogUnknown: false },
    { model: 'legacy', missing: true, catalogUnknown: false },
    { model: 'beta', missing: false, catalogUnknown: false },
    { model: 'gamma', missing: false, catalogUnknown: false },
  ])
})

test('部署激活时禁apply，部署结束恢复', async () => {
  const { c, ready } = harness(); await ready(); c.select('one', 'beta', true)
  c.setDeployment(true); assert.match(c.guard('one'), /部署/); assert.equal(await c.apply('one'), false)
  c.setDeployment(false); assert.equal(c.guard('one'), '')
})

test('超过截止时间即使尚未tick也不接受迟到快照', async () => {
  let time = 0
  const { c } = harness({ now: () => time })
  await c.open('one'); time = 100
  c.receive({ one: { ...fixture(), requestId: 'r1', action: 'read', status: 'ready' } })
  assert.equal(c.state('one').result, null)
  assert.equal(c.state('one').pending, null)
  assert.match(c.state('one').error, /超时/)
})

test('持久任务状态损坏时立即解锁待处理请求并阻断后续读取和应用', async () => {
  let error = ''
  const { c, writes } = harness({ requestError: () => error })
  await c.open('one'); error = '模型任务持久状态损坏'; c.tick()
  assert.equal(c.state('one').pending, null)
  assert.match(c.state('one').error, /持久状态损坏/)
  assert.match(c.guard('one'), /持久状态损坏/)
  assert.equal(await c.read('one', true), false); assert.equal(await c.apply('one'), false)
  assert.equal(writes.length, 1)
  error = ''; await c.read('one', true); assert.equal(writes.length, 2)
})

test('提交bridge失败后解锁并展示错误', async () => {
  const { c } = harness({ saveOptions: async () => { throw new Error('bridge写失败') } })
  assert.equal(await c.open('one'), false); assert.equal(c.state('one').pending, null)
  assert.match(c.state('one').error, /bridge写失败/)
})

class Node {
  constructor(tag = 'div', ownerDocument = null) { this.tagName = tag.toUpperCase(); this.ownerDocument = ownerDocument; this.children = []; this.dataset = {}; this.style = {}; this.listeners = {}; this.attributes = {}; this.value = ''; this._text = ''; this.scrollTop = 0; this.disabled = false; this.hidden = false }
  set textContent(value) { for (const child of this.children) child.remove(); this._text = String(value) }
  get textContent() { return this._text + this.children.map(n => n.textContent).join('') }
  appendChild(child) { child.parentNode = this; child.ownerDocument = this.ownerDocument; this.children.push(child); return child }
  remove() {
    if (!this.parentNode) return
    if (this.contains(this.ownerDocument?.activeElement)) this.ownerDocument.activeElement = null
    this.parentNode.children = this.parentNode.children.filter(n => n !== this); this.parentNode = null
  }
  contains(node) { return node === this || this.children.some(child => child.contains(node)) }
  addEventListener(name, handler) { this.listeners[name] = handler }
  setAttribute(name, value) { this.attributes[name] = value }
  focus(options) { this.ownerDocument.activeElement = this; this.ownerDocument.focusEvents.push({ node: this, options: plain(options || {}) }) }
  scrollIntoView(options) { this.ownerDocument.scrollEvents.push({ node: this, options: plain(options || {}) }) }
  setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end }
}
function appHarness(api = { get: async () => ({}), set: async () => {} }, { reducedMotion = false } = {}) {
  const root = new Node('body'), head = new Node('head')
  const nodes = new Map(['srv-list', 'model-manager'].map(id => { const n = new Node(); n.id = id; root.appendChild(n); return [id, n] }))
  const document = { body: root, head, createElement: tag => new Node(tag, document), getElementById: id => nodes.get(id) || walk(root).find(n => n.id === id) || null, activeElement: null, focusEvents: [], scrollEvents: [] }
  for (const node of [...walk(root), head]) node.ownerDocument = document
  let clock = 20000
  const context = vm.createContext({ window: { QoderModelManager: loadManager(), matchMedia: query => ({ matches: query === '(prefers-reduced-motion: reduce)' && reducedMotion }) }, document, magpie: { options: api }, console, Date: class extends Date { static now() { return clock++ } }, setTimeout: fn => { queueMicrotask(fn); return 1 }, clearTimeout: () => {}, setInterval: () => {} })
  const source = fs.readFileSync(appPath, 'utf8').split('\nmain().catch(')[0]
  vm.runInContext(source, context)
  return { context, document, head, root, run: code => vm.runInContext(code, context) }
}
function walk(root) { return [root, ...root.children.flatMap(walk)] }
async function readyApp(api, result = fixture()) {
  const app = appHarness(api)
  const snap = { at: 1, servers: [{ id: 'one', name: '测试服务器' }], status: {}, hasSecret: {}, gateway: {}, modelStates: {} }
  app.context.window.__QODER_SSH_SNAPSHOT__ = snap
  await app.run('refresh()'); await app.run('openModels(snapshot().servers[0])')
  const pending = app.run("modelManager.state('one').pending")
  snap.modelStates.one = { ...result, requestId: pending.requestId, action: 'read', status: 'ready' }
  await app.run('refresh()')
  return { ...app, snap }
}

test('snapshot持久任务错误在首次打开时明显展示并禁read/apply而非等待超时', async () => {
  let writes = 0
  const { run, context, document } = appHarness({ get: async () => ({}), set: async () => { writes++ } })
  context.window.__QODER_SSH_SNAPSHOT__ = { at: 1, servers: [{ id: 'one' }], status: {}, hasSecret: {}, gateway: {}, modelTaskError: '模型任务状态文件损坏，请恢复', modelStates: { one: { ...fixture(), requestId: 'saved', action: 'read', status: 'ready' } } }
  await run('refresh()'); await run('openModels(snapshot().servers[0])')
  const panel = document.getElementById('model-manager')
  assert.match(panel.textContent, /模型任务状态文件损坏/)
  assert.equal(writes, 0); assert.equal(run("modelManager.state('one').pending"), null)
  for (const text of ['重新读取', '应用到此服务器']) {
    const button = walk(panel).find(n => n.tagName === 'BUTTON' && n.textContent === text)
    assert.equal(button.disabled, true)
    await button.listeners.click()
  }
  assert.equal(writes, 0)
})

test('options中删除最后一台服务器立即关闭模型面板且旧按钮不能继续写入', async () => {
  let stored = { servers: [{ id: 'one', name: '测试服务器' }] }, writes = 0
  const { run, root, document } = await readyApp({ get: async () => plain(stored), set: async value => { stored = plain(value); writes++ } })
  run("modelManager.select('one','beta',true)")
  const panel = document.getElementById('model-manager')
  const apply = walk(panel).find(n => n.tagName === 'BUTTON' && n.textContent === '应用到此服务器')
  const read = walk(panel).find(n => n.tagName === 'BUTTON' && n.textContent === '重新读取')
  const manage = walk(root).find(n => n.tagName === 'BUTTON' && n.textContent === '管理模型')
  assert.equal(apply.disabled, false)
  stored.servers = []; await run('refresh()')
  assert.equal(run('modelServer'), null); assert.equal(panel.hidden, true)
  assert.deepEqual(plain(run('readServers({servers:[]},snapshot())')), [])
  await apply.listeners.click(); await read.listeners.click(); await manage.listeners.click()
  assert.equal(writes, 1); assert.equal(panel.hidden, true)
})

test('模型能力仅在有效思考modes或supportsEffort时标为思考', async () => {
  const cases = [
    { model: 'empty', capabilities: { thinking: { modes: [], supportsEffort: false }, toolCall: true } },
    { model: 'blank', capabilities: { thinking: { modes: ['  '], supportsEffort: false } } },
    { model: 'enabled', capabilities: { thinking: { modes: ['enabled'], supportsEffort: false } } },
    { model: 'effort', capabilities: { thinking: { modes: [], supportsEffort: true } } },
  ]
  const { document } = await readyApp(undefined, fixture({ available: cases }))
  const rows = document.getElementById('model-catalog').children
  const metaFor = model => {
    const row = rows.find(n => walk(n).some(child => child.className === 'model-id' && child.textContent === model))
    return walk(row).filter(n => n.className === 'model-meta').map(n => n.textContent).join(' ')
  }
  assert.doesNotMatch(metaFor('empty'), /思考|thinking/); assert.match(metaFor('empty'), /toolCall/)
  assert.doesNotMatch(metaFor('blank'), /思考|thinking/)
  assert.match(metaFor('enabled'), /思考/); assert.match(metaFor('effort'), /思考/)
})

test('saveOptions串行合并连续模型任务并保留无关配置', async () => {
  let stored = { servers: [{ id: 'one' }], tunnel: { enabled: true }, modelQueue: [] }
  const writes = []
  const { run } = appHarness({ get: async () => plain(stored), set: async value => { await Promise.resolve(); stored = plain(value); writes.push(stored) } })
  await run(`Promise.all([saveOptions({modelQueue:[{id:'one',requestId:'a'}]}),saveOptions({modelQueue:[{id:'two',requestId:'b'}]})])`)
  assert.deepEqual(stored.modelQueue.map(x => x.requestId), ['a', 'b'])
  assert.deepEqual(stored.tunnel, { enabled: true }); assert.equal(stored.servers[0].id, 'one'); assert.equal(writes.length, 2)
})

test('options读取失败不会以空对象覆盖配置且失败后写链可恢复', async () => {
  let broken = true, count = 0
  const { run } = appHarness({ get: async () => { if (broken) throw new Error('read failure'); return { deployUrl: 'keep' } }, set: async () => { count++ } })
  await assert.rejects(run("saveOptions({modelQueue:[]})"), /read failure|读取/); assert.equal(count, 0)
  broken = false; await run("saveOptions({modelQueue:[]})"); assert.equal(count, 1)
})

test('snapshot重载完成或超时后清理动态script', async () => {
  const { run, head } = appHarness()
  const loading = run('reloadSnapshot()'); assert.equal(head.children.length, 1)
  head.children[0].onload(); await loading; assert.equal(head.children.length, 0)
  await run('reloadSnapshot()'); assert.equal(head.children.length, 0)
})

test('未获后端确认的部署请求会解锁，不永久阻断模型应用', async () => {
  const { run, root, context } = appHarness()
  context.window.__QODER_SSH_SNAPSHOT__ = { at: 1, servers: [{ id: 'one' }], status: {}, hasSecret: {}, gateway: {}, testResults: { one: { checks: [] } } }
  run('renderServers(snapshot().servers,snapshot())')
  const deploy = walk(root).find(n => n.tagName === 'BUTTON' && n.textContent === '配置 qoderclicn')
  await deploy.listeners.click()
  assert.equal(run("pendingDeploy.has('one')"), false)
  assert.match(root.textContent, /未确认/)
})

test('未检测服务器也有管理模型按钮，最小DOM展示目录和草稿并且poll不重建列表', async () => {
  const { run, root, context, document } = appHarness()
  context.window.__QODER_SSH_SNAPSHOT__ = { at: 1, servers: [{ id: 'one', name: '测试服务器' }], status: {}, hasSecret: {}, gateway: {}, modelStates: {} }
  run('renderServers(snapshot().servers,snapshot())')
  const manage = walk(root).find(n => n.tagName === 'BUTTON' && n.textContent === '管理模型')
  assert.ok(manage, '管理模型入口不依赖检测或安装')
  await manage.listeners.click()
  const state = run("modelManager.state('one')")
  context.window.__QODER_SSH_SNAPSHOT__.modelStates.one = { ...fixture(), requestId: state.pending.requestId, action: 'read', status: 'ready' }
  await run('refresh()')
  assert.match(document.getElementById('model-manager').textContent, /已配置 2/)
  assert.match(document.getElementById('model-manager').textContent, /网关暂未返回/)
  const search = document.getElementById('model-search'); search.value = 'beta'; await search.listeners.input()
  const list = document.getElementById('model-catalog'); list.scrollTop = 72
  await run('refresh()')
  assert.equal(document.getElementById('model-search').value, 'beta')
  assert.equal(document.getElementById('model-catalog'), list); assert.equal(list.scrollTop, 72)
})

test('显式打开管理模型会定位并聚焦面板标题，reduced motion使用即时滚动', async () => {
  for (const reducedMotion of [false, true]) {
    const { run, root, context, document } = appHarness(undefined, { reducedMotion })
    context.window.__QODER_SSH_SNAPSHOT__ = { at: 1, servers: [{ id: 'one', name: '测试服务器' }], status: {}, hasSecret: {}, gateway: {}, modelStates: {} }
    run('renderServers(snapshot().servers,snapshot())')
    await walk(root).find(n => n.tagName === 'BUTTON' && n.textContent === '管理模型').listeners.click()
    const title = walk(document.getElementById('model-manager')).find(n => n.tagName === 'H2')
    assert.equal(title.tabIndex, -1)
    assert.ok(document.activeElement === title, '焦点应位于模型面板标题')
    assert.equal(document.focusEvents.length, 1)
    assert.ok(document.focusEvents[0].node === title)
    assert.deepEqual(document.focusEvents[0].options, { preventScroll: true })
    assert.equal(document.scrollEvents.length, 1)
    assert.ok(document.scrollEvents[0].node === title)
    assert.deepEqual(document.scrollEvents[0].options, { behavior: reducedMotion ? 'instant' : 'smooth', block: 'start' })
  }
})
test('打开后立即定位，bridge异步提交完成时保留用户移到面板外的焦点', async () => {
  let finishSubmission, submitted
  const reachedSubmission = new Promise(resolve => { submitted = resolve })
  const { run, root, context, document } = appHarness({ get: async () => ({}), set: () => new Promise(resolve => { finishSubmission = resolve; submitted() }) })
  context.window.__QODER_SSH_SNAPSHOT__ = { at: 1, servers: [{ id: 'one' }], status: {}, hasSecret: {}, gateway: {}, modelStates: {} }
  const opening = run('openModels(snapshot().servers[0])')
  const title = walk(document.getElementById('model-manager')).find(n => n.tagName === 'H2')
  const initialFocus = document.activeElement
  await reachedSubmission
  const outside = document.createElement('input'); outside.id = 'outside-input'; root.appendChild(outside); outside.focus()
  const focusCount = document.focusEvents.length
  finishSubmission(); await opening
  assert.ok(initialFocus === title, '打开时应立即聚焦标题，无需等待 bridge 完成')
  assert.equal(document.activeElement, outside)
  assert.equal(document.focusEvents.length, focusCount)
  assert.equal(document.scrollEvents.length, 1)
})
test('目录返回和轮询保留标题节点与焦点，不重复定位', async () => {
  const { run, document } = await readyApp()
  const title = walk(document.getElementById('model-manager')).find(n => n.tagName === 'H2')
  assert.ok(document.activeElement === title, '焦点应位于模型面板标题')
  assert.equal(document.focusEvents.length, 1)
  assert.equal(document.scrollEvents.length, 1)
  await run('refresh()'); await run('refresh()')
  assert.equal(walk(document.getElementById('model-manager')).find(n => n.tagName === 'H2'), title)
  assert.ok(document.activeElement === title, '焦点应位于模型面板标题')
  assert.equal(document.focusEvents.length, 1)
  assert.equal(document.scrollEvents.length, 1)
})
test('模型搜索保持输入光标且不滚动，外部输入也不会被模型重绘再次focus', async () => {
  const { run, root, document } = await readyApp()
  const search = document.getElementById('model-search'); search.focus(); search.value = 'alpha'; search.setSelectionRange(2, 4)
  search.listeners.input()
  const currentSearch = document.getElementById('model-search')
  assert.equal(document.activeElement, currentSearch)
  assert.equal(currentSearch.value, 'alpha')
  assert.deepEqual([currentSearch.selectionStart, currentSearch.selectionEnd], [2, 4])
  assert.deepEqual(document.focusEvents.at(-1).options, { preventScroll: true })
  const titleFocuses = document.focusEvents.filter(x => x.node.tagName === 'H2').length
  assert.equal(titleFocuses, 1)
  assert.equal(document.scrollEvents.length, 1)
  const outside = document.createElement('input'); outside.id = 'outside-input'; root.appendChild(outside); outside.focus()
  const focusCount = document.focusEvents.length
  run("modelManager.setFilter('one','selected')")
  assert.equal(document.activeElement, outside)
  assert.equal(document.focusEvents.length, focusCount)
  assert.equal(document.scrollEvents.length, 1)
})
test('显式切换服务器或重新打开面板各定位一次，草稿刷新不触发导航', async () => {
  const { run, context, document } = appHarness()
  context.window.__QODER_SSH_SNAPSHOT__ = { at: 1, servers: [{ id: 'one', name: 'One' }, { id: 'two', name: 'Two' }], status: {}, hasSecret: {}, gateway: {}, modelStates: {} }
  await run('openModels(snapshot().servers[0])')
  await run('openModels(snapshot().servers[1])')
  await run('openModels(snapshot().servers[0])')
  assert.deepEqual(document.scrollEvents.map(x => x.node.textContent), ['模型管理 · One', '模型管理 · Two', '模型管理 · One'])
  assert.equal(document.focusEvents.length, 3)
  assert.match(document.activeElement.textContent, /模型管理 · One/)
  await run('refresh()')
  assert.equal(document.scrollEvents.length, 3)
})
test('目录失败仅顶部显示具体错误，模型列表以中性未知状态代替missing', async () => {
  const { document } = await readyApp(undefined, fixture({ ok: false, catalogOk: false, available: [], catalogError: 'fixture catalog unavailable' }))
  const panel = document.getElementById('model-manager')
  assert.match(panel.textContent, /网关目录读取失败：fixture catalog unavailable/)
  assert.match(panel.textContent, /目录状态未确认/)
  assert.doesNotMatch(panel.textContent, /网关暂未返回/)
  for (const id of ['model-catalog', 'model-selected']) {
    const list = document.getElementById(id)
    assert.equal(list.children.length, 2)
    for (const row of list.children) assert.match(row.textContent, /目录状态未确认/)
    assert.doesNotMatch(list.textContent, /fixture catalog unavailable|读取失败/)
  }
})
