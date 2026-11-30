/**
 * Provider tests.
 *
 * These import the real seal classes from the harness checkout materialized by
 * `scripts/extract-dsh-checkout.mjs` (`WebError`, the `Config` schema, `credentialRef`), so a
 * wrong error code, a bad schema shape, or an invalid credential reference fails here rather
 * than at runtime. Only `fetch` is stubbed.
 */
import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'

import { WebError } from '@deepseek-ai/dsh-web'

import {
  Config,
  TAVILY_DEFAULT_API_KEY_ENV,
  TAVILY_MAX_RESULTS_LIMIT,
  TavilySearchProvider,
  apply,
  buildSearchBody,
  inject,
  mapTavilyResponse,
  name,
  resolveOptions,
  searchEndpoint,
} from '../lib/index.js'

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

/**
 * A plugin context exposing only the services this plugin reads.
 *
 * @param options - the credential and environment planes to expose.
 * @returns a stand-in for the Cordis context.
 */
function fakeCtx({ credentials, environment } = {}) {
  return {
    get(service) {
      if (service === 'credentials') return credentials
      if (service === 'launchEnvironment') return environment
      return undefined
    },
  }
}

/** An environment snapshot exposing one variable, in the shape `launchEnvironmentOf` returns. */
function fakeEnvironment(values) {
  return { get: (variable) => (variable in values ? { value: values[variable] } : undefined) }
}

/**
 * A plugin context exposing just enough for `apply` to run.
 *
 * @param registered - collects the search providers the plugin registers.
 * @param services - the services the injected child should see; omit to model a composition that
 *   never provides `settings`.
 * @returns the context.
 */
function fakePluginContext(registered, services) {
  const ctx = {
    web: { registerSearchProvider: (provider) => registered.push(provider) },
    requestedServices: [],
    childFired: false,
    inject(names, callback) {
      ctx.requestedServices.push(names)
      if (services === undefined) return
      ctx.childFired = true
      callback({
        ...services,
        effect: (register) => register(),
        fiber: {},
      })
    },
  }
  return ctx
}

/**
 * Read one configuration field, unwrapping a `.volatile()` live reference.
 *
 * A `.volatile()` field is handed over as a reference with `.get()` so a settings write reaches the
 * next operation without re-registering the plugin; a non-volatile field is a plain value. Both
 * shapes sit in the same object, so assertions have to unwrap uniformly.
 */
function valueOf(field) {
  return field !== undefined && typeof field.get === 'function' ? field.get() : field
}

/**
 * Resolve every field of a `Config(...)` result to its current value.
 *
 * @param config - the live configuration object.
 * @returns plain values keyed as the schema declares them.
 */
function resolvedConfig(config) {
  return Object.fromEntries(Object.entries(config).map(([key, field]) => [key, valueOf(field)]))
}

/**
 * Build a provider over the real `Config` schema.
 *
 * @param config - configuration overrides.
 * @param ctx - plugin context; defaults to an environment-only context.
 * @returns the provider under test.
 */
function makeProvider(config = {}, ctx = fakeCtx()) {
  const resolved = Config(config)
  return new TavilySearchProvider(() => resolveOptions(ctx, resolved))
}

/**
 * Replace `globalThis.fetch` and record its calls.
 *
 * @param handler - produces the response for one call.
 * @returns the recorded calls.
 */
function stubFetch(handler) {
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init })
    return handler(url, init)
  }
  return calls
}

/** A JSON `Response`, as the provider would receive from Tavily. */
function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } })
}

/** Reject like `fetch` does when its signal aborts. */
function abortError() {
  return new DOMException('The operation was aborted.', 'AbortError')
}

/** One well-formed Tavily payload with two results, one of them missing its title. */
const SAMPLE_PAYLOAD = {
  query: 'deepseek harness',
  answer: 'DeepSeek Harness is an agent harness.',
  results: [
    { title: 'Docs', url: 'https://example.com/docs', content: 'The docs.', score: 0.9, published_date: '2026-01-02' },
    { url: 'https://example.com/plain', content: 'No title here.', score: 0.5 },
  ],
  response_time: 0.42,
}

describe('plugin shape', () => {
  it('declares its loader identity and injects the web seam', () => {
    assert.equal(name, 'web-search-tavily')
    assert.deepEqual(inject, ['web'])
  })

  it('registers a provider on apply', () => {
    const registered = []
    apply(fakePluginContext(registered), Config({}))
    assert.equal(registered.length, 1)
    assert.equal(registered[0].id, 'tavily')
  })

  it('claims its own Plugins page when a Settings service is present', () => {
    const registered = []
    const claimed = []
    const ctx = fakePluginContext(registered, {
      settings: { configure: (policy, owner) => {
        claimed.push({ policy, owner })
        return () => {}
      } },
    })
    apply(ctx, Config({}))

    assert.deepEqual(ctx.requestedServices, [['settings']])
    assert.equal(claimed.length, 1)
    // The plugin ships its own page, so the generic schema-derived one must be suppressed.
    assert.deepEqual(claimed[0].policy, { auto: false })
  })

  it('loads without a Settings service, as headless and SDK profiles do', () => {
    const registered = []
    const ctx = fakePluginContext(registered, undefined)
    apply(ctx, Config({}))
    assert.equal(registered.length, 1)
    // `inject` must not invoke the callback when the service never arrives.
    assert.equal(ctx.childFired, false)
  })
})

describe('Config schema', () => {
  it('defaults every field so an empty config entry works', () => {
    assert.deepEqual(resolvedConfig(Config({})), {
      apiKey: '',
      apiKeyEnv: TAVILY_DEFAULT_API_KEY_ENV,
      baseURL: 'https://api.tavily.com',
      searchDepth: 'basic',
      topic: 'general',
      includeAnswer: 'basic',
      maxResults: 5,
      includeDomains: [],
      excludeDomains: [],
      timeoutMs: 30000,
    })
  })

  it('leaves the optional knobs absent rather than defaulting them', () => {
    const resolved = Config({})
    assert.equal('timeRange' in resolved, false)
    assert.equal('days' in resolved, false)
  })

  it('rejects a search depth Tavily does not accept', () => {
    assert.throws(() => Config({ searchDepth: 'deep' }), /expected "basic" \| "advanced"/u)
  })

  it('rejects a result count outside Tavily bounds', () => {
    assert.throws(() => Config({ maxResults: 0 }), /maxResults/u)
    assert.throws(() => Config({ maxResults: TAVILY_MAX_RESULTS_LIMIT + 1 }), /maxResults/u)
  })

  it('accepts a boolean includeAnswer as well as the string forms', () => {
    assert.equal(valueOf(Config({ includeAnswer: false }).includeAnswer), false)
    assert.equal(valueOf(Config({ includeAnswer: 'advanced' }).includeAnswer), 'advanced')
  })

  it('rejects an apiKeyEnv outside the credential-reference grammar', () => {
    assert.throws(() => Config({ apiKeyEnv: 'not a ref!' }), /apiKeyEnv/u)
    assert.equal(valueOf(Config({ apiKeyEnv: 'TAVILY_KEY_2' }).apiKeyEnv), 'TAVILY_KEY_2')
  })
})

describe('searchEndpoint', () => {
  it('appends /search to a bare root', () => {
    assert.equal(searchEndpoint('https://api.tavily.com'), 'https://api.tavily.com/search')
  })

  it('tolerates trailing slashes and an already-complete endpoint', () => {
    assert.equal(searchEndpoint('https://api.tavily.com/'), 'https://api.tavily.com/search')
    assert.equal(searchEndpoint('https://api.tavily.com/search/'), 'https://api.tavily.com/search')
    assert.equal(searchEndpoint('https://gateway.internal/tavily/search'), 'https://gateway.internal/tavily/search')
  })
})

describe('buildSearchBody', () => {
  const base = resolveOptions(fakeCtx(), Config({}))

  it('sends the configured defaults and omits optional knobs', () => {
    assert.deepEqual(buildSearchBody({ query: 'q' }, base), {
      query: 'q',
      search_depth: 'basic',
      topic: 'general',
      max_results: 5,
      include_answer: 'basic',
    })
  })

  it('lets the caller override the result count and clamps it to Tavily bounds', () => {
    assert.equal(buildSearchBody({ query: 'q', maxResults: 12 }, base).max_results, 12)
    assert.equal(buildSearchBody({ query: 'q', maxResults: 500 }, base).max_results, TAVILY_MAX_RESULTS_LIMIT)
    assert.equal(buildSearchBody({ query: 'q', maxResults: 0 }, base).max_results, 5)
  })

  it('includes domain, recency, and window filters only when configured', () => {
    const options = resolveOptions(fakeCtx(), Config({
      includeDomains: ['docs.example.com'],
      excludeDomains: ['spam.example.com'],
      timeRange: 'week',
      days: 7,
    }))
    assert.deepEqual(buildSearchBody({ query: 'q' }, options), {
      query: 'q',
      search_depth: 'basic',
      topic: 'general',
      max_results: 5,
      include_answer: 'basic',
      include_domains: ['docs.example.com'],
      exclude_domains: ['spam.example.com'],
      time_range: 'week',
      days: 7,
    })
  })
})

describe('mapTavilyResponse', () => {
  it('maps results to sources and the synthesized answer to content', () => {
    assert.deepEqual(mapTavilyResponse(SAMPLE_PAYLOAD), {
      content: 'DeepSeek Harness is an agent harness.',
      sources: [
        {
          url: 'https://example.com/docs',
          title: 'Docs',
          snippet: 'The docs.',
          publishedAt: '2026-01-02',
        },
        { url: 'https://example.com/plain', snippet: 'No title here.' },
      ],
      truncated: false,
    })
  })

  it('omits the answer and empty optional fields instead of sending blanks', () => {
    const result = mapTavilyResponse({ results: [{ url: 'https://example.com', title: '', content: '' }] })
    assert.deepEqual(result, { sources: [{ url: 'https://example.com' }], truncated: false })
    assert.equal('content' in result, false)
  })

  it('deduplicates repeated URLs, first occurrence winning', () => {
    const result = mapTavilyResponse({
      results: [
        { url: 'https://example.com/a', title: 'First' },
        { url: 'https://example.com/a', title: 'Second' },
        { url: 'https://example.com/b' },
      ],
    })
    assert.deepEqual(result.sources.map((source) => source.title ?? source.url), ['First', 'https://example.com/b'])
  })

  it('treats an empty result list as a legitimate answer, not an error', () => {
    assert.deepEqual(mapTavilyResponse({ results: [] }), { sources: [], truncated: false })
  })

  it('fails loudly on a body without a results array', () => {
    assert.throws(() => mapTavilyResponse({ detail: 'nope' }), (error) => {
      assert.ok(error instanceof WebError)
      assert.equal(error.code, 'WEB_PROVIDER_ERROR')
      return true
    })
  })
})

describe('search', () => {
  it('posts the query with bearer auth and returns the normalized result', async () => {
    const calls = stubFetch(() => jsonResponse(SAMPLE_PAYLOAD))
    const provider = makeProvider({}, fakeCtx({ environment: fakeEnvironment({ TAVILY_API_KEY: 'tvly-test' }) }))

    const result = await provider.search({ query: 'deepseek harness', maxResults: 8 })

    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, 'https://api.tavily.com/search')
    assert.equal(calls[0].init.method, 'POST')
    assert.equal(calls[0].init.redirect, 'error')
    assert.equal(calls[0].init.headers.authorization, 'Bearer tvly-test')
    assert.deepEqual(JSON.parse(calls[0].init.body), {
      query: 'deepseek harness',
      search_depth: 'basic',
      topic: 'general',
      max_results: 8,
      include_answer: 'basic',
    })
    assert.equal(result.content, 'DeepSeek Harness is an agent harness.')
    assert.equal(result.sources.length, 2)
    assert.equal(result.truncated, false)
  })

  it('prefers a literal key over the credential and environment planes', async () => {
    const calls = stubFetch(() => jsonResponse({ results: [] }))
    const provider = makeProvider({ apiKey: 'tvly-literal' }, fakeCtx({
      credentials: { resolve: async () => ({ value: 'tvly-credentials' }) },
      environment: fakeEnvironment({ TAVILY_API_KEY: 'tvly-env' }),
    }))

    await provider.search({ query: 'q' })

    assert.equal(calls[0].init.headers.authorization, 'Bearer tvly-literal')
  })

  it('resolves the key through ctx.credentials when that service is mounted', async () => {
    const calls = stubFetch(() => jsonResponse({ results: [] }))
    const provider = makeProvider({}, fakeCtx({ credentials: { resolve: async () => ({ value: 'tvly-credentials' }) } }))

    await provider.search({ query: 'q' })

    assert.equal(calls[0].init.headers.authorization, 'Bearer tvly-credentials')
  })

  it('fails with credential guidance when no source yields a key', async () => {
    stubFetch(() => jsonResponse({ results: [] }))
    const provider = makeProvider({ apiKeyEnv: 'TAVILY_UNSET_IN_TEST' })

    await assert.rejects(provider.search({ query: 'q' }), (error) => {
      assert.ok(error instanceof WebError)
      assert.equal(error.code, 'WEB_PROVIDER_CREDENTIAL_MISSING')
      assert.match(error.message, /TAVILY_UNSET_IN_TEST/u)
      return true
    })
  })

  it('reports HTTP failures with the endpoint and the configured credential reference', async () => {
    stubFetch(() => jsonResponse({ detail: 'Unauthorized: missing or invalid API key' }, 401))
    const provider = makeProvider({}, fakeCtx({ environment: fakeEnvironment({ TAVILY_API_KEY: 'tvly-bad' }) }))

    await assert.rejects(provider.search({ query: 'q' }), (error) => {
      assert.ok(error instanceof WebError)
      assert.equal(error.code, 'WEB_PROVIDER_ERROR')
      assert.match(error.message, /HTTP 401/u)
      assert.match(error.message, /Unauthorized: missing or invalid API key/u)
      assert.match(error.message, /https:\/\/api\.tavily\.com\/search/u)
      assert.match(error.message, /TAVILY_API_KEY/u)
      return true
    })
  })

  it('explains rate limiting on 429', async () => {
    stubFetch(() => new Response('too many requests', { status: 429 }))
    const provider = makeProvider({}, fakeCtx({ environment: fakeEnvironment({ TAVILY_API_KEY: 'tvly-test' }) }))

    await assert.rejects(provider.search({ query: 'q' }), /rate-limited/u)
  })

  it('fails loudly on a body that is not JSON', async () => {
    stubFetch(() => new Response('<html>gateway</html>', { status: 200 }))
    const provider = makeProvider({}, fakeCtx({ environment: fakeEnvironment({ TAVILY_API_KEY: 'tvly-test' }) }))

    await assert.rejects(provider.search({ query: 'q' }), (error) => {
      assert.ok(error instanceof WebError)
      assert.equal(error.code, 'WEB_PROVIDER_ERROR')
      assert.match(error.message, /unprocessable response body/u)
      return true
    })
  })

  it('maps caller cancellation to WEB_ABORTED without dispatching on an already-aborted signal', async () => {
    const calls = stubFetch(() => jsonResponse({ results: [] }))
    const provider = makeProvider({}, fakeCtx({ environment: fakeEnvironment({ TAVILY_API_KEY: 'tvly-test' }) }))
    const controller = new AbortController()
    controller.abort()

    await assert.rejects(provider.search({ query: 'q' }, controller.signal), (error) => {
      assert.ok(error instanceof WebError)
      assert.equal(error.code, 'WEB_ABORTED')
      return true
    })
    assert.equal(calls.length, 0)
  })

  it('maps a mid-flight cancellation to WEB_ABORTED', async () => {
    stubFetch((_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(abortError()), { once: true })
    }))
    const provider = makeProvider({}, fakeCtx({ environment: fakeEnvironment({ TAVILY_API_KEY: 'tvly-test' }) }))
    const controller = new AbortController()
    const pending = provider.search({ query: 'q' }, controller.signal)
    controller.abort()

    await assert.rejects(pending, (error) => {
      assert.ok(error instanceof WebError)
      assert.equal(error.code, 'WEB_ABORTED')
      return true
    })
  })

  it('enforces its own deadline and reports it as a provider error', async () => {
    stubFetch((_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(abortError()), { once: true })
    }))
    const provider = makeProvider({ timeoutMs: 20 }, fakeCtx({ environment: fakeEnvironment({ TAVILY_API_KEY: 'tvly-test' }) }))

    await assert.rejects(provider.search({ query: 'q' }), (error) => {
      assert.ok(error instanceof WebError)
      assert.equal(error.code, 'WEB_PROVIDER_ERROR')
      assert.match(error.message, /timed out after 20 ms/u)
      return true
    })
  })

  it('surfaces transport failures as provider errors', async () => {
    stubFetch(() => {
      throw new Error('getaddrinfo ENOTFOUND api.tavily.com')
    })
    const provider = makeProvider({}, fakeCtx({ environment: fakeEnvironment({ TAVILY_API_KEY: 'tvly-test' }) }))

    await assert.rejects(provider.search({ query: 'q' }), (error) => {
      assert.ok(error instanceof WebError)
      assert.equal(error.code, 'WEB_PROVIDER_ERROR')
      assert.match(error.message, /ENOTFOUND/u)
      return true
    })
  })
})

describe('availability', () => {
  it('is available with default configuration', () => {
    assert.equal(makeProvider().available(), true)
  })

  it('is unavailable when the API root cannot be parsed', () => {
    assert.equal(makeProvider({ baseURL: 'not a url' }).available(), false)
  })

  it('stays available without a key so the failure is CREDENTIAL_MISSING, not CONFIGURED_UNAVAILABLE', async () => {
    const provider = makeProvider({ apiKeyEnv: 'TAVILY_UNSET_IN_TEST' })
    assert.equal(provider.available(), true)
    await assert.rejects(provider.search({ query: 'q' }), (error) => {
      assert.equal(error.code, 'WEB_PROVIDER_CREDENTIAL_MISSING')
      return true
    })
  })
})
