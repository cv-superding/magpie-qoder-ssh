// SSH 执行：调用系统 ssh 客户端（Windows 10+ / Linux / macOS 都自带），
// 用 SSH_ASKPASS 传密码，不引入额外 npm 依赖。
//
// 为什么不引 ssh2：magpie 装插件的 bun add 不跑 install scripts，带原生编译的包会失败；
// 系统 ssh 已经够用，也复用用户已有的 known_hosts/ssh_config。

import { spawn } from "node:child_process"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const isWin = process.platform === "win32"

function sshBin() {
  return "ssh"
}

/** 写一个临时 askpass 脚本，返回 { dir, env } */
function makeAskpass(password) {
  const dir = mkdtempSync(join(tmpdir(), "qoder-ssh-"))
  if (isWin) {
    // 固定脚本只读取数据文件；密码中的 & | % 引号等不参与 cmd 解析。
    const p = join(dir, "askpass.cmd")
    writeFileSync(join(dir, "password.txt"), `${password}\r\n`, "utf8")
    writeFileSync(p, '@echo off\r\ntype "%~dp0password.txt"\r\n', "utf8")
    return { dir, file: p, env: { SSH_ASKPASS: p, SSH_ASKPASS_REQUIRE: "force", DISPLAY: ":0" } }
  }
  const p = join(dir, "askpass.sh")
  // 单引号包裹，内部单引号转义
  const safe = String(password).replace(/'/g, `'\\''`)
  writeFileSync(p, `#!/bin/sh\nprintf '%s\\n' '${safe}'\n`, "utf8")
  chmodSync(p, 0o700)
  return { dir, file: p, env: { SSH_ASKPASS: p, SSH_ASKPASS_REQUIRE: "force", DISPLAY: ":0" } }
}

/**
 * 跑一条远端命令。
 * @param {{host:string,port?:number,user:string,password?:string}} srv
 * @param {string} remoteCmd
 * @param {{timeoutMs?:number, stdin?:string}} [opt]
 * @returns {Promise<{ok:boolean, code:number|null, out:string, err:string, ms:number}>}
 */
export function runRemote(srv, remoteCmd, opt = {}) {
  const timeoutMs = opt.timeoutMs ?? 25000
  const stdinData = typeof opt.stdin === "string" ? opt.stdin : ""
  const port = srv.port || 22
  const target = `${srv.user}@${srv.host}`

  const args = [
    "-p", String(port),
    "-o", "StrictHostKeyChecking=no",
    "-o", "UserKnownHostsFile=" + (isWin ? "NUL" : "/dev/null"),
    "-o", "PreferredAuthentications=password,keyboard-interactive",
    "-o", "PubkeyAuthentication=no",
    "-o", "NumberOfPasswordPrompts=1",
    "-o", "ConnectTimeout=12",
    "-o", "LogLevel=ERROR",
    target,
    remoteCmd,
  ]

  let ask = null
  if (srv.password) ask = makeAskpass(srv.password)

  const t0 = Date.now()
  return new Promise((resolve) => {
    let out = ""
    let err = ""
    let done = false
    const child = spawn(sshBin(), args, {
      env: { ...process.env, ...(ask ? ask.env : {}) },
      windowsHide: true,
    })

    const timer = setTimeout(() => {
      if (!done) {
        done = true
        try { child.kill("SIGKILL") } catch {}
        cleanup()
        resolve({ ok: false, code: null, out, err: err + "\n[timeout]", ms: Date.now() - t0 })
      }
    }, timeoutMs)

    function cleanup() {
      clearTimeout(timer)
      if (ask) { try { rmSync(ask.dir, { recursive: true, force: true }) } catch {} }
    }

    // 大段内容（如 Python 源码）走 stdin，避免 Windows OpenSSH 的命令行长度限制。
    // 远端命令用 sys.stdin.read() 读取；SSH 客户端把本地 stdin 转发到远端进程。
    if (stdinData) {
      try {
        child.stdin.on("error", () => {})
        child.stdin.end(stdinData)
      } catch {}
    } else {
      try { child.stdin.end() } catch {}
    }

    child.stdout.on("data", (b) => { out += b.toString("utf8") })
    child.stderr.on("data", (b) => { err += b.toString("utf8") })
    child.on("error", (e) => {
      if (done) return
      done = true
      cleanup()
      resolve({ ok: false, code: null, out, err: err + "\n" + e.message, ms: Date.now() - t0 })
    })
    child.on("close", (code) => {
      if (done) return
      done = true
      cleanup()
      resolve({ ok: code === 0, code, out, err, ms: Date.now() - t0 })
    })
  })
}

// 版本探测缓存：qoderclicn --version 会启动完整 CLI（约 1s CPU），并创建一个 run
// 日志目录。状态探测每 18 秒一次，如果每次都跑 --version，远端 logs/runs 会被
// 每 20 秒一条的探针记录撑爆（实测 3 万+ 个目录）。这里按二进制 mtime+size 缓存，
// 只在首次/升级后取一次版本；取版本时用临时 config-dir，避免污染真实日志。
const VERSION_TTL_MS = 6 * 60 * 60 * 1000
const VERSION_FAIL_TTL_MS = 5 * 60 * 1000
const versionCache = new Map()

function versionKey(srv, qoder) {
  return `${srv.user}@${srv.host}:${srv.port || 22}:${qoder}`
}

function cachedVersion(srv, qoder, stamp) {
  const hit = versionCache.get(versionKey(srv, qoder))
  if (!hit) return null
  if (Date.now() - hit.at > hit.ttl) return null
  if (stamp && stamp !== "NONE" && hit.stamp !== stamp) return null
  return hit
}

function rememberVersion(srv, qoder, stamp, version) {
  versionCache.set(versionKey(srv, qoder), {
    stamp: stamp || "NONE",
    version,
    at: Date.now(),
    ttl: version ? VERSION_TTL_MS : VERSION_FAIL_TTL_MS,
  })
}

function shellQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`
}

function versionCommand(qoder) {
  const q = shellQuote(qoder)
  return [
    'T=$(mktemp -d 2>/dev/null || echo /tmp/qoder-ssh-version-$$)',
    `V=$(${q} --version --config-dir "$T" 2>/dev/null | head -1)`,
    `[ -n "$V" ] || V=$(${q} --version 2>/dev/null | head -1)`,
    '[ -n "$T" ] && rm -rf "$T"',
    'echo "VERSION:"$V',
  ].join("; ")
}

function parseVersion(out) {
  const line = String(out || "").split("\n").reverse().find(l => /^\s*VERSION:/.test(l))
  let v = line ? line.replace(/^\s*VERSION:\s*/, "").trim() : ""
  if (!v) {
    const m = String(out || "").match(/\b(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/)
    v = m ? m[1] : ""
  }
  return v
}

/** 探测一台：连通性 + 系统信息 + qoderclicn 是否已装
 * opt.runRemote 仅用于测试注入；生产调用不传。
 */
export async function probeServer(srv, opt = {}) {
  const run = typeof opt.runRemote === "function" ? opt.runRemote : runRemote
  const cmd = [
    "echo 'HOSTNAME:'$(hostname 2>/dev/null)",
    "echo 'ARCH:'$(uname -m 2>/dev/null)",
    "echo 'OS:'$(. /etc/os-release 2>/dev/null && echo $PRETTY_NAME)",
    "echo 'HOME:'$HOME",
    "Q=$(command -v qoderclicn 2>/dev/null || ls -1 $HOME/.local/bin/qoderclicn 2>/dev/null || echo NONE); echo 'QODER:'$Q",
    "if [ \"$Q\" != NONE ]; then S=$(stat -Lc '%Y:%s' \"$Q\" 2>/dev/null || stat -Lf '%m:%z' \"$Q\" 2>/dev/null || echo NONE); else S=NONE; fi; echo 'QSTAMP:'$S",
  ].join("; ")
  const r = await run(srv, cmd, { timeoutMs: 30000 })

  const pick = (k) => {
    const m = r.out.match(new RegExp(`^${k}:(.*)$`, "m"))
    return m ? m[1].trim() : ""
  }
  const qoder = pick("QODER")
  const stamp = pick("QSTAMP")
  let version = ""
  if (qoder && qoder !== "NONE") {
    const hit = cachedVersion(srv, qoder, stamp)
    if (hit) {
      version = hit.version
    } else {
      const vr = await run(srv, versionCommand(qoder), { timeoutMs: 30000 })
      version = parseVersion(vr.out)
      // 取不到版本也缓存一小段时间，避免 CLI 异常时每 18 秒重试一次。
      rememberVersion(srv, qoder, stamp, version)
    }
  }
  return {
    ok: r.ok,
    ms: r.ms,
    hostname: pick("HOSTNAME"),
    arch: pick("ARCH"),
    os: pick("OS"),
    home: pick("HOME"),
    qoder,
    version,
    error: r.ok ? "" : (r.err || "").split("\n").filter(Boolean).slice(-2).join(" ").slice(0, 300),
  }
}
