/**
 * Tests for `dsh-sandbox-shell-env`.
 *
 * Three layers, deliberately:
 *
 * - the pure resolution helpers, which carry the interesting decisions (modes, tokens, defaults);
 * - the decorator over a recording shell service, which covers the wrapper mechanics, precedence,
 *   exact restoration, and the reload path;
 * - one integration case over the **real** `@deepseek-ai/dsh-bash-local` executor with a fake
 *   subprocess service, which proves the overlay survives the executor's own environment merge and
 *   reaches the spawn spec. That last one is the claim the whole plugin rests on, so it is asserted
 *   against the shipped code rather than against a stub shaped like it.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'

import { Context, Service } from '@deepseek-ai/cordis'
import { LocalBashExecutor } from '@deepseek-ai/dsh-bash-local'
import { ShellExecutor } from '@deepseek-ai/dsh-shell'
import { SkillRegistry } from '@deepseek-ai/dsh-skill'

import * as plugin from '../lib/index.js'

/** Temporary roots created by a test, removed afterwards. */
const temporaryRoots = []

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** Create a temporary directory that the test run cleans up. */
function temporaryRoot() {
  const root = mkdtempSync(join(tmpdir(), 'sandbox-shell-env-'))
  temporaryRoots.push(root)
  return root
}

/** Wait until a predicate holds, so the assertions never race the Cordis lifecycle. */
async function waitFor(predicate, label) {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
  throw new Error(`timed out waiting for ${label}`)
}

/** The observable that says this plugin has decorated a shell service. */
function isDecorated(service) {
  return typeof service === 'object' && service !== null && Object.hasOwn(service, 'resolve')
}

/**
 * A shell service shaped like the seam, recording what it was asked to run.
 *
 * `resolve` keeps a caller-supplied `env` so precedence is testable, and returns a spec with the
 * fields the seam declares.
 */
class RecordingShell extends ShellExecutor {
  constructor(ctx) {
    super(ctx)
    this.resolved = []
    this.executed = []
  }

  resolve(request) {
    const spec = {
      command: request.command,
      workdir: request.workdir ?? tmpdir(),
      timeoutMs: 1_000,
      onExpiry: 'kill',
      stdoutMaxBytes: 1_024,
      ...(request.env !== undefined ? { env: request.env } : {}),
      sandboxPolicy: request.sandboxPolicy,
    }
    this.resolved.push(spec)
    return spec
  }

  async execute(spec) {
    this.executed.push(spec)
    return {
      status: 'completed',
      exitCode: 0,
      signal: null,
      done: Promise.resolve(),
      observed: {},
      readOutput: () => ({ delta: '', lossy: false }),
      kill: () => false,
      result: async () => ({ exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: spec.timeoutMs }),
    }
  }
}

/**
 * A subprocess service that records the spawn spec instead of spawning anything.
 *
 * The handle satisfies what `dsh-bash-local` reads from a real one: `collected` readers, `done`,
 * and `terminate`.
 */
class RecordingSubprocess extends Service {
  constructor(ctx) {
    super(ctx, 'subprocess')
    this.spawns = []
  }

  spawn(spec) {
    this.spawns.push(spec)
    const reader = { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) }
    return {
      collected: { stdout: reader, stderr: reader },
      done: Promise.resolve({ exitCode: 0, signal: null }),
      terminate: () => {},
    }
  }
}

/** The sandbox policy a confined call carries. */
function policy(workspaceRoot, mode = 'workspace-write') {
  return { mode, workspaceRoot }
}

/** Parse a raw plugin configuration into its defaulted shape. */
function config(raw = {}) {
  return plugin.Config(raw)
}

describe('configuration', () => {
  it('defaults to the Nix-shaped overlay for workspace-write only', () => {
    const parsed = config()
    assert.deepEqual(parsed.modes, ['workspace-write'])
    assert.deepEqual(parsed.variables, { XDG_CACHE_HOME: '{cacheRoot}' })
    assert.equal(parsed.cacheRoot, '')
    assert.equal(parsed.createCacheRoot, true)
  })

  it('rejects a misspelled mode rather than silently never applying', () => {
    assert.throws(() => plugin.validateConfig(config({ modes: ['workspace-writ'] })), /unknown sandbox mode "workspace-writ"/)
  })

  it('rejects a variable in the trusted DSH_* namespace', () => {
    assert.throws(
      () => plugin.validateConfig(config({ variables: { DSH_REGION: 'cn-north' } })),
      /trusted DSH_\* namespace owned by @deepseek-ai\/dsh-shell-env/,
    )
  })

  it('rejects an unknown placeholder instead of writing it into the child environment', () => {
    assert.throws(() => plugin.validateConfig(config({ variables: { XDG_CACHE_HOME: '{cachRoot}' } })), /unknown placeholder \{cachRoot\}/)
  })

  it('rejects a relative cache root and a self-referencing one', () => {
    assert.throws(() => plugin.validateConfig(config({ cacheRoot: 'cache/nix' })), /cacheRoot must be absolute/)
    assert.throws(() => plugin.validateConfig(config({ cacheRoot: '{cacheRoot}/nix' })), /cannot reference \{cacheRoot\}/)
  })
})

describe('overlay resolution', () => {
  const workspaceRoot = '/tmp/project'

  it('anchors the default cache root to the workspace', () => {
    assert.equal(plugin.cacheRootFor(config(), workspaceRoot), join(workspaceRoot, '.dsh', 'cache'))
  })

  it('applies only to the configured modes', () => {
    assert.equal(plugin.overlayFor({ sandboxPolicy: policy(workspaceRoot) }, config()).env.XDG_CACHE_HOME, join(workspaceRoot, '.dsh', 'cache'))
    assert.equal(plugin.overlayFor({ sandboxPolicy: policy(workspaceRoot, 'danger-full-access') }, config()), undefined)
    assert.equal(plugin.overlayFor({ sandboxPolicy: policy(workspaceRoot, 'read-only') }, config()), undefined)
    assert.equal(plugin.overlayFor({}, config()), undefined)
  })

  it('honours configured variables, modes, and tokens', () => {
    const parsed = config({
      modes: ['read-only'],
      cacheRoot: '{workspaceRoot}/.nix-cache',
      variables: { NIX_CACHE: '{cacheRoot}', HERE: '{workspaceRoot}', TMP: '{tmpdir}' },
    })
    const overlay = plugin.overlayFor({ sandboxPolicy: policy(workspaceRoot, 'read-only') }, parsed)
    assert.deepEqual(overlay.env, {
      NIX_CACHE: join(workspaceRoot, '.nix-cache'),
      HERE: workspaceRoot,
      TMP: tmpdir(),
    })
    assert.equal(plugin.overlayFor({ sandboxPolicy: policy(workspaceRoot) }, parsed), undefined)
  })
})

describe('decorating ctx.shell', () => {
  /** Mount a recording shell service and this plugin, returning both. */
  async function mount(pluginConfig = {}) {
    const ctx = new Context()
    const shellFiber = ctx.plugin(RecordingShell)
    const pluginFiber = ctx.plugin(plugin, pluginConfig)
    await waitFor(() => isDecorated(ctx.get('shell')), 'the shell decorator to install')
    return { ctx, shellFiber, pluginFiber, shell: ctx.get('shell') }
  }

  it('enriches a resolved spec for a confined call', async () => {
    const { ctx, shell } = await mount()
    const workspaceRoot = temporaryRoot()
    const spec = ctx.shell.resolve({ command: 'nix develop -c true', sandboxPolicy: policy(workspaceRoot) })
    assert.equal(spec.env.XDG_CACHE_HOME, join(workspaceRoot, '.dsh', 'cache'))
    // The decorator enriches the value it hands back; the spec the executor produced is untouched,
    // so a later wrapper in the chain still sees the executor's own output.
    assert.equal(shell.resolved.at(-1).env, undefined)
  })

  it('creates the cache root, because the tool it is for will not', async () => {
    const { ctx } = await mount()
    const workspaceRoot = temporaryRoot()
    ctx.shell.resolve({ command: 'nix develop -c true', sandboxPolicy: policy(workspaceRoot) })
    assert.equal(existsSync(join(workspaceRoot, '.dsh', 'cache')), true)
  })

  it('leaves an unconfined or differently-moded call untouched', async () => {
    const { ctx } = await mount()
    const workspaceRoot = temporaryRoot()
    for (const mode of ['danger-full-access', 'read-only']) {
      const spec = ctx.shell.resolve({ command: 'nix develop -c true', sandboxPolicy: policy(workspaceRoot, mode) })
      assert.equal(spec.env, undefined, mode)
    }
    const unconfined = ctx.shell.resolve({ command: 'nix develop -c true' })
    assert.equal(unconfined.env, undefined)
    assert.equal(existsSync(join(workspaceRoot, '.dsh', 'cache')), false)
  })

  it('enriches the spec argument of execute, which is how background jobs arrive', async () => {
    const { ctx, shell } = await mount()
    const workspaceRoot = temporaryRoot()
    await ctx.shell.execute({ command: 'nix build', workdir: workspaceRoot, timeoutMs: 1_000, onExpiry: 'kill', stdoutMaxBytes: 1_024, sandboxPolicy: policy(workspaceRoot) })
    assert.equal(shell.executed.at(-1).env.XDG_CACHE_HOME, join(workspaceRoot, '.dsh', 'cache'))
  })

  it('merges as a default, so a caller that states a value wins', async () => {
    const { ctx } = await mount({ variables: { XDG_CACHE_HOME: '{cacheRoot}', KEEP: 'plugin' } })
    const workspaceRoot = temporaryRoot()
    const spec = ctx.shell.resolve({
      command: 'true',
      env: { XDG_CACHE_HOME: '/caller/chosen', CALLER_ONLY: 'yes' },
      sandboxPolicy: policy(workspaceRoot),
    })
    assert.equal(spec.env.XDG_CACHE_HOME, '/caller/chosen')
    assert.equal(spec.env.KEEP, 'plugin')
    assert.equal(spec.env.CALLER_ONLY, 'yes')
  })

  it('restores the original prototype methods on disposal', async () => {
    const { ctx, shell, pluginFiber } = await mount()
    assert.equal(Object.hasOwn(shell, 'resolve'), true)
    assert.equal(Object.hasOwn(shell, 'execute'), true)
    await pluginFiber.dispose()
    assert.equal(Object.hasOwn(shell, 'resolve'), false)
    assert.equal(Object.hasOwn(shell, 'execute'), false)
    assert.equal(shell.resolve({ command: 'true', sandboxPolicy: policy('/tmp/project') }).env, undefined)
  })

  it('re-installs on the replacement service when the shell plugin reloads', async () => {
    const { ctx, shellFiber, shell: first } = await mount()
    await shellFiber.dispose()
    ctx.plugin(RecordingShell)
    await waitFor(() => {
      const current = ctx.get('shell')
      return current !== first && isDecorated(current)
    }, 'the decorator to re-install on the replacement service')

    const current = ctx.get('shell')
    const workspaceRoot = temporaryRoot()
    assert.equal(current.resolve({ command: 'true', sandboxPolicy: policy(workspaceRoot) }).env.XDG_CACHE_HOME, join(workspaceRoot, '.dsh', 'cache'))
  })

  it('does not stack a second wrapper on a service it already decorated', async () => {
    const ctx = new Context()
    ctx.plugin(RecordingShell)
    await waitFor(() => ctx.get('shell') !== undefined, 'the shell service to register')
    const shell = ctx.get('shell')

    const first = plugin.decorateShell(shell, config(), undefined)
    const second = plugin.decorateShell(shell, config(), undefined)
    assert.equal(Object.hasOwn(shell, 'resolve'), true)

    // The second call recognised its own wrapper and installed nothing, so its disposer is inert
    // and only the first one unwinds the decoration.
    second()
    assert.equal(Object.hasOwn(shell, 'resolve'), true)
    first()
    assert.equal(Object.hasOwn(shell, 'resolve'), false)
    assert.equal(Object.hasOwn(shell, 'execute'), false)
  })
})

describe('integration with the real executor', () => {
  it('reaches the spawn environment through dsh-bash-local without clobbering its own overrides', async () => {
    const ctx = new Context()
    ctx.plugin(RecordingSubprocess)
    ctx.plugin(LocalBashExecutor, {})
    ctx.plugin(plugin, {})
    await waitFor(() => isDecorated(ctx.get('shell')), 'the shell decorator to install')

    const workspaceRoot = temporaryRoot()
    const result = await (
      await ctx.shell.execute(
        ctx.shell.resolve({
          command: 'nix develop -c true',
          workdir: workspaceRoot,
          sandboxPolicy: policy(workspaceRoot),
        }),
      )
    ).result()

    assert.equal(result.exitCode, 0)
    const spawn = ctx.get('subprocess').spawns.at(-1)
    assert.deepEqual(spawn.argv, ['bash', '-c', 'nix develop -c true'])
    assert.equal(spawn.env.XDG_CACHE_HOME, join(workspaceRoot, '.dsh', 'cache'))
    // The executor's own model-friendly overrides must survive the overlay.
    assert.equal(spawn.env.NO_COLOR, '1')
    assert.equal(spawn.env.TERM, 'dumb')
  })
})

describe('the bundled skill', () => {
  it('parses the frontmatter into registration fields and leaves the body clean', () => {
    const parsed = plugin.parseSkillFile('---\nname: sample-skill\ndescription: Use when: testing.\n---\n\n# Body\n')
    assert.equal(parsed.name, 'sample-skill')
    assert.equal(parsed.description, 'Use when: testing.')
    assert.equal(parsed.content, '\n# Body\n')
  })

  it('rejects a file with no frontmatter or a missing field', () => {
    assert.throws(() => plugin.parseSkillFile('# no frontmatter\n'), /has no YAML frontmatter/)
    assert.throws(() => plugin.parseSkillFile('---\nname: only-a-name\n---\nbody\n'), /must declare both name and description/)
  })

  it('registers the skill from the shipped SKILL.md and unregisters it on disposal', async () => {
    const ctx = new Context()
    ctx.plugin(RecordingShell)
    ctx.plugin(SkillRegistry, {})
    const pluginFiber = ctx.plugin(plugin, {})
    await waitFor(() => isDecorated(ctx.get('shell')), 'the shell decorator to install')

    let skill
    for (let attempt = 0; attempt < 500 && skill === undefined; attempt += 1) {
      skill = await ctx.skills.get(plugin.SKILL_NAME)
      if (skill === undefined) await new Promise((resolve) => setTimeout(resolve, 1))
    }

    assert.notEqual(skill, undefined, 'the skill must be registered')
    assert.equal(skill.name, 'nix-devshell')
    assert.equal(skill.source, 'runtime')
    assert.match(skill.description, /Nix flake|nix develop/u)
    assert.match(skill.content, /nix develop -c/u)
    // The body the model sees must not repeat the frontmatter the service already parsed.
    assert.equal(skill.content.startsWith('---'), false)

    await pluginFiber.dispose()
    assert.equal(await ctx.skills.get(plugin.SKILL_NAME), undefined)
  })

  it('leaves the decorator working in a profile with no skills seam', async () => {
    const ctx = new Context()
    ctx.plugin(RecordingShell)
    ctx.plugin(plugin, {})
    await waitFor(() => isDecorated(ctx.get('shell')), 'the shell decorator to install')
    assert.equal(ctx.get('skills'), undefined)
    const workspaceRoot = temporaryRoot()
    assert.equal(
      ctx.shell.resolve({ command: 'true', sandboxPolicy: policy(workspaceRoot) }).env.XDG_CACHE_HOME,
      join(workspaceRoot, '.dsh', 'cache'),
    )
  })
})
