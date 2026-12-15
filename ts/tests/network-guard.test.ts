import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import dns from 'node:dns/promises'
import https from 'node:https'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { gzipSync } from 'node:zlib'
import { checkUrl, isPublicIP, publicFetch, requirePublicUrl } from '../src/network.ts'

const ip = '93.184.216.34'
const origin = 'https://www.example.org'
const publicAnswer = [{ address: ip, family: 4 }]

type Reply = { code?: number; headers?: Record<string, string>; data?: Buffer[] }

function transport(t: TestContext, replies: Reply[]) {
  const calls: { url: string; address: string; headers: Record<string, string> }[] = []
  t.mock.method(https, 'request', (url: URL, options: any) => {
    const reply = replies.shift()
    assert.ok(reply)
    assert.equal(options.agent, false)
    assert.equal(options.rejectUnauthorized, true)
    assert.equal(options.autoSelectFamily, false)
    options.lookup(url.hostname, {}, (err: Error | null, address: string, family: number) => {
      assert.equal(err, null)
      assert.equal(family, 4)
      calls.push({ url: url.href, address, headers: options.headers })
    })
    const response = Object.assign(Readable.from(reply.data ?? []), {
      statusCode: reply.code ?? 200, statusMessage: 'OK', headers: reply.headers ?? {},
      rawHeaders: Object.entries(reply.headers ?? {}).flat()
    })
    const req = Object.assign(new EventEmitter(), {
      end() { queueMicrotask(() => req.emit('response', response)) },
      destroy() { response.destroy() }
    })
    return req
  })
  return calls
}

test('IP policy accepts global unicast and rejects private, experimental and transition ranges', () => {
  for (const value of [ip, '8.8.8.8', '2606:4700:4700::1111', '2001:4860:4860::8888']) assert.equal(isPublicIP(value), true, value)
  for (const value of [
    'invalid', '0.0.0.0', '10.50.1.2', '100.64.0.1', '127.0.0.1', '169.254.169.254', '172.31.255.255',
    '192.0.0.1', '192.0.2.5', '192.168.0.1', '198.19.0.1', '198.51.100.9', '203.0.113.1',
    '224.1.1.1', '255.255.255.255', '::', '::1', '::ffff:8.8.8.8', '::ffff:127.0.0.1', '64:ff9b::1',
    '2001:db8::1', '2002::1', '2001:2::1', 'fc00::1', 'fe80::1', 'ff02::1', '3fff::4'
  ]) assert.equal(isPublicIP(value), false, value)
})

test('bad origins are blocked before DNS and alternate IP notations are normalized', async t => {
  const resolve = t.mock.method(dns, 'lookup', () => { throw new Error('unexpected DNS') })
  for (const bad of [
    'ftp://example.org/a', 'http://example.org/', 'file:///tmp/unsafe', 'https://127.1/', 'https://www.reddit.com/a', 'https://x.com/a', 'https://m.twitter.com/a',
    'https://2130706433/', 'https://0x7f000001/', 'https://0177.0.0.1/', 'https://[::1]/',
    'https://[::ffff:c0a8:1]/', 'https://localhost/', 'https://sub.localhost./', 'https://lan.local/',
    'https://example.org:8080/', 'https://user:pw@example.org/', 'https://@example.org/',
    'https://example.org\\@127.0.0.1/', 'https://exam ple.org/', 'not a URL'
  ]) await assert.rejects(publicFetch(bad), /public HTTPS/, bad)
  assert.equal(resolve.mock.callCount(), 0)
  assert.equal(checkUrl(origin + ':443/file#discard').href, origin + '/file')
  assert.equal((await requirePublicUrl('https://[2606:4700:4700::1111]/')).protocol, 'https:')
})

test('mixed public and private DNS results and sensitive request headers fail closed', async t => {
  t.mock.method(dns, 'lookup', async () => [...publicAnswer, { address: 'fd00::1', family: 6 }])
  const calls = transport(t, [])
  await assert.rejects(publicFetch(origin), /public HTTPS/)
  await assert.rejects(publicFetch(origin, { headers: { cookie: 'example=1' } }), /header/)
  await assert.rejects(publicFetch(origin, { headers: { authorization: 'sample' } }), /header/)
  await assert.rejects(publicFetch(origin, { method: 'POST' }), /GET/)
  assert.equal(calls.length, 0)
})

test('one DNS resolution pins the address while keeping the TLS hostname', async t => {
  let lookups = 0
  t.mock.method(dns, 'lookup', async () => ++lookups === 1 ? publicAnswer : [{ address: '127.0.0.1', family: 4 }])
  const calls = transport(t, [{ headers: { 'content-type': 'application/json', 'set-cookie': 'ignored' }, data: [Buffer.from('{"ok":'), Buffer.from('true}')] }])
  const reply = await publicFetch(origin + '/result?lang=ko')
  assert.deepEqual(await reply.json(), { ok: true })
  assert.equal(reply.url, origin + '/result?lang=ko')
  assert.equal(reply.redirected, false)
  assert.equal(calls[0].address, ip)
  assert.equal(calls[0].url, origin + '/result?lang=ko')
  assert.equal(calls[0].headers.cookie, undefined)
  assert.equal(reply.headers.get('set-cookie'), null)
  assert.equal(lookups, 1)
})

test('buffered public responses retain the validated final URL for source provenance', async t => {
  t.mock.method(dns, 'lookup', async () => publicAnswer)
  transport(t, [
    { code:302, headers:{ location:'/article#section' } },
    { headers:{ 'content-type':'text/plain' }, data:[Buffer.from('article')] }
  ])
  const response = await publicFetch(origin + '/start')
  assert.equal(response.url, origin + '/article')
  assert.equal(response.redirected, true)
  assert.equal(await response.text(), 'article')
})

test('every redirect is revalidated, including relative redirects and re-resolution', async t => {
  let count = 0
  t.mock.method(dns, 'lookup', async () => ++count > 2 ? [{ address: '10.0.0.7', family: 4 }] : publicAnswer)
  const calls = transport(t, [{ code: 302, headers: { location: '/next' } }, { code: 307, headers: { location: 'https://cdn.example.org/end' } }])
  await assert.rejects(publicFetch(origin), /public HTTPS/)
  assert.deepEqual(calls.map(call => call.url), [origin + '/', origin + '/next'])
  assert.equal(count, 3)
})

test('redirect cap, unsafe locations and response limits are enforced offline', async t => {
  t.mock.method(dns, 'lookup', async () => publicAnswer)
  transport(t, [
    ...Array.from({ length: 6 }, () => ({ code: 301, headers: { location: '/loop' } })),
    { code: 302, headers: { location: 'http://example.org/' } },
    { code: 308, headers: { location: 'https://[::1]/private' } },
    { headers: { 'content-length': '1000' }, data: [Buffer.from('x')] },
    { data: [Buffer.from('hello'), Buffer.from('there')] },
    { headers: { 'content-encoding': 'gzip' }, data: [gzipSync('a'.repeat(4096))] },
    { code: 404, data: [Buffer.from('missing')] }
  ])
  await assert.rejects(publicFetch(origin), /redirect/)
  await assert.rejects(publicFetch(origin), /public HTTPS/)
  await assert.rejects(publicFetch(origin), /public HTTPS/)
  await assert.rejects(publicFetch(origin, { maxBytes: 10 }), /limit/)
  await assert.rejects(publicFetch(origin, { maxBytes: 7 }), /limit/)
  await assert.rejects(publicFetch(origin, { maxBytes: 96 }), /limit/)
  const missing = await publicFetch(origin)
  assert.equal(missing.status, 404)
  assert.equal(await missing.text(), 'missing')
})

test('aborts interrupt DNS before transfer and failure text contains no query data', async t => {
  const ctrl = new AbortController()
  t.mock.method(dns, 'lookup', () => new Promise(() => {}))
  const calls = transport(t, [])
  const reading = publicFetch(origin, { signal: ctrl.signal })
  ctrl.abort()
  await assert.rejects(reading, { name: 'AbortError' })
  await assert.rejects(publicFetch('https://127.0.0.1/?s=do-not-print'), err => !String(err).includes('do-not-print'))
  assert.equal(calls.length, 0)
})

test('social redirects and cross-site provider key redirects are rejected without sending a second request', async t => {
  t.mock.method(dns, 'lookup', async () => publicAnswer)
  const calls = transport(t, [
    { code: 302, headers: { location: 'https://m.reddit.com/a' } },
    { code: 301, headers: { location: 'https://other.example.org/page' } }
  ])
  await assert.rejects(publicFetch(origin), /public HTTPS/)
  await assert.rejects(publicFetch(origin + '/api?key=fixture'), /public HTTPS/)
  assert.equal(calls.length, 2)
})
