/** Read one of the vector files `@johnhenry/wsh` ships in `spec/`. The dev dependency has them, so a missing file is a failure, never a skip. */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const wshVectors = (name) => JSON.parse(readFileSync(fileURLToPath(import.meta.resolve(`@johnhenry/wsh/spec/${name}.vectors.json`)), 'utf8'))
