import argparse
import importlib.util
import json
from pathlib import Path

p = argparse.ArgumentParser()
p.add_argument("audio", nargs="?")
p.add_argument("--model", default="small")
p.add_argument("--lang", default="auto")
p.add_argument("--backend", choices=["faster-whisper", "whisper"])
p.add_argument("--out", type=Path)
p.add_argument("--check", action="store_true")
a = p.parse_args()
if a.check:
    print(json.dumps({name: importlib.util.find_spec(name.replace("-", "_")) is not None
                      for name in ("faster-whisper", "whisper")}))
    raise SystemExit(0)
if not a.audio or not a.out or not a.backend:
    p.error("audio, --backend and --out are required")
lang = None if a.lang == "auto" else a.lang
if a.backend == "faster-whisper":
    from faster_whisper import WhisperModel
    parts, _ = WhisperModel(a.model).transcribe(a.audio, language=lang, word_timestamps=True)
    words = [{"word": w.word, "start": float(w.start), "end": float(w.end)}
             for part in parts for w in part.words or []]
else:
    import whisper
    result = whisper.load_model(a.model).transcribe(a.audio, language=lang, word_timestamps=True)
    words = [{"word": w["word"], "start": float(w["start"]), "end": float(w["end"])}
             for part in result["segments"] for w in part.get("words", [])]
a.out.write_text(json.dumps(words, ensure_ascii=False, allow_nan=False), encoding="utf-8")
