"""Локальний голос the desktop assistant: моделі вантажаться один раз і живуть у пам'яті.
Run: python -I server.py [port]   (needs: faster-whisper, onnxruntime, numpy, soundfile, supertonic, huggingface_hub)
  GET  /health                     -> ok
  POST /stt?lang=auto|uk|ru        тіло: аудіо (webm/ogg/wav) -> текст
  POST /tts?lang=uk&voice=M1       тіло: текст UTF-8 -> wav
  POST /stream?speaking=0|1        тіло: 128 мс PCM s16le 16 кГц -> {"ev": null|start|end|drop, "id", "secs"}
                                   Silero VAD ріже фрази; готова фраза лежить під id для /listen?id=
Жодних токенів: усе на CPU цього комп'ютера (faster-whisper + Supertonic-3).
"""
import io, os, re, sys, subprocess, threading, time
# models are cached in the default HuggingFace cache (override with HF_HOME)
os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")
os.environ.setdefault("OMNIVOICE_ANALYTICS_DISABLED", "1")
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs
import numpy as np, soundfile as sf

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 47911
REV = "724fb5abbf5502583fb520898d45929e62f02c0b"  # pinned model revision
_whisper = None
_tiny = None
PROMPT = "Клод."
THREADS = max(4, (os.cpu_count() or 8))
# Whisper на шумі вигадує фрази з підказки чи субтитрів: такі «почуті» тексти відкидаємо
HALLU = re.compile(r"(помічник на ім|помощник по имени|субтитр|продолжение следует|дякую за перегляд|спасибо за просмотр|редактор субтитров)", re.I)
_tts = None
import json, re
# Слово пробудження: як whisper зазвичай пише «Клод/Claude» російською й українською
WAKE = re.compile(r"^\W*(?:ну\W+|эй\W+|гей\W+|слушай\W+|слухай\W+|окей\W+)?(клод[уеа]?|клоуд|клауд|клот|глод|claude|clod|cloud|клодик)\b[\s,.!?:-]*", re.I)
_lock_stt = threading.Lock()
_lock_tts = threading.Lock()


def whisper():
    global _whisper
    if _whisper is None:
        from faster_whisper import WhisperModel
        _whisper = WhisperModel(os.environ.get("VOLT_WHISPER", "small"), device="cpu", compute_type="int8", cpu_threads=THREADS)
    return _whisper


def tiny():
    global _tiny
    if _tiny is None:
        from faster_whisper import WhisperModel
        _tiny = WhisperModel(os.environ.get("VOLT_WAKE_MODEL", "base"), device="cpu", compute_type="int8", cpu_threads=THREADS)
    return _tiny


def transcribe(model, audio, lang, prompt, score=False):
    segs, _ = model.transcribe(audio, language=None if lang == "auto" else lang, beam_size=1, without_timestamps=True,
                               vad_filter=False, initial_prompt=prompt, condition_on_previous_text=False, chunk_length=CHUNK(audio))
    segs = list(segs)
    text = " ".join(x.text.strip() for x in segs).strip()
    if not score:
        return text
    lp = min((x.avg_logprob for x in segs), default=-9.0)
    return text, lp


# Коротша аудіо-шибка = швидший енкодер whisper (small: 3.6 -> 3.0 с на 5-секундній фразі)
CHUNK = lambda a: 10 if len(a) <= 16000 * 9 else (20 if len(a) <= 16000 * 19 else None)
# Музика й шум: whisper пише ВЕЛИКИМИ «ПОЗИТИВНА МУЗИКА» чи «угу»; таке не фраза
def junk(t):
    w = re.sub(r"[^\w\s]", " ", t).split()
    if not w: return True
    letters = "".join(w)
    if len(letters) > 3 and letters.isupper(): return True
    if len(w) <= 2 and all(x.lower() in FILLER for x in w): return True
    return bool(HALLU.search(t))
FILLER = {"угу", "ага", "ммм", "мм", "м", "хм", "эм", "ем", "а", "ну", "да", "так", "о", "ой", "ах", "э"}


# ---------- Silero VAD у потоці ----------
class Vad:
    F = 512  # 32 мс
    def __init__(self):
        import onnxruntime as ort, faster_whisper
        o = ort.SessionOptions(); o.intra_op_num_threads = 1; o.inter_op_num_threads = 1; o.log_severity_level = 4
        path = os.path.join(os.path.dirname(faster_whisper.__file__), "assets", "silero_vad_v6.onnx")
        self.sess = ort.InferenceSession(path, providers=["CPUExecutionProvider"], sess_options=o)
        self.lock = threading.Lock()
        self.store = {}; self.next_id = 1
        self.reset_all()

    def reset_all(self):
        self.h = np.zeros((1, 1, 128), np.float32); self.c = np.zeros((1, 1, 128), np.float32)
        self.ctx = np.zeros(64, np.float32); self.rest = np.zeros(0, np.float32)
        self.pre = []; self.cur = []; self.on = False; self.run = 0; self.sil = 0; self.voiced = 0
        self.last = 0.0; self.grace = 0; self.forced = False

    def prob(self, frame):
        x = np.concatenate([self.ctx, frame])[None, :]
        out, self.h, self.c = self.sess.run(None, {"input": x, "h": self.h, "c": self.c})
        self.ctx = frame[-64:]
        return float(np.asarray(out).reshape(-1)[0])

    def finish(self, frames, trim):
        # Закрити фразу: менше 0.3 с голосу (кашель, стук) -> drop, інакше зберегти під id
        audio = np.concatenate(frames)[: max(len(frames) - trim, 1) * self.F] if frames else np.zeros(0, np.float32)
        voiced, forced = self.voiced, self.forced
        self.on = False; self.cur = []; self.pre = []; self.run = 0; self.forced = False; self.grace = 0
        if voiced < 10:
            return {"ev": "drop"}
        rid = self.next_id; self.next_id += 1
        self.store[rid] = audio
        for k in [k for k in self.store if k < rid - 6]: del self.store[k]
        return {"ev": "end", "id": rid, "secs": round(len(audio) / 16000, 2), "forced": forced}

    def feed(self, pcm, speaking, force=False, flush=False):
        # Поки Claude говорить, почати фразу важче: ~0.3 с упевненого голосу (перебивання, а не ехо)
        need, thr = (9, 0.8) if speaking else (2, 0.4)
        PRE, MAX = 15, 16000 * 60
        with self.lock:
            if time.time() - self.last > 2 and not flush: self.reset_all()  # потік обірвався: почати з чистого
            self.last = time.time()
            a = np.concatenate([self.rest, pcm]); n = len(a) // self.F
            self.rest = a[n * self.F:]
            ev = None; pmax = 0.0
            # Рація: натиснули «Розмова» -> запис іде одразу і триває до другого натискання.
            # Паузи посеред думки його не рвуть; лише 3 с тиші після мови закривають фразу самі.
            if force and not self.on:
                self.on = True; self.cur = list(self.pre); self.sil = 0; self.voiced = 0; self.forced = True; ev = "start"
            for i in range(n):
                f = a[i * self.F:(i + 1) * self.F]
                p = self.prob(f); pmax = max(pmax, p)
                if not self.on:
                    self.pre.append(f); self.pre = self.pre[-PRE:]
                    self.run = self.run + 1 if p >= thr else 0
                    if self.run >= need:
                        self.on = True; self.cur = list(self.pre); self.sil = 0; self.voiced = self.run; ev = "start"
                    continue
                self.cur.append(f)
                if p >= 0.5: self.voiced += 1
                self.sil = self.sil + 1 if p < 0.25 else 0
                END = 94 if self.forced else 22  # 3 с у рації, 0.7 с у вільній розмові
                if self.forced and self.voiced < 10: continue  # ще не заговорили: тиша не кінець
                if self.sil >= END or len(self.cur) * self.F >= MAX:
                    r = self.finish(self.cur, END - 4)
                    if r["ev"] == "end": r["p"] = round(pmax, 2); return r
                    ev = "drop"
            # Друге натискання: віддати все сказане одразу, не чекаючи тиші
            if flush and self.on:
                r = self.finish(self.cur, 0); r["p"] = round(pmax, 2); return r
            return {"ev": ev, "p": round(pmax, 2), "on": self.on}


_vad = None
def vad():
    global _vad
    if _vad is None: _vad = Vad()
    return _vad


def tts():
    global _tts
    if _tts is None:
        from huggingface_hub import snapshot_download
        from supertonic import TTS
        path = snapshot_download(repo_id="Supertone/supertonic-3", revision=REV)
        _tts = TTS(model="supertonic-3", model_dir=path, auto_download=False)
    return _tts


def decode(raw: bytes) -> np.ndarray:
    pcm = subprocess.run(["ffmpeg", "-v", "error", "-i", "pipe:0", "-ac", "1", "-ar", "16000", "-f", "s16le", "-"],
                         input=raw, capture_output=True, check=True).stdout
    return np.frombuffer(pcm, np.int16).astype(np.float32) / 32768


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def send(self, code, body: bytes, ctype="text/plain; charset=utf-8"):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path.startswith("/health"):
            self.send(200, b"ok")
        else:
            self.send(404, b"")

    def do_POST(self):
        u = urlparse(self.path)
        q = {k: v[0] for k, v in parse_qs(u.query).items()}
        raw = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        try:
            if u.path == "/stt":
                lang = q.get("lang", "auto")
                audio = decode(raw)
                with _lock_stt:
                    segs, info = whisper().transcribe(audio, language=None if lang == "auto" else lang, beam_size=1, vad_filter=True, initial_prompt="Claude.")
                    text = " ".join(s.text.strip() for s in segs).strip()
                self.send(200, text.encode("utf-8"))
            elif u.path == "/listen":
                # Сирий PCM s16le 16 кГц моно з «вуха».
                # mode=wake: швидка модель (base) шукає «Клод» на початку, віддає чернетку команди (quick).
                # mode=full: точна модель (small) розпізнає всю фразу, коли команда не проста.
                if q.get("id"):
                    audio = vad().store.get(int(q["id"]))
                    if audio is None: return self.send(404, b"no such utterance")
                else:
                    audio = np.frombuffer(raw, np.int16).astype(np.float32) / 32768
                lang, mode = q.get("lang", "ru"), q.get("mode", "wake")
                out = {"wake": False, "text": "", "heard": ""}
                with _lock_stt:
                    if mode == "wake":
                        head, lp = transcribe(tiny(), audio[: 16000 * 6], lang, PROMPT, score=True)
                        if junk(head): head = ""
                        # Фраза вся влізла і base упевнена: повторне розпізнавання не потрібне
                        out["whole"] = len(audio) <= 16000 * 6 and lp >= -0.55
                        out["lp"] = round(lp, 2)
                        out["heard"] = head
                        m = WAKE.search(head)
                        if m:
                            out["wake"] = True
                            out["text"] = head[m.end():].strip()
                    else:
                        # Спершу швидка base (0.8 с); невпевнена чи довга фраза: точна small (3 с)
                        full, lp = transcribe(tiny(), audio, lang, PROMPT, score=True)
                        out["model"] = "base"
                        if mode == "full" and (lp < -0.75 or len(audio) > 16000 * 10):
                            full = transcribe(whisper(), audio, lang, PROMPT); out["model"] = "small"
                        out["lp"] = round(lp, 2)
                        if junk(full): full = ""
                        m = WAKE.search(full)
                        out["wake"] = True
                        out["heard"] = full
                        out["text"] = full[m.end():].strip() if m else full
                self.send(200, json.dumps(out, ensure_ascii=False).encode("utf-8"), "application/json")
            elif u.path == "/stream":
                pcm = np.frombuffer(raw, np.int16).astype(np.float32) / 32768
                r = vad().feed(pcm, q.get("speaking") == "1", q.get("force") == "1", q.get("flush") == "1")
                self.send(200, json.dumps(r).encode(), "application/json")
            elif u.path == "/tts":
                text = raw.decode("utf-8").strip()
                lang, voice = q.get("lang", "uk"), q.get("voice", "M1")
                steps = int(q.get("steps", "6"))
                with _lock_tts:
                    t = tts()
                    wav, _ = t.synthesize(text=text, voice_style=t.get_voice_style(voice_name=voice), total_steps=steps, lang=lang)
                arr = np.asarray(wav, dtype=np.float32).squeeze()
                buf = io.BytesIO()
                sf.write(buf, arr, getattr(t, "sample_rate", 44100), format="WAV")
                self.send(200, buf.getvalue(), "audio/wav")
            else:
                self.send(404, b"")
        except Exception as e:  # noqa: BLE001
            self.send(500, str(e).encode("utf-8"))


if __name__ == "__main__":
    # Без SO_REUSEADDR: на Windows він дозволяє двом копіям ділити порт
    ThreadingHTTPServer.allow_reuse_address = False
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), H)
    # Прогрів у фоні: перший запит не чекатиме завантаження моделей
    def warm():
        t0 = time.time(); vad(); tiny(); whisper(); tts()
        print(f"warm {time.time()-t0:.1f}s", flush=True)
    threading.Thread(target=warm, daemon=True).start()
    print(f"listening {PORT}", flush=True)
    srv.serve_forever()
