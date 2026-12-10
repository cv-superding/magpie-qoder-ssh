import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"

test("宿主重载后无新任务也发布磁盘最新回执，旧中断提示不覆盖完成结果", async () => fixture(async file => {
  const make = await api(), snapshots = []
  const queue = [job("one", "reload")]
  writeFileSync(file, JSON.stringify({ seen: [JSON.stringify(["one", "reload"])], states: {
    one: { id: "one", requestId: "reload", action: "read", status: "loading" }
  } }))
  let calls = 0
  const worker = make({ file, now: () => 1001, read: async () => { calls++; return result }, apply: async () => { calls++; return result }, onChange: s => snapshots.push(s) })
  assert.equal(worker.states().one.status, "error")
  // 旧宿主在新实例启动后完成任务；或另一实例执行了更新的请求。
  for (const requestId of ["reload", "newer"]) {
    writeFileSync(file, JSON.stringify({ seen: [JSON.stringify(["one", "reload"])], states: {
      one: { ...result, id: "one", requestId, action: "read", status: "ready" }
    } }))
    assert.equal(await worker.process(queue, servers, {}), false)
    assert.equal(snapshots.at(-1)?.one.status, "ready")
    assert.equal(snapshots.at(-1)?.one.requestId, requestId)
  }
  assert.equal(calls, 0, "同步完成回执不得重放远端操作")
}))

// Breaks caught: ignoring the queue's second entry, accepting stale requests,
// replaying an apply after host restart, and issuing SSH before durable receipt.
const moduleUrl = new URL("../lib/model-jobs.mjs", import.meta.url)
async function api() {
  const mod = await import(moduleUrl).catch(() => ({}))
  assert.equal(typeof mod.createModelJobs, "function", "需要独立的模型任务执行器")
  return mod.createModelJobs
}
const servers = [{ id: "one", host: "fixture-one", user: "fixture" }, { id: "two", host: "fixture-two", user: "fixture" }]
const job = (id, requestId, action = "read") => ({ id, requestId, action, at: 1000, selectedIds: ["beta"], defaultModel: "beta", expectedRevision: "old" })
const result = { ok: true, revision: "new", configured: [{ model: "beta" }], available: [{ model: "beta" }], defaultModel: "beta", providerExists: true, catalogOk: true }
async function fixture(fn) {
  const dir = mkdtempSync(join(tmpdir(), "qoder-model-jobs-"))
  try { await fn(join(dir, "jobs.json")) } finally { rmSync(dir, { recursive: true, force: true }) }
}

test("逐项消费所有服务器任务，读取与应用互不串号，轮询不重复执行", async () => fixture(async file => {
  const make = await api(), calls = [], snapshots = []
  const worker = make({ file, now: () => 1001, read: async srv => { calls.push(["read", srv.host]); return result }, apply: async (srv, req) => { calls.push([req.action, srv.host, req.selectedIds]); return result }, onChange: state => snapshots.push(JSON.parse(JSON.stringify(state))) })
  const queue = [job("one", "a"), job("two", "b", "apply")]
  await worker.process(queue, servers, {}); await worker.process(queue, servers, {}); await worker.process(queue, servers, {})
  assert.deepEqual(calls, [["read", "fixture-one"], ["apply", "fixture-two", ["beta"]]])
  assert.equal(worker.states().one.requestId, "a"); assert.equal(worker.states().two.action, "apply")
  assert.equal(worker.states().two.status, "ready"); assert.equal(snapshots[0].one.status, "loading")
  assert.equal(snapshots[2].two.status, "applying")
}))

test("任务开始前持久化收据；新host不重复apply，未确认结果标记需重读", async () => fixture(async file => {
  const make = await api(); let release, enteredApply, calls = 0
  const started = new Promise(resolve => { enteredApply = resolve })
  const first = make({ file, now: () => 1001, read: async () => result, apply: () => { calls++; assert.match(readFileSync(file, "utf8"), /applying/); return new Promise(resolve => { release = resolve; enteredApply() }) } })
  const queue = [job("one", "danger", "apply")]
  const work = first.process(queue, servers, {})
  // 等真实进入远端操作（收据已落盘且锁已释放），事件循环一次迭代不保证该阶段完成。
  await Promise.race([started, work])
  assert.equal(typeof release, "function")
  try {
    const second = make({ file, now: () => 1002, read: async () => { calls++; return result }, apply: async () => { calls++; return result } })
    await second.process(queue, servers, {})
    assert.equal(calls, 1)
    assert.equal(second.states().one.status, "error"); assert.match(second.states().one.error, /重新读取/)
  } finally { release(result); await work }
  const third = make({ file, now: () => 1003, read: async () => result, apply: async () => { calls++; return result } })
  await third.process(queue, servers, {}); assert.equal(calls, 1)
}))

test("陈旧apply与不存在服务器都明确失败且不发远程命令", async () => fixture(async file => {
  const make = await api(); let calls = 0
  const worker = make({ file, now: () => 1000000, maxAgeMs: 90000, read: async () => { calls++; return result }, apply: async () => { calls++; return result } })
  await worker.process([job("one", "expired", "apply")], servers, {})
  assert.equal(worker.states().one.status, "error"); assert.match(worker.states().one.error, /过期/)
  await worker.process([{ ...job("gone", "new"), at: 1000000 }], servers, {})
  assert.match(worker.states().gone.error, /服务器/); assert.equal(calls, 0)
}))

test("任务异常不暴露凭据且不影响下一台；持久状态损坏时禁止执行", async () => fixture(async file => {
  const make = await api()
  const worker = make({ file, now: () => 1001, read: async () => { throw new Error("password=TOP_SECRET") }, apply: async () => result })
  await worker.process([job("one", "a")], servers, {})
  assert.equal(worker.states().one.status, "error"); assert.doesNotMatch(JSON.stringify(worker.states()), /TOP_SECRET/)
  await worker.process([job("two", "b", "apply")], servers, {})
  assert.equal(worker.states().two.status, "ready")
  writeFileSync(file, "broken JSON")
  let calls = 0
  assert.throws(() => make({ file, read: async () => { calls++ }, apply: async () => { calls++ } }), /状态/)
  assert.equal(calls, 0)
}))

test("两个不同状态文件的锁端口相撞时都不被误判为占用", async () => {
  const dir = mkdtempSync(join(tmpdir(), "qoder-model-lock-"))
  try {
    const make = await api()
    const slot = p => 40000 + createHash("sha256").update(p).digest().readUInt16BE(0) % 20000
    const first = join(dir, "a.json")
    let second = join(dir, "b0.json"), i = 0
    while (slot(second) !== slot(first)) second = join(dir, `b${++i}.json`)
    assert.equal(slot(second), slot(first), "两个状态文件必须落在同一候选端口，否则本用例无效")
    const calls = []
    const one = make({ file: first, now: () => 1001, read: async () => { calls.push("one"); return result }, apply: async () => result })
    const two = make({ file: second, now: () => 1001, read: async () => { calls.push("two"); return result }, apply: async () => result })
    // 顺序执行：若把“端口被别的文件占着”当成“本文件被占用”，第二个就会抛错。
    await one.process([job("one", "x")], servers, {})
    await two.process([job("two", "y")], servers, {})
    assert.deepEqual(calls.sort(), ["one", "two"])
    assert.equal(one.states().one.status, "ready"); assert.equal(two.states().two.status, "ready")
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("同一状态文件的锁只在写收据期间持有，写入完成后不再阻塞后续任务", async () => {
  const dir = mkdtempSync(join(tmpdir(), "qoder-model-lock-"))
  try {
    const make = await api()
    const file = join(dir, "jobs.json")
    const worker = make({ file, now: () => 1001, read: async () => result, apply: async () => result })
    await worker.process([job("one", "a")], servers, {})
    // 远程调用期间锁必须已释放，否则并发的第二台服务器会被无谓地判为占用。
    assert.equal(worker.states().one.status, "ready")
    await worker.process([job("two", "b", "apply")], servers, {})
    assert.equal(worker.states().two.status, "ready")
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("崩溃遗留文件锁不阻断新任务，OS互斥随子进程退出自动释放", async () => fixture(async file => {
  const make = await api(); let calls = 0
  writeFileSync(file + '.lock', '')
  // 子进程真的通过模块持有锁，再被 SIGKILL：验证 OS 句柄随进程死亡释放，而不是验证某个端口号。
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    const { createModelJobs } = await import(${JSON.stringify(new URL("../lib/model-jobs.mjs", import.meta.url).href)});
    const worker = createModelJobs({ file: ${JSON.stringify(file)}, read: () => new Promise(() => {}), apply: () => new Promise(() => {}) });
    worker.process([{ id: 'ghost', requestId: 'ghost', action: 'read', at: Date.now() }], [{ id: 'ghost', host: 'h', user: 'u' }], {});
    setTimeout(() => {}, 60000);
    console.log('HELD');
  `], { encoding: 'utf8' })
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('子进程未取得锁')), 20000)
    child.stdout.on('data', d => { if (String(d).includes('HELD')) { clearTimeout(timer); resolve() } })
    child.on('exit', code => { clearTimeout(timer); reject(new Error('子进程提前退出: ' + code)) })
  })
  child.kill('SIGKILL')
  await new Promise(resolve => child.on('exit', resolve))
  const worker = make({ file, now: () => 1001, read: async () => { calls++; return result }, apply: async () => result })
  await worker.process([job('one', 'recovered')], servers, {})
  assert.equal(calls, 1); assert.equal(worker.states().one.status, 'ready')
}))

test("同一请求与同一服务器连续动作只执行一次；不持久化SSH凭据", async () => fixture(async file => {
  const make = await api(); let calls = 0
  const worker = make({ file, now: () => 1001, read: async () => { calls++; return result }, apply: async () => { calls++; return result } })
  await worker.process([job("one", "a"), job("one", "a", "apply")], servers, { gatewayKey: "SECRET" })
  await worker.process([job("one", "a", "apply"), job("one", "b", "apply")], servers, { gatewayKey: "SECRET" })
  assert.equal(calls, 2); assert.equal(worker.states().one.requestId, "b")
  assert.doesNotMatch(readFileSync(file, "utf8"), /SECRET|fixture-one/)
}))
