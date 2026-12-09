// Пам'ять сесій: індекс ~/.claude/projects/*.jsonl і пошук «пам'ятаєш, ми робили…».
//   node sessions.mjs find <слова>     топ-5 сесій
//   node sessions.mjs recent [N]       останні сесії
//   node sessions.mjs resume <id>      відкрити термінал з claude --resume у папці сесії
// Індекс кешується в index.json: перечитується лише змінений файл.
import { readdirSync, statSync, readFileSync, writeFileSync, existsSync, createReadStream } from 'node:fs'
import { join, dirname } from 'node:path'
import { homedir } from 'node:os'
import { createInterface } from 'node:readline'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = join(homedir(), '.claude', 'projects')
const HERE = dirname(fileURLToPath(import.meta.url))
const CACHE = join(HERE, 'data', 'sessions-index.json')

function textOf(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.filter((c) => c?.type === 'text').map((c) => c.text).join(' ')
  return ''
}

// Службові вставки, не слова користувача
const NOISE = /^(<|\[Request interrupted|Caveat:|This session is being continued|Base directory for this skill)/

async function scan(file) {
  const s = { id: '', cwd: '', title: '', prompts: [], last: '', turns: 0 }
  const rl = createInterface({ input: createReadStream(file, 'utf8'), crlfDelay: Infinity })
  for await (const line of rl) {
    if (!line.includes('"type":"user"') && !line.includes('"ai-title"') && !line.includes('"custom-title"')) continue
    let r
    try { r = JSON.parse(line) } catch { continue }
    if (r.sessionId) s.id = r.sessionId
    if (r.type === 'ai-title' && r.aiTitle) s.title = r.aiTitle
    if (r.type === 'custom-title' && r.customTitle) s.title = r.customTitle
    if (r.type !== 'user' || r.isSidechain || r.isMeta) continue
    if (r.cwd && !s.cwd) s.cwd = r.cwd
    const t = textOf(r.message?.content).replace(/\s+/g, ' ').trim()
    if (!t || NOISE.test(t)) continue
    s.turns++
    if (s.prompts.length < 3) s.prompts.push(t.slice(0, 300))
    s.last = t.slice(0, 300)
  }
  return s
}

export async function buildIndex() {
  const old = existsSync(CACHE) ? JSON.parse(readFileSync(CACHE, 'utf8')) : {}
  const next = {}
  for (const dir of readdirSync(ROOT)) {
    const d = join(ROOT, dir)
    let files
    try { files = readdirSync(d).filter((f) => f.endsWith('.jsonl')) } catch { continue }
    for (const f of files) {
      const p = join(d, f)
      const st = statSync(p)
      const key = `${st.mtimeMs}|${st.size}`
      if (old[p]?.key === key) { next[p] = old[p]; continue }
      const s = await scan(p)
      if (!s.turns) continue
      next[p] = { key, mtime: st.mtimeMs, ...s, id: s.id || f.replace('.jsonl', '') }
    }
  }
  writeFileSync(CACHE, JSON.stringify(next))
  return Object.values(next)
}

// Укр/рус морфологія: порівнюємо основи по перших 5 літерах
const stem = (w) => w.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '').slice(0, 5)

export async function findSessions(query, limit = 5) {
  const all = await buildIndex()
  const q = query.split(/\s+/).map(stem).filter((w) => w.length >= 3)
  const now = Date.now()
  return all
    .map((s) => {
      const title = new Set(s.title.split(/\s+/).map(stem))
      const body = new Set([...s.prompts, s.last, s.cwd].join(' ').split(/[\s/\\-]+/).map(stem))
      let score = 0
      for (const w of q) { if (title.has(w)) score += 3; else if (body.has(w)) score += 1 }
      const days = (now - s.mtime) / 864e5
      return { ...s, score: score ? score + Math.max(0, 1 - days / 30) : 0 }
    })
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
}

export async function recentSessions(n = 8) {
  return (await buildIndex()).sort((a, b) => b.mtime - a.mtime).slice(0, n)
}

export function brief(s) {
  const d = new Date(s.mtime).toLocaleString('uk-UA', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
  const where = (s.cwd || '').replace(homedir() + '\\', '')
  return `${s.id} | ${d} | ${where} | ${s.title || s.prompts[0]?.slice(0, 80)} | останнє: ${s.last.slice(0, 120)}`
}

export function resumeSession(id) {
  const all = existsSync(CACHE) ? Object.values(JSON.parse(readFileSync(CACHE, 'utf8'))) : []
  const s = all.find((x) => x.id === id || x.id.startsWith(id))
  if (!s) throw new Error(`Сесію ${id} не знайдено`)
  const dir = s.cwd && existsSync(s.cwd) ? s.cwd : homedir()
  // Нове вікно Windows Terminal (якщо є) з продовженням саме цієї сесії
  const ps = `Start-Process wt.exe -ArgumentList '-d','${dir.replace(/'/g, "''")}','powershell','-NoExit','-Command','claude --resume ${s.id}'`
  const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8', timeout: 20000, windowsHide: true })
  if (r.status !== 0) {
    const ps2 = `Start-Process powershell -WorkingDirectory '${dir.replace(/'/g, "''")}' -ArgumentList '-NoExit','-Command','claude --resume ${s.id}'`
    spawnSync('powershell.exe', ['-NoProfile', '-Command', ps2], { encoding: 'utf8', timeout: 20000, windowsHide: true })
  }
  return `Відкрив сесію «${s.title || s.id}» у ${dir}`
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [cmd, ...rest] = process.argv.slice(2)
  if (cmd === 'find') for (const s of await findSessions(rest.join(' '))) console.log(brief(s))
  else if (cmd === 'recent') for (const s of await recentSessions(+rest[0] || 8)) console.log(brief(s))
  else if (cmd === 'resume') console.log(resumeSession(rest[0]))
  else console.log('find <слова> | recent [N] | resume <id>')
}
