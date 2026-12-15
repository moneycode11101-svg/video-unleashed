import { closeSync, fstatSync, lstatSync, openSync, readSync } from 'node:fs'
import { basename, dirname, extname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { asNumber, jobPath, localPath, mediaKinds, nearestFrame, readJson, saveAtomic, validCue, validGeometry } from './plan.ts'

type Obj = Record<string, any>
type Dimensions = [number, number]
type Warning = { code:string, [key:string]:unknown }
type Reader = (offset:number, length:number) => Buffer
type Measure = (text:string, size:number) => number

function readHeaders<T>(path: string, inspect: (read:Reader, size:number) => T) {
  const file = openSync(path, 'r')
  try {
    const size = fstatSync(file).size
    const read = (offset: number, length: number) => {
      if (offset < 0 || length < 0 || offset + length > size || length > 16 * 1024 * 1024)
        throw new Error('Invalid header length')
      const data = Buffer.allocUnsafe(length)
      if (readSync(file, data, 0, length, offset) !== length) throw new Error('Truncated header')
      return data
    }
    return inspect(read, size)
  } finally {
    closeSync(file)
  }
}

function imageSize(read: Reader, size: number): Dimensions | undefined {
  const h = read(0, Math.min(32, size))
  if (h.toString('hex',0,8) === '89504e470d0a1a0a') return [h.readUInt32BE(16), h.readUInt32BE(20)]
  if (h.toString('ascii',0,3) === 'GIF') return [h.readUInt16LE(6), h.readUInt16LE(8)]
  if (h.toString('ascii',0,2) === 'BM') return [h.readInt32LE(18), Math.abs(h.readInt32LE(22))]
  if (h.toString('ascii',8,12) === 'WEBP') {
    switch (h.toString('ascii',12,16)) {
      case 'VP8X': return [1+h.readUIntLE(24,3), 1+h.readUIntLE(27,3)]
      case 'VP8L': {
        const bits = h.readUInt32LE(21)
        return [1+(bits & 16383), 1+((bits >>> 14) & 16383)]
      }
      case 'VP8 ': return [h.readUInt16LE(26) & 16383, h.readUInt16LE(28) & 16383]
    }
  }
  if (h[0] === 255 && h[1] === 216) {
    let p = 2
    for (let i = 0; i < 512 && p+4 <= size; i++) {
      if (read(p++, 1)[0] !== 255) break
      const marker = read(p++, 1)[0]
      if (marker === 255) { p--; continue }
      if (marker === 218 || marker === 217) break
      if ((marker >= 208 && marker <= 215) || marker === 1) continue
      const length = read(p, 2).readUInt16BE(0)
      if (length < 2 || p+length > size) break
      if (marker >= 192 && marker <= 207 && ![196,200,204].includes(marker)) {
        const dimensions = read(p+3, 4)
        return [dimensions.readUInt16BE(2), dimensions.readUInt16BE(0)]
      }
      p += length
    }
  }
  if (['ftyp','moov','mdat','wide','free'].includes(h.toString('ascii',4,8))) {
    let remaining = 1024
    function boxes(start:number, end:number, depth:number): Dimensions | undefined {
      for (let at = start; at + 8 <= end && remaining-- > 0;) {
        const head = read(at,8)
        const type = head.toString('ascii',4)
        const n = head.readUInt32BE(0)
        const length = n === 1 ? Number(read(at+8,8).readBigUInt64BE()) : n || end-at
        const base = n === 1 ? 16 : 8
        if (!Number.isSafeInteger(length) || length < base || at+length > end) break
        if (type === 'tkhd' && length >= 84) {
          const tail = read(at+length-44,44)
          const width = tail.readUInt32BE(36) >>> 16, height = tail.readUInt32BE(40) >>> 16
          const rotated = tail.readInt32BE(0) === 0 && tail.readInt32BE(16) === 0 && tail.readInt32BE(4) !== 0
          if (width && height) return rotated ? [height,width] : [width,height]
        } else if (depth < 2 && ['moov','trak'].includes(type)) {
          const nested = boxes(at+base, at+length, depth+1)
          if (nested) return nested
        }
        at += length
      }
    }
    return boxes(0,size,0)
  }
}

function glyphLookup(cmap: Buffer) {
  const formats = new Map<number,number>()
  for (let i=0; i<cmap.readUInt16BE(2); i++) {
    const p = 4+8*i
    const platform = cmap.readUInt16BE(p), encoding = cmap.readUInt16BE(p+2)
    if (!platform || platform === 3 && (encoding === 1 || encoding === 10)) {
      const offset = cmap.readUInt32BE(p+4)
      formats.set(cmap.readUInt16BE(offset), offset)
    }
  }
  const wide = formats.get(12)
  if (wide !== undefined) {
    const count = cmap.readUInt32BE(wide+12), base = wide+16
    if (base + 12*count > cmap.length) throw new Error('Invalid Unicode font table')
    return (cp:number) => {
      let lo = 0, hi = count
      while (lo < hi) {
        const mid = (lo+hi) >>> 1
        const p = base+mid*12, start = cmap.readUInt32BE(p)
        if (cp < start) hi = mid
        else if (cp > cmap.readUInt32BE(p+4)) lo = mid+1
        else return cmap.readUInt32BE(p+8) + cp - start
      }
      return 0
    }
  }
  const narrow = formats.get(4)
  if (narrow === undefined) throw new Error('Missing Unicode font table')
  const count = cmap.readUInt16BE(narrow+6) >>> 1
  const ends = narrow+14, starts = ends+2*count+2, delta = starts+2*count, ranges = delta+2*count
  if (ranges+2*count > cmap.length) throw new Error('Invalid Unicode font table')
  return (cp:number) => {
    let lo = 0, hi = count
    while (lo < hi) {
      const mid = (lo+hi) >>> 1
      if (cp > cmap.readUInt16BE(ends+mid*2)) lo = mid+1
      else hi = mid
    }
    if (lo === count) return 0
    const start = cmap.readUInt16BE(starts+lo*2)
    if (cp < start) return 0
    const p = ranges+lo*2, offset = cmap.readUInt16BE(p)
    const id = offset ? cmap.readUInt16BE(p+offset+(cp-start)*2) : cp
    return id ? (id + cmap.readUInt16BE(delta+lo*2)) & 65535 : 0
  }
}

function textMetrics(read: Reader): Measure {
  const header = read(0,16)
  const collection = header.toString('ascii',0,4) === 'ttcf'
  const count = collection ? header.readUInt32BE(8) : 1
  if (!count || count > 128) throw new Error('Invalid font collection')
  const offsets = collection ? read(12, 4*count) : Buffer.alloc(4)
  let table = Buffer.alloc(0), best = Infinity
  for (let i=0; i<count; i++) {
    const offset = offsets.readUInt32BE(i*4)
    const n = read(offset,6).readUInt16BE(4)
    if (!n || n > 512) throw new Error('Invalid font table count')
    const directory = read(offset+12, 16*n)
    let weight = 400
    for (let p=0; p<directory.length; p+=16) {
      if (directory.toString('ascii',p,p+4) !== 'OS/2') continue
      weight = read(directory.readUInt32BE(p+8)+4, 2).readUInt16BE()
      break
    }
    const delta = Math.abs(weight-600)
    if (delta < best) { table = directory; best = delta }
    if (!best) break
  }
  const load = (name:string) => {
    for (let pos=0; pos<table.length; pos+=16)
      if (table.toString('ascii',pos,pos+4) === name) return read(table.readUInt32BE(pos+8), table.readUInt32BE(pos+12))
    throw new Error('Missing font table ' + name)
  }
  const em = load('head').readUInt16BE(18), last = load('hhea').readUInt16BE(34)-1
  const widths = load('hmtx'), lookup = glyphLookup(load('cmap'))
  if (!em || last < 0 || (last+1)*4 > widths.length) throw new Error('Invalid font metrics')
  const cached = new Map<number,number>()
  return (text, size) => {
    let total = 0
    for (const ch of text) {
      const cp = ch.codePointAt(0)!
      let advance = cached.get(cp)
      if (advance === undefined) {
        advance = widths.readUInt16BE(4 * Math.min(last, lookup(cp))) / em
        cached.set(cp, advance)
      }
      total += advance
    }
    return total * size
  }
}

function fallbackMetrics(text: string, size: number) {
  let units = 0
  for (const char of text) units += /\p{Mark}/u.test(char) ? 0 : /\s/.test(char) ? .3 : char.codePointAt(0)! >= 0x2e80 ? 1 : .6
  return units * size
}

function regular(file: string) {
  const info = lstatSync(file, {throwIfNoEntry:false})
  return Boolean(info?.isFile() && info.size > 0)
}

function fontPath(directory: string, name?: string) {
  if (name && (typeof name !== 'string' || basename(name) !== name)) throw new Error('Expected font filename')
  for (const dir of [directory, process.env.VU_FONTS_DIR]) {
    if (!dir) continue
    const file = jobPath(localPath(dir), name || 'sans.ttf')
    if (regular(file)) return file
  }
  for (const file of ['/System/Library/Fonts/AppleSDGothicNeo.ttc','/Library/Fonts/AppleGothic.ttf',
    '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc','/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf'])
    if (regular(file)) return file
}

export function simulate(project: string, fonts?: string) {
  const startTime = performance.now()
  const path = localPath(project), root = dirname(path)
  const data = readJson(path)
  const shots: Obj[] = data.shots
  if (!Array.isArray(shots) || !shots.length) throw new Error('Expected nonempty shots')
  const paper = data.bg_mode === 'paper'
  const w = asNumber(data.width ?? 1280, 'width'), h = asNumber(data.height ?? 720, 'height')
  const fps = asNumber(data.fps ?? (paper ? 60 : 30), 'fps')
  const warnings: Warning[] = [], overlays: Obj[] = []
  if (!validGeometry(w,h,fps)) warnings.push({code:'invalid_geometry',width:w,height:h,fps})
  if (w <= 0 || h <= 0 || fps <= 0) throw new Error('Expected positive dimensions and fps')
  const style = data.subtitle_style ?? {}
  const size = asNumber(style.size ?? (style.mode === 'pill' ? 43.5 : 54), 'subtitle size') * h / 1080
  const limit = w * .88
  const faces = new Map<string, Measure>(), chosen = new Map<string, string>()
  function metric(name: string | undefined) {
    const requested = name || ''
    if (!chosen.has(requested)) {
      const file = fontPath(fonts ?? join(root,'fonts'), name)
      const label = file ? basename(file) : 'estimated'
      chosen.set(requested, file ?? '')
      if (requested && requested !== label && requested !== basename(label,extname(label)))
        warnings.push({code:'font_fallback',requested,used:label})
      if (!faces.has(file ?? '')) {
        try {
          if (!file) throw new Error('Font unavailable')
          faces.set(file, readHeaders(file, textMetrics))
        } catch {
          faces.set(file ?? '', fallbackMetrics)
          warnings.push({code:'estimated_font_width',font:label})
        }
      }
    }
    return faces.get(chosen.get(requested)!)!
  }
  const measure = metric(style.font)
  function checkText(value:unknown, shot:number|null, px:number, cue:number|null = null, head = false, face = measure) {
    const text = typeof value === 'string' ? value : (value as Obj)?.text
    if (typeof text !== 'string' || !text.trim()) {
      if (head) warnings.push({code:'empty_head',shot})
      return
    }
    let width = 0
    for (const line of text.split(/\r?\n/)) width = Math.max(width,face(line, px))
    const bound = head ? w * 1820 / 1920 : limit
    if (width > bound) warnings.push({code:head ? 'head_overflow' : 'caption_overflow',shot,cue,width_px:width,limit_px:Number(bound.toFixed(2))})
  }
  let cues = style.cues?.length ? style.cues : Array.isArray(data.subtitles) ? data.subtitles : []
  if (!Array.isArray(cues)) throw new Error('Expected a caption array')
  const dimensions = new Map<string,Dimensions|undefined>()
  const assets = Array.isArray(data.assets) ? Object.fromEntries(data.assets.map((item:Obj) => [item.src ?? item.path, item])) : data.assets ?? {}
  function checkAsset(src:string, shot:number|null, item:Obj = {}, visual = true, intended?:number, base = root) {
    const file = src ? jobPath(base,src) : undefined
    if (!file || !regular(file)) {
      warnings.push({code:'missing_asset',shot,src:src ?? null})
      return false
    }
    if (!visual) return true
    if (!dimensions.has(file)) {
      try { dimensions.set(file, readHeaders(file,imageSize)) }
      catch { dimensions.set(file, undefined) }
    }
    const meta = assets[src] ?? item
    const [width,height] = dimensions.get(file) ?? [Number(meta.width),Number(meta.height)]
    const record = {shot,src,width,height}
    if (!(width > 0 && height > 0)) warnings.push({code:'unknown_resolution',shot,src})
    else if (intended) {
      const audit = {...record, target_height:Math.ceil(intended*h/1080)}
      overlays.push(audit)
      if (height < audit.target_height) warnings.push({code:'low_resolution',...audit})
    } else if (Math.min(width,height) < 480) warnings.push({code:'low_resolution',...record})
    return true
  }
  for (const key of ['lines','words']) {
    const src = data[key+'_json']
    if (src !== undefined) {
      if (checkAsset(src,null,{},false) && !cues.length) {
        const list = readJson(jobPath(root,src))
        cues = Array.isArray(list) ? list : list[key]
      }
    } else if (!cues.length) cues = data[key] ?? []
    if (!Array.isArray(cues)) throw new Error('Expected a caption array')
  }
  const captionSpans: [number,number][] = []
  const design = data.editorial ?? {}
  for (const key of ['dust','bg_video','paper','grain','texture']) {
    if (design[key]) checkAsset(design[key],null)
    else if (paper && ['paper','grain','texture'].includes(key)) {
      const base = localPath(process.env.VU_ASSETS_DIR || join(root,'assets'))
      checkAsset(key + (key === 'texture' ? '.png' : '.mp4'),null,{},true,undefined,base)
    }
  }
  const composition = new Map<string, {type:string,shot_count:number,duration_sec:number}>()
  let total = 0, previous = 0
  for (const [index,shot] of shots.entries()) {
    const n = index+1, where = 'Shot ' + n, kind = shot.type ?? shot.kind
    const a = asNumber(shot.start,where), b = asNumber(shot.end,where)
    if (Math.abs(a-previous) > .000001 || nearestFrame(a,fps) !== nearestFrame(previous,fps))
      warnings.push({code:a>previous ? 'shot_gap':'shot_overlap',shot:n,expected:previous,start:a,delta_sec:a-previous})
    if (a < 0 || b <= a || b*fps > 2147483646 || nearestFrame(b,fps) <= nearestFrame(a,fps))
      warnings.push({code:'invalid_duration',shot:n,start:a,end:b})
    previous = b
    total = Math.max(total, b)
    const type = typeof kind === 'string' ? kind : 'unknown'
    const usage = composition.get(type) ?? {type,shot_count:0,duration_sec:0}
    usage.shot_count++
    usage.duration_sec += Math.max(0,b-a)
    composition.set(type,usage)
    if (mediaKinds.has(kind) || 'src' in shot) checkAsset(shot.src,n,shot)
    if (kind === 'split') {
      if (!Array.isArray(shot.images) || ![2,3].includes(shot.images.length)) warnings.push({code:'invalid_split',shot:n})
      else for (const source of shot.images) {
        const item = typeof source === 'string' ? {src:source} : source
        checkAsset(item?.src,n,item)
      }
    }
    for (const preset of [shot,...(shot.overlay_presets ?? [])]) {
      const props = preset.props ?? {}
      for (const key of ['left_src','right_src','avatar_src','bg_src','back_src']) {
        if (!(key in props)) continue
        const intended = preset.preset_name === 'editorial_say_choice' && ['left_src','right_src'].includes(key) ? 540 :
          preset.preset_name === 'editorial_chat' && key === 'avatar_src' ? 188 : undefined
        checkAsset(props[key],n,props,true,intended)
      }
    }
    if (kind === 'head') checkText(shot.text || shot.title,n,asNumber(shot.size ?? 116,where)*h/1080,null,true,metric(shot.font || design.head_font))
    else if (shot.big_text || kind === 'card' && shot.text) checkText(shot.big_text || shot.text,n,asNumber(shot.size ?? 60,where)*h/1080)
    if ((shot.subtitles ?? data.subtitles) !== false && shot.caption !== false) {
      const center = kind === 'blank_center' || typeof shot.cap_mid === 'string'
      const caption = typeof shot.cap_mid === 'string' ? shot.cap_mid :
        ['blank_center','captions'].includes(kind) && typeof shot.text === 'string' ? shot.text :
        typeof shot.caption === 'string' ? shot.caption : undefined
      if (caption !== undefined || !cues.length) checkText(caption ?? shot.narration,n,center ? 60*h/1080 : size)
      else captionSpans.push([a,b])
    }
  }
  const maximum = (nearestFrame(total,fps)+.5)/fps+.001
  let lastCue = 0, firstSpan = 0
  for (const [index,row] of cues.entries()) {
    const valid = validCue(row,lastCue,maximum)
    if (!valid) warnings.push({code:'invalid_caption_timing',cue:index+1})
    else {
      lastCue = row.start
      while (firstSpan < captionSpans.length && captionSpans[firstSpan][1] <= row.start) firstSpan++
      if (firstSpan >= captionSpans.length || captionSpans[firstSpan][0] >= row.end) continue
    }
    if (captionSpans.length) checkText(row?.text ?? row?.word ?? row,null,size,index+1)
  }
  const sounds: {src:string,start:number,end:number|null}[] = []
  for (const key of ['voice_wav','bgm','sfx']) {
    const group = data[key] ?? []
    for (const value of Array.isArray(group) ? group : [group]) {
      const track = typeof value === 'string' ? {src:value} : value
      if (!checkAsset(track?.src,null,track,false) || key !== 'sfx' || asNumber(track.volume ?? .7,key) <= 0) continue
      const at = asNumber(track.start ?? track.at ?? 0,key)
      const end = Math.min(asNumber(track.end ?? total,key),at+asNumber(track.duration ?? total,key))
      const timed = 'duration' in track || 'end' in track || track.loop
      if (at >= 0 && at < total)
        sounds.push({src:track.src,start:at,end:timed ? Math.min(total,Math.max(at,end)) : null})
    }
  }
  sounds.sort((a,b) => a.start-b.start)
  const soundSpans: {start:number,end:number}[] = []
  for (const {start,end} of sounds) {
    if (end === null || end <= start) continue
    const previous = soundSpans.at(-1)
    if (previous && start <= previous.end) previous.end = Math.max(previous.end,end)
    else soundSpans.push({start,end})
  }
  // Score only explicit technical evidence. Informational diagnostics, such as
  // an estimated font metric or a small source image, are not aesthetic grades.
  const penalty:Record<string,number> = {
    invalid_geometry:20, shot_gap:15, shot_overlap:15, invalid_duration:20, missing_asset:15,
    invalid_split:15, invalid_caption_timing:15, empty_head:5, head_overflow:5, caption_overflow:5
  }
  return {
    sim_score: Math.max(0,100-warnings.reduce((sum,row) => sum+(penalty[row.code] ?? 0),0)),
    score_scope: 'technical_preflight',
    duration_sec: total, shot_count: shots.length, shot_density: total > 0 ? shots.length*60/total : 0,
    shot_density_unit: 'shots/min', composition: {by_type:[...composition.values()]},
    sfx: {timing_basis:'declared',events:sounds,declared_spans:soundSpans},
    font:basename(chosen.get(style.font || '') || 'estimated'), warnings, overlay_checks:overlays,
    elapsed_ms: performance.now()-startTime
  }
}

export function simMain(args: string[]) {
  const {values,positionals} = parseArgs({args,allowPositionals:true,options:{out:{type:'string'},fonts:{type:'string'},help:{type:'boolean',short:'h'}}})
  if (values.help) {
    console.log('vf sim <project.json> [--fonts <dir>] [--out <report.json>]')
    return 0
  }
  if (positionals.length !== 1) throw new Error('Expected sim <project.json>')
  const project = localPath(positionals[0])
  const report = JSON.stringify(simulate(project,values.fonts))
  if (values.out) {
    const out = localPath(values.out)
    if (out === project || extname(out).toLowerCase() !== '.json') throw new Error('Expected a separate JSON report path')
    if (lstatSync(out,{throwIfNoEntry:false}) && (!regular(out) || !readHeaders(out, (read,size) =>
        /^\s*\{\s*"sim_score"\s*:/.test(read(0,Math.min(size,64)).toString()))))
      throw new Error('Refusing to overwrite a non-sim file')
    saveAtomic(out,report+'\n')
  }
  console.log(report)
  return 0
}
