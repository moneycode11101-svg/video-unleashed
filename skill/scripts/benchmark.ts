import { execFileSync } from 'node:child_process'
import { createHash, randomInt } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { parseArgs } from 'node:util'
import { cli, finite, localPath, writeResult } from './runner.ts'

const metrics = ['pass_rate', 'time_seconds', 'tokens', 'max_shimmer_pct', 'effective_fps', 'total_tool_calls'] as const
type Metric = typeof metrics[number]
const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'))
const rounded = (n: number) => Number(n.toFixed(4))
const identifier = (value: string) => /^\d+$/.test(value) ? Number(value) : value
const signed = (n: number, digits: number) => (n < 0 ? '' : '+') + n.toFixed(digits)

function stats(values: (number | null)[]) {
  const samples = values.filter((v): v is number => v !== null && v !== undefined)
  if (!samples.every(Number.isFinite)) throw new Error('Invalid benchmark metric')
  const count = samples.length
  if (!count) return { count, mean: null, stddev: null, min: null, max: null }
  const mean = samples.reduce((a, b) => a + b, 0) / count
  const variance = count > 1 ? samples.reduce((sum, n) => sum + (n - mean) ** 2, 0) / (count - 1) : 0
  return { count, mean: rounded(mean), stddev: rounded(Math.sqrt(variance)), min: Math.min(...samples), max: Math.max(...samples) }
}

function folders(dir: string, prefix = '') {
  return readdirSync(dir, { withFileTypes: true }).filter(entry =>
    entry.isDirectory() && entry.name.startsWith(prefix) && !entry.name.startsWith('.')).map(entry => entry.name).sort()
}

function record(root: string, task: string, configuration: string, run: string) {
  const path = join(root, task, configuration, run)
  const grading = read(join(path, 'grading.json'))
  const file = join(path, 'timing.json')
  const timing = existsSync(file) && lstatSync(file).isFile() ? read(file) : {}
  const summary = grading.summary
  const execution = grading.execution_metrics ?? {}
  const video = grading.video_metrics ?? {}
  if (!Number.isFinite(summary?.pass_rate) || summary.pass_rate < 0 || summary.pass_rate > 1)
    throw new Error('Invalid pass_rate in ' + join(task, configuration, run))
  return {
    eval_id: grading.eval_id ?? identifier(task.slice(5)),
    eval_name: grading.eval_name ?? task,
    configuration, model: execution.model || timing.model || null,
    effort: execution.effort || timing.effort || null, run_number: identifier(run.slice(4)),
    result: {
      pass_rate: summary.pass_rate, passed: summary.passed ?? 0, failed: summary.failed ?? 0,
      total: summary.total ?? 0, errors: execution.errors_encountered ?? 0,
      time_seconds: grading.timing?.total_duration_seconds ?? timing.total_duration_seconds ?? null,
      tokens: execution.total_tokens ?? timing.total_tokens ?? null,
      total_tool_calls: execution.total_tool_calls ?? timing.total_tool_calls ?? null,
      effective_fps: video.effective_fps ?? null, max_shimmer_pct: video.max_shimmer_pct ?? null
    },
    expectations: grading.expectations ?? []
  }
}

type Summary = { runs: number } & Record<Metric, ReturnType<typeof stats>>
type Delta = { comparison: string } & Record<Metric, string | null>
type Metadata = { skill_name: string, timestamp: string, evals_run: (number | string)[], configurations: string[] }

function markdown(meta: Metadata, summary: Record<string, Summary>, delta?: Delta) {
  const escape = (s: string) => s.replace(/[|\r\n\x60]/g, ' ')
  const lines = [
    '# Benchmark — ' + escape(meta.skill_name), '',
    meta.timestamp + ' · Evals ' + escape(meta.evals_run.join(', ')) + ' · Mean ± sample SD', '',
    '| Configuration | Runs | Pass rate | Time (s) | Tokens | Max shimmer (%) |',
    '| :--- | ---: | ---: | ---: | ---: | ---: |'
  ]
  const columns: [Metric, number][] = [['pass_rate', 1], ['time_seconds', 1], ['tokens', 0], ['max_shimmer_pct', 3]]
  for (const cfg of meta.configurations) {
    const row = summary[cfg]
    const cells = ['\x60' + escape(cfg) + '\x60', String(row.runs)]
    for (const [metric, digits] of columns) {
      const entry = row[metric]
      const fmt = (n: number) => metric === 'pass_rate' ? (100 * n).toFixed(digits) + '%' : n.toFixed(digits)
      const count = entry.count < row.runs ? ' (n=' + entry.count + ')' : ''
      cells.push(entry.mean === null || entry.stddev === null ? '—' : fmt(entry.mean) + ' ± ' + fmt(entry.stddev) + count)
    }
    lines.push('| ' + cells.join(' | ') + ' |')
  }
  if (delta) {
    const cells = ['Δ (\x60' + escape(delta.comparison) + '\x60)', '—']
    for (const [metric, digits] of columns) {
      const n = delta[metric]
      cells.push(n === null ? '—' : metric === 'pass_rate' ? signed(Number(n) * 100, digits) + ' pp' : signed(Number(n), digits))
    }
    lines.push('| ' + cells.join(' | ') + ' |')
  }
  return lines.join('\n') + '\n'
}

export function aggregateBenchmark(iteration: string, skillName = 'video-unleashed', model = '') {
  const root = localPath(iteration)
  const sub = join(root, 'runs')
  const search = existsSync(sub) && lstatSync(sub).isDirectory() ? sub : root
  const runs: ReturnType<typeof record>[] = []
  for (const task of folders(search, 'eval-')) {
    for (const config of folders(join(search, task))) {
      if (config === 'delta') throw new Error('Reserved configuration name: delta')
      for (const run of folders(join(search, task, config), 'run-')) {
        const file = join(search, task, config, run, 'grading.json')
        if (existsSync(file) && lstatSync(file).isFile()) runs.push(record(search, task, config, run))
      }
    }
  }
  if (!runs.length) throw new Error('No graded runs found in this iteration')
  const groups = Map.groupBy(runs, r => r.configuration)
  const primary = ['with_skill', 'without_skill']
  const configs = primary.filter(c => groups.has(c)).concat([...groups.keys()].filter(c => !primary.includes(c)).sort())
  const summary: Record<string, Summary> = Object.create(null)
  for (const cfg of configs) {
    const rows = groups.get(cfg)!
    const data = { runs: rows.length } as Summary
    for (const metric of metrics) data[metric] = stats(rows.map(r => r.result[metric]))
    summary[cfg] = data
  }
  let delta: Delta | undefined
  if (configs.length >= 2) {
    const [a, b] = configs
    delta = { comparison: a + ' - ' + b } as Delta
    for (const metric of metrics) {
      const left = summary[a][metric].mean
      const right = summary[b][metric].mean
      const digits = metric === 'time_seconds' ? 2 : metric === 'tokens' ? 1 : 4
      delta[metric] = left === null || right === null ? null : signed(left - right, digits)
    }
  }
  const metadata = {
    skill_name: skillName,
    executor_model: model || [...new Set(runs.map(r => r.model).filter(Boolean))].sort().join(', '),
    timestamp: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
    evals_run: [...new Set(runs.map(r => r.eval_id))].sort(), configurations: configs
  }
  const benchmark = { metadata, runs, run_summary: { ...summary, ...(delta ? { delta } : {}) }, notes: [] }
  writeResult(join(root, 'benchmark.json'), benchmark)
  writeResult(join(root, 'benchmark.md'), markdown(metadata, summary, delta))
  return benchmark
}

export function setupBlindCompare(videoA: string, videoB: string, outDir: string, fps = 0.5, seed?: number) {
  finite(fps, 'fps')
  if (seed !== undefined && !Number.isSafeInteger(seed)) throw new Error('Expected an integer seed')
  const pair = [videoA, videoB].map((path, i) => ({ original_label: 'source_' + (i + 1), src: localPath(path) }))
  if (!pair.every(item => statSync(item.src).isFile())) throw new Error('Both inputs must be regular files')
  if (seed === undefined ? randomInt(2) : createHash('sha256').update(String(seed)).digest()[0] & 1) pair.reverse()
  const out = localPath(outDir)
  mkdirSync(out, { recursive: true })
  const key = join(out, 'blind_key.json')
  const candidates = ['candidate_A', 'candidate_B']
  const targets = [...candidates.map(name => join(out, name)), key]
  if (targets.some(file => lstatSync(file, { throwIfNoEntry: false }))) throw new Error('Use a fresh blind comparison directory')
  const tmp = mkdtempSync(join(out, '.blind-'))
  const mapping: Record<string, object> = {}
  const ff = ['-v', 'error', '-nostdin', '-protocol_whitelist', 'file,pipe']
  try {
    for (const [i, { original_label, src }] of pair.entries()) {
      const candidate = join(tmp, candidates[i])
      mkdirSync(candidate)
      const video = join(candidate, 'video.mp4')
      const sheet = join(candidate, 'frames.jpg')
      execFileSync('ffmpeg', [...ff, '-i', src, '-map', '0:V:0', '-map', '0:a:0?', '-map_metadata', '-1',
        '-map_metadata:s', '-1', '-map_chapters', '-1', '-c', 'copy', video], { stdio: ['ignore', 'ignore', 'pipe'] })
      execFileSync('ffmpeg', [...ff, '-i', video, '-vf', 'fps=' + fps + ':round=up,scale=320:-2,tile=6x4',
        '-frames:v', '1', '-update', '1', sheet], { stdio: ['ignore', 'ignore', 'pipe'] })
      if (!statSync(sheet).size) throw new Error('Could not sample candidate')
      mapping[i ? 'B' : 'A'] = { original_label, source: basename(src), sheet: join(candidates[i], 'frames.jpg') }
    }
    writeResult(join(tmp, 'blind_key.json'), { mapping })
    for (const target of targets) renameSync(join(tmp, basename(target)), target)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
  return { out_dir: out, candidates, blind_key: key }
}

if (import.meta.main) await cli(() => {
  const [command, ...args] = process.argv.slice(2)
  if (command === '--help' || command === '-h' || args.includes('--help')) {
    console.log('benchmark.ts aggregate DIR [--skill-name NAME] [--model NAME]\nbenchmark.ts blind A.mp4 B.mp4 --out DIR [--fps N] [--seed N]')
    return
  }
  if (command === 'aggregate') {
    const { positionals, values } = parseArgs({ args, allowPositionals: true, options: {
      'skill-name': { type: 'string' }, model: { type: 'string' }
    } })
    if (positionals.length !== 1) throw new Error('Expected an iteration directory')
    console.log(JSON.stringify(aggregateBenchmark(positionals[0], values['skill-name'], values.model).run_summary, null, 2))
  } else if (command === 'blind') {
    const { positionals, values } = parseArgs({ args, allowPositionals: true, options: {
      out: { type: 'string' }, fps: { type: 'string', default: '0.5' }, seed: { type: 'string' }
    } })
    if (positionals.length !== 2 || !values.out) throw new Error('Expected A.mp4 B.mp4 --out DIR')
    console.log(JSON.stringify(setupBlindCompare(positionals[0], positionals[1], values.out,
      finite(values.fps, 'fps'), values.seed === undefined ? undefined : Number(values.seed)), null, 2))
  } else throw new Error('Expected aggregate or blind')
})
