#!/usr/bin/env node
/**
 * Compare agent sessions from their durable logs.
 *
 * The A/B question is "does the guarded tool pair change how the model works?",
 * so this script reports the numbers that answer it per session: steps, tool
 * calls by name, failed calls, full-file rewrites, peak context, compactions,
 * turn outcomes, and elapsed time. It reads the session logs directly — the same
 * `session.v4.jsonl.zstd` files the GUI replays — so it needs no running app.
 *
 * Usage:
 *   node scripts/ab-report.mjs --recent 4
 *   node scripts/ab-report.mjs --preset local-guard
 *   node scripts/ab-report.mjs 6576906a e9e8b34c
 *
 * Add `--verbose` for the distinct tool error texts.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

const HOME = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const SESSIONS = join(HOME, 'sessions')
const LOG_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/** Decode a session log: a sequence of independently compressed zstd frames. */
function readSessionLog(file) {
  const buffer = readFileSync(file)
  const offsets = []
  let cursor = 0
  while (true) {
    const at = buffer.indexOf(LOG_MAGIC, cursor)
    if (at < 0) break
    offsets.push(at)
    cursor = at + 1
  }
  const chunks = []
  for (let index = 0; index < offsets.length; index += 1) {
    const start = offsets[index]
    let end = index + 1 < offsets.length ? offsets[index + 1] : buffer.length
    for (let attempt = 0; attempt < 8; attempt += 1) {
      try {
        chunks.push(zstdDecompressSync(buffer.subarray(start, end)))
        break
      } catch {
        const next = offsets[index + 1 + attempt]
        end = next === undefined ? buffer.length : next
      }
    }
  }
  return Buffer.concat(chunks).toString('utf8')
    .split('\n')
    .filter(Boolean)
    .map(line => { try { return JSON.parse(line) } catch { return null } })
    .filter(Boolean)
}

/** Every session log under the harness home, newest first. */
function listSessionLogs() {
  const found = []
  let workspaces
  try { workspaces = readdirSync(SESSIONS) } catch { return found }
  for (const workspace of workspaces) {
    const workspaceDir = join(SESSIONS, workspace)
    let entries
    try { entries = readdirSync(workspaceDir) } catch { continue }
    for (const entry of entries) {
      const file = join(workspaceDir, entry, 'session.v4.jsonl.zstd')
      try {
        found.push({ file, mtime: statSync(file).mtimeMs, id: entry })
      } catch {}
    }
  }
  return found.sort((left, right) => right.mtime - left.mtime)
}

/** Aggregate one decoded session into the comparison row. */
function summarize(events) {
  const header = events.find(event => event.type === 'session') ?? {}
  const selected = events.filter(event => event.type === 'agent-preset/selected').at(-1)?.data?.agentPreset
  const selection = events.filter(event => event.type === 'model/selection').at(-1)?.data
  const context = events.find(event => event.type === 'request/context')?.data
  const turns = events.filter(event => event.type === 'turn/end')
  const steps = events.filter(event => event.type === 'step/start').length
  const calls = events.filter(event => event.type === 'tool/call')
  const results = events.filter(event => event.type === 'tool/result')
  const byName = {}
  for (const call of calls) byName[call.data.name] = (byName[call.data.name] ?? 0) + 1
  const failures = []
  for (const result of results) {
    if (result.data?.message?.isError !== true) continue
    const text = (result.data.message.content ?? []).map(block => block.text ?? '').join(' ').replace(/\s+/g, ' ').trim()
    failures.push({ name: result.data.message.source?.callId, text })
  }
  const failuresByTool = {}
  for (const call of calls) {
    const failed = results.some(result => result.data?.message?.toolCallId === call.data.callId && result.data?.message?.isError === true)
    if (failed) failuresByTool[call.data.name] = (failuresByTool[call.data.name] ?? 0) + 1
  }
  const rewrites = calls.filter(call => call.data.name === 'write')
  const edits = calls.filter(call => call.data.name === 'edit')
  const inputTokens = events
    .filter(event => event.type === 'assistant/message')
    .map(event => event.data?.usage?.inputTokens ?? 0)
    .filter(value => value > 0)
  const compactions = events.filter(event => event.type.startsWith('compaction/')).length
  const first = events[0]?.time ?? header.createdAt ?? 0
  const last = events.at(-1)?.time ?? first
  const errors = turns.filter(turn => turn.data.reason.kind === 'error')
    .map(turn => (turn.data.reason.error?.message ?? '').replace(/\s+/g, ' ').slice(0, 160))
  const unfinished = turns.length === 0 || events.some(event => event.type === 'turn/start')
    && events.filter(event => event.type === 'turn/end').length < events.filter(event => event.type === 'turn/start').length
  return {
    id: (header.id ?? '').replace(/^session-/, '').slice(0, 8),
    preset: selected ?? header.agentPreset ?? '?',
    model: `${selection?.provider ?? context?.provider ?? '?'}/${selection?.model ?? context?.model ?? '?'}`
      .replace(/^\?\/\?$/, '?').slice(0, 30),
    window: context?.contextWindow ?? '?',
    turns: turns.length,
    errors: errors.length,
    unfinished,
    steps,
    calls: calls.length,
    byName,
    failed: failures.length,
    failuresByTool,
    rewrites: rewrites.length,
    edits: edits.length,
    peakTokens: inputTokens.length === 0 ? 0 : Math.max(...inputTokens),
    finalTokens: inputTokens.at(-1) ?? 0,
    compactions,
    minutes: Math.max(1, Math.round((last - first) / 60000)),
    errorTexts: [...new Set(errors)],
    failureTexts: [...new Set(failures.map(failure => failure.text.slice(0, 180)))],
  }
}

/** Render a compact fixed-width table. */
function table(rows) {
  const columns = [
    ['session', row => row.id],
    ['preset', row => row.preset],
    ['model', row => row.model],
    ['window', row => String(row.window)],
    ['turns', row => `${row.turns}${row.errors > 0 ? `(${row.errors}err)` : ''}${row.unfinished ? '+' : ''}`],
    ['steps', row => String(row.steps)],
    ['calls', row => String(row.calls)],
    ['failed', row => `${row.failed}`],
    ['edits', row => String(row.edits)],
    ['writes', row => String(row.rewrites)],
    ['peakTok', row => String(row.peakTokens)],
    ['comp', row => String(row.compactions)],
    ['span', row => String(row.minutes)],
  ]
  const widths = columns.map(([title, pick]) => Math.max(title.length, ...rows.map(row => String(pick(row)).length)))
  const line = cells => cells.map((cell, index) => String(cell).padEnd(widths[index])).join('  ')
  const output = [line(columns.map(([title]) => title))]
  for (const row of rows) output.push(line(columns.map(([, pick]) => pick(row))))
  return output.join('\n')
}

const args = process.argv.slice(2)
const verbose = args.includes('--verbose')
const recentIndex = args.indexOf('--recent')
const presetIndex = args.indexOf('--preset')
const logs = listSessionLogs()

let selected
if (recentIndex >= 0) {
  selected = logs.slice(0, Number(args[recentIndex + 1] ?? 2))
} else if (presetIndex >= 0) {
  const wanted = args[presetIndex + 1]
  selected = logs.filter(({ file }) => {
    try {
      return summarize(readSessionLog(file)).preset === wanted
    } catch { return false }
  })
} else {
  const ids = args.filter(arg => !arg.startsWith('--'))
  selected = ids.length === 0 ? logs.slice(0, 4) : logs.filter(({ id }) => ids.some(needle => id.includes(needle)))
}

if (selected.length === 0) {
  console.error('no sessions matched')
  process.exit(1)
}

const rows = selected.map(({ file }) => summarize(readSessionLog(file)))
console.log(table(rows))
console.log('\ncolumns: turns/errors, steps, tool calls, failed results, edit calls, write calls (full rewrites),')
console.log('peak input tokens, compactions, span in minutes between first and last event (includes idle gaps)')
if (verbose) {
  for (const row of rows) {
    console.log(`\n${row.id} (${row.preset}, ${row.model})`)
    if (Object.keys(row.failuresByTool).length > 0) console.log('  failed by tool:', JSON.stringify(row.failuresByTool))
    for (const text of row.failureTexts) console.log(`  fail: ${text}`)
    for (const text of row.errorTexts) console.log(`  turn error: ${text}`)
  }
}
