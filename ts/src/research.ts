import { copyFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { dirname, extname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { publicFetch } from './network.ts'
import { decodeEntities, execute, parallel, plainText, publicLocator, requestJson, requestMedia, temporary } from './media.ts'
import type { Requester } from './media.ts'

type Cue = { start:number; end:number; text:string }
type Result = { title:string; url:string; snippet:string }

type RawRecord = { bytes:number; sha256:string; file?:string; redacted?:boolean }
export type SourceRecord = {
  schema:'vf-research-source@1'; url:string; finalUrl:string|null; fetchedAt:string
  evidence:'body'; status:'ok'|'unavailable'; httpStatus:number|null; contentType:string|null
  extraction:'static-html'|'text'|null; title:string; body:string; textChars:number
  truncated:boolean; raw:RawRecord|null; error?:string
}
type SourceCapture = { source:SourceRecord; raw?:Buffer }
type SearchRecord = {
  url:string|null; finalUrl:string|null; fetchedAt:string; httpStatus:number|null
  status:'ok'|'unavailable'; responseSha256?:string; raw?:RawRecord; error?:string
}
type CollectedResult = Result & {
  evidence:'search_excerpt'; bodyStatus:'not_requested'|'ok'|'unavailable'; source?:string; truncated?:boolean
}
type Collection = {
  schema:'vf-research-collection@1'; query:string; engine:string; fetchedAt:string
  status:'ok'|'partial'|'unavailable'; requests:SearchRecord[]; results:CollectedResult[]; error?:string
}

const sourceByteLimit = 4 << 20
const sha256 = (data:Buffer) => createHash('sha256').update(data).digest('hex')

function characterLimit(value:number) {
  if (!Number.isSafeInteger(value) || value < 1 || value > 200_000) throw new Error('Expected --max-chars in 1..200000')
}

function sourceUrl(input:string) {
  if (!publicLocator(input)) throw new Error('Expected a public HTTPS source URL without credentials')
  const url = new URL(input)
  url.hash = ''
  return url.href
}

function sourceText(raw:Buffer, contentType:string) {
  const mime = contentType.split(';')[0].trim().toLowerCase()
  if (mime && !/^(?:text\/(?:html|plain|markdown)|application\/(?:xhtml\+xml|json|[\w.+-]+\+json|xml))$/.test(mime))
    throw new Error('Unsupported source type; use a public HTML or text page')
  const charset = /charset\s*=\s*["']?([^;\s"']+)/i.exec(contentType)?.[1] ?? 'utf-8'
  let text:string
  try { text = new TextDecoder(charset, { fatal:true }).decode(raw) }
  catch { throw new Error('Source text encoding is unavailable') }
  if (text.includes('\u0000')) throw new Error('Source is not usable text')
  const html = /^(?:text\/html|application\/xhtml\+xml)$/.test(mime) ||
    (!mime && /^\s*(?:<!doctype\s+html|<(?:html|head|title|body|main|article|p)\b)/i.test(text))
  const title = html ? plainText(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(text)?.[1] ?? '') : ''
  if (html) {
    text = text.replace(/<!--[\s\S]*?(?:-->|$)/g, '')
      .replace(/<(script|style|template|noscript|svg|head|title)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, '')
      .replace(/<\/?(?:p|div|h[1-6]|li|ul|ol|section|article|main|blockquote|pre|tr|br|hr)\b[^>]*>/gi, '\n')
      .replace(/<\/?(?:td|th)\b[^>]*>/gi, '\t').replace(/<[^>]*>/g, '')
    text = decodeEntities(text)
  }
  text = text.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .split('\n').map(line => line.replace(/[\t \u00a0]+/g, ' ').trim()).join('\n').replace(/\n{3,}/g, '\n\n').trim()
  return { title, text, extraction:html ? 'static-html' as const : 'text' as const }
}

/** Static public text, not a browser render or a claim of complete article extraction. */
export async function readSource(input:string, maxChars = 20_000, request:Requester = publicFetch):Promise<SourceCapture> {
  characterLimit(maxChars)
  const url = sourceUrl(input)
  const source:SourceRecord = {
    schema:'vf-research-source@1', url, finalUrl:null, fetchedAt:new Date().toISOString(),
    evidence:'body', status:'unavailable', httpStatus:null, contentType:null,
    extraction:null, title:'', body:'', textChars:0, truncated:false, raw:null
  }
  let raw:Buffer|undefined
  try {
    const response = await request(url, {
      maxBytes:sourceByteLimit, timeoutMs:30_000,
      headers:{ accept:'text/html, application/xhtml+xml, text/plain, text/markdown;q=0.9' }
    })
    source.fetchedAt = new Date().toISOString()
    source.httpStatus = response.status
    source.contentType = response.headers.get('content-type')
    if (response.url) source.finalUrl = sourceUrl(response.url)
    raw = Buffer.from(await response.arrayBuffer())
    if (raw.length > sourceByteLimit) { raw = undefined; throw new Error('limit') }
    source.raw = { bytes:raw.length, sha256:sha256(raw) }
  } catch {
    source.error = 'Public source unavailable, rejected, truncated, or over the 4 MiB response limit'
    return { source }
  }
  if (source.httpStatus! < 200 || source.httpStatus! >= 300) {
    source.error = 'Public source HTTP ' + source.httpStatus
  } else {
    try {
      const parsed = sourceText(raw, source.contentType ?? '')
      source.title = parsed.title
      source.extraction = parsed.extraction
      source.textChars = parsed.text.length
      source.body = parsed.text.slice(0, maxChars).replace(/[\ud800-\udbff]$/, '')
      source.truncated = source.body.length < source.textChars
      if (!source.body) throw new Error('No usable static text in source response')
      source.status = 'ok'
    } catch (error) { source.error = (error as Error).message }
  }
  return { source, raw }
}

async function freshDirectory(output:string) {
  const path = resolve(output)
  await mkdir(dirname(path), { recursive:true })
  try { await mkdir(path) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('Output directory already exists; choose a new --out directory')
    throw error
  }
  return path
}

const saveJson = (path:string, data:unknown) => writeFile(path, JSON.stringify(data, null, 2) + '\n', { flag:'wx' })

async function saveSource(path:string, capture:SourceCapture) {
  if (capture.raw) {
    capture.source.raw!.file = 'response.bin'
    await writeFile(join(path, 'response.bin'), capture.raw, { flag:'wx' })
  }
  if (capture.source.status === 'ok') await writeFile(join(path, 'body.txt'), capture.source.body + '\n', { flag:'wx' })
  await saveJson(join(path, 'source.json'), capture.source)
}

function searchLocation(input:string, redact:(text:string)=>string) {
  try {
    const url = new URL(input)
    for (const key of [...url.searchParams.keys()]) if (/key|token|secret|auth|password|credential|signature|^cx$/i.test(key)) url.searchParams.delete(key)
    return sourceUrl(redact(url.href))
  } catch { return null }
}

/** Save the responses that produced the index; page reads are explicit and use no model. */
export async function collectSources(query:string, output:string,
  options:{limit?:number; read?:number; engine?:string; maxChars?:number} = {}, request:Requester = publicFetch):Promise<Collection> {
  const { limit = 8, read = 0, engine = 'auto', maxChars = 20_000 } = options
  if (!query.trim() || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('Expected a query and limit of 1..100')
  if (!Number.isSafeInteger(read) || read < 0 || read > Math.min(limit, 20)) throw new Error('Expected --read in 0..min(limit, 20)')
  if (!['auto','google','ddg'].includes(engine)) throw new Error('Unknown search engine')
  characterLimit(maxChars)
  const secrets = [process.env.GOOGLE_API_KEY, process.env.GOOGLE_CSE_ID].filter((value):value is string => !!value)
  const redact = (text:string) => secrets.flatMap(value => [value, encodeURIComponent(value)])
    .reduce((safe, value) => safe.split(value).join('[redacted]'), text)
  const path = await freshDirectory(output)
  await mkdir(join(path, 'search'))
  const collection:Collection = {
    schema:'vf-research-collection@1', query:redact(query), engine, fetchedAt:new Date().toISOString(),
    status:'ok', requests:[], results:[]
  }
  let writeFailure:unknown
  const captureRequest:Requester = async (input, init) => {
    const record:SearchRecord = { url:searchLocation(String(input), redact), finalUrl:null,
      fetchedAt:new Date().toISOString(), httpStatus:null, status:'unavailable' }
    collection.requests.push(record)
    let response:Response, raw:Buffer
    try {
      response = await request(input, init)
      record.fetchedAt = new Date().toISOString()
      record.httpStatus = response.status
      record.finalUrl = response.url ? searchLocation(response.url, redact) : null
      raw = Buffer.from(await response.clone().arrayBuffer())
      if (raw.length > (init?.maxBytes ?? (8 << 20))) throw new Error('limit')
    } catch {
      record.error = 'Search response unavailable, rejected, truncated, or over its response limit'
      throw new Error(record.error)
    }
    const text = raw.toString('utf8'), safe = redact(text)
    const saved = text === safe ? raw : Buffer.from(safe)
    const file = 'search/' + String(collection.requests.length).padStart(3, '0') + '.bin'
    record.responseSha256 = sha256(raw)
    record.raw = { file, bytes:saved.length, sha256:sha256(saved), redacted:text !== safe }
    record.status = response.ok ? 'ok' : 'unavailable'
    if (!response.ok) record.error = 'Search HTTP ' + response.status
    try { await writeFile(join(path, file), saved, { flag:'wx' }) }
    catch (error) { writeFailure = error; throw error }
    return response
  }
  try {
    const rows = await webSearch(query, limit, engine, captureRequest)
    const seen = new Set<string>()
    for (const row of rows) {
      const url = sourceUrl(row.url)
      if (seen.has(url)) continue
      seen.add(url)
      collection.results.push({ title:redact(row.title), url, snippet:redact(row.snippet), evidence:'search_excerpt', bodyStatus:'not_requested' })
    }
  } catch {
    if (writeFailure) throw writeFailure
    collection.status = 'unavailable'
    collection.error = 'Search unavailable; retained responses and request status describe what was received'
  }
  if (read && collection.results.length) await mkdir(join(path, 'sources'))
  await parallel(collection.results.slice(0, read), 3, async (row, i) => {
    const dir = 'sources/' + String(i + 1).padStart(3, '0')
    await mkdir(join(path, dir))
    const capture = await readSource(row.url, maxChars, request)
    await saveSource(join(path, dir), capture)
    row.source = dir + '/source.json'
    row.bodyStatus = capture.source.status
    row.truncated = capture.source.truncated
    if (row.bodyStatus === 'unavailable') collection.status = 'partial'
  })
  await saveJson(join(path, 'index.json'), collection)
  const escape = (text:string) => text.replace(/[\\`*_[\]<>]/g, '\\$&').replace(/\s+/g, ' ')
  const lines = ['# Research collection', '', 'Query: ' + escape(collection.query),
    'Status: ' + collection.status, 'Captured at: ' + collection.fetchedAt, '',
    'Search excerpts are not page bodies. Static text may omit client-rendered content. Raw responses and provenance are in index.json and source.json.', '']
  if (collection.error) lines.push(collection.error, '')
  for (const [i, row] of collection.results.entries()) lines.push(
    '## ' + (i + 1) + '. ' + escape(row.title.slice(0, 160)), '', row.url, '',
    'Search excerpt: ' + escape(row.snippet.slice(0, 240)), '',
    'Body: ' + row.bodyStatus + (row.truncated ? ' (display truncated; raw response retained)' : '') +
      (row.source ? '; ' + row.source : ''), '')
  await writeFile(join(path, 'index.md'), lines.join('\n'), { flag:'wx' })
  return collection
}

function seconds(text:string) {
  return text.replace(',', '.').split(':').reduce((n, p) => 60 * n + Number(p), 0)
}

export function parseVtt(text:string): Cue[] {
  const cues:Cue[] = []
  const time = /^((?:\d+:)?\d{2}:\d{2}[.,]\d{3})\s+-->\s+((?:\d+:)?\d{2}:\d{2}[.,]\d{3})/
  let previous:string[] = []
  for (const block of text.replace(/^\ufeff/, '').replace(/\r\n?/g, '\n').split(/\n[ \t]*\n/)) {
    const lines = block.trim().split('\n')
    if (/^(?:NOTE|STYLE|REGION|WEBVTT)(?:\s|$)/.test(lines[0])) continue
    const index = time.test(lines[0]) ? 0 : 1
    const stamp = time.exec(lines[index] ?? '')
    if (!stamp) continue
    const start = seconds(stamp[1]), end = seconds(stamp[2])
    const content = plainText(lines.slice(index + 1).join(' '))
    if (!content || !Number.isFinite(end) || end <= start) continue
    const words = content.split(' ')
    const last = cues.at(-1)
    let match = 0
    if (last && start <= last.end + 0.05) {
      for (let n = Math.min(previous.length, words.length); n > 0; --n) {
        if (previous[previous.length - n] === words[0] &&
            previous.slice(-n).every((word, i) => word === words[i])) {
          match = n
          break
        }
      }
    }
    previous = words
    if (match < words.length) cues.push({start, end, text:words.slice(match).join(' ')})
    else if (last) last.end = Math.max(last.end, end)
  }
  return cues
}

export function searchCues(cues:Cue[], pattern:string|RegExp, context = 2) {
  if (!Number.isSafeInteger(context) || context < 0) throw new Error('Context must be a nonnegative integer')
  const regex = typeof pattern === 'string' ? new RegExp(pattern, 'i') : pattern
  const found:Cue[] = []
  let next = 0
  for (let i = 0; i < cues.length; ++i) {
    regex.lastIndex = 0
    if (!regex.test(cues[i].text)) continue
    const stop = Math.min(cues.length, i + context + 1)
    for (let j = Math.max(next, i - context); j < stop; ++j) found.push(cues[j])
    next = stop
  }
  return found
}

export function youtubeUrl(input:string) {
  const id = /^[\w-]{11}$/
  let video = input
  if (!id.test(input)) {
    const reject = new Error('Expected an HTTPS YouTube URL or 11-character video ID')
    if (!publicLocator(input)) throw reject
    const url = new URL(input)
    if (/^(?:www\.)?youtu\.be$/.test(url.hostname)) video = url.pathname.replace(/^\/|\/$/g, '')
    else if (/^(?:(?:www|m|music)\.)?youtube\.com$/.test(url.hostname)) {
      video = url.pathname === '/watch' ? url.searchParams.get('v') ?? ''
        : url.pathname.match(/^\/(?:shorts|embed|live)\/([\w-]+)\/?$/)?.[1] ?? ''
    } else throw reject
    if (!id.test(video)) throw reject
  }
  return 'https://www.youtube.com/watch?v=' + video
}

async function download(video:string, args:string[]) {
  await execute('yt-dlp', ['--ignore-config', '--no-playlist', '--quiet', '--no-cache-dir', ...args, '--', youtubeUrl(video)])
}

export async function transcript(video:string, lang = 'en,ko') {
  if (!/^[\w]+(?:-[\w]+)*(?:,[\w]+(?:-[\w]+)*)*$/.test(lang)) throw new Error('Use comma-separated language codes')
  youtubeUrl(video)
  return temporary(async dir => {
    await download(video, ['--write-auto-subs', '--write-subs', '--skip-download', '--sub-format', 'vtt',
      '--sub-langs', lang, '-o', join(dir, 'sub.%(ext)s')])
    const files = await readdir(dir)
    for (const code of lang.split(',')) {
      const name = 'sub.' + code + '.vtt'
      if (!files.includes(name)) continue
      const cues = parseVtt(await readFile(join(dir, name), 'utf8'))
      if (cues.length) return cues
    }
    throw new Error('No usable captions for ' + lang)
  })
}

export async function ytClip(video:string, start:number, end:number, output:string, maxHeight = 720) {
  youtubeUrl(video)
  if (!(start >= 0 && end > start && Number.isFinite(end) && Number.isSafeInteger(maxHeight) && maxHeight > 0))
    throw new Error('Expected 0 <= from < to and a positive integer height')
  if (extname(output).toLowerCase() !== '.mp4') throw new Error('Expected an .mp4 destination')
  const out = resolve(output)
  const format = 'bv*[height<=' + maxHeight + ']+ba/b[height<=' + maxHeight + ']'
  await mkdir(dirname(out), { recursive:true })
  await temporary(async dir => {
    const base = join(dir, 'clip')
    await download(video, ['--download-sections', '*' + start + '-' + end, '--force-keyframes-at-cuts',
      '-f', format, '--merge-output-format', 'mp4', '--remux-video', 'mp4', '-o', base + '.%(ext)s'])
    const clip = base + '.mp4'
    if (!(await stat(clip)).size) throw new Error('No video in selected range')
    const pending = join(dirname(out), '.' + randomUUID() + '.mp4')
    try {
      await copyFile(clip, pending)
      await rename(pending, out)
    } finally {
      await rm(pending, { force:true })
    }
  })
}

export async function ytFrames(video:string, start:number, end:number, output:string, fps = 1, sheet = false, maxFrames = 96) {
  const url = youtubeUrl(video)
  if (!(Number.isFinite(start) && start >= 0 && Number.isFinite(end) && end > start && end <= 1e9))
    throw new Error('Expected 0 <= from < to <= 1000000000 in seconds')
  if (!(fps > 0 && fps <= 1000 && Number.isFinite(fps))) throw new Error('Expected FPS above 0 and at most 1000')
  if (!Number.isSafeInteger(maxFrames) || maxFrames < 1 || maxFrames > 480) throw new Error('Expected --max-frames in 1..480')
  const out = resolve(output)
  const { inspect, assertEmptyInspectionDestination } = await import('./inspect.ts')
  // Reject an existing packet before downloading, then let inspect recheck at
  // atomic publication. The downloaded clip is private temporary input only.
  await assertEmptyInspectionDestination(out)
  return temporary(async dir => {
    const clip = join(dir, 'slice.mp4')
    await ytClip(video, start, end, clip)
    return inspect(clip, out, { from: 0, to: end - start, fps, maxFrames, sound: false, frames: true,
      sheets: sheet, layout: 'flat', reference: { url, requested_from_seconds: start, requested_to_seconds: end } })
  })
}

function resultUrl(href:string) {
  try {
    const url = new URL(href, 'https://html.duckduckgo.com/')
    if (/^(?:html\.)?duckduckgo\.com$/.test(url.hostname) && url.pathname.startsWith('/l/'))
      return publicLocator(url.searchParams.get('uddg'))
    return publicLocator(href)
  } catch {
    return undefined
  }
}

function attribute(tag:string, name:string) {
  const match = new RegExp('\\s' + name + '\\s*=\\s*(?:"([^"]*)"|\\x27([^\\x27]*)\\x27|([^\\s>]+))', 'i').exec(tag)
  return decodeEntities(match?.[1] ?? match?.[2] ?? match?.[3] ?? '')
}

export function parseDdgHtml(text:string) {
  const rows:Result[] = []
  let current:Result|undefined
  let field:'title'|'snippet'|undefined
  let tag = ''
  let start = 0
  for (const m of text.matchAll(/<\/?([A-Za-z][\w:-]*)\b[^>]*>/g)) {
    const key = m[1].toLowerCase()
    if (m[0][1] === '/') {
      if (current && field && key === tag) {
        current[field] = plainText(text.slice(start, m.index))
        field = undefined
      }
      continue
    }
    const classes = attribute(m[0], 'class').split(/\s+/)
    if (key === 'a' && classes.includes('result__a')) {
      const url = resultUrl(attribute(m[0], 'href'))
      current = url ? { title:'', url, snippet:'' } : undefined
      if (current) rows.push(current)
      field = 'title'
    } else if (classes.includes('result__snippet')) field = 'snippet'
    else continue
    start = m.index + m[0].length
    tag = key
  }
  return rows.filter(row => row.title)
}

export async function webSearch(query:string, limit = 8, engine = 'auto', request:Requester = publicFetch) {
  if (!query.trim() || !Number.isSafeInteger(limit) || limit < 1 || limit > 100)
    throw new Error('Expected a query and limit of 1..100')
  if (!['auto','google','ddg'].includes(engine)) throw new Error('Unknown search engine')
  const key = process.env.GOOGLE_API_KEY, cx = process.env.GOOGLE_CSE_ID
  if (engine === 'ddg' || (engine === 'auto' && (!key || !cx))) {
    const url = new URL('https://html.duckduckgo.com/html/')
    url.searchParams.set('q', query)
    const data = await requestMedia(url, 4 << 20, request)
    return parseDdgHtml(data.toString('utf8')).slice(0, limit)
  }
  if (!key || !cx) throw new Error('Google search needs GOOGLE_API_KEY and GOOGLE_CSE_ID')
  const rows:Result[] = []
  for (let start = 1; start <= limit; start += 10) {
    const url = new URL('https://www.googleapis.com/customsearch/v1')
    url.search = new URLSearchParams({ q:query, key, cx, num:String(Math.min(10, limit-start+1)), start:String(start) }).toString()
    const data = await requestJson(url, request)
    for (const item of data.items ?? []) {
      const link = publicLocator(item.link)
      const title = plainText(item.title)
      if (!link || !title) continue
      const result = { title, url:link, snippet:plainText(item.snippet) }
      const text = JSON.stringify(result)
      if (![key,encodeURIComponent(key),cx,encodeURIComponent(cx)].some(value => text.includes(value))) rows.push(result)
    }
    if (!data.queries?.nextPage?.length) break
  }
  return rows.slice(0, limit)
}

export async function researchMain(args:string[], request:Requester = publicFetch):Promise<number> {
  const [command, input, ...tail] = args
  if (command === '--help' || command === '-h') {
    console.log('vf research web <query> [--limit 8] [--engine auto|google|ddg] [--json]\n' +
      'vf research read <URL> [--out DIR] [--max-chars 20000] [--json]\n' +
      'vf research collect <query> --out DIR [--limit 8] [--read 0] [--engine auto|google|ddg] [--max-chars 20000] [--json]\n' +
      'vf research yt-transcript <video> [--lang en,ko] [--find regex] [--context 2] [--json]\n' +
      'vf research yt-clip <video> --from SEC --to SEC --out file.mp4 [--max-height 720]\n' +
      'vf research yt-frames <video> --from SEC --to SEC --out NEW_OR_EMPTY_DIR [--fps 1] [--max-frames 96] [--sheet]\n' +
      'yt-frames uses bounded inspection: sheet labels are actual clip times; reference-time estimates add the requested section offset.')
    return 0
  }
  if (!input?.trim()) throw new Error('A search query, source URL or video ID is required')
  const string = { type:'string' } as const, boolean = { type:'boolean' } as const
  if (command === 'read') {
    const { values } = parseArgs({ args:tail, options:{out:string, 'max-chars':string, json:boolean} })
    const maxChars = Number(values['max-chars'] ?? 20_000)
    characterLimit(maxChars)
    sourceUrl(input)
    const out = values.out ? await freshDirectory(values.out) : undefined
    const capture = await readSource(input, maxChars, request)
    if (out) await saveSource(out, capture)
    if (values.json) console.log(JSON.stringify(capture.source, null, 2))
    else if (capture.source.status === 'ok') {
      console.log(capture.source.body)
      if (capture.source.truncated) console.error('Static text display truncated; use --out to retain the complete response')
    } else console.error(capture.source.error)
    return capture.source.status === 'ok' ? 0 : 1
  }
  if (command === 'collect') {
    const { values } = parseArgs({ args:tail, options:{out:string, limit:string, read:string, engine:string, 'max-chars':string, json:boolean} })
    if (!values.out?.trim()) throw new Error('Expected --out DIR')
    const result = await collectSources(input, values.out, {
      limit:Number(values.limit ?? 8), read:Number(values.read ?? 0), engine:values.engine,
      maxChars:Number(values['max-chars'] ?? 20_000)
    }, request)
    if (values.json) console.log(JSON.stringify(result, null, 2))
    else console.log(result.status + ': ' + result.results.length + ' search excerpts; ' +
      result.results.filter(row => row.bodyStatus === 'ok').length + ' page bodies; ' + join(resolve(values.out), 'index.md'))
    return result.status === 'ok' ? 0 : 1
  }
  if (command === 'yt-clip' || command === 'yt-frames') {
    const options = { from:string, to:string, out:string, ...(command === 'yt-clip' ? {'max-height':string} : {fps:string, 'max-frames':string, sheet:boolean}) }
    const { values } = parseArgs({ args:tail, options })
    if (!values.out || !values.from?.trim() || !values.to?.trim()) throw new Error('Expected --from, --to and --out')
    const start = Number(values.from), end = Number(values.to)
    if (command === 'yt-clip') await ytClip(input, start, end, values.out, Number(values['max-height'] ?? 720))
    else {
      const result = await ytFrames(input, start, end, values.out, Number(values.fps ?? 1), values.sheet ?? false, Number(values['max-frames'] ?? 96))
      console.log(result.index + '\n' + result.manifest)
    }
    return 0
  }
  let rows: Result[] | Cue[]
  let json = false
  if (command === 'web') {
    const { values } = parseArgs({args:tail, options:{limit:string, engine:string, json:boolean}})
    rows = await webSearch(input, Number(values.limit ?? 8), values.engine, request)
    json = !!values.json
  } else if (command === 'yt-transcript') {
    const { values } = parseArgs({args:tail, options:{lang:string, find:string, context:string, json:boolean}})
    const context = Number(values.context ?? 2)
    if (!Number.isSafeInteger(context) || context < 0) throw new Error('Invalid context')
    const regex = values.find ? new RegExp(values.find,'i') : null
    const cues = await transcript(input, values.lang)
    rows = regex ? searchCues(cues, regex, context) : cues
    json = !!values.json
  } else throw new Error('Expected web, read, collect, yt-transcript, yt-clip or yt-frames')
  if (json) console.log(JSON.stringify(rows, null, 2))
  else for (const row of rows) console.log(Object.values(row).join('\t'))
  return 0
}
