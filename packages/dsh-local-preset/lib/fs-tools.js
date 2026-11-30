/**
 * SLM-tuned `edit` and `write` tools: the same names, the same arguments, but
 * tolerant matching, syntax consequences, and diagnostics that teach.
 *
 * ## Why replace the shipped pair
 *
 * `dsh-tool-fs` matches `old_string` literally and requires a unique exact
 * occurrence. A 30B local model reproduces indentation and blank lines
 * unreliably: across two recorded sessions it hit `old_string and new_string
 * must differ` three times and `old_string was not found` once, then — after
 * the edits kept failing — rewrote the whole file from memory and broke the
 * working game. The failure was not the model's knowledge; it was the tool
 * demanding byte-exact recall and offering no consequence for a broken rewrite.
 *
 * This pair keeps the model's learned interaction (same tool names, same
 * `file_path`/`old_string`/`new_string`/`replace_all` arguments, same success
 * wording) and changes only what the harness decides:
 *
 * - **Matching**: exact unique match first; otherwise a line-sequence match that
 *   ignores per-line whitespace and blank lines the model invented, re-indenting
 *   the replacement to the block it replaces.
 * - **Syntax**: the edit is applied in memory and parsed before it lands. When
 *   the file parsed before and would not parse after, the edit is refused and
 *   the parser's first error is returned — the file stays untouched. A file that
 *   was already broken is never blocked.
 * - **No-op**: an identical `old_string`/`new_string` is a successful "already
 *   applied" answer instead of an error the model retries.
 * - **Diagnostics**: a miss returns the closest block with line numbers and the
 *   `read` call to use, instead of a bare "not found".
 *
 * The observation policy still owns the guard: both tools dispatch the same
 * `fs/*-intent` waterfall and record `fs/observed` after a successful mutation,
 * so read-before-write and the version CAS behave exactly as with the shipped
 * tools. This pair never observes on its own behalf — its internal read exists
 * only for matching, and must not satisfy the model's prior-observation guard.
 *
 * @module @local/dsh-local-preset/fs-tools
 */

import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, extname, join } from 'node:path'

/** Cordis plugin name. */
export const name = 'local-fs-tools'

/** Services the tools need. */
export const inject = ['tools', 'fs', 'workingDirectory']

/** Bytes of a parser diagnostic the model sees; the first error is the useful one. */
const SYNTAX_EXCERPT_CHARS = 900

/** Lines shown for a closest-match hint. */
const CLOSEST_PREVIEW_LINES = 10

/** Build marker, appended to both tool descriptions so a trace identifies the loaded build. */
export const BUILD = 'fs-tools/6'

/** Diagnostic trail for mutations; every attempt appends one line per phase. */
export const DEBUG_LOG = '/tmp/dsh-fs-tools-debug.log'

/** Parse cache for workspace verification: cwd -> (path -> { signature, problem }). */
const verifyCache = new Map()

/** Append one diagnostic line, never failing the tool call. */
function trace(line) {
  try { appendFileSync(DEBUG_LOG, `${new Date().toISOString()} ${BUILD} ${line}\n`) } catch {}
}

/** Text file extensions the syntax gate understands. */
const CHECKED_EXTENSIONS = new Map([
  ['.js', 'js'], ['.mjs', 'js'], ['.cjs', 'js'],
  ['.py', 'py'], ['.json', 'json'],
])

/** Split content into lines, remembering the dominant end-of-line sequence. */
function splitContent(source) {
  return {
    lines: source.split(/\r?\n/),
    eol: source.includes('\r\n') ? '\r\n' : '\n',
  }
}

/** Indentation of one line. */
function lineIndent(line) {
  return /^[ \t]*/.exec(line)?.[0] ?? ''
}

/** Smallest indentation among non-blank lines. */
function minIndent(lines) {
  let best
  for (const line of lines) {
    if (line.trim().length === 0) continue
    const indent = lineIndent(line)
    if (best === undefined || indent.length < best.length) best = indent
  }
  return best ?? ''
}

/** Tokens of one line, for a cheap similarity score. */
function tokens(text) {
  return new Set(text.toLowerCase().match(/[a-z0-9_]+/g) ?? [])
}

/** Jaccard similarity of two lines. */
function similarity(a, b) {
  const left = tokens(a)
  const right = tokens(b)
  if (left.size === 0 || right.size === 0) return 0
  let shared = 0
  for (const token of left) if (right.has(token)) shared += 1
  return shared / (left.size + right.size - shared)
}

/** All line-sequence matches that ignore per-line whitespace and blank lines. */
function normalizedHits(source, needle) {
  const pattern = needle.split('\n').map(line => line.trim()).filter(line => line.length > 0)
  if (pattern.length === 0) return []
  const { lines } = splitContent(source)
  const hits = []
  for (let start = 0; start < lines.length; start += 1) {
    if (lines[start].trim() !== pattern[0]) continue
    let patternIndex = 1
    let lineIndex = start + 1
    while (patternIndex < pattern.length && lineIndex < lines.length) {
      const candidate = lines[lineIndex].trim()
      if (candidate === '') { lineIndex += 1; continue }
      if (candidate === pattern[patternIndex]) { patternIndex += 1; lineIndex += 1; continue }
      break
    }
    if (patternIndex === pattern.length) hits.push({ startLine: start, endLine: lineIndex })
  }
  return hits
}

/** Count non-overlapping occurrences of one literal. */
export function countOccurrences(source, needle) {
  let count = 0
  let index = source.indexOf(needle)
  while (index >= 0) {
    count += 1
    index = source.indexOf(needle, index + needle.length)
  }
  return count
}

/**
 * Locate `needle` in `source`, tolerating whitespace and invented blank lines.
 *
 * @param source - current file content.
 * @param needle - the model's `old_string`.
 * @returns an exact byte span, a normalized line span, ambiguity, or a miss.
 */
export function matchBlock(source, needle) {
  const count = countOccurrences(source, needle)
  if (count > 1) {
    return {
      kind: 'ambiguous',
      detail: `the exact text appears ${count} times; include surrounding lines to disambiguate`,
      exactCount: count,
    }
  }
  if (count === 1) {
    const start = source.indexOf(needle)
    return { kind: 'exact', start, end: start + needle.length }
  }
  const hits = normalizedHits(source, needle)
  if (hits.length === 1) return { kind: 'normalized', ...hits[0] }
  if (hits.length > 1) {
    return {
      kind: 'ambiguous',
      detail: `the text matches at lines ${hits.map(hit => hit.startLine + 1).join(', ')} once whitespace is ignored; include surrounding lines to disambiguate`,
      lineHits: hits,
    }
  }
  return { kind: 'none', detail: 'no line sequence matches, even ignoring whitespace' }
}

/**
 * Replace every occurrence, exact first and whitespace-tolerant otherwise.
 *
 * @param source - current file content.
 * @param needle - current text.
 * @param replacement - replacement text.
 * @returns the next content and how many blocks were replaced.
 */
export function replaceAllMatches(source, needle, replacement) {
  const exact = countOccurrences(source, needle)
  if (exact > 0) return { content: source.split(needle).join(replacement), count: exact, mode: 'exact' }
  const hits = normalizedHits(source, needle)
  if (hits.length === 0) return { content: source, count: 0, mode: 'none' }
  const { lines: initialLines, eol } = splitContent(source)
  let lines = initialLines
  // Bottom-up keeps earlier line indices valid.
  for (const hit of [...hits].reverse()) {
    const blockIndent = lineIndent(lines[hit.startLine])
    const newLines = replacement.split('\n')
    const newIndent = minIndent(newLines)
    const shifted = newLines.map((line) => {
      if (line.trim().length === 0) return ''
      if (blockIndent.length >= newIndent.length) return blockIndent + line.slice(newIndent.length)
      const strip = Math.min(newIndent.length - blockIndent.length, lineIndent(line).length)
      return line.slice(strip)
    })
    lines = [...lines.slice(0, hit.startLine), ...shifted, ...lines.slice(hit.endLine)]
  }
  return { content: lines.join(eol), count: hits.length, mode: 'normalized' }
}

/**
 * Replace one match, re-indenting a normalized replacement to its block.
 *
 * @param source - current file content.
 * @param needle - current text.
 * @param replacement - replacement text.
 * @param match - result of {@link matchBlock}.
 * @returns the next content.
 */
export function replaceMatch(source, needle, replacement, match) {
  if (match.kind === 'exact') return source.slice(0, match.start) + replacement + source.slice(match.end)
  const { lines, eol } = splitContent(source)
  const blockIndent = lineIndent(lines[match.startLine])
  const newLines = replacement.split('\n')
  const newIndent = minIndent(newLines)
  const shifted = newLines.map((line) => {
    if (line.trim().length === 0) return ''
    if (blockIndent.length >= newIndent.length) return blockIndent + line.slice(newIndent.length)
    const strip = Math.min(newIndent.length - blockIndent.length, lineIndent(line).length)
    return line.slice(strip)
  })
  return [...lines.slice(0, match.startLine), ...shifted, ...lines.slice(match.endLine)].join(eol)
}

/**
 * Find the block a failed match probably meant.
 *
 * @param source - current file content.
 * @param needle - the model's `old_string`.
 * @returns the best line, its score, and a numbered preview.
 */
export function closestBlock(source, needle) {
  const first = needle.split('\n').map(line => line.trim()).find(line => line.length > 0) ?? ''
  const lines = source.split('\n')
  let best = { line: 0, score: -1 }
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index].trim().length === 0) continue
    const score = similarity(first, lines[index])
    if (score > best.score) best = { line: index, score }
  }
  const preview = lines.slice(best.line, best.line + CLOSEST_PREVIEW_LINES)
    .map((line, offset) => `${best.line + offset + 1}\t${line}`)
    .join('\n')
  return { ...best, preview }
}

/** Module kind for a `.js` file, from the nearest package.json. */
function moduleKind(filePath) {
  let directory = dirname(filePath)
  for (let depth = 0; depth < 8; depth += 1) {
    try {
      const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'))
      return manifest?.type === 'module' ? 'module' : 'commonjs'
    } catch {
      const parent = dirname(directory)
      if (parent === directory) break
      directory = parent
    }
  }
  return 'commonjs'
}

/**
 * Return the parser's first error for `content`, or undefined when it parses.
 *
 * A missing checker (no python3, unsupported extension) reports no error: the
 * gate must never block an edit because the host lacks a parser.
 *
 * @param filePath - path whose extension selects the parser.
 * @param content - candidate file content.
 * @returns a short diagnostic, or undefined when the content parses.
 */
export function syntaxError(filePath, content) {
  const kind = CHECKED_EXTENSIONS.get(extname(filePath).toLowerCase())
  if (kind === undefined) return undefined
  if (kind === 'json') {
    try { JSON.parse(content) } catch (error) { return `JSON: ${error instanceof Error ? error.message : String(error)}` }
    return undefined
  }
  let directory
  try {
    directory = mkdtempSync(join(tmpdir(), 'dsh-local-fs-'))
    if (kind === 'py') {
      const file = join(directory, 'candidate.py')
      writeFileSync(file, content)
      try {
        execFileSync('python3', ['-c', 'import ast, sys; ast.parse(open(sys.argv[1], encoding="utf-8").read())', file], {
          stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000, encoding: 'utf8',
        })
        return undefined
      } catch (error) {
        const text = `${error?.stderr ?? ''}${error?.message ?? ''}`
        return text.trim().length > 0 ? `Python: ${text.trim().slice(0, SYNTAX_EXCERPT_CHARS)}` : 'Python: parse failed'
      }
    }
    const extension = extname(filePath).toLowerCase()
    const preferred = extension === '.mjs' || (extension === '.js' && moduleKind(filePath) === 'module')
    // Extension selects the parse goal, and a `.js` without a package.json may be
    // either kind: try the likely one, then the other, and report the first error.
    const check = (esm) => {
      const file = join(directory, esm ? 'candidate.mjs' : 'candidate.cjs')
      writeFileSync(file, content)
      try {
        execFileSync(process.execPath, ['--check', file], {
          stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000, encoding: 'utf8',
          env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_NO_WARNINGS: '1' },
        })
        return undefined
      } catch (error) {
        const text = `${error?.stderr ?? ''}`
          .split('\n')
          .filter(line => !line.includes('ELECTRON_RUN_AS_NODE') && !/^\(node:\d+\)/.test(line) && !line.includes('--trace-warnings'))
          .join('\n')
        return text.trim().length > 0 ? text.trim().slice(0, SYNTAX_EXCERPT_CHARS) : 'parse failed'
      }
    }
    const primary = check(preferred)
    if (primary === undefined) return undefined
    const fallback = check(!preferred)
    return fallback === undefined ? undefined : `JavaScript: ${primary}`
  } catch {
    return undefined
  } finally {
    if (directory !== undefined) {
      try { rmSync(directory, { recursive: true, force: true }) } catch {}
    }
  }
}

/** Resolution options for one call, in the session's current directory. */
async function resolveOptions(ctx, exec) {
  const cwd = exec.agent === undefined ? undefined : await ctx.workingDirectory.ensure(exec.agent, exec.signal)
  return { ...cwd === undefined ? {} : { cwd }, signal: exec.signal }
}

/**
 * Resolve the per-call sandbox policy, when the mounted filesystem confines.
 *
 * The provider's own default is the deployment policy (the app's launch cwd);
 * the session policy carries this Session's workspace root. Passing undefined
 * here makes every write outside the deployment cwd fail as denied, which is
 * exactly the bug this resolves.
 *
 * @param ctx - plugin context holding the optional policy service.
 * @param exec - tool execution carrying the calling agent.
 * @returns the policy to stamp onto the mutation, or undefined.
 */
function resolveSandboxPolicy(ctx, exec) {
  if (ctx.fs.sandboxMode === undefined) return undefined
  const service = ctx.get('sandboxPolicy')
  if (service === undefined) return undefined
  try {
    return service.resolve(exec.agent === undefined ? {} : { session: exec.agent.session })
  } catch {
    return undefined
  }
}

/** Model-facing remedy for an unread, stale, missing or denied target. */
function remedy(error, displayPath, mode, root, origin) {
  const code = error?.code
  const call = origin === undefined ? displayPath : origin
  if (code === 'FS_NOT_OBSERVED') {
    return `cannot modify "${displayPath}": this session has not read the file, so replacing it is blocked.\n`
      + `Do this now, before any other attempt: read({ file_path: "${call}" }) — then retry this call with the same arguments.\n`
      + 'Only the read tool records that observation; `touch`, `cat`, or any other bash command does not satisfy it. '
      + 'A brand-new path needs no read.'
  }
  if (code === 'FS_STALE_VERSION') {
    return `cannot modify "${displayPath}": the file changed since this session read it.\n`
      + `Do this now: read({ file_path: "${call}" }) to get the current content, then retry.`
  }
  if (code === 'FS_NOT_FOUND') return `cannot modify "${displayPath}": not found`
  if (code === 'FS_SANDBOX_DENIED') {
    return `[sandbox: file access denied under ${mode ?? 'workspace-write'} mode]\n`
      + `"${displayPath}" is outside this session's workspace. Ask the user to switch the permission preset to danger-full-access, then retry; this tool does not self-escalate.\n`
      + `(policy: ${mode ?? 'unresolved'}, root: ${root ?? 'unknown'}, build: ${BUILD})`
  }
  return error instanceof Error ? error.message : String(error)
}

/** Gate one transition: refuse only when the file parsed before and would not after. */
function guardSyntax(displayPath, before, after) {
  const html = /\.html?$/i.test(displayPath)
  const check = (text) => {
    const fileProblem = syntaxError(displayPath, text)
    if (fileProblem !== undefined) return fileProblem
    if (!html) return undefined
    return inlineScripts(text)
      .map((script, index) => {
        const problem = syntaxError(`${displayPath}.mjs`, script)
        return problem === undefined ? undefined : `inline script ${index + 1}: ${problem}`
      })
      .find(problem => problem !== undefined)
  }
  const beforeError = before === undefined ? undefined : check(before)
  if (beforeError !== undefined) return undefined
  return check(after)
}

/** Inline (non-`src`) script bodies of an HTML document. */
export function inlineScripts(html) {
  const blocks = []
  const pattern = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi
  let match
  while ((match = pattern.exec(html)) !== null) {
    if (/\bsrc\s*=/.test(match[1] ?? '')) continue
    const body = match[2] ?? ''
    if (body.trim().length > 0) blocks.push(body)
  }
  return blocks
}

/**
 * Static wiring check of a small workspace after one mutation.
 *
 * Deliberately static: it parses sibling sources and inline scripts and compares
 * `import` requests with the target file's exports. It never executes project
 * code, so a model-written file cannot turn verification into a sandbox escape.
 *
 * @param cwd - the session working directory, or undefined to skip.
 * @param limit - maximum sibling files to parse.
 * @returns one line per check, `OK …` or `FAIL …`.
 */
export function verifyWorkspace(cwd, limit = 25) {
  if (cwd === undefined) return []
  // path -> { signature, problem }; a file that did not change is not re-parsed.
  const parsed = verifyCache.get(cwd) ?? new Map()
  verifyCache.set(cwd, parsed)
  const problemFor = (full, text) => {
    let signature
    try { const stat = statSync(full); signature = `${stat.mtimeMs}:${stat.size}` } catch { signature = undefined }
    const cached = parsed.get(full)
    if (signature !== undefined && cached !== undefined && cached.signature === signature) return cached.problem
    const problem = syntaxError(full, text)
    if (signature !== undefined) parsed.set(full, { signature, problem })
    return problem
  }
  const lines = []
  let entries = []
  try {
    entries = readdirSync(cwd, { withFileTypes: true })
      .filter(entry => entry.isFile() && /\.(js|mjs|cjs|py|html?)$/i.test(entry.name))
      .slice(0, limit)
      .map(entry => entry.name)
  } catch {
    return []
  }
  for (const name of entries) {
    const full = join(cwd, name)
    let text
    try { text = readFileSync(full, 'utf8') } catch { continue }
    if (/\.html?$/i.test(name)) {
      const scripts = inlineScripts(text)
      if (scripts.length === 0) continue
      const problem = scripts.map((script, index) => syntaxError(name, script)).find(error => error !== undefined)
      lines.push(problem === undefined ? `OK ${name}: ${scripts.length} inline script(s) parse` : `FAIL ${name}: inline script does not parse — ${problem}`)
      for (const script of scripts) {
        for (const match of script.matchAll(/from\s+['"](\.\/[^'"]+)['"]/g)) {
          const target = join(cwd, match[1].replace(/^\.\//, ''))
          try { readFileSync(target) } catch { lines.push(`FAIL ${name}: imports missing file ${match[1]}`) }
          try {
            const source = readFileSync(target, 'utf8')
            const imported = [...script.matchAll(/import\s*\{([^}]+)\}\s*from\s*['"]\.\/[^'"]+['"]/g)]
              .flatMap(group => group[1].split(',').map(part => part.trim().split(/\s+as\s+/)[0].trim()))
              .filter(Boolean)
            const missing = imported.filter(symbol => !new RegExp(`export\\s+(?:const|let|var|function|class)\\s+${symbol}\\b|export\\s*\\{[^}]*\\b${symbol}\\b`).test(source))
            if (missing.length > 0) lines.push(`FAIL ${name}: ${match[1]} does not export ${missing.join(', ')}`)
          } catch {}
        }
      }
      continue
    }
    const problem = problemFor(full, text)
    lines.push(problem === undefined ? `OK ${name}: parses` : `FAIL ${name}: does not parse — ${problem}`)
  }
  return lines
}

/**
 * Model-facing verification block: successful checks are silent.
 *
 * A mutation that leaves the workspace consistent costs no result tokens; only
 * failures ride along, capped so one broken file cannot flood the turn. The
 * `verify` value itself keeps the full per-check report for tests and diagnostics.
 */
function verificationText(verify) {
  if (!Array.isArray(verify) || verify.length === 0) return ''
  const failures = verify.filter(line => typeof line === 'string' && line.startsWith('FAIL'))
  if (failures.length === 0) return ''
  const shown = failures.slice(0, 5)
  const extra = failures.length > shown.length ? `\n[verify] … ${failures.length - shown.length} more failed checks` : ''
  return `\n\n[verify] ${shown.join('\n[verify] ')}${extra}`
    + '\n\nVerification found problems above: fix them before finishing.'
}

/** Register both tools; each registration is scoped to this plugin's fiber. */
export function apply(ctx) {
  ctx.tools.register({
    name: 'edit',
    description: `Edit an existing text file by replacing \`old_string\` with \`new_string\`. Matching ignores whitespace and blank-line differences, and an edit that would break the file's syntax is rejected with the parser error. [${BUILD}]`,
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['file_path', 'old_string', 'new_string'],
      properties: {
        file_path: { type: 'string', description: 'Path to edit.' },
        old_string: { type: 'string', description: 'Text to replace; surrounding lines make it unique.' },
        new_string: { type: 'string', description: 'Replacement text.' },
        replace_all: { type: 'boolean', description: 'Replace every occurrence. Defaults to false; otherwise the match must be unique.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        required: ['path', 'before', 'after'],
        properties: {
          path: { type: 'string' },
          before: { type: 'string' },
          after: { type: 'string' },
          match: { type: 'string' },
          changed: { type: 'boolean' },
          verify: { type: 'array', items: { type: 'string' } },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: (value.changed === false
          ? `No change: \`old_string\` and \`new_string\` are identical, so ${value.path} already contains that text.\n`
            + `If you meant to replace the whole file, call write({ file_path: "${value.path}", content: ... }). `
            + 'edit only changes text that is currently there and differs from the replacement.'
          : `The file ${value.path} has been updated${value.match === 'normalized' || value.match === 'all-normalized' ? ' (matched ignoring whitespace and blank lines)' : ''}.`)
          + verificationText(value.verify),
      }],
    },
    async execute(args, exec) {
      const filePath = args?.file_path
      const oldString = args?.old_string
      const newString = args?.new_string ?? ''
      if (typeof filePath !== 'string' || filePath.trim().length === 0) throw new Error('edit: file_path must be a non-empty string')
      if (typeof oldString !== 'string' || oldString.length === 0) throw new Error('edit: old_string must be a non-empty string')
      const resolveWith = await resolveOptions(ctx, exec)
      const policy = resolveSandboxPolicy(ctx, exec)
      if (oldString === newString) {
        const target = await ctx.fs.resolve(filePath, resolveWith)
        return { path: ctx.fs.processPath(target), before: '', after: '', changed: false, match: 'identical', verify: verifyWorkspace(resolveWith.cwd) }
      }
      const target = await ctx.fs.resolve(filePath, resolveWith)
      const displayPath = ctx.fs.processPath(target)
      const info = await ctx.fs.stat(target, exec.signal)
      if (info === undefined) throw new Error(`edit: "${displayPath}" does not exist; use write to create it`)
      if (info.type !== 'file') throw new Error(`edit: "${displayPath}" is a ${info.type}, not a regular file`)
      const before = await ctx.fs.readText(target, exec.signal)

      const match = matchBlock(before, oldString)
      let after
      let matchKind
      if (args?.replace_all === true) {
        const result = replaceAllMatches(before, oldString, newString)
        if (result.count === 0) {
          const closest = closestBlock(before, oldString)
          throw new Error(`edit: old_string was not found in "${displayPath}". ${match.detail}.\n\nClosest block starts at line ${closest.line + 1}:\n${closest.preview}\n\nCall read({ file_path: "${filePath}", offset: ${closest.line + 1}, limit: ${CLOSEST_PREVIEW_LINES} }) and retry with the exact text.`)
        }
        after = result.content
        matchKind = result.mode === 'exact' ? 'all' : 'all-normalized'
      } else {
        if (match.kind === 'none') {
          const closest = closestBlock(before, oldString)
          const hint = closest.score > 0
            ? `Closest block starts at line ${closest.line + 1}:\n${closest.preview}\n\nCall read({ file_path: "${filePath}", offset: ${closest.line + 1}, limit: ${CLOSEST_PREVIEW_LINES} }) and retry with the exact text, or use write to replace the whole file.`
            : 'No line resembles old_string. Re-read the file before retrying.'
          throw new Error(`edit: old_string was not found in "${displayPath}". ${match.detail}.\n\n${hint}`)
        }
        if (match.kind === 'ambiguous') throw new Error(`edit: old_string is not unique in "${displayPath}". ${match.detail}.`)
        after = replaceMatch(before, oldString, newString, match)
        matchKind = match.kind
      }
      if (after === before) throw new Error(`edit: replacing old_string with new_string produced no change in "${displayPath}".`)

      const syntaxProblem = guardSyntax(displayPath, before, after)
      if (syntaxProblem !== undefined) {
        throw new Error(`edit rejected: it would break the file's syntax in "${displayPath}" and nothing was written.\n\n${syntaxProblem}\n\nFix new_string so the file still parses.`)
      }

      let intent
      try {
        intent = await ctx.waterfall('fs/edit-intent', target, exec, () => undefined)
      } catch (error) {
        throw new Error(remedy(error, displayPath, undefined, undefined, filePath))
      }
      let outcome
      try {
        outcome = await ctx.fs.writeText(target, after, intent === undefined ? undefined : { kind: 'replaceIfVersion', version: intent.version }, exec.signal, policy)
      } catch (error) {
        throw new Error(remedy(error, displayPath, policy?.mode, policy?.workspaceRoot, filePath))
      }
      ctx.emit('fs/observed', target, { kind: 'present', version: outcome.version }, exec)
      return { path: displayPath, before, after, match: matchKind, changed: true, verify: verifyWorkspace(resolveWith.cwd) }
    },
  })

  ctx.tools.register({
    name: 'write',
    description: `Create a file or replace it completely. A replacement that would break the file's syntax is rejected with the parser error; read a file before overwriting it. [${BUILD}]`,
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['file_path', 'content'],
      properties: {
        file_path: { type: 'string', description: 'Path to write.' },
        content: { type: 'string', description: 'Complete new content of the file.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        required: ['path', 'before', 'after'],
        properties: {
          path: { type: 'string' },
          before: { type: 'string' },
          after: { type: 'string' },
          verify: { type: 'array', items: { type: 'string' } },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `Updated file ${value.path}.${verificationText(value.verify)}` }],
    },
    async execute(args, exec) {
      const filePath = args?.file_path
      const content = args?.content
      if (typeof filePath !== 'string' || filePath.trim().length === 0) throw new Error('write: file_path must be a non-empty string')
      if (typeof content !== 'string') throw new Error('write: content must be a string')
      const resolveWith = await resolveOptions(ctx, exec)
      const policy = resolveSandboxPolicy(ctx, exec)
      trace(`write enter path=${filePath} cwd=${resolveWith.cwd ?? '-'} policy=${policy === undefined ? 'unresolved' : `${policy.mode}@${policy.workspaceRoot}`} agent=${exec.agent === undefined ? 'none' : 'yes'}`)
      const target = await ctx.fs.resolve(filePath, resolveWith)
      const displayPath = ctx.fs.processPath(target)
      const info = await ctx.fs.stat(target, exec.signal)
      const before = info?.type === 'file' ? await ctx.fs.readText(target, exec.signal) : undefined
      trace(`write target=${displayPath} exists=${info === undefined ? 'no' : info.type}`)
      const syntaxProblem = guardSyntax(displayPath, before, content)
      if (syntaxProblem !== undefined) {
        throw new Error(`write rejected: it would break the file's syntax in "${displayPath}" and nothing was written.\n\n${syntaxProblem}\n\nFix the content so the file still parses, or use edit for a smaller change.`)
      }
      let intent
      try {
        intent = await ctx.waterfall('fs/write-intent', target, exec, () => undefined)
        trace(`write intent=${JSON.stringify(intent)}`)
        if (info !== undefined && intent?.kind === 'createIfAbsent') {
          // The file exists but this session never read it: say exactly what to do
          // instead of forwarding the provider's terse conflict.
          throw Object.assign(new Error('unobserved existing target'), { code: 'FS_NOT_OBSERVED' })
        }
      } catch (error) {
        trace(`write intent threw code=${error?.code ?? '?'} name=${error?.name ?? '?'} msg=${String(error?.message).slice(0, 120)}`)
        throw new Error(remedy(error, displayPath, policy?.mode, policy?.workspaceRoot, filePath))
      }
      let outcome
      try {
        outcome = await ctx.fs.writeText(target, content, intent, exec.signal, policy)
      } catch (error) {
        trace(`write writeText threw code=${error?.code ?? '?'} name=${error?.name ?? '?'} msg=${String(error?.message).slice(0, 160)}`)
        throw new Error(remedy(error, displayPath, policy?.mode, policy?.workspaceRoot, filePath))
      }
      trace(`write ok version=${String(outcome.version).slice(0, 12)}`)
      ctx.emit('fs/observed', target, { kind: 'present', version: outcome.version }, exec)
      return { path: displayPath, before: before ?? '', after: content, verify: verifyWorkspace(resolveWith.cwd) }
    },
  })
}
