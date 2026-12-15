import assert from 'node:assert/strict'
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { delimiter, dirname } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { digest, fixture, qaArtifacts, qaInputs, read, save } from './fixtures.ts'

const geometryCheck = 'Video geometry matches requested output'
const presetCheck = 'At least one deterministic native C++20 preset is registered with SHA-256'
const portrait = { width: 160, height: 288, fps: 120 }

function portraitRun(t: TestContext) {
  const run = fixture(t)
  const { path, media, image } = run
  mkdirSync(path('out/qa'), { recursive: true })
  media('-f', 'lavfi', '-i', 'color=c=blue:s=160x288:r=120:d=0.125',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=0.125',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '1', '-c:a', 'aac', path('out/final.mp4'))
  image('out/qa/cutsheet.jpg')
  const clean = () => save(path('out/qa/qa_report.json'), { status: 'PASS', defects: [], max_shimmer_pct: 0,
    inputs: qaInputs(path('out/final.mp4'), path('project.json')), artifacts: qaArtifacts(path('out/qa/cutsheet.jpg')) })
  save(path('project.json'), portrait)
  clean()
  return { ...run, clean }
}

test('generic grading uses declared portrait/high-fps geometry and leaves creative judgment pending', t => {
  const { path, dir, skill, clean } = portraitRun(t)
  skill('grade_run', ['--run-dir', dir])
  const grade = read(path('grading.json'))
  assert.deepEqual(grade.expected_geometry, { ...portrait,
    source: { width: 'project', height: 'project', fps: 'project' } })
  assert.equal(grade.summary.failed, 0)
  assert.equal(grade.video_metrics.fps, 120)
  assert.equal(grade.grading_scope, 'technical')
  assert.deepEqual(grade.creative_review, { status: 'pending', criteria: [] })
  assert.ok(!Object.hasOwn(grade.creative_review, 'score'))

  save(path('project.json'), { width: 320, height: 576, fps: 120 })
  clean()
  skill('grade_run', ['--run-dir', dir], 2)
  const mismatch = read(path('grading.json'))
  assert.equal(mismatch.summary.failed, 1)
  assert.equal(mismatch.expectations.find((row: {text:string}) => row.text === geometryCheck).passed, false)

  rmSync(path('project.json'))
  skill('grade_run', ['--run-dir', dir], 2)
  assert.deepEqual(read(path('grading.json')).expected_geometry,
    { width: 1280, height: 720, fps: 30, source: { width: 'default', height: 'default', fps: 'default' } })
})

test('eval targets cannot be lowered by the produced project and explicit overrides have field-level precedence', t => {
  const { path, dir, skill } = portraitRun(t)
  const criteria = ['The motion phase agrees with the narration.']
  save(path('evals.json'), { evals: [{ id: 91, name: 'declared-target',
    output_geometry: { width: 320, height: 576, fps: 120 },
    review_criteria: criteria, expectations: [geometryCheck] }] })
  const args = ['--run-dir', dir, '--evals', path('evals.json'), '--eval-id', '91']
  skill('grade_run', args, 2)
  const failed = read(path('grading.json'))
  assert.equal(failed.summary.failed, 1)
  assert.deepEqual(failed.expected_geometry, { width: 320, height: 576, fps: 120,
    source: { width: 'eval', height: 'eval', fps: 'eval' } })
  assert.deepEqual(failed.creative_review, { status: 'pending', criteria })

  skill('grade_run', [...args, '--width', '160', '--height', '288'])
  const overridden = read(path('grading.json'))
  assert.equal(overridden.summary.failed, 0)
  assert.deepEqual(overridden.expected_geometry, { ...portrait,
    source: { width: 'override', height: 'override', fps: 'eval' } })
  assert.equal(overridden.creative_review.status, 'pending')
})

test('older evals retain their fixed target and explicit format overrides update the expectation label', t => {
  const { path, dir, skill } = portraitRun(t)
  const legacyLabel = 'Video geometry matches 1280x720 at 30fps default'
  save(path('evals.json'), { evals: [{ id: 92, expectations: [legacyLabel] }] })
  const args = ['--run-dir', dir, '--evals', path('evals.json'), '--eval-id', '92']
  skill('grade_run', args, 2)
  const original = read(path('grading.json'))
  assert.equal(original.expectations[0].text, legacyLabel)
  assert.deepEqual(original.expected_geometry, { width: 1280, height: 720, fps: 30,
    source: { width: 'default', height: 'default', fps: 'default' } })

  skill('grade_run', [...args, '--width', '160', '--height', '288', '--fps', '120'])
  const updated = read(path('grading.json'))
  assert.equal(updated.summary.failed, 0)
  assert.equal(updated.expectations[0].text, 'Video geometry matches 160x288 at 120fps')
  assert.deepEqual(updated.expected_geometry.source, { width: 'override', height: 'override', fps: 'override' })
})

test('grading rejects contradictory or invalid eval targets without writing a grade', t => {
  const { path, dir, skill } = portraitRun(t)
  for (const [target, expectations, error] of [
    [{ width: 160 }, [geometryCheck], /Invalid eval output_geometry/],
    [{ ...portrait, fps: 241 }, [geometryCheck], /Invalid eval output_geometry/],
    [portrait, ['Video geometry matches 1280x720 at 30fps default'], /differs from eval output_geometry/],
    [portrait, [geometryCheck, 'Video geometry matches 160x288 at 120fps'], /Duplicate geometry/]
  ] as const) {
    save(path('evals.json'), { evals: [{ id: 93, output_geometry: target, expectations }] })
    const result = skill('grade_run', ['--run-dir', dir, '--evals', path('evals.json'), '--eval-id', '93'], 1)
    assert.match(result.stderr, error)
    assert.equal(existsSync(path('grading.json')), false)
  }
})

function presetRun(t: TestContext) {
  const run = fixture(t)
  const { path, dir, skill } = run
  mkdirSync(path('presets/custom'), { recursive: true })
  save(path('evals.json'), { evals: [{ id: 94, require_custom_preset: true, expectations: [presetCheck] }] })
  const source = '#include "vf_plugin.hpp"\nextern "C" void vf_render_frame(BLContext*, const VfFrameCtx*, const char*) {}\n'
  // Synthetic receipt fixtures exercise evidence validation only. Their
  // binary bytes must never be loaded or executed by the grader.
  const binary = Buffer.from('native binary digest fixture; not executable')
  const meta = { name: 'custom', runtime: 'cpp20', sha256: digest(source), deterministic: true,
    probe_count: 2, frame_hashes: [digest('first probe frame'), digest('middle probe frame'), digest('last probe frame')],
    test_props: {}, pixel_format: 'BGRA-premultiplied', binary_sha256: digest(binary) }
  const index = { schema: 'vf-presets@1', runtime: 'cpp20',
    presets: { custom: { name: 'custom', sha256: meta.sha256 } } }
  const record = (metadata: unknown = meta, registry: unknown = index) => {
    save(path('presets/custom/meta.json'), metadata)
    save(path('presets/index.json'), registry)
  }
  writeFileSync(path('presets/custom/part.cpp'), source)
  record()
  const args = ['--run-dir', dir, '--evals', path('evals.json'), '--eval-id', '94']
  const grade = (status = 0) => {
    skill('grade_run', args, status)
    return read(path('grading.json'))
  }
  return { ...run, source, binary, meta, index, record, grade,
    library: path('presets/custom', process.platform === 'darwin' ? 'part.dylib' : 'part.so') }
}

test('native custom-preset grading requires a complete native receipt and matching C++ source', t => {
  const { path, source, meta, index, record, grade } = presetRun(t)
  rmSync(path('presets/custom/part.cpp'))
  const python = 'def render_frame(ctx, frame): pass\n'
  writeFileSync(path('presets/custom/part.py'), python)
  record({ ...meta, sha256: digest(python) }, { ...index,
    presets: { custom: { name: 'custom', sha256: digest(python) } } })
  assert.equal(grade(2).summary.failed, 1)

  writeFileSync(path('presets/custom/part.cpp'), source)
  record({ sha256: meta.sha256, deterministic: true })
  assert.equal(grade(2).summary.failed, 1)
  record()
  const valid = grade()
  assert.equal(valid.summary.passed, 1)
  assert.match(valid.expectations[0].evidence, /receipt records 2 probes and 3 sampled frame hashes/)
  assert.match(valid.expectations[0].evidence, /grader did not execute preset code/)
  writeFileSync(path('presets/custom/part.cpp'), source + '// changed\n')
  assert.equal(grade(2).summary.failed, 1)
  writeFileSync(path('presets/custom/part.cpp'), '')
  record({ ...meta, sha256: digest('') }, { ...index,
    presets: { custom: { name: 'custom', sha256: digest('') } } })
  assert.equal(grade(2).summary.failed, 1)
})

test('malformed native registry or probe receipts cannot count as verified registration', t => {
  const { meta, index, record, grade } = presetRun(t)
  for (const [label, metadata, registry] of [
    ['registry schema', meta, { runtime: 'cpp20', presets: index.presets }],
    ['registry runtime', meta, { ...index, runtime: 'python' }],
    ['entry name', meta, { ...index, presets: { custom: { ...index.presets.custom, name: 'wrong' } } }],
    ['metadata name', { ...meta, name: 'wrong' }, index],
    ['metadata runtime', { ...meta, runtime: 'python' }, index],
    ['source digest', { ...meta, sha256: digest('different source') }, index],
    ['deterministic result', { ...meta, deterministic: false }, index],
    ['independent probes', { ...meta, probe_count: 1 }, index],
    ['frame count', { ...meta, frame_hashes: meta.frame_hashes.slice(0, 2) }, index],
    ['frame digest', { ...meta, frame_hashes: ['not a digest', ...meta.frame_hashes.slice(1)] }, index],
    ['pixel format', { ...meta, pixel_format: 'RGBA' }, index],
    ['test properties', { ...meta, test_props: [] }, index],
    ['binary receipt', { ...meta, binary_sha256: undefined }, index],
    ['binary digest', { ...meta, binary_sha256: 'not a digest' }, index]
  ] as const) {
    record(metadata, registry)
    assert.equal(grade(2).summary.failed, 1, label)
  }
})

test('native registration receipts verify a present platform binary without executing it', t => {
  const { path, library, binary, meta, record, grade } = presetRun(t)
  assert.match(grade().expectations[0].evidence, /platform binary absent/)
  writeFileSync(library, binary)
  assert.match(grade().expectations[0].evidence, /local binary SHA-256 matches/)
  writeFileSync(library, 'changed binary')
  assert.equal(grade(2).summary.failed, 1)
  writeFileSync(library, '')
  record({ ...meta, binary_sha256: digest('') })
  assert.equal(grade(2).summary.failed, 1)
  rmSync(library)
  const target = path('elsewhere.so')
  writeFileSync(target, binary)
  symlinkSync(target, library)
  record()
  assert.equal(grade(2).summary.failed, 1)
})

test('doctor reports optional custom-preset compilation without making it a render prerequisite', t => {
  const { dir, tool, skill } = fixture(t)
  const core = tool('fixture-core', 'process.exit(0)')
  for (const name of ['ffmpeg', 'ffprobe']) tool(name, 'process.exit(0)')
  const env = { VU_CORE_BIN: core, PATH: [dir, dirname(process.execPath)].join(delimiter) }
  const missing = JSON.parse(skill('doctor', [], 0, env).stdout)
  assert.equal(missing.ok, true)
  assert.equal(missing.optional['clang++'], 'missing')
  assert.deepEqual(missing.capabilities.custom_preset_compilation, {
    available: false, checked: 'tool_presence', required_tools: ['vf-core', 'clang++']
  })
  tool('clang++', 'process.exit(0)')
  const found = JSON.parse(skill('doctor', [], 0, env).stdout)
  assert.equal(found.ok, true)
  assert.equal(found.optional['clang++'], 'installed')
  assert.equal(found.capabilities.custom_preset_compilation.available, true)
})
