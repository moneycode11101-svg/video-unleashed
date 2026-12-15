import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import { test } from 'node:test'
import { root } from './fixtures.ts'

const base = realpathSync(join(root, 'skill/references/fewshots'))
const catalog = JSON.parse(readFileSync(join(base, 'catalog.json'), 'utf8'))

function localFile(value: unknown) {
  assert.equal(typeof value, 'string', 'reference must be a relative file path')
  const file = value as string
  assert.ok(file && !isAbsolute(file) && !file.split(/[\\/]/).includes('..'), 'reference must stay inside the fewshot directory')
  const resolved = realpathSync(join(base, file))
  const rel = relative(base, resolved)
  assert.ok(rel !== '..' && !rel.startsWith('..' + sep), 'reference resolves outside the fewshot directory')
  assert.equal(statSync(resolved).isFile(), true, 'reference must resolve to a regular file')
  return resolved
}

function text(value: unknown, name: string) {
  assert.equal(typeof value, 'string', name + ' must be text')
  assert.ok((value as string).trim(), name + ' must not be empty')
}

test('fewshot examples reference actual PNG stills and their regions stay inside those images', () => {
  assert.equal(catalog.schema, 'vf-rag-fewshots@1')
  text(catalog.usage, 'usage')
  text(catalog.evidence_scope, 'evidence scope')
  localFile(catalog.guide)
  assert.ok(Array.isArray(catalog.examples) && catalog.examples.length)
  const ids = new Set<string>()
  for (const example of catalog.examples) {
    text(example.id, 'example id')
    assert.equal(ids.has(example.id), false, 'duplicate example id')
    ids.add(example.id)
    for (const key of ['label', 'situation', 'spoken_line', 'why']) text(example[key], key)
    assert.ok(Array.isArray(example.tags) && example.tags.every((tag: unknown) => typeof tag === 'string' && tag.trim()))
    const bytes = readFileSync(localFile(example.image))
    assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'fewshot must be a PNG still')
    assert.equal(bytes.toString('ascii', 12, 16), 'IHDR')
    const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20)
    assert.ok(width > 0 && height > 0)
    const regionIds = new Set<string>()
    for (const region of example.regions ?? []) {
      text(region.id, 'region id'); text(region.role, 'region role'); text(region.shows, 'region description')
      assert.equal(regionIds.has(region.id), false, 'duplicate region id')
      regionIds.add(region.id)
      const { x, y, width: w, height: h } = region.box
      assert.ok([x, y, w, h].every(Number.isSafeInteger), 'region bounds must be integer pixels')
      assert.ok(x >= 0 && y >= 0 && w > 0 && h > 0 && x + w <= width && y + h <= height, 'region is outside its image')
    }
  }
})

test('fewshot cases resolve their member images, region identifiers and context headings', () => {
  const examples = new Map(catalog.examples.map((entry: { id: string }) => [entry.id, entry]))
  assert.ok(Array.isArray(catalog.cases) && catalog.cases.length)
  const ids = new Set<string>()
  for (const item of catalog.cases) {
    for (const key of ['id', 'kind', 'question', 'use_when', 'comparison', 'context']) text(item[key], key)
    assert.equal(ids.has(item.id), false, 'duplicate case id')
    ids.add(item.id)
    assert.ok(Array.isArray(item.members) && item.members.length, 'case needs explicit image references')
    for (const member of item.members) {
      const example = examples.get(member.example_id) as { image: string, regions?: { id: string }[] } | undefined
      assert.ok(example, 'case references a missing example: ' + member.example_id)
      localFile(example.image)
      text(member.role, 'member role')
      for (const id of member.regions ?? [])
        assert.ok(example.regions?.some(region => region.id === id), 'case references a missing image region: ' + id)
    }
    const [file, anchor, extra] = item.context.split('#')
    assert.ok(anchor && !extra, 'context must include one section anchor')
    const guide = readFileSync(localFile(file), 'utf8')
    const headings = [...guide.matchAll(/^#{1,6}\s+(.+)$/gm)].map(match =>
      match[1].toLowerCase().replace(/[^a-z0-9 -]/g, '').trim().replace(/ +/g, '-'))
    assert.ok(headings.includes(anchor), 'case context section is missing: ' + anchor)
  }
})

test('the quantitative case geometry caveat is reproducible from the original still', () => {
  const source = localFile('good_editorial_bars.png')
  const width = 1280, height = 720
  const rgb = execFileSync('ffmpeg', ['-v', 'error', '-nostdin', '-i', source,
    '-frames:v', '1', '-threads', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'],
  { shell: false, timeout: 15000, maxBuffer: width * height * 3 + 1024 })
  assert.equal(rgb.length, width * height * 3)
  function fillRun(x: number, color: number[]) {
    let start = 0, length = 0, best = { from: 0, to: 0, length: 0 }
    for (let y = 0; y < height; y++) {
      const offset = (y * width + x) * 3
      if (color.every((value, channel) => rgb[offset + channel] === value)) {
        if (!length) start = y
        if (++length > best.length) best = { from: start, to: y, length }
      } else length = 0
    }
    return best
  }
  const left = fillRun(220, [92, 98, 108]), right = fillRun(420, [218, 56, 52])
  assert.deepEqual(left, { from: 376, to: 471, length: 96 })
  assert.deepEqual(right, { from: 220, to: 471, length: 252 })
  assert.equal(right.length / left.length, 2.625)
})
