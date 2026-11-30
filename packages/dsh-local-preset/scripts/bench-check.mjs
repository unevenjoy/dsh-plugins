#!/usr/bin/env node
/**
 * Post-run check for the A/B bench: did the model actually deliver working code?
 *
 * The tool-pair comparison needs an outcome signal next to the process metrics
 * from `ab-report.mjs`. This script answers the static questions that do not
 * depend on the model: does `index.html` still parse, does `engine.js` exist and
 * parse, did the requested markers appear, and how far did the file move from
 * the original.
 *
 * Usage: node scripts/bench-check.mjs <bench-dir> [original-index.html]
 */

import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const directory = process.argv[2]
const original = process.argv[3]
if (directory === undefined) {
  console.error('usage: bench-check.mjs <bench-dir> [original-index.html]')
  process.exit(2)
}

const work = mkdtempSync(join(tmpdir(), 'bench-check-'))

/** Parse one JavaScript snippet as ESM; report the first error or undefined. */
function parseJavaScript(source, label) {
  const file = join(work, `${label.replace(/[^\w.-]/g, '_')}.mjs`)
  writeFileSync(file, source)
  try {
    execFileSync(process.execPath, ['--check', file], {
      stdio: ['ignore', 'pipe', 'pipe'], timeout: 8000, encoding: 'utf8',
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_NO_WARNINGS: '1' },
    })
    return undefined
  } catch (error) {
    const text = `${error?.stderr ?? ''}`.split('\n').filter(line => !/^\s*$/.test(line)).slice(0, 4).join(' ')
    return text.length > 0 ? text.slice(0, 300) : 'parse failed'
  }
}

/** Inline script bodies of an HTML document. */
function inlineScripts(html) {
  const blocks = []
  const pattern = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi
  let match
  while ((match = pattern.exec(html)) !== null) {
    const attributes = match[1] ?? ''
    const body = match[2] ?? ''
    if (/\bsrc\s*=/.test(attributes)) continue
    if (body.trim().length === 0) continue
    blocks.push({ attributes: attributes.trim(), body })
  }
  return blocks
}

const indexPath = join(directory, 'index.html')
const enginePath = join(directory, 'engine.js')
const result = {}

if (!existsSync(indexPath)) {
  result.indexHtml = 'missing'
} else {
  const html = readFileSync(indexPath, 'utf8')
  result.indexHtmlLines = html.split('\n').length
  result.indexHtmlBytes = html.length
  const blocks = inlineScripts(html)
  result.inlineScripts = blocks.length
  result.indexHtmlErrors = blocks
    .map((block, index) => parseJavaScript(block.body, `index-${index}`))
    .filter(error => error !== undefined)
  result.importsEngine = /import[^;]*engine\.js/.test(html) || /from\s+['"]\.\/engine\.js['"]/.test(html)
  result.markers = {
    menu: /menu|меню/i.test(html),
    space: /Space|пробел/i.test(html),
    level2: /level\s*2|уровень\s*2|levels?\s*\[/i.test(html),
  }
  if (original !== undefined && existsSync(original)) {
    const before = readFileSync(original, 'utf8').split('\n').length
    result.linesBefore = before
    result.linesAfter = result.indexHtmlLines
    result.lineDelta = result.indexHtmlLines - before
  }
}

if (!existsSync(enginePath)) {
  result.engineJs = 'missing'
} else {
  const engine = readFileSync(enginePath, 'utf8')
  result.engineJsLines = engine.split('\n').length
  result.engineJsError = parseJavaScript(engine, 'engine')
  result.engineMarkers = {
    level2: /level/i.test(engine),
    physics: /gravity|velY|jump/i.test(engine),
  }
}

rmSync(work, { recursive: true, force: true })
console.log(JSON.stringify(result, null, 2))
