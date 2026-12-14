import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, join, resolve } from 'node:path'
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
  const result = spawnSync(file, args, { stdio: 'inherit', shell: false })
  if (result.error) throw result.error
  if (result.signal) throw new Error('vf-core terminated by ' + result.signal)
  return result.status ?? 1
}
