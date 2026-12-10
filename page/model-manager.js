// 模型草稿仅保存在当前页面；远端变更必须经过带 requestId 的队列与快照确认。
;(function (root) {
  function createController(config) {
    const states = new Map()
    const now = config.now || Date.now
    let serial = 0
    const session = Date.now().toString(36) + Math.random().toString(36).slice(2)
    const requestId = config.requestId || (() => session + '-' + ++serial)
    const available = config.optionsAvailable || (() => false)
    const requestError = config.requestError || (() => '')
    let deployment = false
    const changed = (s) => { s.version++; if (config.onChange) config.onChange(s.serverId) }
    const models = (list) => Array.isArray(list) ? list.filter(x => x && typeof x.model === 'string' && x.model.trim()) : []
    const text = value => typeof value === 'string' ? value : ''
    const normalizeResult = value => ({ ...value, configured: models(value.configured), available: models(value.available), defaultModel: text(value.defaultModel), globalDefault: text(value.globalDefault), revision: text(value.revision) })
    const validResult = value => Array.isArray(value.configured) && Array.isArray(value.available) && models(value.configured).length === value.configured.length && models(value.available).length === value.available.length
    function state(id) {
      if (!states.has(id)) states.set(id, { serverId: id, result: null, selectedIds: [], defaultModel: '', search: '', filter: 'all', allowEmpty: false, reloadConfirm: false, pending: null, error: '', notice: '', needsRead: false, opened: false, version: 0, beforeClear: null })
      return states.get(id)
    }
    function resetDraft(s) {
      s.selectedIds = [...new Set(models(s.result && s.result.configured).map(x => x.model))]
      s.defaultModel = (s.result && s.result.defaultModel) || ''
      s.allowEmpty = false; s.allowGlobalDefaultChange = false; s.beforeClear = null; s.reloadConfirm = false
    }
    function diff(id) {
      const s = state(id), old = models(s.result && s.result.configured).map(x => x.model)
      const added = s.selectedIds.filter(x => !old.includes(x)), removed = old.filter(x => !s.selectedIds.includes(x))
      const previousDefault = (s.result && s.result.defaultModel) || ''
      const previousGlobalDefault = (s.result && s.result.globalDefault) || ''
      const globalRemoved = previousGlobalDefault.startsWith('magpie/') && !s.selectedIds.includes(previousGlobalDefault.slice(7))
      let globalDefault = previousGlobalDefault
      if (previousGlobalDefault.startsWith('magpie/') && (globalRemoved || previousDefault !== s.defaultModel)) globalDefault = s.defaultModel ? 'magpie/' + s.defaultModel : ''
      if (!previousGlobalDefault && previousDefault !== s.defaultModel && s.defaultModel) globalDefault = 'magpie/' + s.defaultModel
      return { added, removed, previousDefault, defaultModel: s.defaultModel, defaultChanged: previousDefault !== s.defaultModel, previousGlobalDefault, globalDefault, globalRemoved, globalDefaultChanged: previousGlobalDefault !== globalDefault, dirty: !!(added.length || removed.length || previousDefault !== s.defaultModel) }
    }
    function all(id) {
      const s = state(id), configured = models(s.result && s.result.configured), catalog = models(s.result && s.result.available)
      const catalogConfirmed = !!s.result && s.result.catalogOk === true
      const map = new Map(configured.map(x => [x.model, x]))
      for (const item of catalog) map.set(item.model, { ...map.get(item.model), ...item })
      return [...map.values()].map(item => ({ ...item, selected: s.selectedIds.includes(item.model), configured: configured.some(x => x.model === item.model), catalogUnknown: !catalogConfirmed, missing: catalogConfirmed && !catalog.some(x => x.model === item.model) }))
    }
    function visible(id) {
      const s = state(id), search = s.search.trim().toLowerCase()
      return all(id).filter(x => (!search || (x.model + ' ' + (x.displayName || '')).toLowerCase().includes(search)) && (s.filter === 'selected' ? x.selected : s.filter === 'added' ? x.selected && !x.configured : s.filter === 'removed' ? !x.selected && x.configured : true))
    }
    function guard(id) {
      const s = state(id), r = s.result
      if (!available()) return '只读模式：options bridge 不可用，请在 magpie 桌面客户端操作'
      const blocked = requestError(id)
      if (blocked) return blocked
      if (s.pending) return s.pending.action === 'apply' ? '正在应用，请勿重复提交' : '正在读取，请稍候'
      if (deployment) return '部署正在进行，完成后才能应用模型'
      if (s.needsRead) return '操作结果尚未确认，请先重新读取远端状态；不会自动重复应用'
      if (!r) return '请先读取远端模型'
      if (!r.providerExists) return '请先配置 qoderclicn/网关 provider；此处不会自动安装'
      if (!r.catalogOk) return '网关模型目录不可用，请重新读取后再应用'
      if (!r.revision) return '远端配置版本未知，请重新读取'
      if (!s.selectedIds.length && !s.allowEmpty) return '清空全部模型前请显式确认'
      if (s.selectedIds.length && (!s.defaultModel || !s.selectedIds.includes(s.defaultModel))) return '请选择已选模型作为默认模型'
      if (s.selectedIds.length && diff(id).globalRemoved && !s.allowGlobalDefaultChange) return '当前全局默认模型将被移除，请确认替代的全局默认'
      if (!diff(id).dirty) return '草稿没有变化'
      return ''
    }
    function edit(id, fn) {
      const s = state(id)
      if (s.pending || !available()) return
      fn(s); s.notice = ''; s.reloadConfirm = false; changed(s)
    }
    function select(id, model, checked) {
      if (!all(id).some(x => x.model === model)) return
      edit(id, s => {
        if (checked && !s.selectedIds.includes(model)) s.selectedIds.push(model)
        if (!checked) s.selectedIds = s.selectedIds.filter(x => x !== model)
        if (!s.selectedIds.includes(s.defaultModel)) s.defaultModel = ''
        s.allowEmpty = false; s.allowGlobalDefaultChange = false
      })
    }
    async function submit(id, action) {
      const s = state(id)
      if (!available() || s.pending || requestError(id)) return false
      const request = { id, requestId: requestId(), action, at: now() }
      if (action === 'apply') {
        Object.assign(request, { selectedIds: s.selectedIds.slice(), defaultModel: s.defaultModel, expectedRevision: s.result.revision, allowEmpty: !!s.allowEmpty })
        if (s.allowGlobalDefaultChange) request.allowGlobalDefaultChange = true
      }
      s.pending = { ...request, submitting: true }; s.error = ''; s.notice = ''; s.reloadConfirm = false; changed(s)
      try {
        await config.saveOptions({ modelQueue: [request] })
        if (s.pending && s.pending.requestId === request.requestId) { s.pending.submitting = false; s.pending.submittedAt = now(); changed(s) }
        return true
      } catch (error) {
        if (s.pending && s.pending.requestId === request.requestId) {
          s.pending = null; s.error = '提交失败：' + (error && error.message || error); s.needsRead = action === 'apply'; changed(s)
        }
        return false
      }
    }
    async function read(id, discard) {
      const s = state(id)
      if (!available() || s.pending || requestError(id)) return false
      if (diff(id).dirty && !discard) { s.reloadConfirm = true; changed(s); return false }
      return submit(id, 'read')
    }
    async function open(id, saved) {
      const s = state(id)
      if (s.opened) return false
      s.opened = true
      const cached = saved && saved[id]
      if (cached && Array.isArray(cached.configured) && (cached.status === 'ready' || cached.status === 'error')) {
        s.result = normalizeResult(cached); resetDraft(s); s.notice = '正在展示已保存快照；重新读取后可确认远端当前状态'; changed(s)
      }
      if (available()) return read(id, true)
      changed(s); return false
    }
    function receive(entries) {
      tick()
      for (const [id, s] of states) {
        const incoming = entries && entries[id], pending = s.pending
        if (!pending || !incoming || incoming.requestId !== pending.requestId || incoming.action !== pending.action || (incoming.id && incoming.id !== id)) continue
        if (incoming.status !== 'ready' && incoming.status !== 'error') continue
        s.pending = null
        if (incoming.ok === true && incoming.status === 'ready' && !validResult(incoming)) {
          s.error = '模型结果快照格式错误，请重新读取；已保留草稿'
          s.needsRead = true
        } else if (incoming.ok === true && incoming.status === 'ready') {
          s.result = normalizeResult(incoming); resetDraft(s); s.needsRead = false; s.error = ''
          s.notice = pending.action === 'apply'
            ? (incoming.changed === false ? '远端配置无需变更。' : '模型配置已应用。') + (incoming.backup ? '备份：' + incoming.backup + '。' : '') + '请重新开启 CLI 会话以使用新配置。'
            : s.result.catalogOk === true ? '已读取远端配置与网关目录' : '已读取远端配置；网关目录待恢复'
        } else {
          if (Array.isArray(incoming.configured)) {
            const first = !s.result
            s.result = normalizeResult(incoming)
            if (first) resetDraft(s)
          }
          s.error = incoming.error || incoming.catalogError || '操作失败，请重新读取后重试'
          s.needsRead = true
        }
        changed(s)
      }
    }
    function tick() {
      for (const s of states.values()) {
        const blocked = requestError(s.serverId)
        if (s.pending && blocked) {
          s.pending = null; s.needsRead = true; s.error = blocked; changed(s)
        } else if (s.pending && !s.pending.submitting && now() - (s.pending.submittedAt ?? s.pending.at) >= (config.timeoutMs || 90000)) {
          const apply = s.pending.action === 'apply'
          s.pending = null; s.needsRead = true
          s.error = apply ? '应用等待超时，远端可能已成功；请先重新读取，不会自动重复应用' : '读取等待超时，请重试读取'
          changed(s)
        }
      }
    }
    return {
      state, diff, all, visible, guard, open, read, receive, tick, select,
      apply: id => guard(id) ? Promise.resolve(false) : submit(id, 'apply'),
      setSearch: (id, value) => { const s = state(id); s.search = value; changed(s) },
      setFilter: (id, value) => { const s = state(id); s.filter = value; changed(s) },
      bulk: (id, checked) => { for (const x of visible(id)) select(id, x.model, checked) },
      setDefault: (id, value) => edit(id, s => { s.defaultModel = s.selectedIds.includes(value) ? value : ''; s.allowGlobalDefaultChange = false }),
      confirmGlobalDefault: (id, value) => edit(id, s => { s.allowGlobalDefaultChange = !!value }),
      reset: id => edit(id, resetDraft),
      clear: id => edit(id, s => { if (s.selectedIds.length) s.beforeClear = { selectedIds: s.selectedIds.slice(), defaultModel: s.defaultModel }; s.selectedIds = []; s.defaultModel = ''; s.allowEmpty = false }),
      cancelClear: id => edit(id, s => { if (s.beforeClear) { s.selectedIds = s.beforeClear.selectedIds; s.defaultModel = s.beforeClear.defaultModel }; s.beforeClear = null; s.allowEmpty = false }),
      confirmEmpty: (id, value) => edit(id, s => { s.allowEmpty = !!value && !s.selectedIds.length }),
      cancelRead: id => { const s = state(id); s.reloadConfirm = false; changed(s) },
      setDeployment: value => { if (deployment !== !!value) { deployment = !!value; for (const s of states.values()) changed(s) } },
    }
  }
  root.QoderModelManager = { createController }
})(window)
