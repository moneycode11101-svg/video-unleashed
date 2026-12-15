import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { fixture, qaArtifacts, qaInputs, read, save } from './fixtures.ts'

function silentRun(t: TestContext) {
  const run = fixture(t)
  const { path, media, image } = run
  mkdirSync(path('out/qa'), { recursive: true })
  media('-f', 'lavfi', '-i', 'color=c=blue:s=160x90:r=30:d=0.3',
    '-an', '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '1', path('out/final.mp4'))
  image('out/qa/cutsheet.jpg')
  const geometry = { width: 160, height: 90, fps: 30 }
  save(path('project.json'), geometry)
  // Detector output is a fixture; the native QA test exercises actual detection.
  const report = { status: 'PASS', exit_code: 0, defects: [], max_shimmer_pct: 9,
    status_scope: 'technical_and_explicit_expectations',
    review_findings: ['static_hold', 'shimmer_flicker', 'no_audio_stream'],
    expectations: { fail_on: [], audio_required: false, audio_basis: [] } }
  const qa = (extra: Record<string, unknown> = {}) => save(path('out/qa/qa_report.json'), {
    ...report, inputs: qaInputs(path('out/final.mp4'), path('project.json')),
    artifacts: qaArtifacts(path('out/qa/cutsheet.jpg')), ...extra
  })
  qa()
  return { ...run, qa, geometry }
}

test('generic grading preserves context findings without silently imposing motion or audio taste', t => {
  const { path, dir, skill } = silentRun(t)
  skill('grade_run', ['--run-dir', dir])
  const grade = read(path('grading.json'))
  assert.equal(grade.summary.failed, 0)
  assert.equal(grade.video_metrics.has_audio, false)
  assert.equal(grade.video_metrics.max_shimmer_pct, 9)
  assert.deepEqual(grade.video_metrics.review_findings, ['static_hold', 'shimmer_flicker', 'no_audio_stream'])
  assert.equal(grade.video_metrics.qa_status_scope, 'technical_and_explicit_expectations')
  assert.equal(grade.creative_review.status, 'pending')
  assert.ok(!grade.expectations.some((row: { text: string }) => row.text.includes('shimmer') || row.text.includes('audio streams')))
})

test('named eval expectations still enforce audio and a specific shimmer threshold', t => {
  const { path, dir, skill, geometry } = silentRun(t)
  save(path('evals.json'), { evals: [{ id: 95, output_geometry: geometry, expectations: [
    'Output MP4 exists with valid video and audio streams', 'Frame-to-frame shimmer stays below 3.5%'
  ] }] })
  skill('grade_run', ['--run-dir', dir, '--evals', path('evals.json'), '--eval-id', '95'], 2)
  const grade = read(path('grading.json'))
  assert.equal(grade.summary.failed, 2)
  assert.equal(grade.creative_review.status, 'pending')
})

test('generic grading requires explicitly declared audio and retains technical failures', t => {
  const { path, dir, skill, geometry, qa } = silentRun(t)
  save(path('project.json'), { ...geometry, voice_wav: 'narration.wav' })
  qa()
  skill('grade_run', ['--run-dir', dir], 2)
  let grade = read(path('grading.json'))
  assert.equal(grade.summary.failed, 1)
  assert.match(grade.expectations.find((row: { passed: boolean }) => !row.passed).text, /audio streams/)
  save(path('project.json'), { ...geometry, voice_wav: null, bgm: [], sfx: [] })
  qa({ status: 'DEFECT', exit_code: 2, defects: ['project_cadence'] })
  skill('grade_run', ['--run-dir', dir], 2)
  grade = read(path('grading.json'))
  assert.equal(grade.summary.failed, 1)
  assert.deepEqual(grade.video_metrics.defects, ['project_cadence'])
})
