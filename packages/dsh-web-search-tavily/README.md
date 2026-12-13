# dsh-web-search-tavily

A [Tavily](https://tavily.com)-backed `web_search` provider for the DeepSeek Harness.

It registers a search provider on the harness' `ctx.web` seam under the id **`tavily`**, replacing
the shipped `deepseek-official` backend. The difference is not cosmetic:

| | `deepseek-official` (shipped) | `tavily` (this plugin) |
|---|---|---|
| One search costs | a full auxiliary **model turn** — own latency, own generated tokens | one HTTPS request |
| Model used for search | `deepseek-v4-flash` on the Anthropic-compatible Messages API | none |
| Endpoint / key | `DEEPSEEK_SEARCH_BASE_URL`, `DEEPSEEK_API_KEY`, or the DeepSeek account sign-in | `TAVILY_API_KEY` |
| Session-log footprint | a model request per search | nothing |

Everything else about `web_search` is unchanged: `dsh-tool-web` still owns the model-facing tool,
its query batching, its output formatting, and the `searchMaxResults` / `searchTimeoutMs` caps.

## Mount it

> Throughout this document `dsh` is the CLI launcher the desktop app installs. If it is not on
> your `PATH`, call the shipped copy directly:
> `"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh"`.

Two entries in a Cordis patch layer. `web_search` works as soon as the provider is selected.

```yaml
# 1. Pin the seam. Without a pin, two usable search providers make the seam raise
#    WEB_PROVIDER_AMBIGUOUS at execution time instead of picking one silently.
- id: web
  config:
    searchProvider: tavily
    fetchProvider: http

# 2. Mount the provider.
- insert:
    - id: web-search-tavily
      name: /absolute/path/to/dsh-web-search-tavily/lib/index.js
      config:
        apiKeyEnv: TAVILY_API_KEY
```

> **Point the name at `lib/index.js`, not at the directory.** The loader converts an inserted
> path into a `file://` URL and imports it natively; native ESM does not resolve a directory
> through `package.json#main`. A directory path fails the profile load with
> `Directory import … is not supported resolving ES modules`.

A replaceable entry replaces the target row's **whole** `config`, so restate every field you
want to keep — the `web` row above restates both of its fields deliberately.

Apply it without touching your profile:

```bash
dsh web --patch /absolute/path/to/dsh-web-search-tavily/examples/profile-patch.yml
```

Or permanently, by appending the same entries to your user patch — `~/.dsh/profiles/web/cordis.patch.yml`
for the `web` profile only, or `~/.dsh/cordis.patch.yml` for every profile (the home-level file is
applied later, so it outranks the per-profile one). The running profile is the one to patch: the
desktop app boots the `desktop` profile, which you can confirm from its process command line.

**Adding the plugin needs one restart of the application.** The Host half hot-reloads with the patch,
but the browser roster — which client bundles the shell loads — is composed once at boot. Until a
restart, the settings page below will not appear.

## Configuration

Every field has a default, so `config: {}` is a working provider as soon as `TAVILY_API_KEY` is set.

| Field | Default | Meaning |
|---|---|---|
| `apiKey` | `''` | Literal Tavily key. A non-empty literal wins over every other source. Prefer `apiKeyEnv` so no secret enters configuration. |
| `apiKeyEnv` | `TAVILY_API_KEY` | Credential reference, resolved for *each* search. Must match the reference grammar `^[A-Za-z_][A-Za-z0-9_]*$`; anything else fails the profile load. |
| `baseURL` | `https://api.tavily.com` | API root; `/search` is appended. An already-complete `/search` URL is accepted as-is. Falls back to `TAVILY_BASE_URL`. |
| `searchDepth` | `basic` | Tavily `search_depth`: `basic`, `advanced`, `fast`, `ultra-fast`. `advanced` returns richer snippets **and costs more credits**. |
| `topic` | `general` | Tavily `topic`: `general`, `news`, `finance`. |
| `includeAnswer` | `basic` | Tavily `include_answer`: a short synthesized answer rendered above the source list. `false` disables it, `advanced` asks for a longer one. |
| `maxResults` | `5` | Results requested from Tavily when the caller expresses no preference (`1`–`20`). The seam still caps the final merged list. |
| `timeRange` | — | Optional Tavily `time_range`: `day`, `week`, `month`, `year`. |
| `days` | — | Optional Tavily `days` window. Tavily honours it for `topic: news`; other topics may reject the request. |
| `includeDomains` | `[]` | Restrict results to these domains. |
| `excludeDomains` | `[]` | Drop results from these domains. |
| `timeoutMs` | `30000` | Per-search wall-clock budget enforced by this provider, independent of the tool-level cooperative timeout. |

### API key resolution order

For each search, in order:

1. a non-empty literal `apiKey` in this plugin's config;
2. the credential reference `apiKeyEnv`, resolved through `ctx.credentials` when that service is
   mounted (~`$DSH_HOME/.credentials.yaml`, written by the harness' own surfaces);
3. the launching environment — `process.env[apiKeyEnv]`, including the harness-home `.env` and
   project `.env` layers the launcher applies.

Nothing found → `WEB_PROVIDER_CREDENTIAL_MISSING`, naming the reference that was missing.

## Error taxonomy

Failures are `WebError`s with machine-routable codes, so a caller can branch on them:

| Code | Raised when |
|---|---|
| `WEB_PROVIDER_CREDENTIAL_MISSING` | no key resolved from any source |
| `WEB_ABORTED` | the caller's `AbortSignal` fired, before or during dispatch |
| `WEB_PROVIDER_ERROR` | transport failure, provider-enforced timeout, non-2xx response, or a body without a `results` array |

Every failure after dispatch begins names the endpoint it used and tells the model to have the
**user** change `web-search-tavily.baseURL` — the model must never choose or change an endpoint
itself. `401`/`403` add credential guidance; `429` explains rate limiting rather than inviting a
retry that will fail identically.

An empty result list is a **legitimate answer**, not an error: Tavily returns `results: []` for a
query with no matches and the tool reports "No results found."

## Design decisions worth knowing

- **No retries.** A failed search fails. Retrying inside a 30-second cooperative tool budget
  invites a timeout that hides the real cause, and the harness already has a dedicated retry
  plugin for model calls. If you want retries, wrap the fetch.
- **No custom session-log event.** The shipped provider appends a log-only
  `web/deepseek-search-llm-request` event before dispatch, which is useful — but `Session.append(type, data)`
  cannot set the `ignorable` marker that unknown event types require, and the session format
  catalog knows only the registered names. Inventing `web/tavily-search-request` would either be
  rejected or drag an unknown type into the session-log upload. The query is still visible to the
  user as the tool call, and failures carry the endpoint in their message.
- **No fetch provider.** `dsh-web-fetch-http` already owns `web_fetch` and is provider-neutral;
  routing fetch through Tavily would add a vendor dependency for no benefit.
- **`available()` reports structure, not credentials.** A missing key keeps the provider
  *available* so the seam raises `WEB_PROVIDER_CREDENTIAL_MISSING` (actionable, naming the
  reference) rather than `WEB_PROVIDER_CONFIGURED_UNAVAILABLE` (opaque). It also means a key
  stored or rotated later takes effect on the next search without re-registering anything.
- **Its own settings page, not the shipped one.** The harness' **Settings → Plugins → Web search**
  card belongs to the `web-search-deepseek` namespace and edits *that* provider's key and endpoint.
  This plugin ships its own page instead of borrowing that one — see below.
- **`includeRawContent` is deliberately not exposed.** Raw page bodies belong to `web_fetch`,
  which already filters, renders, and truncates them; pulling them through every search would
  spend tokens on content the model never reads.

## Settings page

**Settings → Plugins → Official → Web search (Tavily)** edits this provider. Changes save into the
active profile's `cordis.patch.yml` and apply to the next search; nothing restarts.

| Control | Writes |
|---|---|
| API key | the credential store, under the reference the *Credential reference* field names (default `TAVILY_API_KEY`) — never the settings document, so the literal never rides a response |
| Credential reference | `apiKeyEnv` |
| API root | `baseURL` |
| Search depth | `searchDepth` (a select over the four accepted values) |
| Topic | `topic` |
| Synthesized answer | `includeAnswer` (off / short / detailed) |
| Results per search | `maxResults` |
| Search timeout | `timeoutMs` |

### How it fits together

Three mechanisms meet here, and the seams between them are where this kind of page usually breaks:

- **A settings namespace exists only where a field is `.volatile()`.** `@deepseek-ai/dsh-settings`
  builds its form from exactly the fields whose nearest ancestor carries that marker, and keys the
  form by the **profile entry id** — so `lib/index.js` exports `SETTINGS_NAMESPACE`, the browser half
  spells the same string, and a test asserts they agree. Get that wrong and the page silently never
  appears: no error, no log.
- **`.volatile()` is not decoration — it changes the shape of the config object.** A volatile field
  arrives at `apply()` as a live reference read through `.get()` rather than a plain value, which is
  what lets a settings write reach the next search without re-registering the provider. A plugin has
  a *mix* of both shapes, because it marks only the fields its page can write, so every read goes
  through one `readConfig()` helper.
- **This plugin owns its page (`configure({ auto: false })`).** The generic schema-derived form
  renders every volatile field as a free-text box. That is right for `baseURL` and `apiKeyEnv` and
  wrong for `searchDepth`/`topic`/`includeAnswer`, where a text box rejects every value the schema
  does not list. So `lib/index.js` suppresses the automatic page in a child fiber that exists only
  when a Settings service is mounted, and `lib/client.js` ships the real controls — including the
  select and tri-state ones, which `ui-primitives` does not provide (it exports only text and number
  fields, which a test pins so a future primitive makes the local controls redundant rather than
  duplicated).
- **Which fields are marked `.volatile()` is the contract between the halves.** `SETTINGS_PAGE_FIELDS`
  is the source of truth, and tests assert both directions: every volatile field has a control, and
  no non-volatile field has one. `apiKey`, `timeRange`, `days`, `includeDomains`, and `excludeDomains`
  stay non-volatile and are configured in the patch — a domain list wants an array editor, not a text
  box.

This whole technique is written up as an installed skill, `harness-settings-page`, at
`~/.dsh/skills/harness-settings-page/SKILL.md` — load it before building another settings page.

The browser half lives in `lib/client.js` in the format the shell's module loader expects
(`window.__ModuleLoader__.load({ id, factory })`), and is declared by `dsh.client` plus
`exports["./client"]` in `package.json`. No build step: the file is the bundle.

Editing `lib/client.js` needs a restart too — the client reload chain only reactivates when a
rebuild watcher rewrites a bundle, which a path-mounted plugin has none of.

## Tests

```bash
npm test
```

`npm test` runs `scripts/extract-dsh-checkout.mjs` and then the suite.

**Why the extractor exists.** The harness ships its packages inside `app.asar`, which only Electron's
patched `fs` can read as a directory — a plain `node --test` cannot resolve `@deepseek-ai/dsh-web`,
`schemastery`, or the real client components. The script reads the archive's index and walks the
**real import graph** (four patterns over every script file) rather than the manifests, because the
shipped client packages publish no `dependencies` at all: the browser receives them pre-bundled, so
their trees exist only at the application's build time. Whatever the archive cannot satisfy is
installed from the public registry in one `npm` call.

That last step is what makes the browser-half tests worth having. A stubbed module cannot stand in
for a real one here: ESM validates named imports at link time, so `import { createStore } from
'zustand/vanilla'` fails against a proxy that exports only a default. Installing the real packages
means `test/settings.test.mjs` exercises the **real** `SettingsFormModel` and the **real** 356-export
`ui-primitives`, not a hand-written imitation that agrees with whatever the test author believed.

The checkout is cached: `--force` refreshes it after a harness upgrade, `--harness <path>` points at a
non-default installation. It is a test fixture, never a runtime path — the launcher supplies these
modules itself. `node_modules` is ~84 MB, mostly shiki and the markdown pipeline, and is gitignored.

Two accommodations are needed, both because a Client bundle is not a Node module:

- `test-support/client-hooks.mjs` resolves the `.css` module imports inside `ui-primitives`, which
  Vite would have processed at build time;
- `test-support/client-modules.mjs` replays the harness module loader. Since DSH 0.2.3 `ui-react` and
  `ui-primitives` are `immediately` dynamic plugin packages whose package **root** is a Host stub
  exporting only an empty `apply`, so the controls exist only in the browser bundle. The helper
  imports a bundle with a capturing `window.__ModuleLoader__`, materializes its package-local chunks,
  and reads a row's `provides` field (which is how `ui-react` supplies `react` and
  `react/jsx-runtime`). It also installs inert `window`/`document` stand-ins, since the bundle touches
  them at module scope.

### What the suite covers

- `test/provider.test.mjs` — the provider and its pure helpers, with only `fetch` stubbed: request
  construction, result mapping, dedup, `maxResults` clamping, every error path, cancellation, the
  deadline, and the `Config` schema.
- `test/integration.test.mjs` — the plugin mounted as a real Cordis plugin beside the real
  `WebRuntime`, searched through `ctx.web.search()`: registration, configured-id selection, the
  `CONFIGURED_MISSING` path, seam-level `maxResults` truncation, and key resolution through a mounted
  credentials service.
- `test/settings.test.mjs` — the settings surface: the namespace contract between the two halves,
  which module specifiers the client half requires against the ids the composition actually provides
  (read from the real `ui-react` and `ui-primitives` bundles rather than a restated list), the
  volatile/control agreement, and the browser half driven through the real `SettingsFormModel` to
  check that each control stages the right write — including that an enum value crosses as its schema
  literal and the tri-state answer as JSON rather than a string.

## Verified against

Harness `0.3.0-rc.1` (DeepSeek Harness.app, macOS, Node 26.14.0). `61/61` tests pass across the
three suites, and the loader imports the plugin and reads its schema — checked with

```bash
DSH_HOME=/tmp/dshhome dsh --profile web \
  --patch examples/profile-patch.yml --dump-config-schema
```

which produces byte-identical stderr to the same command without the patch, plus
`searchDepth` / `includeAnswer` / `ultra-fast` from this plugin's schema in the dump. (On the
stock `web` profile that command already exits `1` with four `unrecognized Loader tree carrier`
errors from the `agent-preset` rows; those are pre-existing and unrelated.)

## Reverting

Delete the two entries from your patch layer. The `web` row falls back to
`searchProvider: deepseek-official` from the base bundle, and the plugin is simply no longer
mounted.
