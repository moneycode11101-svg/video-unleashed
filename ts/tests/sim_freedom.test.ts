import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fixture, read, save } from './fixtures.ts'

const tasteWarnings = new Set(['meme_duration', 'ppt_streak', 'sfx_gap'])

test('technical preflight treats long custom scenes and deliberate silence as composition choices', t => {
  const { path, cli } = fixture(t)
  const source = path('project.json'), output = path('report.json')
  const project = {
    width: 3840, height: 2160, fps: 120,
    shots: [
      { type: 'preset', preset_name: 'custom_motion', start: 0, end: 45, subtitles: false },
      { type: 'preset', preset_name: 'custom_motion', start: 45, end: 60, subtitles: false }
    ]
  }
  save(source, project)
  cli(['sim', source, '--out', output])
  const long = read(output)
  assert.equal(long.sim_score, 100)
  assert.equal(long.score_scope, 'technical_preflight')
  assert.equal(long.duration_sec, 60)
  assert.deepEqual(long.composition.by_type, [{ type: 'preset', shot_count: 2, duration_sec: 60 }])
  assert.deepEqual(long.sfx, { timing_basis: 'declared', events: [], declared_spans: [] })
  assert.ok(long.warnings.every((row: {code:string}) => !tasteWarnings.has(row.code)))
  assert.equal(Object.hasOwn(long, 'ppt_sec'), false)
  assert.equal(Object.hasOwn(long, 'ppt_ratio'), false)

  save(source, { ...project, shots: [{ ...project.shots[0], end: 2 }] })
  cli(['sim', source, '--out', output])
  assert.equal(read(output).sim_score, long.sim_score)
})

test('long memes and low-resolution source diagnostics do not become aesthetic penalties', t => {
  const { path, image, cli } = fixture(t)
  image('pixel-art.png')
  const source = path('project.json')
  const project = {
    shots: [{ type: 'meme', src: 'pixel-art.png', start: 0, end: 30, subtitles: false }]
  }
  save(source, project)
  const long = JSON.parse(cli(['sim', source]).stdout)
  assert.equal(long.sim_score, 100)
  assert.ok(long.warnings.some((row: {code:string}) => row.code === 'low_resolution'))
  assert.ok(long.warnings.every((row: {code:string}) => !tasteWarnings.has(row.code)))
  assert.deepEqual(long.composition.by_type, [{ type: 'meme', shot_count: 1, duration_sec: 30 }])

  save(source, { ...project, shots: [{ ...project.shots[0], end: 1 }] })
  const short = JSON.parse(cli(['sim', source]).stdout)
  assert.equal(short.sim_score, long.sim_score)
  assert.deepEqual(short.warnings, long.warnings)
})

test('technical preflight still reports invalid geometry, assets, timeline and caption overflow', t => {
  const { path, cli } = fixture(t)
  const source = path('project.json')
  save(source, {
    width: 1279, height: 720, fps: 30,
    subtitles: [{ start: 2, end: 1, text: 'A'.repeat(400) }],
    shots: [
      { type: 'image', src: 'missing.png', start: 0, end: 1 },
      { type: 'bg', start: 1.25, end: 3 },
      { type: 'bg', start: 2.9, end: 4 }
    ]
  })
  const report = JSON.parse(cli(['sim', source]).stdout)
  assert.equal(report.score_scope, 'technical_preflight')
  assert.ok(report.sim_score >= 0 && report.sim_score < 100)
  const codes = new Set(report.warnings.map((row: {code:string}) => row.code))
  for (const code of ['invalid_geometry', 'missing_asset', 'shot_gap', 'shot_overlap',
    'invalid_caption_timing', 'caption_overflow']) assert.ok(codes.has(code), code)
})

test('SFX statistics describe declared events and merge timed spans without guessing source duration', t => {
  const { path, tone, cli } = fixture(t)
  tone('tap.wav')
  const source = path('project.json')
  const project = {
    shots: [
      { type: 'bg', start: 0, end: 10, subtitles: false },
      { type: 'preset', preset_name: 'custom_motion', start: 10, end: 30, subtitles: false }
    ],
    sfx: [
      { src: 'tap.wav', start: 10, end: 40 },
      { src: 'tap.wav', at: 3, end: 6 },
      { src: 'tap.wav', start: 2, duration: 2 },
      { src: 'tap.wav', start: 8 },
      { src: 'tap.wav', start: 12, duration: 1, volume: 0 }
    ]
  }
  save(source, project)
  const report = JSON.parse(cli(['sim', source]).stdout)
  assert.equal(report.sim_score, 100)
  assert.deepEqual(report.composition.by_type, [
    { type: 'bg', shot_count: 1, duration_sec: 10 },
    { type: 'preset', shot_count: 1, duration_sec: 20 }
  ])
  assert.deepEqual(report.sfx, {
    timing_basis: 'declared',
    events: [
      { src: 'tap.wav', start: 2, end: 4 },
      { src: 'tap.wav', start: 3, end: 6 },
      { src: 'tap.wav', start: 8, end: null },
      { src: 'tap.wav', start: 10, end: 30 }
    ],
    declared_spans: [{ start: 2, end: 6 }, { start: 10, end: 30 }]
  })
  save(source, { ...project, sfx: [{ src: 'missing.wav', start: 2 }] })
  const missing = JSON.parse(cli(['sim', source]).stdout)
  assert.ok(missing.sim_score < report.sim_score)
  assert.ok(missing.warnings.some((row: {code:string}) => row.code === 'missing_asset'))
})
