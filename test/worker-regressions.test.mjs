import test from "node:test"
import assert from "node:assert/strict"
import * as fs from "node:fs"
import { join, dirname } from "node:path"
import { homedir, tmpdir } from "node:os"
import vm from "node:vm"
import { createHash } from "node:crypto"
import { spawnSync } from "node:child_process"
import { createModelJobs } from "../lib/model-jobs.mjs"

// Worker regressions use the real index.mjs callback with temporary options,
// fake secrets, fake SSH, and fake bridge lifecycle functions.
async function harness(initialOptions = {}, initialSecrets = { one: { password: "old-secret" }, two: { password: "two-secret" } }, ledger) {
  const root = fs.mkdtempSync(join(tmpdir(), "qoder-worker-regression-"))
  const cfg = join(root, "magpie")
  fs.mkdirSync(cfg); fs.mkdirSync(join(root, "page"))
  const options = {
    servers: [{ id: "one", host: "fixture-one", user: "fixture" }],
    modelQueue: [], testQueue: [], deployQueue: [],
    tunnel: { enabled: false },
    ...initialOptions,
  }
  const pluginFile = join(cfg, "plugins.json")
  const savePluginOptions = next => {
    fs.writeFileSync(pluginFile, JSON.stringify({ plugins: [{ spec: "qoder-ssh@3.2.6", options: next }] }))
  }
  savePluginOptions(options)
  if (ledger !== undefined) fs.writeFileSync(join(cfg, "qoder-ssh-tests.json"), typeof ledger === "string" ? ledger : JSON.stringify(ledger))
  let secrets = structuredClone(initialSecrets)
  const calls = [], intervals = [], handlers = {}
  let activeBridgeId = null
  const context = vm.createContext({
    ...fs, join, dirname, homedir, createHash, fileURLToPath: () => join(root, "index.mjs"), Buffer, structuredClone,
    process: { env: { XDG_CONFIG_HOME: root }, cwd: () => root, once(event, fn) { handlers[event] = fn }, exit() {} }, console,
    createModelJobs,
    readRemoteModels: async srv => { calls.push(["readModels", srv.password]); return { ok: true, revision: "1", configured: [], available: [], catalogOk: true, providerExists: true } },
    applyRemoteModels: async () => ({ ok: true, revision: "2", configured: [], available: [], catalogOk: true, providerExists: true }),
    initializeRemoteModels: async () => ({ ok: true, configured: [] }),
    readSecrets: () => { calls.push(["readSecrets"]); return structuredClone(secrets) },
    secretPresence: (_client, ids) => Object.fromEntries(ids.map(id => [id, !!secrets[id]?.password])),
    setSecret: (_client, id, password) => { calls.push(["setSecret", id]); if (password) secrets[id] = { password }; else delete secrets[id] },
    removeSecret: (_client, id) => { calls.push(["removeSecret", id]); delete secrets[id] },
    probeServer: async srv => { calls.push(["probe", srv.password]); return { ok: true, hostname: "fixture" } },
    runRemote: async (...args) => { calls.push(["runRemote", ...args]); return { ok: true, out: "", err: "", ms: 1 } },
    startBridge: async (...args) => { calls.push(["startBridge", ...args]); activeBridgeId = args[0]; return { running: true, remotePort: args[2]?.remotePort, localPort: args[2]?.localPort } },
    stopBridge: id => { calls.push(["stopBridge", id]); if (activeBridgeId === id) activeBridgeId = null },
    bridgeState: id => activeBridgeId === id ? { running: true, remotePort: 23426, localPort: 3425 } : { running: false },
    stopAllBridges: () => { calls.push(["stopAllBridges"]); activeBridgeId = null },
    setInterval: callback => { intervals.push(callback); return 1 }, clearInterval() {},
  })
  const source = fs.readFileSync(new URL("../index.mjs", import.meta.url), "utf8")
    .replace(/^import .*$/gm, "").replaceAll("import.meta.url", '"fixture"').replace("export const QoderSsh", "const QoderSsh")
  vm.runInContext(source, context)
  await vm.runInContext("QoderSsh({ client: { directory: " + JSON.stringify(cfg) + " } })", context)
  return {
    root, cfg, calls, context, handlers,
    receipts: () => JSON.parse(fs.readFileSync(join(cfg, "qoder-ssh-tests.json"), "utf8")),
    tick: () => intervals[0](),
    options: () => JSON.parse(fs.readFileSync(pluginFile, "utf8")).plugins[0].options,
    setOptions: patch => { const current = JSON.parse(fs.readFileSync(pluginFile, "utf8")); current.plugins[0].options = { ...current.plugins[0].options, ...patch }; fs.writeFileSync(pluginFile, JSON.stringify(current)) },
    state: () => { const text = fs.readFileSync(join(root, "page", "snapshot.js"), "utf8"); return JSON.parse(text.slice(text.indexOf("=") + 1).trim().replace(/;$/, "")) },
    cleanup: () => { handlers.exit?.(); fs.rmSync(root, { recursive: true, force: true }) },
  }
}

const server = (id, host = `fixture-${id}`) => ({ id, host, user: "fixture" })

test("testQueue skips completed head and correlates each completion to its request timestamp", async () => {
  const h = await harness({ servers: [server("one")], testQueue: [{ id: "one", at: 1001 }, { id: "one", at: 1002 }] })
  try {
    await h.tick()
    await h.tick()
    assert.equal(h.calls.filter(x => x[0] === "runRemote").length, 4, "two queued tests should each make the two deep-check SSH calls")
    assert.equal(h.state().testResults.one.requestAt, 1002)
  } finally { h.cleanup() }
})

test("pendingSecret is persisted before the worker reads credentials for this tick", async () => {
  const h = await harness({ servers: [server("one")], pendingSecret: { id: "one", password: "new-secret" } })
  try {
    await h.tick()
    const setIndex = h.calls.findIndex(x => x[0] === "setSecret")
    const readIndex = h.calls.findIndex(x => x[0] === "readSecrets")
    assert.ok(setIndex >= 0 && readIndex > setIndex, "credential write must precede the credential snapshot")
    assert.deepEqual(h.calls.find(x => x[0] === "probe"), ["probe", "new-secret"])
  } finally { h.cleanup() }
})

test("multiple pending passwords are persisted before probing and stay idempotent", async () => {
  const h = await harness({ servers: [server("one"), server("two")], pendingSecrets: [{ id: "one", password: "alpha", at: 1 }, { id: "two", password: "beta", at: 2 }] }, {})
  try {
    await h.tick()
    assert.deepEqual(h.calls.filter(x => x[0] === "probe").map(x => x[1]), ["alpha", "beta"])
    assert.deepEqual(h.state().hasSecret, { one: true, two: true })
    await h.tick()
    assert.equal(h.calls.filter(x => x[0] === "setSecret").length, 2)
    h.setOptions({ pendingSecrets: [{ id: "one", password: "changed", at: 3 }, { id: "two", password: "beta", at: 2 }] })
    await h.tick()
    h.setOptions({ pendingSecrets: [{ id: "one", password: "alpha", at: 4 }, { id: "two", password: "beta", at: 2 }] })
    await h.tick()
    assert.equal(h.calls.filter(x => x[0] === "setSecret" && x[1] === "one").length, 3)
    assert.equal(h.calls.filter(x => x[0] === "probe").at(-2)[1], "alpha")
  } finally { h.cleanup() }
})

test("multiple removed servers clear every password but preserve a re-added server", async () => {
  const h = await harness({ servers: [], removeSecrets: ["one", "two"] })
  try {
    await h.tick(); await h.tick()
    assert.deepEqual(h.calls.filter(x => x[0] === "removeSecret").map(x => x[1]), ["one", "two"])
    h.setOptions({ servers: [server("one")], pendingSecrets: [{ id: "one", password: "readded" }] })
    await h.tick()
    assert.equal(h.state().hasSecret.one, true)
    assert.equal(h.calls.filter(x => x[0] === "removeSecret" && x[1] === "one").length, 1)
  } finally { h.cleanup() }
})

test("a failed password write is retried without dropping later pending passwords", async () => {
  const h = await harness({ servers: [server("one"), server("two")], pendingSecrets: [{ id: "one", password: "alpha" }, { id: "two", password: "beta" }] }, {})
  try {
    const original = h.context.setSecret
    let fail = true
    h.context.setSecret = (...args) => { if (args[1] === "two" && fail) throw new Error("fixture password storage failure"); return original(...args) }
    await h.tick()
    assert.equal(h.calls.filter(x => x[0] === "probe").length, 0)
    fail = false
    await h.tick()
    assert.deepEqual(h.calls.filter(x => x[0] === "setSecret").map(x => x[1]), ["one", "two"])
    assert.deepEqual(h.state().hasSecret, { one: true, two: true })
  } finally { h.cleanup() }
})

test("tunnel selection change stops the old bridge and calls startBridge with its declared three-argument contract", async () => {
  const h = await harness({ servers: [server("one"), server("two")], tunnel: { enabled: true, serverId: "one", remotePort: 25001, localPort: 35001 } })
  try {
    await h.tick()
    const start = h.calls.find(x => x[0] === "startBridge")
    assert.equal(start[1], "one")
    assert.equal(start[2].id, "one")
    assert.equal(start[3].remotePort, 25001)
    h.setOptions({ tunnel: { enabled: true, serverId: "two", remotePort: 25002, localPort: 35002 } })
    await h.tick()
    assert.ok(h.calls.some(x => x[0] === "stopAllBridges"), "changing selected server must retire the previously selected bridge")
    const starts = h.calls.filter(x => x[0] === "startBridge")
    assert.equal(starts.at(-1)[1], "two")
    assert.equal(starts.at(-1)[3].remotePort, 25002)
  } finally { h.cleanup() }
})

test("bridge readiness wait does not block subsequent jobs or a disable request", async () => {
  const h = await harness({ tunnel: { enabled: true, serverId: "one" } })
  let finishStartup
  h.context.startBridge = () => new Promise(resolve => { finishStartup = resolve })
  try {
    const firstTick = h.tick()
    const firstFinished = await Promise.race([firstTick.then(() => true), new Promise(resolve => setTimeout(() => resolve(false), 100))])
    if (!firstFinished) { finishStartup({ running: true }); await firstTick }
    assert.equal(firstFinished, true, "waiting for bridge readiness must not monopolize the worker")
    assert.equal(h.state().tunnel.starting, true)
    h.setOptions({ testQueue: [{ id: "one", at: 8101 }] })
    await h.tick()
    assert.equal(h.state().testResults.one.requestAt, 8101)
    h.setOptions({ tunnel: { enabled: false } })
    await h.tick()
    assert.equal(h.state().tunnel, null)
    finishStartup({ running: true })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(h.state().tunnel, null, "a late completion from a stopped attempt must not restore stale state")
  } finally { h.cleanup() }
})

test("deployment does not pipe installer output through tail and thereby mask installer exit status", async () => {
  const h = await harness()
  try {
    const commands = []
    h.context.runRemote = async (_srv, command) => {
      commands.push(command)
      if (command.includes("echo OS:")) return { ok: true, out: "OS:linux CURL:/usr/bin/curl WGET:NONE PY:NONE HOME:/fixture", err: "" }
      if (command.includes("static.qoder.com.cn")) return { ok: false, out: "installer failed", err: "exit 7" }
      return { ok: true, out: "", err: "" }
    }
    const result = await vm.runInContext("deployQoderCli({host:'fixture',user:'fixture'},'http://gateway','fixture-key',()=>{})", h.context)
    assert.equal(result.ok, false)
    assert.equal(commands.length, 2, "failed install must stop before remote settings initialization")
    assert.doesNotMatch(commands[1], /\|\s*tail\b/, "the shell pipeline currently hides a failed installer status")
  } finally { h.cleanup() }
})

function stubDeployment(h, onInstall = () => {}) {
  const calls = []
  h.context.runRemote = async (_srv, cmd) => {
    calls.push(cmd)
    if (cmd.includes("echo OS:")) return { ok: true, out: "OS:linux CURL:/bin/curl WGET:NONE PY:/bin/python3", err: "" }
    if (cmd.includes("static.qoder.com.cn")) await onInstall()
    return { ok: true, out: "fixture-version", err: "" }
  }
  return calls
}

test("deployment receipts precede remote work, survive restart, and consume every queued server", async () => {
  const options = { servers: [server("one"), server("two")], deployQueue: [{ id: "one", at: 2001 }, { id: "two", at: 2001 }] }
  const h = await harness(options)
  let restarted
  try {
    const commands = stubDeployment(h, () => {
      assert.ok(h.receipts().seenDeploys.length > 0, "durable receipt must exist before installation")
      assert.equal(h.state().deploying.requestAt, 2001)
    })
    await h.tick(); await h.tick(); await h.tick()
    assert.equal(commands.filter(cmd => cmd.includes("static.qoder.com.cn")).length, 2)
    assert.equal(h.state().deployResults.one.ok, true)
    assert.equal(h.state().deployResults.two.requestAt, 2001)
    restarted = await harness(options, undefined, h.receipts())
    const replay = stubDeployment(restarted)
    await restarted.tick()
    assert.equal(replay.length, 0, "completed deployment must not replay in a fresh worker")
    assert.equal(restarted.state().deployResults.two.ok, true)
  } finally { restarted?.cleanup(); h.cleanup() }
})

test("missing servers produce correlated receipts without starving subsequent requests", async () => {
  const h = await harness({ testQueue: [{ id: "gone", at: 11 }, { id: "one", at: 12 }], deployQueue: [{ id: "gone", at: 21 }] })
  try {
    await h.tick()
    assert.equal(h.state().testResults.gone.requestAt, 11)
    assert.equal(h.state().testResults.gone.ok, false)
    assert.equal(h.state().deployResults.gone.requestAt, 21)
    await h.tick()
    assert.equal(h.state().testResults.one.requestAt, 12)
  } finally { h.cleanup() }
})

test("corrupt durable receipts block queued writes and publish a visible error", async () => {
  const h = await harness({ deployQueue: [{ id: "one", at: 31 }] }, undefined, "broken JSON")
  try {
    const commands = stubDeployment(h)
    await h.tick()
    assert.equal(commands.length, 0)
    assert.ok(h.state().taskStateError)
  } finally { h.cleanup() }
})

test("failed receipt persistence prevents SSH and permits retry after the filesystem recovers", async () => {
  const h = await harness({ deployQueue: [{ id: "one", at: 41 }] })
  try {
    const commands = stubDeployment(h), originalWrite = h.context.writeFileSync
    h.context.writeFileSync = (file, ...args) => {
      if (String(file).includes("qoder-ssh-tests.json")) throw new Error("fixture storage unavailable")
      return originalWrite(file, ...args)
    }
    await h.tick()
    assert.equal(commands.length, 0)
    h.context.writeFileSync = originalWrite
    await h.tick()
    assert.equal(commands.filter(cmd => cmd.includes("static.qoder.com.cn")).length, 1)
  } finally { h.cleanup() }
})

test("legacy numeric receipts remain consumed, and same-time jobs on separate servers remain distinct", async () => {
  const h = await harness({ servers: [server("one"), server("two")], testQueue: [{ id: "one", at: 51 }, { id: "one", at: 52 }, { id: "two", at: 52 }] }, undefined, { tests: {}, seenTests: [51], seenDeploys: [] })
  try {
    await h.tick(); await h.tick(); await h.tick()
    assert.equal(h.calls.filter(x => x[0] === "runRemote").length, 4)
    assert.equal(h.state().testResults.one.requestAt, 52)
    assert.equal(h.state().testResults.two.requestAt, 52)
  } finally { h.cleanup() }
})

test("credential A to B to A updates again; pending model work also uses the new credential", async () => {
  const h = await harness({ pendingSecret: { id: "one", password: "A" } })
  try {
    for (const password of ["A", "B", "A"]) {
      h.setOptions({ pendingSecret: { id: "one", password }, testQueue: [{ id: "one", at: Date.now() + h.calls.length }] })
      await h.tick()
    }
    assert.equal(h.calls.filter(x => x[0] === "setSecret").length, 3)
    assert.equal(h.calls.filter(x => x[0] === "runRemote").at(-1)[1].password, "A")
    // A new worker exercises the model priority path with initial pendingSecret.
    const fresh = await harness({ pendingSecret: { id: "one", password: "new" }, modelQueue: [{ id: "one", requestId: "new", at: Date.now(), action: "read" }] })
    try {
      await fresh.tick()
      assert.equal(fresh.calls[0][0], "setSecret")
      assert.deepEqual(fresh.calls.find(x => x[0] === "readModels"), ["readModels", "new"])
      assert.doesNotMatch(JSON.stringify(fresh.state()), /old-secret|two-secret|password/)
    } finally { fresh.cleanup() }
  } finally { h.cleanup() }
})

test("bridge startup errors retain the requested server and both ports", async () => {
  for (const servers of [[server("one")], []]) {
    const h = await harness({ servers, tunnel: { enabled: true, serverId: "one", remotePort: 25003, localPort: 35003 } }, {})
    try {
      await h.tick()
      const result = h.state().tunnel
      assert.equal(result.id, "one")
      assert.equal(result.remotePort, 25003)
      assert.equal(result.localPort, 35003)
      assert.equal(result.running, false)
      assert.ok(result.error)
      assert.equal(h.calls.filter(x => x[0] === "startBridge").length, 0)
    } finally { h.cleanup() }
  }
})

test("bridge asynchronous startup errors remain correlated to the requested ports", async () => {
  for (const reject of [false, true]) {
    const h = await harness({ tunnel: { enabled: true, serverId: "one", remotePort: 25004, localPort: 35004 } })
    h.context.startBridge = async () => { if (reject) throw new Error("fixture startup failure"); return { running: false, error: "fixture missing Python" } }
    try {
      await h.tick()
      await new Promise(resolve => setImmediate(resolve))
      const result = h.state().tunnel
      assert.equal(result.remotePort, 25004)
      assert.equal(result.localPort, 35004)
      assert.equal(result.id, "one")
      assert.equal(result.running, false)
      assert.match(result.error, /fixture/)
    } finally { h.cleanup() }
  }
})

test("removed server and process shutdown stop bridges; unchanged configuration is idempotent", async () => {
  const h = await harness({ tunnel: { enabled: true, serverId: "one" } })
  try {
    await h.tick(); await h.tick()
    assert.equal(h.calls.filter(x => x[0] === "startBridge").length, 1)
    h.setOptions({ tunnel: { enabled: true, serverId: "one", localPort: 4567 } })
    await h.tick()
    assert.equal(h.calls.filter(x => x[0] === "startBridge").length, 2)
    h.setOptions({ servers: [] })
    const before = h.calls.length
    await h.tick()
    assert.ok(h.calls.slice(before).some(x => x[0] === "stopAllBridges"))
    h.handlers.exit()
    assert.equal(h.calls.at(-1)[0], "stopAllBridges")
  } finally { h.cleanup() }
})

test("receipts beyond the former 50-item limit remain consumed after restart", async () => {
  const ledger = { tests: {}, seenTests: Array.from({ length: 50 }, (_, i) => i + 1), seenDeploys: [] }
  const options = { testQueue: [{ id: "one", at: 1 }, { id: "one", at: 51 }] }
  const h = await harness(options, undefined, ledger)
  let restarted
  try {
    await h.tick()
    assert.equal(h.receipts().seenTests.length, 51)
    restarted = await harness(options, undefined, h.receipts())
    await restarted.tick()
    assert.equal(restarted.calls.filter(x => x[0] === "runRemote").length, 0)
  } finally { restarted?.cleanup(); h.cleanup() }
})

test("interrupted deployment becomes an explicit unconfirmed result instead of a replay", async () => {
  const ledger = { tests: {}, deploys: { one: { id: "one", requestAt: 71, at: 1, status: "running", ok: null } }, seenTests: [], seenDeploys: ['["one",71,""]'] }
  const h = await harness({ deployQueue: [{ id: "one", at: 71 }] }, undefined, ledger)
  try {
    const commands = stubDeployment(h)
    await h.tick()
    assert.equal(commands.length, 0)
    assert.equal(h.state().deployResults.one.ok, false)
    assert.equal(h.state().deployResults.one.status, "error")
    assert.equal(h.state().deployResults.one.steps[0].step, "interrupted")
  } finally { h.cleanup() }
})

const bash = process.env.QODER_TEST_BASH || (process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : "bash")
for (const mode of ["download", "installer", "version", "success"]) {
  test(`generated deployment commands preserve real shell status: ${mode}`, async () => {
    const h = await harness()
    try {
      let initialized = 0
      h.context.initializeRemoteModels = async () => { initialized++; return { ok: true, configured: [] } }
      h.context.runRemote = async (_srv, command) => {
        if (command.includes("echo OS:")) return { ok: true, out: "OS:linux CURL:/bin/curl WGET:NONE PY:/bin/python3", err: "" }
        const prelude = `curl() { printf '%s\\n' 'exit ${mode === "installer" ? 17 : 0}'; return ${mode === "download" ? 7 : 0}; }\nqoderclicn() { ${mode === "version" ? "return 23" : "echo fixture-version; return 0"}; }\nqodercn() { return 24; }\n`
        const r = spawnSync(bash, ["-c", prelude + command], { encoding: "utf8", env: { ...process.env, HOME: h.root }, timeout: 10000 })
        assert.ifError(r.error)
        return { ok: r.status === 0, code: r.status, out: r.stdout || "", err: r.stderr || "" }
      }
      const result = await vm.runInContext("deployQoderCli({host:'fixture'},'http://fixture','fake',()=>{})", h.context)
      assert.equal(result.ok, mode === "success")
      assert.equal(initialized, mode === "download" || mode === "installer" ? 0 : 1)
      assert.equal(result.steps.at(-1).step, mode === "download" || mode === "installer" ? "install" : "verify")
    } finally { h.cleanup() }
  })
}
