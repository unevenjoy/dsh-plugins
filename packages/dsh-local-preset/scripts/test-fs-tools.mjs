/**
 * Offline tests for the SLM-tuned `edit`/`write` tools.
 *
 * They run without Cordis: `apply()` receives a stub context whose `fs` is
 * backed by a real temporary directory, so the matching, syntax gate, no-op
 * answer, guard dispatch, and diagnostics are all exercised as the model would
 * hit them. Run with `node --test` or directly:
 *   ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" scripts/test-fs-tools.mjs
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tools = await import('../lib/fs-tools.js')

const root = mkdtempSync(join(tmpdir(), 'dsh-fs-tools-test-'))
// Each scenario gets its own directory so workspace verification never sees a
// fixture another scenario deliberately left broken.
let activeDir = root
let failures = 0
let passes = 0

/** Assert one scenario. */
async function check(label, fn) {
  try {
    await fn()
    passes += 1
    console.log(`ok   ${label}`)
  } catch (error) {
    failures += 1
    console.log(`FAIL ${label}\n     ${error instanceof Error ? error.message.split('\n').join('\n     ') : error}`)
  }
}

/** A target is a path plus its display form. */
function targetFor(path) {
  return { path, display: path }
}

/** Content hash stands in for the opaque provider version. */
function versionOf(content) {
  return createHash('sha1').update(content).digest('hex')
}

/** Stub context with a real filesystem behind it. */
function makeContext() {
  const registered = []
  const observed = []
  const ctx = {
    tools: { register: definition => registered.push(definition) },
    get: name => name === 'sandboxPolicy'
      ? { resolve: () => ({ mode: 'workspace-write', workspaceRoot: activeDir, writableRoots: [activeDir] }) }
      : undefined,
    fs: {
      sandboxMode: 'workspace-write',
      lastPolicy: undefined,
      denyNext: undefined,
      resolve: async (path, options) => targetFor(join(options?.cwd ?? root, path)),
      processPath: target => target.display,
      stat: async target => {
        try {
          const content = readFileSync(target.path)
          return { version: versionOf(content), type: 'file', size: content.length }
        } catch {
          return undefined
        }
      },
      readText: async target => readFileSync(target.path, 'utf8'),
      writeText: async (target, content, expected, _signal, policy) => {
        ctx.fs.lastPolicy = policy
        if (ctx.fs.denyNext !== undefined) {
          const error = Object.assign(new Error('denied'), ctx.fs.denyNext)
          ctx.fs.denyNext = undefined
          throw error
        }
        if (expected?.kind === 'replaceIfVersion') {
          const current = readFileSync(target.path)
          if (versionOf(current) !== expected.version) throw Object.assign(new Error('stale'), { code: 'FS_STALE_VERSION' })
        }
        if (expected?.kind === 'createIfAbsent') {
          try { readFileSync(target.path); throw Object.assign(new Error('exists'), { code: 'FS_EXISTS' }) } catch (error) { if (error.code !== 'ENOENT') throw error }
        }
        writeFileSync(target.path, content)
        return { version: versionOf(content) }
      },
    },
    workingDirectory: { ensure: async () => activeDir },
    waterfall: async (event) => {
      if (ctx.waterfallError !== undefined) throw ctx.waterfallError
      return undefined
    },
    emit: (event, target, observation) => observed.push({ event, target, observation }),
  }
  ctx.applyAndGet = async () => {
    tools.apply(ctx)
    return { registered, observed, ctx }
  }
  ctx.waterfallError = undefined
  return ctx
}

/** Build the two tool executors over one stub context. */
async function makeTools() {
  activeDir = mkdtempSync(join(root, 'case-'))
  const ctx = makeContext()
  const { registered, observed } = await ctx.applyAndGet()
  const byName = Object.fromEntries(registered.map(definition => [definition.name, definition]))
  const exec = { agent: { id: 'test-agent' }, signal: undefined }
  return { ctx, observed, edit: byName.edit, write: byName.write, exec }
}

/** Path helper inside the sandbox root. */
function fixture(name, content) {
  const path = join(activeDir, name)
  writeFileSync(path, content)
  return path
}

const exec = { agent: { id: 'test-agent' }, signal: undefined }

const SOURCE = `<!DOCTYPE html>
<html>
<body>
    <script>
        // game loop
        function updatePlayer() {
            player.velY += gravity;
            player.x += player.velX;
        }
    </script>
</body>
</html>
`

await check('exact unique match edits the file', async () => {
  const { edit, exec } = await makeTools()
  const path = fixture('exact.html', SOURCE)
  await edit.execute({ file_path: 'exact.html', old_string: 'player.velY += gravity;', new_string: 'player.velY += gravity * 2;' }, exec)
  assert.match(readFileSync(path, 'utf8'), /gravity \* 2/)
})

await check('whitespace-mangled old_string still matches', async () => {
  const { edit, exec } = await makeTools()
  const path = fixture('fuzzy.html', SOURCE)
  // The model re-indents everything and invents a blank line.
  const mangled = 'function updatePlayer() {\n\n  player.velY += gravity;\n      player.x += player.velX;\n}'
  const value = await edit.execute({ file_path: 'fuzzy.html', old_string: mangled, new_string: 'function updatePlayer() {\n  player.velY += gravity;\n  player.x += 0;\n}' }, exec)
  assert.equal(value.match, 'normalized')
  const text = readFileSync(path, 'utf8')
  assert.match(text, /player\.x \+= 0/)
  assert.match(text, /\n        function updatePlayer\(\) \{/, 'function keeps its 8-space block indentation')
  assert.match(text, /\n          player\.velY/, 'body follows the replacement\'s relative indentation')
})

await check('ambiguous match names the lines', async () => {
  const { edit, exec } = await makeTools()
  fixture('ambiguous.html', '<div>same marker</div>\n<div>same marker</div>\n')
  await assert.rejects(
    () => edit.execute({ file_path: 'ambiguous.html', old_string: '<div>same marker</div>', new_string: '<div>one</div>' }, exec),
    /not unique.*appears 2 times/s,
  )
})

await check('ambiguous whitespace-tolerant match is reported with lines', async () => {
  const { edit, exec } = await makeTools()
  fixture('ambiguous2.html', '  <div>same marker</div>\n\n      <div>same marker</div>\n')
  await assert.rejects(
    () => edit.execute({ file_path: 'ambiguous2.html', old_string: '\n    <div>same marker</div>', new_string: '<div>one</div>' }, exec),
    /not unique.*lines 1, 3/s,
  )
})

await check('miss returns the closest block with line numbers', async () => {
  const { edit, exec } = await makeTools()
  fixture('miss.html', SOURCE)
  await assert.rejects(
    () => edit.execute({ file_path: 'miss.html', old_string: 'playr.velY += gravity;', new_string: 'x' }, exec),
    /Closest block starts at line \d+[\s\S]*read\(\{ file_path: "miss\.html"/,
  )
})

await check('syntax-breaking edit is refused and leaves the file untouched', async () => {
  const { edit, exec } = await makeTools()
  const path = fixture('broken.js', 'export function ok() {\n  return 1\n}\n')
  await assert.rejects(
    () => edit.execute({ file_path: 'broken.js', old_string: '  return 1', new_string: '  return (1' }, exec),
    /would break the file's syntax.*nothing was written/s,
  )
  assert.match(readFileSync(path, 'utf8'), /return 1/)
})

await check('an already-broken file is not blocked', async () => {
  const { edit, exec } = await makeTools()
  fixture('prebroken.js', 'export function ok( {\n  return 1\n}\n')
  await edit.execute({ file_path: 'prebroken.js', old_string: 'return 1', new_string: 'return 2' }, exec)
})

await check('normalized edit preserves CRLF and tabs', async () => {
  const { edit, exec } = await makeTools()
  const crlf = 'function a() {\r\n\tif (x) {\r\n\t\treturn 1;\r\n\t}\r\n}\r\n'
  const path = fixture('crlf.js', crlf)
  // The model re-indents with spaces and LF, as it usually does.
  await edit.execute({ file_path: 'crlf.js', old_string: 'function a() {\n    if (x) {\n        return 1;\n    }\n}', new_string: 'function a() {\n    if (x) {\n        return 2;\n    }\n}' }, exec)
  const after = readFileSync(path, 'utf8')
  assert.equal(after, 'function a() {\r\n    if (x) {\r\n        return 2;\r\n    }\r\n}\r\n', 'replaces the block with its own indentation')
  assert.equal(after.includes('\n\n'), false)
  assert.equal(/(^|[^\r])\n/.test(after), false, 'every line ends with CRLF')
})

await check('identical strings answer "already applied" without an error', async () => {
  const { edit, exec } = await makeTools()
  fixture('noop.html', SOURCE)
  const value = await edit.execute({ file_path: 'noop.html', old_string: 'player.velY += gravity;', new_string: 'player.velY += gravity;' }, exec)
  assert.equal(value.changed, false)
})

await check('replace_all replaces every occurrence', async () => {
  const { edit, exec } = await makeTools()
  const path = fixture('all.js', 'const a = 1\nconst b = 1\n')
  await edit.execute({ file_path: 'all.js', old_string: '= 1', new_string: '= 2', replace_all: true }, exec)
  assert.equal(readFileSync(path, 'utf8'), 'const a = 2\nconst b = 2\n')
})

await check('write rejects a syntactically broken new file', async () => {
  const { write, exec } = await makeTools()
  await assert.rejects(
    () => write.execute({ file_path: 'new.js', content: 'export function (' }, exec),
    /would break the file's syntax/,
  )
})

await check('write creates a valid file and records the observation', async () => {
  const { write, observed, exec } = await makeTools()
  const value = await write.execute({ file_path: 'created.js', content: 'export const x = 1\n' }, exec)
  assert.equal(value.path, join(activeDir, 'created.js'))
  assert.equal(observed.length, 1)
  assert.equal(observed[0].event, 'fs/observed')
})

await check('HTML inline script is gated like a JS file', async () => {
  const { edit, exec } = await makeTools()
  const path = fixture('page.html', '<html><body>\n<script>\nconst ok = 1;\n</script>\n</body></html>\n')
  await assert.rejects(
    () => edit.execute({ file_path: 'page.html', old_string: 'const ok = 1;', new_string: 'const ok = (1;' }, exec),
    /would break the file's syntax/,
  )
  assert.match(readFileSync(path, 'utf8'), /const ok = 1;/)
})

await check('verification reports a missing export across files', async () => {
  const { write, exec } = await makeTools()
  await write.execute({ file_path: 'engine.js', content: 'export function start() { return 1 }\n' }, exec)
  const value = await write.execute({ file_path: 'index.html', content: '<script type="module">\nimport { start, levelTwo } from "./engine.js";\nstart();\n</script>\n' }, exec)
  assert.ok(value.verify.some(line => line.startsWith('FAIL index.html: ./engine.js does not export levelTwo')), JSON.stringify(value.verify))
})

await check('verification passes for a consistent module pair', async () => {
  const { write, exec } = await makeTools()
  await write.execute({ file_path: 'engine2.js', content: 'export function start() { return 1 }\n' }, exec)
  const value = await write.execute({ file_path: 'page2.html', content: '<script type="module">\nimport { start } from "./engine2.js";\nstart();\n</script>\n' }, exec)
  assert.ok(value.verify.some(line => line.startsWith('OK engine2.js')), JSON.stringify(value.verify))
  assert.ok(value.verify.every(line => !line.startsWith('FAIL')), JSON.stringify(value.verify))
})

await check('successful verification is silent, failures are not', async () => {
  const { write, exec } = await makeTools()
  const clean = await write.execute({ file_path: 'clean.js', content: 'export const a = 1\n' }, exec)
  assert.equal(write.output.render({}, clean)[0].text.includes('[verify]'), false, 'no verification text on success')
  const broken = await write.execute({ file_path: 'page.html', content: '<script type="module">\nimport { nope } from "./clean.js";\n</script>\n' }, exec)
  const text = write.output.render({}, broken)[0].text
  assert.match(text, /\[verify\] FAIL page\.html: \.\/clean\.js does not export nope/)
  assert.equal(/^\[verify\] OK/m.test(text), false, 'OK lines never reach the model')
})

await check('the session sandbox policy is stamped on a write', async () => {
  const { write, ctx, exec } = await makeTools()
  await write.execute({ file_path: 'policy.js', content: 'export const a = 1\n' }, exec)
  assert.equal(ctx.fs.lastPolicy?.mode, 'workspace-write')
  assert.equal(ctx.fs.lastPolicy?.workspaceRoot, activeDir)
})

await check('a sandbox denial becomes an actionable marker', async () => {
  const { write, ctx, exec } = await makeTools()
  ctx.fs.denyNext = { code: 'FS_SANDBOX_DENIED' }
  await assert.rejects(
    () => write.execute({ file_path: 'denied.js', content: 'export const a = 1\n' }, exec),
    /\[sandbox: file access denied under workspace-write mode\][\s\S]*danger-full-access/,
  )
})

await check('policy refusal becomes a readable remedy', async () => {
  activeDir = mkdtempSync(join(root, 'case-'))
  const ctx = makeContext()
  const { registered } = await ctx.applyAndGet()
  const edit = registered.find(definition => definition.name === 'edit')
  ctx.waterfallError = Object.assign(new Error('edit requires reading first'), { code: 'FS_NOT_OBSERVED' })
  fixture('unread.html', SOURCE)
  await assert.rejects(
    () => edit.execute({ file_path: 'unread.html', old_string: 'player.velY += gravity;', new_string: 'x = 1;' }, exec),
    /has not read the file[\s\S]*read\(\{ file_path: "unread\.html" \}\)[\s\S]*touch/,
  )
})

rmSync(root, { recursive: true, force: true })
console.log(`\n${passes} passed, ${failures} failed`)
process.exit(failures === 0 ? 0 : 1)
