import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { delimiter } from 'node:path'
import { test } from 'node:test'
import { measureAudio } from '../src/audio.ts'
import { fixture } from './fixtures.ts'

function closeTo(actual: number | null, expected: number, tolerance = .25) {
  assert.notEqual(actual, null)
  assert.ok(Math.abs(actual! - expected) < tolerance, String(actual) + ' differs from ' + expected)
}

test('audio levels measure the requested mono segment and bound points in source time', async t => {
  const { path, media } = fixture(t)
  const source = path('mono.wav')
  media('-f', 'lavfi', '-i', 'sine=frequency=1000:sample_rate=48000:duration=2', '-c:a', 'pcm_s16le', source)
  const levels = await measureAudio(source, .2, 1.4, 4)
  closeTo(levels.integrated_lufs, -21.1)
  closeTo(levels.true_peak_dbfs, -18.1)
  assert.equal(levels.loudness_range_lu, null)
  assert.equal(levels.points.length, 4)
  assert.ok(levels.points.every((point, i, rows) => point.source_seconds > .2 && point.source_seconds <= 1.4 &&
    (!i || rows[i - 1].source_seconds < point.source_seconds)))
  assert.equal(levels.points[0].momentary_lufs, null)
  closeTo(levels.points.at(-1)!.momentary_lufs, -21.07)
  assert.ok(levels.notes.some(note => note.includes('time buckets')))
})

test('stereo anti-phase samples retain channel energy instead of cancelling through a mono downmix', async t => {
  const { path, media } = fixture(t)
  const source = path('stereo.wav')
  media('-f', 'lavfi', '-i', 'aevalsrc=0.125*sin(2*PI*1000*t)|-0.125*sin(2*PI*1000*t):s=48000:d=3.5',
    '-c:a', 'pcm_f32le', source)
  const levels = await measureAudio(source, 0, 3.5, 5)
  closeTo(levels.integrated_lufs, -18.1)
  closeTo(levels.true_peak_dbfs, -18.1)
  closeTo(levels.loudness_range_lu, 0, .1)
  assert.equal(levels.points.length, 5)
  closeTo(levels.points.at(-1)!.source_seconds, 3.5, .001)
})

test('silence and very short audio return null meter values without inventing an integrated level', async t => {
  const { path, media } = fixture(t)
  const silence = path('silence.wav'), short = path('short.wav')
  media('-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', '0.6', '-c:a', 'pcm_s16le', silence)
  media('-f', 'lavfi', '-i', 'sine=frequency=1000:sample_rate=48000:duration=0.05', '-c:a', 'pcm_s16le', short)
  const quiet = await measureAudio(silence, 0, .6)
  assert.equal(quiet.integrated_lufs, null)
  assert.equal(quiet.true_peak_dbfs, null)
  assert.equal(quiet.loudness_range_lu, null)
  assert.equal(quiet.points.length, 6)
  assert.ok(quiet.points.every(point => point.momentary_lufs === null))
  assert.ok(quiet.notes.some(note => note.includes('-inf')))
  const brief = await measureAudio(short, 0, .05)
  assert.equal(brief.integrated_lufs, null)
  assert.equal(brief.loudness_range_lu, null)
  closeTo(brief.true_peak_dbfs, -18.1)
  assert.deepEqual(brief.points, [])
  assert.ok(brief.notes.some(note => note.includes('400 ms')))
  assert.doesNotMatch(JSON.stringify({ quiet, brief }), /NaN|Infinity/)
})

test('source time remains elapsed for a container with a nonzero start PTS', async t => {
  const { path, media } = fixture(t)
  const wave = path('tone.wav'), shifted = path('shifted.mkv')
  media('-f', 'lavfi', '-i', 'sine=frequency=1000:sample_rate=48000:duration=1.5', '-c:a', 'pcm_s16le', wave)
  media('-copyts', '-itsoffset', '5', '-i', wave, '-c:a', 'copy', shifted)
  const levels = await measureAudio(shifted, .2, 1.2)
  closeTo(levels.integrated_lufs, -21.1)
  assert.ok(levels.points.length >= 9)
  assert.ok(levels.points[0].source_seconds >= .3 - .001)
  assert.ok(levels.points.at(-1)!.source_seconds <= 1.2 + .001)
})

test('levels exclude louder samples outside the selected interval and retain an audio stream delay', async t => {
  const { path, media } = fixture(t)
  const source = path('changing.wav'), video = path('video.mkv'), delayed = path('delayed.mkv')
  media('-f', 'lavfi', '-i', "aevalsrc='if(lt(t,0.6),0.1,0.9)*sin(2*PI*1000*t)':s=48000:d=1.2",
    '-c:a', 'pcm_f32le', source)
  const quiet = await measureAudio(source, 0, .5), loud = await measureAudio(source, .7, 1.2)
  closeTo(quiet.true_peak_dbfs, -20)
  closeTo(loud.true_peak_dbfs, -.9)
  assert.ok(loud.integrated_lufs! > quiet.integrated_lufs! + 18)
  media('-f', 'lavfi', '-i', 'color=c=red:s=32x32:d=1.7', '-c:v', 'ffv1', video)
  media('-i', video, '-itsoffset', '0.5', '-i', source, '-map', '0:v:0', '-map', '1:a:0', '-c', 'copy', delayed)
  const levels = await measureAudio(delayed, 0, 1.7)
  assert.ok(levels.points[0].source_seconds >= .6 - .001)
  assert.ok(levels.points.filter(point => point.source_seconds < .9 - .001)
    .every(point => point.momentary_lufs === null))
  assert.ok(levels.notes.some(note => note.includes('starts 0.500000')))
})

test('missing streams, empty intervals and decoder failures cannot become successful measurements', async t => {
  const { path, media, tone } = fixture(t)
  const source = tone('tone.wav'), video = path('silent-video.mkv'), bad = path('bad.wav')
  media('-f', 'lavfi', '-i', 'color=c=red:s=32x32:d=0.2', '-c:v', 'ffv1', video)
  writeFileSync(bad, 'not audio')
  await assert.rejects(measureAudio(source, 2, 3), /No audio samples/)
  await assert.rejects(measureAudio(video, 0, .2), /Audio measurement failed/)
  await assert.rejects(measureAudio(bad, 0, 1), /Audio measurement failed/)
  for (const [from, to, max] of [[0, 0, 1], [-1, 1, 1], [0, Infinity, 1], [0, 1, 0], [0, 1, 10001]])
    await assert.rejects(measureAudio(source, from, to, max), /Audio measurement/)
})

test('an unbounded decoder log is rejected while streaming rather than retained', async t => {
  const { path, dir, tool } = fixture(t)
  const source = path('fixture.wav')
  writeFileSync(source, 'fixture')
  tool('ffmpeg', 'process.stderr.write("x".repeat(100000)); setTimeout(() => {}, 10000)')
  const old = process.env.PATH
  process.env.PATH = dir + delimiter + old
  try {
    await assert.rejects(measureAudio(source, 0, 1), /log line exceeds limit/)
  } finally {
    if (old === undefined) delete process.env.PATH
    else process.env.PATH = old
  }
})
