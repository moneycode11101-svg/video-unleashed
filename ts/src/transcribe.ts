import { execFileSync } from "node:child_process"
import {
  accessSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  renameSync, rmSync, statSync, writeFileSync
} from "node:fs"
import { homedir } from "node:os"
import { delimiter, join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { safePath } from "./library.ts"

export type Word = { word: string, start: number, end: number }
type Line = { i: number, text: string, start: number, end: number }
type Segment = { text?: string, offsets?: { from: number, to: number }, tokens?: Segment[] }
type Options = { lang?: string, model?: string, backend?: string }

const adapter = resolve(import.meta.dirname, "../../py_adapters/transcribe_whisper.py")
const python = () => process.env.VU_PYTHON || "python3"
const json = (path: string) => JSON.parse(readFileSync(path, "utf8"))
const run = (cmd: string, args: string[]) => execFileSync(cmd, args, {
  shell: false, stdio: ["ignore", "ignore", "pipe"], maxBuffer: 32 * 1024 * 1024
})

export function available(name: string): boolean {
  return (process.env.PATH || "").split(delimiter).filter(Boolean).some(dir => {
    try {
      const file = join(dir, name)
      accessSync(file, constants.X_OK)
      return statSync(file).isFile()
    } catch { return false }
  })
}

export function groupWordsToLines(words: Word[]): Line[] {
  const lines: Line[] = []
  for (const item of words) {
    const token = item.word.trim()
    if (!token) continue
    const line = lines.at(-1)
    if (!line || item.start - line.end >= .6 || item.end - line.start > 5 ||
        [...line.text, ...token].length >= 46 || /[.!?。！？]["”’]?$/.test(line.text)) {
      lines.push({ i: lines.length + 1, text: token, start: item.start, end: item.end })
    } else {
      line.text += (/^[,.!?…:;。！？，]/.test(token) ? "" : " ") + token
      line.end = Math.max(line.end, item.end)
    }
  }
  return lines
}

function timedWord(text: string, offsets?: Segment["offsets"]): Word {
  if (!offsets || !Number.isFinite(offsets.from) || !Number.isFinite(offsets.to) ||
      offsets.from < 0 || offsets.to < offsets.from) throw new Error("Invalid whisper-cli offsets")
  return { word: text.trim(), start: offsets.from / 1000, end: offsets.to / 1000 }
}

export function cppWords(data: { transcription: Segment[] }): Word[] {
  if (!Array.isArray(data?.transcription)) throw new Error("Invalid whisper-cli transcription")
  const words: Word[] = []
  for (const segment of data.transcription) {
    let current: Word | undefined
    for (const token of segment.tokens ?? []) {
      const text = token.text || ""
      if (!text.trim() || /^(\[_|<\|)/.test(text.trim())) continue
      const item = timedWord(text, token.offsets)
      if (current && !/^\s/.test(text)) {
        if (item.start < current.start || item.end < current.end) throw new Error("Unordered whisper-cli tokens")
        current.word += text
        current.end = item.end
      } else {
        current = item
        words.push(item)
      }
    }
    if (!current && segment.text?.trim()) {
      if (/\s/.test(segment.text.trim())) throw new Error("Missing whisper-cli word timings: -ojf -sow required")
      words.push(timedWord(segment.text, segment.offsets))
    }
  }
  return words
}

function weightsFor(model: string) {
  const path = model.startsWith("~/") ? join(homedir(), model.slice(2)) : resolve(model)
  if (statSync(path, { throwIfNoEntry: false })?.isFile()) return path
  if (!/^[\w.-]+$/.test(model)) return undefined
  const candidate = resolve("models", "ggml-" + model + ".bin")
  return statSync(candidate, { throwIfNoEntry: false })?.isFile() ? candidate : undefined
}

function recognize(wav: string, dir: string, model: string, lang: string, requested: string) {
  let backend = requested
  const weights = weightsFor(model)
  if (backend === "auto") {
    if (weights && available("whisper-cli")) backend = "whisper-cli"
    else {
      let modules: Record<string, boolean> = {}
      try {
        modules = JSON.parse(execFileSync(python(), [adapter, "--check"], { encoding: "utf8", timeout: 5000 }))
      } catch {}
      if (modules["faster-whisper"]) backend = "faster-whisper"
      else if (modules.whisper) backend = "whisper"
      else throw new Error("Install faster-whisper or supply --model with local whisper-cli weights")
    }
  }
  const prefix = join(dir, "transcription")
  if (backend === "whisper-cli") {
    if (!weights) throw new Error("whisper-cli needs --model pointing to a local ggml model file")
    run("whisper-cli", ["-m", weights, "-l", lang, "-f", wav, "-ojf", "-ml", "1", "-sow", "-of", prefix])
    return { backend, words: cppWords(json(prefix + ".json")) }
  }
  if (!["faster-whisper", "whisper"].includes(backend)) throw new Error("Unsupported ASR backend")
  run(python(), [adapter, wav, "--model", model, "--lang", lang, "--backend", backend, "--out", prefix + ".json"])
  return { backend, words: json(prefix + ".json") as Word[] }
}

export function transcribe(audio: string, output: string, opts: Options = {}) {
  const out = safePath(output)
  const source = safePath(audio)
  if (!lstatSync(source).isFile()) throw new Error("Expected a local audio file")
  const voice = safePath(join(out, "voice.wav"))
  if (existsSync(safePath(join(out, ".vf-voice.json"))) || (existsSync(voice) && voice !== source))
    throw new Error("Choose a fresh output directory without a different voice track")
  mkdirSync(out, { recursive: true })
  const tmp = mkdtempSync(join(out, ".vf-asr-"))
  try {
    const wav = join(tmp, "audio.wav")
    run("ffmpeg", ["-nostdin", "-v", "error", "-xerror", "-protocol_whitelist", "file,pipe", "-i", source,
      "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", wav])
    const duration = Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=duration",
      "-select_streams", "a:0", "-of", "default=nw=1:nk=1", wav], { encoding: "utf8" }).trim())
    if (!Number.isFinite(duration) || duration <= 0) throw new Error("Invalid or empty audio")
    const raw = recognize(wav, tmp, opts.model ?? "small", opts.lang ?? "auto", opts.backend ?? "auto")
    const words: Word[] = []
    let previous = 0
    for (const item of raw.words) {
      const word = item.word.trim()
      if (!word) continue
      const { start, end } = item
      if (!Number.isFinite(start) || !Number.isFinite(end) || previous > start || end < start)
        throw new Error("Unordered or invalid ASR timestamps")
      previous = start
      if (start < duration) words.push({ word, start, end: Math.min(duration, end) })
    }
    if (!words.length) throw new Error("No timed words detected")
    const lines = groupWordsToLines(words)
    const outputs = [["words.json", words], ["lines.json", lines]] as const
    for (const [name, data] of outputs) {
      safePath(join(out, name))
      writeFileSync(join(tmp, name), JSON.stringify(data, null, 2) + "\n")
    }
    if (!existsSync(voice)) renameSync(wav, voice)
    for (const [name] of outputs) renameSync(join(tmp, name), join(out, name))
    return { backend: raw.backend, words: words.length, lines: lines.length, duration }
  } finally { rmSync(tmp, { recursive: true, force: true }) }
}

export function transcribeMain(args: string[]) {
  if (args.includes("--help") || args.includes("-h")) {
    console.log("vf transcribe audio --out dir [--backend auto|whisper-cli|faster-whisper|whisper] [--lang auto] [--model small|file]")
    return 0
  }
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    out: { type: "string" }, lang: { type: "string" }, model: { type: "string" }, backend: { type: "string" }
  } })
  if (positionals.length !== 1 || !values.out) throw new Error("transcribe needs one audio file and --out")
  console.log(JSON.stringify(transcribe(positionals[0], values.out, values)))
  return 0
}
