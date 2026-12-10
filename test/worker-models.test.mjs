import test from "node:test"
import assert from "node:assert/strict"
import * as fs from "node:fs"
import { join, dirname } from "node:path"
import { homedir, tmpdir } from "node:os"
import vm from "node:vm"
import { createHash } from "node:crypto"
import { createModelJobs } from "../lib/model-jobs.mjs"

// Exercise the real worker callback without starting timers, SSH, or a plugin host.
async function harness() {
  const root = fs.mkdtempSync(join(tmpdir(), "qoder-worker-"))
  const cfg = join(root, "magpie")
  fs.mkdirSync(cfg); fs.mkdirSync(join(root, "page"))
  fs.writeFileSync(join(cfg, "plugins.json"), JSON.stringify({ plugins: [{ spec: "qoder-ssh@3.1.0", options: { servers: [{ id: "one", host: "fixture", user: "fixture" }], modelQueue: [{ id: "one", requestId: "first", at: Date.now(), action: "read" }], tunnel: { enabled: true, serverId: "one" } } }] }))
  const calls = [], intervals = [], handlers = {}
  const result = { ok: true, revision: "1", configured: [{ model: "alpha" }], available: [{ model: "alpha" }], catalogOk: true, providerExists: true, defaultModel: "alpha" }
  const context = vm.createContext({
    ...fs, join, dirname, homedir, createHash, fileURLToPath: () => join(root, "index.mjs"), Buffer, structuredClone,
    process: { env: { XDG_CONFIG_HOME: root }, cwd: () => root, once(event, fn) { handlers[event] = fn }, exit() {} }, console,
    createModelJobs,
    readRemoteModels: async (srv) => { calls.push(["read", srv.host]); return result },
    applyRemoteModels: async (srv, req) => { calls.push(["apply", srv.host, req.selectedIds]); return result },
    initializeRemoteModels: async () => result,
    readSecrets: () => ({ one: { password: "fixture-secret" } }), secretPresence: () => ({ one: true }), setSecret() {}, removeSecret() {},
    probeServer: async () => { calls.push(["probe"]); return { ok: true } },
    runRemote: async () => { calls.push(["ssh-unexpected"]); return { ok: true, out: "", err: "" } },
    startBridge() { calls.push(["startBridge"]) }, stopBridge() { calls.push(["stopBridge"]) }, bridgeState: () => ({ running: false }), stopAllBridges() {},
    setInterval: callback => { intervals.push(callback); return 1 }, clearInterval() {},
  })
  const source = fs.readFileSync(new URL("../index.mjs", import.meta.url), "utf8").replace(/^import .*$/gm, "").replaceAll("import.meta.url", '"fixture"').replace("export const QoderSsh", "const QoderSsh")
  vm.runInContext(source, context)
  await vm.runInContext("QoderSsh({ client: { directory: " + JSON.stringify(cfg) + " } })", context)
  return { root, cfg, calls, context, tick: () => intervals[0](), state: () => {
    const text = fs.readFileSync(join(root, "page", "snapshot.js"), "utf8")
    return JSON.parse(text.slice(text.indexOf("=") + 1).trim().replace(/;$/, ""))
  }, cleanup: () => { handlers.exit?.(); fs.rmSync(root, { recursive: true, force: true }) } }
}

test("管理模型请求直接走独立任务，不触发检测安装或隧道变更", async () => {
  const h = await harness()
  try {
    await h.tick()
    assert.deepEqual(h.calls, [["read", "fixture"]])
    assert.equal(h.state().modelStates.one.status, "ready")
    assert.equal(h.state().modelStates.one.requestId, "first")
    assert.doesNotMatch(JSON.stringify(h.state()), /fixture-secret/)
  } finally { h.cleanup() }
})

test("模型互斥暂不可用会报告到快照，但不阻断原有服务器与隧道维护", async () => {
  const h = await harness()
  try {
    const { createServer } = await import('node:net')
    const file = join(h.cfg, 'qoder-ssh-models.json')
    // 占住真实锁会用的第一个可绑定候选端口，并像真实锁一样回报自己的身份摘要。
    // 只在第一个哈希端口上抢锁是不够的：Windows 可能保留该段端口（EACCES），
    // 或该端口被别的状态文件占用（此时实现应换下一个端口，而不是判为占用）。
    const identity = createHash('sha256').update(file).digest('hex')
    const portAt = attempt => 40000 + (createHash('sha256').update(file).digest().readUInt16BE(0) + attempt * 6151) % 20000
    let lock, port
    for (let attempt = 0; attempt < 8 && !lock; attempt++) {
      const candidate = createServer(socket => { socket.end(identity + '\n') })
      const failure = await new Promise(resolve => {
        candidate.once('error', resolve)
        candidate.listen({ host: '127.0.0.1', port: portAt(attempt), exclusive: true }, () => resolve(null))
      })
      if (failure) candidate.close(() => {})
      else { lock = candidate; port = portAt(attempt) }
    }
    assert.ok(lock, '测试自身必须能占住一个候选锁端口')
    try {
      await h.tick()
      assert.match(h.state().modelTaskError, /占用|互斥|重试/)
      assert.ok(h.calls.some(call => call[0] === 'probe'))
      assert.ok(h.calls.some(call => call[0] === 'startBridge'))
      assert.ok(!h.calls.some(call => call[0] === 'read'))
    } finally { await new Promise(resolve => lock.close(resolve)) }
    await h.tick()
    assert.equal(h.state().modelTaskError, '')
    assert.equal(h.state().modelStates.one.status, 'ready')
    assert.ok(port > 0)
  } finally { h.cleanup() }
})

test("模型任务使用宿主给出的配置目录，而不是误读另一个HOME的options", async () => {
  const h = await harness()
  try {
    h.context.process.env.XDG_CONFIG_HOME = join(h.root, 'wrong-environment')
    await h.tick()
    assert.deepEqual(h.calls, [["read", "fixture"]])
    assert.equal(h.state().modelStates.one.requestId, 'first')
  } finally { h.cleanup() }
})

test("原安装流程的配置步骤复用安全初始化，初始化失败不会继续报完成", async () => {
  const h = await harness()
  try {
    h.context.runRemote = async (_srv, command) => ({ ok: true, out: command.includes('OS:') ? 'OS:linux CURL:/bin/curl WGET:/bin/wget PY:/bin/python3' : 'installed', err: '' })
    let initCalls = 0
    h.context.initializeRemoteModels = async () => { initCalls++; return { ok: false, error: '网关目录读取失败，原配置未变更' } }
    const failed = await vm.runInContext("deployQoderCli({host:'fixture'},'http://fixture','fake',()=>{})", h.context)
    assert.equal(failed.ok, false)
    assert.equal(failed.steps.at(-1).step, 'settings'); assert.match(failed.steps.at(-1).detail, /原配置未变更/)
    h.context.initializeRemoteModels = async () => { initCalls++; return { ok: true, configured: [{model:'keep'}], changed: false } }
    const succeeded = await vm.runInContext("deployQoderCli({host:'fixture'},'http://fixture','fake',()=>{})", h.context)
    assert.equal(succeeded.ok, true); assert.equal(initCalls, 2)
  } finally { h.cleanup() }
})

test("应用任务严格保留服务器标识与选择，并且旧请求不再读一次", async () => {
  const h = await harness()
  try {
    await h.tick()
    const path = join(h.cfg, "plugins.json"), settings = JSON.parse(fs.readFileSync(path, "utf8"))
    settings.plugins[0].options.modelQueue.push({ id: "one", requestId: "next", action: "apply", at: Date.now(), selectedIds: ["beta"], defaultModel: "beta", expectedRevision: "1" })
    fs.writeFileSync(path, JSON.stringify(settings))
    await h.tick()
    assert.equal(h.calls.length, 2)
    assert.equal(h.calls[1][0], "apply"); assert.deepEqual(Array.from(h.calls[1][2]), ["beta"])
    assert.equal(h.state().modelStates.one.action, "apply")
  } finally { h.cleanup() }
})
