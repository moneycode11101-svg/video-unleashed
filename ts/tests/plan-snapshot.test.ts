import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { compilePlan, planMain, validateProject } from '../src/plan.ts'
import { digest, fixture, read, save } from './fixtures.ts'

function job(t: TestContext) {
  const { dir, path } = fixture(t)
  const bytes = 3 * 48000 * 2, voice = Buffer.alloc(44 + bytes)
  voice.write('RIFF', 0); voice.writeUInt32LE(36 + bytes, 4); voice.write('WAVEfmt ', 8)
  voice.writeUInt32LE(16, 16); voice.writeUInt16LE(1, 20); voice.writeUInt16LE(1, 22)
  voice.writeUInt32LE(48000, 24); voice.writeUInt32LE(96000, 28)
  voice.writeUInt16LE(2, 32); voice.writeUInt16LE(16, 34); voice.write('data', 36); voice.writeUInt32LE(bytes, 40)
  for (let at = 44; at < voice.length; at += 2) voice.writeInt16LE((at % 2000) - 1000, at)
  fs.writeFileSync(path('voice.wav'), voice)
  fs.writeFileSync(path('script.txt'), 'The same source, a different cut.\n')
  fs.writeFileSync(path('shots.tsv'), 'start\ttype\n0\tblank\n')
  save(path('words.json'), [{ word: 'source', start: 0, end: 2.5 }])
  save(path('lines.json'), [{ text: 'The same source.', start: 0, end: 3 }])
  const stamp = () => ({ schema: 'vf-voice@1', script: 'script.txt',
    script_sha256: digest(fs.readFileSync(path('script.txt'))),
    hashes: Object.fromEntries(['voice.wav', 'words.json', 'lines.json'].map(name => [name, digest(fs.readFileSync(path(name)))])) })
  save(path('.vf-voice.json'), stamp())
  return { dir, path, voice, stamp }
}

function trace(t: TestContext, hooks: { read?: (path: string) => void, close?: (path: string) => void } = {}) {
  const files = new Map<number, string>(), bytes = new Map<string, number>()
  const open = fs.openSync, read = fs.readSync, close = fs.closeSync
  t.mock.method(fs, 'openSync', function (file, ...args) {
    const fd = open(file, ...args)
    files.set(fd, String(file))
    return fd
  })
  t.mock.method(fs, 'readSync', function (fd, ...args) {
    const n = read(fd, ...args), file = files.get(fd)
    if (file) {
      bytes.set(file, (bytes.get(file) ?? 0) + n)
      hooks.read?.(file)
    }
    return n
  })
  t.mock.method(fs, 'closeSync', function (fd) {
    const file = files.get(fd)
    files.delete(fd)
    close(fd)
    if (file) hooks.close?.(file)
  })
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  return bytes
}

test('planning reads speech payload once and retains fresh hashes and explicit rebind between edits', t => {
  const { dir, path, voice, stamp } = job(t)
  const bytes = trace(t)
  const project = compilePlan(dir)
  const readBytes = bytes.get(path('voice.wav'))!
  assert.ok(readBytes >= voice.length && readBytes < voice.length + 4096, String(readBytes))
  for (const name of ['voice.wav', 'words.json', 'lines.json', 'shots.tsv'])
    assert.equal(project.source_hashes[name], digest(fs.readFileSync(path(name))))
  assert.equal(project.shots.at(-1).end, 3)
  save(path('project.json'), project)

  const changed = Buffer.from(voice)
  changed[2048] ^= 1
  fs.writeFileSync(path('voice.wav'), changed)
  assert.throws(() => compilePlan(dir), /speech artifact changed/)
  save(path('.vf-voice.json'), stamp())
  assert.throws(() => compilePlan(dir), /review shot timings then --rebind/)
  const rebound = compilePlan(dir, { rebind: true })
  assert.equal(rebound.source_hashes['voice.wav'], digest(changed))
  assert.deepEqual(read(path('project.json')), project)
})

test('same-size speech mutation during hashing aborts without publishing a project', t => {
  const { dir, path, voice } = job(t)
  let changed = false
  trace(t, { read(file) {
    if (file !== path('voice.wav') || changed) return
    changed = true
    const edit = Buffer.from(voice)
    edit[200000] ^= 1
    fs.writeFileSync(file, edit)
  } })
  assert.throws(() => planMain([dir]), /voice\.wav:1: source changed while planning/)
  assert.equal(changed, true)
  assert.equal(fs.existsSync(path('project.json')), false)
})

test('the final snapshot check rejects a same-size replacement after source hashes were checked', t => {
  const { dir, path, voice } = job(t)
  const project = compilePlan(dir), previous = fs.statSync(path('voice.wav'))
  let replaced = false
  trace(t, { close(file) {
    if (file !== path('script.txt') || replaced) return
    replaced = true
    fs.writeFileSync(path('replacement.wav'), voice)
    fs.utimesSync(path('replacement.wav'), previous.atime, previous.mtime)
    fs.renameSync(path('replacement.wav'), path('voice.wav'))
  } })
  assert.throws(() => validateProject(project, dir), /voice\.wav:1: source changed while planning/)
  assert.equal(replaced, true)
})

test('a shot table changed after parsing cannot be bound to the old parsed timeline', t => {
  const { dir, path } = job(t)
  const original = fs.readFileSync
  let changed = false
  t.mock.method(fs, 'readFileSync', function (file, ...args) {
    const data = original(file, ...args)
    if (String(file) === path('shots.tsv') && !changed) {
      changed = true
      fs.writeFileSync(file, 'start\ttype\n0\tcard\n')
    }
    return data
  })
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  assert.throws(() => planMain([dir]), /shots\.tsv:1: source changed while planning/)
  assert.equal(changed, true)
  assert.equal(fs.existsSync(path('project.json')), false)
})
