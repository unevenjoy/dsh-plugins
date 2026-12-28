/**
 * Mirror the context window an LM Studio server really loaded into the
 * `llm-pi-ai` route that DSH declared.
 *
 * ## Why
 *
 * DSH resolves the usable context every request from the adapter, and the
 * pi-ai adapter answers from configuration only:
 * `entry.contextWindow ?? base?.contextWindow ?? defaultContextWindow`, where
 * the fallback is 1,000,000. A local server loads a model with its own
 * `loaded_context_length` (LM Studio shows it in `/api/v0/models`), so without
 * this plugin the route claims a million tokens while the server has, say,
 * 32,768. Everything the harness computes from that number is then wrong:
 *
 * - the compaction threshold `floor(min(W × thresholdRatio, W − O − headroom))`
 *   never fires, so history is never condensed;
 * - the context-pressure surface reports a fill level nobody will reach;
 * - overflow recovery is the only line of defence, and its retention budget is
 *   also derived from the inflated `W`, so the retried request can overflow
 *   again and exhaust `maxOverflowRetries`.
 *
 * LM Studio discloses the truth: `GET /api/v0/models` reports `loaded_context_length`
 * for every model whose `state` is `loaded` (webfetch it with
 * `curl -s http://127.0.0.1:1234/api/v0/models`). This plugin polls that
 * endpoint for each configured provider whose `baseURL` is loopback, and writes
 * back `contextWindow` plus a matching output cap — the same settings document
 * the Models page writes, through `ctx.configEditor`, so no hand-maintained
 * number can drift from reality.
 *
 * ## Output cap
 *
 * A window alone is not enough. Compaction requires
 * `W − O − headroom > 0`, where `O` is the request's output reservation, and a
 * server asked for more output tokens than its window leaves dies before it
 * writes anything. The plugin therefore also lowers `maxTokens` to at most a
 * quarter of the loaded window (never below 512, never above the 8192 a local
 * coding agent needs), so an 8k window gets 2048 output tokens instead of an
 * impossible 8192.
 *
 * ## When it writes
 *
 * The edit goes through the loader's ordinary reconciliation of that one row,
 * the path the Web Models page already uses while sessions are running: an
 * in-flight request keeps the adapter it resolved, so the next request sees the
 * new window. Writes are rate limited to one per minute, because a mismatch is
 * repaired once and a second write within the same minute would only churn the
 * profile patch.
 *
 * An earlier revision skipped writes while any session held an open turn. That
 * gate is wrong for a durable log: a turn interrupted by an application exit
 * never records `turn/end`, so its projection stays open forever and the
 * plugin stops syncing for the whole process.
 *
 * The plugin is inert where the service seams are absent (headless, SDK): the
 * `configEditor` injection simply never fires.
 *
 * @module local-context-sync
 */

/** Cordis plugin name. */
export const name = 'local-context-sync'

/** Hard ceiling for the synced output reservation. */
export const MAX_TOKENS_CAP = 8192

/** Window fraction kept as output reservation before the absolute cap. */
export const MAX_TOKENS_RATIO = 0.25

/** Floor for the synced output reservation. */
export const MIN_MAX_TOKENS = 512

/** Poll period; a local HTTP call, so this is deliberately slow. */
export const POLL_MS = 8000

/** Minimum spacing between two settings writes. */
export const MIN_WRITE_INTERVAL_MS = 60_000

/** Probe budget for a server that is not running (the usual case). */
export const PROBE_TIMEOUT_MS = 1500

/** Profile row that owns the provider catalog. */
export const ENTRY_ID = 'llm-pi-ai'

/**
 * Resolve the server origin an LM Studio native API lives on.
 * @param baseURL - the OpenAI-compatible base URL, `…/v1` in practice.
 * @returns the origin, or undefined when the value is not an absolute URL.
 */
export function endpointOrigin(baseURL) {
  if (typeof baseURL !== 'string' || baseURL.length === 0) return undefined
  try {
    return new URL(baseURL).origin
  } catch {
    return undefined
  }
}

/**
 * Whether a host name addresses the local machine.
 * @param hostname - URL host name.
 * @returns true for loopback spellings only.
 */
export function isLoopback(hostname) {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1' || hostname === '[::1]'
}

/**
 * Read the loaded context windows from one LM Studio native API.
 * @param origin - server origin, without a trailing slash.
 * @param signal - cancellation budget for the whole probe.
 * @returns model id → loaded context length for models the server has loaded.
 */
export async function loadedWindows(origin, signal) {
  const response = await fetch(`${origin}/api/v0/models`, { signal })
  if (!response.ok) return new Map()
  const body = await response.json()
  const rows = Array.isArray(body?.data) ? body.data : []
  const loaded = new Map()
  for (const row of rows) {
    const window = Number(row?.loaded_context_length)
    if (row?.state !== 'loaded' || !Number.isInteger(window) || window <= 0) continue
    if (typeof row?.id !== 'string' || row.id.length === 0) continue
    loaded.set(row.id, window)
  }
  return loaded
}

/**
 * Resolve the output reservation for one loaded window.
 *
 * A pure function of the window on purpose: deriving it from the current value
 * would ratchet, because each sync writes the minimum of the old value and the
 * quarter window. A model loaded once at 8k would then stay capped at 2048 even
 * after the server starts loading 32k.
 *
 * @param window - the context window the server really loaded.
 * @returns a reservation that leaves the window usable for messages.
 */
export function outputReservation(window) {
  const quarter = Math.floor(window * MAX_TOKENS_RATIO)
  return Math.max(MIN_MAX_TOKENS, Math.min(MAX_TOKENS_CAP, quarter))
}

/**
 * Apply loaded windows to the provider catalog.
 *
 * Pure and idempotent: it returns undefined when every loaded model already
 * states the window and reservation it should, so a poll that changes nothing
 * never touches the settings document.
 *
 * @param config - the live `llm-pi-ai` config.
 * @param loadedByProvider - provider id → (model id → loaded window).
 * @returns the next config, or undefined when nothing needs to change.
 */
export function mergeWindows(config, loadedByProvider) {
  const providers = { ...(config?.providers ?? {}) }
  let changed = false
  for (const [providerId, loaded] of Object.entries(loadedByProvider)) {
    const provider = providers[providerId]
    if (provider === undefined || provider === null || loaded.size === 0) continue
    const existing = Array.isArray(provider.models) ? provider.models : []
    const models = existing.map(model => ({ ...model }))
    const fallback = positive(provider.defaultMaxTokens) ?? MAX_TOKENS_CAP
    let providerChanged = false
    for (const [modelId, window] of loaded) {
      const index = models.findIndex(model => model?.id === modelId)
      const reservation = outputReservation(window)
      if (index < 0) {
        models.push({ id: modelId, name: modelId, contextWindow: window, maxTokens: reservation })
        providerChanged = true
        continue
      }
      const model = models[index]
      if (model.contextWindow !== window) {
        model.contextWindow = window
        providerChanged = true
      }
      if (model.maxTokens !== reservation) {
        model.maxTokens = reservation
        providerChanged = true
      }
    }
    if (!providerChanged) continue
    providers[providerId] = { ...provider, models }
    changed = true
  }
  return changed ? { ...config, providers } : undefined
}

/**
 * Commit one settings edit outside HMR's transaction context.
 *
 * `configEditor.edit()` serializes through `ctx.hmr.runExclusive()`, which
 * rejects when the caller already runs inside a transaction
 * ("HMR transactions cannot be nested"). A timer scheduled while this plugin
 * was mounted *by* a recomposition inherits that async-local transaction, so a
 * bare call would fail on every tick. HMR starts its own configuration
 * watchers outside the transaction the same way (`executing.exit(…)`), and the
 * loader commits volatile-only changes in place, so the edit neither nests nor
 * restarts the adapter.
 *
 * @param ctx - plugin context, used to reach the optional HMR service.
 * @param edit - the serialized edit to run.
 * @returns the edit's settled result.
 */
function outsideTransaction(ctx, edit) {
  const executing = ctx.get('hmr')?.executing
  return typeof executing?.exit === 'function' ? executing.exit(edit) : edit()
}

/** Timestamp of the last settings write, for the rate limit. */
let lastWriteAt = 0

/** Narrow a possibly absent number to a positive one. */
function positive(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

/**
 * Collect loaded windows for every loopback provider of one config.
 * @param config - the live `llm-pi-ai` config.
 * @returns provider id → (model id → loaded window); empty when no server answers.
 */
async function probeProviders(config) {
  const loadedByProvider = {}
  for (const [providerId, provider] of Object.entries(config?.providers ?? {})) {
    const origin = endpointOrigin(provider?.baseURL)
    if (origin === undefined) continue
    if (!isLoopback(new URL(origin).hostname)) continue
    try {
      const loaded = await loadedWindows(origin, AbortSignal.timeout(PROBE_TIMEOUT_MS))
      if (loaded.size > 0) loadedByProvider[providerId] = loaded
    } catch {
      // A server that is not running is the normal state, not a failure.
    }
  }
  return loadedByProvider
}

/**
 * One poll: probe, compare, and apply when the harness is idle.
 * @param ctx - the injected context holding the services below.
 * @param logger - Cordis logger for applied and rejected updates.
 */
async function syncOnce(ctx, logger) {
  if (process.env.DSH_LOCAL_CONTEXT_SYNC === 'off') return
  if (Date.now() - lastWriteAt < MIN_WRITE_INTERVAL_MS) return
  const editor = ctx.get('configEditor')
  if (editor === undefined) return
  const entry = editor.entries().find(candidate => candidate.options?.id === ENTRY_ID)
  if (entry === undefined) return
  const config = entry.options?.config ?? {}
  const loadedByProvider = await probeProviders(config)
  if (Object.keys(loadedByProvider).length === 0) return
  if (mergeWindows(config, loadedByProvider) === undefined) return
  await outsideTransaction(ctx, () => editor.edit(entry, current => mergeWindows(current, loadedByProvider) ?? current))
  lastWriteAt = Date.now()
  const summary = Object.entries(loadedByProvider)
    .map(([providerId, loaded]) => `${providerId}: ${[...loaded].map(([id, window]) => `${id}=${window}`).join(', ')}`)
    .join('; ')
  logger?.info?.(`local-context-sync: applied ${summary}`)
}

/**
 * Mount the poller.
 * @param ctx - plugin context; every service below is injected.
 */
export function apply(ctx) {
  ctx.inject(['std:timer', 'configEditor'], child => {
    const logger = child.logger
    child.effect(() => child.std.timer.interval(() => {
      void syncOnce(child, logger).catch((error) => {
        logger?.warn?.(`local-context-sync: ${error instanceof Error ? error.message : String(error)}`)
      })
    }, POLL_MS))
  })
}
