/** Paired cached-edit benchmark. Needs two built native CLIs, Node 24 and FFmpeg. */
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { arch, cpus, platform, release } from 'node:os'
import { resolve, join } from 'node:path'
import { spawnSync } from 'node:child_process'

function run(exe: string, args: string[]) {
  const started = performance.now()
  const proc = spawnSync(exe, args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
  if (proc.error || proc.status !== 0) throw new Error(proc.error?.message || proc.stderr || `${exe} failed`)
  return { stdout: proc.stdout.trim(), wall_seconds: (performance.now() - started) / 1000 }
}

function digest(path: string) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function median(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

export function main(args = process.argv.slice(2)) {
  const flags: Record<string, string> = {}
  for (let i = 0; i < args.length; i += 2) {
    if (!['--before', '--after', '--runs', '--out'].includes(args[i]) || !args[i + 1])
      throw new Error('Usage: node benchmark_plate_cache.ts --before CORE --after CORE --out NEW_DIR [--runs 6]')
    flags[args[i].slice(2)] = args[i + 1]
  }
  if (!flags.before || !flags.after || !flags.out) throw new Error('--before, --after and --out are required')
  const rounds = Number(flags.runs || 6)
  if (!Number.isSafeInteger(rounds) || rounds < 1 || rounds > 20) throw new Error('--runs must be 1..20')
  const binaries = { before: resolve(flags.before), after: resolve(flags.after) }
  const hashes = { before: digest(binaries.before), after: digest(binaries.after) }
  const out = resolve(flags.out)
  mkdirSync(out) // Never overwrite a prior run.
  const fixtures = join(out, 'fixtures')
  mkdirSync(fixtures)
  for (const [name, color] of Object.entries({
    'background-a': '0x183060', 'background-b': '0x803020',
    'grain-a': '0x204020', 'grain-b': '0x2040a0'
  })) run('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', `color=c=${color}:s=128x72:r=12:d=1`,
    '-c:v', 'libx264', '-threads', '1', '-pix_fmt', 'yuv420p', join(fixtures, `${name}.mp4`)])

  const samples: any[] = []
  const priming: any[] = []
  for (const scenario of ['used-background', 'disabled-plates']) {
    for (let pair = 0; pair < rounds; ++pair) {
      const order: Array<'before' | 'after'> = pair % 2 ? ['after', 'before'] : ['before', 'after']
      const pairRows: any[] = []
      for (const revision of order) {
        const relative = `${scenario}-${pair + 1}-${revision}`
        const job = join(out, relative)
        mkdirSync(job)
        const disabled = scenario === 'disabled-plates'
        const project = {
          width: 1280, height: 720, fps: 12,
          editorial: { bg_video: 'background.mp4', grain: 'grain.mp4' },
          shots: [
            { type: 'bg', bg: '#112233', start: 0, end: 0.5 },
            { type: 'bg', ...(disabled ? { bg: '#556677' } : {}), vignette: false, start: 0.5, end: 1 },
            { type: 'blank', hold: true, bg: 'black', start: 1, end: 1.5 },
            { type: 'bg', bg: '#303030', grain_alpha: disabled ? 0 : 0.5, start: 1.5, end: 2 },
            { type: 'blank', hold: true, grain_alpha: 0, start: 2, end: 2.5 },
            { type: 'bg', bg_mode: 'plain', start: 2.5, end: 3 }
          ]
        }
        const projectPath = join(job, 'project.json'), preview = join(job, 'preview')
        writeFileSync(projectPath, JSON.stringify(project))
        for (const kind of ['background', 'grain']) copyFileSync(join(fixtures, `${kind}-a.mp4`), join(job, `${kind}.mp4`))
        const command = ['twin', projectPath, '--out', preview, '--scale', '0.5', '--encoder', 'libx264', '--workers', '2']
        const cold = run(binaries[revision], command)
        const coldStats = JSON.parse(cold.stdout)
        if (coldStats.cache_misses !== 6 || coldStats.verified_video_packets !== 36)
          throw new Error('Cache priming did not render all six shots')
        priming.push({ scenario, pair: pair + 1, revision, wall_seconds: cold.wall_seconds, telemetry: coldStats })
        copyFileSync(join(fixtures, 'background-b.mp4'), join(job, 'background.mp4'))
        if (disabled) copyFileSync(join(fixtures, 'grain-b.mp4'), join(job, 'grain.mp4'))
        const measured = run(binaries[revision], command)
        const telemetry = JSON.parse(measured.stdout)
        const expected = revision === 'before' ? [1, 2, 3, 4, 5, 6] : disabled ? [] : [2, 3]
        if (JSON.stringify(telemetry.re_rendered_shots) !== JSON.stringify(expected) ||
            !telemetry.audio_cache_hit || telemetry.verified_video_packets !== 36)
          throw new Error('Unexpected cached-edit dependency result')
        const decoded = run('ffmpeg', ['-nostdin', '-v', 'error', '-i', join(preview, 'final.mp4'), '-map', '0:v:0',
          '-an', '-pix_fmt', 'rgb24', '-f', 'hash', '-hash', 'sha256', '-']).stdout
        const row = { scenario, pair: pair + 1, revision, wall_seconds: measured.wall_seconds,
          telemetry, decoded_video_sha256: decoded.replace(/^SHA256=/, '') }
        samples.push(row)
        pairRows.push(row)
      }
      if (pairRows[0].decoded_video_sha256 !== pairRows[1].decoded_video_sha256)
        throw new Error(`Decoded output differs across revisions in ${scenario}`)
      console.log(`${scenario}: pair ${pair + 1}/${rounds} verified`)
    }
  }
  if (digest(binaries.before) !== hashes.before || digest(binaries.after) !== hashes.after)
    throw new Error('Native binaries changed during the benchmark')
  const medians = Object.fromEntries(['used-background', 'disabled-plates'].map(scenario => [scenario,
    Object.fromEntries(['before', 'after'].map(revision => {
      const rows = samples.filter(row => row.scenario === scenario && row.revision === revision)
      return [revision, {
        wall_seconds: median(rows.map(row => row.wall_seconds)),
        cache_check_seconds: median(rows.map(row => row.telemetry.cache_check_sec)),
        render_seconds: median(rows.map(row => row.telemetry.render_sec)),
        concat_seconds: median(rows.map(row => row.telemetry.concat_sec)),
        cache_misses: rows[0].telemetry.cache_misses
      }]
    }))]))
  const report = {
    schema: 'vf-plate-cache-benchmark@1', binary_sha256: hashes, rounds,
    environment: { node: process.version, platform: platform(), arch: arch(), release: release(), cpu: cpus()[0]?.model,
      ffmpeg: run('ffmpeg', ['-version']).stdout.split('\n')[0] },
    protocol: {
      scope: 'process start through exit for one cached preview edit, including validation, rendering, mux and packet checks',
      cache: 'fresh directory per invocation pair; excluded initial render primes all six shots, then source bytes change',
      order: 'before/after alternates between pairs',
      workload: 'six shots, 36 frames, 3 seconds, 1280x720 project at half-scale (640x360), 12 fps, libx264, two workers',
      parity: 'decoded RGB video hash checked between before/after for every pair; hashing is outside measured time',
      limits: 'short synthetic preview edits, not full delivery renders, sustained throughput or creative quality'
    },
    medians, samples, excluded_priming: priming
  }
  writeFileSync(join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n')
  console.log(JSON.stringify(medians, null, 2))
  return report
}

if (import.meta.main) main()
