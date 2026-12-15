const DEFAULT_ENDPOINT = 'http://127.0.0.1:3000/knowledge-local/v1/web-clip'

const endpointEl = document.getElementById('endpoint')
const kbNameEl = document.getElementById('kbName')
const groupEl = document.getElementById('group')
const tokenEl = document.getElementById('token')
const clipBtn = document.getElementById('clipBtn')
const statusEl = document.getElementById('status')

function setStatus(text, ok) {
  statusEl.textContent = text
  statusEl.className = ok === undefined ? '' : ok ? 'ok' : 'err'
}

chrome.storage.local.get(['endpoint', 'kbName', 'group', 'token'], (saved) => {
  endpointEl.value = saved.endpoint || DEFAULT_ENDPOINT
  kbNameEl.value = saved.kbName || '网页抓取'
  groupEl.value = saved.group || '网页剪藏'
  tokenEl.value = saved.token || ''
})

clipBtn.addEventListener('click', async () => {
  const endpoint = (endpointEl.value || DEFAULT_ENDPOINT).trim()
  const knowledgeBaseName = (kbNameEl.value || '网页抓取').trim()
  const group = (groupEl.value || '网页剪藏').trim()
  const token = (tokenEl.value || '').trim()

  chrome.storage.local.set({ endpoint, kbName: knowledgeBaseName, group, token })

  clipBtn.disabled = true
  setStatus('正在获取当前标签页…')
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
    const url = tab?.url || ''
    if (!/^https?:\/\//i.test(url)) {
      throw new Error('仅支持剪藏 http/https 网页')
    }
    setStatus('正在提交至 DSH Knowledge 后台抓取…')
    const headers = {
      'content-type': 'application/json',
      'x-dsh-knowledge-client': 'chrome-clipper',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    }
    const resp = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({ url, knowledgeBaseName, group }),
    })
    const data = await resp.json().catch(() => ({}))
    if (!resp.ok) {
      throw new Error(data.error || `HTTP ${resp.status}`)
    }
    setStatus(`已入队剪藏：${tab?.title || url}`, true)
  } catch (err) {
    setStatus(`剪藏失败：${err?.message || String(err)}`, false)
  } finally {
    clipBtn.disabled = false
  }
})
