// 隧道管理：在飞牛（或任意 Linux/macOS）上用系统 ssh 的远程转发
//   远端 127.0.0.1:<remotePort>  →  本机 127.0.0.1:<localPort>（飞牛 magpie 网关）
//
// 为什么用 ssh -R 而不是复刻 gateway_bridge 的 session 通道中继：
//   实测 qdai 允许 remote forward（OpenSSH 9.2），-R 走的是 SSH 内核转发，
//   比 Python 用户态逐块 relay 快，且不需要 python3/paramiko。
//
// 密码用 SSH_ASKPASS 传（OpenSSH ≥ 8.4 支持 SSH_ASKPASS_REQUIRE=force），
// 这样不必依赖 sshpass，Windows 也能用。

import { spawn, spawnSync } from "node:child_process"
import { appendFileSync, chmodSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createHash } from "node:crypto"

const isWin = process.platform === "win32"

const LOG_MAX_BYTES = (() => {
  const n = Number(process.env.QODER_SSH_LOG_MAX_BYTES)
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 256 * 1024
})()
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

function makeAskpass(password) {
  const dir = mkdtempSync(join(tmpdir(), "qoder-tun-"))
  if (isWin) {
    const p = join(dir, "askpass.cmd")
    // 与单次 SSH 调用保持一致：凭据只作 UTF-8 数据，不拼接到批处理命令。
    writeFileSync(join(dir, "password.txt"), `${password}\r\n`, "utf8")
    writeFileSync(p, '@echo off\r\ntype "%~dp0password.txt"\r\n', "utf8")
    return { dir, env: { SSH_ASKPASS: p, SSH_ASKPASS_REQUIRE: "force", DISPLAY: ":0" } }
  }
  const p = join(dir, "askpass.sh")
  const safe = String(password).replace(/'/g, `'\\''`)
  writeFileSync(p, `#!/bin/sh\nprintf '%s\\n' '${safe}'\n`, "utf8")
  chmodSync(p, 0o700)
  return { dir, env: { SSH_ASKPASS: p, SSH_ASKPASS_REQUIRE: "force", DISPLAY: ":0" } }
}

// 每个 serverId 一个正在跑的隧道
const procs = new Map()

// 跨进程隧道锁：off/on 重载插件时，旧 host 进程的隧道子进程不会自动退出，
// 新 host 又会起一条 → 同目标出现两条 ssh -R，互相抢远端端口导致假死。
// 用 PID 锁文件记录本插件最近启动的隧道进程，新进程启动前先清理它，
// 保证系统里同一目标最多一条隧道。锁文件只由本插件写，PID 复用概率极低。
function tunnelPidFile(remotePort, localPort, host) {
  const key = `${remotePort}:${localPort}:${host}`
  const hash = createHash("sha256").update(key).digest("hex").slice(0, 16)
  return join(tmpdir(), `qoder-ssh-tunnel-${hash}.pid`)
}

function readPidFile(file) {
  try {
    const pid = parseInt(readFileSync(file, "utf8").trim(), 10)
    return Number.isInteger(pid) && pid > 0 ? pid : 0
  } catch { return 0 }
}

function isSshProcess(pid, remotePort, localPort, srv) {
  if (!pid) return false
  try {
    const r = isWin
      ? spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        `(Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}').CommandLine`], { encoding: "utf8", timeout: 8000 })
      : spawnSync("ps", ["-p", String(pid), "-o", "args="], { encoding: "utf8", timeout: 8000 })
    if (r.error || r.status !== 0) return false
    const parts = (String(r.stdout || "").trim().match(/"[^"]*"|'[^']*'|\S+/g) || [])
      .map(value => value.replace(/^["']|["']$/g, ""))
    const exe = (parts[0] || "").replace(/\\/g, "/").split("/").pop()
    return /^ssh(?:\.exe)?$/i.test(exe) && parts.includes("-N") &&
      parts[parts.indexOf("-R") + 1] === `${remotePort}:127.0.0.1:${localPort}` &&
      parts[parts.indexOf("-p") + 1] === String(srv.port || 22) &&
      parts.at(-1) === `${srv.user}@${srv.host}`
  } catch { return false }
}

function killPreviousTunnel(remotePort, localPort, srv, writeLog) {
  const file = tunnelPidFile(remotePort, localPort, srv.host)
  const pid = readPidFile(file)
  // 只清理“别的 host 进程遗留”的隧道；本进程 procs 里正在管理的进程绝不 kill，
  // 否则会形成 stop→重建→kill 自己的循环。
  const managed = new Set(Array.from(procs.values()).map((r) => r.child && r.child.pid).filter(Boolean))
  if (pid && !managed.has(pid) && isSshProcess(pid, remotePort, localPort, srv)) {
    try {
      if (isWin) spawnSync("taskkill", ["/PID", String(pid), "/F"], { timeout: 8000 })
      else process.kill(pid, "SIGTERM")
      writeLog(`清理旧隧道进程 pid=${pid}`)
    } catch {}
  }
  try { rmSync(file, { force: true }) } catch {}
  return file
}

export function tunnelState(serverId) {
  const t = procs.get(serverId)
  if (!t) return { running: false }
  const alive = t.child.exitCode === null && !t.child.killed
  return {
    running: alive,
    localPort: t.localPort,
    remotePort: t.remotePort,
    since: t.since,
    pid: t.child.pid,
  }
}

/**
 * 启动隧道（幂等：同一 serverId 已在跑就直接返回）。
 * @param {{id:string,host:string,port?:number,user:string,password:string}} srv
 * @param {{remotePort:number,localPort:number,logFile?:string}} opt
 */
export function startTunnel(srv, opt = {}) {
  const id = srv.id
  const remotePort = opt.remotePort || 23425
  const localPort = opt.localPort || 3426
  const fingerprint = JSON.stringify([srv.host, srv.port || 22, srv.user, srv.password || "", remotePort, localPort])
  const cur = tunnelState(id)
  if (cur.running && procs.get(id).fingerprint === fingerprint) return cur
  if (procs.has(id)) stopTunnel(id)
  const logFile = opt.logFile

  const writeLog = (s) => {
    if (!logFile) return
    appendCappedLog(logFile, s.endsWith("\n") ? s : s + "\n")
  }

  const ask = srv.password ? makeAskpass(srv.password) : null
  // -o ExitOnForwardFailure=yes：远端端口被占用时立即退出，而不是静默失败
  const args = [
    "-N",
    "-T",
    "-o", "StrictHostKeyChecking=no",
    "-o", "UserKnownHostsFile=" + (isWin ? "NUL" : "/dev/null"),
    "-o", "LogLevel=ERROR",
    "-o", "ExitOnForwardFailure=yes",
    "-o", "ServerAliveInterval=30",
    "-o", "ServerAliveCountMax=3",
    "-o", "PreferredAuthentications=password,keyboard-interactive",
    "-o", "PubkeyAuthentication=no",
    "-o", "NumberOfPasswordPrompts=1",
    "-R", `${remotePort}:127.0.0.1:${localPort}`,
    "-p", String(srv.port || 22),
    `${srv.user}@${srv.host}`,
  ]

  // 启动前先清理同目标的旧隧道（跨 host 进程，最多只留一条）。
  const pidFile = killPreviousTunnel(remotePort, localPort, srv, writeLog)

  writeLog(`[${new Date().toISOString()}] 启动隧道 远端:${remotePort} → 本机:${localPort}`)

  const child = spawn("ssh", args, {
    env: { ...process.env, ...(ask ? ask.env : {}) },
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  })
  if (child.pid) { try { writeFileSync(pidFile, String(child.pid)) } catch {} }

  child.stdout.on("data", (b) => writeLog("[out] " + b.toString("utf8").trim()))
  child.stderr.on("data", (b) => writeLog("[err] " + b.toString("utf8").trim()))

  const rec = { child, localPort, remotePort, host: srv.host, since: Date.now(), fingerprint }
  function cleanup() {
    if (procs.get(id) === rec) procs.delete(id)
    if (child.pid && readPidFile(pidFile) === child.pid) {
      try { rmSync(pidFile, { force: true }) } catch {}
    }
    if (ask) { try { rmSync(ask.dir, { recursive: true, force: true }) } catch {} }
  }
  rec.cleanup = cleanup
  child.on("error", (e) => {
    writeLog(`[tunnel spawn error] ${e.message}`)
    cleanup()
  })
  child.on("exit", (code, sig) => {
    writeLog(`[${new Date().toISOString()}] 隧道退出 code=${code} sig=${sig || ""}`)
    cleanup()
  })

  procs.set(id, rec)
  return tunnelState(id)
}

export function stopTunnel(serverId) {
  const t = procs.get(serverId)
  if (!t) return { running: false }
  try {
    t.child.kill("SIGTERM")
  } catch {}
  t.cleanup()
  return { running: false }
}

export function stopAllTunnels() {
  for (const id of Array.from(procs.keys())) stopTunnel(id)
}
