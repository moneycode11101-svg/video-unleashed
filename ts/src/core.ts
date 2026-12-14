import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, isAbsolute, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'

export const buildHint = 'cmake -S cpp -B cpp/build -DCMAKE_BUILD_TYPE=Release && cmake --build cpp/build -j'

function executable(file: string) {
  try {
    accessSync(file, constants.X_OK)
    return statSync(file).isFile()
  } catch {
    return false
  }
}

export function resolveCore(): string | undefined {
  const directories = (process.env.PATH || '').split(delimiter).filter(Boolean)
  const candidates = (name: string) => directories.map(dir => resolve(dir, name))
  const override = process.env.VU_CORE_BIN
  const supplied = override ? [resolve(override), ...(!override.includes('/') ? candidates(override) : [])] : []
  return [...supplied, join(import.meta.dirname, '../../cpp/build/vf-core'), ...candidates('vf-core')].find(executable)
}

export function runCore(args: string[]): number {
  const file = resolveCore()
  if (!file) throw new Error('vf-core not found; build with: ' + buildHint)
  return runExecutable(file, args)
}

// Deliberate compatibility escape hatch. Never silently retry a failed native
// render: the engines use different rasterizers, presets and QA thresholds.
export function runLegacy(args: string[]): number {
  const file = process.env.VU_LEGACY_BIN
  if (!file || !isAbsolute(file) || !executable(file))
    throw new Error('Set VU_LEGACY_BIN to an absolute executable path in a reviewed legacy Python checkout')
  if (process.env.VU_LEGACY_ACTIVE === '1')
    throw new Error('Recursive legacy launcher; check VU_LEGACY_BIN')
  return runExecutable(file, args, { ...process.env, VU_LEGACY_ACTIVE: '1' })
}

function runExecutable(file: string, args: string[], env = process.env): number {
  const result = spawnSync(file, args, { stdio: 'inherit', shell: false, env })
  if (result.error) throw result.error
  if (result.signal) throw new Error('Renderer terminated by ' + result.signal)
  return result.status ?? 1
}
