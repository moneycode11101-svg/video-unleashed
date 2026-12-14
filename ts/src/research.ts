import { copyFile, mkdir, readFile, readdir, rename, rm, stat } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { publicFetch } from './network.ts'
import { contactSheet, decodeEntities, execute, plainText, publicLocator, requestJson, requestMedia, temporary } from './media.ts'
import type { Requester } from './media.ts'

type Cue = { start:number; end:number; text:string }
type Result = { title:string; url:string; snippet:string }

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

export async function ytFrames(video:string, start:number, end:number, output:string, fps = 1, sheet = false) {
  if (!(fps > 0 && Number.isFinite(fps))) throw new Error('Expected positive FPS')
  const out = resolve(output)
  await temporary(async dir => {
    const clip = join(dir, 'slice.mp4')
    await ytClip(video, start, end, clip)
    await execute('ffmpeg', ['-nostdin', '-v', 'error', '-protocol_whitelist', 'file,pipe', '-i', clip,
      '-vf', 'fps=' + fps + ':round=up', '-q:v', '2', join(dir, 'frame-%06d.jpg')])
    const files = (await readdir(dir)).filter(name => /^frame-\d+\.jpg$/.test(name)).sort()
    if (!files.length) throw new Error('No frames in selected range')
    await mkdir(out, { recursive:true })
    if (sheet) {
      for (let offset = 0; offset < files.length; offset += 200) {
        const tiles = files.slice(offset, offset + 200).map((name, index) => {
          const label = (start + (offset + index) / fps).toFixed(2) + 's'
          return { path:join(dir, name), label, stamp:'#' + (offset + index + 1) + '  ' + label }
        })
        await contactSheet(tiles, join(out, offset ? 'frames-' + (offset / 200 + 1) + '.jpg' : 'frames.jpg'))
      }
    }
    for (const name of files) await copyFile(join(dir, name), join(out, basename(name)))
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

export async function researchMain(args:string[]):Promise<number> {
  const [command, input, ...tail] = args
  if (command === '--help' || command === '-h') {
    console.log('vf research web <query> [--limit 8] [--engine auto|google|ddg] [--json]\n' +
      'vf research yt-transcript <video> [--lang en,ko] [--find regex] [--context 2] [--json]\n' +
      'vf research yt-clip <video> --from SEC --to SEC --out file.mp4 [--max-height 720]\n' +
      'vf research yt-frames <video> --from SEC --to SEC --out DIR [--fps 1] [--sheet]')
    return 0
  }
  if (!input?.trim()) throw new Error('A search query or video ID is required')
  const string = { type:'string' } as const, boolean = { type:'boolean' } as const
  if (command === 'yt-clip' || command === 'yt-frames') {
    const options = { from:string, to:string, out:string, ...(command === 'yt-clip' ? {'max-height':string} : {fps:string, sheet:boolean}) }
    const { values } = parseArgs({ args:tail, options })
    if (!values.out || !values.from?.trim() || !values.to?.trim()) throw new Error('Expected --from, --to and --out')
    const start = Number(values.from), end = Number(values.to)
    if (command === 'yt-clip') await ytClip(input, start, end, values.out, Number(values['max-height'] ?? 720))
    else await ytFrames(input, start, end, values.out, Number(values.fps ?? 1), values.sheet ?? false)
    return 0
  }
  let rows: Result[] | Cue[]
  let json = false
  if (command === 'web') {
    const { values } = parseArgs({args:tail, options:{limit:string, engine:string, json:boolean}})
    rows = await webSearch(input, Number(values.limit ?? 8), values.engine)
    json = !!values.json
  } else if (command === 'yt-transcript') {
    const { values } = parseArgs({args:tail, options:{lang:string, find:string, context:string, json:boolean}})
    const context = Number(values.context ?? 2)
    if (!Number.isSafeInteger(context) || context < 0) throw new Error('Invalid context')
    const regex = values.find ? new RegExp(values.find,'i') : null
    const cues = await transcript(input, values.lang)
    rows = regex ? searchCues(cues, regex, context) : cues
    json = !!values.json
  } else throw new Error('Expected web, yt-transcript, yt-clip or yt-frames')
  if (json) console.log(JSON.stringify(rows, null, 2))
  else for (const row of rows) console.log(Object.values(row).join('\t'))
  return 0
}
