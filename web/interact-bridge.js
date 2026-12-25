/**
 * DSH 真实后端桥接脚本（追加到 web/interact.html 末尾）：
 * 保留 interact.html 100% 原始视觉、DOM、图标与交互流程，
 * 仅将示例数据与操作函数对接到 @cmjt/dsh-knowledge 的真实 REST API 与 SSE 实时推送。
 */
(function () {
  const META_API = document.querySelector('meta[name="dsh-knowledge-api"]')?.getAttribute('content') || ''
  let API_BASE = META_API && !META_API.includes('__DSH_') ? META_API.replace(/\/+$/u, '') : ''
  const HEADERS = { accept: 'application/json', 'x-dsh-knowledge-client': 'management-web' }

  // 初始清空示例数据，避免闪烁假数据
  docs.length = 0
  folders.length = 0
  allTags.clear()
  current = ''
  refs = []
  turns = []
  let activeBlobUrl = null
  let realQuotaBytes = 0
  let realLimitBytes = 20 * 1024 * 1024 * 1024
  const tagIdByName = new Map()

  async function resolveApiBase() {
    if (API_BASE) return API_BASE
    try {
      const basePath = location.pathname.replace(/\/knowledge(?:\/.*)?$/u, '')
      const res = await fetch(`${basePath}/knowledge-control/v1/connection`, { credentials: 'include', headers: HEADERS })
      if (res.ok) {
        const data = await res.json()
        if (data && typeof data.apiBase === 'string' && data.apiBase) {
          API_BASE = data.apiBase.replace(/\/+$/u, '')
          return API_BASE
        }
      }
    } catch {}
    API_BASE = `${location.pathname.replace(/\/knowledge(?:\/.*)?$/u, '')}/knowledge-local/v1`
    return API_BASE
  }

  async function apiJson(path, init) {
    const base = await resolveApiBase()
    const res = await fetch(`${base}/${path.replace(/^\/+/u, '')}`, {
      credentials: 'include',
      ...init,
      headers: {
        ...HEADERS,
        ...(init?.body && !(init.body instanceof ArrayBuffer) ? { 'content-type': 'application/json' } : {}),
        ...(init?.headers || {}),
      },
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(typeof data.error === 'string' ? data.error : `HTTP ${res.status}`)
    return data
  }

  function mapSourceKind(kind) {
    if (kind === 'upload') return 0
    if (kind === 'generated') return 1
    if (kind === 'web_clip') return 2
    if (kind === 'chat_note') return 3
    return 0
  }

  function mapParseState(st) {
    if (st === 'uploading') return 1
    if (st === 'parsing') return 2
    if (st === 'failed') return 3
    return 0
  }

  function mapDocFromApi(item) {
    const prev = get(item.id)
    const fmt = (item.format || 'md').toUpperCase()
    const created = Date.parse(item.createdAt || item.updatedAt) || Date.now()
    const updated = Date.parse(item.updatedAt || item.createdAt) || Date.now()
    return {
      id: item.id,
      name: item.title || item.originalFilename || '未命名资料',
      original: item.originalFilename || item.title || '',
      source: mapSourceKind(item.sourceKind),
      fmt,
      bytes: Number(item.sizeBytes || 0),
      folder: item.folderId || '',
      tags: Array.isArray(item.tags) ? [...item.tags] : [],
      pages: prev?.pages?.length ? prev.pages : (item.charCount ? [['']] : []),
      pageCount: item.pageCount || null,
      charCount: item.charCount || 0,
      created,
      updated,
      arch: Boolean(item.archived),
      state: mapParseState(item.parseStatus),
      progress: Number(item.parseProgress ?? 100),
      phase: item.parseStage || '',
      error: item.parseError || '',
      link: item.sourceUrl || '',
      filePath: item.filePath || '',
      sourceSessionId: item.sourceSessionId || '',
      updatedBy: item.updatedBy || '当前账号',
      log: prev?.log || [],
      citations: prev?.citations || [],
      citationCount: Number(item.citationCount || 0),
      rev: prev?.rev || 1,
      ocr: item.isOcr ? (item.ocrQuality === 'high' ? '高' : item.ocrQuality === 'low' ? '低' : '中') : '',
      old: Boolean(item.suggestArchive),
      asset: item.id,
      _bodyText: prev?._bodyText,
      _version: prev?._version || 1,
    }
  }

  // 覆写总空间计算，使用服务端真实 20GB 配额统计
  total = () => realQuotaBytes || docs.reduce((a, d) => a + d.bytes, 0)
  lengthOf = d => {
    if (media(d.fmt)) return '仅播放'
    if (d.pageCount) return d.pageCount + ' 页'
    if (d.charCount) return d.charCount + ' 字'
    return d.pages.flat().join('').replace(/\s/g, '').length + ' 字'
  }

  let syncing = false
  async function syncFromBackend(silent = false) {
    if (syncing) return
    syncing = true
    try {
      const [fRes, tRes, qRes, activeRes, archRes] = await Promise.all([
        apiJson('folders'),
        apiJson('tags'),
        apiJson('storage-stats'),
        apiJson('documents/v14?archived=0&pageSize=200'),
        apiJson('documents/v14?archived=1&pageSize=200'),
      ])
      folders.length = 0
      for (const f of (fRes.folders || [])) {
        folders.push({ id: f.id, parentId: f.parentId || '', name: f.path || f.name, rawName: f.name, depth: f.depth || 1 })
        expandedGroups.add(f.id)
      }
      allTags.clear()
      tagIdByName.clear()
      for (const t of (tRes.tags || [])) { allTags.add(t.name); tagIdByName.set(t.name, t.id) }
      realQuotaBytes = Number(qRes.totalBytes || 0)
      realLimitBytes = Number(qRes.quotaBytes || 20 * 1024 * 1024 * 1024)

      const merged = [...(activeRes.items || []), ...(archRes.items || [])].map(mapDocFromApi)
      docs.length = 0
      docs.push(...merged)
      for (const d of docs) for (const tg of d.tags) allTags.add(tg)

      if (current && !get(current)) {
        current = ''
        refs = []
      }
      list()
      if (pane()) {
        renderHead()
      }
    } catch (err) {
      if (!silent) toast('同步资料库失败：' + (err.message || err))
    } finally {
      syncing = false
    }
  }

  // 覆写预览渲染：真实加载 PDF/Office Blob URL、HTML srcDoc、图片 Blob、音视频 Range 206、Markdown/正文 + 在线编辑
  const origPreview = preview
  preview = async function realPreview() {
    const d = pane()
    if (!d) {
      if (activeBlobUrl) { URL.revokeObjectURL(activeBlobUrl); activeBlobUrl = null }
      return origPreview()
    }
    renderHead()
    $('#note').innerHTML = d.state === 3
      ? '<div class="warn danger"><span>解析失败：' + esc(d.error || '未能提取正文') + '</span>' + btn('retry', '重试解析', d.id, 'link') + '</div>'
      : d.ocr === '低'
        ? '<div class="warn"><span>文字识别质量偏低，建议核对识别文字</span>' + btn('ocr', '提交更正', d.id, 'link') + '</div>'
        : d.old && !d.arch
          ? '<div class="warn"><span>该资料已超过 180 天未被访问，可归档移出默认列表</span>' + btn('archive', '归档', d.id, 'link') + '</div>'
          : ''

    const base = await resolveApiBase()
    // 并行拉取正文、引用反查与 180 天操作日志
    Promise.all([
      apiJson(`docs/${encodeURIComponent(d.id)}/text`).catch(() => ({ body: '', version: 1 })),
      apiJson(`docs/${encodeURIComponent(d.id)}/citations`).catch(() => ({ items: [] })),
      apiJson(`docs/${encodeURIComponent(d.id)}/audit-logs`).catch(() => ({ items: [] })),
    ]).then(([t, c, a]) => {
      d._bodyText = t.body || ''
      d._version = typeof t.version === 'number' ? t.version : 1
      d.pages = d._bodyText ? [d._bodyText.split(/\n{2,}/u).filter(Boolean)] : []
      d.citations = c.items || []
      d.citationCount = d.citations.length
      d.log = (a.items || []).map(x => ({
        action: x.action,
        from: x.actor || '',
        to: '',
        when: Date.parse(x.createdAt) || Date.now(),
      }))
      if (pane()?.id === d.id && !isPdf && !isOffice && !isHtml && !isImg(d.fmt) && !media(d.fmt)) {
        renderTextDoc(d)
      }
    })

    const fmt = d.fmt.toUpperCase()
    const isPdf = fmt === 'PDF'
    const isOffice = ['DOC', 'DOCX', 'PPT', 'PPTX', 'XLS', 'XLSX'].includes(fmt)
    const isHtml = fmt === 'HTML' || fmt === 'HTM'
    const docEl = $('#doc')
    $('#dock').innerHTML = ''

    if (activeBlobUrl) { URL.revokeObjectURL(activeBlobUrl); activeBlobUrl = null }

    if (isAudio(fmt)) {
      docEl.innerHTML = `<div class="page" style="padding:28px"><h3 style="margin-bottom:14px">${esc(d.name)}</h3><audio controls src="${base}/docs/${encodeURIComponent(d.id)}/file" style="width:100%"></audio><p class="muted" style="margin-top:12px;font-size:12.5px">音视频本期支持存储与在线拖动播放预览，不生成文字稿。</p></div>`
      return
    }
    if (isVideo(fmt)) {
      docEl.innerHTML = `<div class="page" style="padding:18px"><video controls src="${base}/docs/${encodeURIComponent(d.id)}/file" style="width:100%;max-height:72vh;border-radius:8px;background:#000"></video></div>`
      return
    }
    if (isImg(fmt)) {
      docEl.innerHTML = '<div class="page" style="text-align:center;padding:36px;color:var(--hint)">正在加载图片…</div>'
      try {
        const res = await fetch(`${base}/docs/${encodeURIComponent(d.id)}/file`, { credentials: 'include', headers: HEADERS })
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        activeBlobUrl = URL.createObjectURL(await res.blob())
        if (pane()?.id !== d.id) return
        docEl.innerHTML = `<div class="page" style="text-align:center;padding:20px"><img src="${activeBlobUrl}" alt="${esc(d.name)}" style="max-width:100%;max-height:74vh;object-fit:contain;border-radius:8px" /></div>`
      } catch (err) {
        docEl.innerHTML = `<div class="page" style="padding:28px;color:var(--red)">图片加载失败：${esc(err.message)}</div>`
      }
      return
    }
    if (isPdf || isOffice || isHtml) {
      docEl.innerHTML = `<div class="page" style="text-align:center;padding:48px;color:var(--hint)">正在加载${isOffice ? ' Office 版式' : isPdf ? ' PDF ' : ' HTML '}预览…</div>`
      const ep = isOffice ? `docs/${encodeURIComponent(d.id)}/office-preview` : `docs/${encodeURIComponent(d.id)}/file`
      try {
        const res = await fetch(`${base}/${ep}`, { credentials: 'include', headers: { ...HEADERS, accept: (isPdf || isOffice) ? 'application/pdf' : '*/*' } })
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        if (isHtml) {
          const htmlText = await res.text()
          if (pane()?.id !== d.id) return
          docEl.innerHTML = ''
          const ifr = document.createElement('iframe')
          ifr.sandbox = 'allow-same-origin allow-scripts'
          ifr.srcdoc = htmlText
          ifr.style.cssText = 'width:100%;height:calc(100vh - 140px);border:1px solid var(--line);border-radius:10px;background:#fff'
          docEl.appendChild(ifr)
        } else {
          const buf = await res.arrayBuffer()
          activeBlobUrl = URL.createObjectURL(new Blob([buf], { type: 'application/pdf' }))
          if (pane()?.id !== d.id) return
          docEl.innerHTML = `<iframe src="${activeBlobUrl}" title="${esc(d.name)}" style="width:100%;height:calc(100vh - 140px);border:1px solid var(--line);border-radius:10px;background:#fff"></iframe>`
        }
        $('#dock').innerHTML = `<div class="row g4" style="background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:4px 8px;box-shadow:var(--shadow)">` +
          `<button type="button" class="link" id="btnShowText">查看提取正文</button>` +
          (isOffice ? `<button type="button" class="link" id="btnUniverEdit">Univer 编辑</button>` : '') +
          `</div>`
        $('#btnShowText')?.addEventListener('click', () => renderTextDoc(d))
        $('#btnUniverEdit')?.addEventListener('click', () => {
          window.parent?.postMessage({ type: 'dsh-interact-action', action: 'open-editor', docId: d.id }, '*')
        })
      } catch (err) {
        docEl.innerHTML = `<div class="page" style="padding:28px"><div style="color:var(--red);margin-bottom:10px">原件版式预览不可用：${esc(err.message)}</div><button type="button" class="btn primary" id="btnFallbackText">查看提取正文</button></div>`
        $('#btnFallbackText')?.addEventListener('click', () => renderTextDoc(d))
      }
      return
    }

    docEl.innerHTML = '<div class="page" style="text-align:center;padding:40px;color:var(--hint)">正在读取正文…</div>'
  }

  function renderTextDoc(d) {
    const text = (d._bodyText || '').replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---\r?\n?/u, '')
    const base = API_BASE
    const escaped = esc(text)
      .replace(/!\[([^\]]*)\]\((chat-assets\/[^)]+|https?:\/\/[^)]+)\)/gu, (_, alt, u) => {
        const url = u.startsWith('chat-assets/') ? `${base}/${u}` : u
        return `<div style="margin:10px 0"><img src="${url}" alt="${alt}" style="max-width:100%;border-radius:8px;border:1px solid var(--line)" /><div><a href="${url}?download=1" download style="font-size:12px">⬇ 下载图片</a></div></div>`
      })
      .replace(/^### (.+)$/gmu, '<h4 style="margin:14px 0 6px">$1</h4>')
      .replace(/^## (.+)$/gmu, '<h3 style="margin:16px 0 8px">$1</h3>')
      .replace(/^# (.+)$/gmu, '<h2 style="margin:16px 0 10px">$1</h2>')
      .replace(/\*\*([^*]+)\*\*/gu, '<strong>$1</strong>')
      .replace(/`([^`]+)`/gu, '<code style="background:var(--fill);padding:1px 5px;border-radius:4px">$1</code>')
      .replace(/\n/gu, '<br>')
    $('#doc').innerHTML = `<div class="page" style="padding:28px 34px;line-height:1.75;font-size:${Math.round(14 * zoom / 100)}px">${escaped || '<span class="muted">（暂无正文内容）</span>'}</div>`
    $('#dock').innerHTML = `<div class="row g4" style="background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:4px 8px;box-shadow:var(--shadow)">` +
      `<button type="button" class="link" id="btnInlineEdit">✎ 在线编辑</button>` +
      `<button type="button" class="link" id="btnCopyText">复制正文</button>` +
      `</div>`
    $('#btnCopyText')?.addEventListener('click', () => { navigator.clipboard?.writeText(d._bodyText || ''); toast('已复制正文文字') })
    $('#btnInlineEdit')?.addEventListener('click', () => openInlineEditor(d))
  }

  function openInlineEditor(d) {
    modal('编辑资料：' + esc(d.name),
      `<textarea id="realEditArea" rows="16" class="field" style="width:100%;padding:10px;border:1px solid var(--line2);border-radius:8px;font-family:monospace;font-size:13px;line-height:1.6">${esc(d._bodyText || '')}</textarea>`,
      '保存修改',
      () => {
        const nextBody = $('#realEditArea').value
        if (!nextBody.trim()) return error('正文内容不能为空')
        apiJson(`docs/${encodeURIComponent(d.id)}/text`, {
          method: 'PUT',
          body: JSON.stringify({ body: nextBody, expectedVersion: d._version || 1, summary: '在线编辑保存' }),
        }).then(saved => {
          d._bodyText = saved.body
          d._version = saved.version
          renderTextDoc(d)
          toast(`已保存（v${saved.version}）`)
          void syncFromBackend(true)
        }).catch(err => toast('保存失败：' + err.message))
      },
      680,
    )
  }

  // 资料信息弹窗：补充「文件位置 + 复制路径 + 定位文件」以及真实引用反查
  const origMetaContent = metadataContent
  metadataContent = function realMetaContent(d) {
    let html = origMetaContent(d)
    const loc = d.filePath || d.link || '仅存储在数据库（纯文本 / 对话沉淀）'
    const locBlock = `<div class="tray" style="margin-top:8px"><small style="font-weight:600">文件位置</small><div style="word-break:break-all;font-size:12px;margin-top:4px">${esc(loc)}</div>` +
      (d.filePath ? `<div class="row g4" style="margin-top:6px"><button type="button" class="link" data-real="copyPath" data-id="${esc(d.id)}">复制路径</button><button type="button" class="link" data-real="revealPath" data-id="${esc(d.id)}">定位文件</button></div>` : '') +
      `</div>`
    return html.replace('</div><details>', locBlock + '</div><details>')
  }

  document.addEventListener('click', e => {
    const btnEl = e.target.closest('[data-real]')
    if (!btnEl) return
    const d = get(btnEl.dataset.id)
    if (!d) return
    if (btnEl.dataset.real === 'copyPath' && d.filePath) {
      navigator.clipboard?.writeText(d.filePath)
      toast('已复制文件路径')
    } else if (btnEl.dataset.real === 'revealPath') {
      apiJson(`documents/${encodeURIComponent(d.id)}/reveal`, { method: 'POST' })
        .catch(err => toast(err.message))
    }
  })

  // 覆写上传：走真实 preflight + 同名冲突三选一 + POST /documents/upload
  uploadFiles = async function realUploadFiles(files, targetFolder = '') {
    const base = await resolveApiBase()
    for (const file of files) {
      try {
        const pre = await apiJson('documents/upload/preflight', {
          method: 'POST',
          body: JSON.stringify({ fileName: file.name, sizeBytes: file.size, folderId: targetFolder }),
        })
        let policy = ''
        if (!pre.allowed) {
          if (pre.code === 'name_conflict') {
            const choice = await new Promise(resolve => {
              modal('已存在同名资料', `<p>${esc(pre.message || `已存在同名资料《${file.name}》`)}</p><p class="muted" style="margin-top:8px">保留两份将自动命名为：<strong>${esc(pre.suggestedName || file.name)}</strong></p>`, '替换原文件', () => resolve('replace'))
              $('#modalFoot').insertAdjacentHTML('afterbegin', '<button type="button" class="btn" id="btnKeepBoth">保留两份</button>')
              $('#btnKeepBoth')?.addEventListener('click', () => { closeModal(); resolve('keep_both') })
            })
            policy = choice || 'cancel'
            if (policy === 'cancel') continue
          } else {
            toast(pre.message || `无法上传「${file.name}」`)
            continue
          }
        }
        const qs = new URLSearchParams({ name: file.name })
        if (targetFolder) qs.set('folderId', targetFolder)
        if (policy) qs.set('conflictPolicy', policy)
        const res = await fetch(`${base}/documents/upload?${qs.toString()}`, {
          method: 'POST',
          credentials: 'include',
          headers: { ...HEADERS, 'content-type': 'application/octet-stream' },
          body: await file.arrayBuffer(),
        })
        const payload = await res.json().catch(() => ({}))
        if (!res.ok) throw new Error(payload.error || `HTTP ${res.status}`)
        toast(payload.message || `已上传「${file.name}」，正在自动解析…`)
        void syncFromBackend(true)
        if (payload.jobId) {
          const jid = payload.jobId
          void (async () => {
            for (let i = 0; i < 40; i++) {
              await new Promise(r => setTimeout(r, 650))
              const st = await apiJson(`documents/upload/${encodeURIComponent(jid)}`).catch(() => null)
              if (!st || st.status === 'completed' || st.status === 'failed') {
                void syncFromBackend(true)
                break
              }
            }
          })()
        }
      } catch (err) {
        toast(`上传失败：${err.message || err}`)
      }
    }
  }

  // 覆写贴链接：走内置 Defuddle POST /web-clip
  pasteLink = function realPasteLink(targetFolder = '') {
    modal('粘贴网页链接',
      '<label><span class="fieldLabel">网页地址（内置 Defuddle 自动清洗正文）</span><input id="realClipUrl" class="field" placeholder="https://..." autofocus style="width:100%;padding:8px 10px;border:1px solid var(--line2);border-radius:8px"></label>',
      '抓取并保存',
      () => {
        const u = $('#realClipUrl').value.trim()
        if (!u) return error('请输入 http(s) 网址')
        apiJson('web-clip', { method: 'POST', body: JSON.stringify({ url: u, ...(targetFolder ? { folderId: targetFolder } : {}) }) })
          .then(() => { toast('已提交网页剪藏'); setTimeout(() => void syncFromBackend(true), 1200) })
          .catch(err => toast('剪藏失败：' + err.message))
      },
    )
  }

  // 覆写文件夹新建 / 重命名 / 删除 / 移动
  folderEdit = function realFolderEdit(id) {
    const f = id ? folderBy(id) : null
    modal(f ? '重命名分组' : '新建分组',
      `<label><span class="fieldLabel">分组名称（≤20 字）</span><input id="realFolderName" maxlength="20" class="field" value="${esc(f?.rawName || f?.name || '')}" autofocus style="width:100%;padding:8px 10px;border:1px solid var(--line2);border-radius:8px"></label>`,
      f ? '保存' : '创建',
      () => {
        const name = $('#realFolderName').value.trim()
        if (!name) return error('分组名称不能为空')
        const req = f
          ? apiJson(`folders/${encodeURIComponent(f.id)}`, { method: 'PATCH', body: JSON.stringify({ name }) })
          : apiJson('folders', { method: 'POST', body: JSON.stringify({ name, parentId: '' }) })
        req.then(() => { toast(f ? '分组已重命名' : '已新建分组'); void syncFromBackend(true) })
          .catch(err => toast(err.message))
      },
    )
  }

  removeFolder = function realRemoveFolder(id) {
    const group = folderBy(id)
    if (!group) return
    ask('删除分组', `确定删除「${esc(group.name)}」吗？组内资料会保留，并移至「未分类」。`, '删除分组', () => {
      apiJson(`folders/${encodeURIComponent(id)}`, { method: 'DELETE' })
        .then(() => { toast('已删除分组，资料已移至未分类'); void syncFromBackend(true) })
        .catch(err => toast(err.message))
    }, true)
  }

  setArchive = function realSetArchive(arr, to) {
    const ids = arr.map(d => d.id)
    if (!ids.length) return
    apiJson(to ? 'documents/batch-archive' : 'documents/batch-unarchive', {
      method: 'POST',
      body: JSON.stringify({ ids }),
    }).then(() => {
      toast(to ? '已归档，可在「已归档」中恢复' : '已取消归档')
      void syncFromBackend(true)
    }).catch(err => toast(err.message))
  }

  moveDocs = function realMoveDocs(arr, dest) {
    if (dest === archiveGroup.id) return setArchive(arr, true)
    const ids = arr.map(d => d.id)
    if (!ids.length) return
    apiJson('folders/move-docs', {
      method: 'POST',
      body: JSON.stringify({ ids, folderId: dest || '' }),
    }).then(() => {
      toast('已移至「' + pathOf(dest) + '」')
      void syncFromBackend(true)
    }).catch(err => toast(err.message))
  }

  // 标签增删改同步持久化到后端 SQLite
  const origChangeTag = changeTag
  changeTag = function realChangeTag(oldName, nextName) {
    origChangeTag(oldName, nextName)
    const tid = oldName ? tagIdByName.get(oldName) : null
    if (!oldName && nextName) {
      apiJson('tags', { method: 'POST', body: JSON.stringify({ name: nextName }) })
        .then(() => void syncFromBackend(true)).catch(err => toast(err.message))
    } else if (tid && nextName) {
      apiJson(`tags/${encodeURIComponent(tid)}`, { method: 'PATCH', body: JSON.stringify({ name: nextName }) })
        .then(() => void syncFromBackend(true)).catch(err => toast(err.message))
    } else if (tid && !nextName) {
      apiJson(`tags/${encodeURIComponent(tid)}`, { method: 'DELETE' })
        .then(() => void syncFromBackend(true)).catch(err => toast(err.message))
    }
  }

  const origTagDialog = tagDialog
  tagDialog = function realTagDialog(arr) {
    origTagDialog(arr)
    const okBtn = $('#childFoot .primary, #modalFoot .primary')
    if (okBtn) {
      okBtn.addEventListener('click', () => {
        setTimeout(() => {
          const ids = arr.map(d => d.id)
          const mode = arr.length > 1 ? 'add' : 'set'
          const tags = arr.length === 1 ? arr[0].tags : [...new Set(arr.flatMap(d => d.tags))]
          apiJson('documents/batch-tags', { method: 'POST', body: JSON.stringify({ ids, mode, tags }) })
            .then(() => void syncFromBackend(true)).catch(() => {})
        }, 80)
      })
    }
  }

  downloadDemo = async function realDownload(arr) {
    const base = await resolveApiBase()
    if (arr.length === 1) {
      window.open(`${base}/docs/${encodeURIComponent(arr[0].id)}/file?download=1`, '_blank')
      return
    }
    try {
      const res = await fetch(`${base}/documents/batch-download`, {
        method: 'POST',
        credentials: 'include',
        headers: { ...HEADERS, 'content-type': 'application/json' },
        body: JSON.stringify({ ids: arr.map(d => d.id) }),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const url = URL.createObjectURL(await res.blob())
      const a = document.createElement('a')
      a.href = url
      a.download = `dsh-materials-${new Date().toISOString().slice(0, 10)}.zip`
      a.click()
      URL.revokeObjectURL(url)
    } catch (err) { toast('批量下载失败：' + err.message) }
  }

  exportDialog = function realExportDialog() {
    modal('导出资料清单',
      '<p>导出当前资料库的文件清单（包含名称、来源、格式、大小、分组、标签、更新时间与更新人）。</p>',
      '导出 XLSX',
      async () => {
        const base = await resolveApiBase()
        window.open(`${base}/documents/export?format=xlsx`, '_blank')
      },
    )
    $('#modalFoot').insertAdjacentHTML('afterbegin', '<button type="button" class="btn" id="btnExportCsv">导出 CSV</button>')
    $('#btnExportCsv')?.addEventListener('click', async () => {
      const base = await resolveApiBase()
      closeModal()
      window.open(`${base}/documents/export?format=csv`, '_blank')
    })
  }

  // 对话沉淀（整条回答 / 圈选文字）走真实 POST /documents/from-chat
  saveTurn = function realSaveTurn(id, snippet = '') {
    const turn = byTurn(id)
    const content = snippet || (turn ? turn.parts.map(p => p.text || '').join('\n\n') : '')
    if (!content.trim()) return
    apiJson('documents/from-chat', {
      method: 'POST',
      body: JSON.stringify({
        mode: snippet ? 'selection' : 'full_reply',
        content,
        chatMessageId: snippet ? '' : String(id),
      }),
    }).then(r => {
      toast(`已加入资料库《${r.title}》`)
      void syncFromBackend(true)
    }).catch(err => toast('沉淀失败：' + err.message))
  }

  // 对话发送：调用真实 POST /search 检索资料库并返回带真实出处的回答
  send = async function realSend() {
    const q = draft.value.trim()
    if (!q) return
    draft.value = ''
    compose()
    const pinnedDocIds = [...refs].filter(Boolean)
    try {
      const res = await apiJson('search', {
        method: 'POST',
        body: JSON.stringify({
          text: q,
          ...(pinnedDocIds.length ? { pinnedDocIds } : {}),
          limit: 8,
        }),
      })
      const hits = Array.isArray(res.items) ? res.items : (Array.isArray(res.results) ? res.results : [])
      const turnId = uid()
      const parts = hits.length
        ? hits.slice(0, 5).map((h, idx) => ({
            text: `${idx + 1}. 《${h.title || h.name || '资料'}》：${String(h.snippet || h.body || '').replace(/\s+/gu, ' ').slice(0, 140)}`,
            ref: { id: h.id || h.entryId, page: 1, text: String(h.snippet || '').slice(0, 80) },
          }))
        : [{ text: '未在当前资料库中检索到直接匹配的段落，可尝试更换关键词或上传相关资料。' }]
      const chatObj = currentChat()
      if (chatObj) {
        chatObj.turns.push({ id: turnId, q, time: Date.now(), refs: [...refs], parts })
        showTurns()
        $('#messages').scrollTop = $('#messages').scrollHeight
      }
      // 记录真实引用反查
      for (const p of parts) {
        if (p.ref?.id) {
          void apiJson(`docs/${encodeURIComponent(p.ref.id)}/citations`, {
            method: 'POST',
            body: JSON.stringify({ sessionId: chatObj?.id || 'interact-chat', messageId: turnId, quoteSnapshot: p.ref.text || q }),
          }).catch(() => {})
        }
      }
    } catch (err) {
      toast('检索失败：' + err.message)
    }
  }

  // 拦截原 exec 中的 rename / delete / retry / ocr / tag 操作，接入真实后端
  const origExec = exec
  exec = function realExec(doName, id, el) {
    if (doName === 'rename') {
      const d = get(id)
      if (!d) return
      closePop()
      modal('重命名资料', `<input id="realRenameInput" class="field" value="${esc(d.name)}" autofocus style="width:100%;padding:8px 10px;border:1px solid var(--line2);border-radius:8px">`, '保存', () => {
        const title = $('#realRenameInput').value.trim()
        if (!title) return error('名称不能为空')
        apiJson(`documents/${encodeURIComponent(d.id)}/rename`, { method: 'POST', body: JSON.stringify({ title }) })
          .then(() => { toast('已重命名'); void syncFromBackend(true) })
          .catch(err => toast(err.message))
      })
      return
    }
    if (doName === 'delete') {
      const arr = id ? [get(id)].filter(Boolean) : [...selected].map(get).filter(Boolean)
      if (!arr.length) return
      closePop()
      ask('永久删除', `确定永久删除 ${arr.length === 1 ? '「' + esc(arr[0].name) + '」' : arr.length + ' 份资料'} 吗？删除后不可恢复。`, '永久删除', () => {
        apiJson('documents/batch-delete', { method: 'POST', body: JSON.stringify({ ids: arr.map(x => x.id) }) })
          .then(() => {
            if (arr.some(x => x.id === current)) current = ''
            selected.clear(); multi = false
            toast('已永久删除')
            void syncFromBackend(true)
          })
          .catch(err => toast(err.message))
      }, true)
      return
    }
    if (doName === 'retry') {
      const d = get(id)
      if (!d) return
      closePop()
      apiJson(`docs/${encodeURIComponent(d.id)}/reparse`, { method: 'POST' })
        .then(() => { toast('已触发重新解析'); void syncFromBackend(true) })
        .catch(err => toast(err.message))
      return
    }
    if (doName === 'ocr') {
      const d = get(id)
      if (!d) return
      closePop()
      modal('提交 OCR 识别文字更正', `<textarea id="realOcrArea" rows="12" class="field" style="width:100%;padding:10px;border:1px solid var(--line2);border-radius:8px">${esc(d._bodyText || '')}</textarea>`, '保存并重建索引', () => {
        const text = $('#realOcrArea').value.trim()
        if (!text) return error('更正文字不能为空')
        apiJson(`docs/${encodeURIComponent(d.id)}/ocr-text`, { method: 'PUT', body: JSON.stringify({ text }) })
          .then(() => { d._bodyText = text; toast('已保存更正并重建索引'); void syncFromBackend(true) })
          .catch(err => toast(err.message))
      }, 600)
      return
    }
    if (doName === 'openWiki') {
      closePop()
      window.parent?.postMessage({ type: 'dsh-interact-action', action: 'open-wiki' }, '*')
      return
    }
    if (doName === 'exitLegacy') {
      closePop()
      window.parent?.postMessage({ type: 'dsh-interact-action', action: 'exit-legacy' }, '*')
      return
    }
    return origExec(doName, id, el)
  }

  // 启动加载真实数据 + 订阅 SSE 实时推送
  void resolveApiBase().then(base => {
    void syncFromBackend(false)
    if (typeof EventSource !== 'undefined') {
      let timer = null
      const schedule = () => {
        if (timer) clearTimeout(timer)
        timer = setTimeout(() => { timer = null; void syncFromBackend(true) }, 240)
      }
      try {
        const es = new EventSource(`${base}/events`, { withCredentials: true })
        for (const ev of ['doc.created', 'doc.progress', 'doc.updated', 'doc.deleted', 'doc.cited', 'folder.updated', 'tag.updated', 'wiki.updated']) {
          es.addEventListener(ev, schedule)
        }
      } catch {}
    }
  })
})()
