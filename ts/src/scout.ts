import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { extname, join, parse, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { publicFetch } from './network.ts'
import { atomicSave, contactSheet, execute, parallel, plainText, publicLocator, requestJson, requestMedia, temporary } from './media.ts'
import type { Requester } from './media.ts'

type Item = {
  id:string
  url:string
  source:string
  license:string
  kind?:string
  query?:string
  title?:string
  author?:string
  width?:number|string|null
  height?:number|null
  duration?:number|null
  preview?:string|null
  content_sha256?:string
}

const collections:Record<string,string> = { gif:'gifs', meme:'static-memes', clip:'clips', sticker:'stickers' }
const kinds = ['cc-photo','sfx-free','icon','photo','video','sfx', ...Object.keys(collections)]
const sizes = ['large','medium','small','tiny']

function key(name:string) {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(name + ' environment variable required')
  return value
}

function safeItem(row:Item) {
  if (!row || typeof row.id !== 'string' || !row.id.trim() || typeof row.license !== 'string' || !row.license.trim())
    throw new Error('Manifest source metadata missing')
  if (!publicLocator(row.source) || !publicLocator(row.url) || (row.preview && !publicLocator(row.preview)))
    throw new Error('Unsafe public media locator')
  if (row.duration != null && (!Number.isFinite(row.duration) || row.duration < 0)) throw new Error('Invalid duration')
  if ([row.id, row.license, row.author ?? ''].some(field => typeof field !== 'string' || /[\r\n\u0000]/.test(field)))
    throw new Error('Invalid attribution metadata')
  return row
}

function sanitize(input:unknown) {
  return plainText(input).slice(0, 300)
}

function checkSearch(kind:string, query:string, n:number, size:string) {
  if (!kinds.includes(kind)) throw new Error('Unsupported media kind')
  if (!query.trim() || !Number.isInteger(n) || n < 1 || n > 50) throw new Error('Expected a nonempty query and 1..50 items')
  if (!sizes.includes(size)) throw new Error('Expected size large, medium, small or tiny')
}

export async function search(kind:string, query:string, n=8, size='medium', request:Requester=publicFetch):Promise<Item[]> {
  checkSearch(kind, query, n, size)
  const rows:Item[] = []
  let secret = ''
  async function api(endpoint:string, params:Record<string,number|string>) {
    const url = new URL(endpoint)
    for (const [name, value] of Object.entries(params)) url.searchParams.set(name, String(value))
    return requestJson(url, request)
  }
  function add(provider:string, id:unknown, url:string, source:string, license:string,
               title?:string, author?:string, width?:number|string, height?:number, preview?:string, duration?:number) {
    if ((!id && id !== 0) || !publicLocator(url) || !publicLocator(source)) return
    const row:Item = { id:provider + ':' + String(id), kind, query, url, source,
      license:sanitize(license) || 'unknown', author:sanitize(author), title:sanitize(title),
      width:width ?? null, height:height ?? null, preview:publicLocator(preview) ?? null,
      duration:typeof duration === 'number' && Number.isFinite(duration) ? duration : null }
    const encoded = JSON.stringify(row)
    if (secret && (encoded.includes(secret) || encoded.includes(encodeURIComponent(secret)))) return
    rows.push(safeItem(row))
  }
  if (kind === 'cc-photo') {
    const result = await api('https://commons.wikimedia.org/w/api.php', {
      action:'query', generator:'search', gsrsearch:query + ' filetype:bitmap', gsrnamespace:6, gsrlimit:n,
      prop:'imageinfo', iiprop:'url|size|extmetadata', iiurlwidth:480, format:'json'
    })
    const pages:any[] = Object.values(result.query?.pages ?? {})
    for (const page of pages.sort((a,b) => (a.index ?? 0) - (b.index ?? 0))) {
      const info = page.imageinfo?.[0]
      if (!info) continue
      const meta = info.extmetadata
      add('commons', page.pageid, info.url, info.descriptionurl, meta?.LicenseShortName?.value,
        page.title, meta?.Artist?.value, info.width, info.height, info.thumburl)
    }
  } else if (kind === 'sfx-free') {
    const result = await api('https://api.openverse.org/v1/audio/', {q:query, license:'cc0', page_size:n})
    for (const h of result.results ?? []) {
      add('openverse', h.id, h.url, h.foreign_landing_url, h.license, h.title, h.creator,
        undefined, undefined, undefined, h.duration == null ? undefined : h.duration / 1000)
    }
  } else if (kind === 'icon') {
    const result = await api('https://api.iconify.design/search', {query, limit:Math.max(32,n)})
    for (const icon of result.icons ?? []) {
      if (!/^[a-z0-9-]+:[a-z0-9-]+$/i.test(icon)) continue
      const [prefix,name] = icon.split(':')
      const info = result.collections?.[prefix]
      const path = prefix + '/' + name
      add('iconify', icon, 'https://api.iconify.design/' + path + '.svg?height=512',
        'https://icon-sets.iconify.design/' + path + '/', info?.license?.title,
        icon, info?.author?.name, 'vector', 512)
    }
  } else if (kind === 'photo' || kind === 'video') {
    secret = key('PIXABAY_KEY')
    const result = await api('https://pixabay.com/api/' + (kind === 'video' ? 'videos/' : ''),
      { key:secret, q:query, per_page:Math.max(3,n) })
    for (const h of result.hits ?? []) {
      const asset = kind === 'video' ? h.videos?.[size] ?? h.videos?.medium
        : { url:h.largeImageURL, thumbnail:h.webformatURL, width:h.imageWidth, height:h.imageHeight }
      if (asset) add('pixabay', h.id, asset.url, h.pageURL, 'Pixabay Content License',
        h.tags, h.user, asset.width, asset.height, asset.thumbnail, h.duration)
    }
  } else if (kind === 'sfx') {
    secret = key('FREESOUND_KEY')
    const result = await api('https://freesound.org/apiv2/search/text/', {
      query, page_size:n, token:secret, fields:'id,name,url,license,username,duration,previews'
    })
    for (const h of result.results ?? []) {
      add('freesound', h.id, h.previews?.['preview-hq-mp3'], h.url, h.license,
        h.name, h.username, undefined, undefined, undefined, h.duration)
    }
  } else {
    secret = key('KLIPY_KEY')
    const result = await api('https://api.klipy.com/api/v1/' + encodeURIComponent(secret) + '/' + collections[kind] + '/search',
      { q:query, per_page:Math.max(8,n) })
    for (const h of result.data?.data ?? []) {
      const big = h.file?.hd ?? h.file?.md ?? {}, small = h.file?.sm ?? h.file?.md ?? {}
      const asset = (kind === 'clip' ? big.mp4 : null) ?? big.gif ?? big.mp4 ?? big.webp ?? big.png ?? big.jpg
      const preview = small.png ?? small.webp ?? small.jpg ?? small.gif
      if (asset) add('klipy', h.id ?? h.slug, asset.url, h.url || asset.url, 'KLIPY: rights check required',
        h.title, '', asset.width, asset.height, preview?.url)
    }
  }
  return rows.slice(0,n)
}

const headers = [
  ['ffd8ff','jpg'], ['89504e470d0a1a0a','png'], ['474946383761','gif'], ['474946383961','gif'],
  ['664c6143','flac'], ['4f676753','ogg'], ['494433','mp3'], ['1a45dfa3','webm']
].map(([hex,ext]) => [Buffer.from(hex,'hex'),ext] as const)

export function signature(bytes:Uint8Array):string {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  for (const [magic, ext] of headers) if (data.subarray(0,magic.length).equals(magic)) return ext
  if (data.subarray(0,4).toString() === 'RIFF') {
    const type = data.subarray(8,12).toString()
    if (type === 'WEBP') return 'webp'
    if (type === 'WAVE') return 'wav'
  }
  if (data.length >= 12 && data.subarray(4,8).toString() === 'ftyp') return 'mp4'
  if (data.length >= 3 && data[0] === 255 && (data[1] & 0xe6) === 0xe2) return 'mp3'
  if (data.length < 4 << 20) {
    const text = data.toString('utf8').trim().replace(/^<\?xml\s[^?]*\?>\s*/i, '')
    if (/^<svg(?:\s|\/?>)/i.test(text)) {
      const unsafe = /[&\u0000\\]|<\?|<!|<(?:[\w.-]+:)?(?:script|foreignobject|iframe|style|animate\w*|set|handler|a|image|embed|object|audio|video)\b|(?:\s|:)on[\w-]+\s*=|\b(?:href|src)\s*=\s*(?!["']#)|\burl\s*\(\s*(?!#)/i
      if (unsafe.test(text) || !/(?:<\/svg>|\/>)$/i.test(text)) throw new Error('Unsafe SVG')
      return 'svg'
    }
  }
  throw new Error('Unsupported or invalid media signature')
}

function sha256(data:string|Buffer) {
  return createHash('sha256').update(data).digest('hex')
}

export function fingerprint(rows:unknown[]) {
  const ordered = JSON.stringify(rows, (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value) && !JSON.isRawJSON(value)
      ? Object.fromEntries(Object.keys(value).sort().map(k => [k,value[k]])) : value)
  return sha256(ordered)
}

function readManifest(file:string):Item[] {
  if (statSync(file).size > 8 << 20) throw new Error('Manifest too large')
  const text = readFileSync(file,'utf8')
  let doc
  try {
    doc = JSON.parse(text)
  } catch {
    throw new Error('Invalid manifest JSON')
  }
  if (doc?.schema !== 'vf-assets@1') throw new Error('Missing or unsupported manifest schema')
  const rows = doc.items
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > 200) throw new Error('Invalid manifest range')
  if (doc.sha256 !== fingerprint(rows)) {
    const lexical = JSON.parse(text, (_key, value, context) => typeof value === 'number' ? JSON.rawJSON(context.source) : value)
    if (doc.sha256 !== fingerprint(lexical.items)) throw new Error('Manifest hash mismatch')
  }
  return rows
}

function select(rows:Item[], number:string|number) {
  if (!/^\d+$/.test(String(number)) || Number(number) < 1 || Number(number) > rows.length)
    throw new Error('Number outside manifest range')
  return safeItem(rows[Number(number) - 1])
}

export function locked(file:string, number:string|number) {
  return select(readManifest(file), number)
}

const aliases:Record<string,string> = { jpeg:'jpg', m4a:'mp4', mov:'mp4', m4v:'mp4', oga:'ogg' }

async function download(row:Item, dest:string, request:Requester) {
  const data = await requestMedia(row.url, 256 << 20, request)
  const ext = signature(data)
  const requested = extname(dest).toLowerCase().slice(1)
  if (requested && (aliases[requested] ?? requested) !== ext)
    throw new Error('File extension mismatch: expected .' + ext + ', got .' + requested)
  const hash = sha256(data)
  if (row.content_sha256 && row.content_sha256 !== hash) throw new Error('Media hash mismatch')
  const out = requested ? dest : dest + '.' + ext
  const label = { id:row.id, source:row.source, url:row.url, license:row.license, author:row.author ?? '', sha256:hash }
  await atomicSave(out,data)
  await atomicSave(out + '.source.txt', Object.entries(label).map(([key,value]) => key + ': ' + value + '\n').join(''))
  return out
}

export async function batchGet(file:string, pairs:string[], request:Requester=publicFetch) {
  if (!pairs.length) throw new Error('Provide number=filename pairs')
  const rows = readManifest(file)
  const occupied = new Set([resolve(file)])
  const jobs = pairs.map(pair => {
    const eq = pair.indexOf('=')
    if (eq < 1 || eq === pair.length - 1) throw new Error('Expected number=filename')
    const row = select(rows, pair.slice(0,eq))
    const dest = pair.slice(eq+1)
    if (!dest.trim() || dest.includes('\0') || occupied.has(resolve(dest))) throw new Error('Duplicate or invalid destination')
    const names = extname(dest) ? [dest] : [dest, ...['jpg','png','gif','ogg','flac','webp','mp3','wav','mp4','webm','svg'].map(ext => dest + '.' + ext)]
    for (const name of names) {
      const path = resolve(name)
      if (occupied.has(path) || occupied.has(path + '.source.txt')) throw new Error('Destination conflict')
      occupied.add(path)
      occupied.add(path + '.source.txt')
    }
    return {row,dest}
  })
  return parallel(jobs, 3, job => download(job.row,job.dest,request))
}

export async function get(file:string, number:string|number, dest:string, request:Requester=publicFetch) {
  return (await batchGet(file,[number + '=' + dest],request))[0]
}

async function thumbnail(row:Item, index:number, dir:string, request:Requester) {
  const url = row.preview || (['sfx','sfx-free','video','clip'].includes(row.kind ?? '') ? null : row.url)
  if (!url) return
  try {
    const data = await requestMedia(url, 16 << 20, request)
    const ext = signature(data)
    if (!['jpg','png','webp','gif','svg'].includes(ext)) return
    const path = join(dir,'thumb-' + index + '.' + ext)
    await writeFile(path,data)
    if (ext === 'png' || ext === 'jpg') return path
    const out = join(dir,'still-' + index + '.png')
    if (ext === 'svg' && process.platform === 'darwin') await execute('/usr/bin/sips', ['-s','format','png','-Z','320',path,'--out',out])
    else if (ext === 'svg') await execute('rsvg-convert', ['-w','320','-h','180','--keep-aspect-ratio','-o',out,path])
    else await execute('ffmpeg',['-nostdin','-v','error','-protocol_whitelist','file,pipe','-max_pixels','40000000',
      '-i',path,'-vf','scale=320:180:force_original_aspect_ratio=decrease','-frames:v','1','-update','1',out])
    return out
  } catch {
    return undefined
  }
}

export async function sheet(rows:Item[], out:string, request:Requester=publicFetch) {
  if (rows.length < 1 || rows.length > 200) throw new Error('Sheet requires 1..200 entries')
  const parsed = parse(out)
  const manifest = join(parsed.dir, parsed.name + '.manifest.json')
  const items:Item[] = structuredClone(rows).map(safeItem)
  if (!/^\.jpe?g$/i.test(parsed.ext)) throw new Error('Expected a JPEG sheet path')
  await temporary(async dir => {
    const tiles = await parallel(items, 6, async (row,index) => {
      const path = await thumbnail(row,index,dir,request)
      const dimensions = row.width === 'vector' ? 'SVG' : (row.width ?? '?') + 'x' + (row.height ?? '?')
      const stamp = '#' + (index+1) + '  ' + (row.duration != null ? row.duration.toFixed(2) + 's' : dimensions)
      const label = (row.duration != null ? row.duration.toFixed(2) + 's' : dimensions) + ' ' + (row.query || row.title || row.id)
      return { path, url:row.url, label, license:row.license, stamp }
    })
    await contactSheet(tiles,out)
  })
  await atomicSave(manifest,JSON.stringify({schema:'vf-assets@1',items,sha256:fingerprint(items)},null,2) + '\n')
  return manifest
}

export async function scoutMain(args:string[], request:Requester=publicFetch):Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals:true, options:{
    many:{type:'boolean'}, get:{type:'boolean'}, 'batch-get':{type:'boolean'},
    sheet:{type:'string'}, n:{type:'string'}, size:{type:'string'}, help:{type:'boolean',short:'h'}
  } })
  if (values.help) {
    console.log('vf scout <' + kinds.join('|') + '> <query>|--many <queries...> [--sheet out.jpg] [--n 8] [--size medium]\n' +
      'vf scout --get MANIFEST NUMBER DEST | --batch-get MANIFEST 1=DEST ...')
    return 0
  }
  if ([values.many,values.get,values['batch-get']].filter(Boolean).length > 1) throw new Error('Choose one scout action')
  if (values.get || values['batch-get']) {
    if (values.sheet || values.n || values.size) throw new Error('Search options cannot be used with downloads')
    const [file,...pairs] = positionals
    if (!file || !pairs.length || (values.get && pairs.length !== 2)) throw new Error('Provide a manifest and selection')
    const outputs = await batchGet(file,values.get ? [pairs.join('=')] : pairs,request)
    for (const output of outputs) console.log(output)
    return 0
  }
  const [kind,...queries] = positionals
  if (!queries.length || (!values.many && queries.length > 1)) throw new Error('Provide a media kind and query, or --many')
  const n = Number(values.n ?? 8), size = values.size ?? 'medium'
  for (const query of queries) checkSearch(kind,query,n,size)
  if (queries.length > 200 || (values.sheet && queries.length * n > 200)) throw new Error('Too many sheet items; reduce --n')
  const rows = (await parallel(queries,6, query => search(kind,query,n,size,request))).flat()
  if (!rows.length) throw new Error('No results')
  if (values.sheet) console.log(await sheet(rows,values.sheet,request))
  else console.log(JSON.stringify(rows,null,2))
  return 0
}
