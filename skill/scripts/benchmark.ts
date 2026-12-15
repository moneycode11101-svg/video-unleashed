import { execFileSync, spawnSync } from 'node:child_process'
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
    pair_key: task + '/' + run,
    eval_id: grading.eval_id ?? identifier(task.slice(5)),
    eval_name: grading.eval_name ?? task,
    grading_scope: grading.grading_scope ?? null, expected_geometry: grading.expected_geometry ?? null,
    qa_status_scope: video.qa_status_scope ?? null, qa_expectations: video.qa_expectations ?? null,
    creative_review: grading.creative_review ?? null,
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
type Run = ReturnType<typeof record>
type Pair = { key: string; eval_id: number | string; differences: Record<Metric, number | null> }
type Comparison = {
  configurations: string[]; status: 'compatible_pairs' | 'no_compatible_pairs'
  pairs: Pair[]; excluded: { key: string; reasons: string[] }[]
  metrics: Record<Metric, ReturnType<typeof stats>>
}

function compatibility(left: Run, right: Run) {
  const reasons: string[] = []
  const named = (value: unknown) => typeof value === 'string' && value.trim() && value !== 'default'
  if (left.eval_id !== right.eval_id || left.eval_name !== right.eval_name) reasons.push('different task identity')
  for (const key of ['model', 'effort'] as const) {
    if (!named(left[key]) || !named(right[key])) reasons.push('missing or unresolved ' + key)
    else if (left[key] !== right[key]) reasons.push('different ' + key)
  }
  if (left.grading_scope !== 'technical' || right.grading_scope !== 'technical')
    reasons.push('missing or different technical grading scope')
  const geometry = (run: Run) => {
    const values = ['width', 'height', 'fps'].map(key => run.expected_geometry?.[key])
    return values.every(value => typeof value === 'number' && Number.isFinite(value) && value > 0) ? values.join('/') : null
  }
  const a = geometry(left), b = geometry(right)
  if (!a || !b) reasons.push('missing expected geometry')
  else if (a !== b) reasons.push('different expected geometry')
  const checks = (run: Run) => {
    const names = Array.isArray(run.expectations) ? run.expectations.map(item => item?.text) : []
    return names.length && names.every(name => typeof name === 'string' && name.trim()) &&
      new Set(names).size === names.length && names.length === run.result.total
      ? JSON.stringify(names.sort()) : null
  }
  const ca = checks(left), cb = checks(right)
  if (!ca || !cb) reasons.push('missing or inconsistent technical checks')
  else if (ca !== cb) reasons.push('different technical checks')
  if ([left, right].some(run => Array.isArray(run.expectations) &&
      run.expectations.some(item => item?.text === 'vf qa passes with zero defects'))) {
    const policy = (run: Run) => {
      const value = run.qa_expectations
      return run.qa_status_scope === 'technical_and_explicit_expectations' && value &&
        typeof value.audio_required === 'boolean' && Array.isArray(value.fail_on) &&
        value.fail_on.every(code => typeof code === 'string' && code.trim()) &&
        new Set(value.fail_on).size === value.fail_on.length
        ? JSON.stringify([run.qa_status_scope, [...value.fail_on].sort(), value.audio_required]) : null
    }
    const pa = policy(left), pb = policy(right)
    if (!pa || !pb) reasons.push('missing effective QA policy')
    else if (pa !== pb) reasons.push('different effective QA policy')
  }
  return reasons
}

function comparePairs(left: Run[], right: Run[], configurations: string[]): Comparison {
  const a = new Map(left.map(run => [run.pair_key, run]))
  const b = new Map(right.map(run => [run.pair_key, run]))
  const pairs: Pair[] = [], excluded: Comparison['excluded'] = []
  for (const key of [...new Set([...a.keys(), ...b.keys()])].sort()) {
    const l = a.get(key), r = b.get(key)
    const reasons = !l || !r ? ['unpaired: missing ' + configurations[l ? 1 : 0] + ' run'] : compatibility(l, r)
    if (reasons.length) { excluded.push({ key, reasons }); continue }
    const differences = {} as Pair['differences']
    for (const metric of metrics) {
      const x = l!.result[metric], y = r!.result[metric]
      differences[metric] = x === null || y === null ? null : x - y
    }
    pairs.push({ key, eval_id: l!.eval_id, differences })
  }
  const measured = {} as Comparison['metrics']
  for (const metric of metrics) measured[metric] = stats(pairs.map(pair => pair.differences[metric]))
  return { configurations, status: pairs.length ? 'compatible_pairs' : 'no_compatible_pairs', pairs, excluded, metrics: measured }
}

function markdown(meta: Metadata, summary: Record<string, Summary>, delta: Delta | undefined, comparison: Comparison | undefined, notes: string[]) {
  const escape = (s: string) => s.replace(/[|\r\n\x60]/g, ' ')
  const lines = [
    '# Benchmark — ' + escape(meta.skill_name), '',
    meta.timestamp + ' · Evals ' + escape(meta.evals_run.join(', ')) + ' · Mean ± sample SD', '',
    'Configuration rows are descriptive. Pass rate summarizes technical checks. Editorial judgment is recorded separately.', '',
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
  if (delta && comparison) {
    lines.push('', '## Paired differences', '', '\x60' + escape(delta.comparison) + '\x60 · ' +
      comparison.pairs.length + ' compatible pairs; ' + comparison.excluded.length + ' excluded keys.', '',
      '| Metric | Paired n | Mean difference | Sample SD |', '| --- | ---: | ---: | ---: |')
    for (const metric of metrics) {
      const entry = comparison.metrics[metric], n = delta[metric]
      const digits = metric === 'pass_rate' ? 1 : metric === 'tokens' || metric === 'total_tool_calls' ? 0 : 3
      const multiplier = metric === 'pass_rate' ? 100 : 1, unit = metric === 'pass_rate' ? ' pp' : ''
      lines.push('| ' + metric + ' | ' + entry.count + ' | ' +
        (n === null ? '—' : signed(Number(n) * multiplier, digits) + unit) + ' | ' +
        (entry.stddev === null ? '—' : (entry.stddev * multiplier).toFixed(digits) + unit) + ' |')
    }
    if (comparison.excluded.length) lines.push('', '### Excluded pairs', '',
      ...comparison.excluded.map(pair => '- \x60' + escape(pair.key) + '\x60: ' + pair.reasons.map(escape).join('; ')))
  }
  lines.push('', ...notes.map(note => '- ' + escape(note)))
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
  let comparison: Comparison | undefined
  if (configs.length >= 2) {
    const [a, b] = configs
    comparison = comparePairs(groups.get(a)!, groups.get(b)!, [a, b])
    delta = { comparison: a + ' - ' + b } as Delta
    for (const metric of metrics) {
      const difference = comparison.metrics[metric].mean
      const digits = metric === 'time_seconds' ? 2 : metric === 'tokens' ? 1 : 4
      delta[metric] = difference === null ? null : signed(difference, digits)
    }
  }
  const metadata = {
    skill_name: skillName,
    executor_model: [...new Set(runs.map(r => r.model).filter(Boolean))].sort().join(', '),
    model_label: model || null,
    timestamp: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
    evals_run: [...new Set(runs.map(r => r.eval_id))].sort(), configurations: configs
  }
  const notes = [
    'Configuration means describe all recorded runs; paired differences use matching eval/run keys with the same recorded model, effort, expected geometry and technical checks, including the effective QA policy when QA pass/fail is graded.',
    'Unmatched or incompatible runs are excluded from differences, not from descriptive summaries. A metric uses only pairs measured on both sides; unpaired or missing observations cannot be filled by a configuration mean.',
    'These controls do not verify identical prompts, source assets, time/token budgets or independent execution. Paired descriptive differences alone do not establish a causal tool benefit or editorial quality uplift.',
    'Editorial judgments remain in each run or blind review artifact; technical pass rate is not an editorial score.'
  ]
  if (model) notes.push('--model supplies a display label only; it does not fill or override recorded per-run model identity.')
  const benchmark = { metadata, runs, run_summary: { ...summary, ...(delta ? { delta } : {}) }, comparison, notes }
  writeResult(join(root, 'benchmark.json'), benchmark)
  writeResult(join(root, 'benchmark.md'), markdown(metadata, summary, delta, comparison, notes))
  return benchmark
}

function sampleOverview(video: string, sheet: string, samples: string, requestedFps: number) {
  const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-protocol_whitelist', 'file,pipe',
    '-select_streams', 'v:0', '-show_entries', 'stream=width,height,duration:format=duration',
    '-of', 'json', video], { encoding: 'utf8', maxBuffer: 1024 * 1024 }))
  const stream = probe.streams?.[0]
  const videoDuration = Number(stream?.duration)
  const duration = videoDuration > 0 && Number.isFinite(videoDuration) ? videoDuration : Number(probe.format?.duration)
  if (!stream || !(stream.width > 0 && stream.height > 0) || !Number.isFinite(duration) || duration <= 0)
    throw new Error('Cannot determine candidate video duration')
  const maxFrames = 24, tileWidth = 320, tileHeight = 180
  const interval = Math.max(1 / requestedFps, duration / maxFrames)
  mkdirSync(samples)
  const pattern = join(samples, 'frame-%02d.png')
  // Fixed time bins span the whole candidate. Selecting before showinfo keeps
  // the decoded frame PTS, instead of presenting an fps filter's grid as truth.
  const filter = [
    'setpts=PTS-STARTPTS',
    "select='if(isnan(prev_selected_t),1,gt(floor(t/" + interval + '),floor(prev_selected_t/' + interval + ")))'",
    'trim=end_frame=' + maxFrames,
    "scale=w='max(2,trunc(min(320,180*dar)/2)*2)':h='max(2,trunc(min(180,320/dar)/2)*2)'",
    'setsar=1', 'pad=320:180:(ow-iw)/2:(oh-ih)/2:color=black', 'showinfo'
  ].join(',')
  const sampled = spawnSync('ffmpeg', ['-v', 'info', '-hide_banner', '-nostats', '-nostdin',
    '-protocol_whitelist', 'file,pipe', '-threads', '1', '-filter_threads', '1', '-i', video,
    '-map', '0:v:0', '-an', '-vf', filter, '-fps_mode', 'passthrough', '-frames:v', String(maxFrames),
    '-pix_fmt', 'rgb24', '-threads:v', '1', '-start_number', '0', pattern],
    { encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'], maxBuffer: 4 * 1024 * 1024 })
  if (sampled.error) throw sampled.error
  if (sampled.status !== 0) throw new Error('Could not sample candidate: ' + sampled.stderr.slice(-2000))
  const files = readdirSync(samples).filter(name => /^frame-\d{2}\.png$/.test(name)).sort()
  const bases = [...sampled.stderr.matchAll(/config in time_base:\s*(\d+)\/(\d+)/g)]
  const frames = [...sampled.stderr.matchAll(/\bn:\s*(\d+)\s+pts:\s*(-?\d+)\s+pts_time:/g)]
  if (!files.length || files.length > maxFrames || frames.length !== files.length || !bases.length ||
      new Set(bases.map(row => row[1] + '/' + row[2])).size !== 1)
    throw new Error('Could not verify candidate sample timing')
  const [num, den] = [Number(bases[0][1]), Number(bases[0][2])]
  if (![num, den].every(value => Number.isSafeInteger(value) && value > 0))
    throw new Error('Invalid candidate sample time base')
  const pts = frames.map((row, index) => {
    const value = Number(row[2])
    if (Number(row[1]) !== index || !Number.isSafeInteger(value) || value < 0)
      throw new Error('Invalid candidate sample timestamp')
    return value
  })
  if (pts.some((value, index) => index > 0 && value <= pts[index - 1]))
    throw new Error('Candidate sample timestamps must increase')
  const columns = Math.min(6, files.length), rows = Math.ceil(files.length / columns)
  execFileSync('ffmpeg', ['-v', 'error', '-nostdin', '-threads', '1', '-filter_threads', '1',
    '-framerate', '1', '-start_number', '0', '-i', pattern,
    '-vf', 'tile=' + columns + 'x' + rows + ':nb_frames=' + files.length,
    '-frames:v', '1', '-threads:v', '1', '-q:v', '2', '-update', '1', sheet],
    { stdio: ['ignore', 'ignore', 'pipe'] })
  if (!statSync(sheet).size) throw new Error('Could not tile candidate samples')
  return {
    duration_sec: duration, duration_basis: videoDuration > 0 && Number.isFinite(videoDuration) ? 'video_stream' : 'container',
    sampling: {
      strategy: 'first_frame_per_uniform_time_bin', requested_fps: requestedFps, interval_sec: interval,
      max_frames: maxFrames, frame_count: files.length, timestamp_origin: 'first_decoded_video_frame',
      time_base: num + '/' + den, sample_pts: pts, sample_times_sec: pts.map(value => value * num / den),
      layout: { columns, rows, tile_width: tileWidth, tile_height: tileHeight, order: 'row_major' }
    }
  }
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
  const reviewPath = join(out, 'review.json')
  const candidates = ['candidate_A', 'candidate_B']
  const targets = [...candidates.map(name => join(out, name)), key, reviewPath]
  if (targets.some(file => lstatSync(file, { throwIfNoEntry: false }))) throw new Error('Use a fresh blind comparison directory')
  const tmp = mkdtempSync(join(out, '.blind-'))
  const mapping: Record<string, object> = {}
  const review = {
    schema: 'vf-blind-review@1', status: 'pending', winner: null, rationale: null,
    criteria: ['task_intent', 'visual_communication', 'timing_and_audio', 'coherence'].map(id =>
      ({ id, preference: null, rationale: null })),
    candidates: {} as Record<string, object>
  }
  const ff = ['-v', 'error', '-nostdin', '-protocol_whitelist', 'file,pipe']
  try {
    for (const [i, { original_label, src }] of pair.entries()) {
      const candidate = join(tmp, candidates[i])
      mkdirSync(candidate)
      const video = join(candidate, 'video.mp4')
      const sheet = join(candidate, 'frames.jpg')
      execFileSync('ffmpeg', [...ff, '-i', src, '-map', '0:V:0', '-map', '0:a:0?', '-map_metadata', '-1',
        '-map_metadata:s', '-1', '-map_chapters', '-1', '-c', 'copy', video], { stdio: ['ignore', 'ignore', 'pipe'] })
      const label = i ? 'B' : 'A'
      review.candidates[label] = {
        video: join(candidates[i], 'video.mp4'), sheet: join(candidates[i], 'frames.jpg'),
        ...sampleOverview(video, sheet, join(tmp, 'samples_' + label), fps)
      }
      mapping[label] = { original_label, source: basename(src), sheet: join(candidates[i], 'frames.jpg') }
    }
    writeResult(join(tmp, 'blind_key.json'), { mapping })
    writeResult(join(tmp, 'review.json'), review)
    for (const target of targets) renameSync(join(tmp, basename(target)), target)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
  return { out_dir: out, candidates, blind_key: key, review: reviewPath }
}

if (import.meta.main) await cli(() => {
  const [command, ...args] = process.argv.slice(2)
  if (command === '--help' || command === '-h' || args.includes('--help')) {
    console.log('benchmark.ts aggregate DIR [--skill-name NAME] [--model NAME]\nbenchmark.ts blind A.mp4 B.mp4 --out DIR [--fps N] [--seed N]\nBlind overviews sample the whole video at up to the requested fps, capped at 24 tiles. review.json awaits editorial judgment.')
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
