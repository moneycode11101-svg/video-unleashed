import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { checkUrl, publicFetch } from './network.ts'
import { resolveCore } from './core.ts'

export type Requester = typeof publicFetch

const entities: Record<string, string> = {
  amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ', ndash: '–',
  mdash: '—', hellip: '…', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
  copy: '©', reg: '®', middot: '·', times: '×', bull: '•', lrm: '', rlm: ''
}

export function decodeEntities(text: string) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, name: string) => {
    if (!name.startsWith('#')) return Object.hasOwn(entities, name.toLowerCase()) ? entities[name.toLowerCase()] : entity
    const value = name[1]?.toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : Number(name.slice(1))
    return value > 0 && value <= 0x10ffff && !(value >= 0xd800 && value <= 0xdfff)
      ? String.fromCodePoint(value) : '�'
  })
}

export function plainText(input: unknown) {
  return decodeEntities(String(input ?? '').replace(/<[^>]*>/g, ''))
    .replace(/[\s\u0000-\u001f\u007f]+/g, ' ').trim()
}

export function publicLocator(input: unknown): string | undefined {
  if (typeof input !== 'string') return
  try {
    const url = checkUrl(input)
    if (/#.*(?:token|key|secret|auth|password)=/i.test(input)) return
    for (const key of url.searchParams.keys()) {
      if (/^(?:(?:api|access|private)[_-]?)?(?:token|key|auth|authorization|password|secret|signature|credential|x-amz-signature|x-goog-signature)$/i.test(key)) return
    }
    return input
  } catch {
    return
  }
}

export async function requestMedia(input: string | URL, limit: number, request: Requester = publicFetch) {
  let response: Response
  try {
    response = await request(String(input), { maxBytes: limit, timeoutMs: 30000 })
  } catch {
    throw new Error('Public media request unavailable or rejected')
  }
  if (!response.ok) throw new Error('Public media HTTP ' + response.status)
  const data = Buffer.from(await response.arrayBuffer())
  if (data.length > limit) throw new Error('Media size exceeds limit')
  return data
}

export async function requestJson(url: URL, request: Requester) {
  const data = await requestMedia(url, 8 << 20, request)
  try {
    return JSON.parse(data.toString('utf8'))
  } catch {
    throw new Error('Malformed provider response')
  }
}

export async function parallel<T, U>(items: T[], limit: number, operation: (item:T, index:number) => Promise<U>) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Invalid parallelism')
  const outputs = new Array<U>(items.length)
  let cursor = 0
  let failed = false
  let failure: unknown
  const queue = async () => {
    while (!failed && cursor < items.length) {
      const i = cursor++
      try {
        outputs[i] = await operation(items[i], i)
      } catch (err) {
        if (!failed) { failed = true; failure = err }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(items.length, limit) }, () => queue()))
  if (failed) throw failure
  return outputs
}

export async function temporary<T>(worker:(dir:string) => Promise<T>) {
  const dir = await mkdtemp(join(tmpdir(), 'vf-media-'))
  try {
    return await worker(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export async function atomicSave(path:string, data:string|Buffer) {
  await mkdir(dirname(path), { recursive: true })
  const tmp = join(dirname(path), '.' + randomUUID() + '.tmp')
  try {
    await writeFile(tmp, data, { flag: 'wx' })
    await rename(tmp, path)
  } finally {
    await rm(tmp, { force: true })
  }
}

export function execute(file:string, args:string[], stdin?:Buffer) {
  return new Promise<void>((done, fail) => {
    const child = spawn(file, args, {
      shell:false, timeout: 600000, stdio:[stdin ? 'pipe' : 'ignore', 'ignore', 'pipe']
    })
    let diagnostics = ''
    child.stderr?.on('data', chunk => { diagnostics = (diagnostics + chunk.toString()).slice(-1800) })
    child.on('error', error => fail(new Error(basename(file) + ' could not start: ' + (error as NodeJS.ErrnoException).code)))
    child.on('close', (code, signal) => {
      if (code === 0) return done()
      const message = file === 'yt-dlp' ? '' : ': ' + diagnostics.trim().replace(/\s+/g, ' ')
      fail(new Error(basename(file) + ' failed (' + (signal ?? code) + ')' + message))
    })
    if (stdin) {
      child.stdin?.on('error', error => {
        if ((error as NodeJS.ErrnoException).code !== 'EPIPE') fail(error)
      })
      child.stdin?.end(stdin)
    }
  })
}

type Tile = { path?: string; url?: string; label: string; license?: string; stamp: string }

const glyphs: Record<string, string> = {
  '0':'75557', '1':'26227', '2':'71747', '3':'71717', '4':'55711',
  '5':'74717', '6':'74757', '7':'71122', '8':'75757', '9':'75717',
  '.':'00002', '#':'57575', 's':'07471', 'x':'05250', ':':'02020',
  '?':'71202', 'S':'74717', 'V':'55552', 'G':'74757'
}

function labels(tiles: Tile[]) {
  const width = 320, height = 28
  const pixels = Buffer.alloc(width * height * 3 * tiles.length, 22)
  for (const [i, tile] of tiles.entries()) {
    for (const [j, symbol] of [...tile.stamp.slice(0, 25)].entries()) {
      const glyph = glyphs[symbol]
      if (!glyph) continue
      for (let y = 0; y < 5; ++y) {
        for (let x = 0; x < 3; ++x) {
          if (!(Number(glyph[y]) & (4 >> x))) continue
          for (let dy = 0; dy < 3; ++dy) {
            const p = ((i * height + 6 + 3 * y + dy) * width + 10 + j * 12 + x * 3) * 3
            pixels.fill(245, p, p + 9)
          }
        }
      }
    }
  }
  return pixels
}

async function tileFallback(tiles: Tile[], out: string, dir: string, cols: number) {
  const base = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-filter_complex_threads', '2']
  const parts:string[] = []
  const count = cols * 4
  for (let offset = 0; offset < tiles.length; offset += count) {
    const batch = tiles.slice(offset, offset + count)
    const inputs = batch.flatMap(tile => tile.path
      ? ['-protocol_whitelist', 'file,pipe', '-max_pixels', '40000000', '-threads', '1', '-i', tile.path]
      : ['-f', 'lavfi', '-i', 'color=0x263445:size=320x180:rate=1:duration=1'])
    const filters = batch.map((_, i) =>
      '[' + i + ':v]trim=end_frame=1,scale=320:180:force_original_aspect_ratio=decrease,' +
      'pad=320:180:(ow-iw)/2:(oh-ih)/2:color=0x111820,setsar=1,format=rgb24,setpts=PTS-STARTPTS[v' + i + ']')
    filters.push(batch.map((_,i) => '[v' + i + ']').join('') +
      'concat=n=' + batch.length + ':v=1:a=0,settb=1/1,setpts=N[frames]')
    filters.push('[frames][' + batch.length + ':v]vstack=inputs=2:shortest=1,' +
      'tile=' + cols + 'x' + Math.ceil(batch.length / cols) + ':nb_frames=' + batch.length + ':padding=2:margin=1')
    const part = join(dir, 'band-' + parts.length + '.png')
    await execute('ffmpeg', [...base, ...inputs, '-f', 'rawvideo', '-pixel_format', 'rgb24',
      '-video_size', '320x28', '-framerate', '1', '-i', 'pipe:0', '-filter_complex', filters.join(';'),
      '-frames:v', '1', '-threads', '1', '-update', '1', part], labels(batch))
    parts.push(part)
  }
  const stack = parts.length > 1 ? ['-filter_complex', 'vstack=inputs=' + parts.length] : []
  await execute('ffmpeg', [...base, ...parts.flatMap(part => ['-threads', '1', '-i', part]), ...stack,
    '-frames:v', '1', '-q:v', '2', '-update', '1', out])
}

export async function contactSheet(tiles: Tile[], output: string, options: { native?: boolean } = {}) {
  if (!tiles.length || tiles.length > 200) throw new Error('Sheet requires 1..200 entries')
  if (!/^\.jpe?g$/i.test(extname(output))) throw new Error('Expected a JPEG sheet path')
  const out = resolve(output)
  await mkdir(dirname(out), { recursive: true })
  const core = options.native === false ? undefined : resolveCore()
  const cols = Math.min(4, tiles.length)
  await temporary(async dir => {
    const rendered = join(dir, 'sheet.jpg')
    if (core) {
      // Copy each exact source only once; keep a private snapshot rather than
      // hard-linking a mutable input. Limit outstanding disk copies and wait
      // for in-flight operations before the temporary directory is cleaned up.
      const names = new Map<string, string>()
      for (const tile of tiles) {
        if (tile.path && !names.has(tile.path))
          names.set(tile.path, 'item-' + names.size + extname(tile.path))
      }
      await parallel([...names], 4, async ([source, name]) => {
        await copyFile(source, join(dir, name))
      })
      const items = tiles.map(tile => {
        const local_path = tile.path ? names.get(tile.path) : undefined
        return { local_path, url: local_path ? undefined : tile.url, label: tile.label, license: tile.license }
      })
      const manifest = join(dir, 'items.json')
      await writeFile(manifest, JSON.stringify({items}))
      await execute(core, ['sheet', '--manifest', manifest, '--out', rendered, '--cols', String(cols)])
    } else {
      await tileFallback(tiles, rendered, dir, cols)
    }
    const pending = join(dirname(out), '.' + randomUUID() + '.jpg')
    try {
      await copyFile(rendered, pending)
      await rename(pending, out)
    } finally {
      await rm(pending, { force: true })
    }
  })
}
