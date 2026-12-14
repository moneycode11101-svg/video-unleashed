import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { accessSync, constants, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { parseArgs, parseEnv } from 'node:util'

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

export function writeResult(path: string, data: string | object) {
  const file = localPath(path)
  const parent = dirname(file)
  mkdirSync(parent, { recursive: true })
  const tmp = join(parent, '.result-' + randomUUID())
  try {
    writeFileSync(tmp, typeof data === 'string' ? data : JSON.stringify(data, null, 2) + '\n',
      { flag: 'wx', mode: 0o600 })
    renameSync(tmp, file)
  } finally {
    rmSync(tmp, { force: true })
  }
}

export function finite(value: string | number, name: string, allowZero = false) {
  const n = Number(value)
  if (!String(value).trim() || !Number.isFinite(n) || (allowZero ? n < 0 : n <= 0))
    throw new Error(name + ' must be ' + (allowZero ? 'non-negative' : 'positive') + ' and finite')
  return n
}

export async function cli(action: () => void | Promise<void>) {
  try {
    await action()
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}

type Options = {
  ask: boolean
  cwd: string
  model?: string
  effort: string
  timeout: number
  home?: string
  envFile?: string
  readOnly?: boolean
  prompt: string
  audio: string[]
  images: string[]
}

type Result = {
  messages: string[]
  timing: {
    total_duration_seconds: number
    total_tokens: number | null
    total_tool_calls: number
    model: string
    effort: string
  }
}

const toolKinds = new Set(['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall',
  'collabAgentToolCall', 'webSearch', 'imageView', 'imageGeneration'])

export async function review(options: Options): Promise<Result> {
  if (!options.ask) throw new Error('Pass --ask to authorize an app-server request')
  if (!options.prompt.trim()) throw new Error('The prompt is empty')
  const binary = appBinary()
  if (!binary) throw new Error('Install the signed-in Codex CLI or set CODEX_BIN')
  if (!['low', 'medium', 'high', 'xhigh', 'max', 'persistent'].includes(options.effort))
    throw new Error('Invalid --effort')
  if (!Number.isFinite(options.timeout) || options.timeout <= 0 || options.timeout > 86400)
    throw new Error('Expected a timeout between 0 and 86400 seconds')
  const cwd = localPath(options.cwd)
  if (!statSync(cwd).isDirectory()) throw new Error('Invalid --cwd')
  const env = { ...process.env }
  if (options.home) env.CODEX_HOME = localPath(options.home)
  if (options.envFile) {
    const media = parseEnv(readFileSync(localPath(options.envFile), 'utf8'))
    for (const key of mediaKeys) if (media[key] && !env[key]) env[key] = media[key]
  }
  const model = options.model ?? process.env.VU_MODEL
  const media = (path: string, type: string) => {
    path = localPath(path)
    if (!statSync(path).isFile()) throw new Error('Attachment must be a regular file')
    return { type, path }
  }
  const input = [{ type: 'text', text: options.prompt },
    ...options.audio.map(file => media(file, 'localAudio')),
    ...options.images.map(file => media(file, 'localImage'))]
  const started = performance.now()
  const server = spawn(binary, ['app-server'], { shell: false, env, cwd, stdio: ['pipe', 'pipe', 'ignore'] })
  const lines = createInterface({ input: server.stdout })
  const result: Result = {
    messages: [],
    timing: { total_duration_seconds: 0, total_tokens: null, total_tool_calls: 0,
      model: model ?? 'default', effort: options.effort }
  }
  return await new Promise<Result>((accept, reject) => {
    let done = false
    let threadId = ''
    let turnId = ''
    let seq = 0
    let active = ''
    const timeout = setTimeout(() => finish(new Error('app-server timed out')), options.timeout * 1000)
    function finish(error?: Error) {
      if (done) return
      done = true
      clearTimeout(timeout)
      lines.close()
      server.stdin.end()
      if (server.exitCode === null && server.signalCode === null) {
        server.kill()
        const force = setTimeout(() => server.kill('SIGKILL'), 1500)
        force.unref()
        server.once('exit', () => clearTimeout(force))
      }
      if (error) return reject(error)
      result.timing.total_duration_seconds = Number(((performance.now() - started) / 1000).toFixed(3))
      accept(result)
    }
    const send = (message: object) => {
      if (!done) server.stdin.write(JSON.stringify(message) + '\n')
    }
    function call(method: string, params: object) {
      active = method
      send({ id: ++seq, method, params })
    }
    server.once('error', () => finish(new Error('Could not start app-server')))
    server.stdin.on('error', () => finish(new Error('app-server input closed')))
    server.once('close', () => finish(new Error('app-server exited before completion')))
    lines.on('line', line => {
      if (done || !line.startsWith('{')) return
      let message
      try { message = JSON.parse(line) } catch { return }
      const { id, method, params = {} } = message
      if (id !== undefined && method) {
        if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval')
          send({ id, result: { decision: 'decline' } })
        else if (method === 'item/permissions/requestApproval')
          send({ id, result: { permissions: {}, scope: 'turn' } })
        else if (method === 'mcpServer/elicitation/request')
          send({ id, result: { action: 'decline', content: null } })
        else send({ id, error: { code: -32601, message: 'Interactive request unavailable' } })
        return
      }
      if (id === seq && active) {
        const step = active
        active = ''
        if (message.error) return finish(new Error(step + ' rejected by app-server'))
        if (step === 'initialize') {
          send({ method: 'initialized' })
          call('thread/start', { model, cwd, ephemeral: true,
            ...(options.readOnly ? { sandbox: 'read-only' } : {}) })
        } else if (step === 'thread/start') {
          threadId = message.result?.thread?.id
          if (!threadId) return finish(new Error('Missing thread ID'))
          result.timing.model = message.result?.model ?? result.timing.model
          call('turn/start', { threadId, input, effort: options.effort })
        } else if (step === 'turn/start') turnId = message.result?.turn?.id
        return
      }
      if (!threadId || !params || (params.threadId && params.threadId !== threadId)) return
      if (turnId && params.turnId && params.turnId !== turnId) return
      if (method === 'item/started' && toolKinds.has(params.item?.type)) result.timing.total_tool_calls++
      if (method === 'item/completed' && params.item?.type === 'agentMessage' && typeof params.item.text === 'string' && params.item.text.trim())
        result.messages.push(params.item.text)
      if (method === 'thread/tokenUsage/updated') {
        const tokens = params.tokenUsage?.total?.totalTokens
        if (Number.isSafeInteger(tokens) && tokens >= 0) result.timing.total_tokens = tokens
      }
      if (method === 'error' && !params.willRetry) finish(new Error('app-server reported a turn error'))
      if (method === 'turn/completed' && (!turnId || !params.turn?.id || turnId === params.turn.id))
        finish(params.turn?.status === 'completed' ? undefined : new Error('app-server turn did not complete'))
    })
    call('initialize', { clientInfo: { name: 'video-unleashed', version: '1.0.0' },
      capabilities: { experimentalApi: true } })
  })
}

if (import.meta.main) await cli(async () => {
  const { values: args } = parseArgs({ options: {
    ask: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    'codex-home': { type: 'string' }, model: { type: 'string' },
    effort: { type: 'string', default: 'high' }, cwd: { type: 'string', default: '.' },
    'env-file': { type: 'string' }, 'prompt-file': { type: 'string' },
    audio: { type: 'string', multiple: true }, image: { type: 'string', multiple: true },
    timeout: { type: 'string', default: '1200' }, out: { type: 'string' }, 'timing-out': { type: 'string' }
  } })
  if (args.help) {
    console.log('runner.ts --ask --prompt-file FILE [--cwd DIR] [--audio FILE] [--image FILE] [--model NAME] [--effort LEVEL] [--timeout SEC] [--out FILE] [--timing-out FILE] [--codex-home DIR] [--env-file FILE]\nRuns the signed-in app-server under its configured permissions. Requests for additional permissions are declined.')
    return
  }
  if (!args.ask || !args['prompt-file']) throw new Error('Use --ask --prompt-file FILE to authorize the app-server run')
  const result = await review({ ask: args.ask, cwd: args.cwd, effort: args.effort, model: args.model,
    home: args['codex-home'], envFile: args['env-file'], timeout: finite(args.timeout, 'timeout'),
    prompt: readFileSync(localPath(args['prompt-file']), 'utf8'), audio: args.audio ?? [], images: args.image ?? [] })
  if (args['timing-out']) writeResult(args['timing-out'], result.timing)
  const final = result.messages.at(-1) ?? ''
  if (args.out) writeResult(args.out, final)
  console.log('=== FINAL ASSISTANT REPLY ===\n' + final)
})
