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
  let editingDocId = ''
  let realQuotaBytes = 0
  let realLimitBytes = 20 * 1024 * 1024 * 1024
  const tagIdByName = new Map()

  // 注入 Markdown 纸张渲染与可视化编辑分栏样式
  if (!$('#dshBridgeStyle')) {
    const st = document.createElement('style')
    st.id = 'dshBridgeStyle'
    st.textContent = `
      .dsh-md-paper{background:#fff;border:1px solid var(--line);border-radius:12px;padding:30px 36px;color:var(--txt);font-size:14.5px;line-height:1.8;word-break:break-word;box-shadow:0 2px 10px rgba(9,36,40,.03)}
      .dsh-md-paper h1{font-size:24px;font-weight:700;margin:0 0 16px;padding-bottom:10px;border-bottom:1px solid var(--line);color:var(--ti);line-height:1.35}
      .dsh-md-paper h2{font-size:19px;font-weight:650;margin:24px 0 10px;color:var(--ti);line-height:1.4}
      .dsh-md-paper h3{font-size:16px;font-weight:600;margin:18px 0 8px;color:var(--ti)}
      .dsh-md-paper h4,.dsh-md-paper h5,.dsh-md-paper h6{font-size:14.5px;font-weight:600;margin:14px 0 6px;color:var(--ti)}
      .dsh-md-paper p{margin:0 0 12px}
      .dsh-md-paper ul,.dsh-md-paper ol{margin:0 0 12px;padding-left:22px}
      .dsh-md-paper li{margin:4px 0}
      .dsh-md-paper blockquote{margin:12px 0;padding:8px 14px;border-left:3px solid var(--brand);background:var(--paper);color:var(--mut);border-radius:0 8px 8px 0}
      .dsh-md-paper code{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12.5px;background:var(--fill);padding:2px 5px;border-radius:5px;color:#0f4c6c}
      .dsh-md-paper pre{margin:12px 0;padding:14px 16px;background:#f6f8fa;border:1px solid var(--line);border-radius:8px;overflow:auto}
      .dsh-md-paper pre code{background:transparent;padding:0;color:var(--txt);font-size:12.5px;line-height:1.6}
      .dsh-md-paper table{width:100%;border-collapse:collapse;margin:14px 0;font-size:13.5px}
      .dsh-md-paper th,.dsh-md-paper td{border:1px solid var(--line2);padding:8px 10px;text-align:left}
      .dsh-md-paper th{background:var(--paper);font-weight:600;color:var(--ti)}
      .dsh-md-paper hr{border:none;border-top:1px solid var(--line);margin:20px 0}
      .dsh-md-paper a{color:var(--brand);text-decoration:underline}
      .dsh-md-paper img{max-width:100%;border-radius:8px;margin:8px 0}
      .dsh-ed-shell{display:flex;flex-direction:column;gap:10px;height:calc(100dvh - 140px);background:#fff;border:1px solid var(--line);border-radius:12px;padding:14px;box-sizing:border-box}
      .dsh-ed-bar{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding-bottom:8px;border-bottom:1px solid var(--line);flex:none}
      .dsh-ed-tools{display:flex;align-items:center;gap:4px;flex-wrap:wrap}
      .dsh-ed-btn{padding:3px 8px;border:1px solid var(--line2);border-radius:6px;background:#fff;color:var(--txt);font-size:12px;cursor:pointer}
      .dsh-ed-btn:hover{background:var(--fill)}
      .dsh-ed-btn.active{border-color:var(--brand);color:var(--brand);background:var(--light)}
      .dsh-ed-grid{display:grid;grid-template-columns:1fr 1fr;gap:12px;flex:1;min-height:0}
      .dsh-ed-grid.single{grid-template-columns:1fr}
      .dsh-ed-pane{height:100%;min-height:0;overflow:auto;border:1px solid var(--line2);border-radius:8px;box-sizing:border-box}
    `
    document.head.appendChild(st)
  }

  function renderInlineMd(text) {
    return esc(text)
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, '<img alt="$1" src="$2">')
      .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/__([^_]+)__/g, '<strong>$1</strong>')
      .replace(/~~([^~]+)~~/g, '<del>$1</del>')
      .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
  }

  function renderMarkdownHtml(raw) {
    const cleaned = String(raw || '').replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---\r?\n?/u, '')
    if (!cleaned.trim()) return '<p class="muted">（暂无内容）</p>'
    const lines = cleaned.replace(/\r\n/g, '\n').split('\n')
    const out = []
    let i = 0
    while (i < lines.length) {
      const line = lines[i]
      if (!line.trim()) { i++; continue }
      // 代码块
      const fence = line.match(/^```(\w*)/)
      if (fence) {
        const codeLines = []
        i++
        while (i < lines.length && !/^```/.test(lines[i])) { codeLines.push(lines[i]); i++ }
        if (i < lines.length) i++
        out.push(`<pre><code>${esc(codeLines.join('\n'))}</code></pre>`)
        continue
      }
      // 标题
      const hd = line.match(/^(#{1,6})\s+(.+)$/)
      if (hd) {
        const lv = hd[1].length
        out.push(`<h${lv}>${renderInlineMd(hd[2].trim())}</h${lv}>`)
        i++
        continue
      }
      // 分割线
      if (/^\s*(?:[-*_]\s*){3,}$/.test(line)) {
        out.push('<hr>')
        i++
        continue
      }
      // 引用块
      if (/^>\s?/.test(line)) {
        const qLines = []
        while (i < lines.length && /^>\s?/.test(lines[i])) {
          qLines.push(lines[i].replace(/^>\s?/, ''))
          i++
        }
        out.push(`<blockquote>${qLines.map(renderInlineMd).join('<br>')}</blockquote>`)
        continue
      }
      // GFM 表格
      if (line.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
        const splitRow = r => r.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim())
        const headers = splitRow(line)
        i += 2
        const rows = []
        while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
          rows.push(splitRow(lines[i]))
          i++
        }
        out.push(
          '<table><thead><tr>' + headers.map(h => `<th>${renderInlineMd(h)}</th>`).join('') + '</tr></thead><tbody>' +
          rows.map(r => '<tr>' + headers.map((_, idx) => `<td>${renderInlineMd(r[idx] || '')}</td>`).join('') + '</tr>').join('') +
          '</tbody></table>',
        )
        continue
      }
      // 无序列表
      if (/^\s*[-*+]\s+/.test(line)) {
        const items = []
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
          const itemTxt = lines[i].replace(/^\s*[-*+]\s+/, '')
            .replace(/^\[x\]\s+/i, '☑ ')
            .replace(/^\[ \]\s+/, '☐ ')
          items.push(`<li>${renderInlineMd(itemTxt)}</li>`)
          i++
        }
        out.push(`<ul>${items.join('')}</ul>`)
        continue
      }
      // 有序列表
      if (/^\s*\d+\.\s+/.test(line)) {
        const items = []
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
          items.push(`<li>${renderInlineMd(lines[i].replace(/^\s*\d+\.\s+/, ''))}</li>`)
          i++
        }
        out.push(`<ol>${items.join('')}</ol>`)
        continue
      }
      // 普通段落
      const pLines = []
      while (i < lines.length && lines[i].trim() && !/^(```|#{1,6}\s|>\s?|\s*[-*+]\s+|\s*\d+\.\s+|\s*(?:[-*_]\s*){3,}$)/.test(lines[i])) {
        pLines.push(lines[i])
        i++
      }
      out.push(`<p>${pLines.map(renderInlineMd).join('<br>')}</p>`)
    }
    return out.join('\n')
  }

  // 在左侧 #storage 下方挂载低调的次要入口：「我的 Wiki」与「设置」（不作为主要内容）
  function mountAuxFooter() {
    const storageEl = $('#storage')
    if (!storageEl || $('#dshAuxFooter')) return
    const bar = document.createElement('div')
    bar.id = 'dshAuxFooter'
    bar.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px var(--rail-start, 16px) 10px;border-top:1px solid var(--line);font-size:12px;color:var(--hint);flex:none'
    bar.innerHTML =
      `<button type="button" class="link" ${act('openWiki')} style="display:inline-flex;align-items:center;gap:5px;color:var(--mut);font-size:12px;font-weight:400;padding:3px 6px;border-radius:6px">${ico('Sparkles', 14)}<span>我的 Wiki</span></button>` +
      `<button type="button" class="link" ${act('openSettings')} style="display:inline-flex;align-items:center;gap:5px;color:var(--mut);font-size:12px;font-weight:400;padding:3px 6px;border-radius:6px">${ico('Settings', 14)}<span>设置</span></button>`
    storageEl.insertAdjacentElement('afterend', bar)
  }
  mountAuxFooter()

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
    const nextState = mapParseState(item.parseStatus)
    const staleBody = Boolean(
      prev && (
        (prev.state !== 0 && nextState === 0) ||
        (typeof prev._bodyText === 'string' && prev._bodyText.includes('正在解析文件内容')) ||
        (prev.updated && updated > prev.updated)
      ),
    )
    return {
      id: item.id,
      name: item.title || item.originalFilename || '未命名资料',
      original: item.originalFilename || item.title || '',
      source: mapSourceKind(item.sourceKind),
      fmt,
      bytes: Number(item.sizeBytes || 0),
      folder: item.folderId || '',
      tags: Array.isArray(item.tags) ? [...item.tags] : [],
      pages: !staleBody && prev?.pages?.length ? prev.pages : (item.charCount ? [['']] : []),
      pageCount: item.pageCount || null,
      charCount: item.charCount || 0,
      created,
      updated,
      arch: Boolean(item.archived),
      state: nextState,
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
      _bodyText: staleBody ? undefined : prev?._bodyText,
      _version: prev?._version || 1,
      _needsRefresh: staleBody,
    }
  }

  // 扩充音视频与图片格式判断，与后端白名单保持一致
  isAudio = f => ['MP3', 'WAV', 'M4A', 'AAC', 'OGG', 'FLAC', 'OPUS', 'WMA'].includes(String(f || '').toUpperCase())
  isVideo = f => ['MOV', 'MP4', 'WEBM', 'MKV', 'AVI', 'M4V'].includes(String(f || '').toUpperCase())
  isImg = f => ['PNG', 'JPG', 'JPEG', 'BMP', 'WEBP', 'GIF', 'SVG', 'TIF', 'TIFF', 'ICO'].includes(String(f || '').toUpperCase())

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
      const activeDoc = pane()
      if (activeDoc) {
        renderHead()
        if (activeDoc._needsRefresh && editingDocId !== activeDoc.id) {
          activeDoc._needsRefresh = false
          void preview()
        }
      }
    } catch (err) {
      if (!silent) toast('同步资料库失败：' + (err.message || err))
    } finally {
      syncing = false
    }
  }

  // 保留 interact.html 100% 原生 preview() / dock() / renderHead() / #docFind 交互，仅注入真实后端数据与媒体 Blob URL
  const origRenderHead = renderHead
  renderHead = function realRenderHead() {
    origRenderHead()
    const d = pane()
    const actEl = $('#previewHead .act')
    if (!d || !actEl) return
    const fmt = d.fmt.toUpperCase()
    const isOffice = ['DOC', 'DOCX', 'PPT', 'PPTX', 'XLS', 'XLSX'].includes(fmt)
    const isHtml = fmt === 'HTML' || fmt === 'HTM'
    const isTextEditable = !isOffice && fmt !== 'PDF' && !isImg(fmt) && !media(fmt)
    if (editingDocId && editingDocId === d.id) {
      actEl.insertAdjacentHTML('afterbegin',
        btn('realCancelEdit', '退出编辑', d.id, 'link') +
        btn('realSaveEdit', '保存', d.id, 'btn primary', 'Check'))
      return
    }
    if (isOffice) {
      actEl.insertAdjacentHTML('afterbegin',
        btn('realToggleText', d._showText ? '版式预览' : '提取正文', d.id, 'link') +
        btn('realUniverEdit', 'Univer 编辑', d.id, 'btn', 'Pencil'))
    } else if (isHtml) {
      actEl.insertAdjacentHTML('afterbegin',
        btn('realToggleText', d._showText ? '网页预览' : '查看源码', d.id, 'link') +
        btn('realInlineEdit', '编辑', d.id, 'btn', 'Pencil'))
    } else if (isTextEditable) {
      actEl.insertAdjacentHTML('afterbegin', btn('realInlineEdit', '编辑', d.id, 'btn', 'Pencil'))
    } else if (fmt === 'PDF') {
      actEl.insertAdjacentHTML('afterbegin', btn('realToggleText', d._showText ? 'PDF 原件' : '提取正文', d.id, 'link'))
    }
  }

  // 在行内更多菜单（⋯）中也补齐「编辑 / Univer 编辑 / 高级编辑器」
  const origActions = actions
  actions = function realActions(anchor, id) {
    origActions(anchor, id)
    const d = get(id)
    if (!d || pop.hidden) return
    const fmt = d.fmt.toUpperCase()
    const isOffice = ['DOC', 'DOCX', 'PPT', 'PPTX', 'XLS', 'XLSX'].includes(fmt)
    const isEditableText = !isOffice && fmt !== 'PDF' && !isImg(fmt) && !media(fmt)
    if (isOffice) {
      pop.insertAdjacentHTML('afterbegin', menu('realUniverEdit', 'Pencil', 'Univer 在线编辑', d.id))
    } else if (isEditableText) {
      pop.insertAdjacentHTML('afterbegin',
        menu('realInlineEdit', 'Pencil', '在线编辑', d.id) +
        menu('realHostEdit', 'FileText', '在高级编辑器中打开', d.id))
    }
  }

  function splitTextToPages(rawText) {
    const cleaned = (rawText || '').replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---\r?\n?/u, '').trim()
    if (!cleaned) return [['（暂无可展示文本内容）']]
    const blocks = cleaned.split(/\r?\n{2,}/u).map(s => s.trim()).filter(Boolean)
    const pages = []
    let cur = []
    let chars = 0
    for (const blk of blocks) {
      if (cur.length > 0 && (chars + blk.length > 2200 || /^#\s+/u.test(blk))) {
        pages.push(cur)
        cur = []
        chars = 0
      }
      cur.push(blk)
      chars += blk.length
    }
    if (cur.length > 0) pages.push(cur)
    return pages.length ? pages : [['（暂无可展示文本内容）']]
  }

  const origPreview = preview
  preview = async function realPreview() {
    const d = pane()
    if (!d) {
      editingDocId = ''
      if (activeBlobUrl) { URL.revokeObjectURL(activeBlobUrl); activeBlobUrl = null }
      return origPreview()
    }
    if (editingDocId && editingDocId !== d.id) {
      editingDocId = ''
    }
    if (editingDocId === d.id) {
      await renderInlineEditor(d)
      return
    }
    const base = await resolveApiBase()
    const fmt = d.fmt.toUpperCase()
    const isPdf = fmt === 'PDF'
    const isOffice = ['DOC', 'DOCX', 'PPT', 'PPTX', 'XLS', 'XLSX'].includes(fmt)
    const isHtml = fmt === 'HTML' || fmt === 'HTM'

    // 并行拉取正文、引用反查与 180 天操作日志
    const metaPromise = Promise.all([
      apiJson(`docs/${encodeURIComponent(d.id)}/text`).catch(() => ({ body: '', version: 1 })),
      apiJson(`docs/${encodeURIComponent(d.id)}/citations`).catch(() => ({ items: [] })),
      apiJson(`docs/${encodeURIComponent(d.id)}/audit-logs`).catch(() => ({ items: [] })),
    ]).then(([t, c, a]) => {
      d._bodyText = t.body || ''
      d._version = typeof t.version === 'number' ? t.version : 1
      d.pages = splitTextToPages(d._bodyText)
      d.citations = c.items || []
      d.citationCount = d.citations.length
      d.log = (a.items || []).map(x => ({
        action: x.action,
        from: x.actor || '',
        to: '',
        when: Date.parse(x.createdAt) || Date.now(),
      }))
    })

    // 1. 音视频：直接设 d.url 交给原型原生 preview() 渲染（含 Range 206），并在直链失败时自动回退 Blob URL
    if (media(fmt)) {
      const fileUrl = `${base}/docs/${encodeURIComponent(d.id)}/file`
      d.url = fileUrl
      origPreview()
      const mediaEl = $('#doc audio, #doc video')
      if (mediaEl) {
        mediaEl.onerror = async () => {
          try {
            const res = await fetch(fileUrl, { credentials: 'include', headers: HEADERS })
            if (!res.ok) return
            if (activeBlobUrl) URL.revokeObjectURL(activeBlobUrl)
            activeBlobUrl = URL.createObjectURL(await res.blob())
            if (pane()?.id === d.id) mediaEl.src = activeBlobUrl
          } catch {}
        }
      }
      void metaPromise
      return
    }

    // 2. 用户主动切到「提取正文」或纯文本/Markdown 文档
    const isMdLike = ['MD', 'MARKDOWN', 'WEB', 'RICH'].includes(fmt)
    if (d._showText || (!isPdf && !isOffice && !isHtml && !isImg(fmt))) {
      const savedUrl = d.url
      d.url = ''
      if (isMdLike && !d._showText) {
        $('#doc').style.maxWidth = '880px'
        $('#doc').innerHTML = '<div class="empty">正在渲染文档…</div>'
        $('#dock').innerHTML = ''
        await metaPromise
        if (pane()?.id !== d.id) { d.url = savedUrl; return }
        $('#doc').style.maxWidth = '880px'
        $('#doc').innerHTML = `<article class="dsh-md-paper">${renderMarkdownHtml(d._bodyText || '')}</article>`
        $('#dock').innerHTML = ''
        return
      }
      origPreview()
      await metaPromise
      if (pane()?.id !== d.id) { d.url = savedUrl; return }
      origPreview()
      return
    }

    // 3. 图片 / PDF / Office(PDF) / HTML：通过 fetch 拉取 Blob URL 绕开 CSP sandbox，再按原型容器渲染
    origPreview()
    if (activeBlobUrl) { URL.revokeObjectURL(activeBlobUrl); activeBlobUrl = null }
    const ep = isOffice ? `docs/${encodeURIComponent(d.id)}/office-preview` : `docs/${encodeURIComponent(d.id)}/file`
    try {
      const res = await fetch(`${base}/${ep}`, {
        credentials: 'include',
        headers: { ...HEADERS, accept: (isPdf || isOffice) ? 'application/pdf' : '*/*' },
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      if (isHtml) {
        const htmlText = await res.text()
        if (pane()?.id !== d.id) return
        $('#doc').style.maxWidth = '1120px'
        $('#doc').innerHTML = ''
        const ifr = document.createElement('iframe')
        ifr.sandbox = 'allow-same-origin allow-scripts'
        ifr.srcdoc = htmlText
        ifr.style.cssText = 'width:100%;height:calc(100dvh - 140px);border:1px solid var(--line);border-radius:10px;background:#fff'
        $('#doc').appendChild(ifr)
        $('#dock').innerHTML = ''
      } else {
        const buf = await res.arrayBuffer()
        const mime = (isPdf || isOffice) ? 'application/pdf' : (res.headers.get('content-type') || 'application/octet-stream')
        activeBlobUrl = URL.createObjectURL(new Blob([buf], { type: mime }))
        if (pane()?.id !== d.id) return
        if (isImg(fmt)) {
          d.url = activeBlobUrl
          origPreview()
        } else {
          // PDF 与 Office(PDF) 宽幅展示
          $('#doc').style.maxWidth = '1120px'
          $('#doc').innerHTML = `<iframe title="${esc(d.name)}" src="${activeBlobUrl}" style="width:100%;height:calc(100dvh - 140px);border:1px solid var(--line);border-radius:10px;background:#fff"></iframe>`
          $('#dock').innerHTML = ''
        }
      }
      void metaPromise
    } catch (err) {
      await metaPromise
      if (pane()?.id !== d.id) return
      // 版式预览失败自动平滑降级到原型提取正文页
      d._showText = true
      d.url = ''
      origPreview()
      toast(`版式预览暂不可用（${err.message}），已切换为提取正文`)
    }
  }

  let editViewMode = 'split' // 'split' | 'visual' | 'source'

  async function renderInlineEditor(d) {
    const fmt = d.fmt.toUpperCase()
    const isHtml = fmt === 'HTML' || fmt === 'HTM'
    const isMdLike = ['MD', 'MARKDOWN', 'WEB', 'RICH'].includes(fmt)
    if (d._bodyText === undefined) {
      $('#doc').style.maxWidth = '1120px'
      $('#doc').innerHTML = '<div class="empty">正在加载文档正文…</div>'
      $('#dock').innerHTML = ''
      try {
        const t = await apiJson(`docs/${encodeURIComponent(d.id)}/text`)
        d._bodyText = t.body || ''
        d._version = typeof t.version === 'number' ? t.version : 1
      } catch (err) {
        editingDocId = ''
        toast('加载正文失败：' + (err.message || err))
        void preview()
        return
      }
    }
    if (pane()?.id !== d.id || editingDocId !== d.id) return
    if (!isHtml && !isMdLike) editViewMode = 'source'
    renderHead()
    $('#dock').innerHTML = ''
    $('#doc').style.maxWidth = editViewMode === 'source' ? '920px' : '1160px'

    const modeTabs = isHtml
      ? `<button type="button" class="dsh-ed-btn ${editViewMode === 'split' ? 'active' : ''}" data-edmode="split">双栏实时预览</button>` +
        `<button type="button" class="dsh-ed-btn ${editViewMode === 'visual' ? 'active' : ''}" data-edmode="visual">可视化编辑</button>` +
        `<button type="button" class="dsh-ed-btn ${editViewMode === 'source' ? 'active' : ''}" data-edmode="source">纯源码</button>`
      : isMdLike
        ? `<button type="button" class="dsh-ed-btn ${editViewMode === 'split' ? 'active' : ''}" data-edmode="split">双栏实时渲染</button>` +
          `<button type="button" class="dsh-ed-btn ${editViewMode === 'source' ? 'active' : ''}" data-edmode="source">纯源码</button>` +
          `<button type="button" class="dsh-ed-btn" ${act('realHostEdit', d.id)}>BlockNote 富文本</button>`
        : ''

    const mdToolbar = isMdLike && editViewMode !== 'visual'
      ? `<div class="dsh-ed-tools">` +
          `<button type="button" class="dsh-ed-btn" data-mdins="h1">H1</button>` +
          `<button type="button" class="dsh-ed-btn" data-mdins="h2">H2</button>` +
          `<button type="button" class="dsh-ed-btn" data-mdins="bold"><strong>B</strong></button>` +
          `<button type="button" class="dsh-ed-btn" data-mdins="italic"><em>I</em></button>` +
          `<button type="button" class="dsh-ed-btn" data-mdins="list">列表</button>` +
          `<button type="button" class="dsh-ed-btn" data-mdins="quote">引用</button>` +
          `<button type="button" class="dsh-ed-btn" data-mdins="code">代码</button>` +
          `<button type="button" class="dsh-ed-btn" data-mdins="table">表格</button>` +
        `</div>`
      : ''

    const showSource = editViewMode === 'split' || editViewMode === 'source'
    const showPreview = (isHtml || isMdLike) && (editViewMode === 'split' || editViewMode === 'visual')

    $('#doc').innerHTML =
      `<div class="dsh-ed-shell">` +
        `<div class="dsh-ed-bar">` +
          `<div class="dsh-ed-tools">${modeTabs}${mdToolbar}</div>` +
          `<span id="realEditCount" style="font-size:12px;color:var(--hint)">${(d._bodyText || '').length} 字 · v${d._version || 1} · Ctrl+S 保存</span>` +
        `</div>` +
        `<div class="dsh-ed-grid ${showSource && showPreview ? '' : 'single'}">` +
          (showSource
            ? `<textarea id="realEditArea" class="dsh-ed-pane" style="width:100%;resize:none;padding:14px;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:13.5px;line-height:1.7;color:var(--txt);background:var(--paper);outline:none">${esc(d._bodyText || '')}</textarea>`
            : '') +
          (showPreview
            ? (isHtml
                ? `<iframe id="realHtmlLiveFrame" class="dsh-ed-pane" sandbox="allow-same-origin allow-scripts" style="width:100%;background:#fff"></iframe>`
                : `<article id="realMdLivePreview" class="dsh-ed-pane dsh-md-paper" style="padding:20px 24px">${renderMarkdownHtml(d._bodyText || '')}</article>`)
            : '') +
        `</div>` +
      `</div>`

    const ta = $('#realEditArea')
    const htmlFrame = $('#realHtmlLiveFrame')
    const mdLive = $('#realMdLivePreview')
    let htmlTimer = null

    const syncHtmlFrame = (code, editable) => {
      if (!htmlFrame) return
      htmlFrame.onload = () => {
        try {
          const doc = htmlFrame.contentDocument
          if (!doc) return
          if (editable) {
            doc.designMode = 'on'
            doc.addEventListener('input', () => {
              const serialized = '<!DOCTYPE html>\n' + doc.documentElement.outerHTML
              d._bodyText = serialized
              if (ta) ta.value = serialized
              const cnt = $('#realEditCount')
              if (cnt) cnt.textContent = `${serialized.length} 字 · v${d._version || 1} · 可视化已修改 · Ctrl+S 保存`
            })
          }
        } catch {}
      }
      htmlFrame.srcdoc = code
    }

    if (isHtml && htmlFrame) {
      syncHtmlFrame(d._bodyText || '', editViewMode === 'visual')
    }

    if (ta) {
      ta.focus()
      ta.addEventListener('input', () => {
        d._bodyText = ta.value
        const cnt = $('#realEditCount')
        if (cnt) cnt.textContent = `${ta.value.length} 字 · v${d._version || 1} · Ctrl+S 保存`
        if (mdLive) mdLive.innerHTML = renderMarkdownHtml(ta.value)
        if (isHtml && htmlFrame) {
          if (htmlTimer) clearTimeout(htmlTimer)
          htmlTimer = setTimeout(() => syncHtmlFrame(ta.value, false), 220)
        }
      })
      ta.addEventListener('keydown', ev => {
        if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 's') {
          ev.preventDefault()
          void saveInlineEditor(d)
        }
      })
    }

    // 模式切换 & Markdown 快捷插入按钮事件
    $$('[data-edmode]').forEach(b => {
      b.addEventListener('click', () => {
        if (ta) d._bodyText = ta.value
        editViewMode = b.dataset.edmode
        void renderInlineEditor(d)
      })
    })
    $$('[data-mdins]').forEach(b => {
      b.addEventListener('click', () => {
        if (!ta) return
        const start = ta.selectionStart
        const end = ta.selectionEnd
        const sel = ta.value.slice(start, end) || '文本'
        const map = {
          h1: `# ${sel}`,
          h2: `## ${sel}`,
          bold: `**${sel}**`,
          italic: `*${sel}*`,
          list: `\n- ${sel}\n- 列表项`,
          quote: `\n> ${sel}`,
          code: `\n\`\`\`\n${sel}\n\`\`\`\n`,
          table: `\n| 列1 | 列2 |\n| --- | --- |\n| 内容 | 内容 |\n`,
        }
        const ins = map[b.dataset.mdins] || sel
        ta.setRangeText(ins, start, end, 'end')
        ta.focus()
        ta.dispatchEvent(new Event('input'))
      })
    })
  }

  async function saveInlineEditor(d) {
    const ta = $('#realEditArea')
    const htmlFrame = $('#realHtmlLiveFrame')
    let nextBody = ta ? ta.value : (d._bodyText || '')
    if (!ta && htmlFrame) {
      try {
        const doc = htmlFrame.contentDocument
        if (doc?.documentElement) nextBody = '<!DOCTYPE html>\n' + doc.documentElement.outerHTML
      } catch {}
    }
    if (!nextBody.trim()) {
      toast('正文内容不能为空')
      return
    }
    try {
      const saved = await apiJson(`docs/${encodeURIComponent(d.id)}/text`, {
        method: 'PUT',
        body: JSON.stringify({ body: nextBody, expectedVersion: d._version || 1, summary: '在线编辑保存' }),
      })
      d._bodyText = saved.body
      d._version = saved.version
      d.pages = splitTextToPages(saved.body)
      d.charCount = saved.body.length
      editingDocId = ''
      toast(`已保存（v${saved.version}）`)
      renderHead()
      void preview()
      void syncFromBackend(true)
    } catch (err) {
      toast('保存失败：' + (err.message || err))
    }
  }

  function enterInlineEdit(d) {
    closePop()
    if (current !== d.id) {
      current = d.id
      list()
    }
    const fmt = d.fmt.toUpperCase()
    editViewMode = (fmt === 'HTML' || fmt === 'HTM') ? 'visual' : 'split'
    editingDocId = d.id
    void renderInlineEditor(d)
  }

  // 资料信息弹窗：以标准 .kv 全宽行展示「文件位置 + 复制路径 + 定位文件」，完全对齐原型网格
  const origMetaContent = metadataContent
  metadataContent = function realMetaContent(d) {
    let html = origMetaContent(d)
    const loc = d.filePath || d.link || '仅存储在数据库（纯文本 / 对话沉淀）'
    const locRow = `<span>文件位置</span><div style="min-width:0"><div style="word-break:break-all;font-size:12px;color:var(--txt)">${esc(loc)}</div>` +
      (d.filePath ? `<div class="row g4" style="margin-top:4px"><button type="button" class="link" data-real="copyPath" data-id="${esc(d.id)}">复制路径</button><button type="button" class="link" data-real="revealPath" data-id="${esc(d.id)}">定位文件</button></div>` : '') +
      `</div>`
    return html.replace('</div><details>', locRow + '</div><details>')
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

  // 覆写上传：立刻关闭添加窗口，走真实 preflight + 同名冲突三选一 + POST /documents/upload
  uploadFiles = async function realUploadFiles(files, targetFolder = '') {
    closePop()
    if (!$('#shade').hidden) closeModal()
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

  // 覆写贴链接：若已在「添加资料」弹窗里输入了链接则直接抓取并关闭窗口，否则弹窗输入
  pasteLink = function realPasteLink(targetFolder = '') {
    const inlineInputs = $$('input[id^="uploadLink"]')
    const inlineUrls = inlineInputs.map(el => el.value.trim()).filter(Boolean)
    if (inlineInputs.length > 0 && inlineUrls.length > 0) {
      closePop()
      if (!$('#shade').hidden) closeModal()
      void (async () => {
        for (const u of inlineUrls) {
          try {
            await apiJson('web-clip', { method: 'POST', body: JSON.stringify({ url: u, ...(targetFolder ? { folderId: targetFolder } : {}) }) })
            toast('已提交网页剪藏：' + u)
          } catch (err) {
            toast('剪藏失败：' + (err.message || err))
          }
        }
        setTimeout(() => void syncFromBackend(true), 1000)
      })()
      return
    }
    closePop()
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
    if (doName === 'realToggleText') {
      const d = get(id)
      if (!d) return
      d._showText = !d._showText
      void preview()
      return
    }
    if (doName === 'realInlineEdit') {
      const d = get(id)
      if (d) enterInlineEdit(d)
      return
    }
    if (doName === 'realSaveEdit') {
      const d = get(id) || pane()
      if (d) void saveInlineEditor(d)
      return
    }
    if (doName === 'realCancelEdit') {
      editingDocId = ''
      renderHead()
      void preview()
      return
    }
    if (doName === 'realUniverEdit' || doName === 'realHostEdit') {
      closePop()
      const d = get(id)
      window.parent?.postMessage({
        type: 'dsh-interact-action',
        action: 'open-editor',
        docId: id,
        title: d?.name || id,
        originalFilename: d?.original || d?.name || id,
        format: (d?.fmt || 'md').toLowerCase(),
      }, '*')
      return
    }
    if (doName === 'openWiki') {
      closePop()
      window.parent?.postMessage({ type: 'dsh-interact-action', action: 'open-wiki' }, '*')
      return
    }
    if (doName === 'openSettings' || doName === 'settings') {
      closePop()
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({ type: 'dsh-interact-action', action: 'open-settings' }, '*')
        return
      }
      return origExec('settings', id, el)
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
