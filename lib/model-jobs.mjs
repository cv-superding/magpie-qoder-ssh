// 独立模型任务：先落收据再发远程命令。重载后不重放结果不明的 apply。
import { existsSync, readFileSync, writeFileSync, renameSync, chmodSync, unlinkSync } from "node:fs"
import { randomUUID, createHash } from "node:crypto"
import { createServer, connect } from "node:net"

export function createModelJobs({ file, read, apply, onChange = () => {}, now = Date.now, maxAgeMs = 90000 }) {
  function load() {
    if (!existsSync(file)) return { seen: [], states: {} }
    try {
      const data = JSON.parse(readFileSync(file, "utf8"))
      if (!data || !Array.isArray(data.seen) || !data.states || typeof data.states !== "object" || Array.isArray(data.states)) throw new Error()
      return data
    } catch { throw new Error("模型任务状态损坏或无法读取；为防重复写入已停止，请先核查状态文件") }
  }
  function persist(data) {
    const temp = file + "." + randomUUID() + ".tmp"
    try { writeFileSync(temp, JSON.stringify(data), { mode: 0o600 }); chmodSync(temp, 0o600); renameSync(temp, file) }
    finally { if (existsSync(temp)) unlinkSync(temp) }
  }
  // loopback socket 是由 OS 管理的互斥句柄，进程死亡自动释放，无遗留锁文件。
  // 只绑定本机，不接收任务数据；连接者读到的仅是状态文件路径的摘要。
  const identity = () => createHash("sha256").update(file).digest("hex")
  const lockPort = attempt => 40000 + (createHash("sha256").update(file).digest().readUInt16BE(0) + attempt * 6151) % 20000
  // 端口是哈希选出来的，两个不同的状态文件可能撞到同一端口。此时必须区分
  // “同一个文件的锁真的被占用”和“别的文件的锁占了这条路”，否则会误报占用。
  async function lockOwner(port) {
    return new Promise(resolve => {
      const probe = connect({ host: "127.0.0.1", port })
      let text = ""
      const done = value => { probe.destroy(); resolve(value) }
      probe.setTimeout(1000, () => done(null))
      probe.on("data", chunk => { text += chunk })
      probe.on("error", () => done(null))
      probe.on("close", () => resolve(text.trim() || null))
    })
  }
  async function acquire() {
    const want = identity()
    for (let attempt = 0; attempt < 8; attempt++) {
      const port = lockPort(attempt)
      const lock = createServer(socket => { socket.end(want + "\n") })
      const failure = await new Promise(resolve => {
        lock.once("error", error => resolve(error))
        lock.listen({ host: "127.0.0.1", port, exclusive: true }, () => resolve(null))
      })
      if (!failure) return lock
      lock.close(() => {})
      // Windows 常把 40000–59999 的一段保留给 Hyper-V/NAT，绑定会得到 EACCES。
      // 那既不是“被占用”也不是配置错误，换下一个候选端口即可。
      if (failure.code === "EACCES" || failure.code === "EADDRNOTAVAIL") continue
      if (failure.code !== "EADDRINUSE") throw new Error("模型任务状态锁不可用，未提交远程操作；请稍后重新读取")
      if (await lockOwner(port) === want) throw new Error("模型任务状态正被占用，未提交远程操作；请稍后重新读取")
      // 撞到别的状态文件的锁：换下一个候选端口，绝不因此判定被占用。
    }
    throw new Error("模型任务状态锁不可用，未提交远程操作；请稍后重新读取")
  }
  async function locked(fn) {
    const lock = await acquire()
    try { return await fn() } finally { await new Promise(resolve => lock.close(resolve)) }
  }
  let data = load(), busy = false
  for (const state of Object.values(data.states)) {
    if (state.status === "loading" || state.status === "applying") {
      Object.assign(state, { ok: false, status: "error", error: "上次任务被中断，远端结果未确认，请重新读取；不会自动重复应用" })
    }
  }
  const notify = () => onChange(structuredClone(data.states))
  const requestKey = job => JSON.stringify([job.id, job.requestId])
  const validJob = job => job && typeof job.id === "string" && job.id.length > 0 && job.id.length <= 200 && typeof job.requestId === "string" && job.requestId.length > 0 && job.requestId.length <= 200
  return {
    states: () => structuredClone(data.states),
    async process(queue, servers, connection) {
      if (busy || !Array.isArray(queue)) return false
      busy = true
      let job
      try {
        await locked(() => {
          const current = load()
          // 留下当前实例对中断任务的可读提示，而不清除收据。
          for (const [id, state] of Object.entries(data.states)) {
            if (current.states[id]?.requestId === state.requestId && ["loading", "applying"].includes(current.states[id]?.status) && state.status === "error" && /中断/.test(state.error || "")) current.states[id] = state
          }
          data = current
          job = queue.find(j => validJob(j) && !data.seen.includes(requestKey(j)))
          if (!job) return
          data.seen.push(requestKey(job))
          Object.defineProperty(data.states, job.id, { value: { id: job.id, requestId: job.requestId, action: job.action, at: now(), status: job.action === "apply" ? "applying" : "loading" }, enumerable: true, configurable: true, writable: true })
          persist(data)
        })
        // 即使队列已全部消费，另一个宿主也可能刚写入完成回执。
        // 将重新加载的状态发布到页面，而不是永久保留启动时的中断快照。
        if (!job) { notify(); return false }
        notify()
        let result
        const srv = Array.isArray(servers) && servers.find(s => s && s.id === job.id)
        const age = now() - Number(job.at)
        if (!Number.isFinite(age) || age > maxAgeMs || age < -30000) result = { ok: false, error: "模型任务已过期，请重新读取后提交" }
        else if (!srv || !srv.host || !srv.user) result = { ok: false, error: "目标服务器不存在或连接信息不完整" }
        else if (job.action !== "read" && job.action !== "apply") result = { ok: false, error: "不支持的模型任务" }
        else {
          try { result = job.action === "read" ? await read(srv, connection) : await apply(srv, job, connection) }
          catch { result = { ok: false, error: "模型远程操作异常，结果未确认；请重新读取后再操作" } }
        }
        if (!result || typeof result !== "object") result = { ok: false, error: "模型任务未返回有效结果" }
        await locked(() => {
          data = load()
          data.states[job.id] = { ...result, id: job.id, requestId: job.requestId, action: job.action, at: now(), status: result.ok === true ? "ready" : "error" }
          persist(data)
        })
        notify()
        return true
      } finally { busy = false }
    },
  }
}
