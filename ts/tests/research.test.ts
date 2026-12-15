import assert from 'node:assert/strict'
import { cpSync, existsSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'
import { parseDdgHtml, parseVtt, searchCues, webSearch, youtubeUrl } from '../src/research.ts'
import { fixture, read, root } from './fixtures.ts'

const id = 'A_bCDEf-123'
const vtt = [
  'WEBVTT\nKind: captions\nLanguage: en',
  'NOTE ignore\n00:00.000 --> 00:01.000\nignored',
  '1\n00:00:00.000 --> 00:00:01.000 align:start\n<c>One &amp; two</c>',
  '00:01.000 --> 00:01.050\nOne &amp; two',
  '00:01.050 --> 00:02.000\nOne &amp; two\n<00:01.200><b>Three</b>',
  '00:02.000 --> 00:03.000\nThree Four',
  '00:05.000 --> 00:06.000\nFour'
].join('\n\n')

test('VTT parses rolling captions without losing later repetitions, merging overlapping search windows', () => {
  const cues = parseVtt('\ufeff' + vtt.replaceAll('\n', '\r\n'))
  assert.deepEqual(cues[0], { start: 0, end: 1.05, text: 'One & two' })
  assert.deepEqual(cues.map(c => c.text), ['One & two', 'Three', 'Four', 'Four'])
  assert.deepEqual(searchCues(cues, '^three|four', 1), cues)
  assert.deepEqual(searchCues(cues, 'THR..', 0), cues.slice(1, 2))
  assert.deepEqual(searchCues(cues, 'two', 1), cues.slice(0, 2))
  assert.deepEqual(searchCues(cues, 'absent', 20), [])
  assert.throws(() => searchCues(cues, 'two', -1))
})

test('YouTube URL canonicalization retains the ID only and refuses non-video sources', () => {
  const expected = 'https://www.youtube.com/watch?v=' + id
  for (const source of [id, 'https://youtu.be/' + id + '?list=more', 'https://youtube.com/shorts/' + id, expected]) {
    assert.equal(youtubeUrl(source), expected)
  }
  for (const invalid of ['https://example.org/watch?v=' + id, '--version', 'file:///example',
    'https://youtube.com@example.org/watch?v=' + id, 'http://youtube.com/watch?v=' + id]) {
    assert.throws(() => youtubeUrl(invalid))
  }
})

test('yt-dlp mock handles transcript, precise sections and a real local FFmpeg frame sheet', t => {
  const { path, tool, cli, movie, run, dir } = fixture(t)
  const video = movie('source.mp4')
  writeFileSync(path('caption.vtt'), vtt)
  tool('yt-dlp', [
    'const fs = require("node:fs")',
    'const a = process.argv.slice(2)',
    'fs.writeFileSync("last.json", JSON.stringify(a))',
    'const out = a[a.indexOf("-o") + 1]',
    'const subs = a.includes("--skip-download")',
    'fs.copyFileSync(subs ? "caption.vtt" : "source.mp4",out.replace("%(ext)s",subs ? "en.vtt" : "mp4"))'
  ].join('\n'))
  const result = cli(['research', 'yt-transcript', id, '--lang', 'ko,en', '--find', 'three',
    '--context', '0', '--json'])
  assert.deepEqual(JSON.parse(result.stdout), [{ start: 1.05, end: 2, text: 'Three' }])
  const transcript = read(path('last.json'))
  for (const opt of ['--ignore-config', '--skip-download', '--write-auto-subs', '--write-subs']) {
    assert.ok(transcript.includes(opt))
  }
  assert.equal(transcript[transcript.indexOf('--sub-langs') + 1], 'ko,en')
  const out = path('clip test.mp4')
  cli(['research', 'yt-clip', id, '--from', '1.25', '--to', '8', '--max-height', '480', '--out', out])
  const clip = read(path('last.json'))
  assert.deepEqual(readFileSync(out), readFileSync(video))
  assert.equal(clip.at(-1), youtubeUrl(id))
  assert.equal(clip[clip.indexOf('--download-sections') + 1], '*1.25-8')
  assert.match(clip[clip.indexOf('-f') + 1], /height<=480/)
  assert.ok(clip.includes('--ignore-config') && clip.includes('--no-playlist'))
  assert.equal(clip.some((arg: string) => arg.includes('cookie')), false)
  cli(['research', 'yt-clip', id, '--from', '8', '--to', '1', '--out', path('reject.mp4')], 1)
  assert.equal(existsSync(path('reject.mp4')), false)
  cpSync(join(root, 'ts/src'), path('isolated/src'), { recursive: true })
  symlinkSync(process.execPath, path('node'))
  const ffmpeg = (process.env.PATH ?? '').split(delimiter).map(name => join(name, 'ffmpeg')).find(name => existsSync(name))
  const ffprobe = (process.env.PATH ?? '').split(delimiter).map(name => join(name, 'ffprobe')).find(name => existsSync(name))
  assert.ok(ffmpeg)
  assert.ok(ffprobe)
  symlinkSync(ffmpeg, path('ffmpeg'))
  symlinkSync(ffprobe, path('ffprobe'))
  run(process.execPath, [path('isolated/src/cli.ts'), 'research', 'yt-frames', id, '--from', '0', '--to',
    '0.6', '--fps', '5', '--out', path('frames'), '--sheet'], 0, { PATH: dir })
  assert.equal(readdirSync(path('frames')).filter(name => name.startsWith('frame-')).length, 3)
  assert.equal(readFileSync(path('frames/frames.jpg')).readUInt16BE(), 0xffd8)
  assert.equal(read(path('frames/inspect.json')).schema, 'vf-inspect@1')
})

test('DDG and Google CSE provider selection, decoding, filtering and errors are offline', async () => {
  const html = [
    '<a class="result__a" href="/l/?uddg=https%3A%2F%2Fexample.org%2Ffoo&amp;rut=1">Rock &amp; <b>Roll</b></a>',
    '<a class="result__snippet">A <b>test</b> page.</a>',
    '<a class="result__a" href="http://example.org">bad</a>',
    '<a class="result__a" href="https://127.0.0.1">bad</a>',
    '<a class="result__a" href="https://user@example.org/">bad</a>'
  ].join('\n')
  const expected = [{ title: 'Rock & Roll', snippet: 'A test page.', url: 'https://example.org/foo' }]
  assert.deepEqual(parseDdgHtml(html), expected)
  delete process.env.GOOGLE_API_KEY
  delete process.env.GOOGLE_CSE_ID
  const seen: URL[] = []
  const request = async (input: string | URL) => {
    const url = new URL(input)
    seen.push(url)
    return url.hostname === 'www.googleapis.com'
      ? Response.json({ items: [{ link: 'https://example.org', title: 'found' }, {link: 'https://10.0.0.1', title: 'blocked'}] })
      : new Response(html)
  }
  assert.deepEqual(await webSearch('a b', 8, 'auto', request), expected)
  assert.equal(seen[0].hostname, 'html.duckduckgo.com')
  assert.equal(seen[0].searchParams.get('q'), 'a b')
  await assert.rejects(webSearch('test', 8, 'google', request))
  process.env.GOOGLE_API_KEY = 'fixture-key'
  process.env.GOOGLE_CSE_ID = 'fixture-id'
  const rows = await webSearch('a b', 8, 'auto', request)
  assert.deepEqual(rows.map(r => r.title), ['found'])
  assert.equal(seen[1].searchParams.get('cx'), 'fixture-id')
  assert.deepEqual(await webSearch('test', 1, 'ddg', request), expected)
  await assert.rejects(webSearch('test', 1, 'google', async url => { throw Error(String(url)) }),
    error => error instanceof Error && !error.message.includes('fixture-key'))
})
