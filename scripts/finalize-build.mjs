#!/usr/bin/env node
import { existsSync, renameSync, statSync } from 'node:fs'
import { join } from 'node:path'

const outDir = 'dist'
const entry = join(outDir, 'entry.js')
const cli = join(outDir, 'cli.js')

if (existsSync(entry)) {
  renameSync(entry, cli)
}

if (!existsSync(cli)) {
  console.error('Build output not found: dist/cli.js')
  process.exit(1)
}

const size = statSync(cli).size
console.log(`✅ Build succeeded: ${cli}`)
console.log(`   Size: ${(size / 1024 / 1024).toFixed(1)}MB`)
