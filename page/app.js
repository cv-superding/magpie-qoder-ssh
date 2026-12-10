// qoder-ssh 管理页逻辑。
// 页面沙箱 connect-src 'none'，没有 fetch —— 实时状态来自后端写的 snapshot.js，
// 用户操作用 magpie.options.set 写回 plugins.json，后端轮询执行。

/* global magpie */

function show(id, text) {
  const n = document.getElementById(id)
  if (n) n.textContent = text || ""
}

function el(tag, text, cls) {
  const n = document.createElement(tag)
  if (text !== undefined && text !== null) n.textContent = String(text)
  if (cls) n.className = cls
  return n
}

function snapshot() {
  return window.__QODER_SSH_SNAPSHOT__ || { at: 0, servers: [], status: {}, hasSecret: {}, gateway: {} }
}

function fmtAgo(ms) {
  if (!ms) return "从未"
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000))
  if (s < 60) return s + " 秒前"
  if (s < 3600) return Math.round(s / 60) + " 分钟前"
  return Math.round(s / 3600) + " 小时前"
}

// 重新加载 snapshot.js（加时间戳绕过缓存）
async function reloadSnapshot() {
  return new Promise((resolve) => {
    const s = document.createElement("script")
    s.src = "snapshot.js?" + Date.now()
    let timer
    const finish = () => {
      clearTimeout(timer)
      s.onload = s.onerror = null
      s.remove()
      resolve()
    }
    s.onload = s.onerror = finish
    document.head.appendChild(s)
    timer = setTimeout(finish, 1500)
  })
}

// ── options bridge 兼容层 ──────────────────────────────────────────────
// magpie 桌面客户端注入完整的 magpie.options；但 magpie web 视图（3431）里
// magpie 对象存在却**没有 options**，直接调 .get() 会抛 TypeError，导致
// refresh() 和所有按钮回调整体崩掉。这里统一探测，缺失时返回空对象，
// 页面改从 snapshot.js 读状态（后端每 5 秒写一次，数据齐全）。
function optionsApi() {
  const m = (typeof magpie !== "undefined" && magpie) || {}
  for (const c of [m.options, m.pluginOptions, m.page && m.page.options]) {
    if (c && typeof c.get === "function" && typeof c.set === "function") return c
  }
  return null
}

function optionsAvailable() {
  return !!optionsApi()
}

async function getOptions() {
  const api = optionsApi()
  if (!api) return {}
  try {
    return (await api.get()) || {}
  } catch {
    return {}
  }
}

// 串行读改写并限速；读取失败时不得以空配置覆盖原 options。
let lastSet = 0
let saveChain = Promise.resolve()
function saveOptions(patch) {
  const save = async () => {
    const api = optionsApi()
    if (!api) throw new Error("当前是 magpie web 视图，不支持修改配置；请在 magpie 桌面客户端里操作")
    const wait = 1000 - (Date.now() - lastSet)
    if (wait > 0) await new Promise((r) => setTimeout(r, wait))
    const cur = await api.get()
    if (!cur || typeof cur !== "object" || Array.isArray(cur)) throw new Error("读取 options 失败，未写入任何配置")
    // 在写链内部派生服务器增删，避免调用方提前读取的旧数组覆盖并发修改。
    const update = typeof patch === "function" ? await patch(cur) : patch
    if (!update || typeof update !== "object" || Array.isArray(update)) throw new Error("配置补丁格式错误")
    const next = { ...cur, ...update }
    for (const key of ["modelQueue", "testQueue", "deployQueue"]) {
      if (!Array.isArray(update[key]) || !update[key].length) continue
      const queue = Array.isArray(cur[key]) ? cur[key].filter(x => x && typeof x === "object") : []
      for (const request of update[key]) {
        if (!request || typeof request !== "object") continue
        const same = x => x.id === request.id && (key === "modelQueue" ? x.requestId === request.requestId : x.at === request.at)
        if (!queue.some(same)) queue.push(request)
      }
      next[key] = queue
    }
    // 旧凭据单槽迁移为每台服务器最多一个期望值；连续增删不会覆盖其他服务器。
    const secretKeys = ["pendingSecret", "pendingSecrets", "removeSecret", "removeSecrets"]
    if (secretKeys.some(key => key in cur || key in update)) {
      const secrets = new Map(), removals = new Set()
      const put = item => {
        if (item && typeof item.id === "string" && item.id && typeof item.password === "string") {
          secrets.set(item.id, { id: item.id, password: item.password, at: Number.isFinite(item.at) ? item.at : nextRequestAt() })
        }
      }
      for (const item of Array.isArray(cur.pendingSecrets) ? cur.pendingSecrets : []) put(item)
      put(cur.pendingSecret)
      for (const id of Array.isArray(cur.removeSecrets) ? cur.removeSecrets : []) if (typeof id === "string" && id) removals.add(id)
      if (typeof cur.removeSecret === "string" && cur.removeSecret) removals.add(cur.removeSecret)
      for (const id of removals) secrets.delete(id)
      for (const item of [...(Array.isArray(update.pendingSecrets) ? update.pendingSecrets : []), update.pendingSecret]) {
        put(item)
        if (item && secrets.has(item.id)) removals.delete(item.id)
      }
      for (const id of [...(Array.isArray(update.removeSecrets) ? update.removeSecrets : []), update.removeSecret]) {
        if (typeof id === "string" && id) { removals.add(id); secrets.delete(id) }
      }
      if (Array.isArray(update.servers)) {
        const previous = new Set(readServers(cur).map(server => server.id))
        for (const server of update.servers) if (server && !previous.has(server.id)) removals.delete(server.id)
      }
      next.pendingSecrets = [...secrets.values()]
      next.removeSecrets = [...removals]
      next.pendingSecret = null
      next.removeSecret = null
    }
    lastSet = Date.now()
    return api.set(next)
  }
  const result = saveChain.then(save)
  saveChain = result.catch(() => {})
  return result
}

// 正在检测的服务器 id：页面每 5 秒重绘，靠这个保住「检查中…」状态
const testingIds = new Set()
// 已提交部署、等后端接手的 id
const pendingDeploy = new Set()
const deployNotices = new Map()
const testNotices = new Map()
const deployRequests = new Map()
let lastRequestAt = 0
function nextRequestAt() {
  lastRequestAt = Math.max(Date.now(), lastRequestAt + 1)
  return lastRequestAt
}
function matchesRequest(result, id, at) {
  if (!result || (result.id && result.id !== id)) return false
  // 新版必须匹配原请求；旧后端只回退到不早于本次提交的完成时间。
  return result.requestAt != null ? result.requestAt === at : typeof result.at === "number" && result.at >= at
}
function taskResult(snap, type, id, at) {
  const byServer = snap[type + "Results"] && snap[type + "Results"][id]
  const finished = result => result && result.status !== "running" && result.ok !== null
  if (finished(byServer) && matchesRequest(byServer, id, at)) return byServer
  const single = snap[type + "Result"]
  return finished(single) && single.id === id && matchesRequest(single, id, at) ? single : null
}
function recordDeploymentResult(id, result) {
  if (result.ok === false) {
    const step = Array.isArray(result.steps) && result.steps.find(x => x && x.ok === false)
    deployNotices.set(id, "部署失败：" + (result.error || (step && step.detail) || "请查看日志"))
  } else {
    deployNotices.delete(id)
  }
}
async function checkServer(id) {
  if (testingIds.has(id)) return
  if (snapshot().taskStateError) {
    testNotices.set(id, snapshot().taskStateError)
    await refresh()
    return
  }
  testingIds.add(id)
  testNotices.delete(id)
  const at = nextRequestAt()
  try {
    await saveOptions({ testQueue: [{ id, at }] })
    let completed = false
    for (let i = 0; i < 15; i++) {
      await new Promise(r => setTimeout(r, 5000))
      await reloadSnapshot()
      if (snapshot().taskStateError) throw new Error(snapshot().taskStateError)
      if (taskResult(snapshot(), "test", id, at)) { completed = true; break }
    }
    if (!completed) testNotices.set(id, "检测结果尚未确认，请查看日志后重试。")
  } catch (e) {
    testNotices.set(id, "检测提交失败：" + (e && e.message || e))
  } finally {
    testingIds.delete(id)
    await refresh()
  }
}

function readServers(opts, snap) {
  // 优先 options；bridge 读不到时用快照兜底（快照里也带 servers）
  const fromOpts = Array.isArray(opts && opts.servers) ? opts.servers : null
  if (fromOpts) return fromOpts.slice()
  const s = snap || snapshot()
  return Array.isArray(s.servers) ? s.servers.slice() : []
}

function renderServers(servers, snap) {
  const box = document.getElementById("srv-list")
  if (!box) return
  box.textContent = ""
  show("srv-count", servers.length ? "(" + servers.length + ")" : "")

  if (!servers.length) {
    box.appendChild(el("p", "还没有服务器。展开下面「添加服务器」开始。", "empty"))
    return
  }

  for (const s of servers) {
    const st = (snap.status && snap.status[s.id]) || null
    const row = el("div", null, "srv")

    const dot = el("span", null, "dot " + (st ? (st.ok ? "ok" : "bad") : "unknown"))
    row.appendChild(dot)

    const main = el("div", null, "srv-main")
    main.appendChild(el("div", s.name || s.id, "srv-name"))
    main.appendChild(el("div", (s.user || "") + "@" + (s.host || "") + ":" + (s.port || 22), "srv-host"))

    if (st) {
      if (st.ok) {
        const bits = []
        if (st.os) bits.push(st.os)
        if (st.arch) bits.push(st.arch)
        if (bits.length) main.appendChild(el("div", bits.join(" · "), "srv-host"))
      } else if (st.error) {
        main.appendChild(el("div", st.error, "srv-err"))
      }
    }
    if (deployNotices.has(s.id)) main.appendChild(el("div", deployNotices.get(s.id), "srv-err"))
    if (testNotices.has(s.id)) main.appendChild(el("div", testNotices.get(s.id), "srv-err"))
    row.appendChild(main)

    // qoderclicn 是否已装
    if (st && st.ok) {
      const has = st.qoder && st.qoder !== "NONE"
      const badge = el("span", has ? (st.version && st.version !== "NONE" ? "qoderclicn " + st.version.slice(0, 18) : "qoderclicn 已装") : "未装 qoderclicn", "srv-badge " + (has ? "good" : "warn"))
      row.appendChild(badge)
    } else if (!snap.hasSecret[s.id]) {
      row.appendChild(el("span", "未设密码", "srv-badge warn"))
    }

    const acts = el("div", null, "srv-actions")

    // 该台的检测结果（按 id 存）与部署进度
    const tr = (snap.testResults || {})[s.id] || null
    const checking = testingIds.has(s.id) || !!(tr && tr.status === "running")
    const submittedAt = deployRequests.get(s.id)
    const dep = snap.deploying && snap.deploying.id === s.id && (submittedAt == null || matchesRequest(snap.deploying, s.id, submittedAt)) ? snap.deploying : null
    const hasCli = !!(tr && (tr.checks || []).some((c) => c.name === "qoderclicn" && c.ok))
    const hasCfg = !!(tr && (tr.checks || []).some((c) => c.name === "settings.json" && c.ok))

    // ── 主按钮：未检测 → 检测；检测缺东西 → 配置；都齐 → 重新配置 ──
    if (dep) {
      pendingDeploy.delete(s.id)
      // 配置中：进度条 + 禁用按钮
      const pct = dep.total ? Math.round((dep.index / dep.total) * 100) : 0
      const wrap = el("div", null, "prog-wrap")
      const bar = el("div", null, "prog-bar")
      bar.style.width = pct + "%"
      const track = el("div", null, "prog-track")
      track.appendChild(bar)
      wrap.appendChild(track)
      const label = {
        env: "检查环境", install: "下载安装", settings: "写入配置", verify: "验证版本",
      }[dep.step] || dep.step
      wrap.appendChild(el("div", `${dep.index}/${dep.total} ${label}`, "prog-label"))
      acts.appendChild(wrap)

      const btnBusy = el("button", "配置中…")
      btnBusy.disabled = true
      acts.appendChild(btnBusy)
    } else if (!tr || checking) {
      // 未检测过，或正在检测：按钮禁用，文案「检查中…」
      const busy = checking
      const btnCheck = el("button", busy ? "检查中…" : "检测", "primary")
      btnCheck.disabled = busy
      if (!busy) {
        btnCheck.addEventListener("click", async () => {
          if (testingIds.has(s.id)) return
          btnCheck.disabled = true
          btnCheck.textContent = "检查中…"
          try {
            await checkServer(s.id)
          } finally {
            btnCheck.disabled = false
          }
        })
      }
      acts.appendChild(btnCheck)
    } else {
      const label = hasCli && hasCfg ? "重新配置" : "配置 qoderclicn"
      const btnDeploy = el("button", pendingDeploy.has(s.id) ? "已提交…" : label, hasCli && hasCfg ? "" : "primary")
      btnDeploy.disabled = pendingDeploy.has(s.id)
      btnDeploy.addEventListener("click", async () => {
        if (pendingDeploy.has(s.id) || (snapshot().deploying && snapshot().deploying.id === s.id)) return
        if (snapshot().taskStateError) {
          deployNotices.set(s.id, snapshot().taskStateError)
          await refresh()
          return
        }
        pendingDeploy.add(s.id)
        const at = nextRequestAt()
        deployRequests.set(s.id, at)
        deployNotices.delete(s.id)
        modelManager.setDeployment(true)
        btnDeploy.disabled = true
        btnDeploy.textContent = "已提交…"
        try {
          await saveOptions({ deployQueue: [{ id: s.id, at }] })
          // 快速完成可能从未被页面观察到 deploying；完成回执同样可确认本次请求。
          let acknowledged = false
          for (let i = 0; i < 10; i++) {
            await new Promise((r) => setTimeout(r, 3000))
            await reloadSnapshot()
            const current = snapshot(), done = taskResult(current, "deploy", s.id, at)
            if (current.taskStateError) throw new Error(current.taskStateError)
            if (done) {
              acknowledged = true
              recordDeploymentResult(s.id, done)
              break
            }
            if (matchesRequest(current.deploying, s.id, at)) { acknowledged = true; break }
          }
          if (!acknowledged) deployNotices.set(s.id, "未确认部署结果，请查看检测结果或日志，勿重复提交。")
        } catch (e) {
          deployNotices.set(s.id, "部署提交失败：" + (e && e.message))
        } finally {
          pendingDeploy.delete(s.id)
          await refresh()
        }
      })
      acts.appendChild(btnDeploy)

      // 次要：重新检测
      const btnRecheck = el("button", "重检")
      btnRecheck.addEventListener("click", async () => {
        if (testingIds.has(s.id)) return
        btnRecheck.disabled = true
        btnRecheck.textContent = "…"
        try {
          await checkServer(s.id)
        } finally {
          btnRecheck.disabled = false
          btnRecheck.textContent = "重检"
        }
      })
      acts.appendChild(btnRecheck)
    }

    const btnModels = el("button", "管理模型")
    btnModels.addEventListener("click", () => openModels(s))
    acts.appendChild(btnModels)

    const btnDel = el("button", "删除", "danger")
    btnDel.addEventListener("click", async () => {
      if (!confirm("删除服务器 " + (s.name || s.id) + " ？（同时清除它的密码）")) return
      btnDel.disabled = true
      try {
        await saveOptions(cur => ({ servers: readServers(cur).filter(x => x.id !== s.id), removeSecret: s.id }))
        await refresh()
      } finally {
        btnDel.disabled = false
      }
    })
    acts.appendChild(btnDel)

    row.appendChild(acts)
    box.appendChild(row)
  }
}

let modelServer = null
let modelServerIds = null
let modelRenderKey = ""
const modelPositions = new Map()
function modelServerExists(id) {
  return modelServerIds ? modelServerIds.has(id) : readServers(null, snapshot()).some(s => s.id === id)
}
function modelRequestError(id) {
  if (snapshot().modelTaskError) return "模型任务不可用：" + snapshot().modelTaskError
  return modelServerExists(id) ? "" : "此服务器已删除，不能读取或应用模型"
}
const modelManager = window.QoderModelManager.createController({
  saveOptions, optionsAvailable, requestError: modelRequestError,
  onChange: (id) => { if (modelServer && modelServer.id === id) renderModels() },
})

function rememberModelScroll() {
  if (!modelServer) return
  const catalog = document.getElementById("model-catalog")
  const selected = document.getElementById("model-selected")
  if (catalog || selected) modelPositions.set(modelServer.id, { catalog: catalog ? catalog.scrollTop : 0, selected: selected ? selected.scrollTop : 0 })
}

async function openModels(server) {
  if (!modelServerExists(server.id)) return false
  rememberModelScroll()
  modelServer = server
  modelRenderKey = ""
  renderModels()
  const opening = modelManager.open(server.id, snapshot().modelStates)
  renderModels()
  // 只响应显式打开；不等待 bridge 提交，也不在轮询或读取完成时重新定位。
  const title = document.getElementById("model-title")
  if (title) {
    title.focus({ preventScroll: true })
    const reducedMotion = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches
    title.scrollIntoView({ behavior: reducedMotion ? "instant" : "smooth", block: "start" })
  }
  await opening
}

function renderModels() {
  const panel = document.getElementById("model-manager")
  if (!panel || !modelServer) return
  if (!modelServerExists(modelServer.id)) {
    rememberModelScroll(); panel.hidden = true; panel.textContent = ""
    modelServer = null; modelRenderKey = ""
    return
  }
  const id = modelServer.id, s = modelManager.state(id), r = s.result
  const writable = optionsAvailable(), busy = !!s.pending, locked = busy || !writable
  const requestError = modelRequestError(id)
  const key = id + ":" + s.version + ":" + writable + ":" + (modelServer.name || id) + ":" + requestError
  if (key === modelRenderKey) return
  const sameServer = panel.dataset.serverId === id
  if (sameServer) rememberModelScroll()
  const active = document.activeElement
  const focus = sameServer && active && panel.contains(active) && active.id
  const cursor = focus && [active.selectionStart, active.selectionEnd]
  modelRenderKey = key
  panel.dataset.serverId = id
  panel.hidden = false
  const button = (parent, text, handler, disabled, cls) => {
    const node = el("button", text, cls)
    node.type = "button"; node.disabled = !!disabled
    node.addEventListener("click", handler); parent.appendChild(node)
    return node
  }
  let title = sameServer && document.getElementById("model-title")
  if (title && title.parentNode.parentNode === panel) {
    // 保留标题及收起按钮的节点，异步状态更新不会移走已在标题上的焦点。
    for (const child of Array.from(panel.children)) if (child !== title.parentNode) child.remove()
  } else {
    panel.textContent = ""
    const header = el("div", null, "model-heading")
    title = el("h2"); title.id = "model-title"; title.tabIndex = -1
    header.appendChild(title)
    button(header, "收起", () => { rememberModelScroll(); panel.hidden = true; modelServer = null; modelRenderKey = "" })
    panel.appendChild(header)
  }
  title.textContent = "模型管理 · " + (modelServer.name || id)
  panel.appendChild(el("p", "仅修改这台服务器的网关模型列表，不会安装 CLI，也不会修改其他服务器。", "hint"))
  if (!writable) panel.appendChild(el("p", "只读模式：options bridge 不可用。可查看已保存快照；读取和应用请使用 magpie 桌面客户端。", "model-warning"))
  if (requestError) panel.appendChild(el("p", requestError, "model-warning"))

  const actions = el("div", null, "model-actions")
  button(actions, s.error ? "重试读取" : "重新读取", () => modelManager.read(id), locked || !!requestError)
  if (r) button(actions, "还原草稿", () => modelManager.reset(id), locked || !modelManager.diff(id).dirty)
  panel.appendChild(actions)
  if (s.reloadConfirm) {
    const confirm = el("div", null, "model-warning model-actions")
    confirm.appendChild(el("span", "草稿尚未应用。确认重新读取并以远端状态替换草稿？"))
    button(confirm, "确认重新读取", () => modelManager.read(id, true), locked || !!requestError)
    button(confirm, "保留草稿", () => modelManager.cancelRead(id))
    panel.appendChild(confirm)
  }
  const feedback = el("div", null, "model-feedback")
  feedback.setAttribute("role", "status"); feedback.setAttribute("aria-live", "polite")
  if (s.pending) feedback.appendChild(el("p", s.pending.submitting ? "正在提交请求…" : s.pending.action === "apply" ? "正在应用远端模型配置…请勿重复提交。" : "正在读取远端配置与网关模型目录…", "hint"))
  if (s.error) feedback.appendChild(el("p", s.error, "srv-err"))
  if (s.notice) feedback.appendChild(el("p", s.notice, "model-notice"))
  panel.appendChild(feedback)
  if (!r) {
    panel.appendChild(el("p", s.pending ? "读取完成后显示模型数量和列表。" : "尚无已保存的模型快照，请读取远端状态。", "empty"))
    return
  }

  const configured = Array.isArray(r.configured) ? r.configured : []
  const available = Array.isArray(r.available) ? r.available : []
  panel.appendChild(el("p", (busy ? "上次读取：" : "") + "已配置 " + configured.length + " · " + (r.catalogOk === true ? "网关可用 " + available.length : "目录状态未确认") + " · 草稿已选 " + s.selectedIds.length, "model-summary"))
  if (!r.providerExists) panel.appendChild(el("p", "请先配置 qoderclicn/网关 provider。模型管理不会自动安装或创建 provider。", "model-warning"))
  if (r.catalogOk !== true) panel.appendChild(el("p", "网关目录读取失败：" + (r.catalogError || "目录状态未确认，请重新读取") + "。保留远端已配置模型，暂不可应用。", "model-warning"))
  if (r.baseUrl) panel.appendChild(el("p", "网关：" + r.baseUrl, "hint model-wrap"))
  if (r.globalDefault) panel.appendChild(el("p", "当前全局默认：" + r.globalDefault, "hint model-wrap"))

  const tools = el("div", null, "row model-tools")
  const searchLabel = el("label", "搜索名称或 ID", "grow")
  const search = el("input"); search.id = "model-search"; search.type = "search"; search.placeholder = "模型名称 / ID"; search.value = s.search
  search.addEventListener("input", () => modelManager.setSearch(id, search.value))
  searchLabel.appendChild(search); tools.appendChild(searchLabel)
  const filterLabel = el("label", "筛选")
  const filter = el("select"); filter.id = "model-filter"
  for (const [value, text] of [["all", "全部"], ["selected", "已选"], ["added", "待添加"], ["removed", "待移除"]]) {
    const option = el("option", text); option.value = value; filter.appendChild(option)
  }
  filter.value = s.filter; filter.addEventListener("change", () => modelManager.setFilter(id, filter.value))
  filterLabel.appendChild(filter); tools.appendChild(filterLabel); panel.appendChild(tools)
  const visible = modelManager.visible(id), all = modelManager.all(id)
  const batch = el("div", null, "model-actions")
  batch.appendChild(el("span", "当前结果 " + visible.length, "hint"))
  button(batch, "勾选当前结果", () => modelManager.bulk(id, true), locked || !visible.length)
  button(batch, "取消当前结果", () => modelManager.bulk(id, false), locked || !visible.length)
  panel.appendChild(batch)

  const columns = el("div", null, "model-columns")
  const catalogColumn = el("div", null, "model-column")
  catalogColumn.appendChild(el("h3", "模型目录"))
  const catalog = el("div", null, "model-list"); catalog.id = "model-catalog"
  if (!visible.length) catalog.appendChild(el("p", "当前搜索或筛选没有匹配模型。", "empty"))
  for (const item of visible) {
    const row = el("label", null, "model-item")
    const check = el("input"); check.type = "checkbox"; check.checked = item.selected; check.disabled = locked
    check.setAttribute("aria-label", "选择模型 " + item.model)
    check.addEventListener("change", () => modelManager.select(id, item.model, check.checked)); row.appendChild(check)
    const info = el("div", null, "model-info")
    info.appendChild(el("div", item.displayName || item.model, "model-name"))
    info.appendChild(el("div", item.model, "model-id"))
    const tags = []
    if (item.catalogUnknown) tags.push("目录状态未确认")
    else if (item.missing) tags.push("网关暂未返回")
    if (item.selected && !item.configured) tags.push("待添加")
    if (!item.selected && item.configured) tags.push("待移除")
    if (tags.length) info.appendChild(el("div", tags.join(" · "), "model-tags"))
    const meta = []
    if (item.contextWindow) meta.push("上下文 " + item.contextWindow)
    if (Array.isArray(item.capabilities)) meta.push(item.capabilities.join(" / "))
    else if (item.capabilities && typeof item.capabilities === "object") {
      const capabilities = item.capabilities, thinking = capabilities.thinking
      const names = Object.keys(capabilities).filter(x => x !== "thinking" && capabilities[x])
      if (thinking === true || (thinking && (thinking.supportsEffort === true || (Array.isArray(thinking.modes) && thinking.modes.some(mode => typeof mode === "string" && mode.trim() && mode !== "disabled"))))) names.push("思考")
      if (names.length) meta.push(names.join(" / "))
    }
    if (meta.length) info.appendChild(el("div", meta.join(" · "), "model-meta"))
    row.appendChild(info); catalog.appendChild(row)
  }
  catalogColumn.appendChild(catalog); columns.appendChild(catalogColumn)
  const selectedColumn = el("div", null, "model-column")
  const selectedHeading = el("div", null, "model-heading")
  selectedHeading.appendChild(el("h3", "已选 " + s.selectedIds.length + "（草稿）"))
  button(selectedHeading, "清空全部", () => modelManager.clear(id), locked || !s.selectedIds.length, "danger")
  selectedColumn.appendChild(selectedHeading)
  const selected = el("div", null, "model-list"); selected.id = "model-selected"
  if (!s.selectedIds.length) selected.appendChild(el("p", "尚未选择模型。清空远端列表需要下方显式确认。", "empty"))
  for (const model of s.selectedIds) {
    const item = all.find(x => x.model === model) || { model }
    const row = el("div", null, "model-item")
    const info = el("div", null, "model-info")
    info.appendChild(el("div", (item.displayName || model) + (s.defaultModel === model ? " · 默认" : ""), "model-name"))
    info.appendChild(el("div", model, "model-id"))
    if (item.catalogUnknown) info.appendChild(el("div", "目录状态未确认", "model-tags"))
    else if (item.missing) info.appendChild(el("div", "网关暂未返回", "model-tags"))
    row.appendChild(info); button(row, "移除", () => modelManager.select(id, model, false), locked, "danger")
    selected.appendChild(row)
  }
  selectedColumn.appendChild(selected); columns.appendChild(selectedColumn); panel.appendChild(columns)

  const defaults = el("div", null, "row model-default")
  const defaultLabel = el("label", "默认模型（仅限已选）", "grow")
  const defaultSelect = el("select"); defaultSelect.id = "model-default"; defaultSelect.disabled = locked || !s.selectedIds.length
  const placeholder = el("option", "请选择默认模型"); placeholder.value = ""; defaultSelect.appendChild(placeholder)
  for (const model of s.selectedIds) {
    const item = all.find(x => x.model === model)
    const option = el("option", item && item.displayName ? item.displayName + " · " + model : model); option.value = model; defaultSelect.appendChild(option)
  }
  defaultSelect.value = s.defaultModel
  defaultSelect.addEventListener("change", () => modelManager.setDefault(id, defaultSelect.value))
  defaultLabel.appendChild(defaultSelect); defaults.appendChild(defaultLabel); panel.appendChild(defaults)
  if (s.selectedIds.length && !s.selectedIds.includes(s.defaultModel)) panel.appendChild(el("p", "默认模型已移除或尚未设置，请选择替代默认后再应用；不会自动改选。", "model-warning"))
  if (!s.selectedIds.length) {
    const confirm = el("div", null, "model-warning model-actions")
    const label = el("label", null, "model-check")
    const check = el("input"); check.type = "checkbox"; check.checked = s.allowEmpty; check.disabled = locked
    check.addEventListener("change", () => modelManager.confirmEmpty(id, check.checked)); label.appendChild(check)
    label.appendChild(el("span", "我确认清空这台服务器的全部网关模型及其 provider 默认模型")); confirm.appendChild(label)
    button(confirm, "取消清空", () => s.beforeClear ? modelManager.cancelClear(id) : modelManager.reset(id), locked)
    panel.appendChild(confirm)
  }
  const diff = modelManager.diff(id), preview = el("div", null, "model-diff")
  preview.appendChild(el("h3", "待应用差异"))
  preview.appendChild(el("div", "新增（" + diff.added.length + "）：" + (diff.added.join("、") || "无"), "model-wrap"))
  preview.appendChild(el("div", "移除（" + diff.removed.length + "）：" + (diff.removed.join("、") || "无"), "model-wrap"))
  preview.appendChild(el("div", "默认：" + (diff.previousDefault || "未设置") + (diff.defaultChanged ? " → " + (diff.defaultModel || "未设置") : "（不变）"), "model-wrap"))
  preview.appendChild(el("div", "全局默认：" + (diff.previousGlobalDefault || "未设置") + (diff.globalDefaultChanged ? " → " + (diff.globalDefault || "未设置") : "（不变）"), "model-wrap"))
  panel.appendChild(preview)
  if (s.selectedIds.length && diff.globalRemoved) {
    const label = el("label", null, "model-warning model-check")
    const check = el("input"); check.type = "checkbox"; check.checked = !!s.allowGlobalDefaultChange; check.disabled = locked
    check.addEventListener("change", () => modelManager.confirmGlobalDefault(id, check.checked))
    label.appendChild(check)
    label.appendChild(el("span", "我确认移除原全局默认，并替换为 " + (diff.globalDefault || "上方选择的默认模型")))
    panel.appendChild(label)
  }
  const footer = el("div", null, "model-actions")
  const reason = modelManager.guard(id)
  button(footer, busy && s.pending.action === "apply" ? "应用中…" : "应用到此服务器", () => modelManager.apply(id), !!reason, "primary")
  if (reason) footer.appendChild(el("span", reason, "hint model-wrap"))
  panel.appendChild(footer)
  panel.appendChild(el("p", "应用会校验远端版本并先备份；完成后请重开 CLI 会话。未应用草稿仅保留在当前页面。", "hint"))
  const position = modelPositions.get(id)
  if (position) { catalog.scrollTop = position.catalog; selected.scrollTop = position.selected }
  const restoreFocus = focus && document.getElementById(focus)
  if (restoreFocus && restoreFocus !== active && panel.contains(restoreFocus)) {
    restoreFocus.focus({ preventScroll: true })
    if (cursor && cursor[0] != null && typeof restoreFocus.setSelectionRange === "function") restoreFocus.setSelectionRange(cursor[0], cursor[1])
  }
}

async function refresh() {
  const opts = await getOptions()
  const snap = snapshot()
  const servers = readServers(opts, snap)
  for (const [id, at] of deployRequests) {
    const done = taskResult(snap, "deploy", id, at)
    if (done) recordDeploymentResult(id, done)
  }
  modelServerIds = new Set(servers.map(s => s.id))
  modelManager.receive(snap.modelStates)
  modelManager.tick()
  modelManager.setDeployment(!!snap.deploying || pendingDeploy.size > 0)
  if (modelServer) {
    const server = readServers(opts, snap).find(s => s.id === modelServer.id)
    if (server) modelServer = server
    renderModels()
  }

  const depUrlInput = document.getElementById("dep-url")
  const depKeyInput = document.getElementById("dep-key")
  if (depUrlInput && !depUrlInput.dataset.touched) {
    depUrlInput.value = opts.deployUrl || (snap.gateway && snap.gateway.deployUrl) || ""
  }
  if (depKeyInput && !depKeyInput.dataset.touched && opts.deployKey) {
    depKeyInput.value = opts.deployKey
  }

  renderServers(servers, snap)
  renderTestResult(snap.testResult, servers)
  renderTunnel(snap.tunnel, opts, servers)
  renderLog(snap.log, opts)

  // 日志设置回填
  const ll = document.getElementById("log-lines")
  const lf = document.getElementById("log-file")
  if (ll && !ll.dataset.touched) ll.value = String(opts.logLines || 30)
  if (lf && !lf.dataset.touched) {
    lf.value = opts.logFile || (snap.log && snap.log.file) || ""
  }

  show("snap-at", optionsAvailable()
    ? (snap.at ? "后端快照：" + fmtAgo(snap.at) : "等待后端第一次探测…")
    : "只读模式（web 视图）｜快照：" + (snap.at ? fmtAgo(snap.at) : "加载中"))
}

// 隧道面板
function renderTunnel(tun, opts, servers) {
  const sel = document.getElementById("tun-srv")
  const btn = document.getElementById("tun-toggle")
  const state = document.getElementById("tun-state")
  const info = document.getElementById("tun-info")
  if (!sel || !btn) return

  // options 读不到时，用快照里的隧道运行状态兜底（至少有 serverId/端口）
  const cfg = (opts && opts.tunnel) || (tun ? {
    serverId: tun.id || tun.serverId,
    remotePort: tun.remotePort,
    localPort: tun.localPort,
    enabled: !!tun.running,
  } : {})

  // 服务器下拉（保留当前选择）
  const want = sel.dataset.touched ? sel.value : cfg.serverId || sel.value
  sel.textContent = ""
  for (const s of servers) {
    const o = el("option", s.name || s.id)
    o.value = s.id
    sel.appendChild(o)
  }
  if (want && servers.some((s) => s.id === want)) sel.value = want

  const rp = document.getElementById("tun-rport")
  const lp = document.getElementById("tun-lport")
  if (rp && !rp.dataset.touched) rp.value = String(cfg.remotePort || 23425)
  if (lp && !lp.dataset.touched) lp.value = String(cfg.localPort || 3426)

  const strip = document.getElementById("tun-strip")
  const keep = document.getElementById("tun-strip-keep")
  if (strip && !strip.dataset.touched) strip.checked = cfg.stripImages !== false
  if (keep && !keep.dataset.touched) keep.value = String(cfg.stripKeep === 0 ? 0 : (cfg.stripKeep || 1))
  if (keep) keep.disabled = !!strip && !strip.checked

  const running = !!(tun && tun.running)
  const enabled = !!cfg.enabled
  btn.textContent = enabled ? "停止隧道" : "启动隧道"
  btn.className = enabled ? "" : "primary"

  if (!tun) {
    show("tun-state", enabled ? "启动中…" : "未启用")
    info.textContent = ""
  } else if (tun.starting) {
    show("tun-state", tun.error ? "重连中…" : "连接中…")
    info.textContent = tun.error || "正在等待网关桥接就绪…"
  } else if (running) {
    const tag = tun.external ? "（远端已有隧道，非本插件启动）" : ""
    show("tun-state", "运行中 " + tag)
    info.textContent = `远端 127.0.0.1:${tun.remotePort || "?"} → 本机 127.0.0.1:${tun.localPort || "?"}`
      + (tun.pid ? `　pid ${tun.pid}` : "")
      + (cfg.stripImages === false ? "　上行图片裁剪：关闭" : `　上行图片裁剪：保留最新 ${cfg.stripKeep === 0 ? 0 : (cfg.stripKeep || 1)} 张`)
  } else {
    show("tun-state", tun.error ? "失败：" + tun.error : "已停止")
    info.textContent = ""
  }
}

// 运行日志
function renderLog(log, opts) {
  const view = document.getElementById("log-view")
  const meta = document.getElementById("log-meta")
  if (!view) return

  if (!log) {
    view.textContent = "（后端还没读日志）"
    if (meta) meta.textContent = ""
    return
  }
  if (log.error) {
    view.textContent = "读取失败：" + log.error
    if (meta) meta.textContent = "文件：" + (log.file || "未设置") + "　可在上面填绝对路径"
    return
  }
  const lines = Array.isArray(log.lines) ? log.lines : []
  view.textContent = lines.length ? lines.join("\n") : "（日志为空）"
  // 自动滚到底
  view.scrollTop = view.scrollHeight
  if (meta) {
    const size = log.size ? (log.size / 1024).toFixed(1) + " KB" : "?"
    meta.textContent = `${log.file}　共 ${log.total ?? "?"} 行 / ${size}　显示最后 ${lines.length} 行`
  }
}

// 测试结果：按服务器逐项列出检查结论
function renderTestResult(trOrAll, servers = readServers(null, snapshot())) {
  const box = document.getElementById("test-result")
  if (!box) return
  box.textContent = ""

  // 历史回执保留在快照/账本；页面只投影当前服务器，名称也以当前配置为准。
  const results = snapshot().testResults || {}
  for (const server of servers) {
    const tr = results[server.id] || (trOrAll && trOrAll.id === server.id ? trOrAll : null)
    if (!tr || (tr.id && tr.id !== server.id) || tr.status === "running" || tr.ok === null || !Array.isArray(tr.checks)) continue
    const wrap = el("div", null, "test-box " + (tr.ok ? "pass" : "fail"))
    wrap.appendChild(el("div", (tr.ok ? "✓ " : "✗ ") + (server.name || server.id) + " 检测结果", "test-title"))

    const list = el("ul", null, "test-list")
    for (const c of tr.checks) {
      const li = el("li", null, c.ok ? "ok" : "bad")
      li.appendChild(el("span", c.ok ? "✓" : "✗", "test-mark"))
      li.appendChild(el("span", c.name, "test-name"))
      li.appendChild(el("span", c.detail || "", "test-detail"))
      list.appendChild(li)
    }
    wrap.appendChild(list)
    box.appendChild(wrap)
  }
}

async function main() {
  // magpie web 视图只注入了部分 bridge：magpie.options 不存在，ready 也可能没有。
  // 全部加保护，绝不让初始化中断事件绑定。
  const m = (typeof magpie !== "undefined" && magpie) || {}
  try {
    if (m.ready) {
      await Promise.race([
        m.ready,
        new Promise((r) => setTimeout(r, 2000)),
      ])
    }
  } catch (e) {
    console.warn("qoder-ssh: magpie.ready failed", e)
  }

  // 页面初次加载时 <script src="snapshot.js"> 会命中浏览器缓存，
  // 而后端每次 tick 都会重写这个文件（尤其 magpie 重启后）。
  // 带时间戳重载一次；失败也不能阻断下面的事件绑定。
  try {
    await reloadSnapshot()
  } catch (e) {
    console.warn("qoder-ssh: snapshot reload failed", e)
  }
  try {
    await refresh()
  } catch (e) {
    console.warn("qoder-ssh: initial refresh failed", e)
  }

  // 网关保存
  const saveGw = document.getElementById("save-gw")
  if (saveGw) {
    saveGw.addEventListener("click", async () => {
      const depUrl = (document.getElementById("dep-url") || {}).value || ""
      const depKey = (document.getElementById("dep-key") || {}).value || ""
      saveGw.disabled = true
      try {
        await saveOptions({
          deployUrl: depUrl.trim(),
          deployKey: depKey.trim(),
        })
        show("gw-state", "已保存")
      } catch (e) {
        show("gw-state", "保存失败：" + (e && e.message))
      } finally {
        saveGw.disabled = false
        setTimeout(() => show("gw-state", ""), 5000)
      }
    })
  }

  // 输入框标记 touched，避免轮询把手输的值冲掉
  for (const id of ["dep-url", "dep-key"]) {
    const n = document.getElementById(id)
    if (n) n.addEventListener("input", () => { n.dataset.touched = "1" })
  }

  // 日志设置：改了立刻保存
  const tunToggle = document.getElementById("tun-toggle")
  if (tunToggle) {
    tunToggle.addEventListener("click", async () => {
      tunToggle.disabled = true
      try {
        const opts = await getOptions()
        const cfg = opts.tunnel || {}
        const sel = document.getElementById("tun-srv")
        const rp = document.getElementById("tun-rport")
        const lp = document.getElementById("tun-lport")
        const stripNode = document.getElementById("tun-strip")
        const keepNode = document.getElementById("tun-strip-keep")
        const desired = cfg.enabled ? { ...cfg, enabled: false } : {
          enabled: true,
          serverId: sel && sel.value,
          remotePort: Number(rp && rp.value) || 23425,
          localPort: Number(lp && lp.value) || 3426,
          stripImages: !stripNode || stripNode.checked,
          stripKeep: Math.max(0, Math.trunc(Number(keepNode && keepNode.value) || 0)),
        }
        if (desired.enabled && !desired.serverId) {
          show("tun-state", "先添加一台服务器")
          return
        }
        await saveOptions({ tunnel: desired })
        show("tun-state", desired.enabled ? "正在启动…" : "正在停止…")
        // 停止以空/非活跃状态确认；启动必须匹配本次服务器与端口，忽略旧隧道快照。
        for (let i = 0; i < 10; i++) {
          await new Promise((r) => setTimeout(r, 3000))
          await reloadSnapshot()
          const tun = snapshot().tunnel
          if (!desired.enabled) {
            if (!tun || (!tun.running && !tun.starting)) break
          } else if (tun && (tun.id || tun.serverId) === desired.serverId
            && Number(tun.remotePort) === desired.remotePort && Number(tun.localPort) === desired.localPort
            && (tun.running || tun.starting || tun.error)) break
        }
        await refresh()
      } catch (e) {
        show("tun-state", "操作失败：" + (e && e.message))
      } finally {
        tunToggle.disabled = false
      }
    })
  }
  for (const id of ["tun-srv", "tun-rport", "tun-lport", "tun-strip", "tun-strip-keep"]) {
    const n = document.getElementById(id)
    if (n) n.addEventListener(id === "tun-srv" ? "change" : "input", () => { n.dataset.touched = "1" })
  }
  const stripBox = document.getElementById("tun-strip")
  const keepBox = document.getElementById("tun-strip-keep")
  if (stripBox && keepBox) {
    stripBox.addEventListener("change", () => {
      stripBox.dataset.touched = "1"
      keepBox.disabled = !stripBox.checked
    })
  }

  const logLines = document.getElementById("log-lines")
  if (logLines) {
    logLines.addEventListener("input", () => { logLines.dataset.touched = "1" })
    logLines.addEventListener("change", async () => {
      logLines.dataset.touched = "1"
      try {
        await saveOptions({ logLines: Number(logLines.value) || 30 })
      } catch {}
    })
  }
  const logFile = document.getElementById("log-file")
  if (logFile) {
    logFile.addEventListener("input", () => { logFile.dataset.touched = "1" })
    logFile.addEventListener("change", async () => {
      try {
        await saveOptions({ logFile: logFile.value.trim() })
      } catch {}
    })
  }

  // 添加服务器
  const addBtn = document.getElementById("add-srv")
  if (addBtn) {
    addBtn.addEventListener("click", async () => {
      const name = (document.getElementById("new-name") || {}).value || ""
      const host = (document.getElementById("new-host") || {}).value || ""
      const port = Number((document.getElementById("new-port") || {}).value || 22)
      const user = (document.getElementById("new-user") || {}).value || ""
      const pass = (document.getElementById("new-pass") || {}).value || ""

      if (!host || !user) {
        show("add-state", "主机和用户必填")
        return
      }

      addBtn.disabled = true
      try {
        const id = "s" + nextRequestAt().toString(36)
        const server = { id, name: name || host, host: host.trim(), port: port || 22, user: user.trim() }
        await saveOptions(cur => {
          const patch = { servers: [...readServers(cur), server] }
          if (pass) patch.pendingSecret = { id, password: pass }
          return patch
        })

        for (const f of ["new-name", "new-host", "new-user", "new-pass"]) {
          const n = document.getElementById(f)
          if (n) n.value = ""
        }
        show("add-state", "已添加，状态稍后刷新")
        await refresh()
        setTimeout(() => show("add-state", ""), 5000)
      } catch (e) {
        show("add-state", "失败：" + (e && e.message))
      } finally {
        addBtn.disabled = false
      }
    })
  }

  await refresh()
  // 后端每 5 秒写一次快照（队列任务即时处理）；页面 5 秒刷一次视图
  setInterval(async () => {
    try {
      await reloadSnapshot()
      await refresh()
    } catch {}
  }, 5000)
}

main().catch((e) => {
  const p = document.createElement("p")
  p.className = "srv-err"
  p.textContent = "页面脚本出错：" + (e && e.message)
  document.body.appendChild(p)
})
