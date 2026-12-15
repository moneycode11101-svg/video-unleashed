// Compare plan modules in fresh Node processes with original, generated media.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { arch, cpus, platform, release } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const { values } = parseArgs({ options: {
  'before-plan': { type: 'string' }, 'after-plan': { type: 'string' }, out: { type: 'string' },
  runs: { type: 'string', default: '6' }, seconds: { type: 'string', default: '300' }, help: { type: 'boolean' },
  'worker-plan': { type: 'string' }, fixture: { type: 'string' }, trace: { type: 'boolean' }
} })
const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
const write = (path: string, value: unknown) => fs.writeFileSync(path, JSON.stringify(value, null, 2) + '\n')
if (values.help) {
  console.log('node ts/benchmarks/plan.ts --before-plan OLD/ts/src/plan.ts --after-plan NEW/ts/src/plan.ts --out NEW_DIR [--runs 6] [--seconds 300]')
  process.exit(0)
}
if (values['worker-plan']) {
  assert.ok(values.fixture)
  const { compilePlan } = await import(pathToFileURL(resolve(values['worker-plan'])).href)
  const files = new Map<number, string>(), reads: Record<string, number> = {}
  if (values.trace) {
    const open = fs.openSync, read = fs.readSync, close = fs.closeSync
    fs.openSync = function (path, ...args) { const fd = open(path, ...args); files.set(fd, String(path)); return fd }
    fs.readSync = function (fd, ...args) {
      const count = read(fd, ...args), path = files.get(fd)
      if (path) reads[basename(path)] = (reads[basename(path)] ?? 0) + count
      return count
    }
    fs.closeSync = function (fd) { files.delete(fd); close(fd) }
    syncBuiltinESMExports()
  }
  console.log(JSON.stringify({ project: compilePlan(resolve(values.fixture)), reads }))
  process.exit(0)
}

assert.ok(values['before-plan'] && values['after-plan'] && values.out, 'Specify both plan modules and a new output directory')
const runs = Number(values.runs), seconds = Number(values.seconds)
assert.ok(Number.isSafeInteger(runs) && runs >= 1 && runs <= 25, 'Expected 1..25 paired runs')
assert.ok(Number.isSafeInteger(seconds) && seconds >= 1 && seconds <= 1800, 'Expected 1..1800 seconds of synthetic audio')
const modules = { before: fs.realpathSync(values['before-plan']), after: fs.realpathSync(values['after-plan']) }
type Engine = keyof typeof modules
const out = resolve(values.out)
assert.ok(!fs.existsSync(out), 'Output directory must be new')
fs.mkdirSync(dirname(out), { recursive: true })
fs.mkdirSync(out)
const fixture = join(out, 'job')
fs.mkdirSync(fixture)
const bytes = seconds * 48000 * 2, voice = Buffer.alloc(44 + bytes)
voice.write('RIFF', 0); voice.writeUInt32LE(36 + bytes, 4); voice.write('WAVEfmt ', 8)
voice.writeUInt32LE(16, 16); voice.writeUInt16LE(1, 20); voice.writeUInt16LE(1, 22)
voice.writeUInt32LE(48000, 24); voice.writeUInt32LE(96000, 28)
voice.writeUInt16LE(2, 32); voice.writeUInt16LE(16, 34); voice.write('data', 36); voice.writeUInt32LE(bytes, 40)
for (let at = 44; at < voice.length; at += 2) voice.writeInt16LE((at % 65534) - 32767, at)
fs.writeFileSync(join(fixture, 'voice.wav'), voice)
fs.writeFileSync(join(fixture, 'script.txt'), 'Source-preserving iteration.\n')
fs.writeFileSync(join(fixture, 'shots.tsv'), 'start\ttype\n0\tblank\n')
write(join(fixture, 'words.json'), [{ word: 'Source-preserving', start: 0, end: seconds }])
write(join(fixture, 'lines.json'), [{ text: 'Source-preserving iteration.', start: 0, end: seconds }])
write(join(fixture, '.vf-voice.json'), { schema: 'vf-voice@1', script: 'script.txt',
  script_sha256: hash(fs.readFileSync(join(fixture, 'script.txt'))),
  hashes: Object.fromEntries(['voice.wav', 'lines.json', 'words.json'].map(name => [name, hash(fs.readFileSync(join(fixture, name)))])) })

function invoke(engine: Engine, trace = false) {
  const start = performance.now()
  const child = spawnSync(process.execPath, [import.meta.filename, '--worker-plan', modules[engine], '--fixture', fixture,
    ...(trace ? ['--trace'] : [])], { encoding: 'utf8', shell: false, timeout: 60000, maxBuffer: 4 * 1024 * 1024 })
  const wall_ms = performance.now() - start
  if (child.error) throw child.error
  assert.equal(child.status, 0, child.stderr)
  const result = JSON.parse(child.stdout)
  return { wall_ms, ...result, project_sha256: hash(JSON.stringify(result.project)) }
}
const seed = invoke('before')
write(join(fixture, 'project.json'), seed.project)
const report = {
  schema: 'vf-plan-snapshot-benchmark@1',
  scope: 'Synthetic plan compile and validation in fresh Node processes, with an existing project and warm filesystem cache; excludes project publication, rendering, speech generation and model quality',
  environment: { platform: platform(), release: release(), arch: arch(), cpu: cpus()[0]?.model, node: process.version },
  modules: Object.fromEntries(Object.entries(modules).map(([label, path]) => [label, { sha256: hash(fs.readFileSync(path)) }])),
  fixture: { duration_seconds: seconds, channels: 1, sample_rate: 48000, format: 'pcm_s16le', voice_bytes: voice.length,
    voice_sha256: hash(voice), shots: 1, voice_binding: 'vf-voice@1', project_sha256: seed.project_sha256 },
  protocol: { setup_compiles: 1, warmups_per_module: 1, measured_pairs: runs, order: 'alternating',
    trace: 'separate untimed worker; fs.readSync byte counts, including WAV header reads' },
  reads: {} as Record<string, Record<string, number>>,
  trials: [] as { engine: Engine, pair: number, warmup: boolean, wall_ms: number, project_sha256: string }[],
  medians_ms: {} as Record<string, number>, passed: false
}
const save = () => write(join(out, 'report.json'), report)
save()
for (const engine of ['before', 'after'] as const) {
  const trace = invoke(engine, true)
  assert.deepEqual(trace.project, seed.project, engine + ' changed the parsed project')
  report.reads[engine] = trace.reads
}
for (let pair = 0; pair <= runs; pair++) {
  const order: Engine[] = pair % 2 ? ['after', 'before'] : ['before', 'after']
  for (const engine of order) {
    const result = invoke(engine)
    assert.deepEqual(result.project, seed.project, engine + ' changed the parsed project')
    report.trials.push({ engine, pair, warmup: pair === 0, wall_ms: result.wall_ms, project_sha256: result.project_sha256 })
  }
  save()
}
for (const engine of ['before', 'after'] as const) {
  assert.equal(hash(fs.readFileSync(modules[engine])), report.modules[engine].sha256, engine + ' module changed during measurement')
  const times = report.trials.filter(row => row.engine === engine && !row.warmup).map(row => row.wall_ms).sort((a, b) => a - b)
  const middle = Math.floor(times.length / 2)
  report.medians_ms[engine] = times.length % 2 ? times[middle] : (times[middle - 1] + times[middle]) / 2
}
report.passed = true
save()
console.log(JSON.stringify({ report: join(out, 'report.json'), medians_ms: report.medians_ms, passed: report.passed }, null, 2))
