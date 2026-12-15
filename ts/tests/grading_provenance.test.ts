import assert from 'node:assert/strict'
import { existsSync, mkdirSync, statSync, utimesSync } from 'node:fs'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { fixture, qaArtifacts, qaInputs, read, save } from './fixtures.ts'

function runWithEvidence(t: TestContext) {
  const run = fixture(t)
  const { path, movie, image, tool } = run
  mkdirSync(path('out/qa'), { recursive: true })
  movie('out/final.mp4')
  image('out/qa/cutsheet.jpg')
  save(path('project.json'), { width: 160, height: 90, fps: 30 })
  const report = path('out/qa/qa_report.json')
  const inputs = qaInputs(path('out/final.mp4'), path('project.json'))
  // Synthetic detector receipts test binding; native tests exercise detection.
  save(report, { status: 'PASS', defects: [], max_shimmer_pct: 0, inputs, artifacts: qaArtifacts(path('out/qa/cutsheet.jpg')) })
  const core = tool('unavailable-qa', 'require("node:fs").writeFileSync("qa-invoked", "yes"); process.exit(1)')
  return { ...run, report, inputs, core }
}

test('a QA cache hit follows matching bytes even when timestamps change', t => {
  const { path, dir, skill, core } = runWithEvidence(t)
  for (const name of ['out/final.mp4', 'project.json']) utimesSync(path(name), new Date(), new Date())
  skill('grade_run', ['--run-dir', dir], 0, { VU_CORE_BIN: core })
  assert.equal(existsSync(path('qa-invoked')), false)
  assert.equal(read(path('grading.json')).summary.failed, 0)
})

test('replacing video bytes with an older mtime cannot reuse a passing QA report', t => {
  const { path, dir, skill, core, movie, report } = runWithEvidence(t)
  const before = statSync(path('out/final.mp4'))
  movie('out/final.mp4', 'blue')
  utimesSync(path('out/final.mp4'), before.atime, before.mtime)
  const saved = read(report)
  assert.notEqual(saved.inputs.video_sha256, qaInputs(path('out/final.mp4')).video_sha256)
  skill('grade_run', ['--run-dir', dir], 2, { VU_CORE_BIN: core })
  assert.equal(existsSync(path('qa-invoked')), true)
  assert.equal(read(path('grading.json')).expectations.find((e: { text: string }) => e.text === 'vf qa passes with zero defects').passed, false)
})

test('project replacement with preserved mtime invalidates QA independently of the video', t => {
  const { path, dir, skill, core } = runWithEvidence(t)
  const before = statSync(path('project.json'))
  save(path('project.json'), { width: 160, height: 90, fps: 30, subtitles: false })
  utimesSync(path('project.json'), before.atime, before.mtime)
  skill('grade_run', ['--run-dir', dir], 2, { VU_CORE_BIN: core })
  assert.equal(existsSync(path('qa-invoked')), true)
  const grade = read(path('grading.json'))
  assert.deepEqual(grade.expectations.filter((e: { passed: boolean }) => !e.passed).map((e: { text: string }) => e.text), [
    'vf qa passes with zero defects', 'Visual cut sheet (cutsheet.jpg) was generated for inspection'
  ])
})

test('legacy QA reports and fresh unbound native responses cannot supply a passing grade', t => {
  const { path, dir, skill, report, tool } = runWithEvidence(t)
  save(report, { status: 'PASS', defects: [], max_shimmer_pct: 0 })
  const core = tool('unbound-qa', [
    'const fs=require("node:fs"), path=require("node:path"), a=process.argv.slice(2)',
    'fs.writeFileSync("qa-invoked", "yes")',
    'fs.writeFileSync(path.join(a[a.indexOf("--out")+1],"qa_report.json"),JSON.stringify({status:"PASS",defects:[],max_shimmer_pct:0}))'
  ].join('\n'))
  skill('grade_run', ['--run-dir', dir], 2, { VU_CORE_BIN: core })
  assert.equal(existsSync(path('qa-invoked')), true)
  const grade = read(path('grading.json'))
  const check = grade.expectations.find((e: { text: string }) => e.text === 'vf qa passes with zero defects')
  assert.equal(check.passed, false)
  assert.match(check.evidence, /not bound to the current source bytes/)
})

test('a replacement valid JPEG cannot satisfy the source-bound cut-sheet expectation', t => {
  const { path, dir, skill, core, media } = runWithEvidence(t)
  media('-f', 'lavfi', '-i', 'color=c=blue:s=40x32:d=0.1', '-frames:v', '1', '-threads', '1', path('out/qa/cutsheet.jpg'))
  skill('grade_run', ['--run-dir', dir], 2, { VU_CORE_BIN: core })
  assert.equal(existsSync(path('qa-invoked')), false)
  const grade = read(path('grading.json'))
  assert.equal(grade.summary.failed, 1)
  const check = grade.expectations.find((e: { text: string }) => e.text === 'Visual cut sheet (cutsheet.jpg) was generated for inspection')
  assert.equal(check.passed, false)
  assert.match(check.evidence, /stale/)
})
