/**
 * A Node resolve hook that lets the browser-half tests load the harness' real client modules.
 *
 * One thing the browser build does that plain Node does not: **CSS modules**. `ui-primitives`
 * imports `./Button.module.css`, which Vite turns into a class-name map at build time. Here such a
 * specifier resolves to a proxy that returns the requested key, so a component reading `css.field`
 * gets `"field"`. Styling is irrelevant to every assertion this suite makes.
 *
 * The harness' *packages* need no hook: `scripts/extract-dsh-checkout.mjs` extracts them from the
 * archive and installs the dependencies the archive omits (the client packages ship pre-bundled, so
 * their trees exist only at the application's build time). Everything the tests exercise therefore
 * resolves to real code — including React and the real `SettingsFormModel`.
 *
 * The hook is exported rather than self-registered so a test can call `registerHooks` itself and run
 * under a plain `node --test`, with no CLI flag to remember.
 */

/** The CSS-module stand-in: every class-name key reads back as its own name. */
const CSS_MODULE_SOURCE = 'export default new Proxy({}, { get: (_target, key) => String(key) })'

/** The synthetic module URL, computed once. */
const CSS_MODULE_URL = `data:text/javascript,${encodeURIComponent(CSS_MODULE_SOURCE)}`

/**
 * Resolve every `.css` specifier — module or side-effect — to the class-name stand-in.
 *
 * @param specifier - the requested module.
 * @param context - Node's resolve context.
 * @param nextResolve - the default resolver.
 * @returns the synthetic CSS module, or the default resolution.
 */
export function resolve(specifier, context, nextResolve) {
  if (specifier.endsWith('.css')) {
    return { url: CSS_MODULE_URL, format: 'module', shortCircuit: true }
  }
  return nextResolve(specifier, context)
}
