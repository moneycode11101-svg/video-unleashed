import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { digest, fixture, qaArtifacts, qaInputs, read, root, save } from './fixtures.ts'

test('doctor reports tools and configured names, never environment values', t => {
  const { skill, tool } = fixture(t)
  const sentinel = 'not-a-real-test-credential'
  const binary = tool('mock-core', 'process.exit(77)')
  const { stdout, stderr } = skill('doctor', [], 0, {
    GOOGLE_API_KEY: sentinel, VU_IMAGE_GEN_CMD: sentinel, VU_CORE_BIN: binary
  })
  assert.ok(!(stdout + stderr).includes(sentinel))
  const report = JSON.parse(stdout)
  assert.equal(report.ok, true)
  for (const key of ['node', 'vf-core', 'ffmpeg', 'ffprobe']) assert.equal(report.required[key], 'ok')
  for (const key of ['yt-dlp', 'whisper', 'whisper-cli', 'rembg', 'VU_LIBRARY_DIR', 'VU_ASSETS_DIR']) {
    assert.ok(Object.hasOwn(report.optional, key), key)
  }
  assert.equal(report.optional.GOOGLE_API_KEY, 'set')
  assert.equal(report.optional.VU_IMAGE_GEN_CMD, 'set')
})

test('eye --no-ask decodes audio and frames locally without launching the optional reviewer', t => {
  const { movie, path, run, skill, tool } = fixture(t)
  const video = movie('sample.mp4')
  const sentinel = tool('should-not-run', 'require("node:fs").writeFileSync("invoked", "unexpected")')
  skill('eye', [video, '--no-ask', '--keep', path('evidence')], 0, { CODEX_BIN: sentinel })
  assert.equal(existsSync(path('invoked')), false)
  const { stdout } = run('ffprobe', ['-v', 'error', '-show_entries', 'stream=channels,sample_rate',
    '-of', 'json', path('evidence/sound.wav')])
  assert.deepEqual(JSON.parse(stdout).streams, [{ sample_rate: '24000', channels: 1 }])
  assert.equal(readFileSync(path('evidence/frames01.jpg')).readUInt16BE(), 0xffd8)
})

test('runner requires opt-in and reports usage from an offline app-server fixture only', t => {
  const { path, dir, tool, skill } = fixture(t)
  const stub = tool('mock-server', [
    'const fs = require("node:fs")',
    'const send = obj => console.log(JSON.stringify(obj))',
    'const input = require("node:readline").createInterface({input: process.stdin})',
    'if (process.argv[2] !== "app-server") process.exit(12)',
    'input.on("line", line => {',
    '  const msg = JSON.parse(line)',
    '  fs.appendFileSync("events.jsonl", line + "\\n")',
    '  const {id, method} = msg',
    '  if (id === 899) {',
    '    send({method:"turn/completed",params:{turn:{status:"completed",id:"turn"}}})',
    '    return',
    '  }',
    '  if (id == null) return',
    '  if (method === "thread/start") send({id,result:{thread:{id:"thread"}}})',
    '  else if (method === "turn/start") {',
    '    send({id,result:{turn:{id:"turn"}}})',
    '    for (const type of ["reasoning","commandExecution","mcpToolCall","agentMessage"]) {',
    '      for (const event of ["item/started","item/completed"])',
    '        send({method:event,params:{item:{type,text:"local reply"}}})',
    '    }',
    '    for (const totalTokens of [80,125]) send({method:"thread/tokenUsage/updated",params:{tokenUsage:{total:{totalTokens}}}})',
    '    send({id:899,method:"item/fileChange/requestApproval",params:{}})',
    '  } else send({id,result:{}})',
    '})'
  ].join('\n'))
  writeFileSync(path('prompt.txt'), 'local test')
  const args = ['--cwd', dir, '--prompt-file', path('prompt.txt'), '--timing-out', path('run/timing.json'),
    '--model', 'fixture', '--effort', 'medium', '--timeout', '5', '--out', path('reply.txt')]
  const vars = { CODEX_BIN: stub }
  assert.match(skill('runner', args, 1, vars).stderr, /--ask/)
  assert.equal(existsSync(path('events.jsonl')), false)
  skill('runner', ['--ask', ...args], 0, vars)
  const events = readFileSync(path('events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(events.find(x => x.id === 899).result.decision, 'decline')
  assert.equal(events.find(x => x.method === 'turn/start').params.input[0].text, 'local test')
  const timing = read(path('run/timing.json'))
  assert.equal(timing.total_tokens, 125)
  assert.equal(timing.total_tool_calls, 2)
  assert.equal(timing.model, 'fixture')
  assert.equal(timing.effort, 'medium')
  assert.ok(timing.total_duration_seconds > 0)
  assert.equal(readFileSync(path('reply.txt'), 'utf8').trim(), 'local reply')
})

test('grade_run measures a real video, preserves eval text, and rejects defects and missing evidence', t => {
  const { path, dir, movie, image, skill } = fixture(t)
  mkdirSync(path('out/qa'), { recursive: true })
  movie('out/final.mp4', 'blue', '1280x720')
  image('out/qa/cutsheet.jpg')
  save(path('project.json'), { width: 1280, height: 720, fps: 30 })
  save(path('timing.json'), { total_duration_seconds: 12.75, total_tokens: 352, total_tool_calls: 3 })
  save(path('out/telemetry.json'), { render_sec: 0.75, effective_fps: 70 })
  const qaPath = path('out/qa/qa_report.json')
  const clean = { status: 'PASS', defects: [], max_shimmer_pct: 0.48,
    inputs: qaInputs(path('out/final.mp4'), path('project.json')), artifacts: qaArtifacts(path('out/qa/cutsheet.jpg')) }
  save(qaPath, clean)
  const evals = read(join(root, 'skill/evals/evals.json')).evals
  function grade(id: number, status = 0) {
    skill('grade_run', ['--run-dir', dir, '--eval-id', String(id)], status)
    const result = read(path('grading.json'))
    const entry = evals.find((item: {id:number}) => item.id === id)
    assert.deepEqual(result.expectations.map((e: {text:string}) => e.text), entry.expectations)
    return result
  }
  const valid = grade(1)
  assert.deepEqual(valid.summary, { pass_rate: 1, passed: 5, failed: 0, total: 5 })
  assert.equal(valid.timing.render_seconds, 0.75)
  assert.equal(valid.execution_metrics.total_tokens, 352)
  assert.equal(valid.video_metrics.has_audio, true)
  assert.equal(valid.video_metrics.fps, 30)
  assert.equal(valid.video_metrics.max_shimmer_pct, 0.48)
  assert.equal(grade(2, 2).summary.failed, 1)
  const source = '#include "vf_plugin.hpp"\nextern "C" void vf_render_frame(BLContext*, const VfFrameCtx*, const char*) {}\n'
  const hash = digest(source)
  mkdirSync(path('presets/example'), { recursive: true })
  writeFileSync(path('presets/example/part.cpp'), source)
  const preset = { name: 'example', runtime: 'cpp20', sha256: hash, deterministic: true,
    probe_count: 2, frame_hashes: [digest('a'), digest('b'), digest('c')], test_props: {},
    pixel_format: 'BGRA-premultiplied', binary_sha256: digest('recorded fixture binary') }
  save(path('presets/example/meta.json'), preset)
  save(path('presets/index.json'), { schema: 'vf-presets@1', runtime: 'cpp20',
    presets: { example: { name: 'example', sha256: hash } } })
  assert.equal(grade(2).summary.passed, 6)
  writeFileSync(path('presets/example/part.cpp'), 'void changed() {}\n')
  assert.equal(grade(2, 2).summary.failed, 1)
  save(qaPath, { ...clean, max_shimmer_pct: 3.5 })
  assert.equal(grade(3, 2).summary.failed, 1)
  save(qaPath, { status: 'DEFECT', defects: ['flash'], inputs: clean.inputs, artifacts: clean.artifacts })
  assert.equal(grade(1, 2).summary.failed, 2)
  save(qaPath, clean)
  writeFileSync(path('out/qa/cutsheet.jpg'), 'not an image')
  assert.equal(grade(1, 2).summary.failed, 1)
})

test('benchmark aggregate computes sample deviation and deltas without inventing missing scores', t => {
  const { path, skill, dir } = fixture(t)
  const cases = {
    with_skill: [[1, 8, 100, 0.5], [0.8, 12, 200, 1.5]],
    without_skill: [[0.4, 14, 250, 2], [0.6, 18, 350, 3]],
    control: [[0, null, null, null]]
  }
  for (const [name, runs] of Object.entries(cases)) {
    runs.forEach(([rate, seconds, tokens, shimmer], index) => {
      const run = path('eval-1', name, 'run-' + (index + 1))
      mkdirSync(run, { recursive: true })
      const passed = Number(rate) * 5
      save(join(run, 'grading.json'), {
        grading_scope: 'technical', expected_geometry: { width: 1280, height: 720, fps: 30 },
        expectations: Array.from({ length: 5 }, (_, i) => ({ text: 'Check ' + i, passed: i < passed })),
        summary: { pass_rate: rate, passed, failed: 5 - passed, total: 5 },
        video_metrics: { max_shimmer_pct: shimmer }, execution_metrics: { total_tokens: tokens, model: 'fixture', effort: 'high' }
      })
      save(join(run, 'timing.json'), { total_duration_seconds: seconds })
    })
  }
  skill('benchmark', ['aggregate', dir])
  const result = read(path('benchmark.json'))
  assert.equal(result.runs.length, 5)
  assert.deepEqual(result.metadata.evals_run, [1])
  const summary = result.run_summary
  assert.equal(summary.control.tokens.mean, null)
  assert.equal(summary.with_skill.pass_rate.mean, 0.9)
  assert.ok(Math.abs(summary.with_skill.pass_rate.stddev - Math.sqrt(0.02)) < 0.0001)
  assert.equal(summary.without_skill.tokens.mean, 300)
  assert.equal(summary.delta.comparison, 'with_skill - without_skill')
  for (const [key, expected] of Object.entries({pass_rate: 0.4, time_seconds: -6, tokens: -150, max_shimmer_pct: -1.5})) {
    assert.equal(Number(summary.delta[key]), expected)
  }
  const md = readFileSync(path('benchmark.md'), 'utf8')
  assert.ok(md.includes('90.0% ± 14.1%') && md.includes('50.0% ± 14.1%'))
  assert.ok(md.includes('| pass_rate | 2 | +40.0 pp |'))
  assert.ok(md.includes('| time_seconds | 2 | -6.000 |'))
  assert.ok(md.includes('| tokens | 2 | -150 |'))
  assert.ok(md.includes('| max_shimmer_pct | 2 | -1.500 |'))
})

test('blind benchmark decodes both candidates and strips identifying titles', t => {
  const { path, movie, skill, run } = fixture(t)
  const red = movie('red.mp4')
  const blue = movie('blue.mp4', 'blue')
  skill('benchmark', ['blind', red, blue, '--out', path('blind'), '--seed', '1'])
  const key = read(path('blind/blind_key.json')).mapping
  assert.deepEqual(Object.keys(key).sort(), ['A', 'B'])
  assert.deepEqual([key.A.source, key.B.source].sort(), ['blue.mp4', 'red.mp4'])
  for (const label of ['A', 'B']) {
    const candidate = path('blind/candidate_' + label)
    assert.deepEqual(readdirSync(candidate).sort(), ['frames.jpg', 'video.mp4'])
    const info = run('ffprobe', ['-v', 'error', '-show_entries', 'format_tags=title',
      '-of', 'json', join(candidate, 'video.mp4')])
    assert.equal(JSON.parse(info.stdout).format?.tags?.title, undefined)
    const sample = path('sample.rgb')
    const take = (name: string) => {
      const args = ['-v', 'error', '-y', '-i', join(candidate, name), '-vf', 'crop=2:2:20:20,format=rgb24',
        '-frames:v', '1', '-f', 'rawvideo', sample]
      run('ffmpeg', args)
      const rgb = readFileSync(sample)
      assert.equal(rgb.length, 12)
      assert.equal(rgb[0] > rgb[2], key[label].source === 'red.mp4')
    }
    take('frames.jpg')
    take('video.mp4')
  }
})

test('a stale passing report cannot override a fresh native QA defect', t => {
  const { path, dir, movie, image, skill, tool } = fixture(t)
  mkdirSync(path('out/qa'), { recursive:true })
  movie('out/final.mp4', 'red', '1280x720')
  image('out/qa/cutsheet.jpg')
  save(path('project.json'), { width: 1280, height: 720, fps: 30 })
  const report = path('out/qa/qa_report.json')
  save(report, { status: 'PASS', defects: [], max_shimmer_pct: 0 })
  utimesSync(report, 1, 1)
  const mock = tool('native-qa', [
    'const fs = require("node:fs")',
    'const args = process.argv.slice(2)',
    'if (args[0] !== "qa" || !args.includes("--video") || !args.includes("--project")) process.exit(1)',
    'const file = require("node:path").join(args[args.indexOf("--out")+1], "qa_report.json")',
    'const hash = file => require("node:crypto").createHash("sha256").update(fs.readFileSync(file)).digest("hex")',
    'const inputs = {video_sha256:hash(args[args.indexOf("--video")+1]),project_sha256:hash(args[args.indexOf("--project")+1])}',
    'const artifacts = {cutsheet_sha256:hash(require("node:path").join(args[args.indexOf("--out")+1],"cutsheet.jpg"))}',
    'fs.writeFileSync(file,JSON.stringify({status:"DEFECT",defects:["flash"],max_shimmer_pct:0.2,inputs,artifacts}))',
    'process.exit(2)'
  ].join('\n'))
  skill('grade_run', ['--run-dir', dir, '--eval-id', '1'], 2, { VU_CORE_BIN: mock })
  const result = read(path('grading.json'))
  assert.equal(result.summary.failed, 1)
  assert.deepEqual(result.video_metrics.defects, ['flash'])
})
