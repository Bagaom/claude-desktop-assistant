// Claude на робочому столі: персонаж ходить по краю екрана, клік відкриває чат.
// Ctrl+Alt+V викликає чат з будь-якого місця. Голосом: «Клод, …» (вухо слухає локально).
// Гучність, пауза, треки виконуються одразу без токенів; усе інше йде повному Claude Code.
// Голос локальний (voice/server.py: whisper + Supertonic), токени на нього не йдуть.
import { app, BrowserWindow, ipcMain, screen, globalShortcut, Tray, Menu, nativeImage } from 'electron'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { writeFileSync, readFileSync, existsSync, mkdirSync, appendFileSync, unlinkSync, watch, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, extname } from 'node:path'
import { spawn } from 'node:child_process'
import { runAgent, warmAgent, media as mediaCmd } from './agent.mjs'
import { matchSkill, runSkill, startRecording, stopRecording, isRecording } from './skills.mjs'
let media = mediaCmd

const HERE = dirname(fileURLToPath(import.meta.url))
const DATA = join(HERE, 'data')
mkdirSync(DATA, { recursive: true })
const STATE = join(DATA, 'state.json')
const DEFAULTS = { model: 'claude-sonnet-5-5', effort: 'medium', safety: 'danger', loop: false, voice: true, sttLang: 'ru', ttsVoice: 'M1', wake: true, talk: false }
const state = { ...DEFAULTS, ...(existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : {}) }
const saveState = () => writeFileSync(STATE, JSON.stringify(state))

if (!app.requestSingleInstanceLock()) app.quit()

const PW = 110, PH = 96
let pet, chat, ear, tray
let walking = true
let busy = false
let listening = false
let speaking = false
let current = null // AbortController поточного запиту
const pending = new Map() // id питання -> resolve

// ---------- локальний голос ----------
const VOICE_PORT = 47911
const VOICE = `http://127.0.0.1:${VOICE_PORT}`
const PY = process.env.VOLT_PYTHON || 'python' // Python with faster-whisper (see README)
let voiceProc = null

async function voiceAlive() {
  try { return (await fetch(VOICE + '/health', { signal: AbortSignal.timeout(800) })).ok } catch { return false }
}
async function startVoice() {
  if (await voiceAlive() || !existsSync(PY)) return
  voiceProc = spawn(PY, ['-I', join(HERE, 'voice', 'server.py'), String(VOICE_PORT)], {
    windowsHide: true, env: { ...process.env, PYTHONUTF8: '1' }, stdio: 'ignore',
  })
  voiceProc.on('exit', () => { voiceProc = null })
}

// Озвучуємо лише людський текст: без коду, посилань, шляхів, id
function speakable(t) {
  return t
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]{0,40})`/g, '$1').replace(/`[^`]*`/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[A-Z]:[\\/][^\s,)]+/g, ' ')
    .replace(/\b[0-9a-f]{8}-[0-9a-f-]{27,}\b/gi, ' ')
    .replace(/[*#_>|]/g, ' ')
    .replace(/^\s*[-•\d]+[.)]?\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 700)
}
const ttsLang = (t) => /[іїєґ]/i.test(t) ? 'uk' : /[ыэъё]/i.test(t) ? 'ru' : /[а-я]/i.test(t) ? 'uk' : 'en'

let speakGen = 0
let lastSpoken = { text: '', at: 0 }
async function speak(text) {
  const gen = ++speakGen
  const clean = speakable(text)
  if (!clean || !state.voice) return
  lastSpoken = { text: clean, at: Date.now() }
  const sentences = clean.match(/[^.!?…]+[.!?…]*/g)?.map((s) => s.trim()).filter(Boolean) || [clean]
  // Склеюємо дрібні речення: менше пауз між шматками
  const parts = []
  for (const s of sentences) {
    if (parts.length && (parts[parts.length - 1].length + s.length) < 160) parts[parts.length - 1] += ' ' + s
    else parts.push(s)
  }
  for (const p of parts) {
    if (gen !== speakGen) return
    try {
      const r = await fetch(`${VOICE}/tts?lang=${ttsLang(p)}&voice=${state.ttsVoice}`, { method: 'POST', body: p })
      if (!r.ok) return
      const buf = Buffer.from(await r.arrayBuffer())
      if (gen !== speakGen) return
      chat.webContents.send('audio', buf)
    } catch { return }
  }
}

// ---------- вікна ----------
function createPet() {
  const wa = screen.getPrimaryDisplay().workArea
  pet = new BrowserWindow({
    width: PW, height: PH,
    x: wa.x + wa.width - PW - 40, y: wa.y + wa.height - PH,
    transparent: true, frame: false, resizable: false, skipTaskbar: true,
    alwaysOnTop: true, hasShadow: false, focusable: true,
    webPreferences: { preload: join(HERE, 'preload.cjs') },
  })
  pet.setAlwaysOnTop(true, 'screen-saver')
  pet.loadFile(join(HERE, 'ui', 'pet.html'))
}

function createChat() {
  chat = new BrowserWindow({
    width: 430, height: 600, minWidth: 360, minHeight: 380, show: false, frame: false, transparent: true,
    resizable: true, skipTaskbar: false, alwaysOnTop: false, title: 'Claude',
    webPreferences: { preload: join(HERE, 'preload.cjs') },
  })
  chat.loadFile(join(HERE, 'ui', 'chat.html'))
  let firstLoad = true
  chat.webContents.on('did-finish-load', () => {
    chat.webContents.send('busy', busy)
    if (firstLoad) {
      firstLoad = false
      let reason = ''
      const RF = join(DATA, 'restart-reason.json')
      try { reason = JSON.parse(readFileSync(RF, 'utf8')).reason || ''; unlinkSync(RF) } catch {}
      const interrupted = state.running || null
      if (state.running) { state.running = null; saveState() }
      chat.webContents.send('boot', { kind: 'boot', at: new Date().toISOString(), reason, interrupted })
    } else if (uiReloaded) {
      uiReloaded = false
      chat.webContents.send('boot', { kind: 'reload', at: new Date().toISOString() })
    }
  })
  chat.on('close', (e) => { if (!app.isQuitting) { e.preventDefault(); chat.hide() } })
}

function placeChat() {
  const [px, py] = pet.getPosition()
  const wa = screen.getDisplayNearestPoint({ x: px, y: py }).workArea
  const [w, h] = chat.getSize()
  const x = Math.min(Math.max(wa.x, px + PW / 2 - w / 2), wa.x + wa.width - w)
  // над звірком; як зверху нема місця, під ним
  const above = py - h - 4
  const y = above >= wa.y ? above : Math.min(py + PH + 4, wa.y + wa.height - h)
  chat.setBounds({ x: Math.round(x), y: Math.round(y), width: w, height: h })
}

function earState() {
  ear?.webContents.send('ear', { enabled: !!(state.wake || state.talk), paused: micOpen })
}

function petMode() {
  const m = listening ? 'listen' : speaking ? 'speak' : isRecording() ? 'record' : busy ? 'think' : walking ? 'walk' : 'idle'
  pet?.webContents.send('mode', m)
}

function toggleChat(force) {
  const show = force ?? !chat.isVisible()
  if (show) { placeChat(); chat.show(); chat.focus(); chat.webContents.send('focus-input') }
  else chat.hide()
  walking = !chat.isVisible()
  petMode()
}

// Прогулянка по всьому екрану: обирає випадкову точку на робочій області, іде до неї навскоси, там зупиняється роззирнутися
let dir = -1, tx = null, ty = null
let dragHold = false, menuHold = false
function newTarget(wa) {
  tx = wa.x + Math.random() * Math.max(1, wa.width - PW)
  ty = wa.y + Math.random() * Math.max(1, wa.height - PH)
}
setInterval(() => {
  if (!pet || !walking || busy || listening || speaking || dragHold || menuHold || pet.isDestroyed()) return
  const [x, y] = pet.getPosition()
  const wa = screen.getDisplayNearestPoint({ x: x + PW / 2, y: y + PH / 2 }).workArea
  // ціль поза поточним екраном (перетягнули чи змінилась роздільність): нова
  if (tx == null || tx < wa.x || tx > wa.x + wa.width - PW || ty < wa.y || ty > wa.y + wa.height - PH) newTarget(wa)
  const dx = tx - x, dy = ty - y, d = Math.hypot(dx, dy)
  if (d < 4) {
    // дійшов: роззирається 2-6 с, потім нова точка
    newTarget(wa)
    walking = false; petMode()
    setTimeout(() => { if (!chat.isVisible()) { walking = true; petMode() } }, 2000 + Math.random() * 4000)
    return
  }
  const sp = 2
  const nx = Math.min(Math.max(wa.x, x + (dx / d) * sp), wa.x + wa.width - PW)
  const ny = Math.min(Math.max(wa.y, y + (dy / d) * sp), wa.y + wa.height - PH)
  if (Math.abs(dx) > 3) dir = dx > 0 ? 1 : -1
  // Іноді змінює рішення і йде в іншу точку
  if (Math.random() < 0.003) newTarget(wa)
  // setBounds, не setPosition: на масштабі 137.5% setPosition роздуває вікно
  pet.setBounds({ x: Math.round(nx), y: Math.round(ny), width: PW, height: PH })
  pet.webContents.send('dir', dir)
}, 40)

let talkPending = null // у розмові фраза, сказана поки я думав, піде наступною
function setBusy(b) {
  busy = b; petMode()
  try { chat?.webContents.send('busy', b) } catch {}
  if (!b && talkPending) { const t = talkPending; talkPending = null; setTimeout(() => chat.webContents.send('external', t), 300) }
}

ipcMain.on('pet-click', () => toggleChat())
ipcMain.on('pet-drag', (_e, { dx, dy }) => {
  const [x, y] = pet.getPosition()
  pet.setBounds({ x: x + dx, y: y + dy, width: PW, height: PH })
  walking = false
})
ipcMain.on('pet-drop', () => { if (!chat.isVisible()) setTimeout(() => { walking = true; petMode() }, 4000) })
ipcMain.on('chat-hide', () => toggleChat(false))

let uiReloaded = false

// ---------- drop on the pet: files, folders, links, text go straight into the chat ----------
const DROP_DIR = join(tmpdir(), 'volt-drop')
function cleanDropPayload(raw) {
  const paths = []
  for (const p of (Array.isArray(raw?.paths) ? raw.paths : []).slice(0, 50)) if (typeof p === 'string' && p && existsSync(p)) paths.push(p)
  // файли без шляху (картинка, перетягнута з браузера): зберігаємо у тимчасову теку
  for (const b of (Array.isArray(raw?.blobs) ? raw.blobs : []).slice(0, 5)) {
    try {
      const ext = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' }[b?.mime]
      if (!ext || typeof b.b64 !== 'string' || b.b64.length > 14e6) continue
      mkdirSync(DROP_DIR, { recursive: true })
      const p = join(DROP_DIR, Date.now() + '-' + Math.random().toString(16).slice(2, 8) + ext)
      writeFileSync(p, Buffer.from(b.b64, 'base64')); paths.push(p)
    } catch {}
  }
  const text = typeof raw?.text === 'string' ? raw.text.trim().slice(0, 20000) : ''
  return { paths, text }
}
ipcMain.on('pet-drag-over', (_e, on) => { dragHold = !!on })
ipcMain.on('pet-dropped', (_e, raw) => {
  dragHold = false
  const p = cleanDropPayload(raw)
  if (!p.paths.length && !p.text) return
  toggleChat(true)
  chat.webContents.send('drop-in', p)
})
ipcMain.on('new-session', () => { state.sessionId = null; saveState() })
ipcMain.on('stop', () => { current?.abort(); speakGen++; chat.webContents.send('audio-stop') })
const fx = (n) => { try { pet?.webContents.send('fx', n) } catch {} }
ipcMain.on('answer', (_e, { id, ok }) => { pending.get(id)?.(ok); pending.delete(id); fx('asked') })
let micOpen = false // мікрофон кнопкою в чаті: вухо мовчить, щоб не ділити мікрофон
ipcMain.on('listening', (_e, on) => { listening = on; micOpen = on; if (on) { speakGen++; chat.webContents.send('audio-stop') } petMode(); earState() })
ipcMain.on('speaking', (_e, on) => { speaking = on; petMode(); earState() })
ipcMain.handle('settings', (_e, patch) => {
  if (patch) { Object.assign(state, patch); if (patch.talk) { talkSeen = Date.now(); forceRec = true }
    if (patch.talk === false) { flushRec = true; chunkQ.push(Buffer.alloc(0)); if (!streaming) pumpStream() } // рація: друге натискання віддає сказане
    saveState(); earState()
  }
  const { sessionId, ...s } = state
  return s
})

const LOOP_MAX = 12
const LOOP_FIRST = '\n\n[Режим loop: працюй, доки задача не виконана повністю і не перевірена. Не питай дозволу продовжувати. Коли все готово, останній рядок відповіді: ГОТОВО]'
const LOOP_NEXT = 'Продовжуй задачу. Якщо вона повністю виконана й перевірена, коротко підсумуй і напиши останнім рядком ГОТОВО.'

ipcMain.on('learn', (_e, name) => { if (isRecording()) learnStop(true); else learnStart(name || '') })
ipcMain.handle('send', async (_e, text, opts = {}) => {
  if (busy) return { error: 'Я ще думаю над попереднім' }
  const plain = text.replace(/^🎙\s*/u, '').trim()
  if (!opts.voice && !state.loop) {
    if (isLearnCmd(plain)) { await onVoice(plain); return { ok: true } }
    const sk = matchSkill(plain)
    if (sk) { await doSkill(sk, plain); return { ok: true } }
  }
  setBusy(true)
  state.running = { prompt: plain.slice(0, 500), at: Date.now() }; saveState()
  speakGen++
  current = new AbortController()
  const send = (ch, d) => chat.webContents.send(ch, d)
  let last = ''
  try {
    const rounds = state.loop ? LOOP_MAX : 1
    for (let i = 0; i < rounds; i++) {
      if (current.signal.aborted) break
      if (state.loop && i > 0) send('tool', `loop: коло ${i + 1}`)
      const first = (opts.voice ? '[Голос] ' : '') + text.replace(/^🎙\s*/u, '') + (state.loop ? LOOP_FIRST : '')
      const r = await runAgent(i === 0 ? first : LOOP_NEXT, {
        sessionId: state.sessionId,
        model: state.model,
        effort: state.effort,
        safety: state.safety,
        signal: current.signal,
        onText: (t) => { last = t; send('reply', t) },
        onTool: (n, inp) => send('tool', `${n} ${JSON.stringify(inp).slice(0, 120)}`),
        ask: (q) => new Promise((resolve) => {
          const id = Date.now() + Math.random()
          pending.set(id, resolve)
          fx('ask')
          toggleChat(true)
          send('ask', { id, text: q })
        }),
      })
      state.sessionId = r.sessionId
      saveState()
      if (r.text) last = r.text
      if (!state.loop || /ГОТОВО\s*$/.test(last.trim())) break
    }
    if (last) speak(last.replace(/ГОТОВО\s*$/, ''))
    return { ok: true }
  } catch (err) {
    if (!current?.signal.aborted) fx('error')
    if (current?.signal.aborted) return { error: 'зупинено' }
    return { error: String(err?.message || err).slice(0, 300) }
  } finally {
    current = null
    state.running = null; saveState()
    setBusy(false)
  }
})

// ---------- вухо: «Клод, …» ----------
function createEar() {
  ear = new BrowserWindow({ show: false, webPreferences: { preload: join(HERE, 'preload.cjs'), backgroundThrottling: false } })
  ear.loadFile(join(HERE, 'ui', 'ear.html'))
  ear.webContents.on('did-finish-load', earState)
}

let hearing = false
let awaitCommand = 0 // після голого «Клод» наступна фраза протягом 8 с = команда
let talkSeen = Date.now() // режим розмови: остання прийнята фраза (10 хв тиші = вимкнути)
const heardQ = []      // фрази, що прийшли, поки попередня ще розпізнається: не губимо
const TALK_ON = /^(давай поговоримо|давай поговорим|режим розмови|режим разговора|увімкни розмову|включи разговор|поговори зі мною|поговори со мной)$/i
const TALK_OFF = /^(кінець розмови|конец разговора|вимкни розмову|выключи разговор|досить розмови|хватит разговаривать|режим розмови вимкни)$/i
const EAR_LOG = join(HERE, 'data', 'ear.log')
function earLog(line) { try { appendFileSync(EAR_LOG, `${new Date().toISOString().slice(11, 19)} ${line}\n`) } catch {} }
function setTalk(on) {
  state.talk = on; talkSeen = Date.now(); saveState(); earState()
  const { sessionId, ...st } = state; chat.webContents.send('settings', st)
}
setInterval(() => { if (state.talk && Date.now() - talkSeen > 10 * 60e3) { setTalk(false); earLog('talk off: 10 хв тиші') } }, 30e3)

ipcMain.on('ear-error', (_e, err) => { console.error('ear', err); earLog('ear error ' + err) })
// Музика тихіше, поки користувач говорить: живий powershell з eyes/duck.ps1, команди duck/restore
let duckProc = null, duckTimer = null
function duckSend(cmd) {
  try {
    if (!duckProc || duckProc.killed || duckProc.exitCode !== null) {
      duckProc = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(HERE, 'eyes', 'duck.ps1')], { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] })
      duckProc.on('error', () => {}); duckProc.stdin.on('error', () => {})
    }
    duckProc.stdin.write(cmd + '\n')
  } catch {}
}
ipcMain.on('duck', (_e, on) => {
  clearTimeout(duckTimer)
  if (!on) return void (duckTimer = setTimeout(() => duckSend('restore'), 1500)) // піднімаємо не одразу, щоб не «качало»
  duckSend('duck')
  duckTimer = setTimeout(() => duckSend('restore'), 20000) // страховка: музика не лишиться тихою
})
// Потік з вуха: шматки по 128 мс -> Silero VAD у voice-сервері -> події start/end
const chunkQ = []
let streaming = false
ipcMain.on('chunk', (_e, buf) => {
  if (!state.wake && !state.talk) return
  if (flushRec) return // після «стоп» рації хвіст не потрібен
  chunkQ.push(Buffer.from(buf)); if (chunkQ.length > 40) chunkQ.shift() // сервер лежить: не пухнемо
  if (!streaming) pumpStream()
})
async function pumpStream() {
  streaming = true
  try {
    while (chunkQ.length) {
      const body = Buffer.concat(chunkQ.splice(0))
      const force = forceRec && state.talk; forceRec = false
      const flush = flushRec && !chunkQ.length; if (flush) flushRec = false
      const r = await (await fetch(`${VOICE}/stream?speaking=${speaking ? 1 : 0}${force ? '&force=1' : ''}${flush ? '&flush=1' : ''}`, { method: 'POST', body })).json()
      onStreamEv(r)
    }
  } catch (e) { chunkQ.length = 0; earLog('stream error ' + (e?.message || e)) } finally { streaming = false }
}
let userTalking = false
let flushRec = false
let forceRec = false // «Розмова» щойно ввімкнена: почати запис одразу, не чекаючи голосу
function earStatus(s) { chat?.webContents.send('ear-status', s) }
let chunksSeen = 0
function onStreamEv(r) {
  if (++chunksSeen === 1) earLog('мікрофон: потік пішов')
  if (r.ev) earLog(`vad ${r.ev}${r.secs ? ' ' + r.secs + 's' : ''} p=${r.p}`)
  if (r.ev === 'start') {
    userTalking = true
    // Перебивання: користувач заговорив, поки Claude озвучує відповідь, і голос замовкає одразу.
    // Сама робота агента не зупиняється; нова фраза піде після неї.
    if (speaking) { speakGen++; chat.webContents.send('audio-stop'); earLog('перебивання') }
    if (state.talk) { listening = true; petMode(); earStatus('listen') }
  }
  if (r.ev === 'drop') { userTalking = false; earStatus(''); if (state.talk && !hearing) { listening = false; petMode() } }
  if (r.ev === 'end') {
    userTalking = false
    r.talk = state.talk || r.forced // фраза з рації: як у розмові, навіть якщо «Розмову» вже вимкнули
    if (r.talk) earStatus('stt')
    heardQ.push(r); if (heardQ.length > 3) heardQ.shift()
    if (!hearing) drainHeard()
  }
}
// Відлуння власного голосу, яке пройшло крізь ехопридушення: не приймати за слова користувача
function isEcho(t) {
  if (Date.now() - lastSpoken.at > 30e3) return false
  const norm = (x) => x.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter((w) => w.length > 2)
  const said = new Set(norm(lastSpoken.text)), w = norm(t)
  return w.length > 0 && w.filter((x) => said.has(x)).length / w.length >= 0.6
}
async function drainHeard() {
  hearing = true
  try { while (heardQ.length) await onHeard(heardQ.shift()) } finally { hearing = false; if (!userTalking) earStatus(''); if (!userTalking && listening && !awaitCommand) { listening = false; petMode() } }
}
async function onHeard(u) {
  const secs = u.secs
  const listen = async (mode) => (await fetch(`${VOICE}/listen?mode=${mode}&lang=${state.sttLang}&id=${u.id}`, { method: 'POST' })).json()
  try {
    const clean = (t) => t.replace(/[.!?…\s]+$/, '')
    // Режим розмови: кожна фраза без слова «Клод» іде агенту (точна модель)
    if (u.talk) {
      const r = await listen('full')
      const t = clean(r.text || '')
      earLog(`talk ${secs}s ${r.model} ${r.lp} «${r.heard}»`)
      if (t.replace(/[^\p{L}\p{N}]/gu, '').length < 3) return
      if (isEcho(t)) return earLog('  відлуння, пропуск')
      talkSeen = Date.now()
      if (TALK_OFF.test(t)) { setTalk(false); return say('Добре, чекаю на «Клод».') }
      pet.webContents.send('wake')
      return onVoice(t, !!fastCommand(t, true))
    }
    if (Date.now() - awaitCommand < 8000) { // після голого «Клод»: фраза вже команда
      awaitCommand = 0
      const quick = await listen('wake')
      const text = quick.wake ? quick.text : quick.heard
      earLog(`cmd ${secs}s «${quick.heard}»`)
      if (fastCommand(text, true)) return onVoice(clean(text), true)
      if (quick.whole) return onVoice(clean(text))
      return onVoice(clean((await listen('full')).text))
    }
    const r = await listen('wake')
    earLog(`${r.wake ? 'WAKE' : 'skip'} ${secs}s «${r.heard}»`)
    if (!r.wake) return
    if (!r.text) return onVoice('')
    pet.webContents.send('wake')
    // Проста команда (гучність, пауза, трек): виконуємо з чернетки, без повільної моделі
    if (LEARN.test(clean(r.text)) || Date.now() - awaitName < 10000) { listening = true; petMode(); return onVoice(clean((await listen('full')).text)) }
    if (isLearnCmd(clean(r.text)) || matchSkill(clean(r.text)) || fastCommand(r.text, true)) return onVoice(clean(r.text), true)
    if (r.whole) return onVoice(clean(r.text)) // base уже розібрала всю фразу впевнено
    listening = true; petMode()
    const full = await listen('full')
    earLog(`  full «${full.heard}»`)
    onVoice(clean(full.text))
  } catch (e) { earLog('error ' + (e?.message || e)) }
}

// Голосові команди без LLM: миттєво й без токенів. Повертає true, якщо виконано.
function fastCommand(raw, dry = false) {
  const t = raw.toLowerCase().replace(/[.,!?…]/g, ' ').replace(/\s+/g, ' ').trim()
  if (dry) { const real = media; media = () => 'ok'; try { return fastCommand(raw) } finally { media = real } }
  const much = /(намного|сильно|ще|ещё|еще|дуже|очень)/.test(t) ? 10 : 5
  // Прості команди короткі; довга фраза з «потише» всередині це задача для агента
  if (t.split(' ').length > 5) return null
  let m
  if (/^(стоп|хватит|замолчи|замовкни|досить|отмена|скасуй)$/.test(t)) { if (!dry) { current?.abort(); speakGen++; chat.webContents.send('audio-stop') } return 'зупинив' }
  if ((m = /(громкость|гучність|звук)\s*(на\s*)?(\d{1,3})/.exec(t))) return media('set', Math.min(100, +m[3]))
  if (/(громче|громше|погромче|гучніше|голосніше|прибав)/.test(t)) return media('up', much)
  if (/(^|\s)(по)?ти(ше|хше|ши|хіше|хо)(\s|$)|убав|зменш/.test(t)) return media('down', much)
  if (/((выключи|вимкни|убери|прибери)\s+звук|без звука|без звуку|^mute$)/.test(t)) return media('mute')
  if (/^(пауза|на паузу|постав\S* на паузу|останови\S*( музык\S*| музик\S*)?|зупини\S*( музик\S*)?|стоп музык\S*)$/.test(t)) return media('pause')
  if (/(следующ|дальше|наступн|переключи|next)/.test(t) && /(трек|песн|пісн|музык|музик|^дальше$|^наступн)/.test(t)) return media('next')
  if (/(предыдущ|попередн|прошл)/.test(t) && /(трек|песн|пісн)/.test(t)) return media('prev')
  if (/^(включи|увімкни|продолжи|продовж|верни|поверни)\s+(музыку|музику|музон|трек|песню|пісню)$/.test(t)) {
    const st = media('status')
    if (st !== 'none') return media('play')
  }
  return null
}

// ---------- навчання показом ----------
const LEARN = /^(?:нов\S*\s+(?:команд\S*|навичк\S*|скил\S*)|навчись|научись|запомни,?\s*как|запам.ятай,?\s*як|вивчи|изучи)\s*[,:-]?\s*(.*)$/i
const DONE = /^(готово|все|всё|закінчив|закончил|сохрани|збережи|стоп запис\S*|запиши)$/i
const CANCEL = /^(отмена|скасуй|скасувати|отменить)( запис\S*)?$/i
let awaitName = 0
function say(t) { chat.webContents.send('tool', '🗣 ' + t); speak(t) }

function learnStart(name) {
  name = name.replace(/[,.]?\s*(записывай|записуй|запиши|смотри|дивись)\s*$/i, '').trim()
  if (!name) { awaitName = Date.now(); say('Як назвемо команду?'); return }
  startRecording(name); petMode()
  say(`Записую «${name}». Показуй, а коли закінчиш, скажи: Клод, готово.`)
}
function learnStop(save = true) {
  const r = stopRecording({ save }); petMode()
  if (!r) return
  if (!save) return say('Скасував запис.')
  say(r.saved ? `Запам'ятав «${r.name}»: кроків ${r.steps.length}. Тепер просто скажи це.` : 'Не побачив жодної дії, нічого не зберіг.')
}
// Навичка: без ШІ. Збій: агент з підказкою, де саме зламалось
async function doSkill(sk, text) {
  chat.webContents.send('tool', `навичка «${sk.name}»`)
  const r = runSkill(sk)
  if (r.ok) { pet.webContents.send('wake'); return true }
  chat.webContents.send('tool', `навичка «${sk.name}» не спрацювала на кроці ${r.failedStep}: ${r.error}`)
  if (!chat.isVisible()) { placeChat(); chat.showInactive(); walking = false; petMode() }
  chat.webContents.send('external', `${text}\n[Навичка «${sk.name}» зламалась на кроці ${r.failedStep}: ${r.error}. Зроби це сам (skill_show покаже кроки), після успіху перезапиши навичку skill_save з тією ж назвою.]`)
  return true
}
export function isLearnCmd(t) { return LEARN.test(t) || (isRecording() && (DONE.test(t) || CANCEL.test(t))) || Date.now() - awaitName < 10000 }

async function onVoice(text, isFast = false) {
  pet.webContents.send('wake')
  if (!text) { // голе «Клод»: слухаю далі
    awaitCommand = Date.now()
    listening = true; petMode(); setTimeout(() => { listening = false; petMode() }, 8000)
    return
  }
  listening = false; petMode()
  const t = text.replace(/[.!?…]+$/, '').trim()
  if (Date.now() - awaitName < 10000) { awaitName = 0; return learnStart(t) }
  if (TALK_ON.test(t)) { setTalk(true); return say('Слухаю. Говори вільно, «кінець розмови», щоб вийти.') }
  if (TALK_OFF.test(t)) { setTalk(false); return say('Добре, чекаю на «Клод».') }
  if (isRecording()) {
    if (DONE.test(t)) return learnStop(true)
    if (CANCEL.test(t)) return learnStop(false)
  }
  const lm = LEARN.exec(t)
  if (lm) return learnStart(lm[1])
  const sk = matchSkill(t)
  if (sk) return doSkill(sk, t)
  const fast = isFast || !text ? fastCommand(text) : null
  chat.webContents.send('heard-line', fast ? `🎙 ${text} · ${fast}` : null)
  if (fast) return
  if (busy) { if (/^(стоп|хватит|отмена)/i.test(text)) current?.abort(); else if (state.talk) talkPending = text; return }
  if (!chat.isVisible()) { placeChat(); chat.showInactive(); walking = false; petMode() }
  chat.webContents.send('external', text)
}

// Розпізнавання голосу: локальний whisper у voice/server.py
ipcMain.handle('stt', async (_e, buf) => {
  try {
    if (!(await voiceAlive())) { await startVoice(); return { error: 'голос ще прогрівається, спробуй за 20 секунд' } }
    const r = await fetch(`${VOICE}/stt?lang=${state.sttLang}`, { method: 'POST', body: Buffer.from(buf) })
    const t = (await r.text()).trim()
    return r.ok ? t : { error: t.slice(0, 200) }
  } catch (err) { return { error: String(err?.message || err) } }
})

app.whenReady().then(() => {
  startVoice()
  setTimeout(() => { try { warmAgent({ sessionId: state.sessionId, model: state.model, effort: state.effort }) } catch (e) { console.error('warm', e) } }, 3000)
  createPet()
  createChat()
  createEar()
  globalShortcut.register('Control+Alt+V', () => toggleChat(true))
  tray = new Tray(nativeImage.createFromPath(join(HERE, 'ui', 'icon.png')))
  tray.setToolTip('Claude')
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Чат (Ctrl+Alt+V)', click: () => toggleChat(true) },
    { label: 'Нова розмова', click: () => { state.sessionId = null; saveState() } },
    { label: 'Вийти', click: () => { app.isQuitting = true; app.quit() } },
  ]))
  tray.on('click', () => toggleChat())
})
{
  let rlTimer = null
  const pending = new Set()
  try {
    watch(join(HERE, 'ui'), (_ev, f) => {
      if (!f || !/\.html$/.test(f)) return
      pending.add(f); clearTimeout(rlTimer)
      rlTimer = setTimeout(() => {
        const files = [...pending]; pending.clear()
        for (const f of files) {
          const w = { 'chat.html': chat, 'ear.html': ear, 'pet.html': pet }[f]
          if (w && !w.isDestroyed()) { if (f === 'chat.html') uiReloaded = true; w.webContents.reloadIgnoringCache() }
        }
      }, 500)
    })
  } catch {}
}
app.on('second-instance', () => toggleChat(true))
app.on('will-quit', () => { globalShortcut.unregisterAll(); voiceProc?.kill(); try { duckProc?.stdin.end() } catch {} })
