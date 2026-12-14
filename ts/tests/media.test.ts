import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { contactSheet, parallel } from '../src/media.ts'
import { fixture, read } from './fixtures.ts'

test('parallel preserves order and waits for active work after falsy rejection', async () => {
  let active = 0, peak = 0
  const result = await parallel([1, 2, 3, 4, 5], 2, async value => {
    peak = Math.max(peak, ++active)
    await new Promise(resolve => setTimeout(resolve, 5))
    --active
    return value * 2
  })
  assert.deepEqual(result, [2, 4, 6, 8, 10])
  assert.equal(peak, 2)
  await assert.rejects(parallel([1], 0, async x => x), /parallelism/)
  let completed = false
  try {
    await parallel([0, 1, 2], 2, async value => {
      if (value === 0) throw undefined
      await new Promise(resolve => setTimeout(resolve, 5))
      completed = true
    })
    assert.fail('Falsy rejection was swallowed')
  } catch (error) {
    assert.equal(error, undefined)
    assert.equal(completed, true)
  }
})

test('native sheet stages a shared source once but preserves all tile labels', async t => {
  const { path, tool } = fixture(t)
  const input = path('same.png'), output = path('sheet.jpg')
  writeFileSync(input, 'fixture')
  const stub = tool('native', [
    'const fs = require("node:fs"), path = require("node:path")',
    'const a = process.argv.slice(2), manifest = a[a.indexOf("--manifest")+1]',
    'const rows = JSON.parse(fs.readFileSync(manifest)).items',
    'const files = fs.readdirSync(path.dirname(manifest)).filter(x => x.startsWith("item-"))',
    'fs.writeFileSync(process.env.VU_TEST_MANIFEST, JSON.stringify({rows,files}))',
    'fs.writeFileSync(a[a.indexOf("--out")+1], Buffer.from([255,216,255,217]))'
  ].join('\n'))
  const old = process.env.VU_CORE_BIN, oldManifest = process.env.VU_TEST_MANIFEST
  process.env.VU_CORE_BIN = stub
  process.env.VU_TEST_MANIFEST = path('seen.json')
  try {
    await contactSheet([
      {path:input,label:'first',stamp:'#1'},
      {path:input,label:'second',stamp:'#2'},
      {url:'https://example.org/preview',label:'online',stamp:'#3'}
    ], output)
    const { rows, files } = read(path('seen.json'))
    assert.equal(files.length, 1)
    assert.equal(rows[0].local_path, rows[1].local_path)
    assert.deepEqual(rows.map((row: {label:string}) => row.label), ['first','second','online'])
    assert.equal(rows[2].url, 'https://example.org/preview')
    assert.equal(readFileSync(output).readUInt16BE(), 0xffd8)
  } finally {
    if (old === undefined) delete process.env.VU_CORE_BIN
    else process.env.VU_CORE_BIN = old
    if (oldManifest === undefined) delete process.env.VU_TEST_MANIFEST
    else process.env.VU_TEST_MANIFEST = oldManifest
  }
})
