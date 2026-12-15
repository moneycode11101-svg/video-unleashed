import assert from 'node:assert/strict'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { digest, fixture, read } from './fixtures.ts'

const sr = 48000

// Original mono PCM fixtures with exact sample counts; no speech service or
// model is invoked. The real TTS assembly, timing files and plan compiler run.
function wave(blocks: [number, number][]) {
  const samples = blocks.reduce((sum, [count]) => sum + count, 0)
  const wav = Buffer.alloc(44 + samples * 2)
  wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4)
  wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(sr, 24); wav.writeUInt32LE(sr * 2, 28)
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34)
  wav.write('data', 36); wav.writeUInt32LE(samples * 2, 40)
  let cursor = 44
  for (const [count, value] of blocks) {
    for (let i = 0; i < count; i++, cursor += 2) wav.writeInt16LE(value, cursor)
  }
  return wav
}

function speech(t: TestContext, audio: Buffer) {
  const f = fixture(t)
  const pcm = f.path('source.wav'), script = f.path('script.txt'), calls = f.path('calls')
  writeFileSync(pcm, audio)
  writeFileSync(script, 'First phrase\nSecond phrase\n')
  f.tool('say', [
    'const fs = require("node:fs"), args = process.argv.slice(2)',
    'const at = args.indexOf("-o")',
    'if (at < 0) process.exit(17)',
    'fs.appendFileSync(process.env.VU_TEST_CALLS, "x")',
    'fs.copyFileSync(process.env.VU_TEST_PCM, args[at + 1])'
  ].join('\n'))
  const env = { VU_TEST_PCM: pcm, VU_TEST_CALLS: calls }
  const synthesize = (job: string, gap: number, compact = false) => JSON.parse(f.cli([
    'tts', script, '--out', job, '--gap', String(gap), ...(compact ? ['--compact-pauses'] : [])
  ], 0, env).stdout)
  const plan = (job: string, rebind = false) => {
    writeFileSync(join(job, 'shots.tsv'), 'start\ttype\n0\tblank\n')
    f.cli(['plan', job, ...(rebind ? ['--rebind'] : [])])
    return read(join(job, 'project.json'))
  }
  return { ...f, calls, synthesize, plan }
}

function packet(job: string, lineSamples: number, gapSamples: number) {
  const wav = readFileSync(join(job, 'voice.wav'))
  const lines = read(join(job, 'lines.json'))
  const words = read(join(job, 'words.json'))
  const stamp = read(join(job, '.vf-voice.json'))
  const totalSamples = 2 * lineSamples + gapSamples
  assert.equal(wav.readUInt32LE(40), totalSamples * 2)
  assert.equal(wav.length, 44 + totalSamples * 2)
  assert.equal(wav.readUInt32LE(24), sr)
  assert.deepEqual(lines.map((line: any) => [line.start_sample, line.end_sample]),
    [[0, lineSamples], [lineSamples + gapSamples, totalSamples]])
  assert.equal(lines[1].start_sample - lines[0].end_sample, gapSamples)
  for (const [index, word] of words.entries()) {
    assert.ok(word.start_sample >= (words[index - 1]?.end_sample ?? 0))
    assert.ok(word.end_sample >= word.start_sample && word.end_sample <= totalSamples)
    assert.equal(word.start, word.start_sample / sr)
    assert.equal(word.end, word.end_sample / sr)
    assert.equal(word.timing_source, 'estimated_chars')
  }
  for (const name of ['voice.wav', 'words.json', 'lines.json'])
    assert.equal(stamp.hashes[name], digest(readFileSync(join(job, name))))
  return { wav, lines, words, stamp, totalSamples }
}

test('explicit TTS gaps survive PCM assembly, word offsets and plan compilation', t => {
  const source = wave([[4800, 1000]])
  const f = speech(t, source)
  for (const gap of [0, .25, 1, 2]) {
    const job = f.path('gap-' + gap)
    const stats = f.synthesize(job, gap)
    const { wav, stamp, totalSamples } = packet(job, 4800, gap * sr)
    assert.equal(stats.compact_pauses, false)
    assert.equal(stats.pause_compressions, 0)
    assert.equal(stats.removed_samples, 0)
    assert.equal(stats.samples, totalSamples)
    assert.equal(stats.duration_sec, totalSamples / sr)
    assert.equal(stamp.compact_pauses, false)
    assert.deepEqual(wav.subarray(44, 44 + 4800 * 2), source.subarray(44))
    assert.ok(wav.subarray(44 + 4800 * 2, 44 + (4800 + gap * sr) * 2).every(byte => byte === 0))
    assert.equal(f.plan(job).shots.at(-1).end, totalSamples / sr)
  }
})

test('internal pause compaction is explicit, preserves the chosen gap and reuses the uncompressed cache', t => {
  const source = wave([[4800, 1000], [38400, 0], [4800, -1000]])
  const f = speech(t, source), job = f.path('job'), gap = 1.2
  const cold = f.synthesize(job, gap)
  const original = packet(job, 48000, gap * sr)
  assert.equal(cold.cache_misses, 2)
  assert.equal(cold.pause_compressions, 0)
  assert.deepEqual(original.wav.subarray(44, 44 + 48000 * 2), source.subarray(44), 'default keeps the 800 ms pause')
  assert.equal(f.plan(job).shots.at(-1).end, original.totalSamples / sr)
  const cache = join(job, '.vf-tts')
  const cacheBefore = new Map(readdirSync(cache).map(name => [name, readFileSync(join(cache, name))]))

  const compact = f.synthesize(job, gap, true)
  const shortened = packet(job, 20160, gap * sr)
  assert.equal(compact.compact_pauses, true)
  assert.equal(shortened.stamp.compact_pauses, true)
  assert.equal(compact.pause_compressions, 2)
  assert.equal(compact.removed_samples, 55680)
  assert.equal(compact.cache_hits, 2)
  assert.equal(compact.cache_misses, 0)
  assert.equal(readFileSync(f.calls, 'utf8'), 'xx')
  assert.deepEqual(readdirSync(cache).sort(), [...cacheBefore.keys()].sort())
  for (const [name, bytes] of cacheBefore) assert.deepEqual(readFileSync(join(cache, name)), bytes)
  assert.match(f.cli(['plan', job], 1).stderr, /review shot timings then --rebind/)
  assert.equal(f.plan(job, true).shots.at(-1).end, shortened.totalSamples / sr)

  const restored = f.synthesize(job, gap)
  assert.equal(restored.cache_hits, 2)
  assert.equal(restored.pause_compressions, 0)
  assert.deepEqual(readFileSync(join(job, 'voice.wav')), original.wav)
  assert.deepEqual(read(join(job, 'words.json')), original.words)
  assert.deepEqual(read(join(job, 'lines.json')), original.lines)
  assert.equal(readFileSync(f.calls, 'utf8'), 'xx')
  assert.equal(f.plan(job, true).shots.at(-1).end, original.totalSamples / sr)
})
