import test from "node:test"
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { spawn as spawnProcess, spawnSync } from "node:child_process"
import * as fs from "node:fs"
import { join, dirname } from "node:path"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import { createHash } from "node:crypto"
import { StringDecoder } from "node:string_decoder"
import vm from "node:vm"

const sourceFile = fileURLToPath(new URL("../lib/gateway_bridge.py", import.meta.url))
const python = process.env.QODER_TEST_PYTHON || (process.platform === "win32" ? "python" : "python3")
const srv = { host: "logging.fixture.invalid", port: 2222, user: "fixture", password: "fixture-only" }
const opts = { remotePort: 23426, localPort: 3425, startupTimeoutMs: 5000 }

// Only local temporary files and short-lived fixture Python processes; no SSH or sockets.
function harness({ realPython = false, inheritedEncoding = "cp936", env = {} } = {}) {
  const root = fs.mkdtempSync(join(tmpdir(), "qoder-bridge-logging-"))
  const logFile = join(root, "bridge.log")
  const script = join(root, "gateway_bridge.py")
  fs.writeFileSync(script, realPython ? `import argparse, runpy, sys, time, types
sys.modules["paramiko"] = types.ModuleType("paramiko")
bridge = runpy.run_path(${JSON.stringify(sourceFile)})
p = argparse.ArgumentParser()
p.add_argument("--log-file")
args = p.parse_args()
if args.log_file:
    assert bridge["install_tee"](args.log_file)
print("  [up] 本地中文管道就绪", flush=True)
print("  标准输出第二行", flush=True)
print("  标准错误中文", file=sys.stderr, flush=True)
sys.stdout.write("输出关闭尾段")
sys.stdout.flush()
sys.stderr.write("错误关闭尾段")
sys.stderr.flush()
time.sleep(0.1)
` : "# fake process fixture\n", "utf8")
  const children = [], launches = [], closed = []
  const spawn = (command, args, options) => {
    launches.push({ command, args, options })
    let child
    if (realPython) {
      child = spawnProcess(command, args, options)
      closed.push(new Promise(resolve => child.once("close", (code, signal) => resolve({ code, signal }))))
    } else {
      child = new EventEmitter()
      Object.assign(child, { pid: 970000 + children.length, exitCode: null, killed: false,
        stdout: new EventEmitter(), stderr: new EventEmitter() })
      child.kill = () => { child.killed = true; return true }
    }
    children.push(child)
    return child
  }
  const context = vm.createContext({
    ...fs, join, dirname, createHash, StringDecoder, spawn,
    spawnSync: () => { throw new Error("Fixture must never inspect or stop an external process") },
    tmpdir: () => root, fileURLToPath: () => join(root, "bridge.mjs"),
    process: { platform: process.platform,
      env: { ...process.env, ...env, QODER_SSH_PYTHON: python, PYTHONIOENCODING: inheritedEncoding },
      kill: () => { throw new Error("Fixture must never signal an external process") } },
    setTimeout, clearTimeout, Buffer, console,
  })
  const source = fs.readFileSync(new URL("../lib/bridge.mjs", import.meta.url), "utf8")
    .replace(/^import .*$/gm, "").replaceAll("import.meta.url", '"fixture"').replace(/^export /gm, "")
  vm.runInContext(source, context)
  const call = (name, ...args) => { context.__args = args; return vm.runInContext(`${name}(...__args)`, context) }
  return { root, logFile, script, children, launches, closed, call,
    start: () => call("startBridge", "logging", srv, { ...opts, logFile }),
    lines: () => fs.readFileSync(logFile, "utf8").split("\n").filter(line => /^\[bridge(?:-err)?\] /.test(line)),
    cleanup() {
      call("stopAllBridges")
      fs.rmSync(root, { recursive: true, force: true })
    },
  }
}

function ready(child) { child.stdout.emit("data", Buffer.from("[up] fixture ready\n")) }
function byteChunks(stream, text) {
  for (const byte of Buffer.from(text, "utf8")) stream.emit("data", Buffer.from([byte]))
}
function close(child, code = 0) {
  child.exitCode = code
  child.emit("exit", code, null)
  child.stdout.emit("end")
  child.stderr.emit("end")
  child.emit("close", code, null)
}

test("managed Python overrides inherited CP936 with UTF-8 and keeps unbuffered pipes", async () => {
  const h = harness()
  try {
    const pending = h.start()
    ready(h.children[0])
    assert.equal((await pending).running, true)
    assert.equal(h.launches[0].options.env.PYTHONIOENCODING.toLowerCase(), "utf-8")
    assert.equal(h.launches[0].options.env.PYTHONUNBUFFERED, "1")
  } finally { h.cleanup() }
})

test("managed logging has one file writer and does not pass Python --log-file", async () => {
  const h = harness()
  try {
    const pending = h.start()
    ready(h.children[0])
    await pending
    assert.deepEqual(Array.from(h.launches[0].args), [h.script])
  } finally { h.cleanup() }
})

test("stdout and stderr preserve Chinese, emoji, indentation and CRLF across every byte boundary", async () => {
  const h = harness()
  try {
    const pending = h.start()
    const child = h.children[0]
    byteChunks(child.stdout, "  [up] 网关就绪 😀\r\n  下一行  \r\n")
    byteChunks(child.stderr, "  错误中文 🧪\r\n诊断第二行\n")
    assert.equal((await pending).running, true)
    assert.deepEqual(h.lines(), [
      "[bridge]   [up] 网关就绪 😀", "[bridge]   下一行  ",
      "[bridge-err]   错误中文 🧪", "[bridge-err] 诊断第二行",
    ])
    assert.doesNotMatch(fs.readFileSync(h.logFile, "utf8"), /\uFFFD/)
  } finally { h.cleanup() }
})

test("log lines wait for newline, maintain separate stream buffers and keep blank lines", async () => {
  const h = harness()
  try {
    const pending = h.start()
    const child = h.children[0]
    child.stdout.emit("data", Buffer.from("[up] 中文"))
    child.stderr.emit("data", Buffer.from("错误"))
    assert.deepEqual(h.lines(), [])
    child.stdout.emit("data", Buffer.from("就绪\n\n"))
    child.stderr.emit("data", Buffer.from("详情\n\n"))
    await pending
    assert.deepEqual(h.lines(), ["[bridge] [up] 中文就绪", "[bridge] ", "[bridge-err] 错误详情", "[bridge-err] "])
  } finally { h.cleanup() }
})

test("unterminated stdout and stderr tails flush exactly once on stream end and child close", async () => {
  const h = harness()
  try {
    const pending = h.start()
    const child = h.children[0]
    ready(child)
    await pending
    byteChunks(child.stdout, "  输出尾段 😀")
    byteChunks(child.stderr, "  错误尾段 🧪")
    assert.deepEqual(h.lines(), ["[bridge] [up] fixture ready"])
    close(child)
    child.stdout.emit("close")
    child.stderr.emit("close")
    assert.deepEqual(h.lines(), ["[bridge] [up] fixture ready", "[bridge]   输出尾段 😀", "[bridge-err]   错误尾段 🧪"])
  } finally { h.cleanup() }
})

test("exit does not finalize decoding before late pipe data; close drains missing end events", async () => {
  const h = harness()
  try {
    const pending = h.start()
    const child = h.children[0]
    ready(child)
    await pending
    const text = Buffer.from("迟到中文")
    child.stdout.emit("data", text.subarray(0, 1))
    child.stderr.emit("data", text.subarray(0, 2))
    child.exitCode = 1
    child.emit("exit", 1, null)
    child.stdout.emit("data", text.subarray(1))
    child.stderr.emit("data", text.subarray(2))
    child.emit("close", 1, null)
    assert.deepEqual(h.lines(), ["[bridge] [up] fixture ready", "[bridge] 迟到中文", "[bridge-err] 迟到中文"])
  } finally { h.cleanup() }
})

test("incomplete UTF-8 at EOF is replaced once and already decoded text is retained", async () => {
  const h = harness()
  try {
    const pending = h.start()
    const child = h.children[0]
    ready(child)
    await pending
    for (const stream of [child.stdout, child.stderr]) {
      stream.emit("data", Buffer.concat([Buffer.from("完整中文"), Buffer.from([0xe4, 0xb8])]))
    }
    close(child)
    assert.deepEqual(h.lines(), ["[bridge] [up] fixture ready", "[bridge] 完整中文\uFFFD", "[bridge-err] 完整中文\uFFFD"])
  } finally { h.cleanup() }
})

test("decoded stderr is also available in the startup failure without replacement characters", async () => {
  const h = harness()
  try {
    const pending = h.start()
    const child = h.children[0]
    byteChunks(child.stderr, "缺少依赖：本地中文错误")
    close(child, 1)
    const result = await pending
    assert.equal(result.running, false)
    assert.match(result.error, /缺少依赖：本地中文错误/)
    assert.doesNotMatch(result.error, /\uFFFD/)
  } finally { h.cleanup() }
})

test("default logging throttles heartbeat, hides open lines, and keeps connection errors", async () => {
  const h = harness({ env: { QODER_SSH_HEARTBEAT_LOG_MIN: "10", QODER_SSH_VERBOSE_LOG: "" } })
  try {
    const pending = h.start()
    const child = h.children[0]
    ready(child)
    await pending
    for (let minute = 1; minute <= 12; minute++) {
      child.stdout.emit("data", Buffer.from(`  [alive] ${minute}min 连接=${minute} 下行=0KB 上行=0KB\n`))
    }
    child.stdout.emit("data", Buffer.from("  [open] cid=1 <- 127.0.0.1:1234\n"))
    child.stdout.emit("data", Buffer.from("  [conn-error] cid=1 phase=read-response type=ConnectionResetError\n"))
    await new Promise(resolve => setImmediate(resolve))
    const relevant = h.lines().filter(line => /\[alive\]|\[open\]|\[conn-error\]/.test(line))
    assert.deepEqual(relevant, [
      "[bridge]   [alive] 1min 连接=1 下行=0KB 上行=0KB",
      "[bridge]   [alive] 10min 连接=10 下行=0KB 上行=0KB",
      "[bridge]   [conn-error] cid=1 phase=read-response type=ConnectionResetError",
    ])
  } finally { h.cleanup() }
})

test("log file rotates at the configured byte cap instead of growing without bound", async () => {
  const h = harness({ env: { QODER_SSH_LOG_MAX_BYTES: "1024" } })
  try {
    const pending = h.start()
    const child = h.children[0]
    ready(child)
    await pending
    for (let i = 0; i < 8; i++) {
      child.stdout.emit("data", Buffer.from(`${"x".repeat(300)}\n`))
    }
    assert.ok(fs.statSync(h.logFile).size <= 1024, `current log size: ${fs.statSync(h.logFile).size}`)
    assert.ok(fs.existsSync(`${h.logFile}.1`), "rotated backup should exist")
    assert.ok(fs.statSync(`${h.logFile}.1`).size <= 1024, "backup log should also be capped")
  } finally { h.cleanup() }
})

test("real local Python Chinese pipes produce one copy of each line and both closing tails", async () => {
  const h = harness({ realPython: true })
  try {
    const pending = h.start()
    const result = await pending
    const exited = await h.closed[0]
    assert.equal(exited.code, 0)
    assert.equal(result.running, true)
    const content = fs.readFileSync(h.logFile, "utf8")
    for (const text of ["本地中文管道就绪", "标准输出第二行", "标准错误中文", "输出关闭尾段", "错误关闭尾段"]) {
      assert.equal(content.split(text).length - 1, 1, text)
    }
    assert.doesNotMatch(content, /\uFFFD/)
    assert.deepEqual(h.lines().sort(), [
      "[bridge]   [up] 本地中文管道就绪", "[bridge]   标准输出第二行", "[bridge] 输出关闭尾段",
      "[bridge-err]   标准错误中文", "[bridge-err] 错误关闭尾段",
    ].sort())
  } finally { h.cleanup() }
})

test("real local UTF-8 Python output is not duplicated by standalone Tee plus parent logging", async () => {
  const h = harness({ realPython: true, inheritedEncoding: "utf-8" })
  try {
    const pending = h.start()
    await pending
    assert.equal((await h.closed[0]).code, 0)
    const content = fs.readFileSync(h.logFile, "utf8")
    for (const text of ["本地中文管道就绪", "标准输出第二行", "标准错误中文", "输出关闭尾段", "错误关闭尾段"]) {
      assert.equal(content.split(text).length - 1, 1, `single writer: ${text}`)
    }
  } finally { h.cleanup() }
})

test("standalone CLI --log-file still writes one UTF-8 copy using the real Python entrypoint", () => {
  const root = fs.mkdtempSync(join(tmpdir(), "qoder-bridge-standalone-"))
  try {
    const fixture = join(root, "standalone.py")
    const logFile = join(root, "standalone.log")
    fs.writeFileSync(fixture, `import runpy, sys, types
sys.modules["paramiko"] = types.ModuleType("paramiko")
sys.argv = [${JSON.stringify(sourceFile)}, "--log-file", sys.argv[1]]
runpy.run_path(sys.argv[0], run_name="__main__")
`, "utf8")
    const result = spawnSync(python, [fixture, logFile], {
      env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONDONTWRITEBYTECODE: "1",
        QODER_SSH_HOST: "", QODER_SSH_USER: "", QODER_SSH_PASS: "" },
      windowsHide: true, encoding: "utf8", timeout: 5000,
    })
    assert.ifError(result.error)
    assert.equal(result.status, 1, result.stderr)
    const expected = "[err] 缺少 SSH 配置: QODER_SSH_HOST, QODER_SSH_USER, QODER_SSH_PASS\n"
    assert.equal(result.stdout.replace(/\r\n/g, "\n"), expected)
    assert.equal(fs.readFileSync(logFile, "utf8").replace(/\r\n/g, "\n"), expected)
    assert.equal(result.stderr, "")
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})
