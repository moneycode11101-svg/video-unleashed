import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import { batchGet, fingerprint, get, locked, scoutMain, search, signature } from '../src/scout.ts'
import { digest, fixture, read, save } from './fixtures.ts'

const origin = 'https://example.org'
const image = origin + '/rain.png'
const author = 'example artist'
const page = origin + '/source'
const common = { id: 'rain', url: image, source: page, license: 'CC0', author }
const sentinel = 'dummy-media-code'
for (const key of ['PIXABAY_KEY', 'FREESOUND_KEY', 'KLIPY_KEY']) process.env[key] = sentinel

test('ten scout categories normalize distinct provider responses and preserve attribution', async () => {
  const content = {
    query: { pages: { '123': { pageid: 123, title: 'Rain', imageinfo: [{
      url: image, descriptionurl: page, width: 640, height: 360,
      extmetadata: { Artist: { value: '<b>' + author + '</b>' }, LicenseShortName: { value: 'CC0' } }
    }] } } },
    results: [{ id: 5, url: image, foreign_landing_url: page, previews: { 'preview-hq-mp3': origin + '/rain.mp3' },
      license: 'CC0', username: author, creator: author, duration: 1500 }],
    icons: ['example:rain'], collections: { example: { license: {title: 'CC0'}, author: {name: author} } },
    hits: [{ id: 1, largeImageURL: image, pageURL: page, videos: { medium: {url: origin + '/rain.mp4'} } }],
    data: { data: [{id: 9, url: page, file: {hd: {gif: {url: origin + '/rain.gif'}, mp4: {url: origin + '/rain.mp4'}}}}] }
  }
  const hosts = { 'cc-photo': 'commons.wikimedia.org', 'sfx-free': 'api.openverse.org', icon: 'api.iconify.design',
    photo: 'pixabay.com', video: 'pixabay.com', sfx: 'freesound.org',
    gif: 'api.klipy.com', meme: 'api.klipy.com', clip: 'api.klipy.com', sticker: 'api.klipy.com' }
  for (const [kind, host] of Object.entries(hosts)) {
    const requests: URL[] = []
    const rows = await search(kind, 'rain', 1, 'medium', async input => {
      requests.push(new URL(input))
      return Response.json(content)
    })
    assert.equal(requests.length, 1)
    assert.equal(requests[0].protocol, 'https:')
    assert.equal(requests[0].hostname, host)
    assert.equal(rows.length, 1, kind)
    assert.equal(rows[0].kind, kind)
    assert.ok(rows[0].id && rows[0].source && rows[0].license)
    assert.equal(JSON.stringify(rows).includes(sentinel), false)
    if (['cc-photo', 'sfx-free', 'sfx', 'icon'].includes(kind)) assert.equal(rows[0].author, author)
    if (kind === 'sfx-free') assert.equal(rows[0].duration, 1.5)
    if (kind === 'clip' || kind === 'video') assert.equal(rows[0].url, origin + '/rain.mp4')
  }
})

test('provider metadata and failed requests do not expose source credentials', async () => {
  const unsafe = { hits: [{ id: 1, largeImageURL: image + '?key=' + sentinel, pageURL: page }] }
  assert.deepEqual(await search('photo', 'rain', 1, 'medium', async () => Response.json(unsafe)), [])
  await assert.rejects(search('gif', 'rain', 1, 'medium', async input => { throw Error(String(input)) }),
    error => error instanceof Error && !error.message.includes(sentinel))
  await assert.rejects(search('icon', 'rain', 1, 'medium', async () => new Response('bad', {status: 503})), /503/)
})

test('many queries and thumbnails overlap, retain order, and delegate a local contact sheet to the native tool', async t => {
  const { path, tool, image: create } = fixture(t)
  const png = readFileSync(create('source.png'))
  const jpg = create('sample.jpg')
  const core = tool('mock-sheet', [
    'const fs = require("node:fs"), path = require("node:path")',
    'const args = process.argv.slice(2)',
    'if (args[0] !== "sheet") process.exit(71)',
    'const manifest = args[args.indexOf("--manifest") + 1]',
    'const {items} = JSON.parse(fs.readFileSync(manifest))',
    'for (const item of items) {',
    '  if (!item.local_path || path.isAbsolute(item.local_path)) process.exit(72)',
    '  if (!fs.statSync(path.resolve(path.dirname(manifest),item.local_path)).size) process.exit(73)',
    '}',
    'fs.writeFileSync(process.env.PROBE, JSON.stringify({items, args}))',
    'fs.copyFileSync(process.env.FIXTURE, args[args.indexOf("--out") + 1])'
  ].join('\n'))
  process.env.VU_CORE_BIN = core
  process.env.PROBE = path('requests.json')
  process.env.FIXTURE = jpg
  const print = t.mock.method(console, 'log', () => {})
  const current = { api: 0, thumb: 0 }
  const peak = { api: 0, thumb: 0 }
  const request = async (input: string | URL) => {
    const url = new URL(input)
    const type = url.hostname === 'pixabay.com' ? 'api' : 'thumb'
    current[type]++
    peak[type] = Math.max(peak[type], current[type])
    const q = url.searchParams.get('q')
    await new Promise(done => setTimeout(done, q === 'a' ? 20 : 5))
    current[type]--
    if (type === 'thumb') return new Response(new Uint8Array(png))
    return Response.json({ hits: [{ id: q, largeImageURL: origin + '/' + q + '.png',
      pageURL: page, webformatURL: origin + '/small-' + q + '.png', imageWidth: 40, imageHeight: 32 }] })
  }
  const status = await scoutMain(['photo', '--many', 'a', 'b', '--n', '1', '--sheet', path('grid.jpg')], request)
  assert.equal(status, 0)
  assert.equal(print.mock.calls.length, 1)
  assert.deepEqual(peak, { api: 2, thumb: 2 })
  assert.deepEqual(readFileSync(path('grid.jpg')), readFileSync(jpg))
  const record = read(path('requests.json'))
  assert.equal(record.items.length, 2)
  assert.equal(record.args[record.args.indexOf('--cols') + 1], '2')
  const manifest = read(path('grid.manifest.json'))
  assert.deepEqual(manifest.items.map((item: {query:string}) => item.query), ['a', 'b'])
  assert.equal(manifest.sha256, fingerprint(manifest.items))
  assert.ok(!JSON.stringify(manifest).includes(sentinel))
})

test('batch downloads use the locked manifest, keep original URLs and validate output before fetching', async t => {
  const { path, image: create } = fixture(t)
  const bytes = readFileSync(create('test.png'))
  const items = [{ ...common, id: 'one', content_sha256: digest(bytes) }, { ...common, id: 'two', url: origin + '/other.png' }]
  const file = path('assets.manifest.json')
  save(file, { schema: 'vf-assets@1', items, sha256: fingerprint(items) })
  assert.equal(locked(file, '1').id, 'one')
  const calls: string[] = []
  const request = async (url: string | URL) => {
    calls.push(String(url))
    return new Response(new Uint8Array(bytes))
  }
  const first = path('first.png')
  const second = path('second.png')
  for (const index of [0, -1, 1.2, 3, '1foo']) {
    await assert.rejects(get(file, index, first, request))
  }
  for (const invalid of [['1=' + file], ['1=' + first, '3=' + second], ['1=' + first, '2=' + first]]) {
    await assert.rejects(batchGet(file, invalid, request))
  }
  assert.deepEqual(calls, [])
  assert.ok(!existsSync(first))
  const frozen = readFileSync(file)
  const result = await batchGet(file, ['2=' + second, '1=' + first], request)
  assert.deepEqual(result, [second, first])
  assert.deepEqual(calls.sort(), items.map(item => item.url).sort())
  assert.deepEqual(readFileSync(first), bytes)
  assert.deepEqual(readFileSync(file), frozen)
  const attribution = readFileSync(first + '.source.txt', 'utf8')
  assert.ok(attribution.includes(page) && attribution.includes('CC0') && attribution.includes(digest(bytes)))
  await assert.rejects(get(file, 1, path('wrong.mp4'), request), /extension/i)
  assert.ok(!existsSync(path('wrong.mp4')))
  const tampered = read(file)
  tampered.items[0].url = origin + '/changed.png'
  save(file, tampered)
  calls.length = 0
  await assert.rejects(get(file, 1, path('new.png'), request), /hash/i)
  assert.deepEqual(calls, [])
})

test('media signatures distinguish raster, audio, video and safe vector data', () => {
  for (const [magic, ext] of [
    ['89504e470d0a1a0a', 'png'], ['ffd8ff', 'jpg'], ['494433', 'mp3'], ['4f676753', 'ogg'],
    ['524946460000000057415645', 'wav'], ['000000186674797069736f6d', 'mp4']
  ]) assert.equal(signature(Buffer.from(magic, 'hex')), ext)
  assert.equal(signature(Buffer.from('<svg><rect width="4" height="2"/></svg>')), 'svg')
  for (const text of ['invalid', '<svg><script/></svg>', '<svg><image href="https://example.org/a.png"/></svg>']) {
    assert.throws(() => signature(Buffer.from(text)))
  }
})
