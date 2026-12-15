import assert from 'node:assert/strict'
import { existsSync, ftruncateSync, mkdirSync, openSync, closeSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'
import { inspect } from '../src/inspect.ts'
import { digest, fixture, read, root } from './fixtures.ts'

const actualFfmpeg = (process.env.PATH ?? '').split(delimiter).map(dir => join(dir, 'ffmpeg')).find(existsSync)!
const inspectionPath = join(root, 'ts/src/inspect.ts')
const noStage = (dir: string) => assert.ok(readdirSync(dir).every(name => !name.startsWith('.vf-inspect-')))

test('inspect packages original media with real timestamps, hashes and optional review attachments', async t => {
  const f = fixture(t), source = f.movie('한국어 $(exit 99); source.mp4'), before = readFileSync(source)
  const result = await inspect(source, f.path('my evidence'), { fps: 10, maxFrames: 3 })
  const report = read(result.manifest)
  assert.equal(result.directory, f.path('my evidence'))
  assert.equal(report.schema, 'vf-inspect@1')
  assert.equal(report.source.name, '한국어 $(exit 99); source.mp4')
  assert.equal(report.source.sha256, digest(before))
  assert.equal(report.source.bytes, before.length)
  assert.equal(JSON.stringify(report).includes(f.dir), false, 'manifest is portable and omits absolute input paths')
  assert.deepEqual(report.frames.map((frame: any) => frame.time_seconds), [0, .2, .4])
  assert.equal(report.sampling.max_frames, 3)
  assert.equal(report.sampling.selected_frames, 3)
  assert.deepEqual(result.audio, [f.path('my evidence/sound.wav')])
  assert.deepEqual(result.images, [f.path('my evidence/frames01.jpg')])
  assert.equal(result.notes.length, result.audio.length + result.images.length)
  for (const artifact of report.artifacts) {
    const bytes = readFileSync(join(result.directory, artifact.path))
    assert.equal(artifact.bytes, bytes.length)
    assert.equal(artifact.sha256, digest(bytes))
  }
  const sheet = readFileSync(result.images[0])
  assert.equal(sheet.readUInt16BE(), 0xffd8)
  const audio = JSON.parse(f.run('ffprobe', ['-v', 'error', '-show_entries', 'stream=channels,sample_rate:format=duration', '-of', 'json', result.audio[0]]).stdout)
  assert.equal(audio.streams[0].channels, 1)
  assert.equal(audio.streams[0].sample_rate, '24000')
  assert.ok(Math.abs(Number(audio.format.duration) - .6) < .001)
  assert.match(readFileSync(result.index, 'utf8'), /Sparse previews do not establish smooth motion/)
  assert.deepEqual(readFileSync(source), before)
  noStage(f.dir)
})

test('flat reference packets retain clip PTS, mark offset estimates, and omit unrequested sheets', async t => {
  const f = fixture(t), source = f.movie('section.mp4')
  const result = await inspect(source, f.path('reference'), {
    sound: false, fps: 5, maxFrames: 2, layout: 'flat', sheets: false,
    reference: { url: 'https://www.youtube.com/watch?v=A_bCDEf-123', requested_from_seconds: 12.25, requested_to_seconds: 12.85 }
  })
  const report = read(result.manifest)
  assert.deepEqual(report.frames.map((frame: any) => frame.path), ['frame-000001.jpg', 'frame-000002.jpg'])
  assert.deepEqual(report.frames.map((frame: any) => frame.time_seconds), [0, .3])
  assert.deepEqual(report.frames.map((frame: any) => frame.estimated_reference_time_seconds), [12.25, 12.55])
  assert.equal(report.reference.verified, false)
  assert.equal(report.reference.time_mapping, 'requested section start + downloaded clip elapsed time')
  assert.deepEqual(report.sheets, [])
  assert.deepEqual(result.images, [])
  assert.deepEqual(result.audio, [])
  assert.deepEqual(readdirSync(result.directory).sort(), ['INDEX.md', 'frame-000001.jpg', 'frame-000002.jpg', 'inspect.json'])
  for (const artifact of report.artifacts) assert.equal(artifact.sha256, digest(readFileSync(join(result.directory, artifact.path))))
  const index = readFileSync(result.index, 'utf8')
  assert.match(index, /Actual clip time \(s\)/)
  assert.match(index, /Estimated reference time \(s\)/)
  assert.match(index, /alignment to the original video is not verified/)
  noStage(f.dir)
})

test('invalid reference context is rejected without publishing or exposing credentials', async t => {
  const f = fixture(t), source = f.movie('section.mp4')
  const reference = { url: 'https://example.org/source', requested_from_seconds: 12, requested_to_seconds: 14 }
  for (const invalid of [
    { ...reference, url: 'https://user:private-fixture@example.org/source' },
    { ...reference, requested_from_seconds: NaN },
    { ...reference, requested_to_seconds: 12 }
  ]) {
    await assert.rejects(inspect(source, f.path('invalid-reference'), { reference: invalid }), error =>
      error instanceof Error && /reference|Reference/.test(error.message) && !error.message.includes('private-fixture'))
  }
  assert.equal(existsSync(f.path('invalid-reference')), false)
  noStage(f.dir)
})

test('bounded sampling spans the selected range rather than stopping at an early frame cap', async t => {
  const f = fixture(t), source = f.path('three.mp4')
  f.media('-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=30:duration=3', '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '1', source)
  const { report } = await inspect(source, f.path('bounded'), { sound: false, fps: 20, maxFrames: 4 })
  assert.equal(report.frames.length, 4)
  assert.equal(report.sampling.step_seconds, .75)
  assert.ok(report.frames.at(-1)!.time_seconds > 2.2)
  const decoded = JSON.parse(f.run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_frames', '-show_entries', 'frame=best_effort_timestamp_time', '-of', 'json', source]).stdout).frames
  for (const frame of report.frames)
    assert.ok(decoded.some((real: any) => Math.abs(Number(real.best_effort_timestamp_time) - frame.time_seconds) < .000001))
  assert.ok(report.notes.some(note => /density was reduced/.test(note)))
})

test('contact sheets partition more than 48 frames without requiring the native core or a font', t => {
  const f = fixture(t), source = f.path('fifty.mp4')
  f.media('-f', 'lavfi', '-i', 'testsrc2=size=96x64:rate=60:duration=1', '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '1', source)
  const core = f.tool('core-must-not-run', 'require("node:fs").writeFileSync("native-invoked","unexpected"); process.exit(77)')
  const { stdout } = f.cli(['inspect', source, '--out', f.path('sheets'), '--no-sound', '--fps', '60', '--max-frames', '50', '--json'], 0, { VU_CORE_BIN: core })
  const report = JSON.parse(stdout)
  assert.equal(report.frames.length, 50)
  assert.deepEqual(report.sheets, [
    { path: 'frames01.jpg', first_frame: 1, last_frame: 48 },
    { path: 'frames02.jpg', first_frame: 49, last_frame: 50 }
  ])
  assert.equal(existsSync(f.path('native-invoked')), false)
  assert.equal(readdirSync(f.path('sheets/frames')).length, 50)
})

test('sparse VFR frames retain decoded PTS rather than invented evenly spaced timestamps', async t => {
  const f = fixture(t), source = f.path('sparse.mkv')
  f.media('-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=10:duration=2', '-vf',
    "select='eq(n,0)+eq(n,1)+eq(n,4)+eq(n,11)+eq(n,17)'", '-fps_mode', 'vfr', '-c:v', 'ffv1', '-threads', '1', source)
  const { report } = await inspect(source, f.path('sparse'), { from: .05, to: 1.8, fps: 2, sound: false })
  assert.deepEqual(report.frames.map(frame => frame.time_seconds), [.1, 1.1, 1.7])
  assert.deepEqual(report.frames.map(frame => frame.pts), [100, 1100, 1700])
  assert.ok(report.frames.every(frame => frame.time_base === '1/1000'))
  assert.equal(report.frames.length, 3)
  await assert.rejects(inspect(source, f.path('between-frames'), { from: .2, to: .3, sound: false }), /No requested observations/)
  assert.equal(existsSync(f.path('between-frames')), false)
})

test('nonzero container start and a seek preserve raw PTS and source elapsed times', async t => {
  const f = fixture(t), source = f.path('offset.mkv')
  f.media('-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=10:duration=2', '-vf', 'setpts=PTS+5/TB', '-c:v', 'ffv1', '-threads', '1', source)
  const { report } = await inspect(source, f.path('offset'), { from: .7, to: 1.7, fps: 3, sound: false, maxFrames: 4 })
  assert.equal(report.interval.timeline_origin_seconds, 5)
  assert.deepEqual(report.frames.map(frame => frame.pts), [5700, 6100, 6400])
  assert.deepEqual(report.frames.map(frame => frame.source_time_seconds), [5.7, 6.1, 6.4])
  assert.deepEqual(report.frames.map(frame => frame.time_seconds), [.7, 1.1, 1.4])
  await assert.rejects(inspect(source, f.path('unknown-duration'), { sound: false }), /supply --to/)
  assert.equal(existsSync(f.path('unknown-duration')), false)
})

test('nonzero MPEG-TS start uses known stream durations without treating duration as an ending timestamp', async t => {
  const f = fixture(t), source = f.path('known-offset.ts')
  f.media('-f', 'lavfi', '-i', 'testsrc2=size=96x64:rate=10:duration=2', '-vf', 'setpts=PTS+5/TB', '-c:v', 'libx264', '-threads', '1', source)
  const { report } = await inspect(source, f.path('known-offset'), { sound: false })
  assert.equal(report.interval.timeline_origin_seconds, 6.4)
  assert.equal(report.interval.to_seconds, 2)
  assert.deepEqual(report.frames.map(frame => frame.time_seconds), [0, 1])
})

test('audio-only sources produce a correctly bounded WAV and explicitly omit frames', async t => {
  const f = fixture(t), source = f.tone('tone.wav', 2)
  const { report, audio, images } = await inspect(source, f.path('sound'), { from: .25, to: .75 })
  assert.equal(images.length, 0)
  assert.equal(audio.length, 1)
  assert.equal(report.audio?.from_seconds, .25)
  assert.ok(Math.abs(report.audio!.to_seconds - .75) < .0001)
  assert.ok(report.notes.some(note => /no moving-image/.test(note)))
  const pcm = f.run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'json', audio[0]])
  assert.ok(Math.abs(Number(JSON.parse(pcm.stdout).format.duration) - .5) < .0001)
})

test('WAV previews preserve delayed audio on the source timeline with leading silence', async t => {
  const f = fixture(t), source = f.path('delayed.mkv')
  f.media('-f', 'lavfi', '-i', 'color=black:size=96x64:rate=10:duration=2',
    '-itsoffset', '1', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=24000:duration=1',
    '-map', '0:v', '-map', '1:a', '-c:v', 'ffv1', '-threads', '1', '-c:a', 'pcm_s16le', source)
  const { audio, report } = await inspect(source, f.path('delayed'), { frames: false, to: 2 })
  const wav = readFileSync(audio[0]), data = wav.indexOf(Buffer.from('data')) + 8
  assert.ok(data >= 20)
  let lead = 0, sound = 0
  for (let sample = 0; sample < .8 * 24000; sample++) lead = Math.max(lead, Math.abs(wav.readInt16LE(data + sample * 2)))
  for (let sample = 26400; sample < 36000; sample++) sound = Math.max(sound, Math.abs(wav.readInt16LE(data + sample * 2)))
  assert.equal(lead, 0)
  assert.ok(sound > 1000)
  assert.equal(report.audio?.from_seconds, 0)
  assert.equal(report.audio?.to_seconds, 2)
})

test('audio levels are explicit, independent of WAV attachment, and readable in the index', async t => {
  const f = fixture(t), source = f.tone('levels.wav', 3)
  const result = await inspect(source, f.path('levels'), { frames: false, sound: false, levels: true, from: .25, to: 2.75 })
  assert.deepEqual(result.audio, [])
  assert.deepEqual(result.images, [])
  assert.equal(existsSync(f.path('levels/sound.wav')), false)
  assert.ok(Number.isFinite(result.report.audio_levels?.integrated_lufs))
  assert.ok(Number.isFinite(result.report.audio_levels?.true_peak_dbfs))
  assert.ok(result.report.audio_levels!.points.length <= 240)
  const index = readFileSync(result.index, 'utf8')
  assert.match(index, /Integrated loudness/)
  assert.match(index, /True peak/)
  assert.match(index, /Loudness range/)
  assert.match(index, /without normalization or a pass\/fail threshold/)
})

test('empty media, invalid ranges and unavailable observations fail without publishing a packet', async t => {
  const f = fixture(t), source = f.movie('short.mp4')
  writeFileSync(f.path('empty'), '')
  writeFileSync(f.path('metadata'), ';FFMETADATA1\ntitle=original fixture\n')
  await assert.rejects(inspect(f.path('empty'), f.path('empty-out')), /nonempty local/)
  await assert.rejects(inspect(f.path('metadata'), f.path('metadata-out')), /no audio or moving-image/)
  await assert.rejects(inspect(source, f.path('equal'), { from: .3, to: .3 }), /after --from/)
  await assert.rejects(inspect(source, f.path('after'), { from: 10 }), /has no media/)
  await assert.rejects(inspect(source, f.path('nan'), { fps: NaN }), /finite number/)
  await assert.rejects(inspect(source, f.path('unbounded'), { maxFrames: 481 }), /between 1 and 480/)
  await assert.rejects(inspect(source, f.path('none'), { frames: false, sound: false }), /Request frames/)
  const tone = f.tone('only-sound.wav')
  await assert.rejects(inspect(tone, f.path('no-frames'), { sound: false }), /No requested observations/)
  for (const name of ['empty-out', 'metadata-out', 'equal', 'after', 'nan', 'unbounded', 'none', 'no-frames'])
    assert.equal(existsSync(f.path(name)), false, name)
  noStage(f.dir)
})

test('inspection refuses input aliases, nonempty destinations and symlink destinations without touching them', async t => {
  const f = fixture(t), source = f.movie('protected.mp4'), before = digest(readFileSync(source))
  const old = f.path('existing')
  mkdirSync(old); writeFileSync(join(old, 'keep'), 'existing result')
  await assert.rejects(inspect(source, old), /new or empty/)
  await assert.rejects(inspect(source, source), /new or empty/)
  mkdirSync(f.path('empty-dir')); symlinkSync(f.path('empty-dir'), f.path('alias'))
  await assert.rejects(inspect(source, f.path('alias')), /new or empty/)
  assert.deepEqual(readdirSync(f.path('empty-dir')), [])
  assert.equal(readFileSync(join(old, 'keep'), 'utf8'), 'existing result')
  assert.equal(digest(readFileSync(source)), before)
  const done = await inspect(source, f.path('empty-dir'), { sound: false })
  const originalManifest = readFileSync(done.manifest)
  await assert.rejects(inspect(source, done.directory), /new or empty/)
  assert.deepEqual(readFileSync(done.manifest), originalManifest)
  noStage(f.dir)
})

test('a late decoder failure removes only staging, preserving an existing empty output and the input', t => {
  const f = fixture(t), source = f.movie('source.mp4'), before = digest(readFileSync(source))
  mkdirSync(f.path('out'))
  f.tool('ffmpeg', [
    'const args=process.argv.slice(2)',
    'if(args.some(arg=>arg.includes("showinfo"))){ console.error("original fixture decoder failure"); process.exit(23) }',
    'process.exit(require("node:child_process").spawnSync(process.env.REAL_FFMPEG,args,{stdio:"inherit"}).status ?? 1)'
  ].join('\n'))
  const { stderr } = f.cli(['inspect', source, '--out', f.path('out')], 1, { REAL_FFMPEG: actualFfmpeg })
  assert.match(stderr, /fixture decoder failure/)
  assert.deepEqual(readdirSync(f.path('out')), [])
  assert.equal(digest(readFileSync(source)), before)
  noStage(f.dir)
})

test('source changes after hashing are detected before publishing provenance', t => {
  const f = fixture(t), source = f.movie('mutable.mp4')
  f.tool('ffmpeg', [
    'const args=process.argv.slice(2)',
    'if(args.some(arg=>arg.includes("showinfo"))) require("node:fs").appendFileSync(process.env.CHANGE_SOURCE,"fixture change")',
    'process.exit(require("node:child_process").spawnSync(process.env.REAL_FFMPEG,args,{stdio:"inherit"}).status ?? 1)'
  ].join('\n'))
  const { stderr } = f.cli(['inspect', source, '--out', f.path('unpublished'), '--no-sound'], 1,
    { REAL_FFMPEG: actualFfmpeg, CHANGE_SOURCE: source })
  assert.match(stderr, /Source changed during inspection/)
  assert.equal(existsSync(f.path('unpublished')), false)
  noStage(f.dir)
})

test('a large sparse source is hashed with bounded memory and bounded preview output', t => {
  const f = fixture(t), source = f.movie('large.mp4')
  const fd = openSync(source, 'r+')
  try { ftruncateSync(fd, 256 * 1024 * 1024) } finally { closeSync(fd) }
  const script = f.path('memory.mjs')
  writeFileSync(script, [
    'import {inspect} from ' + JSON.stringify(inspectionPath),
    'const result=await inspect(process.argv[2],process.argv[3],{sound:false,maxFrames:2,fps:100})',
    'console.log(JSON.stringify({rssKiB:process.resourceUsage().maxRSS,frames:result.report.frames.length,sourceBytes:result.report.source.bytes}))'
  ].join('\n'))
  const { stdout } = f.run(process.execPath, ['--max-old-space-size=48', script, source, f.path('large-out')])
  const stats = JSON.parse(stdout)
  assert.equal(stats.sourceBytes, 256 * 1024 * 1024)
  assert.equal(stats.frames, 2)
  assert.ok(stats.rssKiB < 160 * 1024, 'streaming inspection should not retain the 256 MiB source: ' + stats.rssKiB + ' KiB')
  noStage(f.dir)
})
