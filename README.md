# Claude Desktop Assistant

A living desktop companion built on the **Claude Agent SDK**. A small pixel character walks around your screen; you talk to it by voice ("Claude, ...") or type, and behind it runs a full Claude Code agent that can see and operate your Windows desktop.

It is an experiment in making an AI agent feel like a presence on your machine instead of a chat tab: it reacts, shows what it is doing, remembers past sessions, learns repeatable actions, and stays local wherever possible.

> Status: working prototype, developed daily on Windows 11 ARM64. Windows only. The UI is currently in Ukrainian; the agent replies in whatever language you speak to it.

## Screenshots

<p align="center">
  <img src="docs/chat.png" alt="Chat with live status line and collapsed tool actions" width="340">
</p>

The character reacts to what the agent is doing:

| Walking | Thinking | Asleep | Asking permission | Drop target | Error |
| :---: | :---: | :---: | :---: | :---: | :---: |
| <img src="docs/pet-walk.png" width="90"> | <img src="docs/pet-think.png" width="90"> | <img src="docs/pet-sleep.png" width="90"> | <img src="docs/pet-ask.png" width="90"> | <img src="docs/pet-drop.png" width="90"> | <img src="docs/pet-error.png" width="90"> |

The chat shows a status line (here: *waiting for you*), collapses the agent's tool calls into one line you can expand, keeps its history across restarts, and has a voice/dictation bar at the bottom.

## What it does

- **Full Claude Code in a character.** Runs a persistent Claude Code process through the Agent SDK (all tools, `CLAUDE.md`, memory, skills, your MCP servers), with a permission layer: ask for everything / ask only for risky commands / no prompts.
- **Eyes on the desktop, almost free.** Instead of screenshots it reads windows through Windows UI Automation and returns a compact numbered list of elements (`find`, `read`, `click`, `type`, `set` for sliders, `focus`). A typical lookup costs ~50 tokens instead of thousands. Screenshots are the last resort.
- **Teaches itself.** When an on-screen action succeeds, the agent saves it as a *skill* (a recorded sequence), and the next time you say the same phrase it replays it with no model call at all (~1-2 s, zero tokens). You can also record a skill by demonstration.
- **Voice, fully local.** Wake word "Claude" plus a local speech-to-text (faster-whisper) and local text-to-speech. Simple commands (volume, pause, next track, ...) are matched and executed instantly without the LLM; everything else goes to the agent. No audio leaves the machine.
- **Session memory.** "Remember when we worked on ..." searches past Claude Code sessions (`~/.claude/projects`), names the best matches, and can reopen one in a terminal after you confirm.
- **Alive on screen.** Walks over the whole screen, blinks, yawns, falls asleep, jumps for joy when a task finishes, shakes on errors, asks with a raised hand when it needs permission. Drag a file, folder, link or text onto it and it opens the chat with the attachment ready.
- **Transparency.** A status line always shows what the agent is doing (thinking / running a tool / waiting for your permission / interrupted). Chat history survives restarts, and after a restart it tells you why it restarted and offers to resume an interrupted task.
- **Quiet while you talk.** Music from the player is ducked automatically while it listens to you.

## Architecture

```
main.mjs        Electron main process: windows, tray, hotkeys, IPC, voice server lifecycle
agent.mjs       Claude Agent SDK loop + custom MCP tools (desktop "eyes", skills, sessions, media)
skills.mjs      learned skills: record / store / match / replay
sessions.mjs    index and search over past Claude Code sessions
eyes/*.ps1      UI Automation reader/clicker, media keys, recorder, replay, music ducking
voice/server.py local STT (faster-whisper) + VAD + TTS server on 127.0.0.1
ui/             pet.html (the character), chat.html, ear.html (microphone worker)
```

Everything runs on your machine. The only network traffic is what Claude Code itself sends to Anthropic.

## Requirements

- Windows 11 (developed and tested on ARM64)
- Node.js 20+
- A working [Claude Code](https://claude.com/claude-code) login (the Agent SDK uses it)
- Optional, for voice: Python 3.10+ with `faster-whisper onnxruntime numpy soundfile supertonic huggingface_hub`

## Run

```powershell
npm install
npm start            # or double-click start.vbs for a silent launch (put a shortcut in shell:startup for autostart)
```

Environment variables (all optional):

| Variable | Meaning |
| --- | --- |
| `VOLT_PYTHON` | Python interpreter that has the voice dependencies |
| `VOLT_CWD` | Working directory for the agent (default: your home folder) |
| `VOLT_WHISPER`, `VOLT_WAKE_MODEL` | faster-whisper model names for accurate / fast passes |

Hotkey: `Ctrl+Alt+V` opens the chat from anywhere. `Ctrl+Space` in the chat starts Windows voice typing (Win+H).

## Safety model

- Three permission modes, switchable live from the chat bar: ask for everything, ask for risky commands only (delete, `git push`, `ssh`, shutdown, ...), or no prompts.
- The system prompt requires an explicit yes for deleting, sending messages on your behalf, payments and server changes.
- The agent's input is limited to text, files you attach, and what you drop on the character. No telemetry, no cloud storage of your data by this project.
- Learned skills are plain JSON on disk (`data/skills`), readable and deletable.

## Why Claude

The agent loop, tool use, long-running persistent sessions, permission callbacks and MCP are all Claude Code / Agent SDK features; this project is a body for them. It is built to run all day, so token cost matters: the UI-Automation eyes and replayable skills exist specifically to keep a continuously available desktop agent cheap.

## License

MIT, see [LICENSE](LICENSE).
