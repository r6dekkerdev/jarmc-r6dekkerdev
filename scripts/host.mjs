#!/usr/bin/env node
/**
 * Orquestrador do servidor Minecraft no GitHub Actions.
 *
 *   node scripts/host.mjs prepare   -> checa o estado, resolve a versão e baixa o server.jar
 *   node scripts/host.mjs run       -> hospeda o servidor e escuta os comandos do painel
 *   node scripts/host.mjs requeue   -> agenda a próxima execução (se o painel pedir "running")
 *
 * Sem dependências externas: só Node + git + java.
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { spawn, execFileSync } from 'node:child_process'

const ROOT = process.cwd()
const SERVER = path.join(ROOT, 'server')
const RT = path.join(SERVER, '.runtime')
const TMP = path.join(os.tmpdir(), 'mc-host')
const REPO_SLUG = process.env.GITHUB_REPOSITORY || ''
const API = `https://api.github.com/repos/${REPO_SLUG}`
const TOKEN = process.env.GITHUB_TOKEN || ''
const MAIN = process.env.MC_MAIN_BRANCH || 'main'
const STATUS_BRANCH = 'mc-status'
const MANIFEST_URL = 'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json'
const PAPER_API = 'https://fill.papermc.io/v3/projects/paper'
const MAX_MINUTES = Number(process.env.MC_MAX_MINUTES || 330)
const TICK_MS = 8000
// o status só vira commit a cada 5 min (ou 15 min se nada mudou) para não inflar o repositório
const STATUS_MIN_MS = 5 * 60 * 1000
const STATUS_MAX_MS = 15 * 60 * 1000

const log = (...a) => console.log(`[mc ${new Date().toISOString().slice(11, 19)}]`, ...a)

/* ------------------------------------------------------------------ utils */

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function out(key, value) {
  const file = process.env.GITHUB_OUTPUT
  if (!file) return log(`output ${key}=${value}`)
  fs.appendFileSync(file, `${key}=${value}\n`)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* ------------------------------------------------------------ GitHub API */

const ghHeaders = () => ({
  Authorization: `Bearer ${TOKEN}`,
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  'Cache-Control': 'no-cache'
})

async function ghJson(url, init = {}) {
  const res = await fetch(url, { ...init, headers: { ...ghHeaders(), ...(init.headers || {}) } })
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`GitHub ${res.status}: ${await res.text()}`)
  const text = await res.text()
  return text ? JSON.parse(text) : null
}

async function readRepoFile(file, ref = MAIN) {
  const res = await fetch(`${API}/contents/${file}?ref=${ref}`, {
    headers: { ...ghHeaders(), Accept: 'application/vnd.github.raw' }
  })
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`GitHub ${res.status} ao ler ${file}`)
  return res.text()
}

async function writeRepoFile(file, text, message, ref = MAIN) {
  const current = await ghJson(`${API}/contents/${file}?ref=${ref}`)
  const body = { message, content: Buffer.from(text).toString('base64'), branch: ref }
  if (current && current.sha) body.sha = current.sha
  const res = await fetch(`${API}/contents/${file}`, {
    method: 'PUT',
    headers: ghHeaders(),
    body: JSON.stringify(body)
  })
  if (!res.ok) throw new Error(`GitHub ${res.status} ao escrever ${file}: ${await res.text()}`)
}

async function ensureStatusBranch() {
  if (await ghJson(`${API}/git/ref/heads/${STATUS_BRANCH}`)) return
  const mainRef = await ghJson(`${API}/git/ref/heads/${MAIN}`)
  if (!mainRef) throw new Error(`branch ${MAIN} não encontrada`)
  await ghJson(`${API}/git/refs`, {
    method: 'POST',
    body: JSON.stringify({ ref: `refs/heads/${STATUS_BRANCH}`, sha: mainRef.object.sha })
  })
}

async function dispatchWorkflow() {
  const res = await fetch(`${API}/actions/workflows/minecraft.yml/dispatches`, {
    method: 'POST',
    headers: ghHeaders(),
    body: JSON.stringify({ ref: MAIN })
  })
  if (!res.ok) throw new Error(`dispatch ${res.status}: ${await res.text()}`)
}

/* ----------------------------------------------------------- versão/jar */

const getJsonUrl = async (url) => {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`HTTP ${res.status} em ${url}`)
  return res.json()
}

function mapJava(major) {
  // a 16 saiu de linha: 1.17 roda bem no 17
  return { 8: '8', 11: '11', 16: '17', 17: '17', 21: '21', 25: '25' }[major] || String(major)
}

async function resolveVersion(requested) {
  const manifest = await getJsonUrl(MANIFEST_URL)
  const id = !requested || requested === 'latest' ? manifest.latest.release : requested
  const entry = manifest.versions.find((v) => v.id === id)
  if (!entry) throw new Error(`Versão "${id}" não existe no manifesto da Mojang`)
  const versionJson = await getJsonUrl(entry.url)
  const server = versionJson.downloads && versionJson.downloads.server
  if (!server) throw new Error(`A versão ${id} não publica server.jar`)
  return {
    id,
    url: server.url,
    sha1: server.sha1,
    size: server.size,
    java: mapJava(versionJson.javaVersion ? versionJson.javaVersion.majorVersion : 8)
  }
}

async function resolvePaper(requested) {
  const mcId = !requested || requested === 'latest' ? '1.21.9' : requested
  // tenta stable primeiro, depois alpha
  let builds = await getJsonUrl(`${PAPER_API}/versions/${mcId}/builds?channel=STABLE`)
  if (!Array.isArray(builds) || builds.length === 0) {
    builds = await getJsonUrl(`${PAPER_API}/versions/${mcId}/builds`)
  }
  if (!Array.isArray(builds) || builds.length === 0) {
    throw new Error(`Paper não tem build para ${mcId}`)
  }
  const build = builds[0]
  const dl = build.downloads && build.downloads['server:default']
  if (!dl || !dl.url) throw new Error(`Paper build ${build.id} sem download`)
  // java version: 1.21.9+ precisa de java 21
  const major = Number(mcId.split('.')[1]) >= 21 ? 21 : 17
  return {
    id: mcId,
    url: dl.url,
    sha1: null,
    sha256: dl.checksums && dl.checksums.sha256,
    size: dl.size,
    java: mapJava(major),
    loader: 'paper',
    build: build.id,
    channel: build.channel
  }
}

const sha1Of = (file) => crypto.createHash('sha1').update(fs.readFileSync(file)).digest('hex')

async function ensureJar(info) {
  const dest = path.join(RT, 'server.jar')
  const checkHash = () => {
    if (!fs.existsSync(dest)) return false
    if (info.sha256) return crypto.createHash('sha256').update(fs.readFileSync(dest)).digest('hex') === info.sha256
    if (info.sha1) return sha1Of(dest) === info.sha1
    return true
  }
  if (checkHash()) {
    log(`server.jar ${info.id} já está em cache`)
    return
  }
  log(`baixando server.jar ${info.id} (${Math.round((info.size || 0) / 1048576)} MB)`)
  const res = await fetch(info.url, { headers: { 'User-Agent': 'mc-host/1.0 (dekkerdev)' } })
  if (!res.ok) throw new Error(`falha ao baixar server.jar: HTTP ${res.status}`)
  const buf = Buffer.from(await res.arrayBuffer())
  if (info.sha256 && crypto.createHash('sha256').update(buf).digest('hex') !== info.sha256) {
    throw new Error('SHA256 do server.jar não confere')
  }
  if (info.sha1 && crypto.createHash('sha1').update(buf).digest('hex') !== info.sha1) {
    throw new Error('SHA1 do server.jar não confere com o manifesto da Mojang')
  }
  fs.writeFileSync(dest, buf)
}

/* ------------------------------------------------------------ comandos */

const readSettings = () =>
  readJson(path.join(SERVER, 'settings.json')) || { version: 'latest', memory: '3G', publicAddress: '' }

async function prepare() {
  fs.mkdirSync(RT, { recursive: true })
  const state = readJson(path.join(SERVER, 'state.json')) || { desired: 'stopped' }
  const shouldRun = state.desired === 'running'
  out('should_run', shouldRun ? 'true' : 'false')
  if (!shouldRun) {
    log(`painel indica "${state.desired}" — o runner encerra sem iniciar o servidor`)
    out('mc_version', 'none')
    out('java_version', '21')
    return
  }
    const settings = readSettings()
  const loader = settings.loader || 'paper'
  const info = loader === 'paper' ? await resolvePaper(settings.version) : await resolveVersion(settings.version)
  out('mc_version', info.id)
  out('java_version', info.java)
  log(`versão ${info.id} · java ${info.java} · ${loader}${info.build ? ` build ${info.build} (${info.channel})` : ''}`)
  await ensureJar(info)
  fs.writeFileSync(
    path.join(SERVER, 'settings.json'),
    JSON.stringify({ ...settings, loader, resolvedVersion: info.id, javaVersion: info.java }, null, 2) + '\n'
  )
}

async function pollCommand() {
  const raw = await readRepoFile('server/command.json')
  if (!raw) return null
  try {
    const cmd = JSON.parse(raw)
    return cmd && cmd.id && cmd.action && cmd.action !== 'none' ? cmd : null
  } catch {
    return null
  }
}

async function acknowledgeCommand(cmd) {
  try {
    const current = await ghJson(`${API}/contents/server/command.json?ref=${MAIN}`)
    if (!current || !current.sha) return
    const body = {
      message: `runner: ${cmd.action} aplicado`,
      content: Buffer.from(
        JSON.stringify({ id: cmd.id, action: 'none', acknowledgedAt: new Date().toISOString() }, null, 2) + '\n'
      ).toString('base64'),
      branch: MAIN,
      sha: current.sha
    }
    await fetch(`${API}/contents/server/command.json`, {
      method: 'PUT',
      headers: ghHeaders(),
      body: JSON.stringify(body)
    })
  } catch (e) {
    // 409 = o painel gravou outro comando no meio; o próximo ciclo lê o novo
    log(`aviso: não limpei command.json (${e.message})`)
  }
}

/* --------------------------------------------------------------- status */

class LogReader {
  constructor(file) {
    this.file = file
    this.pos = 0
    this.ready = false
    this.players = new Set()
    this.tail = []
  }

  poll() {
    let st
    try {
      st = fs.statSync(this.file)
    } catch {
      return []
    }
    if (st.size < this.pos) {
      this.pos = 0
      this.ready = false
      this.players.clear()
    }
    if (st.size === this.pos) return []
    const start = this.ready ? this.pos : Math.max(0, st.size - 2 * 1024 * 1024)
    const buf = Buffer.alloc(st.size - start)
    const fd = fs.openSync(this.file, 'r')
    try {
      fs.readSync(fd, buf, 0, buf.length, start)
    } finally {
      fs.closeSync(fd)
    }
    this.pos = st.size
    this.ready = true
    const lines = buf
      .toString('utf8')
      .split('\n')
      .map((l) => l.replace(/\u001b\[[0-9;]*m/g, '').trimEnd())
      .filter(Boolean)
    for (const line of lines) {
      this.consume(line)
      this.tail.push(line)
    }
    if (this.tail.length > 80) this.tail = this.tail.slice(-80)
    return lines
  }

  consume(line) {
    const joined = /: ([A-Za-z0-9_]{1,16}) joined the game\b/.exec(line)
    if (joined) this.players.add(joined[1])
    const left = /: ([A-Za-z0-9_]{1,16}) lost connection|: ([A-Za-z0-9_]{1,16}) left the game\b/.exec(line)
    if (left) this.players.delete(left[1] || left[2])
    const list = /There are (\d+) of a max of (\d+) players online:?\s*(.*)$/.exec(line)
    if (list) {
      this.players = new Set(
        list[3]
          .split(/,\s*/)
          .map((s) => s.trim())
          .filter(Boolean)
      )
    }
  }
}

/* ---------------------------------------------------------------- run */

async function run() {
  const state = readJson(path.join(SERVER, 'state.json')) || { desired: 'stopped' }
  if (state.desired !== 'running') return log('estado não é "running" — encerrando')

  const settings = readSettings()
  // com Fabric o que se lança é o launcher gerado pelo instalador, não o jar da Mojang
  const jar = path.join(RT, 'server.jar')
  if (!fs.existsSync(jar)) throw new Error('server.jar ausente: rode "prepare" antes')
  fs.mkdirSync(RT, { recursive: true })
  fs.mkdirSync(TMP, { recursive: true })
  fs.writeFileSync(path.join(SERVER, 'eula.txt'), 'eula=true\n')

  // Force max-players=500 in server.properties
  try {
    let sp = fs.readFileSync(path.join(SERVER, 'server.properties'), 'utf8');
    if (/^max-players=/m.test(sp)) {
      sp = sp.replace(/^max-players=.*/m, 'max-players=500');
    } else {
      sp += String.fromCharCode(10) + 'max-players=500' + String.fromCharCode(10);
    }
    fs.writeFileSync(path.join(SERVER, 'server.properties'), sp);
    log('Forced max-players=500 in server.properties');
  } catch(e) { log('Could not force max-players: ' + e.message) }
  // Pre-create MiniMOTD config to disable max-players override (default 69)
  try {
    const mmDir = path.join(SERVER, 'plugins', 'MiniMOTD');
    fs.mkdirSync(mmDir, { recursive: true });
    const mmConf = path.join(mmDir, 'main.conf');
    if (!fs.existsSync(mmConf)) {
      const defaultConf = `icon-enabled = true
motd-enabled = true
motds = [
  {
    icon = random
    line1 = "Another MOTD"
    line2 = "much wow"
  }
]
player-count-settings {
  max-players = 500
  max-players-enabled = false
}
`;      fs.writeFileSync(mmConf, defaultConf);
      log('Created MiniMOTD config with max-players disabled');
    } else {
      // Config exists - modify it
      let cfg = fs.readFileSync(mmConf, 'utf8');
      cfg = cfg.replace(/max-playerss*=s*d+/g, 'max-players = 500');
      cfg = cfg.replace(/max-players-enableds*=s*true/g, 'max-players-enabled = false');
      fs.writeFileSync(mmConf, cfg);
      log('Updated MiniMOTD config: max-players=500, enabled=false');
    }
  } catch(e) { log('Could not fix MiniMOTD config: ' + e.message) }

  const startedAt = Date.now()
  const reader = new LogReader(path.join(SERVER, 'logs', 'latest.log'))
  const fifo = path.join(TMP, 'stdin.fifo')
  try {
    fs.unlinkSync(fifo)
  } catch {}
  execFileSync('mkfifo', [fifo])
  const stdinFd = fs.openSync(fifo, fs.constants.O_RDWR)
  const consoleLog = path.join(RT, 'console.log')
  const outFd = fs.openSync(consoleLog, 'a')

  // o java escreve em .runtime/console.log, que morre junto com o runner: sem isso um
  // crash imediato aparecia só como "java terminou (code=1)", sem motivo nenhum
  const consoleTail = (lines = 25) => {
    try {
      return fs.readFileSync(consoleLog, 'utf8').trimEnd().split('\n').slice(-lines).join('\n') || '(sem saída)'
    } catch {
      return '(sem console.log)'
    }
  }

  const mem = settings.memory || '3G'
  const javaArgs = [
    `-Xms${mem}`,
    `-Xmx${mem}`,
    '-XX:+UseG1GC',
    '-XX:+ParallelRefProcEnabled',
    '-XX:MaxGCPauseMillis=200',
    '-XX:+UnlockExperimentalVMOptions',
    '-XX:+DisableExplicitGC',
    '-XX:+AlwaysPreTouch',
    '-XX:G1NewSizePercent=30',
    '-XX:G1MaxNewSizePercent=40',
    '-XX:G1HeapRegionSize=8M',
    '-XX:G1ReservePercent=20',
    '-XX:G1HeapWastePercent=5',
    '-XX:G1MixedGCCountTarget=4',
    '-XX:InitiatingHeapOccupancyPercent=15',
    '-XX:G1MixedGCLiveThresholdPercent=90',
    '-XX:G1RSetUpdatingPauseTimePercent=5',
    '-XX:SurvivorRatio=32',
    '-XX:+PerfDisableSharedMem',
    '-XX:MaxTenuringThreshold=1',
    '-Dusing.aikars.flags=https://mcflags.emc.gs',
    '-Daikars.new.flags=true',
    '-Dfile.encoding=UTF-8',
    // caminho absoluto: o cwd do java é `server/` e o jar fica em `server/.runtime/`.
    // com 'server.jar' relativo o java morria com "Unable to access jarfile" (code=1)
    '-jar',
    jar,
    'nogui'
  ]

  let child = null
  let paused = false
  let stopping = false
  let restarts = 0
  let ready = false
  let lastCommandId = null
  let lastStatusKey = ''
  let lastStatusAt = 0
  let busy = false
  let finished = false
  let timer = null

  const send = (line) => {
    try {
      fs.writeSync(stdinFd, line.replace(/[\r\n]+/g, ' ') + '\n')
      log(`> ${line}`)
    } catch (e) {
      log(`aviso: console indisponível (${e.message})`)
    }
  }

  function startJava() {
    if (finished) return
    log(`iniciando Java com ${mem} de heap`)
    child = spawn('java', javaArgs, { cwd: SERVER, stdio: [stdinFd, outFd, outFd] })
    child.on('error', async (e) => {
      log(`falha ao iniciar o java: ${e.message}`)
      child = null
      await pushStatus('crashed')
      finish(0)
    })
    child.on('exit', async (code, signal) => {
      log(`java terminou (code=${code} signal=${signal})`)
      if (code !== 0 && !stopping) log(`saída do java:\n${consoleTail()}`)
      child = null
      ready = false
      if (stopping || finished) return
      if (restarts < 3) {
        restarts += 1
        log(`reinício automático ${restarts}/3 em 10s`)
        await sleep(10000)
        startJava()
      } else {
        log('desistindo após 3 reinícios')
        await pushStatus('crashed')
        finish(0)
      }
    })
  }

  async function waitExit(ms) {
    const started = Date.now()
    while (child && Date.now() - started < ms) await sleep(500)
    return !child
  }

  async function gracefulStop() {
    if (stopping || !child) return
    stopping = true
    if (paused) {
      try {
        process.kill(child.pid, 'SIGCONT')
      } catch {}
      paused = false
    }
    log('salvando o mundo e desligando...')
    send('say §eServidor desligando: salvando o mundo...')
    await sleep(1200)
    send('stop')
    if (!(await waitExit(90000))) {
      log('sem resposta ao stop — enviando SIGTERM')
      try {
        process.kill(child.pid, 'SIGTERM')
      } catch {}
      await waitExit(20000)
    }
  }

  function finish(code = 0, elapsedOverride) {
    if (finished) return
    finished = true
    clearInterval(timer)
    try {
      const secs = elapsedOverride != null ? elapsedOverride : Math.round((Date.now() - startedAt) / 1000)
      fs.writeFileSync(path.join(os.tmpdir(), 'mc-elapsed'), String(secs))
    } catch {}
    try {
      fs.closeSync(stdinFd)
    } catch {}
    process.exit(code)
  }

  function buildStatus(override) {
    return {
      state: override || (paused ? 'paused' : stopping ? 'stopping' : ready ? 'online' : 'starting'),
      version: settings.version,
      resolvedVersion: settings.resolvedVersion || '',
      address: settings.publicAddress || '',
      players: [...reader.players],
      startedAt: new Date(startedAt).toISOString(),
      uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
      runId: process.env.GITHUB_RUN_ID || '',
      runner: process.env.RUNNER_NAME || '',
      log: reader.tail.slice(-25),
      updatedAt: new Date().toISOString()
    }
  }

  /**
   * Publica o status no branch mc-status, mas com commit no máximo a cada 5 min
   * (15 min se nada mudou). Transições de estado furam a fila.
   */
  async function pushStatus(override) {
    const status = buildStatus(override)
    const key = JSON.stringify([status.state, status.players, status.address, status.resolvedVersion, status.log.slice(-6)])
    const age = Date.now() - lastStatusAt
    const due = override || age > (key === lastStatusKey ? STATUS_MAX_MS : STATUS_MIN_MS)
    if (!due) return
    try {
      await ensureStatusBranch()
      await writeRepoFile('status.json', JSON.stringify(status, null, 1), `status ${status.state}`, STATUS_BRANCH)
      lastStatusKey = key
      lastStatusAt = Date.now()
      log(`status publicado (${status.state})`)
    } catch (e) {
      log(`aviso: não publiquei o status (${e.message})`)
    }
  }

  async function handleCommand(cmd) {
    switch (cmd.action) {
      case 'pause':
        if (!paused && child) {
          send('say §eServidor pausado pelo painel')
          await sleep(800)
          try {
            process.kill(child.pid, 'SIGSTOP')
            paused = true
            log('processo congelado (SIGSTOP)')
          } catch (e) {
            log(`falha ao pausar: ${e.message}`)
          }
        }
        break
      case 'resume':
        if (paused && child) {
          try {
            process.kill(child.pid, 'SIGCONT')
            paused = false
            log('processo retomado (SIGCONT)')
            send('say §aServidor retomado')
          } catch (e) {
            log(`falha ao retomar: ${e.message}`)
          }
        }
        break
      case 'stop':
        await gracefulStop()
        await pushStatus('offline')
        finish(0, 0)
        return
      case 'restart':
        await gracefulStop()
        await pushStatus('offline')
        finish(0, 3600)
        return
      case 'command':
        if (paused) log('servidor pausado: comando ignorado')
        else if (typeof cmd.command === 'string' && cmd.command.trim()) send(cmd.command.trim())
        break
      default:
        log(`comando desconhecido: ${cmd.action}`)
    }
    await pushStatus()
  }

  timer = setInterval(async () => {
    if (busy || finished) return
    busy = true
    try {
      const lines = reader.poll()
      if (!ready && lines.some((l) => /Done \(/.test(l) || /For help, type "help"/.test(l))) {
        ready = true
        await pushStatus('online')
      }
      const cmd = await pollCommand().catch(() => null)
      if (cmd && cmd.id !== lastCommandId) {
        lastCommandId = cmd.id
        log(`comando do painel: ${cmd.action}`)
        await acknowledgeCommand(cmd)
        await handleCommand(cmd)
        return
      }
      if (!stopping && (Date.now() - startedAt) / 60000 > MAX_MINUTES) {
        log(`limite de ${MAX_MINUTES} min atingido — encerrando para o próximo runner assumir`)
        await gracefulStop()
        await pushStatus('offline')
        finish(0)
        return
      }
      await pushStatus()
    } catch (e) {
      log(`erro no ciclo de controle: ${e.message}`)
    } finally {
      busy = false
    }
  }, TICK_MS)

  const shutdown = async (sig) => {
    if (finished) return
    log(`sinal ${sig} recebido — tentando salvar`)
    await gracefulStop()
    finish(0)
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'))
  process.on('SIGINT', () => shutdown('SIGINT'))

  await pushStatus('starting')
  startJava()
  log(`servidor iniciado (execução ${process.env.GITHUB_RUN_ID || 'local'})`)
}

/* ------------------------------------------------------------- requeue */

async function requeue() {
  let desired = 'stopped'
  try {
    desired = JSON.parse((await readRepoFile('server/state.json')) || '{}').desired || 'stopped'
  } catch {}
  if (desired !== 'running') return log(`estado "${desired}" — não vou reagendar`)

  let elapsed = NaN
  try {
    elapsed = Number(fs.readFileSync(path.join(os.tmpdir(), 'mc-elapsed'), 'utf8').trim())
  } catch {}
  if (!Number.isFinite(elapsed)) return log('o servidor não chegou a rodar — sem reagendamento (o cron tenta de novo)')
  if (elapsed < 180) return log(`execução curta (${elapsed}s) — sem reagendamento para não entrar em loop`)

  log(`reagendando (a execução anterior durou ${Math.round(elapsed / 60)} min)`)
  await dispatchWorkflow()
}

/* ----------------------------------------------------------------- main */

const commands = { prepare, run, requeue }
if (!commands[process.argv[2]]) {
  console.error('uso: node scripts/host.mjs <prepare|run|requeue>')
  process.exit(1)
}
commands[process.argv[2]]().catch((e) => {
  log(`ERRO: ${e.stack || e.message}`)
  process.exit(1)
})
