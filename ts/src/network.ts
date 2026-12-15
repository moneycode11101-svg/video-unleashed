import dns from 'node:dns/promises'
import https from 'node:https'
import { BlockList, isIP } from 'node:net'
import { addAbortListener } from 'node:events'

const special = new BlockList()
const unicast = new BlockList()
unicast.addSubnet('2000::', 3, 'ipv6')

for (const cidr of [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8',
  '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24',
  '192.31.196.0/24', '192.52.193.0/24', '192.88.99.0/24', '192.168.0.0/16',
  '192.175.48.0/24', '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24',
  '224.0.0.0/4', '240.0.0.0/4', '2001::/23', '2001:db8::/32', '2002::/16',
  '3fff::/20', '2620:4f:8000::/48'
]) {
  const [address, bits] = cidr.split('/')
  special.addSubnet(address, Number(bits), isIP(address) === 4 ? 'ipv4' : 'ipv6')
}

export function isPublicIP(address: string): boolean {
  const family = isIP(address)
  if (family === 4) return !special.check(address, 'ipv4')
  return family === 6 && !address.includes('%') && unicast.check(address, 'ipv6') && !special.check(address, 'ipv6')
}

function rejected(): Error {
  return new Error('Expected a public HTTPS URL on port 443')
}

const socialHost = /(?:^|\.)(?:x\.com|twitter\.com|twimg\.com|t\.co|reddit\.com|redd\.it|redditmedia\.com|redditstatic\.com|instagram\.com|facebook\.com|fb\.com|tiktok\.com|threads\.net|threads\.com|linkedin\.com|bsky\.app|snapchat\.com|mastodon\.social|weibo\.com|pinterest\.com)$/i

export function checkUrl(input: string | URL): URL {
  const raw = String(input)
  if (/[\s\\\x00-\x1f\x7f]/.test(raw) || !/^https:\/\/[^/?#]+/i.test(raw)) throw rejected()
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw rejected()
  }
  if (url.protocol !== 'https:' || url.port || url.username || url.password || raw.split('/')[2].includes('@')) throw rejected()
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (isIP(host)) {
    if (!isPublicIP(host)) throw rejected()
  } else {
    if (socialHost.test(host) || !host.includes('.') || /\.(?:localhost|local|internal|home|lan|onion|invalid)$/i.test(host)) throw rejected()
    if (host.length > 253 || host.split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) throw rejected()
  }
  url.hash = ''
  return url
}

type Target = { address: string; family: number }
type Options = RequestInit & { maxBytes?: number; timeoutMs?: number }
type Handler = {
  onConnect: (abort: (error?: Error) => void) => void
  onHeaders: (status: number, headers: Buffer[], resume: () => void, statusText: string) => boolean
  onData: (chunk: Buffer) => boolean
  onComplete: (trailers: Buffer[]) => void
  onError: (error: Error) => void
}

function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const listener = addAbortListener(signal, () => reject(signal.reason))
    operation.then(resolve, reject).finally(() => listener[Symbol.dispose]())
  })
}

async function resolveTarget(url: URL, signal: AbortSignal): Promise<Target> {
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (isIP(host)) return { address: host, family: isIP(host) }
  let ips: Target[]
  try {
    ips = await abortable(dns.lookup(host, { all: true, order: 'ipv4first' }), signal)
  } catch {
    signal.throwIfAborted()
    throw new Error('Public host lookup failed')
  }
  if (!ips.length || ips.some(ip => !isPublicIP(ip.address) || isIP(ip.address) !== ip.family)) throw rejected()
  return ips[0]
}

export async function requirePublicUrl(input: string | URL): Promise<URL> {
  const url = checkUrl(input)
  await resolveTarget(url, AbortSignal.timeout(10_000))
  return url
}

function pinnedTransport(url: URL, target: Target, maxBytes: number) {
  return {
    dispatch(options: { origin: string; path: string; method: string; headers: Record<string, string> }, handler: Handler) {
      if (String(options.origin) !== url.origin || options.method !== 'GET' || options.path !== url.pathname + url.search) throw rejected()
      const req = https.request(url, {
        method: 'GET',
        agent: false,
        autoSelectFamily: false,
        family: target.family,
        rejectUnauthorized: true,
        lookup: (_host, _options, done) => done(null, target.address, target.family),
        headers: options.headers
      })
      let settled = false
      const fail = (error: Error) => {
        if (settled) return
        settled = true
        req.destroy()
        handler.onError(error)
      }
      req.once('error', fail)
      req.once('response', reply => {
        const headers = reply.rawHeaders.map(field => Buffer.from(field, 'latin1'))
        const size = Number(reply.headers['content-length'])
        if (size > maxBytes) return fail(new Error('Response too large'))
        let count = 0
        reply.once('error', fail)
        reply.once('aborted', () => fail(new Error('Truncated response')))
        const flowing = handler.onHeaders(reply.statusCode ?? 0, headers, () => reply.resume(), reply.statusMessage ?? '')
        reply.on('data', chunk => {
          count += chunk.length
          if (count > maxBytes) return fail(new Error('Response too large'))
          if (!settled && !handler.onData(chunk)) reply.pause()
        })
        if (!flowing) reply.pause()
        reply.once('end', () => {
          if (settled) return
          settled = true
          handler.onComplete([])
        })
      })
      handler.onConnect(error => fail(error ?? new Error('Download cancelled')))
      if (!settled) req.end()
      return true
    }
  }
}

const redirectCodes = new Set([301, 302, 303, 307, 308])

export async function publicFetch(input: string | URL, init: Options = {}): Promise<Response> {
  const { maxBytes = 256 * 1024 * 1024, timeoutMs = 30_000 } = init
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 512 * 1024 * 1024) throw new Error('Invalid byte limit')
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000) throw new Error('Invalid timeout')
  if ((init.method ?? 'GET').toUpperCase() !== 'GET' || init.body != null) throw new Error('Public GET requests only')
  const headers = new Headers(init.headers)
  for (const key of headers.keys()) {
    if (!['accept', 'accept-language', 'user-agent', 'range'].includes(key)) throw new Error('Unsupported public request header')
  }
  if (!headers.has('user-agent')) headers.set('user-agent', 'video-unleashed/1.0 (media attribution client)')
  headers.set('accept-encoding', 'identity')
  const timeout = AbortSignal.timeout(timeoutMs)
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout
  let url = checkUrl(input)
  for (let hop = 0; hop <= 5; ++hop) {
    signal.throwIfAborted()
    const target = await resolveTarget(url, signal)
    const request = { headers, signal, redirect: 'manual' as const, credentials: 'omit' as const, dispatcher: pinnedTransport(url, target, maxBytes) }
    let response: Response
    try {
      response = await fetch(url, request)
    } catch {
      signal.throwIfAborted()
      throw new Error('Public HTTPS request failed or exceeded its limit')
    }
    if (redirectCodes.has(response.status)) {
      await response.body?.cancel().catch(() => {})
      const next = response.headers.get('location')
      if (!next || hop === 5 || /[\s\\\x00-\x1f\x7f]/.test(next)) throw new Error('Unsafe or excessive redirect')
      try {
        const destination = checkUrl(new URL(next, url))
        const keyed = url.hostname === 'api.klipy.com' || [...url.searchParams.keys()].some(key => /key|token|credential|signature|auth/i.test(key))
        if (keyed && url.origin !== destination.origin) throw rejected()
        url = destination
      } catch {
        throw rejected()
      }
      continue
    }
    const data: Uint8Array[] = []
    let bytes = 0
    try {
      if (response.body) {
        for await (const chunk of response.body) {
          bytes += chunk.byteLength
          if (bytes > maxBytes) throw new Error('Response too large')
          data.push(chunk)
        }
      }
    } catch {
      signal.throwIfAborted()
      throw new Error('Response was truncated or exceeded its limit')
    }
    const cleanHeaders = new Headers(response.headers)
    for (const key of ['content-encoding', 'transfer-encoding', 'set-cookie', 'content-length']) cleanHeaders.delete(key)
    cleanHeaders.set('content-length', String(bytes))
    const result = new Response(response.body ? Buffer.concat(data, bytes) : null, {
      status: response.status, statusText: response.statusText, headers: cleanHeaders
    })
    Object.defineProperties(result, {
      url: { value: url.href },
      redirected: { value: hop > 0 }
    })
    return result
  }
  throw new Error('Too many redirects')
}
