#!/usr/bin/env node
/**
 * Build `index.json` (plugin market format 1) for this repository.
 *
 * Inputs:
 *   catalog.json                     display metadata, one entry per package
 *   packages/<dir>/package.json      name, version, and the `dsh.bundle` claim
 *   Git history                      the commit and time that last touched each package
 *
 * Every package directory must already be committed: the index pins installs to a
 * full 40-character commit, so an uncommitted change cannot be published.
 *
 * Usage:
 *   node scripts/build-index.mjs [--repo-url URL] [--out FILE] [--check]
 *
 * `--check` validates the existing index.json without reading Git or writing files.
 * The optional validator step uses @deepseek-ai/dsh-plugin-market-index from the
 * running DSH installation when it can be resolved; run this script with the
 * Desktop Electron runtime (ELECTRON_RUN_AS_NODE=1) to reach it inside app.asar.
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const option = (name, fallback) => {
  const at = argv.indexOf(`--${name}`)
  return at === -1 ? fallback : argv[at + 1]
}

const DEFAULT_REPO = 'https://github.com/unevenjoy/dsh-plugins'
const repoUrl = option('repo-url', DEFAULT_REPO).replace(/\/+$/, '').replace(/\.git$/, '')
const outFile = path.resolve(root, option('out', 'index.json'))
const checkOnly = argv.includes('--check')

const fail = (message) => {
  console.error(`build-index: ${message}`)
  process.exit(1)
}

const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim()

/** Resolve the format validator from the running DSH installation, if reachable. */
function resolveValidator() {
  const install = process.env.DSH_INSTALL_DIR
  if (!install) return null
  const require = createRequire(import.meta.url)
  // DSH_INSTALL_DIR is <install>/node_modules/@deepseek-ai/dsh
  for (const base of [path.resolve(install, '../..')]) {
    try {
      return require.resolve('@deepseek-ai/dsh-plugin-market-index', { paths: [base] })
    } catch {}
  }
  return null
}

async function validate(index) {
  const entry = resolveValidator()
  if (!entry) {
    console.warn(
      'build-index: проверка формата пропущена — валидатор не найден.\n' +
        '  Запустите через рантайм Desktop:\n' +
        '  ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" scripts/build-index.mjs ...',
    )
    return
  }
  const { parseMarketIndex } = await import(pathToFileURL(entry).href)
  try {
    parseMarketIndex(index, `${repoUrl}/index.json`)
    console.log('build-index: формат 1 подтверждён валидатором dsh-plugin-market-index')
  } catch (error) {
    fail(`индекс не прошёл проверку: ${error.message}${error.path ? ` (путь: ${error.path})` : ''}`)
  }
}

if (checkOnly) {
  if (!fs.existsSync(outFile)) fail(`${path.relative(root, outFile)} не существует`)
  const index = JSON.parse(fs.readFileSync(outFile, 'utf8'))
  await validate(index)
  console.log(`build-index: ${path.relative(root, outFile)} читается, ${index.plugins.length} плагинов`)
  process.exit(0)
}

const catalogPath = path.join(root, 'catalog.json')
if (!fs.existsSync(catalogPath)) fail('нет catalog.json')
const catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8'))
if (!catalog.title?.en) fail('catalog.json: title.en обязателен')

const plugins = []
const problems = []

for (const [name, meta] of Object.entries(catalog.plugins ?? {})) {
  const dir = meta.directory
  if (!dir) {
    problems.push(`${name}: не указан directory`)
    continue
  }
  const manifestPath = path.join(root, dir, 'package.json')
  if (!fs.existsSync(manifestPath)) {
    problems.push(`${name}: нет ${dir}/package.json`)
    continue
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  if (manifest.name !== name) {
    problems.push(`${name}: package.json называет «${manifest.name}» — имя в индексе и в пакете должно совпадать`)
    continue
  }
  if (!manifest.dsh?.bundle) {
    problems.push(`${name}: package.json без dsh.bundle — в индекс попадают только бандлы`)
    continue
  }
  let commit = ''
  try {
    commit = git('log', '-1', '--format=%H', '--', dir)
  } catch {}
  if (!/^[0-9a-f]{40}$/.test(commit)) {
    problems.push(`${name}: ${dir} ещё не в коммите — сначала git add и git commit`)
    continue
  }
  const publishTimestamp = Number(git('log', '-1', '--format=%ct', '--', dir))

  plugins.push({
    name,
    title: meta.title,
    description: meta.description,
    icon: meta.icon,
    author: catalog.author,
    homepage: `${repoUrl}/tree/main/${dir}`,
    repository: { url: repoUrl, directory: dir },
    keywords: meta.keywords ?? [],
    versions: [
      {
        version: manifest.version,
        publishTimestamp,
        source: { type: 'git', url: repoUrl, commit, path: dir },
      },
    ],
  })
}

if (problems.length > 0) {
  for (const problem of problems) console.error(`build-index: ${problem}`)
  fail(`${problems.length} проблем(ы) — индекс не записан`)
}

const index = {
  format: 1,
  title: catalog.title,
  description: catalog.description,
  plugins,
}

await validate(index)

fs.writeFileSync(outFile, `${JSON.stringify(index, null, 2)}\n`)
console.log(`build-index: записан ${path.relative(root, outFile)}`)
for (const plugin of plugins) {
  const version = plugin.versions[0]
  console.log(
    `  ${plugin.name}@${version.version} → ${version.source.commit.slice(0, 8)} (${version.source.path})`,
  )
}
