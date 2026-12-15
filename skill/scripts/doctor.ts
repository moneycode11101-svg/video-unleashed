// Compatibility entry point; production capability checks live under vf doctor.
import { doctorMain } from '../../ts/src/doctor.ts'
export { diagnose } from '../../ts/src/doctor.ts'

if (import.meta.main) {
  try { process.exitCode = await doctorMain(process.argv.slice(2)) }
  catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
