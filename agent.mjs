// Мозок персонажа: Claude Agent SDK з власними інструментами «очей» і пам'яті сесій.
// Повний Claude Code (як у терміналі): усі інструменти, CLAUDE.md, пам'ять, навички, your MCP servers,
// плюс власні «очі» робочого столу. Екран читається текстом через UI Automation, скриншот останнім.
import { query, tool, createSdkMcpServer } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { spawnSync } from 'node:child_process'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFileSync, existsSync } from 'node:fs'
import { findSessions, recentSessions, brief, resumeSession } from './sessions.mjs'
import { listSkills, findByName, runSkill, saveSkill, deleteSkill, describe, logAction, takeActions, peekActions, resetActions } from './skills.mjs'
import { writeFileSync, unlinkSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'

const HERE = dirname(fileURLToPath(import.meta.url))
const EYES = join(HERE, 'eyes', 'uia.ps1')
const CONFIG = (() => {
  const p = join(HERE, 'config.json')
  return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : {}
})()
const MODEL = CONFIG.model || 'claude-sonnet-5-5'

function eyes(args) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', EYES, ...args], {
    encoding: 'utf8', timeout: 30000, windowsHide: true,
  })
  const out = (r.stdout || '').trim()
  const err = (r.stderr || '').split('\n')[0].trim()
  return out || err || '(порожньо)'
}

export function media(cmd, n) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(HERE, 'eyes', 'media.ps1'), cmd, ...(n != null ? ['-N', String(n)] : [])],
    { encoding: 'utf8', timeout: 15000, windowsHide: true })
  return (r.stdout || r.stderr || '').trim()
}

// Дія агента на екрані -> крок навички (для самонавчання): беремо елемент з кешу очей
function logEyes(n, extra) {
  try { logAction({ ...JSON.parse(eyes(['-Cmd', 'item', '-Arg', String(n)])), gap: 300, ...extra }) } catch {}
}

// Одна дія через рушій відтворення (наведення, прокрутка, перетягування, клавіші)
function act(step) {
  const file = join(tmpdir(), `claude-act-${Date.now()}.json`)
  writeFileSync(file, JSON.stringify({ steps: [{ gap: 60, ...step }] }))
  const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(HERE, 'eyes', 'replay.ps1'), '-File', file],
    { encoding: 'utf8', timeout: 30000, windowsHide: true })
  try { unlinkSync(file) } catch {}
  return (r.stdout || r.stderr || '').trim().split('\n')[0]
}
function itemStep(n) { return JSON.parse(eyes(['-Cmd', 'item', '-Arg', String(n)])) }

const VK = { enter: 13, esc: 27, escape: 27, tab: 9, space: 32, backspace: 8, delete: 46, del: 46, up: 38, down: 40, left: 37, right: 39,
  home: 36, end: 35, pageup: 33, pagedown: 34, f5: 116, f11: 122, plus: 187, minus: 189, comma: 188, period: 190 }
// «ctrl+l», «alt+f4», «space», «shift+n» -> [[vk, mods]]
export function parseKeys(s) {
  return s.split(/\s+/).filter(Boolean).map((combo) => {
    let mods = 0, vk = 0
    for (const part of combo.toLowerCase().split('+')) {
      if (part === 'ctrl') mods |= 1; else if (part === 'alt') mods |= 2; else if (part === 'shift') mods |= 4; else if (part === 'win') mods |= 8
      else if (VK[part]) vk = VK[part]
      else if (/^f\d{1,2}$/.test(part)) vk = 111 + +part.slice(1)
      else if (part.length === 1) vk = part.toUpperCase().charCodeAt(0)
    }
    return [vk, mods]
  })
}

const txt = (t) => ({ content: [{ type: 'text', text: String(t).slice(0, 12000) }] })

function screenshotTool() {
  // Зменшений знімок екрана (ширина 1024, jpeg), лише коли текстом не видно
  const file = join(process.env.TEMP || HERE, 'volt-pet-shot.jpg')
  const ps = `Add-Type -AssemblyName System.Windows.Forms,System.Drawing;
$b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds;$bmp=New-Object Drawing.Bitmap $b.Width,$b.Height;
$g=[Drawing.Graphics]::FromImage($bmp);$g.CopyFromScreen($b.Location,[Drawing.Point]::Empty,$b.Size);
$w=1024;$h=[int]($b.Height*$w/$b.Width);$s=New-Object Drawing.Bitmap $bmp,$w,$h;
$s.Save('${file.replace(/'/g, "''")}',[Drawing.Imaging.ImageFormat]::Jpeg);"$($b.Width)x$($b.Height)"`
  const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8', timeout: 20000, windowsHide: true })
  const data = readFileSync(file).toString('base64')
  return { content: [
    { type: 'text', text: `Екран ${r.stdout.trim()}, знімок зменшено до ширини 1024: множ координати на коефіцієнт.` },
    { type: 'image', data, mimeType: 'image/jpeg' },
  ] }
}

// Інструменти столу завжди завантажені: без кроку ToolSearch відповідь швидша
const T = (name, desc, schema, fn) => tool(name, desc, schema, fn, { alwaysLoad: true })

const desk = createSdkMcpServer({
  name: 'desk',
  version: '0.1.0',
  tools: [
    T('windows', 'Список відкритих вікон (процес: заголовок). Дешево.', {}, async () => txt(eyes(['-Cmd', 'windows']))),
    T('find', 'Знайти елементи у вікні за словом. НАЙДЕШЕВШИЙ спосіб побачити екран. window: частина заголовка або назва процесу, порожньо = активне вікно.',
      { text: z.string(), window: z.string().optional() },
      async ({ text, window }) => txt(eyes(['-Cmd', 'find', '-Text', text, ...(window ? ['-Arg', window] : [])]))),
    T('read', 'Усі видимі елементи вікна з номерами (~1-2k токенів). Лише коли find не допоміг.',
      { window: z.string().optional() },
      async ({ window }) => txt(eyes(['-Cmd', 'read', ...(window ? ['-Arg', window] : [])]))),
    T('focus', 'Вивести вікно на передній план і прочитати його.', { window: z.string() },
      async ({ window }) => txt(eyes(['-Cmd', 'focus', '-Arg', window]))),
    T('click', 'Натиснути елемент за номером з останнього find/read.', { n: z.number() },
      async ({ n }) => { logEyes(n, { t: 'click', b: 'L' }); return txt(eyes(['-Cmd', 'click', '-Arg', String(n)])) }),
    T('type', 'Вписати текст у поле за номером з останнього find/read.', { n: z.number(), text: z.string() },
      async ({ n, text }) => { logEyes(n, { t: 'type', text }); return txt(eyes(['-Cmd', 'type', '-Arg', String(n), '-Text', text])) }),
    T('set', 'Встановити значення повзунка (гучність у плеєрі, яскравість тощо) за номером з find/read. Повзунки видно як Slider "Назва" ="N з M".',
      { n: z.number(), value: z.number() },
      async ({ n, value }) => { logEyes(n, { t: 'set', value }); return txt(eyes(['-Cmd', 'set', '-Arg', String(n), '-Text', String(value)])) }),
    T('hover', 'Навести курсор на елемент (відкриває приховані повзунки й меню).', { n: z.number() },
      async ({ n }) => txt(act({ t: 'hover', ...itemStep(n) }))),
    T('scroll', 'Прокрутити колесом над елементом. clicks > 0 вгору, < 0 вниз.', { n: z.number(), clicks: z.number() },
      async ({ n, clicks }) => { const st = { t: 'wheel', d: clicks * 120, ...itemStep(n) }; logAction({ ...st, gap: 300 }); return txt(act(st)) }),
    T('drag', 'Перетягнути елемент на dx, dy пікселів (повзунки без значення, вікна).', { n: z.number(), dx: z.number(), dy: z.number() },
      async ({ n, dx, dy }) => { const st = { t: 'drag', dx, dy, ...itemStep(n) }; logAction({ ...st, gap: 300 }); return txt(act(st)) }),
    T('key', 'Натиснути клавіші в активному вікні: "ctrl+l", "enter", "space", "alt+f4", кілька через пробіл.', { keys: z.string() },
      async ({ keys }) => { const st = { t: 'keys', keys: parseKeys(keys) }; logAction({ ...st, gap: 200 }); return txt(act(st)) }),
    T('skills_list', 'Збережені навички (вивчені показом або тобою). Перевір ПЕРЕД діями на екрані: навичка виконується без токенів.', {},
      async () => txt(listSkills().map((s) => `«${s.name}» фрази: ${(s.phrases || []).join(' / ')} · кроків ${s.steps.length} · запусків ${s.uses || 0}, збоїв ${s.fails || 0}`).join('\n') || 'навичок ще нема')),
    T('skill_show', 'Кроки навички.', { name: z.string() },
      async ({ name }) => { const s = findByName(name); return txt(s ? describe(s) : 'нема такої') }),
    T('skill_run', 'Виконати навичку за назвою (без ШІ, ~1-2 с).', { name: z.string() },
      async ({ name }) => { const s = findByName(name); if (!s) return txt('нема такої'); const r = runSkill(s); return txt(r.ok ? 'виконано' : `збій на кроці ${r.failedStep}: ${r.error}`) }),
    T('skill_save', 'Зберегти як навичку твої дії на екрані з ЦЬОГО запиту (click/type/set/scroll/drag/key). Викликай після успіху, щоб наступного разу це робилося без ШІ. phrases: як користувач це скаже голосом.',
      { name: z.string(), phrases: z.array(z.string()).optional(), from: z.number().optional() },
      async ({ name, phrases = [], from = 0 }) => {
        const steps = peekActions().slice(from)
        if (!steps.length) return txt('нема дій для збереження')
        const old = findByName(name)
        saveSkill({ name, phrases: [...new Set([name, ...phrases, ...(old?.phrases || [])])], steps, created: Date.now(), uses: 0, fails: 0, source: 'self' })
        return txt(`збережено «${name}», кроків ${steps.length}`)
      }),
    T('skill_alias', 'Додати фрази до навички.', { name: z.string(), phrases: z.array(z.string()) },
      async ({ name, phrases }) => { const s = findByName(name); if (!s) return txt('нема такої'); s.phrases = [...new Set([...(s.phrases || []), ...phrases])]; saveSkill(s); return txt('ok') }),
    T('skill_forget', 'Видалити навичку.', { name: z.string() },
      async ({ name }) => txt(deleteSkill(name) ? 'видалено' : 'нема такої')),
    T('screenshot', 'Знімок екрана. ДОРОГО (~1.5k токенів). Тільки якщо find/read порожні (гра, canvas, відео).', {},
      async () => screenshotTool()),
    T('media', 'Музика й гучність без токенів: cmd = status|play|pause|toggle|next|prev|up|down|mute|set; n = кількість кроків (2% кожен) або рівень для set.',
      { cmd: z.string(), n: z.number().optional() },
      async ({ cmd, n }) => txt(media(cmd, n))),
    T('sessions_find', 'Знайти минулі сесії Claude Code за словами («пам\'ятаєш, ми робили…»).', { words: z.string() },
      async ({ words }) => txt((await findSessions(words)).map(brief).join('\n') || 'нічого')),
    T('sessions_recent', 'Останні сесії Claude Code.', { n: z.number().optional() },
      async ({ n }) => txt((await recentSessions(n || 8)).map(brief).join('\n'))),
    T('session_resume', 'Відкрити термінал і продовжити сесію Claude Code. Лише після згоди користувача.', { id: z.string() },
      async ({ id }) => txt(resumeSession(id))),
  ],
})

const SYSTEM_APPEND = `
# This channel: Claude as a desktop pet-assistant
You are Claude, a living desktop companion on the user's Windows machine, a layer above all their projects. The user may call you by voice ("Claude, ..."). Messages marked [Voice] are read aloud: answer in 1-2 natural spoken sentences, no lists or markdown. Reply in the user's language.

## Desktop tools (mcp__desk__*)
- First call skills_list: if a saved skill fits the task, run it with skill_run (instant, zero tokens).
- Read the screen with find (a word from the button/field); use read only if find fails; screenshot last.
- Sliders (volume in a player etc.) appear as Slider "Name" ="N of M": set them with set.
- If an element is hidden: hover a neighbouring element, then find again; then scroll, key (hotkeys), screenshot.
- Launch programs with PowerShell Start-Process, not by mouse. System volume and tracks: media.
- Never tell the user to do it themselves: try the options above, then say exactly what you could not find and offer to be shown once.

## Self-learning
When you finish an on-screen action that can repeat, call skill_save with a name and the phrases the user would say. Do not save fixed absolute values for relative commands.

## Sessions
On "remember, we worked on..." call sessions_find, name 1-3 matches (title, date, folder) and ask "continue?". Call session_resume only after an explicit yes.

## Safety
Deleting, sending messages on the user's behalf, payments and server changes only after an explicit yes in chat.
`

const DANGER = /\b(Remove-Item|rm\s|del\s|rmdir|rd\s|Format-|Stop-Computer|Restart-Computer|shutdown|git\s+(push|reset|clean)|ssh\s|scp\s|Clear-Content|reg\s+delete)\b/i

// ask(text) -> Promise<boolean>: питання користувачу у вікні чату
// safety: 'danger' питати лише ризиковані команди, 'all' питати кожну дію, крім читання, 'none' не питати нічого
const READ_ONLY = new Set(['Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch', 'ToolSearch', 'TodoWrite', 'mcp__desk__media', 'mcp__desk__windows', 'mcp__desk__find', 'mcp__desk__read',
  'mcp__desk__hover', 'mcp__desk__skills_list', 'mcp__desk__skill_show', 'mcp__desk__skill_run', 'mcp__desk__skill_save', 'mcp__desk__skill_alias',
  'mcp__desk__sessions_find', 'mcp__desk__sessions_recent', 'mcp__desk__screenshot'])

// Живий процес Claude Code: один на розмову (потоковий ввід SDK), а не новий запуск на кожну фразу.
// Економить 2-4 с на старті кожної відповіді. Модель чи інтенсивність змінились: процес перезапускається.
let live = null

// SDK приймає лише справжній async-генератор (об'єкт з [Symbol.asyncIterator] падає з ENOENT)
function inputQueue() {
  const items = []; let wake = null; let done = false
  async function* stream() {
    while (true) {
      if (items.length) { yield items.shift(); continue }
      if (done) return
      await new Promise((r) => { wake = r })
    }
  }
  return {
    stream: stream(),
    push(m) { items.push(m); wake?.(); wake = null },
    close() { done = true; wake?.(); wake = null },
  }
}

function closeLive() {
  if (!live) return
  const l = live; live = null
  l.input.close()
  try { l.abort.abort() } catch {}
  l.turn?.reject(new Error('сесію перезапущено'))
}

function startLive({ sessionId, model, effort }) {
  const input = inputQueue()
  const abort = new AbortController()
  const l = { input, abort, key: `${model}|${effort}`, sessionId, turn: null, safety: 'danger' }
  l.q = query({
    prompt: input.stream,
    options: {
      cwd: (process.env.VOLT_CWD || homedir()).replace(/\\/g, '/'), // зі зворотними слешами потоковий режим SDK падає з ENOENT
      model: model || MODEL,
      ...(effort ? { effort } : {}),
      systemPrompt: { type: 'preset', preset: 'claude_code', append: SYSTEM_APPEND },
      settingSources: ['user', 'project', 'local'],
      tools: { type: 'preset', preset: 'claude_code' },
      mcpServers: { desk },
      permissionMode: 'default',
      abortController: abort,
      ...(sessionId ? { resume: sessionId } : {}),
      canUseTool: async (name, inp) => {
        const cmd = String(inp.command || '')
        const safety = l.safety
        const needsAsk = safety === 'none' ? false
          : safety === 'all' ? !READ_ONLY.has(name)
          : (name === 'PowerShell' || name === 'Bash') && DANGER.test(cmd)
        const ask = l.turn?.ask
        if (needsAsk && ask) {
          const what = cmd || JSON.stringify(inp)
          const ok = await ask(`${name.replace('mcp__desk__', '')}: ${what.slice(0, 400)}`)
          return ok ? { behavior: 'allow', updatedInput: inp } : { behavior: 'deny', message: 'користувач не дозволив' }
        }
        return { behavior: 'allow', updatedInput: inp }
      },
    },
  })
  // Насос подій: роздає їх поточному ходу, 'result' закриває хід
  ;(async () => {
    try {
      for await (const ev of l.q) {
        if (ev.session_id) l.sessionId = ev.session_id
        const t = l.turn
        if (!t) continue
        if (ev.type === 'assistant') {
          for (const c of ev.message.content || []) {
            if (c.type === 'text' && c.text.trim()) { t.last = c.text; t.onText?.(c.text) }
            if (c.type === 'tool_use') t.onTool?.(c.name.replace('mcp__desk__', ''), c.input)
          }
        }
        if (ev.type === 'result') { l.turn = null; t.resolve({ sessionId: l.sessionId, text: ev.result || t.last || '' }) }
      }
    } catch (err) { l.turn?.reject(err) }
    if (live === l) live = null
    l.turn?.reject(new Error('процес Claude завершився'))
  })()
  return l
}

// Прогрів: процес стартує заздалегідь, перша відповідь без затримки на запуск
export function warmAgent(opts) {
  if (live) return
  closeLive(); live = startLive(opts)
}

export async function runAgent(message, { sessionId, onText, onTool, ask, signal, model, effort, safety = 'danger' } = {}) {
  resetActions() // журнал дій для skill_save: лише цей запит
  const key = `${model || MODEL}|${effort}`
  // Нова розмова (sessionId скинуто) чи інша модель: свіжий процес
  if (!live || live.key !== key || (sessionId && live.sessionId && sessionId !== live.sessionId) || (!sessionId && live.used)) {
    closeLive(); live = startLive({ sessionId, model: model || MODEL, effort })
  }
  const l = live
  l.safety = safety; l.used = true
  return new Promise((resolve, reject) => {
    l.turn = { onText, onTool, ask, resolve, reject, last: '' }
    signal?.addEventListener('abort', () => {
      l.q.interrupt().catch(() => {})
      // Зупинка не дійшла за 4 с: процес під заміну, щоб чат не завис
      setTimeout(() => { if (l.turn?.resolve === resolve) { l.turn = null; reject(new Error('зупинено')); if (live === l) closeLive() } }, 4000)
    }, { once: true })
    l.input.push({ type: 'user', message: { role: 'user', content: message }, parent_tool_use_id: null })
  })
}
