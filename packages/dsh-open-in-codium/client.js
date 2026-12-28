/**
 * Open the previewed file, or the workspace folder, in VSCodium from the right
 * sidebar.
 *
 * Both controls reuse the `desktopFiles` Remote that DSH already uses to hand a
 * Host path to a native application: `applications` lists the handlers the OS
 * registered for the path, and `open` launches one of them after the Host
 * verifies the path. The bundle therefore needs no Host route, no subprocess,
 * and no application catalog of its own; when VSCodium is not a registered
 * handler for a path, the control is not rendered. Both slots also report a
 * `hostId` for remote execution hosts, where the local desktop has no path to
 * open, so the control is hidden there.
 */

window.__ModuleLoader__.load({
  id: '@local/open-in-codium',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const NS = 'open-in-codium'

    const dictionaries = {
      en: {
        'action.label': 'Codium',
        'action.openFile': 'Open file in Codium',
        'action.openFolder': 'Open folder in Codium',
        'action.failed': 'Could not open in Codium',
        'action.failedShort': 'Error',
      },
      ru: {
        'action.label': 'Codium',
        'action.openFile': 'Открыть файл в Codium',
        'action.openFolder': 'Открыть папку в Codium',
        'action.failed': 'Не удалось открыть в Codium',
        'action.failedShort': 'Ошибка',
      },
    }

    /** Match the OS-registered VSCodium handler of a path, by bundle path or display name. */
    function findCodium(applications) {
      if (!Array.isArray(applications)) return undefined
      return applications.find(application => typeof application?.id === 'string'
        && (/vscodium/i.test(application.id) || /vscodium/i.test(application.name ?? '')))
    }

    /** Bracketed-code glyph, used until the handler's own icon loads or when it has none. */
    function Glyph() {
      return h('svg', {
        width: 12,
        height: 12,
        viewBox: '0 0 12 12',
        'aria-hidden': true,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.2,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        style: { display: 'block', flex: 'none' },
      },
        h('path', { d: 'M4.2 2.6 1.6 6l2.6 3.4' }),
        h('path', { d: 'M7.8 2.6 10.4 6 7.8 9.4' }),
      )
    }

    /**
     * Build one control for a slot owner that passes `absolutePath`.
     * @param ctx - the Client plugin context.
     * @param mode - `file` for a previewed file, `folder` for a workspace directory.
     * @returns the slot component; it renders nothing until VSCodium is a known handler.
     */
    function createAction(ctx, mode) {
      return function CodiumAction(props) {
        const { absolutePath, hostId, t } = props
        const [application, setApplication] = React.useState(null)
        const [phase, setPhase] = React.useState('idle')
        const [iconFailed, setIconFailed] = React.useState(false)
        const [hover, setHover] = React.useState(false)

        React.useEffect(() => {
          setApplication(null)
          setPhase('idle')
          setIconFailed(false)
          const isRemote = hostId !== undefined && hostId !== ''
          if (isRemote || typeof absolutePath !== 'string' || absolutePath === '') {
            setApplication(undefined)
            return undefined
          }
          const controller = new AbortController()
          let live = true
          void (async () => {
            try {
              const answer = await ctx.remote.desktopFiles.applications({ path: absolutePath }, controller.signal)
              if (live) setApplication(answer && answer.ok ? findCodium(answer.value) : undefined)
            }
            catch (error) {
              if (live) {
                setApplication(undefined)
                console.error('[open-in-codium] application lookup failed', error)
              }
            }
          })()
          return () => {
            live = false
            controller.abort()
          }
        }, [absolutePath, hostId])

        if (application === null || application === undefined) return null

        const label = mode === 'folder' ? t('action.openFolder') : t('action.openFile')
        const busy = phase === 'busy'
        const failed = phase === 'failed'
        const style = {
          display: 'inline-flex',
          alignItems: 'center',
          gap: 4,
          height: 24,
          padding: '0 8px',
          flex: 'none',
          boxSizing: 'border-box',
          border: '0.5px solid var(--dsw-alias-border-l1)',
          borderRadius: 6,
          background: hover && !busy
            ? 'var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2))'
            : 'transparent',
          color: failed ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-label-primary)',
          font: 'inherit',
          fontSize: 11,
          lineHeight: '16px',
          whiteSpace: 'nowrap',
          cursor: busy ? 'default' : 'pointer',
        }

        const open = async () => {
          if (busy) return
          setPhase('busy')
          try {
            const answer = await ctx.remote.desktopFiles.open({ path: absolutePath, application: application.id })
            setPhase(answer && answer.ok ? 'idle' : 'failed')
          }
          catch (error) {
            console.error('[open-in-codium] open failed', error)
            setPhase('failed')
          }
        }

        const icon = !iconFailed && typeof application.icon === 'string' && application.icon !== ''
          ? h('img', {
            src: application.icon,
            width: 14,
            height: 14,
            alt: '',
            draggable: false,
            style: { display: 'block', flex: 'none', objectFit: 'contain' },
            onError: () => setIconFailed(true),
          })
          : h(Glyph)

        return h('button', {
          type: 'button',
          'data-open-in-codium': mode,
          'aria-label': label,
          title: failed ? t('action.failed') : label,
          style,
          disabled: busy,
          onClick: open,
          onMouseEnter: () => setHover(true),
          onMouseLeave: () => setHover(false),
        }, icon, h('span', { 'aria-live': 'polite' }, failed ? t('action.failedShort') : t('action.label')))
      }
    }

    return {
      inject: ['slots', 'locale', 'remote', 'remote:desktopFiles'],
      apply(ctx) {
        const fileAction = createAction(ctx, 'file')
        const folderAction = createAction(ctx, 'folder')
        ctx.effect(() => ctx.locale.register(NS, dictionaries), 'open-in-codium: dictionaries')
        ctx.effect(() => ctx.slots.inject('sidebar.right.tab.document.actions', () => ctx.slots.register({
          name: 'sidebar.right.tab.document.actions',
          id: 'open-in-codium',
          locale: NS,
          order: 10,
        }, fileAction)), 'open-in-codium: document file action')
        ctx.effect(() => ctx.slots.inject('sidebar.right.tab.files.actions', () => ctx.slots.register({
          name: 'sidebar.right.tab.files.actions',
          id: 'open-in-codium',
          locale: NS,
          order: 10,
        }, folderAction)), 'open-in-codium: files folder action')
      },
    }
  },
})
