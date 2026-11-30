window.__ModuleLoader__.load({
  id: 'dsh-web-search-tavily',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    const jsxRuntime = require('react/jsx-runtime')
    const { jsx, jsxs } = jsxRuntime
    const primitives = require('@deepseek-ai/dsh-client-ui-primitives')
    const {
      SettingsForm,
      SettingsFormModel,
      SettingsSecretField,
      SettingsValueField,
      settingsNumberField,
      settingsTextField,
    } = primitives

    //#region locales
    /** Locale bundles for the Tavily provider's settings page. */
    const en = {
      title: 'Web search (Tavily)',
      description: 'Choose how the Tavily search provider answers.',
      apiKey: 'API key',
      apiKeyHint: 'Stored outside the settings file. Leave blank to keep the current key.',
      apiKeySet: 'A Tavily key is configured.',
      apiKeyUnset: 'No key configured. Searches fail until one is stored, exported, or set in the profile patch.',
      apiKeyEnv: 'Credential reference',
      apiKeyEnvHint: 'Environment variable or credential name the key is read from. Leave blank for the provider default.',
      baseUrl: 'API root',
      baseUrlHint: 'Blank uses the provider default. The /search path is appended automatically.',
      searchDepth: 'Search depth',
      searchDepthHint: 'Advanced returns richer snippets and costs more Tavily credits per search.',
      depthBasic: 'Basic',
      depthAdvanced: 'Advanced',
      depthFast: 'Fast',
      depthUltraFast: 'Ultra fast',
      topic: 'Topic',
      topicGeneral: 'General',
      topicNews: 'News',
      topicFinance: 'Finance',
      includeAnswer: 'Synthesized answer',
      includeAnswerHint: 'An extra short answer rendered above the source list, produced by Tavily rather than the model.',
      answerOff: 'Off',
      answerBasic: 'Short',
      answerAdvanced: 'Detailed',
      maxResults: 'Results per search',
      maxResultsHint: 'How many sources one search may return, from 1 to 20. The agent may still request fewer.',
      timeout: 'Search timeout (ms)',
      timeoutHint: 'How long one search may take before it fails.',
      overridden: 'Overridden',
      reset: 'Reset to default',
      readOnly: 'This deployment stores settings read-only.',
      unavailable: 'The Tavily provider is not loaded, so it cannot be configured right now.',
      save: 'Save',
      saving: 'Saving…',
      saveFailed: 'The deployment did not accept these values; they were left for you to correct.',
      invalidNumber: 'Enter a number, or leave blank to use the default.',
      help: 'About these settings',
      helpContent: 'Search settings apply to every web_search call. A change takes effect on the next search; nothing needs restarting.',
    }

    /** Dictionary namespace owned by this plugin's browser half. */
    const NS = 'settings.webSearchTavily'
    //#endregion

    //#region field controls
    /**
     * Inline styles for the controls the bundled primitives do not provide.
     *
     * `ui-primitives` exports only the text and number fields, so the enumeration and boolean
     * controls below are built here. They deliberately reuse that module's input styling
     * variables and mirror {@link SettingsValueField}'s DOM shape — label, optional badges,
     * input, hint — so a page mixing all four control types reads as one form.
     */
    const styles = {
      field: { display: 'flex', flexDirection: 'column', gap: '6px', marginBottom: '16px' },
      head: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' },
      labelGroup: { display: 'flex', alignItems: 'center', gap: '6px' },
      label: { fontSize: '13px', fontWeight: 500, color: 'var(--dsh-text-primary, inherit)' },
      badges: { display: 'flex', alignItems: 'center', gap: '8px' },
      select: {
        width: '100%',
        boxSizing: 'border-box',
        padding: '6px 8px',
        font: 'inherit',
        fontSize: '13px',
        color: 'var(--dsh-text-primary, inherit)',
        background: 'var(--dsh-surface-sunken, transparent)',
        border: '1px solid var(--dsh-border-default, currentColor)',
        borderRadius: '6px',
      },
      hint: { margin: 0, fontSize: '12px', color: 'var(--dsh-text-secondary, inherit)', opacity: 0.75 },
      checkboxRow: { display: 'flex', alignItems: 'center', gap: '8px' },
    }

    /**
     * A labelled `<select>` over a fixed option list.
     *
     * The staged value is always a string: option values are the schema's literal members, and
     * an empty string means "clear the override and go back to the composition value", which is
     * exactly what {@link ConfigForm} expects an unset to be.
     */
    function SelectField(props) {
      // A snapshot that is not in the option list (a value set by a patch this build does not
      // know) still has to render, or the select would silently show the wrong option.
      const known = props.options.some((option) => option.value === props.text)
      return jsxs('div', {
        style: styles.field,
        children: [
          jsxs('div', {
            style: styles.head,
            children: [
              jsx('div', {
                style: styles.labelGroup,
                children: jsx('label', { style: styles.label, htmlFor: props.id, children: props.label }),
              }),
              props.overridden
                ? jsxs('span', {
                  style: styles.badges,
                  children: [
                    jsx('span', { style: styles.hint, children: props.overriddenLabel }),
                    jsx('button', {
                      type: 'button',
                      onClick: props.onReset,
                      disabled: props.disabled,
                      style: { font: 'inherit', fontSize: '12px', background: 'none', border: 0, padding: 0, cursor: 'pointer', color: 'inherit', textDecoration: 'underline' },
                      children: props.resetLabel,
                    }),
                  ],
                })
                : null,
            ],
          }),
          jsxs('select', {
            id: props.id,
            style: styles.select,
            value: props.text,
            disabled: props.disabled,
            onChange: (event) => props.onEdit(event.target.value),
            children: [
              jsx('option', { value: '', children: props.placeholder }),
              ...(known ? [] : [jsx('option', { value: props.text, children: props.text })]),
              ...props.options.map((option) => jsx('option', { value: option.value, children: option.label })),
            ],
          }),
          jsx('p', { style: styles.hint, children: props.hint }),
        ],
      })
    }

    /**
     * A three-state control for `includeAnswer`, whose schema accepts `false`, `true`,
     * `"basic"`, and `"advanced"`.
     *
     * The form edits raw schema values, not display strings, so the options carry their literal
     * JSON values rather than a prettified label; the text field spec would happily send
     * `"false"` as a string and the Host would reject it.
     */
    function TriStateField(props) {
      return jsxs('div', {
        style: styles.field,
        children: [
          jsxs('div', {
            style: styles.head,
            children: [
              jsx('div', {
                style: styles.labelGroup,
                children: jsx('label', { style: styles.label, htmlFor: props.id, children: props.label }),
              }),
              props.overridden
                ? jsxs('span', {
                  style: styles.badges,
                  children: [
                    jsx('span', { style: styles.hint, children: props.overriddenLabel }),
                    jsx('button', {
                      type: 'button',
                      onClick: props.onReset,
                      disabled: props.disabled,
                      style: { font: 'inherit', fontSize: '12px', background: 'none', border: 0, padding: 0, cursor: 'pointer', color: 'inherit', textDecoration: 'underline' },
                      children: props.resetLabel,
                    }),
                  ],
                })
                : null,
            ],
          }),
          jsx('select', {
            id: props.id,
            style: styles.select,
            value: props.text,
            disabled: props.disabled,
            onChange: (event) => props.onEdit(event.target.value),
            children: props.options.map((option) => jsx('option', { value: String(option.value), children: option.label })),
          }),
          jsx('p', { style: styles.hint, children: props.hint }),
        ],
      })
    }
    //#endregion

    //#region form specs
    /**
     * Per-field specs for {@link SettingsFormModel}.
     *
     * `settingsTextField`/`settingsNumberField` cover the free-text and numeric controls. The
     * enumeration field needs a spec whose `parse` validates against the same members the schema
     * does: without it an unchanged-but-unknown draft would be staged, and every keystroke in a
     * `<select>` that cannot produce an unknown value should still fail closed.
     */
    function enumField(field, members) {
      return {
        field,
        format: (value) => (typeof value === 'string' ? value : ''),
        parse: (text) => {
          const trimmed = text.trim()
          if (trimmed === '') return { kind: 'clear' }
          return members.includes(trimmed) ? { kind: 'set', value: trimmed } : undefined
        },
      }
    }

    /**
     * The `includeAnswer` field carries a boolean or a string, so its spec sets whichever JSON
     * shape the control produced, and clears on an empty draft.
     */
    const includeAnswerField = {
      field: 'includeAnswer',
      format: (value) => (value === undefined || value === null ? '' : String(value)),
      parse: (text) => {
        if (text === '') return { kind: 'clear' }
        if (text === 'false') return { kind: 'set', value: false }
        if (text === 'true') return { kind: 'set', value: true }
        return { kind: 'set', value: text }
      },
    }

    /** The form field that stages the credential literal, written outside the section. */
    const API_KEY_FIELD = 'apiKey'

    /** Credential reference the provider resolves when the section names none. */
    const DEFAULT_API_KEY_REF = 'TAVILY_API_KEY'
    //#endregion

    //#region card
    /**
     * Render the Tavily provider's one-liner or its settings form, as the Plugins page asks.
     * @param props - the view asked for, locale copy, the form snapshot, and its actions.
     * @returns the one-liner, or the complete form.
     */
    function TavilySearchCard(props) {
      const { t } = props
      const state = props.useTavilySearchCard((snapshot) => snapshot)
      if (props.view === 'summary') return t('description')

      const disabled = !state.writable
      const text = (id, field, label, hint, extra = {}) => jsx(SettingsValueField, {
        id: `plugin-config-tavily-${id}`,
        label: t(label),
        hint: t(hint),
        overriddenLabel: t('overridden'),
        resetLabel: t('reset'),
        invalidLabel: t('invalidNumber'),
        disabled,
        ...state[field],
        onEdit: (value) => props.edit(field, value),
        onReset: () => props.resetField(field),
        ...extra,
      })

      return jsxs(SettingsForm, {
        labels: {
          unavailable: t('unavailable'),
          readOnly: t('readOnly'),
          saveFailed: t('saveFailed'),
          save: t('save'),
          saving: t('saving'),
        },
        state,
        onSave: props.save,
        onDiscard: props.discard,
        children: [
          jsx(SettingsSecretField, {
            id: 'plugin-config-tavily-api-key',
            label: t('apiKey'),
            hint: t('apiKeyHint'),
            disabled: !state.apiKeyWritable,
            text: state.apiKey.text,
            configured: state.apiKeyConfigured,
            stateLabel: state.apiKeyConfigured ? t('apiKeySet') : t('apiKeyUnset'),
            onEdit: (value) => {
              props.edit(API_KEY_FIELD, value)
            },
          }),
          text('api-key-env', 'apiKeyEnv', 'apiKeyEnv', 'apiKeyEnvHint'),
          text('base-url', 'baseURL', 'baseUrl', 'baseUrlHint'),
          jsx(SelectField, {
            id: 'plugin-config-tavily-search-depth',
            label: t('searchDepth'),
            hint: t('searchDepthHint'),
            placeholder: t('reset'),
            overriddenLabel: t('overridden'),
            resetLabel: t('reset'),
            disabled,
            ...state.searchDepth,
            options: [
              { value: 'basic', label: t('depthBasic') },
              { value: 'advanced', label: t('depthAdvanced') },
              { value: 'fast', label: t('depthFast') },
              { value: 'ultra-fast', label: t('depthUltraFast') },
            ],
            onEdit: (value) => {
              props.edit('searchDepth', value)
            },
            onReset: () => {
              props.resetField('searchDepth')
            },
          }),
          jsx(SelectField, {
            id: 'plugin-config-tavily-topic',
            label: t('topic'),
            hint: t('topicHint'),
            placeholder: t('reset'),
            overriddenLabel: t('overridden'),
            resetLabel: t('reset'),
            disabled,
            ...state.topic,
            options: [
              { value: 'general', label: t('topicGeneral') },
              { value: 'news', label: t('topicNews') },
              { value: 'finance', label: t('topicFinance') },
            ],
            onEdit: (value) => {
              props.edit('topic', value)
            },
            onReset: () => {
              props.resetField('topic')
            },
          }),
          jsx(TriStateField, {
            id: 'plugin-config-tavily-include-answer',
            label: t('includeAnswer'),
            hint: t('includeAnswerHint'),
            overriddenLabel: t('overridden'),
            resetLabel: t('reset'),
            disabled,
            ...state.includeAnswer,
            options: [
              { value: 'basic', label: t('answerBasic') },
              { value: 'advanced', label: t('answerAdvanced') },
              { value: 'false', label: t('answerOff') },
            ],
            onEdit: (value) => {
              props.edit('includeAnswer', value)
            },
            onReset: () => {
              props.resetField('includeAnswer')
            },
          }),
          text('max-results', 'maxResults', 'maxResults', 'maxResultsHint', { numeric: true }),
          text('timeout', 'timeoutMs', 'timeout', 'timeoutHint', { numeric: true }),
        ],
      })
    }
    //#endregion

    //#region controller
    /**
     * The Tavily page's staged form over the `web-search-tavily` settings namespace.
     *
     * The API key is the one control that does not live in the section: its literal never rides
     * a response, so the page learns only whether one is configured and writes it through the
     * credentials domain, addressed by the reference the section names. It is still staged with
     * the rest of the form, so one save covers everything the page shows.
     */
    class TavilyCardController {
      /**
       * @param scope - the bound settings scope for this plugin's namespace.
       * @param ctx - the page plugin's context, whose `remote.credentials` namespace answers
       *   for the credential the section references.
       */
      constructor(scope, ctx) {
        this.scope = scope
        this.ctx = ctx
        this.credential = { ref: '', configured: false, writable: true }
        this.form = new SettingsFormModel(
          scope,
          [
            enumField('searchDepth', ['basic', 'advanced', 'fast', 'ultra-fast']),
            enumField('topic', ['general', 'news', 'finance']),
            includeAnswerField,
            settingsNumberField('maxResults'),
            settingsNumberField('timeoutMs'),
            settingsTextField('apiKeyEnv'),
            settingsTextField('baseURL'),
          ],
          [{ field: API_KEY_FIELD, write: (value) => this.writeKey(value) }],
        )
        this.store = this.form.bind(() => this.projection())
        this.unsubscribe = scope.subscribe(() => {
          this.readCredential()
        })
        this.readCredential()
      }

      /** The snapshot the card renders. */
      projection() {
        return {
          ...this.form.shell(),
          apiKeyEnv: this.form.field('apiKeyEnv'),
          baseURL: this.form.field('baseURL'),
          searchDepth: this.form.field('searchDepth'),
          topic: this.form.field('topic'),
          includeAnswer: this.form.field('includeAnswer'),
          maxResults: this.form.field('maxResults'),
          timeoutMs: this.form.field('timeoutMs'),
          apiKey: this.form.field(API_KEY_FIELD),
          apiKeyConfigured: this.credential.configured,
          apiKeyWritable: this.credential.writable,
        }
      }

      /**
       * Ask the credentials domain about the reference the section currently names.
       *
       * The answer is stored with the reference it describes: `apiKeyEnv` can change between the
       * request and its response, and two reads can settle out of order, so a response is
       * published only while it still answers for the reference in force.
       */
      async readCredential() {
        const ref = refOf(this.scope.getSnapshot())
        if (ref !== this.credential.ref) {
          this.credential = { ref, configured: false, writable: true }
          this.store.set(this.projection())
        }
        const response = await this.ctx.remote.credentials.describe([ref])
        if (!response.ok || ref !== refOf(this.scope.getSnapshot())) return
        const view = response.value[ref]
        const next = { ref, configured: view?.configured ?? false, writable: view?.writable ?? true }
        if (next.configured === this.credential.configured && next.writable === this.credential.writable) return
        this.credential = next
        this.store.set(this.projection())
      }

      /**
       * Re-read after the Host reports a change to the reference this page watches: the key can
       * be written from elsewhere, and the settings section does not change when it is.
       * @param ref - the reference the Host reports as changed.
       */
      refreshCredential(ref) {
        if (ref !== this.credential.ref) return
        this.readCredential()
      }

      /**
       * Build the face the page's slot registration injects.
       * @returns the page's snapshot hook and its form actions.
       */
      inject() {
        return {
          hooks: { tavilySearchCard: this.store },
          ...this.form.actions(),
        }
      }

      /**
       * Write the staged key, then re-read whether the Host now holds one.
       * @param value - the staged credential literal.
       * @returns whether the Host reports a configured credential afterwards.
       */
      async writeKey(value) {
        await this.ctx.remote.credentials.set(refOf(this.scope.getSnapshot()), value)
        await this.readCredential()
        return this.credential.configured
      }

      /** Release configuration subscriptions. */
      dispose() {
        this.unsubscribe()
        this.form.dispose()
      }
    }

    /**
     * The credential reference the section names, or the provider's default.
     * @param snapshot - the current scope snapshot.
     * @returns the reference to address.
     */
    function refOf(snapshot) {
      const declared = snapshot.value?.apiKeyEnv
      return declared !== undefined && declared.length > 0 ? declared : DEFAULT_API_KEY_REF
    }
    //#endregion

    //#region plugin
    /**
     * Namespace of this plugin's Host *settings* entry.
     *
     * Spelled here rather than imported: a client module must not depend on a Host package, and
     * `@deepseek-ai/dsh-settings` keys a form by the profile entry id — so this string must equal
     * both the plugin's registered name and the entry `id` in the profile patch. It is deliberately
     * separate from {@link NS}, which names this page's *locale dictionary*.
     */
    const SETTINGS_NS = 'web-search-tavily'

    /** Required services (cordis fiber inject). */
    const inject = ['slots', 'locale', 'remote', 'remote.credentials', 'configForms']

    /**
     * Mount the Tavily settings page while the Host serves its namespace.
     * @param ctx - the browser plugin context.
     */
    function apply(ctx) {
      const t = ctx.locale.bind(NS)
      ctx.effect(() => ctx.locale.register(NS, { en }), 'web-search-tavily: dictionaries')
      const card = new TavilyCardController(ctx.configForms.get(SETTINGS_NS), ctx)
      ctx.effect(() => () => {
        card.dispose()
      }, 'web-search-tavily: form subscription')
      ctx.effect(() => ctx.remote.$on('credentials/reference-updated', (ref) => {
        card.refreshCredential(ref)
      }), 'web-search-tavily: credential invalidations')
      ctx.effect(() => ctx.configForms.whileServed([SETTINGS_NS], () => ctx.slots.inject('plugins.item', () => ctx.slots.register({
        name: 'plugins.item',
        id: 'web-search-tavily',
        order: 45,
        label: () => t('title'),
        locale: NS,
        inject: () => card.inject(),
      }, TavilySearchCard))), 'web-search-tavily: page')
    }
    //#endregion

    exports.NS = NS
    exports.SETTINGS_NS = SETTINGS_NS
    exports.apply = apply
    exports.inject = inject
    return module.exports
  },
})
