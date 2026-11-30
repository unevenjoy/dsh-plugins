/**
 * Tavily-backed web search provider for the DeepSeek Harness.
 *
 * Registers a `ctx.web` search provider under the id `tavily`. One search is one
 * plain HTTPS call to Tavily's `/search` endpoint — no auxiliary model turn, unlike
 * the shipped `deepseek-official` provider — so it is cheap in both latency and tokens.
 *
 * The wire format and the `fetch` client are provider-private; this plugin does not
 * use `ctx.llm` and does not register a fetch provider (`web-fetch-http` already owns
 * that leg and is provider-neutral).
 *
 * @module dsh-web-search-tavily
 */
import { launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { WebError } from '@deepseek-ai/dsh-web'
import z from '@deepseek-ai/schemastery'

//#region constants

/** Stable id this provider registers under; pin it with `web.searchProvider`. */
export const TAVILY_PROVIDER_ID = 'tavily'

/** Default API root; `/search` is appended. */
export const TAVILY_DEFAULT_BASE_URL = 'https://api.tavily.com'

/** Default credential reference resolved for every search. */
export const TAVILY_DEFAULT_API_KEY_ENV = 'TAVILY_API_KEY'

/** Default Tavily `search_depth`; `advanced` costs more credits and returns richer snippets. */
export const TAVILY_DEFAULT_SEARCH_DEPTH = 'basic'

/** Default Tavily `topic`. */
export const TAVILY_DEFAULT_TOPIC = 'general'

/** Default per-search wall-clock budget, in milliseconds. */
export const TAVILY_DEFAULT_TIMEOUT_MS = 30_000

/** Tavily's own upper bound on `max_results`. */
export const TAVILY_MAX_RESULTS_LIMIT = 20

/** Tavily's default result count when the caller expresses no preference. */
export const TAVILY_DEFAULT_MAX_RESULTS = 5

/** Attribution header sent on every request. Bump with the package version. */
const USER_AGENT = 'dsh-web-search-tavily/0.1.0'

/** Optional API-root override, resolved from the launching environment. */
const TAVILY_BASE_URL_ENV = 'TAVILY_BASE_URL'

/**
 * The credential-reference grammar, mirrored from the `REF_PATTERN` in
 * `@deepseek-ai/dsh-credentials`.
 *
 * That package exports `credentialRef()`/`isCredentialRefName()` but not the `RegExp`, and
 * applying it in the schema rather than only at search time matters: an invalid `apiKeyEnv`
 * must fail the profile load with a config error, not surface later as a `TypeError` thrown
 * out of `available()` during provider selection.
 */
const CREDENTIAL_REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

//#endregion
//#region helpers

/** True for a positive integer, the shape Tavily accepts for counts and budgets. */
function isPositiveInteger(value) {
  return Number.isInteger(value) && value > 0
}

/** Strip trailing slashes so `baseURL` + `/search` never doubles a separator. */
function trimTrailingSlashes(value) {
  return value.replace(/\/+$/u, '')
}

/**
 * Resolve the `/search` endpoint from a configured API root.
 *
 * A root that already names `/search` is accepted as-is, so both
 * `https://api.tavily.com` and `https://api.tavily.com/search` work.
 *
 * @param baseURL - the configured API root.
 * @returns the absolute search endpoint.
 */
export function searchEndpoint(baseURL) {
  const root = trimTrailingSlashes(baseURL)
  return root.endsWith('/search') ? root : `${root}/search`
}

/** True for a `fetch`/`AbortSignal` abort. */
function isAbortError(error) {
  return error instanceof DOMException && error.name === 'AbortError'
}

/** Throw the provider's stable cancellation error when the caller already aborted. */
function throwIfAborted(signal) {
  if (signal?.aborted === true) throw searchAborted(signal)
}

/** Build the provider's stable cancellation error while retaining the caller's reason. */
function searchAborted(signal, fallback) {
  return new WebError('Tavily search aborted', 'WEB_ABORTED', {
    cause: signal?.aborted === true ? signal.reason : fallback,
  })
}

/**
 * Add endpoint recovery instructions to a failure that happened after dispatch began.
 *
 * Mirrors the first-party provider's contract: the model must never choose or change the
 * endpoint, so the message names the endpoint and tells the model to guide the *user*.
 *
 * @param endpoint - the endpoint this search dispatched to.
 * @param message - the failure text.
 * @param cause - the original error, when one exists.
 * @returns the error to throw.
 */
function searchEndpointError(endpoint, message, cause) {
  return new WebError(
    `${message}\n\nThe Tavily web search request used endpoint ${JSON.stringify(endpoint)}. `
      + 'Search endpoint configuration is separate from chat. If that endpoint is not intended, guide the user to change '
      + `\`web-search-tavily.baseURL\` in the profile patch (or export ${TAVILY_BASE_URL_ENV}). Only the user should choose or change the endpoint.`,
    'WEB_PROVIDER_ERROR',
    cause === undefined ? undefined : { cause },
  )
}

/**
 * Race an asynchronous credential preflight against caller cancellation.
 *
 * @param operation - the preflight to run.
 * @param signal - the surrounding search's cancellation signal.
 * @returns the preflight's value.
 * @throws {WebError} `WEB_ABORTED` when the caller cancels first.
 */
function abortable(operation, signal) {
  if (signal === undefined) return operation
  if (signal.aborted) return Promise.reject(searchAborted(signal))
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(searchAborted(signal))
    signal.addEventListener('abort', onAbort, { once: true })
    operation.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(new Error(String(error).replace(/^Error: /u, ''), { cause: error }))
      },
    )
  })
}

/**
 * Run one credential resolver under the search's cancellation signal.
 *
 * @param resolve - the resolver; a synchronous throw is mapped like a rejection.
 * @param signal - abort signal for the surrounding search.
 * @returns the resolved credential, or `undefined` when none is configured.
 * @throws {WebError} `WEB_ABORTED` on cancellation, `WEB_PROVIDER_ERROR` when the resolver fails.
 */
async function resolveCredential(resolve, signal) {
  throwIfAborted(signal)
  try {
    return await abortable(resolve(), signal)
  } catch (error) {
    if (signal?.aborted === true || isAbortError(error)) throw searchAborted(signal, error)
    throw new WebError(`Tavily search credential resolution failed: ${String(error)}`, 'WEB_PROVIDER_ERROR', { cause: error })
  }
}

/**
 * Build a fetch signal that carries the caller's cancellation *and* a provider-owned
 * deadline, while keeping the two distinguishable so the failure is reported correctly.
 *
 * @param signal - the caller's signal, when present.
 * @param timeoutMs - the provider's wall-clock budget.
 * @returns the derived signal plus its expiry probe and cleanup.
 */
function createSearchDeadline(signal, timeoutMs) {
  const controller = new AbortController()
  let expired = false
  const onAbort = () => controller.abort(signal?.reason)
  if (signal !== undefined) {
    if (signal.aborted) controller.abort(signal.reason)
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  const timer = setTimeout(() => {
    expired = true
    controller.abort(new Error('Tavily search deadline exceeded'))
  }, timeoutMs)
  // Never let the deadline alone keep a one-shot process alive.
  if (typeof timer.unref === 'function') timer.unref()
  return {
    signal: controller.signal,
    /** True once the provider's own deadline fired (as opposed to a caller abort). */
    expired: () => expired,
    dispose() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    },
  }
}

//#endregion
//#region request and response mapping

/** Clamp a requested result count into Tavily's accepted range. */
function clampMaxResults(value, fallback) {
  const wanted = isPositiveInteger(value) ? value : fallback
  return Math.min(Math.max(wanted, 1), TAVILY_MAX_RESULTS_LIMIT)
}

/**
 * Build the secret-free `POST /search` body for one search.
 *
 * Absent optional knobs are omitted rather than sent empty, so the request the model
 * pays for is exactly the one the user configured.
 *
 * @param request - the seam's search request (`query`, optional `maxResults`).
 * @param options - the resolved provider options for this operation.
 * @returns the JSON body to send.
 */
export function buildSearchBody(request, options) {
  return {
    query: request.query,
    search_depth: options.searchDepth,
    topic: options.topic,
    max_results: clampMaxResults(request.maxResults, options.maxResults),
    include_answer: options.includeAnswer,
    ...(options.includeDomains.length === 0 ? {} : { include_domains: options.includeDomains }),
    ...(options.excludeDomains.length === 0 ? {} : { exclude_domains: options.excludeDomains }),
    ...(options.timeRange === undefined ? {} : { time_range: options.timeRange }),
    ...(options.days === undefined ? {} : { days: options.days }),
  }
}

/**
 * Map a Tavily `/search` response onto the seam's normalized result.
 *
 * Tavily returns `results[]` with `url`, `title`, `content`, `score`, and sometimes
 * `published_date`; `content` is the snippet. The optional synthesized answer becomes the
 * seam's `content`, which `dsh-tool-web` renders above the source list. Duplicate URLs are
 * collapsed (Tavily can repeat a URL across a broad query), first occurrence winning.
 *
 * The web service owns the final `maxResults` truncation, so `truncated` is always `false` here.
 *
 * @param payload - the parsed `/search` response body.
 * @returns the normalized result.
 * @throws {WebError} when the body does not carry a results array.
 */
export function mapTavilyResponse(payload) {
  const raw = payload?.results
  if (!Array.isArray(raw)) {
    throw new WebError('Tavily returned a response without a results array', 'WEB_PROVIDER_ERROR')
  }
  const seen = new Set()
  const sources = []
  for (const item of raw) {
    const url = typeof item?.url === 'string' ? item.url : ''
    if (url.length === 0 || seen.has(url)) continue
    seen.add(url)
    sources.push({
      url,
      ...(typeof item.title === 'string' && item.title.length > 0 ? { title: item.title } : {}),
      ...(typeof item.content === 'string' && item.content.length > 0 ? { snippet: item.content } : {}),
      ...(typeof item.published_date === 'string' && item.published_date.length > 0
        ? { publishedAt: item.published_date }
        : {}),
    })
  }
  const answer = typeof payload.answer === 'string' && payload.answer.length > 0 ? payload.answer : undefined
  return {
    ...(answer === undefined ? {} : { content: answer }),
    sources,
    truncated: false,
  }
}

//#endregion
//#region provider

/**
 * The Tavily-backed search provider.
 *
 * `available()` reports only structural usability. A missing API key is deliberately *not*
 * an availability failure: the seam would then raise `WEB_PROVIDER_CONFIGURED_UNAVAILABLE`,
 * whereas per-call resolution yields `WEB_PROVIDER_CREDENTIAL_MISSING` with instructions the
 * model can relay. This mirrors the first-party provider, and keeps a key rotation or a
 * newly stored credential effective without re-registering the provider.
 */
export class TavilySearchProvider {
  id = TAVILY_PROVIDER_ID

  /**
   * @param resolveOptions - the options for the NEXT operation, snapshotted once at each
   *   operation's entry so one search never mixes two configurations. A thunk rather than a
   *   value because the profile patch can change between searches.
   */
  constructor(resolveOptions) {
    this.resolveOptions = resolveOptions
  }

  /** Whether the configured transport is usable at all. */
  available() {
    const options = this.resolveOptions()
    return URL.canParse(options.baseURL) && isPositiveInteger(options.timeoutMs)
  }

  /**
   * Run one search.
   *
   * @param request - the query and optional result limit.
   * @param signal - optional caller cancellation signal.
   * @returns the normalized result, capped to `request.maxResults` by the seam.
   * @throws {WebError} `WEB_ABORTED` on cancellation, `WEB_PROVIDER_CREDENTIAL_MISSING`
   *   without a key, `WEB_PROVIDER_ERROR` for transport, HTTP, and body failures.
   */
  async search(request, signal) {
    const options = this.resolveOptions()
    const endpoint = searchEndpoint(options.baseURL)
    const apiKey = await this.apiKey(options, signal)
    throwIfAborted(signal)
    const body = buildSearchBody(request, options)
    throwIfAborted(signal)

    const deadline = createSearchDeadline(signal, options.timeoutMs)
    let response
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        redirect: 'error',
        headers: {
          authorization: `Bearer ${apiKey}`,
          'content-type': 'application/json',
          accept: 'application/json',
          'user-agent': USER_AGENT,
        },
        body: JSON.stringify(body),
        signal: deadline.signal,
      })
    } catch (error) {
      if (signal?.aborted === true) throw searchAborted(signal, error)
      if (deadline.expired()) {
        throw searchEndpointError(endpoint, `Tavily search timed out after ${options.timeoutMs} ms`)
      }
      if (isAbortError(error)) throw searchAborted(signal, error)
      throw searchEndpointError(endpoint, `Tavily search request failed: ${String(error)}`, error)
    } finally {
      deadline.dispose()
    }

    if (!response.ok) {
      const status = response.status
      let message = `Tavily API error (HTTP ${status})`
      try {
        const parsed = await response.json()
        const detail = typeof parsed?.detail === 'string'
          ? parsed.detail
          : typeof parsed?.error === 'string'
            ? parsed.error
            : parsed?.error?.message ?? parsed?.message
        if (detail !== undefined && String(detail).length > 0) message += `: ${String(detail)}`
      } catch (error) {
        if (signal?.aborted === true) throw searchAborted(signal, error)
        if (isAbortError(error)) throw searchAborted(signal, error)
      }
      throw searchEndpointError(endpoint, `${message}${httpStatusGuidance(status, options)}`)
    }

    try {
      return mapTavilyResponse(await response.json())
    } catch (error) {
      if (signal?.aborted === true) throw searchAborted(signal, error)
      if (isAbortError(error)) throw searchAborted(signal, error)
      throw searchEndpointError(
        endpoint,
        error instanceof WebError ? error.message : `Tavily returned an unprocessable response body: ${String(error)}`,
        error,
      )
    }
  }

  /**
   * Resolve one operation's API key without retaining it on the provider.
   *
   * @param options - the caller's snapshot, so the key and the endpoint it is sent to come
   *   from one configuration.
   * @param signal - abort signal for the surrounding search.
   * @returns the resolved key.
   * @throws {WebError} `WEB_PROVIDER_CREDENTIAL_MISSING` when no source yields one.
   */
  async apiKey(options, signal) {
    throwIfAborted(signal)
    if (options.apiKey !== undefined && options.apiKey.length > 0) return options.apiKey
    const { resolveApiKey } = options
    const resolved = resolveApiKey === undefined ? undefined : await resolveCredential(resolveApiKey, signal)
    if (resolved !== undefined && resolved.length > 0) return resolved
    throw new WebError(
      `Tavily search has no API key for "${options.apiKeyEnv ?? TAVILY_DEFAULT_API_KEY_ENV}". `
        + `Export ${options.apiKeyEnv ?? TAVILY_DEFAULT_API_KEY_ENV} in the environment that launches dsh, store it through the `
        + 'credentials service, or set a literal "apiKey" in the web-search-tavily config.',
      'WEB_PROVIDER_CREDENTIAL_MISSING',
    )
  }
}

/**
 * Human guidance appended to an HTTP failure, by status.
 *
 * Deliberately conservative: only statuses whose meaning is unambiguous across Tavily's API
 * get specific advice; everything else keeps the provider's own message.
 *
 * @param status - the HTTP status.
 * @param options - the resolved options, used to name the configured credential reference.
 * @returns extra guidance, possibly empty.
 */
function httpStatusGuidance(status, options) {
  if (status === 401 || status === 403) {
    return `\n\nTavily rejected the credential used for this search. The user should check that ${
      options.apiKeyEnv ?? TAVILY_DEFAULT_API_KEY_ENV
    } (or the literal "apiKey" in the web-search-tavily config) holds a valid Tavily API key.`
  }
  if (status === 429) {
    return '\n\nTavily rate-limited this search. Retrying immediately will fail the same way; the user should wait or check the account plan quota.'
  }
  return ''
}

//#endregion
//#region plugin

/** Cordis plugin name used by loader diagnostics. */
export const name = 'web-search-tavily'

/** The web seam this provider registers into. */
export const inject = ['web']

/** Search-depth values Tavily accepts. */
const SEARCH_DEPTHS = ['basic', 'advanced', 'fast', 'ultra-fast']

/** Topic values Tavily accepts. */
const TOPICS = ['general', 'news', 'finance']

/** `time_range` values Tavily accepts. */
const TIME_RANGES = ['day', 'week', 'month', 'year']

/**
 * Plugin configuration.
 *
 * Everything has a default, so an empty config entry is a working provider the moment
 * `TAVILY_API_KEY` exists in the environment.
 *
 * The `.volatile()` marker is load-bearing, not decoration: `@deepseek-ai/dsh-settings`
 * builds an editable form from exactly the fields whose nearest ancestor is `.volatile()`,
 * and that form is what registers the `web-search-tavily` settings namespace the browser
 * page binds to. Marking a field volatile is therefore the promise "this plugin ships a
 * control for it" — see `lib/client.js`, and the note above the non-volatile group below.
 */
export const Config = z.object({
  apiKeyEnv: z.string().role('credential-ref').pattern(CREDENTIAL_REF_PATTERN).default(TAVILY_DEFAULT_API_KEY_ENV).volatile().description(
    'Credential reference resolved for each search through `ctx.credentials`, or from the launching environment when that service is absent.',
  ),
  baseURL: z.string().default(TAVILY_DEFAULT_BASE_URL).volatile().description(
    `Tavily API root; \`/search\` is appended. Falls back to $${TAVILY_BASE_URL_ENV}.`,
  ),
  searchDepth: z.union(SEARCH_DEPTHS.map((value) => z.const(value))).default(TAVILY_DEFAULT_SEARCH_DEPTH).volatile().description(
    'Tavily `search_depth`. `advanced` returns richer snippets and costs more credits per search.',
  ),
  topic: z.union(TOPICS.map((value) => z.const(value))).default(TAVILY_DEFAULT_TOPIC).volatile().description(
    'Tavily `topic`. `news` and `finance` narrow the index.',
  ),
  includeAnswer: z.union([z.boolean(), z.const('basic'), z.const('advanced')]).default('basic').volatile().description(
    'Tavily `include_answer`: a short synthesized answer rendered above the source list. `false` disables it.',
  ),
  maxResults: z.number().step(1).min(1).max(TAVILY_MAX_RESULTS_LIMIT).default(TAVILY_DEFAULT_MAX_RESULTS).volatile().description(
    'Result count requested from Tavily when the caller expresses no preference. The seam still caps the final list.',
  ),
  timeoutMs: z.number().step(1).min(1).default(TAVILY_DEFAULT_TIMEOUT_MS).volatile().description(
    'Per-search wall-clock budget, in milliseconds, enforced by the provider.',
  ),

  // ── fields this plugin deliberately leaves non-volatile ─────────────────────
  //
  // A non-volatile field still *works* — it is read normally and can be set from the profile
  // patch — it simply has no live-editable form and therefore no settings-page control. These
  // are either free-form (a domain list needs an array editor, not a text box) or niche enough
  // that a control would add clutter. If you add a control for one, mark it `.volatile()` in
  // the same change, or the page will not be able to write it.
  apiKey: z.string().role('secret').default('').description(
    'Literal Tavily API key. Prefer the settings page, which writes the credential store instead; a non-empty literal here wins over every other source.',
  ),
  timeRange: z.union(TIME_RANGES.map((value) => z.const(value))).description(
    'Optional Tavily `time_range` recency filter.',
  ),
  days: z.number().step(1).min(1).description(
    'Optional Tavily `days` window. Tavily honours it for `topic: news`; other topics may reject the request.',
  ),
  includeDomains: z.array(z.string()).default([]).description('Restrict results to these domains.'),
  excludeDomains: z.array(z.string()).default([]).description('Drop results from these domains.'),
})

/**
 * Read one configuration field from the live configuration object.
 *
 * The two shapes appear in the *same* object and both must be handled. A `.volatile()` field
 * arrives as a live reference read through `.get()`, which is the whole point of the marker: a
 * settings-page write reaches the next search without re-registering the provider. A non-volatile
 * field arrives as a plain value. This plugin marks only the fields its settings page can write, so
 * it has some of each — reading a reference as a string throws at load time, and calling `.get()`
 * on a plain string does too.
 *
 * @param value - a configuration field, either shape.
 * @returns the current value.
 */
function readConfig(value) {
  return value !== undefined && typeof value.get === 'function' ? value.get() : value
}

/**
 * Project the plugin's configuration into the options the provider serves its next search with.
 *
 * Environment fallbacks stay here rather than in the provider: every value the provider reads
 * is already fully defaulted. Called once per search, so every value is re-read from the live
 * configuration and a settings edit takes effect on the next search.
 *
 * @param ctx - plugin context supplying the credential and environment planes.
 * @param config - the currently authoritative configuration.
 * @returns options for one search.
 */
export function resolveOptions(ctx, config) {
  const apiKeyEnv = credentialRef(readConfig(config.apiKeyEnv))
  const literalApiKey = readConfig(config.apiKey)
  const literal = literalApiKey !== undefined && literalApiKey.length > 0 ? literalApiKey : undefined
  const baseURL = readConfig(config.baseURL)
  const timeRange = readConfig(config.timeRange)
  const days = readConfig(config.days)
  return {
    ...(literal === undefined ? {} : { apiKey: literal }),
    resolveApiKey: async () => {
      const credentials = ctx.get('credentials')
      if (credentials !== undefined) return (await credentials.resolve(apiKeyEnv))?.value
      const ambient = launchEnvironmentOf(ctx).get(apiKeyEnv)
      return ambient !== undefined && ambient.value.length > 0 ? ambient.value : undefined
    },
    apiKeyEnv,
    baseURL: baseURL ?? launchEnvironmentOf(ctx).get(TAVILY_BASE_URL_ENV)?.value ?? TAVILY_DEFAULT_BASE_URL,
    searchDepth: readConfig(config.searchDepth),
    topic: readConfig(config.topic),
    includeAnswer: readConfig(config.includeAnswer),
    maxResults: readConfig(config.maxResults),
    timeRange,
    days,
    includeDomains: readConfig(config.includeDomains) ?? [],
    excludeDomains: readConfig(config.excludeDomains) ?? [],
    timeoutMs: readConfig(config.timeoutMs),
  }
}

/**
 * Settings namespace this provider's page edits.
 *
 * `@deepseek-ai/dsh-settings` keys a form by the **profile entry id**, so this constant must
 * match the `id` of the entry that inserts this plugin. The browser half spells the same
 * string literally (a client package must not import a Host package), and the two are
 * asserted against each other in `test/settings.test.mjs`.
 */
export const SETTINGS_NAMESPACE = 'web-search-tavily'

/**
 * Fields the Plugins page offers a control for — exactly the `.volatile()` ones.
 *
 * `@deepseek-ai/dsh-settings` derives an automatic form from the schema, and that generic form
 * renders every volatile field as a free-text box. That is right for `baseURL` and
 * `apiKeyEnv`, and wrong for the rest: `searchDepth`/`topic`/`includeAnswer` are enumerations
 * a user should pick from, and a bare text box would reject every value the schema does not
 * list. So this plugin sets `auto: false` and ships its own controls — which makes this list
 * the contract between the two halves: mark a field `.volatile()` only when it appears here.
 */
export const SETTINGS_PAGE_FIELDS = Object.freeze([
  'apiKeyEnv',
  'baseURL',
  'searchDepth',
  'topic',
  'includeAnswer',
  'maxResults',
  'timeoutMs',
])

/**
 * Register the Tavily search provider with `ctx.web`.
 *
 * The Settings integration is deliberately optional: it runs in a child fiber created only
 * when a `settings` service exists, so a composition without Settings (headless, SDK, a bare
 * profile) loads this plugin unchanged. `configure({ auto: false })` suppresses the generic
 * page, because `lib/client.js` ships a purpose-built one for the same namespace.
 *
 * @param ctx - plugin context; `web` is injected.
 * @param config - the plugin's parsed configuration.
 */
export function apply(ctx, config) {
  ctx.web.registerSearchProvider(new TavilySearchProvider(() => resolveOptions(ctx, config)))
  ctx.inject(['settings'], (settingsCtx) => {
    settingsCtx.effect(
      () => settingsCtx.settings.configure({ auto: false }, settingsCtx.fiber),
      'web-search-tavily: own the Plugins page',
    )
  })
}

//#endregion
