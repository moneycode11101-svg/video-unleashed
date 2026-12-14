import { execFileSync } from 'node:child_process'
import { closeSync, lstatSync, mkdirSync, openSync, readSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { runCore } from './core.ts'
import { localPath } from './plan.ts'

function tokenize(command: string): string[] {
  if (command.trimStart().startsWith('[')) {
    const values = JSON.parse(command)
    if (!Array.isArray(values) || !values.every(v => typeof v === 'string')) throw new Error('Expected a JSON argument array')
    return values
  }
  const args: string[] = []
  let quote = '', current = '', active = false
  for (let i = 0; i < command.length; i++) {
    const c = command[i]
    if (!quote && /\s/.test(c)) {
      if (active) args.push(current)
      current = ''
      active = false
      continue
    }
    active = true
    if (c === quote) quote = ''
    else if (!quote && (c === '"' || c === "'")) quote = c
    else if (c === '\\' && quote !== "'") {
      if (i + 1 >= command.length) throw new Error('Invalid generator command escape')
      const next = command[++i]
      current += quote && !['"', '\\', '$', '\x60'].includes(next) ? '\\' + next : next
    } else current += c
  }
  if (quote) throw new Error('Unclosed quote in generator command')
  if (active) args.push(current)
  return args
}

function execute(file: string, args: string[], label: string) {
  try {
    execFileSync(file, args, { stdio: ['ignore', 'ignore', 'inherit'], shell: false, timeout: 600000 })
  } catch (e) {
    const failure = e as { code?: string, status?: number, signal?: string }
    throw new Error(label + ' failed: ' + (failure.code ?? failure.status ?? failure.signal ?? 'unknown error'))
  }
}

function checkImage(file: string, before?: bigint) {
  const info = lstatSync(localPath(file), {bigint:true, throwIfNoEntry:false})
  if (!info?.isFile() || !info.size || info.ctimeNs === before) throw new Error('No new image was produced')
  const fd = openSync(file, 'r')
  try {
    const buf = Buffer.alloc(32)
    const count = readSync(fd, buf, 0, buf.length, 0)
    if (count >= 24 && buf.toString('hex', 0, 8) === '89504e470d0a1a0a' && buf.toString('ascii',12,16) === 'IHDR' && buf.readUInt32BE(16) && buf.readUInt32BE(20)) return
    if (count >= 12 && (buf.toString('hex',0,3) === 'ffd8ff' || /^GIF8[79]a$/.test(buf.toString('ascii',0,6)) ||
          buf.toString('ascii',0,4) === 'RIFF' && buf.toString('ascii',8,12) === 'WEBP')) return
    throw new Error('Expected a PNG, JPEG, GIF or WebP output image')
  } finally {
    closeSync(fd)
  }
}

export function generate(prompt: string, out: string) {
  const [file, ...args] = tokenize(process.env.VU_IMAGE_GEN_CMD ?? '')
  const slot = /\{(?:prompt|out)\}/
  if (!file || slot.test(file) || !args.some(arg => arg.includes('{prompt}')) || !args.some(arg => arg.includes('{out}')))
    throw new Error('Set VU_IMAGE_GEN_CMD to an executable and arguments containing {prompt} and {out}')
  if (/^(?:ba|z|da|k|c|fi)?sh$|^(?:cmd|powershell|pwsh)(?:\.exe)?$/i.test(basename(file)) ||
      args.some((arg, i) => slot.test(arg) && ['-e','-c','--eval','--command'].includes(args[i-1])))
    throw new Error('Use a direct image generator with placeholders in data arguments only')
  const dest = localPath(out)
  const before = lstatSync(dest, {bigint:true, throwIfNoEntry:false})
  if (before && (!before.isFile() || before.nlink > 1n)) throw new Error('Unsafe image output')
  mkdirSync(dirname(dest), { recursive:true })
  const argv = args.map(arg => arg.replace(/\{(prompt|out)\}/g, (_, key) => key === 'prompt' ? prompt : out))
  execute(file, argv, 'Image generator')
  checkImage(dest, before?.ctimeNs)
}

export function cutoutMain(args: string[]) {
  const [action, ...tail] = args
  if (action === 'diff' || action === 'key') return runCore(['cutout', ...args])
  if (action === '--help' || action === '-h') {
    console.log('vf cutout diff|key|rembg|generate <input> [options] --out <image>')
    return 0
  }
  if (action !== 'generate' && action !== 'rembg') throw new Error('Expected cutout diff, key, rembg or generate')
  const {values, positionals} = parseArgs({args:tail,allowPositionals:true,options:{out:{type:'string'},crop:{type:'boolean'}}})
  if (!values.out || positionals.length !== 1 || values.crop && action !== 'rembg') throw new Error('Expected one input and --out <image>')
  const out = values.out
  if (action === 'generate') generate(positionals[0], out)
  else {
    const src = localPath(positionals[0])
    if (src === resolve(out) || !lstatSync(src).isFile()) throw new Error('Expected distinct input and output images')
    const before = lstatSync(localPath(out), {bigint:true, throwIfNoEntry:false})
    if (before && (!before.isFile() || before.nlink > 1n)) throw new Error('Unsafe image output')
    mkdirSync(dirname(out), { recursive:true })
    const adapter = join(import.meta.dirname, '../../py_adapters/cutout_rembg.py')
    execute(process.env.VU_PYTHON || 'python3', [adapter, src, '--out', out, ...(values.crop ? ['--crop'] : [])], 'Background removal')
    checkImage(out, before?.ctimeNs)
  }
  console.log(out)
  return 0
}
