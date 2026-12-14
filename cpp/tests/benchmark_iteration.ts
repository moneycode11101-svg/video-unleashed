// Paired native-revision checks. Fixtures are generated locally; no external media or packages.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { accessSync, constants, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { arch, cpus, platform, release } from 'node:os'
import { basename, delimiter, dirname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { parseArgs } from 'node:util'

type ObjectValue = Record<string, unknown>
type Stats = { per_stage_sec: Record<string, number>, peak_rss_mb: number, verified_video_packets: number }
type Trial = { workload: string, engine: string, repetition: number, warmup: boolean, wall_sec: number, stats: Stats }
type FrameReport = { frames: { frame: number, file: string, rgb_sha256: string }[] }

function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message)
}

function hash(path: string) { return createHash('sha256').update(readFileSync(path)).digest('hex') }
function median(values: number[]) {
  check(values.length && values.every(Number.isFinite), 'Missing or nonfinite measurement')
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

const { values } = parseArgs({ options: {
  before: { type: 'string' }, after: { type: 'string' }, out: { type: 'string' },
  runs: { type: 'string', default: '6' }, help: { type: 'boolean' }
} })
if (values.help) {
  console.log('node cpp/tests/benchmark_iteration.ts --before OLD_VF_CORE --after NEW_VF_CORE --out NEW_DIR [--runs 6]')
  process.exit(0)
}
check(values.before && values.after && values.out, 'Specify --before, --after and a new --out directory')
const runs = Number(values.runs)
check(Number.isSafeInteger(runs) && runs >= 1 && runs <= 25, 'Expected 1..25 runs')
const engines = { before: realpathSync(values.before), after: realpathSync(values.after) }
for (const binary of Object.values(engines)) accessSync(binary, constants.X_OK)
const out = resolve(values.out)
check(!existsSync(out), 'Output directory must be new')
mkdirSync(dirname(out), { recursive: true })
mkdirSync(out)
const environment = { ...process.env }
// Keep the synthetic fixtures independent of optional user media collections.
delete environment.VU_ASSETS_DIR
function run(program: string, args: string[], env = environment) {
  const child = spawnSync(program, args, { encoding: 'utf8', env, maxBuffer: 16 * 1024 * 1024 })
  if (child.error) throw child.error
  check(child.status === 0, `${basename(program)} exited ${child.status}: ${child.stderr}`)
  return child.stdout.trim()
}
const report = {
  schema: 'vf-native-iteration-benchmark@1',
  scope: 'Synthetic native iteration only; warmed paired renders in fresh processes/output directories; no twin-cache, hardware encoder or creative-quality measurement',
  environment: {
    platform: platform(), release: release(), arch: arch(), cpu: cpus()[0]?.model,
    node: process.version, ffmpeg: run('ffmpeg', ['-version']).split('\n')[0]
  },
  engines: Object.fromEntries(Object.entries(engines).map(([label, path]) => [label, { path, sha256: hash(path) }])),
  repetitions: runs, warmups_per_workload: 1,
  parity: [] as ObjectValue[], decoder_traces: [] as ObjectValue[],
  trials: [] as Trial[], summary: [] as ObjectValue[], passed: false
}
function save() { writeFileSync(join(out, 'trials.json'), JSON.stringify(report, null, 2) + '\n') }
save()

const plate = join(out, 'plate.mkv'), picture = join(out, 'picture.png')
run('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=128x96:rate=24:duration=1',
  '-c:v', 'ffv1', '-pix_fmt', 'bgra', '-threads:v', '1', plate])
run('ffmpeg', ['-nostdin', '-v', 'error', '-i', plate, '-frames:v', '1', '-threads:v', '1', picture])

const shots = [{ type: 'bg', start: 0, end: 1 }]
const plates = { bg_video: 'plate.mkv', grain: 'plate.mkv' }
const cases: { name: string, spec: ObjectValue, media?: boolean }[] = [
  { name: 'explicit', spec: { shots: [{ ...shots[0], bg: '#234567' }] } },
  { name: 'procedural', spec: { shots } },
  { name: 'plain', spec: { shots, bg_mode: 'plain' } },
  { name: 'video-background', spec: { shots, editorial: { bg_video: 'plate.mkv' } }, media: true },
  { name: 'grain', spec: { editorial: plates, shots: [{ type: 'image', src: 'picture.png',
    bg: '#234567', grain_alpha: .4, start: 0, end: 1 }] }, media: true },
  { name: 'disabled-plates', spec: { editorial: plates, grain_alpha: 0,
    shots: [{ ...shots[0], bg: '#234567' }] }, media: true },
  { name: 'video-hold-transition', spec: { editorial: plates, shots: [
    { type: 'bg', grain_alpha: .3, start: 0, end: .25 },
    { type: 'bg', bg: '#203040', grain_alpha: 0, start: .25, end: .5 },
    { type: 'blank', hold: true, grain_alpha: 1, start: .5, end: .75 },
    { type: 'bg', grain_alpha: .3, start: .75, end: 1 }
  ] }, media: true },
  { name: 'procedural-hold', spec: { shots: [
    { type: 'bg', start: 0, end: .5 }, { type: 'blank', hold: true, start: .5, end: 1 }
  ] } },
  { name: 'unused-to-used', spec: { editorial: plates, shots: [
    { type: 'bg', bg: '#203040', grain_alpha: 0, start: 0, end: .5 },
    { type: 'bg', grain_alpha: .5, start: .5, end: 1 }
  ] }, media: true }
]
function fixture(name: string, spec: ObjectValue, media = false) {
  const dir = join(out, name)
  mkdirSync(dir)
  if (media) { copyFileSync(plate, join(dir, 'plate.mkv')); copyFileSync(picture, join(dir, 'picture.png')) }
  const project = join(dir, 'project.json')
  writeFileSync(project, JSON.stringify({ width: 426, height: 240, fps: 24, ...spec }))
  return { dir, project }
}
const fixtures = new Map<string, { dir: string, project: string }>()
const selection = '0,5,11,12,17,23'
for (const item of cases) {
  const input = fixture(item.name, item.spec, item.media)
  fixtures.set(item.name, input)
  const outputs: Record<string, ObjectValue[]> = {}
  for (const [label, binary] of Object.entries(engines)) {
    const dest = join(input.dir, label)
    const result = JSON.parse(run(binary, ['frames', '--project', input.project, '--frames', selection,
      '--workers', '2', '--out', dest])) as FrameReport
    outputs[label] = result.frames.map(frame => ({ frame: frame.frame, rgb_sha256: frame.rgb_sha256,
      png_sha256: hash(join(dest, frame.file)) }))
  }
  check(outputs.before.length === 6 && JSON.stringify(outputs.before) === JSON.stringify(outputs.after),
    `Pixel or PNG mismatch in ${item.name}`)
  report.parity.push({ case: item.name, matched_frames: 6, frames: outputs.after })
  save()
}

// Count decoder processes in an untimed invocation. The wrapper is never used for timing.
const ffmpeg = (environment.PATH ?? '').split(delimiter).map(dir => join(dir, 'ffmpeg')).find(path => {
  try { accessSync(path, constants.X_OK); return true } catch { return false }
})
check(ffmpeg, 'Cannot locate ffmpeg for the untimed decoder trace')
const traceBin = join(out, 'trace-bin')
mkdirSync(traceBin)
const traceScript = join(traceBin, 'ffmpeg.mjs')
writeFileSync(traceScript, [
  "import fs from 'node:fs'; import cp from 'node:child_process';",
  "fs.appendFileSync(process.env.VF_ITERATION_TRACE, JSON.stringify(process.argv.slice(2)) + '\\n');",
  "const child = cp.spawnSync(process.env.VF_ITERATION_FFMPEG, process.argv.slice(2), {stdio:'inherit'});",
  "if (child.error) throw child.error; if (child.signal) process.kill(process.pid, child.signal);",
  'process.exit(child.status ?? 1);', ''
].join('\n'))
const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'"
writeFileSync(join(traceBin, 'ffmpeg'), `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(traceScript)} "$@"\n`,
  { mode: 0o755 })
const traceInput = fixtures.get('disabled-plates')!
for (const [label, binary] of Object.entries(engines)) {
  const trace = join(out, `decode-${label}.jsonl`)
  writeFileSync(trace, '')
  run(binary, ['frames', '--project', traceInput.project, '--frames', selection, '--workers', '2',
    '--out', join(traceInput.dir, `trace-${label}`)], { ...environment,
    PATH: traceBin + delimiter + environment.PATH, VF_ITERATION_TRACE: trace, VF_ITERATION_FFMPEG: realpathSync(ffmpeg) })
  const invocations = readFileSync(trace, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as string[])
  const decoders = invocations.filter(args => args.at(-1) === 'pipe:1' && args.includes('bgra'))
  report.decoder_traces.push({ engine: label, case: 'disabled-plates', decoder_processes: decoders.length })
}
save()

const workloads = [
  { name: 'solid-4k', spec: { width: 3840, height: 2160, fps: 120,
    shots: [{ type: 'bg', bg: '#234567', start: 0, end: 1 / 30 }] }, frames: 4, media: false },
  { name: 'disabled-plates-720p', spec: { width: 1280, height: 720, fps: 24,
    editorial: plates, grain_alpha: 0, shots: [{ ...shots[0], bg: '#234567' }] }, frames: 24, media: true }
]
for (const workload of workloads) {
  const input = fixture(workload.name, workload.spec, workload.media)
  let reference = ''
  for (let repetition = 0; repetition <= runs; ++repetition) {
    const order = repetition % 2 ? ['after', 'before'] as const : ['before', 'after'] as const
    for (const label of order) {
      const dest = join(input.dir, `${label}-${repetition}`)
      const begin = performance.now()
      const stats = JSON.parse(run(engines[label], ['render', '--project', input.project,
        '--out', dest, '--encoder', 'libx264', '--workers', '1'])) as Stats
      const wall = (performance.now() - begin) / 1000
      check(stats.verified_video_packets === workload.frames, 'Wrong rendered packet count')
      const row = { workload: workload.name, engine: label, repetition, warmup: repetition === 0, wall_sec: wall, stats }
      report.trials.push(row)
      save()
      if (repetition === 0) {
        const decoded = run('ffmpeg', ['-nostdin', '-v', 'error', '-i', join(dest, 'final.mp4'),
          '-map', '0:v:0', '-f', 'hash', '-hash', 'sha256', 'pipe:1'])
        check(decoded.startsWith('SHA256='), 'Missing decoded video hash')
        if (!reference) reference = decoded
        else check(decoded === reference, 'Decoded benchmark videos differ between revisions')
      }
    }
  }
  for (const label of ['before', 'after']) {
    const rows = report.trials.filter(row => row.workload === workload.name && row.engine === label && !row.warmup)
    report.summary.push({ workload: workload.name, engine: label, samples: rows.length,
      wall_median_sec: median(rows.map(row => row.wall_sec)),
      prepare_median_sec: median(rows.map(row => row.stats.per_stage_sec.prepare)),
      render_median_sec: median(rows.map(row => row.stats.per_stage_sec.render)),
      host_peak_median_mib: median(rows.map(row => row.stats.peak_rss_mb)), decoded_video_sha256: reference.slice(7) })
  }
}
for (const [label, binary] of Object.entries(engines))
  check(hash(binary) === report.engines[label].sha256, 'An engine binary changed during the benchmark')
report.passed = true
save()
console.log(JSON.stringify({ passed: report.passed, parity_frames: report.parity.length * 6,
  decoder_traces: report.decoder_traces, summary: report.summary, report: join(out, 'trials.json') }, null, 2))
