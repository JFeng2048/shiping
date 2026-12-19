// rpm.fpm passes --edit so build/fpm-editor.mjs can patch the generated spec
// (see that file for why). Point fpm at it instead of an interactive editor.
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))

export async function beforePack() {
  const editor = path.join(here, 'fpm-editor.mjs')
  process.env.FPM_EDITOR = `"${process.execPath}" "${editor}"`
}
