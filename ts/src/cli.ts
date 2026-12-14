import { runCore, runLegacy } from './core.ts'

const native = new Set(['render', 'register-preset', 'qa', 'analyze', 'twin', 'sheet'])

const usage = [
  'Usage: vf <command> [arguments]',
  '  vf --legacy <command> [arguments]  (explicit VU_LEGACY_BIN checkout)',
  '  research   scout       library     tts          transcribe',
  '  cutout     plan        sim         twin         register-preset',
  '  render     qa          analyze     sheet',
  '  vf plan <shots.tsv|job> [--out project.json] | --reverse project.json --out shots.tsv',
  '  vf sim <project.json> [--fonts <dir>] [--out <report.json>]',
  '  vf cutout diff|key|rembg|generate ... --out <file>'
].join('\n')

export async function main(args: string[] = process.argv.slice(2)): Promise<number> {
  if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('Node.js 24 or later is required')
  const [command, ...tail] = args
  if (command === '--help' || command === '-h') {
    console.log(usage)
    return 0
  }
  if (command === '--legacy') {
    if (!tail.length) throw new Error('Expected a command after --legacy')
    return runLegacy(tail)
  }
  if (native.has(command)) return runCore(args)
  switch (command) {
    case 'plan': return (await import('./plan.ts')).planMain(tail)
    case 'sim': return (await import('./sim.ts')).simMain(tail)
    case 'cutout': return (await import('./cutout.ts')).cutoutMain(tail)
    case 'research': return (await import('./research.ts')).researchMain(tail)
    case 'scout': return (await import('./scout.ts')).scoutMain(tail)
    case 'library': return (await import('./library.ts')).libraryMain(tail)
    case 'tts': return (await import('./tts.ts')).ttsMain(tail)
    case 'transcribe': return (await import('./transcribe.ts')).transcribeMain(tail)
    default:
      if (command) console.error('Unknown command: ' + command)
      console.error(usage)
      return 1
  }
}

export async function run() {
  try {
    process.exitCode = await main()
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}

if (import.meta.main) await run()
