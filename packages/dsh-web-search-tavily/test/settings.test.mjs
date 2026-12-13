/**
 * Settings-surface tests.
 *
 * The browser half runs inside the shell's module loader, so it is exercised here by loading
 * `lib/client.js` into a stand-in for that loader and inspecting what it registers. Three
 * classes of mistake this catches that a Host-side test cannot:
 *
 * 1. **Namespace drift.** `@deepseek-ai/dsh-settings` keys a form by the *profile entry id*, and
 *    the browser half spells that id literally. If the two disagree the page silently never
 *    appears — no error, no log. They are asserted equal here.
 * 2. **Invented primitives or props.** Every control the client imports is the *real* one from
 *    the harness checkout, and every module id it requires is one a harness row provides: a
 *    renamed export, or a specifier nothing in the composition provides, fails here instead of
 *    producing a blank page in the browser.
 * 3. **Volatile/control mismatch.** Only `.volatile()` Config fields are writable through a
 *    settings form. A field the page renders without that marker would produce a form whose
 *    save the Host rejects; a volatile field with no control would be editable only by hand.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { dirname, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import { Config, SETTINGS_NAMESPACE, SETTINGS_PAGE_FIELDS } from '../lib/index.js'
import { resolve as cssResolve } from '../test-support/client-hooks.mjs'
import { loadClientBundle, providedModuleIds } from '../test-support/client-modules.mjs'

// Teach Node to resolve the CSS-module imports inside `ui-primitives`, before loading it. Registering
// here keeps the suite runnable with a plain `node --test`, with no CLI flag to remember. The helper
// lives outside `test/` because Node treats every file under that directory as a test file.
registerHooks({ resolve: cssResolve })

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** The real shared primitives the browser half renders: the browser bundle, not the Host stub. */
const { exports: primitives } = await loadClientBundle('@deepseek-ai/dsh-client-ui-primitives')

/**
 * The module ids the composition provides to this plugin.
 *
 * The shell's static table is only `@deepseek-ai/cordis`, `zod`, and
 * `@deepseek-ai/dsh-client-store`; React arrives from the `ui-react` row's `provides` field, and
 * `ui-primitives` registers itself under its package name. Both facts are read from the real
 * bundles so a rename cannot leave this list stale.
 */
const shellProvides = new Set([
  'react',
  'react/jsx-runtime',
  ...(await providedModuleIds('@deepseek-ai/dsh-client-ui-react')),
  '@deepseek-ai/dsh-client-ui-primitives',
])

/**
 * A minimal `window.__ModuleLoader__` plus the module table the client half requires.
 *
 * React and the JSX runtime are stubbed rather than loaded: the client half only *passes*
 * components to the shared form, and rendering them is the shell's job, not something these
 * assertions exercise. Everything the client actually imports values from — `ui-primitives` —
 * is the real module.
 */
function loadClientHalf() {
  const moduleTable = {
    react: {},
    'react/jsx-runtime': {
      jsx: () => {
        throw new Error('jsx should not be called by a non-rendering test')
      },
      jsxs: () => {
        throw new Error('jsxs should not be called by a non-rendering test')
      },
      Fragment: 'Fragment',
    },
  }
  moduleTable['@deepseek-ai/dsh-client-ui-primitives'] = primitives

  let spec
  const previousWindow = globalThis.window
  globalThis.window = {
    ...previousWindow,
    __ModuleLoader__: {
      load(loaded) {
        spec = loaded
        loaded.exports = loaded.factory((id) => {
          if (!(id in moduleTable)) throw new Error(`test module table has no "${id}"`)
          return moduleTable[id]
        })
      },
    },
  }
  try {
    // eslint-disable-next-line no-new-func -- the point is to execute the browser bundle body.
    new Function(readFileSync(resolve(projectRoot, 'lib/client.js'), 'utf8'))()
  } finally {
    if (previousWindow === undefined) delete globalThis.window
    else globalThis.window = previousWindow
  }
  return { spec, exports: spec.exports }
}

/**
 * A stand-in browser plugin context recording what the client half registers.
 *
 * @param scopeValues - the namespace section the settings scope reports.
 * @returns the context plus the registration record.
 */
function fakeClientContext(scopeValues = {}) {
  const record = { dictionaries: [], slotRegistrations: [], configNamespaces: [], credentialWatches: [] }
  const scope = {
    getSnapshot: () => ({ status: 'ready', writable: true, revision: 0, value: scopeValues, user: {} }),
    subscribe: () => () => {},
    mutate: async () => true,
  }
  const ctx = {
    locale: {
      bind: () => (key) => key,
      register: (ns, dictionaries) => record.dictionaries.push({ ns, dictionaries }),
    },
    configForms: {
      get: (ns) => {
        record.configNamespaces.push(ns)
        return scope
      },
      whileServed: (namespaces, register) => {
        record.configNamespaces.push(namespaces[0])
        return register(new Set(namespaces))
      },
    },
    slots: {
      inject: (_name, register) => register(),
      register: (entry) => record.slotRegistrations.push(entry),
    },
    remote: {
      $on: (event) => record.credentialWatches.push(event),
      credentials: { describe: async () => ({ ok: true, value: {} }), set: async () => ({ ok: true }) },
    },
    effect: (callback) => callback(),
  }
  return { ctx, record }
}

/**
 * Load the client half and mount it, returning its single page registration.
 *
 * @param scopeValues - the namespace section the settings scope reports.
 * @returns the context, the record, and the page entry.
 */
function mountPage(scopeValues = {}) {
  const { exports } = loadClientHalf()
  const { ctx, record } = fakeClientContext(scopeValues)
  exports.apply(ctx)
  const [entry] = record.slotRegistrations
  assert.ok(entry !== undefined, 'the client half registered no page')
  return { exports, ctx, record, entry }
}

describe('settings namespace contract', () => {
  it('is the plugin name, because the Host keys a form by the profile entry id', async () => {
    const host = await import('../lib/index.js')
    assert.equal(SETTINGS_NAMESPACE, host.name)
  })

  it('is spelled identically by the browser half, which cannot import the Host', () => {
    const { exports } = loadClientHalf()
    assert.equal(exports.SETTINGS_NS, SETTINGS_NAMESPACE)
    // A different concern from the locale dictionary namespace, and easy to conflate.
    assert.notEqual(exports.NS, SETTINGS_NAMESPACE)
  })

  it('binds its form to that namespace, and follows the Host serving it', () => {
    const { record } = mountPage()
    assert.deepEqual(record.configNamespaces, [SETTINGS_NAMESPACE, SETTINGS_NAMESPACE])
  })

  it('requests only services the shell registers', () => {
    const { exports } = loadClientHalf()
    assert.deepEqual(exports.inject, ['slots', 'locale', 'remote', 'remote.credentials', 'configForms'])
  })
})

describe('module table agreement', () => {
  it('requires only specifiers the composition actually provides', () => {
    const { spec } = loadClientHalf()
    const required = []
    // Re-run the factory against a recording table to capture every specifier the client asks for.
    spec.factory((id) => {
      required.push(id)
      return id === '@deepseek-ai/dsh-client-ui-primitives' ? primitives : {}
    })
    for (const id of required) {
      assert.ok(shellProvides.has(id), `nothing in the composition provides the module id: ${id}`)
    }
  })

  it('uses the real settings and primitives exports it names', () => {
    const { spec } = loadClientHalf()
    const imports = []
    spec.factory((id) => {
      imports.push(id)
      return id === '@deepseek-ai/dsh-client-ui-primitives' ? primitives : {}
    })
    assert.deepEqual(imports, [
      'react',
      'react/jsx-runtime',
      '@deepseek-ai/dsh-client-ui-primitives',
    ])
  })
})

describe('settings page fields', () => {
  /**
   * The fields `dsh-settings` accepts a form write for: those whose nearest ancestor is `.volatile()`.
   *
   * Read off the schemastery schema object the way `dsh-settings`' own `volatileForm` does. Not
   * `Config.toJSON()`, which returns the library's internal `{uid, refs}` reference form and carries
   * no `meta` at all.
   */
  function editableFields() {
    const dict = Config.dict ?? {}
    return Object.entries(dict)
      .filter(([, field]) => field?.meta?.volatile === true)
      .map(([key]) => key)
  }

  it('marks exactly the page fields volatile, which is what makes them writable', () => {
    assert.deepEqual(editableFields().sort(), [...SETTINGS_PAGE_FIELDS].sort())
  })

  it('renders a control for every volatile field', () => {
    const { entry } = mountPage()
    const face = entry.inject()
    const snapshot = face.hooks.tavilySearchCard.getSnapshot()
    for (const field of SETTINGS_PAGE_FIELDS) {
      assert.ok(field in snapshot, `no control is rendered for volatile field "${field}"`)
    }
  })

  it('leaves the free-form and array fields non-volatile and uncontrolled', () => {
    const { entry } = mountPage()
    const snapshot = entry.inject().hooks.tavilySearchCard.getSnapshot()
    for (const field of ['timeRange', 'days', 'includeDomains', 'excludeDomains']) {
      assert.ok(!editableFields().includes(field), `"${field}" is volatile but has no control`)
      assert.ok(!(field in snapshot), `"${field}" has a control but is not volatile`)
    }
  })

  it('keeps the literal apiKey out of the form section', () => {
    // It is present in the snapshot, but as the write-only credential control rather than a form
    // field: a value typed there is written to the credential store, not to the settings document.
    const { entry } = mountPage()
    const snapshot = entry.inject().hooks.tavilySearchCard.getSnapshot()
    assert.ok(!editableFields().includes('apiKey'), 'apiKey must not be writable through the form section')
    assert.equal(snapshot.apiKey.overridden, false, 'the secret control never reports an override')
  })
})

describe('shared primitives', () => {
  it('exports every control the browser half renders', () => {
    for (const name of [
      'SettingsForm',
      'SettingsFormModel',
      'SettingsSecretField',
      'SettingsValueField',
      'settingsNumberField',
      'settingsTextField',
    ]) {
      assert.ok(name in primitives, `ui-primitives does not export "${name}"`)
    }
  })

  it('offers no enumeration or toggle control, which is why the browser half renders its own', () => {
    for (const name of ['SettingsSelectField', 'SettingsEnumField', 'SettingsToggleField']) {
      assert.ok(!(name in primitives), `ui-primitives now exports "${name}"; the local control is redundant`)
    }
  })
})

describe('page registration', () => {
  it('registers one dictionary and one Plugins-page entry', () => {
    const { record, entry } = mountPage()
    assert.equal(record.dictionaries.length, 1)
    assert.equal(record.dictionaries[0].ns, 'settings.webSearchTavily')
    assert.ok(Object.keys(record.dictionaries[0].dictionaries.en).length > 15)

    assert.equal(entry.name, 'plugins.item')
    assert.equal(entry.id, 'web-search-tavily')
    assert.equal(typeof entry.order, 'number')
    assert.equal(typeof entry.label, 'function')
    assert.equal(entry.locale, 'settings.webSearchTavily')
  })

  it('watches the credential reference it addresses', () => {
    const { record } = mountPage({ apiKeyEnv: 'MY_TAVILY_KEY' })
    assert.deepEqual(record.credentialWatches, ['credentials/reference-updated'])
  })

  it('exposes the form actions the shared form calls', () => {
    const { entry } = mountPage()
    const face = entry.inject()
    for (const action of ['edit', 'resetField', 'save', 'discard']) {
      assert.equal(typeof face[action], 'function', `the page does not expose "${action}"`)
    }
  })
})

describe('form model over the real SettingsFormModel', () => {
  /**
   * Drive the page's real form model: stage an edit through the exposed action and read back
   * what it would write.
   *
   * @param field - the field to edit.
   * @param text - the draft text a control would produce.
   * @returns the staged field state and the recorded write operations.
   */
  /** A realistic namespace section: every field the page renders, as the Host would report it. */
  const SECTION = Object.freeze({
    apiKeyEnv: 'TAVILY_API_KEY',
    baseURL: 'https://api.tavily.com',
    searchDepth: 'basic',
    topic: 'general',
    includeAnswer: 'basic',
    maxResults: 5,
    timeoutMs: 30000,
  })

  /**
   * Drive the page's real form model: stage an edit through the exposed action, save, and read back
   * what crossed the wire.
   *
   * @param field - the field to edit.
   * @param text - the draft text a control would produce.
   * @param options - the section's `value` and `user` layers.
   * @returns the recorded write operations and the card snapshot.
   */
  async function stage(field, text, options = {}) {
    const writes = []
    const { exports } = loadClientHalf()
    const { ctx, record } = fakeClientContext()
    const value = options.value ?? SECTION
    const user = options.user ?? {}
    const scope = {
      getSnapshot: () => ({ status: 'ready', writable: true, revision: 7, value, user }),
      subscribe: () => () => {},
      mutate: async (operations) => {
        writes.push(operations)
        return true
      },
    }
    ctx.configForms.get = (ns) => {
      record.configNamespaces.push(ns)
      return scope
    }
    exports.apply(ctx)
    const entry = record.slotRegistrations[0]
    const face = entry.inject()
    face.edit(field, text)
    await face.save()
    return { writes, snapshot: face.hooks.tavilySearchCard.getSnapshot() }
  }

  it('writes an enumeration value as its schema literal', async () => {
    const { writes } = await stage('searchDepth', 'advanced')
    assert.deepEqual(writes, [[{ op: 'set', path: ['searchDepth'], value: 'advanced' }]])
  })

  it('clears the field when the control produces an empty draft', async () => {
    // The empty option in a select is the "reset to the composed value" gesture, which crosses the
    // wire as an unset rather than as an empty string.
    const { writes } = await stage('topic', '', { user: { topic: 'news' } })
    assert.deepEqual(writes, [[{ op: 'unset', path: ['topic'] }]])
  })

  it('plans nothing when the draft already equals the section value', async () => {
    const { writes } = await stage('searchDepth', 'basic')
    assert.deepEqual(writes, [])
  })

  it('rejects a value outside the schema members instead of staging a bad write', async () => {
    const { writes, snapshot } = await stage('searchDepth', 'not-a-depth')
    assert.deepEqual(writes, [])
    assert.equal(snapshot.invalid, true)
  })

  it('writes the tri-state answer control as JSON, not as a string', async () => {
    assert.deepEqual((await stage('includeAnswer', 'false')).writes, [
      [{ op: 'set', path: ['includeAnswer'], value: false }],
    ])
    assert.deepEqual((await stage('includeAnswer', 'advanced')).writes, [
      [{ op: 'set', path: ['includeAnswer'], value: 'advanced' }],
    ])
  })

  it('writes numeric fields as numbers', async () => {
    const { writes } = await stage('maxResults', '12')
    assert.deepEqual(writes, [[{ op: 'set', path: ['maxResults'], value: 12 }]])
  })
})
