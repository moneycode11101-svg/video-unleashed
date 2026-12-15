import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { test } from 'node:test'
import { collectSources, readSource, researchMain } from '../src/research.ts'
import { digest, fixture, read } from './fixtures.ts'

function response(body:string|Buffer, url:string, type = 'text/html; charset=utf-8', status = 200) {
  const reply = new Response(body, { status, headers:{ 'content-type':type } })
  Object.defineProperty(reply, 'url', { value:url })
  return reply
}

const results = [
  '<a class="result__a" href="https://example.org/article#first">First &amp; source</a>',
  '<a class="result__snippet">A provider excerpt, not the article.</a>',
  '<a class="result__a" href="https://example.org/article#duplicate">Duplicate</a>',
  '<a class="result__snippet">Duplicate excerpt.</a>',
  '<a class="result__a" href="https://example.org/missing">Second</a>',
  '<a class="result__snippet">A page that has gone away.</a>'
].join('\n')

test('public source reads retain response provenance and separate bounded static text from raw bytes', async () => {
  const html = '<html><head><title>Title &amp; detail</title><style>discard style</style></head>' +
    '<body><main><h1>한국어 source</h1><p>One &amp; two.</p><p>&lt;b&gt;literal&lt;/b&gt;</p>' +
    '<script>discard script</script><template>discard template</template></main></body></html>'
  let calls = 0
  const capture = await readSource('https://example.org/start#anchor', 18, async (url, options) => {
    ++calls
    assert.equal(url, 'https://example.org/start')
    assert.equal(options?.maxBytes, 4 << 20)
    assert.equal(options?.timeoutMs, 30_000)
    return response(html, 'https://example.org/article')
  })
  assert.equal(calls, 1)
  assert.equal(capture.source.status, 'ok')
  assert.equal(capture.source.url, 'https://example.org/start')
  assert.equal(capture.source.finalUrl, 'https://example.org/article')
  assert.equal(capture.source.title, 'Title & detail')
  assert.equal(capture.source.evidence, 'body')
  assert.equal(capture.source.extraction, 'static-html')
  assert.equal(capture.source.truncated, true)
  assert.ok(capture.source.textChars > capture.source.body.length)
  assert.ok(capture.source.body.length <= 18)
  assert.match(capture.source.fetchedAt, /^\d{4}-\d{2}-\d{2}T/)
  assert.equal(capture.source.raw?.sha256, digest(html))
  assert.equal(capture.source.raw?.bytes, Buffer.byteLength(html))
  assert.deepEqual(capture.raw, Buffer.from(html))
  const full = await readSource('https://example.org/article', 1000, async () => response(html, 'https://example.org/article'))
  assert.match(full.source.body, /One & two/)
  assert.match(full.source.body, /<b>literal<\/b>/)
  assert.doesNotMatch(full.source.body, /discard|Title/)
  assert.equal(full.source.truncated, false)
})

test('unavailable, non-text and incomplete sources never become usable bodies', async () => {
  const missing = await readSource('https://example.org/missing', 100, async () => response('gone', 'https://example.org/missing', 'text/plain', 404))
  assert.equal(missing.source.status, 'unavailable')
  assert.equal(missing.source.httpStatus, 404)
  assert.equal(missing.source.body, '')
  assert.equal(missing.source.raw?.sha256, digest('gone'))
  assert.match(missing.source.error!, /HTTP 404/)
  const pdf = await readSource('https://example.org/file', 100, async () => response('%PDF-fixture', 'https://example.org/file', 'application/pdf'))
  assert.equal(pdf.source.status, 'unavailable')
  assert.match(pdf.source.error!, /Unsupported source type/)
  const oversized = await readSource('https://example.org/huge', 100, async () => response(Buffer.alloc((4 << 20) + 1, 120), 'https://example.org/huge', 'text/plain'))
  assert.equal(oversized.source.status, 'unavailable')
  assert.equal(oversized.source.raw, null)
  assert.equal(oversized.raw, undefined)
  const failed = await readSource('https://example.org/error', 100, async () => { throw new Error('transport token=fixture-private') })
  assert.equal(failed.source.status, 'unavailable')
  assert.doesNotMatch(JSON.stringify(failed), /fixture-private/)
  const empty = await readSource('https://example.org/app', 100, async () => response('<html><script>render everything</script></html>', 'https://example.org/app'))
  assert.equal(empty.source.status, 'unavailable')
  assert.equal(empty.source.body, '')
})

test('source URLs reject private and credential-bearing locators before a request', async () => {
  let calls = 0
  const request = async () => { ++calls; return response('unused', 'https://example.org/') }
  for (const url of ['https://127.0.0.1/private', 'https://example.org/?token=fixture', 'https://reddit.com/r/fixture'])
    await assert.rejects(readSource(url, 100, request), /public HTTPS source/)
  await assert.rejects(readSource('https://example.org/', 0, request), /max-chars/)
  assert.equal(calls, 0)
  const redirected = await readSource('https://example.org/', 100, async () => response('do not retain', 'https://example.org/?token=fixture'))
  assert.equal(redirected.source.status, 'unavailable')
  assert.equal(redirected.source.finalUrl, null)
  assert.equal(redirected.raw, undefined)
})

test('collection saves exact search replies, deduplicates URLs and retains partial body failures', async t => {
  const { path } = fixture(t)
  const calls:string[] = []
  const article = '<title>Original</title><p>Actual page body for editing.</p>'
  const out = path('research')
  const collection = await collectSources('film materials', out, { engine:'ddg', limit:3, read:2, maxChars:9 }, async input => {
    const url = String(input)
    calls.push(url)
    if (new URL(url).hostname === 'html.duckduckgo.com') return response(results, url)
    return url.endsWith('/article') ? response(article, url) : response('gone', url, 'text/plain', 404)
  })
  assert.equal(calls.length, 3)
  assert.deepEqual(calls.slice(1), ['https://example.org/article', 'https://example.org/missing'])
  assert.equal(collection.status, 'partial')
  assert.deepEqual(collection.results.map(row => row.evidence), ['search_excerpt', 'search_excerpt'])
  assert.deepEqual(collection.results.map(row => row.bodyStatus), ['ok', 'unavailable'])
  assert.equal(collection.results[0].truncated, true)
  assert.equal(collection.requests[0].raw?.sha256, digest(results))
  assert.deepEqual(readFileSync(path('research/search/001.bin')), Buffer.from(results))
  const source = read(path('research/sources/001/source.json'))
  assert.equal(source.raw.file, 'response.bin')
  assert.equal(source.raw.sha256, digest(article))
  assert.equal(source.body, 'Actual pa')
  assert.equal(source.evidence, 'body')
  assert.deepEqual(readFileSync(path('research/sources/001/response.bin')), Buffer.from(article))
  assert.match(readFileSync(path('research/index.md'), 'utf8'), /Search excerpts are not page bodies/)
  assert.deepEqual(read(path('research/index.json')), collection)
  assert.equal(existsSync(path('research/sources/002/body.txt')), false)
})

test('collect reads no pages by default, and existing outputs are rejected before network activity', async t => {
  const { path } = fixture(t)
  let calls = 0
  const request = async (input:string|URL) => { ++calls; return response(results, String(input)) }
  const result = await collectSources('fixture', path('batch'), { engine:'ddg' }, request)
  assert.equal(calls, 1)
  assert.equal(result.status, 'ok')
  assert.ok(result.results.every(row => row.bodyStatus === 'not_requested'))
  assert.equal(existsSync(path('batch/sources')), false)
  writeFileSync(path('batch/keep.txt'), 'keep')
  await assert.rejects(collectSources('fixture', path('batch'), { engine:'ddg' }, request), /already exists/)
  assert.equal(calls, 1)
  assert.equal(readFileSync(path('batch/keep.txt'), 'utf8'), 'keep')
  await assert.rejects(collectSources('fixture', path('bad'), { read:21, limit:30 }, request), /--read/)
  assert.equal(existsSync(path('bad')), false)
})

test('collection reads at most three bodies together and keeps search order through partial failures', async t => {
  const { path } = fixture(t)
  const html = Array.from({ length:6 }, (_, i) =>
    '<a class="result__a" href="https://example.org/page-' + i + '">Source ' + i + '</a>').join('\n')
  let active = 0, peak = 0, started = 0
  let releaseWave:()=>void = () => {}, releaseFirst:()=>void = () => {}
  const wave = new Promise<void>(resolve => { releaseWave = resolve })
  const first = new Promise<void>(resolve => { releaseFirst = resolve })
  const finished:number[] = []
  const collection = await collectSources('fixture', path('parallel'), { engine:'ddg', limit:6, read:6 }, async input => {
    const url = String(input)
    if (new URL(url).hostname === 'html.duckduckgo.com') return response(html, url)
    const index = Number(url.split('-').at(-1))
    peak = Math.max(peak, ++active)
    if (++started === 3) releaseWave()
    await wave
    if (index === 0) await first
    if (index === 2) releaseFirst()
    finished.push(index)
    --active
    return response('Page ' + index, url, 'text/plain', index === 1 ? 404 : 200)
  })
  assert.equal(peak, 3)
  assert.equal(active, 0)
  assert.ok(finished.indexOf(2) < finished.indexOf(0))
  assert.equal(collection.status, 'partial')
  assert.deepEqual(collection.results.map(row => row.title), Array.from({ length:6 }, (_, i) => 'Source ' + i))
  assert.deepEqual(collection.results.map(row => row.bodyStatus), ['ok', 'unavailable', 'ok', 'ok', 'ok', 'ok'])
  for (const [index, row] of collection.results.entries()) {
    const sourcePath = 'sources/' + String(index + 1).padStart(3, '0') + '/source.json'
    assert.equal(row.source, sourcePath)
    assert.equal(read(path('parallel', sourcePath)).url, 'https://example.org/page-' + index)
  }
})

test('failed searches save received error responses and explicitly unavailable indexes', async t => {
  const { path } = fixture(t)
  const result = await collectSources('fixture', path('failed'), { engine:'ddg', read:1 },
    async input => response('provider unavailable', String(input), 'text/plain', 503))
  assert.equal(result.status, 'unavailable')
  assert.equal(result.requests[0].httpStatus, 503)
  assert.equal(result.requests[0].status, 'unavailable')
  assert.deepEqual(result.results, [])
  assert.equal(readFileSync(path('failed/search/001.bin'), 'utf8'), 'provider unavailable')
  assert.equal(read(path('failed/index.json')).status, 'unavailable')
})

test('Google collection redacts authentication locators and reflected credentials while hashing original and saved replies', async t => {
  const { path } = fixture(t)
  const previousKey = process.env.GOOGLE_API_KEY, previousId = process.env.GOOGLE_CSE_ID
  t.after(() => {
    if (previousKey === undefined) delete process.env.GOOGLE_API_KEY
    else process.env.GOOGLE_API_KEY = previousKey
    if (previousId === undefined) delete process.env.GOOGLE_CSE_ID
    else process.env.GOOGLE_CSE_ID = previousId
  })
  process.env.GOOGLE_API_KEY = 'fixture-private-key'
  process.env.GOOGLE_CSE_ID = 'fixture-private-cse'
  const raw = JSON.stringify({ items:[{ title:'Reference', link:'https://example.org/article', snippet:'A useful excerpt.' }],
    debug:'fixture-private-key fixture-private-cse' })
  const collection = await collectSources('material', path('google'), { engine:'google' },
    async input => response(raw, String(input), 'application/json'))
  assert.equal(collection.status, 'ok')
  const record = collection.requests[0]
  assert.equal(record.raw?.redacted, true)
  assert.equal(record.responseSha256, digest(raw))
  const saved = readFileSync(path('google/search/001.bin'))
  assert.equal(record.raw?.sha256, digest(saved))
  assert.notEqual(record.raw?.sha256, record.responseSha256)
  for (const name of ['index.json', 'index.md', 'search/001.bin']) {
    const data = readFileSync(path('google', name), 'utf8')
    assert.doesNotMatch(data, /fixture-private-key|fixture-private-cse|[?&]key=|[?&]cx=/)
  }
})

test('research CLI exposes one command surface and validates new arguments without fetching', t => {
  const { cli, path } = fixture(t)
  const help = cli(['research', '--help'])
  assert.match(help.stdout, /research read <URL>/)
  assert.match(help.stdout, /research collect <query>/)
  cli(['research', 'read', 'https://127.0.0.1/', '--out', path('blocked')], 1)
  cli(['research', 'read', 'https://example.org/', '--max-chars', '0'], 1)
  cli(['research', 'collect', 'fixture'], 1)
  cli(['research', 'collect', 'fixture', '--out', path('bad'), '--read', '-1'], 1)
  assert.equal(existsSync(path('blocked')), false)
  assert.equal(existsSync(path('bad')), false)
})

test('read and collect commands return failure for unavailable bodies while preserving reviewable output', async t => {
  const { path } = fixture(t)
  const stdout = t.mock.method(console, 'log', () => {})
  t.mock.method(console, 'error', () => {})
  const url = 'https://example.org/article'
  assert.equal(await researchMain(['read', url, '--out', path('read'), '--json'],
    async () => response('<p>A source.</p>', url)), 0)
  assert.equal(JSON.parse(stdout.mock.calls.at(-1)!.arguments[0]).status, 'ok')
  assert.equal(read(path('read/source.json')).finalUrl, url)
  assert.equal(readFileSync(path('read/body.txt'), 'utf8'), 'A source.\n')
  assert.equal(await researchMain(['read', url, '--out', path('unavailable'), '--json'],
    async () => response('not found', url, 'text/plain', 404)), 1)
  assert.equal(read(path('unavailable/source.json')).status, 'unavailable')
  assert.equal(existsSync(path('unavailable/body.txt')), false)
  assert.equal(await researchMain(['collect', 'fixture', '--out', path('partial'), '--engine', 'ddg', '--read', '1'],
    async input => String(input).includes('duckduckgo.com') ? response(results, String(input))
      : response('not found', String(input), 'text/plain', 404)), 1)
  assert.equal(read(path('partial/index.json')).status, 'partial')
})
