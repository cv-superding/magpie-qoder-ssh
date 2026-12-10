import test from "node:test"
import assert from "node:assert/strict"
import { probeServer } from "../lib/ssh.mjs"

// 每次探测都启动完整 qoderclicn --version 会在远端 logs/runs 里生成一个 run 目录。
// 3.3.8 起按二进制 mtime+size 缓存版本，只有变化时才真正调用 CLI。
function fixture({ stamp = "1710000000:12345", version = "1.1.110" } = {}) {
  const calls = []
  const runRemote = async (_srv, cmd) => {
    calls.push(cmd)
    if (cmd.includes("QSTAMP")) {
      return {
        ok: true, code: 0, ms: 1, err: "",
        out: [
          "HOSTNAME:fixture", "ARCH:x86_64", "OS:Fixture Linux", "HOME:/root",
          "QODER:/root/.local/bin/qoderclicn", `QSTAMP:${stamp}`,
        ].join("\n") + "\n",
      }
    }
    if (cmd.includes("--version")) {
      return { ok: true, code: 0, ms: 1, err: "", out: `VERSION:${version}\n` }
    }
    return { ok: true, code: 0, ms: 1, out: "", err: "" }
  }
  return { calls, runRemote }
}

const server = (host) => ({ host, port: 22, user: "root" })

test("probeServer caches qoderclicn version and skips the CLI on the next poll", async () => {
  const f = fixture()
  const srv = server(`cache-${Date.now()}-${Math.random()}.fixture`)
  const first = await probeServer(srv, { runRemote: f.runRemote })
  const second = await probeServer(srv, { runRemote: f.runRemote })
  assert.equal(first.version, "1.1.110")
  assert.equal(second.version, "1.1.110")
  assert.equal(f.calls.filter(c => c.includes("--version")).length, 1, "同一二进制只应取一次版本")
  assert.equal(f.calls.filter(c => c.includes("QSTAMP")).length, 2, "每次探测仍应检查二进制指纹")
})

test("probeServer refreshes version when the binary fingerprint changes", async () => {
  const f = fixture({ stamp: "1710000000:12345" })
  const srv = server(`refresh-${Date.now()}-${Math.random()}.fixture`)
  const first = await probeServer(srv, { runRemote: f.runRemote })
  const next = fixture({ stamp: "1710009999:54321", version: "1.1.111" })
  const second = await probeServer(srv, { runRemote: next.runRemote })
  assert.equal(first.version, "1.1.110")
  assert.equal(second.version, "1.1.111")
  assert.equal(next.calls.filter(c => c.includes("--version")).length, 1)
})

test("version probe uses an isolated config dir and never writes the real runs dir", async () => {
  const f = fixture()
  const srv = server(`isolated-${Date.now()}-${Math.random()}.fixture`)
  await probeServer(srv, { runRemote: f.runRemote })
  const cmd = f.calls.find(c => c.includes("--version"))
  assert.ok(cmd.includes("--config-dir"), "版本探测应使用临时 config-dir")
  assert.ok(cmd.includes("rm -rf"), "临时 config-dir 应清理")
})
