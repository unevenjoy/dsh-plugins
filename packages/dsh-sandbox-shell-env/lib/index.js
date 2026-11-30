/**
 * Overlay ordinary environment variables onto **confined** model shell calls.
 *
 * ## The problem this solves
 *
 * `workspace-write` permits writes only under the session workspace and the platform temp area.
 * A tool whose client-side state lives in the home directory therefore fails against a read-only
 * path, and the failure is often misleading rather than obviously a sandbox denial. Nix is the
 * canonical case: `nix flake metadata github:…` under `workspace-write` dies with
 *
 * ```text
 * error: … executing SQLite statement 'insert or replace into Cache(…)': attempt to write a
 * readonly database, attempt to write a readonly database (in '/Users/…/.cache/nix/fetcher-cache-v3.sqlite')
 * ```
 *
 * `--offline` does not avoid it — the fetcher-cache write-back is unconditional — and the store
 * itself is *not* the problem: `/nix/store` writes go through the daemon, which runs outside the
 * fence. Recovering by hand by putting `/nix/store` paths on `PATH` is the practice this plugin
 * exists to replace: it hides the declared environment, cannot be reproduced in CI, and turns a
 * green test run into an unverified claim.
 *
 * The fix is a redirect, not a wider fence: point the tool's cache at a path the mode already
 * permits, and the canonical command (`nix develop -c …`) keeps working.
 *
 * ## How it composes
 *
 * This plugin is a decorator over the live `ctx.shell` service, not a second implementation of it.
 * A seam admits exactly one implementation per context (`loading a second throws`), and the shipped
 * executor is already a subclass (`SandboxBashExecutor extends LocalBashExecutor`) — so a plugin
 * that subclassed the executor would have to *replace* it, and could not compose with it. Instead
 * this plugin wraps the two methods the model-facing tools already call:
 *
 * - `resolve(request)` — the returned {@link ShellExecSpec} is enriched;
 * - `execute(spec)` — the spec argument is enriched, covering callers that hand `execute` a spec
 *   they built themselves (background jobs do exactly that).
 *
 * Enrichment happens only when the spec carries a `sandboxPolicy` whose `mode` is listed in
 * `modes`, so an unconfined executor (`dsh-bash-local`, which leaves `sandboxPolicy` undefined) is
 * left alone: with no fence there is no reason to move a warm host cache.
 *
 * The executor merges this overlay as an ordinary variable — `dsh-bash-local` builds the spawn
 * environment as `{ ...ENV_OVERRIDES, ...spec.env, ...spec.dshEnv }` over the subprocess service's
 * scrubbed parent environment — so the values reach the child without touching the harness's own
 * `$HOME` or the trusted `DSH_*` namespace.
 *
 * ## Lifecycle
 *
 * Declaring `inject: ['shell']` is load-bearing. Cordis keys a dependent fiber's epoch on the
 * `fiber.uid` of the service it injected, so when the shell plugin reloads — or another plugin
 * replaces the executor — this fiber is unloaded (restoring the original methods) and re-run
 * (wrapping the new instance). A decorator installed without that declaration would silently
 * vanish on the first reload.
 *
 * ## The skill this bundle ships
 *
 * A redirect only helps if the model knows the canonical command is still the one to run. The
 * bundle therefore also registers the `nix-devshell` skill from `skills/nix-devshell/SKILL.md`
 * through `ctx.skills`, so the operating instructions travel with the capability instead of living
 * in a file somebody has to remember to copy. The skills seam is optional: a profile without it
 * still gets the decorator.
 *
 * @module dsh-sandbox-shell-env
 */
import { mkdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import z from '@deepseek-ai/schemastery'

//#region constants

/** Cordis plugin name used by loader diagnostics. */
export const name = 'sandbox-shell-env'

/** The shell seam this plugin decorates. */
export const inject = ['shell']

/** Every sandbox mode the harness defines, in escalation order. */
export const SANDBOX_MODES = ['read-only', 'workspace-write', 'danger-full-access']

/**
 * Modes whose calls are overlaid by default.
 *
 * `workspace-write` only, deliberately:
 *
 * - `read-only` denies every write, so redirecting a cache into it buys nothing;
 * - `danger-full-access` is unfenced, so the host's own warm cache is already writable and
 *   redirecting it would only force re-downloads.
 *
 * A deployment that wants the overlay in another mode adds it explicitly.
 */
export const DEFAULT_MODES = ['workspace-write']

/** Workspace-relative directory holding the default cache root. */
export const WORKSPACE_CACHE_PATH = '.dsh/cache'

/** Cache root used when a call carries no workspace root to anchor to. */
export const DETACHED_CACHE_DIR = 'dsh-sandbox-shell-env'

/** Prefix reserved for trusted harness shell facts; owned by `@deepseek-ai/dsh-shell-env`. */
export const DSH_ENV_PREFIX = 'DSH_'

/** The skill this bundle registers alongside the decorator. */
export const SKILL_NAME = 'nix-devshell'

/** Absolute path of that skill's `SKILL.md`, which stays the single source of its text. */
export const SKILL_PATH = fileURLToPath(new URL(`../skills/${SKILL_NAME}/SKILL.md`, import.meta.url))

/** YAML frontmatter block at the head of a `SKILL.md`. */
const FRONTMATTER_PATTERN = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/u

/** A frontmatter `key: value` line. */
const FRONTMATTER_FIELD_PATTERN = /^([A-Za-z][A-Za-z0-9-]*):[ \t]*(.*)$/u

/** A variable name that a POSIX shell accepts as an assignment target. */
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

/** `{placeholder}` references a configured template may use. */
const PLACEHOLDER_PATTERN = /\{([A-Za-z][A-Za-z0-9]*)\}/gu

/** The tokens {@link expand} substitutes, in the order the module documents them. */
const TOKEN_KEYS = ['cacheRoot', 'workspaceRoot', 'tmpdir']

/** Marks a method this plugin installed, so a second application does not wrap again. */
const DECORATED = Symbol('dsh-sandbox-shell-env/decorated')

//#endregion
//#region configuration

/**
 * Plugin configuration.
 *
 * Every field has a default, so an empty entry is already the Nix-shaped fix: `XDG_CACHE_HOME`
 * moves under the workspace for confined calls only. Fields are intentionally *not* marked
 * `.volatile()` — this plugin ships no settings-page control, and a non-volatile field is still
 * read normally from the profile patch. (Marking one volatile would hand `apply` a live reference
 * that must be read through `.get()`.)
 */
export const Config = z.object({
  modes: z.array(z.string()).default([...DEFAULT_MODES]).description(
    `Sandbox modes whose calls receive the overlay. Defaults to \`${DEFAULT_MODES.join(', ')}\`; ` +
      `known modes are ${SANDBOX_MODES.join(', ')}.`,
  ),
  cacheRoot: z.string().default('').description(
    `Root directory the \`{cacheRoot}\` token expands to. Empty means \`<workspaceRoot>/${WORKSPACE_CACHE_PATH}\`, ` +
      `or the platform temp directory when a call carries no workspace root. ` +
      'An absolute path or one starting with a placeholder is accepted.',
  ),
  variables: z.dict(z.string()).default({ XDG_CACHE_HOME: '{cacheRoot}' }).description(
    'Environment variables to merge into a confined call. Values may use the `{cacheRoot}`, ' +
      '`{workspaceRoot}`, and `{tmpdir}` tokens. The `DSH_` prefix is reserved and rejected.',
  ),
  createCacheRoot: z.boolean().default(true).description(
    'Create the expanded cache root before it is handed to a command. A failure to create it is ' +
      'logged and ignored, so the underlying tool reports its own diagnosis instead of this plugin.',
  ),
})

/**
 * Reject a configuration that cannot mean what it says, at load time.
 *
 * A typo here would otherwise surface as a command failing much later, with the sandbox denial or
 * the read-only cache error this plugin exists to remove — the worst possible place to learn that a
 * mode name was misspelled.
 *
 * @param config - the parsed configuration.
 * @throws Error naming the offending field.
 */
export function validateConfig(config) {
  for (const mode of config.modes) {
    if (!SANDBOX_MODES.includes(mode)) {
      throw new Error(`${name}: unknown sandbox mode ${JSON.stringify(mode)}; expected one of ${SANDBOX_MODES.join(', ')}`)
    }
  }
  if (config.cacheRoot !== '' && !isAbsolute(config.cacheRoot) && !config.cacheRoot.startsWith('{')) {
    throw new Error(`${name}: cacheRoot must be absolute or start with a placeholder, got ${JSON.stringify(config.cacheRoot)}`)
  }
  assertKnownPlaceholders('cacheRoot', config.cacheRoot)
  if (config.cacheRoot.includes('{cacheRoot}')) {
    throw new Error(`${name}: cacheRoot cannot reference {cacheRoot} — that token expands to this very field`)
  }
  for (const [key, template] of Object.entries(config.variables)) {
    if (!ENV_NAME_PATTERN.test(key)) {
      throw new Error(`${name}: ${JSON.stringify(key)} is not a valid environment variable name`)
    }
    if (key.startsWith(DSH_ENV_PREFIX)) {
      throw new Error(
        `${name}: ${key} belongs to the trusted ${DSH_ENV_PREFIX}* namespace owned by @deepseek-ai/dsh-shell-env; ` +
          'declare that fact there, or choose another name',
      )
    }
    assertKnownPlaceholders(`variables.${key}`, template)
  }
}

/**
 * Reject a template that references a token this plugin does not substitute.
 *
 * Left unchecked, `{cachRoot}` would reach the child as that literal string and the tool would
 * create a directory named `{cachRoot}` — a silent, self-inflicted wrong answer.
 *
 * @param field - the configuration field, for the message.
 * @param template - the template text.
 * @throws Error naming the unknown token.
 */
function assertKnownPlaceholders(field, template) {
  for (const [, token] of template.matchAll(PLACEHOLDER_PATTERN)) {
    if (!TOKEN_KEYS.includes(token)) {
      throw new Error(`${name}: ${field} uses unknown placeholder {${token}}; known tokens are ${TOKEN_KEYS.map((key) => `{${key}}`).join(', ')}`)
    }
  }
}

//#endregion
//#region resolution

/**
 * Substitute `{cacheRoot}`, `{workspaceRoot}`, and `{tmpdir}` in a configured template.
 *
 * @param template - the configured template text.
 * @param tokens - the resolved token values.
 * @returns the expanded text.
 */
export function expand(template, tokens) {
  return template.replace(PLACEHOLDER_PATTERN, (match, token) => (token in tokens ? tokens[token] : match))
}

/**
 * Resolve the cache root for one call.
 *
 * The default anchors to the workspace rather than to the temp directory on purpose. Under the
 * Linux `bwrap` profile `workspace-write` provides an *ephemeral* `/tmp`, so a temp-anchored cache
 * would be discarded between commands and every call would re-download a flake input; the
 * workspace bind is persistent on every backend. The cost of that choice is one ignored directory
 * in the project — add `.dsh/` to `.gitignore` (or `.git/info/exclude` to keep the ignore
 * untracked).
 *
 * @param config - the validated configuration.
 * @param workspaceRoot - the session workspace root, when the policy names one.
 * @returns the absolute cache root for this call.
 */
export function cacheRootFor(config, workspaceRoot) {
  if (config.cacheRoot !== '') {
    return expand(config.cacheRoot, { workspaceRoot: workspaceRoot ?? '', tmpdir: tmpdir() })
  }
  if (workspaceRoot !== undefined && workspaceRoot !== '') return join(workspaceRoot, WORKSPACE_CACHE_PATH)
  return join(tmpdir(), DETACHED_CACHE_DIR)
}

/**
 * Decide whether a resolved spec gets the overlay.
 *
 * @param policy - the spec's sandbox policy, absent for an unconfined executor.
 * @param modes - the configured modes.
 * @returns true when the call is confined under one of the configured modes.
 */
export function appliesTo(policy, modes) {
  return policy !== undefined && policy !== null && modes.includes(policy.mode)
}

/**
 * Build the overlay a resolved spec should receive.
 *
 * Pure except for reading the platform temp directory, so the interesting decisions are testable
 * without a filesystem.
 *
 * @param spec - a resolved {@link ShellExecSpec}.
 * @param config - the validated configuration.
 * @returns the overlay and its cache root, or `undefined` when the call is not overlaid.
 */
export function overlayFor(spec, config) {
  const policy = spec.sandboxPolicy
  if (!appliesTo(policy, config.modes)) return undefined
  const cacheRoot = cacheRootFor(config, policy.workspaceRoot)
  const tokens = { cacheRoot, workspaceRoot: policy.workspaceRoot ?? '', tmpdir: tmpdir() }
  const entries = Object.entries(config.variables).map(([key, template]) => [key, expand(template, tokens)])
  if (entries.length === 0) return undefined
  return { cacheRoot, env: Object.fromEntries(entries) }
}

/**
 * Overlay the configured variables onto a resolved spec.
 *
 * The overlay is merged *under* the spec's own `env`, mirroring `dsh-bash-local`'s treatment of its
 * own `ENV_OVERRIDES`: this plugin supplies a confined default, and a caller that states a value
 * explicitly still wins. Across a chain of decorators that makes the outermost wrapper the one that
 * decides — the usual reading of "last one applied wins".
 *
 * @param spec - a resolved {@link ShellExecSpec}.
 * @param config - the validated configuration.
 * @param logger - the Cordis logger, used only for a cache root that cannot be created.
 * @returns the original spec when it is not overlaid, else a copy carrying the merged `env`.
 */
export function overlaySpec(spec, config, logger) {
  if (spec === null || typeof spec !== 'object') return spec
  const overlay = overlayFor(spec, config)
  if (overlay === undefined) return spec
  if (config.createCacheRoot) ensureCacheRoot(overlay.cacheRoot, logger)
  return { ...spec, env: { ...overlay.env, ...spec.env } }
}

/**
 * Create the cache root, tolerating failure.
 *
 * A failure here is not worth failing the command for: if the directory cannot be created the tool
 * will report the real problem, and a bogus error from this plugin would only obscure it.
 *
 * @param cacheRoot - the expanded cache root.
 * @param logger - the Cordis logger.
 */
function ensureCacheRoot(cacheRoot, logger) {
  try {
    mkdirSync(cacheRoot, { recursive: true })
  } catch (error) {
    logger?.warn(`${name}: cannot create cache root ${cacheRoot}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

//#endregion
//#region skill

/**
 * Split a `SKILL.md` into the registration fields and the body.
 *
 * The file stays the single source of the skill's text, and it stays a valid `SKILL.md` for the
 * filesystem provider as well — which is why the frontmatter is stripped here instead of being
 * handed to the model as part of the body.
 *
 * Only the flat, single-line `key: value` frontmatter this bundle ships is understood. A general
 * YAML document is the filesystem provider's job, not this plugin's.
 *
 * @param text - the raw `SKILL.md` contents.
 * @returns the skill name, description, and body.
 * @throws Error when the frontmatter or a required field is missing.
 */
export function parseSkillFile(text) {
  const frontmatter = FRONTMATTER_PATTERN.exec(text)
  if (frontmatter === null) throw new Error(`${SKILL_PATH} has no YAML frontmatter`)
  const fields = {}
  for (const line of frontmatter[1].split(/\r?\n/u)) {
    const field = FRONTMATTER_FIELD_PATTERN.exec(line)
    if (field !== null) fields[field[1]] = field[2].trim()
  }
  if (fields.name === undefined || fields.description === undefined) {
    throw new Error(`${SKILL_PATH} frontmatter must declare both name and description`)
  }
  return { name: fields.name, description: fields.description, content: text.slice(frontmatter[0].length) }
}

/**
 * Read the bundled skill into a `ctx.skills` registration input.
 *
 * A missing or malformed file is reported and skipped rather than thrown: the decorator is the
 * capability, and a packaging mistake in the documentation should not take it down.
 *
 * @param logger - the Cordis logger.
 * @returns the registration input, or `undefined` when the file cannot be used.
 */
export function loadSkill(logger) {
  try {
    return {
      ...parseSkillFile(readFileSync(SKILL_PATH, 'utf8')),
      source: 'runtime',
      path: SKILL_PATH,
      resourceBase: { kind: 'directory', path: dirname(SKILL_PATH) },
    }
  } catch (error) {
    logger?.warn(`${name}: cannot register the ${SKILL_NAME} skill: ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
}

//#endregion
//#region decoration

/**
 * Install the overlay on a live shell service.
 *
 * `resolve` is wrapped on its *result* and `execute` on its *argument*, because they sit on
 * opposite sides of the spec: enrichment has to happen before the executor reads the spec, and
 * `execute` returns a process handle rather than a spec.
 *
 * Both the "already wrapped" check and the restore path read the own **property descriptor**, never
 * the property value. Cordis serves a service's function properties through a tracing shadow, so
 * `service.resolve !== service.resolve` — two reads are two different function objects, and any
 * identity comparison against a read value can never succeed. A descriptor is the stable view, and
 * it is also exactly what the restore path has to put back: a method inherited from the prototype is
 * installed as an own property and removed again with `delete`, so a decorated service is
 * indistinguishable from an undecorated one after disposal. If something else replaced the method
 * after this plugin wrapped it, the restorer leaves that replacement alone rather than clobbering
 * it.
 *
 * @param service - the live `ctx.shell` service.
 * @param config - the validated configuration.
 * @param logger - the Cordis logger.
 * @returns a disposer that uninstalls every wrapper this call installed.
 */
export function decorateShell(service, config, logger) {
  const restorers = []

  /**
   * Wrap one method, if it is a function and not already this plugin's wrapper.
   *
   * @param method - the method name on the service.
   * @param wrap - builds the wrapper around the current implementation.
   */
  const install = (method, wrap) => {
    const own = Object.getOwnPropertyDescriptor(service, method)
    if (own !== undefined && own.value?.[DECORATED] === true) return
    const original = own?.value ?? service[method]
    if (typeof original !== 'function') return
    const wrapper = wrap(original)
    wrapper[DECORATED] = true
    // `defineProperty` rather than assignment: it installs the helper as a non-enumerable own
    // property (the shape a class method has) and does not route through the traceable proxy's
    // `set` shadow.
    Object.defineProperty(service, method, { value: wrapper, writable: true, configurable: true })
    restorers.push(() => {
      if (Object.getOwnPropertyDescriptor(service, method)?.value !== wrapper) return
      if (own === undefined) delete service[method]
      else Object.defineProperty(service, method, own)
    })
  }

  install('resolve', (original) => function resolve(request) {
    return overlaySpec(original.call(this, request), config, logger)
  })
  install('execute', (original) => function execute(spec) {
    return original.call(this, overlaySpec(spec, config, logger))
  })

  return () => {
    for (const restore of restorers.reverse()) restore()
  }
}

/**
 * Mount the decorator on `ctx.shell`, and the bundled skill when the skills seam is present.
 *
 * @param ctx - plugin context; `shell` is injected, so the service is present.
 * @param config - the plugin's parsed configuration.
 * @throws Error when the configuration cannot mean what it says.
 */
export function apply(ctx, config) {
  validateConfig(config)
  ctx.effect(() => decorateShell(ctx.shell, config, ctx.logger), `${name}: overlay confined shell calls`)

  // `ctx.inject` rather than a hard dependency: a profile without the skills seam keeps working, and
  // the effect ties the registration's lifetime to this plugin.
  ctx.inject(['skills'], (skillsCtx) => {
    skillsCtx.effect(() => {
      const skill = loadSkill(skillsCtx.logger)
      return skill === undefined ? undefined : skillsCtx.skills.register(skill)
    }, `${name}: register the ${SKILL_NAME} skill`)
  })
}

//#endregion
