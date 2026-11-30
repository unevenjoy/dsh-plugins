/**
 * Integration test against the real `ctx.web` seam.
 *
 * The unit tests drive {@link TavilySearchProvider} directly. This one mounts the actual
 * `WebRuntime` service and this plugin as a Cordis plugin, then searches through
 * `ctx.web.search()` — so provider registration, configured-id selection, the
 * `WEB_PROVIDER_CONFIGURED_MISSING` path, and the seam's own `maxResults` capping are all
 * exercised as they are at runtime. Only `fetch` is stubbed.
 */
import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'

import { Context } from '@deepseek-ai/cordis'
import { WebError, WebRuntime } from '@deepseek-ai/dsh-web'

import * as tavily from '../lib/index.js'

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

/**
 * Mount the real web seam and this plugin on one fresh context.
 *
 * `ctx.plugin()` mounts asynchronously, and a plugin declaring `inject: ['web']` waits for the
 * service to appear — so the provider is only registered a few ticks later. Waiting for the
 * registration rather than sleeping a fixed interval keeps this deterministic.
 *
 * @param webConfig - the seam's configuration (provider pinning).
 * @param pluginConfig - this plugin's configuration.
 * @returns the live context.
 */
async function mount(webConfig = {}, pluginConfig = {}) {
  const ctx = new Context()
  ctx.plugin(WebRuntime, webConfig)
  ctx.plugin(tavily, pluginConfig)
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (ctx.get('web')?.searchProviders.has('tavily') === true) return ctx
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
  throw new Error('the tavily provider did not register within the mount budget')
}

/** A Tavily-shaped response carrying `count` distinct results. */
function tavilyResponse(count, query = 'q') {
  const results = Array.from({ length: count }, (_unused, index) => ({
    title: `Result ${index}`,
    url: `https://example.com/${index}`,
    content: `snippet ${index}`,
  }))
  return new Response(JSON.stringify({ query, answer: 'an answer', results }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

describe('ctx.web integration', () => {
  it('registers the provider under the tavily id and serves a search through the seam', async () => {
    let sawRequest
    globalThis.fetch = async (url, init) => {
      sawRequest = { url, body: JSON.parse(init.body), auth: init.headers.authorization }
      return tavilyResponse(2, 'deepseek')
    }

    const ctx = await mount({ searchProvider: 'tavily' }, { apiKey: 'tvly-literal' })
    const result = await ctx.get('web').search({ query: 'deepseek', maxResults: 8 })

    assert.equal(sawRequest.url, 'https://api.tavily.com/search')
    assert.equal(sawRequest.auth, 'Bearer tvly-literal')
    assert.equal(sawRequest.body.query, 'deepseek')
    assert.equal(sawRequest.body.max_results, 8)
    assert.equal(result.content, 'an answer')
    assert.deepEqual(result.sources.map((source) => source.url), [
      'https://example.com/0',
      'https://example.com/1',
    ])
    assert.equal(result.truncated, false)
  })

  it('caps an over-returning provider at the seam and flags the truncation', async () => {
    globalThis.fetch = async () => tavilyResponse(5)
    const ctx = await mount({ searchProvider: 'tavily' }, { apiKey: 'tvly-literal' })

    const result = await ctx.get('web').search({ query: 'q', maxResults: 2 })

    assert.equal(result.sources.length, 2)
    assert.equal(result.truncated, true)
  })

  it('selects the only usable provider when nothing is pinned', async () => {
    globalThis.fetch = async () => tavilyResponse(1)
    const ctx = await mount({}, { apiKey: 'tvly-literal' })

    const result = await ctx.get('web').search({ query: 'q' })

    assert.equal(result.sources.length, 1)
  })

  it('reports CONFIGURED_MISSING when the pinned id is not registered', async () => {
    const ctx = await mount({ searchProvider: 'nobody' }, { apiKey: 'tvly-literal' })

    await assert.rejects(ctx.get('web').search({ query: 'q' }), (error) => {
      assert.ok(error instanceof WebError)
      assert.equal(error.code, 'WEB_PROVIDER_CONFIGURED_MISSING')
      return true
    })
  })

  it('reports CREDENTIAL_MISSING through the seam when no key resolves', async () => {
    globalThis.fetch = async () => tavilyResponse(1)
    const ctx = await mount({ searchProvider: 'tavily' }, { apiKeyEnv: 'TAVILY_UNSET_IN_TEST' })

    await assert.rejects(ctx.get('web').search({ query: 'q' }), (error) => {
      assert.ok(error instanceof WebError)
      assert.equal(error.code, 'WEB_PROVIDER_CREDENTIAL_MISSING')
      return true
    })
  })

  it('resolves the key through a mounted credentials service', async () => {
    let authorization
    globalThis.fetch = async (_url, init) => {
      authorization = init.headers.authorization
      return tavilyResponse(1)
    }
    const resolve = async (reference) => ({ value: reference === 'TAVILY_API_KEY' ? 'tvly-from-credentials' : undefined })

    const ctx = await mount()
    ctx.provide('credentials')
    ctx.set('credentials', { resolve })

    await ctx.get('web').search({ query: 'q' })

    assert.equal(authorization, 'Bearer tvly-from-credentials')
  })
})
