import assert from 'node:assert/strict'
import { cpSync, existsSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fixture, root, save } from './fixtures.ts'

test('vf doctor checks only the requested capabilities without requiring a native core or reviewer', t => {
  const { dir, path, tool, run } = fixture(t)
  cpSync(join(root, 'ts/src'), path('ts/src'), { recursive: true })
  save(path('package.json'), { type: 'module' })
  symlinkSync(process.execPath, path('node'))
  for (const name of ['ffmpeg', 'ffprobe', 'reviewer'])
    tool(name, 'require("node:fs").writeFileSync("invoked", "unexpected"); process.exit(99)')
  const env = { PATH: dir, VU_PYTHON: path('missing-python'), CODEX_BIN: path('reviewer'),
    VU_CORE_BIN: path('missing-core'), GOOGLE_API_KEY: 'private-sentinel', VU_IMAGE_GEN_CMD: 'private-sentinel' }
  const args = [path('ts/src/cli.ts'), 'doctor']
  const completed = run(process.execPath, [...args, '--require', 'inspect'], 0, env)
  assert.equal(existsSync(path('invoked')), false)
  assert.ok(!(completed.stdout + completed.stderr).includes('private-sentinel'))
  const report = JSON.parse(completed.stdout)
  assert.equal(report.schema, 'vf-doctor@1')
  assert.equal(report.ok, false)
  assert.equal(report.capabilities.inspect.available, true)
  assert.equal(report.capabilities.native_render.available, false)
  assert.deepEqual(report.requested, ['inspect'])
  assert.deepEqual(report.missing, [])
  assert.equal(report.optional.GOOGLE_API_KEY, 'set')
  assert.match(report.capabilities.image_generation.notes, /not executed/)
  const missing = JSON.parse(run(process.execPath, [...args, '--require', 'inspect', '--require', 'native_render'], 2, env).stdout)
  assert.deepEqual(missing.missing, ['native_render'])
  assert.match(run(process.execPath, [...args, '--require', 'unknown'], 1, env).stderr, /Unknown capability/)
})

test('Node-only commands stay available and speech capability follows the actual selected backends', t => {
  const { dir, path, tool, run } = fixture(t)
  cpSync(join(root, 'ts/src'), path('ts/src'), { recursive: true })
  save(path('package.json'), { type: 'module' })
  symlinkSync(process.execPath, path('node'))
  const env = { PATH: dir, VU_PYTHON: path('missing-python'), VU_CORE_BIN: path('missing-core') }
  const args = [path('ts/src/cli.ts'), 'doctor']
  tool('yt-dlp', 'process.exit(99)')
  const report = JSON.parse(run(process.execPath, [...args, '--require', 'research', '--require', 'scout', '--require', 'plan', '--require', 'library'], 0, env).stdout)
  assert.equal(report.capabilities.inspect.available, false)
  assert.equal(report.capabilities.research_youtube.available, true)
  assert.equal(report.capabilities.research_youtube_frames.available, false)
  assert.equal(report.capabilities.asr_python.available, false)
  assert.equal(report.optional.PIXABAY_KEY, 'unset')
  for (const name of ['ffmpeg', 'ffprobe', 'espeak', 'whisper']) tool(name, 'process.exit(99)')
  const speech = JSON.parse(run(process.execPath, [...args, '--require', 'local_tts'], 0, env).stdout)
  assert.equal(speech.optional.espeak, 'installed')
  assert.equal(speech.optional.whisper, 'installed')
  assert.equal(speech.capabilities.local_tts.available, true)
  assert.equal(speech.capabilities.research_youtube_frames.available, true)
  assert.equal(speech.capabilities.asr_python.available, false)
  assert.equal(speech.capabilities.asr_whisper_cli.available, false)
})
