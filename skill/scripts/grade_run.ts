import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, existsSync, lstatSync, openSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { resolveCore } from '../../ts/src/core.ts'
import { validGeometry } from '../../ts/src/plan.ts'
import { cli, finite, localPath, writeResult } from './runner.ts'

const skill = join(import.meta.dirname, '..')
const presetCheck = 'At least one deterministic native C++20 preset is registered with SHA-256'
const geometryCheck = 'Video geometry matches requested output'
const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'))

function fileDigest(file: string) {
  const fd = openSync(file, 'r')
  try {
    const hash = createHash('sha256'), block = Buffer.allocUnsafe(64 * 1024)
    for (let n; (n = readSync(fd, block, 0, block.length, null)) > 0;) hash.update(block.subarray(0, n))
    return hash.digest('hex')
  } finally { closeSync(fd) }
}

function first(root: string, ...names: string[]) {
  for (const name of names) {
    const file = join(root, name)
    if (existsSync(file) && realpathSync(file) === file && statSync(file).isFile()) return file
  }
}

function probe(video?: string) {
  if (!video) return {}
  const res = spawnSync('ffprobe', ['-v', 'error', '-protocol_whitelist', 'file,pipe', '-show_entries',
    'format=duration:stream=codec_type,width,height,r_frame_rate,avg_frame_rate:stream_disposition=attached_pic',
    '-of', 'json', video], { encoding: 'utf8', timeout: 15000 })
  if (res.error) throw res.error
  if (res.status !== 0) return {}
  const data = JSON.parse(res.stdout)
  const streams = data.streams ?? []
  const visual = streams.find((s: any) => s.codec_type === 'video' && !s.disposition?.attached_pic)
  let fps = 0
  for (const value of [visual?.avg_frame_rate, visual?.r_frame_rate]) {
    if (!value) continue
    const [n, d = 1] = value.split('/').map(Number)
    if (n > 0 && d > 0 && Number.isFinite(n / d)) {
      fps = n / d
      break
    }
  }
  const duration = Number(data.format?.duration)
  return { duration_sec: Number.isFinite(duration) ? duration : 0,
    has_video: Boolean(visual), has_audio: streams.some((s: any) => s.codec_type === 'audio'),
    width: visual?.width ?? 0, height: visual?.height ?? 0, fps }
}

function qa(root: string, video?: string, project?: string): { report: any, sheet?: string } {
  if (!video) return { report: {} }
  const inputs = { video_sha256: fileDigest(video), project_sha256: project ? fileDigest(project) : null }
  const matches = (report: any) => report.inputs?.video_sha256 === inputs.video_sha256 &&
    report.inputs?.project_sha256 === inputs.project_sha256
  const boundSheet = (report: any, folder: string) => {
    const sheet = first(folder, 'cutsheet.jpg')
    return sheet && report.artifacts?.cutsheet_sha256 === fileDigest(sheet) ? sheet : undefined
  }
  for (const name of ['out/qa/qa_report.json', 'qa/qa_report.json', 'qa_report.json', 'outputs/qa/qa_report.json']) {
    const file = first(root, name)
    if (file) {
      const report = read(file)
      if (matches(report)) return { report, sheet: boundSheet(report, dirname(file)) }
    }
  }
  const core = resolveCore()
  const dest = join(root, 'out', 'qa')
  for (const path of [join(root, 'out'), dest, join(dest, 'qa_report.json'), join(dest, 'cutsheet.jpg')]) {
    if (existsSync(path) && realpathSync(path) !== path) throw new Error('Unexpected QA output symlink')
  }
  if (!core) return { report: { status: 'ERROR', reason: 'No QA report bound to these source bytes; vf-core unavailable' } }
  const result = spawnSync(core, ['qa', '--video', video, ...(project ? ['--project', project] : []), '--out', dest],
    { stdio: ['ignore', 'ignore', 'inherit'], shell: false })
  const file = first(dest, 'qa_report.json')
  if ((result.status === 0 || result.status === 2) && file) {
    const report = read(file)
    if (!matches(report)) return { report: { status: 'ERROR', reason: 'QA report is not bound to the current source bytes' } }
    if (result.status === 2 && report.status === 'PASS') report.status = 'DEFECT'
    return { report, sheet: boundSheet(report, dest) }
  }
  return { report: { status: 'ERROR' } }
}

function validSheet(sheet?: string) {
  if (!sheet) return false
  try {
    const bytes = readFileSync(sheet)
    if (bytes.length < 4 || bytes.readUInt16BE() !== 0xffd8 || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) return false
    execFileSync('ffmpeg', ['-v', 'error', '-nostdin', '-xerror', '-protocol_whitelist', 'file,pipe',
      '-f', 'mjpeg', '-i', sheet, '-frames:v', '1', '-f', 'null', '-'], { stdio: 'ignore', timeout: 15000 })
    return true
  } catch {
    return false
  }
}

function verifiedPreset(root: string): [boolean, string] {
  const object = (value: any) => value !== null && typeof value === 'object' && !Array.isArray(value)
  const digest = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
  const bundled = new Set<string>()
  const index = join(skill, '..', 'presets', 'cpp', 'index.json')
  if (existsSync(index)) for (const entry of Object.values<any>(read(index).presets)) bundled.add(entry.sha256)
  for (const dir of ['presets', 'out/presets', 'outputs/presets', 'presets/cpp']) {
    const store = join(root, dir)
    const index = first(store, 'index.json')
    if (!index) continue
    let registry
    try { registry = read(index) } catch { continue }
    if (!object(registry) || registry.schema !== 'vf-presets@1' || registry.runtime !== 'cpp20' ||
      !object(registry.presets)) continue
    const entries = registry.presets
    for (const [name, entry] of Object.entries<any>(entries)) {
      const sha = entry?.sha256
      if (!/^[A-Za-z0-9_-]{1,96}$/.test(name) || !object(entry) || entry.name !== name ||
        !digest(sha) || bundled.has(sha)) continue
      const folder = join(store, name)
      const source = first(folder, 'part.cpp')
      const metadata = first(folder, 'meta.json')
      if (!source || !metadata) continue
      try {
        const meta = read(metadata)
        if (!object(meta) || meta.name !== name || meta.runtime !== 'cpp20' || meta.sha256 !== sha ||
          meta.deterministic !== true || meta.probe_count !== 2 || meta.pixel_format !== 'BGRA-premultiplied' ||
          !object(meta.test_props) || !Array.isArray(meta.frame_hashes) || meta.frame_hashes.length !== 3 ||
          !meta.frame_hashes.every(digest) || !digest(meta.binary_sha256)) continue
        const sourceSize = statSync(source).size
        if (sourceSize < 1 || sourceSize > 16 * 1024 * 1024 || fileDigest(source) !== sha) continue
        // Portable registries may omit the platform binary. When present,
        // match the native loader's digest check without loading its code.
        const library = process.platform === 'darwin' ? 'part.dylib' : 'part.so'
        const binaryInfo = lstatSync(join(folder, library), { throwIfNoEntry: false })
        if (binaryInfo) {
          const binary = first(folder, library)
          if (!binary || !binaryInfo.isFile() || !binaryInfo.size || fileDigest(binary) !== meta.binary_sha256) continue
        }
        return [true, name + ': native receipt fields and source SHA-256 match (' + sha +
          '); receipt records 2 probes and 3 sampled frame hashes; ' +
          (binaryInfo ? 'local binary SHA-256 matches' : 'binary digest recorded, platform binary absent') +
          '; grader did not execute preset code']
      } catch {}
    }
  }
  return [false, 'No complete native registration receipt with matching source and binary evidence in the run registry']
}

type Geometry = { width: number, height: number, fps: number }
type GeometrySource = 'override' | 'eval' | 'project' | 'default'
type Spec = {
  id?: number, name?: string, require_custom_preset?: boolean, expectations?: string[],
  output_geometry?: Geometry, review_criteria?: string[]
}
type GradeOptions = { spec?: Spec, width?: number, height?: number, fps?: number, maxShimmer?: number, timingPath?: string }
const defaultGeometry: Geometry = { width: 1280, height: 720, fps: 30 }

function expectedGeometry(options: GradeOptions, project?: string) {
  const declared = options.spec?.output_geometry
  const valid = (value: any): value is Geometry => value &&
    ['width', 'height', 'fps'].every(key => typeof value[key] === 'number' && Number.isFinite(value[key])) &&
    validGeometry(value.width, value.height, value.fps)
  if (declared !== undefined && !valid(declared)) throw new Error('Invalid eval output_geometry')
  const data = options.spec === undefined && project ? read(project) : {}
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Project must be an object')
  const fromProject = { width: data.width, height: data.height,
    fps: data.fps ?? (data.bg_mode === 'paper' ? 60 : undefined) }
  const target = { ...defaultGeometry }
  const source = {} as Record<keyof Geometry, GeometrySource>
  for (const key of ['width', 'height', 'fps'] as const) {
    if (options[key] !== undefined) { target[key] = options[key]; source[key] = 'override' }
    else if (declared) { target[key] = declared[key]; source[key] = 'eval' }
    else if (fromProject[key] !== undefined) { target[key] = fromProject[key]; source[key] = 'project' }
    else source[key] = 'default'
  }
  if (!valid(target)) throw new Error('Expected even dimensions 16..16384 at 0 < fps <= 240 within the native pixel limit')
  return { ...target, source }
}

export function gradeRun(runDir: string, options: GradeOptions = {}) {
  const { spec = {}, maxShimmer = 3.5, timingPath } = options
  const root = realpathSync(localPath(runDir))
  if (!statSync(root).isDirectory()) throw new Error('Run must be a directory')
  const video = first(root, 'out/final.mp4', 'final.mp4', 'outputs/final.mp4')
  const project = first(root, 'project.json', 'outputs/project.json')
  const target = expectedGeometry(options, project)
  const { width, height, fps } = target
  const criteria = spec.review_criteria ?? []
  if (!Array.isArray(criteria) || criteria.some(text => typeof text !== 'string' || !text.trim()))
    throw new Error('Expected nonempty strings in review_criteria')
  const telemetry = first(root, 'out/telemetry.json', 'telemetry.json', 'outputs/telemetry.json')
  const timing = timingPath ? localPath(timingPath) : first(root, 'timing.json', 'outputs/timing.json')
  const metrics = telemetry ? read(telemetry) : {}
  const usage = timing ? read(timing) : {}
  const info = probe(video)
  const { report, sheet } = qa(root, video, project)
  const declaration = project ? read(project) : {}
  const audioRequired = report.expectations?.audio_required === true || ['voice_wav', 'bgm', 'sfx'].some(key => {
    const value = declaration[key]
    return value !== undefined && value !== null && value !== '' &&
      (typeof value !== 'object' || Object.keys(value).length > 0)
  })
  const checks = new Map<string, { text: string, passed: boolean, evidence: string }>()
  function check(text: string, passed: boolean, evidence: string) {
    checks.set(text, { text, passed: Boolean(passed), evidence })
  }
  const duration = info.duration_sec ?? 0
  const videoCheck = 'Output MP4 exists with valid video stream'
  const audioCheck = 'Output MP4 exists with valid video and audio streams'
  check(videoCheck, info.has_video && duration > 0,
    'video=' + (info.has_video ? 'True' : 'False') + ', duration=' + duration.toFixed(3) + 's')
  check(audioCheck,
    info.has_video && info.has_audio && duration > 0,
    'video=' + (info.has_video ? 'True' : 'False') + ', audio=' + (info.has_audio ? 'True' : 'False') +
      ', duration=' + duration.toFixed(3) + 's')
  check(geometryCheck,
    info.width === width && info.height === height && Math.abs((info.fps ?? 0) - fps) <= 0.001,
    'expected ' + width + 'x' + height + ' @ ' + fps + 'fps; got ' +
      (info.width ?? 0) + 'x' + (info.height ?? 0) + ' @ ' + (info.fps ?? 0) + 'fps')
  const defects = report.defects ?? null
  const exitOk = !Object.hasOwn(report, 'exit_code') || report.exit_code === 0
  check('vf qa passes with zero defects', report.status === 'PASS' && exitOk && Array.isArray(defects) && defects.length === 0,
    'status=' + (report.status ?? 'MISSING') + ', defects=' + JSON.stringify(defects) +
      (exitOk ? '' : ', exit_code=' + report.exit_code) + (report.reason ? ', ' + report.reason : ''))
  const shimmer = Number.isFinite(report.max_shimmer_pct) && report.max_shimmer_pct >= 0 ? report.max_shimmer_pct : null
  check('Frame-to-frame shimmer stays below ' + maxShimmer + '%', shimmer !== null && shimmer < maxShimmer,
    shimmer === null ? 'Missing or invalid max_shimmer_pct' : 'max_shimmer_pct=' + shimmer.toFixed(3) + '%')
  if (spec.require_custom_preset || spec.expectations?.includes(presetCheck)) check(presetCheck, ...verifiedPreset(root))
  const valid = validSheet(sheet)
  check('Visual cut sheet (cutsheet.jpg) was generated for inspection', valid,
    valid ? 'cutsheet.jpg matches the QA artifact hash and decoded successfully' : 'Missing, stale or invalid cutsheet.jpg')
  const defaults = [audioRequired ? audioCheck : videoCheck, geometryCheck,
    'vf qa passes with zero defects', 'Visual cut sheet (cutsheet.jpg) was generated for inspection']
  if (options.maxShimmer !== undefined) defaults.push('Frame-to-frame shimmer stays below ' + maxShimmer + '%')
  const requested = [...(spec.expectations ?? defaults)]
  if (spec.require_custom_preset && !requested.includes(presetCheck)) requested.push(presetCheck)
  if (!requested.length || new Set(requested).size !== requested.length)
    throw new Error('Empty, duplicate or unsupported eval expectations')
  let geometryExpectations = 0
  const expectations = requested.map(text => {
    if (checks.has(text)) {
      if (text === geometryCheck) geometryExpectations++
      return checks.get(text)!
    }
    // Older evals embedded their fixed format in the expectation label. Keep
    // that label unless an explicit override selects a different target.
    const match = /^Video geometry matches (\d+)x(\d+) at (\d+(?:\.\d+)?)fps(?: default)?$/.exec(text)
    if (!match) throw new Error('Unsupported eval expectation: ' + text)
    const values = match.slice(1).map(Number)
    const declared = spec.output_geometry ?? defaultGeometry
    if (values[0] !== declared.width || values[1] !== declared.height || values[2] !== declared.fps)
      throw new Error('Geometry expectation differs from eval output_geometry; declare the target explicitly')
    geometryExpectations++
    const unchanged = values[0] === width && values[1] === height && values[2] === fps
    return { ...checks.get(geometryCheck)!, text: unchanged ? text :
      'Video geometry matches ' + width + 'x' + height + ' at ' + fps + 'fps' }
  })
  if (geometryExpectations > 1) throw new Error('Duplicate geometry expectations')
  const passed = expectations.filter(item => item.passed).length
  const total = expectations.length
  const grading = {
    grading_scope: 'technical', expected_geometry: target,
    creative_review: { status: 'pending', criteria },
    eval_id: spec.id ?? null, eval_name: spec.name ?? basename(root), expectations,
    summary: { passed, failed: total - passed, total, pass_rate: Number((passed / total).toFixed(4)) },
    timing: { total_duration_seconds: usage.total_duration_seconds ?? null, render_seconds: metrics.render_sec ?? null },
    execution_metrics: { total_tokens: usage.total_tokens ?? null, total_tool_calls: usage.total_tool_calls ?? null,
      model: usage.model ?? null, effort: usage.effort ?? null, errors_encountered: Array.isArray(defects) ? defects.length : 1 },
    video_metrics: { ...info, effective_fps: metrics.effective_fps ?? null, max_shimmer_pct: shimmer, defects,
      review_findings: report.review_findings ?? [], qa_status_scope: report.status_scope ?? null,
      qa_expectations: report.expectations ?? null }
  }
  writeResult(join(root, 'grading.json'), grading)
  return grading
}

if (import.meta.main) await cli(() => {
  const { values: args } = parseArgs({ options: {
    help: { type: 'boolean', short: 'h' }, 'run-dir': { type: 'string' }, evals: { type: 'string' },
    'eval-id': { type: 'string' }, timing: { type: 'string' }, width: { type: 'string' },
    height: { type: 'string' }, fps: { type: 'string' }
  } })
  if (args.help) {
    console.log('grade_run.ts --run-dir DIR [--eval-id N] [--evals FILE] [--timing FILE] [--width W] [--height H] [--fps N]\nGeometry: explicit options > eval target > project (without an eval) > 1280x720 at 30fps. Generic grading requires declared audio and technical evidence; eval expectations can require audio/shimmer thresholds. Creative review remains pending.')
    return
  }
  if (!args['run-dir']) throw new Error('--run-dir is required')
  let spec
  if (args['eval-id'] !== undefined) {
    const id = Number(args['eval-id'])
    const data = read(args.evals ? localPath(args.evals) : join(skill, 'evals', 'evals.json'))
    spec = data.evals.find((s: Spec) => s.id === id)
    if (!Number.isInteger(id) || !spec) throw new Error('Unknown eval ID: ' + args['eval-id'])
  } else if (args.evals) throw new Error('--evals requires --eval-id')
  const result = gradeRun(args['run-dir'], { spec,
    width: args.width === undefined ? undefined : finite(args.width, 'width'),
    height: args.height === undefined ? undefined : finite(args.height, 'height'),
    fps: args.fps === undefined ? undefined : finite(args.fps, 'fps'), timingPath: args.timing })
  console.log(JSON.stringify(result.summary))
  process.exitCode = result.summary.failed ? 2 : 0
})
