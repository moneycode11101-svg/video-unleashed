import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { test } from 'node:test'
import { fixture, read, save } from './fixtures.ts'

function decodeImage(file: string, raw: string, run: ReturnType<typeof fixture>['run']) {
  const info = JSON.parse(run('ffprobe', ['-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height', '-of', 'json', file]).stdout).streams[0]
  run('ffmpeg', ['-v', 'error', '-nostdin', '-y', '-i', file, '-vf', 'format=rgb24',
    '-frames:v', '1', '-f', 'rawvideo', raw])
  const data = readFileSync(raw)
  assert.equal(data.length, info.width * info.height * 3)
  return { width: info.width, height: info.height, pixel: (x: number, y: number) =>
    data.subarray((y * info.width + x) * 3, (y * info.width + x) * 3 + 3) }
}

test('blind overview samples a full minute and records the actual frame times without leaking identities', t => {
  const { path, media, movie, skill, run, dir } = fixture(t)
  const long = path('private-with_skill-long.mp4')
  media('-f', 'lavfi', '-i', 'color=c=red:s=160x90:r=2:d=60',
    '-vf', "drawbox=color=blue:t=fill:enable='gte(t,50)'", '-an',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '1',
    '-metadata', 'title=private-with_skill', long)
  const short = movie('private-without_skill-short.mp4', 'blue')
  const out = path('blind')
  const result = JSON.parse(skill('benchmark', ['blind', long, short, '--out', out, '--seed', '1']).stdout)
  assert.equal(result.review, join(out, 'review.json'))
  const review = read(result.review)
  assert.equal(review.schema, 'vf-blind-review@1')
  assert.equal(review.status, 'pending')
  assert.equal(review.winner, null)
  assert.equal(review.rationale, null)
  assert.ok(review.criteria.length > 0)
  for (const criterion of review.criteria) {
    assert.equal(criterion.preference, null)
    assert.equal(criterion.rationale, null)
  }
  const publicText = JSON.stringify(review)
  for (const identity of [basename(long), basename(short), 'with_skill', 'without_skill', 'source_1',
    'source_2', 'blind_key', dir]) assert.equal(publicText.includes(identity), false, identity)
  const mapping = read(join(out, 'blind_key.json')).mapping
  assert.deepEqual(Object.keys(review.candidates).sort(), ['A', 'B'])
  for (const label of ['A', 'B']) {
    const candidate = review.candidates[label]
    assert.equal(candidate.video, 'candidate_' + label + '/video.mp4')
    assert.equal(candidate.sheet, 'candidate_' + label + '/frames.jpg')
    assert.deepEqual(readdirSync(join(out, 'candidate_' + label)).sort(), ['frames.jpg', 'video.mp4'])
    const sample = candidate.sampling
    assert.equal(sample.strategy, 'first_frame_per_uniform_time_bin')
    assert.equal(sample.timestamp_origin, 'first_decoded_video_frame')
    assert.equal(sample.requested_fps, 0.5)
    assert.equal(sample.max_frames, 24)
    assert.equal(sample.sample_times_sec.length, sample.frame_count)
    assert.equal(sample.sample_pts.length, sample.frame_count)
    const [num, den] = sample.time_base.split('/').map(Number)
    assert.deepEqual(sample.sample_pts.map((pts: number) => pts * num / den), sample.sample_times_sec)
    const sheet = decodeImage(join(out, candidate.sheet), path(label + '.rgb'), run)
    assert.equal(sheet.width, sample.layout.columns * 320)
    assert.equal(sheet.height, sample.layout.rows * 180)
    if (mapping[label].source === basename(long)) {
      assert.equal(candidate.duration_sec, 60)
      assert.equal(sample.frame_count, 24)
      assert.equal(sample.interval_sec, 2.5)
      assert.deepEqual(sample.sample_times_sec, Array.from({ length: 24 }, (_, i) => i * 2.5))
      assert.deepEqual(sample.layout, { columns: 6, rows: 4, tile_width: 320, tile_height: 180, order: 'row_major' })
      assert.ok(sample.sample_times_sec.at(-1) > 50)
      for (const [index, seconds] of sample.sample_times_sec.entries()) {
        const pixel = sheet.pixel(index % 6 * 320 + 160, Math.floor(index / 6) * 180 + 90)
        assert.equal(pixel[2] > pixel[0] + 100, seconds >= 50, 'Wrong image at ' + seconds + 's')
      }
    } else {
      assert.ok(Math.abs(candidate.duration_sec - 0.6) < 1e-6)
      assert.equal(sample.frame_count, 1)
      assert.deepEqual(sample.sample_times_sec, [0])
      assert.deepEqual(sample.layout, { columns: 1, rows: 1, tile_width: 320, tile_height: 180, order: 'row_major' })
      assert.ok(sheet.pixel(160, 90)[2] > 200)
    }
  }
})

test('a one-frame portrait remains one bounded letterboxed tile even at a high requested sampling rate', t => {
  const { path, media, skill, run } = fixture(t)
  const portrait = path('portrait.mp4')
  media('-f', 'lavfi', '-i', 'color=c=green:s=90x160:r=25:d=0.04', '-frames:v', '1',
    '-an', '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '1', portrait)
  const out = path('blind')
  skill('benchmark', ['blind', portrait, portrait, '--out', out, '--fps', '1000', '--seed', '2'])
  const review = read(join(out, 'review.json'))
  assert.equal(review.winner, null)
  for (const label of ['A', 'B']) {
    const candidate = review.candidates[label]
    assert.equal(candidate.sampling.requested_fps, 1000)
    assert.equal(candidate.sampling.frame_count, 1)
    assert.deepEqual(candidate.sampling.sample_times_sec, [0])
    const sheet = decodeImage(join(out, candidate.sheet), path(label + '.rgb'), run)
    assert.deepEqual([sheet.width, sheet.height], [320, 180])
    const edge = sheet.pixel(20, 90), center = sheet.pixel(160, 90)
    assert.ok([...edge].every(channel => channel < 10))
    assert.ok(center[1] > 80 && center[0] < 30 && center[2] < 30)
  }
})

test('blind setup preserves an existing editorial review and rejects invalid sample density', t => {
  const { path, movie, skill } = fixture(t)
  const video = movie('input.mp4')
  const out = path('blind')
  mkdirSync(out)
  const review = join(out, 'review.json'), original = '{"rationale":"Already reviewed"}\n'
  writeFileSync(review, original)
  const failed = skill('benchmark', ['blind', video, video, '--out', out], 1)
  assert.match(failed.stderr, /fresh blind comparison directory/)
  assert.equal(readFileSync(review, 'utf8'), original)
  assert.deepEqual(readdirSync(out), ['review.json'])
  for (const rate of ['0', '-1', 'NaN']) {
    const rejected = skill('benchmark', ['blind', video, video, '--out', path('invalid-' + rate), '--fps=' + rate], 1)
    assert.match(rejected.stderr, /fps must be positive and finite/)
  }
})

test('aggregate retains technical targets and pending editorial review without inventing legacy judgments', t => {
  const { path, dir, skill } = fixture(t)
  const pending = { status: 'pending', criteria: [{ id: 'intent', preference: null, rationale: null }] }
  const geometry = { width: 3840, height: 2160, fps: 60 }
  const modern = path('eval-1/with_skill/run-1'), legacy = path('eval-1/without_skill/run-1')
  mkdirSync(modern, { recursive: true })
  mkdirSync(legacy, { recursive: true })
  const summary = { pass_rate: 1, passed: 1, failed: 0, total: 1 }
  save(join(modern, 'grading.json'), {
    grading_scope: 'technical', expected_geometry: geometry, creative_review: pending, summary
  })
  save(join(legacy, 'grading.json'), { summary })
  skill('benchmark', ['aggregate', dir])
  const result = read(path('benchmark.json'))
  const current = result.runs.find((row: {configuration:string}) => row.configuration === 'with_skill')
  const old = result.runs.find((row: {configuration:string}) => row.configuration === 'without_skill')
  assert.equal(current.grading_scope, 'technical')
  assert.deepEqual(current.expected_geometry, geometry)
  assert.deepEqual(current.creative_review, pending)
  assert.equal(old.grading_scope, null)
  assert.equal(old.expected_geometry, null)
  assert.equal(old.creative_review, null)
  assert.equal(Object.hasOwn(result.run_summary.with_skill, 'creative_score'), false)
  assert.match(readFileSync(path('benchmark.md'), 'utf8'), /Pass rate summarizes technical checks\. Editorial judgment is recorded separately\./)
})
