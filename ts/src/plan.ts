import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import type { BigIntStats } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'

type Obj = Record<string, any>
type PlanOptions = { fps?: number | string, width?: number | string, height?: number | string, script?: string, strict?: boolean, rebind?: boolean, previous?: string }

const metadataKeys = ['fps', 'width', 'height', 'subtitle_style', 'subtitles', 'lines', 'words', 'bgm', 'sfx', 'highlight_words', 'bg_mode', 'grain_alpha', 'vignette', 'editorial', 'voice_wav', 'words_json', 'lines_json', 'assets']
export const mediaKinds = new Set(['image', 'video', 'card_meme', 'full', 'cut', 'character', 'meme', 'box'])
const shotKinds = new Set([...mediaKinds, 'card', 'blank', 'split', 'preset', 'blank_center', 'head', 'captions', 'bg'])

export function localPath(file: string): string {
  const absolute = resolve(file)
  let current = sep
  for (const segment of absolute.split(sep).slice(1)) {
    current = join(current, segment)
    if (!lstatSync(current, {throwIfNoEntry: false})?.isSymbolicLink()) continue
    if (process.platform === 'darwin' && ['/tmp', '/var'].includes(current) && realpathSync(current) === '/private' + current) continue
    throw new Error('Symlink not allowed: ' + current)
  }
  return absolute
}

export function jobPath(root: string, source: string, where = 'asset'): string {
  if (!source || typeof source !== 'string' || isAbsolute(source) || source.includes('\\') || source.split('/').includes('..') || /^[a-z][\w+.-]*:/i.test(source) || source.includes('\0'))
    throw new Error(where + ': invalid job-relative path ' + JSON.stringify(source))
  let path = root
  for (const part of source.split('/')) {
    path = join(path, part)
    if (lstatSync(path, {throwIfNoEntry: false})?.isSymbolicLink()) throw new Error(where + ': symlink not permitted: ' + source)
  }
  return path
}

function fileAt(root: string, source: string, where: string) {
  const file = jobPath(root, source, where)
  const stat = lstatSync(file, {throwIfNoEntry: false})
  if (!stat?.isFile() || !stat.size) throw new Error(where + ': missing or empty ' + source)
  return file
}

export function saveAtomic(path: string, content: string) {
  const dest = localPath(path)
  mkdirSync(dirname(dest), { recursive: true })
  const temp = dest + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(temp, content, { flag: 'wx', mode: 0o600 })
    renameSync(temp, dest)
  } finally {
    rmSync(temp, { force: true })
  }
}

function readText(path: string) {
  const info = lstatSync(path)
  if (!info.isFile() || info.size > 64 * 1024 * 1024) throw new Error('Expected a local text file up to 64 MiB')
  return new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path))
}

export function readJson(path: string) {
  try {
    return JSON.parse(readText(path))
  } catch (e) {
    throw new Error(basename(path) + ': cannot read JSON: ' + (e instanceof Error ? e.message : String(e)))
  }
}

function sourceSnapshot() {
  const files = new Map<string, { version: BigIntStats, hash?: string }>()
  const same = (a: BigIntStats, b: BigIntStats) => b.isFile() &&
    a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
  const changed = (path: string) => new Error(basename(path) + ':1: source changed while planning; retry the command')
  function observe(path: string) {
    path = resolve(path)
    const current = lstatSync(path, { bigint: true, throwIfNoEntry: false })
    const known = files.get(path)
    if (!current?.isFile() || known && !same(known.version, current)) throw changed(path)
    const entry = known ?? { version: current }
    files.set(path, entry)
    return entry
  }
  function digest(path: string) {
    const entry = observe(path)
    if (entry.hash !== undefined) return entry.hash
    const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const hash = createHash('sha256'), buf = Buffer.allocUnsafe(128 * 1024)
    try {
      if (!same(entry.version, fstatSync(file, { bigint: true }))) throw changed(path)
      let size = 0
      for (let n; (n = readSync(file, buf, 0, buf.length, null)) > 0;) {
        size += n
        if (BigInt(size) > entry.version.size) throw changed(path)
        hash.update(buf.subarray(0, n))
      }
      if (BigInt(size) !== entry.version.size || !same(entry.version, fstatSync(file, { bigint: true }))) throw changed(path)
      observe(path)
      return entry.hash = hash.digest('hex')
    } finally {
      closeSync(file)
    }
  }
  // One invocation owns this snapshot; subsequent edits always hash fresh bytes.
  return { observe, digest, verify: () => { for (const path of files.keys()) observe(path) } }
}

function obj(value: unknown, where: string): Obj {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(where + ': expected an object')
  return value
}

export function asNumber(value: unknown, where: string) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[Ee][+-]?\d+)?$/.test(value.trim())))
    throw new Error(where + ': expected a number')
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) throw new Error(where + ': nonfinite number')
  return parsed
}

export function nearestFrame(t: number, fps: number) {
  const x = t * fps
  return x % 1 === .5 && Math.floor(x) % 2 === 0 ? Math.floor(x) : Math.round(x)
}

function wavDuration(path: string) {
  const file = openSync(path, 'r')
  const fail = () => new Error(basename(path) + ':1: invalid or truncated WAV')
  try {
    const size = fstatSync(file).size
    function read(at: number, n: number) {
      const bytes = Buffer.allocUnsafe(n)
      if (readSync(file, bytes, 0, n, at) !== n) throw fail()
      return bytes
    }
    const header = read(0, 12)
    if (header.toString('ascii', 0, 4) !== 'RIFF' || header.toString('ascii', 8, 12) !== 'WAVE') throw fail()
    const end = header.readUInt32LE(4) + 8
    if (end > size) throw fail()
    let rate = 0, block = 0, bytes = 0
    for (let pos = 12; pos + 8 <= end;) {
      const chunk = read(pos, 8)
      const id = chunk.toString('ascii', 0, 4), length = chunk.readUInt32LE(4)
      pos += 8
      if (pos + length > end) throw fail()
      if (id === 'fmt ') {
        if (length < 16) throw fail()
        const format = read(pos, 16)
        const kind = format.readUInt16LE(0)
        rate = format.readUInt32LE(4)
        block = format.readUInt16LE(12)
        if (![1, 3, 65534].includes(kind) || !rate || !block || !format.readUInt16LE(2) || rate * block !== format.readUInt32LE(8)) throw fail()
      } else if (id === 'data') bytes += length
      pos += length + (length & 1)
    }
    if (!bytes || !block || !rate || bytes % block) throw fail()
    return bytes / block / rate
  } finally {
    closeSync(file)
  }
}

function checkVoice(root: string, script: string | undefined, sources: ReturnType<typeof sourceSnapshot>): string | null {
  const stampName = '.vf-voice.json'
  const stampPath = jobPath(root, stampName)
  let stamp: Obj | null = null
  if (lstatSync(stampPath, {throwIfNoEntry: false})) {
    sources.observe(stampPath)
    stamp = obj(readJson(fileAt(root, stampName, stampName)), stampName)
  }
  let bound: string | undefined
  if (stamp) {
    if (stamp.schema !== 'vf-voice@1' || typeof stamp.script !== 'string' || !stamp.script) throw new Error(stampName + ': invalid voice binding')
    let name = stamp.script
    if (isAbsolute(name)) {
      const absolute = resolve(name)
      const base = [root, realpathSync(root)].find(folder => absolute.startsWith(folder + sep))
      if (!base) throw new Error('script:1: bound script outside job')
      name = relative(base, absolute)
    }
    bound = fileAt(root, name, 'script:1')
    for (const key of ['voice.wav', 'lines.json', 'words.json']) {
      if (sources.digest(fileAt(root, key, key + ':1')) !== stamp.hashes?.[key]) throw new Error(key + ':1: speech artifact changed; regenerate speech')
    }
  }
  const fallback = jobPath(root, 'script.txt')
  const path = bound ?? (script ? localPath(script) : lstatSync(fallback, {throwIfNoEntry: false}) ? fallback : undefined)
  if (!path) return null
  function scriptDigest(file: string) {
    if (!/\.(txt|md|tsv)$/i.test(file) || !lstatSync(file).isFile()) throw new Error('script:1: expected a local text file')
    return sources.digest(file)
  }
  const hash = scriptDigest(path)
  if (stamp && (stamp.script_sha256 !== hash || script && scriptDigest(localPath(script)) !== hash))
    throw new Error('script:1: script changed; regenerate speech before retiming cuts')
  return hash
}

export function validCue(item: Obj, last: number, maximum: number) {
  return Number.isFinite(item?.start) && Number.isFinite(item?.end) && item.start >= last &&
    item.end >= item.start && item.end <= maximum && typeof (item.text ?? item.word ?? '') === 'string'
}

function checkTimings(rows: unknown, name: string, maximum: number) {
  if (!Array.isArray(rows)) throw new Error(name + ':1: expected an array')
  let last = 0
  for (const [index, item] of rows.entries()) {
    if (!validCue(item, last, maximum))
      throw new Error(name + ':' + (index + 1) + ': invalid, inverted, unsorted or out-of-range timing')
    last = item.start
  }
}

function checkBackground(spec: Obj, where: string) {
  for (const k of ['grain_alpha', 'vignette']) {
    if (spec[k] === undefined || k === 'vignette' && typeof spec[k] === 'boolean') continue
    const n = asNumber(spec[k], where)
    if (n < 0 || n > 1) throw new Error(where + ': ' + k + ' is outside 0..1')
  }
}

function checkPlacement(shot: Obj, where: string) {
  for (const key of ['focus', 'focus_end']) {
    const v = shot[key]
    if (v === undefined) continue
    if (!Array.isArray(v) || v.length !== 2 || !v.every(x => typeof x === 'number' && x >= 0 && x <= 1))
      throw new Error(where + ': invalid ' + key)
  }
  if (shot.zoom !== undefined) {
    const zoom = Array.isArray(shot.zoom) ? shot.zoom : [1, shot.zoom]
    if (zoom.length !== 2 || !zoom.every((v: unknown) => typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 1000))
      throw new Error(where + ': invalid zoom')
  }
  if (shot.pan && !['up','down','left','right'].includes(shot.pan)) throw new Error(where + ': invalid pan direction')
  if (asNumber(shot.src_in ?? 0, where) < 0) throw new Error(where + ': negative src_in')
}

function checkShot(root: string, shot: Obj, where: string) {
  const kind = shot.type ?? shot.kind
  if (!shotKinds.has(kind)) throw new Error(where + ': unsupported shot type ' + kind)
  checkBackground(shot, where)
  checkPlacement(shot, where)
  if (mediaKinds.has(kind) || shot.src !== undefined) fileAt(root, shot.src, where)
  if (kind === 'split') {
    if (!Array.isArray(shot.images) || ![2,3].includes(shot.images.length)) throw new Error(where + ': split requires 2 or 3 images')
    for (const item of shot.images) {
      fileAt(root, typeof item === 'string' ? item : item?.src, where)
      if (typeof item !== 'string') {
        checkPlacement(item, where)
        if (Array.isArray(item.zoom)) throw new Error(where + ': split image zoom must be a number')
      }
    }
  }
  const overlays = shot.overlay_presets ?? []
  if (!Array.isArray(overlays)) throw new Error(where + ': invalid overlay_presets')
  for (const spec of kind === 'preset' ? [shot, ...overlays] : overlays) {
    if (typeof spec?.preset_name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(spec.preset_name)) throw new Error(where + ': invalid preset_name')
    const props = obj(spec.props ?? {}, where)
    for (const key of ['left_src', 'right_src', 'avatar_src', 'back_src', 'bg_src'])
      if (key in props) fileAt(root, props[key], where + '.' + key)
  }
}

function voicePath(root: string, project: Obj) {
  const voice = project.voice_wav === undefined && lstatSync(jobPath(root, 'voice.wav'), {throwIfNoEntry: false}) ? 'voice.wav' : project.voice_wav
  return voice == null ? null : fileAt(root, typeof voice === 'string' ? voice : voice.src, 'voice_wav:1')
}

export function validGeometry(w: number, h: number, fps: number) {
  return [w,h].every(x => Number.isInteger(x) && x >= 16 && x <= 16384 && x % 2 === 0) && w * h <= 67108864 && fps > 0 && fps <= 240
}

function checkProject(project: Obj, projectDir: string, script: string | undefined, sources: ReturnType<typeof sourceSnapshot>): Obj {
  const root = localPath(projectDir)
  if ((project.schema ?? 'vf-project@1') !== 'vf-project@1') throw new Error('project.json:1: invalid schema')
  const fps = project.fps ?? (project.bg_mode === 'paper' ? 60 : 30)
  if (typeof fps !== 'number' || !validGeometry(project.width ?? 1280, project.height ?? 720, fps))
    throw new Error('project.json:1: expected even dimensions 16..16384 at 0 < fps <= 240')
  checkBackground(project, 'project.json:1')
  const design = obj(project.editorial ?? {}, 'editorial')
  for (const k of ['paper','grain','texture','bg_video','dust']) if (k in design) fileAt(root, design[k], 'editorial.' + k)
  for (const k of ['bgm','sfx']) {
    const audio = project[k]
    if (audio == null) continue
    for (const item of Array.isArray(audio) ? audio : [audio]) fileAt(root, typeof item === 'string' ? item : item?.src, k + ':1')
  }
  if (!Array.isArray(project.shots) || !project.shots.length) throw new Error('project.json:1: no shots')
  let previous = 0, where = ''
  for (const [index, shot] of project.shots.entries()) {
    where = shot?._row ? 'shots.tsv:' + shot._row : 'project.json:shots[' + (index + 1) + ']'
    const a = asNumber(shot?.start, where), b = asNumber(shot?.end, where)
    if (a < 0 || b <= a || b * fps > 2147483646 || nearestFrame(b, fps) <= nearestFrame(a, fps))
      throw new Error(where + ': invalid duration or less than one output frame')
    if (Math.abs(a - previous) > .000001 || nearestFrame(a, fps) !== nearestFrame(previous, fps))
      throw new Error(where + ': gap, duplicate or overlap at ' + a + 's (expected ' + previous + 's)')
    checkShot(root, shot, where)
    previous = b
  }
  const voice = voicePath(root, project)
  if (voice) sources.observe(voice)
  const duration = voice ? wavDuration(voice) : previous
  if (Math.abs(previous - duration) > .5 / fps + .000001)
    throw new Error(where + ': final end ' + previous + ' differs from voice duration ' + duration)
  const maximum = (nearestFrame(previous, fps) + .5) / fps + .001
  const style = obj(project.subtitle_style ?? {}, 'subtitle_style')
  if (style.cues !== undefined) checkTimings(style.cues, 'subtitle_style.cues', maximum)
  if (project.subtitles !== undefined && typeof project.subtitles !== 'boolean') checkTimings(project.subtitles, 'subtitles', maximum)
  for (const key of ['lines','words']) {
    const source = project[key + '_json']
    if (source !== undefined) {
      const file = fileAt(root, source, key + ':1')
      sources.observe(file)
      const data = readJson(file)
      checkTimings(Array.isArray(data) ? data : data?.[key], source, maximum)
    } else if (project[key] !== undefined) checkTimings(project[key], key, maximum)
  }
  for (const [source, hash] of Object.entries(obj(project.source_hashes ?? {}, 'source_hashes')))
    if (sources.digest(fileAt(root, source, source + ':1')) !== hash) throw new Error(source + ':1: stale input hash; regenerate project')
  const bound = checkVoice(root, script, sources)
  if (bound && project.script_sha256 && project.script_sha256 !== bound) throw new Error('script:1: stale script binding')
  return project
}

export function validateProject(project: Obj, projectDir: string, script?: string): Obj {
  const sources = sourceSnapshot()
  const result = checkProject(project, projectDir, script, sources)
  sources.verify()
  return result
}

function rows(text: string) {
  const records: {line:number, fields:string[]}[] = []
  let line = 1, start = 1, field = '', quoted = false, endQuote = false
  let fields: string[] = []
  for (let i = 0; i <= text.length; i++) {
    const c = i === text.length ? '\n' : text[i]
    if (quoted) {
      if (c === '"') {
        if (text[i+1] === '"') { field += '"'; i++ }
        else { quoted = false; endQuote = true }
      } else {
        if (c === '\n') line++
        field += c
      }
    } else if (c === '\t' || c === '\n' || c === '\r') {
      fields.push(field)
      field = ''
      endQuote = false
      if (c !== '\t') {
        if (c === '\r' && text[i+1] === '\n') i++
        records.push({ line: start, fields })
        fields = []
        start = ++line
      }
    } else if (endQuote) {
      if (c !== ' ') throw new Error('shots.tsv:' + start + ': unexpected data after quote')
    } else if (!field && c === '"') quoted = true
    else field += c
  }
  if (quoted) throw new Error('shots.tsv:' + start + ': unclosed quoted field')
  return records
}

function motion(shot: Obj, text: string, where: string) {
  const words = text.replace(/,\s+/g, ',').split(/\s+/).filter(Boolean)
  let scale: number | undefined
  for (const token of words) {
    if (['up','down','left','right'].includes(token)) shot.pan = token
    else if (['contain','cover'].includes(token)) shot.fit = token
    else if (token.startsWith('focus=')) shot.focus = token.slice(6).split(',').map(s => asNumber(s, where) / 100)
    else if (token.startsWith('scale=')) scale = asNumber(token.slice(6), where)
    else if (!['push','pull','still','punch'].includes(token)) throw new Error(where + ': unknown motion ' + token)
  }
  if (scale !== undefined || words.some(w => ['push','pull','still','punch'].includes(w))) {
    scale ??= words.includes('still') ? 1 : 1.2
    shot.zoom = words.includes('pull') ? [scale, 1] : words.includes('still') ? [scale, scale] : [1, scale]
    if (words.includes('punch')) shot.zoom_curve = 'punch'
  }
}

function parseCell(text: string, where: string) {
  try { return JSON.parse(text) }
  catch { throw new Error(where + ': malformed JSON') }
}

function buildShot(row: Record<string, string>, line: number, where: string): Obj {
  const start = asNumber(row.start, where)
  const extra = row.json ? obj(parseCell(row.json, where), where) : {}
  if (['start', 'end', 'type', 'kind', '_row'].some(key => key in extra)) throw new Error(where + ': invalid shot attributes')
  let src = row.src || ''
  const color = src === 'black' || src === 'white' || src.startsWith('#')
  const video = /\.(?:mp4|mov|webm|m4v|mkv)(?:@[^@]+)?$/i.test(src)
  const type = row.type || row.kind || (color ? 'card' : !src ? 'blank' : video ? 'video' : 'image')
  const shot: Obj = { _row: line, start, type }
  if (row.end) shot.end = asNumber(row.end, where)
  else if (row.duration) shot.end = start + asNumber(row.duration, where)
  if (mediaKinds.has(type) || type === 'card' && src && !color) {
    if (['video','card_meme','full','card'].includes(type)) {
      shot.mute = true
      const suffix = src.match(/\.\w+@([^@]+)$/)
      if (suffix) {
        shot.src_in = asNumber(suffix[1], where)
        src = src.slice(0, src.lastIndexOf('@'))
      }
    }
    if (src) shot.src = src
    if (row.text) shot[['card_meme','card','full','cut'].includes(type) ? 'caption' : 'big_text'] = row.text
    motion(shot, row.motion || '', where)
  } else if (type === 'card') {
    shot.bg = src === 'black' ? '#000000' : src === 'white' ? '#ffffff' : src || '#111827'
    shot.text = row.text || ''
  } else if (type === 'blank') {
    shot.hold = !row.text
    if (row.text) shot.cap_mid = row.text
  } else if (type === 'preset') shot.preset_name = row.preset_name || src
  else if (type === 'split' && src) shot.images = src.startsWith('[') ? parseCell(src, where) : src.split('|').map(name => name.trim())
  else {
    if (src && type !== 'blank_center') {
      if (type === 'bg' && color) shot.bg = src
      else shot.src = src
    }
    if (row.text) shot.text = row.text
  }
  for (const key of ['narration','caption','fit','pan','label','preset_name','big_text','cap_mid','bg_mode'])
    if (row[key]) shot[key] = row[key]
  for (const key of ['images','labels','props','overlay_presets','focus','focus_end','zoom','mute','loop','subtitles','hold'])
    if (row[key]) shot[key] = parseCell(row[key], where)
  for (const key of ['src_in','highlight_idx']) if (row[key]) shot[key] = asNumber(row[key], where)
  return { ...shot, ...extra }
}

function tablePath(source: string) {
  const file = localPath(source)
  return lstatSync(file).isDirectory() ? join(file, 'shots.tsv') : file
}

export function compilePlan(source: string, options: PlanOptions = {}): Obj {
  if (options.strict === false) throw new Error('Non-strict assembly is disabled')
  const file = tablePath(source)
  const root = dirname(file), name = basename(file)
  fileAt(root, name, name + ':1')
  const sources = sourceSnapshot()
  sources.observe(file)
  const records = rows(readText(file))
  const headers = records.shift()!.fields.map(s => s.trim())
  if (!headers.includes('start') || new Set(headers).size !== headers.length)
    throw new Error(name + ':1: expected start and unique column names')
  const shots: Obj[] = []
  let metadata: Obj = {}
  for (const {line, fields} of records) {
    const where = name + ':' + line
    if (fields.every(f => !f.trim()) || fields[headers.indexOf('start')]?.trim().startsWith('#')) continue
    if (fields.length > headers.length) throw new Error(where + ': too many columns')
    const row = Object.fromEntries(headers.map((key,i) => [key, fields[i]?.trim() || '']))
    if (row.project) metadata = obj(parseCell(row.project, where), where)
    const shot = buildShot(row, line, where)
    const last = shots.at(-1)
    if (last) {
      if (shot.start <= last.start) throw new Error(where + ': duplicate or out-of-order start')
      last.end ??= shot.start
    }
    shots.push(shot)
  }
  if (!shots.length) throw new Error(name + ':1: no shots')
  const project: Obj = { schema: 'vf-project@1', bg_mode: 'editorial', shots }
  for (const key of metadataKeys) if (key in metadata) project[key] = metadata[key]
  for (const [key, fallback] of Object.entries({width:1280,height:720,fps:project.bg_mode === 'paper' ? 60 : 30})) {
    const choice = options[key as 'width'|'height'|'fps'] ?? project[key] ?? fallback
    project[key] = asNumber(choice, name + ':1: ' + key)
  }
  const hashes: Record<string, string> = { [name]: sources.digest(file) }
  for (const [key, standard] of Object.entries({voice_wav:'voice.wav',words_json:'words.json',lines_json:'lines.json'})) {
    if (!(key in project) && !(key.replace('_json', '') in project) && lstatSync(jobPath(root, standard), {throwIfNoEntry: false})) project[key] = standard
    if (project[key] === undefined || key === 'voice_wav' && project[key] === null) continue
    const filename = typeof project[key] === 'string' ? project[key] : project[key]?.src
    hashes[filename] = sources.digest(fileAt(root, filename, key + ':1'))
  }
  const last = shots.at(-1)!
  if (last.end === undefined) {
    const voice = voicePath(root, project)
    if (!voice) throw new Error(name + ':' + last._row + ': final end or voice.wav is required')
    sources.observe(voice)
    last.end = wavDuration(voice)
  }
  project.source_hashes = hashes
  project.script_sha256 = checkVoice(root, options.script, sources)
  const previous = localPath(options.previous ?? join(root, 'project.json'))
  if (!options.rebind && lstatSync(previous, {throwIfNoEntry: false})) {
    sources.observe(previous)
    const prior = readJson(previous)
    const priorHashes = prior.source_hashes ?? {}
    const changed = new Set([...Object.keys(hashes), ...Object.keys(priorHashes)])
    if ((prior.script_sha256 ?? null) !== project.script_sha256 || [...changed].some(key =>
      !key.toLowerCase().endsWith('.tsv') && priorHashes[key] !== hashes[key]))
      throw new Error(name + ':2: script or voice artifacts changed; review shot timings then --rebind')
  }
  const result = checkProject(project, root, options.script, sources)
  sources.verify()
  return result
}

export function toTsv(project: Obj, out: string) {
  if (!Array.isArray(project.shots) || !project.shots.length) throw new Error('No shots')
  const meta = Object.fromEntries(metadataKeys.filter(k => k in project).map(k => [k,project[k]]))
  const table = [['start','src','motion','text','narration','end','type','json','project']]
  for (const [i, shot] of project.shots.entries()) {
    const {start, end, type, kind, src, narration, _row, ...extra} = shot
    table.push([String(asNumber(start, 'start')),src ?? '','','',narration ?? '',String(asNumber(end, 'end')),type ?? kind,JSON.stringify(extra),i ? '' : JSON.stringify(meta)])
  }
  const escape = (value: string) => /[\t\r\n"]/.test(value) ? '"' + value.replaceAll('"', '""') + '"' : value
  saveAtomic(out, table.map(row => row.map(escape).join('\t')).join('\n') + '\n')
}

export function planMain(args: string[]) {
  const { values, positionals } = parseArgs({args,allowPositionals:true,options:{
    reverse:{type:'string'},out:{type:'string'},script:{type:'string'},strict:{type:'boolean'},
    rebind:{type:'boolean'},fps:{type:'string'},width:{type:'string'},height:{type:'string'},help:{type:'boolean',short:'h'}
  }})
  if (values.help) {
    console.log('vf plan <job|shots.tsv> [--strict] [--script FILE] [--rebind] [--fps N] [--width W] [--height H] [--out project.json]\nvf plan --reverse project.json --out shots.tsv')
    return 0
  }
  if (values.reverse !== undefined) {
    if (positionals.length || !values.out || extname(values.out).toLowerCase() !== '.tsv' || resolve(values.out) === resolve(values.reverse))
      throw new Error('Expected --reverse project.json --out shots.tsv')
    toTsv(readJson(localPath(values.reverse)), values.out)
    console.log(values.out)
    return 0
  }
  if (positionals.length !== 1) throw new Error('Provide one shot table or --reverse')
  const file = tablePath(positionals[0])
  const target = localPath(values.out ?? join(dirname(file), 'project.json'))
  if (dirname(file) !== dirname(target) || extname(target).toLowerCase() !== '.json' || file === target ||
      ['words.json','lines.json','.vf-voice.json'].includes(basename(target).toLowerCase()))
    throw new Error('Expected a separate project JSON next to the shot table')
  const project = compilePlan(file, {...values, previous:target})
  saveAtomic(target, JSON.stringify(project, null, 2) + '\n')
  console.log(target)
  return 0
}
