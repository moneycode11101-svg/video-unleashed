import { execFileSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import {
  closeSync, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, readSync, renameSync, rmSync, writeFileSync, writeSync
} from "node:fs"
import { basename, dirname, extname, join, relative } from "node:path"
import { parseArgs } from "node:util"
import { safePath } from "./library.ts"
import { available } from "./transcribe.ts"

const sr = 48000
const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n"
const digest = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex")
const longPause = Math.round(.35 * sr)
const shortPause = Math.round(.22 * sr)
type RelativeWord = { word: string, start_sample: number, end_sample: number }
type Voice = { engine: string, voice: string, rate: string, pitch: string }
type Settings = Partial<Voice> & { gap?: number, tailMs?: number, compactPauses?: boolean, fallback?: boolean, localVoice?: string, cacheDir?: string }
type Meta = Voice & {
  key: string, sha256: string, format: string, sample_rate: number, channels: number, samples: number,
  trim_start: number, trim_end: number, timing_source: string, words: RelativeWord[]
}

function sha256File(path: string) {
  const fd = openSync(path, "r")
  const hash = createHash("sha256"), block = Buffer.allocUnsafe(256 * 1024)
  try {
    for (let n; (n = readSync(fd, block)) > 0;) hash.update(block.subarray(0, n))
    return hash.digest("hex")
  } finally { closeSync(fd) }
}

function save(destination: string, bytes: Buffer | string) {
  const path = safePath(destination)
  const temp = join(dirname(path), ".vf-" + randomUUID())
  try {
    writeFileSync(temp, bytes, { flag: "wx", mode: 0o600 })
    renameSync(temp, path)
  } finally { rmSync(temp, { force: true }) }
}

function external(cmd: string, args: string[], input?: string | Buffer) {
  try {
    return execFileSync(cmd, args, { shell: false, input, timeout: 120000, maxBuffer: 128 * 1024 * 1024,
      stdio: ["pipe", "pipe", "pipe"] })
  } catch (error) {
    const cause = error as { code?: string, status?: number }
    throw new Error(cmd + " synthesis failed (" + (cause.code ?? cause.status ?? "unknown") + ")")
  }
}

function nativePcm(input: Buffer) {
  if (input.toString("ascii", 0, 4) !== "RIFF" || input.toString("ascii", 8, 12) !== "WAVE") return
  const end = input.readUInt32LE(4) + 8
  if (end > input.length) throw new Error("Truncated speech WAV")
  let matched = false
  for (let pos = 12; pos + 8 <= end;) {
    const name = input.toString("ascii", pos, pos + 4)
    const length = input.readUInt32LE(pos + 4)
    pos += 8
    if (pos + length > end) throw new Error("Invalid speech WAV chunk")
    if (name === "fmt " && length >= 16) {
      matched = input.readUInt16LE(pos) === 1 && input.readUInt16LE(pos + 2) === 1 &&
        input.readUInt32LE(pos + 4) === sr && input.readUInt16LE(pos + 12) === 2 && input.readUInt16LE(pos + 14) === 16
    }
    if (name === "data" && matched) return input.subarray(pos, pos + length)
    pos += length + (length & 1)
  }
}

function decode(input: Buffer, format: string) {
  if (format === "wav") {
    const native = nativePcm(input)
    if (native) return native
  }
  return external("ffmpeg", ["-v", "error", "-nostdin", "-protocol_whitelist", "pipe", "-f", format,
    "-i", "pipe:0", "-vn", "-ac", "1", "-ar", String(sr), "-c:a", "pcm_s16le", "-f", "s16le", "pipe:1"], input)
}

function estimatedWords(text: string, first: number, last: number): RelativeWord[] {
  const words = text.split(/\s+/).filter(Boolean)
  const total = words.reduce((n, w) => n + [...w].length, 0)
  let position = 0
  const time = () => first + Math.floor(position * (last - first) / total)
  return words.map(word => {
    const start_sample = time()
    position += [...word].length
    return { word, start_sample, end_sample: time() }
  })
}

function subtitleTimings(source: string) {
  const result: RelativeWord[] = []
  const stamp = (s: string) => {
    const [h, m, sec] = s.replace(",", ".").split(":").map(Number)
    return Math.round((h * 3600 + m * 60 + sec) * sr)
  }
  let estimate = false
  for (const block of source.trim().replace(/\r/g, "").split(/\n{2,}/)) {
    const times = block.match(/(\d+:\d+:\d+[,.]\d+)\s+-->\s+(\d+:\d+:\d+[,.]\d+)[^\n]*\n([\s\S]+)/)
    if (!times) continue
    const start = stamp(times[1]), end = stamp(times[2])
    if (start > end || start < (result.at(-1)?.start_sample ?? 0)) throw new Error("Invalid Edge timestamps")
    const words = estimatedWords(times[3].trim(), start, end)
    if (words.length > 1) estimate = true
    result.push(...words)
  }
  return { words: result, source: estimate ? "edge_cue_estimate" : "edge_word_boundary" }
}

function synthesize(text: string, v: Voice, tmp: string) {
  if (v.engine === "edge") {
    const file = join(tmp, randomUUID())
    writeFileSync(file + ".txt", text, { mode: 0o600 })
    external("edge-tts", ["--file", file + ".txt", "--voice", v.voice, "--rate=" + v.rate,
      "--pitch=" + v.pitch, "--write-media", file + ".mp3", "--write-subtitles", file + ".srt"])
    const cue = existsSync(file + ".srt") ? subtitleTimings(readFileSync(file + ".srt", "utf8")) : undefined
    return { raw: decode(readFileSync(file + ".mp3"), "mp3"), cue }
  }
  const speed = String(Math.max(60, Math.round(175 * (1 + Number(v.rate.slice(0, -1)) / 100))))
  const file = join(tmp, randomUUID() + ".wav")
  if (available("say")) {
    external("say", ["-v", v.voice, "-r", speed, "-o", file, "--file-format=WAVE",
      "--data-format=LEI16@48000", "--channels=1", "-f", "-"], text + "\n")
  } else {
    const tool = ["espeak-ng", "espeak"].find(available)
    if (!tool) throw new Error("Local speech needs say or espeak-ng")
    external(tool, ["-v", v.voice, "-s", speed, "-w", file, "--stdin"], text + "\n")
  }
  return { raw: decode(readFileSync(file), "wav"), cue: undefined }
}

function validateMeta(raw: Buffer, meta: Meta, key: string) {
  const n = raw.length / 2
  if (!n || !Number.isInteger(n) || meta.key !== key || meta.sha256 !== digest(raw) || meta.samples !== n ||
      meta.sample_rate !== sr || meta.channels !== 1 || meta.format !== "s16le" ||
      !Array.isArray(meta.words) || !meta.words.length) throw new Error("Corrupt speech cache")
  let previous = 0
  for (const w of meta.words) {
    if (typeof w.word !== "string" || !w.word.trim() || !Number.isInteger(w.start_sample) ||
        !Number.isInteger(w.end_sample) || w.start_sample < previous || w.start_sample > w.end_sample ||
        w.end_sample > n) throw new Error("Invalid word timestamps in speech cache")
    previous = w.start_sample
  }
}

function cached(text: string, v: Voice, cache: string, tmp: string) {
  const key = digest(json(["pcm-v2", sr, text, v.engine, v.voice, v.rate, v.pitch]))
  const payload = safePath(join(cache, key + ".pcm"))
  const stamp = safePath(join(cache, key + ".json"))
  if (existsSync(payload) && existsSync(stamp)) {
    const raw = readFileSync(payload), meta: Meta = JSON.parse(readFileSync(stamp, "utf8"))
    validateMeta(raw, meta, key)
    return { raw, meta, hit: true }
  }
  const { raw, cue } = synthesize(text, v, tmp)
  const n = raw.length / 2
  if (!n || !Number.isInteger(n)) throw new Error("Empty or truncated PCM")
  let left = 0, right = n
  while (left < n && Math.abs(raw.readInt16LE(left * 2)) <= 300) left++
  if (left === n) throw new Error("Speech synthesis returned silence")
  while (Math.abs(raw.readInt16LE((right - 1) * 2)) <= 300) right--
  left = Math.max(0, left - sr / 20)
  right = Math.min(n, right + sr / 20)
  const trimmed = raw.subarray(left * 2, right * 2)
  const offset = (i: number) => Math.min(right - left, Math.max(0, i - left))
  const words = cue?.words.length ? cue.words.map(w => ({ word: w.word,
    start_sample: offset(w.start_sample), end_sample: offset(w.end_sample) })) : estimatedWords(text, 0, right - left)
  const meta: Meta = { ...v, key, sha256: digest(trimmed), format: "s16le", sample_rate: sr, channels: 1,
    samples: right - left, trim_start: left, trim_end: n - right,
    timing_source: cue?.words.length ? cue.source : "estimated_chars", words }
  validateMeta(trimmed, meta, key)
  save(payload, trimmed)
  save(stamp, json(meta))
  return { raw: trimmed, meta, hit: false }
}

export function compactPauses(raw: Buffer, words: RelativeWord[]) {
  let start = -1, last = -1
  const gaps: [number, number][] = []
  for (let i = 0; i < raw.length / 2; i++) {
    if (Math.abs(raw.readInt16LE(i * 2)) <= 300) continue
    if (start < 0) start = i
    else if (i - last > longPause + 1) gaps.push([last + 1 + shortPause / 2, i - shortPause / 2])
    last = i
  }
  if (start < 0) throw new Error("Cached speech is silent")
  let cursor = 0
  const parts = []
  for (const [a, b] of gaps) {
    parts.push(raw.subarray(2 * cursor, 2 * a))
    cursor = b
  }
  parts.push(raw.subarray(2 * cursor))
  const corrected = (sample: number) => sample - gaps.reduce((n, [a, b]) => n + Math.max(0, Math.min(sample, b) - a), 0)
  return { pcm: gaps.length ? Buffer.concat(parts) : raw, lead: start, tail: raw.length / 2 - last - 1,
    compressed: gaps.length, words: words.map(w => ({ word: w.word,
      start_sample: corrected(w.start_sample), end_sample: corrected(w.end_sample) })) }
}

function wavHeader(samples: number) {
  const header = Buffer.alloc(44)
  header.write("RIFF")
  header.writeUInt32LE(36 + samples * 2, 4)
  header.write("WAVEfmt ", 8)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(sr, 24)
  header.writeUInt32LE(sr * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write("data", 36)
  header.writeUInt32LE(samples * 2, 40)
  return header
}

function bindScript(src: string, bytes: Buffer, out: string, tmp: string) {
  const rel = relative(out, src)
  if (!rel.split("/").includes("..")) return rel
  const copy = "speech-" + digest(bytes) + extname(src)
  const target = safePath(join(out, copy))
  if (!existsSync(target)) {
    writeFileSync(join(tmp, copy), bytes)
    linkSync(join(tmp, copy), target)
  }
  if (!readFileSync(target).equals(bytes)) throw new Error("Frozen script mismatch")
  return copy
}

export function buildVoice(script: string, output: string, opts: Settings = {}) {
  const engine = opts.engine === "edge-tts" ? "edge" : (opts.engine ?? "local")
  const rate = opts.rate ?? "+0%", pitch = opts.pitch ?? "+0Hz"
  const gap = opts.gap ?? .25, tailMs = opts.tailMs ?? 0
  if (!["local", "edge"].includes(engine)) throw new Error("Expected --engine local or edge")
  if (!/^[+-]\d+%$/.test(rate) || Number(rate.slice(0, -1)) <= -100 || !Number.isFinite(Number(rate.slice(0, -1))))
    throw new Error("Expected a signed percentage greater than -100% for --rate")
  if (!/^[+-]\d+Hz$/.test(pitch) || (engine === "local" && pitch !== "+0Hz"))
    throw new Error("Signed --pitch in Hz requires --engine edge")
  if (!(gap >= 0 && gap <= 60) || !Number.isInteger(tailMs) || tailMs < 0 || tailMs > 60000)
    throw new Error("Invalid gap or tail-ms")
  const src = safePath(script)
  if (!/\.(txt|md|tsv)$/i.test(src) || !lstatSync(src).isFile()) throw new Error("Expected a local text script")
  const bytes = readFileSync(src)
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  const scriptLines = text.split(/\r\n?|\n/).map((line, i) => ({ text: line.trim(), index: i + 1 }))
    .filter(line => line.text && !line.text.startsWith("#"))
  if (!scriptLines.length) throw new Error("Empty script")
  const out = safePath(output)
  const cache = safePath(opts.cacheDir || join(out, ".vf-tts"))
  const names = ["voice.wav", "words.json", "lines.json", "words.tsv", ".vf-voice.json"]
  const original = lstatSync(src)
  for (const name of names) {
    const target = safePath(join(out, name))
    const info = lstatSync(target, { throwIfNoEntry: false })
    if (info && (!info.isFile() || (info.ino === original.ino && info.dev === original.dev)))
      throw new Error("Invalid speech output or script conflict: " + name)
  }
  mkdirSync(out, { recursive: true })
  mkdirSync(cache, { recursive: true })
  const local = opts.localVoice || (process.platform === "darwin" ? "Samantha" : "en")
  const voice = opts.voice || (engine === "edge" ? "en-US-AriaNeural" : local)
  const tmp = mkdtempSync(join(out, ".vf-speech-"))
  const lines = [], words = []
  let hits = 0, cursor = 0, pauses = 0, removed = 0
  try {
    const file = join(tmp, "voice.wav")
    const fd = openSync(file, "wx", 0o600)
    const write = (data: Buffer, offset?: number) => {
      for (let pos = 0; pos < data.length;) pos += writeSync(fd, data, pos, data.length - pos, offset == null ? null : pos + offset)
    }
    try {
      write(wavHeader(0))
      for (const line of scriptLines) {
        let result
        try {
          result = cached(line.text, { engine, voice, rate, pitch }, cache, tmp)
        } catch (error) {
          const detail = error instanceof Error ? error.message : "Speech synthesis failed"
          if (engine !== "edge" || !opts.fallback || !detail.startsWith("edge-tts synthesis failed"))
            throw new Error(basename(src) + ":" + line.index + ": " + detail)
          result = cached(line.text, { engine: "local", voice: local, rate, pitch: "+0Hz" }, cache, tmp)
        }
        const { meta, hit, raw } = result
        hits += Number(hit)
        // Cache entries keep the uncompressed line. Only an explicit request
        // changes internal pauses; the caller's inter-line gap is always exact.
        const aligned = opts.compactPauses ? compactPauses(raw, meta.words) :
          { pcm: raw, words: meta.words, compressed: 0 }
        const samples = aligned.pcm.length / 2
        pauses += aligned.compressed
        removed += meta.samples - samples
        if (lines.length) {
          const silence = Math.round(gap * sr)
          cursor += silence
          write(Buffer.alloc(silence * 2))
        }
        write(aligned.pcm)
        const end = cursor + samples, i = lines.length + 1
        lines.push({ i, text: line.text, start: cursor / sr, end: end / sr, start_sample: cursor,
          end_sample: end, engine: meta.engine, timing_source: meta.timing_source })
        for (const w of aligned.words) {
          const a = cursor + w.start_sample, b = cursor + w.end_sample
          words.push({ id: "w" + words.length, line: i, text: w.word, word: w.word,
            start: a / sr, end: b / sr, start_sample: a, end_sample: b, timing_source: meta.timing_source })
        }
        cursor = end
      }
      const tail = Math.round(tailMs * sr / 1000)
      write(Buffer.alloc(tail * 2))
      cursor += tail
      write(wavHeader(cursor), 0)
      fsyncSync(fd)
    } finally { closeSync(fd) }
    if (!bytes.equals(readFileSync(src))) throw new Error("Script changed during synthesis")
    const bound = bindScript(src, bytes, out, tmp)
    const field = (word: string) => /["\t\r\n]/.test(word) ? '"' + word.replaceAll('"', '""') + '"' : word
    const tsv = ["word\tstart\tend\tline", ...words.map(w => [field(w.word), w.start, w.end, w.line].join("\t"))].join("\n") + "\n"
    const artifacts = { "words.json": json(words), "lines.json": json(lines), "words.tsv": tsv }
    const hashes: Record<string, string> = { "voice.wav": sha256File(file) }
    for (const [name, data] of Object.entries(artifacts)) {
      hashes[name] = digest(data)
      writeFileSync(join(tmp, name), data)
    }
    const stats = { compact_pauses: opts.compactPauses ?? false,
      pause_compressions: pauses, removed_samples: removed, tail_ms: tailMs }
    writeFileSync(join(tmp, ".vf-voice.json"), json({ schema: "vf-voice@1", script: bound,
      script_sha256: digest(bytes), hashes, ...stats }))
    for (const name of names) renameSync(join(tmp, name), join(out, name))
    return { cache_hits: hits, cache_misses: lines.length - hits, duration_sec: cursor / sr, samples: cursor,
      words: words.length, lines: lines.length, ...stats, timing_sources: [...new Set(lines.map(l => l.timing_source))] }
  } finally { rmSync(tmp, { recursive: true, force: true }) }
}

export function ttsMain(args: string[]) {
  if (args.includes("--help") || args.includes("-h")) {
    console.log("vf tts script.txt [--out dir] [--engine local|edge] [--voice name] [--rate +0%] [--pitch +0Hz] [--gap 0.25] [--tail-ms 0] [--compact-pauses] [--cache-dir dir] [--fallback] [--local-voice name]\nPreserves internal pauses by default. --compact-pauses shortens long pauses inside each synthesized line; --gap always inserts the requested silence between lines.")
    return 0
  }
  const normalized: string[] = []
  for (let i = 0; i < args.length; i++) {
    const name = args[i]
    if ((name === "--rate" || name === "--pitch") && /^-\d/.test(args[i + 1] ?? "")) normalized.push(name + "=" + args[++i])
    else normalized.push(name)
  }
  const { values, positionals } = parseArgs({ args: normalized, allowPositionals: true, options: {
    out: { type: "string" }, engine: { type: "string" }, voice: { type: "string" },
    rate: { type: "string" }, pitch: { type: "string" }, gap: { type: "string" }, fallback: { type: "boolean" },
    "local-voice": { type: "string" }, "cache-dir": { type: "string" }, "tail-ms": { type: "string" },
    "compact-pauses": { type: "boolean" }
  } })
  if (positionals.length < 1 || positionals.length > 2 || (positionals.length === 2 && values.out))
    throw new Error("Expected a script and a single output directory")
  console.log(JSON.stringify(buildVoice(positionals[0], values.out || positionals[1] || ".", {
    engine: values.engine, voice: values.voice, rate: values.rate, pitch: values.pitch, gap: Number(values.gap ?? .25),
    fallback: values.fallback, localVoice: values["local-voice"], cacheDir: values["cache-dir"],
    tailMs: Number(values["tail-ms"] ?? 0), compactPauses: values["compact-pauses"]
  })))
  return 0
}
