/**
 * Load a client package's browser half the way the harness module loader does.
 *
 * ## Why this exists
 *
 * A Client bundle is not a Node module. `lib/client.js` evaluates to a single
 * `window.__ModuleLoader__.load({ … })` call and nothing else: the loader facade in the page owns
 * the factory, the package-local chunks it depends on, and the module ids it *provides*. Since DSH
 * 0.2.3 each of `ui-react`, `ui-primitives`, `ui-slots`, and `ui-dockkit` is an `immediately`
 * dynamic plugin package, so the package **root** is a Host stub whose only export is an empty
 * `apply`; the controls the browser renders exist only in the bundle. Importing the package root
 * from Node therefore yields `{ apply }`, and every assertion about a control reads as "renamed
 * export" when the real cause is the wrong entry point.
 *
 * The shell's static module table is small (`@deepseek-ai/cordis`, `zod`,
 * `@deepseek-ai/dsh-client-store`). Everything else a bundle requires arrives from a row that
 * provides it: `ui-react` provides `react`, `react/jsx-runtime`, `react-dom`, `react-dom/client`,
 * and `@tanstack/react-virtual`, while `ui-primitives` registers itself under its own package name.
 * {@link providedModuleIds} reads that list off the real bundles instead of restating it by hand.
 *
 * ## The two accommodations
 *
 * 1. **Registrations, not imports.** {@link readClientRegistrations} imports a bundle with a
 *    capturing `__ModuleLoader__` and returns the registrations the loader would have received.
 * 2. **A browser globe.** The bundles touch `window` and `document` at module scope (CSS injection,
 *    KaTeX feature detection). {@link installBrowserGlobals} installs inert stand-ins, following the
 *    same rule as the CSS-module hook: rendering is the shell's job, so nothing here is asserted on.
 *
 * @module dsh-web-search-tavily/test-support/client-modules
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pathToFileURL } from 'node:url'

/** Project root, so a bare specifier resolves from this plugin's own `node_modules`. */
const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** Bare-specifier resolution for the modules the shell tables normally supply. */
const nodeRequire = createRequire(join(projectRoot, 'package.json'))

const noop = () => {}

/** One inert DOM node: the shape a bundle touches while setting styles or attaching listeners. */
function inertElement() {
  return {
    style: {},
    dataset: {},
    children: [],
    classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
    setAttribute: noop,
    removeAttribute: noop,
    appendChild: noop,
    removeChild: noop,
    remove: noop,
    addEventListener: noop,
    removeEventListener: noop,
    getBoundingClientRect: () => ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }),
    querySelector: () => null,
    querySelectorAll: () => [],
  }
}

/**
 * Install inert `window` and `document` stand-ins for the browser bundles.
 *
 * Idempotent, and cheap enough to call before every load: the values are replaced by fresh inert
 * objects only when no stand-in is present, so a test that stubs `window` itself (to capture a
 * module registration) keeps its own object while it is installed.
 */
export function installBrowserGlobals() {
  if (globalThis.document === undefined) {
    globalThis.document = {
      // KaTeX prints a warning whenever it believes it runs in quirks mode.
      compatMode: 'CSS1Compat',
      createElement: inertElement,
      createTextNode: inertElement,
      head: inertElement(),
      body: inertElement(),
      documentElement: inertElement(),
      styleSheets: [],
      activeElement: null,
      addEventListener: noop,
      removeEventListener: noop,
      querySelector: () => null,
      querySelectorAll: () => [],
      getElementById: () => null,
      getElementsByTagName: () => [],
      contains: () => false,
    }
  }
  if (globalThis.window === undefined) {
    const windowStub = {
      addEventListener: noop,
      removeEventListener: noop,
      matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop, addListener: noop }),
      getComputedStyle: () => ({ getPropertyValue: () => '' }),
      requestAnimationFrame: (callback) => setTimeout(callback, 0),
      cancelAnimationFrame: noop,
      devicePixelRatio: 1,
    }
    globalThis.window = windowStub
  }
}

/**
 * Resolve a package's browser entry through its own manifest.
 *
 * The `./client` export is the published location of the browser half; falling back to `main` keeps
 * this working for a package that ships a single browser bundle.
 *
 * @param packageName - the package whose bundle to locate.
 * @returns the absolute path of the bundle.
 */
function clientEntryOf(packageName) {
  const manifestPath = nodeRequire.resolve(`${packageName}/package.json`)
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const entry = manifest.exports?.['./client']
  const relative = typeof entry === 'string' ? entry : entry?.default
  if (typeof relative !== 'string') {
    throw new Error(`${packageName} declares no "./client" export; it is not a Client package`)
  }
  return join(dirname(manifestPath), relative)
}

/** Registrations captured per package, because `import` evaluates a bundle once. */
const registrationCache = new Map()

/**
 * Import a client bundle and return the registrations it handed to the loader facade.
 *
 * @param packageName - the Client package to load.
 * @returns every registration the bundle made, in the order the loader receives them.
 */
export async function readClientRegistrations(packageName) {
  const cached = registrationCache.get(packageName)
  if (cached !== undefined) return cached
  installBrowserGlobals()
  const registrations = []
  const facade = { load(registration) { registrations.push(registration) } }
  const previous = globalThis.window.__ModuleLoader__
  globalThis.window.__ModuleLoader__ = facade
  try {
    await import(pathToFileURL(clientEntryOf(packageName)).href)
  } finally {
    if (previous === undefined) delete globalThis.window.__ModuleLoader__
    else globalThis.window.__ModuleLoader__ = previous
  }
  if (registrations.length === 0) {
    throw new Error(`${packageName} registered no client module; the bundle may be the Host stub`)
  }
  registrationCache.set(packageName, registrations)
  return registrations
}

/**
 * Read the module ids one Client package's row provides.
 *
 * A registration's `provides` field maps a module id to the factory that materializes it, so the
 * keys are the ids a consumer may `require`. The value is an object of functions, which is why
 * `JSON.stringify` of it looks empty — the keys are the payload.
 *
 * @param packageName - a Client package whose row provides modules, such as `ui-react`.
 * @returns the provided module ids, sorted for stable assertions.
 */
export async function providedModuleIds(packageName) {
  const registrations = await readClientRegistrations(packageName)
  const main = registrations.find((registration) => registration.chunk === undefined)
  return Object.keys(main?.provides ?? {}).sort()
}

/**
 * Evaluate a Client package's bundle and return what the browser would receive from `require`.
 *
 * Package-local chunks are materialized first, in registration order, because the main factory asks
 * for them by the relative path its `deps` list names. Any other specifier resolves from this
 * plugin's `node_modules`, which is where the shell's React comes from in a Node test.
 *
 * @param packageName - the Client package to load.
 * @returns the main registration and the exports the shell's module table would hold.
 */
export async function loadClientBundle(packageName) {
  const registrations = await readClientRegistrations(packageName)
  const chunks = new Map()
  /** Provided-module factories, materialized on first use the way the loader defers them. */
  const providers = new Map()
  const provided = new Map()
  const missing = new Set()

  /** What the factory sees as `require`. */
  const require = (id) => {
    if (chunks.has(id)) return chunks.get(id)
    if (provided.has(id)) return provided.get(id)
    const provider = providers.get(id)
    if (provider !== undefined) {
      const exports = provider(require)
      provided.set(id, exports)
      return exports
    }
    try {
      return nodeRequire(id)
    } catch {
      // A rendering leaf the archive bundles but does not ship as a module tree. Nothing asserted
      // here reaches into it, and a throw would hide the assertion this load exists to enable.
      missing.add(id)
      return {}
    }
  }

  for (const registration of registrations) {
    if (registration.chunk === undefined) continue
    const exports = registration.factory(require)
    chunks.set(`./${registration.chunk}`, exports)
  }

  const registration = registrations.find((candidate) => candidate.chunk === undefined)
  for (const [id, factory] of Object.entries(registration.provides ?? {})) providers.set(id, factory)
  const exports = registration.factory(require)
  return { registration, registrations, exports, missing }
}
