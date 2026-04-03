#!/usr/bin/env node
/**
 * build.mjs — Best-effort build of Claude Code v2.1.88 from source
 *
 * ⚠️  IMPORTANT: A complete rebuild requires the Bun runtime's compile-time
 *     intrinsics (feature(), MACRO, bun:bundle). This script provides a
 *     best-effort build using esbuild. See KNOWN_ISSUES.md for details.
 *
 * What this script does:
 *   1. Copy src/ → build-src/ (original untouched)
 *   2. Replace `feature('X')` → `false`  (compile-time → runtime)
 *   3. Replace `MACRO.VERSION` etc → string literals
 *   4. Replace `import from 'bun:bundle'` → stub
 *   5. Create stubs for missing feature-gated modules
 *   6. Bundle with esbuild → dist/cli.js
 *
 * Requirements: Node.js >= 18, npm
 * Usage:       node scripts/build.mjs
 */

import { readdir, readFile, writeFile, mkdir, cp, rm, stat, rename } from 'node:fs/promises'
import { join, dirname, extname, basename } from 'node:path'
import { execSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = join(__dirname, '..')
const VERSION = '2.1.88'
const BUILD = join(ROOT, 'build-src')
const ENTRY = join(BUILD, 'entry.ts')

// ── Helpers ────────────────────────────────────────────────────────────────

async function* walk(dir) {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory() && e.name !== 'node_modules') yield* walk(p)
    else yield p
  }
}

async function exists(p) { try { await stat(p); return true } catch { return false } }

async function ensureEsbuild() {
  try { await import('esbuild') }
  catch {
    console.log('📦 Installing esbuild...')
    throw new Error('esbuild is not installed. Run: npm install --save-dev esbuild')
  }
}

async function createStubForMissingModule(importerDir, mod, options = {}) {
  const { refreshExisting = true } = options
  const resolvedPath = join(importerDir, mod)

  if (/\.(txt|md|text)$/.test(mod)) {
    await mkdir(dirname(resolvedPath), { recursive: true }).catch(() => {})
    if (!await exists(resolvedPath)) {
      await writeFile(resolvedPath, '', 'utf8')
      return true
    }
    return false
  }

  if (/\.json$/.test(mod)) {
    await mkdir(dirname(resolvedPath), { recursive: true }).catch(() => {})
    if (!await exists(resolvedPath)) {
      await writeFile(resolvedPath, '{}', 'utf8')
      return true
    }
    return false
  }

  if (/\.[tj]sx?$/.test(mod)) {
    await mkdir(dirname(resolvedPath), { recursive: true }).catch(() => {})
    // If source TypeScript exists for a .js import, do not shadow it with a stub.
    if (/\.jsx?$/.test(mod)) {
      const base = resolvedPath.replace(/\.[^.]+$/, '')
      for (const altExt of ['.ts', '.tsx', '.mts', '.cts']) {
        if (await exists(base + altExt)) return false
      }
    }
    const name = mod.split('/').pop().replace(/\.[tj]sx?$/, '')
    const safeName = name.replace(/[^a-zA-Z0-9_$]/g, '_') || 'stub'
    const stubContent = `// Auto-generated stub\nexport default function () { return null }\nexport const ${safeName} = () => null\n`
    if (!await exists(resolvedPath)) {
      await writeFile(resolvedPath, stubContent, 'utf8')
      return true
    }

    if (refreshExisting) {
      let current = ''
      try { current = await readFile(resolvedPath, 'utf8') } catch {}
      if (
        current.includes('Auto-generated stub') ||
        current.includes('Stub tool for') ||
        current.includes('export default {}') ||
        current.includes('export default function ' + safeName)
      ) {
        await writeFile(resolvedPath, stubContent, 'utf8')
        return true
      }
    }
  }

  return false
}

function isSafeIdentifier(name) {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)
}

async function ensureNamedExports(filePath, exportNames) {
  let src = ''
  try { src = await readFile(filePath, 'utf8') } catch { return 0 }

  // Only auto-edit known placeholder files to avoid corrupting real source.
  const isPlaceholder =
    src.includes('Auto-generated stub') ||
    src.includes('Stub tool for') ||
    src.includes('export default {}')
  if (!isPlaceholder) return 0

  let changed = 0
  let out = src
  for (const name of exportNames) {
    if (!isSafeIdentifier(name)) continue
    const hasExport = new RegExp(`\\bexport\\s+(?:const|let|var|function|class)\\s+${name}\\b`).test(out)
    if (hasExport) continue
    out += `${out.endsWith('\n') ? '' : '\n'}export const ${name} = () => null\n`
    changed++
  }

  if (changed > 0) await writeFile(filePath, out, 'utf8')
  return changed
}

// ══════════════════════════════════════════════════════════════════════════════
// PHASE 1: Copy source
// ══════════════════════════════════════════════════════════════════════════════

await rm(BUILD, { recursive: true, force: true })
await mkdir(BUILD, { recursive: true })
await cp(join(ROOT, 'src'), join(BUILD, 'src'), { recursive: true })
// Copy stubs so that prepare-src's relative import paths resolve correctly
await cp(join(ROOT, 'stubs'), join(BUILD, 'stubs'), { recursive: true })
console.log('✅ Phase 1: Copied src/ → build-src/ and stubs/')

// ══════════════════════════════════════════════════════════════════════════════
// PHASE 2: Transform source
// ══════════════════════════════════════════════════════════════════════════════

let transformCount = 0

// MACRO replacements
const MACROS = {
  'MACRO.VERSION': `'${VERSION}'`,
  'MACRO.BUILD_TIME': `''`,
  'MACRO.FEEDBACK_CHANNEL': `'https://github.com/anthropics/claude-code/issues'`,
  'MACRO.ISSUES_EXPLAINER': `'https://github.com/anthropics/claude-code/issues/new/choose'`,
  'MACRO.FEEDBACK_CHANNEL_URL': `'https://github.com/anthropics/claude-code/issues'`,
  'MACRO.ISSUES_EXPLAINER_URL': `'https://github.com/anthropics/claude-code/issues/new/choose'`,
  'MACRO.NATIVE_PACKAGE_URL': `'@anthropic-ai/claude-code'`,
  'MACRO.PACKAGE_URL': `'@anthropic-ai/claude-code'`,
  'MACRO.VERSION_CHANGELOG': `''`,
}

for await (const file of walk(join(BUILD, 'src'))) {
  if (!file.match(/\.[tj]sx?$/)) continue

  let src = await readFile(file, 'utf8')
  let changed = false

  // 2a. feature('X') → false
  if (/\bfeature\s*\(\s*['"][A-Z_]+['"]\s*\)/.test(src)) {
    src = src.replace(/\bfeature\s*\(\s*['"][A-Z_]+['"]\s*\)/g, 'false')
    changed = true
  }

  // 2b. MACRO.X → literals
  for (const [k, v] of Object.entries(MACROS)) {
    if (src.includes(k)) {
      src = src.replaceAll(k, v)
      changed = true
    }
  }

  // 2c. Remove bun:bundle import (feature() is already replaced)
  if (src.includes("from 'bun:bundle'") || src.includes('from "bun:bundle"')) {
    src = src.replace(/import\s*\{\s*feature\s*\}\s*from\s*['"]bun:bundle['"];?\n?/g, '// feature() replaced with false at build time\n')
    changed = true
  }

  // 2d. Remove stubs/bun-bundle import (prepare-src.mjs may have already
  //     replaced bun:bundle with a relative stub path — but feature() calls
  //     are already replaced with `false` above, so this import is dead code)
  if (/import\s*\{\s*feature\s*\}\s*from\s*['"].*stubs\/bun-bundle/.test(src)) {
    src = src.replace(/import\s*\{\s*feature\s*\}\s*from\s*['"][^'"]*stubs\/bun-bundle[^'"]*['"];?\n?/g, '')
    changed = true
  }

  // 2e. Remove type-only import of global.d.ts
  if (src.includes("import '../global.d.ts'") || src.includes("import './global.d.ts'")) {
    src = src.replace(/import\s*['"][.\/]*global\.d\.ts['"];?\n?/g, '')
    changed = true
  }

  if (changed) {
    await writeFile(file, src, 'utf8')
    transformCount++
  }
}
console.log(`✅ Phase 2: Transformed ${transformCount} files`)

// ══════════════════════════════════════════════════════════════════════════════
// PHASE 3: Create entry wrapper + local tsconfig (override paths to avoid
//           resolving back to original src/ directory)
// ══════════════════════════════════════════════════════════════════════════════

// Sanity check ENTRY.ts to avoid stray textual content becoming an entry point
try {
  const entryContent = await readFile(ENTRY, 'utf8')
  if (entryContent.includes('\\n') || entryContent.includes('\\r')) {
    console.error('Sanity check: ENTRY contains escaped newline sequences. Aborting build to prevent corrupted entry points.')
    process.exit(1)
  }
} catch (err) {
  // ignore
}

await writeFile(ENTRY, `#!/usr/bin/env node
// Claude Code v${VERSION} — built from source
// Copyright (c) Anthropic PBC. All rights reserved.
import './src/entrypoints/cli.tsx'
`, 'utf8')

// Create a local tsconfig in build-src that overrides paths to stay within
// build-src/src/ only — prevents esbuild from resolving imports back to the
// original src/ directory via the root tsconfig.json's "src/*" path mapping.
await writeFile(join(BUILD, 'tsconfig.json'), JSON.stringify({
  compilerOptions: {
    target: 'ES2022',
    module: 'ESNext',
    moduleResolution: 'bundler',
    esModuleInterop: true,
    allowSyntheticDefaultImports: true,
    strict: false,
    skipLibCheck: true,
    forceConsistentCasingInFileNames: true,
    resolveJsonModule: true,
    jsx: 'react-jsx',
    baseUrl: '.',
    paths: {
      'src/*': ['src/*'],
    },
    types: ['node'],
    lib: ['ES2022', 'DOM'],
  },
  include: ['src/**/*', 'stubs/**/*'],
}, null, 2), 'utf8')

console.log('✅ Phase 3: Created entry wrapper + local tsconfig')

// PHASE 3.5: Pre-seed stubs by scanning static relative imports/requires.
let preseedStubCount = 0
for await (const file of walk(join(BUILD, 'src'))) {
  if (!file.match(/\.[tj]sx?$/)) continue
  const content = await readFile(file, 'utf8')
  const importerDir = dirname(file)
  const found = new Set()

  const fromRe = /from\s*['"]([^'"]+)['"]/g
  const importRe = /import\s*\(\s*['"]([^'"]+)['"]\s*\)/g
  const requireRe = /require\s*\(\s*['"]([^'"]+)['"]\s*\)/g
  for (const re of [fromRe, importRe, requireRe]) {
    for (const m of content.matchAll(re)) {
      const mod = m[1]
      if (!mod?.startsWith('.')) continue
      if (!/\.(txt|md|text|json|[tj]sx?)$/.test(mod)) continue
      found.add(mod)
    }
  }

  for (const mod of found) {
    if (await createStubForMissingModule(importerDir, mod, { refreshExisting: false })) preseedStubCount++
  }
}
console.log(`✅ Phase 3.5: Pre-seeded ${preseedStubCount} stubs`)

if (process.argv.includes('--prepare-only')) {
  console.log('✅ Prepare-only mode complete (skipping Phase 4 bundling)')
  process.exit(0)
}

// ══════════════════════════════════════════════════════════════════════════════
// PHASE 4: Iterative stub + bundle
// ══════════════════════════════════════════════════════════════════════════════

await ensureEsbuild()
let esbuildApiBuild = null
try {
  const esbuildMod = await import('esbuild')
  esbuildApiBuild = esbuildMod.build
} catch {
  // Fallback to CLI mode below.
}

const OUT_DIR = join(ROOT, 'dist')
await mkdir(OUT_DIR, { recursive: true })
const OUT_FILE = join(OUT_DIR, 'cli.js')
// Esbuild may emit multiple chunks when bundling; output to a temp main file first
const TEMP_OUT = join(OUT_DIR, 'entry.js')
const ESBUILD_BIN = join(ROOT, 'node_modules', 'esbuild', 'bin', 'esbuild')
const ESBUILD_LOG = join(BUILD, 'esbuild-round.log')

// Run multiple rounds of: esbuild -> collect missing -> create stubs -> retry.
// Some dependency chains reveal one missing module per round, so keep this high.
const MAX_ROUNDS = 50
let succeeded = false

for (let round = 1; round <= MAX_ROUNDS; round++) {
  console.log(`\n🔨 Phase 4 round ${round}/${MAX_ROUNDS}: Bundling...`)

  let esbuildOutput = ''
  let structuredErrors = []
  try {
    if (false && esbuildApiBuild) {
      await esbuildApiBuild({
        entryPoints: [ENTRY],
        bundle: true,
        platform: 'node',
        target: 'node18',
        format: 'esm',
        outdir: OUT_DIR,
        packages: 'external',
        external: ['bun:*'],
        allowOverwrite: true,
        logLevel: 'silent',
        logLimit: 0,
        sourcemap: true,
        loader: {
          '.md': 'text',
          '.txt': 'text',
        },
      })
    } else {
      execSync([
        `node "${ESBUILD_BIN}"`,
        `"${ENTRY}"`,
        '--bundle',
        '--platform=node',
        '--target=node18',
        '--format=esm',
        `--outdir="${OUT_DIR}"`,
        '--packages=external',
        '--external:bun:*',
        '--allow-overwrite',
        '--log-level=error',
        '--log-limit=0',
        '--sourcemap',
        '--loader:.md=text',
        '--loader:.txt=text',
        `> "${ESBUILD_LOG}" 2>&1`,
      ].join(' '), {
        cwd: ROOT,
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: true,
      })
      try { esbuildOutput = await readFile(ESBUILD_LOG, 'utf8') } catch {}
    }
    succeeded = true
    break
  } catch (e) {
    structuredErrors = Array.isArray(e?.errors) ? e.errors : []
    if (structuredErrors.length > 0) {
      esbuildOutput = structuredErrors
        .map(err => `[ERROR] ${err?.text || ''}\n  at ${err?.location?.file || 'unknown'}:${err?.location?.line || 0}:${err?.location?.column || 0}`)
        .join('\n')
    } else {
      // API mode can fail in restricted environments (e.g., spawn EPERM).
      // Fall back to CLI invocation in that case.
      try {
        execSync([
          `node "${ESBUILD_BIN}"`,
          `"${ENTRY}"`,
          '--bundle',
          '--platform=node',
          '--target=node18',
          '--format=esm',
          `--outdir="${OUT_DIR}"`,
          '--packages=external',
          '--external:bun:*',
          '--allow-overwrite',
          '--log-level=error',
          '--log-limit=0',
          '--sourcemap',
          '--loader:.md=text',
          '--loader:.txt=text',
          `> "${ESBUILD_LOG}" 2>&1`,
        ].join(' '), {
          cwd: ROOT,
          stdio: ['pipe', 'pipe', 'pipe'],
          shell: true,
        })
        succeeded = true
        break
      } catch (cliErr) {
        try { esbuildOutput = await readFile(ESBUILD_LOG, 'utf8') } catch {
          esbuildOutput = (cliErr.stderr?.toString() || '') + (cliErr.stdout?.toString() || '')
        }
      }
    }
  }

  // Parse missing modules from esbuild stderr
  const missingMap = new Map() // importerFile -> Set<missingModule>
  const missingExportMap = new Map() // moduleFile -> Set<exportName>
  if (structuredErrors.length > 0) {
    for (const err of structuredErrors) {
      const text = String(err?.text || '')
      const resolveMatch = text.match(/Could not resolve "([^"]+)"/)
      if (resolveMatch && err?.location?.file) {
        const mod = resolveMatch[1]
        let importer = String(err.location.file).replace(/\\/g, '/')
        if (/^[A-Za-z]:\//.test(importer)) {
          const marker = '/build-src/'
          const idx = importer.lastIndexOf(marker)
          if (idx >= 0) importer = `build-src/${importer.slice(idx + marker.length)}`
        }
        if (!missingMap.has(importer)) missingMap.set(importer, new Set())
        missingMap.get(importer).add(mod)
      }

      const exportMatch = text.match(/No matching export in "([^"]+)" for import "([^"]+)"/)
      if (exportMatch) {
        let modFile = exportMatch[1].replace(/\\/g, '/')
        const exportName = exportMatch[2]
        if (/^[A-Za-z]:\//.test(modFile)) {
          const marker = '/build-src/'
          const idx = modFile.lastIndexOf(marker)
          if (idx >= 0) modFile = `build-src/${modFile.slice(idx + marker.length)}`
        }
        if (!missingExportMap.has(modFile)) missingExportMap.set(modFile, new Set())
        missingExportMap.get(modFile).add(exportName)
      }
    }
  }

  const errorBlocks = esbuildOutput.split('X [ERROR]')
  for (const block of errorBlocks) {
    const resolveMatch = block.match(/Could not resolve "([^"]+)"/)
    const locationMatch = block.match(/^\s{2,}(.+?):\d+:\d+:/m)
    if (resolveMatch && locationMatch) {
      const mod = resolveMatch[1]
      let importer = locationMatch[1].replace(/\\/g, '/')
      if (/^[A-Za-z]:\//.test(importer)) {
        const marker = '/build-src/'
        const idx = importer.lastIndexOf(marker)
        if (idx >= 0) importer = `build-src/${importer.slice(idx + marker.length)}`
      }
      if (!missingMap.has(importer)) missingMap.set(importer, new Set())
      missingMap.get(importer).add(mod)
      continue
    }

    const exportMatch = block.match(/No matching export in "([^"]+)" for import "([^"]+)"/)
    if (exportMatch) {
      let modFile = exportMatch[1].replace(/\\/g, '/')
      const exportName = exportMatch[2]
      if (/^[A-Za-z]:\//.test(modFile)) {
        const marker = '/build-src/'
        const idx = modFile.lastIndexOf(marker)
        if (idx >= 0) modFile = `build-src/${modFile.slice(idx + marker.length)}`
      }
      if (!missingExportMap.has(modFile)) missingExportMap.set(modFile, new Set())
      missingExportMap.get(modFile).add(exportName)
    }
  }

  // Also collect unique missing modules for logging
  const allMissing = new Set()
  for (const mods of missingMap.values()) {
    for (const mod of mods) allMissing.add(mod)
  }

  let exportFixCount = 0
  for (const [modFile, names] of missingExportMap) {
    const absFile = join(ROOT, modFile)
    exportFixCount += await ensureNamedExports(absFile, names)
  }
  if (exportFixCount > 0) {
    console.log(`   Fixed ${exportFixCount} missing named exports in placeholder stubs`)
    continue
  }

  if (allMissing.size === 0) {
    // No more missing modules but still errors – likely syntax/type/runtime unsupported issue.
    const errLines = esbuildOutput
      .split('\n')
      .filter(l => l.trim().length > 0)
      .slice(0, 8)
    if (errLines.length === 0) errLines.push('No "Could not resolve" entries found in esbuild diagnostics.')
    console.log('❌ Unrecoverable errors:')
    errLines.forEach(l => console.log('   ' + l))
    break
  }

  const preview = Array.from(allMissing).slice(0, 3).join(', ')
  const importerPreview = Array.from(missingMap.keys()).slice(0, 2).join(', ')
  console.log(`   Found ${allMissing.size} missing modules, creating stubs...`)
  if (preview) console.log(`   Missing preview: ${preview}${allMissing.size > 3 ? ', ...' : ''}`)
  if (importerPreview) console.log(`   Importer preview: ${importerPreview}${missingMap.size > 2 ? ', ...' : ''}`)

  // Create stubs — resolve each missing module relative to its importer file
  let stubCount = 0
  for (const [importerPath, mods] of missingMap) {
    // Resolve importerPath relative to ROOT
    const absImporter = join(ROOT, importerPath)
    const importerDir = dirname(absImporter)

    for (const mod of mods) {
      if (await createStubForMissingModule(importerDir, mod)) {
        stubCount++
        continue
      }

      // Resolve the missing module path relative to the importer's directory
      const resolvedPath = join(importerDir, mod)

      // Text assets → empty file
      if (/\.(txt|md|text)$/.test(mod)) {
        await mkdir(dirname(resolvedPath), { recursive: true }).catch(() => {})
        if (!await exists(resolvedPath)) {
          await writeFile(resolvedPath, '', 'utf8')
          stubCount++
        }
        continue
      }

      // JSON → empty object
      if (/\.json$/.test(mod)) {
        await mkdir(dirname(resolvedPath), { recursive: true }).catch(() => {})
        if (!await exists(resolvedPath)) {
          await writeFile(resolvedPath, '{}', 'utf8')
          stubCount++
        }
        continue
      }

      // JS/TS modules → export empty
      if (/\.[tj]sx?$/.test(mod)) {
        await mkdir(dirname(resolvedPath), { recursive: true }).catch(() => {})
        const name = mod.split('/').pop().replace(/\.[tj]sx?$/, '')
        const safeName = name.replace(/[^a-zA-Z0-9_$]/g, '_') || 'stub'
        const stubContent = `// Auto-generated stub\nexport default function () { return null }\nexport const ${safeName} = () => null\n`
        if (!await exists(resolvedPath)) {
          await writeFile(resolvedPath, stubContent, 'utf8')
          stubCount++
        } else {
          // "Could not resolve" while file exists usually means a stale/broken placeholder.
          // Refresh known placeholder variants to avoid dead-loop rounds.
          let current = ''
          try { current = await readFile(resolvedPath, 'utf8') } catch {}
          if (
            current.includes('Auto-generated stub') ||
            current.includes('Stub tool for') ||
            current.includes('export default {}') ||
            current.includes('export default function ' + safeName)
          ) {
            await writeFile(resolvedPath, stubContent, 'utf8')
            stubCount++
          }
        }
      }
    }
  }
  console.log(`   Created ${stubCount} stubs`)
  if (stubCount === 0) {
    console.log('   No stub progress in this round, stopping early.')
    break
  }
}

  if (succeeded) {
  // If we emitted to a temp main file, try to relocate it to the standard cli.js path
  // The main entry is typically at dist/entry.js when using --outdir. Rename to dist/cli.js.
  try {
    await rename(TEMP_OUT, OUT_FILE)
  } catch {
    // If rename fails (e.g., file not present), fall back gracefully.
  }
  const size = (await stat(OUT_FILE)).size
  console.log(`\n✅ Build succeeded: ${OUT_FILE}`)
  console.log(`   Size: ${(size / 1024 / 1024).toFixed(1)}MB`)
  console.log(`\n   Usage:  node ${OUT_FILE} --version`)
  console.log(`           node ${OUT_FILE} -p "Hello"`)
} else {
  console.error('\n❌ Build failed after all rounds.')
  console.error('   The transformed source is in build-src/ for inspection.')
  console.error('\n   To fix manually:')
  console.error('   1. Check build-src/ for the transformed files')
  console.error('   2. Create missing stubs in build-src/src/')
  console.error('   3. Re-run: node scripts/build.mjs')
  process.exit(1)
}
