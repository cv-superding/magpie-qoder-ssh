import test from "node:test"
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { spawnSync as runProcess } from "node:child_process"
import * as fs from "node:fs"
import { join, dirname } from "node:path"
import { tmpdir } from "node:os"
import { createHash } from "node:crypto"
import { StringDecoder } from "node:string_decoder"
import vm from "node:vm"

// Real temporary files, fake processes only: no SSH, accounts, config or network.
function harness(module = "bridge", { onSpawn, env = {}, platform = "win32", processCommand = "", procList = [] } = {}) {
  const root = fs.mkdtempSync(join(tmpdir(), "qoder-bridge-test-"))
  fs.writeFileSync(join(root, "gateway_bridge.py"), "# fixture\n")
  const children = [], launches = [], signals = [], syncCalls = []
  const spawn = (command, args, options) => {
    const child = new EventEmitter()
    Object.assign(child, { pid: 950000 + children.length, exitCode: null, killed: false, stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: new EventEmitter() })
    child.stdin.end = () => {}
    child.kill = signal => { child.killed = true; signals.push([child.pid, signal]); return true }
    children.push(child); launches.push({ command, args, options })
    setImmediate(() => {
      child.emit("spawn")
      if (onSpawn) onSpawn(child)
      else child.stdout.emit("data", Buffer.from("  [up] remote ready\n"))
    })
    return child
  }
  const context = vm.createContext({
    ...fs, join, dirname, createHash, StringDecoder, spawn,
    spawnSync: (command, args) => {
      syncCalls.push({ command, args })
      // 进程枚举与单进程命令行查询必须分开回答：前者返回列表，后者返回该 pid 的命令行。
      const list = typeof procList === "function" ? procList(root) : procList
      if (list.length && Array.isArray(args) && args.join(" ").includes("ConvertTo-Json")) {
        return { status: 0, stdout: JSON.stringify(list) }
      }
      return { status: 0, stdout: typeof processCommand === "function" ? processCommand(root) : processCommand }
    },
    tmpdir: () => root, fileURLToPath: () => join(root, `${module}.mjs`),
    process: { platform, env: { ...env }, kill: (pid, signal) => signals.push([pid, signal]) },
    setTimeout, clearTimeout, setInterval, clearInterval, Buffer, console,
  })
  const source = fs.readFileSync(new URL(`../lib/${module}.mjs`, import.meta.url), "utf8")
    .replace(/^import .*$/gm, "").replaceAll("import.meta.url", '"fixture"').replace(/^export /gm, "")
  vm.runInContext(source, context)
  const call = (name, ...args) => { context.__args = args; return vm.runInContext(`${name}(...__args)`, context) }
  return { root, children, launches, signals, syncCalls, call, cleanup() {
    if (module !== "ssh") call(module === "bridge" ? "stopAllBridges" : "stopAllTunnels")
    fs.rmSync(root, { recursive: true, force: true })
  } }
}
const srv = { id: "one", host: "fixture.invalid", port: 2222, user: "fixture", password: "fixture-only" }
const options = { remotePort: 23426, localPort: 3425, startupTimeoutMs: 30 }
const tick = () => new Promise(resolve => setImmediate(resolve))

// Freeze desired results before modifying implementation.
test("bridge waits for actual readiness rather than reporting an unready child running", async () => {
  const h = harness("bridge", { onSpawn() {} })
  try {
    let settled = false
    const pending = h.call("startBridge", "one", srv, options).then(value => { settled = true; return value })
    await tick()
    assert.equal(settled, false)
    assert.equal(h.call("bridgeState", "one").running, false)
    h.children[0].stdout.emit("data", Buffer.from("  [up] remote ready\n"))
    assert.equal((await pending).running, true)
  } finally { h.cleanup() }
})

test("missing Python and missing paramiko return explicit startup failures", async () => {
  for (const reason of ["spawn ENOENT", "No module named 'paramiko'"]) {
    const h = harness("bridge", { onSpawn(child) {
      if (reason.includes("ENOENT")) child.emit("error", new Error(reason))
      else { child.stderr.emit("data", Buffer.from(reason)); child.exitCode = 1; child.emit("exit", 1, null) }
    } })
    try {
      const result = await h.call("startBridge", "one", srv, options)
      await tick()
      assert.equal(result.running, false, reason)
      assert.match(result.error, /ENOENT|paramiko/)
      assert.equal(h.call("bridgeState", "one").running, false)
      assert.equal(fs.readdirSync(h.root).filter(name => name.endsWith(".pid")).length, 0)
    } finally { h.cleanup() }
  }
})

test("bridge startup timeout terminates child and never returns running", async () => {
  const h = harness("bridge", { onSpawn() {} })
  try {
    const result = await h.call("startBridge", "one", srv, { ...options, startupTimeoutMs: 10 })
    assert.equal(result.running, false)
    assert.match(result.error, /timeout|超时/i)
    assert.equal(h.children[0].killed, true)
    assert.equal(fs.readdirSync(h.root).filter(name => name.endsWith(".pid")).length, 0)
  } finally { h.cleanup() }
})

test("bridge Python default is portable and explicit override is retained", async () => {
  for (const env of [{}, { QODER_SSH_PYTHON: "fixture-python" }]) {
    const h = harness("bridge", { env })
    try {
      await h.call("startBridge", "one", srv, options)
      assert.equal(h.launches[0].command, env.QODER_SSH_PYTHON || "python")
      assert.equal(h.launches[0].options.env.QODER_SSH_HOST, srv.host)
      assert.equal(h.launches[0].options.env.QODER_SSH_PASS, "fixture-only")
    } finally { h.cleanup() }
  }
})

test("bridge old exit cannot erase replacement record or its PID file", async () => {
  const h = harness()
  try {
    await h.call("startBridge", "one", srv, options)
    h.call("stopBridge", "one")
    const next = await h.call("startBridge", "one", srv, options)
    h.children[0].exitCode = 0; h.children[0].emit("exit", 0, null)
    assert.equal(h.call("bridgeState", "one").pid, next.pid)
    const pidFiles = fs.readdirSync(h.root).filter(name => name.endsWith(".pid"))
    assert.equal(pidFiles.length, 1)
    // 记录改成带指纹/就绪位的 JSON，宿主重启后据此判断能否接管；旧纯数字格式仍可读。
    assert.equal(JSON.parse(fs.readFileSync(join(h.root, pidFiles[0]), "utf8")).pid, next.pid)
  } finally { h.cleanup() }
})

test("bridge concurrent starts reuse pending startup; stop cancels wait", async () => {
  const h = harness("bridge", { onSpawn() {} })
  try {
    const a = h.call("startBridge", "one", srv, options)
    const b = h.call("startBridge", "one", srv, options)
    await tick()
    h.call("stopBridge", "one")
    const results = await Promise.all([a, b])
    assert.equal(h.children.length, 1)
    assert.ok(results.every(result => result.running === false))
    assert.equal(h.children[0].killed, true)
  } finally { h.cleanup() }
})

test("bridge EOF after readiness clears running and removes owned PID", async () => {
  const h = harness()
  try {
    await h.call("startBridge", "one", srv, options)
    h.children[0].exitCode = 1; h.children[0].emit("exit", 1, null)
    assert.equal(h.call("bridgeState", "one").running, false)
    assert.equal(fs.readdirSync(h.root).filter(name => name.endsWith(".pid")).length, 0)
  } finally { h.cleanup() }
})

test("tunnel stop removes correct PID and askpass files before delayed exit", () => {
  const h = harness("tunnel")
  try {
    h.call("startTunnel", srv, options)
    h.call("stopTunnel", "one")
    assert.equal(fs.readdirSync(h.root).filter(name => name.endsWith(".pid")).length, 0)
    assert.equal(fs.readdirSync(h.root).filter(name => name.startsWith("qoder-tun-")).length, 0)
  } finally { h.cleanup() }
})

test("tunnel spawn error is handled, releases askpass and clears running", async () => {
  const h = harness("tunnel", { onSpawn(child) { child.emit("error", new Error("spawn ssh ENOENT")) } })
  try {
    h.call("startTunnel", srv, options)
    await tick()
    assert.equal(h.call("tunnelState", "one").running, false)
    assert.equal(fs.readdirSync(h.root).filter(name => name.endsWith(".pid") || name.startsWith("qoder-tun-")).length, 0)
  } finally { h.cleanup() }
})

test("tunnel old exit cannot remove replacement record or PID", () => {
  const h = harness("tunnel")
  try {
    h.call("startTunnel", srv, options)
    h.call("stopTunnel", "one")
    const next = h.call("startTunnel", srv, options)
    h.children[0].exitCode = 0; h.children[0].emit("exit", 0, null)
    assert.equal(h.call("tunnelState", "one").pid, next.pid)
    assert.equal(fs.readdirSync(h.root).filter(name => name.endsWith(".pid")).length, 1)
  } finally { h.cleanup() }
})

for (const [label, makeCommand, shouldKill] of [
  ["unrelated Python", () => '"C:/Python/python.exe" unrelated.py', false],
  ["path suffix lookalike", root => `"C:/Python/python.exe" "${join(root, "gateway_bridge.py")}.other"`, false],
  ["script path embedded inside code", root => `"C:/Python/python.exe" -c "print('${join(root, "gateway_bridge.py")}')"`, false],
  ["matching interpreter and exact script", root => `"C:/Python/python.exe" "${join(root, "gateway_bridge.py")}"`, true],
]) {
  test(`bridge stale PID ownership: ${label}`, async () => {
    const h = harness("bridge", { processCommand: makeCommand })
    try {
      const hash = createHash("sha256").update(`${options.remotePort}:${srv.host}`).digest("hex").slice(0, 16)
      fs.writeFileSync(join(h.root, `qoder-ssh-bridge-${hash}.pid`), "880000")
      const result = await h.call("startBridge", "one", srv, options)
      assert.equal(result.running, true)
      assert.equal(h.children.length, 1)
      assert.equal(h.syncCalls.some(call => call.command === "taskkill"), shouldKill)
    } finally { h.cleanup() }
  })
}

test("bridge same-id configuration switch terminates old child and late exit preserves new", async () => {
  const h = harness()
  try {
    await h.call("startBridge", "one", srv, options)
    const next = await h.call("startBridge", "one", { ...srv, host: "changed.fixture.invalid" }, { ...options, localPort: 3426 })
    assert.equal(h.children.length, 2)
    assert.equal(h.children[0].killed, true)
    h.children[0].emit("exit", 0, null)
    assert.equal(h.call("bridgeState", "one").pid, next.pid)
    assert.equal(h.launches[1].options.env.QODER_SSH_HOST, "changed.fixture.invalid")
  } finally { h.cleanup() }
})

test("bridge protocol disconnect clears ready, reconnect reuses child and restores ready", async () => {
  const h = harness()
  try {
    await h.call("startBridge", "one", srv, options)
    h.children[0].stdout.emit("data", Buffer.from("  [bridge-state] disconnected\n"))
    assert.equal(h.call("bridgeState", "one").running, false)
    assert.equal(h.call("bridgeState", "one").starting, true)
    const state = await h.call("startBridge", "one", srv, options)
    assert.equal(state.running, false)
    assert.equal(h.children.length, 1)
    h.children[0].stdout.emit("data", Buffer.from("  [up] remote ready\n"))
    assert.equal(h.call("bridgeState", "one").running, true)
  } finally { h.cleanup() }
})

test("bridge readiness line can be split across output chunks", async () => {
  const h = harness("bridge", { onSpawn(child) {
    child.stdout.emit("data", Buffer.from("  [u"))
    child.stdout.emit("data", Buffer.from("p] remote ready\n"))
  } })
  try { assert.equal((await h.call("startBridge", "one", srv, options)).running, true) }
  finally { h.cleanup() }
})

test("bridge POSIX default uses python3", async () => {
  const h = harness("bridge", { platform: "linux" })
  try {
    await h.call("startBridge", "one", srv, options)
    assert.equal(h.launches[0].command, "python3")
  } finally { h.cleanup() }
})

// 宿主每轮重载都会启动新 worker；上一代留下的桥接仍占着本地单实例锁端口，
// 新桥接立刻 code=1 退出，于是每 4–6 秒重启一次，正在跑的请求全被掐断。
test("bridge startup clears orphan bridges left by earlier host generations", async () => {
  const cmdline = root => `python ${join(root, "gateway_bridge.py")}`
  const h = harness("bridge", {
    procList: root => [
      { ProcessId: 880001, CommandLine: cmdline(root) },
      { ProcessId: 880002, CommandLine: cmdline(root) },
      { ProcessId: 880003, CommandLine: "python C:\\fixture\\other_script.py" },
    ],
    processCommand: cmdline,
  })
  try {
    await h.call("startBridge", "one", srv, options)
    // Windows 用 taskkill 结束孤儿，POSIX 用信号；两种都算清理。
    const killed = h.syncCalls.filter(c => c.command === "taskkill").map(c => Number(c.args[1]))
      .concat(h.signals.map(([pid]) => pid))
    assert.ok(killed.includes(880001), "同一脚本的孤儿桥接必须被清掉")
    assert.ok(killed.includes(880002), "多个孤儿都要清掉")
    assert.equal(killed.includes(880003), false, "其它 python 脚本不属于本插件")
    assert.equal(h.children.length, 1, "清理后只应拉起一个新桥接")
  } finally { h.cleanup() }
})

test("bridge adopts a ready bridge from the previous host generation instead of restarting it", async () => {
  const cmdline = root => `python ${join(root, "gateway_bridge.py")}`
  const h = harness("bridge", { processCommand: cmdline })
  try {
    // 指纹只描述隧道身份：模型/密钥变化不再触发重建（否则每次轮询换模型就把会话掐断）。
    const fingerprint = JSON.stringify([srv.host, srv.port, srv.user, srv.password,
      options.remotePort, options.localPort, "python",
      true, 1, "transport-v3"])
    const hash = createHash("sha256").update(`${options.remotePort}:${srv.host}`).digest("hex").slice(0, 16)
    fs.writeFileSync(join(h.root, `qoder-ssh-bridge-${hash}.pid`),
      JSON.stringify({ pid: 880010, fingerprint, ready: true, startedAt: Date.now() }))
    const result = await h.call("startBridge", "one", srv, options)
    assert.equal(result.running, true)
    assert.equal(result.pid, 880010)
    assert.equal(h.children.length, 0, "接管时不应再 spawn 新桥接")
    assert.equal(h.signals.some(([pid]) => pid === 880010), false)
  } finally { h.cleanup() }
})

test("bridge restarts when the recorded bridge was not ready or config changed", async () => {
  for (const record of [
    { ready: false, fingerprint: "stale" },
    { ready: true, fingerprint: "stale" },
  ]) {
    const h = harness("bridge", { processCommand: root => `python ${join(root, "gateway_bridge.py")}` })
    try {
      const hash = createHash("sha256").update(`${options.remotePort}:${srv.host}`).digest("hex").slice(0, 16)
      fs.writeFileSync(join(h.root, `qoder-ssh-bridge-${hash}.pid`),
        JSON.stringify({ pid: 880011, ...record, startedAt: Date.now() }))
      await h.call("startBridge", "one", srv, options)
      assert.equal(h.children.length, 1, JSON.stringify(record))
      assert.notEqual(h.call("bridgeState", "one").pid, 880011)
    } finally { h.cleanup() }
  }
})

test("bridge restarts when the image-strip setting changes and passes it to Python", async () => {
  const h = harness("bridge", { processCommand: root => `python ${join(root, "gateway_bridge.py")}` })
  try {
    const first = await h.call("startBridge", "one", srv, { ...options, stripImages: true, stripKeep: 1 })
    assert.equal(first.running, true)
    const env = h.launches[0].options.env
    assert.equal(env.QODER_STRIP_IMAGES, "1")
    assert.equal(env.QODER_STRIP_KEEP, "1")

    // 同配置重复调用只复用，不重启
    await h.call("startBridge", "one", srv, { ...options, stripImages: true, stripKeep: 1 })
    assert.equal(h.children.length, 1, "同配置不应重启")

    // 改成关闭裁剪必须重启，否则新设置永远不生效
    await h.call("startBridge", "one", srv, { ...options, stripImages: false, stripKeep: 1 })
    assert.equal(h.children.length, 2, "裁剪开关变化必须重启桥接")
    assert.equal(h.children[0].killed, true)
    assert.equal(h.launches[1].options.env.QODER_STRIP_IMAGES, "0")

    // 只改保留张数也必须重启
    await h.call("startBridge", "one", srv, { ...options, stripImages: false, stripKeep: 3 })
    assert.equal(h.children.length, 3, "保留张数变化必须重启桥接")
    assert.equal(h.launches[2].options.env.QODER_STRIP_KEEP, "3")
  } finally { h.cleanup() }
})

test("bridge defaults image stripping on and clamps a negative keep count to zero", async () => {
  const h = harness("bridge", { processCommand: root => `python ${join(root, "gateway_bridge.py")}` })
  try {
    await h.call("startBridge", "one", srv, { ...options, stripKeep: -4 })
    const env = h.launches[0].options.env
    assert.equal(env.QODER_STRIP_IMAGES, "1", "未显式关闭时默认开启裁剪")
    assert.equal(env.QODER_STRIP_KEEP, "0", "负数保留张数要收敛到 0")
  } finally { h.cleanup() }
})

for (const phase of ["close", "error", "timeout"]) {
  test(`SSH askpass data directory is cleaned after ${phase}`, async () => {
    const h = harness("ssh", { onSpawn(child) {
      if (phase === "close") child.emit("close", 0)
      if (phase === "error") child.emit("error", new Error("fixture error"))
    } })
    try {
      const result = await h.call("runRemote", srv, "fixture-only", { timeoutMs: 15 })
      assert.equal(result.ok, phase === "close")
      assert.equal(fs.readdirSync(h.root).filter(name => name.startsWith("qoder-ssh-")).length, 0)
    } finally { h.cleanup() }
  })
}

for (const shouldMatch of [false, true]) {
  test(`tunnel stale PID ${shouldMatch ? "matching command" : "unrelated process"}`, () => {
    const h = harness("tunnel", { processCommand: shouldMatch
      ? `ssh.exe -N -R ${options.remotePort}:127.0.0.1:${options.localPort} -p ${srv.port} ${srv.user}@${srv.host}`
      : "ssh.exe -N -R 9999:127.0.0.1:9999 -p 2222 other@other.invalid" })
    try {
      const hash = createHash("sha256").update(`${options.remotePort}:${options.localPort}:${srv.host}`).digest("hex").slice(0, 16)
      fs.writeFileSync(join(h.root, `qoder-ssh-tunnel-${hash}.pid`), "880000")
      h.call("startTunnel", srv, options)
      assert.equal(h.syncCalls.some(call => call.command === "taskkill"), shouldMatch)
    } finally { h.cleanup() }
  })
}

test("tunnel configuration switch terminates prior child", () => {
  const h = harness("tunnel")
  try {
    h.call("startTunnel", srv, options)
    const next = h.call("startTunnel", { ...srv, host: "changed.fixture.invalid" }, { ...options, localPort: 3426 })
    assert.equal(h.children.length, 2)
    assert.equal(h.children[0].killed, true)
    h.children[0].emit("exit", 0, null)
    assert.equal(h.call("tunnelState", "one").pid, next.pid)
  } finally { h.cleanup() }
})

for (const module of ["ssh", "tunnel"]) {
  test(`${module} Windows askpass returns synthetic special characters verbatim via real cmd`, { skip: process.platform !== "win32" }, () => {
    const h = harness(module)
    try {
      for (const password of ["spaces in password", "value&echo fixture-second", "value|echo fixture-pipe", "value%QODER_FIXTURE%tail", '中文!^()"&|password']) {
        const ask = h.call("makeAskpass", password)
        const result = runProcess("cmd.exe", ["/d", "/c", ask.env.SSH_ASKPASS], {
          cwd: h.root, encoding: "utf8", windowsHide: true, timeout: 5000,
          env: { ...process.env, QODER_FIXTURE: "expanded" },
        })
        assert.equal(result.status, 0, `${module} cmd status: ${result.stderr}`)
        assert.equal(result.stdout, `${password}\r\n`)
        fs.rmSync(ask.dir, { recursive: true, force: true })
      }
    } finally { h.cleanup() }
  })
}
