import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { aggregateBenchmark } from '../../skill/scripts/benchmark.ts'
import { fixture, save } from './fixtures.ts'

function graded(root: string, task: number, config: string, run: number, passed: number, extra: Record<string, unknown> = {}) {
  const path = join(root, 'eval-' + task, config, 'run-' + run)
  mkdirSync(path, { recursive: true })
  save(join(path, 'grading.json'), {
    eval_id: task, eval_name: 'Task ' + task, grading_scope: 'technical',
    expected_geometry: { width: 1280, height: 720, fps: 30 },
    execution_metrics: { model: 'recorded-model', effort: 'high' },
    expectations: Array.from({ length: 5 }, (_, i) => ({ text: 'Check ' + i, passed: i < passed })),
    summary: { passed, failed: 5 - passed, total: 5, pass_rate: passed / 5 },
    ...extra
  })
}

test('benchmark differences use matching task/run pairs and expose excluded trials', t => {
  const { dir } = fixture(t)
  graded(dir, 1, 'with_skill', 1, 5)
  graded(dir, 1, 'without_skill', 1, 2)
  for (let i = 1; i <= 4; i++) graded(dir, 2, 'with_skill', i, 0)
  graded(dir, 3, 'without_skill', 1, 5)
  const result = aggregateBenchmark(dir)
  // The old pooled subtraction was 0.2 - 0.7 = -0.5, reversing the paired result.
  assert.equal(Number(result.run_summary.delta.pass_rate), .6)
  assert.equal(result.comparison.pairs.length, 1)
  assert.equal(result.comparison.excluded.length, 5)
  assert.equal(result.comparison.metrics.pass_rate.count, 1)
  assert.deepEqual(result.comparison.pairs[0].key, 'eval-1/run-1')
  assert.ok(result.notes.some((s: string) => s.includes('unpaired')))
})

test('benchmark refuses a causal-looking delta for incompatible or unknown controls', t => {
  const { dir } = fixture(t)
  const mismatches = [
    { execution_metrics: { model: 'different-model', effort: 'high' } },
    { execution_metrics: { model: 'recorded-model', effort: 'max' } },
    { execution_metrics: { model: 'default', effort: 'high' } },
    { execution_metrics: {} },
    { expected_geometry: { width: 720, height: 1280, fps: 30 } },
    { grading_scope: null },
    { expectations: [{ text: 'An unrelated check', passed: true }] },
    { eval_name: 'Changed task' }
  ]
  mismatches.forEach((extra, i) => {
    graded(dir, 1, 'with_skill', i + 1, 5)
    graded(dir, 1, 'without_skill', i + 1, 5, extra)
  })
  const result = aggregateBenchmark(dir, 'video-unleashed', 'display-only-label')
  assert.equal(result.comparison.status, 'no_compatible_pairs')
  assert.equal(result.comparison.pairs.length, 0)
  assert.equal(result.comparison.excluded.length, mismatches.length)
  assert.equal(result.run_summary.delta.pass_rate, null)
  assert.equal(result.run_summary.with_skill.pass_rate.mean, 1)
  assert.ok(result.comparison.excluded.every((p: { reasons: string[] }) => p.reasons.length))
  assert.ok(result.notes.some((s: string) => s.includes('editorial')))
})

test('benchmark metric deltas require measurements on both sides of each pair', t => {
  const { dir } = fixture(t)
  graded(dir, 1, 'with_skill', 1, 5, { timing: { total_duration_seconds: 10 } })
  graded(dir, 1, 'without_skill', 1, 5)
  graded(dir, 1, 'with_skill', 2, 5, { timing: { total_duration_seconds: 30 } })
  graded(dir, 1, 'without_skill', 2, 5, { timing: { total_duration_seconds: 20 } })
  const result = aggregateBenchmark(dir)
  assert.equal(Number(result.run_summary.delta.time_seconds), 10)
  assert.equal(result.comparison.metrics.time_seconds.count, 1)
  assert.equal(result.comparison.metrics.pass_rate.count, 2)
  assert.equal(result.comparison.metrics.tokens.count, 0)
  assert.equal(result.run_summary.delta.tokens, null)
})

test('benchmark keeps legacy metadata-poor runs descriptive and never fills controls from --model', t => {
  const { dir } = fixture(t)
  for (const config of ['with_skill', 'without_skill']) {
    graded(dir, 1, config, 1, 5, { execution_metrics: {}, expected_geometry: null, expectations: [] })
  }
  const result = aggregateBenchmark(dir, 'video-unleashed', 'claimed-model')
  assert.equal(result.run_summary.delta.pass_rate, null)
  assert.equal(result.comparison.excluded.length, 1)
  assert.equal(result.metadata.executor_model, '')
  assert.equal(result.metadata.model_label, 'claimed-model')
})

test('benchmark compares expected geometry and check identities independently of JSON/list order', t => {
  const { dir } = fixture(t)
  graded(dir, 1, 'with_skill', 1, 5)
  graded(dir, 1, 'without_skill', 1, 4, {
    expected_geometry: { fps: 30, height: 720, width: 1280, source: { width: 'eval' } },
    expectations: Array.from({ length: 5 }, (_, i) => ({ text: 'Check ' + (4 - i), passed: i > 0 }))
  })
  const result = aggregateBenchmark(dir)
  assert.equal(result.comparison.pairs.length, 1)
  assert.equal(Number(result.run_summary.delta.pass_rate), .2)
})

test('benchmark pairs QA pass rates only under the same recorded effective policy', t => {
  const { dir } = fixture(t)
  const policy = (fail_on: string[], audio_required = false) => ({
    qa_status_scope: 'technical_and_explicit_expectations', qa_expectations: { fail_on, audio_required }
  })
  const expectations = Array.from({ length: 5 }, (_, i) => ({
    text: i === 0 ? 'vf qa passes with zero defects' : 'Check ' + i, passed: true
  }))
  const variants = [
    [policy([]), policy(['static_hold'])],
    [policy([]), {}],
    [policy(['flash', 'static_hold']), policy(['static_hold', 'flash'])],
    [policy([], true), policy([], false)]
  ]
  variants.forEach(([left, right], i) => {
    graded(dir, 1, 'with_skill', i + 1, 5, { expectations, video_metrics: left })
    graded(dir, 1, 'without_skill', i + 1, 5, { expectations, video_metrics: right })
  })
  const result = aggregateBenchmark(dir)
  assert.deepEqual(result.comparison.pairs.map(pair => pair.key), ['eval-1/run-3'])
  assert.equal(result.comparison.excluded.length, 3)
  assert.ok(result.comparison.excluded.every(pair => pair.reasons.some(reason => reason.includes('QA policy'))))
})
