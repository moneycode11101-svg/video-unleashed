import { accessSync, constants, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'

export const mediaKeys = ['GOOGLE_API_KEY', 'GOOGLE_CSE_ID', 'PIXABAY_KEY', 'KLIPY_KEY', 'FREESOUND_KEY']

export function localPath(path: string) {
  if (!path.trim()) throw new Error('Expected a local path')
  return resolve(path === '~' ? homedir() : path.startsWith('~/') ? join(homedir(), path.slice(2)) : path)
}

export function which(name: string) {
  const options = name.includes('/') ? [localPath(name)] :
    (process.env.PATH ?? '').split(delimiter).filter(Boolean).map(dir => resolve(dir, name))
  for (const path of options) {
    try {
      accessSync(path, constants.X_OK)
      if (statSync(path).isFile()) return path
    } catch {}
  }
}

export function appBinary() {
  return process.env.CODEX_BIN ? which(process.env.CODEX_BIN) :
    which('codex') ?? which('/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex')
}
