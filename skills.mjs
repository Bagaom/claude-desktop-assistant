// Навички: запис показом, збереження, пошук за фразою і відтворення без ШІ.
// Навичка = data/skills/<slug>.json: { name, phrases: [...], steps: [...], created, uses, fails }
import { spawn, spawnSync } from 'node:child_process'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readdirSync, readFileSync, writeFileSync, mkdirSync, existsSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createInterface } from 'node:readline'

const HERE = dirname(fileURLToPath(import.meta.url))
const DIR = join(HERE, 'data', 'skills')
mkdirSync(DIR, { recursive: true })

// ---------- зберігання ----------
const slug = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').slice(0, 60) || 'skill'
export function listSkills() {
  return readdirSync(DIR).filter((f) => f.endsWith('.json')).map((f) => {
    try { return { file: join(DIR, f), ...JSON.parse(readFileSync(join(DIR, f), 'utf8')) } } catch { return null }
  }).filter(Boolean)
}
export function saveSkill(sk) {
  const file = join(DIR, slug(sk.name) + '.json')
  const { file: _f, ...data } = sk
  writeFileSync(file, JSON.stringify(data, null, 1))
  return file
}
export function deleteSkill(name) {
  const s = findByName(name)
  if (s) unlinkSync(s.file)
  return !!s
}
export function findByName(name) {
  const n = norm(name)
  return listSkills().find((s) => norm(s.name) === n || s.phrases?.some((p) => norm(p) === n))
}

// ---------- пошук за фразою ----------
const norm = (t) => String(t).toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim()
const STOP = new Set(['будь', 'ласка', 'пожалуйста', 'мне', 'мені', 'а', 'и', 'і', 'ну', 'там', 'так', 'давай'])
// Основи слів по 5 літер: «включи/включити/включить» збігаються
const stems = (t) => norm(t).split(' ').filter((w) => w && !STOP.has(w)).map((w) => w.slice(0, Math.max(3, Math.min(5, w.length - 1))))

export function matchSkill(text) {
  const ws = stems(text)
  if (!ws.length) return null
  let best = null
  for (const s of listSkills()) {
    for (const p of [s.name, ...(s.phrases || [])]) {
      const ps = stems(p)
      if (!ps.length) continue
      const hit = ps.filter((w) => ws.includes(w)).length
      const score = hit / ps.length
      const extra = ws.length - hit
      // коротка фраза: збіг повний; довга: 75%+; зайвих слів не більше трьох
      if ((ps.length <= 2 ? score === 1 : score >= 0.75) && extra <= 3) {
        const val = score * 10 - extra
        if (!best || val > best.val) best = { skill: s, val }
      }
    }
  }
  return best?.skill || null
}

// ---------- відтворення ----------
export function runSkill(sk) {
  const file = join(tmpdir(), `claude-skill-${Date.now()}.json`)
  writeFileSync(file, JSON.stringify({ steps: sk.steps }))
  const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(HERE, 'eyes', 'replay.ps1'), '-File', file],
    { encoding: 'utf8', timeout: 60000, windowsHide: true })
  try { unlinkSync(file) } catch {}
  const lines = (r.stdout || '').trim().split('\n').map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
  const fail = lines.find((l) => l.ok === false)
  const done = lines.find((l) => l.done)
  const res = { ok: !!done && !fail, lines, error: fail?.error || (!done ? (r.stderr || 'replay не завершився').split('\n')[0] : null), failedStep: fail?.i }
  // Статистика: навичка, що часто падає, видно в списку
  if (sk.file) {
    const fresh = JSON.parse(readFileSync(sk.file, 'utf8'))
    fresh.uses = (fresh.uses || 0) + 1
    if (!res.ok) fresh.fails = (fresh.fails || 0) + 1
    fresh.lastUsed = Date.now()
    writeFileSync(sk.file, JSON.stringify(fresh, null, 1))
  }
  return res
}

export function describe(sk) {
  const steps = sk.steps.map((s, i) => {
    const w = s.win ? `${s.win.proc}` : ''
    const e = s.el?.name ? `«${s.el.name}» (${s.el.type})` : s.t === 'keys' ? keysText(s.keys) : `точка ${s.x},${s.y}`
    return `${i + 1}. ${s.t} ${e} у ${w}${s.t === 'wheel' ? ` прокрутка ${s.d}` : ''}${s.t === 'drag' ? ` на ${s.dx},${s.dy}` : ''}`
  })
  return `«${sk.name}» (фрази: ${(sk.phrases || []).join(' / ') || '-'}; запусків ${sk.uses || 0}, збоїв ${sk.fails || 0})\n` + steps.join('\n')
}
function keysText(keys = []) {
  return keys.map(([vk, m]) => (m & 1 ? 'Ctrl+' : '') + (m & 2 ? 'Alt+' : '') + (m & 4 ? 'Shift+' : '') + (m & 8 ? 'Win+' : '') + vkName(vk)).join(' ')
}
function vkName(vk) {
  const map = { 13: 'Enter', 27: 'Esc', 9: 'Tab', 32: 'Space', 8: 'Backspace', 37: '←', 38: '↑', 39: '→', 40: '↓', 46: 'Del' }
  if (map[vk]) return map[vk]
  if ((vk >= 48 && vk <= 57) || (vk >= 65 && vk <= 90)) return String.fromCharCode(vk)
  return 'vk' + vk
}

// ---------- запис показом ----------
let rec = null
export function isRecording() { return !!rec }

export function startRecording(name) {
  if (rec) return false
  const proc = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(HERE, 'eyes', 'recorder.ps1'), '-Ignore', 'volt-pet'],
    { windowsHide: true })
  const events = []
  createInterface({ input: proc.stdout }).on('line', (l) => { try { events.push(JSON.parse(l)) } catch {} })
  rec = { name, proc, events, started: Date.now() }
  return true
}

export function stopRecording({ save = true, phrases = [] } = {}) {
  if (!rec) return null
  const { name, proc, events } = rec
  rec = null
  try { proc.kill() } catch {}
  const steps = compose(events)
  if (!save || !steps.length) return { name, steps, saved: false }
  const old = findByName(name)
  const sk = { name, phrases: [...new Set([name, ...phrases, ...(old?.phrases || [])])], steps, created: Date.now(), uses: 0, fails: 0, source: 'demo' }
  const file = saveSkill(sk)
  return { ...sk, file, saved: true }
}

// Сирі події -> кроки: клік/подвійний/перетягування/прокрутка/клавіші
export function compose(events) {
  const steps = []
  let down = null, lastEnd = null
  const gapFrom = (ms) => (lastEnd == null ? 300 : Math.max(0, ms - lastEnd))
  for (const e of events) {
    if (e.t === 'down') { down = e; continue }
    if (e.t === 'up' && down && down.b === e.b) {
      const dx = e.x - down.x, dy = e.y - down.y
      const base = { b: down.b, win: down.win, el: down.el, x: down.x, y: down.y, gap: gapFrom(down.ms) }
      if (Math.hypot(dx, dy) > 8) steps.push({ t: 'drag', ...base, dx, dy })
      else {
        const prev = steps[steps.length - 1]
        if (prev?.t === 'click' && prev.b === 'L' && down.b === 'L' && down.ms - lastEnd < 400 && Math.hypot(prev.x - down.x, prev.y - down.y) < 6) prev.t = 'dbl'
        else steps.push({ t: 'click', ...base })
      }
      lastEnd = e.ms; down = null; continue
    }
    if (e.t === 'wheel') {
      const prev = steps[steps.length - 1]
      if (prev?.t === 'wheel' && e.ms - lastEnd < 700 && !e.win) { prev.d += e.d; lastEnd = e.ms; continue }
      if (!e.win) continue // прокрутка без контексту (над вікном Claude)
      steps.push({ t: 'wheel', win: e.win, el: e.el, x: e.x, y: e.y, d: e.d, gap: gapFrom(e.ms) })
      lastEnd = e.ms; continue
    }
    if (e.t === 'key') {
      const prev = steps[steps.length - 1]
      if (prev?.t === 'keys' && e.ms - lastEnd < 1500) prev.keys.push([e.vk, e.mods])
      else steps.push({ t: 'keys', keys: [[e.vk, e.mods]], gap: gapFrom(e.ms) })
      lastEnd = e.ms
    }
  }
  return steps
}

// ---------- самонавчання: журнал дій агента в поточному запиті ----------
let actionLog = []
export function logAction(step) { actionLog.push(step) }
export function resetActions() { actionLog = [] }
export function takeActions() { const a = actionLog; actionLog = []; return a }
export function peekActions() { return actionLog }
