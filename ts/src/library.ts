import { createHash } from "node:crypto"
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync,
  mkdtempSync, openSync, readFileSync, readSync, rmSync, unlinkSync, writeSync
} from "node:fs"
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { parseArgs } from "node:util"

type Row = {
  id: string, rel: string, root: string, path: string, group: string, size: number,
  sha256?: string, kind: string, situation: string, appearance: string, description: string,
  dialogue: string, gender: string, lettering: string, duration_sec: string, tags: string
}
type LibraryOptions = { libraryDir?: string, sourceRoot?: string, cat?: string, appearance?: string, limit?: number }

const media = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".mp4", ".webm", ".mov", ".wav", ".mp3", ".m4a"])
const normalize = (value: string) => value.normalize("NFC").toLowerCase()
const textFile = (path: string) => readFileSync(safePath(path), "utf8").replace(/^\uFEFF/, "")

function absolute(input: string): string {
  if (typeof input !== "string" || !input || input.includes("\0") || input.split(/[\\/]/).includes(".."))
    throw new Error("Invalid path or traversal")
  let full = resolve(input)
  if (full === sep) throw new Error("Root is not a permitted path")
  if (process.platform === "darwin" && /^\/(tmp|var)(\/|$)/.test(full)) full = "/private" + full
  return full
}

export function safePath(input: string): string {
  const full = absolute(input)
  let current = sep as string
  for (const component of full.split(sep).filter(Boolean)) {
    current = join(current, component)
    const stat = lstatSync(current, { throwIfNoEntry: false })
    if (!stat) break
    if (stat.isSymbolicLink()) throw new Error("Symlink not permitted: " + component)
    if (current !== full && !stat.isDirectory()) throw new Error("Not a directory: " + component)
  }
  return full
}

function parseTags(data: string) {
  const records: string[][] = []
  let field = "", row: string[] = [], quoted = false
  for (let i = 0; i <= data.length; i++) {
    const ch = i === data.length ? "\n" : data[i]
    if (ch === '"' && quoted && data[i + 1] === '"') { field += '"'; i++ }
    else if (ch === '"' && (quoted || !field)) quoted = !quoted
    else if (!quoted && (ch === "\t" || ch === "\n" || ch === "\r")) {
      row.push(field)
      field = ""
      if (ch !== "\t") {
        if (row.some(Boolean)) records.push(row)
        row = []
        if (ch === "\r" && data[i + 1] === "\n") i++
      }
    } else field += ch
  }
  if (quoted) throw new Error("Unclosed quoted tags.tsv field")
  const header = records.shift() ?? []
  if (header.length && !header.includes("rel")) throw new Error("tags.tsv needs a rel column")
  const tags = new Map<string, Record<string, string>>()
  for (const cols of records) {
    const values = Object.fromEntries(header.map((name, i) => [name, cols[i] ?? ""]))
    if (!values.rel || tags.has(normalize(values.rel))) throw new Error("Missing or duplicate tags.tsv rel")
    tags.set(normalize(values.rel), values)
  }
  return tags
}

function baseDir(opts: LibraryOptions) {
  return safePath(opts.libraryDir || process.env.VU_LIBRARY_DIR || "library")
}

function catalog(base: string): Row[] {
  const tsv = safePath(join(base, "tags.tsv"))
  const tags = parseTags(lstatSync(tsv, { throwIfNoEntry: false }) ? textFile(tsv) : "")
  const rows = JSON.parse(textFile(join(base, "catalog.json")))
  if (!Array.isArray(rows)) throw new Error("catalog.json must contain an array")
  return rows.map((entry, index) => {
    const rel = entry?.rel
    if (typeof rel !== "string" || !rel || isAbsolute(rel) || rel.includes("\\") || rel.includes("\0") ||
        rel.split("/").some(part => !part || part === "." || part === ".."))
      throw new Error("Invalid library-relative path at entry " + (index + 1))
    const root = absolute(entry.root ?? base)
    const path = absolute(entry.path ?? join(root, rel))
    if (path !== join(root, rel)) throw new Error("Source path does not match relative path")
    const info = { ...entry, ...tags.get(normalize(rel)) }
    const id = String(info.id || entry.id || "idx-" + createHash("sha256").update(normalize(rel)).digest("hex").slice(0, 16))
    if (!Number.isSafeInteger(entry.size) || entry.size < 0) throw new Error("Missing or invalid indexed size for " + id)
    return {
      id, rel, root, path, group: String(entry.group ?? ""), size: entry.size,
      ...(entry.sha256 == null ? {} : { sha256: String(entry.sha256).toLowerCase() }),
      kind: String(info.kind ?? ""), situation: String(info.situation ?? ""), appearance: String(info.appearance ?? ""),
      description: String(info.description ?? ""), dialogue: String(info.dialogue ?? ""), gender: String(info.gender ?? ""),
      lettering: String(info.lettering ?? ""), duration_sec: String(info.duration_sec ?? ""), tags: String(info.tags ?? "")
    }
  })
}

export function search(query = "", opts: LibraryOptions = {}): Row[] {
  const limit = opts.limit ?? 30
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("limit must be a positive integer")
  const words = normalize(query).split(/\s+/).filter(Boolean)
  const category = normalize(opts.cat || "").trim()
  const appearance = normalize(opts.appearance || "").trim()
  const found = []
  for (const row of catalog(baseDir(opts))) {
    if (appearance && normalize(row.appearance) !== appearance) continue
    if (category && ![row.group, row.kind, row.situation].map(normalize).includes(category)) continue
    const primary = normalize(row.description + " " + row.dialogue)
    const target = primary + " " + normalize([row.id, row.rel, row.group, row.kind, row.situation, row.gender,
      row.appearance, row.lettering, row.tags].join(" "))
    if (!words.every(word => target.includes(word))) continue
    const score = 4 * words.filter(word => primary.includes(word)).length + 2 * Number(!!primary.trim()) + Number(row.size > 0)
    found.push({ row, score })
  }
  return found.sort((a, b) => b.score - a.score).slice(0, limit).map(item => item.row)
}

function inside(out: string, root: string) {
  const rel = relative(root, out)
  if (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel)) return true
  const source = lstatSync(root)
  for (let dir = out; ; dir = dirname(dir)) {
    const stat = lstatSync(dir, { throwIfNoEntry: false })
    if (stat && stat.ino === source.ino && stat.dev === source.dev) return true
    if (dir === dirname(dir)) return false
  }
}

function copyVerified(row: Row, destination: string) {
  const src = safePath(row.path)
  const status = lstatSync(src)
  if (!status.isFile() || status.size !== row.size) throw new Error("Missing or changed asset: " + row.id)
  const input = openSync(src, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = fstatSync(input)
    if (!before.isFile() || before.dev !== status.dev || before.ino !== status.ino || before.size !== row.size)
      throw new Error("Source changed before staging: " + row.id)
    const output = openSync(destination, "wx", 0o600)
    try {
      const hash = createHash("sha256")
      const chunk = Buffer.allocUnsafe(256 * 1024)
      let size = 0
      for (;;) {
        const n = readSync(input, chunk)
        if (!n) break
        size += n
        if (size > row.size) throw new Error("Source grew while staging: " + row.id)
        hash.update(chunk.subarray(0, n))
        for (let pos = 0; pos < n;) pos += writeSync(output, chunk, pos, n - pos)
      }
      const sha = hash.digest("hex")
      const after = fstatSync(input)
      if (size !== row.size || after.size !== size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs ||
          (row.sha256 != null && row.sha256 !== sha)) throw new Error("Changed asset or SHA-256 mismatch: " + row.id)
      fsyncSync(output)
      return sha
    } finally { closeSync(output) }
  } finally { closeSync(input) }
}

export function stage(ids: string[], destination: string, opts: LibraryOptions = {}) {
  if (!ids.length || ids.length > 25 || new Set(ids).size !== ids.length ||
      !ids.every(id => /^[\p{L}\p{N}_-]{1,80}$/u.test(id))) throw new Error("Select 1–25 unique valid IDs")
  const base = baseDir(opts)
  const root = opts.sourceRoot ? safePath(opts.sourceRoot) : base
  const out = safePath(destination)
  if (inside(out, base) || inside(out, root)) throw new Error("Destination must be outside the read-only library")
  const selected = new Map<string, Row>()
  for (const row of catalog(base)) {
    if (!ids.includes(row.id)) continue
    if (selected.has(row.id)) throw new Error("Ambiguous ID: " + row.id)
    if (row.root !== root || !media.has(extname(row.rel).toLowerCase()) || row.size <= 0)
      throw new Error("Unapproved source or invalid media asset: " + row.id)
    selected.set(row.id, row)
  }
  const batch = ids.map(id => {
    const row = selected.get(id)
    if (!row) throw new Error("Unknown ID: " + id)
    const target = safePath(join(out, row.id + extname(row.rel).toLowerCase()))
    if (lstatSync(target, { throwIfNoEntry: false })) throw new Error("Destination already exists: " + basename(target))
    return { row, target }
  })
  mkdirSync(out, { recursive: true })
  const dir = mkdtempSync(join(safePath(out), ".vf-stage-"))
  const linked: string[] = []
  try {
    const entries = batch.map(({ row, target }) => ({
      id: row.id, source: row.path, src: target, sha256: copyVerified(row, join(dir, basename(target))), size: row.size
    }))
    for (const entry of entries) {
      linkSync(join(dir, basename(entry.src)), safePath(entry.src))
      linked.push(entry.src)
    }
    return entries
  } catch (error) {
    for (const target of linked) {
      const copy = lstatSync(join(dir, basename(target)))
      const current = lstatSync(safePath(target), { throwIfNoEntry: false })
      if (current?.ino === copy.ino && current.dev === copy.dev) unlinkSync(target)
    }
    throw error
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

export function libraryMain(args: string[]) {
  if (args.includes("--help") || args.includes("-h")) {
    console.log("vf library search [query] [--cat category] [--appearance type] [--limit 30] [--json] [--library-dir dir]\nvf library stage ID... --out dir [--source-root dir] [--library-dir dir]")
    return 0
  }
  const [action, ...rest] = args
  if (action === "search") {
    const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: {
      cat: { type: "string" }, appearance: { type: "string" }, json: { type: "boolean" },
      limit: { type: "string" }, "library-dir": { type: "string" }
    } })
    const rows = search(positionals.join(" "), { libraryDir: values["library-dir"], cat: values.cat,
      appearance: values.appearance, limit: Number(values.limit ?? 30) })
    if (values.json) console.log(JSON.stringify(rows, null, 2))
    else for (const row of rows) console.log([row.id, row.group, row.appearance, row.rel, row.description, row.dialogue].join("\t"))
  } else if (action === "stage") {
    const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: {
      out: { type: "string" }, "source-root": { type: "string" }, "library-dir": { type: "string" }
    } })
    if (!values.out) throw new Error("library stage requires --out")
    const entries = stage(positionals, values.out, { libraryDir: values["library-dir"], sourceRoot: values["source-root"] })
    console.log(JSON.stringify(entries, null, 2))
  } else throw new Error("Expected library search or stage")
  return 0
}
