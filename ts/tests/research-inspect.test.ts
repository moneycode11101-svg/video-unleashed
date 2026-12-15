import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'
import { digest, fixture, read } from './fixtures.ts'

const id = 'A_bCDEf-123'
const sourceUrl = 'https://www.youtube.com/watch?v=' + id
const ffmpeg = (process.env.PATH ?? '').split(delimiter).map(dir => join(dir, 'ffmpeg')).find(existsSync)!

function downloadStub(f: ReturnType<typeof fixture>, after = '') {
  f.tool('yt-dlp', [
    'const fs=require("node:fs"), a=process.argv.slice(2)',
    'fs.appendFileSync("downloads.jsonl",JSON.stringify(a)+"\\n")',
    'fs.copyFileSync(process.env.YT_FIXTURE,a[a.indexOf("-o")+1].replace("%(ext)s","mp4"))',
    after
  ].join('\n'))
}

const downloads = (f: ReturnType<typeof fixture>) => existsSync(f.path('downloads.jsonl'))
  ? readFileSync(f.path('downloads.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []
const clean = (f: ReturnType<typeof fixture>) => assert.ok(readdirSync(f.dir).every(name =>
  !name.startsWith('vf-media-') && !name.startsWith('.vf-inspect-')), 'No download or inspection staging remains')

test('YouTube frames reuse bounded inspection, retain legacy names, and create sheets only when requested', t => {
  const f = fixture(t), source = f.path('many.mp4')
  f.media('-f', 'lavfi', '-i', 'testsrc2=size=96x64:rate=60:duration=2',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '1', source)
  downloadStub(f)
  f.tool('ffmpeg', [
    'const fs=require("node:fs"),a=process.argv.slice(2)',
    'fs.appendFileSync("ffmpeg.jsonl",JSON.stringify(a)+"\\n")',
    'process.exit(require("node:child_process").spawnSync(process.env.REAL_FFMPEG,a,{stdio:"inherit"}).status ?? 1)'
  ].join('\n'))
  const core = f.tool('core-must-not-run', 'require("node:fs").writeFileSync("native-invoked","unexpected");process.exit(77)')
  const env = { YT_FIXTURE: source, REAL_FFMPEG: ffmpeg, VU_CORE_BIN: core }
  const base = ['research', 'yt-frames', id, '--from', '0', '--to', '2', '--fps', '60']
  const result = f.cli([...base, '--out', f.path('frames')], 0, env)
  const report = read(f.path('frames/inspect.json'))
  assert.equal(report.schema, 'vf-inspect@1')
  assert.equal(report.sampling.max_frames, 96)
  assert.equal(report.frames.length, 96)
  assert.ok(report.frames.at(-1).time_seconds > 1.9)
  assert.equal(report.source.sha256, digest(readFileSync(source)))
  assert.equal(report.frames[0].path, 'frame-000001.jpg')
  assert.equal(report.frames.at(-1).path, 'frame-000096.jpg')
  assert.deepEqual(report.sheets, [])
  assert.equal(existsSync(f.path('frames/frames.jpg')), false)
  assert.equal(existsSync(f.path('frames/sound.wav')), false)
  assert.equal(existsSync(f.path('native-invoked')), false)
  assert.equal(readFileSync(f.path('ffmpeg.jsonl'), 'utf8').trim().split('\n').length, 1, 'No sheet renderer runs without --sheet')
  assert.match(result.stdout, /INDEX\.md/)
  for (const artifact of report.artifacts) assert.equal(artifact.sha256, digest(readFileSync(f.path('frames', artifact.path))))

  f.cli([...base, '--out', f.path('sheets'), '--max-frames', '50', '--sheet'], 0, env)
  const withSheets = read(f.path('sheets/inspect.json'))
  assert.equal(withSheets.frames.length, 50)
  assert.ok(withSheets.frames.at(-1).time_seconds > 1.9)
  assert.deepEqual(withSheets.sheets, [
    { path: 'frames.jpg', first_frame: 1, last_frame: 48 },
    { path: 'frames-2.jpg', first_frame: 49, last_frame: 50 }
  ])
  assert.equal(readFileSync(f.path('sheets/frames.jpg')).readUInt16BE(), 0xffd8)
  assert.equal(readFileSync(f.path('sheets/frames-2.jpg')).readUInt16BE(), 0xffd8)
  assert.equal(existsSync(f.path('native-invoked')), false)
  clean(f)
})

test('YouTube reference mapping distinguishes actual VFR clip PTS from requested original-time estimates', t => {
  const f = fixture(t), source = f.path('vfr.mp4')
  f.media('-f', 'lavfi', '-i', 'testsrc2=size=96x64:rate=10:duration=2',
    '-vf', "select='eq(n,0)+eq(n,1)+eq(n,4)+eq(n,11)+eq(n,17)'", '-fps_mode', 'vfr',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '1', source)
  downloadStub(f)
  f.cli(['research', 'yt-frames', id, '--from', '12.5', '--to', '14.5', '--fps', '2', '--out', f.path('reference')], 0, { YT_FIXTURE: source })
  const report = read(f.path('reference/inspect.json'))
  assert.deepEqual(report.frames.map((frame: any) => frame.time_seconds), [0, 1.1, 1.7])
  assert.deepEqual(report.frames.map((frame: any) => frame.estimated_reference_time_seconds), [12.5, 13.6, 14.2])
  assert.deepEqual(report.reference, { url: sourceUrl, requested_from_seconds: 12.5, requested_to_seconds: 14.5,
    time_mapping: 'requested section start + downloaded clip elapsed time', verified: false })
  const decoded = JSON.parse(f.run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_frames',
    '-show_entries', 'frame=best_effort_timestamp,best_effort_timestamp_time', '-of', 'json', source]).stdout).frames
  for (const frame of report.frames) assert.ok(decoded.some((real: any) =>
    real.best_effort_timestamp === frame.pts && Math.abs(Number(real.best_effort_timestamp_time) - frame.source_time_seconds) < .000001))
  const index = readFileSync(f.path('reference/INDEX.md'), 'utf8')
  assert.match(index, /Actual clip time \(s\)/)
  assert.match(index, /Estimated reference time \(s\)/)
  assert.match(index, /alignment to the original video is not verified/)
  const request = downloads(f)[0]
  assert.equal(request[request.indexOf('--download-sections') + 1], '*12.5-14.5')
  assert.equal(request.at(-1), sourceUrl)
  clean(f)
})

test('YouTube inspection accepts empty destinations and refuses previous packets before a new download', t => {
  const f = fixture(t), first = f.movie('first.mp4'), second = f.path('second.mp4')
  f.media('-f', 'lavfi', '-i', 'color=c=blue:s=96x64:r=30:d=0.2', '-c:v', 'libx264', '-threads', '1', second)
  downloadStub(f)
  const out = f.path('frames'), args = ['research', 'yt-frames', id, '--from', '0', '--fps', '5']
  mkdirSync(out)
  f.cli([...args, '--to', '.6', '--out', out], 0, { YT_FIXTURE: first })
  const before = readdirSync(out).sort().map(name => [name, digest(readFileSync(join(out, name)))])
  assert.equal(downloads(f).length, 1)
  assert.match(f.cli([...args, '--to', '.2', '--out', out], 1, { YT_FIXTURE: second }).stderr, /new or empty/)
  assert.deepEqual(readdirSync(out).sort().map(name => [name, digest(readFileSync(join(out, name)))]), before)
  mkdirSync(f.path('empty-target')); symlinkSync(f.path('empty-target'), f.path('alias'))
  assert.match(f.cli([...args, '--to', '.2', '--out', f.path('alias')], 1, { YT_FIXTURE: second }).stderr, /new or empty/)
  assert.equal(downloads(f).length, 1, 'Occupied or aliased destinations fail before yt-dlp starts')
  assert.deepEqual(readdirSync(f.path('empty-target')), [])
  clean(f)
})

test('invalid sampling, failed downloads and late extraction failures publish no YouTube packet', t => {
  const f = fixture(t), source = f.movie('source.mp4')
  downloadStub(f)
  const args = ['research', 'yt-frames', id, '--from', '0', '--to', '.6']
  for (const value of ['0', '481', '1.5', 'NaN']) {
    assert.match(f.cli([...args, '--max-frames', value, '--out', f.path('invalid')], 1, { YT_FIXTURE: source }).stderr, /max-frames/)
  }
  assert.equal(downloads(f).length, 0)
  assert.equal(existsSync(f.path('invalid')), false)

  downloadStub(f, 'process.exit(9)')
  f.cli([...args, '--out', f.path('download-failed')], 1, { YT_FIXTURE: source })
  assert.equal(existsSync(f.path('download-failed')), false)
  clean(f)

  downloadStub(f)
  f.tool('ffmpeg', [
    'const fs=require("node:fs"), a=process.argv.slice(2)',
    'fs.writeFileSync(a.at(-1).replace("%06d","000001"),"partial fixture frame")',
    'console.error("fixture decode failure");process.exit(23)'
  ].join('\n'))
  for (const name of ['new-destination', 'empty-destination']) {
    const out = f.path(name)
    if (name === 'empty-destination') mkdirSync(out)
    assert.match(f.cli([...args, '--out', out], 1, { YT_FIXTURE: source }).stderr, /fixture decode failure/)
    if (name === 'empty-destination') assert.deepEqual(readdirSync(out), [])
    else assert.equal(existsSync(out), false)
    clean(f)
  }
})
