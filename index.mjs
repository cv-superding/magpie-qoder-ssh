// qoder-ssh — magpie 插件
//
// 一件事：
//   带一个管理页（page/），管理多台 SSH 服务器：增删改、连通性检测、
//   一键在该服务器上装/配 qoderclicn，以及建立 ssh -R 隧道。
//
// provider 桥接（mgw）已拆到独立的 magpie-gateway 插件。
//
// 页面 sandbox 是 connect-src 'none'，不能发网络请求；它只能：
//   · 读写本插件自己的 options（plugins.json）
//   · 用 <script src> 读本插件目录里的文件
// 所以后端（Bun 宿主）负责真正的 SSH 操作，把状态写进 page/snapshot.js 供页面读取，
// 页面把用户操作写进 options.jobs，后端轮询执行。
//
// 配置优先级：plugin options > 环境变量 > 默认值
//   options: {"url":"http://<gateway-host>:3425","key":"magpie","servers":[...]}

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { probeServer, runRemote } from "./lib/ssh.mjs"
import { readSecrets, removeSecret, secretPresence, setSecret } from "./lib/secrets.mjs"
import { startBridge, bridgeState, stopAllBridges } from "./lib/bridge.mjs"
import { readRemoteModels, applyRemoteModels, initializeRemoteModels } from "./lib/models.mjs"
import { createModelJobs } from "./lib/model-jobs.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))
const SNAPSHOT_FILE = join(HERE, "page", "snapshot.js")
const SELF_NAME = "qoder-ssh"
// 部署到远端时用的网关地址（告诉远端 qoderclicn 连哪里），与 provider 桥接无关
const ENV_BASE = process.env.MAGPIE_GATEWAY_URL || "http://127.0.0.1:3425"
const ENV_KEY = process.env.MAGPIE_GATEWAY_KEY || "magpie"

// ── 读本插件在 plugins.json 里的 options ────────────────────────────────
// 直接读文件而不是等 hook：定时器里没有 hook 上下文。
function stripSlash(u) {
  return String(u || "").replace(/\/+$/, "")
}

let hostConfigDir = null
function magpieConfigDir() {
  if (hostConfigDir) return hostConfigDir
  return process.env.XDG_CONFIG_HOME
    ? join(process.env.XDG_CONFIG_HOME, "magpie")
    : join(homedir(), ".config", "magpie")
}

function readOwnOptions() {
  const p = join(magpieConfigDir(), "plugins.json")
  if (!existsSync(p)) return {}
  try {
    const d = JSON.parse(readFileSync(p, "utf8"))
    const e = (d.plugins || []).find(
      (x) => typeof x.spec === "string" && x.spec.startsWith(SELF_NAME)
    )
    return (e && e.options) || {}
  } catch {
    return {}
  }
}

let modelJobStates = {}
let previousSnapshot = {}
function writeSnapshot(data) {
  try {
    // 进度快照只更新相关字段，不能暂时清掉模型草稿对应的回执或隧道状态。
    const next = { ...previousSnapshot, ...data, modelStates: modelJobStates }
    previousSnapshot = next
    writeFileSync(
      SNAPSHOT_FILE,
      "window.__QODER_SSH_SNAPSHOT__ = " + JSON.stringify(next) + ";\n",
      "utf8"
    )
  } catch (e) {
    console.error("snapshot write failed:", e && e.message)
  }
}

// ── 读日志文件的最后 N 行（只从尾部读，不整文件加载） ────────────────────
const lineCountCache = new Map()

function countFileLines(file, size) {
  if (!size) return 0
  const buf = Buffer.alloc(64 * 1024)
  const fd = openSync(file, "r")
  let count = 0, pos = 0, last = 10
  try {
    while (pos < size) {
      const n = readSync(fd, buf, 0, Math.min(buf.length, size - pos), pos)
      if (!n) break
      for (let i = 0; i < n; i++) if (buf[i] === 10) count++
      last = buf[n - 1]
      pos += n
    }
  } finally {
    closeSync(fd)
  }
  return last === 10 ? count : count + 1
}

function totalLogLines(file, size, mtime) {
  const key = `${file}\0${size}\0${mtime}`
  let total = lineCountCache.get(key)
  if (total == null) {
    total = countFileLines(file, size)
    lineCountCache.set(key, total)
    if (lineCountCache.size > 32) lineCountCache.delete(lineCountCache.keys().next().value)
  }
  return total
}

function readTail(file, n) {
  try {
    if (!file || !existsSync(file)) return { error: "文件不存在" }
    const st = statSync(file)
    const maxBytes = Math.min(st.size, 256 * 1024) // 最多读尾部 256KB
    const buf = Buffer.alloc(maxBytes)
    const fd = openSync(file, "r")
    try {
      readSync(fd, buf, 0, maxBytes, st.size - maxBytes)
    } finally {
      closeSync(fd)
    }
    let text = buf.toString("utf8")
    // 截断处的第一行可能不完整，丢掉
    if (st.size > maxBytes) {
      const i = text.indexOf("\n")
      if (i >= 0) text = text.slice(i + 1)
    }
    const all = text.split(/\r?\n/).filter((l) => l.trim() !== "")
    const lines = all.slice(-n)
    return { file, lines, total: totalLogLines(file, st.size, st.mtimeMs), size: st.size, mtime: st.mtimeMs }
  } catch (e) {
    return { file, error: String(e && e.message).slice(0, 160) }
  }
}

// 自动挑日志文件：显式设置 > magpie 配置目录 > 当前工作目录
function resolveLogFile(opts) {
  if (opts.logFile) return opts.logFile
  const cands = [
    process.env.QODER_SSH_LOG,
    join(magpieConfigDir(), "qoder-ssh-tunnel.log"),
    join(process.cwd(), "gw.log"),
  ].filter(Boolean)
  for (const c of cands) {
    if (existsSync(c)) return c
  }
  return cands[0] || ""
}

// ── 深度测试：比常规探测多查几项，用于「测试」按钮 ──────────────────────
// 检查：SSH / OS / node / qoderclicn 版本 / settings.json 现状 / 远端到网关可达
async function testServer(srv, gatewayUrl, gatewayKey) {
  const checks = []

  const script = [
    "echo '###OS:'$(. /etc/os-release 2>/dev/null && echo $PRETTY_NAME)",
    "echo '###ARCH:'$(uname -m)",
    "echo '###NODE:'$(command -v node >/dev/null 2>&1 && node -v || echo NONE)",
    "echo '###NPM:'$(command -v npm >/dev/null 2>&1 && npm -v || echo NONE)",
    "echo '###CURL:'$(command -v curl >/dev/null 2>&1 && echo yes || echo no)",
    "echo '###WGET:'$(command -v wget >/dev/null 2>&1 && echo yes || echo no)",
    "echo '###PY3:'$(command -v python3 >/dev/null 2>&1 && echo yes || echo no)",
    "Q=$(command -v qoderclicn 2>/dev/null || ls -1 $HOME/.local/bin/qoderclicn 2>/dev/null || command -v qodercn 2>/dev/null || echo NONE)",
    "echo '###QODER:'$Q",
    "if [ \"$Q\" != NONE ]; then echo '###VER:'$($Q --version 2>&1 | head -1); else echo '###VER:NONE'; fi",
    "S=$HOME/.qoder-cn/settings.json",
    "if [ -f $S ]; then echo '###SETTINGS:yes'; echo '###BASEURL:'$(python3 -c \"import json;d=json.load(open('$S'));print((d.get('providers',{}).get('magpie') or {}).get('baseUrl',''))\" 2>/dev/null); else echo '###SETTINGS:no'; echo '###BASEURL:'; fi",
  ].join("\n")

  const r = await runRemote(srv, script, { timeoutMs: 45000 })

  const pick = (k) => {
    const m = r.out.match(new RegExp(`###${k}:(.*)$`, "m"))
    return m ? m[1].trim() : ""
  }

  const ver = pick("VER")
  const settings = pick("SETTINGS")
  const baseUrl = pick("BASEURL")
  const hasCli = pick("QODER") !== "NONE" && pick("QODER") !== ""

  // 远端 → 网关可达性：单独一次调用，用 base64 传 python，避免 heredoc 嵌套
  let gw = ""
  // 已有 settings.json 的 baseUrl 时优先测它——那是远端真正在用的地址；
  // 没配过才用部署目标地址（预检）。
  const probeBase = (baseUrl || "").replace(/\/v1\/?$/, "") || gatewayUrl
  if (r.ok) {
    const py = [
      "import urllib.request",
      `url = "${probeBase}/v1/models"`,
      `key = "${gatewayKey}"`,
      "try:",
      "    req = urllib.request.Request(url, headers={'Authorization': 'Bearer ' + key})",
      "    r = urllib.request.urlopen(req, timeout=6)",
      "    print('OK' if r.status == 200 else 'HTTP%d' % r.status)",
      "except Exception as e:",
      "    print('FAIL:' + type(e).__name__)",
    ].join("\n")
    const b64 = Buffer.from(py).toString("base64")
    const gwr = await runRemote(
      srv,
      `python3 -c "import base64;exec(base64.b64decode('${b64}'))" 2>&1`,
      { timeoutMs: 30000 }
    )
    gw = (gwr.out || "").trim().split("\n").pop() || ""
  }

  checks.push({ name: "SSH 连接", ok: r.ok, detail: r.ok ? r.ms + "ms" : (r.err || "").slice(-160) })
  if (!r.ok) return { ok: false, checks, at: Date.now() }

  checks.push({ name: "操作系统", ok: !!pick("OS"), detail: `${pick("OS") || "?"} ${pick("ARCH")}` })
  const dlTools = []
  if (pick("CURL") === "yes") dlTools.push("curl")
  if (pick("WGET") === "yes") dlTools.push("wget")
  if (pick("PY3") === "yes") dlTools.push("python3")
  checks.push({
    name: "下载工具",
    ok: dlTools.length > 0,
    detail: dlTools.length ? dlTools.join(" / ") : "缺 curl / wget / python3",
  })
  checks.push({ name: "qoderclicn", ok: hasCli, detail: hasCli ? (ver || "已安装") : "未安装" })
  checks.push({
    name: "settings.json",
    ok: settings === "yes",
    detail: settings === "yes" ? (baseUrl || "已存在，但没有 magpie provider") : "不存在",
  })
  checks.push({
    name: "远端→网关",
    ok: gw === "OK",
    detail: gw === "OK"
      ? probeBase
      : `${probeBase} ${gw || "未检测"}${gw.startsWith("FAIL") ? "（需隧道）" : ""}`,
  })

  return { ok: checks.every((c) => c.ok), checks, at: Date.now() }
}

// ── 部署：在远端装/配 qoderclicn ────────────────────────────────────────
// 官方安装脚本（Qoder CN）：curl -fsSL https://static.qoder.com.cn/qoder-cli-cn/install.sh | bash
async function deployQoderCli(srv, gatewayUrl, gatewayKey, onStep) {
  const steps = []
  const TOTAL = 4

  // 每完成一步就上报，页面据此画进度条
  const report = (name, ok, detail) => {
    steps.push({ step: name, ok, detail })
    if (typeof onStep === "function") {
      try { onStep({ index: steps.length, total: TOTAL, step: name, ok, detail }) } catch {}
    }
  }

  // 1. 环境检查（curl / wget / python3 任一即可下载安装脚本）
  const env = await runRemote(
    srv,
    "echo OS:$(. /etc/os-release 2>/dev/null && echo $ID); echo CURL:$(command -v curl || echo NONE); " +
      "echo WGET:$(command -v wget || echo NONE); echo PY:$(command -v python3 || echo NONE); echo HOME:$HOME",
    { timeoutMs: 25000 }
  )
  report("env", env.ok, env.ok ? env.out.replace(/\n/g, " ") : env.err.slice(-200))
  if (!env.ok) return { ok: false, steps }

  const hasCurl = /CURL:/.test(env.out) && !/CURL:NONE/.test(env.out)
  const hasWget = /WGET:/.test(env.out) && !/WGET:NONE/.test(env.out)
  const hasPy = /PY:/.test(env.out) && !/PY:NONE/.test(env.out)

  if (!hasCurl && !hasWget && !hasPy) {
    report("install", false, "远端没有 curl / wget / python3，无法下载安装脚本")
    return { ok: false, steps }
  }

  // 2. 官方安装脚本（自动选 amd64/arm64 原生二进制）
  //    远端常常没有 curl（实测 qdai 就没有），依次回退 wget / python3
  const INSTALL_URL = "https://static.qoder.com.cn/qoder-cli-cn/install.sh"
  let dl
  if (hasCurl) {
    dl = `curl -fsSL ${INSTALL_URL}`
  } else if (hasWget) {
    dl = `wget -qO- ${INSTALL_URL}`
  } else {
    dl = `python3 -c "import urllib.request,sys;sys.stdout.buffer.write(urllib.request.urlopen('${INSTALL_URL}',timeout=60).read())"`
  }
  // 下载全部成功后再执行；分别保留下载和安装退出码，避免 bash/tail 掩盖失败。
  const inst = await runRemote(srv, `script=$(${dl}) || exit $?\nprintf '%s\\n' "$script" | bash 2>&1`, { timeoutMs: 300000 })
  report("install", inst.ok, (inst.out || inst.err).slice(-500))

  // 3. 初始化网关配置：复用安全写入器，已有模型与有效默认不被重配覆盖。
  // 目录读取失败必须停止，不能把空列表写回；写入前备份并原子替换。
  if (!inst.ok) return { ok: false, steps }
  const cfg = await initializeRemoteModels(srv, { gatewayUrl, gatewayKey })
  report("settings", cfg.ok, cfg.ok
    ? `模型 ${cfg.configured?.length || 0} 个${cfg.backup ? "；备份 " + cfg.backup : "；已有配置保留"}`
    : (cfg.error || "安全写入未完成"))
  if (!cfg.ok) return { ok: false, steps }

  // 4. 验证版本
  const ver = await runRemote(
    srv,
    "export PATH=\"$HOME/.local/bin:$PATH\"; (qoderclicn --version || qodercn --version) 2>&1",
    { timeoutMs: 40000 }
  )
  report("verify", ver.ok, (ver.out || ver.err).slice(-160))

  return { ok: steps.every((s) => s.ok), steps }
}

// ── 后台轮询：执行页面提交的任务，把状态写进快照 ────────────────────────
let timer = null
let lastProbeAt = 0
const lastStatus = {}
let deployProgress = null
// 检测结果按服务器 id 存，并落盘 —— host 重启（改插件、magpie 重载）后仍在
let lastTests = {}
let lastDeploys = {}
let workerBusy = false
let taskStateError = ""
// 消费记录先落盘再操作远端，宿主重启后也不会自动重放部署。
// 历史数字时间戳仍识别；新记录同时包含服务器和 requestId。
let seenTestMarks = []
let seenDeployMarks = []
const lastSecretMarks = new Map()
const lastRemovedSecrets = new Set()
let activeBridgeKey = ""
let bridgeAttempt = null

function taskMark(job) {
  if (!job || typeof job.id !== "string" || !job.id || job.at == null || job.at === "" || !Number.isFinite(Number(job.at))) return null
  return JSON.stringify([String(job.id || ""), Number(job.at), String(job.requestId || "")])
}

function nextUnseenTask(queue, seen) {
  if (!Array.isArray(queue)) return null
  return queue.find((job) => {
    const mark = taskMark(job)
    // Numeric timestamps were persisted by previous releases; keep honoring them.
    return mark !== null && !seen.includes(mark) && !seen.includes(Number(job.at))
  }) || null
}

function rememberTask(seen, job) {
  const mark = taskMark(job)
  if (mark !== null && !seen.includes(mark)) seen.push(mark)
}

const TESTS_FILE = () => join(magpieConfigDir(), "qoder-ssh-tests.json")

function loadTests() {
  try {
    const p = TESTS_FILE()
    if (existsSync(p)) {
      const d = JSON.parse(readFileSync(p, "utf8"))
      const object = value => value && typeof value === "object" && !Array.isArray(value)
      if (!object(d) || !object(d.tests) || !Array.isArray(d.seenTests) || !Array.isArray(d.seenDeploys) || (d.deploys !== undefined && !object(d.deploys))) {
        throw new Error("invalid task ledger")
      }
      lastTests = d.tests
      lastDeploys = d.deploys || {}
      seenTestMarks = d.seenTests
      seenDeployMarks = d.seenDeploys
      // 启动时的 pending 仅说明原任务曾经开始，远端结果需重新检测。
      for (const [kind, results] of [["test", lastTests], ["deploy", lastDeploys]]) {
        for (const result of Object.values(results)) {
          if (result && result.status === "running") {
            result.status = "error"; result.ok = false; result.at = Date.now()
            if (kind === "test") result.checks = [{ name: "任务中断", ok: false, detail: "上次检测已中断，请重新检测" }]
            else result.steps = [{ step: "interrupted", ok: false, detail: "上次部署结果未确认，请先检测远端状态；此请求不会自动重放" }]
          }
        }
      }
    }
    taskStateError = ""
    return true
  } catch {
    taskStateError = "检测/部署记录读取失败，任务已暂停；请核查 qoder-ssh-tests.json 后重试"
    return false
  }
}

function saveTests() {
  const file = TESTS_FILE(), tmp = file + ".tmp"
  try {
    mkdirSync(dirname(file), { recursive: true })
    // 不能仅保留最后50项，否则旧队列在重启后会再次执行。
    writeFileSync(tmp, JSON.stringify({ tests: lastTests, deploys: lastDeploys, seenTests: seenTestMarks, seenDeploys: seenDeployMarks }, null, 2), { encoding: "utf8", mode: 0o600 })
    renameSync(tmp, file)
    taskStateError = ""
  } catch (error) {
    try { rmSync(tmp, { force: true }) } catch {}
    taskStateError = "检测/部署记录写入失败，任务已暂停；请核查存储后重试"
    throw error
  }
}

function beginTask(kind, job) {
  const results = kind === "test" ? lastTests : lastDeploys
  const seen = kind === "test" ? seenTestMarks : seenDeployMarks
  const before = results[job.id], count = seen.length
  rememberTask(seen, job)
  results[job.id] = { id: job.id, requestAt: job.at, requestId: job.requestId, at: Date.now(), status: "running", ok: null }
  try { saveTests() } catch (error) {
    seen.length = count
    if (before === undefined) delete results[job.id]
    else results[job.id] = before
    throw error
  }
}

function latestResult(results) {
  return Object.values(results).filter(result => result && result.status !== "running").sort((a, b) => (b.at || 0) - (a.at || 0))[0] || null
}

// options 写入会触发宿主重载；依赖远端回环网关的任务先恢复桥接，再消费收据。
function usesSelectedBridge(opts) {
  if (!opts.tunnel?.enabled || !opts.tunnel.serverId) return false
  const value = stripSlash(opts.deployUrl || opts.url || ENV_BASE)
  const match = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::(\d+))?(?:\/|$)/i.exec(value)
  if (!match) return false
  const port = Number(match[2]) || (value.startsWith("https:") ? 443 : 80)
  return port === (Number(opts.tunnel.remotePort) || 23426)
}

function maintainBridge(opts, servers, secrets) {
  const tcfg = opts.tunnel
  if (!tcfg?.enabled || !tcfg.serverId) {
    if (activeBridgeKey || bridgeAttempt) stopAllBridges()
    activeBridgeKey = ""; bridgeAttempt = null
    return null
  }
  const srvDef = servers.find(s => s.id === tcfg.serverId)
  const pwd = srvDef ? (secrets[srvDef.id] || {}).password : ""
  const ports = { remotePort: Number(tcfg.remotePort) || 23426, localPort: Number(tcfg.localPort) || 3425 }
  if (!srvDef || !pwd) {
    stopAllBridges(); activeBridgeKey = ""; bridgeAttempt = null
    return { running: false, id: tcfg.serverId, ...ports, error: srvDef ? "未设置密码" : "服务器不存在" }
  }
  const srv = { id: srvDef.id, host: srvDef.host, port: srvDef.port || 22, user: srvDef.user, password: pwd }
  const bridgeOptions = {
    ...ports, logFile: resolveLogFile(opts), apiKey: opts.key || undefined, model: opts.model || undefined,
    stripImages: opts.stripImages !== false,
    stripKeep: Number.isFinite(Number(opts.stripKeep)) ? Math.max(0, Math.trunc(Number(opts.stripKeep))) : 1,
  }
  // 键只覆盖「隧道身份」。模型/密钥/图片裁剪参数变了都不该重建隧道：
  // 每轮轮询只要 key 抖动一次，就会 stopAllBridges 把在途会话掐断。
  const key = createHash("sha256").update(JSON.stringify([
    srv.host, srv.port || 22, srv.user, srv.password ? srv.password.length : 0,
    ports.remotePort, ports.localPort,
  ])).digest("hex")
  if (key !== activeBridgeKey) {
    stopAllBridges(); activeBridgeKey = key; bridgeAttempt = null
  }
  let current = bridgeState(srvDef.id)
  if (!current.running && !current.starting) {
    // 失败状态留到下轮供等待任务领取明确回执，再按节流重试桥接。
    if (bridgeAttempt?.result?.running === false && Date.now() < bridgeAttempt.retryAt) current = bridgeAttempt.result
    else {
      if (!bridgeAttempt?.pending) {
        const attempt = { pending: true, result: null }
        bridgeAttempt = attempt
        const publish = result => {
          attempt.pending = false; attempt.result = result; attempt.retryAt = Date.now() + 15000
          if (bridgeAttempt !== attempt || activeBridgeKey !== key) return
          writeSnapshot({ at: Date.now(), tunnel: { ...result, id: srvDef.id, name: srvDef.name || srvDef.id, ...ports } })
        }
        Promise.resolve().then(() => {
          if (bridgeAttempt !== attempt || activeBridgeKey !== key) return { running: false }
          return startBridge(srvDef.id, srv, bridgeOptions)
        }).then(publish, error => publish({ running: false, error: "桥接启动失败: " + String(error?.message || error).slice(0, 240) }))
      }
      current = { running: false, starting: true, ...ports }
    }
  }
  return { ...current, id: srvDef.id, name: srvDef.name || srvDef.id, ...ports }
}

function startWorker(client) {
  if (timer) return
  hostConfigDir = client && typeof client.directory === "string" ? client.directory : null
  loadTests()
  let modelJobs = null
  let modelJobsError = ""
  let bridgeDependency = null
  const dependencyError = id => bridgeDependency && bridgeDependency.id === id && !bridgeDependency.running
    ? "网关桥接尚未就绪：" + (bridgeDependency.error || "等待超时，请确认隧道恢复后重新操作") : ""
  const modelStateFile = join(client && typeof client.directory === "string" ? client.directory : magpieConfigDir(), "qoder-ssh-models.json")
  try {
    modelJobs = createModelJobs({
      file: modelStateFile,
      read: (srv, connection) => dependencyError(srv.id)
        ? { ok: false, error: dependencyError(srv.id) } : readRemoteModels(srv, connection),
      apply: (srv, job, connection) => dependencyError(srv.id)
        ? { ok: false, error: dependencyError(srv.id) } : applyRemoteModels(srv, job, connection),
      onChange: (states) => {
        modelJobStates = states
        writeSnapshot({ at: Date.now() })
      },
    })
    modelJobStates = modelJobs.states()
  } catch (e) {
    modelJobsError = "模型任务状态无法读取，已禁止模型写入；请先核查 qoder-ssh-models.json"
    console.error("qoder-ssh:", modelJobsError)
  }
  console.log("qoder-ssh: worker started")

  timer = setInterval(async () => {
    // 防重入：一次检测/部署要几十秒，5 秒的 tick 会叠加成并发
    if (workerBusy) return
    workerBusy = true
    try {
      const opts = readOwnOptions()
      const servers = Array.isArray(opts.servers) ? opts.servers.filter(s => s && typeof s.id === "string" && s.id) : []
      if (taskStateError) loadTests()
      // 每个服务器保留最新一次凭据变更，连续增删不会覆盖尚未消费的单槽。
      // 兼容旧页面；保存成功后才缓存指纹，且在取本轮凭据快照之前完成全部写入。
      const pendingSecrets = new Map()
      for (const pending of [...(Array.isArray(opts.pendingSecrets) ? opts.pendingSecrets : []), opts.pendingSecret]) {
        if (pending && servers.some(s => s.id === pending.id)) pendingSecrets.set(pending.id, pending)
      }
      for (const id of lastSecretMarks.keys()) if (!pendingSecrets.has(id)) lastSecretMarks.delete(id)
      for (const pending of pendingSecrets.values()) {
        const mark = createHash("sha256").update(JSON.stringify([pending.id, pending.password || "", pending.at || ""])).digest("hex")
        if (mark !== lastSecretMarks.get(pending.id)) {
          setSecret(client, pending.id, pending.password || "")
          lastSecretMarks.set(pending.id, mark)
          lastProbeAt = 0
        }
      }
      const removed = new Set([...(Array.isArray(opts.removeSecrets) ? opts.removeSecrets : []), opts.removeSecret]
        .filter(id => typeof id === "string" && id && !servers.some(s => s.id === id)))
      for (const id of lastRemovedSecrets) if (!removed.has(id)) lastRemovedSecrets.delete(id)
      for (const id of removed) {
        if (!lastRemovedSecrets.has(id)) {
          removeSecret(client, id)
          lastRemovedSecrets.add(id)
        }
      }
      const secrets = readSecrets(client)
      const ids = servers.map((s) => s.id)
      const modelConnection = {
        gatewayUrl: stripSlash(opts.deployUrl || opts.url || ENV_BASE),
        gatewayKey: opts.deployKey || opts.key || ENV_KEY,
      }
      const needsBridge = usesSelectedBridge(opts)
      const maintainEarly = needsBridge || (!opts.tunnel?.enabled && (activeBridgeKey || bridgeAttempt))
      let tunnel = maintainEarly ? maintainBridge(opts, servers, secrets) : null
      bridgeDependency = needsBridge ? tunnel : null
      // 等待只延迟任务消费，worker 仍处理关闭/切换；超过75秒给出关联错误回执。
      const waitingForBridge = job => bridgeDependency?.starting && bridgeDependency.id === job?.id
        && Number.isFinite(Number(job.at)) && Date.now() - Number(job.at) < 75000
      writeSnapshot({
        at: Date.now(),
        ...(maintainEarly ? { tunnel } : {}),
        servers: servers.filter(Boolean).map((s) => ({ id: s.id, name: s.name || s.id, host: s.host, port: s.port || 22, user: s.user })),
        status: lastStatus, hasSecret: secretPresence(client, ids), testResults: lastTests,
        testResult: latestResult(lastTests), deployResults: lastDeploys, deployResult: latestResult(lastDeploys),
        taskStateError, modelTaskError: modelJobsError,
        gateway: { url: stripSlash(opts.url || ENV_BASE), keySet: !!(opts.key || ENV_KEY), deployUrl: modelConnection.gatewayUrl, deployKeySet: !!modelConnection.gatewayKey },
      })
      // 模型操作独立消费；本机桥接作为前置依赖恢复，其余服务器无需等待。
      // 所有 queue 条目按 requestId 消费，收据落独立文件，不回写 plugins.json。
      if (modelJobs) {
        try {
          const modelQueue = Array.isArray(opts.modelQueue) ? opts.modelQueue.filter(job => !waitingForBridge(job)) : opts.modelQueue
          const processed = await modelJobs.process(modelQueue, servers.filter(Boolean).map((s) => ({
            ...s, password: (secrets[s.id] || {}).password,
          })), modelConnection)
          modelJobsError = ""
          writeSnapshot({ modelTaskError: "" })
          if (processed) return
        } catch {
          modelJobsError = "模型任务状态或互斥暂被占用，未确认写入；请重试读取并核查任务状态文件"
          writeSnapshot({ modelTaskError: modelJobsError })
          // 模型通道失败不应阻断既有检测、部署和隧道维护。
        }
      }

      const status = {}
      // 全量探测节流：距上次超过 18 秒才重新探测所有服务器，
      // 否则沿用上次结果（队列任务仍然每个 tick 都处理，所以「测试」5 秒内有响应）
      const nowMs = Date.now()
      const fresh = !lastProbeAt || nowMs - lastProbeAt > 18000
      if (fresh) {
        lastProbeAt = nowMs
        for (const s of servers) {
          if (!s || !s.id || !s.host || !s.user) continue
          const srv = { host: s.host, port: s.port || 22, user: s.user, password: (secrets[s.id] || {}).password }
          if (!srv.password) {
            lastStatus[s.id] = { ok: false, error: "未设置密码", at: nowMs }
            continue
          }
          try {
            lastStatus[s.id] = { ...(await probeServer(srv)), at: Date.now() }
          } catch (e) {
            lastStatus[s.id] = { ok: false, error: String(e && e.message).slice(0, 200), at: Date.now() }
          }
        }
      }
      // 清掉已删除服务器的旧状态后再生成本轮副本。
      for (const k of Object.keys(lastStatus)) {
        if (!servers.some((s) => s.id === k)) delete lastStatus[k]
      }
      Object.assign(status, lastStatus)

      // 测试队列：页面点「测试」写进来的 —— 立即深度检测一台
      let testResult = latestResult(lastTests)
      const tq = Array.isArray(opts.testQueue) ? opts.testQueue : []
      const testJob = !taskStateError && nextUnseenTask(tq.filter(job => !waitingForBridge(job)), seenTestMarks)
      if (testJob) {
        const job = testJob
        beginTask("test", job)
        testResult = null
        const srvDef = servers.find((s) => s && s.id === job.id)
        if (srvDef) {
          const srv = {
            host: srvDef.host, port: srvDef.port || 22, user: srvDef.user,
            password: (secrets[srvDef.id] || {}).password,
          }
          if (dependencyError(job.id)) {
            testResult = { id: job.id, name: srvDef.name || srvDef.id, at: Date.now(), ok: false, checks: [{ name: "网关桥接", ok: false, detail: dependencyError(job.id) }] }
          } else if (srv.password) {
            console.log(`qoder-ssh: testing ${srvDef.name || srvDef.id}`)
            try {
              testResult = {
                id: job.id,
                name: srvDef.name || srvDef.id,
                ...(await testServer(
                  srv,
                  stripSlash(opts.deployUrl || opts.url || ENV_BASE),
                  opts.deployKey || opts.key || ENV_KEY
                )),
              }
            } catch (e) {
              testResult = {
                id: job.id, name: srvDef.name || srvDef.id, requestAt: job.at, at: Date.now(), ok: false,
                checks: [{ name: "测试异常", ok: false, detail: String(e && e.message).slice(0, 240) }],
              }
            }
          } else {
            testResult = {
              id: job.id, requestAt: job.at, at: Date.now(), ok: false,
              checks: [{ name: "密码", ok: false, detail: "未设置密码" }],
            }
          }
        } else {
          testResult = { id: job.id, at: Date.now(), ok: false, checks: [{ name: "服务器", ok: false, detail: "服务器已删除" }] }
        }
        Object.assign(testResult, { requestAt: job.at, requestId: job.requestId, status: testResult.ok ? "ready" : "error" })
        lastTests[job.id] = testResult
        saveTests()
        // 回执写独立文件，避免改 plugins.json 触发宿主重载。
      }

      // 部署队列：页面点「配置 qoderclicn」写进来的
      let deployResult = latestResult(lastDeploys)
      const queue = Array.isArray(opts.deployQueue) ? opts.deployQueue : []
      const deployJob = !taskStateError && nextUnseenTask(queue.filter(job => !waitingForBridge(job)), seenDeployMarks)
      if (deployJob) {
        const job = deployJob
        beginTask("deploy", job)
        deployResult = null
        const srvDef = servers.find((s) => s && s.id === job.id)
        if (srvDef) {
          const srv = {
            host: srvDef.host, port: srvDef.port || 22, user: srvDef.user,
            password: (secrets[srvDef.id] || {}).password,
          }
          if (dependencyError(job.id)) {
            deployResult = { id: job.id, name: srvDef.name || srvDef.id, at: Date.now(), ok: false, steps: [{ step: "bridge", ok: false, detail: dependencyError(job.id) }] }
          } else if (srv.password) {
            console.log(`qoder-ssh: deploying qoderclicn to ${srvDef.name || srvDef.id}`)
            // 进度：每完成一步就立刻写快照，页面 5 秒轮询能看到推进
            deployProgress = {
              id: job.id, name: srvDef.name || srvDef.id, requestAt: job.at, requestId: job.requestId,
              index: 0, total: 4, step: "准备中", ok: null, at: Date.now(),
            }
            writeSnapshot({ deploying: deployProgress })
            try {
              deployResult = {
                id: job.id,
                name: srvDef.name || srvDef.id,
                at: Date.now(),
                ...(await deployQoderCli(
                  srv,
                  stripSlash(opts.deployUrl || opts.url || ENV_BASE),
                  opts.deployKey || opts.key || ENV_KEY,
                  (p) => {
                    deployProgress = {
                      id: job.id, name: srvDef.name || srvDef.id, requestAt: job.at, requestId: job.requestId,
                      index: p.index, total: p.total, step: p.step, ok: p.ok, at: Date.now(),
                    }
                    writeSnapshot({
                      at: Date.now(),
                      servers: servers.map((s) => ({
                        id: s.id, name: s.name || s.id, host: s.host, port: s.port || 22, user: s.user,
                      })),
                      status,
                      hasSecret: secretPresence(client, ids),
                      deploying: deployProgress,
                      testResult,
                      log: readTail(resolveLogFile(opts), Number(opts.logLines) || 30),
                      gateway: {
                        url: stripSlash(opts.url || ENV_BASE),
                        keySet: !!(opts.key || ENV_KEY),
                        deployUrl: stripSlash(opts.deployUrl || opts.url || ENV_BASE),
                        deployKeySet: !!(opts.deployKey || opts.key || ENV_KEY),
                      },
                    })
                  }
                )),
              }
            } catch (e) {
              deployResult = { id: job.id, at: Date.now(), ok: false, steps: [{ step: "error", ok: false, detail: String(e && e.message).slice(0, 300) }] }
            } finally {
              deployProgress = null
            }
          } else {
            deployResult = { id: job.id, at: Date.now(), ok: false, steps: [{ step: "auth", ok: false, detail: "未设置密码" }] }
          }
        }
        if (!deployResult) deployResult = { id: job.id, ok: false, steps: [{ step: "server", ok: false, detail: "服务器已删除" }] }
        Object.assign(deployResult, { at: Date.now(), requestAt: job.at, requestId: job.requestId, status: deployResult.ok ? "ready" : "error" })
        lastDeploys[job.id] = deployResult
        saveTests()
        writeSnapshot({ deploying: null, deployResult, deployResults: lastDeploys })
      }

      // 前置依赖已在消费任务前维护；其余桥接保持普通轮询维护。
      if (!maintainEarly) tunnel = maintainBridge(opts, servers, secrets)
      else if (tunnel?.starting) {
        const current = bridgeState(tunnel.id)
        if (current.running) tunnel = { ...tunnel, ...current }
      }

      writeSnapshot({
        at: Date.now(),
        servers: servers.map((s) => ({
          id: s.id, name: s.name || s.id, host: s.host, port: s.port || 22, user: s.user,
        })),
        status,
        hasSecret: secretPresence(client, ids),
        deployResult,
        deployResults: lastDeploys,
        deploying: deployProgress,
        tunnel,
        testResult,
        testResults: lastTests,
        taskStateError,
        log: readTail(resolveLogFile(opts), Number(opts.logLines) || 30),
        gateway: {
          url: stripSlash(opts.url || ENV_BASE),
          keySet: !!(opts.key || ENV_KEY),
          deployUrl: stripSlash(opts.deployUrl || opts.url || ENV_BASE),
          deployKeySet: !!(opts.deployKey || opts.key || ENV_KEY),
        },
      })
    } catch (e) {
      console.error("qoder-ssh worker:", e && e.message)
      writeSnapshot({ at: Date.now(), taskStateError, deploying: deployProgress, testResults: lastTests, deployResults: lastDeploys })
    } finally {
      workerBusy = false
    }
  }, 5000)

  // 进程退出时清掉
  const stop = () => {
    if (timer) { clearInterval(timer); timer = null }
    stopAllBridges()
    activeBridgeKey = ""
    bridgeAttempt = null
  }
  process.once("exit", stop)
  process.once("SIGTERM", () => { stop(); process.exit(0) })
}

// ── 插件本体 ────────────────────────────────────────────────────────────
export const QoderSsh = async ({ client }, _options = {}) => {
  startWorker(client)
  // 纯管理插件：不注册任何 provider（网关桥接在 magpie-gateway 插件里）。
  return {}
}
