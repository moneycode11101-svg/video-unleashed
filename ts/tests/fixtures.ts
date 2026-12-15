import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import type { TestContext } from 'node:test'

export const root = resolve(import.meta.dirname, '../..')
export const cliPath = join(root, 'ts/src/cli.ts')
export const vf = join(root, 'bin/vf')
export const scripts = join(root, 'skill/scripts')
export const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
export const save = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value))
export const digest = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')
export const qaInputs = (video: string, project?: string) => ({
  video_sha256: digest(readFileSync(video)), project_sha256: project ? digest(readFileSync(project)) : null
})
export const qaArtifacts = (sheet: string) => ({ cutsheet_sha256: digest(readFileSync(sheet)) })

export function fixture(t: TestContext) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'vf-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const env: NodeJS.ProcessEnv = {
    PATH: [dir, dirname(process.execPath), process.env.PATH].join(delimiter),
    LANG: 'en_US.UTF-8', HOME: dir, TMPDIR: dir, TMP: dir, TEMP: dir, NO_COLOR: '1',
    CODEX_BIN: join(dir, 'unconfigured'), CODEX_HOME: join(dir, 'empty-service-home')
  }
  function path(...parts: string[]) {
    return join(dir, ...parts)
  }
  function tool(name: string, body: string) {
    const file = path(name)
    writeFileSync(file, '#!/usr/bin/env node\n' + body + '\n', { mode: 0o700 })
    return file
  }
  function run(exe: string, args: string[], status = 0, vars: NodeJS.ProcessEnv = {}) {
    const result = spawnSync(exe, args, {
      cwd: dir, env: { ...env, ...vars }, encoding: 'utf8', timeout: 25_000, shell: false,
      maxBuffer: 4 * 1024 * 1024
    })
    assert.ifError(result.error)
    assert.equal(result.status, status, [exe, ...args, result.stderr, result.stdout].join('\n'))
    return result
  }
  const cli = (args: string[], status = 0, vars: NodeJS.ProcessEnv = {}) =>
    run(process.execPath, [cliPath, ...args], status, vars)
  const skill = (name: string, args: string[], status = 0, vars: NodeJS.ProcessEnv = {}) =>
    run(process.execPath, [join(scripts, name + '.ts'), ...args], status, vars)
  const media = (...args: string[]) => run('ffmpeg', ['-v', 'error', '-nostdin', '-y', ...args])
  function movie(name: string, color = 'red', size = '160x90') {
    const dest = path(name)
    media('-f', 'lavfi', '-i', 'color=c=' + color + ':s=' + size + ':d=0.6:r=30',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=0.6',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '1', '-c:a', 'aac',
      '-metadata', 'title=' + color, dest)
    return dest
  }
  function tone(name: string, seconds = 1) {
    const dest = path(name)
    media('-f', 'lavfi', '-i', 'sine=frequency=350:sample_rate=48000:duration=' + seconds,
      '-ac', '1', '-c:a', 'pcm_s16le', dest)
    return dest
  }
  function image(name: string) {
    const dest = path(name)
    media('-f', 'lavfi', '-i', 'color=c=green:s=40x32:d=0.1', '-frames:v', '1', '-threads', '1', dest)
    return dest
  }
  return { dir, env, path, tool, run, cli, skill, media, movie, image, tone }
}
