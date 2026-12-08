/* Painel JarMc — conversa direto com a API do GitHub.
   O token fica só no localStorage deste navegador; nada passa por servidor nosso. */

const API = 'https://api.github.com'
const STORE = 'ultamax-mc-host'
const OAUTH_STORE = 'ultamax-mc-oauth'
const DEVICE_STORE = 'ultamax-mc-device'
// servidores conhecidos neste navegador: é o que permite trocar de servidor também no painel
// do repositório (GitHub Pages), onde /api/servers não existe
const SERVERS_STORE = 'ultamax-mc-servers'
const STATUS_BRANCH = 'mc-status'
const POLL_MS = 20000
// relay que repassa as duas rotas OAuth do GitHub (o navegador não pode chamá-las por CORS)
const OAUTH_PROXY_DEFAULT = 'https://ultamax-mc-oauth-relay-nv82jd-preview.freebuff.site'

const FALLBACK_VERSIONS = [
  '26.3', '26.2', '26.1.2', '26.1.1', '26.1',
  '1.21.11', '1.21.10', '1.21.9', '1.21.8', '1.21.7', '1.21.6', '1.21.5',
  '1.21.4', '1.21.3', '1.21.2', '1.21.1', '1.21',
  '1.20.6', '1.20.5', '1.20.4', '1.20.2', '1.20.1', '1.20',
  '1.19.4', '1.19.2', '1.18.2', '1.17.1', '1.16.5'
]

// arquivos enviados ao criar um repositório novo (origem no painel -> destino no repo)
const TEMPLATE_FILES = [
  ['template/scripts/host.mjs', 'scripts/host.mjs'],
  ['template/github/minecraft.yml', '.github/workflows/minecraft.yml'],
  ['template/github/pages.yml', '.github/workflows/pages.yml'],
  ['template/server/settings.json', 'server/settings.json'],
  ['template/server/state.json', 'server/state.json'],
  ['template/server/server.properties', 'server/server.properties'],
  ['index.html', 'panel/index.html'],
  ['styles.css', 'panel/styles.css'],
  ['app.js', 'panel/app.js']
]

const state = {
  token: '',
  repo: '',
  branch: 'main',
  user: null,
  connected: false,
  clientId: '',
  proxy: OAUTH_PROXY_DEFAULT,
  deviceGen: 0,
  device: null,
  polling: '',
  settings: {},
  addresses: [],
  props: null,
  status: null,
  run: null,
  // repositório que o painel acabou de criar/instalar: falhou no meio, o conserto é
  // instalar nele de novo (nunca criar outro jarmc-…-2)
  lastRepo: '',
  files: [],
  currentFile: null,
  iconBase64: null,
  lastCmd: '',
  timer: null,
  busy: false
}

let afterLogin = null

const $ = (sel) => document.querySelector(sel)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* ------------------------------------------------------------- helpers */

async function gh(path, { method = 'GET', body, raw = false } = {}) {
  const res = await fetch(API + path, {
    method,
    headers: {
      Authorization: `Bearer ${state.token}`,
      Accept: raw ? 'application/vnd.github.raw' : 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28'
    },
    // `Cache-Control` como header derrubava TODA chamada em CORS (o GitHub não libera esse
    // campo no preflight); a opção `cache` do fetch dá o mesmo efeito sem preflight
    cache: 'no-store',
    body: body == null ? undefined : JSON.stringify(body)
  })
  if (!res.ok) {
    let msg = `GitHub ${res.status}`
    let data = null
    try {
      data = await res.json()
      if (data.message) msg = `${res.status} · ${data.message}`
      // o 422 do GitHub explica o problema em errors[] (nome, escopo, tamanho…) e sem isso
      // a pessoa só via "Validation Failed" sem saber o que corrigir
      if (Array.isArray(data.errors) && data.errors.length) {
        msg += ` — ${data.errors.map((e) => e.message || JSON.stringify(e)).join('; ')}`
      }
    } catch {}
    if (res.status === 403) {
      msg += /workflow/i.test(msg)
        ? ' — o token precisa do escopo "workflow" (classic) ou da permissão "Workflows: Read and write" (fine-grained)'
        : ' — o token não tem permissão para essa ação; para criar servidor use um token classic com repo + workflow'
    }
    if (res.status === 401) dropSession()
    const err = new Error(msg)
    err.status = res.status
    err.data = data
    throw err
  }
  return res
}

async function ghJson(path, opts) {
  const res = await gh(path, opts)
  const text = await res.text()
  return text ? JSON.parse(text) : null
}

async function readText(path, ref = state.branch) {
  try {
    const res = await fetch(`${API}/repos/${state.repo}/contents/${path}?ref=${ref}`, {
      headers: {
        Authorization: `Bearer ${state.token}`,
        Accept: 'application/vnd.github.raw',
        'X-GitHub-Api-Version': '2022-11-28'
      },
      cache: 'no-store'
    })
    if (res.status === 404) return null
    if (res.status === 401) {
      dropSession()
      throw new Error('sessão do GitHub expirada — entre de novo')
    }
    if (!res.ok) throw new Error(`GitHub ${res.status} ao ler ${path}`)
    return res.text()
  } catch (e) {
    if (e.status === 404) return null
    throw e
  }
}

function b64(str) {
  const bytes = new TextEncoder().encode(str)
  let bin = ''
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(bin)
}

async function writeFile(path, content, message, { base64 = false } = {}) {
  let sha = null
  try {
    const meta = await ghJson(`/repos/${state.repo}/contents/${path}?ref=${state.branch}`)
    if (meta && meta.sha) sha = meta.sha
  } catch (e) {
    if (e.status !== 404) throw e
  }
  const body = { message, content: base64 ? content : b64(content), branch: state.branch }
  if (sha) body.sha = sha
  await gh(`/repos/${state.repo}/contents/${path}`, { method: 'PUT', body })
}

function toast(msg, isError = false) {
  const el = $('#toast')
  el.textContent = msg
  el.className = isError ? 'toast err' : 'toast'
  el.hidden = false
  clearTimeout(toast._t)
  toast._t = setTimeout(() => (el.hidden = true), 5600)
}

function setConn(text, kind = '') {
  const el = $('#connState')
  el.textContent = text
  el.className = 'pill' + (kind ? ' ' + kind : '')
  const login = $('#loginBtn')
  if (login) login.hidden = !!state.token
  // o card de status também depende de quem está logado (senão ficava "Entre com o GitHub")
  renderStatus()
}

function hint(target, text, isError = false) {
  const el = typeof target === 'string' ? $(target) : target
  if (!el) return
  el.textContent = text
  el.style.color = isError ? 'var(--red)' : ''
}

const bool = (v) => (v ? 'true' : 'false')

/* ------------------------------------------------------------ endereços */

// um servidor pode responder por vários nomes (meuservidor.com, jogar.meuservidor.com…):
// guarda a lista toda e mantém `publicAddress` como o primeiro, para quem só lê um
function parseAddresses(text) {
  const seen = new Set()
  const list = []
  for (const raw of String(text || '').split(/[\s,;]+/)) {
    const host = raw.trim().replace(/^[a-z]+:\/\//i, '').replace(/\/+$/, '')
    if (!host || !/^[a-z0-9.-]+(:\d{1,5})?$/i.test(host)) continue
    const key = host.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    list.push(host)
  }
  return list
}

function addressesOf(settings, status) {
  const fromStatus = status && Array.isArray(status.addresses) ? status.addresses : null
  const stored = settings && Array.isArray(settings.addresses) ? settings.addresses : null
  const list = fromStatus || stored || []
  if (list.length) return list
  const single = (status && status.address) || (settings && settings.publicAddress) || ''
  return single ? [single] : []
}

/* montador de endereço: nome + sufixo (.com, .com.br, .jarmc) -> lista de endereços */
function renderAddrChips() {
  const list = $('#addrChips')
  if (!list) return
  if (!state.addresses.length) {
    list.innerHTML = '<li class="muted tiny">nenhum endereço ainda — escreva o nome e clique em Adicionar</li>'
    return
  }
  list.innerHTML = state.addresses
    .map(
      (addr, i) => `<li>
        <code>${escapeHtml(addr)}</code>
        ${i === 0 ? '<span class="tag">principal</span>' : ''}
        <button class="chip-x" data-rm="${escapeHtml(addr)}" title="remover" aria-label="remover ${escapeHtml(addr)}">×</button>
      </li>`
    )
    .join('')
}

function addAddress() {
  const input = $('#addrName')
  const raw = input.value.trim()
  if (!raw) return toast('Escreva o nome do servidor para montar o endereço', true)
  // com ponto já é endereço completo (playit.gg, IP, domínio próprio); sem ponto usa o sufixo
  const full = raw.includes('.') ? raw : raw + $('#addrSuffix').value
  const next = parseAddresses([...state.addresses, full].join(' '))
  if (next.length === state.addresses.length) return toast(`${full} já está na lista`, true)
  state.addresses = next
  input.value = ''
  renderAddrChips()
  toast(`${full} adicionado`)
}

function removeAddress(addr) {
  state.addresses = state.addresses.filter((a) => a !== addr)
  renderAddrChips()
}

function fmtUptime(sec) {
  if (!sec || sec < 0) return '—'
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = Math.floor(sec % 60)
  if (h) return `${h}h ${m}m`
  if (m) return `${m}m ${s}s`
  return `${s}s`
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
}

/* ------------------------------------------- server.properties (com ordem) */

function parseProps(text) {
  const lines = text.split(/\r?\n/)
  return {
    get(key) {
      const line = lines.find((l) => l.startsWith(key + '='))
      return line === undefined ? undefined : line.slice(key.length + 1)
    },
    set(key, value) {
      if (value === undefined) return
      const idx = lines.findIndex((l) => l.startsWith(key + '='))
      if (idx >= 0) lines[idx] = `${key}=${value}`
      else lines.push(`${key}=${value}`)
    },
    toString() {
      return lines.join('\n').replace(/\n+$/, '') + '\n'
    }
  }
}

/* ----------------------------------------------------------- modal/login */

const VIEW_IDS = { account: 'viewAccount', device: 'viewDevice', busy: 'viewRepoBusy' }

function showView(name) {
  $('#modal').hidden = false
  for (const [key, id] of Object.entries(VIEW_IDS)) $('#' + id).hidden = key !== name
  if (name === 'account') {
    $('#clientIdInput').value = state.clientId
    $('#proxyInput').value = state.proxy
  }
  if (name === 'busy') $('#busyBar').style.width = '0%'
}

// fechar o modal não cancela mais o código pendente: o login segue em segundo plano
// e entra sozinho quando a pessoa autoriza na aba do GitHub
function closeModal() {
  $('#modal').hidden = true
}

// o valor digitado vale na hora: ler só dentro do `startLogin` fazia o botão do cabeçalho
// decidir pela tela de conta e reescrever o campo com o client id antigo (vazio)
function readOauthInputs() {
  const id = $('#clientIdInput').value.trim()
  if (id) state.clientId = id
  const proxy = $('#proxyInput').value.trim()
  if (proxy) state.proxy = proxy
  saveOauth()
  return state.clientId
}

// o código pendente vale mais que a aba: guardado, um F5 volta a consultar o mesmo device code
// em vez de pedir outro e perder a autorização que a pessoa já deu
function saveDevice() {
  try {
    if (state.device) localStorage.setItem(DEVICE_STORE, JSON.stringify(state.device))
    else localStorage.removeItem(DEVICE_STORE)
  } catch {}
}

function saveOauth() {
  localStorage.setItem(OAUTH_STORE, JSON.stringify({ clientId: state.clientId, proxy: state.proxy }))
}

function saveStore() {
  localStorage.setItem(STORE, JSON.stringify({ repo: state.repo, token: state.token, branch: state.branch }))
}

// token recusado (revogado/expirado): sem isso o painel ficava preso em "desconectado"
// e o botão de entrar abria a lista de repositórios com erro em vez do login
function dropSession() {
  state.token = ''
  state.user = null
  state.connected = false
  localStorage.removeItem(STORE)
  setConn('desconectado')
}

async function oauthPost(path, params) {
  if (!state.proxy) throw new Error('configure o proxy do login (aba "proxy do login")')
  const res = await fetch(state.proxy.replace(/\/+$/, '') + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params)
  })
  const data = await res.json().catch(() => ({}))
  return data
}

// mostra o código pendente na tela e liga o botão que abre a página do GitHub
function showDevice(device) {
  const url = device.verification_uri_complete || device.verification_uri || 'https://github.com/login/device'
  $('#userCode').textContent = device.user_code
  // a página abre por um link comum: `window.open` daqui trocava a aba do próprio painel
  $('#openDeviceBtn').href = url
  showView('device')
  return url
}

// a tela de login só aparece quando falta token. Depois de entrar, o painel segue sozinho
// para o que a pessoa pediu (criar o servidor) — sem lista de repositórios no caminho.
async function openLogin(next = null) {
  if (typeof next === 'function') afterLogin = next
  readOauthInputs()
  if (state.token) {
    closeModal()
    return finishLogin()
  }
  $('#modal').hidden = false
  if (!state.clientId) return showView('account')
  // código ainda válido continua valendo: pedir outro aqui era o que deixava o painel
  // preso em "não autorizado" depois que a pessoa já tinha autorizado o código da tela
  if (state.device && Date.now() < state.device.expiresAt) {
    showDevice(state.device)
    return pollDevice(state.device)
  }
  showView('device')
  $('#userCode').textContent = '————'
  hint('#deviceHint', 'pedindo um código ao GitHub…')
  await startLogin()
}

// fim do login: atualiza a sidebar e executa o que estava esperando o token
async function finishLogin() {
  const next = afterLogin
  afterLogin = null
  if (!state.user) {
    try {
      state.user = await ghJson('/user')
    } catch (e) {
      return toast(`Login falhou: ${e.message}`, true)
    }
  }
  setConn(state.user.login, 'ok')
  closeModal()
  renderServers()
  if (next) return next()
  toast(`Entrou como ${state.user.login}`)
}

async function startLogin({ fresh = false } = {}) {
  readOauthInputs()

  if (!state.clientId) return toast('Cole o Client ID do OAuth App', true)

  if (!fresh && state.device && Date.now() < state.device.expiresAt) {
    showDevice(state.device)
    return pollDevice(state.device)
  }

  try {
    const res = await oauthPost('/device-code', { client_id: state.clientId, scope: 'repo workflow' })
    if (!res.device_code) throw new Error(res.error_description || res.error || 'resposta inesperada do GitHub')

    state.device = { ...res, expiresAt: Date.now() + Math.min(res.expires_in || 900, 900) * 1000 }
    $('#deviceLog').textContent = ''
    logDevice('device-code', { user_code: res.user_code, device: shortCode(res.device_code), client: shortCode(state.clientId), interval: res.interval })
    saveDevice()
    showDevice(state.device)
    hint('#deviceHint', 'cole o código no GitHub; esta tela detecta sozinha quando você autorizar')

    pollDevice(state.device)
  } catch (e) {
    toast(`Falha no login: ${e.message}`, true)
    showView('account')
  }
}

// cada resposta do relay fica visível na tela: sem isso "ainda não autorizado" não diz
// se o problema é código errado, código vencido ou o relay recusando o pedido
const shortCode = (s) => (s ? `${s.slice(0, 4)}…${s.slice(-4)}` : '?')

// o log vai morar na tela: token de verdade nunca entra nele
const redact = (res) => (res && res.access_token ? { ...res, access_token: `${String(res.access_token).slice(0, 4)}…(oculto)` } : res)

function logDevice(step, payload) {
  const el = $('#deviceLog')
  if (!el) return
  const line = `${new Date().toLocaleTimeString()} ${step} → ${JSON.stringify(payload)}`
  el.hidden = false
  el.textContent = [line, el.textContent].filter(Boolean).join('\n').split('\n').slice(0, 6).join('\n')
}

const MAX_POLL_WAIT = 15000

// o GitHub devolve `slow_down` quando a consulta vem cedo demais, com o novo intervalo;
// ignorar esse número mantinha o laço batendo no limite e nunca via o token
async function pollDevice(device) {
  if (state.polling === device.device_code) return
  const gen = ++state.deviceGen
  state.polling = device.device_code
  // teto de 15s: medido — consultar a cada 15s não dispara slow_down, e sem teto o
  // `interval` pedido pelo GitHub crescia até 60s e o login demorava um minuto pra aparecer
  let wait = Math.min(MAX_POLL_WAIT, Math.max(5, device.interval || 5) * 1000)

  try {
    while (gen === state.deviceGen && Date.now() < device.expiresAt) {
      await sleep(wait)
      if (gen !== state.deviceGen) return

      let res
      try {
        res = await oauthPost('/access-token', {
          client_id: state.clientId,
          device_code: device.device_code,
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code'
        })
      } catch (e) {
        logDevice('rede', { error: e.message })
        hint('#deviceHint', `erro de rede: ${e.message}`, true)
        continue
      }
      logDevice('access-token', { device: shortCode(device.device_code), client: shortCode(state.clientId), ...redact(res) })

      if (res.access_token) {
        state.device = null
        return onToken(res.access_token)
      }
      if (res.error === 'authorization_pending') {
        hint('#deviceHint', `aguardando você autorizar o código ${device.user_code} no GitHub — esta tela entra sozinha`)
        continue
      }
      if (res.error === 'slow_down') {
        wait = Math.min(MAX_POLL_WAIT, Math.max(10, Number(res.interval) || 10) * 1000)
        hint('#deviceHint', 'aguardando você autorizar no GitHub…')
        continue
      }
      if (res.error === 'expired_token' || res.error === 'access_denied' || res.error === 'bad_verification_code') {
        state.device = null
        const why = res.error === 'access_denied' ? 'autorização recusada' : 'esse código expirou ou já foi usado'
        return hint('#deviceHint', `${why} — clique em "novo código"`, true)
      }
      hint('#deviceHint', res.error_description || res.error || 'falhou', true)
    }
    if (gen === state.deviceGen) {
      state.device = null
      hint('#deviceHint', 'o código expirou — clique em "novo código"', true)
    }
  } finally {
    if (state.polling === device.device_code) state.polling = ''
  }
}

// consulta manual: tira a pessoa da dependência do laço automático
async function verifyNow() {
  const device = state.device
  if (!device) return toast('Nenhum código ativo — clique em "novo código"', true)
  hint('#deviceHint', 'consultando o GitHub…')
  let res
  try {
    res = await oauthPost('/access-token', {
      client_id: state.clientId,
      device_code: device.device_code,
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code'
    })
  } catch (e) {
    logDevice('rede', { error: e.message })
    return hint('#deviceHint', `erro de rede: ${e.message}`, true)
  }
  logDevice('access-token (manual)', redact(res))
  if (res.access_token) {
    state.device = null
    return onToken(res.access_token)
  }
  if (res.error === 'authorization_pending') {
    return hint('#deviceHint', 'o GitHub ainda não registrou a autorização — confira se o código digitado é este mesmo', true)
  }
  if (res.error === 'slow_down') return hint('#deviceHint', 'o GitHub pediu uma pausa de alguns segundos — a tela segue tentando sozinha')
  hint('#deviceHint', res.error_description || res.error || 'falhou', true)
}

// caminho alternativo ao device flow: um PAT válido entra direto, sem código e sem relay
async function loginWithToken() {
  const input = $('#patInput')
  const token = input.value.trim()
  if (!token) return toast('Cole o token pessoal do GitHub', true)

  let scopes = ''
  try {
    const res = await fetch(`${API}/user`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28'
      }
    })
    // token clássico lista os escopos aqui; fine-grained não devolve nada, por isso o aviso
    // abaixo só aparece quando a lista existe
    scopes = res.headers.get('x-oauth-scopes') || ''
    if (!res.ok) throw new Error(res.status === 401 ? 'token inválido ou revogado' : `GitHub ${res.status}`)
  } catch (e) {
    return toast(`Token recusado: ${e.message}`, true)
  }

  await onToken(token)
  input.value = ''
  if (state.token && scopes && !/\bworkflow\b/.test(scopes)) {
    toast('Entrou, mas o token não tem o escopo workflow — criar repositório com workflows vai falhar', true)
  } else if (state.token && token.startsWith('github_pat_')) {
    toast('Entrou. Token fine-grained: para criar servidor precisa de Contents, Workflows e Administration (Read and write)')
  }
}

async function onToken(token) {
  state.token = token
  state.device = null
  saveDevice()
  // mata qualquer laço de device flow em andamento: ele não pode trocar a sessão já válida
  state.deviceGen += 1
  try {
    state.user = await ghJson('/user')
    saveStore()
    await finishLogin()
  } catch (e) {
    toast(`Login falhou: ${e.message}`, true)
    state.token = ''
  }
}

/* ------------------------------------------------------------ repositórios */

async function loadTemplate() {
  const files = []
  for (const [src, dest] of TEMPLATE_FILES) {
    const res = await fetch(src, { cache: 'no-store' })
    if (!res.ok)
      throw new Error(
        `template "${src}" não encontrado (HTTP ${res.status}) — o painel publicado precisa rodar scripts/stage-template.mjs antes do deploy`
      )
    files.push({ path: dest, content: await res.text() })
  }
  return files
}

// token fine-grained sem "Workflows: Read and write" (ou classic sem `workflow`) só é descoberto
// aqui, no envio da árvore, porque o GitHub não informa essas permissões antes de escrever.
// Nesse ponto o repositório JÁ existe, então a mensagem precisa dizer isso e como consertar
// sem deixar a pessoa achando que basta tentar de novo (o que criaria jarmc-…-2).
function workflowScopeError(fullName) {
  const err = new Error(
    `o repositório ${fullName} já foi criado, mas o GitHub recusou os arquivos de .github/workflows: ` +
      'o token não tem permissão de workflow (classic: escopo "workflow"; fine-grained: "Workflows: Read and write"). ' +
      `Nada foi perdido: corrija o token e clique em "Instalar servidor em ${fullName}" aqui embaixo — não crie outro repositório.`
  )
  err.status = 403
  // a mensagem já explica o passo e o conserto: o prefixo "parei em …" só atrapalharia
  err.selfExplained = true
  return err
}

async function seedRepo(fullName, branch = 'main', serverName = '') {
  const files = await loadTemplate()

  // o nome do servidor é o nome do repositório: grava também no settings para o runner
  if (serverName) {
    const settings = files.find((f) => f.path === 'server/settings.json')
    if (settings) {
      settings.content = JSON.stringify({ ...JSON.parse(settings.content), name: serverName }, null, 2) + '\n'
    }
  }

  // num repositório vazio o `git/ref` responde 409 ("Git Repository is empty"), não 404
  let parent = null
  let baseTree = null
  try {
    parent = (await ghJson(`/repos/${fullName}/git/ref/heads/${branch}`)).object.sha
    baseTree = (await ghJson(`/repos/${fullName}/git/commits/${parent}`)).tree.sha
  } catch {
    parent = null
    baseTree = null
  }

  // repositório sem nenhum commit: além do ref, o próprio `git/blobs` responde 409
  // ("Git Repository is empty"). O primeiro arquivo entra pelo endpoint de contents,
  // que cria o commit inicial; o resto segue num commit só, aqui embaixo.
  if (!parent && files.length) {
    $('#busyText').textContent = `commit inicial (${files[0].path})`
    await gh(`/repos/${fullName}/contents/${files[0].path}`, {
      method: 'PUT',
      body: { message: 'servidor minecraft + painel', content: b64(files[0].content) }
    })
    files.shift()
    parent = (await ghJson(`/repos/${fullName}/git/ref/heads/${branch}`)).object.sha
    baseTree = (await ghJson(`/repos/${fullName}/git/commits/${parent}`)).tree.sha
  }

  const tree = []
  for (let i = 0; i < files.length; i++) {
    const file = files[i]
    $('#busyText').textContent = `enviando ${file.path} (${i + 1}/${files.length})`
    $('#busyBar').style.width = `${Math.round(((i + 1) / files.length) * 85)}%`
    const blob = await ghJson(`/repos/${fullName}/git/blobs`, {
      method: 'POST',
      body: { content: file.content, encoding: 'utf-8' }
    })
    tree.push({ path: file.path, mode: '100644', type: 'blob', sha: blob.sha })
  }

  // base_tree preserva o que já existe no repositório: só os caminhos nossos são trocados
  let newTree
  try {
    newTree = await ghJson(`/repos/${fullName}/git/trees`, {
      method: 'POST',
      body: baseTree ? { base_tree: baseTree, tree } : { tree }
    })
  } catch (e) {
    if (e.status === 403) throw workflowScopeError(fullName)
    throw e
  }
  const commit = await ghJson(`/repos/${fullName}/git/commits`, {
    method: 'POST',
    body: {
      message: 'servidor minecraft + painel',
      tree: newTree.sha,
      ...(parent ? { parents: [parent] } : {})
    }
  })

  if (parent) {
    // sem `force`: se alguém commitou no meio do caminho, falha em vez de apagar
    await ghJson(`/repos/${fullName}/git/refs/heads/${branch}`, { method: 'PATCH', body: { sha: commit.sha } })
  } else {
    await ghJson(`/repos/${fullName}/git/refs`, {
      method: 'POST',
      body: { ref: `refs/heads/${branch}`, sha: commit.sha }
    })
  }
}

// ativa o GitHub Pages em modo "GitHub Actions" (o mesmo do workflow do template).
// devolve null quando está ligado e o motivo quando não está: antes o painel só sabia
// dizer "ative na mão", escondendo o erro de verdade
async function enablePages(fullName) {
  try {
    await gh(`/repos/${fullName}/pages`, { method: 'POST', body: { build_type: 'workflow' } })
    return null
  } catch (e) {
    if (/already enabled/i.test(e.message)) return null
    return e.message
  }
}

async function dispatchPages(fullName, branch) {
  try {
    await gh(`/repos/${fullName}/actions/workflows/pages.yml/dispatches`, { method: 'POST', body: { ref: branch } })
  } catch {}
}

// cria o repositório; se o nome já existir, tenta -2, -3, -4
async function createUniqueRepo(name, isPrivate) {
  for (let i = 1; i <= 4; i++) {
    const tryName = i === 1 ? name : `${name}-${i}`
    $('#busyText').textContent = `criando ${tryName}`
    try {
      return await ghJson('/user/repos', {
        method: 'POST',
        body: { name: tryName, private: isPrivate, auto_init: false, description: 'Servidor Minecraft + painel (JarMc)' }
      })
    } catch (e) {
      const taken = e.status === 422 && /already exists/i.test(JSON.stringify(e.data || {}))
      if (!taken || i === 4) throw e
    }
  }
}

// o nome do servidor vira o nome do repositório ("Meu Servidor 2" -> meu-servidor-2)
function repoNameFrom(serverName) {
  return serverName
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 100)
}

// o toast some em 5 s e o erro real ficava escondido: aqui o modal fica aberto dizendo
// em que passo parou e o que a API respondeu (`#busyText` guarda o passo em andamento)
async function failCreate(prefix, e) {
  const step = ($('#busyText').textContent || 'início').replace(/\s*\(\d+\/\d+\)$/, '')
  // erros que já dizem o que aconteceu e como consertar não precisam do passo em que paramos
  const msg = e.selfExplained ? e.message : `${prefix} — parei em "${step}". Resposta: ${e.message}`
  showView('busy')
  $('#busyTitle').textContent = state.lastRepo ? 'O servidor não terminou de instalar' : 'Não deu para criar o servidor'
  $('#busyText').textContent = msg
  $('#busyBar').style.width = '100%'
  $('#busyCloseBtn').hidden = false
  // repositório já criado: o conserto é instalar nele de novo, não criar um jarmc-…-2
  const action = $('#busyActionBtn')
  if (action) {
    action.hidden = !state.lastRepo
    action.textContent = state.lastRepo ? `Instalar servidor em ${state.lastRepo}` : ''
  }
  toast(msg, true)
}

// o botão "Criar servidor" faz tudo: sem nome de repositório, sem lista, sem escolher nada.
// sem token, o login aparece na hora e a criação continua sozinha depois que ele entra.
async function createServer() {
  if (!state.token) {
    toast('Entre com o GitHub — o repositório é criado automaticamente em seguida')
    return openLogin(() => createServer())
  }

  const isPrivate = !!($('#newServerPrivate') && $('#newServerPrivate').checked)
  state.lastRepo = ''

  showView('busy')
  $('#busyCloseBtn').hidden = true
  $('#busyActionBtn').hidden = true
  $('#busyTitle').textContent = 'Criando servidor…'
  $('#busyText').textContent = 'montando o nome a partir do seu usuário…'
  try {
    $('#busyText').textContent = 'checando as permissões do token…'
    const me = await fetch(`${API}/user`, {
      headers: { Authorization: `Bearer ${state.token}`, Accept: 'application/vnd.github+json' },
      cache: 'no-store'
    })
    if (!me.ok) throw new Error(`GitHub ${me.status} ao validar o token`)
    // `null` = token fine-grained (o GitHub não lista escopos nesse caso) e a permissão de
    // workflow só aparece na hora de escrever. `''` = classic sem escopo nenhum: antes o
    // `if (scopes && …)` tratava string vazia como fine-grained e deixava passar até a 403.
    const scopes = me.headers.get('x-oauth-scopes')
    if (scopes !== null && !/\bworkflow\b/.test(scopes)) {
      const have = scopes.trim() ? `escopos atuais: ${scopes.trim()}` : 'o token não tem nenhum escopo marcado'
      throw new Error(
        `nada foi criado ainda: o token classic não tem o escopo "workflow" (${have}). ` +
          'Gere um token com "repo" + "workflow" em github.com/settings/tokens e entre de novo'
      )
    }
    const user = state.user || (state.user = await me.json())
    const login = repoNameFrom(user.login)
    if (!login) throw new Error('não consegui montar o nome do repositório a partir do seu usuário')
    const name = `jarmc-${login}`
    const serverName = `JarMc ${user.login}`
    $('#busyText').textContent = `enviando o pedido ao GitHub (${name})`

    const created = await createUniqueRepo(name, isPrivate)
    const fullName = created.full_name
    const branch = created.default_branch || 'main'
    // a partir daqui o repositório existe: toda falha vira "instalar nele", nunca "criar outro"
    state.lastRepo = fullName

    $('#busyTitle').textContent = 'Ativando o GitHub Pages…'
    let pagesError = await enablePages(fullName)

    $('#busyTitle').textContent = 'Enviando servidor e painel…'
    await seedRepo(fullName, branch, serverName)

    if (pagesError) {
      pagesError = await enablePages(fullName)
      if (!pagesError) await dispatchPages(fullName, branch)
    }

    $('#busyText').textContent = 'conectando o painel ao repositório novo'
    await connectToRepo(fullName)
    await dbSaveServer(fullName, serverName)
    await renderServers()
    const pagesNote = pagesError
      ? /403|404/.test(pagesError)
        ? ' · painel não publicado (Pages exige repo público ou GitHub Pro)'
        : ` · painel não publicado (${pagesError})`
      : ' · Pages ativado'
    toast(`${fullName} criado${pagesNote}`)
  } catch (e) {
    await failCreate('Falha ao criar servidor', e)
  }
}

// troca de servidor e "usar este repositório": só conecta, nunca cria repositório nem commit.
async function useRepo(fullName) {
  const name = String(fullName || '')
    .trim()
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '')
  if (!/^[\w.-]+\/[\w.-]+$/.test(name)) return toast('Use o formato usuario/repositorio', true)
  if (!state.token) {
    toast('Entre com o GitHub primeiro')
    return openLogin(() => useRepo(name))
  }
  if (state.connected && name === state.repo) return toast(`Você já está em ${name}`)

  // guarda o servidor atual: se o novo não abrir (nome errado, sem permissão), o painel
  // continua no antigo em vez de ficar sem repositório
  const prev = { repo: state.repo, branch: state.branch }
  try {
    state.repo = name
    const info = await ghJson(`/repos/${name}`)
    state.branch = info.default_branch || 'main'
    if (await readText('server/settings.json')) return connectToRepo(name)
    // repositório sem servidor: o painel fica onde estava e o "instalar" abaixo usa o nome
    // em lastRepo (com o branch que o installNow busca sozinho)
    state.repo = prev.repo
    state.branch = prev.branch
    state.lastRepo = name
    $('#installText').textContent = `${name} ainda não tem o servidor. Instalar agora? Vai um commit só, e o resto do repositório continua como está.`
    $('#installBox').hidden = false
    goTab('config')
    toast(`${name} ainda não tem servidor — instale na página Configurações`)
  } catch (e) {
    state.repo = prev.repo
    state.branch = prev.branch
    toast(`Não consegui abrir ${name}: ${e.message}`, true)
  }
}

async function installNow(fullName = state.lastRepo, branch = '') {
  const name = fullName || ''
  if (!name) return toast('Nenhum repositório para instalar', true)
  state.lastRepo = name
  state.repo = name
  showView('busy')
  $('#busyCloseBtn').hidden = true
  $('#busyActionBtn').hidden = true
  $('#busyTitle').textContent = 'Instalando servidor…'
  $('#busyText').textContent = 'enviando arquivos…'
  try {
    state.branch = branch || (await ghJson(`/repos/${name}`)).default_branch || 'main'
    const pagesBefore = await enablePages(name)
    await seedRepo(name, state.branch)
    let pagesError = pagesBefore ? await enablePages(name) : null
    if (pagesBefore && !pagesError) await dispatchPages(name, state.branch)
    await connectToRepo(name)
    toast(
      pagesError ? `Servidor instalado em ${name} · Pages não ativou (${pagesError})` : `Servidor instalado em ${name}`
    )
  } catch (e) {
    await failCreate('Falha ao instalar servidor', e)
  }
}

async function connectToRepo(fullName) {
  state.repo = fullName
  const info = await ghJson(`/repos/${fullName}`)
  state.branch = info.default_branch || 'main'
  state.connected = true
  saveStore()

  setConn(fullName, 'ok')
  const link = $('#repoLink')
  link.href = `https://github.com/${fullName}`
  link.hidden = false
  $('#installBox').hidden = true
  rememberServer(fullName, info.name)

  closeModal()
  await loadAll()
  startPolling()
  await renderServers()
  toast(`Conectado em ${fullName}`)
}

/* --------------------------------------------- banco de dados (D1) */
// o deploy no Freebuff tem /api/servers com D1; no GitHub Pages (estático) a rota
// não existe e o painel simplesmente ignora — nada quebra.

function localServers() {
  try {
    const list = JSON.parse(localStorage.getItem(SERVERS_STORE) || '[]')
    return Array.isArray(list) ? list.filter((s) => s && s.full_name) : []
  } catch {
    return []
  }
}

function rememberServer(fullName, name = '') {
  if (!fullName) return
  const list = localServers().filter((s) => s.full_name !== fullName)
  list.unshift({ full_name: fullName, name: name || fullName.split('/')[1], at: new Date().toISOString() })
  try {
    localStorage.setItem(SERVERS_STORE, JSON.stringify(list.slice(0, 30)))
  } catch {}
}

async function dbListServers() {
  if (!state.token) return []
  try {
    const res = await fetch('/api/servers', {
      headers: { Authorization: `Bearer ${state.token}` },
      cache: 'no-store'
    })
    if (!res.ok) return []
    const data = await res.json()
    return Array.isArray(data.servers) ? data.servers : []
  } catch {
    return []
  }
}

async function dbSaveServer(fullName, name) {
  if (!state.token) return
  try {
    await fetch('/api/servers', {
      method: 'POST',
      headers: { Authorization: `Bearer ${state.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ full_name: fullName, name }),
      cache: 'no-store'
    })
  } catch {}
}

// lista de troca de servidor: junta o que está guardado neste navegador com o que o banco
// devolve (o banco só existe no deploy Freebuff; no Pages a lista local resolve sozinha)
async function renderServers() {
  const list = $('#dbList')
  if (!list) return

  // nome mais recente vence; a data mais antiga fica (é a do primeiro registro)
  const servers = new Map()
  const add = (fullName, name, at) => {
    if (!fullName) return
    const prev = servers.get(fullName) || {}
    servers.set(fullName, { fullName, name: name || prev.name || '', at: prev.at || at || '' })
  }
  localServers().forEach((s) => add(s.full_name, s.name, s.at))
  ;(await dbListServers()).forEach((s) => add(s.full_name, s.name, s.created_at))
  add(state.repo, state.settings.name) // o servidor aberto agora aparece mesmo fora das listas

  const items = [...servers.values()]
  list.innerHTML = items.length
    ? items
        .map((s) => {
          const active = state.connected && s.fullName === state.repo
          const meta = [s.name, s.at ? new Date(s.at).toLocaleDateString('pt-BR') : ''].filter(Boolean).join(' · ')
          return `<li class="${active ? 'active' : ''}">
        <span class="repo-name">${escapeHtml(s.fullName)}</span>
        <span class="repo-meta">${escapeHtml(meta)}</span>
        <button class="btn small ${active ? 'ghost' : 'primary'}" data-db-use="${escapeHtml(s.fullName)}"${active ? ' disabled' : ''}>${active ? 'conectado' : 'trocar'}</button>
      </li>`
        })
        .join('')
    : '<li class="muted tiny">nenhum servidor ainda — clique em “Criar servidor” acima.</li>'
}

/* -------------------------------------------------------------- conexão */

async function loadAll() {
  try {
    const raw = await readText('server/settings.json')
    state.settings = raw ? JSON.parse(raw) : { version: 'latest', memory: '3G' }
  } catch {
    state.settings = { version: 'latest', memory: '3G' }
  }
  try {
    state.props = parseProps((await readText('server/server.properties')) || 'motd=Servidor\n')
  } catch {
    state.props = parseProps('motd=Servidor\n')
  }
  fillConfig()
  await loadIcon()
  await loadFiles()
  await refreshStatus()
}

/* --------------------------------------------------------------- status */

async function refreshStatus() {
  if (!state.connected || !state.repo || state.busy) return
  state.busy = true
  try {
    try {
      const raw = await readText('status.json', STATUS_BRANCH)
      state.status = raw ? JSON.parse(raw) : null
    } catch {
      state.status = null
    }
    try {
      const runs = await ghJson(`/repos/${state.repo}/actions/workflows/minecraft.yml/runs?per_page=3`)
      state.run = runs && runs.workflow_runs ? runs.workflow_runs[0] : null
    } catch {
      state.run = null
    }
    renderStatus()
  } finally {
    state.busy = false
  }
}

function activeRun() {
  const r = state.run
  if (!r) return null
  return ['in_progress', 'queued', 'waiting', 'requested', 'pending'].includes(r.status) ? r : null
}

function renderAddressList(addresses) {
  const list = $('#addressList')
  if (!list) return
  const extra = addresses.slice(1)
  list.innerHTML = extra
    .map((a) => `<li><code>${escapeHtml(a)}</code><button class="btn ghost small" data-addr="${escapeHtml(a)}">copiar</button></li>`)
    .join('')
  list.hidden = !extra.length
  const hint = $('#addrHint')
  if (hint) {
    hint.textContent =
      addresses.length > 1
        ? `${addresses.length} endereços apontam para este servidor`
        : 'configure em playit.gg → túnel TCP 127.0.0.1:25565'
  }
}

function renderStatus() {
  const s = state.status
  const run = activeRun()
  const fresh = s && s.updatedAt && Date.now() - Date.parse(s.updatedAt) < 20 * 60000

  let badge = 'offline'
  let sub = state.user
    ? `conectado como ${state.user.login} — clique em "Criar servidor" para começar`
    : 'Entre com o GitHub para começar.'

  if (state.connected) {
    sub = 'servidor desligado'
    if (s && fresh) {
      if (s.state === 'online') {
        badge = 'online'
        sub = 'servidor no ar'
      } else if (s.state === 'paused') {
        badge = 'paused'
        sub = 'servidor pausado — processo congelado'
      } else if (s.state === 'starting') {
        badge = 'starting'
        sub = 'iniciando o servidor…'
      } else if (s.state === 'stopping') {
        badge = 'starting'
        sub = 'salvando o mundo e desligando…'
      } else if (s.state === 'crashed') {
        badge = 'crashed'
        sub = 'o servidor caiu 3 vezes seguidas'
      }
    }
    if (badge === 'offline' && run) {
      badge = 'starting'
      sub = run.status === 'queued' ? 'na fila do GitHub Actions…' : 'provisionando o runner…'
    }
  }

  const badgeEl = $('#statusBadge')
  badgeEl.textContent = badge.toUpperCase()
  badgeEl.className = `badge ${badge}`
  $('#statusSub').textContent = sub

  const addresses = addressesOf(state.settings, s)
  $('#addressValue').textContent = addresses[0] || '—'
  renderAddressList(addresses)
  $('#stVersion').textContent = (s && (s.resolvedVersion || s.version)) || state.settings.version || '—'
  const maxPlayers = state.props ? state.props.get('max-players') || '20' : '20'
  $('#stPlayers').textContent = `${s && s.players ? s.players.length : 0}/${maxPlayers}`
  $('#stUptime').textContent = s && badge !== 'offline' ? fmtUptime(s.uptimeSeconds) : '—'
  $('#stRunner').textContent = s && s.runner ? `#${s.runId || '?'}` : run ? run.status : '—'

  const list = $('#playerList')
  list.innerHTML =
    s && s.players && s.players.length
      ? s.players.map((p) => `<li>${escapeHtml(p)}</li>`).join('')
      : '<li class="muted">ninguém conectado</li>'

  const log = s && s.log && s.log.length ? s.log.slice(-40).join('\n') : 'aguardando o servidor…'
  $('#logPreview').textContent = log
  $('#consoleOut').textContent = log

  const online = badge === 'online'
  const paused = badge === 'paused'
  $('#btnStart').disabled = !state.connected || online || paused || badge === 'starting'
  $('#btnPause').disabled = !online
  $('#btnResume').disabled = !paused
  $('#btnRestart').disabled = !(online || paused)
  $('#btnStop').disabled = !state.connected || badge === 'offline'
  $('#btnForce').disabled = !run

  if (s && s.updatedAt) {
    const mins = Math.max(0, Math.round((Date.now() - Date.parse(s.updatedAt)) / 60000))
    hint('#actionHint', `status atualizado ${mins === 0 ? 'agora' : `há ${mins} min`}`)
  } else {
    hint('#actionHint', '')
  }
}

/* -------------------------------------------------------------- ações  */

async function writeState(desired) {
  await writeFile(
    'server/state.json',
    JSON.stringify({ desired, updatedAt: new Date().toISOString(), updatedBy: 'painel' }, null, 2) + '\n',
    `painel: estado ${desired}`
  )
}

async function dispatch() {
  await gh(`/repos/${state.repo}/actions/workflows/minecraft.yml/dispatches`, {
    method: 'POST',
    body: { ref: state.branch }
  })
}

async function sendCommand(action, extra = {}) {
  const body = { id: crypto.randomUUID(), action, at: new Date().toISOString(), ...extra }
  await writeFile('server/command.json', JSON.stringify(body, null, 2) + '\n', `painel: comando ${action}`)
}

async function start() {
  try {
    await writeState('running')
    await dispatch()
    hint('#actionHint', 'pedido enviado — o runner leva de 1 a 3 min para subir')
    toast('Servidor iniciando… aguarde o status ficar ONLINE')
    setTimeout(refreshStatus, 5000)
  } catch (e) {
    toast(`Falha ao iniciar: ${e.message}`, true)
  }
}

async function stop({ force = false } = {}) {
  try {
    await writeState('stopped')
    if (force) {
      const runs = await ghJson(`/repos/${state.repo}/actions/workflows/minecraft.yml/runs?per_page=5`)
      for (const r of (runs && runs.workflow_runs) || []) {
        if (['in_progress', 'queued', 'waiting'].includes(r.status)) {
          await gh(`/repos/${state.repo}/actions/runs/${r.id}/cancel`, { method: 'POST' }).catch(() => {})
        }
      }
      toast('Execução cancelada à força — o progresso recente pode se perder')
    } else {
      await sendCommand('stop')
      toast('Desligando: salvando o mundo antes de sair…')
    }
    setTimeout(refreshStatus, 4000)
  } catch (e) {
    toast(`Falha ao desligar: ${e.message}`, true)
  }
}

async function command(action) {
  try {
    if (action === 'restart') await writeState('running')
    await sendCommand(action)
    toast(`Comando "${action}" enviado ao runner`)
    setTimeout(refreshStatus, 5000)
  } catch (e) {
    toast(`Falha: ${e.message}`, true)
  }
}

/* ----------------------------------------------------------- configuração */

function fillConfig() {
  const s = state.settings || {}
  const p = state.props
  const version = s.version || 'latest'
  const sel = $('#cfgVersion')

  if (![...sel.options].some((o) => o.value === version)) {
    sel.insertAdjacentHTML('beforeend', `<option value="${version}">${version}</option>`)
  }
  sel.value = version
  $('#cfgMemory').value = s.memory || '3G'
  state.addresses = addressesOf(s, null)
  renderAddrChips()

  if (p) {
    $('#cfgMotd').value = p.get('motd') ?? 'Servidor hospedado no GitHub Actions'
    $('#cfgGamemode').value = p.get('gamemode') || 'survival'
    $('#cfgDifficulty').value = p.get('difficulty') || 'normal'
    $('#cfgMaxPlayers').value = p.get('max-players') || '20'
    $('#cfgSeed').value = p.get('level-seed') || ''
    $('#cfgPvp').checked = p.get('pvp') !== 'false'
    $('#cfgHardcore').checked = p.get('hardcore') === 'true'
    $('#cfgOnline').checked = p.get('online-mode') !== 'false'
    $('#cfgWhitelist').checked = p.get('white-list') === 'true'
    $('#cfgCmdBlocks').checked = p.get('enable-command-block') === 'true'
  }
}

async function saveConfig({ thenStart = false } = {}) {
  if (!state.connected) return toast('Conecte o repositório primeiro', true)
  try {
    hint('#cfgHint', 'salvando…')
    const s = state.settings || {}
    s.version = $('#cfgVersion').value || 'latest'
    s.memory = $('#cfgMemory').value
    s.addresses = state.addresses.slice()
    s.publicAddress = s.addresses[0] || ''
    await writeFile('server/settings.json', JSON.stringify(s, null, 2) + '\n', 'painel: configurações')
    state.settings = s

    const p = state.props
    p.set('motd', $('#cfgMotd').value)
    p.set('gamemode', $('#cfgGamemode').value)
    p.set('difficulty', $('#cfgDifficulty').value)
    p.set('max-players', String(parseInt($('#cfgMaxPlayers').value, 10) || 20))
    p.set('level-seed', $('#cfgSeed').value.trim())
    p.set('pvp', bool($('#cfgPvp').checked))
    p.set('hardcore', bool($('#cfgHardcore').checked))
    p.set('online-mode', bool($('#cfgOnline').checked))
    p.set('white-list', bool($('#cfgWhitelist').checked))
    p.set('enable-command-block', bool($('#cfgCmdBlocks').checked))
    await writeFile('server/server.properties', p.toString(), 'painel: server.properties')

    if (state.iconBase64) {
      await writeFile('server/server-icon.png', state.iconBase64, 'painel: ícone do servidor', { base64: true })
      state.iconBase64 = null
    }

    hint('#cfgHint', 'salvo. Reinicie o servidor para aplicar versão, mundo e memória.')
    toast('Configuração salva no repositório')
    renderStatus()
    if (thenStart) await start()
  } catch (e) {
    hint('#cfgHint', `erro: ${e.message}`, true)
    toast(`Falha ao salvar: ${e.message}`, true)
  }
}

async function loadIcon() {
  const img = $('#cfgIconPreview')
  try {
    const meta = await ghJson(`/repos/${state.repo}/contents/server/server-icon.png?ref=${state.branch}`)
    if (meta && meta.content) {
      img.src = 'data:image/png;base64,' + meta.content.replace(/\s/g, '')
      return
    }
  } catch {}
  img.removeAttribute('src')
}

function handleIconFile(event) {
  const file = event.target.files && event.target.files[0]
  if (!file) return
  const reader = new FileReader()
  reader.onload = () => {
    const image = new Image()
    image.onload = () => {
      const canvas = document.createElement('canvas')
      canvas.width = 64
      canvas.height = 64
      canvas.getContext('2d').drawImage(image, 0, 0, 64, 64)
      const dataUrl = canvas.toDataURL('image/png')
      state.iconBase64 = dataUrl.split(',')[1]
      $('#cfgIconPreview').src = dataUrl
      hint('#iconHint', 'ícone 64×64 pronto — clique em Salvar configuração')
    }
    image.onerror = () => toast('Não consegui ler essa imagem', true)
    image.src = reader.result
  }
  reader.onerror = () => toast('Não consegui ler o arquivo', true)
  reader.readAsDataURL(file)
}

/* ------------------------------------------------------------- arquivos */

const BINARY_EXT = /\.(png|jpe?g|webp|gif|jar|zip|tar|gz|dat|nbt|mca)$/i

async function loadFiles() {
  const list = $('#fileList')
  try {
    const items = await ghJson(`/repos/${state.repo}/contents/server?ref=${state.branch}`)
    state.files = (Array.isArray(items) ? items : []).filter((i) => i.type === 'file')
    if (!state.files.length) {
      list.innerHTML = '<li class="muted">nenhum arquivo</li>'
      return
    }
    list.innerHTML = state.files
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((f) => `<li data-path="${f.path}" data-name="${f.name}">${escapeHtml(f.name)}</li>`)
      .join('')
    list.querySelectorAll('li[data-path]').forEach((li) => {
      li.addEventListener('click', () => openFile(li.dataset.path, li.dataset.name))
    })
  } catch (e) {
    list.innerHTML = `<li class="muted">${escapeHtml(e.message)}</li>`
  }
}

async function openFile(filePath, name) {
  if (BINARY_EXT.test(name)) return toast(`${name} é binário — o ícone é editado na aba de configuração`)
  try {
    state.currentFile = { path: filePath, name }
    $('#fileName').textContent = name
    $('#fileEditor').value = (await readText(filePath)) || ''
    $('#fileEditor').disabled = false
    document.querySelectorAll('#fileList li').forEach((li) => li.classList.toggle('active', li.dataset.path === filePath))
  } catch (e) {
    toast(`Falha ao abrir: ${e.message}`, true)
  }
}

async function saveFile() {
  if (!state.currentFile) return toast('Abra um arquivo primeiro', true)
  try {
    await writeFile(state.currentFile.path, $('#fileEditor').value, `painel: editar ${state.currentFile.name}`)
    toast(`${state.currentFile.name} salvo`)
    if (state.currentFile.name === 'server.properties') {
      state.props = parseProps($('#fileEditor').value)
      fillConfig()
    }
    if (state.currentFile.name === 'settings.json') {
      try {
        state.settings = JSON.parse($('#fileEditor').value)
        fillConfig()
      } catch {}
    }
  } catch (e) {
    toast(`Falha ao salvar: ${e.message}`, true)
  }
}

async function createFile() {
  const name = $('#newFileInput').value.trim()
  if (!/^[\w.-]+$/.test(name)) return toast('Nome inválido (letras, números, ponto e hífen)', true)
  try {
    await writeFile(`server/${name}`, '', `painel: criar ${name}`)
    $('#newFileInput').value = ''
    await loadFiles()
    await openFile(`server/${name}`, name)
    toast(`${name} criado`)
  } catch (e) {
    toast(`Falha ao criar: ${e.message}`, true)
  }
}

/* -------------------------------------------------------------- console */

async function sendConsole() {
  const input = $('#consoleInput')
  const text = input.value.trim()
  if (!text) return
  state.lastCmd = text
  if (!state.status || state.status.state !== 'online') {
    toast('O servidor precisa estar ONLINE para receber comandos', true)
  }
  try {
    await sendCommand('command', { command: text })
    input.value = ''
    toast('Comando enviado (a resposta aparece no próximo status)')
  } catch (e) {
    toast(`Falha: ${e.message}`, true)
  }
}

/* ---------------------------------------------------------------- boot  */

async function loadVersions() {
  const sel = $('#cfgVersion')
  sel.innerHTML = '<option value="latest">Sempre a mais recente</option>'
  try {
    const res = await fetch('https://piston-meta.mojang.com/mc/game/version_manifest_v2.json')
    if (!res.ok) throw new Error(String(res.status))
    const manifest = await res.json()
    for (const v of manifest.versions.filter((v) => v.type === 'release').slice(0, 80)) {
      sel.insertAdjacentHTML('beforeend', `<option value="${v.id}">${v.id}</option>`)
    }
    hint('#cfgVersionHint', `lista oficial da Mojang · última: ${manifest.latest.release}`)
  } catch {
    for (const v of FALLBACK_VERSIONS) sel.insertAdjacentHTML('beforeend', `<option value="${v}">${v}</option>`)
    hint('#cfgVersionHint', 'lista offline (não consegui consultar a Mojang)')
  }
  if (state.settings.version) fillConfig()
}

function startPolling() {
  clearInterval(state.timer)
  state.timer = setInterval(() => {
    if (document.hidden || !state.connected) return
    refreshStatus()
  }, POLL_MS)
}

function goTab(name) {
  const btn = [...document.querySelectorAll('.nav-item')].find((b) => b.dataset.tab === name)
  if (btn) btn.click()
}

function wire() {
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.nav-item').forEach((b) => b.classList.toggle('active', b === btn))
      document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.dataset.panel === btn.dataset.tab))
      if (btn.dataset.tab === 'arquivos') loadFiles()
      if (btn.dataset.tab !== 'servidores') refreshStatus()
    })
  })

  $('#loginBtn').addEventListener('click', () => openLogin())
  for (const sel of ['#clientIdInput', '#proxyInput']) $(sel).addEventListener('input', readOauthInputs)
  $('#modalClose').addEventListener('click', closeModal)
  $('#modal').addEventListener('click', (e) => {
    if (e.target.id === 'modal') closeModal()
  })
  $('#startLoginBtn').addEventListener('click', () => startLogin({ fresh: true }))
  $('#newCodeBtn').addEventListener('click', () => startLogin({ fresh: true }))
  $('#verifyNowBtn').addEventListener('click', verifyNow)
  $('#useTokenBtn').addEventListener('click', () => showView('account'))
  $('#tokenLoginBtn').addEventListener('click', loginWithToken)
  $('#newServerBtn').addEventListener('click', createServer)
  $('#useRepoBtn').addEventListener('click', () => useRepo($('#repoInput').value))
  $('#repoInput').addEventListener('keydown', (e) => e.key === 'Enter' && useRepo($('#repoInput').value))
  // delegação na lista: os itens são recriados a cada render, o listener fica no <ul>
  $('#dbList').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-db-use]')
    if (btn) useRepo(btn.dataset.dbUse)
  })
  $('#installYesBtn').addEventListener('click', () => installNow())
  $('#installNoBtn').addEventListener('click', () => {
    state.lastRepo = ''
    state.repo = ''
    $('#installBox').hidden = true
  })
  $('#copyCodeBtn').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('#userCode').textContent)
      toast('Código copiado')
    } catch {
      toast('Copie o código manualmente')
    }
  })

  $('#btnStart').addEventListener('click', start)
  $('#btnStop').addEventListener('click', () => stop())
  $('#btnForce').addEventListener('click', () => stop({ force: true }))
  $('#btnPause').addEventListener('click', () => command('pause'))
  $('#btnResume').addEventListener('click', () => command('resume'))
  $('#btnRestart').addEventListener('click', () => command('restart'))

  $('#copyAddrBtn').addEventListener('click', async () => {
    const addresses = addressesOf(state.settings, state.status)
    if (!addresses.length) return toast('Nenhum endereço configurado', true)
    const text = addresses.join('\n')
    try {
      await navigator.clipboard.writeText(text)
      toast(addresses.length > 1 ? `${addresses.length} endereços copiados` : 'Endereço copiado')
    } catch {
      toast(text)
    }
  })

  $('#addressList').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-addr]')
    if (!btn) return
    try {
      await navigator.clipboard.writeText(btn.dataset.addr)
      toast(`${btn.dataset.addr} copiado`)
    } catch {
      toast(btn.dataset.addr)
    }
  })

  $('#addrAddBtn').addEventListener('click', addAddress)
  $('#addrName').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return
    e.preventDefault()
    addAddress()
  })
  $('#addrChips').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-rm]')
    if (btn) removeAddress(btn.dataset.rm)
  })
  $('#busyCloseBtn').addEventListener('click', closeModal)
  $('#busyActionBtn').addEventListener('click', () => installNow())

  $('#btnSaveConfig').addEventListener('click', () => saveConfig())
  $('#btnSaveStart').addEventListener('click', () => saveConfig({ thenStart: true }))
  $('#cfgIcon').addEventListener('change', handleIconFile)
  $('#btnFileSave').addEventListener('click', saveFile)
  $('#btnNewFile').addEventListener('click', createFile)

  $('#consoleSend').addEventListener('click', sendConsole)
  $('#consoleInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') sendConsole()
    if (e.key === 'ArrowUp' && state.lastCmd) {
      $('#consoleInput').value = state.lastCmd
      e.preventDefault()
    }
  })

  document.querySelectorAll('#setupChecklist input[type=checkbox]').forEach((box) => {
    const key = `mc-setup-${box.dataset.step}`
    box.checked = localStorage.getItem(key) === '1'
    box.addEventListener('change', () => localStorage.setItem(key, box.checked ? '1' : '0'))
  })
}

function boot() {
  wire()
  loadVersions()
  renderStatus()

  try {
    const oauth = JSON.parse(localStorage.getItem(OAUTH_STORE) || '{}')
    if (oauth.clientId) state.clientId = oauth.clientId
    if (oauth.proxy) state.proxy = oauth.proxy
  } catch {}
  $('#proxyInput').value = state.proxy
  $('#clientIdInput').value = state.clientId

  // código pendente guardado: o F5 mantém o mesmo código e volta a consultar o GitHub
  let pending = null
  try {
    pending = JSON.parse(localStorage.getItem(DEVICE_STORE) || 'null')
  } catch {}
  if (pending && pending.device_code && Date.now() < (pending.expiresAt || 0)) {
    state.device = pending
    $('#userCode').textContent = pending.user_code
    $('#openDeviceBtn').href = pending.verification_uri_complete || pending.verification_uri || 'https://github.com/login/device'
  } else if (pending) {
    localStorage.removeItem(DEVICE_STORE)
  }

  let saved = null
  try {
    saved = JSON.parse(localStorage.getItem(STORE) || 'null')
  } catch {}
  if (!saved || !saved.token) {
    setConn('desconectado')
    if (state.device) pollDevice(state.device)
    return
  }

  state.token = saved.token
  renderServers()
  const restore = saved.repo
    ? connectToRepo(saved.repo)
    : ghJson('/user').then((user) => {
        state.user = user
        setConn(user.login, 'ok')
      })

  restore.catch((e) => {
    if (!state.token) return toast('Sessão do GitHub expirou — clique em "Entrar com GitHub"', true)
    setConn('erro', 'err')
    toast(`Sessão antiga falhou: ${e.message}`, true)
  })
}

boot()
