import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdir, mkdtemp, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import type { AudioLevels } from './audio.ts'
import { contactSheet, execute, publicLocator } from './media.ts'

export type ReferenceSection = { url: string; requested_from_seconds: number; requested_to_seconds: number }

export type InspectOptions = {
  from?: number; to?: number; fps?: number; maxFrames?: number
  sound?: boolean; frames?: boolean; levels?: boolean
  // The flat layout preserves the older research yt-frames artifact names.
  sheets?: boolean; layout?: 'nested' | 'flat'; reference?: ReferenceSection
}
type Stream = {
  index: number; codec_type: string; codec_name?: string; width?: number; height?: number
  pix_fmt?: string; avg_frame_rate?: string; r_frame_rate?: string; time_base?: string
  start_time?: string; duration?: string; sample_rate?: string; channels?: number
  disposition?: { attached_pic?: number }
}
type Probe = { streams: Stream[]; format?: { format_name?: string; start_time?: string; duration?: string; size?: string } }
type Artifact = { path: string; kind: 'frame' | 'sheet' | 'audio' | 'index'; bytes: number; sha256: string }
type Frame = {
  index: number; path: string; pts: number; time_base: string
  source_time_seconds: number; time_seconds: number
  estimated_reference_time_seconds?: number
}
export type InspectReport = {
  schema: 'vf-inspect@1'
  source: { name: string; bytes: number; sha256: string }
  reference?: ReferenceSection & { time_mapping: 'requested section start + downloaded clip elapsed time'; verified: false }
  probe: Probe
  interval: { from_seconds: number; to_seconds: number; end_exclusive: true; timeline_origin_seconds: number }
  sampling: {
    policy: 'first decoded frame in each time bin'; requested_fps: number; max_frames: number
    step_seconds: number; selected_frames: number; preview_max_edge: number
  }
  frames: Frame[]
  sheets: { path: string; first_frame: number; last_frame: number }[]
  audio?: { path: string; from_seconds: number; to_seconds: number; sample_rate: number; channels: number; encoding: string }
  audio_levels?: AudioLevels
  artifacts: Artifact[]
  notes: string[]
}
export type InspectResult = {
  directory: string; manifest: string; index: string; report: InspectReport
  audio: string[]; images: string[]; notes: string[]
}

const seconds = (value: number) => String(Number(value.toFixed(9)))
const numeric = (value: unknown) => typeof value === 'number' || typeof value === 'string'
  ? Number(value) : NaN
const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n'

// Drain logs as they arrive. Neither a whole-video frame listing nor a complete
// ffmpeg log is retained; selected frame records have their own explicit cap.
function capture(file: string, args: string[], line?: (value: string) => void) {
  return new Promise<string>((done, fail) => {
    const child = spawn(file, args, { shell: false, timeout: 600000,
      env: { ...process.env, AV_LOG_FORCE_NOCOLOR: '1' }, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = '', pending = '', tail = '', failure: Error | undefined
    const stop = (error: Error) => { failure ??= error; child.kill('SIGTERM') }
    const consume = (value: string) => {
      try { line?.(value) } catch (error) { stop(error as Error) }
    }
    child.stdout.on('data', chunk => {
      if (output.length + chunk.length > 256 * 1024) stop(new Error(file + ' metadata exceeds 256 KiB'))
      else output += chunk.toString()
    })
    child.stderr.on('data', chunk => {
      const text = chunk.toString()
      tail = (tail + text).slice(-1800)
      if (!line || failure) return
      pending += text
      let end: number
      while ((end = pending.indexOf('\n')) >= 0) {
        consume(pending.slice(0, end)); pending = pending.slice(end + 1)
      }
      if (pending.length > 65536) stop(new Error(file + ' emitted an oversized log line'))
    })
    child.on('error', error => { failure ??= new Error(file + ' could not start: ' + (error as NodeJS.ErrnoException).code) })
    child.on('close', (code, signal) => {
      if (pending && !failure) consume(pending)
      if (failure) return fail(failure)
      if (code !== 0) return fail(new Error(file + ' failed (' + (signal ?? code) + '): ' + tail.trim().replace(/\s+/g, ' ')))
      done(output)
    })
  })
}

async function probe(source: string): Promise<Probe> {
  const output = await capture('ffprobe', ['-v', 'error', '-protocol_whitelist', 'file,pipe',
    '-show_entries', 'format=format_name,start_time,duration,size:stream=index,codec_type,codec_name,width,height,pix_fmt,avg_frame_rate,r_frame_rate,time_base,start_time,duration,sample_rate,channels:stream_disposition=attached_pic',
    '-of', 'json', source])
  let data: Probe
  try { data = JSON.parse(output) } catch { throw new Error('ffprobe returned invalid metadata') }
  if (!Array.isArray(data.streams) || data.streams.some(stream => !Number.isSafeInteger(stream.index) || stream.index < 0))
    throw new Error('ffprobe returned invalid stream indices')
  return data
}

async function hashFile(path: string) {
  const hash = createHash('sha256')
  for await (const block of createReadStream(path, { highWaterMark: 64 * 1024 })) hash.update(block)
  return hash.digest('hex')
}

export async function assertEmptyInspectionDestination(path: string) {
  let info
  try { info = await lstat(path) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  if (info.isSymbolicLink() || !info.isDirectory() || (await readdir(path)).length)
    throw new Error('Choose a new or empty output directory; inspect never replaces existing files')
}

function numberOption(value: number, name: string, min: number, max: number, integer = false) {
  if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isSafeInteger(value)))
    throw new Error(name + ' must be ' + (integer ? 'an integer' : 'a finite number') + ' between ' + min + ' and ' + max)
  return value
}

function indexText(report: InspectReport) {
  const name = report.source.name.replace(/[\r\n`]/g, ' ')
  const interval = report.interval
  const levels = report.audio_levels
  const reference = report.reference
  const measured = (value: number | null, unit: string) => value === null ? 'Unavailable' : seconds(value) + ' ' + unit
  return [
    '# Media inspection', '', '`' + name + '` · SHA-256 `' + report.source.sha256 + '`', '',
    'Interval: ' + seconds(interval.from_seconds) + 's ≤ t < ' + seconds(interval.to_seconds) + 's.',
    'Times are elapsed seconds from the container start (' + seconds(interval.timeline_origin_seconds) + 's on its PTS timeline).',
    'Frame times below come from decoded PTS, before resizing. Sampling keeps the first decoded frame in each ' + seconds(report.sampling.step_seconds) + 's bin.', '',
    ...(reference ? ['Reference: <' + reference.url + '>',
      'Requested section: ' + seconds(reference.requested_from_seconds) + 's..' + seconds(reference.requested_to_seconds) + 's.',
      'Actual frame times and sheet labels refer to the downloaded clip. Estimated reference times add the requested section offset; alignment to the original video is not verified.', ''] : []),
    ...report.notes.map(note => '- ' + note), '',
    ...(report.audio ? ['Audio: [sound.wav](sound.wav), mono 24 kHz PCM. WAV 0s = source ' + seconds(interval.from_seconds) + 's; WAV ends at source ' + seconds(report.audio.to_seconds) + 's. Leading timestamp gaps retain their silence.', ''] : []),
    ...(levels ? ['## Audio levels', '', '| Measurement | Value |', '| --- | ---: |',
      '| Integrated loudness | ' + measured(levels.integrated_lufs, 'LUFS') + ' |',
      '| True peak | ' + measured(levels.true_peak_dbfs, 'dBFS') + ' |',
      '| Loudness range | ' + measured(levels.loudness_range_lu, 'LU') + ' |', '',
      levels.method, '', ...levels.notes.map(note => '- ' + note), '',
      'Timed loudness points are in `inspect.json`. These are measurements, without normalization or a pass/fail threshold.', ''] : []),
    ...report.sheets.flatMap(sheet => ['## Frames ' + sheet.first_frame + '–' + sheet.last_frame, '', '![' + sheet.path + '](' + sheet.path + ')', '']),
    ...(report.frames.length ? [reference
      ? '| Frame | Actual clip time (s) | Estimated reference time (s) | Decoded clip PTS | Image |'
      : '| Frame | Actual time (s) | Decoded PTS | Image |',
      reference ? '| --- | ---: | ---: | --- | --- |' : '| --- | ---: | --- | --- |',
      ...report.frames.map(frame => '| ' + frame.index + ' | ' + seconds(frame.time_seconds) + ' | ' +
        (reference ? seconds(frame.estimated_reference_time_seconds!) + ' | ' : '') +
        frame.pts + ' × ' + frame.time_base + ' | [' + frame.path + '](' + frame.path + ') |'), ''] : []),
    '[Machine-readable metadata and artifact hashes](inspect.json)', ''
  ].join('\n')
}

/** Produce a portable observation packet. No model, ASR, scoring or native core is required. */
export async function inspect(input: string, destination: string, options: InspectOptions = {}): Promise<InspectResult> {
  const from = numberOption(options.from ?? 0, '--from', 0, 1e9)
  const fps = numberOption(options.fps ?? 1, '--fps', Number.MIN_VALUE, 1000)
  const maxFrames = numberOption(options.maxFrames ?? 96, '--max-frames', 1, 480, true)
  const sound = options.sound ?? true, frames = options.frames ?? true, levels = options.levels ?? false
  const sheets = options.sheets ?? true, layout = options.layout ?? 'nested'
  if (!['nested', 'flat'].includes(layout)) throw new Error('Expected a nested or flat inspection layout')
  let reference: InspectReport['reference']
  if (options.reference) {
    const url = publicLocator(options.reference.url)
    if (!url) throw new Error('Expected a public reference URL without credentials')
    const start = numberOption(options.reference.requested_from_seconds, 'Reference section start', 0, 1e9)
    const end = numberOption(options.reference.requested_to_seconds, 'Reference section end', 0, 1e9)
    if (end <= start) throw new Error('Reference section end must be after its start')
    const locator = new URL(url)
    locator.hash = ''
    reference = { url: locator.href, requested_from_seconds: start, requested_to_seconds: end,
      time_mapping: 'requested section start + downloaded clip elapsed time', verified: false }
  }
  if (!sound && !frames && !levels) throw new Error('Request frames, sound, or audio levels')
  if (options.to !== undefined) {
    numberOption(options.to, '--to', 0, 1e9)
    if (options.to <= from) throw new Error('--to must be after --from')
  }
  const source = await realpath(resolve(input))
  const before = await stat(source, { bigint: true })
  if (!before.isFile() || before.size === 0n) throw new Error('Expected a nonempty local media file')
  const requested = resolve(destination)
  await mkdir(dirname(requested), { recursive: true })
  const out = join(await realpath(dirname(requested)), basename(requested))
  await assertEmptyInspectionDestination(out)

  const info = await probe(source)
  const video = info.streams.find(stream => stream.codec_type === 'video' && !stream.disposition?.attached_pic)
  const audio = info.streams.find(stream => stream.codec_type === 'audio')
  if (!video && !audio) throw new Error('Input has no audio or moving-image stream')
  if (video && numeric(video.width) * numeric(video.height) > 40000000)
    throw new Error('Decoded video exceeds the 40 megapixel inspection limit')
  const starts = info.streams.map(stream => numeric(stream.start_time)).filter(Number.isFinite)
  const origin = Number.isFinite(numeric(info.format?.start_time)) ? numeric(info.format?.start_time) : starts.length ? Math.min(...starts) : 0
  const tracks = [video, audio].filter((stream): stream is Stream => !!stream)
  const streamEnds = tracks.map(stream => {
    const start = Number.isFinite(numeric(stream.start_time)) ? numeric(stream.start_time) : origin
    const duration = numeric(stream.duration)
    return duration > 0 && Number.isFinite(duration) ? start - origin + duration : NaN
  })
  const completeStreamEnds = streamEnds.every(end => Number.isFinite(end) && end > 0)
  // Some containers report an absolute ending timestamp as format.duration;
  // others report elapsed duration. A nonzero start alone cannot distinguish
  // these conventions. Prefer stream durations and require an explicit bound
  // when the fallback would otherwise invent coverage or silence.
  const ambiguousDuration = origin !== 0 && !completeStreamEnds
  const duration = completeStreamEnds ? Math.max(...streamEnds) : ambiguousDuration ? 0 : numeric(info.format?.duration)
  if ((!Number.isFinite(duration) || duration <= 0) && options.to === undefined)
    throw new Error('Unknown media duration; supply --to to bound inspection')
  const end = options.to === undefined ? duration : duration > 0 ? Math.min(options.to, duration) : options.to
  if (!(end > from)) throw new Error('Selected interval has no media; --from must be before its end')
  const length = end - from
  const step = Math.max(1 / fps, length / maxFrames)
  if (!Number.isFinite(step)) throw new Error('--fps is too small')
  const startPts = origin + from, endPts = origin + end
  const sourceHash = await hashFile(source)
  const report: InspectReport = {
    schema: 'vf-inspect@1', source: { name: basename(source), bytes: Number(before.size), sha256: sourceHash }, probe: info,
    interval: { from_seconds: from, to_seconds: end, end_exclusive: true, timeline_origin_seconds: origin },
    sampling: { policy: 'first decoded frame in each time bin', requested_fps: fps, max_frames: maxFrames,
      step_seconds: step, selected_frames: 0, preview_max_edge: 960 },
    frames: [], sheets: [], artifacts: [], notes: []
  }
  if (reference) report.reference = reference
  if (frames) report.notes.push('Sparse previews do not establish smooth motion, cut quality, or complete visual coverage; use vf analyze or vf qa for their specific measurements.')
  if (frames && step > 1 / fps * (1 + 1e-8)) report.notes.push('Sampling density was reduced to fit --max-frames across the whole selected interval.')
  if (options.to !== undefined && end < options.to) report.notes.push('The requested end was clamped to the probed media duration.')
  if (ambiguousDuration) report.notes.push('Container duration is ambiguous with this nonzero timestamp origin; --to supplies the interval bound.')
  const stage = await mkdtemp(join(dirname(out), '.vf-inspect-'))
  const notes: string[] = []
  try {
    if (sound && audio) {
      const path = join(stage, 'sound.wav')
      await execute('ffmpeg', ['-hide_banner', '-v', 'error', '-nostdin', '-xerror', '-copyts',
        '-ss', seconds(from), '-t', seconds(length), '-protocol_whitelist', 'file,pipe', '-i', source,
        '-map', '0:' + audio.index, '-vn', '-af',
        'atrim=start=' + seconds(startPts) + ':end=' + seconds(endPts) + ',asetpts=PTS-' + seconds(startPts) + '/TB,' +
        'aresample=24000:async=1:first_pts=0,atrim=duration=' + seconds(length),
        '-map_metadata', '-1', '-map_chapters', '-1', '-ac', '1', '-ar', '24000', '-c:a', 'pcm_s16le', path])
      const wav = await probe(path)
      const wavDuration = numeric(wav.format?.duration)
      if (Number.isFinite(wavDuration) && wavDuration > 0) {
        report.audio = { path: 'sound.wav', from_seconds: from, to_seconds: from + wavDuration,
          sample_rate: 24000, channels: 1, encoding: 'pcm_s16le' }
        notes.push('Audio: WAV 0s = source ' + seconds(from) + 's; interval ' + seconds(from) + 's..' + seconds(from + wavDuration) + 's, including silence for timestamp gaps.')
      } else {
        await rm(path, { force: true })
        report.notes.push('No audio samples decoded in the selected interval.')
      }
    } else if (sound) report.notes.push('The source has no audio stream; no WAV was produced.')

    if (frames && video) {
      const flat = layout === 'flat'
      const frameDir = flat ? stage : join(stage, 'frames')
      const frameName = (index: number) => flat ? 'frame-' + String(index).padStart(6, '0') + '.jpg' : String(index).padStart(4, '0') + '.jpg'
      await mkdir(frameDir, { recursive: true })
      let timeBase: string | undefined, factor = NaN, observed = 0
      const timestamps: Omit<Frame, 'path' | 'index'>[] = []
      const bin = '(t-' + seconds(startPts) + ')/' + seconds(step) + '+0.0000001'
      const previousBin = '(prev_selected_t-' + seconds(startPts) + ')/' + seconds(step) + '+0.0000001'
      const select = "select='gte(t," + seconds(startPts - 1e-9) + ')*lt(t,' + seconds(endPts - 1e-9) +
        ')*if(isnan(prev_selected_t),1,gt(floor(' + bin + '),floor(' + previousBin + ")))'",
        ratio = 'min(1,min(960/(iw*if(gt(sar,0),sar,1)),960/ih))',
        scale = "scale=w='max(2,trunc(iw*if(gt(sar,0),sar,1)*" + ratio + "/2)*2)':h='max(2,trunc(ih*" + ratio + "/2)*2)',setsar=1"
      await capture('ffmpeg', ['-hide_banner', '-v', 'info', '-nostdin', '-xerror', '-copyts',
        '-ss', seconds(from), '-t', seconds(length), '-protocol_whitelist', 'file,pipe', '-max_pixels', '40000000',
        '-threads', '1', '-i', source, '-map', '0:' + video.index, '-an', '-filter_threads', '1',
        '-vf', select + ',showinfo,' + scale, '-fps_mode', 'passthrough', '-frames:v', String(maxFrames),
        '-map_metadata', '-1', '-map_chapters', '-1', '-threads', '1', '-pix_fmt', 'yuvj420p', '-q:v', '3', '-start_number', '1', join(frameDir, flat ? 'frame-%06d.jpg' : '%04d.jpg')], line => {
        if (!line.includes('Parsed_showinfo_')) return
        const clock = line.match(/config in time_base:\s*(\d+)\/(\d+)/)
        if (clock) {
          if (timeBase && timeBase !== clock[1] + '/' + clock[2]) throw new Error('Decoded time base changed during inspection')
          timeBase = clock[1] + '/' + clock[2]; factor = Number(clock[1]) / Number(clock[2])
        }
        const match = line.match(/\bn:\s*(\d+)\s+pts:\s*(-?\d+)\s+pts_time:/)
        if (!match) return
        const pts = Number(match[2])
        if (Number(match[1]) !== observed++ || !timeBase || !Number.isSafeInteger(pts) || !(factor > 0))
          throw new Error('Unreliable decoded frame timestamps')
        const sourceTime = pts * factor, elapsed = sourceTime - origin
        if (!Number.isFinite(elapsed) || elapsed < from - 1e-7 || elapsed >= end + 1e-7 ||
            elapsed <= (timestamps.at(-1)?.time_seconds ?? -Infinity)) throw new Error('Unordered or out-of-interval decoded timestamps')
        if (timestamps.length < maxFrames) timestamps.push({ pts, time_base: timeBase,
          source_time_seconds: Number(seconds(sourceTime)), time_seconds: Number(seconds(elapsed)) })
      })
      const names = (await readdir(frameDir)).filter(name => !flat || name.startsWith('frame-')).sort()
      if (names.length > maxFrames || names.length !== timestamps.length || names.some((name, i) => name !== frameName(i + 1)))
        throw new Error('Decoded images do not match their timestamp records')
      report.frames = names.map((name, i) => ({ index: i + 1, path: (flat ? '' : 'frames/') + name, ...timestamps[i],
        ...(reference ? { estimated_reference_time_seconds: Number(seconds(reference.requested_from_seconds + timestamps[i].time_seconds)) } : {}) }))
      report.sampling.selected_frames = names.length
      if (!names.length) report.notes.push('No video frames decoded in the selected interval.')
      for (let offset = 0; sheets && offset < report.frames.length; offset += 48) {
        const batch = report.frames.slice(offset, offset + 48)
        const name = flat ? (report.sheets.length ? 'frames-' + (report.sheets.length + 1) : 'frames') + '.jpg'
          : 'frames' + String(report.sheets.length + 1).padStart(2, '0') + '.jpg'
        await contactSheet(batch.map(frame => ({ path: join(stage, frame.path),
          label: '#' + frame.index + ' ' + seconds(frame.time_seconds) + 's', stamp: '#' + frame.index + ' ' + seconds(frame.time_seconds) + 's' })), join(stage, name), { native: false })
        report.sheets.push({ path: name, first_frame: batch[0].index, last_frame: batch.at(-1)!.index })
        notes.push(name + ': ' + batch.length + ' frames, actual ' + (reference ? 'downloaded clip' : 'source') + ' times ' + seconds(batch[0].time_seconds) + 's..' + seconds(batch.at(-1)!.time_seconds) + 's; read left to right, top to bottom (up to 4 columns).')
      }
    } else if (frames) report.notes.push('The source has no moving-image stream; no frames were produced.')

    if (levels && audio) {
      const { measureAudio } = await import('./audio.ts')
      report.audio_levels = await measureAudio(source, from, end)
    } else if (levels) report.notes.push('The source has no audio stream; no audio levels were measured.')
    if (!report.frames.length && !report.audio && !report.audio_levels) throw new Error('No requested observations decoded in the selected interval')
    await writeFile(join(stage, 'INDEX.md'), indexText(report), { flag: 'wx' })
    const artifacts = [
      ...report.frames.map(frame => ({ path: frame.path, kind: 'frame' as const })),
      ...report.sheets.map(sheet => ({ path: sheet.path, kind: 'sheet' as const })),
      ...(report.audio ? [{ path: report.audio.path, kind: 'audio' as const }] : []),
      { path: 'INDEX.md', kind: 'index' as const }
    ]
    for (const item of artifacts) {
      const path = join(stage, item.path), file = await stat(path)
      if (!file.isFile() || !file.size) throw new Error('Missing or empty inspection artifact: ' + item.path)
      report.artifacts.push({ ...item, bytes: file.size, sha256: await hashFile(path) })
    }
    const after = await stat(source, { bigint: true })
    if (['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].some(key => before[key as keyof typeof before] !== after[key as keyof typeof after]))
      throw new Error('Source changed during inspection; no packet was published')
    await writeFile(join(stage, 'inspect.json'), json(report), { flag: 'wx' })
    await assertEmptyInspectionDestination(out)
    await rename(stage, out)
    return { directory: out, manifest: join(out, 'inspect.json'), index: join(out, 'INDEX.md'), report,
      audio: report.audio ? [join(out, report.audio.path)] : [],
      images: report.sheets.map(sheet => join(out, sheet.path)), notes }
  } finally { await rm(stage, { recursive: true, force: true }) }
}

export async function main(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    out: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' }, fps: { type: 'string' },
    'max-frames': { type: 'string' }, 'no-sound': { type: 'boolean' }, 'no-frames': { type: 'boolean' },
    levels: { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' }
  } })
  if (values.help) {
    console.log('vf inspect FILE --out NEW_OR_EMPTY_DIR [--from SEC] [--to SEC] [--fps N] [--max-frames 96] [--no-sound] [--no-frames] [--levels] [--json]\nProduces actual-timestamp previews, optional WAV/levels, INDEX.md and inspect.json. Sparse previews are not motion QA.')
    return 0
  }
  if (positionals.length !== 1 || !values.out) throw new Error('Usage: vf inspect FILE --out NEW_OR_EMPTY_DIR [--from SEC] [--to SEC] [--fps N] [--max-frames N] [--no-sound] [--no-frames] [--levels] [--json]')
  const result = await inspect(positionals[0], values.out, {
    from: values.from === undefined ? undefined : Number(values.from), to: values.to === undefined ? undefined : Number(values.to),
    fps: values.fps === undefined ? undefined : Number(values.fps), maxFrames: values['max-frames'] === undefined ? undefined : Number(values['max-frames']),
    sound: !values['no-sound'], frames: !values['no-frames'], levels: values.levels
  })
  if (values.json) console.log(json({ manifest: result.manifest, index: result.index, ...result.report }).trimEnd())
  else console.log([result.index, result.manifest, ...result.audio, ...result.images, ...result.notes].join('\n'))
  return 0
}

export const inspectMain = main
