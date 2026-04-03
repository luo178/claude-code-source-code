#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises'

const target = 'dist/cli.js'
let src = await readFile(target, 'utf8')

// 1) Enable dynamic require in ESM bundle.
src = src.replace(
  /var __require =[\s\S]*?\}\);\n/,
  `import { createRequire } from "node:module";\nconst __require = createRequire(import.meta.url);\n`,
)

if (!src.includes('const feature = () => false;')) {
  src = src.replace(
    'const __require = createRequire(import.meta.url);\n',
    'const __require = createRequire(import.meta.url);\nconst feature = () => false;\n',
  )
}

// 2) CJS interop for color-diff-napi named exports.
src = src.replace(
  /import \{\s*ColorDiff,\s*ColorFile,\s*getSyntaxTheme as nativeGetSyntaxTheme\s*\} from "color-diff-napi";/,
  `import colorDiffNapi from "color-diff-napi";
const { ColorDiff, ColorFile, getSyntaxTheme: nativeGetSyntaxTheme } = colorDiffNapi ?? {};`,
)

await writeFile(target, src, 'utf8')
console.log('Patched dist/cli.js runtime compatibility')
