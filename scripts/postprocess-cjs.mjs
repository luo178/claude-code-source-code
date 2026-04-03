#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises'

const target = 'dist/cli.cjs'
let src = await readFile(target, 'utf8')

const needle =
  'isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target'
const replacement =
  'isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod && mod.__esModule && "default" in mod ? mod.default : mod, enumerable: true }) : target'

if (src.includes(needle)) {
  src = src.replace(needle, replacement)
}

// CJS build may leave fileURLToPath(import_metaX.url) sites that crash because
// import_metaX.url is undefined in this bundle shape. Use __filename fallback.
src = src.replace(/fileURLToPath\)\(import_meta\d*\.url\)/g, '__filename')

await writeFile(target, src, 'utf8')
console.log('Patched dist/cli.cjs runtime compatibility')
