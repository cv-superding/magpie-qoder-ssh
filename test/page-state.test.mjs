import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const plain = value => JSON.parse(JSON.stringify(value))
const appSource = fs.readFileSync(new URL('../page/app.js', import.meta.url), 'utf8').split('\nmain().catch(')[0]
const managerSource = fs.readFileSync(new URL('../page/model-manager.js', import.meta.url), 'utf8')
class Element {
  constructor(tag = 'div') { this.tagName = tag.toUpperCase(); this.children = []; this.dataset = {}; this.style = {}; this.listeners = {}; this.attributes = {}; this.value = ''; this._text = ''; this.scrollTop = 0; this.disabled = false; this.hidden = false }
  set textContent(value) { this._text = String(value); this.children = [] }
  get textContent() { return this._text + this.children.map(n => n.textContent).join('') }
  appendChild(child) { child.parentNode = this; this.children.push(child); return child }
  remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(n => n !== this) }
  addEventListener(name, handler) { this.listeners[name] = handler }
  setAttribute(name, value) { this.attributes[name] = value }
  focus() {}
  setSelectionRange() {}
}
const walk = root => [root, ...root.children.flatMap(walk)]
const servers = [{ id: 'one', name: 'One' }, { id: 'two', name: 'Two' }]
function harness({ options = {}, onWait, api, nodes = [] } = {}) {
  let stored = plain(options), clock = 20000, waitCount = 0, timer = 0
  const writes = [], root = new Element('body'), head = new Element('head')
  const ids = new Map(['srv-list', 'model-manager', ...nodes].map(id => { const n = new Element(); n.id = id; root.appendChild(n); return [id, n] }))
  const document = { body: root, head, createElement: tag => new Element(tag), getElementById: id => ids.get(id) || walk(root).find(n => n.id === id) || null, activeElement: null }
  const snap = { at: 1, servers: plain(servers), status: {}, hasSecret: {}, gateway: {}, modelStates: {} }
  const ctx = vm.createContext({ window: { __QODER_SSH_SNAPSHOT__: snap }, document, console, confirm: () => true,
    magpie: { options: api || { get: async () => plain(stored), set: async value => { stored = plain(value); writes.push(plain(value)) } } },
    Date: class extends Date { static now() { return clock++ } },
    setTimeout: (fn, delay) => { if (delay >= 3000) { clock += delay; onWait?.(++waitCount, { snap, stored, writes }) } queueMicrotask(fn); return ++timer }, clearTimeout: () => {}, setInterval: () => {},
  })
  vm.runInContext(managerSource, ctx); vm.runInContext(appSource, ctx)
  const run = code => vm.runInContext(code, ctx)
  return { ctx, run, root, snap, document, writes, stored: () => stored, waits: () => waitCount, button: text => walk(root).find(n => n.tagName === 'BUTTON' && n.textContent === text) }
}
const result = (overrides = {}) => ({ ok: true, revision: 'rev-1', configured: [{ model: 'alpha' }], available: [{ model: 'alpha' }, { model: 'beta' }], defaultModel: 'alpha', globalDefault: 'magpie/alpha', providerExists: true, catalogOk: true, ...overrides })
function controller(config = {}) {
  const context = vm.createContext({ window: {} }); vm.runInContext(managerSource, context)
  let time = 1000, serial = 0
  const writes = []
  const c = context.window.QoderModelManager.createController({ now: () => time, requestId: () => 'r' + ++serial, timeoutMs: 90, optionsAvailable: () => true, saveOptions: async patch => writes.push(plain(patch)), ...config })
  const ready = async (id = 'one', value = result()) => { await c.open(id); c.receive({ [id]: { ...value, requestId: c.state(id).pending.requestId, action: 'read', status: 'ready' } }) }
  return { c, ready, writes, time: value => { time = value } }
}

test('testQueue/deployQueue/modelQueue consecutive submissions append without replacing pending work', async () => {
  const h = harness({ options: { servers, deployUrl: 'keep', testQueue: [{ id: 'old', at: 1 }], deployQueue: [{ id: 'old', at: 2 }], modelQueue: [{ id: 'old', requestId: 'm0' }] } })
  await h.run(`Promise.all([saveOptions({testQueue:[{id:'one',at:3}]}),saveOptions({testQueue:[{id:'two',at:4}]}),saveOptions({deployQueue:[{id:'one',at:5}]}),saveOptions({deployQueue:[{id:'two',at:6}]}),saveOptions({modelQueue:[{id:'one',requestId:'m1'}]})])`)
  assert.deepEqual(h.stored().testQueue.map(x => x.id), ['old', 'one', 'two'])
  assert.deepEqual(h.stored().deployQueue.map(x => x.id), ['old', 'one', 'two'])
  assert.deepEqual(h.stored().modelQueue.map(x => x.requestId), ['m0', 'm1'])
  assert.equal(h.stored().deployUrl, 'keep')
})
test('task queue identity includes server id and does not duplicate an exact request', async () => {
  const h = harness({ options: { testQueue: [{ id: 'one', at: 1 }] } })
  await h.run(`saveOptions({testQueue:[{id:'one',at:1},{id:'two',at:1}]})`)
  assert.deepEqual(h.stored().testQueue, [{ id: 'one', at: 1 }, { id: 'two', at: 1 }])
})
test('functional option patches derive server mutations inside the serialized read/write', async () => {
  const h = harness({ options: { servers: plain(servers), deployUrl: 'keep' } })
  await h.run(`Promise.all([saveOptions(cur=>({servers:cur.servers.filter(x=>x.id!=='one')})),saveOptions(cur=>({servers:[...cur.servers,{id:'three'}]}))])`)
  assert.deepEqual(h.stored().servers.map(x => x.id), ['two', 'three'])
  assert.equal(h.stored().deployUrl, 'keep')
})
test('failed option read aborts functional mutations and a later save recovers', async () => {
  let fail = true, writes = 0
  const h = harness({ api: { get: async () => { if (fail) throw new Error('fixture get failed'); return { servers } }, set: async () => { writes++ } } })
  await assert.rejects(h.run(`saveOptions(cur=>({servers:[]}))`), /fixture get failed/)
  assert.equal(writes, 0); fail = false
  await h.run(`saveOptions(cur=>({servers:cur.servers}))`); assert.equal(writes, 1)
})
test('initial check ignores a stale receipt even if its completion timestamp is newer', async () => {
  const h = harness({ onWait: (n, { snap, stored }) => { const at = stored.testQueue[0].at; snap.testResults = { one: { id: 'one', requestAt: n < 3 ? at - 10 : at, at: at + n, checks: [] } } } })
  h.run('renderServers(snapshot().servers,snapshot())')
  await h.button('检测').listeners.click()
  assert.equal(h.waits(), 3)
  assert.equal(h.run("testingIds.has('one')"), false)
})
test('recheck correlates requestAt rather than merely accepting a changed at', async () => {
  const h = harness({ onWait: (n, { snap, stored }) => { const at = stored.testQueue[0].at; snap.testResults.one = { id: 'one', requestAt: n < 2 ? at - 10 : at, at: at + n, checks: [] } } })
  h.snap.testResults = { one: { id: 'one', at: 1, checks: [] } }
  h.run('renderServers(snapshot().servers,snapshot())'); await h.button('重检').listeners.click()
  assert.equal(h.waits(), 2)
})
test('legacy check receipts only match at or after the current submission', async () => {
  const h = harness({ onWait: (n, { snap, stored }) => { const at = stored.testQueue[0].at; snap.testResults = { one: { id: 'one', at: n < 2 ? at - 1 : at, checks: [] } } } })
  h.run('renderServers(snapshot().servers,snapshot())'); await h.button('检测').listeners.click()
  assert.equal(h.waits(), 2)
})
test('a detached check button cannot enqueue the same server twice while pending', async () => {
  const h = harness({ onWait: (_n, { snap, stored }) => { snap.testResults = { one: { id: 'one', requestAt: stored.testQueue.at(-1).at, checks: [] } } } })
  h.run('renderServers(snapshot().servers,snapshot())'); const button = h.button('检测')
  await Promise.all([button.listeners.click(), button.listeners.click()])
  assert.equal(h.writes.length, 1)
})
test('a rejected check submission unlocks and leaves visible failure feedback', async () => {
  const h = harness({ api: { get: async () => ({}), set: async () => { throw new Error('fixture write failed') } } })
  h.run('renderServers(snapshot().servers,snapshot())'); await h.button('检测').listeners.click()
  assert.equal(h.run("testingIds.has('one')"), false)
  assert.match(h.root.textContent, /fixture write failed/)
})
test('fast deployment completion is recognized without observing a deploying snapshot', async () => {
  const h = harness({ onWait: (_n, { snap, stored }) => { snap.deployResults = { one: { id: 'one', requestAt: stored.deployQueue[0].at, ok: true, steps: [] } } } })
  h.snap.testResults = { one: { checks: [] } }; h.run('renderServers(snapshot().servers,snapshot())')
  await h.button('配置 qoderclicn').listeners.click()
  assert.equal(h.waits(), 1); assert.doesNotMatch(h.root.textContent, /未确认部署/)
  assert.equal(h.run("pendingDeploy.has('one')"), false)
})
test('a stale deployment progress does not acknowledge a different request', async () => {
  const h = harness({ onWait: (_n, { snap, stored }) => { snap.deploying = { id: 'one', requestAt: stored.deployQueue[0].at - 1, at: stored.deployQueue[0].at + 10, index: 1, total: 4 } } })
  h.snap.testResults = { one: { checks: [] } }; h.run('renderServers(snapshot().servers,snapshot())')
  await h.button('配置 qoderclicn').listeners.click()
  assert.equal(h.waits(), 10)
  assert.match(h.root.textContent, /未确认部署/)
})
test('deployment completion failures are displayed rather than hidden as successful acknowledgement', async () => {
  const h = harness({ onWait: (_n, { snap, stored }) => { snap.deployResult = { id: 'one', requestAt: stored.deployQueue[0].at, ok: false, steps: [{ step: 'auth', ok: false, detail: 'fixture auth failed' }] } } })
  h.snap.testResults = { one: { checks: [] } }; h.run('renderServers(snapshot().servers,snapshot())')
  await h.button('配置 qoderclicn').listeners.click()
  assert.equal(h.waits(), 1); assert.match(h.root.textContent, /fixture auth failed/)
})
test('polling retains an unsaved tunnel server selection', () => {
  const h = harness({ nodes: ['tun-srv', 'tun-toggle', 'tun-state', 'tun-info', 'tun-rport', 'tun-lport'] })
  h.run(`renderTunnel(null,{tunnel:{serverId:'one'}},snapshot().servers)`)
  const select = h.document.getElementById('tun-srv'); select.value = 'two'; select.dataset.touched = '1'
  h.run(`renderTunnel(null,{tunnel:{serverId:'one'}},snapshot().servers)`)
  assert.equal(select.value, 'two')
})
test('polling retains an unsaved log line count while the input is still being edited', async () => {
  const h = harness({ options: { logLines: 30 }, nodes: ['log-lines'] })
  await h.run('main()')
  const input = h.document.getElementById('log-lines'); input.value = '120'
  input.listeners.input?.(); await h.run('refresh()')
  assert.equal(input.value, '120')
})
test('empty corrupt option queue members do not crash subsequent valid submissions', async () => {
  const h = harness({ options: { modelQueue: [null, 4, { id: 'old', requestId: 'm0' }] } })
  await h.run(`saveOptions({modelQueue:[{id:'one',requestId:'m1'}]})`)
  assert.equal(h.stored().modelQueue.at(-1).requestId, 'm1')
})
test('model drafts survive rapid server switches while an unrelated read is pending', async () => {
  const { c, ready } = controller(); await ready()
  c.select('one', 'beta', true); c.setSearch('one', 'beta'); c.setDefault('one', 'beta')
  await c.open('two'); await c.open('one')
  c.receive({ two: { ...result(), requestId: 'r2', action: 'read', status: 'ready' } })
  assert.deepEqual(plain(c.state('one').selectedIds), ['alpha', 'beta'])
  assert.equal(c.state('one').defaultModel, 'beta'); assert.equal(c.state('one').search, 'beta')
})
test('a model request still waiting for bridge submission must keep its local lock', async () => {
  let resolve
  const h = controller({ saveOptions: () => new Promise(r => { resolve = r }) })
  const opening = h.c.open('one'); h.time(1200); h.c.tick()
  assert.notEqual(h.c.state('one').pending, null)
  resolve(); await opening
  h.time(1291); h.c.tick(); assert.equal(h.c.state('one').pending, null)
})
test('malformed matching success does not discard the existing model draft', async () => {
  const { c, ready } = controller(); await ready(); c.select('one', 'beta', true); await c.apply('one')
  c.receive({ one: { ok: true, requestId: 'r2', action: 'apply', status: 'ready', revision: 'r2', configured: null } })
  assert.deepEqual(plain(c.state('one').selectedIds), ['alpha', 'beta'])
  assert.equal(c.state('one').result.revision, 'rev-1'); assert.match(c.state('one').error, /快照|格式|结果/)
})
test('bad cached scalar fields do not crash model diff or block other server state', async () => {
  const { c } = controller({ optionsAvailable: () => false })
  await c.open('one', { one: { ...result({ globalDefault: { bad: true }, defaultModel: 3 }), status: 'ready' } })
  assert.doesNotThrow(() => c.diff('one')); assert.equal(c.state('one').defaultModel, '')
})

test('running test receipts are not mistaken for completed checks', async () => {
  const h = harness({ onWait: (n, { snap, stored }) => { snap.testResults = { one: { id: 'one', requestAt: stored.testQueue[0].at, status: n < 3 ? 'running' : 'ready', ok: n < 3 ? null : true, checks: [] } } } })
  h.run('renderServers(snapshot().servers,snapshot())'); await h.button('检测').listeners.click()
  assert.equal(h.waits(), 3)
})
test('task persistence failure blocks new checks and deployments without entering a wait', async () => {
  const h = harness(); h.snap.taskStateError = 'fixture task persistence failed'
  h.run('renderServers(snapshot().servers,snapshot())'); await h.button('检测').listeners.click()
  h.snap.testResults = { one: { checks: [] } }; h.run('renderServers(snapshot().servers,snapshot())'); await h.button('配置 qoderclicn').listeners.click()
  assert.equal(h.writes.length, 0); assert.equal(h.waits(), 0); assert.match(h.root.textContent, /fixture task persistence failed/)
})
test('a task persistence failure ends an existing wait and restores the check lock', async () => {
  const h = harness({ onWait: (_n, { snap }) => { snap.taskStateError = 'fixture durable write failed' } })
  h.run('renderServers(snapshot().servers,snapshot())'); await h.button('检测').listeners.click()
  assert.equal(h.waits(), 1); assert.equal(h.run("testingIds.has('one')"), false); assert.match(h.root.textContent, /fixture durable write failed/)
})
test('queue merging retains every unprocessed entry rather than truncating long queues', async () => {
  const queued = Array.from({ length: 240 }, (_, at) => ({ id: 'one', at: at + 1 }))
  const h = harness({ options: { deployQueue: queued } }); await h.run(`saveOptions({deployQueue:[{id:'two',at:1000}]})`)
  assert.equal(h.stored().deployQueue.length, 241); assert.deepEqual(h.stored().deployQueue.slice(0, 240), queued)
})
test('consecutive server additions retain both synthetic password updates until backend consumption', async () => {
  const h = harness({ options: { servers: [] }, nodes: ['add-srv', 'new-name', 'new-host', 'new-port', 'new-user', 'new-pass', 'add-state'] })
  await h.run('main()')
  const add = async name => { h.document.getElementById('new-host').value = name + '.invalid'; h.document.getElementById('new-user').value = 'fixture'; h.document.getElementById('new-pass').value = 'fixture-' + name; await h.document.getElementById('add-srv').listeners.click() }
  await add('first'); await add('second')
  assert.equal(h.stored().servers.length, 2)
  assert.deepEqual(h.stored().pendingSecrets.map(x => x.password), ['fixture-first', 'fixture-second'])
  assert.deepEqual(h.stored().pendingSecrets.map(x => x.id), h.stored().servers.map(x => x.id))
  assert.equal(h.stored().pendingSecret, null)
})
test('consecutive removals keep every deletion and purge pending passwords for those servers', async () => {
  const h = harness({ options: { servers, pendingSecrets: [{ id: 'one', password: 'fixture-one', at: 1 }, { id: 'two', password: 'fixture-two', at: 2 }] } })
  await h.run('refresh()'); const buttons = walk(h.root).filter(n => n.tagName === 'BUTTON' && n.textContent === '删除')
  await Promise.all(buttons.map(n => n.listeners.click()))
  assert.deepEqual(h.stored().servers, []); assert.deepEqual(h.stored().removeSecrets, ['one', 'two']); assert.deepEqual(h.stored().pendingSecrets, [])
  assert.equal(h.stored().removeSecret, null)
})
test('legacy secret slots migrate and an update replaces only that server password without history', async () => {
  const h = harness({ options: { servers, pendingSecret: { id: 'one', password: 'fixture-old' }, removeSecret: 'one' } })
  await h.run(`saveOptions({pendingSecret:{id:'two',password:'fixture-two',at:1}})`)
  await h.run(`saveOptions({pendingSecret:{id:'two',password:'fixture-latest',at:2}})`)
  assert.deepEqual(h.stored().pendingSecrets, [{ id: 'two', password: 'fixture-latest', at: 2 }])
  assert.deepEqual(h.stored().removeSecrets, ['one']); assert.equal(h.stored().pendingSecret, null); assert.equal(h.stored().removeSecret, null)
})
test('adding a server cancels an obsolete credential removal for the same id', async () => {
  const h = harness({ options: { servers: [], removeSecrets: ['one', 'two'] } })
  await h.run(`saveOptions(cur=>({servers:[...cur.servers,{id:'one'}],pendingSecret:{id:'one',password:'fixture-readded',at:1}}))`)
  assert.deepEqual(h.stored().removeSecrets, ['two']); assert.equal(h.stored().pendingSecrets[0].id, 'one')
})
test('running receipts keep the check button busy without showing a failed test or allowing deployment', () => {
  const h = harness({ nodes: ['test-result'] })
  h.snap.testResults = { one: { id: 'one', status: 'running', ok: null, checks: [] } }
  h.run('renderServers(snapshot().servers,snapshot());renderTestResult(snapshot().testResult)')
  assert.ok(h.button('检查中…')); assert.equal(h.button('检查中…').disabled, true)
  assert.equal(h.button('配置 qoderclicn'), undefined); assert.equal(h.document.getElementById('test-result').textContent, '')
})
test('polling displays a deployment failure after earlier progress acknowledgement', async () => {
  const h = harness({ onWait: (_n, { snap, stored }) => { snap.deploying = { id: 'one', requestAt: stored.deployQueue[0].at, index: 1, total: 4 } } })
  h.snap.testResults = { one: { checks: [] } }; h.run('renderServers(snapshot().servers,snapshot())')
  await h.button('配置 qoderclicn').listeners.click()
  h.snap.deploying = null; h.snap.deployResults = { one: { id: 'one', requestAt: h.stored().deployQueue[0].at, status: 'error', ok: false, steps: [{ ok: false, detail: 'fixture delayed failure' }] } }
  await h.run('refresh()'); assert.match(h.root.textContent, /fixture delayed failure/)
})
test('a bridge starting snapshot is shown as connecting rather than stopped', () => {
  const h = harness({ nodes: ['tun-srv', 'tun-toggle', 'tun-state', 'tun-info'] })
  h.run(`renderTunnel({id:'one',running:false,starting:true},{tunnel:{enabled:true,serverId:'one'}},snapshot().servers)`)
  assert.match(h.document.getElementById('tun-state').textContent, /连接中|重连中/)
  assert.doesNotMatch(h.document.getElementById('tun-state').textContent, /已停止/)
})
test('stopping a tunnel waits past stale running snapshots and accepts a null stopped snapshot', async () => {
  const h = harness({ options: { servers, tunnel: { enabled: true, serverId: 'one', remotePort: 23425, localPort: 3426 } }, nodes: ['tun-srv', 'tun-toggle', 'tun-state', 'tun-info', 'tun-rport', 'tun-lport'], onWait: (n, { snap }) => { if (n >= 2) snap.tunnel = null } })
  h.snap.tunnel = { id: 'one', running: true, remotePort: 23425, localPort: 3426 }
  await h.run('main()'); await h.document.getElementById('tun-toggle').listeners.click()
  assert.equal(h.waits(), 2); assert.equal(h.stored().tunnel.enabled, false)
})
test('starting a tunnel ignores stale target and port snapshots then accepts the requested starting target', async () => {
  const h = harness({ options: { servers, tunnel: { enabled: false, serverId: 'one', remotePort: 23425, localPort: 3426 } }, nodes: ['tun-srv', 'tun-toggle', 'tun-state', 'tun-info', 'tun-rport', 'tun-lport'], onWait: (n, { snap, stored }) => { snap.tunnel = n < 3 ? { id: 'one', running: true, remotePort: 23425, localPort: 3426 } : { id: stored.tunnel.serverId, starting: true, running: false, remotePort: stored.tunnel.remotePort, localPort: stored.tunnel.localPort } } })
  await h.run('main()'); const select = h.document.getElementById('tun-srv'); select.value = 'two'; select.listeners.change()
  h.document.getElementById('tun-lport').value = '6000'; h.document.getElementById('tun-lport').listeners.input()
  await h.document.getElementById('tun-toggle').listeners.click()
  assert.equal(h.waits(), 3); assert.equal(h.stored().tunnel.serverId, 'two'); assert.equal(h.stored().tunnel.localPort, 6000)
})
test('starting a tunnel accepts a matching error receipt with the requested default ports', async () => {
  const h = harness({ options: { servers, tunnel: { enabled: false, serverId: 'one' } }, nodes: ['tun-srv', 'tun-toggle', 'tun-state', 'tun-info', 'tun-rport', 'tun-lport'], onWait: (_n, { snap }) => { snap.tunnel = { id: 'one', running: false, remotePort: 23425, localPort: 3426, error: 'fixture missing password' } } })
  await h.run('main()'); await h.document.getElementById('tun-toggle').listeners.click()
  assert.equal(h.waits(), 1); assert.match(h.document.getElementById('tun-state').textContent, /fixture missing password/)
})

test('检测卡仅展示当前options中的服务器并采用当前名称，保留历史账本', async () => {
  const ledger = { one: { id: 'one', name: '曾用名称', ok: true, checks: [] }, two: { id: 'two', name: '已删除服务器', ok: false, checks: [] } }
  const h = harness({ options: { servers: [{ id: 'one', name: '当前名称' }], testResults: ledger }, nodes: ['test-result'] })
  h.snap.testResults = plain(ledger)
  await h.run('refresh()')
  const cards = h.document.getElementById('test-result')
  assert.equal(cards.children.length, 1)
  assert.match(cards.textContent, /当前名称 检测结果/)
  assert.doesNotMatch(cards.textContent, /曾用名称|已删除服务器/)
  assert.deepEqual(h.snap.testResults, ledger)
  assert.deepEqual(h.stored().testResults, ledger)
  assert.equal(h.writes.length, 0)
})
test('删除最后一台服务器立即清空检测卡而历史结果仍留存', async () => {
  const h = harness({ options: { servers: [{ id: 'one', name: 'One' }] }, nodes: ['test-result'] })
  h.snap.testResults = { one: { id: 'one', ok: true, checks: [] } }
  await h.run('refresh()')
  assert.equal(h.document.getElementById('test-result').children.length, 1)
  h.stored().servers = []; await h.run('refresh()')
  assert.equal(h.document.getElementById('test-result').children.length, 0)
  assert.equal(h.snap.testResults.one.ok, true)
})
test('按服务器键关联无id的检测结果且空名称回退当前id', async () => {
  const h = harness({ options: { servers: [{ id: 'one', name: '' }] }, nodes: ['test-result'] })
  h.snap.testResults = { one: { name: '旧名称', ok: true, checks: [] } }
  await h.run('refresh()')
  assert.match(h.document.getElementById('test-result').textContent, /one 检测结果/)
  assert.doesNotMatch(h.document.getElementById('test-result').textContent, /旧名称/)
})
test('legacy单条检测结果同样按当前服务器过滤并使用当前名称', async () => {
  const h = harness({ options: { servers: [{ id: 'one', name: '当前名称' }] }, nodes: ['test-result'] })
  h.snap.testResult = { id: 'two', name: '旧服务器', ok: true, checks: [] }
  await h.run('refresh()')
  assert.equal(h.document.getElementById('test-result').children.length, 0)
  h.snap.testResult = { id: 'one', name: '旧名称', ok: true, checks: [] }
  await h.run('refresh()')
  assert.match(h.document.getElementById('test-result').textContent, /当前名称 检测结果/)
  assert.doesNotMatch(h.document.getElementById('test-result').textContent, /旧名称/)
})
