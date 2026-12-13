#!/usr/bin/env node
/**
 * Materialize a minimal `node_modules` for local development of this plugin.
 *
 * Why this exists: the DeepSeek Harness ships its packages inside `app.asar`, which only
 * Electron's patched `fs` can read as a directory. A plain `node --test` run therefore
 * cannot resolve `@deepseek-ai/dsh-web`, `@deepseek-ai/schemastery`, and friends — the very
 * modules this plugin is written against.
 *
 * This script reads the asar index, walks the dependency and peer-dependency closure of a
 * few seed packages, and writes real copies into `./node_modules`. Tests then exercise the
 * plugin against the *actual* seam classes (`WebError`, the real `Config` schema) instead of
 * against hand-written stubs.
 *
 * This is a test fixture only. At runtime the launcher supplies these modules itself and
 * `node_modules` is never consulted.
 *
 * Usage:
 *   node scripts/extract-dsh-checkout.mjs [--harness <path to app.asar>] [--force]
 */
import { mkdir, open, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Packages the plugin and its tests import directly. Everything else is pulled in automatically
 * by {@link collectClosure}, which follows real imports rather than manifests.
 */
const SEED_PACKAGES = [
  '@deepseek-ai/dsh-web',
  '@deepseek-ai/dsh-credentials',
  '@deepseek-ai/dsh-launch-environment',
  '@deepseek-ai/schemastery',
  // Browser-half dependencies. `test/settings.test.mjs` loads the real client bundles so a renamed
  // export, or a module id nothing provides, fails there rather than as a blank page in the browser.
  // `ui-react` is the row whose `provides` field supplies `react` and `react/jsx-runtime`.
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-react',
]

/** Default location of the shipped archive inside the macOS application bundle. */
const DEFAULT_HARNESS = '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar'

/** Archive-relative prefix that holds the harness' own `node_modules` tree. */
const NODE_MODULES_PREFIX = 'dsh/node_modules'

/** File extensions scanned for imports, and the archive extensions worth extracting. */
const SCRIPT_EXTENSIONS = ['.js', '.mjs', '.cjs']

/** Files that belong to a package's own tooling rather than its runtime graph. */
const DEV_FILE_PATTERN = /\/(?:eslint|rollup|vite|vitest|jest|playwright|prettier|tsup|webpack)\.config\.|\/(?:test|tests|spec|__tests__)\//

/** A plausible bare package specifier: an optional scope, a name, and an optional subpath. */
const PACKAGE_SPECIFIER_PATTERN = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*(?:\/[a-z0-9-._~]+)*$/

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * Read one `path -> index entry` map out of an asar archive.
 *
 * The asar header is a JSON directory tree preceded by four little-endian `uint32` lengths;
 * file payloads follow the header, addressed by byte offset.
 *
 * @param archivePath - absolute path to the `.asar` file.
 * @returns the archive handle: header entries plus a reader for payloads.
 */
async function openArchive(archivePath) {
  const handle = await open(archivePath, 'r')
  try {
    const preamble = Buffer.alloc(16)
    await handle.read(preamble, 0, 16, 0)
    const [, headerSize, , jsonSize] = [0, 4, 8, 12].map((offset) => preamble.readUInt32LE(offset))
    const json = Buffer.alloc(jsonSize)
    await handle.read(json, 0, jsonSize, 16)
    const header = JSON.parse(json.toString('utf8'))
    const dataOffset = 8 + headerSize

    /** Flatten the directory tree into a `relative path -> entry` map. */
    const files = new Map()
    const walk = (node, prefix) => {
      for (const [name, value] of Object.entries(node.files ?? {})) {
        const path = prefix === '' ? name : `${prefix}/${name}`
        if (value.files !== undefined) walk(value, path)
        else files.set(path, value)
      }
    }
    walk(header, '')

    return {
      /** Whether a regular file exists at this archive-relative path. */
      has: (path) => files.has(path),
      /** Read one archive-relative file. */
      read: async (path) => {
        const entry = files.get(path)
        if (entry === undefined) throw new Error(`no such entry in archive: ${path}`)
        if (entry.offset === undefined) throw new Error(`entry is stored outside the archive: ${path}`)
        const buffer = Buffer.alloc(entry.size)
        await handle.read(buffer, 0, entry.size, dataOffset + Number(entry.offset))
        return buffer
      },
      /** Every archive-relative path starting with this prefix, sorted for stable output. */
      list: (prefix) => [...files.keys()].filter((path) => path.startsWith(prefix)).sort(),
      close: () => handle.close(),
    }
  } catch (error) {
    await handle.close()
    throw error
  }
}

/**
 * Resolve a package name to its directory inside the archive.
 *
 * @param archive - the open archive.
 * @param packageName - a bare or scoped package name.
 * @returns the archive-relative directory, or `undefined` when the archive does not carry it.
 */
function packageDirectory(archive, packageName) {
  const directory = `${NODE_MODULES_PREFIX}/${packageName}`
  return archive.has(`${directory}/package.json`) ? directory : undefined
}

/**
 * Collect every bare specifier the given archive packages import.
 *
 * Manifests are not a usable source of truth here: the shipped client packages publish no
 * `dependencies` at all (the browser receives them pre-bundled by the application build), so the
 * only reliable statement of what a module needs is the module's own `import` statements.
 *
 * @param archive - the open archive.
 * @param packageNames - the packages to scan.
 * @returns the bare specifiers found.
 */
async function scanImports(archive, packageNames) {
  const found = new Set()
  // Four independent patterns rather than one clever one. A single `import … from` regex needs a
  // bounded window between the keyword and `from`, and a multi-line named-import list — as in
  // `import { siReact, … } from 'simple-icons'` — is longer than any window worth choosing, so the
  // window silently dropped real dependencies. Matching `from` on its own has no such limit.
  const patterns = [
    /\bfrom\s*["']([^"']+)["']/g, // import/export … from 'x'
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g, // dynamic import('x')
    /\bimport\s+["']([^"']+)["']/g, // side-effect import 'x'
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g, // require('x')
  ]
  for (const name of packageNames) {
    const prefix = `${NODE_MODULES_PREFIX}/${name}/`
    for (const path of archive.list(prefix)) {
      if (!SCRIPT_EXTENSIONS.some((extension) => path.endsWith(extension))) continue
      // Dev-only files are not part of the runtime graph. `diff` ships an `eslint.config.mjs`, and
      // following it pulled a linter toolchain into the fixture.
      if (DEV_FILE_PATTERN.test(path)) continue
      const source = (await archive.read(path)).toString('utf8')
      for (const pattern of patterns) {
        for (const match of source.matchAll(pattern)) {
          // A regex over minified source also matches quoted fragments that merely follow the word
          // `from`. Keeping only plausible package specifiers drops that noise.
          if (PACKAGE_SPECIFIER_PATTERN.test(match[1])) found.add(match[1])
        }
      }
    }
  }
  return found
}

/** The package a bare specifier belongs to (`@scope/name/sub` → `@scope/name`). */
function packageOf(specifier) {
  return specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0]
}

/**
 * Walk the import closure of the seed packages, staying inside the archive.
 *
 * The archive is not a complete install — the harness bundles some dependencies into its own
 * client bundle rather than shipping their module trees — so a specifier the archive cannot
 * satisfy is reported and left alone. The browser-half tests stub those (see
 * `test/support/client-hooks.mjs`); they are rendering leaves, not part of the contract under
 * test, and stubbing them is what keeps this fixture small and free of network access.
 *
 * @param archive - the open archive.
 * @returns the packages to extract and the specifiers the archive cannot satisfy, each sorted.
 */
async function collectClosure(archive) {
  const selected = new Map()
  const missing = new Set()
  const queue = [...SEED_PACKAGES]
  while (queue.length > 0) {
    const name = queue.shift()
    if (selected.has(name)) continue
    const directory = packageDirectory(archive, name)
    if (directory === undefined) {
      missing.add(name)
      continue
    }
    selected.set(name, { directory })
    for (const specifier of await scanImports(archive, [name])) {
      // Relative paths, Node builtins, and package-internal `#imports` are not packages.
      if (specifier.startsWith('.') || specifier.startsWith('node:') || specifier.startsWith('#')) continue
      const dependency = packageOf(specifier)
      if (selected.has(dependency) || missing.has(dependency)) continue
      if (packageDirectory(archive, dependency) === undefined) missing.add(dependency)
      else queue.push(dependency)
    }
  }
  return {
    selected: [...selected.entries()].sort(([a], [b]) => a.localeCompare(b)),
    missing: [...missing].sort(),
  }
}

/**
 * Write one package's files into the target `node_modules`.
 *
 * Source maps are skipped: they roughly quadruple the fixture size and no test reads them.
 *
 * @param archive - the open archive.
 * @param targetRoot - the `node_modules` directory to populate.
 * @param name - the package name.
 * @param directory - its archive-relative directory.
 * @returns the number of files written.
 */
async function extractPackage(archive, targetRoot, name, directory) {
  const prefix = `${directory}/`
  const paths = archive.list(prefix).filter((path) => !path.endsWith('.map') && !path.endsWith('/'))
  for (const path of paths) {
    const relative = path.slice(prefix.length)
    const destination = join(targetRoot, name, relative)
    await mkdir(dirname(destination), { recursive: true })
    await writeFile(destination, await archive.read(path))
  }
  return paths.length
}

/** Parse `--key value` and `--flag` arguments. */
function parseArgs(argv) {
  const args = { harness: DEFAULT_HARNESS, force: false }
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === '--force') args.force = true
    else if (token === '--harness') args.harness = argv[++index]
    else throw new Error(`unknown argument: ${token}`)
  }
  return args
}


/**
 * Locate the npm CLI entry point.
 *
 * Run it *through Node* rather than executing `npm` directly: `npm` is a shell shim on several
 * installs (nix wraps it, for one), and resolving the shim keeps this working from a script instead
 * of only from an interactive shell whose PATH happens to be set up.
 *
 * @returns the absolute path of `npm-cli.js`.
 */
async function locateNpmCli() {
  const { realpath, access } = await import('node:fs/promises')
  const { delimiter, join: joinPath } = await import('node:path')
  const candidates = [
    process.env.npm_execpath,
    ...(process.env.PATH ?? '').split(delimiter).map((directory) => joinPath(directory, 'npm')),
  ].filter((candidate) => typeof candidate === 'string' && candidate.length > 0)

  for (const candidate of candidates) {
    try {
      const resolved = await realpath(candidate)
      if (resolved.endsWith('.js')) return resolved
      const sibling = joinPath(dirname(resolved), 'node_modules', 'npm', 'bin', 'npm-cli.js')
      await access(sibling)
      return sibling
    } catch {
      // Try the next candidate.
    }
  }
  throw new Error('cannot locate npm-cli.js; set npm_execpath or install the missing packages by hand')
}

/**
 * Install the packages the archive does not carry, in one npm invocation.
 *
 * They must be real, not stubs. The harness ships its client packages pre-bundled, so their
 * dependency trees (React, the micromark markdown pipeline, shiki, zustand, simple-icons) exist only
 * at the application's build time. A stubbed module cannot stand in: ESM validates named imports at
 * link time, and `import { createStore } from 'zustand/vanilla'` fails against a proxy that exports
 * only a default. Installing them is the only faithful option, and one call resolves the whole
 * transitive tree.
 *
 * Versions are whatever the registry currently serves. That is acceptable *here* precisely because
 * these are rendering leaves: no assertion in this suite depends on how they behave, only on the
 * module graph linking and on `ui-primitives`' own code executing.
 *
 * @param missing - the package names the archive could not satisfy.
 */
async function installMissingPackages(missing) {
  if (missing.length === 0) return
  const staging = join(projectRoot, '.cache', 'vendor')
  await rm(staging, { recursive: true, force: true })
  await mkdir(staging, { recursive: true })

  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const { readdir, cp } = await import('node:fs/promises')
  const cli = await locateNpmCli()

  await promisify(execFile)(
    process.execPath,
    [cli, 'install', '--prefix', staging, '--no-save', '--no-audit', '--no-fund', '--loglevel', 'error', ...missing],
    { env: { ...process.env, npm_config_cache: join(projectRoot, '.cache', 'npm') } },
  )

  const installed = join(staging, 'node_modules')
  for (const entry of await readdir(installed)) {
    await cp(join(installed, entry), join(projectRoot, 'node_modules', entry), { recursive: true })
  }
  console.log(`dsh-checkout: installed ${missing.length} packages the browser receives pre-bundled:`)
  console.log(`dsh-checkout:   ${missing.join(', ')}`)
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const archivePath = resolve(args.harness)
  await stat(archivePath)

  const nodeModules = join(projectRoot, 'node_modules')
  const marker = join(projectRoot, '.cache', 'dsh-checkout.json')

  if (!args.force) {
    try {
      const previous = JSON.parse(await readFile(marker, 'utf8'))
      if (previous.archivePath === archivePath && previous.archiveSize === (await stat(archivePath)).size) {
        console.log(`dsh-checkout: reusable copy of ${archivePath} already in ./node_modules (pass --force to refresh)`)
        return
      }
    } catch {
      // No usable marker: extract.
    }
  }

  console.log(`dsh-checkout: reading ${archivePath}`)
  const archive = await openArchive(archivePath)
  try {
    const { selected, missing } = await collectClosure(archive)
    await rm(nodeModules, { recursive: true, force: true })
    let files = 0
    for (const [name, { directory }] of selected) files += await extractPackage(archive, nodeModules, name, directory)
    await mkdir(dirname(marker), { recursive: true })
    await writeFile(marker, `${JSON.stringify({
      archivePath,
      archiveSize: (await stat(archivePath)).size,
      packages: selected.map(([name]) => name),
      // The browser-half test hook reads this so it stubs exactly what the archive cannot provide,
      // instead of a hand-maintained list that drifts from reality.
      unavailable: missing,
    }, null, 2)}\n`)
    console.log(`dsh-checkout: ${selected.length} packages, ${files} files -> ./node_modules`)
    console.log(`dsh-checkout: ${selected.map(([name]) => name).join(', ')}`)
    await installMissingPackages(missing)
  } finally {
    await archive.close()
  }
}

await main()
