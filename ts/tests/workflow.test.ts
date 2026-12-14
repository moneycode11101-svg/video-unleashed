import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { test } from 'node:test'
import { digest, fixture, read, save } from './fixtures.ts'

test('editorial plan compiles 30 fps, reverses to TSV, and detects stale audio and script', t => {
  const { path, tone, image, cli } = fixture(t)
  const wav = tone('voice.wav', 2)
  image('frame.png')
  save(path('words.json'), [{ word: '안녕', start: 0, end: 1.5 }])
  writeFileSync(path('script.txt'), '안녕\n')
  const tsv = path('shots.tsv')
  writeFileSync(tsv, 'start\tsrc\tmotion\ttext\n0\tframe.png\tpush focus=30,50\t\n1\t\t\t인사\n')
  cli(['plan', tsv])
  const file = path('project.json')
  const doc = read(file)
  assert.deepEqual([doc.width, doc.height, doc.fps, doc.bg_mode], [1280, 720, 30, 'editorial'])
  const [first, second] = doc.shots
  assert.equal(first.end, 1)
  assert.deepEqual(first.focus, [0.3, 0.5])
  assert.deepEqual(first.zoom, [1, 1.2])
  assert.equal(second.start, 1)
  assert.equal(second.end, 2)
  assert.equal(second.type, 'blank')
  assert.equal(second.cap_mid, '인사')
  cli(['plan', '--reverse', file, '--out', path('back.tsv')])
  cli(['plan', path('back.tsv'), '--out', path('back.json')])
  assert.deepEqual(read(path('back.json')).shots, doc.shots)
  writeFileSync(path('script.txt'), '다른 대본\n')
  assert.match(cli(['plan', tsv], 1).stderr, /script/i)
  writeFileSync(path('script.txt'), '안녕\n')
  const changed = readFileSync(wav)
  changed[2048] ^= 1
  writeFileSync(wav, changed)
  assert.match(cli(['plan', tsv], 1).stderr, /voice/i)
  assert.deepEqual(read(file), doc)
})

test('invalid durations, gaps, duplicates and missing assets abort without publishing a project', t => {
  const { path, tone, cli } = fixture(t)
  tone('voice.wav', 2)
  save(path('words.json'), [])
  for (const [lines, index] of [
    ['0\t0\tblank\t', 2], ['0\t1\tblank\t\n0\t2\tblank\t', 3],
    ['0\t2\timage\tmissing.png', 2], ['0\t1\tblank\t\n1.1\t2\tblank\t', 3]
  ] as const) {
    writeFileSync(path('shots.tsv'), 'start\tend\ttype\tsrc\n' + lines + '\n')
    const result = cli(['plan', path('shots.tsv')], 1)
    assert.ok(result.stderr.includes('shots.tsv:' + index), result.stderr)
    assert.equal(existsSync(path('project.json')), false)
  }
})

test('timeline simulation identifies gaps, overlaps, missing media, upscaling and caption overflow', t => {
  const { path, image, cli } = fixture(t)
  image('tiny.png')
  save(path('lines.json'), [{ text: '자막'.repeat(160), start: 0, end: 1 }])
  save(path('project.json'), {
    width: 1280, height: 720, fps: 30, bg_mode: 'editorial', lines_json: 'lines.json',
    shots: [{ start: 0, end: 1, type: 'image', src: 'tiny.png' },
      { start: 1.2, end: 2, type: 'image', src: 'does-not-exist.jpg' },
      { start: 1.9, end: 3, type: 'blank' }]
  })
  const noCore = path('no-core')
  cli(['sim', path('project.json'), '--out', path('score.json')], 0, { VU_CORE_BIN: noCore })
  const report = read(path('score.json'))
  assert.ok(report.sim_score >= 0 && report.sim_score < 100)
  const codes = new Set(report.warnings.map((warning: {code:string}) => warning.code))
  for (const code of ['shot_gap', 'shot_overlap', 'missing_asset', 'low_resolution', 'caption_overflow']) {
    assert.ok(codes.has(code), JSON.stringify(report.warnings))
  }
})

test('library uses tags, normalizes Unicode and stages immutable assets with their byte hash', t => {
  const { path, cli } = fixture(t)
  mkdirSync(path('library'))
  const source = Buffer.from('test asset')
  writeFileSync(path('library/a.jpg'), source)
  save(path('library/catalog.json'), [{ id: 'a', rel: 'a.jpg', size: source.length, description: 'city' }])
  writeFileSync(path('library/tags.tsv'), 'rel\tappearance\ttags\n' + 'a.jpg\tnight\t한강\n')
  const found = cli(['library', 'search', 'CITY ' + '한강'.normalize('NFD'), '--appearance', 'night', '--json'])
  assert.deepEqual(JSON.parse(found.stdout).map((row: {id:string}) => row.id), ['a'])
  const args = ['library', 'stage', 'a', '--out', path('assets')]
  const [result] = JSON.parse(cli(args, 0, { VU_LIBRARY_DIR: path('library') }).stdout)
  assert.equal(result.sha256, digest(source))
  assert.deepEqual(readFileSync(result.src), source)
  cli(args, 1)
  assert.deepEqual(readFileSync(result.src), source)
  assert.deepEqual(readdirSync(path('assets')), ['a.jpg'])
})

test('library rejects traversal, path and symlink substitutions, collisions and half-published batches', t => {
  const { path, cli } = fixture(t)
  mkdirSync(path('media'))
  const config = { VU_LIBRARY_DIR: path('media') }
  const catalog = path('media/catalog.json')
  writeFileSync(path('outside.jpg'), 'outside')
  writeFileSync(path('media/a.jpg'), 'inside')
  symlinkSync(path('outside.jpg'), path('media/linked.jpg'))
  const row = { id: 'a', rel: 'a.jpg', size: 6 }
  for (const bad of [
    { ...row, rel: '../outside.jpg', size: 7 },
    { ...row, path: path('outside.jpg') },
    { ...row, rel: 'linked.jpg', size: 7 },
    { ...row, size: 99 }
  ]) {
    save(catalog, [bad])
    cli(['library', 'stage', 'a', '--out', path('assets')], 1, config)
    assert.equal(existsSync(path('assets/a.jpg')), false)
  }
  save(catalog, [row, { id: 'b', rel: 'missing.jpg', size: 7 }])
  cli(['library', 'stage', 'a', 'b', '--out', path('assets')], 1, config)
  assert.equal(existsSync(path('assets/a.jpg')), false)
  cli(['library', 'stage', 'a', '--out', path('media/inside')], 1, config)
  mkdirSync(path('approved'))
  symlinkSync(path('approved'), path('alias'))
  cli(['library', 'stage', 'a', '--out', path('alias')], 1, config)
  assert.deepEqual(readdirSync(path('approved')), [])
  assert.equal(readFileSync(path('outside.jpg'), 'utf8'), 'outside')
})

test('local speech uses its PCM cache and a monotone sample clock across a gap', t => {
  const { path, cli, tool, tone } = fixture(t)
  const audio = tone('reference.wav', 0.45)
  const fixtureScript = [
    'const fs = require("node:fs")',
    'const args = process.argv.slice(2)',
    'fs.appendFileSync(process.env.COUNTER, "x")',
    'if (args.includes("-o")) fs.copyFileSync(process.env.AUDIO, args[args.indexOf("-o") + 1])',
    'else process.stdout.write(fs.readFileSync(process.env.AUDIO))'
  ].join('\n')
  for (const name of ['say', 'espeak-ng', 'espeak']) tool(name, fixtureScript)
  writeFileSync(path('script.txt'), 'First line\n마지막 문장\n')
  const opts = { AUDIO: audio, COUNTER: path('calls') }
  const args = ['tts', path('script.txt'), '--engine', 'local', '--out', path('job'), '--gap', '0.25']
  const cold = JSON.parse(cli(args, 0, opts).stdout)
  const first = readFileSync(path('job/voice.wav'))
  const lines = read(path('job/lines.json'))
  const words = read(path('job/words.json'))
  assert.equal(cold.cache_misses, 2)
  assert.equal(lines.length, 2)
  assert.equal(lines[1].start_sample - lines[0].end_sample, 12000)
  assert.equal(cold.samples, lines[1].end_sample)
  assert.deepEqual(words.map((word: {word:string}) => word.word), ['First', 'line', '마지막', '문장'])
  for (let i = 0; i < words.length; i++) {
    assert.ok(words[i].start >= (words[i - 1]?.end ?? 0))
    assert.ok(words[i].end >= words[i].start)
  }
  tool('ffmpeg', 'process.exit(44)')
  const hot = JSON.parse(cli(args, 0, opts).stdout)
  assert.equal(hot.cache_hits, 2)
  assert.equal(hot.cache_misses, 0)
  assert.equal(readFileSync(path('calls'), 'utf8'), 'xx')
  assert.deepEqual(readFileSync(path('job/voice.wav')), first)
})

test('local whisper token offsets survive ASR, sentence grouping and plan compilation', t => {
  const { path, cli, tool, tone } = fixture(t)
  const input = tone('source.wav')
  const model = path('fixture.bin')
  writeFileSync(model, 'fixture')
  tool('whisper-cli', [
    'const fs = require("node:fs")',
    'const a = process.argv.slice(2)',
    'if (!a.includes("-of") || !a.includes("-ojf")) process.exit(15)',
    'const tokens = [" Good", " day.", " Next"].map((text, i) => ({text, offsets: {from: i*250, to: (i+1)*250}}))',
    'fs.writeFileSync(a[a.indexOf("-of")+1] + ".json", JSON.stringify({transcription:[{tokens}]}))'
  ].join('\n'))
  cli(['transcribe', input, '--out', path('job'), '--backend', 'whisper-cli', '--model', model])
  const words = read(path('job/words.json'))
  assert.deepEqual([words[0].word, words[0].start, words[0].end], ['Good', 0, 0.25])
  assert.deepEqual(read(path('job/lines.json')).map((line: {text:string}) => line.text), ['Good day.', 'Next'])
  assert.ok(readFileSync(path('job/voice.wav')).length > 44)
  writeFileSync(path('job/shots.tsv'), 'start\ttype\n0\tblank\n')
  cli(['plan', path('job')])
  assert.equal(read(path('job/project.json')).lines_json, 'lines.json')
})

test('staging detects same-length replacement when the catalog pins SHA-256', t => {
  const { path, cli } = fixture(t)
  mkdirSync(path('library'))
  writeFileSync(path('library/photo.jpg'), 'changed')
  save(path('library/catalog.json'), [{ id: 'photo', rel: 'photo.jpg', size: 7, sha256: digest('initial') }])
  const result = cli(['library', 'stage', 'photo', '--out', path('assets')], 1)
  assert.match(result.stderr, /sha-256/i)
  assert.equal(existsSync(path('assets/photo.jpg')), false)
})

test('native inline subtitles round-trip, obey cue priority, and flag inverted timing', t => {
  const { path, cli } = fixture(t)
  const source = path('inline.json')
  const table = path('inline.tsv')
  const project = path('project.json')
  const cues = [{ start: 0, end: 1, text: '가'.repeat(100) }]
  const doc = { shots: [{ type: 'bg', start: 0, end: 1 }], subtitles: cues }
  save(source, doc)
  cli(['plan', '--reverse', source, '--out', table])
  cli(['plan', table, '--strict', '--out', project])
  assert.deepEqual(read(project).subtitles, cues)
  const warnings = (file: string) => {
    cli(['sim', file, '--out', path('result.json')])
    return read(path('result.json')).warnings.map((warning: {code:string}) => warning.code)
  }
  assert.ok(warnings(project).includes('caption_overflow'))
  save(source, { ...doc, subtitle_style: { cues: [{ start: 0, end: 1, text: '짧음' }] } })
  assert.ok(!warnings(source).includes('caption_overflow'))
  save(source, { ...doc, subtitles: [{ start: 0.8, end: 0.2, text: '잘못된 시각' }] })
  assert.ok(warnings(source).includes('invalid_caption_timing'))
  cli(['plan', '--reverse', source, '--out', table])
  cli(['plan', table, '--strict', '--out', path('rejected.json')], 1)
  assert.equal(existsSync(path('rejected.json')), false)
})
