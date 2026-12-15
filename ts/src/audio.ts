import { spawn } from 'node:child_process'
import { lstatSync } from 'node:fs'
import { localPath } from './plan.ts'

export type AudioLevels = {
  integrated_lufs: number | null
  true_peak_dbfs: number | null
  loudness_range_lu: number | null
  points: { source_seconds: number, momentary_lufs: number | null }[]
  method: string
  notes: string[]
}

const numberPattern = '([+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:e[+-]?\\d+)?|[+-]?inf|nan)'
const momentary = new RegExp('^lavfi\\.r128\\.M=' + numberPattern + '$', 'i')
const frameTime = new RegExp('^frame:\\d+\\s+pts:\\S+\\s+pts_time:' + numberPattern + '(?:\\s|$)', 'i')
const summaryI = new RegExp('^I:\\s*' + numberPattern + '\\s+LUFS$', 'i')
const summaryLra = new RegExp('^LRA:\\s*' + numberPattern + '\\s+LU$', 'i')
const summaryPeak = new RegExp('^Peak:\\s*' + numberPattern + '\\s+dBFS$', 'i')
const summaryThreshold = new RegExp('^Threshold:\\s*' + numberPattern + '\\s+LUFS$', 'i')

function meterNumber(value: string): number | null {
  if (value.toLowerCase() === '-inf') return null
  const number = Number(value)
  if (!Number.isFinite(number)) throw new Error('Invalid non-finite audio measurement')
  return number
}

// FFmpeg metadata and diagnostics are consumed line by line. Neither a whole log
// nor every measurement is retained, including when a decoder emits no newline.
function lines(accept: (line: string) => void) {
  let pending = ''
  return {
    push(chunk: Buffer) {
      const text = pending + chunk.toString('utf8')
      let start = 0
      for (;;) {
        const end = text.indexOf('\n', start)
        if (end < 0) break
        if (end - start > 8192) throw new Error('Audio measurement log line exceeds limit')
        accept(text.slice(start, end).replace(/\r$/, ''))
        start = end + 1
      }
      pending = text.slice(start)
      if (pending.length > 8192) throw new Error('Audio measurement log line exceeds limit')
    },
    finish() {
      if (pending) accept(pending.replace(/\r$/, ''))
      pending = ''
    }
  }
}

/** Measure the first audio stream in source-elapsed [from, to), without remixing.
 * Points mark the right edge of FFmpeg's 100 ms report block (a 400 ms M window).
 * At most maxPoints interval buckets are kept; the last report in each is used.
 * A missing stream, empty range, decoder error, or incomplete report throws.
 */
export async function measureAudio(source: string, from: number, to: number, maxPoints = 240): Promise<AudioLevels> {
  if (!Number.isFinite(from) || !Number.isFinite(to) || from < 0 || to <= from || to > Number.MAX_SAFE_INTEGER)
    throw new Error('Audio measurement needs finite 0 <= from < to in seconds')
  if (!Number.isSafeInteger(maxPoints) || maxPoints < 1 || maxPoints > 10000)
    throw new Error('Audio measurement maxPoints must be an integer in 1..10000')
  const seconds = (value: number) => value.toFixed(6)
  const duration = to - from
  if (Number(seconds(duration)) <= 0) throw new Error('Audio interval is shorter than one microsecond')
  if (typeof source !== 'string' || !source.trim() || source.includes('\0')) throw new Error('Expected a local audio source')
  const file = localPath(source)
  if (!lstatSync(file).isFile()) throw new Error('Audio source must be a regular local file')

  const points: AudioLevels['points'] = []
  let bucket = -1, pendingTime: number | undefined, lastTime = -Infinity, reports = 0
  let samplesDuration = 0, firstSample = Infinity, lastSample = -Infinity, decodedFrames = 0
  let summary = false, section = '', integrated: number | null | undefined
  let lra: number | null | undefined, peak: number | null | undefined
  let integratedThreshold: number | null | undefined, lraThreshold: number | null | undefined
  let diagnostics = ''

  const metadata = lines(line => {
    const frame = frameTime.exec(line)
    if (frame) {
      pendingTime = meterNumber(frame[1]) ?? undefined
      if (pendingTime === undefined || pendingTime < -1e-6 || pendingTime <= lastTime)
        throw new Error('Invalid or non-increasing audio measurement timestamp')
      lastTime = pendingTime
      return
    }
    const value = momentary.exec(line)
    if (!value) {
      if (line.trim()) throw new Error('Unexpected audio measurement metadata')
      return
    }
    if (pendingTime === undefined) throw new Error('Audio measurement has no timestamp')
    // ametadata labels the start of the 100 ms frame; its M value includes
    // that frame, so report its end rather than placing the value 100 ms early.
    const end = pendingTime + .1
    if (end > duration + 1e-4) throw new Error('Audio measurement exceeded the requested interval')
    const point = { source_seconds: Number((from + end).toFixed(6)), momentary_lufs: meterNumber(value[1]) }
    const next = Math.min(maxPoints - 1, Math.max(0, Math.floor((end - 1e-8) / (duration / maxPoints))))
    if (next === bucket) points[points.length - 1] = point
    else { points.push(point); bucket = next }
    if (points.length > maxPoints) throw new Error('Audio measurement point limit exceeded')
    pendingTime = undefined
    reports++
  })

  const stderr = lines(line => {
    diagnostics = (diagnostics + line + '\n').slice(-1800)
    if (line.includes('ashowinfo') && /\bnb_samples:/.test(line)) {
      const time = /\bpts_time:([^\s]+)/.exec(line)
      const rate = /\brate:(\d+)/.exec(line)
      const samples = /\bnb_samples:(\d+)/.exec(line)
      const channels = /\bchannels:(\d+)/.exec(line)
      const t = time ? Number(time[1]) : NaN, hz = Number(rate?.[1]), n = Number(samples?.[1])
      if (!Number.isFinite(t) || t < -1e-6 || !(hz > 0 && n > 0 && Number(channels?.[1]) > 0))
        throw new Error('Invalid decoded audio frame metadata')
      firstSample = Math.min(firstSample, t)
      lastSample = Math.max(lastSample, t + n / hz)
      samplesDuration += n / hz
      decodedFrames++
      return
    }
    const text = line.trim()
    if (/\bSummary:$/.test(text)) {
      summary = true
      section = ''
      integrated = lra = peak = integratedThreshold = lraThreshold = undefined
    } else if (summary) {
      if (text === 'Integrated loudness:') section = 'integrated'
      else if (text === 'Loudness range:') section = 'range'
      else if (text === 'True peak:') section = 'peak'
      else {
        const i = summaryI.exec(text), range = summaryLra.exec(text), p = summaryPeak.exec(text)
        const threshold = summaryThreshold.exec(text)
        if (i && section === 'integrated') integrated = meterNumber(i[1])
        else if (range && section === 'range') lra = meterNumber(range[1])
        else if (p && section === 'peak') peak = meterNumber(p[1])
        else if (threshold && section === 'integrated') integratedThreshold = meterNumber(threshold[1])
        else if (threshold && section === 'range') lraThreshold = meterNumber(threshold[1])
      }
    }
  })

  // Input seeking uses elapsed time relative to the container start, as inspect
  // does. Do not reset PTS: an audio stream can begin later than the video stream.
  // atrim precedes the meter, so decoder read-ahead cannot affect its statistics.
  const filter = 'atrim=start=0:end=' + seconds(duration) +
    ",ebur128=metadata=1:peak=true,ametadata=mode=print:key=lavfi.r128.M:file='pipe\\:1':direct=1,ashowinfo"
  await new Promise<void>((resolve, reject) => {
    const child = spawn('ffmpeg', ['-nostdin', '-hide_banner', '-nostats', '-v', 'info', '-xerror',
      '-protocol_whitelist', 'file,pipe', '-ss', seconds(from), '-t', seconds(duration), '-i', file,
      '-map', '0:a:0', '-vn', '-sn', '-dn', '-af', filter, '-f', 'null', '-'],
    { shell: false, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, LC_ALL: 'C' } })
    let failure: Error | undefined
    const stop = (error: unknown) => {
      failure ??= error instanceof Error ? error : new Error(String(error))
      child.kill('SIGKILL')
    }
    const timer = setTimeout(() => stop(new Error('Audio measurement timed out')), 600000)
    const consume = (reader: ReturnType<typeof lines>, chunk: Buffer) => {
      if (failure) return
      try { reader.push(chunk) } catch (error) { stop(error) }
    }
    child.stdout.on('data', chunk => consume(metadata, chunk))
    child.stderr.on('data', chunk => consume(stderr, chunk))
    child.stdout.on('error', stop)
    child.stderr.on('error', stop)
    child.on('error', error => { failure ??= new Error('Could not start FFmpeg for audio measurement: ' + error.message) })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      try {
        if (failure) throw failure
        if (code !== 0 || signal) throw new Error('Audio measurement failed (' + (signal ?? code) + '): ' + diagnostics.trim())
        metadata.finish()
        stderr.finish()
        resolve()
      } catch (error) { reject(error) }
    })
  })

  if (!decodedFrames || samplesDuration <= 0) throw new Error('No audio samples in the requested interval')
  if (!summary || integrated === undefined || lra === undefined || peak === undefined ||
      integratedThreshold === undefined || lraThreshold === undefined || (samplesDuration >= .1 - 1e-6 && !reports))
    throw new Error('Incomplete FFmpeg audio measurement report')

  const notes = [
    'Measured the first audio stream with its original channels; no downmix, gain adjustment, or normalization.',
    'Points mark 100 ms block ends in source-elapsed seconds; momentary loudness uses a 400 ms window.'
  ]
  if (reports > points.length) notes.push('Kept the last report in each of at most ' + maxPoints + ' time buckets; brief peaks can fall between points. True peak covers all decoded samples.')
  const silent = peak === null
  const noIntegrated = samplesDuration < .4 - 1e-6 || silent ||
    (integrated === -70 && integratedThreshold === 0)
  if (noIntegrated) {
    integrated = null
    notes.push(samplesDuration < .4 - 1e-6
      ? 'Fewer than 400 ms of audio: integrated and momentary loudness are unavailable.'
      : 'No blocks qualified for gated integrated loudness; the meter initial value is reported as null.')
  }
  if (samplesDuration < 3 - 1e-6 || integrated === null || (lra === 0 && lraThreshold === 0)) {
    lra = null
    notes.push('Loudness range is unavailable without qualifying 3 s short-term windows.')
  }
  if (silent) notes.push('True peak is -inf for zero-valued audio and is represented as null.')
  for (const point of points) {
    if (silent || point.source_seconds - from - firstSample < .4 - 1e-5 ||
        (point.momentary_lufs !== null && point.momentary_lufs <= -120.691)) point.momentary_lufs = null
  }
  if (points.some(point => point.momentary_lufs === null))
    notes.push('Warm-up, silence, and values at or below the meter floor are null; null is not zero LUFS.')
  if (firstSample > .01) notes.push('Audio starts ' + firstSample.toFixed(6) + ' s after the requested interval begins; timestamps retain that offset.')
  if (lastSample < duration - .01) notes.push('Audio ends before the requested interval ends; measurements cover available samples only.')
  return { integrated_lufs: integrated, true_peak_dbfs: peak, loudness_range_lu: lra, points,
    method: 'FFmpeg ebur128 with true-peak metering; summary values rounded by FFmpeg to 0.1 dB/LU.', notes }
}
