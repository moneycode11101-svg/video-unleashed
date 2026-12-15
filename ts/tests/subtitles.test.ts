import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compilePlan, toTsv, validateProject } from '../src/plan.ts'
import { simulate } from '../src/sim.ts'
import { fixture, save } from './fixtures.ts'

test('project subtitle defaults and explicit shot overrides survive planning and match preflight', t => {
  const { dir, path } = fixture(t)
  const text = 'Long spoken caption. '.repeat(100)
  const shots = [{ type: 'bg', start: 0, end: 1, narration: text }, { type: 'bg', start: 1, end: 2, narration: text }]
  const inspect = (subtitles: boolean | undefined, first?: boolean, second?: boolean) => {
    const spec = { subtitles, shots: [{ ...shots[0], subtitles: first }, { ...shots[1], subtitles: second }] }
    validateProject(spec, dir)
    save(path('project.json'), spec)
    return simulate(path('project.json'))
  }
  assert.equal(inspect(false).sim_score, 100)
  for (const value of [undefined, true])
    assert.deepEqual(inspect(value).warnings.filter(row => row.code === 'caption_overflow').map(row => row.shot), [1, 2])
  assert.deepEqual(inspect(false, undefined, true).warnings.filter(row => row.code === 'caption_overflow').map(row => row.shot), [2])
  assert.equal(inspect(true, false, false).sim_score, 100)
  const project = { subtitles: false, shots: [{ ...shots[0], subtitles: true }, shots[1]] }
  toTsv(project, path('shots.tsv'))
  const compiled = compilePlan(path('shots.tsv'), { rebind: true })
  assert.equal(compiled.subtitles, false)
  assert.equal(compiled.shots[0].subtitles, true)
  assert.equal(compiled.shots[1].subtitles, undefined)
})

test('timed subtitle arrays remain cues and only enabled shot intervals produce width warnings', t => {
  const { path } = fixture(t)
  const shots = [{ type: 'bg', start: 0, end: 1 }, { type: 'bg', start: 1, end: 2 }]
  const cues = [{ start: 0, end: 1, text: 'Long timed cue. '.repeat(100) }, { start: 1, end: 2, text: 'Short cue' }]
  const inspect = (spec: object) => { save(path('project.json'), spec); return simulate(path('project.json')).warnings }
  const visible = inspect({ shots, subtitles: cues })
  assert.equal(visible.filter(row => row.code === 'caption_overflow').length, 1)
  assert.deepEqual(visible, inspect({ shots, lines: cues }))
  assert.equal(inspect({ shots, subtitles: false, lines: cues }).filter(row => row.code === 'caption_overflow').length, 0)
  assert.equal(inspect({ shots: [shots[0], { ...shots[1], subtitles: true }], subtitles: false, lines: cues })
    .filter(row => row.code === 'caption_overflow').length, 0)
  assert.deepEqual(visible, inspect({ shots: [{ ...shots[0], subtitles: true }, shots[1]], subtitles: false, lines: cues }))
  assert.equal(inspect({ shots: [{ ...shots[0], subtitles: true, caption: false }, shots[1]], subtitles: false, lines: cues })
    .filter(row => row.code === 'caption_overflow').length, 0)
})

test('caption defaults preserve title diagnostics and invalid source timing evidence', t => {
  const { path } = fixture(t)
  save(path('project.json'), { subtitles: false,
    lines: [{ start: .8, end: .2, text: 'Disabled caption. '.repeat(100) }],
    shots: [{ type: 'head', start: 0, end: 1, text: 'Visible title. '.repeat(100) }] })
  const warnings = simulate(path('project.json')).warnings.map(row => row.code)
  assert.ok(warnings.includes('head_overflow'))
  assert.ok(warnings.includes('invalid_caption_timing'))
  assert.ok(!warnings.includes('caption_overflow'))
})
