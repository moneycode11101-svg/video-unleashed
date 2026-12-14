import assert from 'node:assert/strict'
import { accessSync, constants, cpSync, existsSync, mkdirSync, readFileSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fixture, read, root, save, vf } from './fixtures.ts'

test('Node package exposes the executable without runtime or build dependencies', t => {
  const { run } = fixture(t)
  const pkg = read(join(root, 'package.json'))
  assert.equal(pkg.type, 'module')
  assert.deepEqual(pkg.bin, { vf: './bin/vf' })
  assert.equal(pkg.scripts.test, 'node --test ' + ['ts/tests', '*.test.ts'].join('/'))
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
    assert.deepEqual(Object.keys(pkg[field] ?? {}), [])
  }
  accessSync(vf, constants.X_OK)
  const { stdout, stderr } = run(vf, ['--help'])
  for (const name of ['research', 'scout', 'library', 'analyze', 'tts', 'transcribe', 'cutout', 'plan', 'sim', 'twin', 'register-preset', 'render', 'qa', 'sheet']) {
    assert.ok((stdout + stderr).includes(name), name)
  }
})

const pin = 'a'.repeat(64)
const calls = [
  ['render', '--project', 'a job/project.json', '--out', 'out', '--fonts', 'f', '--presets-dir', 'presets', '--trust-preset', 'a=' + pin, '--trust-preset', 'b=' + pin, '--encoder', 'auto', '--workers', '3'],
  ['register-preset', '--name', 'shape', '--part', 'part.cpp', '--trust-sha256', pin, '--meta', 'm.json', '--props', 'p.json', '--presets-dir', 'presets'],
  ['qa', '--video', 'file.mp4', '--project', 'project.json', '--out', 'out', '--motion-strips', '8'],
  ['qa', 'file.mp4', '--out', 'out', '--fonts', 'font dir'],
  ['render', '--project', 'project.json', '--out', 'out', '--encoder', 'h264_nvenc'],
  ['analyze', 'cutsheet', 'file.mp4', '--out', 'out', '--every', '2.5', '--threshold', '0.28'],
  ['analyze', 'stutter', 'file.mp4', '--from', '0', '--to', '4', '--roi', '1,2,3,4', '--json'],
  ['analyze', 'motion', 'file.mp4', '--from', '0', '--to', '63', '--mode', 'color', '--rgb', '117,120,250', '--tol', '35', '--fit', '--json'],
  ['cutout', 'diff', 'a.png', 'b.png', '--out', 'new.png', '--threshold', '18', '--crop'],
  ['cutout', 'key', 'a.png', '--out', 'new.png', '--color', '#20ff01', '--tolerance', '38', '--feather', '8', '--crop'],
  ['twin', 'project.json', '--scale', '0.333', '--out', 'out', '--cache-dir', 'cache', '--keyframes', 'sheet.jpg', '--presets-dir', 'presets', '--trust-preset', 'a=' + pin, '--workers', '3'],
  ['sheet', '--manifest', 'manifest.json', '--out', '한국어 $(exit 99);*.jpg', '--cols', '4']
]

for (const args of calls) {
  test('native handoff forwards literal arguments: ' + args.slice(0, 2).join(' '), t => {
    const { tool, run } = fixture(t)
    const binary = tool('core stub', 'console.log(JSON.stringify(process.argv.slice(2)))')
    tool('vf-core', 'process.exit(13)')
    const { stdout } = run(vf, args, 0, { VU_CORE_BIN: binary })
    assert.deepEqual(JSON.parse(stdout), args)
  })
}

test('native exit codes and diagnostics survive both launchers', t => {
  const { tool, run, cli } = fixture(t)
  const binary = tool('native', 'console.error("fixture defect"); process.exit(Number(process.env.CODE))')
  const vars = { VU_CORE_BIN: binary, CODE: '2' }
  assert.match(run(vf, calls[2], 2, vars).stderr, /fixture defect/)
  assert.match(cli(calls[2], 1, { ...vars, CODE: '1' }).stderr, /fixture defect/)
})

test('core discovery: environment, local binary, PATH, then one build hint', t => {
  const { path, run, tool } = fixture(t)
  cpSync(join(root, 'ts/src'), path('ts/src'), { recursive: true })
  save(path('package.json'), { type: 'module' })
  const args = [path('ts/src/cli.ts'), ...calls[2]]
  const vars = { PATH: path('empty') }
  const failure = run(process.execPath, args, 1, vars)
  assert.deepEqual(failure.stderr.trim().split('\n').length, 1)
  assert.ok(failure.stderr.includes('cmake -S cpp -B cpp/build -DCMAKE_BUILD_TYPE=Release && cmake --build cpp/build -j'))
  mkdirSync(path('cpp/build'), { recursive: true })
  const fallback = tool('vf-core', 'console.log("path")')
  const local = tool('cpp/build/vf-core', 'console.log("local")')
  const override = tool('override', 'console.log("override")')
  assert.equal(run(process.execPath, args, 0, { VU_CORE_BIN: override }).stdout.trim(), 'override')
  assert.equal(run(process.execPath, args).stdout.trim(), 'local')
  assert.ok(existsSync(local))
  const isolated = path('second')
  cpSync(path('ts'), join(isolated, 'ts'), {recursive:true})
  assert.ok(existsSync(fallback))
  assert.equal(run(process.execPath, [join(isolated, 'ts/src/cli.ts'), ...calls[2]]).stdout.trim(), 'path')
})

test('generate keeps placeholders, quotes and shell metacharacters literal', t => {
  const { path, tool, cli, image } = fixture(t)
  const source = image('input.png')
  const generator = tool('image maker', [
    'const fs = require("node:fs")',
    'const [prompt, dest] = process.argv.slice(2)',
    'if (process.argv.length !== 4) process.exit(7)',
    'fs.writeFileSync(dest + ".args", prompt)',
    'fs.copyFileSync(process.env.FIXTURE, dest)'
  ].join('\n'))
  const output = path('my image.png')
  const prompt = 'hello \' world " {out} $(exit 99) ; *'
  cli(['cutout', 'generate', prompt, '--out', output], 0, {
    VU_IMAGE_GEN_CMD: '"' + generator + '" "{prompt}" "{out}"', FIXTURE: source
  })
  assert.equal(readFileSync(output + '.args', 'utf8'), prompt)
  assert.deepEqual(readFileSync(output), readFileSync(source))
})

test('the optional rembg hook is an explicit ML adapter, never a native key fallback', t => {
  const { path, tool, cli, image } = fixture(t)
  const input = image('src.png')
  const output = path('out.png')
  const fakePython = tool('python3', [
    'const fs = require("node:fs")',
    'fs.writeFileSync(process.env.PROBE, JSON.stringify(process.argv.slice(2)))',
    'fs.copyFileSync(process.env.FIXTURE, process.env.DEST)'
  ].join('\n'))
  symlinkSync(fakePython, path('python'))
  const core = tool('core', 'process.exit(19)')
  cli(['cutout', 'rembg', input, '--out', output], 0, {
    VU_CORE_BIN: core, VU_PYTHON: fakePython, PROBE: path('args'), FIXTURE: input, DEST: output
  })
  const argv = read(path('args'))
  assert.ok(argv.some((arg: string) => arg.endsWith('cutout_rembg.py')))
  assert.ok(argv.includes(input))
  assert.deepEqual(readFileSync(output), readFileSync(input))
})

test('a generator that does not produce an image cannot claim an old output', t => {
  const { image, cli, tool } = fixture(t)
  const existing = image('existing.png')
  const before = readFileSync(existing)
  const noop = tool('no-output', 'process.exit(0)')
  const args = ['cutout', 'generate', 'fixture', '--out', existing]
  const result = cli(args, 1, { VU_IMAGE_GEN_CMD: JSON.stringify([noop, '{prompt}', '{out}']) })
  assert.match(result.stderr, /no new image/i)
  assert.deepEqual(readFileSync(existing), before)
})

test('legacy launcher is explicit, forwards literal args and preserves exit codes', t => {
  const { cli, tool } = fixture(t)
  const legacy = tool('legacy Python launcher', 'console.log(JSON.stringify(process.argv.slice(2))); process.exit(2)')
  const args = ['render', '--project', 'a job/한국어 $(exit 99).json', '--out', 'out']
  const native = tool('native', 'process.exit(17)')
  const vars = { VU_LEGACY_BIN: legacy, VU_CORE_BIN: native }
  const result = cli(['--legacy', ...args], 2, vars)
  assert.deepEqual(JSON.parse(result.stdout), args)
  cli(args, 17, vars)
  assert.match(cli(['--legacy', ...args], 1, { VU_LEGACY_BIN: 'relative' }).stderr, /VU_LEGACY_BIN/)
  assert.match(cli(['--legacy', ...args], 1, { ...vars, VU_LEGACY_ACTIVE: '1' }).stderr, /Recursive/)
})
