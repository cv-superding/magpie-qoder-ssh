// gateway_bridge 进程管理：插件自己拉起/维护远端网关桥接，不依赖用户手动开窗口。
// 桥接用 SSH session 通道 + 远端 TCP agent（非 ssh -R），避开 qdai 容器占用 23425 的问题。
// bridge.py 自带断线重连、单实例锁；这里只负责：幂等启动、跨 host PID 去重、退出清理。

import { spawn, spawnSync } from "node:child_process"
import { appendFileSync, existsSync, renameSync, rmSync, statSync, writeFileSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { createHash } from "node:crypto"
import { StringDecoder } from "node:string_decoder"

const isWin = process.platform === "win32"
const HERE = dirname(fileURLToPath(import.meta.url))
const BRIDGE_PY = join(HERE, "gateway_bridge.py")

// 日志策略：单文件硬上限 256KB，超出轮转到 .1；心跳默认每 10 分钟一条；
// [open] 连接明细默认关闭（QODER_SSH_VERBOSE_LOG=1 可打开），错误始终保留。
// 这三项是为了避免长连接把日志写爆，同时保留排障所需的状态与异常。
const LOG_MAX_BYTES = (() => {
  const n = Number(process.env.QODER_SSH_LOG_MAX_BYTES)
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 256 * 1024
})()
const HEARTBEAT_LOG_MIN = (() => {
  const n = Number(process.env.QODER_SSH_HEARTBEAT_LOG_MIN)
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 10
})()
const VERBOSE_LOG = /^(1|true|yes|on)$/i.test(process.env.QODER_SSH_VERBOSE_LOG || "")
const logSizes = new Map()

function appendCappedLog(file, line) {
  let size = logSizes.get(file)
  if (size == null) {
    try { size = statSync(file).size } catch { size = 0 }
  }
  const bytes = Buffer.byteLength(line)
  if (size + bytes > LOG_MAX_BYTES) {
    try {
      rmSync(`${file}.1`, { force: true })
      renameSync(file, `${file}.1`)
    } catch {}
    size = 0
  }
  try {
    appendFileSync(file, line, "utf8")
    logSizes.set(file, size + bytes)
  } catch {}
}

function shouldLogLine(line) {
  const alive = line.match(/\[alive\]\s+(\d+)min/)
  if (alive) {
    const minute = Number(alive[1])
    return minute === 1 || minute % HEARTBEAT_LOG_MIN === 0
  }
  if (/\[open\]\s+cid=/.test(line) && !VERBOSE_LOG) return false
  return true
}


const procs = new Map()
// 同 id 的启动必须串行：并发进入时第二个调用若还没看到 procs 里的记录，就会再 spawn
// 一次并把第一个 kill 掉，形成 4 秒一轮的重启风暴，把在途 SSH 通道和远端会话全掐断。
const starts = new Map()

function pickPython() {
  // 不做解释器探测；使用平台 PATH，特殊安装可显式指定覆盖。
  return process.env.QODER_SSH_PYTHON || (isWin ? "python" : "python3")
}

function pidFile(remotePort, host) {
  const key = `${remotePort}:${host}`
  const hash = createHash("sha256").update(key).digest("hex").slice(0, 16)
  return join(tmpdir(), `qoder-ssh-bridge-${hash}.pid`)
}

// pid 文件记录指纹：宿主重启后新 worker 能判断这份桥接是否仍是当前配置，
// 从而复用健康进程，而不是一启动就把在途请求掐断。
function readPidRecord(file) {
  try {
    const raw = readFileSync(file, "utf8").trim()
    if (!raw) return null
    if (raw.startsWith("{")) {
      const data = JSON.parse(raw)
      const pid = Number(data.pid)
      if (!Number.isInteger(pid) || pid <= 0) return null
      return {
        pid,
        fingerprint: typeof data.fingerprint === "string" ? data.fingerprint : "",
        ready: data.ready === true,
        startedAt: Number(data.startedAt) || 0,
      }
    }
    const legacy = parseInt(raw, 10)
    return Number.isInteger(legacy) && legacy > 0
      ? { pid: legacy, fingerprint: "", ready: false, startedAt: 0 }
      : null
  } catch { return null }
}

function writePidRecord(file, record) {
  try { writeFileSync(file, JSON.stringify(record)) } catch {}
}

function isManagedBridgeProc(pid) {
  if (!pid) return false
  try {
    const r = isWin
      ? spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        `(Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}').CommandLine`], { encoding: "utf8", timeout: 8000 })
      : spawnSync("ps", ["-p", String(pid), "-o", "args="], { encoding: "utf8", timeout: 8000 })
    if (r.error || r.status !== 0) return false
    const parts = String(r.stdout || "").trim().match(/"[^"]*"|'[^']*'|\S+/g) || []
    const normalize = value => value.replace(/^["']|["']$/g, "").replace(/\\/g, "/").toLowerCase()
    const exe = normalize(parts[0] || "").split("/").pop()
    return /^python(?:\d+(?:\.\d+)*)?(?:\.exe)?$|^py(?:\.exe)?$/.test(exe) &&
      normalize(parts[1] || "") === normalize(BRIDGE_PY)
  } catch { return false }
}

// 只清理本插件遗留的桥接进程：单凭进程名含 python 不算，必须命令行就是本脚本。
// 除了 pid 文件记录的那个，还要扫掉其它宿主代际留下的孤儿：它们占着本地单实例锁端口，
// 新桥接会立刻以 code=1 退出，于是 worker 每轮重试一次，形成 4–6 秒一轮的重启风暴。
function bridgeProcs() {
  try {
    const r = isWin
      ? spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        "(Get-CimInstance Win32_Process -Filter \"Name = 'python.exe' OR Name = 'python3.exe'\" | "
        + "Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress)"], { encoding: "utf8", timeout: 12000 })
      : spawnSync("ps", ["-eo", "pid=,args="], { encoding: "utf8", timeout: 12000 })
    if (r.error || r.status !== 0) return []
    const target = BRIDGE_PY.replace(/\\/g, "/").toLowerCase()
    const out = []
    if (isWin) {
      const raw = String(r.stdout || "").trim()
      if (!raw) return []
      const rows = JSON.parse(raw)
      for (const row of Array.isArray(rows) ? rows : [rows]) {
        const pid = Number(row && row.ProcessId)
        const cmd = String((row && row.CommandLine) || "")
        if (!Number.isInteger(pid) || pid <= 0) continue
        if (!cmd.replace(/\\/g, "/").toLowerCase().includes(target)) continue
        out.push(pid)
      }
    } else {
      for (const line of String(r.stdout || "").split("\n")) {
        const m = /^\s*(\d+)\s+(.*)$/.exec(line)
        if (!m) continue
        if (!m[2].replace(/\\/g, "/").toLowerCase().includes(target)) continue
        out.push(Number(m[1]))
      }
    }
    return out.filter(pid => pid !== process.pid)
  } catch { return [] }
}

function killPrevious(remotePort, host, writeLog, keepPid = 0) {
  const file = pidFile(remotePort, host)
  const record = readPidRecord(file)
  const managed = new Set(Array.from(procs.values()).map((r) => r.child && r.child.pid).filter(Boolean))
  const candidates = new Set()
  if (record && record.pid) candidates.add(record.pid)
  for (const pid of bridgeProcs()) candidates.add(pid)
  for (const pid of candidates) {
    if (!pid || pid === keepPid || managed.has(pid)) continue
    if (!isManagedBridgeProc(pid)) continue
    try {
      if (isWin) spawnSync("taskkill", ["/PID", String(pid), "/F"], { timeout: 8000 })
      else process.kill(pid, "SIGTERM")
      writeLog(`清理旧桥接进程 pid=${pid}`)
    } catch {}
  }
  try { rmSync(file, { force: true }) } catch {}
  return file
}

// 宿主重启后旧桥接仍健康时复用它，避免把在途请求的远端会话掐掉。
// 判据只有两条：pid 文件里的配置指纹一致 + 命令行就是本插件的 gateway_bridge.py + 上次已就绪。
// 注意不能拿本机 3425 探活：那是 Magpie 网关自己的监听，桥接是出站连接，探它永远是 up，等于没判。
function adoptableBridge(record, fingerprint, writeLog) {
  if (!record || !record.fingerprint || record.fingerprint !== fingerprint) return null
  if (!record.ready) return null
  if (!isManagedBridgeProc(record.pid)) return null
  writeLog(`[${new Date().toISOString()}] 复用旧宿主留下的桥接 pid=${record.pid}`)
  return record
}

function childAlive(child) {
  return Boolean(child.pid) && child.exitCode === null && !child.killed
}

function clearOwnedPid(file, child) {
  const record = readPidRecord(file)
  if (child.pid && record && record.pid === child.pid) {
    try { rmSync(file, { force: true }) } catch {}
  }
}

export function bridgeState(id) {
  const t = procs.get(id)
  if (!t) return { running: false }
  const alive = childAlive(t.child)
  return {
    running: alive && t.ready,
    starting: alive && !t.ready,
    remotePort: t.remotePort,
    localPort: t.localPort,
    pid: t.child.pid,
    since: t.since,
    mode: "bridge",
  }
}

// 每个管道独立解码、按行写入；exit 可能早于最后一批 data，尾段等流关闭再落盘。
function captureLog(stream, prefix, writeLog, onText) {
  const decoder = new StringDecoder("utf8")
  let output = "", ended = false
  function consume(text) {
    if (!text) return
    onText(text)
    output += text
    let start = 0, end
    while ((end = output.indexOf("\n", start)) !== -1) {
      writeLog(prefix + output.slice(start, end).replace(/\r$/, ""))
      start = end + 1
    }
    output = output.slice(start)
  }
  function flush() {
    if (ended) return
    ended = true
    consume(decoder.end())
    if (output) writeLog(prefix + output.replace(/\r$/, ""))
    output = ""
  }
  stream.on("data", (b) => { if (!ended) consume(decoder.write(b)) })
  stream.once("end", flush)
  stream.once("close", flush)
  return flush
}

// spawn 成功只代表解释器存在；必须看到远端 agent 就绪，才发布 running。
// 同配置的并发调用共用待就绪 promise；重连中的存活进程也不会重复拉起。
// 串行化：同 id 的启动排队执行。并发进入时第二次调用若在 procs 还没登记前就判断，
// 会再 spawn 一次并把第一个 kill 掉，形成 4 秒一轮的重启风暴，把在途 SSH 通道和
// 远端会话全掐断。已经在跑的同指纹启动则直接共用它的 pending。
export function startBridge(id, srv, opt = {}) {
  const running = starts.get(id)
  if (running) return running
  const run = startBridgeInner(id, srv, opt)
  const tail = run.catch(() => {})
  starts.set(id, run)
  tail.then(() => { if (starts.get(id) === run) starts.delete(id) })
  return run
}

async function startBridgeInner(id, srv, opt = {}) {
  const remotePort = Number(opt.remotePort) || 23426
  const localPort = Number(opt.localPort) || 3425
  const py = pickPython()
  const stripImages = opt.stripImages === undefined ? true : !!opt.stripImages
  const stripKeep = Number.isFinite(Number(opt.stripKeep)) ? Math.max(0, Math.trunc(Number(opt.stripKeep))) : 1
  // 指纹只描述「隧道身份」：换模型/换 key 不改变转发路径，不该拆隧道。
  // 模型与 key 只用于桥接自检输出，运行中的桥接沿用启动时的值即可。
  const fingerprint = JSON.stringify([srv.host, srv.port || 22, srv.user, srv.password || "",
    remotePort, localPort, py, stripImages, stripKeep, "transport-v3"])
  const current = procs.get(id)
  if (current && current.fingerprint === fingerprint && childAlive(current.child)) {
    return current.pending || bridgeState(id)
  }
  if (current) stopBridge(id)
  const logFile = opt.logFile || ""
  const writeLog = (s) => {
    const line = s.endsWith("\n") ? s : s + "\n"
    if (!shouldLogLine(line)) return
    if (logFile) appendCappedLog(logFile, line)
    appendCappedLog(join(tmpdir(), "qoder-ssh-bridge-diag.log"), `[${new Date().toISOString()}] ${line}`)
  }
  if (!existsSync(BRIDGE_PY)) return { running: false, error: "桥接脚本缺失" }

  // 旧 PID 只用于清理：单凭进程名含 python 绝不宣称已就绪，也不留下不可停止的 external 记录。
  // 例外：指纹一致且端口在监听，说明是上一次宿主进程拉起的同一个桥接，直接接管复用。
  const file = pidFile(remotePort, srv.host)
  const adopted = adoptableBridge(readPidRecord(file), fingerprint, writeLog)
  if (adopted) {
    writeLog(`[${new Date().toISOString()}] 复用仍在运行的桥接 pid=${adopted.pid} 远端:${remotePort} → 本机:${localPort}`)
    const fake = { pid: adopted.pid, exitCode: null, killed: false }
    const rec = {
      child: fake, remotePort, localPort, host: srv.host,
      since: adopted.startedAt || Date.now(), fingerprint, ready: true, pending: null, adopted: true,
    }
    const watcher = setInterval(() => {
      if (procs.get(id) !== rec) { clearInterval(watcher); return }
      if (isManagedBridgeProc(adopted.pid)) return
      clearInterval(watcher)
      writeLog(`[${new Date().toISOString()}] 接管的桥接 pid=${adopted.pid} 已退出`)
      rec.ready = false
      fake.exitCode = 1
      if (procs.get(id) === rec) procs.delete(id)
      clearOwnedPid(file, fake)
    }, 15000)
    if (typeof watcher.unref === "function") watcher.unref()
    rec.cancel = () => {
      clearInterval(watcher)
      rec.ready = false
      fake.exitCode = 1
      if (procs.get(id) === rec) procs.delete(id)
      clearOwnedPid(file, fake)
      if (isManagedBridgeProc(adopted.pid)) {
        try {
          if (isWin) spawnSync("taskkill", ["/PID", String(adopted.pid), "/F"], { timeout: 8000 })
          else process.kill(adopted.pid, "SIGTERM")
          writeLog(`停止接管的桥接 pid=${adopted.pid}`)
        } catch {}
      }
    }
    procs.set(id, rec)
    return bridgeState(id)
  }
  killPrevious(remotePort, srv.host, writeLog)
  const env = { ...process.env }
  for (const k of Object.keys(env)) {
    if (/^(http|https|all|no)_proxy$/i.test(k)) delete env[k]
  }
  Object.assign(env, {
    QODER_SSH_HOST: srv.host,
    QODER_SSH_PORT: String(srv.port || 22),
    QODER_SSH_USER: srv.user,
    QODER_SSH_PASS: srv.password || "",
    QODER_GATEWAY_HOST: "127.0.0.1",
    QODER_GATEWAY_PORT: String(localPort),
    QODER_REMOTE_PORT: String(remotePort),
    QODER_API_KEY: opt.apiKey || "magpie",
    QODER_MODEL: opt.model || "group/trae-deepseekv4.1flash",
    QODER_STRIP_IMAGES: stripImages ? "1" : "0",
    QODER_STRIP_KEEP: String(stripKeep),
    PYTHONUNBUFFERED: "1",
    PYTHONIOENCODING: "utf-8",
  })
  // 托管模式由父进程唯一写日志；Python --log-file 留给独立 CLI 使用。
  const args = [BRIDGE_PY]
  writeLog(`[${new Date().toISOString()}] 启动网关桥接 ${py} 远端:${remotePort} → 本机:${localPort}`)
  let child
  try {
    child = spawn(py, args, { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })
  } catch (e) {
    return { running: false, error: `桥接启动失败: ${e.message}` }
  }
  writeLog(`[${new Date().toISOString()}] spawn python=${py} pid=${child.pid || "none"}`)
  const rec = { child, remotePort, localPort, host: srv.host, since: Date.now(), fingerprint, ready: false, pending: null }
  procs.set(id, rec)
  if (child.pid) writePidRecord(file, { pid: child.pid, fingerprint, ready: false, startedAt: rec.since })
  let settle, timer, settled = false, stderr = "", output = ""
  rec.pending = new Promise(resolve => { settle = resolve })
  const pending = rec.pending
  function finish(result) {
    if (settled) return
    settled = true
    clearTimeout(timer)
    rec.pending = null
    settle(result)
  }
  function cleanup() {
    rec.ready = false
    if (procs.get(id) === rec) procs.delete(id)
    clearOwnedPid(file, child)
  }
  rec.cancel = () => {
    cleanup()
    finish({ running: false, error: "桥接已停止" })
    try { child.kill("SIGTERM") } catch {}
  }
  child.on("error", (e) => {
    writeLog(`[bridge spawn error] ${e.message}`)
    cleanup()
    finish({ running: false, error: `桥接启动失败: ${e.message}` })
  })
  const flushStdout = captureLog(child.stdout, "[bridge] ", writeLog, (text) => {
    output += text
    let end
    while ((end = output.indexOf("\n")) !== -1) {
      const line = output.slice(0, end)
      output = output.slice(end + 1)
      if (/\[up\]/.test(line) && procs.get(id) === rec && childAlive(child)) {
        rec.ready = true
        writePidRecord(file, { pid: child.pid, fingerprint, ready: true, startedAt: rec.since })
        finish(bridgeState(id))
      } else if (/\[warn\].*(?:SSH|agent|通道)|后重连|\[bridge-state\] disconnected/.test(line)) {
        rec.ready = false
        writePidRecord(file, { pid: child.pid, fingerprint, ready: false, startedAt: rec.since })
      }
    }
    output = output.slice(-8192)
  })
  const flushStderr = captureLog(child.stderr, "[bridge-err] ", writeLog, (text) => {
    stderr = (stderr + text).slice(-2000)
  })
  child.once("close", () => { flushStdout(); flushStderr() })
  child.on("exit", (code, sig) => {
    writeLog(`[${new Date().toISOString()}] 桥接退出 code=${code} sig=${sig || ""}`)
    cleanup()
    finish({ running: false, error: `桥接退出 code=${code}: ${stderr.trim() || sig || "未就绪"}` })
  })
  const timeout = Number(opt.startupTimeoutMs)
  timer = setTimeout(() => {
    cleanup()
    try { child.kill("SIGKILL") } catch {}
    finish({ running: false, error: `桥接启动超时: ${stderr.trim() || "agent 未就绪"}` })
  }, Number.isFinite(timeout) && timeout > 0 ? timeout : 120000)
  return pending
}

export function stopBridge(id) {
  const t = procs.get(id)
  if (t) t.cancel()
  return { running: false }
}

export function stopAllBridges() {
  for (const id of Array.from(procs.keys())) stopBridge(id)
}
