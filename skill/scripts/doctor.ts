import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { parseArgs, promisify } from 'node:util'
import { appBinary, cli, mediaKeys, which } from './runner.ts'
import { resolveCore } from '../../ts/src/core.ts'

const run = promisify(execFile)
const python = which(process.env.VU_PYTHON ?? 'python3')

async function installed(adapter: string): Promise<Record<string, boolean>> {
  if (!python) return {}
  try {
    const script = join(import.meta.dirname, '..', '..', 'py_adapters', adapter + '.py')
    const { stdout } = await run(python, ['-B', script, '--check'],
      { timeout: 550, killSignal: 'SIGKILL', maxBuffer: 8192, shell: false, encoding: 'utf8' })
    return JSON.parse(stdout)
  } catch {
    return {}
  }
}

export async function diagnose() {
  const started = performance.now()
  const modules = Object.assign({}, ...await Promise.all([installed('transcribe_whisper'), installed('cutout_rembg')]))
  const required: Record<string, string> = {
    node: Number(process.versions.node.split('.')[0]) >= 24 ? 'ok' : 'requires Node 24',
    'vf-core': resolveCore() ? 'ok' : 'missing',
    ffmpeg: which('ffmpeg') ? 'ok' : 'missing',
    ffprobe: which('ffprobe') ? 'ok' : 'missing'
  }
  const optional: Record<string, string> = { codex: appBinary() ? 'installed' : 'missing' }
  for (const tool of ['clang++', 'yt-dlp', 'whisper', 'whisper-cli', 'rembg', 'edge-tts', 'espeak-ng', 'say']) {
    optional[tool] = which(tool) ? 'installed' : 'missing'
  }
  for (const name of ['whisper', 'faster-whisper', 'rembg']) {
    if (modules[name] === true) optional[name] = 'installed'
    else if (optional[name] !== 'installed') optional[name] = modules[name] === false ? 'missing' : 'unverified'
  }
  const names = new Set([...mediaKeys, 'VU_CORE_BIN', 'VU_MODEL', 'VU_IMAGE_GEN_CMD', 'VU_FONTS_DIR',
    'VU_ASSETS_DIR', 'VU_LIBRARY_DIR', 'VU_PYTHON', ...Object.keys(process.env).filter(k => /^VU_[A-Z0-9_]+$/.test(k))])
  for (const name of names) optional[name] = process.env[name] ? 'set' : 'unset'
  const capabilities = { custom_preset_compilation: {
    available: required['vf-core'] === 'ok' && optional['clang++'] === 'installed',
    checked: 'tool_presence', required_tools: ['vf-core', 'clang++']
  } }
  return { node: process.versions.node, ok: Object.values(required).every(x => x === 'ok'), required,
    optional, capabilities, elapsed_ms: Math.round(performance.now() - started) }
}

if (import.meta.main) await cli(async () => {
  const { values } = parseArgs({ options: { help: { type: 'boolean', short: 'h' } } })
  if (values.help) console.log('doctor.ts: print local capabilities as JSON without contacting services')
  else console.log(JSON.stringify(await diagnose(), null, 2))
})
