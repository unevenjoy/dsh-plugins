# dsh-sandbox-shell-env

Keep the canonical command working under confinement. This plugin decorates the `ctx.shell` seam
and merges a configured environment overlay into **confined** model shell calls — by default
`XDG_CACHE_HOME`, anchored to the session workspace — so a tool that keeps client-side state in
`$HOME` stops dying on a read-only path.

It does **not** widen the sandbox. It only points tools at paths the active mode already allows.

The same bundle also registers the [`nix-devshell`](skills/nix-devshell/SKILL.md) skill, so the
operating instructions for the environment it fixes travel with the capability instead of living in
a file somebody has to remember to copy.

## The failure it removes

Under `workspace-write` a Nix call fails like this:

```text
$ nix flake metadata github:edolstra/flake-compat
error: … while fetching the input 'github:edolstra/flake-compat'
       error: executing SQLite statement 'insert or replace into Cache(…)': attempt to write a
       readonly database, attempt to write a readonly database
       (in '/Users/you/.cache/nix/fetcher-cache-v3.sqlite')
```

Three things make this a trap rather than an ordinary permission error:

- it names SQLite, not the sandbox, so the obvious reading is "a corrupt or locked cache";
- `--offline` does not avoid it — the fetcher-cache write-back is unconditional;
- the store is not the problem. `/nix/store` writes go through the daemon, which runs outside the
  fence: `nix store ping`, `nix eval`, evaluation, and daemon-side builds all work. Only the
  *client-side* caches in `~/.cache/nix` and `~/.local/state/nix` are unreachable.

The tempting recovery — putting `/nix/store` paths on `PATH` by hand — hides the declared
environment, cannot be reproduced in CI or by a teammate, and turns a green test run into an
unverified claim. Redirecting the cache keeps the declared environment and the canonical command.

## Install it

This is a bundle: `package.json` declares `dsh.bundle.patch`, and `cordis.patch.yml` inserts one
row. Install it in the current profile with `plugin_manager` and the **absolute package directory**
as the target — the same action installs the package into the profile and selects the bundle, so
there is no reason to edit `~/.dsh/profiles/<profile>/cordis.patch.yml` or the profile's
`package.json` by hand:

```jsonc
{ "action": "install_bundle",
  "target": "/absolute/path/to/dsh-sandbox-shell-env" }
```

Read the returned `application` and `warnings` fields to decide whether the change is live, and
confirm the row with `cordis_inspect_query` (`Config.listConfigs`, `entry: sandbox-shell-env`),
which needs no approval. To evaluate it without installing anything, overlay the profile for one run:

```sh
dsh web --patch /absolute/path/to/dsh-sandbox-shell-env/examples/profile-patch.yml
```

Two properties make this safe to add to a live profile:

- **No row is replaced.** This plugin does not take the `ctx.shell` slot — it wraps whatever
  executor is already mounted (`dsh-bash-sandbox`, `dsh-bash-local`, or something you wrote), so it
  composes with `bash` and `bash-sandbox` instead of displacing them.
- **Activation order does not matter.** A deployment that never mounts a shell service simply never
  runs the plugin.

## Configuration

| Field | Default | Meaning |
|---|---|---|
| `modes` | `['workspace-write']` | Sandbox modes whose calls receive the overlay. |
| `cacheRoot` | `''` | What `{cacheRoot}` expands to. Empty means `<workspaceRoot>/.dsh/cache`, or the platform temp directory when a call carries no workspace root. Absolute, or a template. |
| `variables` | `{ XDG_CACHE_HOME: '{cacheRoot}' }` | Variables merged into a confined call. Values may use `{cacheRoot}`, `{workspaceRoot}`, `{tmpdir}`. |
| `createCacheRoot` | `true` | Create the expanded cache root before a command runs; a failure is logged and ignored so the tool reports its own diagnosis. |

An invalid configuration fails at load rather than at the first command: a misspelled mode, a
relative `cacheRoot`, a self-referencing `cacheRoot`, an unknown `{placeholder}`, a name that is not
a valid environment variable, and any `DSH_*` name are all rejected with the offending field named.

`read-only` and `danger-full-access` are excluded by default on purpose: nothing is writable under
`read-only`, and `danger-full-access` is unfenced, so the host's warm cache is already reachable and
redirecting it would only force re-downloads.

## How it composes

`ctx.shell` admits exactly one implementation per context, and the shipped executor is already a
subclass (`SandboxBashExecutor extends LocalBashExecutor`). A plugin that subclassed the executor
would therefore have to *replace* the mounted one and could not compose with it. So this plugin
wraps the two methods the model-facing tools already call:

| Method | Why it is wrapped there |
|---|---|
| `resolve(request)` | Enriches the returned `ShellExecSpec`. The tools always resolve before executing. |
| `execute(spec)` | Enriches the spec argument, which covers callers that build a spec themselves — background jobs do exactly that. |

The spec is enriched only when it carries a `sandboxPolicy` whose `mode` is configured, so an
unconfined executor (which leaves `sandboxPolicy` undefined) is left alone.

The overlay is merged **under** the spec's own `env`, mirroring how `dsh-bash-local` treats its own
`ENV_OVERRIDES`: this plugin supplies a confined default, and a caller that states a value wins.
`dsh-bash-local` then builds the spawn environment as `{ ...ENV_OVERRIDES, ...spec.env, ...spec.dshEnv }`
over the subprocess service's scrubbed parent environment, so an ordinary variable reaches the child
without touching the harness's own `$HOME` or the trusted `DSH_*` namespace. (`dsh-shell-env` owns
that namespace and accepts only declared `DSH_*` keys — which is why this is a separate seam
decoration rather than an environment contributor.)

Declaring `inject: ['shell']` is load-bearing. Cordis keys a dependent fiber's epoch on the
`fiber.uid` of the service it injected, so when the shell plugin reloads, this fiber is unloaded
(restoring the original prototypes exactly) and re-run against the new instance. A decorator
installed without that declaration would silently vanish on the first reload.

## The skill it ships

A redirect only helps if the model still runs the canonical command, so the bundle registers
`nix-devshell` through `ctx.skills.register()` when that seam is present. The registration reads
`skills/nix-devshell/SKILL.md`: the frontmatter supplies the name and description the catalog
advertises, the body is what the model receives. The file stays a valid standalone `SKILL.md`, so it
can also be copied into `~/.dsh/skills/nix-devshell/` for an environment where this bundle is not
installed.

The skill's content is the practice, not this plugin's API:

- never reconstruct an environment by putting `/nix/store` paths on `PATH`, and why that is worse
  than an honest failure;
- the canonical invocation (`nix develop -c …`, `nix shell … -c …`, `nix build --no-link …`);
- what a confined Nix command can and cannot do — the daemon writes the store, the client writes the
  caches — with the symptom→action table for each failure;
- escalation etiquette: the exact command, the narrowest wider mode, a one-sentence justification,
  and a re-run under the normal mode so the verified result is the reproducible one;
- how to report the result so the claim is checkable.

The skills seam is optional (`ctx.inject(['skills'], …)`), so a profile without it still gets the
decorator, and a missing or malformed skill file is logged and skipped rather than taking the
capability down with it.

## The Nix recipe

```yaml
config:
  variables:
    XDG_CACHE_HOME: '{cacheRoot}'
    # Nix keeps profiles and gc roots under XDG_STATE_HOME. Opt in only when a confined command has
    # to install into a profile (`nix profile install`) or a tool needs gc roots to survive; it also
    # moves that tool's state into the workspace, which is why it is not a default.
    # XDG_STATE_HOME: '{cacheRoot}/state'
```

Add `.dsh/` to the project's `.gitignore` (or `.git/info/exclude` to keep the ignore untracked).
The default anchors to the workspace rather than to a temp directory because under the Linux
`bwrap` profile `workspace-write` hands out an *ephemeral* `/tmp`: a temp-anchored cache would be
discarded between commands and every call would re-download a flake input. On macOS the host `/tmp`
is persistent, so `cacheRoot: /tmp/dsh-nix-cache` is a reasonable alternative there.

`direnv`'s own allow-database lives outside the workspace (`~/.local/share/direnv/allow`), so
`direnv allow` still writes outside the fence. Prefer `nix develop -c …` for agent-driven work, and
escalate for the rare command that genuinely needs `direnv` or a profile install.

## Tests

```sh
npm test        # materializes the dev checkout from app.asar, then runs node --test
```

The suite has four layers:

- the pure resolution helpers (modes, tokens, defaults, validation);
- the decorator over a recording shell service — enrichment on both methods, caller precedence, and
  the two lifecycle properties that are easy to get wrong: exact restoration on disposal, and
  re-installation on the replacement service after a reload;
- one integration case over the **real** `@deepseek-ai/dsh-bash-local` executor with a fake
  subprocess service, asserting the overlay reaches the spawn environment and that the executor's
  own `NO_COLOR`/`TERM` overrides survive it;
- the skill: frontmatter parsing, registration against the real `@deepseek-ai/dsh-skill` registry,
  removal on disposal, and the decorator still working when no skills seam is mounted.

`scripts/extract-dsh-checkout.mjs` copies the harness packages out of `app.asar` into
`./node_modules` so the tests run against the real seam classes; `node_modules` is a test fixture
and is never consulted at runtime.

## Verified against

- Harness `0.3.0-rc.1`: packages `@deepseek-ai/dsh-shell`, `@deepseek-ai/dsh-bash-local`,
  `@deepseek-ai/dsh-bash-sandbox`, `@deepseek-ai/dsh-skill` `0.3.0-rc.1`; `@deepseek-ai/cordis`
  `4.2.0`; `@deepseek-ai/schemastery` `3.20.0`, on Node `26.14.0`.
- The package declares `engines.dsh: ^0.3.0-rc.1`, so a harness outside that range refuses the row
  instead of mounting a decorator written against a different shell seam.
- A macOS arm64 host with Determinate Nix 2.29.0 (multi-user daemon, `/nix` on its own APFS volume),
  `workspace-write`, and the Seatbelt runner: `nix flake metadata github:edolstra/flake-compat`
  fails as quoted above without the overlay and succeeds with `XDG_CACHE_HOME` under a writable
  root, as does `nix shell nixpkgs#hello -c hello --version` end to end.

## Known limitations

- **Only `ctx.shell`.** The interactive terminal seam (`ctx.terminals`) is a different capability and
  is not decorated, so a PTY session started from the GUI keeps the ambient environment.
- **It cannot make an unwritable path writable.** If a tool needs a fence-external path that is not
  a cache — a profile install, `direnv`, a global config — the fix is an approved one-call
  escalation, not a bigger overlay.
- **Per-call decoration, not per-project configuration.** Values are computed when a command runs;
  there is no state kept between calls beyond the directories themselves.

## Reverting

`plugin_manager` with `action: remove_bundle` and this package's name. Nothing else was modified:
the bundle owns one row in the composition, the plugin installs its wrappers as disposables, and the
skill is registered on an effect that disposal unwinds.
