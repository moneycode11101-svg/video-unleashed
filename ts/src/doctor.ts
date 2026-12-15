import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { parseArgs, promisify } from 'node:util'
import { appBinary, mediaKeys, which } from './environment.ts'
import { resolveCore } from './core.ts'

const run = promisify(execFile)

async function installed(adapter: string): Promise<Record<string, boolean>> {
  const python = which(process.env.VU_PYTHON ?? 'python3')
  if (!python) return {}
  try {
    const script = join(import.meta.dirname, '..', '..', 'py_adapters', adapter + '.py')
    const { stdout } = await run(python, ['-B', script, '--check'],
      { timeout: 1000, killSignal: 'SIGKILL', maxBuffer: 8192, shell: false, encoding: 'utf8' })
    const value = JSON.parse(stdout)
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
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
  for (const tool of ['clang++', 'yt-dlp', 'whisper', 'whisper-cli', 'rembg', 'edge-tts', 'espeak-ng', 'espeak', 'say']) {
    optional[tool] = which(tool) ? 'installed' : 'missing'
  }
  for (const name of ['whisper', 'faster-whisper', 'rembg']) {
    if (modules[name] === true) optional[name] = 'installed'
    else if (optional[name] !== 'installed') optional[name] = modules[name] === false ? 'missing' : 'unverified'
  }
  const names = new Set([...mediaKeys, 'VU_CORE_BIN', 'VU_MODEL', 'VU_IMAGE_GEN_CMD', 'VU_FONTS_DIR',
    'VU_ASSETS_DIR', 'VU_LIBRARY_DIR', 'VU_PYTHON', ...Object.keys(process.env).filter(k => /^VU_[A-Z0-9_]+$/.test(k))])
  for (const name of names) optional[name] = process.env[name] ? 'set' : 'unset'

  const has = (tool: string) => required[tool] === 'ok' || optional[tool] === 'installed'
  const capability = (tools: string[], alternatives: string[] = [], notes?: string) => ({
    available: tools.every(has) && (!alternatives.length || alternatives.some(has)),
    checked: 'tool_presence', required_tools: tools,
    ...(alternatives.length ? { one_of: alternatives } : {}), ...(notes ? { notes } : {})
  })
  const capabilities: Record<string, ReturnType<typeof capability>> = {
    research: capability(['node'], [], 'Public network and provider responses are not tested.'),
    research_youtube: capability(['node', 'yt-dlp'], [], 'Caption retrieval only; captions must exist upstream.'),
    research_youtube_frames: capability(['node', 'yt-dlp', 'ffmpeg', 'ffprobe'], [], 'Download and inspect a reference clip; provider access is not tested.'),
    scout: capability(['node'], [], 'Provider credentials and network access are not tested.'),
    scout_sheet: capability(['node'], ['vf-core', 'ffmpeg']),
    library: capability(['node']),
    plan: capability(['node']),
    sim: capability(['node'], [], 'Without a font, text width is estimated and reported as such.'),
    inspect: capability(['node', 'ffmpeg', 'ffprobe']),
    local_tts: { ...capability(['node'], ['say', 'espeak-ng', 'espeak']),
      available: has('node') && (has('say') || has('ffmpeg') && (has('espeak-ng') || has('espeak'))),
      notes: 'espeak backends also need FFmpeg for resampling; installed voices are not tested.' },
    edge_tts: capability(['node', 'ffmpeg', 'edge-tts'], [], 'Uses the configured online speech service.'),
    asr_whisper_cli: capability(['node', 'ffmpeg', 'ffprobe', 'whisper-cli'], [], 'A local --model file is also required.'),
    asr_python: { ...capability(['node', 'ffmpeg', 'ffprobe']),
      available: has('node') && has('ffmpeg') && has('ffprobe') && (modules['faster-whisper'] === true || modules.whisper === true),
      notes: 'Python module presence only; model weights are not loaded or downloaded.' },
    neural_cutout: { ...capability(['node']), available: has('node') && modules.rembg === true,
      notes: 'Python module presence only; model weights are not loaded or downloaded.' },
    image_generation: { ...capability(['node']), available: has('node') && Boolean(process.env.VU_IMAGE_GEN_CMD),
      notes: 'A command template is configured; the generator is not executed or validated.' },
    native_render: capability(['node', 'vf-core', 'ffmpeg', 'ffprobe'], [], 'Project fonts and encoder support are not tested.'),
    custom_preset_compilation: capability(['vf-core', 'clang++'])
  }
  return { schema: 'vf-doctor@1', node: process.versions.node,
    ok: Object.values(required).every(x => x === 'ok'), required, optional, capabilities,
    elapsed_ms: Math.round(performance.now() - started) }
}

export async function doctorMain(args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: {
    help: { type: 'boolean', short: 'h' }, require: { type: 'string', multiple: true }
  } })
  if (values.help) {
    console.log('vf doctor [--require CAPABILITY ...]\nPrint local capabilities as JSON without contacting services.\nExit 2 only when a requested capability is unavailable; presence does not verify providers, voices or model weights.')
    return 0
  }
  const report = await diagnose()
  const requested = values.require ?? []
  for (const name of requested) {
    if (!Object.hasOwn(report.capabilities, name))
      throw new Error('Unknown capability: ' + name + '; choose ' + Object.keys(report.capabilities).join(', '))
  }
  const missing = requested.filter(name => !report.capabilities[name].available)
  console.log(JSON.stringify({ ...report, ...(requested.length ? { requested, missing } : {}) }, null, 2))
  return missing.length ? 2 : 0
}
