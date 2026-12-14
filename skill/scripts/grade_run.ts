import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { resolveCore } from '../../ts/src/core.ts'
import { cli, finite, localPath, writeResult } from './runner.ts'

const skill = join(import.meta.dirname, '..')
const presetCheck = 'At least one deterministic native C++20 preset is registered with SHA-256'
const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'))
const modified = (file: string) => statSync(file, { bigint: true }).mtimeNs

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
  const newest = project && modified(project) > modified(video) ? modified(project) : modified(video)
  for (const name of ['out/qa/qa_report.json', 'qa/qa_report.json', 'qa_report.json', 'outputs/qa/qa_report.json']) {
    const file = first(root, name)
    if (file && modified(file) >= newest) return { report: read(file), sheet: first(dirname(file), 'cutsheet.jpg') }
  }
  if (!project) return { report: {} }
  const core = resolveCore()
  const dest = join(root, 'out', 'qa')
  for (const path of [join(root, 'out'), dest, join(dest, 'qa_report.json'), join(dest, 'cutsheet.jpg')]) {
    if (existsSync(path) && realpathSync(path) !== path) throw new Error('Unexpected QA output symlink')
  }
  if (!core) return { report: { status: 'ERROR', reason: 'vf-core unavailable' } }
  const result = spawnSync(core, ['qa', '--video', video, '--project', project, '--out', dest],
    { stdio: ['ignore', 'ignore', 'inherit'], shell: false })
  const file = first(dest, 'qa_report.json')
  if ((result.status === 0 || result.status === 2) && file && modified(file) >= newest) {
    const report = read(file)
    if (result.status === 2 && report.status === 'PASS') report.status = 'DEFECT'
    return { report, sheet: first(dest, 'cutsheet.jpg') }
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
  const bundled = new Set<string>()
  for (const dir of ['presets', 'presets/cpp']) {
    const index = join(skill, '..', dir, 'index.json')
    if (existsSync(index)) for (const entry of Object.values<any>(read(index).presets)) bundled.add(entry.sha256)
  }
  for (const dir of ['presets', 'out/presets', 'outputs/presets', 'presets/cpp']) {
    const store = join(root, dir)
    const index = first(store, 'index.json')
    if (!index) continue
    let entries
    try { entries = read(index).presets } catch { continue }
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) continue
    for (const [name, entry] of Object.entries<any>(entries)) {
      const sha = entry?.sha256
      if (!/^[\p{L}\p{N}_-]{1,96}$/u.test(name) || typeof sha !== 'string' ||
        !/^[0-9a-f]{64}$/.test(sha) || bundled.has(sha)) continue
      const folder = join(store, name)
      const source = first(folder, 'part.cpp', 'part.py')
      const metadata = first(folder, 'meta.json')
      if (!source || !metadata) continue
      try {
        const meta = read(metadata)
        if (meta.deterministic === true && meta.sha256 === sha && createHash('sha256').update(readFileSync(source)).digest('hex') === sha)
          return [true, name + ' verified, sha256=' + sha]
      } catch {}
    }
  }
  return [false, 'No SHA-256 verified deterministic custom preset in the run registry']
}

type Spec = { id?: number, name?: string, require_custom_preset?: boolean, expectations?: string[] }
type GradeOptions = { spec?: Spec, width?: number, height?: number, fps?: number, maxShimmer?: number, timingPath?: string }

export function gradeRun(runDir: string, options: GradeOptions = {}) {
  const { spec = {}, width = 1280, height = 720, fps = 30, maxShimmer = 3.5, timingPath } = options
  const root = realpathSync(localPath(runDir))
  if (!statSync(root).isDirectory()) throw new Error('Run must be a directory')
  const video = first(root, 'out/final.mp4', 'final.mp4', 'outputs/final.mp4')
  const project = first(root, 'project.json', 'outputs/project.json')
  const telemetry = first(root, 'out/telemetry.json', 'telemetry.json', 'outputs/telemetry.json')
  const timing = timingPath ? localPath(timingPath) : first(root, 'timing.json', 'outputs/timing.json')
  const metrics = telemetry ? read(telemetry) : {}
  const usage = timing ? read(timing) : {}
  const info = probe(video)
  const { report, sheet } = qa(root, video, project)
  const checks = new Map<string, { text: string, passed: boolean, evidence: string }>()
  function check(text: string, passed: boolean, evidence: string) {
    checks.set(text, { text, passed: Boolean(passed), evidence })
  }
  const duration = info.duration_sec ?? 0
  check('Output MP4 exists with valid video and audio streams',
    info.has_video && info.has_audio && duration > 0,
    'video=' + (info.has_video ? 'True' : 'False') + ', audio=' + (info.has_audio ? 'True' : 'False') +
      ', duration=' + duration.toFixed(3) + 's')
  check('Video geometry matches ' + width + 'x' + height + ' at ' + fps + 'fps default',
    info.width === width && info.height === height && Math.abs((info.fps ?? 0) - fps) <= 0.001,
    'got ' + (info.width ?? 0) + 'x' + (info.height ?? 0) + ' @ ' + (info.fps ?? 0) + 'fps')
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
    valid ? 'cutsheet.jpg decoded successfully' : 'Missing or invalid cutsheet.jpg')
  const requested = [...(spec.expectations ?? checks.keys())]
  if (spec.require_custom_preset && !requested.includes(presetCheck)) requested.push(presetCheck)
  if (!requested.length || new Set(requested).size !== requested.length || requested.some(text => !checks.has(text)))
    throw new Error('Empty, duplicate or unsupported eval expectations')
  const expectations = requested.map(text => checks.get(text)!)
  const passed = expectations.filter(item => item.passed).length
  const total = expectations.length
  const grading = {
    eval_id: spec.id ?? null, eval_name: spec.name ?? basename(root), expectations,
    summary: { passed, failed: total - passed, total, pass_rate: Number((passed / total).toFixed(4)) },
    timing: { total_duration_seconds: usage.total_duration_seconds ?? null, render_seconds: metrics.render_sec ?? null },
    execution_metrics: { total_tokens: usage.total_tokens ?? null, total_tool_calls: usage.total_tool_calls ?? null,
      model: usage.model ?? null, effort: usage.effort ?? null, errors_encountered: Array.isArray(defects) ? defects.length : 1 },
    video_metrics: { ...info, effective_fps: metrics.effective_fps ?? null, max_shimmer_pct: shimmer, defects }
  }
  writeResult(join(root, 'grading.json'), grading)
  return grading
}

if (import.meta.main) await cli(() => {
  const { values: args } = parseArgs({ options: {
    help: { type: 'boolean', short: 'h' }, 'run-dir': { type: 'string' }, evals: { type: 'string' },
    'eval-id': { type: 'string' }, timing: { type: 'string' }, width: { type: 'string', default: '1280' },
    height: { type: 'string', default: '720' }, fps: { type: 'string', default: '30' }
  } })
  if (args.help) {
    console.log('grade_run.ts --run-dir DIR [--eval-id N] [--evals FILE] [--timing FILE] [--width W] [--height H] [--fps N]')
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
  const result = gradeRun(args['run-dir'], { spec, width: finite(args.width, 'width'), height: finite(args.height, 'height'),
    fps: finite(args.fps, 'fps'), timingPath: args.timing })
  console.log(JSON.stringify(result.summary))
  process.exitCode = result.summary.failed ? 2 : 0
})
